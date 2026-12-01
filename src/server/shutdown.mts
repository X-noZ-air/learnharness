/**
 * ORDERLY STOP OF THE SERVER PROCESS. Next.js 16.4.6 handles SIGTERM by
 * waiting for `server.close()` to finish. In an isolated reproduction on
 * werft-19e8d1e6daaa, the idle server exited 143 in under 50 ms, including
 * with an idle keep-alive socket. With one open `/api/events` stream it was
 * still running after 20 s and required SIGKILL.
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
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

const KEY = Symbol.for("learnharness.shutdown");
const requestStart = channel("http.server.request.start");
const responseFinish = channel("http.server.response.finish");
const STREAM_SHUTDOWN_GRACE_MS = 10_000;

interface SocketState {
	pendingResponses: number;
	closeWhenIdle: boolean;
}

interface ShutdownState {
	began: boolean;
	installed: boolean;
	closers: Set<() => void>;
	responses: Set<ServerResponse>;
	sockets: WeakMap<Socket, SocketState>;
	streamSweep?: ReturnType<typeof setInterval>;
}

const state = (): ShutdownState => {
	const holder = globalThis as typeof globalThis & { [KEY]?: ShutdownState };
	return (holder[KEY] ??= { began: false, installed: false, closers: new Set(), responses: new Set(), sockets: new WeakMap() });
};

function trackResponse(message: unknown): void {
	const { request, response, socket } = message as { request: IncomingMessage; response: ServerResponse; socket: Socket };
	const { responses, sockets } = state();
	const connection = sockets.get(socket) ?? { pendingResponses: 0, closeWhenIdle: false };
	connection.pendingResponses++;
	sockets.set(socket, connection);
	const pathname = request.url?.split("?", 1)[0] ?? "";
	const streaming = request.method === "GET"
		? pathname === "/api/events" || /^\/api\/chats\/[^/]+\/(?:stream|side-chats\/[^/]+)$/.test(pathname)
		: request.method === "POST" && /^\/api\/chats\/[^/]+\/side-chats$/.test(pathname);
	if (!streaming) return;
	responses.add(response);
	response.once("close", () => { responses.delete(response); });
}

function isStreamingResponse(response: ServerResponse): boolean {
	const contentType = response.getHeader("content-type");
	if (typeof contentType !== "string") return false;
	const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
	return mediaType === "text/event-stream" || mediaType === "application/x-ndjson";
}

function finishResponse(message: unknown): void {
	const { server, response, socket } = message as { server: Server; response: ServerResponse; socket: Socket };
	const current = state();
	const connection = current.sockets.get(socket);
	if (!connection) return;
	connection.pendingResponses--;
	if (current.began && current.responses.has(response) && isStreamingResponse(response)) {
		connection.closeWhenIdle = true;
	}
	if (connection.pendingResponses > 0) return;
	if (!connection.closeWhenIdle) {
		current.sockets.delete(socket);
		return;
	}
	queueMicrotask(() => {
		if (current.sockets.get(socket) !== connection || connection.pendingResponses > 0 || server.listening) return;
		current.sockets.delete(socket);
		socket.destroySoon();
	});
}

function closePendingStreams(responses: Set<ServerResponse>): void {
	for (const response of responses) {
		if (!response.socket || response.destroyed || response.writableFinished || !response.headersSent) continue;
		/* After the grace period, a stalled stream socket may close with an HTTP/1.1 pipelined request still queued to keep shutdown below systemd's 90-second limit. */
		if (isStreamingResponse(response)) response.destroy();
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
	let active = true;
	const forget = () => {
		if (!active) return;
		active = false;
		signal?.removeEventListener("abort", disconnect);
		forgetShutdown();
	};
	const disconnect = () => {
		if (!active) return;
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
	if (current.installed) {
		current.streamSweep = setInterval(() => closePendingStreams(current.responses), STREAM_SHUTDOWN_GRACE_MS).unref();
	}
	const closers = [...current.closers];
	current.closers.clear();
	for (const close of closers) run(close);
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
	responseFinish.subscribe(finishResponse);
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
		responseFinish.unsubscribe(finishResponse);
		current.installed = false;
	}
	clearInterval(current.streamSweep);
	current.streamSweep = undefined;
	current.began = false;
	current.closers.clear();
	current.responses.clear();
	current.sockets = new WeakMap();
}
