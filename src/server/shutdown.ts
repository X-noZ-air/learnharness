/**
 * ORDERLY STOP OF THE SERVER PROCESS. Next.js answers SIGTERM and SIGINT by
 * calling `server.close()` and waiting for it, and `close()` only completes
 * once EVERY connection has ended. The app holds connections open on purpose:
 * one `/api/events` stream per open window, plus turn and side-chat streams.
 * None of them ends by itself, so a plain `systemctl stop` hung until the
 * service manager's 90 s timeout killed the process with SIGKILL (error cause
 * server-log:69a9eec3).
 *
 * The law: every long-lived response registers a closer here and drops it
 * when it ends. On the first signal the closers run, which is exactly a view
 * going away (a turn keeps its own lifecycle, EventSource reconnects, the turn
 * stream recovery refetches the record), then `server.close()` can finish.
 * A deadline backs this up so a stuck handle can never again turn a stop into
 * a SIGKILL: after `SHUTDOWN_GRACE_MS` the process exits itself.
 *
 * The state lives on `globalThis` because the instrumentation hook and the
 * route handlers are separate bundles with separate module instances.
 */

/** How long the process waits for connections to end before exiting itself. */
export const SHUTDOWN_GRACE_MS = 10_000;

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

/** True once the process has been asked to stop. */
export function shuttingDown(): boolean {
	return state().began;
}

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

export interface ShutdownOptions {
	/** Exit status after the grace period (128 + signal number). */
	code?: number;
	graceMs?: number;
	exit?: (code: number) => void;
}

/** Run every closer once and arm the exit deadline. False when already begun. */
export function beginShutdown(options: ShutdownOptions = {}): boolean {
	const current = state();
	if (current.began) return false;
	current.began = true;
	const closers = [...current.closers];
	current.closers.clear();
	for (const close of closers) run(close);
	const { code = 143, graceMs = SHUTDOWN_GRACE_MS, exit = process.exit } = options;
	// Unref: the deadline must never be what keeps a process alive.
	setTimeout(() => {
		console.error(`[shutdown] connections did not end within ${graceMs} ms; exiting`);
		exit(code);
	}, graceMs).unref();
	return true;
}

/** Hook the signals Next.js itself answers. Idempotent per process. */
export function installShutdownHandling(proc: Pick<NodeJS.Process, "on"> = process): void {
	const current = state();
	if (current.installed) return;
	current.installed = true;
	proc.on("SIGTERM", () => { beginShutdown({ code: 143 }); });
	proc.on("SIGINT", () => { beginShutdown({ code: 130 }); });
}

/** Test seam: forget a stop that began so a file can exercise it repeatedly. */
export function resetShutdownForTests(): void {
	const current = state();
	current.began = false;
	current.closers.clear();
}
