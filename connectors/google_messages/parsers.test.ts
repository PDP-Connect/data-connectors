// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Fixture-based parser/schema unit tests for the Google Messages connector's
 * `gmcli --json` parsing (both `chats list` and `messages list --conv`).
 * Proves parseGmcliChatsJson/parseGmcliMessagesJson against canned fixtures
 * and that every parsed message record validates against messagesSchema.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
	buildChatsJsonFixture,
	buildEmptyChatsJsonFixture,
	buildEmptyMessagesJsonFixture,
	buildFullPageMessagesJsonFixture,
	buildMalformedChatsJsonFixture,
	buildMalformedMessagesJsonFixture,
	buildMessagesJsonFixture,
	buildNotJsonFixture,
} from "./fixtures.ts";
import {
	GmcliError,
	parseGmcliChatsJson,
	parseGmcliMessagesJson,
	redactGmcliOutput,
} from "./index.ts";
import { messagesSchema } from "./schemas.ts";

test("bare single-segment synthetic session tokens are redacted", () => {
	const token = "aB_9".repeat(10);
	assert.equal(redactGmcliOutput(token), "[REDACTED]");
	assert.equal(
		redactGmcliOutput("failed: " + token + "!"),
		"failed: [REDACTED]!",
	);
	assert.equal(redactGmcliOutput("short diagnostic"), "short diagnostic");
});

test("parseGmcliChatsJson parses the source-verified Conversation fixture shape", () => {
	const chats = parseGmcliChatsJson(buildChatsJsonFixture());
	assert.equal(chats.length, 1);
	assert.equal(chats[0]?.id, "chat_alice");
	assert.equal(chats[0]?.name, "Alice");
});

test("parseGmcliChatsJson returns an empty array for a paired-but-empty archive", () => {
	assert.deepEqual(parseGmcliChatsJson(buildEmptyChatsJsonFixture()), []);
});

test("parseGmcliChatsJson throws a typed GmcliError on a chat missing conversation_id", () => {
	assert.throws(
		() => parseGmcliChatsJson(buildMalformedChatsJsonFixture()),
		(err: unknown) => {
			assert.ok(err instanceof GmcliError);
			assert.equal(err.kind, "query_failed");
			return true;
		},
	);
});

test("parseGmcliMessagesJson parses the source-verified Message fixture shape", () => {
	const parsed = parseGmcliMessagesJson(buildMessagesJsonFixture(), "Alice");
	assert.equal(parsed.length, 2);
	const [first, second] = parsed;
	assert.equal(first?.id, "msg_0001");
	assert.equal(first?.chat_id, "chat_alice");
	assert.equal(first?.chat_name, "Alice");
	assert.equal(first?.sender_id, "+15551230001");
	assert.equal(first?.direction, "incoming");
	assert.equal(second?.direction, "outgoing");
	for (const message of parsed) {
		const result = messagesSchema.safeParse(message);
		assert.ok(
			result.success,
			result.success ? "" : JSON.stringify(result.error.issues),
		);
	}
});

test("parseGmcliMessagesJson returns an empty array for an empty conversation", () => {
	const parsed = parseGmcliMessagesJson(buildEmptyMessagesJsonFixture());
	assert.deepEqual(parsed, []);
});

test("parseGmcliMessagesJson returns exactly `limit` rows for a full-page fixture (truncation proxy)", () => {
	const parsed = parseGmcliMessagesJson(buildFullPageMessagesJsonFixture(50));
	assert.equal(parsed.length, 50);
});

test("parseGmcliMessagesJson throws a typed GmcliError on missing required fields", () => {
	assert.throws(
		() => parseGmcliMessagesJson(buildMalformedMessagesJsonFixture()),
		(err: unknown) => {
			assert.ok(err instanceof GmcliError);
			assert.equal(err.kind, "query_failed");
			return true;
		},
	);
});

test("parseGmcliMessagesJson rejects a zero timestamp_ms rather than stamping 1970 on sent_at", () => {
	const zeroTs = JSON.stringify([
		{
			message_id: "m1",
			conversation_id: "c1",
			body: "hi",
			timestamp_ms: 0,
			is_from_me: true,
		},
	]);
	assert.throws(
		() => parseGmcliMessagesJson(zeroTs),
		(err: unknown) => {
			assert.ok(err instanceof GmcliError);
			assert.equal(err.kind, "query_failed");
			return true;
		},
	);
});

test("parseGmcliMessagesJson throws a typed GmcliError on non-JSON output", () => {
	assert.throws(
		() => parseGmcliMessagesJson(buildNotJsonFixture()),
		(err: unknown) => {
			assert.ok(err instanceof GmcliError);
			assert.equal(err.kind, "query_failed");
			return true;
		},
	);
});

test("gmcli message timestamps must be representable in the record's RFC3339 range", () => {
	const row = {
		message_id: "fixture",
		conversation_id: "chat",
		is_from_me: false,
	};
	const parse = (timestamp_ms: number) =>
		parseGmcliMessagesJson(JSON.stringify([{ ...row, timestamp_ms }]));
	for (const ms of [8_640_000_000_000_001, Date.UTC(10000, 0, 1)]) {
		assert.throws(
			() => parse(ms),
			(error: unknown) =>
				error instanceof GmcliError &&
				error.kind === "query_failed" &&
				/timestamp_ms/.test(error.message),
		);
	}
	assert.equal(
		parse(Date.UTC(2026, 7, 1))[0]?.sent_at,
		"2026-08-01T00:00:00.000Z",
	);
});
