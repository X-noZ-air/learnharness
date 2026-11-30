/**
 * ORDERLY STOP OF THE SERVER PROCESS. Next.js 16.4.6 handles SIGTERM by
 * waiting for `server.close()` to finish. In an isolated reproduction on
 * werft-19e8d1e6daaa, the idle server exited 143 in under 50 ms, including
 * with an idle keep-alive socket. With one open `/api/events` stream it was
 * still running after 20 s and required SIGKILL. The maintenance-window
 * record for server-log:69a9eec3 does not identify the blocking connection.
 *
 * The law: every long-lived response registers a closer here and drops it
 * when it ends. On the first signal the closers run, which is exactly a view
 * going away (a turn keeps its own lifecycle, EventSource reconnects, the turn
 * stream recovery refetches the record), then `server.close()` can finish.
 *
 * The state lives on `globalThis` because the instrumentation hook and the
 * route handlers are separate bundles with separate module instances.
 */

const KEY = Symbol.for("learnharness.shutdown");

interface ShutdownState {
	began: boolean;
	installed: boolean;
	closers: Set<() => void>;
}

const state = (): ShutdownState => {
	const holder = globalThis as typeof globalThis & { [KEY]?: ShutdownState };
	return (holder[KEY] ??= { began: false, installed: false, closers: new Set() });
};

const run = (close: () => void) => {
	try { close(); }
	catch (error) { console.error("[shutdown] closing a connection failed:", error); }
};

/**
 * Register how to end a long-lived connection. Returns the unregister
 * function: call it when the connection ends on its own. When the stop has
 * already begun the closer runs at once, so a connection that arrives late
 * on a kept-alive socket cannot keep the process alive either.
 */
export function onShutdown(close: () => void): () => void {
	const current = state();
	if (current.began) {
		run(close);
		return () => {};
	}
	current.closers.add(close);
	return () => { current.closers.delete(close); };
}

/** Run every closer once. False when shutdown has already begun. */
export function beginShutdown(): boolean {
	const current = state();
	if (current.began) return false;
	current.began = true;
	const closers = [...current.closers];
	current.closers.clear();
	for (const close of closers) run(close);
	return true;
}

/** Hook SIGTERM alongside Next.js. Idempotent per process. */
export function installShutdownHandling(): void {
	const current = state();
	if (current.installed) return;
	current.installed = true;
	process.on("SIGTERM", beginShutdown);
}

/** Test seam: forget a stop that began so a file can exercise it repeatedly. */
export function resetShutdownForTests(): void {
	const current = state();
	current.began = false;
	current.closers.clear();
}
