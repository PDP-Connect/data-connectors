// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A conversation is one record for good, whatever the phone says of it. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ME, type MemoryChat } from "./memory-phone.ts";
import { A, ago, B, chat, msg, NOW, Run } from "./test-support.ts";

const C = "+15555550103";
const UUID = "1".repeat(32);

const group = (
	id: string,
	members: string[],
	name: string,
	extra: Partial<MemoryChat> = {},
): MemoryChat => ({
	group: { id, members },
	transport: "rcs",
	messages: [msg(`${name}-0`, ago(3)), msg(`${name}-1`, ago(2))],
	...extra,
});

/** Each chat of the phone is one conversation, and its messages are in it. */
function assertOnePerChat(run: Run, chats: readonly MemoryChat[]): void {
	assert.equal(run.stored("conversations").length, chats.length);
	const messages = run.stored("messages");
	assert.equal(messages.length, chats.flatMap((one) => one.messages).length);
	const ids = chats.map((one) => {
		const texts = new Set(one.messages.map((m) => m.text));
		const found = messages.filter((m) => texts.has(String(m.text)));
		assert.equal(found.length, one.messages.length);
		const used = new Set(found.map((m) => m.conversation_id));
		assert.equal(used.size, 1);
		return [...used][0];
	});
	assert.deepEqual(
		run
			.stored("conversations")
			.map((one) => one.id)
			.sort(),
		ids.sort(),
	);
}

function say(one: MemoryChat | undefined, key: string): void {
	one?.messages.push(msg(key, NOW - 1000 + one.messages.length));
}

for (const [name, change] of [
	[
		"its uuid changes",
		(one: MemoryChat) => {
			if (one.group) one.group.id = "2".repeat(32);
		},
	],
	[
		"a member leaves",
		(one: MemoryChat) => {
			one.group?.members.pop();
		},
	],
	[
		"its uuid changes and a member leaves",
		(one: MemoryChat) => {
			if (one.group) one.group = { id: "2".repeat(32), members: [A] };
		},
	],
] as const)
	test(`a group stays one conversation when ${name}`, async () => {
		const chats = [group(UUID, [A, B, C], "g")];
		const run = new Run(chats);
		await run.sync();
		change(chats[0] as MemoryChat);
		say(chats[0], "after");
		await run.sync();
		assertOnePerChat(run, chats);
		// Without the conversations asked for, the saved rows still hold.
		say(chats[0], "again");
		await run.sync({}, ["messages"]);
		assert.equal(
			new Set(run.stored("messages").map((one) => one.conversation_id)).size,
			1,
		);
	});

test("two groups with the same people are two conversations", async () => {
	const chats = [
		group(UUID, [A, B], "one"),
		group("2".repeat(32), [A, B], "two"),
		group("", [A, B], "mms", { transport: "sms" }),
		group("", [A, B], "mms2", { transport: "sms" }),
	];
	const run = new Run(chats);
	await run.sync();
	assertOnePerChat(run, chats);
	say(chats[1], "after");
	await run.sync();
	assertOnePerChat(run, chats);
});

test("a second group of the same people, met later, does not take the first one's id", async () => {
	const chats = [group(UUID, [A, B], "one")];
	const run = new Run(chats);
	await run.sync();
	chats.push(group("", [A, B], "two", { transport: "sms" }));
	await run.sync();
	assertOnePerChat(run, chats);
});

test("a new phone with the same conversations adds none", async () => {
	const chats = [
		group(UUID, [A, B, ME], "g"),
		group("", [A, C], "m", { transport: "sms" }),
		chat(B, 2, 4),
	];
	const run = new Run(chats);
	await run.sync();
	run.phone.renumber();
	const [first] = chats;
	if (first?.group) first.group.id = "3".repeat(32);
	chats.reverse();
	await run.sync();
	assertOnePerChat(run, chats);
});

test("two one-to-ones without an address are two conversations", async () => {
	const lone = (key: string): MemoryChat => ({
		messages: [msg(key, ago(3), { from: ME })],
	});
	const run = new Run([lone("x"), lone("y")]);
	await run.sync();
	assert.equal(run.stored("conversations").length, 2);
	run.phone.renumber();
	await run.sync();
	assert.equal(run.stored("conversations").length, 2);
});
