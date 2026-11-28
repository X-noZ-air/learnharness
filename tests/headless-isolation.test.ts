/**
 * Demo pages run model-written markup. They must load in
 * memory (opaque origin), never as a file:// document that can read local
 * files, and requests for schemes other than web/data ones are aborted while
 * they run. The helper's page is reused, so the filter must come off again.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { hostname } from "node:os";
import { describe, it } from "node:test";
import { isIsolatedPageRequestAllowed, loadIsolatedPage } from "../src/agent/subagents/headless.ts";
import { demoProxySwitches } from "../src/agent/subagents/demo-proxy.mts";

type RequestHandler = (request: unknown) => void;

it("the browser proxy refuses HTTP and WebSocket tunnels to a loopback listener", async () => {
	const switchValue = (await demoProxySwitches()).find(arg => arg.startsWith("--proxy-server="));
	assert.ok(switchValue);
	const proxy = new URL(switchValue.slice("--proxy-server=".length));
	let hits = 0;
	const fixture = http.createServer((_request, response) => { hits++; response.end(); });
	fixture.on("connection", () => { hits++; });
	try {
		await new Promise<void>((resolve, reject) => fixture.once("error", reject).listen(0, "127.0.0.1", resolve));
		const address = fixture.address();
		assert.ok(address && typeof address !== "string");
		const target = `127.0.0.1:${address.port}`;
		const httpStatus = await new Promise<number | undefined>((resolve, reject) => {
			const req = http.get({ hostname: proxy.hostname, port: proxy.port, path: `http://${target}/fixture` }, response => {
				response.resume();
				resolve(response.statusCode);
			});
			req.on("error", reject);
		});
		const tunnelStatus = await new Promise<number | undefined>((resolve, reject) => {
			const req = http.request({ hostname: proxy.hostname, port: proxy.port, method: "CONNECT", path: target });
			req.on("connect", (response, socket) => { socket.destroy(); resolve(response.statusCode); });
			req.on("error", reject);
			req.end();
		});
		assert.equal(httpStatus, 403);
		assert.equal(tunnelStatus, 403);
		assert.equal(hits, 0);
	} finally {
		await new Promise<void>(resolve => fixture.close(() => resolve()));
	}
});

function fakePage(opts: { url?: string; setContentError?: Error; resetError?: Error } = {}) {
	const calls: string[] = [];
	const handlers = new Set<RequestHandler>();
	let current = opts.url ?? "about:blank";
	const page = {
		url: () => current,
		goto: async (url: string) => {
			calls.push(`goto ${url}`);
			if (opts.resetError) throw opts.resetError;
			current = url;
			return null;
		},
		setContent: async (html: string, options: { waitUntil?: string }) => {
			calls.push(`setContent ${html} ${options.waitUntil}`);
			if (opts.setContentError) throw opts.setContentError;
		},
		$: async () => ({ contentFrame: async () => ({}), dispose: async () => {} }),
		setRequestInterception: async (on: boolean) => {
			calls.push(`interception ${on}`);
		},
		on: (event: string, handler: RequestHandler) => {
			calls.push(`on ${event}`);
			if (event === "request") handlers.add(handler);
			return page;
		},
		off: (event: string, handler: RequestHandler) => {
			calls.push(`off ${event}`);
			if (event === "request") handlers.delete(handler);
			return page;
		},
	};
	/** Send one request through every registered handler; returns what they decided. */
	const request = (url: string) => {
		const decisions: string[] = [];
		const req = {
			url: () => url,
			continue: async () => void decisions.push("continue"),
			abort: async (reason: string) => void decisions.push(`abort ${reason}`),
		};
		for (const handler of handlers) handler(req);
		return decisions;
	};
	return { page: page as unknown as Parameters<typeof loadIsolatedPage>[0], calls, handlers, request };
}

describe("isolated page request filter", () => {
	it("allows web, data, blob and about URLs", () => {
		for (const url of [
			"https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js",
			"http://example.com/x.js",
			"data:image/png;base64,AAAA",
			"blob:null/1b4e28ba-2fa1-11d2-883f-0016d3cca427",
			"about:blank",
		]) {
			assert.equal(isIsolatedPageRequestAllowed(url), true, url);
		}
	});

	it("rejects file and browser-internal URLs, whatever their case", () => {
		for (const url of [
			"file:///etc/passwd",
			"FILE:///Users/someone/.ssh/id_ed25519",
			"file://localhost/C:/Users/someone/auth.json",
			"chrome://settings",
			"devtools://devtools/bundled/inspector.html",
			"chrome-extension://abc/x.js",
			"not a url",
		]) {
			assert.equal(isIsolatedPageRequestAllowed(url), false, url);
		}
	});

	it("rejects private addresses and app hosts while allowing a public host on the app port", () => {
		const originalHosts = process.env.LH_ALLOWED_HOSTS;
		const originalPort = process.env.PORT;
		process.env.LH_ALLOWED_HOSTS = "learning.example";
		process.env.PORT = "49321";
		try {
			for (const host of [
				"LOCALHOST.", "browser.localhost", "127.4.3.2", "2130706433", "0.0.0.0",
				"10.1.2.3", "172.31.255.254", "192.168.1.1", "169.254.1.2",
				"[::]", "[::1]", "[::ffff:127.3.2.1]", "[::ffff:a01:203]",
				"[fd00::1]", "[fe81::1]", hostname(), "learning.example.",
			]) {
				assert.equal(isIsolatedPageRequestAllowed(`http://${host}/demo`), false, host);
			}
			assert.equal(isIsolatedPageRequestAllowed("https://example.com:49321/demo"), true);
			assert.equal(isIsolatedPageRequestAllowed("https://example.com/demo"), true);
		} finally {
			if (originalHosts === undefined) delete process.env.LH_ALLOWED_HOSTS;
			else process.env.LH_ALLOWED_HOSTS = originalHosts;
			if (originalPort === undefined) delete process.env.PORT;
			else process.env.PORT = originalPort;
		}
	});
});

describe("loadIsolatedPage", () => {
	it("writes the markup into about:blank with the filter on, never navigating to a file", async () => {
		const fake = fakePage();
		const { cleanup } = await loadIsolatedPage(fake.page, "<p>demo</p>");
		assert.deepEqual(fake.calls.slice(0, 2), ["on request", "interception true"]);
		assert.ok(!fake.calls.some((call) => call.includes("file:")));
		assert.deepEqual(fake.request("https://cdn.example/lib.js"), ["continue"]);
		assert.deepEqual(fake.request("file:///etc/passwd"), ["abort accessdenied"]);
		assert.deepEqual(fake.request("http://127.0.0.1:43123/api/chats/fixture"), ["abort accessdenied"]);
		await cleanup();
	});

	it("cleanup removes the filter so the reused helper page is left as it was", async () => {
		const fake = fakePage();
		const { cleanup } = await loadIsolatedPage(fake.page, "<p>demo</p>");
		fake.calls.length = 0;
		await cleanup();
		assert.deepEqual(fake.calls, ["goto about:blank", "interception false", "off request"]);
		await cleanup();
		assert.equal(fake.calls.length, 3, "retirement is idempotent");
		assert.equal(fake.handlers.size, 0);
	});

	it("moves off any other document first, since setContent keeps the current origin", async () => {
		const fake = fakePage({ url: "file:///tmp/previous.html" });
		const { cleanup } = await loadIsolatedPage(fake.page, "<p>demo</p>");
		assert.deepEqual(fake.calls.slice(0, 3), ["on request", "interception true", "goto about:blank"]);
		assert.ok(fake.calls.indexOf("goto about:blank") < fake.calls.findIndex((call) => call.startsWith("setContent")));
		await cleanup();
	});

	it("cleans up and rethrows when the page fails to load", async () => {
		const fake = fakePage({ setContentError: new Error("Navigation timeout of 30000 ms exceeded") });
		await assert.rejects(loadIsolatedPage(fake.page, "<p>demo</p>"), /Navigation timeout/);
		assert.deepEqual(fake.calls.slice(-3), ["goto about:blank", "interception false", "off request"]);
		assert.equal(fake.handlers.size, 0);
	});

	it("keeps guarding if retirement fails rather than releasing a live document", async () => {
		const fake = fakePage({ resetError: new Error("reset failed") });
		const { cleanup } = await loadIsolatedPage(fake.page, "<p>demo</p>");
		await assert.rejects(cleanup(), /Could not retire/);
		assert.equal(fake.handlers.size, 1);
		assert.deepEqual(fake.request("file:///canary"), ["abort accessdenied"]);
		assert.ok(!fake.calls.includes("interception false"));
	});
});
