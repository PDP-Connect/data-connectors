// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { encode, Message, WireError } from "./protobuf.ts";
import {
	decodeConversations,
	decodeMessages,
	decodeOriginal,
	listConversationsPayload,
	listMessagesPayload,
} from "./wire.ts";

test("asks for folders by their codes and sends a cursor back as it came", () => {
	const cursor = encode({ 1: 4 });
	const asked = Message.decode(
		listConversationsPayload("spam_and_blocked", cursor),
	);
	assert.equal(asked.int(2), 50);
	assert.equal(asked.int(4), 5);
	assert.deepEqual(asked.bytes(5), cursor);
	assert.equal(
		Message.decode(listConversationsPayload("archive", null)).has(5),
		false,
	);
});

test("asks for messages older than a time with no row number", () => {
	const asked = Message.decode(listMessagesPayload("7", 1000));
	assert.equal(asked.int(3), 100);
	assert.equal(asked.message(5).has(1), false);
	// The cursor's time is in milliseconds.
	assert.equal(asked.message(5).int(2), 1000);
});

test("an entry without its id or time is unreadable, not the page", () => {
	const page = decodeMessages(
		encode({
			2: [{ 5: 1000 }, { 24: { 1: "1" } }, { 5: 2000, 24: { 1: "2" } }],
		}),
		null,
	);
	assert.equal(page.unreadable, 2);
	assert.equal(page.messages.length, 1);
	assert.equal(
		decodeConversations(encode({ 2: [{ 2: "no id" }] }), "inbox").unreadable,
		1,
	);
});

test("a cursor without a time cannot be followed", () => {
	assert.throws(
		() => decodeMessages(encode({ 5: { 1: "9" } }), null),
		WireError,
	);
});

test("a page that does not go back in time ends the walk", () => {
	const sentAt = (ms: number) => ({ 5: ms * 1000, 24: { 1: "1" } });
	const asked = 5000;
	assert.throws(
		() => decodeMessages(encode({ 2: sentAt(asked) }), asked),
		WireError,
	);
	assert.throws(
		() => decodeMessages(encode({ 2: sentAt(1), 5: { 2: asked } }), asked),
		WireError,
	);
	assert.equal(
		decodeMessages(encode({ 2: sentAt(1), 5: { 2: 1 } }), asked).beforeMs,
		1,
	);
});

test("finds the asked part and says whether its file is ready", () => {
	const answer = encode({
		1: {
			10: [
				{ 1: "a", 3: { 2: "id", 11: Uint8Array.of(1) } },
				{ 1: "b", 3: { 5: 9 } },
			],
		},
	});
	assert.equal(decodeOriginal(answer, "a").kind, "ready");
	assert.deepEqual(decodeOriginal(answer, "b"), {
		kind: "not_ready",
		sizeBytes: 9,
	});
	assert.equal(decodeOriginal(answer, "c").kind, "gone");
	assert.equal(decodeOriginal(new Uint8Array(), "a").kind, "gone");
});

test("reads a group id with dashes or without, as one form", () => {
	const groupIdOf = (blob: string) =>
		decodeConversations(
			encode({ 2: { 10: 1, 31: { 1: "7", 2: blob } } }),
			"inbox",
		).conversations[0]?.groupId;
	const plain = "0123456789abcdef0123456789abcdef";
	assert.equal(groupIdOf(`x${plain.toUpperCase()}y`), plain);
	assert.equal(groupIdOf("01234567-89ab-cdef-0123-456789abcdef"), plain);
	assert.equal(groupIdOf("no id"), null);
});

test("the position to go on from must itself be older than the one asked", () => {
	const asked = 5000;
	const older = { 5: (asked - 2) * 1000, 24: { 1: "1" } };
	assert.throws(
		() => decodeMessages(encode({ 2: older, 5: { 2: asked - 1 } }), asked),
		WireError,
	);
});

test("a time that no date can hold spoils its entry only", () => {
	const page = decodeMessages(
		encode({
			2: [
				{ 5: 8_700_000_000_000_000_000, 24: { 1: "1" } },
				{ 5: 2000, 24: { 1: "2" } },
			],
		}),
		null,
	);
	assert.equal(page.unreadable, 1);
	assert.equal(page.messages.length, 1);
});

test("the card of a business message is not a file", () => {
	const part = (type: string) => ({ 1: type, 3: { 14: type } });
	const page = decodeMessages(
		encode({
			2: [
				{
					5: 2000,
					24: { 1: "1" },
					10: [
						{ 2: { 1: "Pick a time" } },
						part("application/vnd.gsma.botmessage.v1.0+json"),
						part("image/png"),
					],
				},
			],
		}),
		null,
	);
	assert.deepEqual(
		page.messages[0]?.files.map((file) => file.contentType),
		["image/png"],
	);
});
