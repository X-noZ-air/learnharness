/**
 * A stand-in for the Next.js server process, for tests/shutdown.test.ts.
 * It does what Next.js does on SIGTERM in production: `server.close()` and
 * exit 143 only once EVERY connection has ended. `GET /` serves the real
 * `/api/events` response, held open the way a browser window holds it.
 *
 * argv[2] "guarded" installs the app's shutdown handling; "bare" does not
 * and is the negative control that reproduces the original hang.
 */
import http from "node:http";
import { eventsResponse } from "../../src/server/events-stream.ts";
import { installShutdownHandling } from "../../src/server/shutdown.ts";

if (process.argv[2] === "guarded") installShutdownHandling();

const server = http.createServer(async (request, response) => {
	const reader = eventsResponse().body!.getReader();
	response.on("close", () => { void reader.cancel().catch(() => {}); });
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.write(": open\n\n");
	for (;;) {
		const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
		if (done) { response.end(); return; }
		response.write(value);
	}
});

// Next.js start-server.js, verbatim in effect.
process.on("SIGTERM", () => { server.close(() => process.exit(143)); });

server.listen(0, "127.0.0.1", () => {
	console.log(`READY ${(server.address() as { port: number }).port}`);
});
