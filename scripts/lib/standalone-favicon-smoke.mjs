import assert from "node:assert/strict";
import { parseHTML } from "linkedom";

export async function verifyFavicon(url, expected) {
	const home = await fetch(url, { signal: AbortSignal.timeout(5000) });
	assert.equal(home.status, 200, "The standalone home page must answer 200");
	const { document } = parseHTML(await home.text());
	const href = document.querySelector('link[rel="icon"][href="/favicon.ico"], link[rel="icon"][href^="/favicon.ico?"]')?.getAttribute("href");
	assert.ok(href, "The standalone home page must link its browser tab icon");

	const icon = await fetch(new URL(href, url), { redirect: "error", signal: AbortSignal.timeout(5000) });
	assert.equal(icon.status, 200, `GET ${href} must answer 200`);
	const bytes = Buffer.from(await icon.arrayBuffer());
	assert.ok(bytes.equals(expected), `GET ${href} must serve the complete app/favicon.ico`);
}
