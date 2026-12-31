// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
	contentTypeOf,
	conversationKey,
	eventName,
	isStillChanging,
	messageRecord,
	senderKey,
	statusName,
	TEXT_MAX_UNITS,
	text,
} from "./records.ts";
import type {
	SourceConversation,
	SourceMessage,
	SourceParticipant,
} from "./types.ts";
import { FAILURE_WORDS } from "./walk.ts";

const person = (address: string, rowId: string, isMe = false) => ({
	address,
	formatted: null,
	isMe,
	name: null,
	rowId,
});

const conversation = (
	more: Partial<SourceConversation> = {},
): SourceConversation => ({
	folder: "inbox",
	groupId: null,
	isGroup: false,
	lastMessageMs: null,
	latestMessageRowId: null,
	name: null,
	otherAddress: "+15555550111",
	participants: [],
	pinned: false,
	rowId: "1",
	transport: "sms",
	unread: false,
	...more,
});

const message = (more: Partial<SourceMessage> = {}): SourceMessage => ({
	files: [],
	link: null,
	reactions: [],
	replyToRowId: null,
	rowId: "10",
	sender: null,
	senderRowId: null,
	sentMs: 1_700_000_000_000,
	status: 100,
	statusText: null,
	subject: null,
	text: "hello",
	transport: 1,
	...more,
});

test("a conversation's key holds no row number, member order or group id", () => {
	assert.equal(
		conversationKey(conversation({ rowId: "1" })),
		conversationKey(conversation({ rowId: "99", folder: "archive" })),
	);
	const members = [
		person("+15555550111", "1"),
		person("+15555550122", "2"),
		person("+15555550100", "3", true),
	];
	const group = conversation({
		groupId: "0".repeat(32),
		isGroup: true,
		otherAddress: null,
		participants: members,
	});
	assert.equal(
		conversationKey(group),
		conversationKey({
			...group,
			groupId: "1".repeat(32),
			participants: [...members].reverse(),
		}),
	);
});

test("status and note codes get names; an unknown code is 'other'", () => {
	assert.deepEqual(
		[1, 2, 5, 8, 11, 23, 100, 101, 107, 113, 99].map(statusName),
		[
			"sent",
			"delivered",
			"sending",
			"failed",
			"read",
			"deleted",
			"received",
			"file_not_downloaded",
			"expired",
			"cannot_decrypt",
			"other",
		],
	);
	assert.deepEqual([200, 202, 211, 244, 299].map(eventName), [
		"joined",
		"you_left",
		"renamed",
		"missed_video_call",
		"other",
	]);
});

test("a message on its way is still changing for one day", () => {
	const sending = message({ status: 5 });
	assert.equal(isStillChanging(sending, sending.sentMs + 1000), true);
	assert.equal(isStillChanging(sending, sending.sentMs + 86_400_000), false);
	assert.equal(isStillChanging(message({ status: 1 }), sending.sentMs), false);
});

test("the sender of an id is me, the sender, or the other side", () => {
	const them: SourceParticipant = person("+15555550122", "2");
	assert.equal(senderKey(message({ status: 1 }), them, null), "me");
	assert.equal(senderKey(message(), them, "+15555550111"), them.address);
	assert.equal(senderKey(message(), null, "+15555550111"), "+15555550111");
	assert.equal(senderKey(message(), null, null), "unknown");
});

test("text that cannot be stored whole is left out, never cut", () => {
	assert.equal(text(""), "");
	assert.equal(text("a".repeat(TEXT_MAX_UNITS + 1)), null);
	assert.equal(text("ab", 1), null);
});

test("a content type that is not a type becomes octet-stream", () => {
	const of = (contentType: string | null) =>
		contentTypeOf({
			contentType,
			filename: null,
			height: null,
			partRowId: null,
			sizeBytes: null,
			width: null,
		});
	assert.equal(of("image/jpeg; name=x"), "image/jpeg");
	assert.equal(of("picture"), "application/octet-stream");
	assert.equal(of(null), "application/octet-stream");
});

test("without a usable type from the phone, the file's name says it", () => {
	assert.equal(
		contentTypeOf({
			contentType: "picture",
			filename: "a.PNG",
			height: null,
			partRowId: null,
			sizeBytes: null,
			width: null,
		}),
		"image/png",
	);
});

test("the manifest shows each reason in the words the code sends", () => {
	const { reason_display_messages: shown } = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as { reason_display_messages: Record<string, string> };
	// `rate_limited` is the runtime's own code: no manifest may word it.
	for (const [reason, words] of Object.entries(FAILURE_WORDS))
		if (reason !== "rate_limited") assert.equal(shown[reason], words, reason);
	assert.ok(shown.google_messages_auth_failed);
	assert.ok(shown.google_messages_session_missing);
});

test("a note is an event with the phone's words and no status", () => {
	const record = messageRecord(
		"m_1",
		null,
		message({ status: 200, text: null, statusText: "Someone joined" }),
		{ conversationId: "c_1", participants: new Map() },
	);
	assert.equal(record.kind, "event");
	assert.equal(record.event, "joined");
	assert.equal(record.text, "Someone joined");
	assert.equal(record.status, null);
	assert.equal(record.from_me, false);
});
