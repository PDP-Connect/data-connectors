// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /conversations/batch` returns a conversation's full mapping.
 * `GET /conversation/{id}` returns a shorter view of the same conversation:
 * the hidden nodes (system and context messages) are left out and the kept
 * nodes' parents are relinked across them, with nothing in the response to
 * say so. The fixture is one real conversation's pair of responses,
 * structure only (ids, text and times are synthetic): 18 nodes from the batch,
 * 3 from the single read.
 *
 * A conversation the detail lane reads on its own (its lane batch failed or
 * omitted it, or the run cap left it outside every batch) used the single
 * read and emitted 2 of its 17 messages. It must instead come from a batch of
 * its own, or be reported incomplete.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	runMessagesAndConversationsWithDetail,
	type StreamDeps,
	setChatGptDiagnosticSink,
} from "./index.ts";
import { buildConversationRecord, type ConversationDetail } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ChatGptApi,
	ChatGptFetchResult,
	ChatGptJson,
	ConversationListItem,
} from "./types.ts";

const fixture = JSON.parse(
	readFileSync(
		new URL(
			"./__fixtures__/conversation-batch-vs-single.json",
			import.meta.url,
		),
		"utf8",
	),
) as { batch: ChatGptJson; single: ChatGptJson };

const CONVERSATION_ID = "conversation-scrubbed";
const BATCH_MESSAGES = 17;
const SINGLE_MESSAGES = 2;

const diagnostics: string[] = [];
beforeEach(() => {
	diagnostics.length = 0;
	setChatGptDiagnosticSink((line) => diagnostics.push(line));
});
afterEach(() => setChatGptDiagnosticSink(undefined));

const conversation: ConversationListItem = {
	id: CONVERSATION_ID,
	title: "Synthetic conversation",
	create_time: 1_760_000_000,
	update_time: 1_760_000_100,
	current_node: "node-17",
};

const batchDetail = (): ChatGptFetchResult => ({
	status: 200,
	json: structuredClone(fixture.batch),
});
const singleDetail = (): ChatGptFetchResult => ({
	status: 200,
	json: structuredClone(fixture.single),
});

/**
 * Runs the detail lane for the fixture conversation. The first batch request
 * is the lane's (`laneBatch`); a later request for this id alone is the
 * per-conversation read (`ownBatch`).
 */
async function runDetail({
	laneBatch,
	ownBatch,
	single = singleDetail,
}: {
	laneBatch: (ids: readonly string[]) => ChatGptFetchResult[];
	ownBatch: () => ChatGptFetchResult[];
	single?: () => ChatGptFetchResult;
}) {
	const harness = makeRecordingEmit(validateRecord);
	const batchCalls: string[][] = [];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			return Promise.resolve(single());
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls.push([...ids]);
			return Promise.resolve(
				ids.length === 1 && batchCalls.length > 1 ? ownBatch() : laneBatch(ids),
			);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[conversation],
		async (c: ConversationListItem, detail: ConversationDetail | null) => {
			await deps.emitRecord(
				"conversations",
				buildConversationRecord(c, detail),
			);
		},
		{ random: () => 0, sleep: () => undefined },
	);
	const messages = harness.emitted.filter((r) => r.stream === "messages");
	const gaps = harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP");
	return { batchCalls, coverage, fetches, gaps, messages };
}

test("fixture: the single read is the batch detail without its hidden nodes", () => {
	const batchNodes = Object.keys(fixture.batch.mapping ?? {});
	const singleNodes = Object.keys(fixture.single.mapping ?? {});
	assert.equal(batchNodes.length, 18);
	assert.equal(singleNodes.length, 3);
	assert.ok(singleNodes.every((id) => batchNodes.includes(id)));
	assert.equal(fixture.single.sectioned_conversation, null);
	assert.equal(fixture.single.context_truncation_continuation, null);
});

test("a conversation the lane batch omits comes from a batch of its own, whole", async () => {
	const run = await runDetail({
		laneBatch: () => [],
		ownBatch: () => [batchDetail()],
	});
	assert.equal(run.messages.length, BATCH_MESSAGES);
	assert.deepEqual(
		run.fetches,
		[],
		"the single read is never the message source",
	);
	assert.deepEqual(run.coverage.hydratedKeys, [CONVERSATION_ID]);
	assert.deepEqual(run.gaps, []);
});

test("a conversation whose lane batch failed comes from a batch of its own, whole", async () => {
	let laneCalls = 0;
	const run = await runDetail({
		laneBatch: () => {
			laneCalls += 1;
			throw new Error("chatgpt_batch_detail_unavailable: status=500");
		},
		ownBatch: () => [batchDetail()],
	});
	assert.equal(laneCalls, 1);
	assert.equal(run.messages.length, BATCH_MESSAGES);
	assert.notEqual(run.messages.length, SINGLE_MESSAGES);
	assert.deepEqual(run.fetches, []);
	assert.deepEqual(run.coverage.hydratedKeys, [CONVERSATION_ID]);
});

test("a conversation no batch returns is reported incomplete, not emitted from the single read", async () => {
	const run = await runDetail({
		laneBatch: () => [],
		ownBatch: () => [],
	});
	assert.deepEqual(run.fetches, [`/conversation/${CONVERSATION_ID}`]);
	assert.equal(run.messages.length, 0, "no message from the short view");
	assert.deepEqual(run.coverage.hydratedKeys, []);
	assert.deepEqual(run.coverage.gapKeys, [CONVERSATION_ID]);
	assert.equal(run.gaps.length, 1);
	const gap = run.gaps[0] as {
		record_key?: string;
		detail_locator?: { incomplete_reason?: string };
	};
	assert.equal(gap.record_key, CONVERSATION_ID);
	assert.equal(
		gap.detail_locator?.incomplete_reason,
		"detail_full_history_unavailable",
	);
	assert.ok(
		diagnostics.some((line) => line.startsWith("full_history_unavailable: ")),
	);
});

test("a conversation no batch returns and the single read cannot find is skipped as gone", async () => {
	const run = await runDetail({
		laneBatch: () => [],
		ownBatch: () => [],
		single: () => ({ status: 404, json: null }),
	});
	assert.equal(run.messages.length, 0);
	assert.deepEqual(run.coverage.notFoundKeys, [CONVERSATION_ID]);
	assert.deepEqual(run.gaps, []);
});
