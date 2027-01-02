// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "patchright";
import { evaluateInMainWorld } from "./main-world.ts";

test("the installed browser driver runs the script where the site's own objects are", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.setContent("<script>window.siteValue = 7;</script>");
		const read = (add: number) =>
			((window as unknown as { siteValue?: number }).siteValue ?? 0) + add;
		assert.equal(await page.evaluate(read, 1), 1, "isolated by default");
		assert.equal(await evaluateInMainWorld(page, read, 1), 8);
		assert.equal(await evaluateInMainWorld(page, "window.siteValue"), 7);
	} finally {
		await browser.close();
	}
});

test("a driver that takes the choice as a fourth argument gets it there, once", async () => {
	const calls: unknown[][] = [];
	const page = {
		evaluate: async (...args: unknown[]) => {
			calls.push(args);
			return "read";
		},
	};
	assert.equal(await evaluateInMainWorld(page, "script", 1), "read");
	assert.deepEqual(calls, [["script", 1, undefined, false]]);
});

test("a script that fails in the page is not run a second time", async () => {
	let calls = 0;
	const page = {
		evaluate: async () => {
			calls += 1;
			throw new Error(
				"page.evaluate: Error: Too many arguments. If you need to pass more than 1",
			);
		},
	};
	await assert.rejects(evaluateInMainWorld(page, "script"), /page\.evaluate/);
	assert.equal(calls, 1);
});
