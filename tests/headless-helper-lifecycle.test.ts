import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate } from "node:timers/promises";
import { it, mock } from "node:test";
import puppeteer, { type Browser } from "puppeteer-core";
import { createDemoBuilderTools, runDemoBuilder } from "../src/agent/subagents/demo-builder.ts";
import { realHeadless } from "../src/agent/subagents/headless.ts";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

function mockElectronVersion() {
	const descriptor = Object.getOwnPropertyDescriptor(process.versions, "electron");
	Object.defineProperty(process.versions, "electron", { configurable: true, value: "fixture" });
	return () => {
		if (descriptor) Object.defineProperty(process.versions, "electron", descriptor);
		else Reflect.deleteProperty(process.versions, "electron");
	};
}

it("logs missing runtimes when demo verification stops at preflight", async () => {
	const log = mock.method(console, "error", () => {});
	try {
		const result = await runDemoBuilder({ title: "Demo", brief: "Fixture" }, {
			headless: { ...realHeadless, unavailableReason: () => "No browser available to test demos." },
		});
		assert.equal(result.html, "");
		assert.equal(result.notes, "FAILED: No browser available to test demos.");
		assert.match(String(log.mock.calls[0]?.arguments[0]), /Browser preflight failed/);
	} finally { log.mock.restore(); }
});

it("logs browser startup details without exposing them through run_demo", async () => {
	const helperPath = "/private/fixture/electron";
	const stderr = "private helper stderr";
	const restoreVersion = mockElectronVersion();
	const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => false });
	mock.method(childProcess, "spawn", () => {
		queueMicrotask(() => {
			proc.stderr.emit("data", Buffer.from(stderr));
			proc.emit("error", new Error(`spawn ${helperPath} EACCES`));
		});
		return proc;
	});
	syncBuiltinESMExports();
	mock.method(puppeteer, "launch", async () => { throw new Error("Chrome launch failed"); });
	const log = mock.method(console, "error", () => {});
	try {
		const tools = createDemoBuilderTools({ html: "<p>demo</p>", testedHtml: null, lastResult: null }, realHeadless);
		const result = await tools.run_demo!.execute("run", {});
		const output = JSON.stringify(result);
		assert.doesNotMatch(output, /private|EACCES|Chrome launch failed/);
		assert.match(output, /HEADLESS ERROR/);
		const diagnostics = log.mock.calls.map(call => call.arguments.map(String).join(" ")).join("\n");
		assert.ok(diagnostics.includes(helperPath), diagnostics);
		assert.ok(diagnostics.includes(stderr), diagnostics);
	} finally {
		restoreVersion();
		mock.restoreAll();
		syncBuiltinESMExports();
	}
});

/** Production entry point, with only process/CDP transport mocked. No process,
 * browser, DNS lookup or socket is actually opened by this fixture. */
function lifecycleFixture() {
	const restoreVersion = mockElectronVersion();
	const killed: number[] = [];
	const spawned = deferred(), heldLoad = deferred(), releaseLoad = deferred();
	let pauseHandshake = false, connections = 0;
	const helpers: ReturnType<typeof makeHelper>[] = [];
	function makeHelper(id: number) {
		let liveDocument = false, guarded = false;
		const owner = { alive: true, failRetirement: false, holdNextLoad: false, missingPage: false };
		const pipeInput = new PassThrough();
		const pipeOutput = new PassThrough();
		const proc = Object.assign(new EventEmitter(), {
			stdio: [null, null, null, pipeInput, pipeOutput, null],
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			stdout: new EventEmitter(), stderr: new EventEmitter(),
			kill: () => { killed.push(id); owner.alive = false; proc.exitCode = 0; return true; },
		});
		const client = new EventEmitter();
		const page = Object.assign(new EventEmitter(), {
			mainFrame: () => ({ client }),
			target: () => ({ type: () => "page" }), url: () => "about:blank",
			$: async () => ({ contentFrame: async () => ({}), dispose: async () => {} }),
			setRequestInterception: async (enabled: boolean) => { guarded = enabled; },
			setContent: async () => {
				assert.equal(owner.alive, true);
				assert.equal(guarded, true);
				liveDocument = true;
				if (owner.holdNextLoad) { owner.holdNextLoad = false; heldLoad.resolve(); await releaseLoad.promise; }
			},
			goto: async () => {
				if (!owner.alive) throw new Error(`dead helper ${id}: goto`);
				if (liveDocument && owner.failRetirement) throw new Error(`owned retirement failure ${id}`);
				liveDocument = false;
			},
		});
		const browser = Object.assign(new EventEmitter(), {
			get connected() { return owner.alive; },
			pages: async () => {
				if (!owner.alive) throw new Error(`dead helper ${id}: pages`);
				return owner.missingPage ? [] : [page];
			},
		});
		const handshake = () => proc.emit("message", "browser-service-ready");
		return { id, owner, proc, page, browser, handshake, pipeInput, pipeOutput, guarded: () => guarded };
	}
	mock.method(childProcess, "spawn", ((_binary: string, args: string[], options: { stdio: string[] }) => {
		assert.ok(args.includes("--remote-debugging-pipe"));
		assert.ok(!args.some(arg => arg.startsWith("--remote-debugging-port")));
		assert.deepEqual(options.stdio.slice(3), ["pipe", "pipe", "ipc"]);
		const helper = makeHelper(helpers.length + 1);
		helpers.push(helper);
		spawned.resolve();
		if (!pauseHandshake) queueMicrotask(helper.handshake);
		return helper.proc;
	}) as unknown as typeof childProcess.spawn);
	syncBuiltinESMExports();
	mock.method(puppeteer, "connect", async (options: Parameters<typeof puppeteer.connect>[0]) => {
		connections++;
		const helper = helpers.at(-1)!;
		assert.ok(options.transport);
		assert.equal(options.browserWSEndpoint, undefined);
		const outgoing: Buffer[] = [];
		helper.pipeInput.on("data", data => outgoing.push(data));
		options.transport.send('{"id":1}');
		assert.equal(Buffer.concat(outgoing).toString(), '{"id":1}\0');
		const received = new Promise(resolve => { options.transport!.onmessage = resolve; });
		helper.pipeOutput.write('{"id":1');
		helper.pipeOutput.write('}\0');
		assert.equal(await received, '{"id":1}');
		return helper.browser as unknown as Browser;
	});

	return {
		helpers, killed, spawned, heldLoad, releaseLoad, connections: () => connections,
		pauseHandshake() { pauseHandshake = true; },
		releaseHandshakes() { pauseHandshake = false; for (const helper of helpers) helper.handshake(); },
		dispose() {
			// Mark mocks dead before restoring spawn: the next test must not reuse
			// this fixture's module-global helper, or start a real process.
			for (const helper of helpers) {
				helper.owner.alive = false;
				helper.proc.exitCode = 0;
				helper.proc.emit("exit", 0, null);
			}
			restoreVersion();
			mock.restoreAll(); syncBuiltinESMExports();
		},
	};
}

it("replaces a signal-terminated helper before the next demo connects", async () => {
	const fixture = lifecycleFixture();
	try {
		assert.equal((await realHeadless.runDemo("<p>first</p>", { settleMs: 0 })).ok, true);
		const original = fixture.helpers[0]!;
		assert.equal(fixture.connections(), 1);
		original.owner.alive = false;
		original.proc.signalCode = "SIGKILL";
		original.proc.emit("exit", null, "SIGKILL");
		assert.equal((await realHeadless.runDemo("<p>next</p>", { settleMs: 0 })).ok, true);
		assert.equal(fixture.helpers.length, 2);
		assert.equal(fixture.connections(), 2);
	} finally { fixture.dispose(); }
});

it("discards a disconnected pipe and replaces a helper with no page", async () => {
	const fixture = lifecycleFixture();
	mock.method(puppeteer, "launch", async () => { throw new Error("No fallback browser"); });
	mock.method(console, "error", () => {});
	try {
		const run = () => realHeadless.runDemo("<p>demo</p>", { settleMs: 0 });
		assert.equal((await run()).ok, true);
		const first = fixture.helpers[0]!;
		first.browser.emit("disconnected");
		assert.deepEqual(fixture.killed, [1]);
		assert.equal((await run()).ok, true);
		const second = fixture.helpers[1]!;
		second.owner.missingPage = true;
		await assert.rejects(run(), /No browser available/);
		assert.deepEqual(fixture.killed, [1, 2]);
		assert.equal((await run()).ok, true);
	} finally { fixture.dispose(); }
});

it("a queued production demo acquires a fresh helper after the active helper cannot retire", { timeout: 5_000 }, async () => {
	const fixture = lifecycleFixture();
	try {
		assert.equal((await realHeadless.runDemo("<p>warm</p>", { settleMs: 0 })).ok, true);
		const original = fixture.helpers[0]!;
		original.owner.failRetirement = true;
		original.owner.holdNextLoad = true;
		const first = realHeadless.runDemo("<p>failed retirement</p>", { settleMs: 0 });
		await fixture.heldLoad.promise;
		const second = realHeadless.runDemo("<p>queued success</p>", { settleMs: 0 });
		// Drain cached-import microtasks while the first document is explicitly
		// held; the queue must not acquire/capture another Browser yet.
		await setImmediate();
		const acquiredWhileHeld = fixture.connections();
		fixture.releaseLoad.resolve();
		const [failed, next] = await Promise.allSettled([first, second]);
		assert.equal(failed.status, "rejected");
		assert.match((failed as PromiseRejectedResult).reason.message, /Could not retire/);
		assert.equal(next.status, "fulfilled", "queued work must not retain the killed Browser");
		assert.equal((next as PromiseFulfilledResult<{ ok: boolean }>).value.ok, true);
		assert.equal(acquiredWhileHeld, 1, "both jobs share the owned pipe");
		assert.deepEqual(fixture.killed, [1]);
		assert.equal(original.owner.alive, false, "the unretired original helper is discarded");
		assert.equal(original.guarded(), true);
		assert.equal(original.page.listenerCount("request"), 1, "guard remains until the failed helper is killed");
		assert.equal(fixture.helpers.length, 2);
		assert.equal(fixture.helpers[1]!.owner.alive, true);
		assert.equal(fixture.helpers[1]!.guarded(), false);
		assert.equal(fixture.helpers[1]!.page.listenerCount("request"), 0);
	} finally { fixture.dispose(); }
});

it("concurrent cold-start production demos cannot replace the helper whose retirement fails", { timeout: 5_000 }, async () => {
	const fixture = lifecycleFixture();
	fixture.pauseHandshake();
	try {
		const first = realHeadless.runDemo("<p>cold failing helper</p>", { settleMs: 0 });
		await fixture.spawned.promise;
		const original = fixture.helpers[0]!;
		original.owner.failRetirement = true;
		const second = realHeadless.runDemo("<p>cold queued success</p>", { settleMs: 0 });
		await setImmediate();
		const spawnedBeforeHandshake = fixture.helpers.length;
		fixture.releaseHandshakes();
		const [failed, next] = await Promise.allSettled([first, second]);
		assert.equal(failed.status, "rejected");
		assert.match((failed as PromiseRejectedResult).reason.message, /Could not retire/);
		assert.equal(next.status, "fulfilled", "the queued job must start on its own fresh helper");
		assert.equal((next as PromiseFulfilledResult<{ ok: boolean }>).value.ok, true);
		assert.equal(spawnedBeforeHandshake, 1, "cold acquisition itself must be inside the page queue");
		assert.deepEqual(fixture.killed, [1], "never kill a later helper instead of the failed document's owner");
		assert.equal(original.owner.alive, false, "no original unretired helper remains alive");
		assert.equal(original.guarded(), true);
		assert.equal(original.page.listenerCount("request"), 1);
		assert.equal(fixture.helpers.length, 2);
		assert.equal(fixture.helpers[1]!.owner.alive, true);
		assert.equal(fixture.helpers[1]!.guarded(), false);
		assert.equal(fixture.helpers[1]!.page.listenerCount("request"), 0);
	} finally { fixture.dispose(); }
});
