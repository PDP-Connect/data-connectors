// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Random series of syncs of the posts list, on every host. Each series has
 * three or four syncs with trouble. Then "more to come" starts the next sync
 * until it ends, and two clean syncs without a page limit follow. After those,
 * every post and its newest text must be stored. In some series a first page
 * shows nothing but a pinned old post, and in some two accounts take turns.
 *
 * Left out, because the design does not promise it:
 * - with a page limit at every sync, the desktop app, and any host whose place
 *   is refused each time, never reach the posts below the limit;
 * - an edited post below the limit gets its new text only when a sync reads
 *   that far again;
 * - a post with an old date, added above the place while a list is read over
 *   several syncs, arrives with the next read from the top, so it is asked for
 *   only at the end;
 * - a post removed on Facebook stays stored on the server and the phone.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	type Damage,
	FakeFacebook,
	HostMemory,
	type Trouble,
} from "./fake-facebook.ts";

const SEEDS = 150;
const HOUR_MS = 3600 * 1000;
const DAMAGES: readonly Damage[] = ["undated", "nameless", "errored", "binary"];
const TROUBLES: readonly Trouble[] = [
	"bad_request",
	"empty_end",
	"refused",
	"server_error",
	"temporary",
	"timeout",
	"top_again",
];

/** What does not change during one series. */
interface Setting {
	/** A first page of nothing but an old pinned post; "undated": the next page has no dates. */
	pinned: "undated" | boolean;
	posts: number;
	twoAccounts: boolean;
}

interface Step {
	/** Which of the two accounts syncs. */
	account: 0 | 1;
	/** Posts to damage before the sync, as positions from the top. */
	damage: { at: number; how: Damage }[];
	edits: number[];
	hoursLater: number;
	maxPages?: number;
	newPosts: number;
	/** A new post with an old date. */
	oldPost?: number;
	/** Posts removed, as positions from the top. */
	removed: number[];
	repair: boolean;
	scope: object;
	/** Trouble at the place, at the n-th request, or none. */
	trouble?: { at: "place" | number; how: Trouble } | undefined;
}

/** A small random generator with a fixed seed, so that a failure can be repeated. */
function random(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return Math.floor((state / 2 ** 32) * below);
	};
}

function troubleFrom(next: (below: number) => number): Step["trouble"] {
	const how = TROUBLES[next(TROUBLES.length)] as Trouble;
	// A false end in the middle of a normal read cannot be told from a true one.
	return { at: how === "empty_end" || next(3) > 0 ? "place" : next(8), how };
}

const CLEAN: Step = {
	account: 0,
	damage: [],
	edits: [],
	hoursLater: 1,
	newPosts: 1,
	removed: [],
	repair: true,
	scope: {},
};

function stepsFor(seed: number, posts: number): Step[] {
	const next = random(seed);
	const some = (most: number): number[] =>
		Array.from({ length: next(most + 1) }, () => next(posts));
	const pick = <T>(from: readonly T[]): T => from[next(from.length)] as T;
	const day = (index: number): string =>
		new Date((1_700_000_000 - index * 3600) * 1000).toISOString();
	const steps = Array.from({ length: 3 + next(2) }, (): Step => {
		const scope = pick([
			{},
			{},
			{},
			{ time_range: { since: day(next(posts)) } },
			{ time_range: { until: day(next(posts)) } },
			{ resources: [String(5_000_000 - next(posts))] },
			{ fields: ["id", "create_time"] },
		]);
		return {
			account: next(3) === 0 ? 1 : 0,
			damage: some(3).map((at) => ({ at, how: pick(DAMAGES) })),
			edits: some(3),
			hoursLater: pick([1, 5, 25]),
			maxPages: 6 + next(8),
			newPosts: next(6),
			removed: next(3) === 0 ? [next(posts)] : [],
			repair: next(3) === 0,
			scope,
			...(next(3) === 0 ? { oldPost: next(posts) } : {}),
			trouble: next(2) === 0 ? troubleFrom(next) : undefined,
		};
	});
	return steps;
}

/** The state without the place of a limited sync. */
function wholeOf(state: unknown): object {
	const { limited: _limited, ...whole } = (state ?? {}) as Record<
		string,
		unknown
	>;
	return whole;
}

/** One person's Facebook, and what the series did to it. */
class Person {
	readonly backDated = new Set<string>();
	readonly facebook: FakeFacebook;
	newest = 0;

	constructor(account: string, firstId: number, { pinned, posts }: Setting) {
		this.facebook = new FakeFacebook(account, firstId);
		this.facebook.fill("posts", posts);
		if (!pinned) return;
		this.facebook.firstPage = 1;
		this.facebook.add("posts", -26_000, { rank: Number.MAX_SAFE_INTEGER });
		if (pinned === "undated")
			for (const index of [1, 2, 3])
				this.facebook.at("posts", index).damage = "undated";
	}
}

async function series(host: Host, troubled: readonly Step[], set: Setting) {
	const people = [
		new Person("100476", 5_000_000, set),
		new Person("100999", 6_000_000, set),
	] as const;
	const used = set.twoAccounts ? people : [people[0]];
	const memory = new HostMemory(host);
	let now = people[0].facebook.now;
	let edit = 0;
	let number = 0;

	const take = async (step: Step) => {
		number += 1;
		const person = people[set.twoAccounts ? step.account : 0];
		const { backDated, facebook } = person;
		const list = facebook.items.posts;
		now += step.hoursLater * HOUR_MS;
		facebook.now = now;
		for (let n = 0; n < step.newPosts; n += 1)
			facebook.add("posts", ++person.newest);
		if (step.oldPost !== undefined)
			backDated.add(
				facebook.add("posts", -step.oldPost - number / 10, {
					id: String(7_000_000 + number),
				}).id,
			);
		for (const at of step.removed) list.splice(at, 1);
		for (const at of step.edits) {
			const item = list[at];
			if (item) item.text = `edited ${++edit}`;
		}
		if (step.repair) for (const item of list) item.damage = undefined;
		for (const { at, how } of step.damage) {
			const item = list[at];
			if (item) item.damage = how;
		}

		// Both lists have the same dates, so the other account's cursor is also
		// one in the middle of this list, and no place of this sync.
		const saved = memory.positions.posts as
			| { account?: string; next_cursor?: string }
			| undefined;
		const place =
			saved?.account === facebook.account ? saved.next_cursor : undefined;
		let count = 0;
		let done = false;
		facebook.trouble = ({ after }) => {
			const { trouble } = step;
			if (!trouble || done) return null;
			const hit =
				trouble.at === "place"
					? place !== undefined && String(after) === place
					: count++ === trouble.at;
			if (!hit) return null;
			done = true;
			return trouble.how;
		};
		const given = structuredClone(memory.positions.posts);
		const run = await memory.sync(
			facebook,
			{ name: "posts", ...step.scope },
			step.maxPages === undefined ? {} : { maxPages: step.maxPages },
		);

		const at = `sync ${number}`;
		assert.ok(!run.messages.some((m) => m.type === "DETAIL_GAP"), at);
		assert.ok(run.notices.length <= 1, `${at}: one message`);
		assert.doesNotMatch(JSON.stringify(run.notices), /100476|100999/);
		if (Object.keys(step.scope).length > 0)
			assert.deepEqual(
				wholeOf(memory.positions.posts),
				wholeOf(given),
				`${at}: a limited sync leaves the place of the whole list alone`,
			);
		if (run.complete && Object.keys(step.scope).length === 0)
			for (const id of facebook.readable("posts"))
				if (!backDated.has(id))
					assert.ok(memory.rows.get("posts")?.has(id), `${at}: lacks ${id}`);
		return run.notices.some((notice) => notice.continuation);
	};

	for (const step of troubled) await take(step);
	// The desktop app says "more to come" at each sync up to the limit.
	if (host.name !== "desktop")
		for (const account of [0, 1] as const) {
			let syncs = 0;
			const again = { ...CLEAN, account, maxPages: 14, newPosts: 0 };
			while (await take({ ...again, repair: false }))
				assert.ok(++syncs < 10, `"more to come" does not end`);
		}
	for (const account of [0, 0, 1, 1] as const)
		await take({ ...CLEAN, account });

	const rows = memory.rows.get("posts");
	for (const { facebook } of used)
		for (const { id, text, time } of facebook.items.posts) {
			assert.equal(rows?.get(id)?.text, text, `newest text of ${id}`);
			assert.equal(
				rows?.get(id)?.create_time,
				new Date(time * 1000).toISOString(),
			);
		}
	assert.deepEqual(memory.positions.posts, {});
}

/** The same series with as few syncs before the clean ones as still fail. */
async function shortest(host: Host, troubled: readonly Step[], set: Setting) {
	const fewer = Array.from({ length: 2 ** troubled.length }, (_, bits) =>
		troubled.filter((_step, index) => bits & (1 << index)),
	).sort((a, b) => a.length - b.length);
	for (const some of fewer) {
		try {
			await series(host, some, set);
		} catch {
			return some;
		}
	}
	return troubled;
}

test(`${SEEDS} random series of syncs end with every post and its newest text`, {
	timeout: 60_000,
}, async () => {
	for (let seed = 1; seed <= SEEDS; seed += 1) {
		const host = HOSTS[seed % HOSTS.length] as Host;
		const set: Setting = {
			pinned: ([false, false, true, "undated"] as const)[seed % 4] ?? false,
			posts: 30 + (seed % 7) * 5,
			twoAccounts: seed % 5 < 2,
		};
		const steps = stepsFor(seed, set.posts);
		try {
			await series(host, steps, set);
		} catch (error) {
			const few = await shortest(host, steps, set);
			assert.fail(
				`seed ${seed}, ${host.name}, ${JSON.stringify(set)}: ${String(error)}\nshortest series that fails: ${JSON.stringify(few)}`,
			);
		}
	}
});
