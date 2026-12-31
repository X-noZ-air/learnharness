/**
 * Import the demo dependency graph from ONLY a standalone payload. With --browser,
 * also drive the packaged app's own --browser-service (never system Chrome).
 * No server, model, keys, installed app UI, or production diagnostic route needed.
 *
 * node scripts/smoke-demo-runtime.mjs --standalone <dir> [--runtime <electron binary> --browser | --standalone-browser]
 * --runtime defaults to host Node for the import-only gate.
 * --pdf also exercises the packaged PDF decoder and native canvas offline.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import http from "node:http";
import { createRequire, registerHooks } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @param {Record<string, string | undefined>} env @param {string} home @returns {Record<string, string | undefined>} */
export function probeEnv(env, home) {
	const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
		!/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key) &&
		!/^(AWS_|GOOGLE_|GCLOUD_|CLOUDSDK_|AZURE_|ANTHROPIC_|OPENAI_|OPENROUTER_|GEMINI_)/.test(key) &&
		!["NODE_OPTIONS", "NODE_PATH", "LH_DEV_URL", "ELECTRON_RUN_AS_NODE"].includes(key)));
	return {
		...clean,
		HOME: home, USERPROFILE: home,
		APPDATA: path.join(home, "config"), LOCALAPPDATA: path.join(home, "local"),
		XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"),
		LH_DATA_DIR: path.join(home, "data"), LH_AUTH_FILE: path.join(home, "auth.json"),
		LH_IGNORE_ENV_KEYS: "1", NODE_ENV: "production",
	};
}

// Keep fetch's nested cause (including AggregateError socket failures), but
// never dump arbitrary error properties such as request headers or environment.
export function formatProbeError(error, depth = 0) {
	if (depth > 5) return "[cause chain truncated]";
	if (!error || typeof error !== "object") return String(error);
	const lines = [typeof error.stack === "string" ? error.stack : `${error.name ?? "Error"}: ${error.message ?? "unknown error"}`];
	for (const field of ["code", "errno", "syscall", "address", "port"]) {
		if (["string", "number"].includes(typeof error[field])) lines.push(`${field}: ${error[field]}`);
	}
	if (error.cause !== undefined) lines.push(`cause: ${formatProbeError(error.cause, depth + 1)}`);
	if (Array.isArray(error.errors)) {
		for (const nested of error.errors.slice(0, 8)) lines.push(`aggregate: ${formatProbeError(nested, depth + 1)}`);
	}
	return lines.join("\n");
}

export function verifyDemoRuntime(standalone, runtime = process.execPath, browserFlag = undefined, { pdf = false } = {}) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "lh-demo-runtime-"));
	let payload = path.resolve(standalone);
	try {
		fs.writeFileSync(path.join(home, "auth.json"), "{}\n", { mode: 0o600 });
		const env = probeEnv(process.env, home);
		if (browserFlag === "--standalone-browser") {
			const isolated = path.join(home, "standalone");
			fs.cpSync(payload, isolated, { recursive: true, verbatimSymlinks: true });
			payload = isolated;
			delete env.DISPLAY;
			delete env.WAYLAND_DISPLAY;
		} else {
			env.ELECTRON_RUN_AS_NODE = "1";
		}
		const result = spawnSync(runtime, [fileURLToPath(import.meta.url), "--probe", payload, ...(browserFlag ? [browserFlag] : []), ...(pdf ? ["--pdf"] : [])], {
			cwd: pdf ? payload : home,
			env,
			encoding: "utf8", timeout: browserFlag === "--standalone-browser" ? 120_000 : 60_000, maxBuffer: 128 * 1024,
		});
		if (result.status !== 0 || result.error) {
			throw new Error(`demo runtime probe failed (${result.error?.message ?? result.status}):\n${result.stdout ?? ""}${result.stderr ?? ""}`);
		}
		if (pdf) assert.match(result.stdout, /packaged PDF render passed/, "PDF runtime probe exited without proof");
		process.stdout.write(result.stdout);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
}

// Exercise the real PDF.js legacy entry and its lazy relative worker from
// the curated payload, not the source checkout or the package's default main.
async function renderPayloadPdf(root, { pdfEntry, worker, canvasEntry }, inside, loaded, require) {
	assert.equal(fs.realpathSync(process.cwd()), root, "PDF runtime must use the payload cwd");
	assert.equal(process.env.NODE_PATH, undefined, "PDF runtime must not inherit NODE_PATH");
	const fonts = path.join(root, "node_modules", "pdfjs-dist", "standard_fonts");
	const wasm = path.join(root, "node_modules", "pdfjs-dist", "wasm");
	inside(fonts);
	inside(wasm);
	inside(path.join(wasm, "jbig2.wasm"));
	let networkAttempts = 0;
	const fetch = globalThis.fetch;
	globalThis.fetch = async () => {
		networkAttempts++;
		throw new Error("PDF runtime probe must not fetch from the network");
	};
	let task;
	try {
		const pdfjs = await import(pathToFileURL(pdfEntry).href);
		const { createCanvas } = require(canvasEntry);
		// The input is the existing synthetic 64×64 CCITT G4 test fixture;
		// only its bytes (not any checkout modules) enter the payload probe.
		const data = new Uint8Array(fs.readFileSync(new URL("../tests/fixtures/scanned-ccitt.pdf", import.meta.url)));
		task = pdfjs.getDocument({ data, standardFontDataUrl: fonts + "/", wasmUrl: wasm + "/", verbosity: 0 });
		const doc = await task.promise;
		assert.equal(doc.numPages, 1);
		const page = await doc.getPage(1);
		const viewport = page.getViewport({ scale: 1 });
		assert.equal(viewport.width, 64);
		assert.equal(viewport.height, 64);
		const canvas = createCanvas(viewport.width, viewport.height);
		const context = canvas.getContext("2d");
		await page.render({ canvas, canvasContext: context, viewport }).promise;
		assert.ok(loaded.has(pathToFileURL(worker).href), "PDF.js did not load its payload fake worker");
		assert.ok(context.getImageData(32, 32, 1, 1).data[0] < 20, "scanned black square missing from packaged PDF render");
		assert.ok(context.getImageData(2, 2, 1, 1).data[0] > 240, "packaged PDF page margin is not white");
		assert.equal(networkAttempts, 0, "PDF runtime attempted a network fetch");
	} finally {
		try { await task?.destroy(); } finally { globalThis.fetch = fetch; }
	}
	console.log("[smoke-demo-runtime] packaged PDF render passed: legacy entry, fake worker and native canvas confined to payload; scan pixels verified offline");
}

async function importPayload(standalone, pdf = false) {
	const root = fs.realpathSync(standalone);
	const inside = (file) => {
		const relative = path.relative(root, fs.realpathSync(file));
		assert.ok(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
			`dependency escaped standalone payload: ${file}`);
	};
	const require = createRequire(path.join(root, "server.js"));
	const entry = require.resolve("puppeteer-core");
	inside(entry); // require.resolve must not silently fall back to checkout node_modules.
	const pdfEntries = pdf ? {
		pdfEntry: require.resolve("pdfjs-dist/legacy/build/pdf.mjs"),
		worker: require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs"),
		canvasEntry: require.resolve("@napi-rs/canvas"),
	} : null;
	if (pdfEntries) for (const file of Object.values(pdfEntries)) inside(file);
	// Install the hooks after the entry lookups, so loaded includes the
	// actual evaluation of the lazily imported PDF worker.
	const loaded = new Set();
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			const result = nextResolve(specifier, context);
			if (result.url.startsWith("file:")) {
				inside(fileURLToPath(result.url));
				loaded.add(result.url);
			} else {
				assert.ok(result.url.startsWith("node:"), `unexpected dependency URL: ${result.url}`);
			}
			return result;
		},
	});
	try {
		const { default: puppeteer } = await import(pathToFileURL(entry).href);
		assert.equal(typeof puppeteer.connect, "function");
		console.log(`[smoke-demo-runtime] puppeteer-core import ok; ${loaded.size} modules confined to ${root}`);
		if (pdfEntries) await renderPayloadPdf(root, pdfEntries, inside, loaded, require);
		return { puppeteer, hooks };
	} catch (error) {
		hooks.deregister();
		throw error;
	}
}

// Explicit IPC disconnect can omit ChildProcess 'close' even after Electron
// exits. Wait for actual exit, boundedly; never infer shutdown intent from
// Node's automatic stdin cleanup after an unexpected child exit.
/** @returns {Promise<{code: number | null, signal: NodeJS.Signals | null, requested: boolean}>} */
export async function stopBrowserService(helper) {
	if (!helper.pid || helper.exitCode !== null || helper.signalCode !== null) {
		return { code: helper.exitCode, signal: helper.signalCode, requested: false };
	}
	let onExit, onError;
	const exited = new Promise((resolve, reject) => {
		onExit = (code, signal) => resolve({ code, signal });
		onError = reject;
		helper.once("exit", onExit);
		helper.once("error", onError);
	});
	const wait = async (ms) => {
		let timer;
		try {
			return await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
		} finally { clearTimeout(timer); }
	};
	try {
		const requested = helper.connected;
		if (requested) {
			console.log("[smoke-demo-runtime] requesting parent IPC disconnect");
			helper.disconnect();
		}
		const result = await wait(5000);
		if (!result) {
			helper.kill("SIGKILL");
			if (!await wait(3000)) throw new Error("browser-service did not exit after forced cleanup");
			throw new Error("browser-service did not exit after IPC disconnect; force-killed");
		}
		return { ...result, requested };
	} finally {
		helper.removeListener("exit", onExit);
		helper.removeListener("error", onError);
	}
}

async function browserProbe(puppeteer) {
	const home = process.env.HOME;
	const env = { ...process.env };
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.LH_DEV_URL;
	const { tsImport } = await import("tsx/esm/api");
	const { connectBrowserServicePipe, loadIsolatedPage, runDemoOnPage } = await tsImport("../src/agent/subagents/demo-browser.mts", import.meta.url);
	assert.ok(process.versions.electron, "--browser requires a packaged Electron --runtime binary");
	const helper = spawn(process.execPath, [
		"--browser-service", "--remote-debugging-pipe", `--user-data-dir=${path.join(home, "browser-profile")}`,
		"--disable-background-networking", "--disable-component-update", "--no-proxy-server",
		// Hosted Linux runners disallow Chromium's unprivileged sandbox.
		...(process.platform === "linux" ? ["--no-sandbox"] : []),
	], { cwd: home, env, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "ipc"] });
	let errors = "";
	helper.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-16_000); });
	let browser;
	let failed = false;
	try {
		browser = await connectBrowserServicePipe(helper, puppeteer);
		// Electron CDP has no Target.createTarget: use the helper's existing page.
		const pages = await browser.pages();
		const page = pages.find((candidate) => candidate.target().type() === "page");
		assert.ok(page, "browser-service has no page target");
		const failures = [];
		page.on("console", (msg) => { if (msg.type() === "error") failures.push(msg.text()); });
		page.on("pageerror", (err) => failures.push(String(err)));
		page.on("requestfailed", (req) => failures.push(`failed request: ${req.url()}`));
		const { frame, cleanup } = await loadIsolatedPage(page, '<!doctype html><meta charset="utf-8"><button id="increment">Increment</button><output id="count">0</output><script>document.querySelector("#increment").onclick = () => { document.querySelector("#count").textContent = "1"; };</script>');
		assert.equal(await frame.$eval("#count", (element) => element.textContent), "0");
		await frame.click("#increment");
		assert.equal(await frame.$eval("#count", (element) => element.textContent), "1");
		assert.deepEqual(failures, [], "demo console/page/network errors");
		// A demo must not be able to read local files.
		const canary = path.join(home, "canary.txt");
		fs.writeFileSync(canary, "lh-demo-canary\n");
		const leaked = await frame.evaluate(async (url) => {
			let fetchAttempted = false, xhrAttempted = false;
			const viaFetch = async () => { fetchAttempted = true; try { return (await (await fetch(url)).text()).includes("lh-demo-canary"); } catch { return false; } };
			const viaXhr = () => { xhrAttempted = true; try { const xhr = new XMLHttpRequest(); xhr.open("GET", url, false); xhr.send(); return xhr.responseText.includes("lh-demo-canary"); } catch { return false; } };
			const fetchRead = await viaFetch(), xhrRead = viaXhr();
			return { origin: location.origin, fetchAttempted, xhrAttempted, fetch: fetchRead, xhr: xhrRead };
		}, pathToFileURL(canary).href);
		assert.deepEqual(leaked, { origin: "null", fetchAttempted: true, xhrAttempted: true, fetch: false, xhr: false }, "active demo file-read attempts must be refused");
		failures.length = 0; // the blocked reads above log expected errors
		await cleanup();
		assert.equal(page.url(), "about:blank");
		assert.equal(await page.$("iframe"), null, "demo frame was not cleared");
		assert.deepEqual(failures, [], "page reset console/page/network errors");
		const listeners = ["request", "console", "pageerror", "requestfailed"].map(event => page.listenerCount(event));
		let privateRequests = 0;
		const privateFixture = http.createServer((_request, response) => {
			privateRequests++;
			response.setHeader("access-control-allow-origin", "*");
			response.end("synthetic-session-canary");
		});
		await new Promise(resolve => privateFixture.listen(0, "127.0.0.1", resolve));
		try {
			const fixtureScript = `data:text/javascript;base64,${Buffer.from("window.ownedDependency = 42;").toString("base64")}`;
			const good = () => runDemoOnPage(page, `<script src="${fixtureScript}"></script><button id="owned">owned</button>`, {
				settleMs: 20, probe: '({ origin: location.origin, dependency: window.ownedDependency, button: !!document.querySelector("#owned"), previous: typeof window.previous })',
			});
			assert.deepEqual(await good(), { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true,
				probeResult: { origin: "null", dependency: 42, button: true, previous: "undefined" } });
			const origin = `http://127.0.0.1:${privateFixture.address().port}`;
			const chatURL = `${origin}/api/chats/fixture`;
			const navigationURL = `${origin}/navigation`;
			const privateRun = await runDemoOnPage(page,
				`<iframe src="${navigationURL}"></iframe><script>window.fixtureRead = fetch(${JSON.stringify(chatURL)}).then(response => response.text(), () => "blocked");</script>`,
				{ settleMs: 20, probe: "window.fixtureRead" });
			assert.equal(privateRun.probeResult, "blocked");
			assert.equal(privateRun.ok, false);
			assert.ok(privateRun.failedRequests.some(value => value.startsWith(navigationURL)));
			const popupRun = await runDemoOnPage(page,
				`<a id="new-window" target="_blank" href="${navigationURL}">Open</a><script>window.popupBlocked = window.open(${JSON.stringify(navigationURL)}) === null; document.querySelector("#new-window").click();</script>`,
				{ settleMs: 20, probe: "window.popupBlocked" });
			assert.equal(popupRun.probeResult, true);
			assert.equal((await browser.pages()).length, pages.length, "the demo must not create another page");
			assert.equal(privateRequests, 0, "demo requests must never reach the private fixture");
			const broken = await runDemoOnPage(page, '<script>window.previous = 1; console.error("owned console failure"); throw new Error("owned page failure")</script>', { settleMs: 20, probe: '(() => { throw new Error("owned probe failure") })()' });
			assert.equal(broken.ok, false);
			assert.ok(broken.consoleErrors.some(value => value.includes("owned console failure")));
			assert.ok(broken.pageErrors.some(value => value.includes("owned page failure")));
			assert.ok(broken.pageErrors.some(value => value.includes("owned probe failure")));
			const failing = new Proxy(page, { get(target, key) {
				if (key === "setContent") return async () => { throw new Error("owned load failure"); };
				const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value;
			} });
			await assert.rejects(loadIsolatedPage(failing, "<p>failure</p>"), /owned load failure/);
			assert.equal(page.url(), "about:blank");
			assert.equal((await good()).ok, true, "clean reuse after load/page/probe failure");
			assert.deepEqual(["request", "console", "pageerror", "requestfailed"].map(event => page.listenerCount(event)), listeners, "no production listeners survive retirement");
		} finally { await new Promise(resolve => privateFixture.close(resolve)); }
		console.log("[smoke-demo-runtime] production loader: opaque origin, file/private requests blocked, dependency/probe/error handling and guarded reuse passed");
	} catch (err) {
		failed = true;
		throw new Error(`browser-service probe failed at local CDP/browser interaction\n--- browser-service stderr ---\n${errors}`, { cause: err });
	} finally {
		try {
			const { code, signal, requested } = await stopBrowserService(helper);
			if (requested) console.log(`[smoke-demo-runtime] observed helper exit after requested IPC disconnect: code=${code}, signal=${signal} (no resident helper)`);
			else console.log(`[smoke-demo-runtime] helper already exited/disconnected before cleanup: code=${code}, signal=${signal}; no shutdown requested`);
			if (!failed) {
				assert.ok(requested, "browser-service exited/disconnected before requested cleanup");
				assert.deepEqual({ code, signal }, { code: 0, signal: null }, "browser-service shutdown failed");
			}
		} catch (error) {
			if (!failed) throw error;
			console.error(`[smoke-demo-runtime] cleanup also failed: ${formatProbeError(error)}`);
		} finally {
			await browser?.disconnect();
		}
	}
}

async function main() {
	const args = process.argv.slice(2);
	if (args[0] === "--probe") {
		const { puppeteer, hooks } = await importPayload(args[1], args.includes("--pdf"));
		hooks.deregister();
		if (args.includes("--standalone-browser")) {
			const { standaloneDemoSmoke } = await import("./lib/standalone-demo-smoke.mjs");
			await standaloneDemoSmoke(args[1]);
		}
		if (args.includes("--browser")) await browserProbe(puppeteer);
		return;
	}
	const value = (name, fallback) => {
		const index = args.indexOf(name);
		if (index < 0) return fallback;
		assert.ok(args[index + 1] && !args[index + 1].startsWith("--"), `${name} requires a path`);
		return path.resolve(args[index + 1]);
	};
	const browserFlag = args.find(arg => arg === "--browser" || arg === "--standalone-browser");
	verifyDemoRuntime(value("--standalone", path.resolve(import.meta.dirname, "../.next/standalone")), value("--runtime", process.execPath), browserFlag, { pdf: args.includes("--pdf") });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => { console.error(`[smoke-demo-runtime] FAIL: ${formatProbeError(err)}`); process.exitCode = 1; });
}
