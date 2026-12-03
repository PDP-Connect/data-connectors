// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { setConnectorDiagnosticSink } from "./connector-diagnostic.ts";
import { waitForSelectorCountChange } from "./page-wait.ts";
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

test("returns once new rows render and hold still, well before the limit", async () => {
	clearTotals();
	await withPage(
		`<ul><li></li></ul><script>
			setTimeout(() => document.querySelector("ul").append(document.createElement("li")), 200);
			setTimeout(() => document.querySelector("ul").append(document.createElement("li")), 260);
		</script>`,
		async (page) => {
			const started = performance.now();
			const outcome = await waitForSelectorCountChange(page, {
				selector: "li",
				timeoutMs: 5_000,
				reason: "test_rows",
			});
			const waited = performance.now() - started;
			assert.equal(outcome, "changed");
			assert.ok(waited < 2_000, `waited ${waited} ms`);
			// The second row lands inside the quiet window, so both are counted.
			assert.equal(await page.locator("li").count(), 3);
		},
	);
	const [total] = waitTotals();
	assert.equal(total?.reason, "test_rows");
	assert.equal(total?.waits, 1);
	assert.equal(total?.timeouts, 0);
});

test("a page that does not change waits out the limit and says so", async () => {
	clearTotals();
	await withPage("<ul><li></li></ul>", async (page) => {
		const started = performance.now();
		const outcome = await waitForSelectorCountChange(page, {
			selector: "li",
			timeoutMs: 400,
			reason: "test_still",
		});
		assert.equal(outcome, "timeout");
		assert.ok(performance.now() - started >= 380);
	});
	assert.equal(waitTotals()[0]?.timeouts, 1);
});

test("a count that changes and changes back is no change", async () => {
	await withPage(
		`<ul><li></li></ul><script>
			setTimeout(() => document.querySelector("ul").append(document.createElement("li")), 50);
			setTimeout(() => document.querySelector("li").remove(), 100);
		</script>`,
		async (page) => {
			const outcome = await waitForSelectorCountChange(page, {
				selector: "li",
				timeoutMs: 500,
				quietMs: 200,
				reason: "test_flicker",
			});
			assert.equal(outcome, "timeout");
		},
	);
});

test("a loader far below the viewport means nothing is loading, so the wait returns at once", async () => {
	await withPage(
		`<div style="height:5000px"><li></li></div><span class="more"></span>`,
		async (page) => {
			const started = performance.now();
			const outcome = await waitForSelectorCountChange(page, {
				selector: "li",
				loadingSelector: ".more",
				timeoutMs: 2_000,
				reason: "test_idle",
			});
			assert.equal(outcome, "idle");
			assert.ok(performance.now() - started < 1_000);
		},
	);
});

test("a loader in view, or no loader at all, keeps the wait", async () => {
	const pages = [
		`<li></li><span class="more"></span>`,
		`<div style="height:5000px"><li></li></div>`,
	];
	const outcomes = await Promise.all(
		pages.map(async (html) => {
			let outcome = "";
			await withPage(html, async (page) => {
				outcome = await waitForSelectorCountChange(page, {
					selector: "li",
					loadingSelector: ".more",
					timeoutMs: 300,
					reason: "test_loading",
				});
			});
			return outcome;
		}),
	);
	assert.deepEqual(outcomes, ["timeout", "timeout"]);
});

test("a page that cannot be read still waits the limit, as the fixed wait did", async () => {
	clearTotals();
	const page = {
		evaluate: async () => {
			throw new Error("Execution context was destroyed");
		},
	};
	const started = performance.now();
	const outcome = await waitForSelectorCountChange(page as never, {
		selector: "li",
		timeoutMs: 300,
		reason: "test_navigated",
	});
	assert.equal(outcome, "timeout");
	assert.ok(performance.now() - started >= 280);
	assert.equal(waitTotals()[0]?.reason, "test_navigated");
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
