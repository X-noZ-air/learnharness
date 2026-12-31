import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { CDPEvents, CDPSession, Frame } from "puppeteer-core";
import { demoProxySwitches, isPublicDemoTarget } from "./demo-proxy.mts";

export interface DemoRunResult {
	/** console.error / console messages of type "error". */
	consoleErrors: string[];
	/** Uncaught exceptions (window.onerror / unhandled rejections). */
	pageErrors: string[];
	/** Network requests that failed (CDN scripts that didn't load, …). */
	failedRequests: string[];
	/** Value of the optional probe expression, when requested and successful. */
	probeResult?: unknown;
	/** True when nothing above recorded anything. */
	ok: boolean;
}

export interface RunDemoOptions {
	/** How long to let the page settle (animations, async CDN loads) — default 2s. */
	settleMs?: number;
	/** Optional JS expression evaluated in the page after settling; its value
	 * is returned to the builder so it can assert on internal state. */
	probe?: string;
}

// ─── Chrome resolution ───────────────────────────────────────────────────────

const CHROME_CANDIDATES = [
	...(process.platform === "win32" ? [
		path.join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
		path.join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
		...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")] : []),
	] : []),
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
];

export function resolveChromeExecutablePath(): string | null {
	const candidates = [process.env.CHROME_PATH, ...CHROME_CANDIDATES].filter(
		(p): p is string => typeof p === "string" && p.length > 0,
	);
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate)) return candidate;
		} catch {
			/* not readable — try the next */
		}
	}
	return null;
}

export const NO_CHROME_MESSAGE = "No browser available to test demos.";

// ─── The app's own Chromium as a browser service (Wave E stage 3) ────────────
/** Spawn env sanitizer (pure; exported for tests): the helper must run as a
 *  FULL Electron app — ELECTRON_RUN_AS_NODE must not leak — and must not
 *  inherit the dev-shell userData redirect. */
export function browserServiceSpawnEnv(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = { ...env };
	delete out.ELECTRON_RUN_AS_NODE;
	delete out.LH_DEV_URL;
	// The artifact renderer is not an authorized app API client.
	delete out.LH_DESKTOP_API_SECRET;
	delete out.LH_DESKTOP_SERVER;
	return out;
}

export interface ElectronRuntime {
	/** The Electron executable. */
	binary: string;
	/** The directory holding node_modules/electron: the app Electron must be
	 *  pointed at, since flagless it would open Electron's default app. */
	appDir: string;
}

/** Locate the Electron runtime shipped as a package, without executing it.
 *  Walks up from `startDir` for node_modules/electron and reads the `path.txt`
 *  its installer wrote. Deliberately NOT `require("electron")`: the bundler
 *  inlines that package's index.js into the server chunks, whose first act on
 *  a missing binary is a runtime download (pure; exported for tests). */
export function findElectronRuntime(startDir: string): ElectronRuntime | null {
	for (let dir = path.resolve(startDir); ; dir = path.dirname(dir)) {
		const pkg = path.join(dir, "node_modules", "electron");
		try {
			const relative = fs.readFileSync(path.join(pkg, "path.txt"), "utf8").trim();
			const binary = path.join(pkg, "dist", relative);
			if (relative && fs.statSync(binary).isFile()) return { binary, appDir: dir };
		} catch {
			/* no package here, or no downloaded binary — keep climbing */
		}
		if (path.dirname(dir) === dir) return null;
	}
}

/** Command-line switches for the helper (pure; exported for tests). On Linux
 *  the helper owns only a hidden window, so it runs on Chromium's headless
 *  display backend: a server has no X/Wayland session, and without this
 *  Electron exits at startup with "Missing X server or $DISPLAY". The process
 *  sandbox is never switched off here. */
export function helperSwitches(platform: string = process.platform): string[] {
	return platform === "linux" ? ["--ozone-platform=headless"] : [];
}

/** The helper runtime. Inside the packaged app the server runs under
 *  ELECTRON_RUN_AS_NODE so process.execPath IS the app binary and needs no app
 *  argument. A plain-Node server (dev, the browser-hosted Linux standalone)
 *  uses the Electron runtime beside its code. */
export function browserServiceRuntime(): { binary: string; appArgs: string[] } | null {
	if (process.versions.electron) return { binary: process.execPath, appArgs: ["--browser-service", "--remote-debugging-pipe", ...helperSwitches()] };
	// The bundler may rewrite import.meta.url to a virtual path, so anchor on
	// the running server first: a standalone's server.js chdirs into its own
	// directory, and its entry script sits there.
	const anchors: Array<string | null> = [process.cwd(), process.argv[1] ? path.dirname(process.argv[1]) : null];
	try {
		anchors.push(path.dirname(fileURLToPath(import.meta.url)));
	} catch {
		/* virtual module URL */
	}
	for (const anchor of anchors) {
		const runtime = anchor ? findElectronRuntime(anchor) : null;
		if (runtime) return { binary: runtime.binary, appArgs: [runtime.appDir, "--browser-service", "--remote-debugging-pipe", ...helperSwitches()] };
	}
	return null;
}

/** The helper binary, when this install has one. */
export function browserServiceBinary(): string | null {
	return browserServiceRuntime()?.binary ?? null;
}

const BROWSER_SERVICE_TIMEOUT_MS = 15_000;
/** Bounded, single-line description of a failed helper start (pure; exported
 *  for tests). */
export function describeBrowserServiceFailure(what: string, stderr: string): string {
	const tail = stderr.trim().split(/\r?\n/).slice(-3).join(" | ").slice(-400);
	const hint = /sandbox/i.test(tail)
		? " — the Chromium sandbox is unavailable to this process: the host must allow it for the Electron runtime (docs/werft-demo-helper.md, AppArmor)"
		: "";
	return (tail ? `${what} (${tail})` : what) + hint;
}

type ConnectedBrowserService = {
	browser: import("puppeteer-core").Browser;
	proc: import("node:child_process").ChildProcess;
};

let browserService: ConnectedBrowserService | null = null;

function discardBrowserService(helper: ConnectedBrowserService) {
	if (browserService !== helper) return;
	browserService = null;
	helper.proc.kill();
}

export async function connectBrowserServicePipe(
	proc: import("node:child_process").ChildProcess,
	puppeteer?: typeof import("puppeteer-core").default,
): Promise<import("puppeteer-core").Browser> {
	let stderr = "";
	proc.stderr?.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
	});
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer);
			proc.off("message", onMessage);
			proc.off("close", onClose);
		};
		const fail = (reason: string) => {
			cleanup();
			reject(new Error(describeBrowserServiceFailure(reason, stderr)));
		};
		const onMessage = (message: unknown) => {
			if (message !== "browser-service-ready") return;
			cleanup();
			resolve();
		};
		const onClose = (code: number | null, signal: string | null) =>
			fail(`the browser helper exited during startup (${signal ?? `code ${code}`})`);
		const timer = setTimeout(() => fail("the browser helper did not become ready"), BROWSER_SERVICE_TIMEOUT_MS);
		proc.on("message", onMessage);
		proc.once("close", onClose);
		proc.once("error", error => fail(`the browser helper could not be started: ${error.message}`));
	});

	const { PipeTransport } = await import("puppeteer-core/internal/node/PipeTransport.js");
	const pipeWrite = proc.stdio[3];
	const pipeRead = proc.stdio[4];
	if (!pipeWrite || !pipeRead || !("write" in pipeWrite) || !("read" in pipeRead)) {
		throw new Error("Browser helper DevTools pipes are unavailable");
	}
	const transport = new PipeTransport(pipeWrite, pipeRead, () => undefined);
	try {
		const client = puppeteer ?? (await import("puppeteer-core")).default;
		return await client.connect({ transport, defaultViewport: null, protocolTimeout: 10_000 });
	} catch (error) {
		transport.close();
		throw new Error(describeBrowserServiceFailure(String(error), stderr), { cause: error });
	}
}

async function connectBrowserService(): Promise<ConnectedBrowserService | null> {
	if (browserService?.browser.connected && browserService.proc.exitCode === null && browserService.proc.signalCode === null) {
		return browserService;
	}
	if (browserService) discardBrowserService(browserService);
	const runtime = browserServiceRuntime();
	if (!runtime) return null;
	const { spawn } = await import("node:child_process");
	const proc = spawn(/* turbopackIgnore: true */ runtime.binary, [...runtime.appArgs, ...await demoProxySwitches()], {
		env: browserServiceSpawnEnv(process.env) as NodeJS.ProcessEnv,
		stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "ipc"],
	});
	try {
		const browser = await connectBrowserServicePipe(proc);
		const helper = { browser, proc };
		browserService = helper;
		proc.once("exit", () => { if (browserService === helper) browserService = null; });
		browser.once("disconnected", () => discardBrowserService(helper));
		return helper;
	} catch (error) {
		proc.kill();
		throw error;
	}
}

/** Serialize acquisition, page use and invalidation together: the helper owns
 * ONE page target. Queued jobs must acquire after the previous job retires or
 * discards its helper, never capture a Browser while a handshake is pending. */
let helperPageChain: Promise<unknown> = Promise.resolve();

async function withBrowserPage<T>(fn: (page: import("puppeteer-core").Page) => Promise<T>): Promise<T> {
	// Helper first (owner ruling 2026-10-10: the app's own Chromium primary,
	// system Chrome fallback) — deterministic across users, zero install.
	const run = async (): Promise<{ value: T } | null> => {
		let helper: ConnectedBrowserService | null = null;
		let page: import("puppeteer-core").Page;
		try {
			helper = await connectBrowserService();
			if (!helper) return null;
			const target = (await helper.browser.pages()).find((p) => p.target().type() === "page");
			if (!target) throw new Error("browser service: no page target");
			page = target;
		} catch (error) {
			if (helper) discardBrowserService(helper);
			console.error("[demo] Browser helper startup failed", error);
			return null;
		}
		try {
			return { value: await fn(page) };
		} catch (error) {
			if (error instanceof IsolatedPageCleanupError) discardBrowserService(helper);
			throw error;
		}
	};
	const next = helperPageChain.then(run, run);
	helperPageChain = next.catch(() => {});
	const result = await next;
	if (result) return result.value;

	// Chrome fallback: per-job launch, close on the way out (old semantics).
	let browser: import("puppeteer-core").Browser | undefined;
	let profile: string | undefined;
	try {
		let page: import("puppeteer-core").Page;
		try {
			const puppeteer = (await import("puppeteer-core")).default;
			const executablePath = resolveChromeExecutablePath();
			// Chrome reads the WebRTC policy from its profile preferences.
			profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lh-demo-chrome-"));
			const defaultProfile = path.join(profile, "Default");
			await fs.promises.mkdir(defaultProfile);
			await fs.promises.writeFile(path.join(defaultProfile, "Preferences"), JSON.stringify({
				webrtc: { ip_handling_policy: "disable_non_proxied_udp" },
			}));
			browser = await puppeteer.launch({
				headless: true,
				pipe: true,
				userDataDir: profile,
				...(executablePath ? { executablePath } : { channel: "chrome" as const }),
				args: ["--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", ...await demoProxySwitches()],
			});
			page = await browser.newPage();
		} catch (error) {
			console.error("[demo] System browser startup failed", error);
			throw new Error(NO_CHROME_MESSAGE);
		}
		return await fn(page);
	} finally {
		await browser?.close().catch(() => {});
		if (profile) await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 3 });
	}
}

// ─── Isolated page loading ───────────────────────────────────────────────────
// Demo HTML is model output, so it is untrusted.
// They load in memory on about:blank, which gives the document an opaque
// origin like the learner's sandboxed iframe. A file:// document could read
// any local file. As a second layer, requests for any other scheme (file:
// included) are aborted while the page is loaded.

const ISOLATED_PAGE_SCHEMES = new Set(["http:", "https:", "data:", "blob:", "about:"]);
export function isIsolatedPageRequestAllowed(url: string): boolean {
	try {
		const target = new URL(url);
		if (!ISOLATED_PAGE_SCHEMES.has(target.protocol)) return false;
		if (target.protocol !== "http:" && target.protocol !== "https:") return true;
		return isPublicDemoTarget(target);
	} catch {
		return false;
	}
}

type IsolatedPage = Pick<
	import("puppeteer-core").Page,
	"url" | "goto" | "setContent" | "setRequestInterception" | "on" | "off" | "$"
>;

class IsolatedPageCleanupError extends Error {}

/** Load untrusted markup in memory with the request filter on. Cleanup first
 * retires the document under that same guard, then disables interception.
 * If retirement fails, leave the guard installed and discard the helper. */
export async function loadIsolatedPage(page: IsolatedPage, html: string) {
	const onRequest = (request: import("puppeteer-core").HTTPRequest) => {
		const decision = isIsolatedPageRequestAllowed(request.url()) ? request.continue() : request.abort("accessdenied");
		void decision.catch(() => {});
	};
	let retirement: Promise<void> | undefined;
	const cleanup = () => retirement ??= (async () => {
		try {
			await page.goto("about:blank", { timeout: 5_000 });
			await page.setRequestInterception(false);
			page.off("request", onRequest);
		} catch (error) {
			throw new IsolatedPageCleanupError("Could not retire the untrusted browser document", { cause: error });
		}
	})();
	try {
		page.on("request", onRequest);
		await page.setRequestInterception(true);
		// setContent retains the current origin; reset under the guard first.
		if (page.url() !== "about:blank") await page.goto("about:blank", { timeout: 5_000 });
		const srcdoc = html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
		await page.setContent(`<!doctype html><iframe sandbox="allow-scripts" style="position:fixed;inset:0;width:100%;height:100%;border:0" srcdoc="${srcdoc}"></iframe>`, { waitUntil: "load", timeout: 30_000 });
		const iframe = await page.$("iframe");
		if (!iframe) throw new Error("Demo frame is unavailable");
		try {
			return { frame: await iframe.contentFrame(), cleanup };
		} finally {
			await iframe.dispose();
		}
	} catch (err) {
		await cleanup();
		throw err;
	}
}

// ─── Demo execution ──────────────────────────────────────────────────────────

export async function runDemo(html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
	return withBrowserPage(page => runDemoOnPage(page, html, opts));
}

/** Production execution on an owned page; the packaged gate uses this same
 * function with its explicitly scratch-profiled helper target. */
export async function runDemoOnPage(page: import("puppeteer-core").Page, html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
	const settleMs = opts.settleMs ?? 2000;
	const consoleErrors: string[] = [];
	const pageErrors: string[] = [];
	const failedRequests: string[] = [];
	let probeResult: unknown;
	let probed = false;

	const onConsole = (msg: import("puppeteer-core").ConsoleMessage) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	};
	const onError = (err: unknown) => pageErrors.push(err instanceof Error ? err.message : String(err));
	const onFailed = (req: import("puppeteer-core").HTTPRequest) => failedRequests.push(`${req.url()} (${req.failure()?.errorText ?? "failed"})`);
	// Puppeteer's pageerror misses exceptions from out-of-process iframes.
	// Observe their existing CDP sessions before the demo starts executing.
	// Both browser paths use CDP, whose frames expose the existing session.
	const { client } = page.mainFrame() as Frame & { client: CDPSession };
	const frameSessions = new Set<CDPSession>();
	const onFrameError = ({ exceptionDetails }: CDPEvents["Runtime.exceptionThrown"]) => {
		pageErrors.push(exceptionDetails.exception?.description?.split("\n", 1)[0] ?? exceptionDetails.text);
	};
	const onFrameAttached = ({ sessionId, targetInfo }: CDPEvents["Target.attachedToTarget"]) => {
		if (targetInfo.type !== "iframe") return;
		const session = client.connection()?.session(sessionId);
		if (!session) return;
		frameSessions.add(session);
		session.on("Runtime.exceptionThrown", onFrameError);
		session.on("Target.attachedToTarget", onFrameAttached);
	};
	client.on("Target.attachedToTarget", onFrameAttached);
	page.on("console", onConsole);
	page.on("pageerror", onError);
	page.on("requestfailed", onFailed);
	try {
		let cleanup: (() => Promise<void>) | undefined;
		try {
			const isolated = await loadIsolatedPage(page, html);
			cleanup = isolated.cleanup;
			await new Promise((resolve) => setTimeout(resolve, settleMs));
			if (opts.probe) {
				try {
					probeResult = await isolated.frame.evaluate(opts.probe);
				} catch (err) {
					pageErrors.push(`probe failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				probed = true;
			}
		} catch (err) {
			if (err instanceof IsolatedPageCleanupError) throw err;
			pageErrors.push(err instanceof Error ? err.message : String(err));
		} finally {
			await cleanup?.();
		}
	} finally {
		client.off("Target.attachedToTarget", onFrameAttached);
		for (const session of frameSessions) {
			session.off("Runtime.exceptionThrown", onFrameError);
			session.off("Target.attachedToTarget", onFrameAttached);
		}
		page.off("console", onConsole);
		page.off("pageerror", onError);
		page.off("requestfailed", onFailed);
	}

	return {
		consoleErrors,
		pageErrors,
		failedRequests,
		...(probed ? { probeResult } : {}),
		ok: consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0,
	};
}
