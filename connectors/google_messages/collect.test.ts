// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A sync over a made-up phone: what is stored, what is asked, what is saved. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { consentTimeFieldResolver } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import { assertPlaceMoves } from "../_conformance/host-model/moves-on.ts";
import { collect, STREAMS } from "./collect.ts";
import { ME, type MemoryChat, MemoryPhone } from "./memory-phone.ts";
import { messageId } from "./records.ts";
import { validateRecord } from "./schemas.ts";
import { A, ago, B, chat, MANIFEST, msg, NOW, Run } from "./test-support.ts";

const allTexts = (chats: MemoryChat[]) =>
	chats.flatMap((one) => one.messages.map((m) => `text ${m.key}`)).sort();

test("a first sync stores every stream of all three folders", async () => {
	const chats = [
		chat(A, 8, 30),
		chat(B, 2, 20, { folder: "archive" }),
		chat("22000", 1, 10, { folder: "spam_and_blocked" }),
	];
	const run = new Run(chats);
	const result = await run.sync();
	assert.equal(result.error, undefined);
	assert.deepEqual(run.texts(), allTexts(chats));
	assert.deepEqual(
		run
			.stored("conversations")
			.map((one) => one.folder)
			.sort(),
		["archive", "inbox", "spam_and_blocked"],
	);
	assert.equal(run.stored("participants").length, 4);
	assert.deepEqual(run.stored("account_profile"), [
		{ id: "account_profile", phone_numbers: [ME], name: "Sample Person" },
	]);
	assert.deepEqual(
		run
			.stored("participants")
			.map((one) => one.kind)
			.sort(),
		["phone", "phone", "phone", "short_code"],
	);
	assert.equal(run.skips().length, 0);
});

test("the newest of every conversation comes before any history", async () => {
	const run = new Run([chat(A, 8, 30), chat(B, 8, 1)]);
	await run.sync();
	assert.deepEqual(
		run.read().map((one) => [one.chat, one.beforeMs === null]),
		[
			[1, true],
			[0, true],
			[1, false],
			[1, false],
			[1, false],
			[0, false],
			[0, false],
			[0, false],
		],
	);
});

test("an unchanged conversation is not asked again, a changed one from the top until a week below", async () => {
	const chats = [chat(A, 40, 8), chat(B, 4, 20)];
	const run = new Run(chats);
	run.phone.pageSize = 5;
	await run.sync();
	await run.sync();
	assert.deepEqual(run.read(), []);

	chats[0]?.messages.push(msg("new", NOW + 1000));
	await run.sync();
	// 7 days below the newest, in pages of four: the fifth of each is left to
	// the next, for its millisecond may go on there.
	assert.deepEqual(
		run.read().map((one) => one.chat),
		[0, 0, 0],
	);
	assert.deepEqual(run.texts(), allTexts(chats));
});

test("a conversation of the last week is read again, so a reaction arrives alone", async () => {
	const chats = [chat(A, 3, 1), chat(B, 3, 30)];
	const run = new Run(chats);
	await run.sync();
	for (const one of chats) {
		const [first] = one.messages;
		assert.ok(first);
		first.reaction = "👍";
	}
	await run.sync();
	assert.deepEqual(run.read(), [{ chat: 0, beforeMs: null }]);
	assert.deepEqual(
		run
			.stored("messages")
			.filter((one) => (one.reactions as unknown[]).length > 0)
			.map((one) => one.text),
		["text 01-0"],
	);
	assert.equal(run.skips().length, 0);
});

test("the rereading comes after the history, and owes nothing when the time is up", async () => {
	const run = new Run([chat(A, 3, 1), chat(B, 12, 30)]);
	let left = 1;
	await run.sync({ budget: { shouldStop: () => left-- <= 0 } }, ["messages"]);
	await run.sync({}, ["messages"]);
	assert.deepEqual(run.read().at(-1), { chat: 0, beforeMs: null });
	assert.equal(run.read().filter((one) => one.chat === 0).length, 1);
	left = 0;
	await run.sync({ budget: { shouldStop: () => true } }, ["messages"]);
	assert.equal(run.skips().length, 0);
});

test("an edit and a reaction of the last week arrive with the next message", async () => {
	const chats = [chat(A, 4, 1)];
	const run = new Run(chats);
	await run.sync();
	const [first] = chats[0]?.messages ?? [];
	assert.ok(first);
	first.text = "edited";
	first.reaction = "👍";
	chats[0]?.messages.push(msg("new", NOW - 1000));
	await run.sync();
	assert.equal(run.stored("messages").length, 5);
	const edited = run.stored("messages").find((one) => one.text === "edited");
	assert.deepEqual(edited?.reactions, [{ emoji: "👍", sender_ids: [ME] }]);
});

test("a reply names its target, also from a later page; else null", async () => {
	const chats: MemoryChat[] = [
		{
			address: A,
			messages: [
				msg("1", ago(9)),
				msg("2", ago(8)),
				msg("3", ago(7)),
				msg("4", ago(6), { replyTo: "1" }),
				msg("5", ago(5), { replyTo: "gone" }),
			],
		},
	];
	const run = new Run(chats);
	run.phone.pageSize = 2;
	await run.sync();
	const byText = new Map(run.stored("messages").map((one) => [one.text, one]));
	assert.equal(byText.get("text 4")?.reply_to_id, byText.get("text 1")?.id);
	assert.equal(byText.get("text 5")?.reply_to_id, null);
	assert.equal(run.stored("messages").length, 5);
});

test("a new phone, with new row numbers, adds no record twice", async () => {
	const chats = [
		chat(A, 6, 0),
		{
			...chat(B, 3, 2),
			group: { id: "g-1", members: [A, B] },
			address: undefined,
		},
	] as MemoryChat[];
	const run = new Run(chats);
	await run.sync();
	const ids = (stream: string) =>
		run
			.stored(stream)
			.map((one) => one.id)
			.sort();
	const before = [ids("conversations"), ids("messages")];
	run.phone.renumber();
	await run.sync();
	assert.deepEqual([ids("conversations"), ids("messages")], before);
});

test("two messages of one sender at one millisecond are two records", async () => {
	const run = new Run([
		{
			address: A,
			messages: [
				msg("x", ago(1), { text: "b" }),
				msg("y", ago(1), { text: "a" }),
			],
		},
	]);
	await run.sync();
	const [first, second] = run
		.stored("messages")
		.sort((a, b) => String(a.text).localeCompare(String(b.text)));
	assert.equal(second?.id, `${String(first?.id)}_2`);
});

test("drafts are never records", async () => {
	const run = new Run([
		{
			address: A,
			messages: [msg("1", ago(2)), msg("d", ago(1), { status: 3 })],
		},
	]);
	await run.sync();
	assert.deepEqual(run.texts(), ["text 1"]);
});

test("a message on the way younger than a day waits, and the place does not pass it", async () => {
	const chats: MemoryChat[] = [
		{
			address: A,
			messages: [
				msg("old", ago(30)),
				msg("out", NOW - 3600_000, { status: 5, from: ME }),
				msg("after", NOW - 60_000),
			],
		},
	];
	const run = new Run(chats);
	await run.sync();
	assert.deepEqual(run.texts(), ["text after", "text old"]);
	const [sent] = chats[0]?.messages.filter((one) => one.key === "out") ?? [];
	assert.ok(sent);
	sent.status = 2;
	await run.sync();
	assert.deepEqual(run.texts(), ["text after", "text old", "text out"]);
	// Older than a day it is taken as it is.
	const old = new Run([
		{ address: A, messages: [msg("stuck", ago(2), { status: 5, from: ME })] },
	]);
	await old.sync();
	assert.equal(old.stored("messages")[0]?.status, "sending");
});

test("a note is an event with no delivery status; a deleted message stays", async () => {
	const run = new Run([
		{
			address: A,
			messages: [
				msg("j", ago(3), { status: 200 }),
				msg("gone", ago(2), { status: 23, from: ME, text: null }),
			],
		},
	]);
	await run.sync();
	const stored = run.stored("messages");
	assert.deepEqual(
		stored.map((one) => [one.kind, one.event, one.status]).sort(),
		[
			["event", "joined", null],
			["message", null, "deleted"],
		],
	);
});

test("when the time is up, later syncs go on where this one stopped", async () => {
	const chats = [chat(A, 9, 30), chat(B, 9, 10)];
	const run = new Run(chats);
	let left = 3;
	const budget = { shouldStop: () => left-- <= 0 };
	for (const host of HOSTS) {
		const fresh = new Run(chats);
		left = 3;
		await fresh.sync({ budget }, ["messages"], host);
		assert.ok(fresh.stored("messages").length < 18, host.name);
		assert.ok(fresh.stored("messages").length >= 6, host.name);
		assert.deepEqual(
			fresh.skips().map((one) => one.reason),
			["messages_deferred"],
			host.name,
		);
		// The former desktop app kept no place beside a notice.
		if (host.name !== "desktop")
			assert.ok(fresh.kept.positions.messages, host.name);
	}
	left = 3;
	await run.sync({ budget }, ["messages"]);
	const asked = run.read();
	await run.sync({}, ["messages"]);
	assert.deepEqual(run.texts(), allTexts(chats));
	const again = new Set(asked.map((one) => `${one.chat}:${one.beforeMs}`));
	assert.ok(
		run.read().every((one) => !again.has(`${one.chat}:${one.beforeMs}`)),
	);
});

test("a request to slow down ends the walk at once; what was read stays", async () => {
	const chats = [chat(A, 3, 11), chat(B, 3, 12), chat("22000", 3, 13)];
	const run = new Run(chats);
	run.phone.fail("rate_limited", 1, (one) => one.chat === 1);
	await run.sync({}, ["messages"]);
	assert.deepEqual(
		run.read().map((one) => one.chat),
		[0, 1],
	);
	assert.ok(run.said("asked to slow down"));
	await run.sync({}, ["messages"]);
	assert.deepEqual(run.texts(), allTexts(chats));
});

test("a conversation that fails does not stop the others", async () => {
	const chats = [chat(A, 3, 1), chat(B, 3, 2)];
	const run = new Run(chats);
	run.phone.fail("phone_not_answering", 1, (one) => one.chat === 0);
	await run.sync();
	assert.equal(run.error, undefined);
	assert.deepEqual(run.texts(), allTexts([chats[1] as MemoryChat]));
	await run.sync();
	assert.deepEqual(run.texts(), allTexts(chats));
});

test("three conversations in a row without an answer stop the sync; the place is kept", async () => {
	const chats = [1, 2, 3, 4, 5].map((n) => chat(`+1555555010${n}`, 2, 10 + n));
	const run = new Run(chats);
	run.phone.fail(
		"phone_not_answering",
		Number.POSITIVE_INFINITY,
		(one) => one.kind === "messages" && (one.chat ?? 0) >= 1,
	);
	await run.sync({}, ["messages"]);
	// The first one answered; three failures; the fifth is not asked.
	assert.equal(run.read().length, 4);
	assert.equal(run.stored("messages").length, 2);
	assert.ok(run.kept.positions.messages);
	run.phone.heal();
	await run.sync({}, ["messages"]);
	assert.deepEqual(run.texts(), allTexts(chats));
	assert.ok(run.read().every((one) => one.chat !== 0));
});

test("a phone that answers nothing is said to the person, and no auth failure", async () => {
	const run = new Run([chat(A, 2, 1), chat(B, 2, 2), chat("22000", 1, 3)]);
	run.phone.fail(
		"phone_not_answering",
		Number.POSITIVE_INFINITY,
		(one) => one.kind === "messages",
	);
	await run.sync({}, ["messages"]);
	assert.equal(run.error, undefined);
	assert.deepEqual(run.skips(), [
		{ reason: "phone_not_answering", stream: "messages" },
	]);
	assert.equal(run.kept.positions.messages, undefined);
});

test("when the list of conversations fails, every asked list says why", async () => {
	const run = new Run([chat(A, 2, 1)]);
	run.phone.fail("source_unavailable", 1);
	await run.sync();
	assert.deepEqual(
		run
			.skips()
			.map((one) => one.stream)
			.sort(),
		[...STREAMS].sort(),
	);
});

test("a sign-in that ends before anything was read is an auth failure", async () => {
	const run = new Run([chat(A, 2, 1)]);
	run.phone.fail("sign_in_required", 1, (one) => one.kind === "messages");
	const result = await run.sync({}, ["messages"]);
	assert.equal(result.done.status, "failed");
});

test("a sign-in lost part way keeps what was read and the place", async () => {
	const chats = [chat(A, 6, 1), chat(B, 6, 2)];
	const run = new Run(chats);
	run.phone.fail(
		"sign_in_required",
		Number.POSITIVE_INFINITY,
		(one) => one.kind === "messages" && one.chat === 1,
	);
	const result = await run.sync();
	assert.equal(result.done.status, "succeeded");
	assert.equal(run.stored("messages").length, 2);
	assert.ok(run.kept.positions.messages);
	// The place keeper words a walk that got somewhere as a pause, with our
	// sentence; one that got nowhere says the reason.
	assert.ok(
		run.messages.some(
			(m) =>
				"message" in m &&
				m.message === "The sign-in to Google Messages has ended.",
		),
	);
	run.phone.heal();
	await run.sync();
	assert.deepEqual(run.texts(), allTexts(chats));
});

/** Three messages of one millisecond across a page edge. */
const twins = (): MemoryChat[] => [
	{
		address: A,
		messages: [
			msg("old", ago(9)),
			msg("p1", ago(5), { text: "b", files: ["1"] }),
			msg("p2", ago(5), { text: "B" }),
			msg("p3", ago(5), { text: null, files: ["3"] }),
			msg("p4", ago(5), { text: null, files: ["4"] }),
			msg("new", ago(4)),
		],
	},
];

const idsByContent = (run: Run) =>
	run
		.stored("messages")
		.map((one) => [one.text, one.id])
		.sort();

test("messages of one millisecond keep their ids on a page edge, later and on another phone", async () => {
	const chats = twins();
	const run = new Run(chats);
	// The newest page ends inside them; the next one holds nothing else.
	run.phone.pageSize = 4;
	await run.sync();
	const first = idsByContent(run);
	assert.equal(first.length, 6);
	assert.equal(new Set(first.map(([, id]) => id)).size, 6);
	// Numbered in the plain order of text, then file names: "", "", "B", "b".
	const texts = run
		.stored("messages")
		.filter((one) => one.sent_at === new Date(ago(5)).toISOString());
	const base = String(texts.map((one) => one.id).sort()[0]);
	assert.deepEqual(texts.map((one) => [one.id, one.text]).sort(), [
		[base, null],
		[`${base}_2`, null],
		[`${base}_3`, "B"],
		[`${base}_4`, "b"],
	]);
	chats[0]?.messages.push(msg("later", NOW - 1000));
	await run.sync();
	assert.equal(run.stored("messages").length, 7);
	run.phone.renumber();
	await run.sync();
	assert.equal(run.stored("messages").length, 7);
	const fresh = new Run(chats);
	fresh.phone.pageSize = 4;
	fresh.phone.renumber();
	await fresh.sync();
	assert.deepEqual(idsByContent(fresh), idsByContent(run));
});

/** A reply far above the message it answers, with page size 2. */
const answered = (replyDaysAgo: number): MemoryChat[] => [
	{
		address: A,
		messages: [
			msg("target", ago(30)),
			msg("x", ago(29)),
			msg("reply", ago(replyDaysAgo), { replyTo: "target" }),
			msg("y", ago(1)),
		],
	},
];

const replyOf = (run: Run) =>
	run.stored("messages").find((one) => one.text === "text reply")?.reply_to_id;

test("a reply that an earlier sync stored is not sent again without its target", async () => {
	// Older than what is read again, so the next sync stops above the target.
	const chats = answered(10);
	const run = new Run(chats);
	run.phone.pageSize = 3;
	await run.sync();
	const stored = replyOf(run);
	assert.ok(stored);
	chats[0]?.messages.push(msg("new", NOW - 1000));
	await run.sync();
	assert.ok(run.read().length > 0);
	assert.equal(replyOf(run), stored);
});

test("a cut before the target is read waits with the reply, and reads its page again", async () => {
	const chats: MemoryChat[] = [
		{
			address: A,
			messages: [
				msg("target", ago(30)),
				msg("x", ago(29)),
				msg("reply", ago(28), { replyTo: "target" }),
				msg("y", ago(2)),
				msg("z", ago(1)),
			],
		},
	];
	const run = new Run(chats);
	// Pages: z y | reply x | target. The time is up after two of them.
	run.phone.pageSize = 3;
	chats[0]?.messages.push(msg("w", ago(3)));
	let pages = 0;
	await run.sync({ budget: { shouldStop: () => ++pages >= 2 } }, ["messages"]);
	assert.equal(replyOf(run), undefined);
	await run.sync({}, ["messages"]);
	assert.ok(replyOf(run));
	assert.deepEqual(run.texts(), allTexts(chats));
});

test("a read from the top that was cut does not send a reply without its target", async () => {
	const messages = [10, 11, 12, 13, 14].map((day) => msg(`o${day}`, ago(day)));
	const run = new Run([{ address: A, messages }]);
	await run.sync({}, ["messages"]);
	// Four new ones, a page and a half: the newest answers the oldest of all.
	for (let day = 4; day > 1; day--) messages.push(msg(`n${day}`, ago(day)));
	messages.push(msg("re", ago(1), { replyTo: "o10" }));
	run.phone.pageSize = 3;
	const reply = () =>
		run.stored("messages").find((one) => one.text === "text re");
	// The first of these reaches the target and is cut; the second does not.
	for (const requests of [3, 1]) {
		let left = requests;
		await run.sync({ budget: { shouldStop: () => --left <= 0 } }, ["messages"]);
		assert.ok(reply()?.reply_to_id, `after a sync of ${requests} requests`);
	}
});

test("a reply goes without its target rather than the sync standing still", async () => {
	const run = new Run([
		{
			address: A,
			messages: [
				msg("target", ago(30)),
				msg("x", ago(29)),
				msg("reply", ago(1), { replyTo: "target" }),
			],
		},
	]);
	run.phone.pageSize = 2;
	await run.sync({ budget: { shouldStop: () => true } }, ["messages"]);
	assert.equal(replyOf(run), null);
});

test("a start date ends the reading, an end date begins it", async () => {
	const run = new Run([chat(A, 20, 0)]);
	const since = new Date(ago(8)).toISOString();
	const until = new Date(ago(4)).toISOString();
	await run.sync({}, [{ name: "messages", time_range: { since, until } }]);
	assert.equal(run.stored("messages").length, 4);
	assert.equal(run.read()[0]?.beforeMs, Date.parse(until));
	assert.ok(run.read().length <= 3);
});

test("a refused message and dates that move do not cost the place", async () => {
	const source = [chat(A, 6, 3)];
	source[0]?.messages.push(
		msg("older", ago(60)),
		msg("newer", ago(1)),
		// An address too long to be stored: the message is refused.
		msg("refused", ago(4, 60), { from: "x".repeat(2000) }),
	);
	const all = new Run(source);
	await all.sync({}, ["conversations", "messages"]);
	const idOf = (key: string) =>
		String(
			all.stored("messages").find((one) => one.text === `text ${key}`)?.id,
		);
	const older = idOf("older");
	const newer = idOf("newer");
	const refused = messageId(
		ago(4, 60),
		String(all.stored("conversations")[0]?.id),
		"x".repeat(2000),
	);
	const wanted = all
		.stored("messages")
		.map((one) => String(one.id))
		.filter((id) => id !== older && id !== newer);
	const phone = new MemoryPhone(source);
	phone.pageSize = 2;
	for (const host of HOSTS)
		await assertPlaceMoves({
			host,
			manifest: MANIFEST,
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
			stream: {
				name: "messages",
				time_range: {
					since: new Date(ago(30)).toISOString(),
					until: new Date(ago(2)).toISOString(),
				},
			},
			refused,
			older,
			newer,
			wanted: () => wanted,
			collect: (ctx) =>
				collect(ctx, {
					phone,
					upload: null,
					maxFileBytes: 100,
					now: () => NOW,
				}),
		});
});

/** `n` messages a day apart, the newest `newestAgo` days old, keyed by age. */
const days = (n: number, newestAgo: number) =>
	Array.from({ length: n }, (_, i) =>
		msg(`d${newestAgo + i}`, ago(newestAgo + i)),
	);
const stored = (run: Run, text: string) =>
	run.stored("messages").find((one) => one.text === text);

test("a reply of the week is sent whole again when its target is not read", async () => {
	const messages = [
		...days(12, 20),
		msg("re", ago(1), { replyTo: "d31" }),
		msg("t", ago(2)),
	];
	const run = new Run([{ address: A, messages }]);
	await run.sync({}, ["messages"]);
	const target = stored(run, "text re")?.reply_to_id;
	assert.ok(target);
	const reply = messages.find((one) => one.key === "re");
	assert.ok(reply);
	reply.reaction = "👍";
	await run.sync({}, ["messages"]);
	assert.equal(stored(run, "text re")?.reply_to_id, target);
	assert.deepEqual(stored(run, "text re")?.reactions, [
		{ emoji: "👍", sender_ids: [ME] },
	]);
});

test("a new reply to a message below the week is read for, a few pages far", async () => {
	for (const [target, found, reads] of [
		["d26", true, 5],
		["d44", false, 6],
	] as const) {
		const messages = [msg("edge", ago(2)), ...days(30, 20)];
		const run = new Run([{ address: A, messages }]);
		await run.sync({}, ["messages"]);
		messages.push(msg("re", ago(1), { replyTo: target }));
		await run.sync({}, ["messages"]);
		assert.equal(Boolean(stored(run, "text re")?.reply_to_id), found, target);
		assert.equal(run.read().length, reads, target);
	}
});

test("a reply sent without its target by a cut walk is looked for again", async () => {
	const messages = [msg("re", ago(1), { replyTo: "d14" }), ...days(8, 10)];
	const run = new Run([{ address: A, messages }]);
	// The newest of all: the place cannot be held above it.
	await run.sync({ budget: { shouldStop: () => true } }, ["messages"]);
	assert.equal(stored(run, "text re")?.reply_to_id, null);
	await run.sync({}, ["messages"]);
	assert.ok(stored(run, "text re")?.reply_to_id);
});

test("a walk cut short stays above a reply that waits since an earlier page", async () => {
	const run = new Run([
		{
			address: A,
			messages: [
				msg("new", ago(1)),
				msg("re", ago(2), { replyTo: "d17" }),
				...days(8, 10),
			],
		},
	]);
	let left = 2;
	await run.sync({ budget: { shouldStop: () => --left <= 0 } }, ["messages"]);
	assert.equal(stored(run, "text re"), undefined);
	await run.sync({}, ["messages"]);
	assert.ok(stored(run, "text re")?.reply_to_id);
});

test("an entry that cannot be read counts once, wherever its page ends", async () => {
	const messages = days(4, 10);
	const run = new Run([{ address: A, messages }]);
	run.phone.brokenAt = ago(10);
	await run.sync({}, ["messages"]);
	for (const day of [5, 4, 3]) {
		messages.push(msg(`d${day}`, ago(day)));
		await run.sync({}, ["messages"]);
	}
	const saved = run.kept.positions.messages as Record<
		string,
		{ place: { owed?: string[] } }
	>;
	assert.equal(Object.values(saved)[0]?.place.owed?.length, 1);
});

test("a conversation that cannot be listed is counted by the message lists", async () => {
	for (const chats of [[chat(A, 2, 10)], []]) {
		const run = new Run(chats);
		run.phone.unlisted = 1;
		await run.sync();
		for (const stream of ["messages", "attachments"]) {
			const coverage = run.messages.find(
				(one) => one.type === "DETAIL_COVERAGE" && one.stream === stream,
			);
			assert.ok(coverage?.type === "DETAIL_COVERAGE", stream);
			assert.equal(
				(coverage.considered ?? 0) - (coverage.covered ?? 0),
				1,
				stream,
			);
		}
	}
});

test("conversations that cannot be decoded do not end the walk", async () => {
	const chats = [1, 2, 3, 4].map((n) => chat(`+1555555010${n}`, 2, 10 + n));
	const run = new Run(chats);
	run.phone.fail(
		"source_unreadable",
		Number.POSITIVE_INFINITY,
		(one) => one.kind === "messages" && (one.chat ?? 0) < 3,
	);
	await run.sync({}, ["messages"]);
	assert.deepEqual(run.texts(), allTexts([chats[3] as MemoryChat]));
});

test("a reply above the place does not let those below it go without targets", async () => {
	const messages = [
		...days(30, 10),
		msg("low", ago(29, 3600), { replyTo: "d39" }),
	];
	const run = new Run([{ address: A, messages }]);
	const cut = async (requests: number) => {
		let left = requests;
		await run.sync({ budget: { shouldStop: () => --left <= 0 } }, ["messages"]);
	};
	await cut(1);
	messages.push(msg("high", ago(9), { replyTo: "d38" }));
	await cut(11);
	assert.equal(stored(run, "text low"), undefined);
	await run.sync({}, ["messages"]);
	assert.ok(stored(run, "text low")?.reply_to_id);
});
