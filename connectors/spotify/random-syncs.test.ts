// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import type { SpotifyEndEvidence } from "./completion-evidence.ts";
import { type BrowserData, spotifyCollect } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAMS = ["saved_tracks", "playlists", "playlist_items", "recently_played_contexts"] as const;
type Stream = (typeof STREAMS)[number];
type Fault = "page" | "row" | "stop" | "revision";
type Step = { change?: number; since?: string; until?: string; fault?: Fault; target?: Stream };
const instant = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();
type Source = {
	saved: RecordData[];
	playlist: RecordData[];
	recent: { uri: string; lastPlayedTime: number; lastPlayedTrackUri: string | null }[];
	name: string;
	revision: number;
};

function track(n: number, offset: number): RecordData {
	return {
		id: `track${n}`, identity_unresolved: false, name: `Synthetic track ${n}`,
		artist_names: [], album_name: null, duration_ms: 1000, popularity: null,
		added_at: instant(offset), isrc: null, uri: `spotify:track:track${n}`,
		explicit: null, album_artist_names: [],
	};
}

function context(n: number, offset: number): Source["recent"][number] {
	return { uri: `spotify:album:album${n}`, lastPlayedTime: Date.parse(instant(offset)), lastPlayedTrackUri: `spotify:track:track${n}` };
}

function initial(): Source {
	return {
		saved: Array.from({ length: 5 }, (_, i) => track(i + 1, i + 1)),
		playlist: Array.from({ length: 5 }, (_, i) => track(i + 1, i + 1)),
		recent: Array.from({ length: 5 }, (_, i) => context(i + 1, i + 1)),
		name: "Synthetic playlist", revision: 0,
	};
}

function change(source: Source, n: number) {
	for (const rows of [source.saved, source.playlist]) {
		if (n === 1) rows.splice(rows.findIndex((r) => r.id === "track3"), 1);
		rows.unshift(track(100 + n, 12 + n), track(200 + n, 0));
		rows.find((r) => r.id === "track2")!.name = `Revised track ${n}`;
	}
	if (n === 1) source.recent = source.recent.filter((r) => r.uri !== "spotify:album:album3");
	source.recent.unshift(context(100 + n, 12 + n), context(200 + n, 0));
	source.recent.find((r) => r.uri === "spotify:album:album2")!.lastPlayedTime = Date.parse(instant(15 + n));
	source.name = `Revised playlist ${n}`;
	source.revision = n;
}

/** Independent current-record oracle; positions are the declared playlist-item keys,
 * not a new identity for a track or evidence of deletion. */
function expected(source: Source): Record<Stream, RecordData[]> {
	return {
		saved_tracks: structuredClone(source.saved),
		playlists: [{
			id: "p1", name: source.name, owner_id: "synthetic", owner_name: "Synthetic",
			public: false, collaborative: false, track_count: source.playlist.length,
			snapshot_id: `revision${source.revision}`, description: "",
			uri: "spotify:playlist:p1", followers: null, images: [],
		}],
		playlist_items: source.playlist.map((row, position) => ({
			id: `p1:${position}`, playlist_id: "p1", track_id: row.id,
			uri: row.uri, position, added_at: row.added_at, added_by: null,
			name: row.name, artist_names: row.artist_names, album_name: row.album_name,
			duration_ms: row.duration_ms,
		})),
		recently_played_contexts: source.recent.map((row) => ({
			id: row.uri, uri: row.uri, last_played_time: row.lastPlayedTime,
			last_played_track_uri: row.lastPlayedTrackUri,
		})),
	};
}

function proof(stream: "playlists" | "playlist_items" | "saved_tracks", count: number): SpotifyEndEvidence {
	const library = stream === "saved_tracks" ? "spotify:user:me:collection" : "spotify:user:me";
	return {
		stream, operation: stream === "saved_tracks" ? "fetchLibraryTracks" : stream === "playlists" ? "libraryV3" : "fetchPlaylist",
		navigation: "https://open.spotify.com/", owner: library,
		selector: stream === "saved_tracks" ? library : stream === "playlists" ? "spotify:user:me:library" : "spotify:playlist:p1",
		firstOffset: 0, lastOffset: Math.max(0, Math.ceil(count / 4) - 1) * 4,
		responseOffset: Math.max(0, Math.ceil(count / 4) - 1) * 4, pageCount: Math.max(1, Math.ceil(count / 4)),
		rawCount: count, expectedCount: count, discardedCount: 0, remaining: false,
		terminal: count === 0 ? "empty_verified" : "total_reached",
	};
}

/** Existing browser-data injection seam: provider pages have already been
 * interpreted by the page collector. No browser, network or media.
 * The real post-page coverage, record mapping, scope and host rules still run. */
function browserData(source: Source, step: Step): BrowserData {
	const records = expected(source);
	const pages = [{ playContexts: structuredClone(source.recent) }];
	const sourceCounts = Object.fromEntries(STREAMS.map((name) => [
		name, { considered: records[name].length, covered: records[name].length },
	]));
	const data: BrowserData = {
		...records, profile: null, playlistUris: ["spotify:playlist:p1"],
		recent_context_pages: pages, top_artists: [], top_tracks: [],
		top_artist_pages: [], top_track_pages: [], sourceCounts,
		streamFailures: {},
		completion: {
			playlists: proof("playlists", records.playlists.length),
			playlist_items: proof("playlist_items", records.playlist_items.length),
			saved_tracks: proof("saved_tracks", records.saved_tracks.length),
		},
		diagnostics: {
			webVersion: "synthetic", detectedWebVersion: null, hashesFound: [], hashesMissing: [],
			hashesFromPlayerRequests: [], hashSources: {}, precacheEntries: 0,
			bundlesBySource: {}, bundlesRead: 0, scanAttempts: 0,
			recentlyPlayed: { pages: 1, endedBy: "short_page" },
		},
	};
	if (step.fault === "revision") {
		data.playlistRevisionUnproven = true;
		// A changing revision cannot publish a mixed snapshot, even if a stale
		// positive boundary was handed back by the page collector.
	}
	if (step.fault === "page" && step.target) {
		const failed = step.target === "playlists" || step.target === "playlist_items"
			? (["playlists", "playlist_items"] as const) : [step.target];
		for (const stream of failed) {
			data.streamFailures![stream] = { code: "spotify_retryable_status_503" };
			data[stream] = [];
		}
		if (step.target === "recently_played_contexts") {
			data.recent_context_pages = [];
			data.diagnostics!.recentlyPlayed = { pages: 0, endedBy: "failed" };
		}
	}
	if (step.fault === "row" && step.target) {
		if (step.target === "recently_played_contexts") {
			data.recent_context_pages = [{ playContexts: pages[0]!.playContexts.map((r, i) => i === 0 ? { ...r, lastPlayedTime: "missing" } : r) }];
		} else {
			data[step.target][0] = { ...data[step.target][0], name: 123 };
		}
	}
	return data;
}

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 0x100000000) * n);
	};
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = [rng(2) ? "page" : "revision", "row", "stop"];
	const steps: Step[] = [{}];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			change: i + 1,
			fault: faults.splice(rng(faults.length), 1)[0]!,
			target: STREAMS[rng(STREAMS.length)]!,
			...(kind & 1 ? { since: instant(1 + rng(4)) } : {}),
			...(kind & 2 ? { until: instant(5 + rng(7)) } : {}),
		});
	}
	return [...steps, {}, {}];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = initial();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<Stream, Map<string, RecordData>>(STREAMS.map((s) => [s, new Map()]));
	const ever = new Map<Stream, Set<string>>(STREAMS.map((s) => [s, new Set()]));
	for (const step of steps) {
		if (step.change !== undefined) change(source, step.change);
		const current = expected(source);
		for (const s of STREAMS) for (const row of current[s]) ever.get(s)!.add(String(row.id));
		const range = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}),
		} } : {};
		let stopped = false;
		let offered = 0;
		const run = await runOnce({
			host, manifest: MANIFEST,
			// Only the two streams declaring a date-time consent field may have dates.
			streams: STREAMS.map((name) => ({ name, ...(name === "saved_tracks" || name === "playlist_items" ? range : {}) })),
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("spotify"),
			collect: (ctx) => spotifyCollect({
				...ctx, page: { goto: async () => null } as unknown as Parameters<typeof spotifyCollect>[0]["page"],
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++offered === 3) {
						stopped = true; throw new Error("synthetic interruption");
					}
					await ctx.emitRecord(stream, data);
				},
			}, async () => browserData(source, step)),
		}, kept);
		if (step.fault === "stop") assert.ok(stopped);
		if (step.fault === "revision") {
			assert.ok(!run.messages.some((m) => (m.type === "RECORD" || m.type === "STATE") &&
				(m.stream === "playlists" || m.stream === "playlist_items")));
		}
		if (!step.fault) assert.equal(run.done.status, "succeeded", String(run.error));
		const decision = host.decide(run);
		if (decision.rows) for (const stream of decision.replaced) stored.get(stream as Stream)?.clear();
		const offeredKeys = new Set<string>();
		for (const msg of run.messages) {
			if (msg.type === "RECORD") {
				const key = String(msg.key);
				const occurrence = JSON.stringify([msg.stream, key]);
				assert.ok(!offeredKeys.has(occurrence), `duplicate offered key ${occurrence}`);
				offeredKeys.add(occurrence);
				if (msg.op === "delete") assert.fail("absence is not a confirmed deletion");
				else if (decision.rows) stored.get(msg.stream as Stream)!.set(key, msg.data);
			}
			if (msg.type === "STATE" && decision.positions.includes(msg.stream))
				kept.positions[msg.stream] = msg.cursor;
			if (msg.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(msg.gap_id);
			if (msg.type === "DETAIL_GAP" && (msg.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([msg.stream, msg.record_key]);
				kept.gaps.set(key, { ...msg, gap_id: key } as DetailGapStartEntry);
			}
		}
		if (!step.fault && !step.since && !step.until) {
			for (const stream of STREAMS) {
				const actual = stored.get(stream)!;
				for (const row of current[stream]) {
					assert.deepEqual(actual.get(String(row.id)), row, `current ${stream}/${row.id}`);
					assert.ok(offeredKeys.has(JSON.stringify([stream, String(row.id)])), "every current key reached on clean sync");
				}
				for (const key of actual.keys()) assert.ok(ever.get(stream)!.has(key), "no invented key");
			}
			// The host sees an ordinary sync, not a replacement snapshot. A previously
			// observed playback context may age out of Spotify's bounded list.
			if (steps[0] === step && !step.change) assert.ok(stored.get("recently_played_contexts")!.has("spotify:album:album3"));
		}
	}
	if (steps[0]?.fault === undefined && steps.some((s) => s.change === 1))
		assert.ok(stored.get("recently_played_contexts")!.has("spotify:album:album3"), "observed expired context remains");
}

async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, mask) => prefix.filter((_, i) => mask & (1 << i)))
		.sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded Spotify journeys converge on all still-readable tracks, playlists and contexts", { timeout: 60000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x535000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
