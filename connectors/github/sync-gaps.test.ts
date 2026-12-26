// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import {
	collectIssues,
	collectPullRequests,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

type Event = Parameters<StreamCtx["emit"]>[0];

function capture(stream: string, state: StreamCtx["state"] = {}) {
	const observe = watchConnectorRun();
	const emitted: Event[] = [];
	const records: Record<string, unknown>[] = [];
	const ctx: StreamCtx = {
		emit: async (event) => {
			observe(event);
			emitted.push(event);
		},
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		httpGovernor: createGithubHttpGovernor({ retrySleep: async () => {} }),
		progress: async () => {},
		requested: new Map([[stream, { name: stream }]]),
		state,
		token: "fixture",
	};
	return { ctx, emitted, records };
}

function stubFetch(t: TestContext, route: (url: URL) => Response) {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		assert.equal(url.hostname, "api.github.com");
		return route(url);
	});
}

function json(data: unknown, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function installPrWindow(
	t: TestContext,
	missingDetail: boolean,
	incomplete?: () => boolean,
) {
	const year = new Date().getUTCFullYear();
	const items = ["owner/a", "owner/b"].map((repo, i) => ({
		id: i + 1,
		number: i + 1,
		title: "Fixture PR",
		created_at: `${year}-06-15T00:00:00Z`,
		updated_at: `${year}-07-01T00:00:00Z`,
		repository_url: `https://api.github.com/repos/${repo}`,
		user: { id: 42, login: "octocat" },
	}));
	const queried: string[] = [];
	const fetchedDetails: string[] = [];
	stubFetch(t, (url) => {
		if (url.pathname === "/user")
			return json({
				id: 42,
				login: "octocat",
				created_at: `${year}-01-01T00:00:00Z`,
			});
		if (url.pathname === "/search/issues") {
			queried.push(url.searchParams.get("q") ?? "");
			return json({
				total_count: incomplete ? items.length : 1023,
				items,
				...(incomplete ? { incomplete_results: incomplete() } : {}),
			});
		}
		if (
			url.pathname === "/repos/owner/a/pulls/1" ||
			url.pathname === "/repos/owner/b/pulls/2"
		) {
			fetchedDetails.push(url.pathname);
			if (missingDetail && url.pathname === "/repos/owner/b/pulls/2")
				return json({ message: "Unprocessable" }, 422);
			return json({ merged_at: `${year}-07-01T00:00:00Z`, commits: 1 });
		}
		throw new Error(`Unexpected fixture route: ${url.pathname}`);
	});
	return { queried, fetchedDetails, year };
}

function skips(events: Event[], reason: string) {
	return events.flatMap((event) =>
		event.type === "SKIP_RESULT" && event.reason === reason ? [event] : [],
	);
}

for (const missingDetail of [true, false]) {
	test(
		missingDetail
			? "PR cap preserves degraded-detail evidence before rejection"
			: "PR cap with healthy details emits no degraded-detail evidence",
		async (t) => {
			const { queried, fetchedDetails, year } = installPrWindow(
				t,
				missingDetail,
			);
			// A list of changes is not split by date, so its cap still ends the run.
			const { ctx, emitted, records } = capture("pull_requests", {
				pull_requests: {
					last_updated_at: `${year}-05-01T00:00:00Z`,
					read_since: null,
				},
			});
			await assert.rejects(
				() => collectPullRequests(ctx),
				(error: unknown) => {
					assert.equal(
						(error as { code?: string }).code,
						"github_pagination_gap",
					);
					assert.equal(skips(emitted, "pr_search_cap_truncated").length, 1);
					assert.equal(records.length, missingDetail ? 1 : 2);
					assert.equal(
						emitted.some((event) => event.type === "STATE"),
						false,
					);
					const detail = skips(emitted, "pr_detail_fetch_failed");
					assert.equal(
						detail.length,
						missingDetail ? 1 : 0,
						"degraded-detail evidence before rejecting the run",
					);
					if (missingDetail) {
						assert.deepEqual(detail[0]?.diagnostics, {
							detail_failed: 1,
							total_emitted: 1,
							total_seen: 2,
						});
						assert.doesNotMatch(detail[0]?.message ?? "", /owner\/[ab]/);
					}
					return true;
				},
			);
			assert.equal(queried.length, 1);
			assert.match(queried[0] ?? "", new RegExp(`updated:>=${year}-05-01`));
			assert.deepEqual(fetchedDetails.sort(), [
				"/repos/owner/a/pulls/1",
				"/repos/owner/b/pulls/2",
			]);
		},
	);
}

test("PR search incomplete results retain readable records and withhold the position until a complete sync", async (t) => {
	let incomplete = true;
	const { queried, year } = installPrWindow(t, false, () => incomplete);
	const prior = {
		pull_requests: {
			last_updated_at: `${year}-05-01T00:00:00Z`,
			read_since: null,
		},
	};
	const first = capture("pull_requests", prior);
	await collectPullRequests(first.ctx);
	assert.equal(first.records.length, 2);
	assert.equal(skips(first.emitted, "pr_search_incomplete_results").length, 1);
	assert.ok(
		!first.emitted.some(
			(event) => event.type === "STATE" || event.type === "DETAIL_COVERAGE",
		),
	);
	assert.equal(queried.length, 1);

	const again = capture("pull_requests", prior);
	await collectPullRequests(again.ctx);
	assert.deepEqual(
		again.records.map((record) => record.id),
		first.records.map((record) => record.id),
	);
	assert.equal(skips(again.emitted, "pr_search_incomplete_results").length, 1);
	assert.ok(
		!again.emitted.some(
			(event) => event.type === "STATE" || event.type === "DETAIL_COVERAGE",
		),
	);

	incomplete = false;
	const second = capture("pull_requests", prior);
	await collectPullRequests(second.ctx);
	assert.deepEqual(
		second.records.map((record) => record.id),
		first.records.map((record) => record.id),
	);
	assert.equal(skips(second.emitted, "pr_search_incomplete_results").length, 0);
	assert.ok(second.emitted.some((event) => event.type === "STATE"));
	assert.ok(second.emitted.some((event) => event.type === "DETAIL_COVERAGE"));
	assert.equal(queried.length, 3);
});

const cursor = "2026-06-01T00:00:10Z";
const next = "2026-06-01T00:00:11Z";

function issue(id: number, updated_at: string) {
	return {
		id,
		number: id,
		title: "Fixture issue",
		state: "open",
		updated_at,
		repository_url: "https://api.github.com/repos/owner/a",
		user: { id: 42, login: "octocat" },
	};
}

function installIssues(t: TestContext, items: ReturnType<typeof issue>[]) {
	const queried: (string | null)[] = [];
	stubFetch(t, (url) => {
		if (url.pathname === "/search/issues")
			return json({ items: [], total_count: 0 });
		assert.equal(url.pathname, "/issues");
		const since = url.searchParams.get("since");
		queried.push(since);
		// Strict server boundary: a same-second update is absent without the overlap.
		return json(
			items.filter(
				(row) =>
					since === null || Date.parse(row.updated_at) > Date.parse(since),
			),
		);
	});
	return queried;
}

test("stored issue cursor overlaps by one second and restores the boundary record", async (t) => {
	const queried = installIssues(t, [issue(1, cursor), issue(2, next)]);
	const { ctx, records } = capture("issues", {
		issues: { last_updated_at: cursor, read_since: null },
	});
	await collectIssues(ctx);
	assert.deepEqual(queried, ["2026-06-01T00:00:09Z"]);
	assert.equal(records.length, 2);
});

test("a start date later than the stored issue cursor is sent as it is", async (t) => {
	const since = "2026-07-01T00:00:00.000Z";
	const queried = installIssues(t, []);
	const { ctx } = capture("issues", {
		issues: { last_updated_at: cursor, read_since: null },
	});
	ctx.requested.set("issues", { name: "issues", time_range: { since } });
	await collectIssues(ctx);
	assert.deepEqual(queried, [since]);
});

test("unbounded issues send no since", async (t) => {
	const queried = installIssues(t, []);
	const { ctx } = capture("issues");
	await collectIssues(ctx);
	assert.deepEqual(queried, [null]);
});

test("empty issue page preserves the previous checkpoint", async (t) => {
	installIssues(t, []);
	const { ctx, emitted } = capture("issues", {
		issues: { last_updated_at: cursor, read_since: null },
	});
	await collectIssues(ctx);
	assert.deepEqual(
		emitted.filter((event) => event.type === "STATE"),
		[
			{
				type: "STATE",
				stream: "issues",
				cursor: { last_updated_at: cursor, read_since: null },
			},
		],
	);
});
