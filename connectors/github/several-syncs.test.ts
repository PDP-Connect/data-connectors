// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Syncs one after the other, each from the positions that DataConnect really
// saves (see `savedByServer`). GitHub is played by a small account in memory.

import assert from "node:assert/strict";
import { mock, type TestContext, test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import { savedByServer } from "./__fixtures__/server-saves.ts";
import {
	__setMaxGithubListPages,
	collectGithub,
	createGithubHttpGovernor,
} from "./index.ts";

// The made-up history ends in 2026, and the connector asks year by year up to
// today. Without a fixed day these tests fail from each new year on.
mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 12) });

type State = CollectContext["state"];
type Row = { id: number | string; created_at: string; updated_at: string };

interface Account {
	issues?: Row[];
	/** Issues the person opened, also in other people's projects. */
	authored?: Row[];
	pulls?: (Row & { number: number })[];
	gists?: Row[];
	repos?: Row[];
	stars?: { starred_at: string; repo: Row }[];
	events?: (Row & { type: string })[];
	/** Numbers of pull requests that GitHub lists but does not open. */
	refuses?: Set<number>;
	fails?: Set<number>;
	/** The signed-in person. */
	user?: { id: number; login: string };
	/** The X-GitHub-SSO header of every list. */
	sso?: string;
	pageSize?: number;
}

const newestFirst = (rows: Row[]): Row[] =>
	[...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at));

function answer(account: Account, url: URL): Response {
	const list = (rows: unknown[], wrap = (page: unknown[]): unknown => page) => {
		const size = account.pageSize ?? 100;
		const page = Number(url.searchParams.get("page") ?? 1);
		const next = new URL(url);
		next.searchParams.set("page", String(page + 1));
		return Response.json(wrap(rows.slice((page - 1) * size, page * size)), {
			headers: {
				...(page * size < rows.length
					? { link: `<${next.href}>; rel="next"` }
					: {}),
				...(account.sso ? { "x-github-sso": account.sso } : {}),
			},
		});
	};
	const since = url.searchParams.get("since") ?? "";
	const changedSince = (rows: Row[] = []): Row[] =>
		newestFirst(rows).filter(
			(row) => !since || Date.parse(row.updated_at) > Date.parse(since),
		);
	const issue = /\/issues\/(\d+)$/.exec(url.pathname)?.[1];
	if (issue) {
		return Response.json(
			account.pulls?.find(({ number }) => number === Number(issue)),
		);
	}
	const pull = /\/pulls\/(\d+)$/.exec(url.pathname)?.[1];
	if (pull) {
		if (account.fails?.has(Number(pull))) {
			return Response.json({ message: "Unprocessable" }, { status: 422 });
		}
		return account.refuses?.has(Number(pull))
			? Response.json({ message: "Not Found" }, { status: 404 })
			: Response.json({ commits: 7, additions: 1 });
	}
	switch (url.pathname) {
		case "/user":
			return Response.json({
				id: 42,
				login: "octocat",
				created_at: "2026-01-01T00:00:00Z",
				...account.user,
			});
		case "/issues":
			return list(changedSince(account.issues));
		case "/gists":
			return list(changedSince(account.gists));
		case "/user/repos":
			return list(account.repos ?? []);
		case "/user/starred":
			return list(account.stars ?? []);
		case "/users/octocat/events/public":
			return list(account.events ?? []);
		case "/search/issues": {
			const from = / updated:>=(\S+)/.exec(url.searchParams.get("q") ?? "");
			const issues = url.searchParams.get("q")?.startsWith("type:issue");
			const found = newestFirst(
				(issues ? account.authored : account.pulls) ?? [],
			).filter(
				(row) => row.updated_at >= (from?.[1] ?? ""),
			);
			return list(found, (items) => ({ items, total_count: found.length }));
		}
		default:
			throw new Error(`no answer for ${url.pathname}`);
	}
}

interface Synced {
	asked: string[];
	coverage: { stream: string; considered?: number; covered?: number }[];
	progress: string[];
	records: Record<string, unknown>[];
	skips: string[];
	state: State;
}

async function sync(
	t: TestContext,
	account: Account,
	streams: string[],
	state: State = {},
	options: { since?: string; collectionMode?: "full_refresh" } = {},
): Promise<Synced> {
	const asked: string[] = [];
	const mocked = t.mock.method(
		globalThis,
		"fetch",
		(input: string | URL | Request) => {
			const url = new URL(String(input));
			asked.push(`${url.pathname}${url.search}`);
			return Promise.resolve(answer(account, url));
		},
	);
	let time = 0;
	const advance = (ms: number): void => {
		time += ms;
	};
	const time_range = options.since ? { since: options.since } : undefined;
	const consentField = (stream: string): string =>
		stream === "starred" ? "starred_at" : "created_at";
	const isRecordSelected = (
		stream: string,
		record: Record<string, unknown>,
	): boolean =>
		!time_range ||
		!isOutsideTimeRange(time_range, record[consentField(stream)]);
	const observe = watchConnectorRun();
	const records: Record<string, unknown>[] = [];
	const messages: EmittedMessage[] = [];
	const progress: string[] = [];
	const context: Partial<CollectContext> = {
		collectionMode: options.collectionMode ?? "incremental",
		credentials: { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-only" },
		emit: (message) => {
			observe(message);
			messages.push(message);
			return Promise.resolve();
		},
		emitRecord: (stream, record) => {
			if (isRecordSelected(stream, record)) records.push(record);
			return Promise.resolve();
		},
		isRecordSelected,
		progress: (message) => {
			progress.push(message);
			return Promise.resolve();
		},
		requested: new Map(
			streams.map((name): [string, StreamScope] => [
				name,
				{ name, ...(time_range ? { time_range } : {}) },
			]),
		),
		state,
	};
	await collectGithub(
		context as CollectContext,
		createGithubHttpGovernor({
			now: () => time,
			sleep: advance,
			retrySleep: advance,
		}),
	);
	mocked.mock.restore();
	return {
		asked,
		coverage: messages.flatMap((m) =>
			m.type === "DETAIL_COVERAGE" ? [m] : [],
		) as Synced["coverage"],
		progress,
		records,
		skips: messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [m.reason] : [],
		),
		// What the server stores is JSON.
		state: JSON.parse(JSON.stringify(savedByServer(state, messages))),
	};
}

const ids = (records: Record<string, unknown>[]): string[] =>
	records.map((record) => String(record.id)).sort();

const day = (n: number): string =>
	`2026-${String(1 + Math.floor(n / 28)).padStart(2, "0")}-${String(1 + (n % 28)).padStart(2, "0")}T12:00:00Z`;

const row = (id: number, created: number, updated = created) => ({
	id,
	number: id,
	title: `item ${String(id)}`,
	state: "open",
	created_at: day(created),
	updated_at: day(updated),
	repository_url: "https://api.github.com/repos/fixture/repo",
	name: `repo-${String(id)}`,
	full_name: `fixture/repo-${String(id)}`,
	pushed_at: day(updated),
});

const event = (id: number, created: number) => ({
	...row(id, created),
	id: String(id),
	type: "PushEvent",
	repo: { name: "fixture/repo" },
});

// ─── Start date and saved position ───────────────────────────────────────

for (const [stream, kind] of [
	["issues", "issues"],
	["pull_requests", "pulls"],
	["gists", "gists"],
] as const) {
	test(`${stream}: a sync with a start date reads only what changed since the last one`, async (t) => {
		const rows = [row(1, 100), row(2, 120), row(3, 140)];
		const account: Account = { [kind]: rows };
		const since = "2026-02-01T00:00:00Z";
		const first = await sync(t, account, [stream], {}, { since });
		assert.deepEqual(ids(first.records), ["1", "2", "3"]);

		const same = await sync(t, account, [stream], first.state, { since });
		assert.ok(
			!ids(same.records).includes("1") && !ids(same.records).includes("2"),
			"what did not change is not read again",
		);

		rows[0] = row(1, 100, 150);
		const later = await sync(t, account, [stream], same.state, { since });
		assert.ok(ids(later.records).includes("1"), "a change arrives");
		assert.ok(!ids(later.records).includes("2"));
	});

	test(`${stream}: an earlier start date and no start date bring the older ones once`, async (t) => {
		const rows = [row(1, 10), row(2, 60), row(3, 140)];
		const account: Account = { [kind]: rows };
		const first = await sync(
			t,
			account,
			[stream],
			{},
			{ since: "2026-05-01T00:00:00Z" },
		);
		assert.deepEqual(ids(first.records), ["3"]);
		const since = "2026-02-15T00:00:00Z";
		const earlier = await sync(t, account, [stream], first.state, { since });
		assert.ok(ids(earlier.records).includes("2"));
		const open = await sync(t, account, [stream], earlier.state);
		assert.deepEqual(ids(open.records), ["1", "2", "3"]);
		const settled = await sync(t, account, [stream], open.state);
		assert.ok(!ids(settled.records).includes("1"));
		assert.ok(!ids(settled.records).includes("2"));
	});
}

// ─── A list that needs several syncs ─────────────────────────────────────

test("issues: what changes while a long list is read over several syncs is not lost", async (t) => {
	__setMaxGithubListPages(3);
	t.after(() => __setMaxGithubListPages(200));
	const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, 100 - i));
	const account: Account = { issues: rows, pageSize: 2 };
	const stored = new Map<string, unknown>();
	let state: State = {};
	for (let run = 1; run <= 8; run += 1) {
		const synced = await sync(t, account, ["issues"], state);
		for (const record of synced.records) {
			stored.set(String(record.id), record.updated_at);
		}
		state = synced.state;
		// Issues 1 to 6 were read by the first sync. Three of them change, and
		// one of those is on the second page when the second sync starts.
		if (run === 1) {
			for (const i of [0, 1, 2]) rows[i] = row(i + 1, 100 - i, 130 - i);
		}
	}
	assert.deepEqual(
		Object.fromEntries(stored),
		Object.fromEntries(rows.map((item) => [String(item.id), item.updated_at])),
	);
	const settled = await sync(t, account, ["issues"], state);
	assert.ok(settled.records.length <= 1, "and the list is not read again");
});

// ─── Data that GitHub leaves out ─────────────────────────────────────────

test("a company that the token is not approved for is named as missing in each list", async (t) => {
	const account: Account = {
		issues: [row(1, 100), row(2, 120)],
		repos: [row(5, 100)],
		sso: "partial-results; organizations=21955855,20582480",
	};
	const streams = ["issues", "repositories"];
	const first = await sync(t, account, streams);
	assert.deepEqual(first.coverage, [], "neither list is called complete");
	assert.equal(
		first.progress.filter((line) => line.includes("2 companies")).length,
		2,
	);
	assert.deepEqual(first.skips, []);

	const second = await sync(t, account, streams, first.state);
	assert.ok(!ids(second.records).includes("1"), "the position was saved");

	const approved = await sync(
		t,
		{ issues: account.issues ?? [], repos: account.repos ?? [] },
		streams,
		second.state,
	);
	assert.equal(approved.coverage.length, 2);
	assert.ok(!approved.progress.some((line) => line.includes("compan")));
});

test("only the list with left-out data loses its claim to be complete", async (t) => {
	const account: Account = {
		issues: [row(1, 100)],
		sso: "partial-results; organizations=21955855",
	};
	const first = await sync(t, account, ["user_stats", "issues"]);
	assert.deepEqual(
		first.coverage.map((message) => message.stream),
		["user_stats"],
	);
	assert.ok(first.progress.some((line) => line.includes("a company that")));
});

// ─── A pull request that can't be opened ─────────────────────────────────

test("one pull request that GitHub does not open keeps its details and does not repeat the rest", async (t) => {
	const pulls = [row(1, 100), row(2, 120), row(3, 140)];
	const account: Account = { pulls, refuses: new Set() };
	const first = await sync(t, account, ["pull_requests"]);
	assert.equal(first.records.find(({ id }) => id === "2")?.commits_count, 7);

	account.refuses?.add(2);
	pulls[1] = row(2, 120, 150);
	const second = await sync(t, account, ["pull_requests"], first.state);
	assert.ok(
		!ids(second.records).includes("2"),
		"nothing replaces the good one",
	);
	assert.deepEqual(second.skips, []);
	assert.ok(
		second.progress.some((line) => line.includes("1 of your pull requests")),
	);
	const [counts] = second.coverage;
	assert.equal(Number(counts?.considered) - Number(counts?.covered), 1);

	const third = await sync(t, account, ["pull_requests"], second.state);
	assert.ok(!ids(third.records).includes("1"));
	assert.ok(!ids(third.records).includes("3"), "the position was saved");

	const refresh = await sync(t, account, ["pull_requests"], third.state, {
		collectionMode: "full_refresh",
	});
	assert.deepEqual(ids(refresh.records), ["1", "3"]);
});

test("a temporary pull request detail failure keeps the earlier complete row", async (t) => {
	const pulls = [row(1, 100), row(2, 120), row(3, 140)];
	const account: Account = { pulls, fails: new Set() };
	const first = await sync(t, account, ["pull_requests"]);
	assert.equal(first.records.find(({ id }) => id === "2")?.commits_count, 7);

	account.fails?.add(2);
	pulls[1] = row(2, 120, 150);
	pulls[2] = row(3, 140, 160);
	const second = await sync(t, account, ["pull_requests"], first.state);
	assert.deepEqual(ids(second.records), ["3"], "another one still arrives");
	assert.deepEqual(second.skips, []);
	const [counts] = second.coverage;
	assert.equal(Number(counts?.considered) - Number(counts?.covered), 1);

	const third = await sync(t, account, ["pull_requests"], second.state);
	assert.ok(!ids(third.records).includes("2"), "a title replaces nothing");

	account.fails?.clear();
	const fourth = await sync(t, account, ["pull_requests"], third.state);
	assert.equal(fourth.records.find(({ id }) => id === "2")?.commits_count, 7);
	const fifth = await sync(t, account, ["pull_requests"], fourth.state);
	assert.ok(!ids(fifth.records).includes("2"), "it is not asked for any more");
});

test("a pull request whose details always fail arrives with its title, and the rest is not read again", async (t) => {
	const account: Account = {
		pulls: [row(1, 100), row(2, 120), row(3, 140)],
		fails: new Set([1]),
	};
	const first = await sync(t, account, ["pull_requests"]);
	assert.deepEqual(ids(first.records), ["2", "3"]);
	const second = await sync(t, account, ["pull_requests"], first.state);
	const [title] = second.records.filter(({ id }) => id === "1");
	assert.equal(title?.title, "item 1");
	assert.ok(!ids(second.records).includes("2"), "the position was saved");
	const third = await sync(t, account, ["pull_requests"], second.state);
	assert.ok(!ids(third.records).includes("1"), "the title is there already");

	account.fails?.clear();
	const last = await sync(t, account, ["pull_requests"], third.state);
	assert.equal(last.records.find(({ id }) => id === "1")?.commits_count, 7);
});

test("another account does not ask for the first one's unread pull requests", async (t) => {
	const account: Account = { pulls: [row(1, 100)], fails: new Set([1]) };
	const first = await sync(t, account, ["pull_requests"]);
	const other: Account = {
		pulls: [row(8, 150)],
		user: { id: 43, login: "hubot" },
	};
	const second = await sync(t, other, ["pull_requests"], first.state);
	assert.deepEqual(ids(second.records), ["8"]);
	assert.ok(!second.asked.some((path) => path.endsWith("/issues/1")));
});

test("a pull request that GitHub never opened is saved without its details", async (t) => {
	const account: Account = {
		pulls: [row(1, 10), row(2, 120)],
		refuses: new Set([1, 2]),
	};
	const since = "2026-03-01T00:00:00Z";
	const first = await sync(t, account, ["pull_requests"], {}, { since });
	assert.deepEqual(ids(first.records), ["2"]);
	const open = await sync(t, account, ["pull_requests"], first.state);
	assert.deepEqual(ids(open.records), ["1"], "the start date had left it out");
});

test("a held earlier run cannot replace a newly saved detailed pull request", async (t) => {
	const pulls = [row(1, 100), row(2, 120)];
	const account: Account = { pulls, fails: new Set([2]) };
	const first = await sync(t, account, ["pull_requests"]);
	assert.equal(first.records.find(({ id }) => id === "1")?.commits_count, 7);
	assert.ok(!ids(first.records).includes("2"));
	account.fails = new Set([1]);
	pulls[0] = row(1, 100, 140);
	const second = await sync(t, account, ["pull_requests"], first.state);
	assert.ok(!ids(second.records).includes("1"));
	assert.equal(second.records.find(({ id }) => id === "2")?.commits_count, 7);
});

test("a position of an older version does not let a title replace a full pull request", async (t) => {
	const account: Account = { pulls: [row(1, 100), row(2, 120)], refuses: new Set([1]) };
	const run = await sync(t, account, ["pull_requests"], {
		pull_requests: { last_updated_at: row(2, 120).updated_at },
	});
	assert.deepEqual(ids(run.records), ["2"], "the first one was saved with its details before");
});

// ─── Late events ─────────────────────────────────────────────────────────

test("events: one that GitHub publishes late arrives", async (t) => {
	const events = Array.from({ length: 150 }, (_, i) => event(200 - i, 200 - i));
	const account: Account = { events };
	const first = await sync(t, account, ["events"]);
	assert.equal(first.records.length, 150);
	events.splice(120, 0, { ...event(999, 81) });
	const second = await sync(t, account, ["events"], first.state);
	assert.ok(ids(second.records).includes("999"));
});

// ─── Full refresh ────────────────────────────────────────────────────────

test("a full refresh sends everything again and keeps the learned pace", async (t) => {
	const account: Account = {
		issues: [row(1, 100), row(2, 120)],
		pulls: [row(3, 100), row(4, 120)],
		repos: [row(5, 100)],
		stars: [
			{ starred_at: day(120), repo: row(7, 20) },
			{ starred_at: day(100), repo: row(6, 10) },
		],
	};
	const streams = ["issues", "pull_requests", "repositories", "starred"];
	const first = await sync(t, account, streams);
	const all = ids(first.records);
	assert.equal(all.length, 7);
	const second = await sync(t, account, streams, first.state);
	assert.ok(second.records.length < 4);
	const refresh = await sync(t, account, streams, second.state, {
		collectionMode: "full_refresh",
	});
	assert.deepEqual(ids(refresh.records), all);
	assert.deepEqual(refresh.state, first.state);
});
