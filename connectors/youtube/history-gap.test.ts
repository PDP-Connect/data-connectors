// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import type { collectYoutubeBrowser } from "./index.ts";
import { collectYoutubeHistoryPageShim } from "./pageshim.ts";

interface Row {
	video_id: string;
	video_title: string;
	video_url: string;
	watched_date_label: string;
}

const row = (id: string, label: string): Row => ({
	video_id: id,
	video_title: `Title ${id}`,
	video_url: `https://www.youtube.com/watch?v=${id}`,
	watched_date_label: label,
});

interface FixturePage {
	rows: Row[];
	rowPositions: number[];
	videoItems: number;
	nextContinuation?: string;
}

async function walk(pages: FixturePage[]) {
	const messages: Array<Record<string, unknown>> = [];
	const records: Array<Record<string, unknown>> = [];
	let apiReads = 0;
	const page = {
		goto: async () => undefined,
		locator: () => ({
			count: async () => 1,
			first: () => ({ click: async () => undefined }),
		}),
		waitForFunction: async () => ({
			jsonValue: async () => "content",
			dispose: async () => undefined,
		}),
		waitForTimeout: async () => undefined,
		evaluate: async (fn: { name: string; toString(): string }) => {
			switch (fn.name) {
				case "hasYoutubeSessionOnCurrentPage":
					return true;
				case "readListEnd":
					return { pageBlocked: false, verifiedEmpty: false };
				case "readHistoryApiPage": {
					const next = pages[apiReads];
					apiReads += 1;
					assert.ok(next, "the walk asked for a page the source never had");
					return {
						ok: true,
						signedIn: true,
						evidence: {
							recognized: true,
							hasContinuation: next.nextContinuation !== undefined,
							nextContinuation: next.nextContinuation,
						},
						rows: next.rows,
						rowPositions: next.rowPositions,
						skippedItems: 0,
						videoItems: next.videoItems,
					};
				}
				default:
					if (fn.toString().includes("getFullYear")) return [2026, 11, 7];
					throw new Error(`Unexpected fixture evaluation: ${fn.name}`);
			}
		},
	};
	const ctx = {
		page,
		requested: new Map([["watch_history", { name: "watch_history" }]]),
		emit: async (message: Record<string, unknown>) => {
			messages.push(message);
		},
		emitRecord: async (_stream: string, record: Record<string, unknown>) => {
			records.push(record);
		},
		progress: async () => undefined,
	} as unknown as Parameters<typeof collectYoutubeBrowser>[0];
	await collectYoutubeHistoryPageShim(ctx);
	return { messages, records, apiReads };
}

test("a newest entry that fails to parse stops the walk: the same video from last week is not saved under it", async () => {
	// Page 1: video V watched today, its renderer does not parse (item 0).
	// Page 2: V again, watched last week. Saving that row would claim last
	// week was V's most recent watch.
	const result = await walk([
		{ rows: [], rowPositions: [], videoItems: 1, nextContinuation: "t1" },
		{
			rows: [row("videoV", "Last week")],
			rowPositions: [0],
			videoItems: 1,
		},
	]);
	assert.deepEqual(result.records, []);
	assert.equal(result.apiReads, 1);
	assert.ok(result.messages.every((m) => m.type !== "STATE"));
	const skip = result.messages.find((m) => m.type === "SKIP_RESULT");
	assert.equal(skip?.reason, "inventory_not_proven_complete");
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
});

test("only the rows before the first unparsed entry are saved", async () => {
	const result = await walk([
		{
			rows: [row("videoA", "Today"), row("videoB", "Today")],
			rowPositions: [0, 2],
			videoItems: 3,
			nextContinuation: "t1",
		},
		{ rows: [row("videoC", "Last week")], rowPositions: [0], videoItems: 1 },
	]);
	assert.deepEqual(
		result.records.map((record) => record.video_id),
		["videoA"],
	);
	assert.equal(result.apiReads, 1);
	assert.ok(result.messages.every((m) => m.type !== "STATE"));
});

test("two clean pages are saved in full and checkpointed", async () => {
	const result = await walk([
		{
			rows: [row("videoA", "Today")],
			rowPositions: [0],
			videoItems: 1,
			nextContinuation: "t1",
		},
		{ rows: [row("videoB", "Last week")], rowPositions: [0], videoItems: 1 },
	]);
	assert.deepEqual(
		result.records.map((record) => record.video_id),
		["videoA", "videoB"],
	);
	assert.ok(result.messages.some((m) => m.type === "STATE"));
});
