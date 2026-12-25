// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One account synced several times, with the positions DataConnect really
// saves. A sync must go on from the one before it, whatever single chats do.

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
import { savedByServer } from "./__fixtures__/server-saves.ts";
import {
	ChatGptRecoverableRetryExhaustedError,
	runConversationsAndMessagesStreams,
	stateForFullRefresh,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ChatGptApi,
	ChatGptFetchResult,
	ConversationListItem,
} from "./types.ts";

const NEWEST = Date.parse("2026-12-20T00:00:00Z") / 1000;

/** `count` chats, newest first, one minute apart. */
function chats(count: number): ConversationListItem[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `chat-${index}`,
		title: `Chat ${index}`,
		create_time: NEWEST - index * 60 - 30,
		update_time: NEWEST - index * 60,
	}));
}

interface Account {
	list: ConversationListItem[];
	/** The answer for one chat; 200 with one message by default. */
	detail?: (id: string) => ChatGptFetchResult;
	/** Refuse the main list from this position on, as when ChatGPT is busy. */
	busyFrom?: number;
	/** The same for the search list. */
	busySearchFrom?: number;
}

const busy = (): Error =>
	new ChatGptRecoverableRetryExhaustedError("ChatGPT is busy", {
		class: "upstream_pressure",
	});

/** An account whose two lists page like ChatGPT's. */
function accountApi(account: Account, reads: string[]): ChatGptApi {
	const page = (path: string, key: string, size: number) => {
		const at = Number(new URLSearchParams(path.split("?")[1]).get(key));
		return { at, items: account.list.slice(at, at + size) };
	};
	return {
		auth: () => Promise.reject(new Error("not used")),
		fetch: (path) => {
			if (path.startsWith("/conversations/search?")) {
				const { at, items } = page(path, "cursor", 30);
				if (
					account.busySearchFrom !== undefined &&
					at >= account.busySearchFrom
				) {
					return Promise.reject(busy());
				}
				const more = at + 30 < account.list.length;
				return Promise.resolve({
					status: 200,
					json: {
						items,
						has_more: more,
						next_cursor: more ? at + 30 : null,
					},
				});
			}
			if (path.startsWith("/conversations?")) {
				const { at, items } = page(path, "offset", 100);
				if (account.busyFrom !== undefined && at >= account.busyFrom) {
					return Promise.reject(busy());
				}
				return Promise.resolve({ status: 200, json: { items } });
			}
			const id = decodeURIComponent(path.slice("/conversation/".length));
			reads.push(id);
			return Promise.resolve(
				account.detail?.(id) ?? readConversationDetail(path),
			);
		},
	};
}

interface Sync {
	reads: string[];
	messages: EmittedMessage[];
	state: CollectContext["state"];
}

async function sync(
	account: Account,
	state: CollectContext["state"],
	since: { conversations?: string; messages?: string } = {},
): Promise<Sync> {
	const harness = makeRecordingEmit(validateRecord);
	const reads: string[] = [];
	await runConversationsAndMessagesStreams(
		{
			api: accountApi(account, reads),
			sleep: () => Promise.resolve(),
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: () => Promise.resolve(),
			requested: new Map(
				(["conversations", "messages"] as const).map((name) => {
					const start = since[name];
					return [
						name,
						{ name, ...(start ? { time_range: { since: start } } : {}) },
					];
				}),
			),
		},
		state,
		{ detailPacing: NO_DETAIL_WAITS },
	);
	return {
		reads,
		messages: harness.protocolMessages,
		state: savedByServer(state, harness.protocolMessages),
	};
}

test("one chat that is gone does not make each sync read all chats again", async () => {
	const account: Account = {
		list: chats(4),
		detail: (id) =>
			id === "chat-1"
				? { status: 404, json: null }
				: readConversationDetail(`/conversation/${id}`),
	};
	const first = await sync(account, {});
	assert.equal(first.reads.length, 4);
	assert.ok(first.state.conversations, "the first sync saves its place");
	assert.ok(first.state.messages);

	const second = await sync(account, first.state);
	assert.deepEqual(second.reads, ["chat-1"], "only the missing chat again");
});

test("an account with more than 5,000 chats is read once, to its oldest chat", async () => {
	const account: Account = { list: chats(5_250) };
	const first = await sync(account, {});
	assert.equal(new Set(first.reads).size, 5_250);

	const second = await sync(account, first.state);
	assert.deepEqual(second.reads, [], "nothing is read again");

	account.list = [
		{ id: "chat-new", create_time: NEWEST + 60, update_time: NEWEST + 60 },
		...account.list,
	];
	const third = await sync(account, second.state);
	assert.deepEqual(third.reads, ["chat-new"]);
});

test("a sync that ChatGPT stops while it lists chats is finished by the next one", async () => {
	const account: Account = { list: chats(400), busyFrom: 200 };
	const first = await sync(account, {});
	assert.ok(first.state.messages, "the first sync saves its place");
	assert.ok(first.state.conversations);

	delete account.busyFrom;
	const second = await sync(account, first.state);
	assert.equal(new Set([...first.reads, ...second.reads]).size, 400);

	const third = await sync(account, second.state);
	assert.deepEqual(third.reads, [], "then nothing is read again");
});

for (const list of ["busyFrom", "busySearchFrom"] as const) {
	test(`a sync finds its way when the chat at its saved place is gone (${list})`, async () => {
		const account: Account = { list: chats(400) };
		account[list] = 210;
		const first = await sync(account, {});
		assert.ok(first.state.messages, "the first sync saves its place");

		// The chats around the place where the first sync stopped are deleted.
		delete account[list];
		account.list = account.list.filter(
			(_, index) => index < 150 || index > 260,
		);
		// The list is read again from the top, which takes some syncs, but it ends.
		let state = first.state;
		let last: Sync = first;
		for (let run = 0; run < 4; run += 1) {
			last = await sync(account, state);
			({ state } = last);
		}
		assert.deepEqual(last.reads, [], "it does not start over at every sync");
	});
}

test("one chat that ChatGPT refuses does not stop the others", async () => {
	for (const status of [400, 422]) {
		const account: Account = {
			list: chats(4),
			detail: (id) =>
				id === "chat-1"
					? { status, json: null }
					: readConversationDetail(`/conversation/${id}`),
		};
		const first = await sync(account, {});
		assert.equal(first.reads.length, 4);
		assert.deepEqual(
			first.messages.flatMap((m) =>
				m.type === "DETAIL_GAP" ? [m.record_key] : [],
			),
			["chat-1"],
			"the refused chat is asked for again later",
		);
		const second = await sync(account, first.state);
		assert.deepEqual(second.reads, [], "the others are not read again");
	}
});

test("many gone chats are asked for in turn and none is lost", async () => {
	const all = chats(200);
	const gone = new Set(all.slice(0, 120).map((c) => c.id));
	const account: Account = {
		list: all,
		detail: (id) =>
			gone.has(id)
				? { status: 404, json: null }
				: readConversationDetail(`/conversation/${id}`),
	};
	const first = await sync(account, {});
	assert.equal(first.reads.length, 200);

	const second = await sync(account, first.state);
	const third = await sync(account, second.state);
	const fourth = await sync(account, third.state);
	assert.equal(second.reads.length, 50);
	assert.equal(
		new Set([...second.reads, ...third.reads, ...fourth.reads]).size,
		120,
		"three syncs ask for each gone chat",
	);

	gone.clear();
	const back = new Set<string>();
	let { state } = fourth;
	for (let run = 0; run < 4; run += 1) {
		const next = await sync(account, state);
		for (const id of next.reads) back.add(id);
		({ state } = next);
	}
	assert.equal(back.size, 120);
	assert.deepEqual((await sync(account, state)).reads, []);
});

test("three new chats that are gone do not fail each sync", async () => {
	const account: Account = {
		list: chats(3),
		detail: () => ({ status: 404, json: null }),
	};
	const first = await sync(account, {});
	assert.ok(first.state.messages);
	delete account.detail;
	assert.equal((await sync(account, first.state)).reads.length, 3);
});

test("an earlier start date of either stream reads the chats again", async () => {
	const account: Account = { list: chats(3) };
	const start = {
		conversations: "2026-12-01T00:00:00Z",
		messages: "2026-08-01T00:00:00Z",
	};
	const first = await sync(account, {}, start);
	assert.equal(first.reads.length, 3);
	assert.deepEqual((await sync(account, first.state, start)).reads, []);

	for (const earlier of [
		{ ...start, messages: "2026-06-01T00:00:00Z" },
		{ ...start, conversations: "2026-11-01T00:00:00Z" },
	]) {
		const again = await sync(account, first.state, earlier);
		assert.equal(again.reads.length, 3, JSON.stringify(earlier));
		assert.deepEqual((await sync(account, again.state, earlier)).reads, []);
	}
});

test("a full refresh reads every chat again", async () => {
	const account: Account = { list: chats(3) };
	const first = await sync(account, {});
	const refreshed = await sync(account, stateForFullRefresh(first.state));
	assert.equal(refreshed.reads.length, 3);
	assert.deepEqual((await sync(account, refreshed.state)).reads, []);
});
