/**
 * Wave E stage 3 (owner 2026-10-10): demos run in the app's own Chromium
 * via a --browser-service helper (main.cjs boots a hidden window with a CDP
 * port), system Chrome as fallback. These pin the pure halves of that
 * chain: the handshake line parser and the spawn-env sanitizer. The live
 * chain (spawn → connect → pages() → run) is exercised on dev machines,
 * not in the suite.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { browserServiceSpawnEnv, describeBrowserServiceFailure, findElectronRuntime, parseBrowserServiceLine, helperSwitches } from "../src/agent/subagents/headless.ts";

describe("browser-service helper (pure halves)", () => {
	it("parses the handshake line into a port", () => {
		assert.equal(parseBrowserServiceLine("BROWSER_SERVICE_CDP 54321"), 54321);
	});

	it("rejects non-handshake lines", () => {
		assert.equal(parseBrowserServiceLine("DevTools listening on ws://127.0.0.1:57983/devtools/browser/x"), null);
		assert.equal(parseBrowserServiceLine(""), null);
		assert.equal(parseBrowserServiceLine("BROWSER_SERVICE_CDP 0"), null);
		assert.equal(parseBrowserServiceLine("BROWSER_SERVICE_CDP 99999"), null);
	});

	it("spawn env strips ELECTRON_RUN_AS_NODE — the helper must be a full app", () => {
		const env = browserServiceSpawnEnv({
			ELECTRON_RUN_AS_NODE: "1",
			LH_DEV_URL: "http://localhost:3000",
			PATH: "/usr/bin",
		});
		assert.equal("ELECTRON_RUN_AS_NODE" in env, false);
		assert.equal("LH_DEV_URL" in env, false);
		assert.equal(env.PATH, "/usr/bin");
	});

	it("spawn env never mutates the caller's env object", () => {
		const original = { ELECTRON_RUN_AS_NODE: "1", KEEP: "yes" };
		browserServiceSpawnEnv(original);
		assert.equal(original.ELECTRON_RUN_AS_NODE, "1");
		assert.equal(original.KEEP, "yes");
	});

	it("finds the Electron runtime beside a standalone server without executing the package", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-helper-runtime-")));
		try {
			const pkg = path.join(root, "node_modules", "electron");
			fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
			// index.js would download a binary if anything ran it: it must stay unread.
			fs.writeFileSync(path.join(pkg, "index.js"), "throw new Error('the package must not be executed');");
			fs.writeFileSync(path.join(pkg, "path.txt"), "electron\n");
			fs.writeFileSync(path.join(pkg, "dist", "electron"), "binary");
			const chunks = path.join(root, ".next", "server", "chunks");
			fs.mkdirSync(chunks, { recursive: true });
			assert.deepEqual(findElectronRuntime(chunks), { binary: path.join(pkg, "dist", "electron"), appDir: root });
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("reports no runtime when the package has no downloaded binary, and keeps climbing to one that has", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-helper-runtime-")));
		try {
			const inner = path.join(root, "app");
			fs.mkdirSync(path.join(inner, "node_modules", "electron"), { recursive: true });
			fs.writeFileSync(path.join(inner, "node_modules", "electron", "path.txt"), "electron");
			assert.equal(findElectronRuntime(inner), null, "path.txt without dist/electron is not a runtime");
			const outer = path.join(root, "node_modules", "electron");
			fs.mkdirSync(path.join(outer, "dist"), { recursive: true });
			fs.writeFileSync(path.join(outer, "path.txt"), "electron");
			fs.writeFileSync(path.join(outer, "dist", "electron"), "binary");
			assert.deepEqual(findElectronRuntime(inner), { binary: path.join(outer, "dist", "electron"), appDir: root });
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("describes a failed helper start with the tail of its stderr", () => {
		assert.equal(describeBrowserServiceFailure("exited (code 1)", ""), "exited (code 1)");
		const text = describeBrowserServiceFailure("exited (code 1)", "noise\n".repeat(50) + "error while loading shared libraries: libnss3.so\n");
		assert.match(text, /^exited \(code 1\) \(.*libnss3\.so\)$/);
		assert.ok(text.length < 450);
	});

	it("starts the Linux helper on the headless display backend, sandboxed unless the operator opts out", () => {
		assert.deepEqual(helperSwitches({}, "linux"), ["--ozone-platform=headless"]);
		assert.deepEqual(helperSwitches({ LH_BROWSER_NO_SANDBOX: "0" }, "linux"), ["--ozone-platform=headless"]);
		assert.deepEqual(helperSwitches({ LH_BROWSER_NO_SANDBOX: "1" }, "linux"), ["--ozone-platform=headless", "--no-sandbox"]);
		assert.deepEqual(helperSwitches({ LH_BROWSER_NO_SANDBOX: "1" }, "darwin"), []);
		assert.deepEqual(helperSwitches({}, "win32"), []);
	});

	it("explains how to proceed when the Chromium sandbox is what failed", () => {
		const text = describeBrowserServiceFailure("exited (SIGTRAP)", "FATAL: The SUID sandbox helper binary was found, but is not configured correctly.");
		assert.match(text, /LH_BROWSER_NO_SANDBOX=1/);
		assert.doesNotMatch(describeBrowserServiceFailure("exited (code 1)", "libnss3.so missing"), /NO_SANDBOX/);
	});
});
