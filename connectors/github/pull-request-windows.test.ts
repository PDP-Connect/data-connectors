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

/** What GitHub answers to one page of a search, where it differs from `found`. */
type Answer = (ask: {
	found: Pull[];
	page: number;
	/** 1 for the first read of these dates, 2 for the second. */
	read: number;
}) => { found?: Pull[]; incomplete?: boolean; shown?: Pull[] };

/** One sync. After `limit` answers GitHub refuses with its rate limit. */
async function sync(
	t: TestContext,
	pulls: readonly Pull[],
	state: Record<string, unknown> = {},
	limit = Number.POSITIVE_INFINITY,
	withGists = false,
	answer: Answer = () => ({}),
	detail: (id: string) => Response = () => Response.json({ commits: 1 }),
	budget?: StreamCtx["budget"],
) {
	const details: string[] = [];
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
				const id = url.pathname.split("/").at(-1) ?? "";
				details.push(id);
				return detail(id);
			}
			const q = url.searchParams.get("q") ?? "";
			const changes = /updated:>=(\S+)/.exec(q);
			const window = changes ?? /created:(\S+)\.\.(\S+)/.exec(q);
			assert.ok(window?.[1], "a full read asks by dates");
			const [asked, from, to = "9999"] = window as unknown as [string, string];
			const page = Number(url.searchParams.get("page") ?? 1);
			if (page === 1) windows.push(asked);
			const all = pulls
				.filter(({ created_at, updated_at }) => {
					// GitHub takes a day or an exact time.
					const at = (changes ? updated_at : created_at).slice(0, from.length);
					return at >= from && at <= to;
				})
				.sort(
					(a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id,
				);
			const read = windows.filter((other) => other === asked).length;
			const { found = all, incomplete, shown = found } = answer({
				found: all,
				page,
				read,
			});
			const next = new URL(url);
			next.searchParams.set("page", String(page + 1));
			return Response.json(
				{
					total_count: found.length,
					...(incomplete ? { incomplete_results: true } : {}),
					items: shown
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
						page * 100 < Math.min(1000, shown.length)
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
			...(budget ? { budget } : {}),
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
		details,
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

/** One sync whose time is up after `reads` pull requests. */
const syncFor = (
	t: TestContext,
	pulls: readonly Pull[],
	state: Record<string, unknown>,
	reads: number,
) => {
	let asked = 0;
	return sync(t, pulls, state, undefined, false, undefined, undefined, {
		shouldStop: () => {
			asked += 1;
			return asked > reads;
		},
	});
};

test("when a sync's time is up the next syncs go on from the place", async (t) => {
	const pulls = Array.from({ length: 1500 }, (_, i) =>
		pull(i + 1, noon(i % 300)),
	);
	const sent: string[] = [];
	let state: Record<string, unknown> = {};
	let syncs = 0;
	for (;;) {
		syncs += 1;
		assert.ok(syncs < 10, "it gets to the end");
		const part = await syncFor(t, pulls, state, 400);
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

test("a sync without any time left still gets further", async (t) => {
	const pulls = Array.from({ length: 5 }, (_, i) => pull(i + 1, noon(i)));
	const sent: string[] = [];
	let state: Record<string, unknown> = {};
	let syncs = 0;
	for (;;) {
		syncs += 1;
		// One for this year, which is empty, and one for each pull request.
		assert.ok(syncs <= 6, "each sync gets further");
		const part = await syncFor(t, pulls, state, 0);
		sent.push(...part.sent);
		state = part.state;
		if (!part.position?.search_resume) break;
	}
	assert.deepEqual(sent.sort(), everyId(pulls));
});

test("the read of the changes has no place to save and is not cut short", async (t) => {
	const first = await sync(t, [pull(1, noon(1))]);
	const pulls = Array.from({ length: 5 }, (_, i) => pull(i + 2, noon(i + 2)));
	const part = await syncFor(t, pulls, first.state, 0);
	assert.deepEqual(part.sent.sort(), everyId(pulls));
	assert.deepEqual(part.skips, []);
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

const forty = Array.from({ length: 40 }, (_, i) => pull(i + 1, noon(i)));
const without = (...ids: number[]) => ({ found }: { found: Pull[] }) => ({
	shown: found.filter(({ id }) => !ids.includes(id)),
});

test("a search that shows 38 of 40 pull requests is read once more, and all 40 arrive", async (t) => {
	const run = await sync(t, forty, {}, undefined, false, (ask) =>
		ask.read === 1 ? without(3, 4)(ask) : {},
	);
	const next = await sync(t, forty, run.state);
	assert.deepEqual([...run.sent, ...next.sent.filter((id) => id !== "40")].sort(), everyId(forty));
	assert.deepEqual(run.sent.toSorted(), everyId(forty), "in the same sync");
	assert.equal(run.details.length, 40, "the details are asked for once");
	assert.deepEqual(run.windows, [...YEARS, YEARS[1]]);
	assert.deepEqual(run.coverage, [[40, 40]]);
	assert.deepEqual(run.skips, []);
	assert.equal(run.position?.last_updated_at, noon(39));
});

test("a search that shows 38 of 40 twice is taken as it is", async (t) => {
	const run = await sync(t, forty, {}, undefined, false, without(3, 4));
	assert.equal(run.sent.length, 38);
	assert.deepEqual(run.windows, [...YEARS, YEARS[1]], "one second read");
	assert.deepEqual(run.coverage, [[38, 38]]);
	assert.deepEqual(run.skips, []);
	assert.ok(!run.said.some((line) => /missing|could not/.test(line)));
	assert.equal(run.position?.last_updated_at, noon(39));
	const next = await sync(t, forty, run.state, undefined, false, without(3, 4));
	assert.deepEqual(next.windows, [`updated:>=${noon(39)}`]);
});

test("two short reads that show different pull requests count each one once", async (t) => {
	const run = await sync(t, forty, {}, undefined, false, (ask) =>
		without(ask.read)(ask),
	);
	assert.deepEqual(run.sent.toSorted(), everyId(forty));
	assert.deepEqual(run.coverage, [[40, 40]]);
});

test("a pull request that moves up a page during the read arrives", async (t) => {
	const pulls = Array.from({ length: 250 }, (_, i) => pull(i + 1, noon(i)));
	const gone = pulls.length;
	const run = await sync(t, pulls, {}, undefined, false, ({ found, page, read }) =>
		page > 1 || read > 1 ? { found: found.filter(({ id }) => id !== gone) } : {},
	);
	assert.deepEqual(run.sent.toSorted(), everyId(pulls));
});

test("a list of changes over two pages that shows one too few is read once more", async (t) => {
	const day = noon(39).slice(0, 10);
	const at = (minute: number) =>
		`${new Date(Date.parse(`${day}T00:00:00Z`) + minute * 60_000).toISOString().slice(0, 19)}Z`;
	// 300 changed on this day, 150 of them after the saved time.
	const pulls = Array.from({ length: 300 }, (_, i) => pull(i + 1, at(i + 1)));
	const newer = everyId(pulls.slice(149));
	const state = {
		pull_requests: { last_updated_at: at(150), read_since: null },
	};
	const run = await sync(t, pulls, state, undefined, false, (ask) =>
		ask.read === 1 ? without(200)(ask) : {},
	);
	assert.deepEqual(run.sent.toSorted(), newer);
	assert.equal(run.details.length, newer.length, "no details twice");
	assert.equal(run.windows.length, 2);
	assert.equal(run.position?.last_updated_at, at(300));
	const always = await sync(t, pulls, state, undefined, false, without(200));
	assert.equal(always.windows.length, 2, "one second read, then it goes on");
	assert.equal(always.position?.last_updated_at, at(300));
	const whole = await sync(t, pulls, state);
	assert.equal(whole.windows.length, 1, "a whole list is read once");
	assert.deepEqual(whole.sent.toSorted(), newer);
});

test("one that comes on two pages does not hide one that is left out", async (t) => {
	const pulls = Array.from({ length: 150 }, (_, i) => pull(i + 1, noon(i)));
	const run = await sync(t, pulls, {}, undefined, false, ({ found, read }) => {
		if (read > 1 || found.length === 0) return {};
		const shown = found.filter(({ id }) => id !== 20);
		// The last of page 1 comes again as the first of page 2.
		shown.splice(100, 0, shown[99] as Pull);
		return { shown };
	});
	assert.deepEqual(run.sent.toSorted(), everyId(pulls));
	assert.deepEqual(run.windows, [...YEARS, YEARS[1]]);
	assert.deepEqual(run.coverage, [[150, 150]]);
});

test("a short list of changes is read once more, also when it reaches older ones", async (t) => {
	const day = noon(39).slice(0, 10);
	const pulls = [
		pull(1, `${day}T01:00:00Z`),
		pull(2, `${day}T13:00:00Z`),
		pull(3, `${day}T14:00:00Z`),
	];
	const state = {
		pull_requests: { last_updated_at: `${day}T12:00:00Z`, read_since: null },
	};
	const run = await sync(t, pulls, state, undefined, false, (ask) =>
		ask.read === 1 ? without(2)(ask) : {},
	);
	assert.deepEqual(run.sent.toSorted(), ["2", "3"]);
	assert.equal(run.windows.length, 2);
	assert.equal(run.position?.last_updated_at, `${day}T14:00:00Z`);
	const whole = await sync(t, pulls, state);
	assert.equal(whole.windows.length, 1, "a whole list is read once");
});

test("a second read that gets the details that the first could not is whole", async (t) => {
	let asked = 0;
	const run = await sync(
		t,
		forty,
		{},
		undefined,
		false,
		(ask) => (ask.read === 1 ? without(3)(ask) : {}),
		(id) =>
			id === "7" && asked++ === 0
				? new Response("{}", { status: 422 })
				: Response.json({ commits: 1 }),
	);
	assert.deepEqual(run.sent.toSorted(), everyId(forty));
	assert.deepEqual(run.coverage, [[40, 40]]);
});

test("a short search that GitHub ends early makes the place wait, in either read", async (t) => {
	for (const read of [1, 2]) {
		const run = await sync(t, forty, {}, undefined, false, (ask) => ({
			...without(3)(ask),
			incomplete: ask.read === read && ask.found.length > 0,
		}));
		assert.equal(run.windows.length, 1 + read);
		assert.deepEqual(run.skips, ["pr_search_incomplete_results"]);
		assert.equal(run.position, undefined);
		assert.equal(run.sent.length, 39);
	}
});
