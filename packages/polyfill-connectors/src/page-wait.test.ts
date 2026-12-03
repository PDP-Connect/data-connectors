// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "./connector-diagnostic.ts";
import { pausePage } from "./page-wait.ts";
import { recordWait, reportWaitTotals, waitTotals } from "./wait-ledger.ts";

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
