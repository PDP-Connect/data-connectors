// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectOuraBrowser, initialStartDate } from "./index.ts";

test("an invalid saved Oura day restarts the inventory before advancing state", async () => {
	const starts: string[] = [];
	const events: string[] = [];
	const ctx = {
		page: {
			context: () => ({
				request: {
					get: async (raw: string) => {
						starts.push(new URL(raw).searchParams.get("start_date") ?? "");
						return {
							ok: () => true,
							status: () => 200,
							json: async () => ({ data: [], next_token: null }),
							dispose: async () => {},
						};
					},
				},
			}),
		},
		requested: new Map([["readiness", { name: "readiness" }]]),
		state: {
			readiness: { api_v2: true, account: "synthetic", next_day: "2020-01-00" },
		},
		progress: async () => {},
		emitRecord: async () => assert.fail("the synthetic pages are empty"),
		emit: async ({ type }: { type: string }) => {
			events.push(type);
		},
	} as unknown as BrowserCollectContext;
	await collectOuraBrowser(
		ctx,
		{
			accessToken: "fixture",
			account: "synthetic",
		},
		Number.POSITIVE_INFINITY,
	);
	assert.equal(starts.at(-1), initialStartDate());
	assert.deepEqual(events, ["STATE"]);
});
