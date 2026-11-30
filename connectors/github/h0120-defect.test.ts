import assert from "node:assert/strict";
import { test } from "node:test";
import { collectStarred } from "./index.ts";

test("GitHub follows unique list links past the old 200-page cutoff", async () => {
	let requests = 0;
	const events: Array<{ type: string; stream: string }> = [];
	const ctx = {
		token: "synthetic",
		state: {},
		requested: new Map([["starred", { name: "starred" }]]),
		progress: async () => {},
		emitRecord: async () => {},
		emit: async (event: (typeof events)[number]) => {
			events.push(event);
		},
		httpGovernor: {
			request: async () => {
				requests++;
				return {
					value: {
						status: 200,
						body: "[]",
						link:
							requests < 202
								? `<https://api.github.com/user/starred?per_page=100&page=${requests + 1}>; rel="next"`
								: null,
					},
				};
			},
		},
	} as unknown as Parameters<typeof collectStarred>[0];
	await collectStarred(ctx);
	assert.equal(requests, 202);
	assert.ok(
		events.some(
			(event) => event.type === "DETAIL_COVERAGE" && event.stream === "starred",
		),
	);
	assert.ok(!events.some((event) => event.type === "SKIP_RESULT"));
});
