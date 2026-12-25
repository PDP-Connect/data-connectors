// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestedStreamsOnly } from "./requested-streams-only.ts";

const PARENTS = { messages: ["chats"], attachments: ["messages"] };
const NOTICE = {
	type: "SKIP_RESULT",
	reason: "source_unreadable",
	message: "The chats could not be read.",
};
const GAP = {
	type: "DETAIL_GAP",
	stream: "chats",
	reason: "temporary_unavailable",
	retryable: true,
	status: "pending",
};
const report = (stream: string, parent: string, more: object = {}) => ({
	type: "DETAIL_COVERAGE",
	reference_only: true,
	stream,
	state_stream: parent,
	required_keys: ["a", "b"],
	hydrated_keys: ["a"],
	gap_keys: ["b"],
	...more,
});
const shown = (
	message: { type: string; [field: string]: unknown },
	asked = ["messages"],
	parents: Record<string, string[]> = PARENTS,
): object[] => new RequestedStreamsOnly(asked, parents).shown(message);

for (const message of [
	{ type: "PROGRESS", stream: "messages", message: "Reading" },
	{ type: "PROGRESS", message: "Reading" },
	{ type: "SKIP_RESULT", reason: "x" },
	{ ...NOTICE, stream: "messages" },
	{ ...GAP, stream: "messages" },
	report("messages", "messages"),
	{ type: "DONE", status: "succeeded" },
])
	test(`${message.type} about ${"stream" in message ? message.stream : "no list"} goes out as it is`, () => {
		const [only, ...others] = shown(message);
		assert.equal(only, message);
		assert.deepEqual(others, []);
	});

test("a line about a list that was not asked for goes out without the name", () => {
	const line = {
		type: "PROGRESS",
		stream: "chats",
		message: "Reading",
		count: 2,
	};
	assert.deepEqual(shown(line), [
		{ type: "PROGRESS", message: "Reading", count: 2 },
	]);
	assert.equal(line.stream, "chats", "the connector's message is unchanged");
});

test("a row, a place or a repaired item of a list that was not asked for stays inside", () => {
	for (const type of [
		"RECORD",
		"STATE",
		"DETAIL_GAP_RECOVERED",
		"DETAIL_GAP_ATTEMPTED",
	])
		assert.deepEqual(shown({ type, stream: "chats" } as { type: string }), []);
});

test("a notice about a parent stands under each asked list that hangs on it", () => {
	const notice = { ...NOTICE, stream: "chats" };
	assert.deepEqual(shown(notice), [{ ...NOTICE, stream: "messages" }]);
	assert.deepEqual(
		shown(notice, ["attachments", "contacts"]),
		[{ ...NOTICE, stream: "attachments" }],
		"also through a list between them",
	);
	assert.deepEqual(
		shown(notice, ["contacts", "calls"]),
		[
			{ ...NOTICE, stream: "contacts" },
			{ ...NOTICE, stream: "calls" },
		],
		"where the manifest does not say it, under every asked list",
	);
	assert.deepEqual(
		shown({ ...NOTICE, stream: "messages" }, ["chats"]),
		[],
		"what hangs on an asked list and was not asked for is no loss",
	);
});

test("several lists that hang on one not asked for get one notice each, and no report", () => {
	const asked = ["messages", "attachments"];
	const each = (message: object) =>
		asked.map((stream) => ({ ...message, stream }));
	const view = new RequestedStreamsOnly(asked, PARENTS);
	assert.deepEqual(
		view.shown({ ...NOTICE, stream: "chats" }),
		each(NOTICE),
		"a notice",
	);
	const [first, second, ...more] = view.shown<{ type: string }>(GAP);
	assert.deepEqual(
		[first, second].map((one) => (one as unknown as typeof GAP).stream),
		asked,
		"one item",
	);
	assert.deepEqual([...more, ...view.shown(GAP)], [], "the next item");
	const counts = { ...report("chats", "chats"), gap_keys: [] };
	assert.deepEqual(
		view.shown(counts).map((one) => {
			const { stream, type } = one as unknown as typeof GAP;
			return [type, stream];
		}),
		asked.map((stream) => ["SKIP_RESULT", stream]),
		"counts",
	);
	const place = { type: "STATE", stream: "attachments", cursor: {} };
	assert.ok(!view.shown(place).includes(place));
	assert.deepEqual(view.heldPlaces(), []);
});

test("a notice that would move the place on loses what moves it", () => {
	const [notice] = shown({
		...NOTICE,
		stream: "chats",
		reason: "chats_deferred",
		continuation: { remaining: true },
	} as { type: string });
	assert.deepEqual(notice, {
		...NOTICE,
		stream: "messages",
		reason: "list_not_read_to_its_end",
	});
});

test("items of a parent that could not be read give one notice; one that never can be, a line", () => {
	const only = new RequestedStreamsOnly(["messages"], PARENTS);
	const [notice] = only.shown<{ type: string }>(GAP);
	assert.deepEqual(notice, {
		type: "SKIP_RESULT",
		stream: "messages",
		reason: "temporary_unavailable",
		message: "One item could not be read. The next sync tries again.",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	});
	assert.deepEqual(only.shown(GAP), []);
	const [line] = only.shown({
		...GAP,
		reason: "source_unrepresentable",
		retryable: false,
	});
	assert.equal(line?.type, "PROGRESS");
});

test("counts under a parent that was not asked for stand under the list itself", () => {
	const alone = {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		stream: "messages",
		state_stream: "messages",
		required_keys: [],
		hydrated_keys: [],
	};
	const message = report("messages", "chats");
	assert.deepEqual(shown(message, ["messages"], {}), [
		{ ...alone, considered: 2, covered: 1 },
	]);
	assert.deepEqual(
		shown({ ...message, considered: 5, covered: 3 }, ["messages"], {}),
		[{ ...alone, considered: 5, covered: 3 }],
	);
	// The server refuses that form when the manifest names the parent.
	const missing = {
		type: "SKIP_RESULT",
		stream: "messages",
		reason: "some_items_not_read",
		message: "2 of 5 could not be read. A later sync tries again.",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	};
	assert.deepEqual(shown({ ...message, considered: 5, covered: 3 }), [missing]);
	assert.deepEqual(
		shown({ ...report("chats", "chats"), considered: 5, covered: 3 }),
		[missing],
		"chats that are missing take their messages with them",
	);
	const [line] = shown(message);
	assert.deepEqual(line, {
		type: "PROGRESS",
		stream: "messages",
		message: "1 of 2 could not be read. A later sync tries again.",
	});
	assert.deepEqual(
		shown(
			report("messages", "chats", { hydrated_keys: ["a", "b"], gap_keys: [] }),
		),
		[],
	);
});

test("a second report for one list and place is a notice when something is missing", () => {
	const only = new RequestedStreamsOnly(["messages"]);
	const whole = report("messages", "messages", {
		hydrated_keys: ["a", "b"],
		gap_keys: [],
	});
	assert.deepEqual(only.shown(whole), [whole]);
	assert.deepEqual(only.shown(whole), []);
	const [notice] = only.shown(report("messages", "messages"));
	assert.equal(notice?.type, "SKIP_RESULT");
});

test("the place of a list whose parent was not asked for waits for the end", () => {
	const place = { type: "STATE", stream: "messages", cursor: { at: 2 } };
	const done = { type: "DONE", status: "succeeded" };
	const after = (asked: string[], ...sent: { type: string }[]) => {
		const view = new RequestedStreamsOnly(asked, PARENTS);
		return sent.flatMap((message) => view.shown(message));
	};
	const older = { ...place, cursor: { at: 1 } };
	assert.deepEqual(after(["messages"], older, place, done), [place, done]);
	assert.deepEqual(after(["messages", "chats"], older, place, done), [
		older,
		place,
		done,
	]);
	for (const missing of [
		{ ...NOTICE, stream: "chats" },
		{ ...NOTICE, stream: "messages" },
		GAP,
		{ ...report("messages", "chats"), considered: 5, covered: 3 },
	])
		for (const sent of [
			[missing, place],
			[place, missing],
		])
			assert.ok(!after(["messages"], ...sent, done).includes(place));
});

test("a failed list is reported for the lists it touches", () => {
	const only = new RequestedStreamsOnly(["messages", "contacts"], PARENTS);
	assert.deepEqual(only.touchedBy("messages"), ["messages"]);
	assert.deepEqual(only.touchedBy("chats"), ["messages"]);
	assert.deepEqual(only.touchedBy("attachments"), []);
	assert.deepEqual(only.touchedBy("calls"), ["messages", "contacts"]);
});

test("the collector on the computer gets every place at once, as sent", () => {
	const chats = { type: "STATE", stream: "chats", cursor: {} };
	const messages = { ...chats, stream: "messages" };
	const seen = (isServer: boolean) => {
		const view = new RequestedStreamsOnly(["messages"], PARENTS, isServer);
		return [chats, messages].map((place) => view.shown(place));
	};
	assert.deepEqual(seen(true), [[], []]);
	assert.deepEqual(seen(false), [[chats], [messages]]);
});

test("a place still goes out beside a notice that does not hold it, and only once", () => {
	const place = { type: "STATE", stream: "messages", cursor: {} };
	const mine = { ...NOTICE, stream: "messages" };
	for (const kind of [
		{ continuation: { boundary: "page" } },
		{ reason: "page_limit_deferred" },
		{ reason: "shape_check_unmodeled_value" },
	]) {
		const view = new RequestedStreamsOnly(["messages"], PARENTS);
		view.shown({ ...mine, ...kind });
		view.shown(place);
		assert.deepEqual(view.heldPlaces(), [place]);
		assert.deepEqual(view.heldPlaces(), []);
	}
});

test("counts speak without keys", () => {
	const counts = (considered: number, covered: number) => ({
		...report("chats", "chats"),
		required_keys: [],
		hydrated_keys: [],
		gap_keys: [],
		considered,
		covered,
	});
	// No manifest names a parent here, so the asked list may be whole.
	assert.deepEqual(
		shown(counts(5, 3), ["messages"], {}).map(
			(one) => (one as { type: string }).type,
		),
		["PROGRESS"],
	);
	const view = new RequestedStreamsOnly(["chats"], PARENTS);
	view.shown(counts(5, 5));
	assert.deepEqual(
		view.shown(counts(5, 3)).map((one) => one.type),
		["SKIP_RESULT"],
	);
	const [more] = shown(
		{ ...counts(3, 5), state_stream: "other" },
		["chats"],
		{},
	);
	assert.equal((more as { covered: number }).covered, 3);
});

test("the line counts the named gaps when the counts look complete", () => {
	const [line] = shown({
		...report("messages", "chats"),
		considered: 2,
		covered: 2,
	});
	assert.match(String((line as { message: string }).message), /^1 of 2 could/);
});
