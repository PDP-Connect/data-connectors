// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// GitHub's search shows at most 1,000 results. A fuller window of dates is
// halved, and a read that a rate limit ends goes on from its place.

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import {
	collectGithub,
	collectPullRequests,
	createGithubHttpGovernor,
	halvePrWindow,
	type StreamCtx,
} from "./index.ts";

type Message = Parameters<StreamCtx["emit"]>[0];
interface Pull {
	created_at: string;
	id: number;
	updated_at: string;
}

const YEAR = new Date().getUTCFullYear();
const LAST = YEAR - 1;
const YEARS = [YEAR, LAST].map(
	(year) => `created:${year}-01-01..${year}-12-31`,
);
const pull = (id: number, created: string, updated = created): Pull => ({
	id,
	created_at: created,
	updated_at: updated,
});
/** Noon of a day of last year, counted from January 1. */
const noon = (day: number): string =>
	`${new Date(Date.UTC(LAST, 0, 1 + day, 12)).toISOString().slice(0, 19)}Z`;

/** One sync. After `limit` answers GitHub refuses with its rate limit. */
async function sync(
	t: TestContext,
	pulls: readonly Pull[],
	state: Record<string, unknown> = {},
	limit = Number.POSITIVE_INFINITY,
	withGists = false,
) {
	const failedLists: string[] = [];
	const windows: string[] = [];
	const sent: string[] = [];
	const said: string[] = [];
	const messages: Message[] = [];
	let answers = 0;
	const mocked = t.mock.method(
		globalThis,
		"fetch",
		async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			assert.equal(url.hostname, "api.github.com");
			answers += 1;
			if (answers > limit) {
				return new Response("secondary rate limit", {
					status: 403,
					headers: { "retry-after": "1" },
				});
			}
			if (url.pathname === "/user") {
				return Response.json({
					id: 42,
					login: "octocat",
					created_at: `${LAST}-01-01T00:00:00Z`,
				});
			}
			if (url.pathname !== "/search/issues") {
				return Response.json({ commits: 1 });
			}
			const window = /created:(\S+)\.\.(\S+)/.exec(
				url.searchParams.get("q") ?? "",
			);
			assert.ok(window?.[1] && window[2], "a full read asks by dates");
			const [asked, from, to] = window as unknown as [string, string, string];
			const page = Number(url.searchParams.get("page") ?? 1);
			if (page === 1) windows.push(asked);
			const found = pulls
				.filter(({ created_at }) => {
					const day = created_at.slice(0, 10);
					return day >= from && day <= to;
				})
				.sort(
					(a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id,
				);
			const next = new URL(url);
			next.searchParams.set("page", String(page + 1));
			return Response.json(
				{
					total_count: found.length,
					items: found
						.slice(0, 1000)
						.slice((page - 1) * 100, page * 100)
						.map((row) => ({
							...row,
							number: row.id,
							title: "Fictional",
							repository_url: "https://api.github.com/repos/fixture/repo",
						})),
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
	const observe = watchConnectorRun();
	try {
		const run: StreamCtx = {
			emit: async (message) => {
				observe(message);
				messages.push(message);
			},
			emitRecord: async (_stream, data) => {
				sent.push(String(data.id));
			},
			httpGovernor: createGithubHttpGovernor({
				now: () => time,
				sleep: pass,
				retrySleep: pass,
			}),
			progress: async (message) => {
				said.push(message);
			},
			requested: new Map(
				["pull_requests", ...(withGists ? ["gists"] : [])].map((name) => [
					name,
					{ name },
				]),
			),
			state,
			token: "fixture",
		};
		if (withGists) {
			await collectGithub(
				{
					...run,
					collectionMode: "incremental",
					credentials: { GITHUB_TOKEN: "fixture" },
					reportStreamFailure: async (stream: string) => {
						failedLists.push(stream);
					},
				} as unknown as Parameters<typeof collectGithub>[0],
				run.httpGovernor,
			);
		} else {
			await collectPullRequests(run);
		}
	} finally {
		mocked.mock.restore();
	}
	const saved = messages.findLast((message) => message.type === "STATE");
	const position = (saved as { cursor?: unknown } | undefined)?.cursor as
		| { last_updated_at?: string; search_resume?: unknown }
		| undefined;
	return {
		coverage: messages.flatMap((message) =>
			message.type === "DETAIL_COVERAGE"
				? [[message.considered, message.covered]]
				: [],
		),
		failedLists,
		position,
		said,
		sent,
		skips: messages.flatMap((message) =>
			message.type === "SKIP_RESULT" ? [message.reason] : [],
		),
		state: JSON.parse(JSON.stringify({ pull_requests: position })),
		windows,
	};
}

const everyId = (pulls: readonly Pull[]): string[] =>
	pulls.map(({ id }) => String(id)).sort();

test("a year is halved into single days without a gap or an overlap", () => {
	let windows = [{ from: "2024-01-01", to: "2024-12-31" }];
	for (let i = 0; i < 9; i += 1) {
		windows = windows.flatMap((window) =>
			window.from < window.to ? halvePrWindow(window) : [window],
		);
	}
	assert.equal(windows.length, 366);
	assert.equal(new Set(windows.map(({ from }) => from)).size, 366);
	assert.ok(windows.every(({ from, to }) => from === to));
});

test("1,500 pull requests of one year all arrive once", async (t) => {
	const pulls = Array.from({ length: 1500 }, (_, i) =>
		pull(i + 1, noon(i % 300)),
	);
	const all = await sync(t, pulls);
	assert.deepEqual(all.sent.sort(), everyId(pulls));
	assert.deepEqual(all.skips, []);
	assert.deepEqual(all.coverage, [[1500, 1500]]);
	assert.equal(all.position?.last_updated_at, noon(299));
});

test("of 1,001 on one day, 1,000 are kept and one is counted as missing", async (t) => {
	const pulls = Array.from({ length: 1001 }, (_, i) => pull(i + 1, noon(100)));
	const all = await sync(t, pulls);
	assert.equal(new Set(all.sent).size, 1000);
	assert.equal(all.sent.length, 1000);
	assert.deepEqual(all.coverage, [[1001, 1000]]);
	assert.ok(all.said.some((line) => line.includes("so 1 of yours")));
	assert.deepEqual(all.skips, [], "the position is saved");
	assert.ok(all.position?.last_updated_at);
});

test("after a rate limit the next syncs go on from the place", async (t) => {
	const pulls = Array.from({ length: 1500 }, (_, i) =>
		pull(i + 1, noon(i % 300)),
	);
	const sent: string[] = [];
	let state: Record<string, unknown> = {};
	let syncs = 0;
	for (;;) {
		syncs += 1;
		assert.ok(syncs < 10, "it gets to the end");
		const part = await sync(t, pulls, state, 400);
		sent.push(...part.sent);
		state = part.state;
		if (!part.position?.search_resume) break;
		assert.deepEqual(part.skips, ["github_history_deferred"]);
		assert.deepEqual(part.coverage, []);
	}
	assert.ok(syncs > 2);
	assert.deepEqual(sent.sort(), everyId(pulls), "each arrives once");
	const { pull_requests: done } = state as {
		pull_requests: { last_updated_at: string };
	};
	assert.equal(done.last_updated_at, noon(299));
});

test("a later list that meets the same rate limit does not cost the place", async (t) => {
	const pulls = Array.from({ length: 1500 }, (_, i) =>
		pull(i + 1, noon(i % 300)),
	);
	const part = await sync(t, pulls, {}, 400, true);
	assert.ok(part.position?.search_resume);
	assert.deepEqual(part.failedLists, ["gists"]);
	assert.deepEqual(part.skips, ["github_history_deferred"]);
});

test("a rate limit in another list without a saved place ends the run as before", async (t) => {
	await assert.rejects(sync(t, [], {}, 3, true), /rate limit/);
});

test("a pull request that changes between two parts is read after them", async (t) => {
	const pulls = Array.from({ length: 1500 }, (_, i) =>
		pull(i + 1, noon(i % 300)),
	);
	const first = await sync(t, pulls, {}, 400);
	const began = new Date().toISOString();
	const late = "2999-01-01T00:00:00Z";
	const changed = pulls.map((row) =>
		first.sent[0] === String(row.id) ? { ...row, updated_at: late } : row,
	);
	const rest = await sync(
		t,
		[...changed, pull(9000, noon(0), late)],
		first.state,
	);
	const saved = rest.position?.last_updated_at ?? "";
	assert.ok(saved <= began, "the next sync asks from the start of the read");
});

test("a rate limit before anything was read ends the run as before", async (t) => {
	await assert.rejects(sync(t, [pull(1, noon(1))], {}, 1), /rate limit/);
});

test("pull requests at both sides of a border arrive once", async (t) => {
	const [newer, older] = halvePrWindow({
		from: `${LAST}-01-01`,
		to: `${LAST}-12-31`,
	});
	const border = [
		pull(5001, `${older.to}T23:59:59Z`),
		pull(5002, `${newer.from}T00:00:00Z`),
	];
	const pulls = [
		...border,
		...Array.from({ length: 1200 }, (_, i) => pull(i + 1, noon(i % 300))),
	];
	const all = await sync(t, pulls);
	assert.deepEqual(all.sent.sort(), everyId(pulls));
});

test("up to 1,000 of a year make the same requests as before", async (t) => {
	const pulls = Array.from({ length: 1000 }, (_, i) =>
		pull(i + 1, noon(i % 300)),
	);
	const all = await sync(t, pulls);
	assert.deepEqual(all.windows, YEARS);
	assert.equal(all.sent.length, 1000);
});
