// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What a second sync must still bring: records an earlier start date lets in,
// repositories that changed without a push, corrected contribution counts, and
// the badges of a profile page that could not be read this time.

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	collectContributions,
	collectEvents,
	collectGists,
	collectRepositories,
	collectStarred,
	collectUser,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

type Reply = (url: URL, body: string) => unknown;
type Collect = (ctx: StreamCtx) => Promise<void>;

const CONSENT_FIELD: Record<string, string> = {
	starred: "starred_at",
	contributions: "date",
};

/** One sync of one stream, as the runtime drives it: `since` drops records. */
async function sync(
	t: TestContext,
	stream: string,
	collect: Collect,
	reply: Reply,
	state: Record<string, unknown>,
	since?: string,
): Promise<{
	records: Record<string, unknown>[];
	skips: string[];
	state: Record<string, unknown>;
}> {
	const mocked = t.mock.method(
		globalThis,
		"fetch",
		(input: string | URL | Request, init?: RequestInit) => {
			const answer = reply(new URL(String(input)), String(init?.body ?? ""));
			return Promise.resolve(
				answer instanceof Response ? answer : Response.json(answer),
			);
		},
	);
	let time = 0;
	const advance = (ms: number): void => {
		time += ms;
	};
	const scope: StreamScope = {
		name: stream,
		...(since ? { time_range: { since } } : {}),
	};
	const isRecordSelected = (
		name: string,
		record: Record<string, unknown>,
	): boolean =>
		since === undefined ||
		!isOutsideTimeRange(
			{ since },
			record[CONSENT_FIELD[name] ?? "created_at"],
			name === "contributions" ? "date" : "date-time",
		);
	const records: Record<string, unknown>[] = [];
	const skips: string[] = [];
	const next = { ...state };
	await collect({
		emit: (msg) => {
			if (msg.type === "STATE") next[msg.stream] = msg.cursor;
			if (msg.type === "SKIP_RESULT") skips.push(msg.reason);
			return Promise.resolve();
		},
		emitRecord: (name, data) => {
			if (isRecordSelected(name, data)) records.push(data);
			return Promise.resolve();
		},
		httpGovernor: createGithubHttpGovernor({
			now: () => time,
			sleep: advance,
			retrySleep: advance,
		}),
		isRecordSelected,
		progress: () => Promise.resolve(),
		requested: new Map([[stream, scope]]),
		state,
		token: "fixture-only",
	});
	mocked.mock.restore();
	return { records, skips, state: next };
}

const ids = (records: Record<string, unknown>[]): unknown[] =>
	records.map((record) => record.id).sort();

const OLD = "2026-06-15T00:00:00Z";
const NEW = "2026-12-10T00:00:00Z";

const repo = (id: number, time: string, more = {}) => ({
	id,
	name: `repo-${id}`,
	full_name: `fixture/repo-${id}`,
	created_at: time,
	pushed_at: time,
	...more,
});

// ─── An earlier start date ───────────────────────────────────────────────

const lists: [string, Collect, Reply][] = [
	[
		"starred",
		collectStarred,
		() => [
			{ starred_at: NEW, repo: repo(2, NEW) },
			{ starred_at: OLD, repo: repo(1, OLD) },
		],
	],
	["repositories", collectRepositories, () => [repo(2, NEW), repo(1, OLD)]],
	[
		"gists",
		collectGists,
		(url) =>
			[
				{ id: "2", created_at: NEW, updated_at: NEW },
				{ id: "1", created_at: OLD, updated_at: OLD },
			].filter(
				(gist) => gist.updated_at >= (url.searchParams.get("since") ?? ""),
			),
	],
	[
		"events",
		collectEvents,
		(url) =>
			url.pathname === "/user"
				? { id: 42, login: "octocat" }
				: [
						["2", NEW],
						["1", OLD],
					].map(([id, created_at]) => ({
						id,
						type: "PushEvent",
						created_at,
						repo: { name: "fixture/repo" },
					})),
	],
];

for (const [stream, collect, reply] of lists) {
	test(`${stream}: removing the start date brings the older ones once`, async (t) => {
		const since = "2026-12-01T00:00:00Z";
		const bounded = await sync(t, stream, collect, reply, {}, since);
		assert.deepEqual(ids(bounded.records), ["2"]);

		const same = await sync(t, stream, collect, reply, bounded.state, since);
		const widened = await sync(t, stream, collect, reply, same.state);
		assert.ok(ids(widened.records).includes("1"), "the June item arrives");

		const settled = await sync(t, stream, collect, reply, widened.state);
		assert.ok(
			!ids(settled.records).includes("1"),
			"and is not read again after that",
		);
	});
}

test("starred: an earlier start date keeps asking until its list is read to the end", async (t) => {
	const { __setMaxGithubListPages } = await import("./index.ts");
	const reply: Reply = (url) => {
		const page = Number(url.searchParams.get("page") ?? 1);
		const next = new URL(url);
		next.searchParams.set("page", String(page + 1));
		const rows = [NEW, "2026-08-01T00:00:00Z", OLD].map((starred_at, i) => ({
			starred_at,
			repo: repo(3 - i, starred_at),
		}));
		return Response.json(rows.slice(page - 1, page), {
			headers: page < 3 ? { link: `<${next.href}>; rel="next"` } : {},
		});
	};
	const since = "2026-12-01T00:00:00Z";
	const bounded = await sync(t, "starred", collectStarred, reply, {}, since);
	assert.deepEqual(ids(bounded.records), ["3"]);
	__setMaxGithubListPages(1);
	t.after(() => __setMaxGithubListPages(200));
	let { state } = bounded;
	const seen = new Set<unknown>();
	for (let run = 0; run < 4; run += 1) {
		const next = await sync(t, "starred", collectStarred, reply, state);
		for (const id of ids(next.records)) seen.add(id);
		state = next.state;
	}
	assert.deepEqual([...seen].sort(), ["1", "2", "3"]);
});

// ─── Contributions ───────────────────────────────────────────────────────

const day = (offset: number): string =>
	new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);

function calendar(counts: Record<string, number>, windows: unknown[] = []) {
	return (url: URL, body: string): unknown => {
		if (url.pathname === "/user") {
			return { id: 42, login: "octocat", created_at: `${day(400)}T00:00:00Z` };
		}
		const { variables } = JSON.parse(body);
		windows.push(variables);
		return {
			data: {
				user: {
					contributionsCollection: {
						contributionCalendar: {
							weeks: [
								{
									contributionDays: Object.entries(counts)
										.filter(
											([date]) =>
												date >= variables.from.slice(0, 10) &&
												date <= variables.to.slice(0, 10),
										)
										.map(([date, contributionCount]) => ({
											date,
											contributionCount,
										})),
								},
							],
						},
					},
				},
			},
		};
	};
}

test("contributions: a day counted before it ended is corrected by the next sync", async (t) => {
	const first = await sync(
		t,
		"contributions",
		collectContributions,
		calendar({ [day(20)]: 1, [day(1)]: 4, [day(0)]: 2 }),
		{},
	);
	assert.equal(first.records.length, 3);
	const second = await sync(
		t,
		"contributions",
		collectContributions,
		// More work today, and a branch from 20 days ago was merged.
		calendar({ [day(20)]: 6, [day(1)]: 4, [day(0)]: 9 }),
		first.state,
	);
	assert.deepEqual(
		second.records.map((record) => [record.id, record.contribution_count]),
		[
			[`42:${day(20)}`, 6],
			[`42:${day(0)}`, 9],
		],
		"the changed days replace their record; the unchanged day is not sent",
	);
});

test("contributions: the first sync asks for no day after today", async (t) => {
	const windows: { to: string }[] = [];
	await sync(
		t,
		"contributions",
		collectContributions,
		calendar({ [day(0)]: 1 }, windows),
		{},
	);
	assert.equal(windows[0]?.to.slice(0, 10), day(0));
});

test("contributions: a saved position later than today reads the history again", async (t) => {
	const result = await sync(
		t,
		"contributions",
		collectContributions,
		calendar({ [day(200)]: 5, [day(0)]: 1 }),
		{ contributions: { last_date: day(-40) } },
	);
	assert.equal(result.records.length, 2);
	assert.equal(
		(result.state.contributions as { last_date: string }).last_date,
		day(0),
	);
});

test("contributions: removing the start date brings the older days once", async (t) => {
	const reply = calendar({ [day(300)]: 3, [day(0)]: 1 });
	const run = (state: Record<string, unknown>, since?: string) =>
		sync(t, "contributions", collectContributions, reply, state, since);
	const bounded = await run({}, day(30));
	assert.deepEqual(ids(bounded.records), [`42:${day(0)}`]);
	const widened = await run(bounded.state);
	assert.ok(ids(widened.records).includes(`42:${day(300)}`));
	const settled = await run(widened.state);
	assert.deepEqual(settled.records, []);
});

// ─── Repositories ────────────────────────────────────────────────────────

test("repositories: a rename, an archive and a newly shared repository arrive without a push", async (t) => {
	const run = (rows: unknown[], state: Record<string, unknown>) =>
		sync(t, "repositories", collectRepositories, () => rows, state);
	const first = await run([repo(4, NEW), repo(3, NEW), repo(2, OLD)], {});
	assert.equal(first.records.length, 3);
	const second = await run(
		[
			repo(4, NEW),
			repo(3, NEW, { name: "renamed", full_name: "fixture/renamed" }),
			repo(2, OLD, { archived: true }),
			repo(1, "2025-01-01T00:00:00Z"),
		],
		first.state,
	);
	assert.deepEqual(ids(second.records), ["1", "2", "3"]);
});

// ─── Achievement badges ──────────────────────────────────────────────────

test("user: a profile page that cannot be read keeps the last known badges", async (t) => {
	const badge =
		'<a href="/octocat?achievement=pull-shark&tab=achievements" class="js-achievement-card"><img src="https://github.githubassets.com/pull-shark.png" alt="Achievement: Pull Shark"></a>';
	const profile =
		(name: string, page: () => Response): Reply =>
		(url) =>
			url.host === "github.com"
				? page()
				: { id: 42, login: "octocat", name, created_at: OLD };
	const first = await sync(
		t,
		"user",
		collectUser,
		profile("Octo", () => new Response(badge)),
		{},
	);
	const badges = first.records[0]?.achievements;
	assert.equal((badges as unknown[]).length, 1);
	assert.deepEqual(first.skips, []);

	const unread = profile("Octo", () => new Response("", { status: 503 }));
	const second = await sync(t, "user", collectUser, unread, first.state);
	assert.deepEqual(second.records, [], "nothing changed that was read");
	assert.deepEqual(second.skips, ["github_achievements_not_read"]);

	const renamed = profile("New", () => new Response("", { status: 503 }));
	const third = await sync(t, "user", collectUser, renamed, second.state);
	assert.deepEqual(third.records[0]?.achievements, badges);

	const none = profile("New", () => new Response("<html></html>"));
	const fourth = await sync(t, "user", collectUser, none, third.state);
	assert.deepEqual(fourth.records[0]?.achievements, []);
});
