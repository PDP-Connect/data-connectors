// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { collectYoutubeBrowser } from "./index.ts";
import { collectYoutubeHistoryPageShim } from "./pageshim.ts";

test("a profile parse failure still saves all independent streams on the phone path", async () => {
	const otherStreams = [
		"subscriptions",
		"playlists",
		"playlist_items",
		"likes",
		"watch_later",
		"watch_history",
	];
	const requested = new Map(
		["profile", ...otherStreams].map((name) => [name, { name }]),
	);
	const messages: Array<{
		type: string;
		stream?: string;
		recovery_hint?: { retryable?: boolean };
	}> = [];
	const records = new Map<string, Record<string, unknown>[]>();
	const end = {
		dataReadable: true,
		dataItemCount: 1,
		dataHasContinuation: false,
		pageBlocked: false,
		declaredTotal: 1,
		domItemCount: 1,
	};
	const video = {
		video_id: "fixture1234",
		video_title: "Fixture video",
		video_url: "https://www.youtube.com/watch?v=fixture1234",
		watched_date_label: "Yesterday",
	};
	let current = "/";
	const visits: string[] = [];
	const page = {
		goto: async (url: string) => {
			const parsed = new URL(url);
			parsed.searchParams.delete("hl");
			current = parsed.pathname + parsed.search;
			visits.push(current);
		},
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
				case "readOwnAccount":
					assert.equal(current, "/");
					throw new SyntaxError("invented profile parse failure");
				case "hasYoutubeSessionOnCurrentPage":
					return true;
				case "readSubscriptions":
					return [{ channel_url: "https://www.youtube.com/@fixture" }];
				case "readPlaylistLinks":
					return [
						{
							id: "PLfixture",
							url: "https://www.youtube.com/playlist?list=PLfixture",
						},
					];
				case "readPlaylistHeader":
					return { title: "Fixture playlist" };
				case "readVideos":
					return [video];
				case "readListEnd":
					return end;
				case "readHistoryApiPage":
					assert.equal(current, "/feed/history");
					return {
						ok: true,
						signedIn: true,
						evidence: { recognized: true, hasContinuation: false },
						rows: [video],
						skippedItems: 0,
						videoItems: 1,
					};
				default:
					if (fn.toString().includes("getFullYear")) return [2026, 11, 7];
					if (fn.toString().includes("scrollBy")) return undefined;
					throw new Error("Unexpected fixture evaluation: " + fn.name);
			}
		},
	};
	const ctx = {
		page,
		requested,
		emit: async (message: (typeof messages)[number]) => {
			messages.push(message);
		},
		emitRecord: async (stream: string, record: Record<string, unknown>) => {
			records.set(stream, [...(records.get(stream) ?? []), record]);
		},
		reportStreamFailure: async (
			stream: string,
			_message: string,
			options: { retryable: boolean },
		) => {
			messages.push({ type: "SKIP_RESULT", stream, recovery_hint: options });
		},
		progress: async () => undefined,
	} as unknown as Parameters<typeof collectYoutubeBrowser>[0];
	// This is the dispatch order of scripts/pageshim/entries/youtube.ts:
	// use the shared collector for non-history streams, then the phone history walk.
	const nonHistory = new Map(ctx.requested);
	nonHistory.delete("watch_history");
	await collectYoutubeBrowser({ ...ctx, requested: nonHistory });
	await collectYoutubeHistoryPageShim(ctx);

	for (const stream of otherStreams)
		assert.equal(records.get(stream)?.length, 1, stream);
	assert.equal(records.has("profile"), false);
	assert.deepEqual(
		messages.filter(({ stream }) => stream === "profile"),
		[
			{
				type: "SKIP_RESULT",
				stream: "profile",
				recovery_hint: { retryable: true },
			},
		],
	);
	assert.equal(visits.at(-1), "/feed/history");
	assert.ok(
		messages.some(
			({ type, stream }) => type === "STATE" && stream === "watch_history",
		),
	);
});

test("a confirmed closed page still aborts profile collection", async () => {
	const browserClosed = new Error("invented closed browser");
	const visited: string[] = [];
	const ctx = {
		page: {
			goto: async (url: string) => {
				visited.push(new URL(url).pathname);
				throw browserClosed;
			},
			isClosed: () => true,
		},
		requested: new Map([
			["profile", {}],
			["subscriptions", {}],
		]),
	} as unknown as Parameters<typeof collectYoutubeBrowser>[0];
	await assert.rejects(
		collectYoutubeBrowser(ctx),
		(error) => error === browserClosed,
	);
	assert.deepEqual(visited, ["/"]);
});
