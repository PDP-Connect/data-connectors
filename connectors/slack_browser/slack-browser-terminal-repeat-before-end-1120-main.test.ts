// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSlackBrowser } from "./collector.ts";

const team = { id: "T0001", name: "Fixture", domain: "fixture" };
const channel = {
	id: "C0001",
	name: "fixture",
	is_channel: true,
	is_member: true,
};
const stamp = "1733056399.000001";
const message = {
	type: "message",
	user: "U0001",
	text: "A synthetic message",
	ts: stamp,
};

for (const shape of ["missing", "repeat"] as const) {
	test(`a ${shape} Slack history page leaves a gap and keeps the prior cursor`, async () => {
		const events: Array<Record<string, unknown>> = [];
		let calls = 0;
		const api = {
			async call(_team: string, method: string) {
				if (method === "users.conversations")
					return { ok: true, channels: [channel] };
				assert.equal(method, "conversations.history");
				calls++;
				return {
					ok: true,
					messages: [message],
					has_more: shape === "missing" || calls === 1,
					response_metadata: {
						next_cursor: shape === "repeat" && calls === 1 ? "next" : "",
					},
				};
			},
		};
		await collectSlackBrowser(
			{
				requested: new Map([["messages", { name: "messages" }]]),
				emittedAt: "2024-12-01T12:00:00.000Z",
				state: {},
				emit: async (event) => {
					events.push(event as unknown as Record<string, unknown>);
				},
				emitRecord: async () => {},
				progress: async () => {},
			},
			{
				api: api as unknown as Parameters<typeof collectSlackBrowser>[1]["api"],
				now: () => new Date("2024-12-01T12:00:00.000Z"),
				concurrency: 1,
			},
			[team as Parameters<typeof collectSlackBrowser>[2][number]],
			{
				channelTypes: ["public"],
				channelAllowlist: [],
				lookbackDays: 0,
				maxBackfillDays: 0,
				workspace: "",
			},
		);
		assert.equal(calls, shape === "missing" ? 1 : 2);
		assert.ok(
			events.some((event) => event.type === "DETAIL_GAP"),
			"truncated history was not declared complete",
		);
		const state = events.find(
			(event) => event.type === "STATE" && event.stream === "messages",
		);
		assert.deepEqual(
			(state?.cursor as { channel_last_ts?: unknown })?.channel_last_ts,
			{},
		);
	});
}
