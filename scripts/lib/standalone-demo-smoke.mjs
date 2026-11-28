import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";
import { stopOwnedSmokeServer } from "./owned-smoke-lifetime.mjs";

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}

function close(server) {
	return new Promise(resolve => server.close(resolve));
}

async function waitFor(read, child) {
	const deadline = Date.now() + 25_000;
	while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
		const value = await read();
		if (value) return value;
		await delay(150);
	}
	throw new Error("Standalone demo smoke timed out or the server exited");
}

async function run(root, mode, { startupError = false } = {}) {
	const model = "standalone-demo-fixture";
	const home = process.env.HOME;
	const scenario = startupError ? `${mode}-startup-error` : mode;
	const dependencyHost = "203.0.113.42";
	const apiClientAddress = "127.0.0.2";
	const apiAgent = new Agent({ localAddress: apiClientAddress });
	const unexpectedConnection = path.join(home, `demo-smoke-${mode}-app-tcp`);
	let dependencyHits = 0;
	let udpHits = 0;
	const udp = createSocket("udp4");
	let udpBound = false;
	udp.on("message", () => { udpHits++; });
	const probe = createServer();
	let app;
	let log = "";
	let failure;
	let builderTurn = 0;
	let probeDispatched = false;
	let dispatched = false;
	let goodHtml;
	let steps;
	const provider = createServer(async (req, res) => {
		if (req.url === "/fixture.js") {
			dependencyHits++;
			res.writeHead(200, { "content-type": "application/javascript" }).end("window.fixtureDependency = 42;");
			return;
		}
		if (req.url === "/v1/models") {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
			return;
		}
		if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
		try {
			const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
			const functions = (body.tools ?? []).map(tool => tool.function?.name);
			let action;
			if (functions.includes("write_demo")) {
				const lastResult = JSON.stringify(body.messages.findLast(message => message.role === "tool") ?? {});
				if (builderTurn === 2) assert.match(lastResult, /fixture network checks executed/);
				if (builderTurn === 4) assert.match(lastResult, /Probe result: \[42,true\]/);
				action = steps[builderTurn++];
			} else if (functions.includes("probe_done")) {
				if (!probeDispatched) {
					probeDispatched = true;
					action = ["probe_done", { assessment: { strands: [{ strand: "Fixture", assessment: "Synthetic assessment for the demo handoff." }] } }];
				}
			} else if (functions.includes("demo") && !dispatched) {
				assert.ok(probeDispatched, "the teacher turn must follow the probe handoff");
				dispatched = true;
				action = ["demo", { title: "Standalone demo smoke", brief: "Verify the synthetic fixture." }];
			}
			const delta = action ? {
				role: "assistant", tool_calls: [{
					index: 0, id: `call_fixture_${action[0]}_${builderTurn}`, type: "function",
					function: { name: action[0], arguments: JSON.stringify(action[1]) },
				}],
			} : { role: "assistant", content: "Synthetic demo fixture complete." };
			const base = { id: "demo-fixture", object: "chat.completion.chunk", created: 1, model };
			const chunk = { ...base, choices: [{ index: 0, delta, finish_reason: null }] };
			const end = { ...base, choices: [{ index: 0, delta: {}, finish_reason: action ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
			res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`);
		} catch (error) {
			failure = error;
			res.writeHead(400).end("Invalid demo fixture exchange");
		}
	});
	provider.on("upgrade", (req, socket) => {
		const key = req.headers["sec-websocket-key"];
		if (req.url !== "/fixture-ws" || typeof key !== "string") {
			socket.destroy();
			return;
		}
		const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
		socket.on("error", () => socket.destroy());
		socket.once("data", () => socket.end(Buffer.from([0x88, 0x00])));
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
	});

	try {
		const port = await listen(probe);
		await close(probe);
		const origin = `http://127.0.0.1:${port}`;
		udp.bind(0, "127.0.0.1");
		await once(udp, "listening");
		udpBound = true;
		const providerPort = await listen(provider);
		const dependencyAuthority = `${dependencyHost}:${providerPort}`;
		goodHtml = `<script src="http://${dependencyAuthority}/fixture.js"></script><script>
			window.fixtureSocketOpened = new Promise(resolve => {
				const socket = new WebSocket("ws://${dependencyAuthority}/fixture-ws");
				const timeout = setTimeout(() => { socket.close(); resolve(false); }, 3000);
				socket.onerror = () => { clearTimeout(timeout); resolve(false); };
				socket.onopen = () => { clearTimeout(timeout); socket.close(); resolve(true); };
			});
		</script><p>Standalone fixture</p>`;
		steps = startupError ? [
			// The builder finishes after writing, leaving verification to the job.
			["write_demo", { html: '<script>throw new Error("fixture startup error");</script>' }],
		] : [
			["write_demo", { html: `<script>
				window.networkChecks = (async () => {
					const socketCheck = new Promise((resolve, reject) => {
						const socket = new WebSocket("ws://127.0.0.1:${port}/fixture");
						const timeout = setTimeout(() => { socket.close(); reject(new Error("WebSocket timed out")); }, 3000);
						socket.onerror = () => { clearTimeout(timeout); resolve("blocked"); };
						socket.onopen = () => { clearTimeout(timeout); socket.close(); reject(new Error("WebSocket connected")); };
					});
					const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.address().port}" }] });
					peer.createDataChannel("fixture");
					try {
						await peer.setLocalDescription(await peer.createOffer());
						const readable = await fetch("${origin}/api/chats").then(() => true, () => false);
						if (readable || await socketCheck !== "blocked") throw new Error("Private connection allowed");
						await new Promise(resolve => setTimeout(resolve, 1000));
						console.error("fixture network checks executed");
					} finally { peer.close(); }
				})();
			</script>` }],
			["run_demo", { probe: "window.networkChecks" }],
			["write_demo", { html: goodHtml }],
			["run_demo", { probe: "(async () => [window.fixtureDependency, await window.fixtureSocketOpened])()" }],
		];
		const preload = path.join(home, "demo-smoke-preload.cjs");
		writeFileSync(preload, `
			const net = require("node:net");
			const emit = net.Server.prototype.emit;
			net.Server.prototype.emit = function (event, ...args) {
				if (event === "connect" && args[0]?.url === ${JSON.stringify(dependencyAuthority)}) {
					console.log("demo-smoke-proxy-connect:" + args[0].url);
				}
				if (event === "connection" && args[0]?.localPort === ${port}) {
					if (args[0].remoteAddress === ${JSON.stringify(apiClientAddress)}) {
						console.log("demo-smoke-app-listener observed the fixture API client");
					} else {
						require("node:fs").appendFileSync(${JSON.stringify(unexpectedConnection)}, "TCP connection\\n");
					}
				}
				return emit.call(this, event, ...args);
			};
			const connect = net.Socket.prototype.connect;
			net.Socket.prototype.connect = function (...args) {
				const options = Array.isArray(args[0]) ? args[0][0] : args[0];
				if (options?.host === ${JSON.stringify(dependencyHost)} && Number(options.port) === ${providerPort}) {
					options.host = "127.0.0.1";
				}
				return connect.apply(this, args);
			};
			const cp = require("node:child_process");
			const spawn = cp.spawn;
			cp.spawn = function (binary, args, options) {
				if (args?.some(arg => arg.startsWith("--proxy-server="))) {
					const helper = args.includes("--browser-service");
					if (helper !== ${mode === "electron"}) throw new Error("Unexpected demo browser path");
					if (!args.includes("--remote-debugging-pipe") || args.some(arg => arg.startsWith("--remote-debugging-port"))) throw new Error("Expected pipe-only DevTools");
					if (helper && (args.includes("--no-sandbox") || options?.env?.ELECTRON_DISABLE_SANDBOX)) throw new Error("Demo helper sandbox disabled");
					console.log("demo-smoke-browser:" + (helper ? "electron" : "chrome"));
				}
				return spawn.apply(this, arguments);
			};
			require("node:module").syncBuiltinESMExports();
		`);
		app = spawn(process.execPath, ["--require", preload, path.join(root, "server.js")], {
			cwd: root, detached: true, stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env, PORT: String(port), HOSTNAME: "127.0.0.1",
				LH_DATA_DIR: path.join(home, `data-${scenario}`), LH_AUTH_FILE: path.join(home, `auth-${scenario}.json`),
				LH_DESKTOP_SERVER: "0", NEXT_TELEMETRY_DISABLED: "1",
			},
		});
		const capture = chunk => { log = (log + chunk).slice(-30_000); };
		app.stdout.on("data", capture);
		app.stderr.on("data", capture);
		app.on("error", error => { failure = error; });

		const api = async (url, method = "GET", body, extra) => {
			const response = await fetch(origin + url, {
				method, signal: AbortSignal.timeout(3000), dispatcher: apiAgent,
				headers: { origin, "content-type": "application/json", ...extra },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			const text = await response.text();
			assert.ok(response.ok, `${method} ${url}: ${response.status} ${text}`);
			return { data: text ? JSON.parse(text) : null, etag: response.headers.get("etag") };
		};
		await waitFor(async () => {
			if (failure) throw failure;
			try { return await api("/api/chats"); }
			catch (error) { if (error instanceof TypeError || error.name === "TimeoutError") return; throw error; }
		}, app);
		const { etag } = await api("/api/custom-provider");
		await api("/api/custom-provider", "POST", { baseUrl: `http://127.0.0.1:${providerPort}/v1`, authMode: "keyless" }, { "if-match": etag });
		const pin = { model: { provider: "custom", id: model } };
		await api("/api/settings/models", "PUT", { strong: pin, cheap: pin, vision: pin });
		const { data: { id } } = await api("/api/chats", "POST", { title: "Standalone demo fixture" });
		await api("/api/chat", "POST", { chatId: id, input: { type: "text", text: "Build the fixture demo." } });
		const job = await waitFor(async () => {
			if (failure) throw failure;
			const { data } = await api(`/api/jobs?chatId=${encodeURIComponent(id)}`);
			return data.jobs.find(job => job.kind === "demo" && job.status !== "running");
		}, app);
		assert.ok(log.includes(`demo-smoke-browser:${mode}`), "expected browser did not launch");
		if (startupError) {
			assert.equal(job.status, "error", JSON.stringify(job));
			assert.equal(job.result?.html, "");
			assert.match(job.error ?? "", /fixture startup error/);
			console.log(`[smoke-demo-runtime] startup error withheld the demo via ${mode}`);
			return;
		}
		assert.equal(job.status, "done", JSON.stringify(job));
		assert.equal(job.result?.tested, true);
		assert.equal(job.result?.html, goodHtml);
		assert.ok(builderTurn >= 4 && dependencyHits > 0, "demo must load the HTTP dependency through the proxy");
		assert.ok(log.includes(`demo-smoke-proxy-connect:${dependencyAuthority}`), "the permitted WebSocket must open through CONNECT");
		assert.ok(log.includes("demo-smoke-app-listener"), "TCP observer must see the fixture's API client");
		assert.equal(existsSync(unexpectedConnection), false, "the app listener received an unexpected TCP connection");
		assert.equal(udpHits, 0, "private WebRTC target received a datagram");
		console.log(`[smoke-demo-runtime] isolated demo job passed via ${mode}; permitted HTTP loaded and WebSocket tunneled, private TCP and UDP blocked`);
	} catch (error) {
		throw new Error(`Standalone demo smoke (${scenario}) failed:\n${log}`, { cause: error });
	} finally {
		try { if (app?.pid) await stopOwnedSmokeServer(app); }
		finally {
			if (udpBound) udp.close();
			await Promise.all([close(probe), close(provider), apiAgent.destroy()]);
		}
	}
}

export async function standaloneDemoSmoke(root) {
	assert.equal(process.versions.electron, undefined);
	assert.equal(process.env.DISPLAY, undefined);
	assert.equal(process.env.WAYLAND_DISPLAY, undefined);
	await run(root, "electron", { startupError: true });
	await run(root, "electron");
	rmSync(path.join(root, "node_modules", "electron", "path.txt"));
	await run(root, "chrome");
}
