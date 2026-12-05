// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { CLIENT_URL, collect, SIGNIN_URL } from "./index.ts";

for (const [pageUrl, reason] of [
	[CLIENT_URL, "collection_interrupted"],
	[SIGNIN_URL, "sign_in_required"],
] as const) {
	test(`Slack distinguishes ${reason} when no workspace can be read`, async () => {
		const skipped: Array<[string, string]> = [];
		const ctx = {
			page: {
				goto: async () => null,
				evaluate: async (_fn: unknown, arg?: unknown) =>
					arg === undefined ? pageUrl : [],
			},
			requested: new Map([
				["users", {}],
				["messages", {}],
			]),
			state: {},
			emit: async (message: {
				type: string;
				stream: string;
				reason: string;
			}) => {
				assert.equal(message.type, "SKIP_RESULT");
				skipped.push([message.stream, message.reason]);
			},
		} as unknown as BrowserCollectContext;
		await collect(ctx, { pollMs: 0, timeoutMs: 0 });
		assert.deepEqual(skipped, [
			["users", reason],
			["messages", reason],
		]);
	});
}
