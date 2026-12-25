// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const owner = "76561190000000000";
const friendId = (n: number) => "7656119" + String(n).padStart(10, "0");
const instant = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();
const epoch = (n: number) => Date.parse(instant(n)) / 1000;
const streams = ["owned_games", "recently_played_games", "friends", "steam_level"] as const;
type Stream = typeof streams[number];
type Fault = "list" | "recent" | "persona" | "private" | "stop";
type Step = { change?: number | undefined; since?: string | undefined; until?: string | undefined; fault?: Fault | undefined };

function game(n: number, offset: number) {
	return { appid: n, name: `Fake game ${n}`, playtime_forever: n * 2, rtime_last_played: epoch(offset) };
}
function friend(n: number, offset: number) {
	return { steamid: friendId(n), relationship: "friend", friend_since: epoch(offset), personaname: `Fictional friend ${n}` };
}
function makeSource() {
	return {
		owned: [game(1, 1), game(2, 12), game(3, 20)],
		recent: [game(1, 1), game(2, 12)],
		friends: [friend(1, 1), friend(2, 12), friend(3, 20)],
		level: 2,
	};
}
type Source = ReturnType<typeof makeSource>;

function mutate(source: Source, n: number) {
	source.owned.push(game(100+n, 30+n), game(200+n, n%5));
	source.recent.push(game(100+n, 30+n), game(200+n, n%5));
	source.friends.push(friend(100+n, 30+n), friend(200+n, n%5));
	source.owned[1]!.name += " edited";
	source.recent.find((g) => g.appid === 2)!.name += " edited";
	source.friends[1]!.personaname += " edited";
	source.level += n;
	// Disappearance is not an origin-authorized deletion in ordinary sync.
	source.owned = source.owned.filter((g) => g.appid !== 1);
	source.recent = source.recent.filter((g) => g.appid !== 1);
}

/** Strict in-memory transport. Never use the original fetch. */
function fakeFetch(source: Source, step: Step, observed: Set<string>): typeof fetch {
	return async (input) => {
		const url = new URL(String(input));
		switch (url.pathname) {
			case "/IPlayerService/GetOwnedGames/v0001":
				observed.add("owned_games");
				if (step.fault === "list") {
					observed.add("fault");
					return Response.json({ response: {} });
				}
				return Response.json({ response: { game_count: source.owned.length, games: source.owned } });
			case "/IPlayerService/GetRecentlyPlayedGames/v0001":
				observed.add("recently_played_games");
				if (step.fault === "recent") {
					observed.add("fault");
					return Response.json({ response: {} });
				}
				return Response.json({ response: { total_count: source.recent.length, games: source.recent.map((g) => ({ ...g, playtime_2weeks: 1 })) } });
			case "/ISteamUser/GetFriendList/v0001":
				observed.add("friends");
			if (step.fault === "private") {
					observed.add("fault");
					return new Response("fictional private list", { status: 401 });
				}
				return Response.json({ friendslist: { friends: source.friends.map(({ personaname: _, ...f }) => f) } });
			case "/ISteamUser/GetPlayerSummaries/v0002":
				if (step.fault === "persona") {
					observed.add("fault");
					return Response.json({ response: {} });
				}
				return Response.json({ response: { players: source.friends.map(({ steamid, personaname }) => ({ steamid, personaname })) } });
			case "/IPlayerService/GetSteamLevel/v0001":
				observed.add("steam_level");
				return Response.json({ response: { player_level: source.level } });
			default:
				assert.fail(`unexpected synthetic Steam route ${url.pathname}`);
		}
	};
}

function random(seed: number) {
	let x = seed >>> 0;
	return (n: number) => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return (x >>> 8) % n;
	};
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["list", "recent", "persona", "private", "stop"];
	const steps: Step[] = [{}];
	for (let i = 0; i < 1 + rng(3); i++) {
		const range = rng(4);
		steps.push({
			change: i+1,
			...(range & 1 ? { since: instant(5) } : {}),
			...(range & 2 ? { until: instant(18) } : {}),
			fault: faults[rng(faults.length)],
		});
	}
	return [...steps, {}, {}];
}

// Only the fictional test clock advances; production pacing is unchanged.
// Fetch is replaced before importing the connector, and always restored.
const originalNow = Date.now;
let clock = Date.UTC(2026, 0, 1);
Date.now = () => (clock += 60_000);
let steamCollect: typeof import("./index.ts").steamCollect;
try {
	({ steamCollect } = await import("./index.ts"));
} finally {
	Date.now = originalNow;
}

async function journey(host: Host, steps: readonly Step[], permanent?: "private" | "recent") {
	const source = makeSource();
	const initialFriends = structuredClone(source.friends);
	const initialRecent = structuredClone(source.recent);
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<Stream, Map<string, RecordData>>(streams.map((s) => [s, new Map()]));
	const priorFetch = globalThis.fetch;
	const priorNow = Date.now;
	Date.now = () => (clock += 60_000);
	try {
		for (const step of steps) {
			if (step.change !== undefined) mutate(source, step.change);
			const observed = new Set<string>();
			globalThis.fetch = fakeFetch(source, step, observed);
			const scope = step.since || step.until ? { time_range: {
				...(step.since ? { since: step.since } : {}),
				...(step.until ? { until: step.until } : {}),
			} } : {};
			const requested: StreamScope[] = streams.map((name) => ({
				name, ...((name === "owned_games" || name === "friends") ? scope : {}),
			}));
			let emitted = 0;
			const run = await runOnce({
				host, manifest: MANIFEST, streams: requested, validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("steam"),
				collect: (ctx) => steamCollect({
					...ctx,
					credentials: { STEAM_USER_ID: owner, STEAM_API_KEY: "fictional-test-key" },
					emitRecord: async (stream, data) => {
						if (step.fault === "stop" && ++emitted === 2) {
							observed.add("fault");
							throw new Error("synthetic interruption");
						}
						await ctx.emitRecord(stream, data);
					},
				}),
			}, kept);
			const decision = host.decide(run);
			if (step.fault) assert.ok(observed.has("fault"), `fixture fault reached: ${step.fault}`);
			if (step.fault === "recent") {
				assert.ok(observed.has("friends") && observed.has("steam_level"), "healthy requested siblings after omitted recent list");
				assert.ok(!decision.complete.includes("recently_played_games"));
				assert.ok(!decision.positions.includes("recently_played_games"));
			}
			if (step.fault === "list") {
				assert.ok(!decision.complete.includes("owned_games"));
				assert.ok(!decision.positions.includes("owned_games"));
			}
			if (step.fault === "private") {
				assert.ok(observed.has("steam_level"), "healthy requested sibling after a private list");
				assert.ok(!decision.complete.includes("friends"));
				assert.ok(!decision.positions.includes("friends"));
			}
			const before = new Map([...stored].map(([s, rows]) => [s, new Map(rows)]));
			if (decision.rows) {
				for (const stream of decision.replaced) stored.get(stream as Stream)?.clear();
			}
			for (const message of run.messages) {
				if (message.type === "RECORD" && decision.rows) {
					const store = stored.get(message.stream as Stream);
					assert.ok(store);
					assert.notEqual(message.op, "delete", "ordinary absence never signals deletion");
					store.set(String(message.key), message.data);
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream))
					kept.positions[message.stream] = message.cursor;
				if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
				if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
					const key = JSON.stringify([message.stream, message.record_key]);
					kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
				}
			}
			for (const [stream, rows] of before) {
				for (const [key, value] of rows) {
					assert.ok(stored.get(stream)?.has(key), "prior row retained");
					if (stream === "friends" && (step.fault === "persona" || step.fault === "private") && value.persona_name != null)
						assert.equal(stored.get(stream)?.get(key)?.persona_name, value.persona_name, "unavailable enrichment cannot erase known persona");
				}
			}
		}
	} finally {
		globalThis.fetch = priorFetch;
		Date.now = priorNow;
	}
	for (const [stream, rows] of [["owned_games", source.owned], ["recently_played_games", permanent === "recent" ? initialRecent : source.recent]] as const) {
		const map = stored.get(stream)!;
		for (const g of rows) {
			const value = map.get(`${owner}:${g.appid}`);
			assert.equal(value?.name, g.name, `newest game in ${stream}`);
			assert.equal(value?.playtime_forever, g.playtime_forever);
		}
		const currentKeys = new Set(rows.map((g) => `${owner}:${g.appid}`));
		for (const key of map.keys()) assert.ok(currentKeys.has(key) || key === `${owner}:1`, "no invented keys");
	}
	const friends = stored.get("friends")!;
	const expectedFriends = permanent === "private" ? initialFriends : source.friends;
	assert.equal(friends.size, expectedFriends.length);
	for (const f of expectedFriends) assert.equal(friends.get(`${owner}:${f.steamid}`)?.persona_name, f.personaname);
	assert.equal(stored.get("steam_level")!.get(owner)?.player_level, source.level);
}

async function shortestFailure(host: Host, steps: Step[]) {
	// Keep the clean terminal pair; search all shorter deletion subsets first.
	const prefix = steps.slice(0, -2);
	for (let n = 0; n <= prefix.length; n++) {
		for (let mask = 0; mask < 1 << prefix.length; mask++) {
			const part = prefix.filter((_, i) => mask & (1 << i));
			if (part.length !== n) continue;
			const candidate = [...part, ...steps.slice(-2)];
			try { await journey(host, candidate); } catch { return candidate; }
		}
	}
	return steps;
}
for (const host of HOSTS) {
	test(`Steam: 80 seeded series on ${host.name}`, async () => {
		for (let seed = 1; seed <= 80; seed++) {
			const steps = stepsFor(seed);
			try { await journey(host, steps); }
			catch (error) { throw new Error(`seed ${seed}, shortest failing subset ${JSON.stringify(await shortestFailure(host, steps))}`, { cause: error }); }
		}
	});
	test(`Steam: persistent private friends retains last known rows while healthy streams refresh on ${host.name}`, () =>
		journey(host, [{}, { change: 1, fault: "private" }, { change: 2, fault: "private" }, { fault: "private" }], "private"));
	test(`Steam: persistent unavailable recent list preserves prior values with healthy siblings on ${host.name}`, () =>
		journey(host, [{}, { change: 1, fault: "recent" }, { change: 2, fault: "recent" }, { fault: "recent" }], "recent"));
	for (const fault of ["list", "recent", "persona", "private", "stop"] as const) {
		test(`Steam: ${fault} with retained and new rows on ${host.name}`, () =>
			journey(host, [{}, { change: 1, fault }, {}, {}]));
	}
}
