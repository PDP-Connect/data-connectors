// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { type BrowserData, spotifyCollect } from "./index.ts";

type Track = { id: string; name: string; album: string };
const track = (id: string, name: string, album: string): Track => ({ id, name, album });
const rankedItem = (item: Track) => ({
	data: {
		uri: `spotify:track:${item.id}`,
		name: item.name,
		albumOfTrack: { name: item.album },
		artists: { items: [] },
		trackDuration: { totalMilliseconds: 1000 },
	},
});
const windowPage = (timeRange: "SHORT_TERM" | "LONG_TERM", items: Track[], total: number) => ({
	timeRange,
	payload: { data: { me: { profile: { topTracks: { items: items.map(rankedItem), totalCount: total } } } } },
});

// Fixed requested stream and invented metadata. The real collector consumes
// provider-shaped ranking pages through its existing offline evaluation seam.
// No browser, account, audio, network, or actual host persistence is involved.
function dataFor(short: Track[][], long: Track[]): BrowserData {
	const total = short.reduce((count, page) => count + page.length, 0);
	return {
		profile: null, playlists: [], playlistUris: [], playlist_items: [],
		saved_tracks: [], recently_played_contexts: [], recent_context_pages: [],
		top_artists: [], top_artist_pages: [], top_tracks: [],
		top_track_pages: [
			...short.map(page => windowPage("SHORT_TERM", page, total)),
			windowPage("LONG_TERM", long, long.length),
		],
		sourceCounts: {}, completion: {}, streamFailures: {},
	};
}

test("same-title distinct tracks arriving on later ranking pages survive repeated collection", async () => {
	const a = track("inventedA", "Invented shared title", "Invented album A");
	const b = track("inventedB", "Invented shared title", "Invented album B");
	const c = track("inventedC", "Invented other title", "Invented album C");
	const d = track("inventedD", "Invented new title", "Invented album D");
	const state: Record<string, unknown> = {};
	const stored = new Map<string, Record<string, unknown>>();
	// Declared ranking key: id plus time_range, not the track's text title.
	const key = (id: unknown, window: unknown) => JSON.stringify([id, window]);
	const sync = async (short: Track[][], long: Track[]) => {
		const messages: EmittedMessage[] = [];
		const ctx = {
			state, // The current collect entry point ignores prior full-scan receipts.
			requested: new Map([["top_tracks", {name: "top_tracks"}]]),
			page: { goto: async () => null } as unknown as Parameters<typeof spotifyCollect>[0]["page"],
			progress: async () => {},
			emit: async (message: EmittedMessage) => { messages.push(message); },
			emitRecord: async (stream: string, row: Record<string, unknown>) => {
				assert.equal(stream, "top_tracks");
				stored.set(key(row.id, row.time_range), structuredClone(row));
			},
		};
		await spotifyCollect(ctx, async () => dataFor(short, long));
		// Preserve only a receipt from a clean ordinary collection. This is a
		// synthetic retained-position/store harness, not the production host.
		if (!messages.some(message => message.type === "SKIP_RESULT")) {
			for (const message of messages) {
				if (message.type === "STATE" && message.stream === "top_tracks") {
					state.top_tracks = message.cursor;
				}
			}
		}
	};

	await sync([[a]], [c]);
	assert.deepEqual([...stored.keys()].sort(), [key(a.id, "short_term"), key(c.id, "long_term")].sort());
	assert.ok(state.top_tracks, "initial clean read returned a position receipt");
	const aEdited = { ...a, album: "Invented album A revised" };
	// New distinct recording shares the first recording's display title.
	await sync([[aEdited], [b]], [c]);
	// Another entry moves the two same-title tracks down. A healthy repeat
	// still has all three in the window, across the same page boundary.
	await sync([[d, aEdited], [b]], [c]);
	const windows: [Track, string][] = [
		[aEdited, "short_term"], [b, "short_term"], [d, "short_term"], [c, "long_term"],
	];
	const expected = windows.map(([{ id, name, album }, range]) => {
		return [key(id, range), {
			id, uri: `spotify:track:${id}`, name, album_name: album,
			artist_names: [], duration_ms: 1000, time_range: range,
		}] as const;
	});
	assert.deepEqual(Object.fromEntries(stored), Object.fromEntries(expected));
});
