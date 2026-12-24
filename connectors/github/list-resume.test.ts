// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Resume-and-pin tests for the GitHub list streams. They live apart from
// index.test.ts because that file imports a server tree this repository does
// not contain, so nothing in it can run here.

import assert from "node:assert/strict";
import { after, before, type TestContext, test } from "node:test";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	__setMaxGithubListPages,
	collectPinnedRepositories,
	collectRepositories,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

const ORIGINAL_SET_TIMEOUT = globalThis.setTimeout;
before(() => {
	// Pacing waits resolve at once so the suite pays no wall-clock.
	globalThis.setTimeout = new Proxy(ORIGINAL_SET_TIMEOUT, {
		apply: (_target, _thisArg, callArgs: unknown[]) => {
			const [handler, , ...args] = callArgs as [
				TimerHandler,
				number?,
				...unknown[],
			];
			if (typeof handler === "function") {
				queueMicrotask(() => (handler as (...a: unknown[]) => void)(...args));
			}
			const handle = ORIGINAL_SET_TIMEOUT(() => undefined, 0);
			clearTimeout(handle);
			return handle;
		},
	});
});

after(() => {
	globalThis.setTimeout = ORIGINAL_SET_TIMEOUT;
});

type GithubFetch = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

function mockFetch(t: TestContext, implementation: GithubFetch): void {
	t.mock.method(globalThis, "fetch", implementation);
}

interface CapturedSkip {
	continuation?: unknown;
	reason: string;
}

interface CapturedCoverage {
	covered: number | undefined;
}

function makeCtx(
	requestedStreams: readonly string[],
	state: Record<string, unknown> = {},
): {
	ctx: StreamCtx;
	coverages: CapturedCoverage[];
	records: Array<{ stream: string; data: Record<string, unknown> }>;
	skips: CapturedSkip[];
	states: Array<{ stream: string; cursor: unknown }>;
} {
	const records: Array<{ stream: string; data: Record<string, unknown> }> = [];
	const states: Array<{ stream: string; cursor: unknown }> = [];
	const skips: CapturedSkip[] = [];
	const coverages: CapturedCoverage[] = [];
	const requested = new Map<string, StreamScope>(
		requestedStreams.map((name) => [name, { name }]),
	);
	return {
		ctx: {
			emit: (msg) => {
				if (msg.type === "SKIP_RESULT") {
					skips.push({
						reason: msg.reason,
						...(msg.continuation ? { continuation: msg.continuation } : {}),
					});
				} else if (msg.type === "DETAIL_COVERAGE") {
					coverages.push({ covered: msg.covered });
				} else {
					states.push({ stream: msg.stream, cursor: msg.cursor });
				}
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				records.push({ stream, data });
				return Promise.resolve();
			},
			httpGovernor: createGithubHttpGovernor({}),
			progress: () => Promise.resolve(),
			requested,
			state,
			token: "fake-token",
		},
		coverages,
		records,
		skips,
		states,
	};
}

test("pinned repositories read more than ten languages and flag an unproved tail", async (t: TestContext) => {
	const all = Array.from({ length: 11 }, (_, index) => ({
		name: `Language ${index}`,
	}));
	let totalCount = all.length;
	mockFetch(t, async (input, init) => {
		if (!String(input).endsWith("/graphql")) {
			return new Response(JSON.stringify({ id: 42, login: "octocat" }));
		}
		const { query } = JSON.parse(String(init?.body));
		const window = /languages\(first: (\d+)\)/.exec(query)?.[1];
		return new Response(
			JSON.stringify({
				data: {
					user: {
						pinnedItems: {
							nodes: [
								{
									nameWithOwner: "octocat/fixture",
									languages: {
										totalCount,
										nodes: all.slice(0, Number(window)),
										pageInfo: { hasNextPage: totalCount > all.length },
									},
								},
							],
						},
					},
				},
			}),
		);
	});
	const first = makeCtx(["pinned_repositories"]);
	await collectPinnedRepositories(first.ctx);
	assert.deepEqual(
		first.records[0]?.data.languages,
		all.map((entry) => entry.name),
	);
	assert.deepEqual(first.skips, []);
	totalCount += 1;
	const second = makeCtx(["pinned_repositories"]);
	await collectPinnedRepositories(second.ctx);
	assert.equal(second.skips[0]?.reason, "github_pinned_languages_incomplete");
	assert.equal(second.coverages[0]?.covered, 0);
});

test("a capped repo scan rechecks the prefix before advancing its watermark", async (t: TestContext) => {
	__setMaxGithubListPages(1);
	t.after(() => __setMaxGithubListPages(200));
	const root =
		"https://api.github.com/user/repos?per_page=100&sort=pushed&direction=desc";
	const repo = (id: number) => ({
		id,
		name: `fixture-${id}`,
		full_name: `octocat/fixture-${id}`,
		pushed_at: `2026-01-0${id}T00:00:00Z`,
	});
	let inserted = false;
	const pages: number[] = [];
	mockFetch(t, async (input) => {
		const url = new URL(String(input));
		const page = Number(url.searchParams.get("page") ?? 1);
		pages.push(page);
		return new Response(
			JSON.stringify(
				page === 1
					? inserted
						? [repo(4), repo(3)]
						: [repo(3), repo(2)]
					: inserted
						? [repo(2), repo(1)]
						: [repo(1)],
			),
			{ headers: page === 1 ? { link: `<${root}&page=2>; rel="next"` } : {} },
		);
	});
	const first = makeCtx(["repositories"]);
	await collectRepositories(first.ctx);
	assert.deepEqual(
		first.records.map((item) => item.data.id),
		["3", "2"],
	);
	assert.deepEqual(first.skips, [
		{
			reason: "github_history_deferred",
			continuation: {
				boundary: "list items",
				considered: 2,
				covered: 2,
				owner: "runtime",
				remaining: true,
				slice_end: 2,
				slice_start: 0,
			},
		},
	]);
	const cursor = first.states[0]?.cursor as {
		list_resume?: { next: string };
		last_pushed_at: unknown;
	};
	assert.ok(cursor.list_resume?.next.endsWith("page=2"));
	assert.equal(cursor.last_pushed_at, null);
	__setMaxGithubListPages(2);
	inserted = true;
	pages.length = 0;
	const second = makeCtx(["repositories"], { repositories: cursor });
	await collectRepositories(second.ctx);
	assert.deepEqual(pages, [1, 2]);
	assert.deepEqual(
		second.records.map((item) => item.data.id),
		["4", "3", "2", "1"],
	);
	assert.deepEqual(second.skips, []);
	assert.equal(
		Object.hasOwn(second.states[0]?.cursor as object, "list_resume"),
		false,
	);
});

test("repository reconciliation reads an inserted middle row even when saved endpoints overlap", async (t: TestContext) => {
	const base = "/user/repos?per_page=100&sort=pushed&direction=desc";
	const cursor = {
		last_pushed_at: "2026-01-08T00:00:00Z",
		list_resume: {
			head: base,
			scope: "[null,null]",
			page: `${base}&page=3`,
			next: `${base}&page=4`,
			last: "3",
			headIds: ["9", "8"],
		},
	};
	const pages: number[] = [];
	const rows = [[9, 8], [7, 6], [5, 3], [1]];
	mockFetch(t, async (input) => {
		const page = Number(new URL(String(input)).searchParams.get("page") ?? 1);
		pages.push(page);
		const values = (rows[page - 1] ?? []).map((id) => ({
			id,
			name: `fixture-${id}`,
			full_name: `fixture/repo-${id}`,
			pushed_at: `2026-01-0${id}T00:00:00Z`,
		}));
		return new Response(JSON.stringify(values), {
			headers:
				page < rows.length
					? {
							link: `<https://api.github.com${base}&page=${page + 1}>; rel="next"`,
						}
					: {},
		});
	});
	const h = makeCtx(["repositories"], { repositories: cursor });
	await collectRepositories(h.ctx);
	assert.deepEqual(pages, [1, 2, 3, 4]);
	assert.ok(h.records.some((record) => record.data.id === "6"));
	assert.deepEqual(h.skips, []);
	assert.deepEqual(h.states[0]?.cursor, {
		last_pushed_at: "2026-01-09T00:00:00Z",
	});
});

test("a missing old boundary does not prevent a complete new repository scan", async (t: TestContext) => {
	const base = "/user/repos?per_page=100&sort=pushed&direction=desc";
	const cursor = {
		last_pushed_at: null,
		list_resume: {
			head: base,
			scope: "[null,null]",
			page: base,
			next: `${base}&page=2`,
			last: "deleted",
			headIds: ["7", "deleted"],
		},
	};
	mockFetch(t, async (input) => {
		const url = new URL(String(input));
		const row = {
			id: 7,
			name: "known",
			full_name: "fixture/known",
			pushed_at: "2026-01-07T00:00:00Z",
		};
		return url.searchParams.has("page")
			? new Response("[]")
			: new Response(JSON.stringify([row]), {
					headers: {
						link: `<https://api.github.com${base}&page=2>; rel="next"`,
					},
				});
	});
	const h = makeCtx(["repositories"], { repositories: cursor });
	await collectRepositories(h.ctx);
	assert.deepEqual(h.skips, []);
	assert.equal(
		Object.hasOwn(h.states[0]?.cursor as object, "list_resume"),
		false,
	);
	assert.equal(
		(h.states[0]!.cursor as { last_pushed_at: unknown }).last_pushed_at,
		"2026-01-07T00:00:00Z",
	);
});

test("a capped repository sweep advances its window, catches a newly visible middle row, and eventually completes", async (t: TestContext) => {
	__setMaxGithubListPages(2);
	t.after(() => __setMaxGithubListPages(200));
	const base = "/user/repos?per_page=100&sort=pushed&direction=desc";
	let rows = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
	mockFetch(t, async (input) => {
		const page = Number(new URL(String(input)).searchParams.get("page") ?? 1);
		const values = rows.slice((page - 1) * 2, page * 2).map((id) => ({
			id,
			name: `fixture-${id}`,
			full_name: `fixture/repo-${id}`,
			pushed_at: "2026-01-15T00:00:00Z",
		}));
		return new Response(JSON.stringify(values), {
			headers:
				page * 2 < rows.length
					? {
							link: `<https://api.github.com${base}&page=${page + 1}>; rel="next"`,
						}
					: {},
		});
	});
	let cursor: Record<string, unknown> | undefined;
	const emitted = new Set<string>();
	const reasons = new Set<string>();
	let completed = false;
	for (let run = 0; run < 16 && !completed; run += 1) {
		const h = makeCtx(["repositories"], cursor ? { repositories: cursor } : {});
		await collectRepositories(h.ctx);
		for (const record of h.records) emitted.add(String(record.data.id));
		cursor = h.states[0]?.cursor as Record<string, unknown>;
		if (run === 0) {
			// A repository becomes visible in the already-read prefix.
			rows = [10, 99, 9, 8, 7, 6, 5, 4, 3, 2, 1];
		}
		completed = h.skips.length === 0;
		if (!completed) {
			assert.equal(cursor.last_pushed_at, null);
			// More to come only behind a place to go on from; the run that starts
			// over because the count changed says so with a plain skip.
			assert.equal(
				h.skips[0]?.continuation !== undefined,
				Object.hasOwn(cursor, "list_resume"),
			);
			for (const skip of h.skips) reasons.add(skip.reason);
		}
	}
	assert.equal(completed, true);
	assert.deepEqual([...reasons].sort(), [
		"github_history_deferred",
		"github_pagination_cap_exceeded",
	]);
	assert.deepEqual(
		[...emitted].map(Number).sort((a, b) => a - b),
		[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 99],
	);
	assert.equal(Object.hasOwn(cursor as object, "list_resume"), false);
});
