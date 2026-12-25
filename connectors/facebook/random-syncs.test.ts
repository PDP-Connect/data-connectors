// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Random series of syncs of the posts list, on every host. Each series has
 * three or four syncs with trouble, and then two clean ones without a page
 * limit. After those, every post and its newest text must be stored.
 *
 * Left out, because the design does not promise it:
 * - with a page limit at every sync, the desktop app, and any host whose place
 *   is refused each time, never reach the posts below the limit;
 * - an edited post below the limit gets its new text only when a sync reads
 *   that far again;
 * - a post with an old date, added above the place while a list is read over
 *   several syncs, arrives with the next read from the top, so it is asked for
 *   only at the end;
 * - a post removed on Facebook stays stored on the server and the phone;
 * - a first page that shows nothing but a pinned old post.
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

const SEEDS = 240;
const HOUR_MS = 3600 * 1000;
const DAMAGES: readonly Damage[] = ["undated", "nameless", "errored", "binary"];
const TROUBLES: readonly Trouble[] = [
	"bad_request",
	"empty_end",
	"refused",
	"server_error",
	"timeout",
	"top_again",
];

interface Step {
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
	return [...steps, CLEAN, CLEAN];
}

async function series(host: Host, steps: readonly Step[], posts: number) {
	const facebook = new FakeFacebook();
	facebook.fill("posts", posts);
	const list = facebook.items.posts;
	const memory = new HostMemory(host);
	const backDated = new Set<string>();
	let newest = 0;
	let edit = 0;
	for (const [number, step] of steps.entries()) {
		facebook.now += step.hoursLater * HOUR_MS;
		for (let n = 0; n < step.newPosts; n += 1) facebook.add("posts", ++newest);
		if (step.oldPost !== undefined)
			backDated.add(
				facebook.add("posts", -step.oldPost - (number + 1) / 10, {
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

		const place = (
			memory.positions.posts as { next_cursor?: string } | undefined
		)?.next_cursor;
		let count = 0;
		let done = false;
		facebook.trouble = ({ after }) => {
			const { trouble } = step;
			if (!trouble || done) return null;
			const now =
				trouble.at === "place"
					? place !== undefined && String(after) === place
					: count++ === trouble.at;
			if (!now) return null;
			done = true;
			return trouble.how;
		};
		const given = structuredClone(memory.positions.posts);
		const run = await memory.sync(
			facebook,
			{ name: "posts", ...step.scope },
			step.maxPages === undefined ? {} : { maxPages: step.maxPages },
		);

		const at = `sync ${number + 1}`;
		assert.ok(!run.messages.some((m) => m.type === "DETAIL_GAP"), at);
		assert.ok(run.notices.length <= 1, `${at}: one message`);
		if (Object.keys(step.scope).length > 0)
			assert.deepEqual(memory.positions.posts ?? {}, given ?? {}, at);
		if (run.complete && Object.keys(step.scope).length === 0)
			for (const id of facebook.readable("posts"))
				if (!backDated.has(id))
					assert.ok(memory.rows.get("posts")?.has(id), `${at}: lacks ${id}`);
	}
	const rows = memory.rows.get("posts");
	for (const { id, text, time } of list) {
		assert.equal(rows?.get(id)?.text, text, `newest text of ${id}`);
		assert.equal(
			rows?.get(id)?.create_time,
			new Date(time * 1000).toISOString(),
		);
	}
	assert.deepEqual(memory.positions.posts, {});
}

/** The same series with as few syncs before the clean ones as still fail. */
async function shortest(host: Host, steps: readonly Step[], posts: number) {
	const troubled = steps.slice(0, -2);
	const fewer = Array.from({ length: 2 ** troubled.length }, (_, bits) =>
		troubled.filter((_step, index) => bits & (1 << index)),
	).sort((a, b) => a.length - b.length);
	for (const some of fewer) {
		const trial = [...some, CLEAN, CLEAN];
		try {
			await series(host, trial, posts);
		} catch {
			return trial;
		}
	}
	return steps;
}

test(`${SEEDS} random series of syncs end with every post and its newest text`, {
	timeout: 5000,
}, async () => {
	for (let seed = 1; seed <= SEEDS; seed += 1) {
		const host = HOSTS[seed % HOSTS.length] as Host;
		const posts = 30 + (seed % 7) * 5;
		const steps = stepsFor(seed, posts);
		try {
			await series(host, steps, posts);
		} catch (error) {
			const few = await shortest(host, steps, posts);
			assert.fail(
				`seed ${seed}, ${host.name}, ${posts} posts: ${String(error)}\nshortest series that fails: ${JSON.stringify(few)}`,
			);
		}
	}
});
