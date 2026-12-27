// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Workouts and sleeps that the member deleted or joined. All data is invented. */

import assert from "node:assert/strict";
import test from "node:test";
import {
	consentTimeFieldResolver,
	makeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	collectWhoopBrowser,
	isWhoopTombstone,
	PROBE_PATH,
	type WhoopCollectContext,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const START = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const uuid = (n: number): string =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Per day: its workouts by number, null when WHOOP names no list. */
type Site = Record<number, number[] | null>;

const activity = (n: number, day: number, hours: number) => ({
	activity_id: uuid(n),
	during: `['${iso(START + day * DAY + hours * HOUR)}','${iso(START + day * DAY + (hours + 1) * HOUR)}')`,
	timezone_offset: "+00:00",
});

const cycleOf = (day: number, workouts: number[] | null, broken: boolean) => ({
	cycle: {
		id: 900 + day,
		during: `['${iso(START + day * DAY)}','${iso(START + (day + 1) * DAY)}')`,
		days: `['${iso(START + day * DAY).slice(0, 10)}','${iso(START + (day + 1) * DAY).slice(0, 10)}')`,
		timezone_offset: "+0000",
		scaled_strain: 8,
		updated_at: iso(START + day * DAY),
	},
	recovery: null,
	sleeps: [],
	workouts: broken
		? ["not a workout"]
		: (workouts?.map((n, i) => ({
				...activity(n, day, 10 + i),
				sport_id: 0,
			})) ?? null),
});

async function sync(
	site: Site,
	position: unknown,
	nowDay: number,
	{
		brokenDay,
		fails = false,
		sinceDay,
	}: { brokenDay?: number; fails?: boolean; sinceDay?: number } = {},
) {
	const sent = new Set<string>();
	const removed: string[] = [];
	let next = position;
	const page = {
		goto: () => Promise.resolve(null),
		evaluate: (_fn: unknown, { path }: { path: string }) => {
			const url = new URL(path, "https://example.invalid");
			const from = Date.parse(url.searchParams.get("startTime") ?? "");
			const to = Date.parse(url.searchParams.get("endTime") ?? "");
			const body =
				path === PROBE_PATH
					? { account: { created_at: iso(START), user_id: 1 }, user: { id: 1 } }
					: {
							records: Object.entries(site)
								.map(([day, workouts]) => ({ day: Number(day), workouts }))
								.filter(
									({ day }) =>
										START + day * DAY >= from && START + day * DAY < to,
								)
								.map(({ day, workouts }) =>
									cycleOf(day, workouts, day === brokenDay),
								),
						};
			return Promise.resolve({
				body: JSON.stringify(body),
				contentType: "application/json",
				kind: "response",
				retryAfter: null,
				status: fails && path !== PROBE_PATH ? 500 : 200,
				url: "https://example.invalid/",
			});
		},
	};
	const requested = new Map([
		[
			"workouts",
			{
				name: "workouts",
				...(sinceDay === undefined
					? {}
					: { time_range: { since: iso(START + sinceDay * DAY) } }),
			},
		],
	]);
	// The runtime's own gate, which also applies the date limit.
	const { emit: emitRecord } = makeEmitRecord({
		emit: (message) => {
			if (message.type !== "RECORD") return Promise.resolve();
			if (message.op === "delete") removed.push(String(message.key));
			else sent.add(String(message.key));
			return Promise.resolve();
		},
		emittedAt: iso(START),
		isTombstone: isWhoopTombstone,
		requested,
		timeRangeFieldFor: consentTimeFieldResolver("whoop_browser"),
		validateRecord,
	});
	await collectWhoopBrowser(
		{
			collectionMode: "incremental",
			emit: (message: { cursor?: unknown; type: string }) => {
				if (message.type === "STATE") next = message.cursor;
				return Promise.resolve();
			},
			emitRecord,
			page,
			requested,
			state: { workouts: position },
		} as unknown as WhoopCollectContext,
		{ requestDelayMs: 0, sleep: () => Promise.resolve() },
		new Date(START + nowDay * DAY),
	);
	return { position: next, removed, sent };
}

const BEFORE: Site = { 1: [1], 38: [2], 40: [3, 4], 44: [5] };

test("a workout that was joined into another goes away after two equal reads", async () => {
	const first = await sync(BEFORE, undefined, 48);
	assert.equal(first.sent.size, 5);
	const joined = { ...BEFORE, 40: [3] };
	const second = await sync(joined, first.position, 48);
	assert.deepEqual(second.removed, []);
	const third = await sync(joined, second.position, 49);
	assert.deepEqual(third.removed, [uuid(4)]);
	assert.deepEqual((await sync(joined, third.position, 50)).removed, []);
});

test("a day whose last workout was deleted is empty after two reads", async () => {
	const first = await sync(BEFORE, undefined, 48);
	const deleted = { ...BEFORE, 44: [] };
	const second = await sync(deleted, first.position, 48);
	const third = await sync(deleted, second.position, 48);
	assert.deepEqual([...second.removed, ...third.removed], [uuid(5)]);
});

test("nothing is removed without proof", async () => {
	const first = await sync(BEFORE, undefined, 48);
	const cases: [string, Site, Parameters<typeof sync>[3]?][] = [
		["the day has no list", { ...BEFORE, 40: null }],
		["the day is not there", { 1: [1], 38: [2], 44: [5] }],
		["the workout is on another day", { ...BEFORE, 40: [3], 44: [4, 5] }],
		["a workout is unreadable", { ...BEFORE, 40: [3] }, { brokenDay: 44 }],
		["the read fails", { ...BEFORE, 40: [3] }, { fails: true }],
	];
	await Promise.all(
		cases.map(async ([name, site, options]) => {
			const second = await sync(site, first.position, 48, options);
			const third = await sync(site, second.position, 48, options);
			assert.deepEqual([...second.removed, ...third.removed], [], name);
			// It is there again: the count starts anew.
			const back = await sync(BEFORE, third.position, 48);
			const gone = await sync({ ...BEFORE, 40: [3] }, back.position, 48);
			assert.deepEqual([...back.removed, ...gone.removed], [], name);
		}),
	);
});

test("only the days that are read again are watched, and an old position still works", async () => {
	const { position } = await sync(BEFORE, undefined, 48);
	const { watched, ...old } = position as { watched: Record<string, unknown> };
	assert.deepEqual(Object.keys(watched), ["938", "940", "944"]);
	const next = await sync({ ...BEFORE, 40: [3] }, old, 48);
	assert.deepEqual(next.removed, []);
	// The day of workout 1 is the last one before the days that are read again.
	assert.equal(next.sent.size, 4);
});

test("a removal also arrives under a date limit", async () => {
	const limit = { sinceDay: 5 };
	const first = await sync(BEFORE, undefined, 48, limit);
	const joined = { ...BEFORE, 40: [3] };
	const second = await sync(joined, first.position, 48, limit);
	assert.deepEqual((await sync(joined, second.position, 48, limit)).removed, [
		uuid(4),
	]);
});

test("a workout that moved into a cycle before the days read again is kept", async () => {
	const before: Site = { 31: [1], 32: [2, 3], 44: [5] };
	const moved: Site = { 31: [1, 2], 32: [3], 44: [5] };
	const first = await sync(before, undefined, 48.5);
	const second = await sync(moved, first.position, 48.55);
	const third = await sync(moved, second.position, 48.6);
	assert.deepEqual([...second.removed, ...third.removed], []);
});

test("the saved list stays short while an unreadable workout holds the position", async () => {
	const site: Site = Object.fromEntries(
		Array.from({ length: 200 }, (_, day) => [day, [day + 1]]),
	);
	const { position } = await sync(site, undefined, 200, { brokenDay: 30 });
	const { watched } = position as { watched: Record<string, unknown> };
	assert.equal(Object.keys(watched).length, 15);
});
