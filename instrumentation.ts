/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		// First, before any await: a stop must be able to end open streams from here on.
		const { installShutdownHandling } = await import("./src/server/shutdown.ts");
		installShutdownHandling();
		const { listenForMaintenance } = await import("./src/server/maintenance-socket.ts");
		const { admissionClosed, maintenanceEnabled, tracked, whenOpen } = await import("./src/core/maintenance.ts");
		if (maintenanceEnabled()) {
			const { webSubscriptionsEnabled, webSubscriptionOwner } = await import("./src/server/web-subscriptions.ts");
			if (webSubscriptionsEnabled()) await webSubscriptionOwner().chatgpt.status();
		}
		await listenForMaintenance();
		const boot = () => tracked("startup", async () => {
			const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
			initializeModelCatalog();
			const { initializePlugins } = await import("./src/server/plugins.ts");
			try { await initializePlugins(); }
			catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		});
		if (admissionClosed()) whenOpen(() => { void boot().catch(err => console.error("Startup failed", err)); });
		else await boot();
	}
}
