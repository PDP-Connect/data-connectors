// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	collectIssues,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

function issue(id: number, day: number, title: string, body: string) {
	return {
		id,
		number: id,
		title,
		body,
		state: "open",
		labels: [{ name: "invented-label" }],
		created_at: "2019-03-01T12:00:00Z",
		updated_at: `2019-03-${String(day).padStart(2, "0")}T12:00:00Z`,
		repository_url: "https://api.github.com/repos/example/project",
		author_association: "NONE",
	};
}
type Issue = ReturnType<typeof issue>;

function journey(t: TestContext) {
	let state: Record<string, unknown> = {};
	const stored = new Map<string, Record<string, unknown>>();
	const reads: string[][] = [];
	return {
		stored,
		reads,
		async sync(listed: Issue[], pages: Issue[][], total: number) {
			const seen: string[] = [];
			reads.push(seen);
			const mocked = t.mock.method(
				globalThis,
				"fetch",
				async (input: string | URL | Request) => {
					const url = new URL(
						input instanceof Request ? input.url : String(input),
					);
					assert.equal(url.hostname, "api.github.com");
					if (url.pathname === "/issues") return Response.json(listed);
					assert.equal(url.pathname, "/search/issues");
					const page = Number(url.searchParams.get("page") ?? 1);
					assert.ok(pages[page - 1], "ordinary supplied page exists");
					const next = new URL(url);
					next.searchParams.set("page", String(page + 1));
					return Response.json(
						{ total_count: total, items: pages[page - 1] },
						{
							headers:
								page < pages.length
									? { link: `<${next.href}>; rel="next"` }
									: {},
						},
					);
				},
			);
			const messages: Parameters<StreamCtx["emit"]>[0][] = [];
			let time = 0;
			const pass = (ms: number) => {
				time += ms;
			};
			try {
				await collectIssues({
					requested: new Map([["issues", { name: "issues" }]]),
					state,
					token: "fixture",
					httpGovernor: createGithubHttpGovernor({
						now: () => time,
						sleep: pass,
						retrySleep: pass,
					}),
					emit: async (msg) => {
						messages.push(msg);
					},
					emitRecord: async (stream, data) => {
						assert.equal(stream, "issues");
						seen.push(String(data.id));
						stored.set(String(data.id), data);
					},
					progress: async () => undefined,
				});
			} finally {
				mocked.mock.restore();
			}
			const saved = messages.findLast((msg) => msg.type === "STATE");
			assert.ok(saved && saved.type === "STATE");
			state = { issues: saved.cursor };
		},
	};
}

function assertStored(
	stored: Map<string, Record<string, unknown>>,
	expected: Issue[],
) {
	assert.deepEqual(
		[...stored.keys()].sort(),
		expected.map((i) => String(i.id)).sort(),
	);
	for (const row of expected) {
		const record = stored.get(String(row.id));
		assert.deepEqual(
			[
				record?.title,
				record?.body,
				record?.state,
				record?.updated_at,
				record?.labels,
			],
			[row.title, row.body, row.state, row.updated_at, ["invented-label"]],
		);
	}
}

test("ordinary issue-list edits survive a duplicate older search summary across two syncs", async (t) => {
	const run = journey(t);
	const old = issue(1, 1, "Initial title", "Initial body");
	const updated = issue(1, 2, "Edited title", "Edited full body");
	await run.sync([old], [[old]], 1);
	await run.sync(
		[updated],
		[[{ ...old, title: "Older search summary", body: "" }]],
		1,
	);
	assertStored(run.stored, [updated]);
	assert.deepEqual(run.reads, [["1"], ["1"]]);
});

test("a nonempty issue list does not hide other authored updates across two syncs", async (t) => {
	const run = journey(t);
	const old = issue(2, 1, "Initial external issue", "Initial body");
	const edited = issue(2, 2, "Edited external issue", "Edited body");
	const listed = issue(1, 2, "Listed issue", "Listed body");
	const newer = issue(3, 3, "New external issue", "New body");
	await run.sync([], [[old]], 1);
	await run.sync([listed], [[edited, newer]], 2);
	assertStored(run.stored, [listed, edited, newer]);
	assert.deepEqual(run.reads, [["2"], ["1", "2", "3"]]);
});

test("a duplicate on a later search page does not replace an earlier fresh issue across two syncs", async (t) => {
	const run = journey(t);
	const old = issue(1, 1, "Initial title", "Initial body");
	const edited = issue(1, 2, "Edited title", "Edited body");
	const newer = issue(2, 3, "New issue", "New body");
	await run.sync([], [[old]], 1);
	await run.sync([], [[edited], [old, newer]], 2);
	assertStored(run.stored, [edited, newer]);
	assert.deepEqual(run.reads, [["1"], ["1", "2"]]);
});
