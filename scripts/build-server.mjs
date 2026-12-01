/**
 * build-server.mjs — curate the Electron shell's server payload.
 *
 * `next build` (output: "standalone") produces .next/standalone/ with
 * server.js + the traced node_modules subset, but leaves two pieces
 * outside that the docs require us to copy: public/ and .next/static/.
 * This script finishes the job and sanity-checks the result — including
 * the exclusion that keeps the repo's real data/ OUT of the bundle
 * (see next.config.ts outputFileTracingExcludes). It also removes exact
 * build-only paths the tracer sweeps in: plugin authoring projects,
 * old installers, and replaces the traced Electron package with its runtime
 * (the demo browser helper of a plain-Node server). Broad trace exclusions break externals.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { validateCorePackages } from "./build-core-plugins.mjs";
import { buildPluginAuthoring } from "./build-plugin-authoring.mjs";
import { writeFileAtomicSync } from "../src/store/atomic-write.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const STANDALONE = path.join(ROOT, ".next", "standalone");

const copyTree = (from, to) => {
	fs.cpSync(from, to, { recursive: true });
};

const exists = (p) => fs.existsSync(p);

if (!exists(path.join(STANDALONE, "server.js"))) {
	console.error("[build-server] .next/standalone/server.js missing — run `next build` first (output: 'standalone').");
	process.exit(1);
}

// 1) Static assets: public/ → standalone/public, .next/static → standalone/.next/static
const staticFrom = path.join(ROOT, ".next", "static");
const staticTo = path.join(STANDALONE, ".next", "static");
if (!exists(staticFrom)) {
	console.error("[build-server] .next/static missing — the build looks incomplete.");
	process.exit(1);
}
copyTree(staticFrom, staticTo);
if (exists(path.join(ROOT, "public"))) {
	copyTree(path.join(ROOT, "public"), path.join(STANDALONE, "public"));
}

// 2) Safety: the repo's real data/ must NEVER ride along in the bundle.
const leakedData = path.join(STANDALONE, "data");
if (exists(leakedData)) {
	console.error("[build-server] REFUSING: standalone contains a data/ directory — repo session data would ship in the app.");
	console.error("             Check outputFileTracingExcludes in next.config.ts.");
	process.exit(1);
}

// 2b) Safety: the repo's dev SECRETS must never ride along either — the
// same trace sweep that catches data/ shipped the repo-root auth.json
// (the DEV BYOK key store, 0600) byte-identical into the DMG (caught in
// the 2026-10-08 payload audit; excluded in next.config.ts — this guard
// makes a regression loud instead of silent).
const subscriptionSecrets = fs.readdirSync(STANDALONE).filter((name) => /^(chatgpt|github-copilot|xai)-credentials\.json/.test(name));
for (const secret of ["auth.json", ...subscriptionSecrets, ".env", ".env.local"]) {
	if (exists(path.join(STANDALONE, secret))) {
		console.error(`[build-server] REFUSING: standalone contains ${secret} — dev secrets would ship in the app.`);
		console.error("             Check outputFileTracingExcludes in next.config.ts.");
		process.exit(1);
	}
}

// Assemble plugin assets only after refusing unsafe traced data/credentials.
// Runtime native plugin loader is deliberately outside Next's module graph.
// Copy it explicitly: external plugin entries must be loaded by native Node,
// not interpreted as build-time imports by webpack/Turbopack.
copyTree(path.join(ROOT, "scripts", "plugin-loader.cjs"), path.join(STANDALONE, "scripts", "plugin-loader.cjs"));
copyTree(path.join(ROOT, "scripts", "maintenance.mjs"), path.join(STANDALONE, "scripts", "maintenance.mjs"));
try {
	const core = path.join(ROOT, "core-plugins"), packagedCore = path.join(STANDALONE, "core-plugins");
	validateCorePackages(ROOT, core);
	fs.rmSync(packagedCore, { recursive: true, force: true });
	copyTree(core, packagedCore);
	validateCorePackages(ROOT, packagedCore);
} catch (error) {
	console.error("[build-server] REFUSING: Core plugin payload is missing or unsafe. Run npm run plugins:build-core.", error);
	process.exit(1);
}

// Reassemble from current source, never reuse a potentially stale dev download.
// Ship the complete portable skill plus its static ZIP; no application toolchain.
buildPluginAuthoring({ root: ROOT, standalone: true });

// 2c) Payload curation (2026-10-11): the trace sweep can copy repo-root
// plugins/ (authoring sources/tests) and dist/ (previous installers). Neither
// belongs in the server.
// Remove ONLY these standalone-root paths AFTER tracing — excluding a
// generic dist/** earlier broke pi-ai / pi-agent-core's runtime dist/.
// Never touch ROOT/dist or ROOT/node_modules/electron (the running app
// and the build runtime); native canvas/resvg packages stay untouched.
for (const extra of ["plugins", "dist"]) {
	const target = path.join(STANDALONE, extra);
	if (exists(target)) {
		fs.rmSync(target, { recursive: true, force: true });
		console.log(`[build-server] removed build-only payload: ${extra}`);
	}
}

// 2d) The demo browser helper. Demos execute JS and need a browser: under the
// desktop app the server runs inside Electron, so process.execPath is the
// helper; a server on plain Node (the browser-hosted Linux standalone) has no
// such process and needs Electron's runtime beside it. Ship exactly that
// runtime, replacing whatever the tracer swept in (it copies the package's
// code but never the downloaded binary, and the bundler's inlined copy of the
// package would try to download one at runtime). Refuse to build without it:
// a payload that cannot run demos must fail here, not for the learner.
// electron-builder filters this copy out of the desktop app (its helper is the
// app binary), see electron-builder.yml.
{
	const from = path.join(ROOT, "node_modules", "electron");
	const to = path.join(STANDALONE, "node_modules", "electron");
	const binaryName = exists(path.join(from, "path.txt")) ? fs.readFileSync(path.join(from, "path.txt"), "utf8").trim() : "";
	if (!binaryName || !exists(path.join(from, "dist", binaryName))) {
		console.error("[build-server] REFUSING: node_modules/electron has no downloaded runtime (path.txt / dist/).");
		console.error("             Demos need the browser helper. Run `node node_modules/electron/install.js` first.");
		process.exit(1);
	}
	try {
		const appManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
		if (appManifest.main !== "electron/main.cjs") throw new Error("package.json main must be electron/main.cjs");
		const helperFiles = [
			"main.cjs", "appearance-chrome.cjs", "attachment-picker.cjs",
			"chatgpt-ipc.cjs", "chatgpt.cjs", "desktop-api.cjs", "subscription-ipc.cjs",
			"subscription-store.cjs", "subscriptions.cjs", "web-subscription-browser.cjs",
		];
		for (const module of helperFiles) {
			const entry = path.join("electron", module);
			if (!fs.statSync(path.join(ROOT, entry), { throwIfNoEntry: false })?.isFile()) {
				throw new Error(`Missing ${entry}`);
			}
		}
		const manifestPath = path.join(STANDALONE, "package.json");
		const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
		const appDir = path.join(STANDALONE, "electron");
		fs.rmSync(appDir, { recursive: true, force: true });
		fs.mkdirSync(appDir);
		for (const file of helperFiles) fs.copyFileSync(path.join(ROOT, "electron", file), path.join(appDir, file));
		fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, main: appManifest.main }, null, 2) + "\n");
	} catch (error) {
		console.error("[build-server] REFUSING: browser helper app is missing or incomplete.", error);
		process.exit(1);
	}
	fs.rmSync(to, { recursive: true, force: true });
	fs.mkdirSync(to, { recursive: true });
	for (const entry of ["package.json", "path.txt", "LICENSE", "dist"]) {
		if (exists(path.join(from, entry))) {
			fs.cpSync(path.join(from, entry), path.join(to, entry), { recursive: true, verbatimSymlinks: true });
		}
	}
	console.log("[build-server] shipped the browser helper runtime: node_modules/electron");
}

// 3) Sanity: the runtime-read prompt assets must be present (the teacher
//    agent reads them from disk at request time).
for (const asset of [
	path.join("scripts", "plugin-loader.cjs"),
	path.join("public", "plugin-loader.js"),
	path.join("src", "agent", "system-prompt.md"),
	path.join("src", "agent", "prompts", "teacher", "20-teaching.md"),
	path.join("src", "agent", "prompts", "side-chat", "00-base.md"),
	path.join("src", "agent", "prompts", "side-chat", "90-style.md"),
]) {
	if (!exists(path.join(STANDALONE, asset))) {
		console.error(`[build-server] prompt asset missing from the trace: ${asset}`);
		process.exit(1);
	}
}

for (const file of ["scripts/install-shutdown.mjs", "src/server/shutdown.mts"]) {
	copyTree(path.join(ROOT, file), path.join(STANDALONE, file));
}
const entry = path.join(STANDALONE, "server.js");
const launcher = 'import("./scripts/install-shutdown.mjs").then(() => import("./next-server.js")).catch((error) => { console.error(error); process.exitCode = 1; });\n';
if (fs.readFileSync(entry, "utf8") !== launcher) {
	fs.copyFileSync(entry, path.join(STANDALONE, "next-server.js"));
	writeFileAtomicSync(entry, launcher);
}

console.log("[build-server] server payload ready:", STANDALONE);
