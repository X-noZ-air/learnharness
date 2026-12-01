/**
 * Orderly stop (error cause server-log:69a9eec3). Next.js answers SIGTERM with
 * `server.close()` and waits for every connection, and the app deliberately
 * holds connections open: an events stream per window, turn streams, side-chat
 * streams. These tests pin that long-lived streams end when the stop begins,
 * that late arrivals end at once, and that stalled HTTP streams are released.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import http, { type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { afterEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent } from "@earendil-works/pi-agent-core";
import { pipeToNodeResponse } from "next/dist/server/pipe-readable.js";
import { GET as eventsGet, HEAD as eventsHead } from "../app/api/events/route.ts";
import { emit, type ServerEventListener } from "../src/core/events.ts";
import { eventsResponse } from "../src/server/events-stream.ts";
import { runPiTurn } from "../src/server/pi/ui-stream.ts";
import { beginShutdown, installShutdownHandling, onShutdown, resetShutdownForTests } from "../src/server/shutdown.mts";
import { claimPreparingTurn } from "../src/server/turn-preparation.ts";
import { runningTurn } from "../src/server/turn-runs.ts";

afterEach(() => { resetShutdownForTests(); });

const busSize = () => (globalThis as { __lhEventBus?: Set<ServerEventListener> }).__lhEventBus?.size ?? 0;

/** A turn that stays in flight until released. */
function stalledAgent() {
	let release!: () => void;
	const held = new Promise<void>((resolve) => { release = resolve; });
	const agent = {
		state: { messages: [] },
		subscribe: () => () => {},
		async continue() { await held; },
		abort() { release(); },
	} as unknown as Agent;
	return { agent, release };
}

describe("shutdown registry", () => {
	it("runs each registered closer exactly once, isolating a throwing closer", () => {
		const calls: string[] = [];
		const quiet = console.error;
		console.error = () => {};
		try {
			onShutdown(() => { throw new Error("bad closer"); });
			onShutdown(() => calls.push("a"));
			onShutdown(() => calls.push("b"));
			beginShutdown();
			beginShutdown();
		} finally { console.error = quiet; }
		assert.deepEqual(calls, ["a", "b"]);
	});

	it("does not run a closer that was unregistered because its connection ended", () => {
		let calls = 0;
		const forget = onShutdown(() => calls++);
		forget();
		beginShutdown();
		assert.equal(calls, 0);
	});

	it("runs a closer registered after the stop began immediately", () => {
		beginShutdown();
		let calls = 0;
		onShutdown(() => calls++);
		assert.equal(calls, 1);
	});
});

describe("long-lived streams end when the stop begins", () => {
	it("answers HEAD for events without subscribing to the bus", () => {
		const listeners = busSize();
		const response = eventsHead();
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "text/event-stream");
		assert.equal(response.body, null);
		assert.equal(busSize(), listeners);
	});

	it("detaches events requests aborted before or after creating an unread response", async () => {
		const listeners = busSize();
		for (const alreadyAborted of [true, false]) {
			const client = new AbortController();
			if (alreadyAborted) client.abort();
			const response = eventsGet(new Request("http://test/api/events", { signal: client.signal }));
			assert.equal(busSize(), listeners + (alreadyAborted ? 0 : 1));
			client.abort();
			assert.equal(busSize(), listeners);
			assert.equal(await response.text(), "");
		}
	});

	it("detaches an unread preparing view before handoff without aborting the turn", async (t) => {
		const preparation = claimPreparingTurn("aborted-preparation-view");
		assert.ok(preparation);
		const client = new AbortController();
		const abort = t.mock.fn();
		const subscribe = t.mock.fn(() => new ReadableStream<Uint8Array>());
		try {
			const stream = runningTurn("aborted-preparation-view")!.subscribe(client.signal);
			client.abort();
			preparation.handoff({ subscribe, abort });
			assert.equal(subscribe.mock.callCount(), 0);
			assert.equal(abort.mock.callCount(), 0);
			assert.equal(preparation.signal.aborted, false);
			assert.equal((await stream.getReader().read()).done, true);
		} finally { preparation.finish(); }
	});

	it("the events stream closes, releases its bus listener and heartbeat", async (t) => {
		const listeners = busSize();
		const schedule = t.mock.method(globalThis, "setInterval");
		const clear = t.mock.method(globalThis, "clearInterval");
		const reader = eventsResponse().body!.getReader();
		assert.equal(busSize(), listeners + 1);
		assert.equal(schedule.mock.callCount(), 1);
		const ended = reader.read();
		beginShutdown();
		assert.equal((await ended).done, true, "the connection ends so server.close() can finish");
		assert.equal(busSize(), listeners);
		assert.equal(clear.mock.callCount(), 1);
		const cleared = clear.mock.calls[0];
		const scheduled = schedule.mock.calls[0];
		assert.ok(cleared && scheduled);
		assert.equal(cleared.arguments[0], scheduled.result);
	});

	it("an events stream opened after the stop began ends at once and holds no listener", async () => {
		beginShutdown();
		const listeners = busSize();
		const reader = eventsResponse().body!.getReader();
		assert.equal((await reader.read()).done, true);
		assert.equal(busSize(), listeners);
	});

	it("cancelling an events stream releases its bus listener and shutdown closer", async (t) => {
		const listeners = busSize();
		const reader = eventsResponse().body!.getReader();
		assert.equal(busSize(), listeners + 1);
		await reader.cancel();
		assert.equal(busSize(), listeners);
		const close = t.mock.method(ReadableStreamDefaultController.prototype, "close");
		beginShutdown();
		assert.equal(close.mock.callCount(), 0, "shutdown did not visit the cancelled stream");
	});

	it("a turn view ends WITHOUT [DONE] and the turn keeps running", async () => {
		const { agent, release } = stalledAgent();
		let settled = 0;
		const handle = runPiTurn({ agent, onFinish() { settled++; } });
		const reader = handle.subscribe().getReader();
		const pending = reader.read();
		beginShutdown();
		const result = await pending;
		assert.equal(result.done, true);
		assert.equal(settled, 0, "the stop ended the view, not the turn");
		// A view arriving later on a kept-alive socket also ends at once.
		const late = await new Response(handle.subscribe()).text();
		assert.equal(late.includes("[DONE]"), false);
		release();
	});

	it("a view waiting for the teacher during preparation ends and detaches", async () => {
		const prep = claimPreparingTurn("shutdown-preparation")!;
		try {
			const reader = runningTurn("shutdown-preparation")!.subscribe().getReader();
			const pending = reader.read();
			beginShutdown();
			assert.equal((await pending).done, true);
			const late = runningTurn("shutdown-preparation")!.subscribe().getReader();
			assert.equal((await late.read()).done, true, "a late view ends during registration");
			assert.equal(prep.isCurrent(), true, "preparation itself is untouched");
		} finally { prep.finish(); }
	});

	it("a view handed off to a running teacher ends without a shutdown error", async (t) => {
		const prep = claimPreparingTurn("shutdown-after-handoff")!;
		const { agent, release } = stalledAgent();
		const log = t.mock.method(console, "error", () => {});
		try {
			const reader = runningTurn("shutdown-after-handoff")!.subscribe().getReader();
			prep.handoff(runPiTurn({ agent, onFinish() {} }));
			const pending = reader.read();
			beginShutdown();
			assert.equal((await pending).done, true);
			assert.equal(log.mock.callCount(), 0);
			assert.equal(prep.isCurrent(), true);
		} finally {
			release();
			prep.finish();
		}
	});
});

it("closes a browser reconnect queued when SIGTERM arrives during startup", { timeout: 5_000 }, async (t) => {
	const handlersReady = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const server = http.createServer(async (_request, response) => {
		arrived.resolve();
		await handlersReady.promise;
		response.setHeader("Content-Type", "text/event-stream");
		await pipeToNodeResponse(eventsResponse().body!, response);
	});
	const stopHttp = () => { server.close(() => closed.resolve()); };
	t.after(() => {
		process.off("SIGTERM", stopHttp);
		server.close();
		server.closeAllConnections();
	});
	installShutdownHandling();
	server.listen(0, "127.0.0.1", () => { process.on("SIGTERM", stopHttp); });
	await once(server, "listening", { signal: t.signal });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const reply = fetch(`http://127.0.0.1:${address.port}/api/events`, {
		headers: { Connection: "close" },
		signal: t.signal,
	});
	void reply.catch(() => {});
	await arrived.promise;
	process.emit("SIGTERM", "SIGTERM");
	handlersReady.resolve();
	const response = await reply;
	assert.equal(response.status, 200);
	assert.equal(await response.text(), "");
	await closed.promise;
});

for (const keepAliveTimeout of [0, 120_000]) {
	it(`closes the idle socket after SSE finishes with keep-alive timeout ${keepAliveTimeout}`, { timeout: 5_000 }, async (t) => {
		installShutdownHandling();
		const server = http.createServer({ keepAliveTimeout }, (_request, response) => {
			response.setHeader("Content-Type", "text/event-stream");
			const body = eventsResponse().body!;
			void pipeToNodeResponse(body, response);
			emit("chats-changed", {});
		});
		const agent = new http.Agent({ keepAlive: true });
		t.after(() => {
			agent.destroy();
			server.close();
			server.closeAllConnections();
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening", { signal: t.signal });
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const request = http.get({ host: "127.0.0.1", port: address.port, path: "/api/events", agent, signal: t.signal });
		const [response] = await once(request, "response", { signal: t.signal });
		const complete = once(response, "end", { signal: t.signal });
		void complete.catch(() => {});
		const [frame] = await once(response, "data", { signal: t.signal });
		assert.match(String(frame), /event: chats-changed/);
		assert.equal(response.complete, false);
		const stopped = new Promise<void>((resolve) => { server.close(() => resolve()); });
		beginShutdown();
		await Promise.all([complete, stopped]);
		assert.equal(response.complete, true);
	});
}

it("drains a pipelined request before closing its stream socket", { timeout: 5_000 }, async (t) => {
	installShutdownHandling();
	const streamFinished = Promise.withResolvers<void>();
	const downloadReady = Promise.withResolvers<ServerResponse>();
	const server = http.createServer({ keepAliveTimeout: 0 }, (request, response) => {
		if (request.url === "/download") {
			downloadReady.resolve(response);
			return;
		}
		response.once("finish", () => streamFinished.resolve());
		response.setHeader("Content-Type", "text/event-stream");
		void pipeToNodeResponse(eventsResponse().body!, response);
		emit("chats-changed", {});
	});
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening", { signal: t.signal });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const client = createConnection(address.port, "127.0.0.1");
	t.after(() => { client.destroy(); });
	let wire = "";
	client.setEncoding("utf8").on("data", (chunk: string) => { wire += chunk; });
	const ended = once(client, "end", { signal: t.signal });
	void ended.catch(() => {});
	client.write("GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\nGET /download HTTP/1.1\r\nHost: localhost\r\n\r\n");
	const ordinary = await downloadReady.promise;
	const stopped = new Promise<void>((resolve) => { server.close(() => resolve()); });
	beginShutdown();
	await streamFinished.promise;
	await setImmediate(undefined, { signal: t.signal });
	assert.equal(ordinary.destroyed, false);
	ordinary.end("download finished");
	await Promise.all([ended, stopped]);
	assert.match(wire, /event: chats-changed/);
	assert.match(wire, /0\r\n\r\nHTTP\/1\.1 200 OK/);
	assert.ok(wire.endsWith("download finished"));
});

it("finishes an in-flight keep-alive download and closes its socket during shutdown", { timeout: 5_000 }, async (t) => {
	installShutdownHandling();
	const downloadReady = Promise.withResolvers<ServerResponse>();
	const bodySize = 16 * 1024 * 1024;
	const server = http.createServer({ keepAliveTimeout: 120_000 }, (request, response) => {
		if (request.url === "/download") {
			response.setHeader("Content-Length", bodySize + 1);
			response.write("a");
			downloadReady.resolve(response);
			return;
		}
		response.setHeader("Content-Type", "text/event-stream");
		void pipeToNodeResponse(eventsResponse().body!, response);
		emit("chats-changed", {});
	});
	const agent = new http.Agent({ keepAlive: true });
	t.after(() => {
		agent.destroy();
		server.close();
		server.closeAllConnections();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening", { signal: t.signal });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const options = { host: "127.0.0.1", port: address.port, signal: t.signal };
	const [download] = await once(http.get({ ...options, path: "/download", agent }), "response", { signal: t.signal });
	const response = await downloadReady.promise;
	const [events] = await once(http.get({ ...options, path: "/api/events", agent }), "response", { signal: t.signal });
	assert.notEqual(download.socket, events.socket);
	const eventsEnded = once(events, "end", { signal: t.signal });
	void eventsEnded.catch(() => {});
	events.resume();
	const stopped = new Promise<void>((resolve) => { server.close(() => resolve()); });
	response.end(Buffer.alloc(bodySize));
	assert.equal(response.writableEnded, true);
	assert.equal(response.writableFinished, false);
	beginShutdown();
	await eventsEnded;
	let received = 0;
	for await (const chunk of download) received += chunk.length;
	assert.equal(received, bodySize + 1);
	await stopped;
});

it("releases a stalled Next.js stream accepted during startup after the grace period", { timeout: 5_000 }, async (t) => {
	installShutdownHandling();
	const handlersReady = Promise.withResolvers<void>();
	const streamReady = Promise.withResolvers<ServerResponse>();
	const ordinaryReady = Promise.withResolvers<ServerResponse>();
	const server = http.createServer(async (request, response) => {
		if (request.url === "/download") {
			response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
			response.write('{"download":"');
			ordinaryReady.resolve(response);
			return;
		}
		streamReady.resolve(response);
		await handlersReady.promise;
		response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				onShutdown(() => controller.close());
				controller.enqueue(new Uint8Array(16 * 1024 * 1024));
			},
		});
		void pipeToNodeResponse(stream, response).catch(() => {});
	});
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening", { signal: t.signal });
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const paused = createConnection(address.port, "127.0.0.1");
	t.after(() => { paused.destroy(); });
	paused.pause();
	paused.write("POST /api/chats/shutdown/side-chats HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n");
	const stream = await streamReady.promise;
	handlersReady.resolve();

	const ordinaryReply = fetch(`http://127.0.0.1:${address.port}/download`, {
		headers: { Connection: "close" },
		signal: t.signal,
	});
	void ordinaryReply.catch(() => {});
	const ordinary = await ordinaryReady.promise;
	while (!stream.writableNeedDrain) await setImmediate(undefined, { signal: t.signal });
	const streamClosed = once(stream, "close", { signal: t.signal });
	void streamClosed.catch(() => {});
	const serverClosed = new Promise<void>((resolve) => { server.close(() => resolve()); });
	t.mock.timers.enable({ apis: ["setInterval"] });
	beginShutdown();
	t.mock.timers.tick(9_999);
	assert.equal(stream.writableNeedDrain, true);
	assert.equal(stream.destroyed, false);
	t.mock.timers.tick(1);
	assert.equal(stream.destroyed, true);
	await streamClosed;
	assert.equal(stream.writableFinished, false);
	assert.equal(ordinary.destroyed, false);
	ordinary.end('finished"}\n');
	assert.deepEqual(await (await ordinaryReply).json(), { download: "finished" });
	await serverClosed;
});
