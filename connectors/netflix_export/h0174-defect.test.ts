// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
	inferDirectHistoryDateOrder,
	parseDirectHistoryDate,
} from "./parsers.ts";

test("impossible calendar dates do not contradict valid Netflix date-order evidence", () => {
	const rows = ["31/02/2026", "02/20/2026", "03/04/2026"];
	const order = inferDirectHistoryDateOrder(rows);
	assert.equal(order, "MDY");
	assert.equal(parseDirectHistoryDate(rows[0], order), null);
	assert.equal(
		parseDirectHistoryDate(rows[2], order),
		"2026-03-04T00:00:00.000Z",
	);
	assert.equal(inferDirectHistoryDateOrder(["20/02/2026", "02/20/2026"]), null);
});
