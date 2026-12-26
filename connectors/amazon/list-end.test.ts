// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Where a year's order list ends. Amazon can show the top of a list page before
 * the orders on it, so a page without orders is the end only when Amazon says so.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { chromium } from "patchright";
import type { Page } from "playwright";
import { scrapeListPage } from "./index.ts";

const card = (n: number): string =>
	`<div class="order-card js-order-card"><ul><li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>March 3, 2024</span></li><li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>$10.00</span></li><li><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span><span>111-0000000-${String(n).padStart(7, "0")}</span></div></li></ul></div>`;

test("a later page that shows its header before its orders is read, not taken for the end", async () => {
	const cards = JSON.stringify([11, 12, 13].map(card).join(""));
	const html = `<!doctype html><html><head><title>Your Orders</title></head><body><h1 id="yourOrdersHeader">Your Orders</h1><div class="your-orders-content-container"><input id="searchOrdersInput"><div id="ordersContainer"></div></div><script>setTimeout(() => { document.getElementById("ordersContainer").innerHTML = ${cards.replaceAll("</", "<\\/")}; }, 1500);</script></body></html>`;
	const browser = await chromium.launch({
		headless: true,
		proxy: { server: "http://127.0.0.1:9" },
		args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
	});
	try {
		const page = await browser.newPage();
		await page.route("**/*", (route) =>
			route.fulfill({ status: 200, contentType: "text/html", body: html }),
		);
		const messages: EmittedMessage[] = [];
		const { orders } = await scrapeListPage(
			page as unknown as Page,
			null,
			2024,
			10,
			async (message) => {
				messages.push(message);
			},
		);
		assert.equal(orders.length, 3);
		assert.deepEqual(messages, []);
	} finally {
		await browser.close();
	}
});
