// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Data that an X archive keeps outside `tweets.js` and `direct-messages.js`:
 * numbered part files, group chats, and the full text of long posts.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runDirectMessagesStream, runTweetsStream } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { StreamState } from "./types.ts";

type Files = Record<string, unknown[] | string>;

async function writeArchive(t: TestContext, files: Files): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "twitter-archive-parts-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	await addFiles(dir, files);
	return dir;
}

async function addFiles(dir: string, files: Files): Promise<void> {
	await Promise.all(
		Object.entries(files).map(([name, body]) =>
			writeFile(
				join(dir, "data", name),
				typeof body === "string"
					? body
					: `window.YTD.data.part0 = ${JSON.stringify(body)}`,
			),
		),
	);
}

async function sync(
	runStream: typeof runTweetsStream | typeof runDirectMessagesStream,
	importDir: string,
	state?: StreamState,
) {
	const rows: Record<string, unknown>[] = [];
	const messages: EmittedMessage[] = [];
	await runStream({
		importDir,
		state,
		emit: async (msg) => {
			messages.push(msg);
		},
		emitRecord: async (stream, row) => {
			assert.ok(validateRecord(stream, row).ok, JSON.stringify(row));
			rows.push(row);
		},
	});
	const stateMessage = messages.find((msg) => msg.type === "STATE");
	return {
		rows,
		ids: rows.map((row) => row.id),
		skips: messages.flatMap((msg) =>
			msg.type === "SKIP_RESULT" ? [msg.reason] : [],
		),
		state: stateMessage?.cursor as StreamState | undefined,
	};
}

const POSTED = "Wed Jun 05 13:45:22 +0000 2024";
const NOTED = "2024-06-05T13:45:22.417Z";

const tweet = (id: string, text = `post ${id}`, more = {}) => ({
	tweet: { id_str: id, created_at: POSTED, full_text: text, ...more },
});
const note = (text: string, createdAt = NOTED, urls: unknown[] = []) => ({
	noteTweet: { noteTweetId: "9001", createdAt, core: { text, urls } },
});
const message = (id: string, more = {}) => ({
	messageCreate: {
		id,
		senderId: "11",
		text: `message ${id}`,
		createdAt: "2024-06-05T13:45:22.000Z",
		...more,
	},
});
const chat = (conversationId: string, messages: unknown[]) => ({
	dmConversation: { conversationId, messages },
});

test("every tweets part file is read, in number order", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1")],
		"tweets-part10.js": [tweet("4")],
		"tweets-part2.js": [tweet("3")],
		"tweets-part1.js": [tweet("2"), tweet("1")],
		"tweets-part1.js.bak": [tweet("5")],
		"tweet-headers.js": [tweet("6")],
	});
	const { ids, skips, state } = await sync(runTweetsStream, dir);
	assert.deepEqual(ids, ["1", "2", "3", "4"]);
	assert.deepEqual(skips, []);
	assert.deepEqual(state?.seen_ids, ["1", "2", "3", "4"]);
});

test("a sync after one that read only the first file adds the rest and repeats nothing", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1")],
		"tweets-part1.js": [tweet("2")],
	});
	const { ids } = await sync(runTweetsStream, dir, {
		last_created_at: "2024-06-05T13:45:22.000Z",
		seen_ids: ["1"],
	});
	assert.deepEqual(ids, ["2"]);
});

test("the older tweet.js name has part files too", async (t) => {
	const dir = await writeArchive(t, {
		"tweet.js": [tweet("1")],
		"tweet-part1.js": [tweet("2")],
	});
	const { ids } = await sync(runTweetsStream, dir);
	assert.deepEqual(ids, ["1", "2"]);
});

test("a damaged part file is reported and nothing is marked complete", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1")],
		"tweets-part1.js": "window.YTD.tweets.part1 = [ {",
	});
	const { skips, state } = await sync(runTweetsStream, dir);
	assert.deepEqual(skips, ["archive_malformed"]);
	assert.equal(state, undefined);
});

test("group chats and message part files are read as direct messages", async (t) => {
	const dir = await writeArchive(t, {
		"direct-messages.js": [
			chat("11-12", [message("1", { recipientId: "12" })]),
		],
		"direct-messages-part1.js": [
			chat("11-13", [message("2", { recipientId: "13" })]),
		],
		"direct-messages-group.js": [
			chat("700", [
				{ joinConversation: { initiatingUserId: "11", createdAt: NOTED } },
				{ participantsJoin: { userIds: ["12"], createdAt: NOTED } },
				{ conversationNameUpdate: { name: "Hiking", createdAt: NOTED } },
				message("3"),
				{ participantsLeave: { userIds: ["12"], createdAt: NOTED } },
			]),
		],
	});
	const first = await sync(runDirectMessagesStream, dir);
	assert.deepEqual(first.ids, ["1", "2", "3"]);
	assert.deepEqual(first.skips, []);
	assert.deepEqual(first.rows[2], {
		id: "3",
		conversation_id: "700",
		sender_id: "11",
		recipient_id: null,
		created_at: "2024-06-05T13:45:22.000Z",
		text: "message 3",
	});
	const again = await sync(runDirectMessagesStream, dir, first.state);
	assert.deepEqual(again.ids, []);
});

test("an archive with group chats only is not reported as missing", async (t) => {
	const dir = await writeArchive(t, {
		"direct-messages-group.js": [chat("700", [message("3")])],
	});
	const { ids, skips } = await sync(runDirectMessagesStream, dir);
	assert.deepEqual(ids, ["3"]);
	assert.deepEqual(skips, []);
});

const LONG = `Salt & pepper <3 ${"walk ".repeat(3000)}end`;
const SHORT = `Salt &amp; pepper &lt;3 ${"walk ".repeat(50).trimEnd()}…`;

test("a long post keeps its full text", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", `${SHORT} https://t.co/abc`), tweet("2")],
		"note-tweet.js": [note(LONG)],
	});
	const { rows, skips } = await sync(runTweetsStream, dir);
	assert.deepEqual(
		rows.map((row) => row.text),
		[LONG, "post 2"],
	);
	assert.deepEqual(skips, []);
});

test("a reply keeps the names it answers, and links match by their target", async (t) => {
	const target = "https://example.com/a?b=1&c=2";
	const dir = await writeArchive(t, {
		"tweets.js": [
			tweet("1", "@river @lake See https://t.co/one for the whole…", {
				in_reply_to_status_id_str: "77",
				entities: { urls: [{ url: "https://t.co/one", expanded_url: target }] },
			}),
		],
		"note-tweet.js": [
			note("See https://t.co/two for the whole story", NOTED, [
				{ shortUrl: "https://t.co/two", expandedUrl: target },
			]),
		],
	});
	const { rows } = await sync(runTweetsStream, dir);
	assert.equal(
		rows[0]?.text,
		"@river @lake See https://t.co/two for the whole story",
	);
});

for (const [name, tweets, notes] of [
	[
		"another second",
		[tweet("1", SHORT)],
		[note(LONG, "2024-06-05T13:45:23.000Z")],
	],
	["other words", [tweet("1", SHORT)], [note(`Different ${LONG}`)]],
	[
		"two long texts fit one post",
		[tweet("1", SHORT)],
		[note(LONG), note(`${LONG}!`)],
	],
	[
		"one long text fits two posts",
		[tweet("1", SHORT), tweet("2", SHORT)],
		[note(LONG)],
	],
	["a post that is not cut", [tweet("1", "Salt &amp; pepper")], [note(LONG)]],
	["a repost", [tweet("1", `RT @river: ${SHORT}`)], [note(LONG)]],
	["a post cut before any word", [tweet("1", "…")], [note(LONG)]],
] as const) {
	test(`a post keeps its own text when the match is not certain: ${name}`, async (t) => {
		const dir = await writeArchive(t, {
			"tweets.js": [...tweets],
			"note-tweet.js": [...notes],
		});
		const { rows } = await sync(runTweetsStream, dir);
		assert.deepEqual(
			rows.map((row) => row.text),
			tweets.map((row) => row.tweet.full_text),
		);
	});
}

test("a long post stored short is sent once more, under the same id", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", SHORT), tweet("2")],
	});
	const before = await sync(runTweetsStream, dir);
	assert.deepEqual(before.ids, ["1", "2"]);

	await addFiles(dir, { "note-tweet.js": [note(LONG)] });
	const repaired = await sync(runTweetsStream, dir, before.state);
	assert.deepEqual(repaired.ids, ["1"]);
	assert.equal(repaired.rows[0]?.text, LONG);

	const after = await sync(runTweetsStream, dir, repaired.state);
	assert.deepEqual(after.ids, []);
	assert.deepEqual(after.state, repaired.state);
});

test("a damaged long-post file is reported and the posts are still read", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", SHORT)],
		"note-tweet.js": "window.YTD.note_tweet.part0 = [ {",
	});
	const { ids, skips, state } = await sync(runTweetsStream, dir);
	assert.deepEqual(ids, ["1"]);
	assert.deepEqual(skips, ["archive_malformed"]);
	assert.deepEqual(state?.seen_ids, ["1"]);
});
