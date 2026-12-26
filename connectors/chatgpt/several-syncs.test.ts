// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One account synced several times, with the positions DataConnect really
// saves. A sync must go on from the one before it, whatever single chats do.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CollectContext,
	consentTimeFieldResolver,
	type EmittedMessage,
	makeEmitRecord,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { ServerMessages } from "../_conformance/host-model/server-messages.ts";
import {
	NO_DETAIL_WAITS,
	readConversationDetail,
} from "./__fixtures__/empty-conversation-details.ts";
import {
	savedByPersonalServer,
	savedByServer,
} from "./__fixtures__/server-saves.ts";
import {
	ChatGptRecoverableRetryExhaustedError,
	openChatGptRunBudget,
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
	/** Chats a list shows without a date. */
	undatedIn?: { main?: readonly string[]; search?: readonly string[] };
	mainOnly?: readonly string[];
}

const busy = (): Error =>
	new ChatGptRecoverableRetryExhaustedError("ChatGPT is busy", {
		class: "upstream_pressure",
	});

/** An account whose two lists page like ChatGPT's. */
function accountApi(account: Account, reads: string[]): ChatGptApi {
	const page = (path: string, key: "cursor" | "offset", size: number) => {
		const at = Number(new URLSearchParams(path.split("?")[1]).get(key));
		const undated =
			account.undatedIn?.[key === "cursor" ? "search" : "main"] ?? [];
		const list = key === "cursor"
			? account.list.filter((c) => !account.mainOnly?.includes(c.id))
			: account.list;
		return {
			at,
			length: list.length,
			items: list
				.slice(at, at + size)
				.map((c) => (undated.includes(c.id) ? { ...c, update_time: null } : c)),
		};
	};
	return {
		auth: () => Promise.reject(new Error("not used")),
		fetch: (path) => {
			if (path.startsWith("/conversations/search?")) {
				const { at, items, length } = page(path, "cursor", 30);
				if (
					account.busySearchFrom !== undefined &&
					at >= account.busySearchFrom
				) {
					return Promise.reject(busy());
				}
				const more = at + 30 < length;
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
	streams: readonly ("conversations" | "messages")[] = [
		"conversations",
		"messages",
	],
	saved = savedByServer,
): Promise<Sync> {
	const harness = makeRecordingEmit(validateRecord);
	const reads: string[] = [];
	const requested = new Map(
		streams.map((name): [string, StreamScope] => {
			const start = since[name];
			return [
				name,
				{ name, ...(start ? { time_range: { since: start } } : {}) },
			];
		}),
	);
	// The runtime's own date check decides what is stored.
	const records = makeEmitRecord({
		requested,
		emit: harness.emit,
		emittedAt: "2026-12-20T00:00:00Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: consentTimeFieldResolver("chatgpt"),
	});
	await runConversationsAndMessagesStreams(
		{
			api: accountApi(account, reads),
			sleep: () => Promise.resolve(),
			emit: harness.emit,
			emitRecord: records.emit,
			isRecordSelected: records.isSelected,
			progress: () => Promise.resolve(),
			requested,
		},
		state,
		{ detailPacing: NO_DETAIL_WAITS },
	);
	return {
		reads,
		messages: harness.protocolMessages,
		state: saved(state, harness.protocolMessages),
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

const DECEMBER = "2026-12-01T00:00:00Z";
const SINCE_DECEMBER = { conversations: DECEMBER, messages: DECEMBER };

for (const streams of [
	["conversations", "messages"],
	["conversations"],
	["messages"],
] as const) {
	test(`with a start date, a chat neither list dates is read, not left out (${streams.join(" and ")})`, async () => {
		const undated = ["chat-1"];
		const account: Account = {
			list: chats(4),
			undatedIn: { main: undated, search: undated },
		};
		const first = await sync(account, {}, SINCE_DECEMBER, streams);
		assert.deepEqual(first.reads.toSorted(), [
			"chat-0",
			"chat-1",
			"chat-2",
			"chat-3",
		]);
		for (const stream of streams) assert.ok(first.state[stream]);
	});
}

test("a chat neither list dates is stored only when its own date is inside the start date", async () => {
	const undated = ["chat-0", "chat-1", "chat-2"];
	const ownDate: Record<string, string> = {
		"chat-0": "2026-12-10T00:00:00Z",
		"chat-1": "2026-11-10T00:00:00Z",
	};
	const account: Account = {
		list: chats(4),
		undatedIn: { main: undated, search: undated },
		detail: (id) => {
			const answer = readConversationDetail(`/conversation/${id}`);
			const at = ownDate[id];
			if (at === undefined) return answer;
			const json = structuredClone(answer.json) as {
				update_time?: number;
				mapping: Record<string, { message?: { create_time: number } }>;
			};
			json.update_time = Date.parse(at) / 1000;
			const message = json.mapping[`${id}-m0`]?.message;
			if (message) message.create_time = json.update_time;
			return { ...answer, json };
		},
	};
	const { messages } = await sync(account, {}, SINCE_DECEMBER);
	const stored = messages.flatMap((m) =>
		m.type === "RECORD" ? [`${m.stream} ${m.key}`] : [],
	);
	// chat-1 is older, and chat-2 has no date anywhere.
	assert.deepEqual(
		stored.filter((key) => key.startsWith("conversations")).toSorted(),
		["conversations chat-0", "conversations chat-3"],
	);
	assert.equal(stored.filter((key) => key.startsWith("messages")).length, 1);
	assert.match(
		stored.find((key) => key.startsWith("messages")) ?? "",
		/chat-0/,
	);
});

for (const list of ["main", "search"] as const) {
	test(`with a start date, an older chat that only the ${list} list leaves undated is not opened`, async () => {
		const old: ConversationListItem = {
			id: "old",
			create_time: Date.parse("2026-01-01T00:00:00Z") / 1000,
			update_time: Date.parse("2026-01-02T00:00:00Z") / 1000,
		};
		const account: Account = {
			list: [...chats(2), old],
			undatedIn: { [list]: ["old", "chat-1"] },
		};
		const first = await sync(account, {}, SINCE_DECEMBER);
		assert.deepEqual(first.reads.toSorted(), ["chat-0", "chat-1"]);
		const second = await sync(account, first.state, SINCE_DECEMBER);
		assert.deepEqual(second.reads, [], "a chat read before is not read again");
	});
}

test("the synced count holds only chats that were read, over all passes of a sync", async () => {
	const account: Account = {
		list: chats(4),
		detail: (id) =>
			id === "chat-1"
				? { status: 404, json: null }
				: readConversationDetail(`/conversation/${id}`),
	};
	const synced = ({ messages }: Sync) =>
		messages.flatMap((m) =>
			m.type === "PROGRESS" && m.message.startsWith("Synced ")
				? [m.message]
				: [],
		);
	const first = await sync(account, {});
	assert.equal(synced(first).at(-1), "Synced 3 / 4 conversations");

	// The next sync reads one new chat, then asks for the gone one in a second pass.
	account.list = [
		{ id: "chat-new", create_time: NEWEST + 60, update_time: NEWEST + 60 },
		...account.list,
	];
	assert.deepEqual(synced(await sync(account, first.state)), [
		"Synced 1 / 1 conversations",
		"Synced 1 / 2 conversations",
	]);
});

for (const streams of [["conversations", "messages"], ["messages"]] as const) {
	test(`Vana's apps do not open every chat again at each sync (${streams.join(" and ")})`, async () => {
		const account: Account = { list: chats(40) };
		const next = (state: Sync["state"]) =>
			sync(account, state, {}, streams, savedByPersonalServer);
		const first = await next({});
		assert.equal(first.reads.length, 40);
		assert.ok(first.state.messages, "the place of the messages is saved");

		account.list = [
			{ id: "chat-new", create_time: NEWEST + 60, update_time: NEWEST + 60 },
			...account.list,
		];
		const second = await next(first.state);
		assert.deepEqual(second.reads, ["chat-new"]);
	});
}

test("Vana's apps keep no place of the messages while a chat is not read", async () => {
	const account: Account = {
		list: chats(4),
		detail: (id) =>
			id === "chat-1"
				? { status: 422, json: null }
				: readConversationDetail(`/conversation/${id}`),
	};
	const first = await sync(account, {}, {}, undefined, savedByPersonalServer);
	assert.equal(first.state.messages, undefined);

	delete account.detail;
	const second = await sync(
		account,
		first.state,
		{},
		undefined,
		savedByPersonalServer,
	);
	assert.ok(
		second.reads.includes("chat-1"),
		"the chat comes with the next sync",
	);
	assert.ok(second.state.messages);
});

/**
 * An account where every chat takes a minute on a fake clock, on a host that
 * keeps DETAIL_GAPs and hands them out in pages, as DataConnect's server does.
 */
function slowAccount(
	count: number,
	host: { dropsPlaceBesideNotice?: boolean } = { dropsPlaceBesideNotice: false },
	failureStatus?: number,
	options: { tailGapBound?: number; mainOnly?: readonly string[]; undated?: readonly string[]; detail?: (id: string) => ChatGptFetchResult } = {},
) {
	const clock = { now: 0 };
	const list = chats(count).map((c) => options.undated?.includes(c.id) ? {...c, create_time:null, update_time:null} : c);
	const gaps = new Map<string, CollectContext["detailGaps"][number]>();
	const page = () => Promise.resolve([...gaps.values()].slice(0, 25));
	const part = async (
		state: CollectContext["state"],
		streams: readonly ("conversations" | "messages")[],
		recoveryOnly = false,
	) => {
		const reads: string[] = [];
		const harness = makeRecordingEmit(validateRecord);
		await runConversationsAndMessagesStreams(
			{
				api: accountApi(
					{
						list,
						...(options.mainOnly ? {mainOnly: options.mainOnly} : {}),
						detail: (id) => {
							clock.now += 60_000;
							if (options.detail) return options.detail(id);
							if (failureStatus !== undefined && id === "chat-0") return {status: failureStatus, json: null};
							return readConversationDetail(`/conversation/${id}`);
						},
					},
					reads,
				),
				detailGaps: await page(),
				emit: (message) => {
					if (message.type === "DETAIL_GAP") {
						const key = String(message.record_key);
						gaps.set(key, {
							gap_id: `gap-${key}`,
							detail_locator: message.detail_locator,
							record_key: key,
							status: "pending",
							stream: message.stream,
						});
					} else if (message.type === "DETAIL_GAP_RECOVERED") {
						gaps.delete(String(message.record_key));
					}
					return harness.emit(message);
				},
				emitRecord: harness.emitRecord,
				progress: () => Promise.resolve(),
				recoveryOnly,
				requestDetailGapPage: page,
				requested: new Map(streams.map((name) => [name, { name }])),
				runBudget: openChatGptRunBudget(
					host,
					{},
					startRunWallClockBudget(() => clock.now, clock.now),
				),
				sleep: () => Promise.resolve(),
			},
			state,
			{ detailPacing: { ...NO_DETAIL_WAITS, batchMaxParallelism: 0, ...(options.tailGapBound !== undefined ? {tailGapBound: options.tailGapBound} : {}) } },
		);
		const messages = harness.protocolMessages;
		const server = new ServerMessages(streams.map((name) => ({ name })), streams);
		for (const message of messages) if (message.type === "DETAIL_COVERAGE") server.check(message);
		return {
			reads,
			more: messages.filter((m) => m.type === "SKIP_RESULT" && m.continuation),
			plainSkips: messages.filter(
				(m) => m.type === "SKIP_RESULT" && !m.continuation,
			),
			coverage: messages.filter((m) => m.type === "DETAIL_COVERAGE"),
			state: savedByServer(state, messages, [...gaps.keys()]),
		};
	};
	return { gaps, list, part };
}

for (const detailRuns of [false, true]) {
	test(`an hour of chats is read in parts of 18 minutes, each chat once${detailRuns ? ", also when every second run only fetches what is noted" : ""}`, async () => {
		const account = slowAccount(60);
		const streams = ["conversations", "messages"] as const;
		let run = await account.part({}, streams);
		const reads = [...run.reads];
		assert.ok(reads.length >= 18 && reads.length < 25, `${reads.length} chats`);
		for (let i = 0; run.more.length > 0; i += 1) {
			assert.ok(i < 10, "the syncs never finish");
			if (detailRuns) {
				const only = await account.part(run.state, streams, true);
				reads.push(...only.reads);
				run = { ...run, state: only.state };
			}
			run = await account.part(run.state, streams);
			reads.push(...run.reads);
			assert.deepEqual(run.plainSkips, []);
		}
		assert.deepEqual([...reads].sort(), account.list.map((c) => c.id).sort());
		assert.equal(account.gaps.size, 0);
	});
}

test("without messages, an hour of chats is also read in parts, each chat once", async () => {
	const account = slowAccount(60);
	let run = await account.part({}, ["conversations"]);
	const reads = [...run.reads];
	for (let i = 0; run.more.length > 0; i += 1) {
		assert.ok(i < 10, "the syncs never finish");
		run = await account.part(run.state, ["conversations"]);
		reads.push(...run.reads);
	}
	assert.deepEqual([...reads].sort(), account.list.map((c) => c.id).sort());
});

for (const streams of [["conversations", "messages"], ["conversations"]] as const) {
	test(`a deferred chat notice agrees with the coverage (${streams.join(",")})`, async () => {
		const account = slowAccount(60);
		let run = await account.part({}, streams);
		const reads = [...run.reads];
		for (let n = 0; run.more.length > 0; n += 1) {
			assert.ok(n < 10);
			for (const notice of run.more) {
				if (notice.type !== "SKIP_RESULT" || !notice.continuation) continue;
				const coverage = run.coverage.find((m) => m.stream === notice.stream);
				if (coverage === undefined) continue;
				assert.equal(notice.continuation.considered, coverage.considered);
				assert.equal(notice.continuation.covered, coverage.covered);
			}
			run = await account.part(run.state, streams);
			reads.push(...run.reads);
		}
		assert.deepEqual([...reads].sort(), account.list.map((c) => c.id).sort());
		assert.equal(account.gaps.size, 0);
	});
}

test("a time cap ignores a configured tail gap bound even for main-only and undated chats", async () => {
	const account = slowAccount(60, { dropsPlaceBesideNotice: false }, undefined, {
		tailGapBound: 1, mainOnly: ["chat-58"], undated: ["chat-59"],
	});
	const streams = ["conversations", "messages"] as const;
	let run = await account.part({}, streams);
	const reads = [...run.reads];
	for(let n=0; run.more.length>0; n++) {
		assert.ok(n<10);
		assert.ok(!account.gaps.has("__chatgpt_conversation_backlog__"));
		run = await account.part(run.state, streams);
		reads.push(...run.reads);
	}
	assert.deepEqual([...new Set(reads)].sort(), account.list.map(c=>c.id).sort());
	assert.equal(account.gaps.size,0);
});

test("an owed-404 pass excludes only chats left for time from messages coverage", async () => {
	const list = chats(31);
	const initial = await sync({list, detail: id => id === "chat-30" ? readConversationDetail(`/conversation/${id}`) : {status:404,json:null}}, {});
	assert.ok(initial.state.messages);
	for (const realFailure of [false, true]) {
		const account = slowAccount(31, { dropsPlaceBesideNotice:false }, undefined, {
			detail: id => realFailure && id === "chat-0" ? {status:422,json:null} : readConversationDetail(`/conversation/${id}`),
		});
		const run = await account.part(initial.state, ["conversations","messages"]);
		const report = run.coverage.find(m=>m.stream==="messages");
		assert.ok(report && run.reads.length<30);
		const left = [...account.gaps.keys()].filter(key=>!run.reads.includes(key));
		assert.ok(left.length>0, "time cap leaves first-class gaps");
		for (const key of left) {
			assert.ok(!report.required_keys.map(String).includes(key), key);
			assert.ok(!report.gap_keys?.map(String).includes(key), key);
		}
		if (realFailure) assert.ok(report.gap_keys?.includes("chat-0"));
		else {
			const notice=run.more.find(m=>m.type==="SKIP_RESULT" && m.stream==="messages");
			assert.ok(notice?.type==="SKIP_RESULT" && notice.continuation);
			assert.equal(notice.continuation.considered,report.considered);
			assert.equal(notice.continuation.covered,report.covered);
		}
	}
});

test("a failed chat remains missing beside the wall clock deferral", async () => {
	const account = slowAccount(60, { dropsPlaceBesideNotice: false }, 422);
	const run = await account.part({}, ["conversations", "messages"]);
	const coverage = run.coverage.find((m) => m.stream === "messages");
	assert.ok(coverage && coverage.covered !== undefined && coverage.considered !== undefined);
	assert.ok(coverage.considered > coverage.covered);
	assert.ok(coverage.gap_keys?.includes("chat-0"));
	assert.equal(coverage.considered, coverage.covered + 1);
	assert.ok(run.state.messages);
});

test("without messages, a chat given up on after its last try is counted once", async () => {
	const account = slowAccount(60, { dropsPlaceBesideNotice: false }, 422);
	const streams = ["conversations"] as const;
	let run = await account.part({}, streams);
	const seen: string[] = [];
	for (let n = 0; run.more.length > 0; n += 1) {
		assert.ok(n < 10, "the syncs never finish");
		const { considered = 0, covered = 0 } =
			run.coverage.find((m) => m.stream === "conversations") ?? {};
		const { detail_failures: failing = {} } = run.state.conversations as {
			detail_failures?: Record<string, unknown>;
		};
		const asked = run.reads.includes("chat-0");
		const waits = "chat-0" in failing;
		assert.equal(considered - covered, asked && waits ? 1 : 0);
		if (asked) seen.push(waits ? "waits" : "given up");
		run = await account.part(run.state, streams);
	}
	assert.deepEqual(seen, ["waits", "waits", "given up"]);
});

test("a failed 500 detail still ends the run rather than pretending to have coverage", async () => {
	const account = slowAccount(60, { dropsPlaceBesideNotice: false }, 500);
	await assert.rejects(account.part({}, ["conversations", "messages"]), /failed with http 500/);
});

test("on the phone, which keeps no chats for later, one sync reads an hour of chats", async () => {
	const account = slowAccount(60, {});
	const run = await account.part({}, ["conversations", "messages"]);
	assert.deepEqual([...run.reads].sort(), account.list.map((c) => c.id).sort());
	assert.deepEqual([account.gaps.size, run.more], [0, []]);
});

test("a sync stops after 18 minutes only where the app says that it keeps the rest", () => {
	const stops = (host: { dropsPlaceBesideNotice?: boolean }, value?: string) => {
		const clock = { now: 0 };
		const budget = openChatGptRunBudget(
			host,
			value === undefined
				? {}
				: { PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS: value },
			startRunWallClockBudget(() => clock.now, 0),
		);
		assert.equal(budget.shouldStop(), false);
		clock.now = 18 * 60_000;
		return budget.reason();
	};
	assert.equal(stops({ dropsPlaceBesideNotice: false }), "max_wall_clock");
	assert.equal(stops({}), null, "the phone says nothing, and keeps nothing");
	assert.equal(stops({ dropsPlaceBesideNotice: true }), null);
	assert.equal(stops({ dropsPlaceBesideNotice: false }, "0"), null, "the setting still turns it off");
});
