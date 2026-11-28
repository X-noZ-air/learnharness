import * as fs from "node:fs";
import { BlockList, isIP } from "node:net";
import { hostname } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { standardFontsDir } from "./pdf-ops";
import { svgImageSource } from "../../../lib/svg-image-source";

/**
 * Verification engines for sub-agents: demos use the app's own Electron
 * browser-service via puppeteer-core, with system Chrome as fallback.
 * SVGs use only resvg; PDFs use pdfjs + Skia (no browser): only demo
 * execution depends on `available()` / `unavailableReason()`.
 * No extra Chromium is downloaded; a server that is not itself an Electron
 * process ships the Electron runtime in its payload (scripts/build-server.mjs).
 *
 * Chrome fallback resolution: CHROME_PATH first, then common macOS,
 * Windows and Linux install paths. `available()` is a cheap executable
 * check; the helper must still prove it can launch/connect at job time.
 *
 * Test seam: `headlessOverride.current` replaces the whole API (tests inject
 * a fake; nothing here touches a real browser). Builders call `getHeadless()`.
 */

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

export interface RenderSvgOptions {
	/** Annotation images keep strict native input: skip ordinary figure display repairs. */
	nativeOnly?: boolean;
	/** Viewport size — defaults to the SVG's width/height attrs, else 900×700. */
	width?: number;
	height?: number;
}

export interface RenderPdfOptions {
	/** Render DPI — 72 is 100% zoom; the skill's guidance is 100/150/200.
	 *  With fitLongSide it is the ceiling instead. */
	dpi?: number;
	/** Rasterize only this part of the page (fractions of the page as
	 *  displayed, after rotation, from the top-left corner). */
	crop?: PdfCrop;
	/** Scale so the rendered region's longer side is about this many pixels,
	 *  never above dpi. */
	fitLongSide?: number;
}

export interface PdfCrop {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface RenderedPdfPage {
	page: number;
	png: Buffer;
}

export interface HeadlessApi {
	/** True when a browser helper or Chrome is resolvable (cheap, no launch).
	 *  Concerns demo execution only; SVG and PDF rendering are native. */
	available(): boolean;
	/** Why not — for error messages (demo execution only). */
	unavailableReason(): string | null;
	/** Execute HTML in a browser, capture errors, optionally probe. */
	runDemo(html: string, opts?: RunDemoOptions): Promise<DemoRunResult>;
	/** Rasterize an SVG to a PNG buffer (for verify-by-looking). */
	renderSvg(svg: string, opts?: RenderSvgOptions): Promise<Buffer>;
	/** Render PDF pages to PNGs natively (pdfjs + Skia) for the pdf-reader. */
	renderPdfPages(pdfPath: string, pages: number[], opts?: RenderPdfOptions): Promise<RenderedPdfPage[]>;
}

/** Test seam — undefined in production. */
export const headlessOverride: { current?: HeadlessApi } = {};

export function getHeadless(): HeadlessApi {
	return headlessOverride.current ?? realHeadless;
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

const NO_CHROME_MESSAGE = "No browser available to test demos.";

// ─── The app's own Chromium as a browser service (Wave E stage 3) ────────────
// Demos execute JS and need a browser. PRIMARY: this very app's binary
// spawned with --browser-service (main.cjs boots a hidden window with a CDP
// port and prints "BROWSER_SERVICE_CDP <port>"). FALLBACK: system Chrome.
// A Node IPC channel owns its lifetime: parent death/disconnect quits the
// helper on every OS (Windows Electron stdin is synthetic EOF). No orphans.
// PDFs and SVGs never come here (native now).

/** Handshake line parser (pure; exported for tests). */
export function parseBrowserServiceLine(line: string): number | null {
	const m = line.match(/^BROWSER_SERVICE_CDP (\d+)$/);
	if (!m) return null;
	const port = Number(m[1]);
	return port >= 1 && port <= 65535 ? port : null;
}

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
	if (process.versions.electron) return { binary: process.execPath, appArgs: ["--browser-service", ...helperSwitches()] };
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
		if (runtime) return { binary: runtime.binary, appArgs: [runtime.appDir, "--browser-service", ...helperSwitches()] };
	}
	return null;
}

/** The helper binary, when this install has one. */
export function browserServiceBinary(): string | null {
	return browserServiceRuntime()?.binary ?? null;
}

const BROWSER_SERVICE_TIMEOUT_MS = 15_000;
let browserServiceProc: import("node:child_process").ChildProcess | null = null;

function discardBrowserService(proc: NonNullable<typeof browserServiceProc>) {
	if (browserServiceProc !== proc) return;
	browserServiceProc = null;
	proc.kill();
}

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

async function connectBrowserService(): Promise<ConnectedBrowserService> {
	const puppeteer = (await import("puppeteer-core")).default;
	const { spawn } = await import("node:child_process");
	let port: number | null = null;
	let proc = browserServiceProc;

	if (proc && proc.exitCode === null && proc.signalCode === null) {
		// Helper alive from a previous run — reuse its endpoint.
		port = (proc as { __cdpPort?: number }).__cdpPort ?? null;
	}
	if (port === null) {
		const runtime = browserServiceRuntime();
		if (!runtime) throw new Error("No Electron runtime beside the server");
		proc = spawn(runtime.binary, runtime.appArgs, {
			// Cast: the sanitizer is pure over a loose record; NODE_ENV is
			// always present in a real process.env.
			env: browserServiceSpawnEnv(process.env) as NodeJS.ProcessEnv,
			stdio: ["ignore", "pipe", "pipe", "ipc"] as const,
		});
		browserServiceProc = proc;
		const startingProc = proc;
		startingProc.once("exit", () => {
			if (browserServiceProc === startingProc) browserServiceProc = null;
		});
		let stderr = "";
		startingProc.stderr?.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
		});
		try {
			port = await new Promise<number>((resolve, reject) => {
				let buf = "";
				const fail = (reason: string) => {
					clearTimeout(timer);
					reject(new Error(describeBrowserServiceFailure(reason, stderr)));
				};
				const timer = setTimeout(() => {
					fail(`the browser helper did not announce its endpoint within ${BROWSER_SERVICE_TIMEOUT_MS / 1000}s`);
				}, BROWSER_SERVICE_TIMEOUT_MS);
				const onData = (chunk: Buffer) => {
					buf += chunk.toString("utf8");
					for (const line of buf.split("\n")) {
						const endpoint = parseBrowserServiceLine(line);
						if (endpoint === null) continue;
						clearTimeout(timer);
						startingProc.stdout!.off("data", onData);
						resolve(endpoint);
						break;
					}
				};
				startingProc.stdout!.on("data", onData);
				startingProc.once("error", (error) => fail(`the browser helper could not be started: ${error.message}`));
				startingProc.once("close", (code, signal) => fail(`the browser helper exited during startup (${signal ?? `code ${code}`})`));
			});
		} catch (error) {
			discardBrowserService(startingProc);
			throw error;
		}
		(proc as { __cdpPort?: number }).__cdpPort = port;
	}

	if (!proc) throw new Error("Browser helper process is unavailable");
	try {
		const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5_000) });
		const info = (await version.json()) as { webSocketDebuggerUrl?: string };
		if (!info.webSocketDebuggerUrl) throw new Error("Browser helper did not provide a DevTools endpoint");
		const browser = await puppeteer.connect({
			browserWSEndpoint: info.webSocketDebuggerUrl,
			defaultViewport: null,
		});
		return { browser, proc };
	} catch (error) {
		discardBrowserService(proc);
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
		let helper: ConnectedBrowserService | undefined;
		try {
			let page: import("puppeteer-core").Page;
			try {
				helper = await connectBrowserService();
				const target = (await helper.browser.pages()).find((p) => p.target().type() === "page");
				if (!target) throw new Error("browser service: no page target");
				page = target;
			} catch (error) {
				if (helper) discardBrowserService(helper.proc);
				console.error("[demo] Browser helper startup failed", error);
				return null;
			}
			try {
				return { value: await fn(page) };
			} catch (error) {
				if (error instanceof IsolatedPageCleanupError) discardBrowserService(helper.proc);
				throw error;
			}
		} finally {
			if (helper) {
				try {
					await helper.browser.disconnect();
				} catch (error) {
					discardBrowserService(helper.proc);
					console.error("[demo] Browser helper disconnect failed", error);
				}
			}
		}
	};
	const next = helperPageChain.then(run, run);
	helperPageChain = next.catch(() => {});
	const result = await next;
	if (result) return result.value;

	// Chrome fallback: per-job launch, close on the way out (old semantics).
	let browser: import("puppeteer-core").Browser | undefined;
	try {
		let page: import("puppeteer-core").Page;
		try {
			const puppeteer = (await import("puppeteer-core")).default;
			const executablePath = resolveChromeExecutablePath();
			browser = await puppeteer.launch({
				headless: true,
				...(executablePath ? { executablePath } : { channel: "chrome" as const }),
				args: ["--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage"],
			});
			page = await browser.newPage();
		} catch (error) {
			console.error("[demo] System browser startup failed", error);
			throw new Error(NO_CHROME_MESSAGE);
		}
		return await fn(page);
	} finally {
		await browser?.close().catch(() => {});
	}
}

// ─── Isolated page loading ───────────────────────────────────────────────────
// Demo HTML is model output, so it is untrusted.
// They load in memory on about:blank, which gives the document an opaque
// origin like the learner's sandboxed iframe. A file:// document could read
// any local file. As a second layer, requests for any other scheme (file:
// included) are aborted while the page is loaded.

const ISOLATED_PAGE_SCHEMES = new Set(["http:", "https:", "data:", "blob:", "about:"]);
const PRIVATE_DEMO_ADDRESSES = new BlockList();
PRIVATE_DEMO_ADDRESSES.addSubnet("0.0.0.0", 8);
PRIVATE_DEMO_ADDRESSES.addSubnet("10.0.0.0", 8);
PRIVATE_DEMO_ADDRESSES.addSubnet("127.0.0.0", 8);
PRIVATE_DEMO_ADDRESSES.addSubnet("169.254.0.0", 16);
PRIVATE_DEMO_ADDRESSES.addSubnet("172.16.0.0", 12);
PRIVATE_DEMO_ADDRESSES.addSubnet("192.168.0.0", 16);
PRIVATE_DEMO_ADDRESSES.addAddress("::", "ipv6");
PRIVATE_DEMO_ADDRESSES.addAddress("::1", "ipv6");
PRIVATE_DEMO_ADDRESSES.addSubnet("fc00::", 7, "ipv6");
PRIVATE_DEMO_ADDRESSES.addSubnet("fe80::", 10, "ipv6");

function normalizeDemoHost(host: string): string {
	return host.trim().toLowerCase().replace(/^\[|\]$|\.$/g, "");
}

export function isIsolatedPageRequestAllowed(url: string): boolean {
	try {
		const target = new URL(url);
		if (!ISOLATED_PAGE_SCHEMES.has(target.protocol)) return false;
		if (target.protocol !== "http:" && target.protocol !== "https:") return true;
		const host = normalizeDemoHost(target.hostname);
		const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
		if (port === Number(process.env.PORT || 3000)) return false;
		if (host === "localhost" || host.endsWith(".localhost") || host === "localhost.localdomain") return false;
		const serverHosts = [hostname(), process.env.HOSTNAME ?? "", ...(process.env.LH_ALLOWED_HOSTS ?? "").split(",")];
		if (serverHosts.some(name => normalizeDemoHost(name) === host)) return false;
		const family = isIP(host);
		return !family || !PRIVATE_DEMO_ADDRESSES.check(host, family === 4 ? "ipv4" : "ipv6");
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

async function runDemo(html: string, opts: RunDemoOptions = {}): Promise<DemoRunResult> {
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

// ─── SVG rasterization ───────────────────────────────────────────────────────

function svgViewport(svg: string, opts: RenderSvgOptions): { width: number; height: number } {
	if (opts.width && opts.height) return { width: opts.width, height: opts.height };
	const width = Number(svg.match(/\bwidth\s*=\s*"?(\d+(?:\.\d+)?)/)?.[1]);
	const height = Number(svg.match(/\bheight\s*=\s*"?(\d+(?:\.\d+)?)/)?.[1]);
	return {
		width: Math.ceil(Number.isFinite(width) && width > 0 ? width : 900),
		height: Math.ceil(Number.isFinite(height) && height > 0 ? height : 700),
	};
}

/** Canonicalize a raw Chrome screenshot for the model's eyes (2026-09-19 fix).
 *
 *  WHY: Chrome writes PNGs with a SPLIT IDAT stream (4KB chunks) — and
 *  Alibaba's vision decoder (behind OpenRouter's qwen3.8-flash, the
 *  visual-maker's look-model) rejected those outright during the
 *  2026-09-18/19 window: "The image format is illegal and cannot be opened",
 *  deterministically, at every size (50–800px) — while every single-IDAT
 *  form passed (a handcrafted 1×1, and sharp re-encodes). On a later re-test
 *  raw Chrome PNGs passed too (the upstream decoder was fixed or is flaky
 *  per backend), but the canonical form stays: PNG spec says the IDAT chunks
 *  are an arbitrary SPLIT of one zlib stream, so merging them is the more
 *  standard shape, byte-identical stream, zero re-encoding.
 *
 *  Pure Node on purpose (no sharp): historically the process already carried
 *  a native image lib via @huggingface/transformers' nested sharp + libvips,
 *  and importing the root sharp (Next's optional dependency) put a SECOND
 *  libvips into the process — macOS's ObjC runtime warns (duplicate
 *  GNotificationCenterDelegate, "mysterious crashes"). The transformers
 *  embedder died with wave 6 (2026-09-23) but the rule lives on: one native
 *  image lib per process; app code carries none. */
export function providerSafePng(png: Buffer): Buffer {
	const SIG_LEN = 8;
	if (png.length < SIG_LEN + 12 || png.subarray(0, SIG_LEN).toString("hex") !== "89504e470d0a1a0a") return png;
	// Walk the chunks once, merging the IDAT split into its canonical
	// single-chunk form (first IDAT's position, concatenated payload).
	const parts: Array<{ type: string; data: Buffer }> = [];
	let off = SIG_LEN;
	while (off + 12 <= png.length) {
		const len = png.readUInt32BE(off);
		if (off + 12 + len > png.length) break; // truncated tail — leave as-is
		parts.push({ type: png.subarray(off + 4, off + 8).toString("ascii"), data: png.subarray(off + 8, off + 8 + len) });
		off += 12 + len;
	}
	const idats = parts.filter((p) => p.type === "IDAT");
	if (idats.length < 2) return png; // already canonical
	const merged = Buffer.concat(idats.map((p) => p.data));
	let emittedIdat = false;
	const out: Buffer[] = [png.subarray(0, SIG_LEN)];
	for (const p of parts) {
		if (p.type !== "IDAT") out.push(chunk(p.type, p.data));
		else if (!emittedIdat) {
			out.push(chunk("IDAT", merged));
			emittedIdat = true;
		}
	}
	return Buffer.concat(out);
}

/** One PNG chunk (length + type + data + CRC32) — the spec's exact layout. */
function chunk(type: string, data: Buffer): Buffer {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** CRC-32 (PNG's polynomial, table-less) for chunk checksums. */
function crc32(buf: Buffer): number {
	let c = ~0;
	for (const byte of buf) {
		c ^= byte;
		for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
	}
	return ~c >>> 0;
}

async function renderSvg(svg: string, opts: RenderSvgOptions = {}): Promise<Buffer> {
	// Static native rasterization only. Ordinary figures get the same two
	// render-only repairs as their display; annotation inputs remain strict.
	// Native errors propagate to the existing visual-maker revision/failure
	// handling, never executable browser markup or a system Chrome fallback.
	const { width } = svgViewport(svg, opts);
	const { Resvg } = await import("@resvg/resvg-js");
	const resvg = new Resvg(opts.nativeOnly ? svg : svgImageSource(svg), {
		fitTo: { mode: "width", value: width },
		font: { loadSystemFonts: true },
		background: "#ffffff",
	});
	return providerSafePng(resvg.render().asPng());
}

// ─── PDF page rasterization (pdfjs paints, Skia hosts) ─────────────────

/** Decimal megapixels: at four bytes per pixel this is about 61 MiB per
 *  page canvas, before pdfjs/Skia's other working memory. */
export const MAX_PDF_CANVAS_PIXELS = 16_000_000;
export const MAX_PDF_CANVAS_SIDE = 8192;

/** Plan the allocation from the scale-1 viewport (including PDF rotation).
 *  Keep ordinary DPI/ceil arithmetic unchanged; oversized pages lose scale,
 *  never gain it. Exported as a pure seam so extreme geometry needs no canvas. */
export function pdfCanvasGeometry(baseWidth: number, baseHeight: number, dpi: number): {
	scale: number;
	width: number;
	height: number;
} {
	if (![baseWidth, baseHeight].every((n) => Number.isFinite(n) && n > 0)) {
		throw new Error("PDF page dimensions must be finite and positive");
	}
	if (!Number.isFinite(dpi) || dpi <= 0 || dpi / 72 === 0) {
		throw new Error("PDF render DPI must be finite and positive");
	}
	// Limit sides first, so the area calculation cannot overflow even when
	// the unscaled page dimensions or requested DPI are enormous.
	let scale = Math.min(dpi / 72, MAX_PDF_CANVAS_SIDE / baseWidth, MAX_PDF_CANVAS_SIDE / baseHeight);
	const area = (baseWidth * scale) * (baseHeight * scale);
	if (area > MAX_PDF_CANVAS_PIXELS) scale *= Math.sqrt(MAX_PDF_CANVAS_PIXELS / area);
	const dimensions = (s: number) => ({
		width: Math.max(1, Math.ceil(baseWidth * s)),
		height: Math.max(1, Math.ceil(baseHeight * s)),
	});
	const fits = ({ width, height }: { width: number; height: number }) =>
		width <= MAX_PDF_CANVAS_SIDE && height <= MAX_PDF_CANVAS_SIDE && width * height <= MAX_PDF_CANVAS_PIXELS;
	// Ceil can put an otherwise bounded floating-point viewport over budget.
	// Find a safe scale rather than clipping the viewport or allocating first.
	if (!fits(dimensions(scale))) {
		let low = 0;
		let high = scale;
		for (let i = 0; i < 64; i++) {
			const mid = low + (high - low) / 2;
			if (fits(dimensions(mid))) low = mid;
			else high = mid;
		}
		scale = low;
	}
	if (scale <= 0 || baseWidth * scale === 0 || baseHeight * scale === 0) {
		throw new Error("PDF page dimensions cannot be rendered at a positive scale");
	}
	return { scale, ...dimensions(scale) };
}

function checkPdfCrop({ x, y, width, height }: PdfCrop): void {
	if (![x, y, width, height].every(Number.isFinite)) throw new Error("PDF crop values must be finite numbers");
	if (width <= 0 || height <= 0) throw new Error("PDF crop width and height must be greater than 0");
	const slack = 1e-9;
	if (x < 0 || y < 0 || x + width > 1 + slack || y + height > 1 + slack) throw new Error("PDF crop must lie inside the page");
}

function pdfRenderOptions(opts: RenderPdfOptions) {
	const dpi = opts.dpi ?? 150;
	if (!Number.isFinite(dpi) || dpi <= 0 || dpi / 72 === 0) {
		throw new Error("PDF render DPI must be finite and positive");
	}
	const crop = opts.crop ?? { x: 0, y: 0, width: 1, height: 1 };
	checkPdfCrop(crop);
	const fitLongSide = opts.fitLongSide;
	if (fitLongSide !== undefined && !(Number.isFinite(fitLongSide) && fitLongSide > 0)) {
		throw new Error("PDF render fitLongSide must be finite and positive");
	}
	return { dpi, crop, fitLongSide };
}

/** Render an already-open page without reopening its source. The caller owns
 * the document. Cancellation waits for the render task to settle. */
export async function renderOpenPdfPage(page: PDFPageProxy, opts: RenderPdfOptions = {}, signal?: AbortSignal): Promise<Buffer> {
	return paintPdfPage(page, pdfRenderOptions(opts), signal);
}

async function paintPdfPage(page: PDFPageProxy, { dpi, crop, fitLongSide }: ReturnType<typeof pdfRenderOptions>, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	const { createCanvas } = await import("@napi-rs/canvas");
	signal?.throwIfAborted();
	const base = page.getViewport({ scale: 1 });
	const regionWidth = base.width * crop.width;
	const regionHeight = base.height * crop.height;
	const regionDpi = fitLongSide === undefined ? dpi : Math.min(dpi, (fitLongSide * 72) / Math.max(regionWidth, regionHeight));
	const geometry = pdfCanvasGeometry(regionWidth, regionHeight, regionDpi);
	// Shift the displayed (rotated) page under a crop-sized canvas.
	const viewport = page.getViewport({
		scale: geometry.scale,
		offsetX: -crop.x * base.width * geometry.scale,
		offsetY: -crop.y * base.height * geometry.scale,
	});
	const canvas = createCanvas(geometry.width, geometry.height);
	const ctx = canvas.getContext("2d");
	const task = page.render({
		canvasContext: ctx as unknown as CanvasRenderingContext2D,
		canvas: canvas as unknown as HTMLCanvasElement,
		viewport,
	});
	const abort = () => task.cancel();
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	try {
		await task.promise;
		signal?.throwIfAborted();
		return providerSafePng(canvas.toBuffer("image/png"));
	} catch (error) {
		// pdfjs rejects a cancelled render with its own exception type.
		signal?.throwIfAborted();
		throw error;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

/** Render PDF pages to PNGs — the sources-v0 pdf-reader's eyes.
 *
 *  History: pdfjs ALWAYS painted the pages (scale = dpi/72, the skill's
 *  zoom arithmetic) — first inside a headless Chrome tab (canvas shim,
 *  toDataURL, 2026-09-19), now into @napi-rs/canvas in this process (Wave
 *  E, 2026-10-10). The paint engine never changed; only the canvas host:
 *  Skia in-process via pdfjs-dist v6's own Node integration. No browser,
 *  no temp files, no base64 hop. */
async function renderPdfPages(
	pdfPath: string,
	pages: number[],
	opts: RenderPdfOptions = {},
): Promise<RenderedPdfPage[]> {
	const renderOpts = pdfRenderOptions(opts);
	// NATIVE CANVAS (Wave E, owner 2026-10-10): pdfjs paints into
	// @napi-rs/canvas in this process — no browser involved. pdfjs-dist v6's
	// own Node integration IS @napi-rs/canvas (its optionalDependency: the
	// NodeCanvasFactory requires it), so the paint engine is the exact code
	// that used to run in the Chrome shim tab; only the canvas host changed
	// (Skia in-process instead of a DOM canvas). Text-side pdf tools never
	// needed a browser; now renders don't either.
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const data = new Uint8Array(fs.readFileSync(path.resolve(pdfPath)));
	// Standard-font data as a directory path (live-smoke finding 2026-09-19:
	// without it pdfjs renders non-embedded standard fonts via fallback);
	// verbosity 0 = errors only (JBIG2 noise on scanned PDFs).
	const loadingTask = pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), verbosity: 0 });
	const doc = await loadingTask.promise;
	try {
		const out: RenderedPdfPage[] = [];
		for (const pageNo of pages) {
			if (pageNo < 1 || pageNo > doc.numPages) continue;
			const page = await doc.getPage(pageNo);
			out.push({ page: pageNo, png: await paintPdfPage(page, renderOpts) });
		}
		return out;
	} finally {
		await loadingTask.destroy().catch(() => {});
	}
}

// ─── the real API ────────────────────────────────────────────────────────────

export const realHeadless: HeadlessApi = {
	available() {
		// The helper binary exists by construction in the packaged app; in dev
		// it resolves via the electron package. System Chrome widens coverage.
		return browserServiceBinary() !== null || resolveChromeExecutablePath() !== null;
	},
	unavailableReason() {
		return browserServiceBinary() === null && resolveChromeExecutablePath() === null ? NO_CHROME_MESSAGE : null;
	},
	runDemo,
	renderSvg,
	renderPdfPages,
};
