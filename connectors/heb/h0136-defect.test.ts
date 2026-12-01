// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
function pick(name: string): string {
	const start = source.indexOf(`function ${name}(`);
	const end = source.indexOf("\n}\n", start);
	assert.ok(start >= 0 && end > start, name);
	return source.slice(start, end + 2);
}

test("the H-E-B gap carries trusted item-count evidence through retries", async () => {
	const observed: unknown[] = [];
	const { buildHebDetailGap, recover } = runInNewContext(
		stripTypeScriptTypes(
			[
				pick("buildHebDetailGap"),
				pick("readRecoverableHebOrderDetailGap"),
				"async " + pick("recoverPendingOrderItemDetailGapPage"),
				"({buildHebDetailGap, recover: recoverPendingOrderItemDetailGapPage})",
			].join("\n"),
		),
		{
			buildDetailGap: (input: unknown) => input,
			classifyHebDetailFailure: () => "transient",
			resolveOrderDetail: async (
				_page: unknown,
				_flags: unknown,
				_id: string,
				opts: { expectedItemCount?: number },
			) => {
				observed.push(opts.expectedItemCount);
				return {
					status: "failed",
					reason: "temporary_unavailable",
					failureKind: "parse_missing",
				};
			},
		},
	);
	const emitted: { locator: { item_count?: number } }[] = [];
	const fixture = (count: unknown) => ({
		stream: "order_items",
		status: "pending",
		gap_id: "fixture-gap",
		record_key: "fixture-order",
		detail_locator: {
			kind: "heb.order_detail",
			order_id: "fixture-order",
			order_date: "2026-07-14",
			item_count: count,
		},
	});
	await recover(
		{},
		{
			emit: async (message: (typeof emitted)[number]) => {
				emitted.push(message);
			},
		},
		{ detailAttempts: 0 },
		[fixture(2), fixture("2"), fixture(2.5), fixture(undefined)],
		5,
	);
	assert.deepEqual(observed, [2, undefined, undefined, undefined]);
	assert.deepEqual(
		emitted.map((message) => message.locator.item_count),
		[2, undefined, undefined, undefined],
	);
	assert.equal(
		buildHebDetailGap(
			"fixture-order",
			"temporary_unavailable",
			"parse_missing",
			"2026-07-14",
			undefined,
			{},
			2,
		).locator.item_count,
		2,
	);
});
