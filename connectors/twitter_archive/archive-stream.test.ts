// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { streamJsArchive, stripAssignmentPrefix } from "./archive-stream.ts";

const FIXTURE_DIR = new URL("./__fixtures__/archive-files/", import.meta.url);
const TWEETS_FIXTURE = new URL("data/tweets.js", FIXTURE_DIR);
const DM_FIXTURE = new URL("data/direct-messages.js", FIXTURE_DIR);
const LEGACY_FIXTURE = new URL("legacy/data/tweet.js", FIXTURE_DIR);
const EMPTY_FIXTURE = new URL("empty/data/tweets.js", FIXTURE_DIR);

const ENTRYPOINT = connectorEntrypoint("twitter_archive");

function fixturePath(url: URL): string {
	return url.pathname;
}

async function collect(path: string): Promise<unknown[]> {
	const out: unknown[] = [];
	for await (const entry of streamJsArchive(path)) {
		out.push(entry);
	}
	return out;
}

/**
 * Oracle: the previous whole-file implementation. Strip the assignment prefix
 * and trailing semicolon, then JSON.parse the whole array at once. The
 * streaming reader must emit exactly these entries in order.
 */
function wholeFileParse(path: string): unknown[] {
	const text = readFileSync(path, "utf8");
	const stripped = text
		.replace(/^[^=]*=\s*/, "")
		.trim()
		.replace(/;?\s*$/, "");
	return JSON.parse(stripped) as unknown[];
}

// ─── stripAssignmentPrefix ──────────────────────────────────────────────

test("stripAssignmentPrefix: returns from the array opener onward", () => {
	assert.equal(
		stripAssignmentPrefix("window.YTD.tweets.part0 = [1,2]"),
		"[1,2]",
	);
});

test("stripAssignmentPrefix: null until an opener appears (chunk still buffering)", () => {
	assert.equal(stripAssignmentPrefix("window.YTD.tweets.part0 = "), null);
});

// ─── streaming equivalence vs. the old whole-file parser ────────────────

test("streamJsArchive: tweets stream matches whole-file parse exactly", async () => {
	const streamed = await collect(fixturePath(TWEETS_FIXTURE));
	const oracle = wholeFileParse(fixturePath(TWEETS_FIXTURE));
	assert.deepEqual(streamed, oracle);
});

test("streamJsArchive: DM stream matches whole-file parse exactly", async () => {
	const streamed = await collect(fixturePath(DM_FIXTURE));
	const oracle = wholeFileParse(fixturePath(DM_FIXTURE));
	assert.deepEqual(streamed, oracle);
});

test("streamJsArchive: preserves escaped quotes, backslashes, newlines, brackets, unicode", async () => {
	const streamed = (await collect(fixturePath(TWEETS_FIXTURE))) as {
		tweet: { full_text: string };
	}[];
	const escaped = streamed[1]?.tweet.full_text ?? "";
	assert.match(escaped, /Escaped "quotes"/);
	assert.match(escaped, /a backslash \\/);
	assert.match(escaped, /\n/);
	assert.match(escaped, /closing-bracket \]/);
	const accented = streamed[2]?.tweet.full_text ?? "";
	assert.match(accented, /café résumé naïve/);
	assert.match(accented, /\{not real json\}/);
});

test("streamJsArchive: chunk boundaries do not corrupt elements (tiny reads, deep equality)", async () => {
	// Re-serialize the fixture into a temp file and stream it; deep-equal against
	// the whole-file parse. createReadStream chunks at highWaterMark, so multi-KB
	// bodies already exercise cross-chunk strings/objects.
	const dir = mkdtempSync(join(tmpdir(), "tw-chunk-"));
	const entries = Array.from({ length: 3000 }, (_, i) => ({
		tweet: {
			id_str: String(i),
			full_text: `tweet ${i} with "quotes" \\ and unicode ☃ é and a ] bracket and {brace}`,
			created_at: "Wed Jun 05 13:45:22 +0000 2024",
			entities: { media: [], urls: [] },
		},
	}));
	const file = join(dir, "tweets.js");
	writeFileSync(
		file,
		`window.YTD.tweets.part0 = ${JSON.stringify(entries)};\n`,
	);
	const streamed = await collect(file);
	assert.equal(streamed.length, 3000);
	assert.deepEqual(streamed, entries);
});

// ─── filename fallback + empty + missing + malformed ────────────────────

test("streamJsArchive: legacy flat tweet.js parses", async () => {
	const streamed = (await collect(fixturePath(LEGACY_FIXTURE))) as {
		id_str: string;
	}[];
	assert.equal(streamed.length, 1);
	assert.equal(streamed[0]?.id_str, "9999");
});

test("streamJsArchive: empty array yields zero entries without throwing", async () => {
	const streamed = await collect(fixturePath(EMPTY_FIXTURE));
	assert.deepEqual(streamed, []);
});

test("streamJsArchive: absent file yields zero entries", async () => {
	const streamed = await collect(
		join(tmpdir(), "definitely-missing-twitter-archive.js"),
	);
	assert.deepEqual(streamed, []);
});

test("streamJsArchive: present-but-malformed body throws (caller reports archive_not_found)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tw-bad-"));
	const file = join(dir, "tweets.js");
	writeFileSync(file, "window.YTD.tweets.part0 = { not an array }");
	await assert.rejects(() => collect(file));
});

test("streamJsArchive: truncated array throws", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tw-trunc-"));
	const file = join(dir, "tweets.js");
	writeFileSync(file, 'window.YTD.tweets.part0 = [ {"a":1}, {');
	await assert.rejects(() => collect(file));
});

// ─── end-to-end protocol via subprocess harness ─────────────────────────

function recordsFor(
	messages: EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
				m.type === "RECORD" && m.stream === stream,
		)
		.map((m) => m.data as Record<string, unknown>);
}

test("twitter_archive end-to-end: streams readable rows without checkpointing incomplete archives", async () => {
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: { TWITTER_ARCHIVE_DIR: fixturePath(FIXTURE_DIR) },
		start: {
			type: "START",
			scope: { streams: [{ name: "tweets" }, { name: "direct_messages" }] },
			state: {},
		},
	});

	const done = result.messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "DONE" }> => m.type === "DONE",
	);
	assert.equal(done?.status, "succeeded", result.stderr);

	const tweets = recordsFor(result.messages, "tweets");
	// 4 entries in the fixture; the no-created_at one is skipped by the builder.
	assert.equal(tweets.length, 3);
	assert.deepEqual(
		tweets.map((t) => t.id),
		["1001", "1002", "1003"],
	);
	assert.equal(tweets[0]?.media_count, 1);
	assert.equal(tweets[0]?.url_count, 2);
	assert.match(String(tweets[1]?.text), /Escaped "quotes"/);
	assert.equal(tweets[2]?.in_reply_to_screen_name, "alice");

	const dms = recordsFor(result.messages, "direct_messages");
	// 2 conversations, 4 messages, 1 missing createdAt → 3 emitted.
	assert.equal(dms.length, 3);
	assert.deepEqual(
		dms.map((d) => d.id),
		["m1", "m2", "m4"],
	);
	assert.equal(dms[0]?.conversation_id, "111-222");
	assert.equal(dms[2]?.conversation_id, "333-444");

	const progress = result.messages.filter((m) => m.type === "PROGRESS");
	assert.deepEqual(
		progress.map((m) => (m as { message: string }).message),
		["Reading your tweets", "Reading your direct messages"],
	);
	assertUserFacingProgress(result.messages);
	// Technical detail moved to diagnostic lines on stderr.
	assert.match(
		result.stderr,
		/\[twitter_archive-diagnostic\] stream_started \{"phase":"emit","pass":"emit","stream":"tweets"\}/,
	);
	assert.match(
		result.stderr,
		/\[twitter_archive-diagnostic\] stream_started \{"phase":"emit","pass":"emit","stream":"direct_messages"\}/,
	);

	assert.deepEqual(
		result.messages
			.filter((m) => m.type === "SKIP_RESULT")
			.map((m) => [m.stream, m.reason]),
		[
			["tweets", "archive_unreadable_rows"],
			["direct_messages", "archive_unreadable_rows"],
		],
	);
	// Readable rows are checkpointed by id; the unreadable ones are not in
	// the saved ids, so a repaired export can still import them.
	const states = result.messages.filter((m) => m.type === "STATE");
	assert.deepEqual(
		states.map((m) => m.stream),
		["tweets", "direct_messages"],
	);
	assert.ok(
		states.every(
			(m) =>
				m.type === "STATE" &&
				Array.isArray((m.cursor as { seen_ids?: unknown }).seen_ids),
		),
	);
});

for (const unreadable of [
	"intact export",
	"missing id",
	"numeric timestamp",
] as const) {
	test(`twitter_archive end-to-end: ${unreadable} keeps the DM cursor recoverable`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "tw-unreadable-dm-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		mkdirSync(join(dir, "data"));
		const first = {
			id: "synthetic-first",
			createdAt: "2026-05-02T00:00:00.000Z",
		};
		const last = {
			id: "synthetic-last",
			createdAt: "2026-05-03T00:00:00.000Z",
		};
		const broken =
			unreadable === "missing id"
				? { createdAt: first.createdAt }
				: { ...first, createdAt: Date.parse(first.createdAt) };
		const write = (oldest: typeof first | typeof broken) =>
			writeFileSync(
				join(dir, "data", "direct-messages.js"),
				`window.YTD.direct_messages.part0 = ${JSON.stringify([
					{
						dmConversation: {
							conversationId: "synthetic-conversation",
							messages: [{ messageCreate: oldest }, { messageCreate: last }],
						},
					},
				])};\n`,
			);
		let stored: Record<string, unknown> = {
			last_created_at: "2026-05-01T00:00:00.000Z",
		};
		const run = () =>
			runConnectorProtocolSubprocess({
				cwd: PACKAGE_ROOT,
				entrypoint: ENTRYPOINT,
				env: { TWITTER_ARCHIVE_DIR: dir },
				start: {
					type: "START",
					scope: { streams: [{ name: "direct_messages" }] },
					state: { direct_messages: stored },
				},
			});
		if (unreadable !== "intact export") {
			write(broken);
			const partial = await run();
			assert.deepEqual(
				recordsFor(partial.messages, "direct_messages").map((row) => row.id),
				[last.id],
			);
			// The readable row is checkpointed by id; the unreadable one is not.
			const partialState = partial.messages.find(
				(m) => m.type === "STATE" && m.stream === "direct_messages",
			);
			assert.ok(partialState?.type === "STATE");
			assert.deepEqual(partialState.cursor, {
				last_created_at: last.createdAt,
				seen_ids: [last.id],
			});
			stored = partialState.cursor as Record<string, unknown>;
			const skips = partial.messages.filter(
				(m) => m.type === "SKIP_RESULT" && m.stream === "direct_messages",
			);
			assert.equal(skips.length, 1);
			const [skip] = skips;
			assert.ok(skip?.type === "SKIP_RESULT");
			assert.equal(skip.reason, "archive_unreadable_rows");
			assert.ok(typeof skip.recovery_hint === "object");
			assert.equal(skip.recovery_hint.retryable, true);
		}

		// The owner replaces the export. After a partial run only the repaired
		// (older) row is new; an untouched legacy cursor re-reads both once.
		write(first);
		const repaired = await run();
		assert.deepEqual(
			recordsFor(repaired.messages, "direct_messages").map((row) => row.id),
			unreadable === "intact export" ? [first.id, last.id] : [first.id],
		);
		assert.ok(!repaired.messages.some((m) => m.type === "SKIP_RESULT"));
		const checkpoint = repaired.messages.find(
			(m) => m.type === "STATE" && m.stream === "direct_messages",
		);
		assert.ok(checkpoint?.type === "STATE");
		assert.deepEqual(
			checkpoint.cursor,
			unreadable === "intact export"
				? { last_created_at: last.createdAt, seen_ids: [first.id, last.id] }
				: { last_created_at: last.createdAt, seen_ids: [last.id, first.id] },
		);
		assert.ok(
			repaired.messages.indexOf(checkpoint) >
				repaired.messages.findLastIndex((m) => m.type === "RECORD"),
		);
	});
}

test("twitter_archive end-to-end: incremental cursor skips already-emitted tweets", async () => {
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: { TWITTER_ARCHIVE_DIR: fixturePath(FIXTURE_DIR) },
		start: {
			type: "START",
			scope: { streams: [{ name: "tweets" }] },
			// cursor at the first tweet's created_at → that tweet is re-emitted
			// (timestamps have one-second resolution, so a tie may be a new
			// entry) and later tweets emit.
			state: { tweets: { last_created_at: "2024-06-05T13:45:22.000Z" } },
		},
	});

	const tweets = recordsFor(result.messages, "tweets");
	assert.deepEqual(
		tweets.map((t) => t.id),
		["1001", "1002", "1003"],
	);
});

test("twitter_archive end-to-end: missing archive dir reports SKIP_RESULT, not failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tw-empty-dir-"));
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: { TWITTER_ARCHIVE_DIR: dir },
		start: {
			type: "START",
			scope: { streams: [{ name: "tweets" }, { name: "direct_messages" }] },
			state: {},
		},
	});

	const done = result.messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "DONE" }> => m.type === "DONE",
	);
	assert.equal(done?.status, "succeeded", result.stderr);
	const skips = result.messages.filter((m) => m.type === "SKIP_RESULT");
	assert.equal(skips.length, 2);
});

test("twitter_archive end-to-end: periodic progress is plain text, ordinal goes to diagnostics", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tw-progress-"));
	mkdirSync(join(dir, "data"));
	const entries = Array.from({ length: 10_000 }, (_, i) => ({
		tweet: {
			id_str: String(i),
			full_text: `tweet ${i}`,
			created_at: "Wed Jun 05 13:45:22 +0000 2024",
			entities: { media: [], urls: [] },
		},
	}));
	writeFileSync(
		join(dir, "data", "tweets.js"),
		`window.YTD.tweets.part0 = ${JSON.stringify(entries)};\n`,
	);
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: { TWITTER_ARCHIVE_DIR: dir },
		start: {
			type: "START",
			scope: { streams: [{ name: "tweets" }] },
			state: {},
		},
	});
	const messages = result.messages
		.filter((m) => m.type === "PROGRESS")
		.map((m) => (m as { message: string }).message);
	assert.deepEqual(messages, ["Reading your tweets", "Read 10000 tweets"]);
	assertUserFacingProgress(result.messages);
	assert.match(
		result.stderr,
		/\[twitter_archive-diagnostic\] stream_progress \{"phase":"emit","pass":"emit","stream":"tweets","item":10000\}/,
	);
});

test("record delivery rejection is not an archive read error", async () => {
	// Dynamic namespace import: on the base code runTweetsStream is not
	// exported, so this test loads and fails by assertion there instead of
	// failing to link on a name that does not exist yet.
	type RunTweetsStream = (ctx: {
		emit: (msg: EmittedMessage) => Promise<void>;
		emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>;
		importDir: string;
		state: undefined;
	}) => Promise<void>;
	const indexModule = (await import("./index.ts")) as {
		runTweetsStream?: RunTweetsStream;
	};
	assert.equal(
		typeof indexModule.runTweetsStream,
		"function",
		"runTweetsStream must be exported so a rejecting sink can drive it",
	);
	const runTweetsStream = indexModule.runTweetsStream as RunTweetsStream;

	const dir = mkdtempSync(join(tmpdir(), "tw-delivery-"));
	mkdirSync(join(dir, "data"));
	const entries = [1, 2].map((n) => ({
		tweet: {
			id_str: String(2000 + n),
			full_text: `tweet ${n}`,
			created_at: `Wed Jun 0${4 + n} 13:45:22 +0000 2024`,
			entities: { media: [], urls: [] },
		},
	}));
	writeFileSync(
		join(dir, "data", "tweets.js"),
		`window.YTD.tweets.part0 = ${JSON.stringify(entries)};\n`,
	);

	const messages: EmittedMessage[] = [];
	const sinkError = new Error("sink rejected the record");
	let delivered = 0;
	await assert.rejects(
		runTweetsStream({
			importDir: dir,
			state: undefined,
			emit: (msg) => {
				messages.push(msg);
				return Promise.resolve();
			},
			emitRecord: () => {
				delivered += 1;
				return delivered === 2 ? Promise.reject(sinkError) : Promise.resolve();
			},
		}),
		(err: unknown) => err === sinkError,
	);
	assert.equal(delivered, 2);
	assert.equal(
		messages.some(
			(m) =>
				m.type === "SKIP_RESULT" &&
				(m.reason === "archive_not_found" || m.reason === "archive_malformed"),
		),
		false,
		"a delivery rejection must not be reported as an archive read error",
	);
	assert.equal(
		messages.some((m) => m.type === "STATE" && m.stream === "tweets"),
		false,
		"no tweets STATE may follow a failed delivery",
	);

	// Malformed-archive control: an archive read failure keeps its reason.
	const badDir = mkdtempSync(join(tmpdir(), "tw-delivery-bad-"));
	mkdirSync(join(badDir, "data"));
	writeFileSync(
		join(badDir, "data", "tweets.js"),
		"window.YTD.tweets.part0 = { not an array }",
	);
	const badMessages: EmittedMessage[] = [];
	await runTweetsStream({
		importDir: badDir,
		state: undefined,
		emit: (msg) => {
			badMessages.push(msg);
			return Promise.resolve();
		},
		emitRecord: () => Promise.resolve(),
	});
	const skips = badMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.equal(skips.length, 1);
	assert.equal(skips[0]?.reason, "archive_malformed");
	assert.equal(
		badMessages.some((m) => m.type === "STATE" && m.stream === "tweets"),
		false,
	);
});

test("runTweetsStream reports a tweet with an unparseable created_at as skipped", async () => {
	const { runTweetsStream, runDirectMessagesStream } = await import(
		"./index.ts"
	);
	const dir = mkdtempSync(join(tmpdir(), "tw-unreadable-"));
	const data = join(dir, "data");
	mkdirSync(data);
	const events: EmittedMessage[] = [];
	const recorded: string[] = [];
	const ctx = {
		emit: async (message: EmittedMessage) => {
			events.push(message);
		},
		emitRecord: async (stream: string) => {
			recorded.push(stream);
		},
		importDir: dir,
		state: undefined,
	};
	const tweet = (id: string, created_at: string) => ({
		tweet: {
			id_str: id,
			created_at,
			full_text: "Synthetic",
			entities: { media: [], urls: [] },
		},
	});
	const good = tweet("1000", "Wed Jun 05 13:45:22 +0000 2024");
	const write = (rows: unknown[]) =>
		writeFileSync(
			join(data, "tweets.js"),
			`window.YTD.tweets.part0 = ${JSON.stringify(rows)};\n`,
		);
	try {
		write([good, tweet("1001", "not a date")]);
		await runTweetsStream(ctx);
		assert.deepEqual(recorded, ["tweets"]);
		const skip = events.findIndex(
			(m) =>
				m.type === "SKIP_RESULT" &&
				/Skipped 1 Twitter archive tweet/.test(m.message ?? ""),
		);
		const state = events.findIndex(
			(m) => m.type === "STATE" && m.stream === "tweets",
		);
		assert.ok(
			skip >= 0 && state > skip,
			"one unreadable tweet is reported, then the readable ones are checkpointed",
		);
		events.length = recorded.length = 0;
		write([good]);
		await runTweetsStream(ctx);
		assert.deepEqual(recorded, ["tweets"]);
		assert.equal(
			events.some((m) => m.type === "SKIP_RESULT"),
			false,
		);
		events.length = recorded.length = 0;
		const dm = (id: string, createdAt: string) => ({
			messageCreate: {
				id,
				createdAt,
				senderId: "1",
				recipientId: "2",
				text: "Synthetic",
			},
		});
		writeFileSync(
			join(data, "direct-messages.js"),
			`window.YTD.direct_messages.part0 = ${JSON.stringify([
				{
					dmConversation: {
						conversationId: "1-2",
						messages: [
							dm("2121", "2024-06-05T13:45:22Z"),
							dm("2122", "bad date"),
						],
					},
				},
			])};\n`,
		);
		await runDirectMessagesStream(ctx);
		assert.deepEqual(recorded, ["direct_messages"]);
		const dmSkip = events.findIndex(
			(m) =>
				m.type === "SKIP_RESULT" &&
				/Skipped 1 Twitter archive direct message/.test(m.message ?? ""),
		);
		const dmState = events.findIndex(
			(m) => m.type === "STATE" && m.stream === "direct_messages",
		);
		assert.ok(dmSkip >= 0 && dmState > dmSkip);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
