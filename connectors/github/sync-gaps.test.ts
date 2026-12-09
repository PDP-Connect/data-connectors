// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	__setSearchMinIntervalMs,
	collectIssues,
	collectPullRequests,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

__setSearchMinIntervalMs(0);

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

const HOT_SECOND = "2026-06-15T12:00:00Z";

/** True when the query's `created:` range covers `instant` (inclusive). */
function windowHoldsInstant(q: string, instant: string): boolean {
	const match = /created:(\S+?)\.\.(\S+)/.exec(q);
	if (!match) return true;
	const toMs = (value: string, end: boolean) =>
		Date.parse(
			value.length === 10
				? `${value}T${end ? "23:59:59" : "00:00:00"}Z`
				: value,
		);
	const at = Date.parse(instant);
	return toMs(match[1] ?? "", false) <= at && at <= toMs(match[2] ?? "", true);
}

function installPrWindow(t: TestContext, missingDetail: boolean) {
	const year = 2026;
	const items = ["owner/a", "owner/b"].map((repo, i) => ({
		id: i + 1,
		number: i + 1,
		title: "Fixture PR",
		created_at: `${year}-06-15T12:00:00Z`,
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
			const q = url.searchParams.get("q") ?? "";
			queried.push(q);
			// Only the window holding this one second is over the cap, so the
			// connector must split down to a single second to reach it.
			return json(
				windowHoldsInstant(q, HOT_SECOND)
					? { total_count: 1023, items }
					: { total_count: 0, items: [] },
			);
		}
		if (
			url.pathname === "/repos/owner/a/pulls/1" ||
			url.pathname === "/repos/owner/b/pulls/2"
		) {
			fetchedDetails.push(url.pathname);
			if (missingDetail && url.pathname === "/repos/owner/b/pulls/2")
				return json({ message: "Not Found" }, 404);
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
			const { ctx, emitted, records } = capture("pull_requests");
			await assert.rejects(
				() => collectPullRequests(ctx),
				(error: unknown) => {
					assert.equal(
						(error as { code?: string }).code,
						"github_pagination_gap",
					);
					assert.equal(skips(emitted, "pr_search_cap_truncated").length, 1);
					assert.equal(records.length, 2);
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
							total_emitted: 2,
							total_seen: 2,
						});
						assert.doesNotMatch(detail[0]?.message ?? "", /owner\/[ab]/);
					}
					return true;
				},
			);
			// The year window was split until one second held the over-cap total.
			assert.match(queried[0] ?? "", new RegExp(`created:${year}-01-01`));
			assert.ok(queried.length > 20, "window was split repeatedly");
			assert.ok(
				queried.some((q) => q.endsWith(`created:${HOT_SECOND}..${HOT_SECOND}`)),
				"a single-second window was queried",
			);
			assert.deepEqual(fetchedDetails.sort(), [
				"/repos/owner/a/pulls/1",
				"/repos/owner/b/pulls/2",
			]);
		},
	);
}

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
		// The owner's authored issues in other people's repositories come from
		// search; these fixtures have none.
		if (url.pathname === "/user")
			return json({
				id: 42,
				login: "octocat",
				created_at: "2026-01-01T00:00:00Z",
			});
		if (url.pathname === "/search/issues")
			return json({ total_count: 0, items: [] });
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
		issues: { last_updated_at: cursor, full_read_v: 1 },
	});
	await collectIssues(ctx);
	assert.deepEqual(queried, ["2026-06-01T00:00:09Z"]);
	assert.equal(records.length, 2);
});

test("explicit issue scope since takes precedence verbatim", async (t) => {
	const since = "2026-06-01T00:00:00.000Z";
	const queried = installIssues(t, []);
	const { ctx } = capture("issues", {
		issues: { last_updated_at: cursor, full_read_v: 1 },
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
		issues: { last_updated_at: cursor, full_read_v: 1 },
	});
	await collectIssues(ctx);
	assert.deepEqual(
		emitted.filter((event) => event.type === "STATE"),
		[
			{
				type: "STATE",
				stream: "issues",
				cursor: { last_updated_at: cursor, full_read_v: 1 },
			},
		],
	);
});
