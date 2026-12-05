// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCustomGptsStream } from "./index.ts";

test("custom GPT inventory follows a continuation on an empty page", async () => {
	const requests: string[] = [];
	const stateAt: number[] = [];
	await runCustomGptsStream({
		api: {
			fetch: async (path: string) => {
				requests.push(path);
				return {
					ok: true,
					status: 200,
					json: {
						items: [],
						cursor: requests.length === 1 ? "next-fixture" : null,
					},
				};
			},
		},
		emit: (message: { type: string }) => {
			if (message.type === "STATE") stateAt.push(requests.length);
		},
		emitRecord: async () => {},
	} as unknown as Parameters<typeof runCustomGptsStream>[0]);
	assert.deepEqual(requests, [
		"/gizmos/mine?limit=100",
		"/gizmos/mine?cursor=next-fixture&limit=100",
	]);
	assert.deepEqual(stateAt, [2]);
});
