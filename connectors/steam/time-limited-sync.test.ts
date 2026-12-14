// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
	type EmittedMessage,
	makeEmitRecord,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { CONSENT_TIME_FIELDS } from "../../packages/polyfill-connectors/src/generated/consent-time-fields.generated.ts";
import { steamCollect } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const ORIGINAL_FETCH = globalThis.fetch;
const STEAM_ID = "76561198012345678";
const SINCE_2026 = { time_range: { since: "2026-01-01T00:00:00Z" } };

const epoch = (iso: string): number => Date.parse(iso) / 1000;
const RECENT = {
	appid: 1,
	name: "Recent",
	playtime_forever: 60,
	rtime_last_played: epoch("2026-06-01T00:00:00Z"),
};
const OLD = {
	appid: 2,
	name: "Old",
	playtime_forever: 60,
	rtime_last_played: epoch("2020-06-01T00:00:00Z"),
};
const NEVER_PLAYED = {
	appid: 3,
	name: "Never played",
	playtime_forever: 0,
	rtime_last_played: 0,
};
const GAMES = [RECENT, OLD, NEVER_PLAYED];
const FRIENDS = ["76561198000000001", "76561198000000002"];

afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
});

function serveSteam(
	options: { gameCount?: number; games?: readonly object[] } = {},
): void {
	const games = options.games ?? GAMES;
	const bodies: Record<string, unknown> = {
		"/IPlayerService/GetOwnedGames/v0001": {
			response: { game_count: options.gameCount ?? games.length, games },
		},
		"/ISteamUser/GetFriendList/v0001": {
			friendslist: {
				friends: FRIENDS.map((steamid) => ({
					steamid,
					relationship: "friend",
					friend_since: epoch("2020-01-01T00:00:00Z"),
				})),
			},
		},
		"/ISteamUser/GetPlayerSummaries/v0002": {
			response: {
				players: FRIENDS.map((steamid) => ({ steamid, personaname: steamid })),
			},
		},
	};
	globalThis.fetch = (input) => {
		const { pathname } = new URL(String(input));
		const body = bodies[pathname];
		if (body === undefined) {
			throw new Error(`unexpected Steam request: ${pathname}`);
		}
		return Promise.resolve(new Response(JSON.stringify(body)));
	};
}

/** One sync through the runtime's own record gate; `state` is what it saved. */
async function sync(
	stream: "owned_games" | "friends",
	state: Record<string, unknown> = {},
	scope: Omit<StreamScope, "name"> = {},
) {
	const messages: EmittedMessage[] = [];
	const emit = (message: EmittedMessage): Promise<void> => {
		messages.push(message);
		return Promise.resolve();
	};
	const requested = new Map<string, StreamScope>([
		[stream, { name: stream, ...scope }],
	]);
	const gate = makeEmitRecord({
		requested,
		emit,
		emittedAt: "2026-12-14T00:00:00Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: (name) => CONSENT_TIME_FIELDS.steam?.[name] ?? null,
	});
	await steamCollect({
		credentials: { STEAM_API_KEY: "test-key", STEAM_USER_ID: STEAM_ID },
		emit,
		emitRecord: gate.emit,
		isRecordSelected: gate.isSelected,
		progress: () => Promise.resolve(),
		requested,
		state,
	});

	const saved: Record<string, unknown> = { ...state };
	const sent: unknown[] = [];
	let coverage:
		| { considered: number | undefined; covered: number | undefined }
		| undefined;
	for (const message of messages) {
		if (message.type === "RECORD") {
			sent.push(
				stream === "friends" ? message.data?.steamid : message.data?.name,
			);
		} else if (message.type === "STATE") {
			saved[message.stream] = message.cursor;
		} else if (message.type === "DETAIL_COVERAGE") {
			coverage = { considered: message.considered, covered: message.covered };
		}
	}
	return {
		coverage,
		sent,
		state: saved,
		withheldAtOrAfterUntil: gate.withheldAtOrAfterUntil,
	};
}

test("steam: a full sync after a time-limited one sends the games the limit held back", async () => {
	serveSteam();
	const narrow = await sync("owned_games", {}, SINCE_2026);
	assert.deepEqual(narrow.sent, ["Recent"]);

	const full = await sync("owned_games", narrow.state);
	assert.deepEqual(full.sent, ["Old", "Never played"]);
	assert.deepEqual(full.coverage, { considered: 3, covered: 3 });

	const unchanged = await sync("owned_games", full.state);
	assert.deepEqual(unchanged.sent, []);
});

test("steam: a game sent before a time-limited sync held it back is sent again by the next full sync", async () => {
	serveSteam();
	const first = await sync("owned_games");
	assert.equal(first.sent.length, 3);

	const replayed = { ...OLD, playtime_forever: 61 };
	serveSteam({ games: [RECENT, replayed, NEVER_PLAYED] });
	const narrow = await sync("owned_games", first.state, SINCE_2026);
	assert.deepEqual(narrow.sent, []);

	const full = await sync("owned_games", narrow.state);
	assert.deepEqual(full.sent, ["Old", "Never played"]);
});

test("steam: coverage of a time-limited sync counts the games inside the limit and still shows a truncated list", async () => {
	serveSteam();
	const whole = await sync("owned_games", {}, SINCE_2026);
	assert.deepEqual(whole.coverage, { considered: 1, covered: 1 });

	serveSteam({ gameCount: 5 });
	const truncated = await sync("owned_games", {}, SINCE_2026);
	assert.deepEqual(truncated.coverage, { considered: 3, covered: 1 });
});

test("steam: the runtime still learns of a game held back by the end of the range", async () => {
	serveSteam();
	const { sent, withheldAtOrAfterUntil } = await sync(
		"owned_games",
		{},
		{
			time_range: { until: "2026-01-01T00:00:00Z" },
		},
	);
	assert.deepEqual(sent, ["Old"]);
	assert.deepEqual([...withheldAtOrAfterUntil], ["owned_games"]);
});

test("steam: a full sync after one limited to chosen friends sends the other friends", async () => {
	serveSteam();
	const narrow = await sync(
		"friends",
		{},
		{
			resources: [`${STEAM_ID}:${FRIENDS[0]}`],
		},
	);
	assert.deepEqual(narrow.sent, [FRIENDS[0]]);
	assert.deepEqual(narrow.coverage, { considered: 1, covered: 1 });

	const full = await sync("friends", narrow.state);
	assert.deepEqual(full.sent, [FRIENDS[1]]);
	assert.deepEqual(full.coverage, { considered: 2, covered: 2 });
});
