import { lookup } from "node:dns/promises";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { BlockList, connect, isIP, type LookupFunction } from "node:net";
import { hostname, networkInterfaces } from "node:os";

const PRIVATE_DEMO_ADDRESSES = new BlockList();
PRIVATE_DEMO_ADDRESSES.addSubnet("0.0.0.0", 8);
PRIVATE_DEMO_ADDRESSES.addSubnet("10.0.0.0", 8);
PRIVATE_DEMO_ADDRESSES.addSubnet("100.64.0.0", 10);
PRIVATE_DEMO_ADDRESSES.addSubnet("127.0.0.0", 8);
PRIVATE_DEMO_ADDRESSES.addSubnet("169.254.0.0", 16);
PRIVATE_DEMO_ADDRESSES.addSubnet("172.16.0.0", 12);
PRIVATE_DEMO_ADDRESSES.addSubnet("192.168.0.0", 16);
PRIVATE_DEMO_ADDRESSES.addSubnet("224.0.0.0", 3);
PRIVATE_DEMO_ADDRESSES.addAddress("::", "ipv6");
PRIVATE_DEMO_ADDRESSES.addAddress("::1", "ipv6");
PRIVATE_DEMO_ADDRESSES.addSubnet("fc00::", 7, "ipv6");
PRIVATE_DEMO_ADDRESSES.addSubnet("fe80::", 10, "ipv6");
PRIVATE_DEMO_ADDRESSES.addSubnet("ff00::", 8, "ipv6");

const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
GLOBAL_IPV6.addSubnet("::ffff:0:0", 96, "ipv6");

function normalizeDemoHost(host: string): string {
	return host.trim().toLowerCase().replace(/^\[|\]$|\.$/g, "");
}

function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	if (!family || PRIVATE_DEMO_ADDRESSES.check(address, family === 4 ? "ipv4" : "ipv6")) return false;
	if (family === 6 && !GLOBAL_IPV6.check(address, "ipv6")) return false;
	const local = new BlockList();
	for (const entries of Object.values(networkInterfaces())) {
		for (const entry of entries ?? []) local.addAddress(entry.address, entry.family === "IPv4" ? "ipv4" : "ipv6");
	}
	return !local.check(address, family === 4 ? "ipv4" : "ipv6");
}

export function isPublicDemoTarget(target: URL): boolean {
	const host = normalizeDemoHost(target.hostname);
	if (!host || target.username || target.password) return false;
	if (host === "localhost" || host.endsWith(".localhost") || host === "localhost.localdomain") return false;
	const serverHosts = [hostname(), process.env.HOSTNAME ?? "", ...(process.env.LH_ALLOWED_HOSTS ?? "").split(",")];
	if (serverHosts.some(name => normalizeDemoHost(name) === host)) return false;
	return !isIP(host) || isPublicAddress(host);
}

async function destination(target: URL) {
	if (!isPublicDemoTarget(target)) throw new Error("Demo destination blocked");
	const host = normalizeDemoHost(target.hostname);
	const answers = await lookup(host, { all: true, order: "ipv4first" });
	if (!answers.length || answers.some(({ address }) => !isPublicAddress(address))) {
		throw new Error("Demo destination blocked");
	}
	const pinnedLookup: LookupFunction = (_host, options, callback) => {
		const matching = options.family ? answers.filter(answer => answer.family === options.family) : answers;
		const first = matching[0];
		if (!first) {
			callback(Object.assign(new Error("Demo destination has no matching address"), { code: "ENOTFOUND" }), []);
		} else if (options.all) {
			callback(null, matching);
		} else {
			callback(null, first.address, first.family);
		}
	};
	return { host, port: Number(target.port || (target.protocol === "https:" ? 443 : 80)), lookup: pinnedLookup, autoSelectFamily: true };
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
	const forwarded = { ...headers };
	for (const name of [
		"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
		"te", "trailer", "transfer-encoding", "upgrade", ...(headers.connection ?? "").split(","),
	]) {
		delete forwarded[name.trim().toLowerCase()];
	}
	return forwarded;
}

let proxyPort: Promise<number> | undefined;

export async function demoProxySwitches(): Promise<string[]> {
	proxyPort ??= new Promise<number>((resolve, reject) => {
		const server = createServer(async (incoming, response) => {
			try {
				const url = new URL(incoming.url ?? "");
				if (url.protocol !== "http:") throw new Error("Unsupported proxy request");
				const upstream = await destination(url);
				if (response.destroyed) return;
				const remote = request({
					...upstream, path: url.pathname + url.search,
					method: incoming.method, headers: { ...forwardHeaders(incoming.headers), host: url.host }, agent: false,
				}, (result) => {
					response.writeHead(result.statusCode ?? 502, forwardHeaders(result.headers));
					result.on("error", () => response.destroy());
					result.pipe(response);
				});
				remote.setTimeout(30_000, () => remote.destroy());
				remote.on("error", () => {
					if (response.headersSent) response.destroy();
					else response.writeHead(502).end();
				});
				response.once("close", () => remote.destroy());
				incoming.pipe(remote);
			} catch {
				response.writeHead(403).end();
			}
		});
		server.on("connect", async (incoming, client, head) => {
			client.on("error", () => client.destroy());
			try {
				const url = new URL(`https://${incoming.url ?? ""}`);
				if (url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid CONNECT authority");
				const upstream = await destination(url);
				if (client.destroyed) return;
				const remote = connect(upstream);
				remote.unref();
				remote.setTimeout(30_000, () => remote.destroy());
				remote.on("error", () => client.destroy());
				remote.once("close", () => client.destroy());
				client.once("close", () => remote.destroy());
				remote.once("connect", () => {
					client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
					if (head.length) remote.write(head);
					client.pipe(remote).pipe(client);
				});
			} catch {
				client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			}
		});
		server.on("upgrade", async (incoming, client, head) => {
			client.on("error", () => client.destroy());
			try {
				const url = new URL(incoming.url ?? "");
				if (!["http:", "ws:"].includes(url.protocol) || incoming.method !== "GET" ||
					incoming.headers.upgrade?.toLowerCase() !== "websocket") {
					throw new Error("Unsupported proxy upgrade");
				}
				const upstream = await destination(url);
				if (client.destroyed) return;
				const handshake = request({
					...upstream, path: url.pathname + url.search, method: "GET", agent: false,
					headers: { ...forwardHeaders(incoming.headers), host: url.host, connection: "Upgrade", upgrade: "websocket" },
				});
				handshake.setTimeout(30_000, () => handshake.destroy());
				handshake.once("error", () => client.destroy());
				handshake.once("response", response => {
					response.destroy();
					client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
				});
				client.once("close", () => handshake.destroy());
				handshake.once("upgrade", (response, remote, upstreamHead) => {
					remote.unref();
					remote.on("error", () => client.destroy());
					remote.once("close", () => client.destroy());
					const headers = [];
					for (let index = 0; index < response.rawHeaders.length; index += 2) {
						headers.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`);
					}
					client.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join("")}\r\n`);
					if (upstreamHead.length) client.write(upstreamHead);
					if (head.length) remote.write(head);
					client.pipe(remote).pipe(client);
				});
				handshake.end();
			} catch {
				client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			}
		});
		server.on("connection", socket => socket.unref());
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.unref();
			const address = server.address();
			if (!address || typeof address === "string") reject(new Error("Demo proxy has no TCP port"));
			else resolve(address.port);
		});
	}).catch(error => {
		proxyPort = undefined;
		throw error;
	});
	return [
		`--proxy-server=http://127.0.0.1:${await proxyPort}`,
		"--proxy-bypass-list=<-loopback>",
		"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--disable-quic",
	];
}

