// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A first import with a long history, stopped in the middle four ways: the
// connector's own per-run page limit, the program being killed, the network
// failing for the rest of the sync, and GitHub answering "too many requests"
// for the rest of the sync. After each stop the next syncs start from the
// last position that was really handed over, until nothing is left. What the
// person holds at the end, by record id, must be what GitHub holds.
//
// The account: 300 repositories, 240 issues in the person's projects and 40
// more opened in other people's, 240 pull requests over twelve years, and
// 240 stars. Pages hold 25 here, and a sync may read 3 list pages, so the
// history needs at least four syncs at the connector's own limit. In
// production a page holds 100 and the limit is 200 pages; a pull-request
// search window holds at most 1,000 results (10 pages), so the limit is
// reached across windows, as it is here.

import assert from "node:assert/strict";
import { mock, type TestContext, test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { savedByServer } from "./__fixtures__/server-saves.ts";
import {
	__setMaxGithubListPages,
	collectGithub,
	createGithubHttpGovernor,
} from "./index.ts";

// The made-up history ends in 2026, and the connector asks year by year up to
// today. Without a fixed day these tests fail from each new year on.
mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 15, 12) });

const YEAR = new Date().getUTCFullYear();
const PAGE = 25;
const STREAMS = ["repositories", "starred", "issues", "pull_requests"];
const EXPECTED: Record<string, number> = {
	repositories: 300,
	starred: 240,
	issues: 280,
	pull_requests: 240,
};
const EXPECTED_TOTAL = Object.values(EXPECTED).reduce((a, b) => a + b, 0);

const at = (base: number, days: number): string =>
	new Date(base + days * 86_400_000).toISOString().replace(".000Z", "Z");

interface Row {
	[key: string]: unknown;
	created_at: string;
	id: number;
	updated_at: string;
}

const repositories: Row[] = Array.from({ length: 300 }, (_, i) => ({
	id: 1001 + i,
	name: `repo-${String(1001 + i)}`,
	full_name: `fixture/repo-${String(1001 + i)}`,
	created_at: at(Date.UTC(2020, 0, 1), i),
	pushed_at: at(Date.UTC(2022, 0, 1), 300 - i),
	updated_at: at(Date.UTC(2022, 0, 1), 300 - i),
}));

const starred = Array.from({ length: 240 }, (_, i) => ({
	starred_at: at(Date.UTC(2023, 0, 1), 240 - i),
	repo: {
		id: 5001 + i,
		full_name: `other/star-${String(5001 + i)}`,
	},
}));

const issueRow = (id: number, updated: string, association: string): Row => ({
	id,
	number: id,
	title: `issue ${String(id)}`,
	state: "open",
	created_at: at(Date.parse(updated), -1),
	updated_at: updated,
	repository_url: "https://api.github.com/repos/fixture/repo",
	author_association: association,
});

const issues: Row[] = Array.from({ length: 240 }, (_, i) =>
	issueRow(2001 + i, at(Date.UTC(2021, 0, 1), 240 - i), "OWNER"),
);

/** Opened in other people's projects, so `/issues` does not list them. */
const authored: Row[] = Array.from({ length: 40 }, (_, i) =>
	issueRow(3001 + i, at(Date.UTC(2020, 5, 1), 40 - i), "NONE"),
);

/** Twenty a year for twelve years, so each search window is one page here. */
const pulls: Row[] = Array.from({ length: 240 }, (_, i) => {
	const created = Date.UTC(YEAR - 11 + Math.floor(i / 20), 0, 1 + (i % 20) * 10);
	return {
		id: 4001 + i,
		number: 4001 + i,
		title: `pull ${String(4001 + i)}`,
		state: "open",
		created_at: at(created, 0),
		updated_at: at(created, 2),
		repository_url: "https://api.github.com/repos/fixture/repo",
	};
});

function pageOf(url: URL, rows: unknown[]): Response {
	const page = Number(url.searchParams.get("page") ?? 1);
	const next = new URL(url);
	next.searchParams.set("page", String(page + 1));
	return Response.json(rows.slice((page - 1) * PAGE, page * PAGE), {
		headers:
			page * PAGE < rows.length ? { link: `<${next.href}>; rel="next"` } : {},
	});
}

/** A path on which GitHub's connection breaks, on every request. */
let brokenPath: string | undefined;

function answer(url: URL): Response {
	if (url.pathname === brokenPath) throw new TypeError("fetch failed");
	switch (url.pathname) {
		case "/user":
			return Response.json({
				id: 42,
				login: "octocat",
				created_at: `${String(YEAR - 11)}-01-01T00:00:00Z`,
			});
		case "/user/repos":
			return pageOf(url, repositories);
		case "/user/starred":
			return pageOf(url, starred);
		case "/issues": {
			const since = url.searchParams.get("since") ?? "";
			return pageOf(
				url,
				issues.filter((row) => row.updated_at > since),
			);
		}
		case "/search/issues": {
			const q = url.searchParams.get("q") ?? "";
			const rows = q.startsWith("type:pr") ? pulls : authored;
			const created = / created:(\S+)\.\.(\S+)/.exec(q);
			const updated = / updated:>=(\S+)/.exec(q);
			const found = rows
				.filter(
					(row) =>
						(!created ||
							(row.created_at.slice(0, 10) >= (created[1] ?? "") &&
								row.created_at.slice(0, 10) <= (created[2] ?? ""))) &&
						(!updated || row.updated_at >= (updated[1] ?? "")),
				)
				.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
			const page = Number(url.searchParams.get("page") ?? 1);
			const next = new URL(url);
			next.searchParams.set("page", String(page + 1));
			return Response.json(
				{
					total_count: found.length,
					items: found.slice((page - 1) * PAGE, page * PAGE),
				},
				{
					headers:
						page * PAGE < found.length
							? { link: `<${next.href}>; rel="next"` }
							: {},
				},
			);
		}
		default:
			// A pull request's details.
			return Response.json({
				commits: 1,
				additions: 2,
				deletions: 0,
				changed_files: 1,
				base: { ref: "main", repo: { id: 1 } },
				head: { ref: "change" },
				requested_reviewers: [],
			});
	}
}

type Stop =
	| { kind: "kill"; afterRecords: number }
	| { kind: "network" | "rate"; afterFetches: number };

interface Synced {
	emitted: number;
	fetches: number;
	messages: EmittedMessage[];
	progress: string[];
	state: CollectContext["state"];
	threw: boolean;
}

async function sync(
	t: TestContext,
	state: CollectContext["state"],
	stored: Map<string, Record<string, unknown>>,
	stop?: Stop,
	streams: readonly string[] = STREAMS,
): Promise<Synced> {
	let successes = 0;
	let fetches = 0;
	let emitted = 0;
	const mocked = t.mock.method(
		globalThis,
		"fetch",
		(input: string | URL | Request) => {
			fetches += 1;
			if (
				stop &&
				stop.kind !== "kill" &&
				successes >= stop.afterFetches
			) {
				return stop.kind === "network"
					? Promise.reject(new TypeError("fetch failed"))
					: Promise.resolve(
							new Response("too many requests", {
								status: 429,
								headers: { "retry-after": "0" },
							}),
						);
			}
			successes += 1;
			return Promise.resolve(answer(new URL(String(input))));
		},
	);
	let time = 0;
	const advance = (ms: number): void => {
		time += ms;
	};
	const observe = watchConnectorRun();
	const messages: EmittedMessage[] = [];
	const progress: string[] = [];
	const context: Partial<CollectContext> = {
		collectionMode: "incremental",
		credentials: { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-only" },
		emit: (message) => {
			observe(message);
			messages.push(message);
			return Promise.resolve();
		},
		emitRecord: (stream, record) => {
			if (stop?.kind === "kill" && emitted >= stop.afterRecords) {
				// Killed without a chance to say goodbye: this record and
				// everything after it was never handed over.
				return Promise.reject(new Error("killed"));
			}
			emitted += 1;
			stored.set(`${stream}:${String(record.id)}`, record);
			return Promise.resolve();
		},
		progress: (message) => {
			progress.push(message);
			return Promise.resolve();
		},
		requested: new Map(
			streams.map((name): [string, StreamScope] => [name, { name }]),
		),
		state,
	};
	let threw = false;
	try {
		await collectGithub(
			context as CollectContext,
			createGithubHttpGovernor({
				now: () => time,
				sleep: advance,
				retrySleep: advance,
			}),
		);
	} catch {
		threw = true;
	} finally {
		mocked.mock.restore();
	}
	return {
		emitted,
		fetches,
		messages,
		progress,
		// Only the positions really handed over before the stop are saved.
		state: JSON.parse(
			JSON.stringify(savedByServer(state, messages)),
		) as CollectContext["state"],
		threw,
	};
}

interface Imported {
	duplicates: number;
	fetches: number;
	first: Synced;
	last: Synced;
	stored: Map<string, Record<string, unknown>>;
	syncs: number;
}

async function firstImport(
	t: TestContext,
	stop?: Stop,
): Promise<Imported> {
	__setMaxGithubListPages(3);
	t.after(() => __setMaxGithubListPages(200));
	const stored = new Map<string, Record<string, unknown>>();
	const first = await sync(t, {}, stored, stop);
	const goOn = async (
		last: Synced,
		syncs: number,
		emitted: number,
		fetches: number,
	): Promise<Imported> => {
		const done =
			stored.size === EXPECTED_TOTAL &&
			!JSON.stringify(last.state).includes("_resume");
		if (done || syncs >= 12) {
			return {
				duplicates: emitted - stored.size,
				fetches,
				first,
				last,
				stored,
				syncs,
			};
		}
		const next = await sync(t, last.state, stored);
		return goOn(
			next,
			syncs + 1,
			emitted + next.emitted,
			fetches + next.fetches,
		);
	};
	return goOn(first, 1, first.emitted, first.fetches);
}

function assertWhole(imported: Imported, mostSyncs = 6): void {
	for (const [stream, count] of Object.entries(EXPECTED)) {
		const held = [...imported.stored.keys()].filter((key) =>
			key.startsWith(`${stream}:`),
		);
		assert.equal(held.length, count, `${stream}: nothing missing`);
	}
	assert.equal(imported.stored.size, EXPECTED_TOTAL);
	// By id, and not an old copy: the newest of each kind is as GitHub has it.
	assert.equal(
		imported.stored.get("repositories:1001")?.name,
		"repo-1001",
	);
	assert.equal(imported.stored.get("issues:3001")?.title, "issue 3001");
	assert.equal(imported.stored.get("pull_requests:4240")?.title, "pull 4240");
	assert.ok(imported.syncs >= 4, "the history needs at least four syncs");
	assert.ok(
		imported.syncs <= mostSyncs,
		`finished by itself in ${imported.syncs}`,
	);
}

const saidMoreToCome = (synced: Synced): boolean =>
	synced.messages.some(
		(message) =>
			message.type === "SKIP_RESULT" &&
			message.message.includes("remains to be read on a later sync"),
	);

test("first import stopped by its own limit finishes by itself", async (t) => {
	const imported = await firstImport(t);
	assert.equal(imported.first.threw, false);
	assert.ok(saidMoreToCome(imported.first), "the person reads more to come");
	assertWhole(imported);
	// The saved page of each list is read again to prove where it resumes;
	// nothing else is. Pull requests already sent are not sent again.
	assert.ok(imported.duplicates <= 200, `${imported.duplicates} read again`);
});

test("first import killed in the middle finishes by itself", async (t) => {
	const imported = await firstImport(t, { kind: "kill", afterRecords: 90 });
	assert.equal(imported.first.threw, true);
	// What was handed over before the kill includes the repositories'
	// saved place, so that list goes on; the starred list starts again.
	assert.ok(saidMoreToCome(imported.first));
	// Everything is here after five syncs. The list of repositories is then
	// read once more from its start, three pages a sync, before it counts as done.
	assertWhole(imported, 8);
	assert.ok(imported.duplicates <= 300, `${imported.duplicates} read again`);
});

test("first import whose network fails finishes by itself", async (t) => {
	const imported = await firstImport(t, {
		kind: "network",
		afterFetches: 2,
	});
	assert.equal(imported.first.threw, true);
	assert.equal(
		imported.first.messages.some(
			(message) =>
				message.type === "STATE" && message.stream === "repositories",
		),
		false,
		"no place was handed over for the list that was being read",
	);
	assertWhole(imported);
	assert.ok(imported.duplicates <= 250, `${imported.duplicates} read again`);
});

test("first import told too many requests finishes by itself", async (t) => {
	const imported = await firstImport(t, { kind: "rate", afterFetches: 2 });
	assert.equal(imported.first.threw, true);
	assert.ok(
		imported.first.progress.some((line) =>
			line.startsWith("Rate limited by GitHub"),
		),
		"the person reads that GitHub asked for a pause",
	);
	assertWhole(imported);
	assert.ok(imported.duplicates <= 250, `${imported.duplicates} read again`);
});

test("a list of changes that is longer than one sync may read still asks to be tried again", async (t) => {
	__setMaxGithubListPages(3);
	t.after(() => __setMaxGithubListPages(200));
	const complete = (await firstImport(t)).last.state;
	__setMaxGithubListPages(1);
	const before = pulls.map((row) => row.updated_at);
	pulls.forEach((row, i) => {
		row.updated_at = at(Date.UTC(YEAR + 1, 0, 1), i);
	});
	t.after(() => {
		pulls.forEach((row, i) => {
			row.updated_at = before[i] ?? row.updated_at;
		});
	});
	const next = await sync(t, complete, new Map(), undefined, [
		"pull_requests",
	]);
	assert.equal(next.threw, true);
	const said = next.messages.filter(
		(m) => m.type === "SKIP_RESULT" && m.stream === "pull_requests",
	);
	assert.equal(said.length, 1);
	assert.match(JSON.stringify(said[0]), /github_pagination_cap_exceeded.*"retryable":true/);
	assert.deepEqual(next.state.pull_requests, complete.pull_requests, "the position stays");
});

for (const list of ["pull_requests", "starred"] as const) {
	test(`a later list that fails does not cost the saved place in ${list}`, async (t) => {
		__setMaxGithubListPages(3);
		brokenPath = "/gists";
		t.after(() => {
			__setMaxGithubListPages(200);
			brokenPath = undefined;
		});
		const run = await sync(t, {}, new Map(), undefined, [list, "gists"]);
		assert.equal(run.threw, false, "a failed sync would lose the place");
		assert.match(JSON.stringify(run.state[list]), /_resume/);
		const skips = run.messages.filter(
			(m) => m.type === "SKIP_RESULT" && m.stream === "gists",
		);
		assert.equal(skips.length, 1);
		assert.match(JSON.stringify(skips), /"retryable":true/);
	});
}

test("a list that fails with no place to keep still fails the sync", async (t) => {
	brokenPath = "/gists";
	t.after(() => {
		brokenPath = undefined;
	});
	const run = await sync(t, {}, new Map(), undefined, ["gists"]);
	assert.equal(run.threw, true);
});

test("a sync stops for time only where the app keeps the place", async (t) => {
	const run = async (host: Partial<CollectContext>): Promise<string[]> => {
		const mocked = t.mock.method(
			globalThis,
			"fetch",
			async (input: string | URL | Request) => answer(new URL(String(input))),
		);
		const reasons: string[] = [];
		await collectGithub(
			{
				...host,
				collectionMode: "incremental",
				credentials: { GITHUB_PERSONAL_ACCESS_TOKEN: "fixture-only" },
				emit: async (message: EmittedMessage) => {
					if (message.type === "SKIP_RESULT") reasons.push(message.reason);
				},
				emitRecord: async () => {},
				progress: async () => {},
				requested: new Map([["pull_requests", { name: "pull_requests" }]]),
				state: {},
			} as unknown as CollectContext,
			createGithubHttpGovernor({ now: () => 0, sleep() {}, retrySleep() {} }),
			{ shouldStop: () => true },
		);
		mocked.mock.restore();
		return reasons;
	};
	assert.deepEqual(await run({ dropsPlaceBesideNotice: false }), [
		"github_history_deferred",
	]);
	assert.deepEqual(await run({ dropsPlaceBesideNotice: true }), []);
	assert.deepEqual(await run({}), [], "an app that does not say");
});
