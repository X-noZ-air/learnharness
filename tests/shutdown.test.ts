/**
 * Orderly stop (error cause server-log:69a9eec3). Next.js answers SIGTERM with
 * `server.close()` and waits for every connection, and the app deliberately
 * holds connections open: an events stream per window, turn streams, side-chat
 * streams. Before this contract a stop with a single open window hung until the
 * service manager's SIGKILL at 90 s. These tests pin that every long-lived
 * stream ends when the stop begins, that late arrivals end at once, that the
 * deadline backs it up, and that a real process exits promptly.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { afterEach, describe, it } from "node:test";
import type { Agent } from "@earendil-works/pi-agent-core";
import { emit, subscribe } from "../src/core/events.ts";
import { eventsResponse } from "../src/server/events-stream.ts";
import { runPiTurn } from "../src/server/pi/ui-stream.ts";
import { beginShutdown, onShutdown, resetShutdownForTests, shuttingDown } from "../src/server/shutdown.ts";
import { claimPreparingTurn } from "../src/server/turn-preparation.ts";
import { runningTurn } from "../src/server/turn-runs.ts";

afterEach(() => { resetShutdownForTests(); });

const noExit = { graceMs: 60_000, exit: () => { throw new Error("must not exit"); } };
const text = (chunk: Uint8Array) => new TextDecoder().decode(chunk);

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
			assert.equal(beginShutdown(noExit), true);
			assert.equal(beginShutdown(noExit), false, "a second signal does nothing");
		} finally { console.error = quiet; }
		assert.deepEqual(calls, ["a", "b"]);
		assert.equal(shuttingDown(), true);
	});

	it("does not run a closer that was unregistered because its connection ended", () => {
		let calls = 0;
		const forget = onShutdown(() => calls++);
		forget();
		beginShutdown(noExit);
		assert.equal(calls, 0);
	});

	it("runs a closer registered after the stop began immediately", () => {
		beginShutdown(noExit);
		let calls = 0;
		onShutdown(() => calls++);
		assert.equal(calls, 1);
	});

	it("exits itself with the signal's status when connections do not end in time", async () => {
		const quiet = console.error;
		console.error = () => {};
		// The deadline is unref'd on purpose; hold the loop open as a live server would.
		const alive = setInterval(() => {}, 1_000);
		try {
			const exited = new Promise<number>((resolve) => { beginShutdown({ graceMs: 20, code: 143, exit: resolve }); });
			assert.equal(await exited, 143);
		} finally { clearInterval(alive); console.error = quiet; }
	});
});

describe("long-lived streams end when the stop begins", () => {
	it("the events stream closes, releases its bus listener and heartbeat", async () => {
		const reader = eventsResponse().body!.getReader();
		const ended = reader.read();
		beginShutdown(noExit);
		assert.equal((await ended).done, true, "the connection ends so server.close() can finish");
		assert.doesNotThrow(() => emit("chats-changed", {}), "the stream left the bus");
	});

	it("an events stream opened after the stop began ends at once and holds no listener", async () => {
		beginShutdown(noExit);
		const seen: string[] = [];
		const off = subscribe((event) => seen.push(event.type));
		const reader = eventsResponse().body!.getReader();
		assert.equal((await reader.read()).done, true);
		off();
	});

	it("an events stream that ends on its own does not leak a closer", async () => {
		const response = eventsResponse();
		const reader = response.body!.getReader();
		await reader.cancel();
		let late = 0;
		const off = onShutdown(() => late++);
		beginShutdown(noExit);
		off();
		assert.equal(late, 1, "only the live registration ran");
	});

	it("a turn view ends WITHOUT [DONE] and the turn keeps running", async () => {
		const { agent, release } = stalledAgent();
		let settled = 0;
		const handle = runPiTurn({ agent, onFinish() { settled++; } });
		const reader = handle.subscribe().getReader();
		const pending = reader.read();
		beginShutdown(noExit);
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
			beginShutdown(noExit);
			assert.equal((await pending).done, true);
			assert.equal(prep.isCurrent(), true, "preparation itself is untouched");
		} finally { prep.finish(); }
	});
});

describe("a real process", () => {
	const fixture = new URL("./fixtures/shutdown-server.ts", import.meta.url).pathname;

	/** Boot the stand-in server, hold one events connection, send SIGTERM. */
	async function stop(mode: "guarded" | "bare", limitMs: number) {
		const child = spawn(process.execPath, ["--import", "tsx", fixture, mode], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, NODE_ENV: "test" } });
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { child.once("exit", (code, signal) => resolve({ code, signal })); });
		try {
			const port = await new Promise<number>((resolve, reject) => {
				let buffer = "";
				child.stdout!.on("data", (chunk: Buffer) => { buffer += chunk; const match = /READY (\d+)/.exec(buffer); if (match) resolve(Number(match[1])); });
				child.once("exit", () => reject(new Error("fixture exited before it was ready")));
			});
			const request = await new Promise<http.ClientRequest>((resolve, reject) => {
				const open = http.get({ host: "127.0.0.1", port, path: "/" }, (response) => { response.on("data", () => {}); response.on("error", () => {}); resolve(open); });
				open.on("error", () => {});
				open.once("error", reject);
			});
			const startedAt = Date.now();
			child.kill("SIGTERM");
			const result = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), limitMs))]);
			request.destroy();
			return result && { ...result, ms: Date.now() - startedAt };
		} finally {
			child.kill("SIGKILL");
		}
	}

	it("exits 143 promptly on SIGTERM with a window's events stream open", { skip: process.platform === "win32" }, async () => {
		// The ended stream leaves an idle keep-alive socket, which Node drops
		// after its 5 s keep-alive timeout; the server's own deadline is 10 s.
		const result = await stop("guarded", 9_000);
		assert.ok(result, "the process must exit by itself; it was still running after 9 s");
		assert.equal(result.code, 143);
		assert.ok(result.ms < 8_000, `exited after ${result.ms} ms`);
	});

	it("negative control: without the handling the same open stream blocks the stop", { skip: process.platform === "win32" }, async () => {
		const result = await stop("bare", 2_500);
		assert.equal(result, null, "the original hang: server.close() never completes while a stream is open");
	});
});
