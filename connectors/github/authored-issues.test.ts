// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// `/issues` leaves out what the person opened in other people's projects. Only
// GitHub's search names those, at most 1,000 for one question.

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import {
	collectIssues,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

interface Issue {
	author_association: string;
	created_at: string;
	id: number;
	repository_url: string;
	updated_at: string;
}

const issue = (
	id: number,
	created_at: string,
	repo = "others/project",
	author_association = "NONE",
): Issue => ({
	author_association,
	created_at,
	id,
	repository_url: `https://api.github.com/repos/${repo}`,
	updated_at: created_at,
});

async function sync(
	t: TestContext,
	authored: readonly Issue[],
	state: Record<string, unknown> = {},
	refusal?: () => Response,
	{
		replacesLists = false,
		until,
	}: { replacesLists?: boolean; until?: string } = {},
) {
	const asked: string[] = [];
	const messages: Parameters<StreamCtx["emit"]>[0][] = [];
	const notes: string[] = [];
	const sent: Record<string, unknown>[] = [];
	const mocked = t.mock.method(
		globalThis,
		"fetch",
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			assert.equal(url.hostname, "api.github.com");
			if (url.pathname === "/issues") return Response.json([]);
			if (url.pathname === "/repos/me/mine") {
				asked.push(url.pathname);
				return Response.json({ id: 77 });
			}
			assert.equal(url.pathname, "/search/issues");
			if (refusal) return refusal();
			const q = url.searchParams.get("q") ?? "";
			const window =
				/^type:issue author:@me (created|updated):(\S+)\.\.(\S+)$/.exec(q);
			assert.ok(window, q);
			const [, field, from = "", to = ""] = window;
			const page = Number(url.searchParams.get("page") ?? 1);
			if (page === 1) asked.push(`${field}:${from}..${to}`);
			const found = authored.filter((row) => {
				const timestamp = row[`${field as "created" | "updated"}_at`];
				const first = from.length === 10 ? `${from}T00:00:00Z` : from;
				const last = to.length === 10 ? `${to}T23:59:59Z` : to;
				return (
					Date.parse(timestamp) >= Date.parse(first) &&
					Date.parse(timestamp) <= Date.parse(last)
				);
			});
			const next = new URL(url);
			next.searchParams.set("page", String(page + 1));
			return Response.json(
				{
					items: found.slice(0, 1000).slice((page - 1) * 100, page * 100),
					total_count: found.length,
				},
				{
					headers:
						page * 100 < Math.min(1000, found.length)
							? { link: `<${next.href}>; rel="next"` }
							: {},
				},
			);
		},
	);
	let time = 0;
	const pass = (ms: number): void => {
		time += ms;
	};
	// An app that replaces the list needs the notice, or it drops what it had. It
	// reads everything again anyway, so its place does not have to move.
	const observe = replacesLists ? () => undefined : watchConnectorRun();
	try {
		await collectIssues({
			emit: async (message) => {
				observe(message);
				messages.push(message);
			},
			emitRecord: async (_stream, data) => {
				sent.push(data);
			},
			httpGovernor: createGithubHttpGovernor({
				now: () => time,
				sleep: pass,
				retrySleep: pass,
			}),
			progress: async (note) => {
				notes.push(note);
			},
			replacesLists,
			requested: new Map([
				[
					"issues",
					{ name: "issues", ...(until ? { time_range: { until } } : {}) },
				],
			]),
			state,
			token: "fixture",
		});
	} finally {
		mocked.mock.restore();
	}
	const saved = messages.findLast((message) => message.type === "STATE");
	const coverage = messages.find(
		(message) => message.type === "DETAIL_COVERAGE",
	);
	return {
		asked,
		coverage: [coverage?.considered, coverage?.covered],
		notes,
		sent,
		skips: messages.filter((message) => message.type === "SKIP_RESULT"),
		state: { issues: saved?.cursor } as Record<string, unknown>,
	};
}

test("an issue in another person's project is read, and later its changes", async (t) => {
	const old = issue(1, "2019-03-01T12:00:00Z");
	const first = await sync(t, [old]);
	assert.deepEqual(
		first.sent.map((row) => [row.id, row.repository_full_name]),
		[["1", "others/project"]],
	);
	assert.deepEqual(first.coverage, [1, 1]);
	// The search takes days, so the last day is read again.
	const later = issue(2, "2019-03-02T12:00:00Z");
	const second = await sync(t, [old, later], first.state);
	assert.match(second.asked[0] ?? "", /^updated:2019-03-01/);
	const unchanged = await sync(t, [old, later], second.state);
	assert.deepEqual(
		unchanged.sent.map((row) => row.id),
		["2"],
	);
	const changed = { ...old, updated_at: new Date().toISOString() };
	const third = await sync(t, [changed], second.state);
	assert.deepEqual(
		third.sent.map((row) => row.id),
		["1"],
	);
});

test("a position of an older version is read once for the issues it left out", async (t) => {
	const place = { last_updated_at: "2026-06-01T00:00:00Z", read_since: null };
	const run = await sync(t, [issue(1, "2019-03-01T12:00:00Z")], {
		issues: place,
	});
	assert.equal(run.sent.length, 1);
	assert.match(run.asked[0] ?? "", /^created:2008-01-01/);
});

test("more than 1,000 issues are read by halves of the time, each one once", async (t) => {
	const many = Array.from({ length: 2300 }, (_, i) =>
		issue(i + 1, new Date(Date.UTC(2015, 0, 1 + i)).toISOString()),
	);
	const run = await sync(t, many);
	assert.equal(run.sent.length, 2300);
	assert.equal(new Set(run.sent.map((row) => row.id)).size, 2300);
	assert.ok(run.asked.length < 20, `${String(run.asked.length)} questions`);
});

test("over a thousand issues in one day are all sent once", async (t) => {
	const many = Array.from({ length: 1500 }, (_, n) =>
		issue(n + 1, new Date(Date.UTC(2026, 0, 1, 0, 0, n * 55)).toISOString()),
	);
	const run = await sync(t, many);
	assert.equal(run.sent.length, many.length);
	assert.equal(new Set(run.sent.map((row) => row.id)).size, many.length);
	assert.deepEqual(run.coverage, [1500, 1500]);
	assert.ok(run.asked.some((question) => question.includes("T")));
});

test("a second above the search cap stays incomplete and is asked again", async (t) => {
	const many = Array.from({ length: 1200 }, (_, n) =>
		issue(n + 1, "2026-01-01T12:00:00Z"),
	);
	const run = await sync(t, many);
	assert.equal(run.sent.length, 1000);
	assert.deepEqual(run.coverage, [1200, 1000]);
	assert.match(run.notes.at(-1) ?? "", /may be missing/);
	assert.equal(
		(run.state.issues as Record<string, unknown>).authored_updated_at,
		undefined,
	);
	const next = await sync(t, many, run.state);
	assert.match(next.asked[0] ?? "", /^created:2008-01-01/);
	assert.equal(next.sent.length, 1000);
	assert.deepEqual(next.coverage, [1200, 1000]);
});

test("an issue in the person's own repository keeps that repository's id", async (t) => {
	const run = await sync(t, [
		issue(1, "2020-01-01T00:00:00Z", "me/mine", "OWNER"),
		issue(2, "2020-01-02T00:00:00Z", "me/mine", "OWNER"),
	]);
	assert.deepEqual(
		run.sent.map((row) => row.repository_id),
		["77", "77"],
	);
	assert.equal(run.asked.filter((path) => path === "/repos/me/mine").length, 1);
});

for (const [name, refusal] of [
	["refuses the question", () => new Response("{}", { status: 422 })],
	["is down", () => new Response("", { status: 503 })],
	[
		"asks for a pause",
		() =>
			new Response("secondary rate limit", {
				status: 403,
				headers: { "retry-after": "1" },
			}),
	],
	[
		"stops half way",
		() =>
			Response.json({ incomplete_results: true, items: [], total_count: 3 }),
	],
] as const) {
	test(`a search that ${name} holds back nothing else and is asked again`, async (t) => {
		const run = await sync(t, [], {}, refusal);
		assert.deepEqual(run.skips, []);
		assert.deepEqual(run.coverage, [1, 0]);
		assert.match(run.notes.at(-1) ?? "", /may be missing/);
		const place = run.state.issues as Record<string, unknown>;
		assert.equal(place.authored_updated_at, undefined);
		assert.equal(place.read_since, null);
		const next = await sync(t, [issue(1, "2019-03-01T12:00:00Z")], run.state);
		assert.equal(next.sent.length, 1);
	});

	test(`a search that ${name} is named to an app that would replace the list`, async (t) => {
		const run = await sync(t, [], {}, refusal, { replacesLists: true });
		assert.deepEqual(
			run.skips.map((skip) => [skip.stream, skip.reason]),
			[["issues", "github_history_deferred"]],
		);
	});
}

for (const [name, answers, expected] of [
	["is read once more", [[1], [1, 2]], ["1", "2"]],
	[
		"because one comes twice is read once more",
		[
			[1, 1],
			[1, 2],
		],
		["1", "2"],
	],
] as const) {
	test(`a search that shows fewer issues than it counts ${name}`, async (t) => {
		let asked = 0;
		const run = await sync(t, [], {}, () =>
			Response.json({
				items: (answers[asked++] ?? []).map((id) =>
					issue(id, "2019-03-01T12:00:00Z"),
				),
				total_count: 2,
			}),
		);
		assert.equal(asked, 2);
		assert.deepEqual(
			run.sent.map((row) => row.id),
			expected,
		);
		assert.deepEqual(run.coverage, [expected.length, expected.length]);
		const place = run.state.issues as Record<string, unknown>;
		assert.equal(place.authored_updated_at, "2019-03-01T12:00:00Z");
	});
}

test("an issue opened after the end date is not sent and does not move the place", async (t) => {
	const until = "2020-01-01T00:00:00Z";
	const run = await sync(
		t,
		[issue(1, "2019-03-01T12:00:00Z"), issue(2, "2020-06-01T12:00:00Z")],
		{},
		undefined,
		{ until },
	);
	assert.deepEqual(
		run.sent.map((row) => row.id),
		["1"],
	);
	assert.deepEqual(run.coverage, [1, 1]);
	const place = run.state.issues as Record<string, unknown>;
	assert.equal(place.authored_updated_at, "2019-03-01T12:00:00Z");
});

test("a repeated short search gets one more sync and recovers the missing issue", async (t) => {
	const first = await sync(t, [issue(1, "2019-03-01T12:00:00Z")]);
	const missing = issue(2, "2019-03-02T12:00:00Z");
	const latest = issue(3, "2019-03-03T12:00:00Z");
	const short = await sync(t, [], first.state, () =>
		Response.json({ items: [latest], total_count: 2 }),
	);
	const recovered = await sync(t, [missing, latest], short.state);
	const stored = new Map(
		[...first.sent, ...short.sent, ...recovered.sent].map((row) => [
			row.id,
			row,
		]),
	);
	assert.deepEqual([...stored.keys()].sort(), ["1", "2", "3"]);
	assert.deepEqual(short.coverage, [2, 1]);
	assert.match(short.notes.at(-1) ?? "", /next sync asks again/i);
	assert.equal(
		(short.state.issues as Record<string, unknown>).authored_updated_at,
		"2019-03-01T12:00:00Z",
	);
	assert.ok(
		(short.state.issues as Record<string, unknown>).authored_search_retry,
	);
	assert.equal(
		(recovered.state.issues as Record<string, unknown>).authored_updated_at,
		"2019-03-03T12:00:00Z",
	);
	assert.equal(
		(recovered.state.issues as Record<string, unknown>).authored_search_retry,
		undefined,
	);
	assert.deepEqual(recovered.coverage, [2, 2]);
});

test("a persistently wrong count completes at the second sync even if the count changes", async (t) => {
	const first = await sync(t, [issue(1, "2019-03-01T12:00:00Z")]);
	const latest = issue(3, "2019-03-03T12:00:00Z");
	const short = await sync(t, [], first.state, () =>
		Response.json({ items: [latest], total_count: 2 }),
	);
	const next = await sync(t, [], short.state, () =>
		Response.json({ items: [latest], total_count: 3 }),
	);
	assert.deepEqual(short.coverage, [2, 1]);
	assert.deepEqual(next.coverage, [1, 1]);
	assert.match(next.notes.at(-1) ?? "", /count.*may be wrong/i);
	assert.equal(
		(next.state.issues as Record<string, unknown>).authored_updated_at,
		latest.updated_at,
	);
	const later = await sync(t, [latest], next.state);
	assert.match(later.asked[0] ?? "", /^updated:2019-03-03/);
	assert.deepEqual(later.coverage, [1, 1]);
	assert.equal(
		(later.state.issues as Record<string, unknown>).authored_search_retry,
		undefined,
		"a search that agrees with its count ends the exception",
	);
});

test("a count that stays wrong is said once, not at every second sync", async (t) => {
	const items = [issue(1, "2019-03-01T12:00:00Z")];
	const wrong = () => Response.json({ items, total_count: 2 });
	const said = (run: Awaited<ReturnType<typeof sync>>): boolean =>
		run.notes.some((note) => /may be missing/.test(note));
	const first = await sync(t, [], {}, wrong);
	const second = await sync(t, [], first.state, wrong);
	const third = await sync(t, [], second.state, wrong);
	const fourth = await sync(t, [], third.state, wrong);
	assert.deepEqual(
		[first, second, third, fourth].map(said),
		[true, false, false, false],
	);
	assert.deepEqual(fourth.coverage, [1, 1]);
});

test("a short search in a sync that replaces the list keeps what is stored", async (t) => {
	const listed = issue(1, "2019-03-01T12:00:00Z");
	const missing = issue(2, "2019-03-02T12:00:00Z");
	const short = await sync(
		t,
		[],
		{},
		() => Response.json({ items: [listed], total_count: 2 }),
		{ replacesLists: true },
	);
	// Without the notice, the app would replace the list, and issue 2 would go.
	assert.equal(short.skips.length, 1);
	// It keeps no place beside a notice, so the next sync starts at the older one.
	const next = await sync(t, [listed, missing], {});
	assert.deepEqual(next.sent.map((row) => row.id).sort(), ["1", "2"]);
	assert.deepEqual(next.coverage, [2, 2]);
});
