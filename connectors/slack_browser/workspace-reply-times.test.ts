// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Late replies with several workspaces, one of them signed out for a while.
// All workspaces, conversations and messages here are invented.

import assert from "node:assert/strict";
import test from "node:test";
import { collectSlackBrowser } from "./collector.ts";
import {
	DEFAULT_OPTIONS,
	FIXTURE_NOW_SECONDS,
	harness,
	TEAM,
} from "./test-support.ts";
import type { SignedInTeam } from "./types.ts";
import { type SlackApiClient, SlackSessionLostError } from "./web-api.ts";

const DAY = 24 * 3600;
const START = FIXTURE_NOW_SECONDS;
const HOME = TEAM;
const AWAY: SignedInTeam = {
	id: "T0999999999",
	name: "Acme Two",
	domain: "acme-two",
	url: "https://acme-two.slack.com/",
};
const HOME_CHANNEL = "C0123456789";
const AWAY_CHANNEL = "C0222222222";
const AWAY_QUIET = "D0222222222";
const SHARED = "C0333333333";

interface Row {
	channel: string;
	parent?: string;
	ts: string;
}
interface Place {
	channels: Array<Record<string, unknown> & { id: string }>;
	rows: Row[];
}
type World = Record<string, Place>;

const at = (sec: number): string => `${sec}.000100`;
const OLD_PARENT = at(START - 200 * DAY);
const idOf = (row: Row): string => `${row.channel}:${row.ts}`;
const dayOf = (sec: number): string =>
	new Date(sec * 1000).toISOString().slice(0, 10);
const reply = (channel: string, sec: number): Row => ({
	channel,
	parent: OLD_PARENT,
	ts: at(sec),
});

/** Two workspaces, each with one old thread and a message of the day before START. */
const newWorld = (): World => ({
	[HOME.id]: {
		channels: [{ id: HOME_CHANNEL, name: "home" }],
		rows: [
			{ channel: HOME_CHANNEL, ts: OLD_PARENT },
			{ channel: HOME_CHANNEL, ts: at(START - DAY) },
		],
	},
	[AWAY.id]: {
		channels: [
			{ id: AWAY_CHANNEL, name: "away" },
			{ id: AWAY_QUIET, is_im: true, user: "U0123456789" },
		],
		rows: [
			{ channel: AWAY_CHANNEL, ts: OLD_PARENT },
			{ channel: AWAY_CHANNEL, ts: at(START - DAY) },
			{ channel: AWAY_QUIET, ts: at(START - 900 * DAY) },
		],
	},
});

function place(world: World, teamId: string): Place {
	const found = world[teamId];
	assert.ok(found, `no workspace ${teamId}`);
	return found;
}

/** Slack over a World: history without thread replies, replies by thread, search by day. */
function slack(world: World, lostAt?: (teamId: string, method: string) => boolean) {
	const calls: Array<{
		method: string;
		params: Record<string, string>;
		teamId: string;
	}> = [];
	const api: SlackApiClient = {
		async call(teamId, method, params) {
			calls.push({ method, params, teamId });
			if (lostAt?.(teamId, method)) {
				throw new SlackSessionLostError("invalid_auth");
			}
			const { channels, rows } = place(world, teamId);
			const wire = (row: Row) => ({
				type: "message",
				user: "U0123456789",
				text: "Synthetic message",
				ts: row.ts,
				...(row.parent === undefined ? {} : { thread_ts: row.parent }),
			});
			const inRange = (row: Row) =>
				Number(row.ts) > Number(params.oldest ?? 0) &&
				Number(row.ts) < Number(params.latest ?? Infinity);
			if (method === "users.conversations") return { ok: true, channels };
			if (method === "conversations.history") {
				return {
					ok: true,
					has_more: false,
					messages: rows
						.filter(
							(row) =>
								row.channel === params.channel &&
								row.parent === undefined &&
								inRange(row),
						)
						.sort((a, b) => Number(b.ts) - Number(a.ts))
						.map(wire),
				};
			}
			if (method === "conversations.replies") {
				return {
					ok: true,
					has_more: false,
					messages: rows
						.filter(
							(row) =>
								row.channel === params.channel &&
								row.parent === params.ts &&
								inRange(row),
						)
						.sort((a, b) => Number(a.ts) - Number(b.ts))
						.map(wire),
				};
			}
			assert.equal(method, "search.messages");
			const after = /after:(\S+)/.exec(params.query ?? "")?.[1] ?? "";
			const matches = rows
				.filter(
					(row) =>
						row.parent !== undefined && dayOf(Number(row.ts)) > after,
				)
				.map((row) => ({
					channel: { id: row.channel },
					permalink: `https://example.invalid/p?thread_ts=${row.parent}`,
					ts: row.ts,
				}));
			return {
				ok: true,
				messages: { matches, paging: { page: 1, pages: 1 } },
			};
		},
	};
	return { api, calls };
}

type Saved = Record<string, unknown> | undefined;

/** One sync at `nowSec` of the workspaces signed in then, from the saved position. */
async function sync(
	world: World,
	nowSec: number,
	teams: readonly SignedInTeam[],
	saved?: Saved,
	lostAt?: (teamId: string, method: string) => boolean,
) {
	const h = harness(
		["messages"],
		saved === undefined ? {} : { state: { messages: saved } },
	);
	const { api, calls } = slack(world, lostAt);
	await collectSlackBrowser(
		h.ctx,
		{ api, concurrency: 1, now: () => new Date(nowSec * 1000) },
		teams,
		{ ...DEFAULT_OPTIONS, lookbackDays: 0, maxBackfillDays: 0 },
	);
	return {
		ids: h.of("messages").map((message) => message.id),
		saved: h.state("messages"),
		skips: h.skips(),
		gaps: h.gaps(),
		calls,
		/** The day the search for replies in one workspace started after. */
		searchedAfter: (team: SignedInTeam) =>
			/after:(\S+)/.exec(
				calls.find(
					(call) =>
						call.teamId === team.id && call.method === "search.messages",
				)?.params.query ?? "",
			)?.[1],
	};
}

/** The saved position as version 0.1.30 wrote it after a run at `checkedSec`. */
function published(
	checkedSec: number,
	lastTs: Record<string, string>,
): Record<string, unknown> {
	return {
		channel_last_ts: lastTs,
		floor_ts: 0,
		format: 1,
		replies_checked_ts: checkedSec,
	};
}

test("replies written while one workspace was signed out arrive once it is back", async () => {
	const world = newWorld();
	const first = await sync(world, START, [HOME, AWAY]);
	const missed = reply(AWAY_CHANNEL, START + 2 * DAY);
	place(world, AWAY.id).rows.push(missed);

	const second = await sync(world, START + 10 * DAY, [HOME], first.saved);
	const third = await sync(world, START + 20 * DAY, [HOME], second.saved);
	assert.ok(!third.ids.includes(idOf(missed)));

	const back = await sync(world, START + 21 * DAY, [HOME, AWAY], third.saved);
	assert.ok(back.ids.includes(idOf(missed)), "the reply arrives");
	assert.deepEqual(back.gaps, []);
	// The workspace that never left looks back a week from its own last run.
	assert.equal(back.searchedAfter(HOME), dayOf(START + 12 * DAY));

	// Once back, the workspace has the present time again.
	const next = await sync(world, START + 30 * DAY, [HOME, AWAY], back.saved);
	assert.equal(next.searchedAfter(AWAY), dayOf(START + 13 * DAY));
	assert.ok(!next.ids.includes(idOf(missed)), "and it is not read again");
});

test("a position saved by 0.1.30 loses no reply of the workspace that was signed out", async () => {
	const world = newWorld();
	const missed = reply(AWAY_CHANNEL, START + 2 * DAY);
	place(world, AWAY.id).rows.push(missed);
	const old = published(START + 20 * DAY, {
		[HOME_CHANNEL]: at(START + 19 * DAY),
		[AWAY_CHANNEL]: at(START - DAY),
		[AWAY_QUIET]: at(START - 900 * DAY),
	});

	const run = await sync(world, START + 21 * DAY, [HOME, AWAY], old);
	assert.ok(run.ids.includes(idOf(missed)), "the reply arrives");
	// Looked for from the workspace's newest stored message, not from the
	// oldest cursor of a quiet conversation.
	assert.equal(run.searchedAfter(AWAY), dayOf(START - 9 * DAY));
	assert.equal(run.searchedAfter(HOME), dayOf(START + 12 * DAY));
	// Nothing below a week before each cursor is read again.
	assert.ok(!run.ids.includes(`${HOME_CHANNEL}:${OLD_PARENT}`));
	assert.ok(
		run.calls
			.filter((call) => call.method === "conversations.history")
			.every((call) => Number(call.params.oldest ?? 0) > 0),
	);
});

test("a position saved by 0.1.30 is still good when the workspace comes back several runs later", async () => {
	const world = newWorld();
	const missed = reply(AWAY_CHANNEL, START + 2 * DAY);
	place(world, AWAY.id).rows.push(missed);
	const old = published(START + 20 * DAY, {
		[HOME_CHANNEL]: at(START + 19 * DAY),
		[AWAY_CHANNEL]: at(START - DAY),
		[AWAY_QUIET]: at(START - 900 * DAY),
	});
	const without = await sync(world, START + 21 * DAY, [HOME], old);
	const back = await sync(
		world,
		START + 40 * DAY,
		[HOME, AWAY],
		without.saved,
	);
	assert.ok(back.ids.includes(idOf(missed)), "the reply arrives");
});

test("a conversation shared with another workspace does not vouch for the one that was signed out", async () => {
	const world = newWorld();
	const missed = reply(AWAY_CHANNEL, START + 2 * DAY);
	place(world, AWAY.id).rows.push(missed);
	const shared = { id: SHARED, name: "shared", is_shared: true };
	place(world, HOME.id).channels.push(shared);
	place(world, AWAY.id).channels.push(shared);
	const old = published(START + 20 * DAY, {
		[HOME_CHANNEL]: at(START + 19 * DAY),
		[AWAY_CHANNEL]: at(START - DAY),
		// Moved on by the workspace that stayed signed in.
		[SHARED]: at(START + 19 * DAY),
	});
	const run = await sync(world, START + 21 * DAY, [HOME, AWAY], old);
	assert.ok(run.ids.includes(idOf(missed)), "the reply arrives");
});

test("a workspace that never returns holds nothing back and leaves nothing to finish", async () => {
	const world = newWorld();
	const first = await sync(world, START, [HOME, AWAY]);
	const news = reply(HOME_CHANNEL, START + 21 * DAY);
	const second = await sync(world, START + 20 * DAY, [HOME], first.saved);
	place(world, HOME.id).rows.push(news);
	const third = await sync(world, START + 30 * DAY, [HOME], second.saved);
	const fourth = await sync(world, START + 400 * DAY, [HOME], third.saved);

	assert.ok(third.ids.includes(idOf(news)), "the other workspace goes on");
	assert.equal(third.searchedAfter(HOME), dayOf(START + 12 * DAY));
	assert.equal(fourth.searchedAfter(HOME), dayOf(START + 22 * DAY));
	for (const run of [second, third, fourth]) {
		assert.deepEqual(run.gaps, []);
		assert.deepEqual(run.skips, []);
		assert.ok(run.calls.every((call) => call.teamId === HOME.id));
	}
	assert.equal(third.calls.length, second.calls.length + 1); // the one thread
	assert.equal(fourth.calls.length, second.calls.length);
});

test("the saved position does not grow with messages or threads", async () => {
	const small = newWorld();
	const large = newWorld();
	place(large, AWAY.id).rows.push(
		...Array.from({ length: 300 }, (_, n) => {
			const parent = at(START - 100 * DAY + n * 60);
			return [
				{ channel: AWAY_CHANNEL, ts: parent },
				{ channel: AWAY_CHANNEL, parent, ts: at(START - 2 * DAY + n * 60) },
			];
		}).flat(),
	);
	const few = await sync(small, START, [HOME, AWAY]);
	const many = await sync(large, START, [HOME, AWAY]);
	const later = await sync(large, START + DAY, [HOME, AWAY], many.saved);
	const size = (saved: Saved) => JSON.stringify(saved).length;
	assert.ok(later.ids.length > 300, "the replies were read");
	assert.equal(size(many.saved), size(few.saved));
	assert.equal(size(later.saved), size(few.saved));
	assert.deepEqual(Object.keys(later.saved?.replies_checked_by_team ?? {}), [
		HOME.id,
		AWAY.id,
	]);
});

test("a sync that stops in the middle moves no workspace's time past replies it did not send", async () => {
	const world = newWorld();
	const first = await sync(world, START, [HOME, AWAY]);
	const missed = [
		reply(HOME_CHANNEL, START + 2 * DAY),
		reply(AWAY_CHANNEL, START + 2 * DAY),
	];
	place(world, HOME.id).rows.push(...missed.slice(0, 1));
	place(world, AWAY.id).rows.push(...missed.slice(1));

	// The second workspace loses its session just before its thread is read.
	const stopped = await sync(
		world,
		START + 20 * DAY,
		[HOME, AWAY],
		first.saved,
		(teamId, method) =>
			teamId === AWAY.id && method === "conversations.replies",
	);
	assert.equal(stopped.saved, undefined, "a stopped sync saves no position");
	assert.ok(stopped.skips.length > 0);

	const again = await sync(
		world,
		START + 40 * DAY,
		[HOME, AWAY],
		stopped.saved ?? first.saved,
	);
	for (const row of missed) {
		assert.ok(again.ids.includes(idOf(row)), `${idOf(row)} arrives`);
	}
});

test("a position with no time for replies looks from each conversation's own line", async () => {
	const world = newWorld();
	const missed = reply(AWAY_QUIET, START + DAY);
	place(world, AWAY.id).rows.push(
		{ channel: AWAY_QUIET, ts: OLD_PARENT },
		missed,
	);
	const { replies_checked_ts: _none, ...old } = published(START, {
		[HOME_CHANNEL]: at(START + 19 * DAY),
		[AWAY_CHANNEL]: at(START + 20 * DAY),
		[AWAY_QUIET]: at(START),
	});
	const run = await sync(world, START + 21 * DAY, [HOME, AWAY], old);
	assert.ok(run.ids.includes(idOf(missed)), "the reply arrives");
});
