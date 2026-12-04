// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// `issues` and `gists` declare `created_at` as their consent_time_field, so a
// `time_range.until` keeps an item created before it even when the item was
// updated afterwards. Every GitHub cursor must stay strictly below `until`, so
// a later run still reads the items this run skipped.

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	__setMaxGithubListPages,
	collectEvents,
	collectGists,
	collectIssues,
	collectRepositories,
	collectStarred,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

const UNTIL = "2026-06-05T00:00:00Z";

function makeCtx(stream: string): {
	ctx: StreamCtx;
	ids: () => unknown[];
	cursor: () => unknown;
} {
	const records: Array<{ stream: string; data: Record<string, unknown> }> = [];
	const states: unknown[] = [];
	const requested = new Map<string, StreamScope>([
		[stream, { name: stream, time_range: { until: UNTIL } }],
	]);
	const ctx = {
		emit: (msg: { type: string; cursor?: unknown }) => {
			if (msg.type === "STATE") states.push(msg.cursor);
			return Promise.resolve();
		},
		emitRecord: (s: string, data: Record<string, unknown>) => {
			records.push({ stream: s, data });
			return Promise.resolve();
		},
		httpGovernor: createGithubHttpGovernor({ retrySleep: () => undefined }),
		progress: () => Promise.resolve(),
		requested,
		state: {},
		token: "fake-token",
	} as unknown as StreamCtx;
	return {
		ctx,
		ids: () => records.map((r) => r.data.id),
		cursor: () => states.at(-1),
	};
}

function mockList(t: TestContext, items: unknown[]): void {
	t.mock.method(globalThis, "fetch", () =>
		Promise.resolve(new Response(JSON.stringify(items), { status: 200 })),
	);
}

const item = (id: number, created: string, updated: string) => ({
	id,
	number: id,
	title: `Issue ${String(id)}`,
	state: "open",
	created_at: created,
	updated_at: updated,
	repository_url: "https://api.github.com/repos/octocat/repo-1",
	user: { login: "octocat", id: 42 },
});

test("collectIssues: until applies to created_at, and the cursor stays below until", async (t) => {
	mockList(t, [
		item(1, "2026-06-01T00:00:00Z", "2026-06-10T00:00:00Z"),
		item(2, "2026-06-06T00:00:00Z", "2026-06-07T00:00:00Z"),
		item(3, "2026-05-01T00:00:00Z", "2026-05-02T00:00:00Z"),
	]);
	const { ctx, ids, cursor } = makeCtx("issues");
	await collectIssues(ctx);
	assert.deepEqual(ids().sort(), [1, 3].map(String).sort());
	assert.deepEqual(cursor(), { last_updated_at: "2026-06-04T23:59:59.000Z" });
});

test("collectGists: until applies to created_at", async (t) => {
	mockList(t, [
		{
			id: "gist-1",
			description: "in range, updated later",
			public: true,
			created_at: "2026-06-01T00:00:00Z",
			updated_at: "2026-06-10T00:00:00Z",
			files: {},
		},
		{
			id: "gist-2",
			description: "created after until",
			public: true,
			created_at: "2026-06-06T00:00:00Z",
			updated_at: "2026-06-06T00:00:00Z",
			files: {},
		},
	]);
	const { ctx, ids } = makeCtx("gists");
	await collectGists(ctx);
	assert.deepEqual(ids(), ["gist-1"]);
});

// Records at or after `until` are withheld by the runtime, so no collector may
// checkpoint past them: the next run would skip records it never delivered.
const CAPPED = "2026-06-04T23:59:59.000Z";

test("collectRepositories: a later pushed_at does not move the cursor past until", async (t) => {
	mockList(t, [
		{
			id: 1,
			name: "in-range",
			full_name: "octocat/in-range",
			private: false,
			owner: { login: "octocat", id: 42 },
			created_at: "2026-06-01T00:00:00Z",
			pushed_at: "2026-06-10T00:00:00Z",
		},
	]);
	const { ctx, cursor } = makeCtx("repositories");
	await collectRepositories(ctx);
	assert.ok(
		JSON.stringify(cursor()).includes(CAPPED),
		JSON.stringify(cursor()),
	);
});

test("collectStarred: a star at or after until does not move the cursor past until", async (t) => {
	mockList(t, [
		{
			starred_at: "2026-06-06T00:00:00Z",
			repo: { id: 7, name: "r", full_name: "acme/r", owner: { login: "acme" } },
		},
	]);
	const { ctx, cursor } = makeCtx("starred");
	await collectStarred(ctx);
	assert.ok(
		JSON.stringify(cursor()).includes(CAPPED),
		JSON.stringify(cursor()),
	);
});

test("collectEvents: an event at or after until does not move the cursor past until", async (t) => {
	mockList(t, [
		{
			id: "e1",
			type: "WatchEvent",
			created_at: "2026-06-06T00:00:00Z",
			repo: { name: "acme/r" },
			actor: { login: "octocat" },
			payload: {},
		},
	]);
	const { ctx, cursor } = makeCtx("events");
	await collectEvents(ctx);
	assert.ok(
		JSON.stringify(cursor()).includes(CAPPED),
		JSON.stringify(cursor()),
	);
});

test("a capped first stars inventory resumes from its next page", async (t) => {
	__setMaxGithubListPages(2);
	t.after(() => __setMaxGithubListPages(200));
	const calls: number[] = [];
	let total = 3;
	t.mock.method(globalThis, "fetch", (input: string) => {
		const page = Number(new URL(input).searchParams.get("page") ?? 1);
		calls.push(page);
		const next =
			page < total
				? {
						link: `<https://api.github.com/user/starred?per_page=100&sort=created&direction=desc&page=${page + 1}>; rel="next"`,
					}
				: {};
		return Promise.resolve(
			new Response(
				JSON.stringify([
					{
						starred_at: `2026-06-0${4 - page}T00:00:00Z`,
						repo: {
							id: page,
							name: `repo-${page}`,
							full_name: `acme/repo-${page}`,
							owner: { login: "acme" },
						},
					},
				]),
				{ headers: new Headers(next) },
			),
		);
	});
	const first = makeCtx("starred");
	const notices: Array<Parameters<StreamCtx["emit"]>[0]> = [];
	const write = first.ctx.emit;
	first.ctx.emit = async (message) => {
		notices.push(message);
		await write(message);
	};
	await assert.doesNotReject(collectStarred(first.ctx));
	assert.deepEqual(calls, [1, 2]);
	assert.deepEqual(first.ids(), ["1", "2"]);
	assert.equal(
		notices.filter(
			(m) =>
				m.type === "SKIP_RESULT" &&
				m.reason === "github_pagination_cap_exceeded",
		).length,
		1,
	);
	assert.deepEqual(first.cursor(), {
		last_starred_at: null,
		stars_continuation: {
			page: 3,
			latest: "2026-06-03T00:00:00Z",
			since: null,
			until: UNTIL,
			boundary: { repo_id: "2", starred_at: "2026-06-02T00:00:00Z" },
		},
	});
	const next = makeCtx("starred");
	next.ctx.state.starred = first.cursor();
	await collectStarred(next.ctx);
	// Resume re-reads page 2 to verify the boundary witness before page 3.
	assert.deepEqual(calls, [1, 2, 2, 3]);
	assert.deepEqual(next.ids(), ["2", "3"]);
	assert.deepEqual(next.cursor(), { last_starred_at: "2026-06-03T00:00:00Z" });
	total = 1;
	const clean = makeCtx("starred");
	await collectStarred(clean.ctx);
	assert.deepEqual(clean.cursor(), { last_starred_at: "2026-06-03T00:00:00Z" });
});

test("a star removed between capped runs does not lose a later star", async (t) => {
	__setMaxGithubListPages(2);
	t.after(() => __setMaxGithubListPages(200));
	// Pages of two, newest first: [A,B], [C,D], [E,F] (ids 1-6). The first
	// run caps after page 2; removing A before the next run shifts the live
	// pages to [B,C], [D,E], [F], so resuming by page number alone would
	// emit only F and publish a completed high-water past the never-read E.
	const star = (id: number) => ({
		starred_at: `2026-05-${String(30 - id)}T00:00:00Z`,
		repo: {
			id,
			name: `repo-${String(id)}`,
			full_name: `acme/repo-${String(id)}`,
			owner: { login: "acme" },
		},
	});
	let live = [1, 2, 3, 4, 5, 6].map(star);
	t.mock.method(globalThis, "fetch", (input: string) => {
		const page = Number(new URL(input).searchParams.get("page") ?? 1);
		const entries = live.slice((page - 1) * 2, page * 2);
		const next =
			page * 2 < live.length
				? {
						link: `<https://api.github.com/user/starred?per_page=100&sort=created&direction=desc&page=${String(page + 1)}>; rel="next"`,
					}
				: {};
		return Promise.resolve(
			new Response(JSON.stringify(entries), {
				headers: new Headers(next),
			}),
		);
	});
	const first = makeCtx("starred");
	await collectStarred(first.ctx);
	assert.deepEqual(first.ids(), ["1", "2", "3", "4"]);
	live = live.slice(1);
	const next = makeCtx("starred");
	next.ctx.state.starred = first.cursor();
	await collectStarred(next.ctx);
	// E (id 5) must be emitted, or the run must stay partial with no
	// completed high-water; it must never complete past an unread E.
	const cursor = next.cursor() as {
		last_starred_at?: string | null;
		stars_continuation?: unknown;
	};
	assert.ok(
		next.ids().includes("5") ||
			(!cursor.last_starred_at && cursor.stars_continuation),
		`E lost: ids=${JSON.stringify(next.ids())} cursor=${JSON.stringify(cursor)}`,
	);
	assert.ok(next.ids().includes("5"), JSON.stringify(next.ids()));
	assert.deepEqual(cursor, { last_starred_at: "2026-05-29T00:00:00Z" });
});

test("a repaired row before the saved witness is emitted on resume", async (t) => {
	__setMaxGithubListPages(1);
	t.after(() => __setMaxGithubListPages(200));
	const at = "2026-06-04T00:00:00Z";
	const star = (id: number) => ({
		starred_at: at,
		repo: {
			id,
			name: `repo-${id}`,
			full_name: `acme/repo-${id}`,
			owner: { login: "acme" },
		},
	});
	const missing = { starred_at: at };
	let repaired = false;
	const calls: number[] = [];
	t.mock.method(globalThis, "fetch", (input: string) => {
		const page = Number(new URL(input).searchParams.get("page") ?? 1);
		calls.push(page);
		return Promise.resolve(
			new Response(
				JSON.stringify(
					page === 1 ? [repaired ? star(1) : missing, star(2), missing] : [],
				),
				{
					headers:
						page === 1
							? {
									link: '<https://api.github.com/user/starred?per_page=100&sort=created_at&direction=desc&page=2>; rel="next"',
								}
							: {},
				},
			),
		);
	});
	const first = makeCtx("starred");
	await collectStarred(first.ctx);
	assert.deepEqual(first.ids(), ["2"]);
	assert.deepEqual(first.cursor(), {
		last_starred_at: null,
		stars_continuation: {
			page: 2,
			latest: at,
			since: null,
			until: UNTIL,
			boundary: { repo_id: "2", starred_at: at },
		},
	});
	repaired = true;
	const next = makeCtx("starred");
	next.ctx.state.starred = first.cursor();
	await collectStarred(next.ctx);
	assert.ok(
		next.ids().includes("1"),
		"the repaired prefix row is emitted on resume",
	);
	assert.deepEqual(next.ids(), ["1", "2"]);
	assert.deepEqual(next.cursor(), { last_starred_at: at });
	assert.deepEqual(calls, [1, 1, 2]);
});

test("a capped page whose last star has no repo still advances", async (t) => {
	__setMaxGithubListPages(1);
	t.after(() => __setMaxGithubListPages(200));
	const calls: number[] = [];
	let damagedOnly = false;
	const star = (id: number, date: string) => ({
		starred_at: date,
		repo: { id, name: "r", full_name: "acme/r", owner: { login: "acme" } },
	});
	const date = "2026-06-03T00:00:00Z";
	t.mock.method(globalThis, "fetch", (input: string) => {
		const page = Number(new URL(input).searchParams.get("page") ?? 1);
		calls.push(page);
		return Promise.resolve(
			new Response(
				JSON.stringify(
					page === 1
						? [...(damagedOnly ? [] : [star(1, date)]), { starred_at: date }]
						: [star(2, "2026-06-02T00:00:00Z")],
				),
				{
					headers:
						page === 1
							? {
									link: '<https://api.github.com/user/starred?per_page=100&sort=created&direction=desc&page=2>; rel="next"',
								}
							: {},
				},
			),
		);
	});
	const first = makeCtx("starred");
	await collectStarred(first.ctx);
	assert.deepEqual(first.ids(), ["1"]);
	assert.deepEqual(first.cursor(), {
		last_starred_at: null,
		stars_continuation: {
			page: 2,
			latest: date,
			since: null,
			until: UNTIL,
			boundary: { repo_id: "1", starred_at: date },
		},
	});
	const next = makeCtx("starred");
	next.ctx.state.starred = first.cursor();
	await collectStarred(next.ctx);
	assert.deepEqual(next.ids(), ["1", "2"]);
	assert.deepEqual(calls, [1, 1, 2]);

	damagedOnly = true;
	const held = makeCtx("starred");
	const notices: Array<Parameters<StreamCtx["emit"]>[0]> = [];
	const write = held.ctx.emit;
	held.ctx.emit = async (message) => {
		notices.push(message);
		await write(message);
	};
	await collectStarred(held.ctx);
	assert.deepEqual(held.cursor(), { last_starred_at: null });
	assert.ok(
		notices.some(
			(m) =>
				m.type === "SKIP_RESULT" &&
				m.reason === "github_pagination_cap_exceeded" &&
				m.message?.includes("could not save a safe place to resume"),
		),
	);
});
