// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The owner's own pull requests and issues must all arrive: past the search
// API's 1000-result cap, in other people's repositories, from before any stored
// cursor, and despite stray control characters in text.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	__setSearchMinIntervalMs,
	bisectSearchWindow,
	collectGithub,
	collectIssues,
	collectPullRequests,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

__setSearchMinIntervalMs(0);

import { issueRecord } from "./parsers.ts";
import { issuesSchema } from "./schemas.ts";

type Event = Parameters<StreamCtx["emit"]>[0];

function capture(stream: string, state: StreamCtx["state"] = {}) {
	const emitted: Event[] = [];
	const records: Record<string, unknown>[] = [];
	const ctx: StreamCtx = {
		emit: async (event) => {
			emitted.push(event);
		},
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		httpGovernor: createGithubHttpGovernor({
			retrySleep: async () => {},
			sleep: async () => {},
		}),
		progress: async () => {},
		requested: new Map([[stream, { name: stream }]]),
		state,
		token: "fixture",
	};
	return { ctx, emitted, records };
}

function json(data: unknown, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(data), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

const ACCOUNT_CREATED = "2020-01-01T00:00:00Z";

interface Authored {
	created: string;
	id: number;
	updated: string;
}

function item(row: Authored, kind: "pr" | "issue") {
	return {
		id: row.id,
		number: row.id,
		title: `Fixture ${String(row.id)}`,
		state: "open",
		created_at: row.created,
		updated_at: row.updated,
		repository_url: "https://api.github.com/repos/someone-else/their-project",
		user: { id: 42, login: "octocat" },
		...(kind === "pr"
			? { pull_request: { html_url: "https://example.test/pr" } }
			: {}),
	};
}

function boundsMs(range: string): [number, number] {
	const [from = "", to = ""] = range.split("..");
	const parse = (value: string, end: boolean) =>
		Date.parse(
			value.length === 10
				? `${value}T${end ? "23:59:59" : "00:00:00"}Z`
				: value,
		);
	return [parse(from, false), parse(to, true)];
}

/**
 * A faithful stand-in for `/search/issues`: filters the dataset by the query's
 * `created:`/`updated:` range, sorts newest-updated first, serves 100 per page,
 * and, like the real API, stops serving after 1000 results while still
 * reporting the full `total_count`.
 */
function installSearch(
	t: TestContext,
	dataset: Authored[],
	kind: "pr" | "issue",
	extra: (url: URL) => Response | null = () => null,
) {
	const queries: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const other = extra(url);
		if (other) return other;
		if (url.pathname === "/user") {
			return json({ id: 42, login: "octocat", created_at: ACCOUNT_CREATED });
		}
		if (/^\/repos\/.+\/pulls\/\d+$/.test(url.pathname)) {
			return json({ merged_at: null, commits: 1 });
		}
		assert.equal(url.pathname, "/search/issues");
		const q = url.searchParams.get("q") ?? "";
		queries.push(q);
		assert.match(q, new RegExp(`type:${kind} author:octocat`));
		const created = /created:(\S+)/.exec(q)?.[1];
		const updated = /updated:(\S+)/.exec(q)?.[1];
		let rows = dataset;
		if (created) {
			const [lo, hi] = boundsMs(created);
			rows = rows.filter((r) => {
				const at = Date.parse(r.created);
				return at >= lo && at <= hi;
			});
		}
		if (updated) {
			const [lo, hi] = updated.startsWith(">=")
				? [
						Date.parse(`${updated.slice(2)}T00:00:00Z`),
						Number.POSITIVE_INFINITY,
					]
				: boundsMs(updated);
			rows = rows.filter((r) => {
				const at = Date.parse(r.updated);
				return at >= lo && at <= hi;
			});
		}
		rows = [...rows].sort(
			(a, b) => Date.parse(b.updated) - Date.parse(a.updated),
		);
		const page = Number(url.searchParams.get("page") ?? "1");
		const reachable = rows.slice(0, 1000);
		const slice = reachable.slice((page - 1) * 100, page * 100);
		const hasNext = page * 100 < reachable.length;
		const next = new URL(url);
		next.searchParams.set("page", String(page + 1));
		return json(
			{ total_count: rows.length, items: slice.map((r) => item(r, kind)) },
			hasNext ? { link: `<${next.toString()}>; rel="next"` } : {},
		);
	});
	return queries;
}

function minuteRows(start: string, count: number, firstId: number): Authored[] {
	return Array.from({ length: count }, (_, i) => {
		const at = new Date(Date.parse(start) + i * 60_000)
			.toISOString()
			.replace(".000Z", "Z");
		return { id: firstId + i, created: at, updated: at };
	});
}

test("bisectSearchWindow halves a year window into exact, gap-free halves", () => {
	const halves = bisectSearchWindow({ from: "2026-01-01", to: "2026-12-31" });
	assert.ok(halves);
	assert.equal(halves[0].from, "2026-01-01T00:00:00Z");
	assert.equal(halves[1].to, "2026-12-31T23:59:59Z");
	assert.equal(
		Date.parse(halves[1].from) - Date.parse(halves[0].to),
		1000,
		"no second is skipped or counted twice",
	);
	assert.equal(
		bisectSearchWindow({
			from: "2026-01-01T00:00:00Z",
			to: "2026-01-01T00:00:00Z",
		}),
		null,
	);
});

test("pull requests: a month with more than 1000 is split until every one is read", async (t) => {
	// 1,100 PRs one minute apart (a single day) plus 30 elsewhere in the year.
	const dataset = [
		...minuteRows("2026-03-10T00:00:00Z", 1100, 1),
		...minuteRows("2026-08-01T00:00:00Z", 30, 5000),
	];
	const queries = installSearch(t, dataset, "pr");
	const { ctx, emitted, records } = capture("pull_requests");

	await collectPullRequests(ctx);

	assert.equal(new Set(records.map((r) => r.id)).size, dataset.length);
	assert.equal(records.length, dataset.length, "no PR is emitted twice");
	assert.ok(queries.length > 3, "the over-cap window was split");
	assert.equal(
		emitted.some(
			(e) => e.type === "SKIP_RESULT" && e.reason === "pr_search_cap_truncated",
		),
		false,
	);
	const state = emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, {
		last_updated_at: "2026-08-01T00:29:00Z",
		full_read_v: 1,
	});
});

test("pull requests: an incremental run over 1000 updated since the cursor is also split", async (t) => {
	const dataset = minuteRows("2026-05-10T00:00:00Z", 1300, 1);
	const queries = installSearch(t, dataset, "pr");
	const { ctx, emitted, records } = capture("pull_requests", {
		pull_requests: {
			last_updated_at: "2026-05-01T00:00:00Z",
			full_read_v: 1,
		},
	});

	await collectPullRequests(ctx);

	assert.equal(records.length, 1300);
	assert.match(queries[0] ?? "", /updated:>=2026-05-01/);
	assert.ok(queries.some((q) => /updated:\S+\.\.\S+/.test(q)));
	assert.equal(
		emitted.some((e) => e.type === "SKIP_RESULT"),
		false,
	);
});

test("pull requests: a stored cursor from before the full-read marker does not shrink the read", async (t) => {
	const dataset = [
		{ id: 1, created: "2021-02-01T00:00:00Z", updated: "2021-02-01T00:00:00Z" },
		{ id: 2, created: "2026-02-01T00:00:00Z", updated: "2026-02-01T00:00:00Z" },
	];
	const queries = installSearch(t, dataset, "pr");
	const { ctx, records } = capture("pull_requests", {
		pull_requests: { last_updated_at: "2026-07-02T00:00:00Z" },
	});

	await collectPullRequests(ctx);

	assert.equal(records.length, 2, "the 2021 PR is read despite the cursor");
	assert.ok(queries.every((q) => !q.includes("updated:>=")));
});

function issueFetch(own: Authored[], issuesQueries: string[]) {
	return (url: URL): Response | null => {
		if (url.pathname !== "/issues") return null;
		issuesQueries.push(url.search);
		return json(own.map((r) => item(r, "issue")));
	};
}

test("issues: authored issues in other people's repositories are merged without duplicates", async (t) => {
	const own = [
		{ id: 1, created: "2025-01-01T00:00:00Z", updated: "2025-01-02T00:00:00Z" },
		{ id: 2, created: "2025-02-01T00:00:00Z", updated: "2025-02-02T00:00:00Z" },
	];
	// Search finds issue 2 again and issue 3, which `/issues` never lists.
	const searchable = [
		own[1] as Authored,
		{ id: 3, created: "2021-03-01T00:00:00Z", updated: "2021-03-02T00:00:00Z" },
	];
	const issuesQueries: string[] = [];
	const queries = installSearch(
		t,
		searchable,
		"issue",
		issueFetch(own, issuesQueries),
	);
	const { ctx, emitted, records } = capture("issues");

	await collectIssues(ctx);

	assert.deepEqual(
		records.map((r) => r.id).sort(),
		["1", "2", "3"],
		"each issue once, from whichever source had it",
	);
	assert.equal(records.find((r) => r.id === "3")?.is_pull_request, false);
	assert.ok(queries.length >= 1);
	const state = emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, {
		last_updated_at: "2025-02-02T00:00:00Z",
		full_read_v: 1,
	});
});

test("issues: search results over 1000 are split like pull requests", async (t) => {
	const dataset = minuteRows("2024-04-01T00:00:00Z", 1200, 100);
	const issuesQueries: string[] = [];
	installSearch(t, dataset, "issue", issueFetch([], issuesQueries));
	const { ctx, records } = capture("issues");

	await collectIssues(ctx);

	assert.equal(new Set(records.map((r) => r.id)).size, 1200);
});

test("issues: a cursor from before the full-read marker triggers one full read", async (t) => {
	const issuesQueries: string[] = [];
	installSearch(t, [], "issue", issueFetch([], issuesQueries));
	const { ctx, emitted } = capture("issues", {
		issues: { last_updated_at: "2026-07-02T00:00:00Z" },
	});

	await collectIssues(ctx);

	assert.equal(issuesQueries.length, 1);
	assert.doesNotMatch(issuesQueries[0] ?? "", /since=/);
	assert.match(issuesQueries[0] ?? "", /state=all/);
	assert.match(issuesQueries[0] ?? "", /filter=all/);
	const state = emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, {
		last_updated_at: null,
		full_read_v: 1,
	});

	// Once the marker is stored the next run is incremental again.
	const next = capture("issues", {
		issues: { last_updated_at: "2026-07-02T00:00:00Z", full_read_v: 1 },
	});
	issuesQueries.length = 0;
	await collectIssues(next.ctx);
	assert.match(issuesQueries[0] ?? "", /since=2026-07-01T23%3A59%3A59Z/);
});

test("issues: forbidden control characters are stripped and the record is kept", async (t) => {
	const bad = {
		id: 9,
		number: 9,
		title: "Crash\u0007 on start",
		body: "stack\u0000trace\u001f and a\ttab\nnewline",
		state: "open",
		created_at: "2025-01-01T00:00:00Z",
		updated_at: "2025-01-02T00:00:00Z",
		repository_url: "https://api.github.com/repos/someone-else/their-project",
		labels: [{ name: "bug\u0008" }],
		user: { id: 42, login: "octocat" },
	};
	const direct = issueRecord(bad);
	assert.equal(
		issuesSchema.safeParse({ ...direct, body: bad.body }).success,
		false,
	);
	assert.equal(issuesSchema.safeParse(direct).success, true);
	assert.equal(direct.title, "Crash on start");
	assert.equal(direct.body, "stacktrace and a\ttab\nnewline");
	assert.deepEqual(direct.labels, ["bug"]);

	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname === "/issues") return json([bad]);
		if (url.pathname === "/user") {
			return json({ id: 42, login: "octocat", created_at: ACCOUNT_CREATED });
		}
		return json({ total_count: 0, items: [] });
	});
	const { ctx, records } = capture("issues");
	await collectIssues(ctx);
	assert.equal(records.length, 1);
	assert.equal(issuesSchema.safeParse(records[0]).success, true);
});

test("scope since: a bounded read keeps the legacy cursor and does not stamp the full-read marker", async (t) => {
	const legacy = { last_updated_at: "2026-07-02T00:00:00Z" };
	const issuesQueries: string[] = [];
	installSearch(t, [], "issue", issueFetch([], issuesQueries));
	const bounded = capture("issues", { issues: legacy });
	bounded.ctx.requested.set("issues", {
		name: "issues",
		time_range: { since: "2026-06-01T00:00:00Z" },
	});
	await collectIssues(bounded.ctx);
	const state = bounded.emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, legacy);

	// The next run has no scope since, so the legacy cursor is ignored: full read.
	issuesQueries.length = 0;
	const full = capture("issues", { issues: legacy });
	await collectIssues(full.ctx);
	assert.doesNotMatch(issuesQueries[0] ?? "", /since=/);
	const next = full.emitted.find((e) => e.type === "STATE");
	assert.equal(
		(next && "cursor" in next ? (next.cursor as { full_read_v?: number }) : {})
			.full_read_v,
		1,
	);
});

test("scope since older than the marker's cursor covers the gap and may advance it", async (t) => {
	installSearch(t, [], "pr");
	const { ctx, emitted } = capture("pull_requests", {
		pull_requests: { last_updated_at: "2026-07-02T00:00:00Z", full_read_v: 1 },
	});
	ctx.requested.set("pull_requests", {
		name: "pull_requests",
		time_range: { since: "2026-06-01T00:00:00Z" },
	});
	await collectPullRequests(ctx);
	const state = emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, {
		last_updated_at: "2026-07-02T00:00:00Z",
		full_read_v: 1,
	});
});

test("scope since newer than the stored cursor leaves the cursor alone (pull requests)", async (t) => {
	const dataset = [
		{ id: 1, created: "2026-05-01T00:00:00Z", updated: "2026-07-15T00:00:00Z" },
		{ id: 2, created: "2026-05-02T00:00:00Z", updated: "2026-08-15T00:00:00Z" },
	];
	installSearch(t, dataset, "pr");
	const stored = { last_updated_at: "2026-07-01T00:00:00Z", full_read_v: 1 };
	const bounded = capture("pull_requests", { pull_requests: stored });
	bounded.ctx.requested.set("pull_requests", {
		name: "pull_requests",
		time_range: { since: "2026-08-01T00:00:00Z" },
	});
	await collectPullRequests(bounded.ctx);
	assert.deepEqual(
		bounded.records.map((r) => r.id),
		["2"],
	);
	const state = bounded.emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, stored);

	const next = capture("pull_requests", { pull_requests: stored });
	await collectPullRequests(next.ctx);
	assert.ok(
		next.records.some((r) => r.id === "1"),
		"the 07-15 PR is read",
	);
});

test("scope since newer than the stored cursor leaves the cursor alone (issues)", async (t) => {
	const rows = [
		{ id: 1, created: "2026-05-01T00:00:00Z", updated: "2026-07-15T00:00:00Z" },
		{ id: 2, created: "2026-05-02T00:00:00Z", updated: "2026-08-15T00:00:00Z" },
	];
	const handler = (url: URL): Response | null => {
		if (url.pathname !== "/issues") return null;
		const since = url.searchParams.get("since");
		return json(
			rows
				.filter((r) => !since || Date.parse(r.updated) > Date.parse(since))
				.map((r) => item(r, "issue")),
		);
	};
	installSearch(t, [], "issue", handler);
	const stored = { last_updated_at: "2026-07-01T00:00:00Z", full_read_v: 1 };
	const bounded = capture("issues", { issues: stored });
	bounded.ctx.requested.set("issues", {
		name: "issues",
		time_range: { since: "2026-08-01T00:00:00Z" },
	});
	await collectIssues(bounded.ctx);
	assert.deepEqual(
		bounded.records.map((r) => r.id),
		["2"],
	);
	const state = bounded.emitted.find((e) => e.type === "STATE");
	assert.deepEqual(state && "cursor" in state ? state.cursor : null, stored);

	const next = capture("issues", { issues: stored });
	await collectIssues(next.ctx);
	assert.ok(
		next.records.some((r) => r.id === "1"),
		"the 07-15 issue is read",
	);
});

function collectContext(
	streams: string[],
	messages: Array<Record<string, unknown>>,
	records: string[],
): Parameters<typeof collectGithub>[0] {
	const scopes = streams.map((name) => ({ name }));
	return {
		credentials: { GITHUB_TOKEN: "fixture-only" },
		state: {},
		requested: new Map(scopes.map((scope) => [scope.name, scope])),
		emit: async (message: Record<string, unknown>) => {
			messages.push(message);
		},
		emitRecord: async (stream: string, row: Record<string, unknown>) => {
			records.push(`${stream}:${String(row.id)}`);
		},
		progress: async () => {},
	} as unknown as Parameters<typeof collectGithub>[0];
}

test("search incomplete_results fails only its own stream, retryably, and later streams still collect", async (t) => {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname === "/user") {
			return json({ id: 42, login: "octocat", created_at: ACCOUNT_CREATED });
		}
		if (url.pathname === "/gists") {
			return json([{ id: "g1", updated_at: "2026-05-01T00:00:00Z" }]);
		}
		return json({ total_count: 0, items: [], incomplete_results: true });
	});
	const messages: Array<Record<string, unknown>> = [];
	const records: string[] = [];
	await collectGithub(
		collectContext(["pull_requests", "gists"], messages, records),
		createGithubHttpGovernor({
			retrySleep: async () => {},
			sleep: async () => {},
		}),
	);
	assert.deepEqual(records, ["gists:g1"]);
	assert.equal(
		messages.some((m) => m.type === "STATE" && m.stream === "pull_requests"),
		false,
	);
	assert.ok(
		messages.some(
			(m) =>
				m.type === "SKIP_RESULT" &&
				m.stream === "pull_requests" &&
				(m.recovery_hint as { retryable?: boolean }).retryable === true,
		),
	);
});

test("a page that is over the cap and incomplete splits instead of failing", async (t) => {
	const rows = minuteRows("2026-03-10T00:00:00Z", 5, 1);
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname === "/user") {
			return json({
				id: 42,
				login: "octocat",
				created_at: "2026-01-01T00:00:00Z",
			});
		}
		if (/^\/repos\/.+\/pulls\/\d+$/.test(url.pathname)) {
			return json({ merged_at: null, commits: 1 });
		}
		const q = url.searchParams.get("q") ?? "";
		// Only the whole-year window is over the cap and timed out.
		if (q.includes("created:2026-01-01..2026-12-31")) {
			return json({
				total_count: 1200,
				items: rows.map((r) => item(r, "pr")),
				incomplete_results: true,
			});
		}
		const [lo, hi] = boundsMs(/created:(\S+)/.exec(q)?.[1] ?? "");
		const inside = rows.filter((r) => {
			const at = Date.parse(r.created);
			return at >= lo && at <= hi;
		});
		return json({
			total_count: inside.length,
			items: inside.map((r) => item(r, "pr")),
		});
	});
	const { ctx, records } = capture("pull_requests");
	await collectPullRequests(ctx);
	assert.equal(records.length, 5);
});

test("search requests are spaced; other requests are not", async (t) => {
	__setSearchMinIntervalMs(60);
	t.after(() => __setSearchMinIntervalMs(0));
	const times: Array<[string, number]> = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		times.push([url.pathname, Date.now()]);
		if (url.pathname === "/user") {
			return json({
				id: 42,
				login: "octocat",
				created_at: "2025-01-01T00:00:00Z",
			});
		}
		return json({ total_count: 0, items: [] });
	});
	const { ctx } = capture("pull_requests");
	await collectPullRequests(ctx);
	const searches = times.filter(([p]) => p === "/search/issues");
	assert.ok(searches.length >= 2, "two year windows");
	const [a, b] = [searches[0]?.[1] ?? 0, searches[1]?.[1] ?? 0];
	assert.ok(b - a >= 55, `searches ${String(b - a)}ms apart`);
});
