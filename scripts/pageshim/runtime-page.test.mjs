// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The phone page facade offers the Playwright page members that shared
// collectors call, built only from host methods the phone already has.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { playwrightPageFacade } from "./runtime.ts";

const PAGE_ORIGIN = "https://app.example";

/** A fake host: page scripts run in a vm context with a small DOM. */
function fakeHost() {
	const calls = [];
	const clicks = [];
	let centeredElement = null;
	// Each element is a visible, enabled control unless a test says otherwise.
	const element = (id, look = {}) => ({
		id,
		width: 40,
		height: 20,
		visibility: "visible",
		disabled: false,
		ariaDisabled: false,
		...look,
	});
	const elements = new Map([
		["li.item", [element("a"), element("b"), element("c")]],
		["button#go", [element("go-1"), element("go-2")]],
		["button#off", [element("off", { disabled: true })]],
		["button#aria-off", [element("aria-off", { ariaDisabled: true })]],
		["button#none-sized", [element("none-sized", { width: 0, height: 0 })]],
		["button#invisible", [element("invisible", { visibility: "hidden" })]],
		["button#collapsed", [element("collapsed", { visibility: "collapse" })]],
		["button#wide", [element("wide", { width: 1000 })]],
	]);
	for (const list of elements.values())
		for (const item of list) {
			item.click = () => clicks.push(item.id);
			item.getBoundingClientRect = () => ({
				x: centeredElement === item ? 10 : -50,
				y: 20,
				width: item.width,
				height: item.height,
			});
			item.scrollIntoView = ({ block }) => {
				assert.equal(block, "center");
				centeredElement = item;
			};
			item.contains = (node) => node === item || node?.parentElement === item;
			item.matches = (selector) => selector === ":disabled" && item.disabled;
			item.closest = (selector) =>
				selector === '[aria-disabled="true"]' && item.ariaDisabled ? item : null;
		}
	const context = vm.createContext({
		document: {
			querySelectorAll: (selector) => elements.get(selector) ?? [],
			elementFromPoint: (x, y) => x === 30 && y === 30 ? centeredElement : null,
			querySelector: (selector) => elements.get(selector)?.[0] ?? null,
		},
		getComputedStyle: (item) => ({ visibility: item.visibility }),
		window: { innerWidth: 400, innerHeight: 300 },
	});
	const respond = (status, text) => ({
		ok: status >= 200 && status < 300, status, text,
		json: (() => { try { return JSON.parse(text); } catch { return null; } })(),
		headers: { "content-type": "application/json" },
	});
	const shim = {
		requestedScopes: () => [],
		evaluate: async (code) => {
			calls.push(["evaluate"]);
			return vm.runInContext(code, context);
		},
		goto: async () => null,
		sleep: async (ms) => {
			calls.push(["sleep", ms]);
			await new Promise((resolve) => setTimeout(resolve, ms));
		},
		httpFetch: async (url, opts) => {
			calls.push(["httpFetch", url, opts]);
			// This host refuses requests outside the page origin.
			if (new URL(url).origin !== PAGE_ORIGIN) return { ...respond(0, ""), headers: {} };
			return respond(200, JSON.stringify({ method: opts?.method, body: opts?.body ?? null }));
		},
	};
	return { shim, calls, clicks, context };
}

test("waitForTimeout waits without a bridge call", async () => {
	const { shim, calls } = fakeHost();
	const page = playwrightPageFacade(shim);
	assert.equal(typeof page.waitForTimeout, "function");
	const started = performance.now();
	await page.waitForTimeout(40);
	assert.ok(performance.now() - started >= 35);
	assert.deepEqual(calls, []);
});

test("locator().count() counts matching elements in the page", async () => {
	const { shim } = fakeHost();
	const page = playwrightPageFacade(shim);
	assert.equal(await page.locator("li.item").count(), 3);
	assert.equal(await page.locator("li.missing").count(), 0);
});

test("locator().first().click() clicks the first match in the page", async () => {
	const { shim, clicks } = fakeHost();
	const page = playwrightPageFacade(shim);
	await page.locator("button#go").first().click();
	assert.deepEqual(clicks, ["go-1"]);
	await assert.rejects(
		page.locator("button#none").first().click({ timeout: 50 }),
		/locator_click_target_missing: button#none/,
	);
	assert.deepEqual(clicks, ["go-1"]);
});

test("locator().first().click() refuses a disabled control, as Playwright's actionability check does", async () => {
	const { shim, clicks } = fakeHost();
	const page = playwrightPageFacade(shim);
	for (const selector of ["button#off", "button#aria-off"])
		await assert.rejects(
			page.locator(selector).first().click({ timeout: 50 }),
			new RegExp(`locator_click_target_disabled: ${selector}`),
		);
	assert.deepEqual(clicks, []);
});

test("locator().first().click() refuses a hidden control, as Playwright's actionability check does", async () => {
	const { shim, clicks } = fakeHost();
	const page = playwrightPageFacade(shim);
	for (const selector of ["button#none-sized", "button#invisible", "button#collapsed"])
		await assert.rejects(
			page.locator(selector).first().click({ timeout: 50 }),
			new RegExp(`locator_click_target_hidden: ${selector}`),
		);
	assert.deepEqual(clicks, []);
});

test("locator().first().click() waits for a control to become clickable", async () => {
	const { shim, clicks, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	const [target] = context.document.querySelectorAll("button#off");
	setTimeout(() => {
		target.disabled = false;
	}, 30);
	await page.locator("button#off").first().click({ timeout: 2_000 });
	assert.deepEqual(clicks, ["off"]);
});

test("locator().first().click() waits for an overlay to leave the target", async () => {
	const { shim, clicks, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	const target = context.document.querySelector("button#go");
	const hitTest = context.document.elementFromPoint;
	const child = { parentElement: target };
	const overlay = {};
	let waiting = true;
	context.document.elementFromPoint = (x, y) =>
		hitTest(x, y) === target ? (waiting ? overlay : child) : null;
	shim.sleep = async () => {
		assert.deepEqual(clicks, []);
		assert.equal(waiting, true, "the click retries after the overlay is removed");
		waiting = false;
	};
	await page.locator("button#go").first().click({ timeout: 2_000 });
	assert.equal(waiting, false, "the click waited for the overlay to be removed");
	assert.deepEqual(clicks, ["go-1"]);
});

test("locator().first().click() hit-tests the part of the target inside the viewport", async () => {
	const { shim, clicks, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	const target = context.document.querySelector("button#wide");
	// The page reports nothing outside the 400x300 viewport, as a browser does.
	context.document.elementFromPoint = (x, y) =>
		x >= 10 && x <= 400 && y >= 20 && y <= 40 ? target : null;
	await page.locator("button#wide").first().click({ timeout: 200 });
	assert.deepEqual(clicks, ["wide"]);
});

test("locator().first().click() times out while an overlay blocks the target", async () => {
	const { shim, clicks, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	const overlay = {};
	context.document.elementFromPoint = () => overlay;
	await assert.rejects(
		page.locator("button#go").first().click({ timeout: 50 }),
		/locator_click_target_obscured: button#go/,
	);
	assert.deepEqual(clicks, []);
});

test("locator().first().click() does not click after its timeout", async () => {
	const { shim, clicks, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	const [target] = context.document.querySelectorAll("button#off");
	// The control becomes usable after the deadline but before a 100 ms
	// poll that started before the deadline would end.
	setTimeout(() => {
		target.disabled = false;
	}, 170);
	await assert.rejects(
		page.locator("button#off").first().click({ timeout: 150 }),
		/locator_click_target_disabled: button#off/,
	);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.deepEqual(clicks, []);
});

test("locator().first().click() refuses a timeout that is not a positive finite number", async () => {
	const { shim, clicks } = fakeHost();
	const page = playwrightPageFacade(shim);
	for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5"])
		await assert.rejects(
			page.locator("button#go").first().click({ timeout }),
			/locator_click_invalid_timeout/,
		);
	assert.deepEqual(clicks, []);
});

test("locator().first().click() refuses options it cannot honor", async () => {
	const { shim, clicks } = fakeHost();
	const page = playwrightPageFacade(shim);
	for (const options of [{ force: true }, { position: { x: 1, y: 1 } }, { trial: true }])
		await assert.rejects(
			page.locator("button#go").first().click(options),
			new RegExp(`locator_click_unsupported_option: ${Object.keys(options)[0]}`),
		);
	assert.deepEqual(clicks, []);
	await page.locator("button#go").first().click({ timeout: 1_000 });
	assert.deepEqual(clicks, ["go-1"]);
});

test("waitForFunction jsonValue() returns the value the wait observed", async () => {
	const { shim, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	// Each read changes the page value; the wait succeeds on the second read.
	const handle = await page.waitForFunction(
		(label) => {
			globalThis.reads = (globalThis.reads ?? 0) + 1;
			return globalThis.reads >= 2 ? `${label}-${globalThis.reads}` : false;
		},
		"read",
		{ timeout: 2_000, polling: 1 },
	);
	assert.equal(await handle.jsonValue(), "read-2");
	assert.equal(context.reads, 2, "jsonValue() must not evaluate again");
	await handle.dispose();
});

test("request.post reaches the host with method, body and headers", async () => {
	const { shim, calls } = fakeHost();
	const page = playwrightPageFacade(shim);
	const headers = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
	const response = await page.context().request.post(`${PAGE_ORIGIN}/token`, { data: "a=1&b=2", headers });
	assert.deepEqual(calls, [["httpFetch", `${PAGE_ORIGIN}/token`, { method: "POST", headers, body: "a=1&b=2" }]]);
	assert.equal(response.ok(), true);
	assert.equal(response.status(), 200);
	assert.deepEqual(await response.json(), { method: "POST", body: "a=1&b=2" });
	assert.equal(await response.text(), JSON.stringify({ method: "POST", body: "a=1&b=2" }));
	assert.equal(response.headers()["content-type"], "application/json");
	await response.dispose();
});

test("request.post is refused cross-origin exactly when request.get is", async () => {
	const { shim, calls } = fakeHost();
	const request = playwrightPageFacade(shim).context().request;
	for (const url of [`${PAGE_ORIGIN}/api`, "https://other.example/api"]) {
		const got = await request.get(url);
		const posted = await request.post(url, { data: "x=1" });
		assert.equal(posted.ok(), got.ok(), url);
		assert.equal(posted.status(), got.status(), url);
	}
	assert.equal((await request.post("https://other.example/api", { data: "x=1" })).status(), 0);
	// Both go through the same host request; only the method and body differ.
	const fetches = calls.filter(([method]) => method === "httpFetch");
	assert.deepEqual(fetches.map(([, url, opts]) => [url, opts.method]), [
		[`${PAGE_ORIGIN}/api`, "GET"], [`${PAGE_ORIGIN}/api`, "POST"],
		["https://other.example/api", "GET"], ["https://other.example/api", "POST"],
		["https://other.example/api", "POST"],
	]);
});

test("request.post rejects data it cannot send as text", async () => {
	const { shim, calls } = fakeHost();
	const request = playwrightPageFacade(shim).context().request;
	await assert.rejects(request.post(`${PAGE_ORIGIN}/api`, { data: { a: 1 } }), /string data/);
	assert.deepEqual(calls, []);
});

test("locator click checks the deadline in the page after a delayed retry", async () => {
	const { shim, clicks, context } = fakeHost();
	const page = playwrightPageFacade(shim);
	const target = context.document.querySelector("button#off");
	shim.sleep = async () => {
		target.disabled = false;
	};
	const evaluate = shim.evaluate;
	let attempts = 0;
	shim.evaluate = async (code) => {
		attempts += 1;
		if (attempts === 2) context.Date = { now: () => Number.MAX_SAFE_INTEGER };
		return evaluate(code);
	};
	await assert.rejects(
		page.locator("button#off").first().click({ timeout: 2_000 }),
		/locator_click_target_timeout: button#off/,
	);
	assert.equal(attempts, 2);
	assert.deepEqual(clicks, []);
});
