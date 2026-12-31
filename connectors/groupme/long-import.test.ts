// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A first import with a long history finishes by itself, whatever stops it.
 *
 * One group gains 450 new messages (five pages) after its position was
 * saved, and one direct chat holds 1,250 messages never read. Each way of
 * stopping is driven through `collect()` against an invented GroupMe, then
 * syncs go on from the last position that was really handed over (the STATE
 * the server would save) until a sync sends nothing new and says nothing is
 * left. Records handed over before a kill count; their position does not.
 */

import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, beforeEach, test } from "vitest";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	__resetHttpGovernorForTests,
	__setZeroDelayHttpGovernorForTests,
	collect,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

type State = Record<string, unknown>;
type Message = Record<string, unknown> & { created_at: number; id: string };

const T0 = 1_700_000_000;
const NEW_GROUP = 450;
const DIRECT = 1250;

function messagesOf(prefix: string, count: number, from = 0): Message[] {
	return Array.from({ length: count }, (_, i) => ({
		id: `${prefix}-${String(1000 + from + i)}`,
		text: "hi",
		created_at: T0 + (from + i) * 10,
		user_id: "user-2",
		name: "Bob",
		avatar_url: null,
		attachments: [],
		favorited_by: [],
		system: false,
	}));
}

type Stop = "time" | "killed" | "network" | "rate";

const server = {
	chat: [] as Message[],
	clock: 0,
	failAfter: Number.POSITIVE_INFINITY,
	gone: undefined as string | undefined,
	goneStatus: 404,
	notGiven: 0,
	group: [] as Message[],
	otherChats: {} as Record<string, Message[]>,
	pages: { direct: 0, group: 0 },
	served: { direct: 0, group: 0 },
	stop: "time" as Stop,
	unknownPlace: undefined as string | undefined,
};

function pageOf(all: Message[], query: URLSearchParams): Message[] {
	const limit = Number(query.get("limit"));
	const after = query.get("after_id");
	const before = query.get("before_id");
	const at = (id: string) => all.findIndex((m) => m.id === id);
	return after === null
		? all
				.slice(0, before === null ? undefined : at(before))
				.slice(-limit)
				.reverse()
		: all.slice(at(after) + 1).slice(0, limit);
}

function answer(url: URL): { body: unknown; status: number } {
	const ok = (response: unknown) => ({ body: { response }, status: 200 });
	if (url.pathname === "/v3/groups") {
		return ok([
			{
				id: "g1",
				name: "Test Group",
				description: null,
				avatar_url: null,
				created_at: T0,
				updated_at: T0,
				members_count: 3,
				messages_count: server.group.length,
			},
		]);
	}
	if (url.pathname === "/v3/chats") {
		return ok([
			{
				last_message: "hi",
				last_message_at: T0,
				other_user: { id: "user-2", name: "Bob" },
			},
			...Object.keys(server.otherChats).map((id) => ({
				last_message: "hi",
				last_message_at: T0,
				other_user: { id, name: "Invented" },
			})),
		]);
	}
	const direct = url.pathname === "/v3/direct_messages";
	const kind = direct ? "direct" : "group";
	if (direct && url.searchParams.get("other_user_id") === server.gone) {
		return { body: { error: "not found" }, status: server.goneStatus };
	}
	if (server.stop === "time" || server.stop === "killed") {
		server.clock += 25 * 60 * 1000;
	}
	if (
		(server.stop === "network" || server.stop === "rate") &&
		server.pages[kind] >= server.failAfter
	) {
		if (server.stop === "network") throw new TypeError("fetch failed");
		return { body: { error: "too many requests" }, status: 429 };
	}
	const place = url.searchParams.get("before_id");
	if (place !== null && place === server.unknownPlace) {
		return { body: { error: "not found" }, status: 404 };
	}
	server.pages[kind] += 1;
	const all = direct
		? (server.otherChats[url.searchParams.get("other_user_id") ?? ""] ??
			server.chat)
		: server.group;
	const messages = pageOf(all, url.searchParams);
	server.served[kind] += messages.length;
	return ok(
		direct
			? { count: all.length + server.notGiven, direct_messages: messages }
			: { count: all.length, messages },
	);
}

const realFetch = globalThis.fetch;
const realNow = Date.now;
beforeAll(() => {
	__setZeroDelayHttpGovernorForTests();
});
afterAll(() => {
	__resetHttpGovernorForTests();
});
beforeEach(() => {
	server.chat = [];
	server.clock = realNow();
	server.failAfter = Number.POSITIVE_INFINITY;
	server.gone = undefined;
	server.goneStatus = 404;
	server.notGiven = 0;
	server.group = messagesOf("g", 1);
	server.otherChats = {};
	server.pages = { direct: 0, group: 0 };
	server.served = { direct: 0, group: 0 };
	server.stop = "time";
	server.unknownPlace = undefined;
	globalThis.fetch = ((input: RequestInfo | URL) => {
		const { body, status } = answer(new URL(String(input)));
		return Promise.resolve(new Response(JSON.stringify(body), { status }));
	}) as typeof globalThis.fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	Date.now = realNow;
});

interface Run {
	coverageStreams: string[];
	ids: string[];
	messages: EmittedMessage[];
	said: string[];
	state: State;
}

async function sync(
	state: State,
	app: Partial<CollectContext> = {},
	names = ["group_messages", "direct_chat_messages"],
): Promise<Run> {
	const harness = makeRecordingEmit(validateRecord);
	const said: string[] = [];
	const streams: StreamScope[] = names.map((name) => ({ name }));
	const context: Partial<CollectContext> = {
		credentials: { GROUPME_ACCESS_TOKEN: "test-access-token" },
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (message: string) => {
			said.push(message);
			return Promise.resolve();
		},
		reportStreamFailure: (stream: string, message: string) =>
			harness.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "stream_collection_failed",
				message,
			}),
		requested: new Map(streams.map((s) => [s.name, s])),
		scope: { streams },
		state,
		...app,
	};
	await collect(context as CollectContext, {
		uploader: (() =>
			Promise.resolve({
				blob_id: "blob",
				mime_type: "image/jpeg",
				sha256: "a".repeat(64),
				size_bytes: 4,
			})) as never,
	});
	const withheld = new Set(
		harness.protocolMessages
			.filter((m: EmittedMessage) => m.type === "SKIP_RESULT")
			.map((m: EmittedMessage) => (m as { stream?: string }).stream),
	);
	const next = { ...state };
	for (const m of harness.protocolMessages) {
		if (m.type === "STATE" && !withheld.has(m.stream)) {
			next[m.stream] = structuredClone(m.cursor);
		}
	}
	return {
		coverageStreams: harness.protocolMessages
			.filter((m: EmittedMessage) => m.type === "DETAIL_COVERAGE")
			.map((m: EmittedMessage) => String((m as { stream?: string }).stream)),
		ids: harness.emitted.map((r) => String((r.data as RecordData).id)),
		messages: harness.protocolMessages,
		said,
		state: next,
	};
}

interface Outcome {
	duplicates: number;
	firstCoverage: string[];
	firstIds: number;
	firstSaid: string[];
	held: number;
	servedDirect: number;
	servedGroup: number;
	syncs: number;
}

/** Go on syncing from the saved position until nothing is left. */
async function finish(
	state: State,
	held: Set<string>,
	syncs: number,
	emitted: number,
): Promise<{ emitted: number; held: Set<string>; syncs: number }> {
	const run = await sync(state);
	const nextHeld = new Set([...held, ...run.ids]);
	const nextEmitted = emitted + run.ids.length;
	const left = run.said.some((t) => t.includes("still to be read"));
	if (run.ids.length === 0 && !left) {
		return { emitted: nextEmitted, held: nextHeld, syncs: syncs + 1 };
	}
	assert.ok(syncs < 8, "the import ends by itself");
	return finish(run.state, nextHeld, syncs + 1, nextEmitted);
}

async function scenario(stop: Stop): Promise<Outcome> {
	server.stop = stop;
	if (stop === "time" || stop === "killed") {
		Date.now = () => server.clock;
	}
	// The group's position is saved with one message read; then the long
	// history arrives: 450 new group messages and a 1,250-message direct chat.
	const setup = await sync({});
	server.group = messagesOf("g", NEW_GROUP + 1);
	server.chat = messagesOf("d", DIRECT);
	server.pages = { direct: 0, group: 0 };
	server.served = { direct: 0, group: 0 };
	if (stop === "network" || stop === "rate") {
		server.failAfter = 2;
	}
	const first = await sync(setup.state);
	const held = new Set(first.ids);
	const state = first.state;
	let emitted = first.ids.length;
	let syncs = 1;
	if (stop === "killed") {
		// The next sync hands records over, then the program is killed before
		// its position is saved: the records count, the position does not.
		const killed = await sync(state);
		for (const id of killed.ids) held.add(id);
		emitted += killed.ids.length;
		syncs += 1;
	}
	server.failAfter = Number.POSITIVE_INFINITY;
	const done = await finish(state, held, syncs, emitted);
	return {
		duplicates: done.emitted - done.held.size,
		firstCoverage: first.coverageStreams,
		firstIds: first.ids.length,
		firstSaid: first.said,
		held: done.held.size,
		servedDirect: server.served.direct,
		servedGroup: server.served.group,
		syncs: done.syncs,
	};
}

test("a long import finishes by itself however it is stopped", async () => {
	const expected: Record<Stop, Omit<Outcome, "firstSaid">> = {
		// Three 25-minute pages of the group fit its hour, and six of the chat
		// fit the time left in the sync; the rest comes next. The chat is then
		// read again whole, as every sync does, divided at this page pace.
		time: {
			duplicates: 0,
			firstCoverage: [],
			firstIds: 900,
			held: NEW_GROUP + DIRECT,
			servedDirect: 2800,
			servedGroup: 851,
			syncs: 5,
		},
		// What the killed sync sent is sent again from the saved position;
		// nothing older is read again.
		killed: {
			duplicates: 550,
			firstCoverage: [],
			firstIds: 900,
			held: NEW_GROUP + DIRECT,
			servedDirect: 3300,
			servedGroup: 1102,
			syncs: 6,
		},
		// Two pages per stream land before the failure; the position after
		// them is saved, so the next sync goes on from there.
		network: {
			duplicates: 0,
			firstCoverage: [],
			firstIds: 400,
			held: NEW_GROUP + DIRECT,
			servedDirect: 2600,
			servedGroup: 651,
			syncs: 3,
		},
		rate: {
			duplicates: 0,
			firstCoverage: [],
			firstIds: 400,
			held: NEW_GROUP + DIRECT,
			servedDirect: 2600,
			servedGroup: 651,
			syncs: 3,
		},
	};
	const stops: Stop[] = ["time", "killed", "network", "rate"];
	const runAll = async (index: number): Promise<void> => {
		const stop = stops[index];
		if (stop === undefined) return;
		// Fresh invented service per way of stopping.
		server.chat = [];
		server.clock = realNow();
		server.failAfter = Number.POSITIVE_INFINITY;
		server.group = messagesOf("g", 1);
		server.pages = { direct: 0, group: 0 };
		server.served = { direct: 0, group: 0 };
		Date.now = realNow;
		const outcome = await scenario(stop);
		const { firstSaid, ...numbers } = outcome;
		assert.deepEqual(numbers, expected[stop], stop);
		assert.ok(
			firstSaid.includes(
				"New messages of 1 group are still to be read; the next sync goes on with them",
			),
			`${stop}: the person is told more group messages are to come`,
		);
		assert.ok(
			firstSaid.includes(
				"Direct messages of 1 chat are still to be read; the next sync goes on with them",
			),
			`${stop}: the person is told more direct messages are to come`,
		);
		return runAll(index + 1);
	};
	await runAll(0);
});

test("new and direct messages stop before the end that the host names, and the next sync goes on", async () => {
	const setup = await sync({});
	server.group = messagesOf("g", NEW_GROUP + 1);
	server.chat = messagesOf("d", DIRECT);
	server.pages = { direct: 0, group: 0 };
	server.clock = realNow();
	Date.now = () => server.clock;
	// 40 minutes, seven of them for saving; a page takes 25.
	process.env.PDPP_RUN_ENDS_AT = new Date(
		server.clock + 40 * 60_000,
	).toISOString();
	let first: Awaited<ReturnType<typeof sync>>;
	try {
		first = await sync(setup.state);
	} finally {
		delete process.env.PDPP_RUN_ENDS_AT;
	}
	assert.deepEqual(server.pages, { direct: 0, group: 2 });
	const done = await finish(first.state, new Set(first.ids), 1, 0);
	assert.equal(done.held.size, NEW_GROUP + DIRECT);
});

test("chats that are already read do not keep the others from their turn", async () => {
	Date.now = () => server.clock;
	server.chat = messagesOf("a", 150);
	server.otherChats = Object.fromEntries(
		["b", "c", "d", "e", "f", "h", "i"].map((name, i) => [
			`user-${String(i + 3)}`,
			messagesOf(name, 150),
		]),
	);
	const held = new Set<string>();
	const go = async (state: State, left: number): Promise<void> => {
		if (left === 0) return;
		const run = await sync(state);
		for (const id of run.ids) if (!id.startsWith("g-")) held.add(id);
		return go(run.state, left - 1);
	};
	await go({}, 6);
	assert.equal(held.size, 1200, "every chat is read to its end");
});

test("pictures that were saved stay known while new group messages are still to be read", async () => {
	const picture = messagesOf("g", 1).map((m) => ({
		...m,
		attachments: [{ type: "image", url: "https://i.groupme.com/1x1.jpeg.abc" }],
	}));
	server.group = picture;
	const setup = await sync({});
	const savedIn = (state: State) =>
		(state.group_messages as { saved_attachments: Record<string, unknown> })
			.saved_attachments;
	assert.deepEqual(Object.values(savedIn(setup.state)), ["blob"]);
	server.group = [...picture, ...messagesOf("g", NEW_GROUP, 1)];
	Date.now = () => server.clock;
	const cut = await sync(setup.state);
	assert.ok(
		cut.said.some((t) => t.startsWith("New messages of 1 group are still")),
	);
	assert.deepEqual(savedIn(cut.state), savedIn(setup.state));
});

test("a chat whose saved place GroupMe no longer knows is read again from its newest message", async () => {
	server.chat = messagesOf("d", 450);
	server.stop = "network";
	server.failAfter = 2;
	const cut = await sync({});
	const left = (
		cut.state.direct_chat_messages as {
			history_left: Record<string, { before_id: string }>;
		}
	).history_left["user-2"];
	assert.ok(left);
	server.failAfter = Number.POSITIVE_INFINITY;
	// The message at this place was deleted, so GroupMe refuses it.
	server.unknownPlace = left.before_id;
	server.chat = server.chat.filter((m) => m.id !== left.before_id);
	const next = await sync(cut.state);
	const ids = new Set(
		[...cut.ids, ...next.ids].filter((id) => id.startsWith("d-")),
	);
	assert.equal(ids.size, 450);
	assert.ok(!next.said.some((t) => t.includes("still to be read")));
});

test("a chat that needs ninety minutes is still read whole in one sync", async () => {
	Date.now = () => server.clock;
	server.chat = messagesOf("d", 350);
	const run = await sync({});
	assert.ok(run.coverageStreams.includes("direct_chat_messages"));
	assert.ok(!run.said.some((t) => t.includes("still to be read")));
});

const directIds = (run: Run) => run.ids.filter((id) => !id.startsWith("g-"));
const owed = (run: Run) =>
	(run.state.direct_chat_messages as { history_left?: unknown }).history_left;
const skips = (run: Run) =>
	run.messages
		.filter((m) => m.type === "SKIP_RESULT")
		.map((m) => {
			const { reason, stream } = m as { reason: string; stream?: string };
			return `${String(stream)} ${reason}`;
		});
const directCounts = (run: Run) =>
	run.messages
		.filter((m) => m.type === "DETAIL_COVERAGE")
		.map((m) => m as { considered?: number; covered?: number; stream: string })
		.filter((m) => m.stream === "direct_chat_messages")
		.map(({ considered, covered }) => ({ considered, covered }));

test("a chat that GroupMe no longer gives costs only its own messages", async () => {
	const app = { collectionMode: "incremental" } as const;
	server.chat = messagesOf("a", 2);
	server.otherChats = { "user-3": messagesOf("b", 150) };
	server.gone = "user-2";
	const first = await sync({}, app);
	assert.equal(directIds(first).length, 150, "the other chat is read whole");
	assert.deepEqual(directCounts(first), [{ considered: 151, covered: 150 }]);
	const { fingerprints, history_left } = first.state.direct_chat_messages as {
		fingerprints: Record<string, string>;
		history_left: Record<string, unknown>;
	};
	assert.equal(Object.keys(fingerprints).length, 150, "what was read is noted");
	assert.deepEqual(history_left, { "user-2": {} }, "the missing chat is named");

	const second = await sync(first.state, app);
	assert.deepEqual(directIds(second), [], "nothing is sent twice");
	assert.deepEqual(directCounts(second), [{ considered: 151, covered: 150 }]);

	server.gone = undefined;
	const back = await sync(second.state, app);
	assert.deepEqual(directIds(back).sort(), ["a-1000", "a-1001"]);
	assert.deepEqual(directCounts(back), [{ considered: 152, covered: 152 }]);
	assert.ok(
		!("history_left" in (back.state.direct_chat_messages as State)),
		"nothing is owed any more",
	);
});

test("a chat that is gone when nothing else was read does not fail the direct messages", async () => {
	server.gone = "user-2";
	const run = await sync({}, { collectionMode: "incremental" });
	assert.deepEqual(directCounts(run), [{ considered: 1, covered: 0 }]);
	assert.ok(run.state.direct_chat_messages);
});

test("a chat that is lost after its first page keeps that page and its place", async () => {
	const app = { collectionMode: "incremental" } as const;
	server.chat = messagesOf("d", 250);
	server.unknownPlace = "d-1150";
	const cut = await sync({}, app);
	assert.equal(directIds(cut).length, 100);
	assert.deepEqual(directCounts(cut), [{ considered: 101, covered: 100 }]);
	assert.deepEqual(owed(cut), { "user-2": { before_id: "d-1150" } });
	server.unknownPlace = undefined;
	const next = await sync(cut.state, app);
	assert.equal(new Set([...directIds(cut), ...directIds(next)]).size, 250);
});

test("an app that would drop the place, or replace the whole list, is told to ask again", async () => {
	server.chat = messagesOf("a", 2);
	server.otherChats = { "user-3": messagesOf("b", 3) };
	server.gone = "user-2";
	const told = async (app: Partial<CollectContext>) =>
		(await sync({}, app)).messages
			.filter((m) => m.type === "SKIP_RESULT")
			.map((m) => {
				const { reason, recovery_hint, stream } = m as {
					reason: string;
					recovery_hint?: unknown;
					stream?: string;
				};
				return { reason, recovery_hint, stream };
			});
	const expected = [
		{
			reason: "groupme_chat_not_given_deferred",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			stream: "direct_chat_messages",
		},
	];
	assert.deepEqual(await told({}), expected);
	assert.deepEqual(
		await told({ collectionMode: "full_refresh", replacesLists: true }),
		expected,
	);
});

test("a half-read chat that is then gone keeps its place, beside one that is unfinished", async () => {
	const app = { collectionMode: "incremental" } as const;
	server.chat = messagesOf("d", 250);
	server.otherChats = { "user-3": messagesOf("b", 150) };
	server.unknownPlace = "d-1150";
	const cut = await sync({}, app);
	server.unknownPlace = undefined;
	server.gone = "user-2";
	const later = await sync(cut.state, app);
	assert.deepEqual(directCounts(later), [{ considered: 151, covered: 150 }]);
	assert.deepEqual(owed(later), { "user-2": { before_id: "d-1150" } });

	// Now the other chat stops after one page as well.
	server.stop = "network";
	server.failAfter = server.pages.direct + 1;
	const both = await sync(later.state, app);
	assert.deepEqual(directCounts(both), [{ considered: 101, covered: 100 }]);
	assert.deepEqual(owed(both), {
		"user-2": { before_id: "d-1150" },
		"user-3": { before_id: "b-1050" },
	});
	assert.ok(
		both.said.some((t) => t.startsWith("Direct messages of 1 chat are")),
	);
});

test("messages that GroupMe counts but does not give are missing beside a gone chat", async () => {
	server.otherChats = { "user-3": messagesOf("b", 3) };
	server.gone = "user-2";
	server.notGiven = 4;
	const run = await sync({}, { collectionMode: "incremental" });
	assert.deepEqual(directCounts(run), [{ considered: 8, covered: 3 }]);
});

test("another refusal than 404 still fails the direct messages", async () => {
	server.otherChats = { "user-3": messagesOf("b", 3) };
	server.gone = "user-2";
	server.goneStatus = 422;
	const run = await sync({}, { collectionMode: "incremental" });
	assert.deepEqual(skips(run), [
		"direct_chat_messages stream_collection_failed",
	]);
	assert.equal(run.state.direct_chat_messages, undefined);
});

test("an app that replaces its lists keeps messages and files of a chat it could not read", async () => {
	const app = { collectionMode: "full_refresh", replacesLists: true } as const;
	const all = ["group_messages", "direct_chat_messages", "attachments"];
	const notices = [
		"direct_chat_messages groupme_chat_not_given_deferred",
		"attachments groupme_chat_not_given_deferred",
	];
	server.chat = messagesOf("a", 2);
	server.otherChats = { "user-3": messagesOf("b", 3) };
	assert.deepEqual(skips(await sync({}, app, all)), []);
	server.gone = "user-2";
	assert.deepEqual(skips(await sync({}, app, all)), notices);
	// The same for a chat whose page only failed this time.
	server.gone = undefined;
	server.stop = "network";
	server.failAfter = server.pages.direct + 1;
	assert.deepEqual(skips(await sync({}, app, all)), notices);
});
