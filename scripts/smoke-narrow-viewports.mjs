/** Browser acceptance for the narrow layout. Run after npm run build:
 *  node scripts/smoke-narrow-viewports.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import puppeteer from "puppeteer-core";
import { stopOwnedSmokeServer } from "./lib/owned-smoke-lifetime.mjs";
import {
	answer, desktopViewport, followUp, lesson, modelId, opening,
	phoneViewport, rotatedPhoneViewport, ultrawideViewport, viewports,
} from "../tests/fixtures/narrow-viewports.mjs";

assert.notEqual(process.platform, "win32", "Run the viewport smoke on Linux or macOS");
const root = path.resolve(import.meta.dirname, "..");
const nameOf = ({ width, height }) => `${width}x${height}`;
const isNarrow = viewport => viewport.width < 640;

const input = "main [data-file-path-input]";
const send = 'main button:is([aria-label="Send"], [aria-label="Start session"])';
const open = 'button[aria-label="Open sidebar"]';
const drawerOpener = open + '[aria-haspopup="dialog"]';
const close = 'button[aria-label="Close sidebar"]';
const drawer = '[role="dialog"][aria-label="Sessions"]';
const inlineSidebar = `[data-testid="sessions-sidebar"][aria-hidden="false"]:not(${drawer} *)`;
const backdrop = '[data-testid="sidebar-backdrop"]';
const teaching = '[data-testid="new-session"]';
const content = "[data-session-surface]";
const modelButton = '[data-testid="stats-model"]';
const startDictation = 'main [data-testid="dictation-toggle"]';
const preparationDraft = "Explain the square after the preparation failure.";
const preparationError = "The drawing could not be exported. ".repeat(16).trim();
const preparationReply = "The retry reached the teacher with the original draft.";
const keyboardViewport = { ...phoneViewport, height: 200 };

const profile = await fs.mkdtemp(path.join(os.tmpdir(), "lh-viewport-"));
let app;
let browser;
let appLogs = "";
const pageErrors = [];
const modelRequests = [];

const stub = createServer(async (request, response) => {
	if (request.method === "GET" && request.url === "/v1/models") {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ object: "list", data: [{ id: modelId, object: "model", input_modalities: ["text", "image"] }] }));
		return;
	}
	if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
		response.writeHead(404).end();
		return;
	}
	try {
		const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString());
		const user = body.messages.findLast(message => message.role === "user");
		modelRequests.push(JSON.stringify(user?.content));
		const submitted = modelRequests.at(-1);
		const text = submitted.includes(preparationDraft) ? preparationReply : submitted.includes("How many sides") ? answer : lesson;
		const chunk = { id: "synthetic-viewport-turn", object: "chat.completion.chunk", created: 1, model: modelId };
		const start = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] };
		const stop = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(`data: ${JSON.stringify(start)}\n\ndata: ${JSON.stringify(stop)}\n\ndata: [DONE]\n\n`);
	} catch {
		response.writeHead(400).end();
	}
});

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}

async function startApp() {
	const portProbe = createServer();
	const port = await listen(portProbe);
	await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
	const origin = `http://127.0.0.1:${port}`;
	const env = {
		PATH: process.env.PATH,
		TMPDIR: profile, LH_DATA_DIR: path.join(profile, "data"), LH_AUTH_FILE: path.join(profile, "auth.json"),
		LH_IGNORE_ENV_KEYS: "1", NEXT_TELEMETRY_DISABLED: "1",
	};
	app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start",
		"--hostname", "127.0.0.1", "--port", String(port)], {
		cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
	});
	const capture = chunk => { appLogs = (appLogs + chunk).slice(-20_000); };
	app.stdout.on("data", capture);
	app.stderr.on("data", capture);
	app.on("error", capture);
	const end = Date.now() + 60_000;
	while (Date.now() < end && app.exitCode === null) {
		try {
			const response = await fetch(origin + "/api/chats", { signal: AbortSignal.timeout(4000) });
			if (response.ok) {
				assert.deepEqual((await response.json()).chats, [], "fixture starts without sessions");
				return origin;
			}
			await response.body?.cancel();
		} catch (error) {
			if (!(error instanceof TypeError || error.name === "TimeoutError")) throw error;
		}
		await delay(250);
	}
	throw new Error("The isolated Next server did not start");
}

async function configureModel(origin, providerPort) {
	const url = origin + "/api/custom-provider";
	const get = await fetch(url);
	assert.equal(get.status, 200);
	const etag = get.headers.get("etag");
	await get.body?.cancel();
	const response = await fetch(url, {
		method: "POST",
		headers: { origin, "if-match": etag, "content-type": "application/json" },
		body: JSON.stringify({ baseUrl: `http://127.0.0.1:${providerPort}/v1`, authMode: "keyless" }),
	});
	assert.equal(response.status, 200, await response.text());
	const pin = { model: { provider: "custom", id: modelId } };
	const slots = await fetch(origin + "/api/settings/models", {
		method: "PUT", headers: { "content-type": "application/json" },
		body: JSON.stringify({ strong: pin, cheap: pin, vision: pin }),
	});
	assert.equal(slots.status, 200, await slots.text());
}

async function newClient(origin, viewport) {
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	page.setDefaultTimeout(12_000);
	page.on("pageerror", error => pageErrors.push(error.message));
	await page.setViewport(viewport);
	await page.goto(origin, { waitUntil: "load" });
	await page.evaluate(() => document.fonts.ready.then(() => true));
	return { context, page };
}

async function action(page, selector, useTouch) {
	await page.waitForSelector(selector, { visible: true });
	if (useTouch) await page.tap(selector);
	else await page.click(selector);
}

async function bounds(page, selector, minimum = 0) {
	await page.waitForSelector(selector, { visible: true });
	const rect = await page.$eval(selector, element => {
		const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
		return { left, top, right, bottom, width, height, windowWidth: document.documentElement.clientWidth, windowHeight: window.innerHeight };
	});
	assert.ok(rect.left >= -0.5 && rect.top >= -0.5 &&
		rect.right <= rect.windowWidth + 0.5 && rect.bottom <= rect.windowHeight + 0.5,
		`${selector} clipped: ${JSON.stringify(rect)}`);
	assert.ok(rect.width >= minimum && rect.height >= minimum,
		`${selector} target is smaller than ${minimum}px: ${rect.width}x${rect.height}`);
	return rect;
}

async function checkVerticalHitTargets(page, selector) {
	const { left, width, top, bottom } = await bounds(page, selector);
	assert.ok(await page.$eval(selector, (target, x, ys) =>
		ys.every(y => target.contains(document.elementFromPoint(x, y))),
	left + width / 2, [top + 2, bottom - 2]), `${selector} is obscured`);
}

async function checkHomeDictation(page, viewport) {
	await page.waitForFunction((selector, id) => document.querySelector(selector)?.textContent.includes(id), {}, modelButton, modelId);
	const minimum = isNarrow(viewport) ? 44 : 0;
	const mic = await bounds(page, startDictation, minimum);
	const control = await page.$(startDictation);
	assert.equal((await page.accessibility.snapshot({ root: control })).name, "Dictate");
	if (viewport === phoneViewport) console.log(`Phone idle microphone: ${mic.width}x${mic.height} CSS pixels`);
	await bounds(page, `${startDictation} svg`, 12);
	await checkVerticalHitTargets(page, `${startDictation}:enabled`);
	for (const selector of ['[data-testid="home-mode-teach"]', '[data-testid="home-mode-practice"]', modelButton]) {
		await bounds(page, selector, minimum);
		await checkVerticalHitTargets(page, selector);
	}
}

async function checkDeniedDictation(origin, providerPort) {
	const config = await fetch(origin + "/api/settings/dictation", {
		method: "PUT", headers: { "content-type": "application/json" },
		body: JSON.stringify({ engine: "custom", customBaseUrl: `http://127.0.0.1:${providerPort}/v1`, customModel: modelId }),
	});
	assert.equal(config.status, 200, await config.text());
	const context = await browser.createBrowserContext();
	try {
		await context.overridePermissions(origin, []);
		const page = await context.newPage();
		page.on("pageerror", error => pageErrors.push(error.message));
		await page.setViewport(phoneViewport);
		await page.evaluateOnNewDocument(() => {
			const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
			navigator.mediaDevices.getUserMedia = (...args) => {
				document.documentElement.dataset.micRequests = String(Number(document.documentElement.dataset.micRequests ?? 0) + 1);
				return open(...args);
			};
		});
		await page.goto(origin, { waitUntil: "load" });
		await page.evaluate(() => document.fonts.ready.then(() => true));
		await checkHomeDictation(page, phoneViewport);
		const status = 'main [data-testid="dictation-status"][role="status"]';
		for (const attempt of [1, 2]) {
			await action(page, startDictation, true);
			await page.waitForFunction(count => Number(document.documentElement.dataset.micRequests) === count, {}, attempt);
			await page.waitForSelector('main [data-dictation-error]:enabled', { visible: true });
			const error = await bounds(page, status);
			const retry = await bounds(page, startDictation, 44);
			const model = await bounds(page, modelButton, 44);
			assert.ok(error.top >= Math.max(retry.bottom, model.bottom), "the status is outside the controls row");
			assert.deepEqual(await page.$eval(status, el => [el.textContent.trim(), getComputedStyle(el).overflowWrap]),
				["Microphone permission denied", "anywhere"]);
			await checkVerticalHitTargets(page, startDictation);
			await checkVerticalHitTargets(page, modelButton);
		}
	} finally { await context.close(); }
	console.log("Phone microphone refusal and retry passed without hover");
}

async function waitForInlineSidebar(page) {
	await page.waitForSelector(inlineSidebar, { visible: true });
	await page.$eval(inlineSidebar, async sidebar => {
		await Promise.all(sidebar.getAnimations().map(animation => animation.finished));
	});
}

async function layout(page, viewport) {
	const size = isNarrow(viewport) ? 44 : 0;
	const editor = await bounds(page, input, size);
	const sendButton = await bounds(page, send, size);
	await bounds(page, modelButton, size);
	const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
	assert.equal(editor.windowWidth, viewport.width);
	assert.equal(documentWidth, viewport.width, "document has horizontal overflow");
	const meta = await page.$eval('meta[name="viewport"]', tag => tag.content);
	assert.match(meta, /interactive-widget=resizes-content/);

	if (viewport === ultrawideViewport) {
		const sidebar = await bounds(page, inlineSidebar);
		const composer = await bounds(page, "main [data-attachment-composer]");
		assert.equal(sidebar.left, 0);
		assert.equal(sidebar.width, 288);
		assert.equal(composer.width, 704);
		assert.ok(Math.abs((composer.left + composer.right) / 2 - (sidebar.right + viewport.width) / 2) < 8,
			"ultrawide composer stays centered in the content column");
		assert.equal(sendButton.height, 40);
	}
}

async function sidebarClosed(page, narrow = true) {
	await page.waitForSelector(drawer, { hidden: true });
	await page.waitForSelector((narrow ? drawerOpener : open) + '[aria-expanded="false"]', { visible: true });
}

async function openDrawer(page, touch = true) {
	await page.waitForFunction(selector => {
		const opener = document.querySelector(selector);
		if (!opener) return false;
		const { x, y, width, height } = opener.getBoundingClientRect();
		return opener.contains(document.elementFromPoint(x + width / 2, y + height / 2));
	}, {}, drawerOpener + '[aria-expanded="false"]');
	await action(page, drawerOpener, touch);
	await page.waitForSelector(drawer + '[aria-modal="true"]');
	await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, drawer + " aside");
}

const waitForFocus = (page, selector) => page.waitForFunction(target =>
	document.activeElement === document.querySelector(target), {}, selector);

async function checkDrawer(page) {
	await sidebarClosed(page);
	await bounds(page, open, 44);
	const initialEditor = await bounds(page, input);
	await openDrawer(page);
	await bounds(page, close, 44);
	await bounds(page, teaching, 44);
	assert.equal((await bounds(page, input)).width, initialEditor.width, "drawer must overlay the editor");
	await action(page, close, true);
	await sidebarClosed(page);
	await waitForFocus(page, open);

	await openDrawer(page);
	const edge = await page.$eval(backdrop, node => node.getBoundingClientRect().right - 10);
	await page.touchscreen.tap(edge, 30);
	await sidebarClosed(page);
	await waitForFocus(page, open);

	await page.keyboard.press("Enter");
	await page.waitForSelector(drawer + '[aria-modal="true"]');
	await page.keyboard.press("Tab");
	assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Home");
	await page.focus('[data-testid="session-search"]');
	await page.keyboard.press("Escape");
	await sidebarClosed(page);
	await waitForFocus(page, open);
	assert.equal(await page.evaluate(() => localStorage.getItem("lh:sidebar-open")), null);
}

async function readText(page, text) {
	await page.waitForFunction((selector, value) => {
		const session = document.querySelector(selector);
		const header = session?.querySelector("header");
		const dock = session?.querySelector("[data-dock-viewport]");
		const transcript = session?.querySelector("[data-session-find-root]");
		if (!header || !dock || !transcript) return false;
		const top = header.getBoundingClientRect().bottom;
		const bottom = dock.getBoundingClientRect().top;
		const walker = document.createTreeWalker(transcript, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const node = walker.currentNode;
			if (!node.textContent.includes(value)) continue;
			const range = document.createRange();
			range.selectNodeContents(node);
			const rect = range.getBoundingClientRect();
			if (!rect.width || rect.left < 0 || rect.right > innerWidth) continue;
			if (rect.top >= top && rect.bottom <= bottom - 28) return true;
			// The composer overlays the log, so center within the readable area.
			let scroller = transcript.parentElement;
			while (scroller && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) {
				scroller = scroller.parentElement;
			}
			scroller?.scrollBy({ top: (rect.top + rect.bottom - top - bottom + 28) / 2, behavior: "instant" });
			return false;
		}
		return false;
	}, { polling: 100 }, content, text);
}

async function submit(page, text, touch) {
	await action(page, input, touch);
	await page.keyboard.type(text);
	await page.waitForSelector(send + ":enabled");
	await action(page, send, touch);
}

async function enterSidebar(page, viewport) {
	if (isNarrow(viewport)) await openDrawer(page, viewport.hasTouch);
	else await waitForInlineSidebar(page);
}

async function toggleDrawerWithShortcut(page) {
	const modifier = await page.evaluate(() => /mac/i.test(navigator.platform || navigator.userAgent) ? "Meta" : "Control");
	await page.keyboard.down(modifier);
	await page.keyboard.press("b");
	await page.keyboard.up(modifier);
}

async function openDrawerWithShortcut(page) {
	await page.evaluate(() => document.activeElement.blur());
	await waitForFocus(page, "body");
	await toggleDrawerWithShortcut(page);
	await waitForFocus(page, drawer + " aside");
}

async function checkDrawerRotation(page, focusTarget = `${inlineSidebar} ${close}`) {
	await waitForFocus(page, drawer + " aside");
	await page.setViewport(rotatedPhoneViewport);
	await page.waitForSelector(drawer, { hidden: true });
	await waitForFocus(page, focusTarget);
	await page.setViewport(phoneViewport);
	await sidebarClosed(page);
}

async function checkSidebarContextMenus(page, chatId) {
	await openDrawer(page);
	await action(page, '[data-testid="sidebar-add-folder"]', true);
	await page.type('[data-testid="sidebar-new-folder-row"] input', "Rotation fixture");
	await page.keyboard.press("Enter");

	const rows = [
		["session", `[data-session-id="${chatId}"]`],
		["folder", 'button[aria-label="Expand folder Rotation fixture"]'],
	];
	for (const [kind, row] of rows) {
		const menu = `[data-testid="${kind}-context-menu"]`;
		const openMenu = async () => {
			await page.waitForSelector(row, { visible: true });
			await page.click(row, { button: "right" });
			await page.waitForSelector(menu, { visible: true });
		};
		if (kind === "session") {
			for (const reverse of [false, true]) {
				await openMenu();
				await page.keyboard.press("Escape");
				await page.waitForSelector(menu, { hidden: true });
				await waitForFocus(page, drawer);
				if (reverse) await page.keyboard.down("Shift");
				await page.keyboard.press("Tab");
				if (reverse) await page.keyboard.up("Shift");
				const focus = await page.evaluate(selector => ({
					inDrawer: document.querySelector(selector)?.contains(document.activeElement),
					label: document.activeElement.getAttribute("aria-label"),
				}), drawer + " aside");
				assert.equal(focus.inDrawer, true, "Tab moves from the dialog frame into the drawer");
				assert.equal(focus.label === "Home", !reverse, "Tab and Shift+Tab enter at opposite ends");
			}
		}
		await openMenu();
		await toggleDrawerWithShortcut(page);
		await sidebarClosed(page);
		await action(page, drawerOpener, true);
		await page.waitForSelector(drawer + '[aria-modal="true"]');
		await page.waitForSelector(row, { visible: true });
		assert.equal(await page.$(menu), null, `${kind} context menu stays closed when the drawer reopens`);
		await openMenu();
		await page.setViewport(rotatedPhoneViewport);
		await waitForInlineSidebar(page);
		assert.equal(await page.$(menu), null, `${kind} context menu closes when the drawer becomes inline`);
		await page.setViewport(phoneViewport);
		await sidebarClosed(page);
		if (kind === "session") await openDrawer(page);
	}
}

async function typeDraftWithKeyboardOpen(page, text) {
	await action(page, input, true);
	await page.setViewport(keyboardViewport);
	const draft = [text, ...Array(20).fill("Draft line")].join("\n");
	await page.keyboard.sendCharacter(draft);
	await page.waitForSelector(send + ":enabled");
	assert.ok(await page.$eval(input, editor => editor.scrollHeight > editor.clientHeight),
		"long draft scrolls within the editor");
	await layout(page, keyboardViewport);
	await checkVerticalHitTargets(page, input);
	await checkVerticalHitTargets(page, send);
	return draft;
}

async function tapSendWithKeyboardOpen(page) {
	const { left, width, top } = await bounds(page, send);
	await page.touchscreen.tap(left + width / 2, top + 2);
}

async function submitDraftWithKeyboardOpen(page, text) {
	await typeDraftWithKeyboardOpen(page, text);
	await tapSendWithKeyboardOpen(page);
	await page.setViewport(phoneViewport);
}

const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

async function checkDraftRetryLayout(page, viewport = keyboardViewport) {
	const alert = 'main [role="alert"]';
	await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes("Try sending again"), {}, alert);
	await page.waitForSelector(send + ":enabled");
	const message = await bounds(page, alert);
	assert.ok(!overlaps(message, await bounds(page, drawerOpener, 44)), "the retry alert overlaps the drawer button");
	await checkVerticalHitTargets(page, alert);
	await layout(page, viewport);
	await checkVerticalHitTargets(page, input);
	await checkVerticalHitTargets(page, send);
	return message;
}

async function checkPracticePicker(page, viewport) {
	const picker = '[data-testid="practice-props-chip"]';
	await page.$eval(picker, button => button.scrollIntoView({ block: "nearest" }));
	assert.ok(!overlaps(await bounds(page, picker), await bounds(page, drawerOpener)), "the drawer overlaps the node picker");
	await checkVerticalHitTargets(page, picker);
	await action(page, picker, true);

	const closePicker = '[data-testid="chain-table-close"]';
	await page.waitForSelector('[data-testid="add-source-folder"]', { visible: true });
	await checkVerticalHitTargets(page, closePicker);
	const nameSort = '[data-testid="sort-name"]';
	await checkVerticalHitTargets(page, nameSort);
	const sort = await page.$eval(nameSort, button => button.getAttribute("aria-sort"));
	await action(page, nameSort, true);
	await page.waitForSelector(`${nameSort}[aria-sort="${sort === "ascending" ? "descending" : "ascending"}"]`);
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width,
		"the node picker has horizontal overflow");
	await action(page, closePicker, true);
	await page.waitForSelector('[data-testid="chain-table-overlay"]', { hidden: true });
}

async function checkHomeDraftRetry(page, mode = "teach") {
	const attempts = [];
	page.on("request", request => {
		if (request.method() === "POST" && new URL(request.url()).pathname === "/api/chats") {
			attempts.push(request.postData());
			if (attempts.length === 1) return request.respond({ status: 503 });
		}
		return request.continue();
	});
	await page.setRequestInterception(true);
	if (mode === "practice") await action(page, '[data-testid="home-mode-practice"]', true);
	const draft = await typeDraftWithKeyboardOpen(page, opening("short viewport"));
	await tapSendWithKeyboardOpen(page);
	const message = await checkDraftRetryLayout(page);
	const title = await bounds(page, "main ::-p-text(Knowledge graph)");
	for (const selector of ['[data-testid="open-chain-table"]', '[data-testid="import-notes"]']) {
		assert.ok(!overlaps(title, await bounds(page, selector)), `${selector} overlaps the graph title`);
	}
	assert.ok(!overlaps(title, message), "the retry alert overlaps the graph title");
	const guidance = await page.evaluate(() =>
		Array.from(document.querySelectorAll("main p"))
			.filter(p => p.textContent === "Start a session to begin learning." || p.textContent.startsWith("Attach your material"))
			.filter(p => p.getClientRects().length > 0 && getComputedStyle(p).visibility === "visible")
			.map(p => p.getBoundingClientRect().toJSON()));
	assert.ok(guidance.every(rect => !overlaps(rect, message)), "graph guidance overlaps the retry alert");
	await checkHomeDictation(page, keyboardViewport);
	await action(page, modelButton, true);
	await page.waitForSelector(modelButton + '[aria-expanded="true"]');
	await page.keyboard.press("Escape");
	await page.waitForSelector(modelButton + '[aria-expanded="false"]');
	if (mode === "practice") await checkPracticePicker(page, keyboardViewport);
	const tallerViewport = { ...keyboardViewport, height: 400 };
	await page.setViewport(tallerViewport);
	const tallerMessage = await checkDraftRetryLayout(page, tallerViewport);
	const attachmentHint = await bounds(page, "main ::-p-text(Attach your material)");
	assert.ok(attachmentHint.bottom <= tallerMessage.top, "the attachment hint fits above the retry alert");
	await page.setViewport(keyboardViewport);
	await action(page, send, true);
	await page.waitForFunction(() => /^\/chat\/chat_/.test(location.pathname));
	assert.equal(attempts.length, 2);
	assert.deepEqual(JSON.parse(attempts[0]), { title: draft, ...(mode === "practice" ? { kind: "practice" } : {}) });
	assert.equal(attempts[1], attempts[0], "the retry sends the original home draft");
}

async function checkHomePracticeRetry(origin) {
	const { context, page } = await newClient(origin, phoneViewport);
	try {
		await checkHomeDraftRetry(page, "practice");
	} finally {
		await context.close();
	}
}

async function checkHomeImageRetry(origin) {
	const { context, page } = await newClient(origin, phoneViewport);
	try {
		let starts = 0;
		const submissions = [];
		page.on("request", request => {
			const pathname = new URL(request.url()).pathname;
			if (request.method() === "POST") {
				if (pathname === "/api/chats" && ++starts === 1) return request.respond({ status: 503 });
				if (pathname === "/api/chat") submissions.push(JSON.parse(request.postData()).input);
			}
			return request.continue();
		});
		await page.setRequestInterception(true);
		const draft = await typeDraftWithKeyboardOpen(page, opening("short viewport with a diagram"));
		const diagram = await page.$eval(input, async editor => {
			const canvas = document.createElement("canvas");
			canvas.width = canvas.height = 64;
			const brush = canvas.getContext("2d");
			brush.fillRect(8, 8, 48, 48);
			brush.clearRect(12, 12, 40, 40);
			const draftDiagram = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
			brush.beginPath(); brush.moveTo(8, 8); brush.lineTo(56, 56); brush.stroke();
			const finalDiagram = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
			const clipboardData = new DataTransfer();
			clipboardData.items.add(new File([draftDiagram], "square.png", { type: "image/png" }));
			clipboardData.items.add(new File([finalDiagram], "diagonal.png", { type: "image/png" }));
			editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
			return canvas.toDataURL("image/png").split(",")[1];
		});
		const pending = '[data-testid="pending-images"]';
		const discard = `${pending} [aria-label="Remove square.png"]`;
		const retained = `${pending} img[alt="diagonal.png"]`;
		await page.waitForSelector(retained);
		await tapSendWithKeyboardOpen(page);
		await page.waitForSelector('main [role="alert"]');
		await checkVerticalHitTargets(page, discard);
		await checkDraftRetryLayout(page);
		await checkHomeDictation(page, keyboardViewport);
		await action(page, discard, true);
		await page.waitForSelector(discard, { hidden: true });
		await checkVerticalHitTargets(page, retained);
		assert.equal(submissions.length, 0, "a refused start does not send the opening attachment");
		await tapSendWithKeyboardOpen(page);
		await page.waitForFunction(() => /^\/chat\/chat_/.test(location.pathname));
		await page.setViewport(phoneViewport);
		await readText(page, lesson);
		assert.equal(starts, 2);
		assert.equal(submissions.length, 1);
		assert.equal(submissions[0].text, draft);
		assert.deepEqual(submissions[0].images, [{ type: "image", mimeType: "image/png", data: diagram }]);
	} finally {
		await context.close();
	}
}

async function installPreparationFixture() {
	const id = "viewport-preparation-smoke";
	const directory = path.join(profile, "data", "plugins", id, "dist");
	await fs.mkdir(directory, { recursive: true });
	await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({
		apiVersion: 1, id, name: "Viewport preparation fixture", version: "1.0.0", minAppVersion: "0.7.0", main: "main.js",
	}));
	await fs.writeFile(path.join(directory, "main.js"), `
		export function activate(ctx) {
			let failed = false;
			return ctx.registerSubmissionInterceptor({
				id: "fail-once",
				priority: 0,
				intercept(input) {
					if (failed || input.type !== "text" || !input.content.text.startsWith(${JSON.stringify(preparationDraft)})) return;
					failed = true;
					throw new Error(${JSON.stringify(preparationError)});
				},
			});
		}
	`);
	await fs.writeFile(path.join(profile, "data", "plugins-state.json"), JSON.stringify({ version: 1, communityEnabled: true, enabled: { [id]: true } }));
}

async function checkChatPreparationRetry(page) {
	const viewport = { ...keyboardViewport, width: 360 };
	await page.setViewport(viewport);
	await action(page, input, true);
	await page.keyboard.sendCharacter([preparationDraft, ...Array(20).fill("Draft line")].join("\n"));
	await page.waitForSelector(send + ":enabled");
	await checkVerticalHitTargets(page, send);
	await checkVerticalHitTargets(page, modelButton);
	await checkVerticalHitTargets(page, '[data-testid="stats-thinking"]');
	await checkVerticalHitTargets(page, startDictation);
	const count = modelRequests.length;
	await action(page, send, true);
	const alert = 'main [data-attachment-composer] [role="alert"]';
	await page.waitForFunction((selector, error) => document.querySelector(selector)?.textContent.includes(error), {}, alert, preparationError);
	assert.equal(modelRequests.length, count, "preparation failure must not reach the model");
	await layout(page, viewport);
	await checkVerticalHitTargets(page, input);
	await checkVerticalHitTargets(page, send);
	const scrollRegion = await page.$eval('[aria-label="Submission preparation error"]', region => {
		region.scrollTop = region.scrollHeight;
		return { height: region.clientHeight, fullHeight: region.scrollHeight, scrollTop: region.scrollTop };
	});
	assert.ok(scrollRegion.height > 0 && scrollRegion.scrollTop > 0, "the multi-line error scrolls within the dock");
	assert.ok(scrollRegion.scrollTop + scrollRegion.height >= scrollRegion.fullHeight - 1, "the full error is reachable");
	await checkVerticalHitTargets(page, send);
	await action(page, send, true);
	await page.waitForSelector(alert, { hidden: true });
	await page.setViewport(phoneViewport);
	await readText(page, preparationReply);
	assert.equal(modelRequests.length, count + 1, "the retained draft reaches the model once on retry");
	assert.ok(modelRequests.at(-1).includes(preparationDraft), "the retry sends the original draft");
}

async function checkHomeAndChatWithKeyboardOpen(origin) {
	const { context, page } = await newClient(origin, phoneViewport);
	try {
		await checkHomeDraftRetry(page);
		await page.setViewport(phoneViewport);
		await readText(page, lesson);

		await submitDraftWithKeyboardOpen(page, followUp("short viewport"));
		await readText(page, answer);
		await checkChatPreparationRetry(page);
	} finally {
		await context.close();
	}
}

async function checkPracticeRename(page) {
	await page.setViewport({ ...phoneViewport, width: 360 });
	await action(page, 'header button[data-plugin-chrome-title]', true);
	const title = 'header input[aria-label="Session title"]';
	await waitForFocus(page, title);
	const field = await bounds(page, title);
	const chip = await bounds(page, 'header [data-phase="practice"]');
	assert.ok(Math.abs(chip.left - field.right - 12) < 1, "the rename field fills the space before the practice chip");
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
}

async function checkDraftRetry(origin) {
	const { context, page } = await newClient(origin, phoneViewport);
	try {
		await openDrawer(page);
		await action(page, teaching, true);
		await page.waitForFunction(() => location.pathname === "/chat/new" && !location.search);
		await sidebarClosed(page);
		await openDrawer(page);
		await action(page, '[data-testid="new-session-practice"]', true);
		await page.waitForFunction(() => location.pathname === "/chat/new" && location.search === "?mode=practice");
		await sidebarClosed(page);
		await openDrawer(page);
		await page.evaluate(() => history.back());
		await page.waitForFunction(() => location.pathname === "/chat/new" && !location.search);
		await sidebarClosed(page);
		await page.evaluate(() => history.forward());
		await page.waitForFunction(() => location.search === "?mode=practice");
		await page.waitForSelector(input + '[aria-label="What do you want to practice?"]');

		const attempts = [];
		page.on("request", request => {
			if (request.method() === "DELETE" && new URL(request.url()).pathname.startsWith("/api/chats/")) return;
			if (request.method() === "POST" && new URL(request.url()).pathname === "/api/chats") {
				attempts.push(request.postData());
				if (attempts.length === 1) return request.respond({ status: 503 });
			}
			return request.continue();
		});
		await page.setRequestInterception(true);
		const draft = await typeDraftWithKeyboardOpen(page, "Practice squares after retrying session creation.");
		await tapSendWithKeyboardOpen(page);
		await checkDraftRetryLayout(page);
		await checkPracticePicker(page, keyboardViewport);
		const narrowKeyboardViewport = { ...keyboardViewport, width: 360 };
		await page.setViewport(narrowKeyboardViewport);
		await checkDraftRetryLayout(page, narrowKeyboardViewport);
		await checkPracticePicker(page, narrowKeyboardViewport);

		await action(page, send, true);
		await page.waitForFunction(() => /^\/chat\/chat_/.test(location.pathname));
		assert.equal(attempts.length, 2);
		assert.deepEqual(JSON.parse(attempts[0]), { title: draft, kind: "practice" });
		assert.equal(attempts[1], attempts[0], "the retry sends the original practice draft");

		await page.setViewport(phoneViewport);
		await openDrawer(page);
		const chatPath = new URL(page.url()).pathname;
		const row = `[data-session-id="${chatPath.split("/").at(-1)}"]`;
		await page.waitForSelector(row, { visible: true });
		await page.click(row, { button: "right" });
		await action(page, '[data-testid="ctx-delete"]', false);
		const confirming = '[data-testid="delete-confirm"]';
		const pending = page.waitForRequest(request => request.method() === "DELETE" &&
			new URL(request.url()).pathname === `/api/chats/${chatPath.split("/").at(-1)}`);
		await action(page, confirming, false);
		const request = await pending;
		await toggleDrawerWithShortcut(page);
		await page.waitForSelector(confirming + ":disabled");
		await request.respond({ status: 503 });
		await page.waitForSelector('[data-testid="delete-failure"]', { visible: true });
		await action(page, '[data-testid="delete-cancel"]', false);
		await action(page, close, true);
		await sidebarClosed(page);
		await checkPracticeRename(page);
	} finally {
		await context.close();
	}
}

async function verifyDesktopPreference(page, viewport) {
	await action(page, close, false);
	await page.waitForSelector(open + '[aria-expanded="false"]');
	await page.reload({ waitUntil: "domcontentloaded" });
	await sidebarClosed(page, false);
	assert.equal(await page.evaluate(() => localStorage.getItem("lh:sidebar-open")), "0");

	// Widening back to the desktop must use its last preference even when
	// the intervening drawer was open.
	await page.setViewport({ ...viewport, width: 639 });
	await openDrawer(page, false);
	await page.setViewport(viewport);
	await sidebarClosed(page, false);
	await waitForFocus(page, open);
	assert.equal(await page.evaluate(() => localStorage.getItem("lh:sidebar-open")), "0");
	await action(page, open, false);
	await page.waitForSelector(inlineSidebar);
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.waitForSelector(inlineSidebar);
	assert.equal(await page.evaluate(() => localStorage.getItem("lh:sidebar-open")), "1");
}

async function checkLesson(origin, viewport) {
	const name = nameOf(viewport);
	const touch = Boolean(viewport.hasTouch);
	const narrow = isNarrow(viewport);
	const { context, page } = await newClient(origin, viewport);
	try {
		if (!narrow) await waitForInlineSidebar(page);
		await checkHomeDictation(page, viewport);
		if (narrow) await checkDrawer(page);
		if (viewport === phoneViewport) {
			await openDrawer(page);
			await checkDrawerRotation(page);
		}
		await enterSidebar(page, viewport);
		await action(page, teaching, touch);
		await page.waitForFunction(() => location.pathname === "/chat/new");
		await page.waitForSelector('main h3');
		if (narrow) await sidebarClosed(page);
		await layout(page, viewport);

		if (viewport === phoneViewport) await submitDraftWithKeyboardOpen(page, opening(name));
		else await submit(page, opening(name), touch);
		await page.waitForFunction(() => /^\/chat\/chat_/.test(location.pathname) && !location.search);
		const route = new URL(page.url()).pathname;
		await readText(page, lesson);
		await layout(page, viewport);

		await action(page, modelButton, touch);
		await bounds(page, '[data-testid="model-menu"]');
		await page.keyboard.press("Escape");
		await page.waitForSelector('[data-testid="model-menu"]', { hidden: true });
		await submit(page, followUp(name), touch);
		await readText(page, answer);
		assert.ok(modelRequests.some(body => body?.includes(opening(name))));
		assert.ok(modelRequests.some(body => body?.includes(followUp(name))));

		if (viewport === phoneViewport) {
			await checkSidebarContextMenus(page, route.split("/").at(-1));
			await openDrawerWithShortcut(page);
			await page.keyboard.press("Escape");
			await sidebarClosed(page);
			await waitForFocus(page, drawerOpener);
			await openDrawerWithShortcut(page);
			await checkDrawerRotation(page);
			await page.setViewport(rotatedPhoneViewport);
			await waitForInlineSidebar(page);
			await action(page, close, true);
			await sidebarClosed(page, false);
			await page.setViewport(phoneViewport);
			await sidebarClosed(page);
			await openDrawerWithShortcut(page);
			await checkDrawerRotation(page, open);
		}

		if (narrow) await openDrawer(page);
		await page.reload({ waitUntil: "domcontentloaded" });
		if (narrow) await sidebarClosed(page);
		else await waitForInlineSidebar(page);
		await readText(page, lesson);
		await readText(page, answer);
		await layout(page, viewport);

		const secondViewport = touch ? desktopViewport : phoneViewport;
		const second = await newClient(origin, secondViewport);
		try {
			assert.equal(await second.page.evaluate(() => localStorage.getItem("lh:sidebar-open")), null);
			if (isNarrow(secondViewport)) await sidebarClosed(second.page);
			await enterSidebar(second.page, secondViewport);
			const row = `[data-session-id="${route.split("/").at(-1)}"]`;
			if (isNarrow(secondViewport)) {
				await second.page.waitForSelector(row);
				await second.page.$eval(row, element => element.scrollIntoView({ block: "nearest" }));
				await bounds(second.page, row, 44);
			}
			await action(second.page, row, secondViewport.hasTouch);
			await second.page.waitForFunction(value => location.pathname === value, {}, route);
			if (isNarrow(secondViewport)) await sidebarClosed(second.page);
			await readText(second.page, lesson);
			await readText(second.page, answer);
			await layout(second.page, secondViewport);
		} finally {
			await second.context.close();
		}
		if (!narrow) await verifyDesktopPreference(page, viewport);
	} catch (error) {
		throw new Error(`Viewport ${name}: ${error.message}`, { cause: error });
	} finally {
		await context.close();
	}
}

try {
	await installPreparationFixture();
	await fs.writeFile(path.join(profile, "auth.json"), "{}\n", { mode: 0o600 });
	const providerPort = await listen(stub);
	const origin = await startApp();
	browser = await puppeteer.launch({
		channel: "chrome",
		headless: true,
		userDataDir: path.join(profile, "browser"),
		args: ["--disable-background-networking", "--disable-sync", "--no-first-run",
			// Without an audio input Chrome rejects getUserMedia with
			// NotFoundError before it consults the microphone permission.
			"--use-fake-device-for-media-stream",
			// Ubuntu runners block Chrome's user-namespace sandbox.
			...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
		],
	});

	for (const viewport of viewports) {
		const { context, page } = await newClient(origin, viewport);
		try {
			await page.waitForFunction(() => !!document.querySelector('[data-testid="setup-cta"], [data-testid="setup-cta-keys"]'));
			if (isNarrow(viewport)) await sidebarClosed(page);
			else await waitForInlineSidebar(page);
			await layout(page, viewport);
		} catch (error) {
			throw new Error(`Empty profile at ${nameOf(viewport)}: ${error.message}`, { cause: error });
		} finally {
			await context.close();
		}
	}

	await configureModel(origin, providerPort);
	await checkDeniedDictation(origin, providerPort);
	await checkHomeAndChatWithKeyboardOpen(origin);
	await checkHomePracticeRetry(origin);
	console.log("Short home retry, practice picker, and chat preparation retry passed");
	await checkHomeImageRetry(origin);
	console.log("Short home retry kept the removable image and sent the original remaining attachment");
	for (const viewport of viewports) {
		await checkLesson(origin, viewport);
		console.log(`${nameOf(viewport)}: start, new session, lesson, answer, sidebar, reload, and second client passed`);
	}
	await checkDraftRetry(origin);
	console.log("Practice draft retry and picker at 412x200 and 360x200, and session rename at 360px passed");
	assert.deepEqual(pageErrors, [], "uncaught errors in Chromium");
} catch (error) {
	console.error(appLogs);
	throw error;
} finally {
	try {
		await browser?.close();
		if (app?.pid) await stopOwnedSmokeServer(app);
	} finally {
		if (stub.listening) await new Promise(resolve => stub.close(resolve));
		await fs.rm(profile, { recursive: true, force: true });
	}
}
