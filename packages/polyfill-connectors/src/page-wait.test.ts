// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { setConnectorDiagnosticSink } from "./connector-diagnostic.ts";
import { pausePage, waitForSelectorCountStable } from "./page-wait.ts";
import { recordWait, reportWaitTotals, waitTotals } from "./wait-ledger.ts";

async function withPage(
	html: string,
	run: (page: import("playwright").Page) => Promise<void>,
): Promise<void> {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.setContent(html);
		await run(page);
	} finally {
		await browser.close();
	}
}

function clearTotals(): void {
	setConnectorDiagnosticSink(() => undefined);
	reportWaitTotals();
	setConnectorDiagnosticSink(undefined);
}

test("a page pause waits its full time and is recorded under its reason", async () => {
	clearTotals();
	const asked: number[] = [];
	const page = {
		waitForTimeout: async (ms: number) => {
			asked.push(ms);
			await new Promise((resolve) => setTimeout(resolve, ms));
		},
	};
	await pausePage(page, 120, "test_pause");
	assert.deepEqual(asked, [120]);
	const [total] = waitTotals();
	assert.equal(total?.reason, "test_pause");
	assert.equal(total?.waits, 1);
	assert.ok((total?.ms ?? 0) >= 110);
	assert.equal(total?.timeouts, 0);
});

test("a pause cut short by a closed page is still recorded, and its error still ends the run", async () => {
	clearTotals();
	const page = {
		waitForTimeout: async (_ms: number) => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			throw new Error("Target page, context or browser has been closed");
		},
	};
	await assert.rejects(pausePage(page, 1_000, "test_pause"), /has been closed/);
	const [total] = waitTotals();
	assert.equal(total?.reason, "test_pause");
	assert.equal(total?.waits, 1);
	assert.ok((total?.ms ?? 0) >= 20);
	assert.equal(total?.timeouts, 0);
});

test("the run's wait totals are written as one diagnostic line per reason, longest first", () => {
	clearTotals();
	recordWait("short", 100);
	recordWait("long", 900, true);
	recordWait("short", 150);
	const lines: string[] = [];
	setConnectorDiagnosticSink((line) => lines.push(line));
	try {
		reportWaitTotals();
		reportWaitTotals();
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.deepEqual(lines, [
		'[runtime-diagnostic] wait_total {"reason":"long","waits":1,"ms":900,"timeouts":1}',
		'[runtime-diagnostic] wait_total {"reason":"short","waits":2,"ms":250,"timeouts":0}',
	]);
});

test("count stable: returns once the matches hold still, well before the limit", async () => {
	clearTotals();
	await withPage(
		`<ul><li></li></ul><script>
			setTimeout(() => document.querySelector("ul").append(document.createElement("li")), 150);
		</script>`,
		async (page) => {
			const started = performance.now();
			const outcome = await waitForSelectorCountStable(page, {
				selector: "li",
				quietMs: 300,
				timeoutMs: 5_000,
				reason: "test_stable",
			});
			const waited = performance.now() - started;
			assert.equal(outcome, "stable");
			// The late row restarts the quiet window, so it is counted.
			assert.equal(await page.locator("li").count(), 2);
			assert.ok(waited >= 400, `waited ${waited} ms`);
			assert.ok(waited < 2_500, `waited ${waited} ms`);
		},
	);
	const [total] = waitTotals();
	assert.equal(total?.reason, "test_stable");
	assert.equal(total?.timeouts, 0);
});

test("count stable: a count that never holds still runs to the limit and says so", async () => {
	clearTotals();
	await withPage(
		`<ul><li></li></ul><script>
			setInterval(() => document.querySelector("ul").append(document.createElement("li")), 100);
		</script>`,
		async (page) => {
			const started = performance.now();
			const outcome = await waitForSelectorCountStable(page, {
				selector: "li",
				quietMs: 400,
				timeoutMs: 1_200,
				reason: "test_stable_cap",
			});
			const waited = performance.now() - started;
			assert.equal(outcome, "timeout");
			assert.ok(waited >= 1_150, `waited ${waited} ms`);
			assert.ok(waited < 3_000, `waited ${waited} ms`);
		},
	);
	assert.equal(waitTotals()[0]?.timeouts, 1);
});

test("count stable: fewer matches than minCount runs to the limit", async () => {
	await withPage("<ul></ul>", async (page) => {
		const started = performance.now();
		const outcome = await waitForSelectorCountStable(page, {
			selector: "li",
			quietMs: 100,
			timeoutMs: 600,
			reason: "test_stable_min",
		});
		assert.equal(outcome, "timeout");
		assert.ok(performance.now() - started >= 550);
	});
});

test("count stable: a matching path ends the wait at once", async () => {
	clearTotals();
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://example.test/**", (route) =>
			route.fulfill({ contentType: "text/html", body: "<p>offer</p>" }),
		);
		await page.goto("https://example.test/my/banking-offer/x");
		const started = performance.now();
		const outcome = await waitForSelectorCountStable(page, {
			selector: "button",
			exitOnPath: [/^\/my\/banking-offer(?:\/|$)/iu],
			quietMs: 300,
			timeoutMs: 5_000,
			reason: "test_stable_path",
		});
		assert.equal(outcome, "path");
		assert.ok(performance.now() - started < 1_000);
	} finally {
		await browser.close();
	}
});

test("count stable: a timeout of 0 returns without touching the page", async () => {
	const outcome = await waitForSelectorCountStable(
		{
			evaluate: () => {
				throw new Error("must not run");
			},
		} as never,
		{ selector: "li", quietMs: 100, timeoutMs: 0, reason: "test_zero" },
	);
	assert.equal(outcome, "timeout");
});

test("count stable: a page that cannot run the wait sleeps out the limit through fallbackSleep", async () => {
	clearTotals();
	const slept: number[] = [];
	const outcome = await waitForSelectorCountStable(
		{ evaluate: () => Promise.reject(new Error("closed")) } as never,
		{
			selector: "li",
			quietMs: 100,
			timeoutMs: 700,
			reason: "test_fallback",
			fallbackSleep: (ms) => {
				slept.push(ms);
				return Promise.resolve();
			},
		},
	);
	assert.equal(outcome, "timeout");
	assert.equal(slept.length, 1);
	assert.ok((slept[0] ?? 0) > 600 && (slept[0] ?? 0) <= 700);
	assert.equal(waitTotals()[0]?.timeouts, 1);
});
