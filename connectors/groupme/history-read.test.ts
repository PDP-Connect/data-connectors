// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The read of a group's older messages, over several syncs.
 *
 * `sync()` keeps state the way the server does. A stream's position is saved
 * only when the run reported no SKIP_RESULT for it (one that says "more to
 * come" does not count), and when every required file was saved or noted as a gap. Without that rule these tests would pass
 * while a real account reads everything again at every sync.
 */

import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, beforeEach, test } from "vitest";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	__resetHttpGovernorForTests,
	__setZeroDelayHttpGovernorForTests,
	collect,
	decodeHistoryLeft,
	openSavedAttachments,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

type Gap = CollectContext["detailGaps"][number];
type State = Record<string, unknown>;
type Message = Record<string, unknown> & { created_at: number; id: string };

const T0 = 1_700_000_000;
const PICTURE_HOST = "https://i.groupme.com/";

/** `count` messages of a group, ten seconds apart, oldest first. */
function messagesOf(group: string, count: number): Message[] {
	return Array.from({ length: count }, (_, i) => ({
		id: `${group}-${String(1000 + i)}`,
		text: "hi",
		created_at: T0 + i * 10,
		user_id: "user-2",
		name: "Bob",
		avatar_url: null,
		attachments: [],
		favorited_by: [],
		system: false,
	}));
}

const withPicture = (message: Message | undefined, name: string): Message => ({
	...(message as Message),
	attachments: [{ type: "image", url: `${PICTURE_HOST}${name}` }],
});

const picturesOf = (record: RecordData | undefined) =>
	(record?.attachments as { blob_id?: string }[] | undefined)?.map(
		(a) => a.blob_id,
	);

/** GroupMe with these groups. `fails` picks the message pages that answer 500. */
const server = {
	status: (_group: string, _query: URLSearchParams): number => 200,
	chat: null as null | { count: number; messages: Message[] },
	fails: (_group: string, _query: URLSearchParams): boolean => false,
	groups: {} as Record<string, Message[]>,
	pages: [] as string[],
	totals: {} as Record<string, number>,
};

function answer(url: URL): { body: unknown; status: number } {
	const ok = (response: unknown) => ({ body: { response }, status: 200 });
	if (url.pathname === "/v3/groups") {
		return ok(
			Object.entries(server.groups).map(([id, messages]) => ({
				id,
				name: "Test Group",
				description: null,
				avatar_url: null,
				created_at: T0,
				updated_at: T0,
				members_count: 3,
				messages_count: server.totals[id] ?? messages.length,
			})),
		);
	}
	if (url.pathname === "/v3/chats") {
		return ok([
			{
				last_message: "hi",
				last_message_at: T0,
				other_user: { id: "user-2", name: "Bob" },
			},
		]);
	}
	if (url.pathname === "/v3/direct_messages") {
		return ok({
			count: server.chat?.count,
			direct_messages: [...(server.chat?.messages ?? [])].reverse(),
		});
	}
	const group = url.pathname.split("/")[3] ?? "";
	const query = url.searchParams;
	server.pages.push(group);
	const status = server.status(group, query);
	if (status !== 200) return { body: { error: "fixture" }, status };
	if (server.fails(group, query)) {
		return { body: { error: "x" }, status: 500 };
	}
	const all = server.groups[group] ?? [];
	const limit = Number(query.get("limit"));
	const after = query.get("after_id");
	const before = query.get("before_id");
	const at = (id: string) => all.findIndex((m) => m.id === id);
	return ok({
		count: server.totals[group] ?? all.length,
		messages:
			after === null
				? all
						.slice(0, before === null ? undefined : at(before))
						.slice(-limit)
						.reverse()
				: all.slice(at(after) + 1).slice(0, limit),
	});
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
	server.status = () => 200;
	server.chat = null;
	server.fails = () => false;
	server.groups = {};
	server.pages = [];
	server.totals = {};
	globalThis.fetch = ((input: RequestInfo | URL) => {
		const { body, status } = answer(new URL(String(input)));
		return Promise.resolve(new Response(JSON.stringify(body), { status }));
	}) as typeof globalThis.fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	Date.now = realNow;
});

type Upload = (url: string) => Promise<unknown>;
const stored: Upload = (url) =>
	Promise.resolve({
		blob_id: `blob-of-${url.slice(PICTURE_HOST.length)}`,
		mime_type: "image/jpeg",
		sha256: "a".repeat(64),
		size_bytes: 4,
	});

/** Which streams' positions the server would not save after this run. */
function withheldStreams(messages: EmittedMessage[]): Set<string | undefined> {
	const withheld = new Set<string | undefined>();
	const gaps = new Set<string>();
	for (const m of messages) {
		if (m.type === "SKIP_RESULT") {
			if (!m.continuation) withheld.add(m.stream);
		} else if (m.type === "DETAIL_GAP") {
			gaps.add(String(m.record_key));
		}
	}
	for (const m of messages) {
		if (m.type === "DETAIL_COVERAGE") {
			const saved = new Set((m.hydrated_keys ?? []).map(String));
			if (
				m.required_keys.some(
					(key) => !(saved.has(String(key)) || gaps.has(String(key))),
				)
			) {
				withheld.add(m.state_stream);
			}
		}
	}
	return withheld;
}

async function sync(
	before: { gaps?: Gap[]; state: State },
	options: {
		collectionMode?: "full_refresh" | "incremental";
		host?: Pick<CollectContext, "dropsPlaceBesideNotice">;
		since?: number;
		streams?: string[];
		upload?: Upload;
	} = {},
) {
	const harness = makeRecordingEmit(validateRecord);
	const said: string[] = [];
	const names = options.streams ?? ["group_messages", "attachments"];
	const streams: StreamScope[] = names.map((name) => ({
		name,
		...(options.since === undefined || name === "attachments"
			? {}
			: {
					time_range: { since: new Date(options.since * 1000).toISOString() },
				}),
	}));
	server.pages = [];
	const context: Partial<CollectContext> = {
		...(options.host ?? { dropsPlaceBesideNotice: false }),
		credentials: { GROUPME_ACCESS_TOKEN: "test-access-token" },
		detailGaps: before.gaps ?? [],
		...(options.collectionMode
			? { collectionMode: options.collectionMode }
			: {}),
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
		state: before.state,
	};
	await collect(context as CollectContext, {
		budget: startRunWallClockBudget(Date.now, Date.now()),
		uploader: (options.upload ?? stored) as never,
	});

	const messages = harness.protocolMessages;
	const withheld = withheldStreams(messages);
	const state = { ...before.state };
	const gaps = new Map((before.gaps ?? []).map((g) => [g.record_key, g]));
	for (const m of messages) {
		if (m.type === "STATE" && !withheld.has(m.stream)) {
			state[m.stream] = structuredClone(m.cursor);
		} else if (m.type === "DETAIL_GAP") {
			gaps.set(m.record_key, {
				gap_id: `gap-${String(m.record_key)}`,
				detail_locator: m.detail_locator,
				record_key: m.record_key ?? null,
				status: "pending",
				stream: m.stream,
			});
		} else if (m.type === "DETAIL_GAP_RECOVERED") {
			gaps.delete(m.record_key);
		}
	}
	const sent = (stream: string) =>
		harness.emitted
			.filter((r) => r.stream === stream)
			.map((r) => r.data as RecordData);
	return {
		coverage: messages.find(
			(m) =>
				m.type === "DETAIL_COVERAGE" &&
				m.stream === names[0] &&
				m.state_stream === names[0],
		) as { considered?: number; covered?: number } | undefined,
		gaps: [...gaps.values()],
		messages,
		ids: sent(names[0] ?? "").map((r) => String(r.id)),
		pages: [...server.pages],
		readAgain: said.filter((t) => t.startsWith("Reading everything")).length,
		said,
		sent,
		state,
	};
}

/** The state as the released version saved it: without `read_since`. */
function asReleased(state: State): State {
	const { cursors, fingerprints } = state.group_messages as State;
	return { ...state, group_messages: { cursors, fingerprints } };
}

const countIn = (ids: string[], group: string) =>
	ids.filter((id) => id.startsWith(`${group}-`)).length;

test("a group whose total is higher than what GroupMe serves is read again once", async () => {
	server.groups = { g1: messagesOf("g1", 3), g2: messagesOf("g2", 250) };
	server.totals = { g1: 40 };
	const first = await sync({ state: {} });
	assert.equal(first.ids.length, 253);
	assert.deepEqual(
		[first.coverage?.considered, first.coverage?.covered],
		[290, 253],
		"the 37 missing messages are counted",
	);
	assert.ok(
		first.said.includes(
			"GroupMe's totals count 37 more messages than it gave us, in 1 group",
		),
	);

	const again = await sync({ state: asReleased(first.state) });
	assert.equal(again.readAgain, 1);
	const quiet = await sync(again);
	assert.deepEqual(
		[quiet.readAgain, quiet.ids, quiet.pages.length],
		[0, [], 4],
		"two requests per group: what is new, and the last messages",
	);
});

test("a message that appears behind the newest one still arrives, with its picture", async () => {
	server.groups = { g1: messagesOf("g1", 12) };
	server.totals = { g1: 40 };
	const all = server.groups.g1 ?? [];
	const late = withPicture(all[10], "late");
	server.groups.g1 = all.filter((m) => m.id !== late.id);
	const first = await sync({ state: {} });
	assert.equal(first.ids.length, 11);

	server.groups.g1 = all.map((m) => (m.id === late.id ? late : m));
	const second = await sync(first);
	assert.deepEqual(second.ids, [late.id]);
	assert.deepEqual(picturesOf(second.sent("group_messages")[0]), [
		"blob-of-late",
	]);
	assert.deepEqual((await sync(second)).ids, [], "it is sent once");
});

test("a page that fails during the re-read holds back only its own group", async () => {
	server.groups = {
		g1: messagesOf("g1", 250),
		g2: messagesOf("g2", 250),
		g3: messagesOf("g3", 250),
		g4: messagesOf("g4", 5),
	};
	// 50 messages of g1, g2 and g3 are newer than the start date.
	const first = await sync({ state: {} }, { since: T0 + 2000 });
	assert.equal(first.ids.length, 150);

	const newest = {
		...(server.groups.g4?.[4] as Message),
		id: "g4-new",
		created_at: T0 + 9000,
	};
	server.groups.g4?.push(newest);
	server.fails = (group, query) => group === "g3" && query.has("before_id");
	const failing = await sync(first);
	assert.equal(failing.ids[0], "g4-new", "new messages come first");
	assert.deepEqual(
		["g1", "g2", "g3", "g4"].map((g) => countIn(failing.ids, g)),
		[200, 200, 50, 6],
		"g3 stops at its second page, and the others are read whole",
	);

	const stillFailing = await sync(failing);
	assert.deepEqual(stillFailing.ids, []);
	assert.equal(stillFailing.readAgain, 0);
	assert.ok(
		stillFailing.said.includes(
			"Older messages of 1 group are still to be read; the next sync goes on with them",
		),
	);

	server.fails = () => false;
	const recovered = await sync(stillFailing);
	assert.deepEqual(
		[recovered.ids.length, countIn(recovered.ids, "g3")],
		[150, 150],
	);
	assert.deepEqual((await sync(recovered)).ids, []);
});

test("a group that answers no request for old messages does not stop the others", async () => {
	server.groups = { g1: messagesOf("g1", 150), g2: messagesOf("g2", 5) };
	const first = await sync({ state: {} }, { since: T0 + 9000 });
	server.groups.g2?.push({
		...(server.groups.g2[4] as Message),
		id: "g2-new",
		created_at: T0 + 9500,
	});
	server.fails = (group, query) => group === "g1" && !query.has("after_id");
	const failing = await sync(first);
	assert.equal(countIn(failing.ids, "g2"), 6);
	server.fails = () => false;
	const recovered = await sync(failing);
	assert.equal(countIn(recovered.ids, "g1"), 150);
	assert.equal(countIn(recovered.ids, "g2"), 0);
});

/** Every page takes this long on a fake clock. */
function pagesTake(minutes: number): void {
	let clock = realNow();
	Date.now = () => clock;
	server.fails = () => {
		clock += minutes * 60 * 1000;
		return false;
	};
}

const moreToRead = (run: { messages: EmittedMessage[] }) =>
	run.messages.filter((m) => m.type === "SKIP_RESULT" && m.continuation);

for (const collectionMode of ["incremental", "full_refresh"] as const) {
	test(`a long first read stops after 18 minutes, is saved, and goes on where it stopped (${collectionMode})`, async () => {
		server.groups = { g1: messagesOf("g1", 450), g2: messagesOf("g2", 250) };
		pagesTake(7);
		// The server asks for a full refresh only while nothing is saved.
		let run = await sync({ state: {} }, { collectionMode });
		const ids = [...run.ids];
		assert.equal(run.ids.length, 300, "three pages of 7 minutes");
		assert.equal(run.coverage, undefined, "no total while messages are missing");
		assert.equal(moreToRead(run).length, 1, "the server may start the next part");
		for (let i = 0; i < 6 && moreToRead(run).length > 0; i += 1) {
			run = await sync(run);
			ids.push(...run.ids);
		}
		assert.equal(ids.length, 700, "every message arrives, and none twice");
		assert.equal(new Set(ids).size, 700);
		assert.deepEqual(moreToRead(run), []);
		assert.deepEqual((await sync(run)).ids, []);
	});
}

test("a sync gets one page further even when the new messages took all its time", async () => {
	server.groups = { g1: messagesOf("g1", 250) };
	pagesTake(60);
	let run = await sync({ state: {} });
	assert.equal(run.ids.length, 100);
	run = await sync(run);
	assert.equal(run.ids.length, 100);
	run = await sync(run);
	assert.equal(run.ids.length, 50);
});

for (const [what, host] of [
	["says nothing, as the phone,", {}],
	["drops the place beside a notice", { dropsPlaceBesideNotice: true }],
] as const) {
	test(`where the app ${what} the read stops after an hour with a line only, and a full refresh does not stop`, async () => {
		server.groups = { g1: messagesOf("g1", 950) };
		pagesTake(7);
		const first = await sync({ state: {} }, { host });
		assert.deepEqual([first.ids.length, moreToRead(first)], [900, []]);
		assert.ok(first.said.some((line) => line.includes("still to be read")));
		const whole = await sync(
			{ state: {} },
			{ collectionMode: "full_refresh", host },
		);
		assert.equal(whole.ids.length, 950);
	});
}

test("a page that fails is not reported as more to come", async () => {
	server.groups = { g1: messagesOf("g1", 250) };
	server.fails = (_group, query) => query.has("before_id");
	assert.deepEqual(moreToRead(await sync({ state: {} })), []);
});

test("messages an older version held back but remembered as sent arrive after the update", async () => {
	server.groups = { g1: messagesOf("g1", 3) };
	const first = await sync({ state: {} });
	const updated = await sync({ state: asReleased(first.state) });
	assert.deepEqual(updated.ids, ["g1-1002", "g1-1001", "g1-1000"]);
	assert.deepEqual((await sync(updated)).ids, []);
});

test("the read after the update goes on with remembered messages when it was stopped", async () => {
	server.groups = { g1: messagesOf("g1", 250) };
	const first = await sync({ state: {} });
	server.fails = (_group, query) => query.has("before_id");
	const stopped = await sync({ state: asReleased(first.state) });
	assert.equal(stopped.ids.length, 100);
	server.fails = () => false;
	const rest = await sync(stopped);
	assert.equal(rest.ids.length, 150);
	assert.deepEqual((await sync(rest)).ids, []);
});

test("the read after the update keeps a stored picture that GroupMe no longer has", async () => {
	const messages = messagesOf("g1", 3);
	messages[0] = withPicture(messages[0], "gone.jpg");
	messages[1] = withPicture(messages[1], "there.jpg");
	server.groups = { g1: messages };
	const first = await sync({ state: {} });
	const updated = await sync(
		{ state: asReleased(first.state) },
		{
			upload: (url) =>
				url.endsWith("gone.jpg")
					? Promise.resolve({
							kind: "unavailable",
							reason: "provider_object_unavailable",
						})
					: stored(url),
		},
	);
	assert.deepEqual(
		updated.ids,
		["g1-1002", "g1-1001"],
		"sending the first message without its picture would erase it",
	);
	assert.deepEqual(picturesOf(updated.sent("group_messages")[1]), [
		"blob-of-there.jpg",
	]);
	assert.deepEqual((await sync(updated)).ids, []);
});

test("a picture that GroupMe no longer has does not make every sync read everything", async () => {
	const messages = messagesOf("g1", 250);
	messages[0] = withPicture(messages[0], "gone.jpg");
	server.groups = { g1: messages };
	const upload: Upload = () =>
		Promise.resolve({
			kind: "unavailable",
			reason: "provider_object_unavailable",
		});
	const first = await sync({ state: {} }, { upload });
	assert.equal(first.ids.length, 250);
	const quiet = await sync(first, { upload });
	assert.deepEqual([quiet.ids, quiet.pages.length], [[], 2]);
});

test("saved marks keep only valid values, including an explicit send_again", () => {
	const marks = decodeHistoryLeft({
		history_left: {
			first: { before_id: "older", send_again: true },
			second: { before_id: "older", send_again: false },
			third: { before_id: 2, send_again: "true" },
		},
	});
	assert.deepEqual(marks, {
		first: { before_id: "older", send_again: true },
		second: { before_id: "older" },
		third: {},
	});
	assert.deepEqual(decodeHistoryLeft({ history_left: [] }), {});
	const saved = openSavedAttachments({
		saved_attachments: {
			a: "blob-a",
			b: null,
			c: 17,
			d: {},
		},
	});
	assert.deepEqual(saved, { prior: { a: "blob-a", b: null }, next: {} });
});

test("a full refresh that is stopped goes on, and still sends old messages that changed", async () => {
	const all = messagesOf("g1", 450);
	server.groups = { g1: all };
	const first = await sync({ state: {} });
	for (const at of [0, 449]) {
		all[at] = { ...(all[at] as Message), favorited_by: ["user-9"] };
	}
	pagesTake(7);
	let run = await sync(first, { collectionMode: "full_refresh" });
	assert.deepEqual(run.ids, ["g1-1449"], "three pages, one changed message");
	assert.equal(moreToRead(run).length, 1);
	server.fails = () => false;
	for (const mode of ["incremental", "full_refresh"] as const) {
		assert.deepEqual(
			(await sync(run, { collectionMode: mode })).ids,
			["g1-1000"],
			`the next ${mode} sync goes on with the rest`,
		);
	}
	run = await sync(run);
	assert.deepEqual((await sync(run)).ids, []);
	const again = await sync(run, { collectionMode: "full_refresh" });
	assert.equal(again.pages.length, 5, "a finished one begins at the newest again");
});

test("a message that arrives between two parts of a full refresh is read", async () => {
	const all = messagesOf("g1", 450);
	server.groups = { g1: all };
	pagesTake(7);
	const first = await sync({ state: {} }, { collectionMode: "full_refresh" });
	all.push({ ...(all[0] as Message), id: "g1-2000", created_at: T0 + 9000 });
	const second = await sync(first, { collectionMode: "full_refresh" });
	assert.ok(second.ids.includes("g1-2000"));
});

test("failed file retries retain only the intended debt until its exact recovery receipt", async () => {
	const all = messagesOf("g1", 250);
	all[120] = withPicture(all[120], "slow.jpg");
	server.groups = { g1: all };
	const upload: Upload = () =>
		Promise.resolve({ kind: "failed", reason: "attachment_fetch_failed" });
	const first = await sync({ state: {} }, { upload });
	assert.equal(first.gaps.length, 1);
	const gap = first.gaps[0] as Gap;
	assert.deepEqual(gap.detail_locator, {
		kind: "groupme.group_message_file",
		group_id: "g1",
		created_at: T0 + 1200,
		message_id: "g1-1120",
		before_id: "g1-1121",
	});
	const owed = { ...gap, lease_id: "test-lease" };
	// A failed read of that page does not recover the file.
	server.fails = (_group, query) => query.get("before_id") === "g1-1121";
	const second = await sync({ ...first, gaps: [owed] });
	assert.equal(second.gaps.length, 1);
	assert.equal(
		second.messages.some((m) => m.type === "DETAIL_GAP_RECOVERED"),
		false,
	);
	server.fails = () => false;
	const third = await sync({ ...second, gaps: [owed] });
	assert.deepEqual(third.ids, ["g1-1120"]);
	assert.deepEqual(third.gaps, []);
	const recovered = third.messages.filter(
		(m) => m.type === "DETAIL_GAP_RECOVERED",
	);
	assert.deepEqual(recovered, [
		{
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: gap.gap_id,
			lease_id: "test-lease",
			record_key: String(gap.record_key),
			stream: "attachments",
		},
	]);
});

test("a file whose message is gone is never taken from another message", async () => {
	const all = messagesOf("g1", 250);
	all[120] = withPicture(all[120], "slow.jpg");
	all[119] = withPicture(all[119], "other.jpg");
	server.groups = { g1: all };
	const first = await sync(
		{ state: {} },
		{
			upload: (url) =>
				url.endsWith("slow.jpg")
					? Promise.resolve({
							kind: "failed",
							reason: "attachment_fetch_failed",
						})
					: stored(url),
		},
	);
	assert.equal(first.gaps.length, 1);
	server.groups = { g1: all.filter((m) => m.id !== "g1-1120") };
	const second = await sync(first);
	assert.deepEqual(second.ids, []);
	assert.deepEqual(second.sent("attachments"), []);
	// The page runs from a newer message to an older one, so it is gone, and
	// GroupMe is not asked for it again.
	assert.deepEqual(second.gaps, []);
	assert.deepEqual((await sync(second)).gaps, []);
});

test("a noted file is asked for again while GroupMe's page proves nothing", async () => {
	const all = messagesOf("g1", 250);
	all[120] = withPicture(all[120], "slow.jpg");
	server.groups = { g1: all };
	const upload = (url: string) =>
		url.endsWith("slow.jpg")
			? Promise.resolve({
					kind: "failed" as const,
					reason: "attachment_fetch_failed",
				})
			: stored(url);
	const first = await sync({ state: {} }, { upload });
	assert.equal(first.gaps.length, 1);
	// Nothing older is left, so the page is empty and may only be short.
	server.groups = { g1: all.slice(121) };
	const second = await sync(first, { upload });
	assert.deepEqual(second.gaps, first.gaps);
	server.groups = { g1: all };
	assert.deepEqual((await sync(second)).gaps, []);
});

test("a note that is not about a group file asks GroupMe for nothing", async () => {
	server.groups = { g1: messagesOf("g1", 3) };
	const first = await sync({ state: {} });
	const quiet = await sync(first);
	const place = {
		kind: "groupme.group_message_file",
		group_id: "g1",
		created_at: T0 + 10,
		message_id: "g1-1001",
	};
	const note = (stream: string, detail_locator: object, key: string) =>
		({
			detail_locator,
			gap_id: `gap-${key}`,
			record_key: key,
			status: "pending",
			stream,
		}) as Gap;
	const other = await sync({
		...first,
		gaps: [
			note("attachments", { ...place, kind: "groupme.other" }, "a"),
			note("groups", place, "b"),
			note("attachments", { ...place, group_id: 1 }, "c"),
			note("attachments", { ...place, message_id: 1 }, "d"),
			note("attachments", { ...place, created_at: "1" }, "e"),
		],
	});
	assert.deepEqual(other.pages, quiet.pages);
	assert.deepEqual([other.ids, other.gaps.length], [[], 5]);
});

test("saved pictures stay known while older messages are still to be read", async () => {
	const all = messagesOf("g1", 250);
	all[5] = withPicture(all[5], "old.jpg");
	server.groups = { g1: all };
	const first = await sync({ state: {} });
	const position = first.state.group_messages as Record<string, unknown>;
	assert.equal(Object.keys(position.saved_attachments as object).length, 1);
	server.fails = (_group, query) => query.get("before_id") === "g1-1100";
	const second = await sync({
		state: {
			...first.state,
			group_messages: {
				...position,
				history_left: { g1: { before_id: "g1-1100" } },
			},
		},
	});
	const kept = second.state.group_messages as Record<string, unknown>;
	assert.deepEqual(kept.history_left, { g1: { before_id: "g1-1100" } });
	assert.deepEqual(kept.saved_attachments, position.saved_attachments);
});

test("an invalid position restarts the walk without losing or inventing send_again", async () => {
	server.groups = { g1: messagesOf("g1", 250) };
	const first = await sync({ state: {} });
	const position = first.state.group_messages as Record<string, unknown>;
	for (const again of [true, false]) {
		server.status = (_group, query) => (query.has("after_id") ? 400 : 200);
		server.fails = (_group, query) => query.has("before_id");
		const next = await sync({
			state: {
				...first.state,
				group_messages: {
					...position,
					history_left: {
						g1: {
							before_id: "g1-1050",
							...(again ? { send_again: true } : {}),
						},
					},
				},
			},
		});
		assert.deepEqual(
			(next.state.group_messages as Record<string, unknown>).history_left,
			{ g1: { before_id: "g1-1150", ...(again ? { send_again: true } : {}) } },
		);
		assert.equal(next.ids.length, again ? 100 : 0);
	}
});

test("a sign-in refusal while reading older messages ends the run before the next group", async () => {
	server.groups = { g1: messagesOf("g1", 250), g2: messagesOf("g2", 3) };
	server.status = (_group, query) => (query.has("before_id") ? 401 : 200);
	await assert.rejects(sync({ state: {} }), /groupme_auth_failed/);
	assert.deepEqual(server.pages, ["g1", "g1"]);
});

test("a picture that could not be saved is tried again by itself", async () => {
	for (const at of [0, 120, 249]) {
		const messages = messagesOf("g1", 250);
		messages[at] = withPicture(messages[at], "slow.jpg");
		server.groups = { g1: messages };
		const upload: Upload = () =>
			Promise.resolve({ kind: "failed", reason: "attachment_fetch_failed" });
		const first = await sync({ state: {} }, { upload });
		assert.equal(first.gaps.length, 1);
		assert.deepEqual(first.gaps[0]?.detail_locator, {
			kind: "groupme.group_message_file",
			group_id: "g1",
			created_at: T0 + at * 10,
			message_id: `g1-${String(1000 + at)}`,
			...(at === 249 ? {} : { before_id: `g1-${String(1001 + at)}` }),
		});

		const second = await sync(first, { upload });
		assert.deepEqual([second.ids, second.pages.length], [[], 3]);
		assert.equal(second.gaps.length, 1, "still owed");

		const third = await sync(second);
		assert.deepEqual(third.ids, [`g1-${String(1000 + at)}`]);
		assert.deepEqual(picturesOf(third.sent("group_messages")[0]), [
			"blob-of-slow.jpg",
		]);
		assert.equal(third.sent("attachments")[0]?.hydration_status, "hydrated");
		assert.deepEqual(third.gaps, []);

		// A later like must not send the message without its picture.
		messages[at] = { ...(messages[at] as Message), favorited_by: ["u1"] };
		const liked = await sync(third);
		assert.deepEqual(
			liked.sent("group_messages").map(picturesOf),
			at === 249 ? [["blob-of-slow.jpg"]] : [],
		);
	}
});

test("a new message whose picture could not be saved does not hold back the position", async () => {
	const messages = messagesOf("g1", 2);
	server.groups = { g1: messages };
	const first = await sync({ state: {} });
	messages.push(
		withPicture(
			{ ...(messages[1] as Message), id: "g1-new", created_at: T0 + 500 },
			"slow.jpg",
		),
	);
	const second = await sync(first, {
		upload: () =>
			Promise.resolve({ kind: "failed", reason: "attachment_fetch_failed" }),
	});
	assert.deepEqual(second.ids, ["g1-new"]);
	assert.deepEqual(second.gaps[0]?.detail_locator, {
		kind: "groupme.group_message_file",
		group_id: "g1",
		created_at: messages[2]?.created_at ?? Number.NaN,
		message_id: "g1-new",
		after_id: "g1-1001",
	});
	// By then it is no longer among the newest messages of the group.
	messages.push(
		...messagesOf("g1", 150).map((m, i) => ({
			...m,
			id: `g1-later-${String(1000 + i)}`,
			created_at: T0 + 1000 + i,
		})),
	);
	const third = await sync(second);
	assert.equal(third.ids.length, 151);
	assert.ok(third.ids.includes("g1-new"));
	assert.deepEqual(third.gaps, []);
});

test("direct messages GroupMe counts but does not serve do not make every sync send all", async () => {
	server.chat = { count: 5, messages: messagesOf("dm", 3) };
	const streams = ["direct_chat_messages"];
	const first = await sync({ state: {} }, { streams });
	assert.equal(first.ids.length, 3);
	assert.deepEqual(
		[first.coverage?.considered, first.coverage?.covered],
		[5, 3],
	);
	assert.ok(
		first.said.includes(
			"GroupMe's totals count 2 more direct messages than it gave us",
		),
	);
	assert.deepEqual((await sync(first, { streams })).ids, []);
});

test("sending groups and direct chats again is announced", async () => {
	server.groups = { g1: [] };
	const streams = ["groups", "direct_messages"];
	const first = await sync({ state: {} }, { since: T0 + 1000, streams });
	assert.equal(first.readAgain, 0);
	const second = await sync(first, { streams });
	assert.equal(second.readAgain, 2, "one sentence for each");
	assert.equal((await sync(second, { streams })).readAgain, 0);
});
