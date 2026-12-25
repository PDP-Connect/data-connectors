// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	DM_ENTRY,
	DM_ENTRY_WITH_MALFORMED,
	TWEET_ENTRY_LEGACY,
	TWEET_ENTRY_MODERN,
	TWEET_NO_DATE,
	TWEET_REPLY,
} from "./__fixtures__/archive-samples.ts";
import {
	type EmittedMessage,
	itemNotRead,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { streamJsArchive } from "./archive-stream.ts";
import { runDirectMessagesStream, runTweetsStream } from "./index.ts";
import {
	advanceCursor,
	buildDmRecord,
	buildTweetRecord,
	isBeforeCursor,
	toIntOrNull,
	toIsoOrNull,
	unwrapDmConversation,
	unwrapDmMessage,
	unwrapTweetEntry,
} from "./parsers.ts";

// ─── toIsoOrNull ────────────────────────────────────────────────────────

test("toIsoOrNull: parses RFC-ish Twitter timestamp → ISO Z", () => {
	assert.equal(
		toIsoOrNull("Wed Jun 05 13:45:22 +0000 2024"),
		"2024-06-05T13:45:22.000Z",
	);
});

test("toIsoOrNull: undefined → null", () => {
	assert.equal(toIsoOrNull(undefined), null);
});

test("toIsoOrNull: garbage → null", () => {
	assert.equal(toIsoOrNull("not-a-date"), null);
});

// ─── toIntOrNull ────────────────────────────────────────────────────────

test("toIntOrNull: string integer → number", () => {
	assert.equal(toIntOrNull("42"), 42);
});

test("toIntOrNull: number passthrough", () => {
	assert.equal(toIntOrNull(7), 7);
});

test("toIntOrNull: undefined / null / empty → null", () => {
	assert.equal(toIntOrNull(undefined), null);
	assert.equal(toIntOrNull(""), null);
});

test("toIntOrNull: non-numeric string → null", () => {
	assert.equal(toIntOrNull("abc"), null);
});

// ─── unwrapTweetEntry ───────────────────────────────────────────────────

test("unwrapTweetEntry: modern layout → .tweet", () => {
	const t = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	assert.equal(t?.id_str, "1234567890");
	assert.equal(t?.full_text, "Hello world!");
});

test("unwrapTweetEntry: legacy layout → entry itself", () => {
	const t = unwrapTweetEntry(TWEET_ENTRY_LEGACY);
	assert.equal(t?.id_str, "9999");
	assert.equal(t?.full_text, "Legacy shape");
});

// ─── buildTweetRecord ───────────────────────────────────────────────────

test("buildTweetRecord: modern tweet → full record with media/url counts", () => {
	const t = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	const rec = buildTweetRecord(t);
	assert.ok(rec);
	assert.equal(rec.id, "1234567890");
	assert.equal(rec.text, "Hello world!");
	assert.equal(rec.created_at, "2024-06-05T13:45:22.000Z");
	assert.equal(rec.favorite_count, 42);
	assert.equal(rec.retweet_count, 7);
	assert.equal(rec.lang, "en");
	assert.equal(rec.media_count, 1);
	assert.equal(rec.url_count, 2);
	assert.equal(rec.in_reply_to_status_id, null);
	assert.equal(rec.in_reply_to_screen_name, null);
});

test("buildTweetRecord: counts all extended media without changing other fields", () => {
	const tweet = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	assert.ok(tweet);
	const original = buildTweetRecord(tweet);
	assert.ok(original);
	const rec = buildTweetRecord(
		unwrapTweetEntry({
			tweet: {
				...tweet,
				extended_entities: {
					media: [{ id: "m1" }, { id: "m2" }, { id: "m3" }, { id: "m4" }],
					urls: [{ url: "https://example.invalid/ignored" }],
				},
			},
		}),
	);
	assert.deepEqual(rec, { ...original, media_count: 4 });
});

test("buildTweetRecord: extended media repeats rather than adds the first item", () => {
	const tweet = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	assert.deepEqual(
		buildTweetRecord(
			unwrapTweetEntry({
				tweet: { ...tweet, extended_entities: { media: [{ id: "m1" }] } },
			}),
		),
		buildTweetRecord(tweet),
	);
});

test("buildTweetRecord: an empty extended media array takes precedence", () => {
	const tweet = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	assert.ok(tweet);
	const original = buildTweetRecord(tweet);
	assert.ok(original);
	assert.deepEqual(
		buildTweetRecord(
			unwrapTweetEntry({
				tweet: { ...tweet, extended_entities: { media: [] } },
			}),
		),
		{ ...original, media_count: 0 },
	);
});

test("buildTweetRecord: malformed extended media falls back to entities", () => {
	const tweet = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	for (const media of [undefined, null, "not-an-array", { length: 4 }]) {
		assert.deepEqual(
			buildTweetRecord(
				unwrapTweetEntry({
					tweet: { ...tweet, extended_entities: { media } },
				}),
			),
			buildTweetRecord(tweet),
		);
	}
});

test("buildTweetRecord: missing or malformed media arrays count as zero", () => {
	const tweet = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	assert.ok(tweet);
	const original = buildTweetRecord(tweet);
	assert.ok(original);
	for (const media of [undefined, null, "not-an-array", { length: 4 }]) {
		assert.deepEqual(
			buildTweetRecord(
				unwrapTweetEntry({
					tweet: {
						...tweet,
						entities: { ...tweet.entities, media },
						extended_entities: { media: null },
					},
				}),
			),
			{ ...original, media_count: 0 },
		);
	}
});

test("buildTweetRecord counts URLs only when the archive provides an array", () => {
	const tweet = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	assert.ok(tweet, "fixture must contain a tweet");
	for (const [urls, count] of [
		["abc", 0],
		[{ length: 11 }, 0],
		[{}, 0],
		[null, 0],
		[42, 0],
		[true, 0],
		[[], 0],
		[[{}, {}], 2],
	] as const) {
		const record = buildTweetRecord(
			unwrapTweetEntry({
				tweet: { ...tweet, entities: { ...tweet.entities, urls } },
			}),
		);
		assert.ok(record);
		assert.equal(record.url_count, count);
	}
});

test("buildTweetRecord: reply tweet populates reply fields", () => {
	const t = unwrapTweetEntry(TWEET_REPLY);
	const rec = buildTweetRecord(t);
	assert.ok(rec);
	assert.equal(rec.in_reply_to_status_id, "1900");
	assert.equal(rec.in_reply_to_screen_name, "alice");
});

test("buildTweetRecord: legacy layout also builds a record", () => {
	const t = unwrapTweetEntry(TWEET_ENTRY_LEGACY);
	const rec = buildTweetRecord(t);
	assert.ok(rec);
	assert.equal(rec.id, "9999");
	assert.equal(rec.favorite_count, 3);
	assert.equal(rec.retweet_count, 0);
	assert.equal(rec.media_count, 0);
});

test("buildTweetRecord: missing created_at → null (skip)", () => {
	const t = unwrapTweetEntry(TWEET_NO_DATE);
	assert.equal(buildTweetRecord(t), null);
});

test("buildTweetRecord: full_text preferred over text when both present", () => {
	const t = unwrapTweetEntry(TWEET_ENTRY_MODERN);
	// modern fixture has both — full_text should win.
	const rec = buildTweetRecord(t);
	assert.ok(rec);
	assert.equal(rec.text, "Hello world!");
});

// ─── DM unwrapping + building ──────────────────────────────────────────

test("unwrapDmConversation: wrapped entry → conversation", () => {
	const c = unwrapDmConversation(DM_ENTRY);
	assert.ok(c);
	assert.equal(c.conversationId, "111-222");
	assert.equal(c.messages?.length, 2);
});

test("unwrapDmMessage: wrapped message → DMShape", () => {
	const c = unwrapDmConversation(DM_ENTRY);
	assert.ok(c);
	const m = c.messages?.[0];
	assert.ok(m);
	const dm = unwrapDmMessage(m);
	assert.equal(dm?.id, "m1");
	assert.equal(dm?.text, "hey");
});

test("buildDmRecord: populated DM → full record", () => {
	const c = unwrapDmConversation(DM_ENTRY);
	assert.ok(c);
	const m = c.messages?.[0];
	assert.ok(m);
	const dm = unwrapDmMessage(m);
	const rec = buildDmRecord(dm, c.conversationId ?? null);
	assert.ok(rec);
	assert.equal(rec.id, "m1");
	assert.equal(rec.conversation_id, "111-222");
	assert.equal(rec.sender_id, "111");
	assert.equal(rec.recipient_id, "222");
	assert.equal(rec.text, "hey");
	assert.equal(rec.created_at, "2024-06-05T13:45:22.000Z");
});

test("buildDmRecord: malformed message without createdAt → null", () => {
	const c = unwrapDmConversation(DM_ENTRY_WITH_MALFORMED);
	assert.ok(c);
	const bad = c.messages?.[1];
	assert.ok(bad);
	const dm = unwrapDmMessage(bad);
	assert.equal(buildDmRecord(dm, c.conversationId ?? null), null);
});

// ─── Cursor helpers ────────────────────────────────────────────────────

test("isBeforeCursor: no cursor → false (keep)", () => {
	assert.equal(isBeforeCursor("2024-06-05T13:00:00.000Z", undefined), false);
});

test("isBeforeCursor: equal timestamp → false (keep ties)", () => {
	assert.equal(
		isBeforeCursor("2024-06-05T13:00:00.000Z", "2024-06-05T13:00:00.000Z"),
		false,
	);
});

test("isBeforeCursor: strictly after → false (keep)", () => {
	assert.equal(
		isBeforeCursor("2024-06-06T13:00:00.000Z", "2024-06-05T13:00:00.000Z"),
		false,
	);
});

test("advanceCursor: monotonic max across prev/next combinations", () => {
	assert.equal(
		advanceCursor(undefined, "2024-06-05T00:00:00.000Z"),
		"2024-06-05T00:00:00.000Z",
	);
	assert.equal(
		advanceCursor("2024-06-05T00:00:00.000Z", "2024-06-06T00:00:00.000Z"),
		"2024-06-06T00:00:00.000Z",
	);
	assert.equal(
		advanceCursor("2024-06-06T00:00:00.000Z", "2024-06-05T00:00:00.000Z"),
		"2024-06-06T00:00:00.000Z",
	);
});

test("tweet archive keeps a newly added same-second tweet and reports unreadable rows", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-test-"));
	const file = join(dir, "data", "tweets.js");
	const records: string[] = [];
	const messages: Array<
		Parameters<Parameters<typeof runTweetsStream>[0]["emit"]>[0]
	> = [];
	const since = "2024-06-05T13:00:00.000Z";
	const tweet = (id: string) => ({ tweet: { id_str: id, created_at: since } });
	const run = (state: { last_created_at: string } | undefined) =>
		runTweetsStream({
			importDir: dir,
			state,
			emit: async (msg) => {
				messages.push(msg);
			},
			emitRecord: async (_stream, row) => {
				records.push(String(row.id));
			},
		});
	try {
		await mkdir(join(dir, "data"));
		await writeFile(
			file,
			`window.YTD.tweets.part0 = ${JSON.stringify([tweet("first")])}`,
		);
		await run(undefined);
		assert.deepEqual(records, ["first"]);
		assert.ok(
			messages.some(
				(msg) =>
					msg.type === "STATE" &&
					(msg.cursor as { last_created_at?: string } | undefined)
						?.last_created_at === since,
			),
		);
		records.length = 0;
		messages.length = 0;
		await writeFile(
			file,
			"window.YTD.tweets.part0 = " +
				JSON.stringify([tweet("first"), null, tweet("second")]),
		);
		await run({ last_created_at: since });
		assert.deepEqual(records, ["first", "second"]);
		assert.ok(
			messages.some(
				(msg) =>
					msg.type === "SKIP_RESULT" &&
					msg.reason === "archive_unreadable_rows" &&
					/Skipped 1 Twitter archive/.test(msg.message ?? ""),
			),
		);
		assert.equal(
			messages.some((msg) => msg.type === "STATE"),
			true,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("unreadable rows are one stored item, and a complete export takes it back", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-stored-gap-"));
	const run = async (
		rows: readonly unknown[],
		detailGaps: Parameters<typeof runTweetsStream>[0]["detailGaps"],
	): Promise<EmittedMessage[]> => {
		const messages: EmittedMessage[] = [];
		const emit = async (msg: EmittedMessage) => {
			messages.push(msg);
		};
		await writeFile(
			join(dir, "data", "tweets.js"),
			`window.YTD.tweets.part0 = ${JSON.stringify(rows)}`,
		);
		await runTweetsStream({
			detailGaps,
			emit,
			emitRecord: async () => undefined,
			importDir: dir,
			// A host that stores an item that can never be read.
			itemNotRead: (item) =>
				emit(itemNotRead(item, new Set(["source_unrepresentable"]))),
			state: undefined,
		});
		return messages;
	};
	const tweet = {
		tweet: {
			id_str: "1",
			created_at: "Wed Jan 01 00:00:00 +0000 2025",
			full_text: "made up",
		},
	};
	try {
		await mkdir(join(dir, "data"));
		const damaged = await run([tweet, null], []);
		assert.ok(!damaged.some((msg) => msg.type === "SKIP_RESULT"));
		assert.ok(damaged.some((msg) => msg.type === "STATE"));
		const gap = damaged.find((msg) => msg.type === "DETAIL_GAP");
		assert.ok(gap?.type === "DETAIL_GAP");
		const whole = await run(
			[tweet],
			[
				{
					gap_id: "gap-1",
					record_key: gap.record_key,
					stream: "tweets",
				} as never,
			],
		);
		assert.deepEqual(
			whole.flatMap((msg) =>
				msg.type === "DETAIL_GAP_RECOVERED" ? [msg.gap_id] : [],
			),
			["gap-1"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("malformed conversation and DM elements do not hide valid same-second messages", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-dm-test-"));
	const records: string[] = [];
	const messages: Array<
		Parameters<Parameters<typeof runDirectMessagesStream>[0]["emit"]>[0]
	> = [];
	const since = "2024-06-05T13:00:00.000Z";
	try {
		await mkdir(join(dir, "data"));
		await writeFile(
			join(dir, "data", "direct-messages.js"),
			"window.YTD.direct_messages.part0 = " +
				JSON.stringify([
					null,
					{
						dmConversation: {
							conversationId: "fixture",
							messages: [
								false,
								{ messageCreate: { id: "new", createdAt: since } },
							],
						},
					},
				]),
		);
		await runDirectMessagesStream({
			importDir: dir,
			state: { last_created_at: since },
			emit: async (msg) => {
				messages.push(msg);
			},
			emitRecord: async (_stream, row) => {
				records.push(String(row.id));
			},
		});
		assert.deepEqual(records, ["new"]);
		assert.ok(
			messages.some(
				(msg) =>
					msg.type === "SKIP_RESULT" &&
					msg.reason === "archive_unreadable_rows" &&
					/Skipped 2 Twitter archive/.test(msg.message ?? ""),
			),
		);
		assert.equal(
			messages.some((msg) => msg.type === "STATE"),
			true,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a repaired DM between the old and proposed cursors is replayed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-dm-replay-"));
	const file = join(dir, "data", "direct-messages.js");
	const since = "2024-06-05T13:00:00.000Z";
	const repaired = "2024-06-06T13:00:00.000Z";
	const latest = "2024-06-07T13:00:00.000Z";
	const run = async (olderDate: string, lastCreatedAt: string) => {
		await writeFile(
			file,
			`window.YTD.direct_messages.part0 = ${JSON.stringify([
				{
					dmConversation: {
						conversationId: "fixture",
						messages: [
							{ messageCreate: { id: "older", createdAt: olderDate } },
							{ participantsJoin: { createdAt: latest } },
							{ messageCreate: { id: "newer", createdAt: latest } },
						],
					},
				},
			])};`,
		);
		const ids: unknown[] = [];
		const messages: Array<
			Parameters<Parameters<typeof runDirectMessagesStream>[0]["emit"]>[0]
		> = [];
		await runDirectMessagesStream({
			importDir: dir,
			state: { last_created_at: lastCreatedAt },
			emit: async (msg) => {
				messages.push(msg);
			},
			emitRecord: async (_stream, row) => {
				ids.push(row.id);
			},
		});
		return {
			ids,
			skips: messages.filter((msg) => msg.type === "SKIP_RESULT"),
			checkpoint: messages.find((msg) => msg.type === "STATE"),
		};
	};
	try {
		await mkdir(join(dir, "data"));
		const first = await run("not a date", since);
		const firstCursor = first.checkpoint?.cursor as
			| { last_created_at?: string }
			| undefined;
		const second = await run(repaired, firstCursor?.last_created_at ?? since);
		assert.deepEqual(first.ids, ["newer"]);
		assert.deepEqual(second.ids, ["older", "newer"]);
		assert.ok(first.checkpoint);
		assert.equal(first.skips.length, 1);
		assert.equal(first.skips[0]?.reason, "archive_unreadable_rows");
		assert.match(first.skips[0]?.message ?? "", /Skipped 1 Twitter archive/);
		assert.deepEqual(second.skips, []);
		assert.deepEqual(second.checkpoint?.cursor, {
			last_created_at: latest,
			seen_ids: ["older", "newer"],
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("archive streams a valid assignment with leading whitespace across chunks", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-prefix-test-"));
	const path = join(dir, "huge-prefix.js");
	try {
		const row = { tweet: { id_str: "123" } };
		await writeFile(
			path,
			`window.YTD.tweets.part0 =${" ".repeat(65_537)}[${JSON.stringify(row)}];`,
		);
		const rows: unknown[] = [];
		for await (const value of streamJsArchive(path)) rows.push(value);
		assert.deepEqual(rows, [row]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("replacement archive imports older and later unique tweets, skips a seen equal-timestamp tweet, and replays nothing", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-replacement-"));
	const file = join(dir, "data", "tweets.js");
	const rows = [
		{ tweet: { id_str: "older", created_at: "2024-06-04T13:00:00.000Z" } },
		{ tweet: { id_str: "equal", created_at: "2024-06-05T13:00:00.000Z" } },
		{ tweet: { id_str: "later", created_at: "2024-06-06T13:00:00.000Z" } },
	];
	const run = async (state: {
		last_created_at: string;
		seen_ids: string[];
	}) => {
		const records: string[] = [];
		const messages: Array<
			Parameters<Parameters<typeof runTweetsStream>[0]["emit"]>[0]
		> = [];
		await runTweetsStream({
			importDir: dir,
			state,
			emit: async (msg) => {
				messages.push(msg);
			},
			emitRecord: async (_stream, row) => {
				records.push(String(row.id));
			},
		});
		const checkpoint = messages.find((msg) => msg.type === "STATE");
		return {
			records,
			cursor: checkpoint?.cursor as {
				last_created_at: string;
				seen_ids: string[];
			},
		};
	};
	try {
		await mkdir(join(dir, "data"));
		await writeFile(file, `window.YTD.tweets.part0 = ${JSON.stringify(rows)};`);
		const first = await run({
			last_created_at: "2024-06-05T13:00:00.000Z",
			seen_ids: ["equal"],
		});
		assert.deepEqual(first.records, ["older", "later"]);
		const replay = await run(first.cursor);
		assert.deepEqual(replay.records, []);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("malformed middle tweet is reported and does not stop or repeat the rest", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-malformed-middle-"));
	const file = join(dir, "data", "tweets.js");
	const records: string[] = [];
	const messages: Array<
		Parameters<Parameters<typeof runTweetsStream>[0]["emit"]>[0]
	> = [];
	try {
		await mkdir(join(dir, "data"));
		await writeFile(
			file,
			"window.YTD.tweets.part0 = " +
				JSON.stringify([
					{
						tweet: { id_str: "before", created_at: "2024-06-05T13:00:00.000Z" },
					},
					{ tweet: { id_str: "broken", created_at: "not a date" } },
					{
						tweet: { id_str: "after", created_at: "2024-06-04T13:00:00.000Z" },
					},
				]),
		);
		await runTweetsStream({
			importDir: dir,
			state: {
				last_created_at: "2024-06-05T13:00:00.000Z",
				seen_ids: ["before"],
			},
			emit: async (msg) => {
				messages.push(msg);
			},
			emitRecord: async (_stream, row) => {
				records.push(String(row.id));
			},
		});
		assert.deepEqual(records, ["after"]);
		assert.ok(
			messages.some(
				(msg) =>
					msg.type === "SKIP_RESULT" &&
					msg.reason === "archive_unreadable_rows",
			),
		);
		const checkpoint = messages.find((msg) => msg.type === "STATE");
		assert.deepEqual(
			(checkpoint as { cursor: { seen_ids: string[] } }).cursor.seen_ids,
			["before", "after"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("grant time bounds are exact and out-of-range tweets are not marked seen", async () => {
	const dir = await mkdtemp(join(tmpdir(), "twitter-grant-bounds-"));
	const file = join(dir, "data", "tweets.js");
	const records: string[] = [];
	const messages: Array<
		Parameters<Parameters<typeof runTweetsStream>[0]["emit"]>[0]
	> = [];
	try {
		await mkdir(join(dir, "data"));
		await writeFile(
			file,
			"window.YTD.tweets.part0 = " +
				JSON.stringify([
					{
						tweet: { id_str: "before", created_at: "2024-06-04T13:00:00.000Z" },
					},
					{
						tweet: {
							id_str: "at-since",
							created_at: "2024-06-05T13:00:00.000Z",
						},
					},
					{
						tweet: {
							id_str: "at-until",
							created_at: "2024-06-06T13:00:00.000Z",
						},
					},
				]),
		);
		await runTweetsStream({
			importDir: dir,
			state: undefined,
			timeRange: {
				since: "2024-06-05T13:00:00.000Z",
				until: "2024-06-06T13:00:00.000Z",
			},
			emit: async (msg) => {
				messages.push(msg);
			},
			emitRecord: async (_stream, row) => {
				records.push(String(row.id));
			},
		});
		assert.deepEqual(records, ["at-since"]);
		const checkpoint = messages.find((msg) => msg.type === "STATE");
		assert.deepEqual(
			(checkpoint as { cursor: { seen_ids: string[] } }).cursor.seen_ids,
			["at-since"],
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
