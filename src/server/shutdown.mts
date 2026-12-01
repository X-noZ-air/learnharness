/**
 * ORDERLY STOP OF THE SERVER PROCESS. Next.js 16.4.6 handles SIGTERM by
 * waiting for `server.close()` to finish. In an isolated reproduction on
 * werft-19e8d1e6daaa, the idle server exited 143 in under 50 ms, including
 * with an idle keep-alive socket. With one open `/api/events` stream it was
 * still running after 20 s and required SIGKILL. The maintenance-window
 * record for server-log:69a9eec3 does not identify the blocking connection.
 *
 * The law: every long-lived response registers a closer here and drops it
 * when it ends. On the first signal the closers run, which is exactly a view
 * going away (a turn keeps its own lifecycle, EventSource reconnects, the turn
 * stream recovery refetches the record), then `server.close()` can finish.
 *
 * The state lives on `globalThis` because the server bootstrap and the
 * route handlers are separate bundles with separate module instances.
 */

import { channel } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";

const KEY = Symbol.for("learnharness.shutdown");
const requestStart = channel("http.server.request.start");
const STREAM_SHUTDOWN_GRACE_MS = 10_000;

interface ShutdownState {
	began: boolean;
	installed: boolean;
	closers: Set<() => void>;
	responses: Set<ServerResponse>;
	streamSweep?: ReturnType<typeof setInterval>;
}

const state = (): ShutdownState => {
	const holder = globalThis as typeof globalThis & { [KEY]?: ShutdownState };
	return (holder[KEY] ??= { began: false, installed: false, closers: new Set(), responses: new Set() });
};

function trackResponse(message: unknown): void {
	const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
	const pathname = request.url?.split("?", 1)[0] ?? "";
	const streaming = request.method === "GET"
		? pathname === "/api/events" || /^\/api\/chats\/[^/]+\/(?:stream|side-chats\/[^/]+)$/.test(pathname)
		: request.method === "POST" && /^\/api\/chats\/[^/]+\/side-chats$/.test(pathname);
	if (!streaming) return;
	const { responses } = state();
	responses.add(response);
	response.once("close", () => { responses.delete(response); });
}

function closePendingStreams(responses: Set<ServerResponse>): void {
	for (const response of responses) {
		if (!response.socket || response.destroyed || response.writableFinished || !response.headersSent) continue;
		const contentType = response.getHeader("content-type");
		if (typeof contentType !== "string") continue;
		const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
		if (mediaType === "text/event-stream" || mediaType === "application/x-ndjson") response.destroy();
	}
}

const run = (close: () => void) => {
	try { close(); }
	catch (error) { console.error("[shutdown] closing a connection failed:", error); }
};

/**
 * Register how to end a long-lived connection. Returns the unregister
 * function: call it when the connection ends on its own. When the stop has
 * already begun the closer runs at once, so a connection that arrives late
 * on a kept-alive socket cannot keep the process alive either.
 */
export function onShutdown(close: () => void): () => void {
	const current = state();
	if (current.began) {
		run(close);
		return () => {};
	}
	current.closers.add(close);
	return () => { current.closers.delete(close); };
}

export function onViewDisconnect(signal: AbortSignal | undefined, close: () => void): () => void {
	if (signal?.aborted) {
		close();
		return () => {};
	}
	let forgetShutdown = () => {};
	const forget = () => {
		signal?.removeEventListener("abort", disconnect);
		forgetShutdown();
	};
	const disconnect = () => {
		forget();
		close();
	};
	signal?.addEventListener("abort", disconnect, { once: true });
	forgetShutdown = onShutdown(disconnect);
	return forget;
}

/** Run every closer once. */
export function beginShutdown(): void {
	const current = state();
	if (current.began) return;
	current.began = true;
	const closers = [...current.closers];
	current.closers.clear();
	for (const close of closers) run(close);
	if (current.installed) {
		current.streamSweep = setInterval(() => closePendingStreams(current.responses), STREAM_SHUTDOWN_GRACE_MS).unref();
	}
}

function joinSigtermHandling(event: string | symbol): void {
	if (event !== "SIGTERM") return;
	process.off("newListener", joinSigtermHandling);
	process.prependListener("SIGTERM", beginShutdown);
}

/** Hook SIGTERM alongside Next.js. Idempotent per process. */
export function installShutdownHandling(): void {
	const current = state();
	if (current.installed) return;
	current.installed = true;
	requestStart.subscribe(trackResponse);
	if (process.listenerCount("SIGTERM")) joinSigtermHandling("SIGTERM");
	else process.on("newListener", joinSigtermHandling);
}

/** Test seam: release the shutdown registry and its process hooks between cases. */
export function resetShutdownForTests(): void {
	const current = state();
	if (current.installed) {
		process.off("newListener", joinSigtermHandling);
		process.off("SIGTERM", beginShutdown);
		requestStart.unsubscribe(trackResponse);
		current.installed = false;
	}
	clearInterval(current.streamSweep);
	current.streamSweep = undefined;
	current.began = false;
	current.closers.clear();
	current.responses.clear();
}
