// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { NO_DETAIL_WAITS } from "./__fixtures__/empty-conversation-details.ts";
import { makePagingApi } from "./__fixtures__/paging-conversation-api.ts";
import {
	ChatGptRecoverableRetryExhaustedError,
	runConversationsAndMessagesStreams,
	runCustomGptsStream,
	runSharedConversationsStream,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ChatGptApi,
	ChatGptFetchResult,
	ChatGptNode,
	ConversationListItem,
} from "./types.ts";

// Same list rows, detail documents and recording emit setup as cursor.test.ts.
function makeDetail(convoId: string, messageCount: number): ChatGptFetchResult {
	const mapping: Record<string, ChatGptNode> = {};
	const rootId = `${convoId}-root`;
	const ids: string[] = [];
	for (let i = 0; i < messageCount; i += 1) {
		ids.push(`${convoId}-m${i}`);
	}

	// Root has no `message` (synthetic; extractMessage returns null → skipped).
	mapping[rootId] = {
		id: rootId,
		parent: null,
		children: ids.slice(0, 1),
	};
	for (let i = 0; i < ids.length; i += 1) {
		const id = ids[i];
		if (!id) {
			continue;
		}
		const next = ids[i + 1];
		mapping[id] = {
			id,
			parent: i === 0 ? rootId : (ids[i - 1] ?? rootId),
			children: next ? [next] : [],
			message: {
				id,
				author: { role: i % 2 === 0 ? "user" : "assistant" },
				content: { content_type: "text", parts: [`msg ${i}`] },
				create_time: 1_700_000_000 + i,
				metadata: {},
			},
		};
	}

	return {
		status: 200,
		json: {
			conversation_id: convoId,
			title: `Conversation ${convoId}`,
			current_node: ids.at(-1) ?? rootId,
			create_time: 1_700_000_000,
			update_time: 1_700_001_000,
			mapping,
		},
	};
}

function makeListItem(
	convoId: string,
	updateTimeIso: string,
): ConversationListItem {
	const updateTime = Date.parse(updateTimeIso) / 1000;
	return {
		id: convoId,
		title: `Conversation ${convoId}`,
		create_time: updateTime - 1000,
		update_time: updateTime,
		is_archived: false,
		is_starred: false,
		workspace_id: null,
		current_node: `${convoId}-m1`,
		gizmo_id: null,
	};
}

const history = Array.from({ length: 8 }, (_, index) =>
	makeListItem(
		`fixture-${index}`,
		new Date(Date.UTC(2026, 3, 22, 10, 40 - index)).toISOString(),
	),
);
const expected = history.map(({ id }) => id).sort();
const lastCursor = (messages: readonly EmittedMessage[]) => {
	const state = messages.findLast(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(state?.type === "STATE", "conversation STATE emitted");
	return state.cursor as Record<string, unknown>;
};

async function run(state: Record<string, unknown>, failPageThree = false) {
	const fixture = makePagingApi({
		list: () => [],
		detail: (id) => makeDetail(id, 2),
	});
	const offsets: number[] = [];
	const api: ChatGptApi = {
		...fixture,
		async fetch(path, options) {
			if (!path.startsWith("/conversations?"))
				return fixture.fetch(path, options);
			const offset = Number(
				new URLSearchParams(path.split("?")[1]).get("offset"),
			);
			assert.ok(offsets.length < 100, "primary fixture must exhaust");
			offsets.push(offset);
			if (failPageThree && offset === 4) {
				throw new ChatGptRecoverableRetryExhaustedError(
					"fixture retry budget exhausted",
					{
						class: "rate_limited",
						httpStatus: 429,
					},
				);
			}
			return {
				status: 200,
				json: {
					items: history.slice(offset, offset + 2),
					total: history.length,
				},
			};
		},
	};
	const harness = makeRecordingEmit(validateRecord);
	await runConversationsAndMessagesStreams(
		{
			api,
			sleep: () => Promise.resolve(),
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: () => Promise.resolve(),
			requested: new Map([["conversations", { name: "conversations" }]]),
		},
		state,
		{ detailPacing: NO_DETAIL_WAITS },
	);
	return {
		offsets,
		cursor: lastCursor(harness.protocolMessages),
		ids: harness.emitted
			.filter((row) => row.stream === "conversations")
			.map((row) => String(row.data.id)),
		coverage: harness.protocolMessages.find(
			(m) => m.type === "DETAIL_COVERAGE" && m.stream === "conversations",
		),
	};
}

test("ChatGPT conversation history drains four primary pages and a page-three retry converges", async () => {
	const complete = await run({});
	assert.deepEqual(
		complete.offsets,
		[0, 2, 4, 6, 8, 8],
		"primary confirms exhaustion",
	);
	assert.deepEqual([...complete.ids].sort(), expected);
	assert.equal(complete.cursor.backfill, undefined);
	assert.equal(complete.cursor.primary_backfill, undefined);
	assert.ok(complete.coverage?.type === "DETAIL_COVERAGE");
	assert.equal(complete.coverage.considered, expected.length);
	assert.equal(complete.coverage.covered, expected.length);

	const stopped = await run({}, true);
	assert.deepEqual(stopped.offsets.slice(0, 3), [0, 2, 4]);
	assert.ok(
		stopped.offsets.slice(2).every((offset) => offset === 4),
		"retries cannot advance past the failed page",
	);
	assert.equal(stopped.coverage, undefined);
	assert.equal(
		stopped.cursor.last_update_time,
		null,
		"unread rows cannot advance the first-run watermark",
	);
	assert.ok(
		stopped.cursor.primary_backfill,
		"the primary page checkpoint is retained",
	);

	const resumed = await run({ conversations: stopped.cursor });
	assert.ok(
		resumed.offsets.includes(6),
		"reopen reaches the previously unread fourth page",
	);
	assert.deepEqual(
		[...stopped.ids, ...resumed.ids].sort(),
		expected,
		"each ID appears once across both runs",
	);
	assert.deepEqual(resumed.cursor, complete.cursor);
});

test("owned lists follow a documented next page after an empty page", async () => {
	const calls: string[] = [];
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: async () => {
			throw new Error("unexpected auth");
		},
		fetch: async (path = "") => {
			calls.push(path);
			if (path.includes("gizmos")) {
				return {
					status: 200,
					json: path.includes("cursor=next")
						? {
								items: [{ id: "g-later", display_name: "Later GPT" }],
								cursor: null,
							}
						: { items: [], cursor: "next" },
				};
			}
			return {
				status: 200,
				json: path.includes("offset=100")
					? {
							items: [
								{
									share_id: "s-later",
									conversation_id: "c-later",
									title: "Later share",
									create_time: 1700000000,
								},
							],
							total: 101,
						}
					: { items: [], total: 101 },
			};
		},
	};
	const deps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: async () => {},
		requested: new Map(),
	};
	await runCustomGptsStream(deps);
	await runSharedConversationsStream(deps);
	assert.deepEqual(
		calls.map((path) => new URL(path, "https://example.test").pathname),
		[
			"/gizmos/mine",
			"/gizmos/mine",
			"/shared_conversations",
			"/shared_conversations",
		],
	);
	assert.deepEqual(
		harness.emitted.map((record) => record.stream),
		["custom_gpts", "shared_conversations"],
	);
});

test("a custom GPT page that repeats IDs is retryable and never checkpoints", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let calls = 0;
	const api: ChatGptApi = {
		auth: async () => {
			throw new Error("unexpected auth");
		},
		fetch: async () => ({
			status: 200,
			json: {
				items: [{ id: "g-only", display_name: "Only GPT" }],
				cursor: ++calls === 1 ? "next" : null,
			},
		}),
	};
	await runCustomGptsStream({
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: async () => {},
		requested: new Map(),
	});
	assert.equal(harness.emitted.length, 1);
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(
		typeof skip.recovery_hint === "object" && skip.recovery_hint.retryable,
		true,
	);
	assert.ok(
		harness.protocolMessages.every(
			(message) =>
				message.type !== "STATE" && message.type !== "DETAIL_COVERAGE",
		),
	);
});

function ownedListHarness(fetch: ChatGptApi["fetch"]) {
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: async () => {
			throw new Error("unexpected auth");
		},
		fetch,
	};
	return {
		harness,
		deps: {
			api,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: async () => {},
			requested: new Map(),
		},
	};
}

function assertOwnedListRetry(messages: EmittedMessage[]) {
	const skip = messages.find((message) => message.type === "SKIP_RESULT");
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(skip.reason, "owned_list_stalled");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" || message.type === "DETAIL_COVERAGE",
		),
		false,
	);
}

const gptForOwnedList = (id: string) => ({ id, display_name: id });
const shareForOwnedList = (id: string) => ({
	share_id: id,
	conversation_id: `c-${id}`,
	title: id,
	create_time: 1_700_000_000,
});

test("owned-list shared malformed totals retry without pruning; absent total remains supported", async () => {
	const prior = ownedListHarness(async () => ({
		status: 200,
		json: { items: [shareForOwnedList("a"), shareForOwnedList("b")], total: 2 },
	}));
	await runSharedConversationsStream(prior.deps);
	const state = prior.harness.protocolMessages.find(
		(message) => message.type === "STATE",
	);
	assert.ok(state?.type === "STATE");
	await Promise.all(
		["2", -1, 1.5, null].map(async (total) => {
			const { harness, deps } = ownedListHarness(async () => ({
				status: 200,
				// Deliberately malformed provider reply.
				json: {
					items: [shareForOwnedList("a"), shareForOwnedList("c")],
					total: total as unknown as number,
				},
			}));
			await runSharedConversationsStream(deps, {
				shared_conversations: state.cursor,
			});
			assert.deepEqual(
				harness.emitted.map(({ data }) => data.id),
				["c"],
			);
			assertOwnedListRetry(harness.protocolMessages);
		}),
	);
	const legacy = ownedListHarness(async () => ({
		status: 200,
		json: { items: [shareForOwnedList("a"), shareForOwnedList("c")] },
	}));
	await runSharedConversationsStream(legacy.deps, {
		shared_conversations: state.cursor,
	});
	assert.deepEqual(
		legacy.harness.emitted.map(({ data }) => data.id),
		["c"],
	);
	assert.ok(
		legacy.harness.protocolMessages.some((message) => message.type === "STATE"),
	);
	assert.ok(
		legacy.harness.protocolMessages.every(
			(message) => message.type !== "SKIP_RESULT",
		),
	);
});

test("owned-list mixed terminal GPT page keeps readable records but retries", async () => {
	const { harness, deps } = ownedListHarness(async () => ({
		status: 200,
		json: {
			items: [gptForOwnedList("g-a"), { display_name: "missing id" }],
			cursor: null,
		},
	}));
	await runCustomGptsStream(deps);
	assert.deepEqual(
		harness.emitted.map(({ data }) => data.id),
		["g-a"],
	);
	assertOwnedListRetry(harness.protocolMessages);
});

test("owned-list mixed terminal shared page keeps readable records but retries", async () => {
	const { harness, deps } = ownedListHarness(async () => ({
		status: 200,
		json: {
			items: [shareForOwnedList("a"), { title: "missing id" }],
			total: 1,
		},
	}));
	await runSharedConversationsStream(deps);
	assert.deepEqual(
		harness.emitted.map(({ data }) => data.id),
		["a"],
	);
	assertOwnedListRetry(harness.protocolMessages);
});

test("owned-list malformed GPT continuation retains the valid prefix and retries", async () => {
	const { harness, deps } = ownedListHarness(async () => ({
		status: 200,
		json: {
			items: [gptForOwnedList("g-a")],
			// The mock intentionally violates the provider's typed response.
			cursor: { next: "b" } as unknown as string,
		},
	}));
	await runCustomGptsStream(deps);
	assert.deepEqual(
		harness.emitted.map(({ data }) => data.id),
		["g-a"],
	);
	assertOwnedListRetry(harness.protocolMessages);
});

test("owned-list fresh GPT tokens do not excuse consecutive empty pages", async () => {
	let calls = 0;
	const { harness, deps } = ownedListHarness(async () => {
		calls += 1;
		return {
			status: 200,
			json: {
				items: calls === 1 ? [gptForOwnedList("g-a")] : [],
				cursor: calls < 5 ? `next-${calls}` : null,
			},
		};
	});
	await runCustomGptsStream(deps);
	assert.equal(calls, 3);
	assert.deepEqual(
		harness.emitted.map(({ data }) => data.id),
		["g-a"],
	);
	assertOwnedListRetry(harness.protocolMessages);
});

test("owned-list shared offset reaching total does not replace proof of distinct shares", async () => {
	const a = shareForOwnedList("a"),
		b = shareForOwnedList("b"),
		c = shareForOwnedList("c");
	const first = ownedListHarness(async () => ({
		status: 200,
		json: { items: [a, b, c], total: 3 },
	}));
	await runSharedConversationsStream(first.deps);
	const prior = first.harness.protocolMessages.find(
		(message) => message.type === "STATE",
	);
	assert.ok(prior?.type === "STATE");
	const offsets: string[] = [];
	const { harness, deps } = ownedListHarness(async (path = "") => {
		const offset =
			new URL(path, "https://example.test").searchParams.get("offset") ?? "";
		offsets.push(offset);
		return {
			status: 200,
			json: { items: offset === "0" ? [a] : [a, b], total: 3 },
		};
	});
	await runSharedConversationsStream(deps, {
		shared_conversations: prior.cursor,
	});
	assert.deepEqual(offsets, ["0", "1"]);
	assertOwnedListRetry(harness.protocolMessages); // No published state may prune c.
});

test("owned-list shared empty setbacks keep the largest total and stop on consecutive nonprogress", async () => {
	const offsets: string[] = [];
	const { harness, deps } = ownedListHarness(async (path = "") => {
		const offset =
			new URL(path, "https://example.test").searchParams.get("offset") ?? "";
		offsets.push(offset);
		if (offset === "0")
			return {
				status: 200,
				json: { items: [shareForOwnedList("a")], total: 1_001 },
			};
		if (offset === "1") return { status: 200, json: { items: [], total: 0 } };
		if (offset === "101")
			return { status: 200, json: { items: [], total: 1_001 } };
		return { status: 200, json: { items: [], total: 0 } };
	});
	await runSharedConversationsStream(deps);
	assert.deepEqual(offsets, ["0", "1", "101"]);
	assert.deepEqual(
		harness.emitted.map(({ data }) => data.id),
		["a"],
	);
	assertOwnedListRetry(harness.protocolMessages);
});

// A source that returns a fresh row and a fresh continuation on every page
// never ends. The run budget must end the walk as retryable and incomplete.
test("an endless owned-list walk stops at the run budget as retryable, with no state or coverage claim", async () => {
	for (const stream of ["custom_gpts", "shared_conversations"] as const) {
		let tick = 0;
		let calls = 0;
		const harness = makeRecordingEmit(validateRecord);
		const api: ChatGptApi = {
			auth: async () => {
				throw new Error("unexpected auth");
			},
			fetch: async (path = "") => {
				calls += 1;
				tick += 1;
				return {
					status: 200,
					json: path.includes("gizmos")
						? {
								items: [{ id: `g-${calls}`, display_name: `GPT ${calls}` }],
								cursor: `next-${calls}`,
							}
						: {
								items: [
									{
										share_id: `s-${calls}`,
										conversation_id: `c-${calls}`,
										title: `Share ${calls}`,
										create_time: 1700000000 + calls,
									},
								],
								total: 1_000_000,
							},
				};
			},
		};
		const deps = {
			api,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: async () => {},
			requested: new Map(),
			listWalkBudget: new RunBudget({ maxWallClockMs: 25, now: () => tick }),
		};
		if (stream === "custom_gpts") await runCustomGptsStream(deps);
		else await runSharedConversationsStream(deps);
		assert.equal(calls, 25, `${stream}: stops when the budget trips`);
		assert.equal(harness.emitted.length, 25);
		const messages = harness.protocolMessages;
		const skip = messages.find((m) => m.type === "SKIP_RESULT");
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.equal(skip.reason, "owned_list_run_budget_reached");
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		assert.ok(
			messages.every((m) => m.type !== "DETAIL_COVERAGE"),
			`${stream}: no coverage claim past unread work`,
		);
		// The checkpoint names where the next sync goes on, and nothing more.
		const states = messages.filter((m) => m.type === "STATE");
		assert.equal(states.length, 1, `${stream}: one partial checkpoint`);
		assert.ok(
			(states[0] as { cursor: { list_resume?: unknown } }).cursor.list_resume,
			`${stream}: the checkpoint carries the resume position`,
		);
	}
});

// A long owned list must not stop at the same place on every sync: the sync
// after a budget stop goes on from the saved position and finishes the list.
function stateOf(messages: EmittedMessage[], stream: string) {
	const states = messages.filter(
		(m) => m.type === "STATE" && m.stream === stream,
	);
	return (states.at(-1) as { cursor: Record<string, unknown> } | undefined)
		?.cursor;
}

test("two runs: the run budget ends the custom-GPT walk, the next run goes on from its token and finishes", async () => {
	const PAGES = 5;
	const gptPage = (n: number) => ({
		items: [{ id: `g-${n}`, display_name: `GPT ${n}` }],
		cursor: n < PAGES ? `token-${n + 1}` : null,
	});
	const requests: string[] = [];
	const fetchGpts: ChatGptApi["fetch"] = async (path = "") => {
		requests.push(path);
		const token = new URL(path, "https://example.test").searchParams.get(
			"cursor",
		);
		return { status: 200, json: gptPage(token ? Number(token.slice(6)) : 1) };
	};

	let tick = 0;
	const first = ownedListHarness(async (path) => {
		tick += 1;
		return fetchGpts(path);
	});
	await runCustomGptsStream({
		...first.deps,
		listWalkBudget: new RunBudget({ maxWallClockMs: 2, now: () => tick }),
	});
	assert.deepEqual(
		first.harness.emitted.map(({ data }) => data.id),
		["g-1", "g-2"],
	);
	const skip = first.harness.protocolMessages.find(
		(m) => m.type === "SKIP_RESULT",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(skip.reason, "owned_list_run_budget_reached");
	assert.ok(
		first.harness.protocolMessages.every((m) => m.type !== "DETAIL_COVERAGE"),
	);
	const saved = stateOf(first.harness.protocolMessages, "custom_gpts");
	assert.deepEqual(saved?.list_resume, {
		cursor: "token-3",
		ids_read: 2,
		rejected: 0,
	});

	requests.length = 0;
	const second = ownedListHarness(fetchGpts);
	await runCustomGptsStream(second.deps, { custom_gpts: saved });
	assert.ok(
		requests[0]?.includes("cursor=token-3"),
		"run 2 asks for the page run 1 stopped before",
	);
	assert.deepEqual(
		second.harness.emitted.map(({ data }) => data.id),
		["g-3", "g-4", "g-5"],
	);
	const coverage = second.harness.protocolMessages.find(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.ok(coverage?.type === "DETAIL_COVERAGE");
	assert.equal(
		coverage.considered,
		PAGES,
		"the whole list, not only this run's part",
	);
	assert.equal(
		second.harness.protocolMessages.some((m) => m.type === "SKIP_RESULT"),
		false,
	);
	assert.equal(
		stateOf(second.harness.protocolMessages, "custom_gpts")?.list_resume,
		undefined,
	);
});

test("two runs: the run budget ends the shared-link walk, the next run goes on from its offset and finishes", async () => {
	const TOTAL = 250;
	const limit = 100;
	const offsets: number[] = [];
	const fetchShares: ChatGptApi["fetch"] = async (path = "") => {
		const offset = Number(
			new URL(path, "https://example.test").searchParams.get("offset"),
		);
		offsets.push(offset);
		const items = [];
		for (let i = offset; i < Math.min(offset + limit, TOTAL); i += 1) {
			items.push({
				share_id: `s-${i}`,
				conversation_id: `c-${i}`,
				title: `Share ${i}`,
				create_time: 1700000000 + i,
			});
		}
		return { status: 200, json: { items, total: TOTAL } };
	};

	let tick = 0;
	const first = ownedListHarness(async (path) => {
		tick += 1;
		return fetchShares(path);
	});
	await runSharedConversationsStream({
		...first.deps,
		listWalkBudget: new RunBudget({ maxWallClockMs: 2, now: () => tick }),
	});
	assert.deepEqual(offsets, [0, 100]);
	assert.equal(first.harness.emitted.length, 200);
	const skip = first.harness.protocolMessages.find(
		(m) => m.type === "SKIP_RESULT",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(skip.reason, "owned_list_run_budget_reached");
	assert.ok(
		first.harness.protocolMessages.every((m) => m.type !== "DETAIL_COVERAGE"),
	);
	const saved = stateOf(first.harness.protocolMessages, "shared_conversations");
	assert.deepEqual(saved?.list_resume, {
		offset: 100,
		seen_before: 100,
		total: TOTAL,
	});

	offsets.length = 0;
	const second = ownedListHarness(fetchShares);
	await runSharedConversationsStream(second.deps, {
		shared_conversations: saved,
	});
	assert.deepEqual(offsets, [100, 200], "run 2 starts at run 1's last page");
	// The page read again emits only what is new: its shares are unchanged.
	assert.deepEqual(
		second.harness.emitted.map(({ data }) => data.id),
		Array.from({ length: 50 }, (_, i) => `s-${200 + i}`),
	);
	const coverage = second.harness.protocolMessages.find(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.ok(coverage?.type === "DETAIL_COVERAGE");
	assert.equal(coverage.considered, TOTAL);
	assert.equal(
		second.harness.protocolMessages.some((m) => m.type === "SKIP_RESULT"),
		false,
	);
	const done = stateOf(second.harness.protocolMessages, "shared_conversations");
	assert.equal(done?.list_resume, undefined);
	assert.equal(
		Object.keys(done?.fingerprints as object).length,
		TOTAL,
		"no share is pruned from a walk that went on from a saved offset",
	);
});
