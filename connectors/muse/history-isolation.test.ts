// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectMuseWith, type MuseCtx, type MuseGateway, MuseRpcError } from "./index.ts";

const timestamp = "2026-01-01T00:00:00Z";
const updated = Date.parse(timestamp);
const first = { updated_at_ms: updated, transcript_revision: 3 };
const second = { updated_at_ms: updated + 1000, transcript_revision: 6 };
const chats = { "fixture-first": first, "fixture-second": second };
const sessions = Object.entries(chats).map(([session_id, mark]) => ({
	session_id, title: "Invented conversation", updated_at_ms: mark.updated_at_ms,
}));
const activity = { timestamp, type: "fixture", message_id: "invented-activity" };

function fixture(failure: Error | null, shared = false) {
	const events: Array<EmittedMessage | { type: "FIXTURE_RECORD"; stream: string; data: RecordData }> = [];
	const failures: Array<{ stream: string; retryable: boolean | undefined }> = [];
	const historyCalls: unknown[] = [];
	let activityPages = 0;
	const ctx: MuseCtx = {
		collectionMode: "incremental",
		detailGaps: [],
		state: { conversations: { version: 3, chats } },
		requested: new Map(["conversations", "messages", "activities"].map((name) => [name, { name }])),
		isRecordSelected: () => true,
		progress: async () => {},
		emit: async (event) => { events.push(event); },
		emitRecord: async (stream, data) => { events.push({ type: "FIXTURE_RECORD", stream, data }); },
		reportStreamFailure: async (stream, _message, options) => {
			failures.push({ stream, retryable: options?.retryable });
		},
	};
	const gateway: MuseGateway = {
		async call(method, params) {
			switch (method) {
				case "sessions.list":
					if (shared) throw failure;
					return { sessions: params.archived ? [] : sessions };
				case "chat.history":
					assert.equal(params.limit, 1, "this fixture reaches the revision probe, never history hydration");
					historyCalls.push(params.session_id);
					if (params.session_id === "fixture-first") {
						return { chat_events: [], has_more: false, transcript_revision: first.transcript_revision };
					}
					if (failure) throw failure;
					return { chat_events: [], has_more: false, transcript_revision: second.transcript_revision };
				case "activity.list":
					return { days: activityPages++ === 0 ? [{ activities: [activity] }] : [] };
				default:
					assert.fail(`unexpected fixture method ${method}`);
			}
		},
	};
	return { run: () => collectMuseWith(ctx, gateway), events, failures, historyCalls };
}

async function assertIsolated(code: string) {
	const { run, events, failures, historyCalls } = fixture(new MuseRpcError(code, "simulated history error"));
	await run();
	assert.deepEqual(historyCalls, ["fixture-first", "fixture-second"]);
	// The chat is owed by itself; the messages of the others go on.
	assert.deepEqual(failures, []);
	assert.deepEqual(
		events.flatMap((event) => (event.type === "DETAIL_GAP" ? [event.record_key] : [])),
		["fixture-second"],
	);
	assert.ok(!events.some((event) => event.type === "STATE" && event.stream === "messages"));
	const parentRecords = events.filter((event) => event.type === "FIXTURE_RECORD" && event.stream === "conversations");
	assert.deepEqual(parentRecords.map((event) => event.type === "FIXTURE_RECORD" && event.data.id), Object.keys(chats));
	const coverageIndex = events.findIndex((event) => event.type === "DETAIL_COVERAGE" && event.stream === "conversations");
	const stateIndex = events.findIndex((event) => event.type === "STATE" && event.stream === "conversations");
	const lastParentRecord = parentRecords.at(-1);
	assert.ok(lastParentRecord);
	assert.ok(coverageIndex > events.indexOf(lastParentRecord) && stateIndex > coverageIndex);
	const state = events[stateIndex];
	assert.ok(state?.type === "STATE");
	assert.deepEqual(state.cursor, { version: 3, chats: { "fixture-first": first } });
	assert.ok(!events.some((event) => event.type === "FIXTURE_RECORD" && event.stream === "messages"));
	const healthy = fixture(null);
	await healthy.run();
	assert.deepEqual(
		events.filter((event) => "stream" in event && event.stream === "activities"),
		healthy.events.filter((event) => "stream" in event && event.stream === "activities"),
	);
	assert.ok(events.some((event) => event.type === "FIXTURE_RECORD" && event.stream === "activities"));
	assert.ok(events.some((event) => event.type === "STATE" && event.stream === "activities"));
}

test("an unavailable message revision cannot discard a proven conversation inventory", async () => {
	await assertIsolated("server_error");
	await assertIsolated("bad_answer");
});

test("a shared inventory failure and a rate-limited probe keep the existing chat boundary", async () => {
	const shared = fixture(new MuseRpcError("server_error", "simulated inventory error"), true);
	await shared.run();
	assert.deepEqual(shared.failures.map(({ stream }) => stream), ["conversations", "messages"]);
	assert.equal(shared.historyCalls.length, 0);
	const limited = fixture(new MuseRpcError("rate_limited", "simulated gateway limit"));
	await limited.run();
	assert.deepEqual(limited.failures.map(({ stream }) => stream), ["conversations", "messages"]);
	assert.ok(!limited.events.some((event) => event.type === "STATE" && event.stream === "conversations"));
	const auth = fixture(new Error("muse_auth_failed: simulated lost session"));
	await assert.rejects(auth.run, /muse_auth_failed/);
	assert.ok(!auth.events.some(({ type }) => type === "STATE"));
});
