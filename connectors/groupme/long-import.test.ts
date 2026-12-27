// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A first import with a long history finishes by itself, whatever stops it.
 *
 * One group gains 450 new messages (five pages) after its position was
 * saved, and one direct chat holds 450 messages never read. Each way of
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
const DIRECT = 450;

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
	group: [] as Message[],
	otherChats: {} as Record<string, Message[]>,
	pages: { direct: 0, group: 0 },
	served: { direct: 0, group: 0 },
	stop: "time" as Stop,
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
	server.pages[kind] += 1;
	const all = direct
		? (server.otherChats[url.searchParams.get("other_user_id") ?? ""] ??
			server.chat)
		: server.group;
	const messages = pageOf(all, url.searchParams);
	server.served[kind] += messages.length;
	return ok(
		direct
			? { count: all.length, direct_messages: messages }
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
	server.group = messagesOf("g", 1);
	server.otherChats = {};
	server.pages = { direct: 0, group: 0 };
	server.served = { direct: 0, group: 0 };
	server.stop = "time";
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
	said: string[];
	state: State;
}

async function sync(state: State): Promise<Run> {
	const harness = makeRecordingEmit(validateRecord);
	const said: string[] = [];
	const names = ["group_messages", "direct_chat_messages"];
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
	// history arrives: 450 new group messages and a 450-message direct chat.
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
	let state = first.state;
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
		// Three 25-minute pages per stream fit the hour; the rest next sync.
		// The direct chat is then rechecked whole, as every sync does, and
		// that recheck is divided over two more syncs at this page pace.
		time: {
			duplicates: 0,
			firstCoverage: [],
			firstIds: 600,
			held: NEW_GROUP + DIRECT,
			servedDirect: 1100,
			servedGroup: 751,
			syncs: 4,
		},
		// The killed sync's 300 records are sent again from the saved
		// position; nothing older is read again.
		killed: {
			duplicates: 300,
			firstCoverage: [],
			firstIds: 600,
			held: NEW_GROUP + DIRECT,
			servedDirect: 1350,
			servedGroup: 1002,
			syncs: 5,
		},
		// Two pages per stream land before the failure; the position after
		// them is saved, so the next sync goes on from there.
		network: {
			duplicates: 0,
			firstCoverage: [],
			firstIds: 400,
			held: NEW_GROUP + DIRECT,
			servedDirect: 1000,
			servedGroup: 651,
			syncs: 3,
		},
		rate: {
			duplicates: 0,
			firstCoverage: [],
			firstIds: 400,
			held: NEW_GROUP + DIRECT,
			servedDirect: 1000,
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

test("chats that are already read do not keep the others from their turn", async () => {
	Date.now = () => server.clock;
	server.chat = messagesOf("a", 150);
	server.otherChats = {
		"user-3": messagesOf("b", 150),
		"user-4": messagesOf("c", 150),
		"user-5": messagesOf("d", 150),
	};
	const held = new Set<string>();
	const go = async (state: State, left: number): Promise<void> => {
		if (left === 0) return;
		const run = await sync(state);
		for (const id of run.ids) if (!id.startsWith("g-")) held.add(id);
		return go(run.state, left - 1);
	};
	await go({}, 6);
	assert.equal(held.size, 600, "every chat is read to its end");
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
	assert.ok(cut.said.some((t) => t.startsWith("New messages of 1 group are still")));
	assert.deepEqual(savedIn(cut.state), savedIn(setup.state));
});
