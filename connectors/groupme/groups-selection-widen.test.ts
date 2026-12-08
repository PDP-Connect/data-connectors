// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Widening the selected groups must deliver the group an earlier, narrower run
 * skipped. The runtime drops groups outside `resources`; a fingerprint saved
 * for a dropped one would say "already sent".
 *
 * Drives the real `collect`, so it covers where the cursor is opened.
 */

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	type CollectContext,
	type EmittedMessage,
	makeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	__resetHttpGovernorForTests,
	__setZeroDelayHttpGovernorForTests,
	collect,
} from "./index.ts";

function group(id: string): Record<string, unknown> {
	return {
		id,
		name: `Group ${id}`,
		description: null,
		image_url: null,
		avatar_url: null,
		created_at: 1_609_459_200,
		updated_at: 1_609_545_600,
		members_count: 5,
		messages_count: 100,
		office_mode: false,
		muted: false,
		phone_number: null,
		share_url: null,
	};
}

async function pass(
	t: TestContext,
	resources: readonly string[],
	state: Record<string, unknown>,
): Promise<{ sent: string[]; state: Record<string, unknown> }> {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = String(input);
		const page = Number(new URL(url).searchParams.get("page") ?? "1");
		return new Response(
			JSON.stringify({
				response: page === 1 ? [group("g1"), group("g2")] : [],
			}),
			{ status: 200 },
		);
	});
	const messages: EmittedMessage[] = [];
	const gate = makeEmitRecord({
		requested: new Map([
			["groups", { name: "groups", resources: [...resources] }],
		]),
		emit: async (m) => {
			messages.push(m);
		},
		emittedAt: "2026-06-01T10:00:00.000Z",
		validateRecord: undefined,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
	});
	await collect({
		credentials: { GROUPME_ACCESS_TOKEN: "test-token" },
		emit: async (m: EmittedMessage) => {
			messages.push(m);
		},
		emitRecord: gate.emit,
		isRecordSelected: gate.isSelected,
		progress: async () => undefined,
		reportStreamFailure: async () => undefined,
		requested: new Map([["groups", { name: "groups" }]]),
		state,
	} as unknown as CollectContext);
	const stateMsg = messages
		.filter((m) => m.type === "STATE" && m.stream === "groups")
		.at(-1) as { cursor?: unknown } | undefined;
	return {
		sent: messages.flatMap((m) => (m.type === "RECORD" ? [String(m.key)] : [])),
		state: { groups: stateMsg?.cursor ?? {} },
	};
}

test("groups: widening the selection sends the group skipped before", async (t) => {
	__setZeroDelayHttpGovernorForTests();
	t.after(() => __resetHttpGovernorForTests());
	const first = await pass(t, ["g1"], {});
	assert.deepEqual(first.sent, ["g1"]);
	const second = await pass(t, ["g1", "g2"], first.state);
	assert.deepEqual(second.sent, ["g2"]);
});
