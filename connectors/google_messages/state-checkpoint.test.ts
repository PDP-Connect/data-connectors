// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Proves the Google Messages connector's STATE watermark: fail-before/
 * pass-after coverage for the resume/proof defect in
 * /tmp/local-connectors-proof-0809.md ("emits no STATE watermark... every
 * run rescans and can duplicate large histories").
 *
 * Drives the real connector subprocess (fake-gmcli, `custom` mode) across
 * two real runs, applying the runtime's actual per-stream last-wins STATE
 * projection between them (collector-runner.ts's
 * `bufferedState[message.stream] = message.cursor`) — the same proof shape
 * groupme/carry-forward-projection.test.ts uses, and for the same reason:
 * hand-threading state between runs would not catch a bug in how `collect()`
 * shapes or keys its own STATE emit.
 *
 * gmcli has no server-side "since" cursor (see index.ts's STATE doc
 * comment) — every run re-fetches the same bounded per-conversation window
 * from scratch. So "resume" here means: a message whose fetched content is
 * unchanged from a prior run's fingerprint must not be re-emitted as a
 * duplicate RECORD, while a genuinely new/changed/late-arriving message
 * (still within the fetched window) always is.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import {
	connectorDir,
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collect } from "./index.ts";
import { messagesSchema } from "./schemas.ts";

const ENTRYPOINT = connectorEntrypoint("google_messages");
const FAKE_GMCLI = join(
	connectorDir("google_messages"),
	"fixtures",
	"fake-gmcli.mjs",
);

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
				m.type === "RECORD",
		)
		.filter((m) => m.stream === stream)
		.map((m) => m.data);
}

function skips(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "SKIP_RESULT" }>[] {
	return messages.filter(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
}

function sortedIds(rows: readonly Record<string, unknown>[]): string[] {
	return rows.map((r) => String(r.id)).sort((a, b) => (a < b ? -1 : 1));
}

function stateFor(
	messages: readonly EmittedMessage[],
	stream: string,
): unknown {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
				m.type === "STATE",
		)
		.find((m) => m.stream === stream)?.cursor;
}

/**
 * The runtime's real per-stream STATE projection (collector-runner.ts:1447):
 * last-wins per stream. Used between two chained runs so the "resume" proof
 * exercises the actual persisted-cursor shape, not a hand-built one.
 */
function projectState(
	messages: readonly EmittedMessage[],
): Record<string, unknown> {
	const bufferedState: Record<string, unknown> = {};
	for (const message of messages) {
		if (message.type === "STATE") {
			bufferedState[message.stream] = message.cursor;
		}
	}
	return bufferedState;
}

interface RawChat {
	conversation_id: string;
	is_group?: boolean;
	last_message_time_ms?: number;
	name: string;
	source_platform: string;
}

interface RawMessage {
	body?: string;
	media_id?: string;
	mime_type?: string;
	conversation_id: string;
	is_from_me: boolean;
	message_id: string;
	sender_id: string;
	source_platform: string;
	status: number;
	timestamp_ms: number;
}

const CHAT_ALICE: RawChat = {
	conversation_id: "chat_alice",
	source_platform: "rcs",
	name: "Alice",
	is_group: false,
	last_message_time_ms: 1_754_071_605_000,
};

function msg(
	overrides: Partial<RawMessage> &
		Pick<RawMessage, "message_id" | "timestamp_ms">,
): RawMessage {
	return {
		conversation_id: "chat_alice",
		source_platform: "rcs",
		sender_id: "+15551230001",
		body: `body for ${overrides.message_id}`,
		status: 1,
		is_from_me: false,
		...overrides,
	};
}

function runGoogleMessagesCustom(
	chats: RawChat[],
	messages: RawMessage[],
	state: Record<string, unknown>,
	env: Record<string, string> = {},
	collectionMode: "incremental" | "full_refresh" = "incremental",
): Promise<{ code: number | null; messages: EmittedMessage[] }> {
	return runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			GMCLI_BIN: FAKE_GMCLI,
			FAKE_GMCLI_MODE: "custom",
			FAKE_GMCLI_CHATS_JSON: JSON.stringify(chats),
			FAKE_GMCLI_MESSAGES_JSON: JSON.stringify(messages),
			...env,
		},
		start: {
			collection_mode: collectionMode,
			scope: {
				streams: [{ name: "messages" }],
			},
			state,
			type: "START",
		},
	});
}

// ─── First run: fresh state, everything is new ────────────────────────────

test("caption-less media does not discard the conversation", async () => {
	const photo = msg({ message_id: "photo", timestamp_ms: 1_754_071_453_000 });
	delete photo.body;
	const run = await runGoogleMessagesCustom(
		[CHAT_ALICE],
		[msg({ message_id: "text", timestamp_ms: 1_754_071_452_000 }), photo],
		{},
	);
	assert.deepEqual(sortedIds(records(run.messages, "messages")), [
		"photo",
		"text",
	]);
	assert.equal(
		records(run.messages, "messages").find((row) => row.id === "photo")?.body,
		"",
	);
	assert.equal(skips(run.messages).length, 0);
	assert.equal(
		run.messages.findLast((m) => m.type === "DONE")?.status,
		"succeeded",
	);
});

test("first run: no prior state, every message emitted and a STATE watermark is committed", async () => {
	const run1 = await runGoogleMessagesCustom(
		[CHAT_ALICE],
		[
			msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
			msg({ message_id: "msg_2", timestamp_ms: 1_754_071_453_000 }),
		],
		{},
	);

	const emitted = records(run1.messages, "messages");
	assert.equal(emitted.length, 2, "first run emits every fetched message");
	for (const record of emitted) {
		const parsed = messagesSchema.safeParse(record);
		assert.ok(
			parsed.success,
			parsed.success ? "" : JSON.stringify(parsed.error.issues),
		);
	}

	const cursor = stateFor(run1.messages, "messages") as
		| { fingerprints?: Record<string, string> }
		| undefined;
	assert.ok(
		cursor,
		"first run must commit a STATE watermark for the messages stream",
	);
	assert.equal(
		Object.keys(cursor?.fingerprints ?? {}).length,
		2,
		"cursor remembers both fetched message ids",
	);
});

// ─── No-op resume: same archive, second run emits nothing new ─────────────

test("no-op resume: identical archive on run 2 emits zero duplicate RECORDs", async () => {
	const chats = [CHAT_ALICE];
	const messages = [
		msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
		msg({ message_id: "msg_2", timestamp_ms: 1_754_071_453_000 }),
	];

	const run1 = await runGoogleMessagesCustom(chats, messages, {});
	assert.equal(
		records(run1.messages, "messages").length,
		2,
		"run 1 emits both messages",
	);
	const projected = projectState(run1.messages);
	assert.ok(
		projected.messages,
		"run 1 persisted a messages cursor to carry forward",
	);

	const run2 = await runGoogleMessagesCustom(chats, messages, projected);
	assert.equal(
		records(run2.messages, "messages").length,
		0,
		"identical archive re-fetch must not duplicate already-durable records — this is the exact defect: it used to always re-emit everything",
	);

	// A no-op resume still proves its own coverage (2 considered/covered) and
	// still commits a STATE watermark (even though it is byte-identical to
	// run 1's), so a subsequent crash-recovery run has a fresh cursor to seed from.
	const coverage = run2.messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	);
	assert.ok(coverage, "no-op resume still emits DETAIL_COVERAGE");
	assert.equal(coverage?.considered, 2);
	assert.equal(coverage?.covered, 2);
	assert.ok(
		stateFor(run2.messages, "messages"),
		"no-op resume still commits a STATE watermark",
	);
});

// ─── New rows: only the new message is emitted, the old one is suppressed ─

test("new rows: run 2 adds one message to the same chat — only the new message is emitted", async () => {
	const chats = [CHAT_ALICE];
	const run1Messages = [
		msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
	];
	const run1 = await runGoogleMessagesCustom(chats, run1Messages, {});
	assert.equal(records(run1.messages, "messages").length, 1);
	const projected = projectState(run1.messages);

	// gmcli returns the whole (bounded) archive every run — the archive now
	// legitimately contains msg_1 (unchanged) plus a new msg_2.
	const run2Messages = [
		msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
		msg({ message_id: "msg_2", timestamp_ms: 1_754_071_500_000 }),
	];
	const run2 = await runGoogleMessagesCustom(chats, run2Messages, projected);
	const emitted = records(run2.messages, "messages");
	assert.equal(
		emitted.length,
		1,
		"only the new message is emitted, not the unchanged one",
	);
	assert.equal(emitted[0]?.id, "msg_2");

	const coverage = run2.messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	);
	assert.equal(
		coverage?.considered,
		2,
		"both fetched messages were considered, even though only one was emitted",
	);
	assert.equal(
		coverage?.covered,
		2,
		"the unchanged message is still covered — its prior emission already durably queued it",
	);
});

// ─── Same-timestamp rows: two distinct ids sharing a timestamp both survive ─

test("same-timestamp rows: two distinct messages sharing sent_at are both emitted and both idempotent on resume", async () => {
	const chats = [CHAT_ALICE];
	const sameTs = 1_754_071_452_000;
	const messages = [
		msg({
			message_id: "msg_a",
			timestamp_ms: sameTs,
			sender_id: "+15551230001",
		}),
		msg({
			message_id: "msg_b",
			timestamp_ms: sameTs,
			sender_id: "+15551230002",
		}),
	];

	const run1 = await runGoogleMessagesCustom(chats, messages, {});
	const emitted1 = records(run1.messages, "messages");
	assert.equal(
		emitted1.length,
		2,
		"distinct ids at the same timestamp are both emitted, not collapsed",
	);
	assert.deepEqual(sortedIds(emitted1), ["msg_a", "msg_b"]);

	const projected = projectState(run1.messages);
	const run2 = await runGoogleMessagesCustom(chats, messages, projected);
	assert.equal(
		records(run2.messages, "messages").length,
		0,
		"same-timestamp rows are keyed by id, not sent_at — both remain idempotent on an unchanged resume",
	);
});

// ─── Late rows: an older-timestamped message that only appears on run 2 ───

test("late rows: a message with an older sent_at than already-seen messages is still emitted when it first appears", async () => {
	const chats = [CHAT_ALICE];
	const run1Messages = [
		msg({ message_id: "msg_recent", timestamp_ms: 1_754_071_500_000 }),
	];
	const run1 = await runGoogleMessagesCustom(chats, run1Messages, {});
	assert.equal(records(run1.messages, "messages").length, 1);
	const projected = projectState(run1.messages);

	// A late-arriving message with an OLDER sent_at than one already seen —
	// e.g. a delayed RCS delivery, or a message gmcli's archive only backfilled
	// after this run. Must still be discoverable: nothing about this
	// connector's cursor is time-ordered (it is a per-id fingerprint set, not
	// a `sent_at` high-watermark), so an older timestamp is never excluded.
	const run2Messages = [
		msg({ message_id: "msg_recent", timestamp_ms: 1_754_071_500_000 }),
		msg({ message_id: "msg_late", timestamp_ms: 1_754_071_400_000 }),
	];
	const run2 = await runGoogleMessagesCustom(chats, run2Messages, projected);
	const emitted = records(run2.messages, "messages");
	assert.equal(
		emitted.length,
		1,
		"only the newly-appearing late message is emitted",
	);
	assert.equal(
		emitted[0]?.id,
		"msg_late",
		"an older-timestamped message is still discoverable on first appearance",
	);
});

test("crossing a page boundary retains every message fingerprint", async () => {
	const messages = Array.from({ length: 501 }, (_, i) =>
		msg({ message_id: `msg_${i}`, timestamp_ms: 1_754_071_000_000 + i * 1000 }),
	);
	const run1 = await runGoogleMessagesCustom([CHAT_ALICE], messages, {});
	assert.equal(records(run1.messages, "messages").length, 501);
	assert.equal(skips(run1.messages).length, 0);
	const cursor = stateFor(run1.messages, "messages") as {
		fingerprints: Record<string, string>;
	};
	assert.equal(Object.keys(cursor.fingerprints).length, 501);
	const run2 = await runGoogleMessagesCustom(
		[CHAT_ALICE],
		messages,
		projectState(run1.messages),
	);
	assert.equal(records(run2.messages, "messages").length, 0);
});

// ─── Crash before commit: a run that never reaches DONE leaves no partial checkpoint ─

test("crash before commit: a mid-run failure leaves the prior checkpoint intact, not a partial/fabricated one", async () => {
	const chats = [CHAT_ALICE];
	const run1Messages = [
		msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
	];
	const run1 = await runGoogleMessagesCustom(chats, run1Messages, {});
	const projected = projectState(run1.messages);
	assert.ok(
		projected.messages,
		"run 1 committed a real cursor to be at risk of loss",
	);

	// Simulate a crash mid-fetch: the chats list call succeeds, but the
	// per-conversation messages list call returns malformed output, so
	// fetchAndParseGmcliMessages returns an outcome with `reason` set.
	// collect() returns before ever reaching the emit-loop / STATE-emit path
	// (see index.ts: `if (outcome.reason) { ...; return; }`), so this run
	// must emit no STATE
	// message and the previously-committed cursor must be exactly what a
	// subsequent run reads back — a real subprocess crash (not exit 0) would
	// additionally invalidate the run at the collector-runner.ts layer (a
	// pre-DONE STATE is never promoted to a server checkpoint unless the
	// connector terminally succeeded — see collector-runner.ts:1576-1588),
	// so this connector-level proof and that runtime-level guarantee compose:
	// neither layer can turn an interrupted run into a fabricated watermark.
	const run2 = await runGoogleMessagesCustom([CHAT_ALICE], [], projected, {
		FAKE_GMCLI_MODE: "malformed_messages",
	});
	assert.equal(
		stateFor(run2.messages, "messages"),
		undefined,
		"a failed fetch must emit no STATE this run — the prior checkpoint is left untouched, not overwritten with an empty/partial one",
	);
	const skip = skips(run2.messages).find((s) => s.stream === "messages");
	assert.ok(
		skip,
		"a failed fetch surfaces an honest SKIP_RESULT instead of a silent empty success",
	);

	// A subsequent healthy run seeded from the ORIGINAL (pre-crash) projected
	// state must still suppress msg_1 — proving the crash run truly left the
	// prior checkpoint untouched rather than corrupting/losing it.
	const run3 = await runGoogleMessagesCustom(chats, run1Messages, projected);
	assert.equal(
		records(run3.messages, "messages").length,
		0,
		"the pre-crash checkpoint survived the failed run untouched",
	);
});

// ─── External archive replacement: a wholesale-different archive is treated as new data, not corruption ─

test("external archive replacement: a different (e.g. re-paired) archive's messages are all treated as new, not silently dropped", async () => {
	const run1Messages = [
		msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
	];
	const run1 = await runGoogleMessagesCustom([CHAT_ALICE], run1Messages, {});
	assert.equal(records(run1.messages, "messages").length, 1);
	const projected = projectState(run1.messages);

	// The archive was wholesale replaced (e.g. gmcli re-paired against a
	// different/reset device, or the local SQLite archive was rebuilt): a
	// brand-new chat with brand-new message ids, none of which collide with
	// the prior cursor's fingerprints.
	const NEW_CHAT: RawChat = {
		conversation_id: "chat_bob",
		source_platform: "rcs",
		name: "Bob",
		is_group: false,
		last_message_time_ms: 1_754_080_000_000,
	};
	const replacementMessages = [
		msg({
			message_id: "replaced_msg_1",
			conversation_id: "chat_bob",
			timestamp_ms: 1_754_079_000_000,
		}),
		msg({
			message_id: "replaced_msg_2",
			conversation_id: "chat_bob",
			timestamp_ms: 1_754_079_100_000,
		}),
	];
	const run2 = await runGoogleMessagesCustom(
		[NEW_CHAT],
		replacementMessages,
		projected,
	);
	const emitted = records(run2.messages, "messages");
	assert.equal(
		emitted.length,
		2,
		"every message from the replacement archive is new relative to the old cursor, and must all be emitted",
	);
	assert.deepEqual(sortedIds(emitted), ["replaced_msg_1", "replaced_msg_2"]);

	// The cursor is carry-forward only (no dropUnseenIds — see index.ts's STATE
	// doc comment: gmcli gives no deletion signal), so the old chat_alice/
	// msg_1 fingerprint is neither required nor asserted gone here; the point
	// under test is that the replacement's own messages are not silently
	// treated as already-seen (which would happen only on an id collision,
	// and a real re-pairing/archive-rebuild is exceedingly unlikely to
	// collide with prior message_ids).
	const cursor = stateFor(run2.messages, "messages") as
		| { fingerprints?: Record<string, string> }
		| undefined;
	assert.ok(
		cursor?.fingerprints?.replaced_msg_1,
		"new archive's messages are recorded into the cursor",
	);
	assert.ok(
		cursor?.fingerprints?.replaced_msg_2,
		"new archive's messages are recorded into the cursor",
	);
});

// ─── STATE ordering: committed only after every RECORD this run has been queued ─

test("STATE is emitted after every messages RECORD this run, never before", async () => {
	const chats = [CHAT_ALICE];
	const messages = [
		msg({ message_id: "msg_1", timestamp_ms: 1_754_071_452_000 }),
		msg({ message_id: "msg_2", timestamp_ms: 1_754_071_453_000 }),
	];
	const run1 = await runGoogleMessagesCustom(chats, messages, {});

	const stateIndex = run1.messages.findIndex(
		(m) => m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(stateIndex >= 0, "expected a messages STATE message");
	const recordIndices = run1.messages
		.map((m, i) => ({ m, i }))
		.filter(({ m }) => m.type === "RECORD" && m.stream === "messages")
		.map(({ i }) => i);
	assert.equal(recordIndices.length, 2);
	for (const recordIndex of recordIndices) {
		assert.ok(
			recordIndex < stateIndex,
			"every messages RECORD must precede the STATE emit that commits this run's cursor",
		);
	}
});

// ─── Coverage accounting: a dropped message must read as a shortfall ──────

test("a message the shape check rejects is considered but NOT covered", async () => {
	// `considered`/`covered` were both `parsed.length`, so the stream reported
	// 100% coverage by construction — it could never report a shortfall no
	// matter what happened. gmcli's own parser accepts any string `body`, but
	// the runtime's shape check rejects a NUL byte (`pdppSafeText`), so this
	// message is weighed and then dropped rather than stored. It must count in
	// `considered` and NOT in `covered`, otherwise a schema drift that discards
	// real messages still shows the source green.
	const chats = [CHAT_ALICE];
	const messages = [
		msg({ message_id: "msg_ok", timestamp_ms: 1_754_071_452_000 }),
		msg({
			message_id: "msg_bad",
			timestamp_ms: 1_754_071_453_000,
			body: `bad${String.fromCharCode(0)}body`,
		}),
	];

	const run = await runGoogleMessagesCustom(chats, messages, {});
	assert.deepEqual(sortedIds(records(run.messages, "messages")), ["msg_ok"]);
	const cursor = stateFor(run.messages, "messages") as {
		fingerprints: Record<string, string>;
	};
	assert.equal(Object.hasOwn(cursor.fingerprints, "msg_bad"), false);
	assert.ok(
		run.messages.some(
			(m) =>
				m.type === "PROGRESS" &&
				m.message === "Saved 1 new or changed message from Google Messages",
		),
	);
	const repaired = await runGoogleMessagesCustom(
		chats,
		messages.map((message) =>
			message.message_id === "msg_bad"
				? { ...message, body: "repaired body" }
				: message,
		),
		projectState(run.messages),
	);
	assert.deepEqual(sortedIds(records(repaired.messages, "messages")), [
		"msg_bad",
	]);

	const coverage = run.messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	);
	assert.ok(coverage, "messages must emit DETAIL_COVERAGE");
	assert.equal(coverage?.considered, 2, "both fetched messages were weighed");
	assert.equal(
		coverage?.covered,
		1,
		"the dropped message must NOT count as covered — this is the shortfall",
	);
});

// ─── Streaming: records leave per conversation, not after the whole archive ─

interface StreamEvent {
	kind: string;
	value: string;
}

function streamingChats(): RawChat[] {
	return [1, 2, 3].map((n) => ({
		conversation_id: `chat_${String(n)}`,
		source_platform: "rcs",
		name: `Chat ${String(n)}`,
		is_group: false,
		// Descending recency pins the read order to chat_1, chat_2, chat_3.
		last_message_time_ms: 1_754_071_605_000 - n * 1000,
	}));
}

async function runCollectStreaming(
	events: StreamEvent[],
	state: Record<string, unknown>,
	failChat?: string,
): Promise<void> {
	const invoke = async (args: readonly string[]) => {
		if (args.includes("chats")) {
			return {
				exitCode: 0,
				stderr: "",
				stdout: JSON.stringify(streamingChats()),
			};
		}
		const chatId = args[args.indexOf("--conv") + 1] ?? "";
		events.push({ kind: "query", value: chatId });
		if (chatId === failChat) {
			throw new Error(`query failed for ${chatId}`);
		}
		const n = chatId.slice(-1);
		return {
			exitCode: 0,
			stderr: "",
			stdout: JSON.stringify([
				msg({
					message_id: `stream_msg_${n}`,
					conversation_id: chatId,
					timestamp_ms: 1_754_071_452_000,
				}),
			]),
		};
	};
	const ctx = {
		state,
		requested: new Map([["messages", {}]]),
		emit: async (message: { cursor?: unknown; type: string }) => {
			events.push({
				kind: message.type,
				value: JSON.stringify(message.cursor ?? ""),
			});
		},
		emitRecord: async (_stream: string, record: { id: string }) => {
			events.push({ kind: "RECORD", value: record.id });
		},
		progress: async () => {},
	};
	await collect(ctx as never, invoke);
}

test("streaming: first conversation's records and STATE are emitted before the last conversation is read", async () => {
	const events: StreamEvent[] = [];
	await runCollectStreaming(events, {});
	const at = (kind: string, value: string) =>
		events.findIndex((e) => e.kind === kind && e.value === value);
	assert.ok(at("RECORD", "stream_msg_1") >= 0);
	assert.ok(
		at("RECORD", "stream_msg_1") < at("query", "chat_3"),
		"chat_1 records must leave before chat_3 is queried",
	);
	const firstState = events.findIndex((e) => e.kind === "STATE");
	assert.ok(firstState > at("RECORD", "stream_msg_1"));
	assert.ok(
		firstState < at("query", "chat_2"),
		"chat_1 progress must be saved before chat_2 is queried",
	);
	assert.deepEqual(
		events.filter((e) => e.kind === "RECORD").map((e) => e.value),
		["stream_msg_1", "stream_msg_2", "stream_msg_3"],
	);
});

test("streaming: failure in conversation N keeps the other records and progress, the next run brings N", async () => {
	const events: StreamEvent[] = [];
	await runCollectStreaming(events, {}, "chat_2");
	assert.deepEqual(
		events.filter((e) => e.kind === "RECORD").map((e) => e.value),
		["stream_msg_1", "stream_msg_3"],
		"only the failed conversation emits no records",
	);
	assert.equal(
		events.some((e) => e.kind === "SKIP_RESULT"),
		false,
		"a skip would make the server drop the saved progress",
	);
	const saved = events.filter((e) => e.kind === "STATE").at(-1);
	assert.ok(saved, "progress must be saved");
	const resumed: StreamEvent[] = [];
	await runCollectStreaming(resumed, {
		messages: JSON.parse(saved.value) as unknown,
	});
	assert.deepEqual(
		resumed.filter((e) => e.kind === "RECORD").map((e) => e.value),
		["stream_msg_2"],
		"the next run emits only the conversation that had not been saved",
	);
});

test("a stored message that gains a picture is sent again", async () => {
	const original = msg({ message_id: "picture", timestamp_ms: 1_754_071_452_000 });
	const first = await runGoogleMessagesCustom([CHAT_ALICE], [original], {});
	assert.equal(records(first.messages, "messages")[0]?.has_media, false);
	const picture = { ...original, media_id: "synthetic-media", mime_type: "image/png" };
	const changed = await runGoogleMessagesCustom([CHAT_ALICE], [picture], projectState(first.messages));
	assert.deepEqual(records(changed.messages, "messages").map(({ id, has_media, mime_type }) => [id, has_media, mime_type]), [["picture", true, "image/png"]]);
	const settled = await runGoogleMessagesCustom([CHAT_ALICE], [picture], projectState(changed.messages));
	assert.deepEqual(records(settled.messages, "messages"), []);
});

test("full refresh replays known messages without inventing a deletion from absence", async () => {
	const a=msg({message_id:"a",timestamp_ms:1_754_071_452_000});
	const b=msg({message_id:"b",timestamp_ms:1_754_071_453_000});
	const first=await runGoogleMessagesCustom([CHAT_ALICE],[a,b],{});
	const prior=projectState(first.messages);
	assert.equal(records((await runGoogleMessagesCustom([CHAT_ALICE],[a,b],prior)).messages,"messages").length,0);
	const refreshed=await runGoogleMessagesCustom([CHAT_ALICE],[a],prior,{},"full_refresh");
	assert.deepEqual(sortedIds(records(refreshed.messages,"messages")),["a"]);
	const state=projectState(refreshed.messages);
	assert.deepEqual(sortedIds(records((await runGoogleMessagesCustom([CHAT_ALICE],[a,b],state)).messages,"messages")),["b"]);
	assert.ok(!refreshed.messages.some(m=>m.type==="RECORD"&&m.op==="delete"));
});
