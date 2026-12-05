// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * STATE cursors store the run's `emittedAt`, never a fresh clock read.
 *
 * Scenario replay hands the connector the recorded clock values in read
 * order. A clock read late in the run gets a different value whenever replay
 * reads the clock a different number of times than the recording did (a
 * time-based wait loop iterates a different number of times), so a STATE that
 * stores it fails replay with a `final_state` mismatch (AUTHORING.md step 6).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import {
	type EmittedMessage,
	makeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectChatGpt } from "./index.ts";
import { validateRecord } from "./schemas.ts";

// Far from the real clock, so a fresh clock read can never equal it.
const EMITTED_AT = "2001-02-03T04:05:06.000Z";

const ROUTES: Array<[RegExp, unknown]> = [
	[/^\/memories\?/, { memories: [] }],
	[/^\/user_system_messages$/, { about_user_message: "x", enabled: true }],
	[
		/^\/accounts\/check\//,
		{
			accounts: {
				default: {
					account: {
						account_id: "personal",
						plan_type: "plus",
						structure: "personal",
					},
				},
			},
			account_ordering: ["personal"],
		},
	],
	[/^\/gizmos\/mine/, { items: [], cursor: null }],
	[/^\/shared_conversations\?/, { items: [], total: 0 }],
	[/^\/conversations\/search\?/, { items: [] }],
	[/^\/conversations\?/, { items: [], total: 0 }],
];

async function collectStates(
	streams: readonly string[],
): Promise<EmittedMessage[]> {
	const messages: EmittedMessage[] = [];
	const fakePage = {
		evaluate: ((fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof fn === "function" && arg === undefined) {
				return Promise.resolve("https://chatgpt.com/");
			}
			if (arg === undefined) {
				return Promise.resolve({ accessToken: "tok", deviceId: "dev" });
			}
			const { path } = arg as { path: string };
			const route = ROUTES.find(([pattern]) => pattern.test(path));
			return Promise.resolve(
				route ? { status: 200, json: route[1] } : { status: 404, json: null },
			);
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForFunction: () => Promise.resolve(null),
	};
	const requested = new Map(streams.map((name) => [name, { name }]));
	const emit = (msg: EmittedMessage): Promise<void> => {
		messages.push(msg);
		return Promise.resolve();
	};
	const gate = makeEmitRecord({
		requested,
		emit,
		emittedAt: EMITTED_AT,
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
	});
	await collectChatGpt({
		assist: () => Promise.reject(new Error("unused")),
		capture: null,
		completeAssistance: () => Promise.resolve(),
		credentials: {},
		detailGaps: [],
		emit,
		emitRecord: gate.emit,
		emittedAt: EMITTED_AT,
		isRecordSelected: gate.isSelected,
		page: fakePage as unknown as Page,
		progress: () => Promise.resolve(),
		requested,
		state: {},
	} as unknown as Parameters<typeof collectChatGpt>[0]);
	return messages;
}

test("collectChatGpt: every fetched_at in STATE is the run's emittedAt", async () => {
	const streams = [
		"memories",
		"custom_gpts",
		"custom_instructions",
		"shared_conversations",
		"account_plan",
	];
	const messages = await collectStates(streams);
	const fetchedAt = Object.fromEntries(
		messages.flatMap((m) =>
			m.type === "STATE"
				? [[m.stream, (m.cursor as { fetched_at?: unknown }).fetched_at]]
				: [],
		),
	);
	assert.deepEqual(
		fetchedAt,
		Object.fromEntries(streams.map((s) => [s, EMITTED_AT])),
	);
});

test("collectChatGpt: messages STATE records pacing at the run's emittedAt", async () => {
	const messages = await collectStates(["conversations", "messages"]);
	const cursors = messages.flatMap((m) =>
		m.type === "STATE" && m.stream === "messages"
			? [m.cursor as { pacing_recorded_at_ms?: unknown }]
			: [],
	);
	assert.ok(cursors.length > 0, "the run emits a messages STATE");
	for (const cursor of cursors) {
		assert.equal(cursor.pacing_recorded_at_ms, Date.parse(EMITTED_AT));
	}
});
