// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A listed conversation whose detail answers 404 across runs. A 404 does not
// fail the run, but it is not proof the conversation is gone: the messages
// stream keeps a retry obligation in its cursor and fetches the conversation
// again on every later run, whatever the watermark, until a run reads its
// detail cleanly. Nothing else ends the obligation.

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	NO_DETAIL_WAITS,
	readConversationDetail,
} from "./__fixtures__/empty-conversation-details.ts";
import { NOT_FOUND_GUARD_MIN_DETAILS } from "./detail-not-found.ts";
import {
	NOT_FOUND_ID_MAX_LENGTH,
	NOT_FOUND_TRACKED_MAX,
	runConversationsAndMessagesStreams,
	type StreamDeps,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ChatGptApi,
	ChatGptFetchResult,
	ConversationListItem,
} from "./types.ts";

function listItem(id: string, updateTimeIso: string): ConversationListItem {
	const updateTime = Date.parse(updateTimeIso) / 1000;
	return {
		id,
		title: `Conversation ${id}`,
		create_time: updateTime - 1000,
		update_time: updateTime,
		is_archived: false,
		is_starred: false,
		workspace_id: null,
		current_node: `${id}-m0`,
		gizmo_id: null,
	};
}

/** ChatGPT's search page size (CONVERSATION_PAGE_SIZE in index.ts). */
const SEARCH_PAGE_SIZE = 30;

interface RunSetup {
	/** What the search listing returns. */
	search: ConversationListItem[];
	/** What the primary offset listing returns; empty by default. */
	primary?: ConversationListItem[];
	/**
	 * The detail status for an id; 200 serves a one-message detail and
	 * "incomplete" a 200 with no mapping.
	 */
	status: (id: string) => number | "incomplete";
	/** Search pages from this cursor on answer a 200 with no items list. */
	malformedSearchFrom?: number;
}

interface RunResult {
	detailReads: string[];
	messageConversations: string[];
	conversationRecords: string[];
	protocolMessages: EmittedMessage[];
	state: CollectContext["state"];
}

function makeApi(setup: RunSetup, detailReads: string[]): ChatGptApi {
	return {
		auth: (): Promise<never> =>
			Promise.reject(new Error("auth not used in fake")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				if (
					setup.malformedSearchFrom !== undefined &&
					cursor >= setup.malformedSearchFrom
				) {
					return Promise.resolve({ status: 200, json: {} });
				}
				// The connector asks for SEARCH_PAGE_SIZE rows per cursor page.
				return Promise.resolve({
					status: 200,
					json: {
						items: setup.search.slice(cursor, cursor + SEARCH_PAGE_SIZE),
						total: cursor === 0 ? setup.search.length + 1 : setup.search.length,
					},
				});
			}
			if (path.startsWith("/conversations?")) {
				const offset = Number(
					new URLSearchParams(path.split("?")[1]).get("offset"),
				);
				const primary = setup.primary ?? [];
				return Promise.resolve({
					status: 200,
					json: {
						items: offset === 0 ? primary : [],
						total: primary.length,
					},
				});
			}
			const id = decodeURIComponent(path.slice("/conversation/".length));
			detailReads.push(id);
			const status = setup.status(id);
			if (status === "incomplete") {
				return Promise.resolve({ status: 200, json: { id } });
			}
			return Promise.resolve(
				status === 200 ? readConversationDetail(path) : { status, json: null },
			);
		},
	};
}

/** One run with both streams; the state it would hand the next run. */
async function run(
	setup: RunSetup,
	state: CollectContext["state"],
	extra: Partial<StreamDeps> = {},
): Promise<RunResult> {
	const harness = makeRecordingEmit(validateRecord);
	const detailReads: string[] = [];
	const deps: StreamDeps = {
		api: makeApi(setup, detailReads),
		sleep: (): Promise<void> => Promise.resolve(),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		...extra,
	};
	await runConversationsAndMessagesStreams(deps, state, {
		detailPacing: NO_DETAIL_WAITS,
	});
	const next: CollectContext["state"] = { ...state };
	for (const message of harness.protocolMessages) {
		if (message.type === "STATE") {
			next[message.stream] = message.cursor;
		}
	}
	return {
		detailReads,
		messageConversations: [
			...new Set(
				harness.emitted
					.filter((r) => r.stream === "messages")
					.map((r) => String(r.data.conversation_id)),
			),
		].sort(),
		conversationRecords: harness.emitted
			.filter((record) => record.stream === "conversations")
			.map((record) => String(record.data.id)),
		protocolMessages: harness.protocolMessages,
		state: next,
	};
}

function messagesCoverage(
	result: RunResult,
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return result.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	);
}

/** The run read `read` of `considered` conversations and requires no other. */
function assertCovered(
	result: RunResult,
	read: string[],
	considered: number,
): void {
	const coverage = messagesCoverage(result);
	assert.deepEqual([...(coverage?.required_keys ?? [])].sort(), read);
	assert.deepEqual([...(coverage?.hydrated_keys ?? [])].sort(), read);
	assert.equal(coverage?.considered, considered);
	assert.equal(coverage?.covered, read.length);
}

/** Ids the messages cursor still owes a detail read after a 404. */
function owedIds(state: CollectContext["state"]): string[] {
	const cursor = state.messages as { detail_not_found?: unknown } | undefined;
	const owed = cursor?.detail_not_found;
	if (Array.isArray(owed)) return owed.map(String).sort();
	return owed && typeof owed === "object" ? Object.keys(owed).sort() : [];
}

function listOf(count: number): ConversationListItem[] {
	return Array.from({ length: count }, (_, index) =>
		listItem(
			`conv-${String(index).padStart(3, "0")}`,
			new Date(Date.UTC(2026, 3, 22, 0, index)).toISOString(),
		),
	);
}

const LIST = [
	listItem("conv-A", "2026-04-22T09:00:00Z"),
	listItem("conv-B", "2026-04-22T10:00:00Z"),
	listItem("conv-C", "2026-04-22T11:00:00Z"),
];

test("an unreadable changed conversation keeps its prior detailed record", async () => {
	const first = await run({ search: LIST, status: () => 200 }, {});
	assert.ok(first.conversationRecords.includes("conv-A"));
	const changed = [
		{
			...listItem("conv-A", "2026-04-23T09:00:00Z"),
			create_time: LIST[0]?.create_time ?? null,
		},
		listItem("conv-D", "2026-04-23T10:00:00Z"),
		listItem("conv-E", "2026-04-23T11:00:00Z"),
	];
	const second = await run({
		search: changed,
		status: (id) => id === "conv-D" ? 200 : 422,
	}, first.state);
	assert.ok(second.conversationRecords.includes("conv-D"));
	assert.ok(!second.conversationRecords.includes("conv-A"));
	// A conversation that began after the last sync cannot replace anything.
	assert.ok(second.conversationRecords.includes("conv-E"));
	for (const id of ["conv-A", "conv-E"]) {
		assert.ok(second.protocolMessages.some((message) =>
			message.type === "DETAIL_GAP" && message.stream === "messages" &&
			message.record_key === id,
		));
	}
});

test("detail 404: a conversation that answers 404 and then a healthy detail on the next run gets its messages", async () => {
	// Two conversations answer 404 on the first run; the watermark passes both.
	const first = await run(
		{
			search: LIST,
			status: (id) => (id === "conv-A" ? 200 : 404),
		},
		{},
	);
	assert.deepEqual(first.messageConversations, ["conv-A"]);
	assert.deepEqual(owedIds(first.state), ["conv-B", "conv-C"]);
	assertCovered(first, ["conv-A"], 3);

	// The next run lists nothing new; the source answers every detail again.
	const second = await run({ search: LIST, status: () => 200 }, first.state);
	assert.deepEqual(second.detailReads.sort(), ["conv-B", "conv-C"]);
	assert.deepEqual(second.messageConversations, ["conv-B", "conv-C"]);
	assert.deepEqual(owedIds(second.state), []);
	const coverage = messagesCoverage(second);
	assert.deepEqual([...(coverage?.hydrated_keys ?? [])].sort(), [
		"conv-B",
		"conv-C",
	]);
	assert.equal(coverage?.covered, coverage?.considered);
});

test("detail 404: a conversation that answers 404 on any number of runs stays owed and a later healthy run gets its messages", async () => {
	const notFound: RunSetup = {
		search: LIST,
		status: (id) => (id === "conv-B" ? 404 : 200),
	};
	let state: CollectContext["state"] = {};
	for (let attempt = 0; attempt < 5; attempt += 1) {
		const result = await run(notFound, state);
		assert.deepEqual(
			result.detailReads.includes("conv-B"),
			true,
			`run ${attempt + 1} fetches the owed conversation again`,
		);
		assert.deepEqual(owedIds(result.state), ["conv-B"]);
		assertCovered(
			result,
			attempt === 0 ? ["conv-A", "conv-C"] : [],
			attempt === 0 ? 3 : 1,
		);
		state = result.state;
	}

	const healthy = await run({ search: LIST, status: () => 200 }, state);
	assert.deepEqual(healthy.detailReads, ["conv-B"]);
	assert.deepEqual(healthy.messageConversations, ["conv-B"]);
	assert.deepEqual(owedIds(healthy.state), []);
});

test("detail 404: a run that only retries owed conversations and gets 404 twice keeps them owed for a healthy run", async () => {
	const setup: RunSetup = {
		search: LIST,
		status: (id) => (id === "conv-A" ? 200 : 404),
	};
	const first = await run(setup, {});
	assert.deepEqual(owedIds(first.state), ["conv-B", "conv-C"]);
	// Nothing new is listed; the only details are the two owed retries, both 404.
	const second = await run(setup, first.state);
	const third = await run(setup, second.state);
	assert.deepEqual(third.detailReads.sort(), ["conv-B", "conv-C"]);
	assert.deepEqual(owedIds(third.state), ["conv-B", "conv-C"]);

	const healthy = await run({ search: LIST, status: () => 200 }, third.state);
	assert.deepEqual(healthy.detailReads.sort(), ["conv-B", "conv-C"]);
	assert.deepEqual(healthy.messageConversations, ["conv-B", "conv-C"]);
	assert.deepEqual(owedIds(healthy.state), []);
});

test("detail 404: a 410 is owed like a 404, not given up", async () => {
	const first = await run(
		{ search: LIST, status: (id) => (id === "conv-B" ? 410 : 200) },
		{},
	);
	assert.deepEqual(owedIds(first.state), ["conv-B"]);
	assertCovered(first, ["conv-A", "conv-C"], 3);

	const second = await run({ search: LIST, status: () => 200 }, first.state);
	assert.deepEqual(second.messageConversations, ["conv-B"]);
	assert.deepEqual(owedIds(second.state), []);
});

test("detail 404: an owed conversation a complete listing no longer lists is still fetched and recovered", async () => {
	const first = await run(
		{
			search: LIST,
			primary: LIST,
			status: (id) => (id === "conv-B" ? 404 : 200),
		},
		{},
	);
	assert.deepEqual(owedIds(first.state), ["conv-B"]);

	// The listing is not an inventory: project, archived or other-workspace
	// conversations can be missing from it and still read.
	const remaining = LIST.filter((c) => c.id !== "conv-B");
	const second = await run(
		{ search: remaining, primary: remaining, status: () => 200 },
		first.state,
	);
	assert.deepEqual(second.detailReads, ["conv-B"]);
	assert.deepEqual(second.messageConversations, ["conv-B"]);
	assert.deepEqual(owedIds(second.state), []);
	const coverage = messagesCoverage(second);
	assert.deepEqual(coverage?.hydrated_keys, ["conv-B"]);
	assert.equal(coverage?.covered, coverage?.considered);
});

test("detail 404: 404, 404, a 200 with no mapping, then 404 keeps the conversation owed", async () => {
	const statuses: Array<number | "incomplete"> = [404, 404, "incomplete", 404];
	let state: CollectContext["state"] = {};
	for (const status of statuses) {
		const result = await run(
			{ search: LIST, status: (id) => (id === "conv-B" ? status : 200) },
			state,
		);
		assert.deepEqual(
			owedIds(result.state),
			["conv-B"],
			`after a ${status} the conversation is still owed`,
		);
		state = result.state;
	}
	const healthy = await run({ search: LIST, status: () => 200 }, state);
	assert.deepEqual(healthy.messageConversations, ["conv-B"]);
	assert.deepEqual(owedIds(healthy.state), []);
});

test("detail 404: above NOT_FOUND_TRACKED_MAX the run drops the first in turn and says how many", async () => {
	const list = listOf(NOT_FOUND_TRACKED_MAX + 15);
	const notFound = new Set(
		list.slice(0, NOT_FOUND_TRACKED_MAX + 10).map((c) => c.id),
	);
	const said: string[] = [];
	const result = await run(
		{ search: list, status: (id) => (notFound.has(id) ? 404 : 200) },
		{},
		{
			progress: (message) => {
				said.push(message);
				return Promise.resolve();
			},
		},
	);
	assert.equal(result.messageConversations.length, 5);
	assert.equal(owedIds(result.state).length, NOT_FOUND_TRACKED_MAX);
	assert.ok(
		said.includes(
			"10 chats that ChatGPT lists but can't open will not be tried again",
		),
		said.join(" | "),
	);
});

test("detail 404: a run whose every detail answers 404 fails instead of reporting no messages", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const deps: StreamDeps = {
		api: makeApi(
			{ search: listOf(NOT_FOUND_GUARD_MIN_DETAILS), status: () => 404 },
			[],
		),
		sleep: (): Promise<void> => Promise.resolve(),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	await assert.rejects(
		runConversationsAndMessagesStreams(
			deps,
			{},
			{
				detailPacing: NO_DETAIL_WAITS,
			},
		),
		/every conversation detail .* answered http 404/,
	);
	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "STATE" && m.stream === "messages",
		),
		false,
		"the watermark does not advance past conversations it could not read",
	);
});

test("detail 404: three owed retries that all answer 404 do not trip the account guard", async () => {
	const list = [...LIST, listItem("conv-D", "2026-04-22T12:00:00Z")];
	const first = await run(
		{ search: list, status: (id) => (id === "conv-A" ? 200 : 404) },
		{},
	);
	assert.deepEqual(owedIds(first.state), ["conv-B", "conv-C", "conv-D"]);
	const second = await run({ search: list, status: () => 404 }, first.state);
	assert.deepEqual(second.detailReads.sort(), ["conv-B", "conv-C", "conv-D"]);
	assert.deepEqual(owedIds(second.state), ["conv-B", "conv-C", "conv-D"]);
});

test("detail 404: the cursor keeps only the owed ids, never a title or other list-item text", async () => {
	const hugeTitle = "t".repeat(800_000);
	const list = LIST.map((c) =>
		c.id === "conv-B"
			? {
					...c,
					title: hugeTitle,
					gizmo_id: "g-list-item-gizmo",
					workspace_id: "ws-list-item-workspace",
				}
			: c,
	);
	const first = await run(
		{ search: list, status: (id) => (id === "conv-B" ? 404 : 200) },
		{},
	);
	const cursor = first.state.messages as { detail_not_found?: unknown };
	assert.deepEqual(cursor.detail_not_found, ["conv-B"]);
	const serialized = JSON.stringify(first.state.messages);
	for (const text of [
		"Conversation conv-B",
		"g-list-item-gizmo",
		"ws-list-item-workspace",
		"conv-B-m0",
		"ttttt",
	]) {
		assert.equal(serialized.includes(text), false, `STATE holds ${text}`);
	}
	assert.ok(
		serialized.length < 1_000,
		`an 800,000-character title left a ${serialized.length}-byte cursor`,
	);
});

test("detail 404: an id longer than NOT_FOUND_ID_MAX_LENGTH is not kept and does not fail the run", async () => {
	const longId = `conv-${"x".repeat(NOT_FOUND_ID_MAX_LENGTH)}`;
	const list = [...LIST, listItem(longId, "2026-04-22T12:00:00Z")];
	const result = await run(
		{ search: list, status: (id) => (id === longId ? 404 : 200) },
		{},
	);
	assert.deepEqual(owedIds(result.state), []);
	assertCovered(result, ["conv-A", "conv-B", "conv-C"], 4);
});

/** The state a healthy run over LIST leaves, with `messages` fields added. */
async function stateAfterHealthyRun(
	messages: Record<string, unknown>,
): Promise<CollectContext["state"]> {
	const healthy = await run({ search: LIST, status: () => 200 }, {});
	return {
		...healthy.state,
		messages: {
			...(healthy.state.messages as Record<string, unknown>),
			...messages,
		},
	};
}

test("detail 404: a cursor written with n, first_seen and item keeps its ids owed and drops the rest", async () => {
	const written = await stateAfterHealthyRun({
		detail_not_found: {
			"conv-B": {
				n: 2,
				first_seen: "2026-04-20T00:00:00.000Z",
				item: { id: "conv-B", title: "Conversation conv-B", update_time: 1 },
			},
		},
	});
	const stillGone = await run(
		{ search: LIST, status: (id) => (id === "conv-B" ? 404 : 200) },
		written,
	);
	assert.deepEqual(stillGone.detailReads, ["conv-B"]);
	assert.deepEqual(
		(stillGone.state.messages as { detail_not_found?: unknown })
			.detail_not_found,
		["conv-B"],
	);
	assert.equal(
		JSON.stringify(stillGone.state.messages).includes("Conversation conv-B"),
		false,
	);

	const healthy = await run({ search: LIST, status: () => 200 }, written);
	assert.deepEqual(healthy.detailReads, ["conv-B"]);
	assert.deepEqual(healthy.messageConversations, ["conv-B"]);
	assert.deepEqual(owedIds(healthy.state), []);
});

test("detail 404: a cursor with no detail_not_found field owes nothing", async () => {
	const state = await stateAfterHealthyRun({});
	assert.equal(
		"detail_not_found" in (state.messages as Record<string, unknown>),
		false,
	);
	const result = await run({ search: LIST, status: () => 200 }, state);
	assert.deepEqual(result.detailReads, []);
	assert.deepEqual(owedIds(result.state), []);
});

test("detail 404: a truncated messages listing still reports the owed conversations as skipped", async () => {
	const written = await stateAfterHealthyRun({
		detail_not_found: ["conv-owed"],
	});
	const listed = listOf(SEARCH_PAGE_SIZE);
	const result = await run(
		{
			// 30 healthy conversations, then a malformed second page.
			search: [...listed, listItem("conv-later", "2026-04-23T00:00:00Z")],
			malformedSearchFrom: SEARCH_PAGE_SIZE,
			status: (id) => (id === "conv-owed" ? 404 : 200),
		},
		{ messages: written.messages },
		{ requested: new Map([["messages", { name: "messages" }]]) },
	);
	assert.ok(result.detailReads.includes("conv-owed"));
	assert.deepEqual(owedIds(result.state), ["conv-owed"]);
	const coverage = messagesCoverage(result);
	assert.equal(coverage?.considered, 1);
	assertCovered(result, [], 1);
});
