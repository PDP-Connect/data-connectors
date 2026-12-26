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
import { recordRefused } from "../../packages/polyfill-connectors/src/refused-record.ts";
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
	options?: {
		isRecordSelected?: (
			stream: string,
			row: Record<string, unknown>,
		) => boolean;
		allowRefused?: boolean;
		timeRange?: { since?: string; until?: string };
	},
) {
	const rows: Record<string, unknown>[] = [];
	const messages: EmittedMessage[] = [];
	await runStream({
		importDir,
		state,
		...options,
		emit: async (msg) => {
			messages.push(msg);
		},
		emitRecord: async (stream, row) => {
			if (!(options?.isRecordSelected?.(stream, row) ?? true)) return;
			const valid = validateRecord(stream, row).ok;
			if (options?.allowRefused && !valid) {
				recordRefused(row);
				return;
			}
			assert.ok(valid, JSON.stringify(row));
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
		notes: messages.flatMap((msg) =>
			msg.type === "SKIP_RESULT" ? [msg.message] : [],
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
/** The archive's own list of its files, `data/manifest.js`. */
const fileList = (dataTypes: Record<string, Record<string, string>>) =>
	`window.__THAR_CONFIG = ${JSON.stringify({
		userInfo: { accountId: "11" },
		dataTypes: Object.fromEntries(
			Object.entries(dataTypes).map(([key, files]) => [
				key,
				{
					files: Object.entries(files).map(([file, count], part) => ({
						fileName: `data/${file}`,
						globalName: `YTD.${key}.part${part}`,
						count,
					})),
				},
			]),
		),
	})}`;
const chat = (conversationId: string, messages: unknown[]) => ({
	dmConversation: { conversationId, messages },
});

test("tweets excluded by selection or refused remain eligible for a later sync", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [
			tweet("1", "earlier", { created_at: "Tue Jun 04 13:45:22 +0000 2024" }),
			tweet("2"),
			tweet("3", "too much text".repeat(10_000)),
		],
	});
	const first = await sync(runTweetsStream, dir, undefined, {
		isRecordSelected: (_stream, row) =>
			String(row.created_at) >= "2024-06-05T00:00:00.000Z",
		allowRefused: true,
	});
	assert.deepEqual(first.ids, ["2"]);
	assert.deepEqual(first.state?.seen_ids, ["2"]);
	await addFiles(dir, {
		"tweets.js": [
			tweet("1", "earlier", { created_at: "Tue Jun 04 13:45:22 +0000 2024" }),
			tweet("2"),
			tweet("3", "repaired"),
		],
	});
	const second = await sync(runTweetsStream, dir, first.state);
	assert.deepEqual(second.ids, ["1", "3"]);
});

test("direct messages excluded by selection or refused remain eligible for a later sync", async (t) => {
	const dir = await writeArchive(t, {
		"direct-messages.js": [
			chat("11-12", [
				message("1", { createdAt: "2024-06-04T13:45:22.000Z" }),
				message("2"),
				message("3", { text: "too much text".repeat(1000) }),
			]),
		],
	});
	const first = await sync(runDirectMessagesStream, dir, undefined, {
		isRecordSelected: (_stream, row) =>
			String(row.created_at) >= "2024-06-05T00:00:00.000Z",
		allowRefused: true,
	});
	assert.deepEqual(first.ids, ["2"]);
	assert.deepEqual(first.state?.seen_ids, ["2"]);
	await addFiles(dir, {
		"direct-messages.js": [
			chat("11-12", [
				message("1", { createdAt: "2024-06-04T13:45:22.000Z" }),
				message("2"),
				message("3"),
			]),
		],
	});
	const second = await sync(runDirectMessagesStream, dir, first.state);
	assert.deepEqual(second.ids, ["1", "3"]);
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
	// Parts 3 to 9 are not there.
	assert.deepEqual(skips, ["archive_incomplete"]);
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

for (const [name, files, missing] of [
	["the first file", { "tweets-part1.js": [tweet("2")] }, "tweets.js"],
	[
		"a file in the middle",
		{
			"tweets.js": [tweet("1")],
			"tweets-part1.js": [tweet("2")],
			"tweets-part3.js": [tweet("4")],
		},
		"tweets-part2.js",
	],
	[
		"the last file, which only the archive's own list shows",
		{
			"tweets.js": [tweet("1")],
			"manifest.js": fileList({
				tweets: { "tweets.js": "1", "tweets-part1.js": "1" },
			}),
		},
		"tweets-part1.js",
	],
	[
		"the file with the long posts",
		{
			"tweets.js": [tweet("1")],
			"manifest.js": fileList({
				noteTweet: { "note-tweet.js": "3" },
				tweets: { "tweets.js": "1" },
			}),
		},
		"note-tweet.js",
	],
] as const) {
	test(`a missing file is named, and the rest is still read: ${name}`, async (t) => {
		const dir = await writeArchive(t, files as unknown as Files);
		const { ids, notes, skips, state } = await sync(runTweetsStream, dir);
		assert.deepEqual(skips, ["archive_incomplete"]);
		assert.ok(notes[0]?.includes(`: ${missing}.`), String(notes[0]));
		assert.ok(ids.length > 0);
		assert.deepEqual(state?.seen_ids, ids);

		await addFiles(dir, { [missing]: [tweet("9")] });
		const complete = await sync(runTweetsStream, dir, state);
		assert.deepEqual(complete.skips, []);
		assert.deepEqual(complete.ids, missing === "note-tweet.js" ? [] : ["9"]);
	});
}

test("a missing message file is named", async (t) => {
	const dir = await writeArchive(t, {
		"direct-messages-group.js": [chat("700", [message("3")])],
		"manifest.js": fileList({
			directMessages: { "direct-messages.js": "2" },
			directMessagesGroup: { "direct-messages-group.js": "1" },
		}),
	});
	const { ids, notes, skips } = await sync(runDirectMessagesStream, dir);
	assert.deepEqual(ids, ["3"]);
	assert.deepEqual(skips, ["archive_incomplete"]);
	assert.ok(notes[0]?.includes(": direct-messages.js."), String(notes[0]));
});

for (const [name, list] of [
	[
		"every listed file is there, or is listed as empty",
		fileList({
			tweets: { "tweets.js": "1" },
			noteTweet: { "note-tweet.js": "0" },
			deletedTweets: { "deleted-tweets.js": "4" },
			tweetsMedia: { "tweets-media.js": "4" },
		}),
	],
	["the list cannot be read", "window.__THAR_CONFIG = {"],
	["the list has another shape", 'window.__THAR_CONFIG = {"dataTypes":[null]}'],
] as const) {
	test(`no file is reported missing: ${name}`, async (t) => {
		const dir = await writeArchive(t, {
			"tweets.js": [tweet("1")],
			"manifest.js": list,
		});
		const { ids, skips } = await sync(runTweetsStream, dir);
		assert.deepEqual(ids, ["1"]);
		assert.deepEqual(skips, []);
	});
}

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

test("a damaged middle DM file reports its name, reads later files, and does not checkpoint", async (t) => {
	const dir = await writeArchive(t, {
		"direct-messages.js": [chat("11-12", [message("1")])],
		"direct-messages-part1.js": "window.YTD.direct_messages.part1 = [ {",
		"direct-messages-part2.js": [chat("11-13", [message("3")])],
		"direct-messages-group.js": [chat("700", [message("4")])],
	});
	const prior: StreamState = { seen_ids: ["1"] };
	const result = await sync(runDirectMessagesStream, dir, prior);
	assert.deepEqual(result.ids, ["3", "4"]);
	assert.deepEqual(result.skips, ["archive_malformed"]);
	assert.match(result.notes[0] ?? "", /direct-messages-part1\.js/);
	assert.equal(result.state, undefined);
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
// What X wrote, with its codes, and what a reader sees.
const SHORT = `Salt &amp; pepper &lt;3 ${"walk ".repeat(50).trimEnd()}…`;

const PLAIN_SHORT = `Salt & pepper <3 ${"walk ".repeat(50).trimEnd()}…`;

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

const DETOUR =
	"The river path is closed from the old bridge to the mill, so take the hill road and";

test("a reply keeps the names it answers, and links match by their target", async (t) => {
	const target = "https://example.com/a?b=1&c=2";
	const dir = await writeArchive(t, {
		"tweets.js": [
			tweet("1", `@river @lake ${DETOUR} see https://t.co/one for the whole…`, {
				in_reply_to_status_id_str: "77",
				entities: { urls: [{ url: "https://t.co/one", expanded_url: target }] },
			}),
		],
		"note-tweet.js": [
			note(`${DETOUR} see https://t.co/two for the whole story`, NOTED, [
				{ shortUrl: "https://t.co/two", expandedUrl: target },
			]),
		],
	});
	const { rows } = await sync(runTweetsStream, dir);
	assert.equal(
		rows[0]?.text,
		`@river @lake ${DETOUR} see https://t.co/two for the whole story`,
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
	[
		"a post too short to have been cut",
		[
			tweet("1", "Salt & pepper…"),
			{
				tweet: {
					...tweet("2", SHORT).tweet,
					created_at: POSTED.replace(":22", ":23"),
				},
			},
		],
		[note(LONG)],
	],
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
			tweets.map((row) =>
				row.tweet.full_text
					.replace("Salt &amp; pepper", "Salt & pepper")
					.replace("&lt;3", "<3"),
			),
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

test("a full text that cannot be saved leaves the post as it was", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", SHORT)],
		"note-tweet.js": [note(`${LONG}\u0000`)],
	});
	const first = await sync(runTweetsStream, dir);
	assert.deepEqual(
		first.rows.map((row) => row.text),
		[PLAIN_SHORT],
	);
	assert.deepEqual((await sync(runTweetsStream, dir, first.state)).ids, []);

	await addFiles(dir, { "note-tweet.js": [note(LONG)] });
	const repaired = await sync(runTweetsStream, dir, first.state);
	assert.deepEqual(
		repaired.rows.map((row) => row.text),
		[LONG],
	);
});

test("a long-post entry without a readable text costs only itself", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", SHORT), tweet("2")],
		"note-tweet.js": [
			{ noteTweet: { createdAt: NOTED, core: { text: 42 } } },
			note(LONG),
		],
	});
	const { rows, skips } = await sync(runTweetsStream, dir);
	assert.deepEqual(
		rows.map((row) => row.text),
		[LONG, "post 2"],
	);
	assert.deepEqual(skips, []);
});

test("the codes X writes for & < and > are decoded once", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", "Salt &amp; pepper &lt;3 &gt; &amp;amp; &#39;")],
	});
	const { rows } = await sync(runTweetsStream, dir);
	assert.equal(rows[0]?.text, "Salt & pepper <3 > &amp; &#39;");
});

test("a post stored with codes is sent once more, under the same id", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", "Salt &amp; pepper"), tweet("2")],
	});
	const { ids, rows, state } = await sync(runTweetsStream, dir, {
		last_created_at: "2024-06-05T13:45:22.000Z",
		seen_ids: ["1", "2"],
	});
	assert.deepEqual(ids, ["1"]);
	assert.equal(rows[0]?.text, "Salt & pepper");
	assert.deepEqual(state?.seen_ids, ["1", "2"]);
	assert.deepEqual((await sync(runTweetsStream, dir, state)).ids, []);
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

test("a damaged middle tweets file does not hide later readable files", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1")],
		"tweets-part1.js": "window.YTD.tweets.part1 = [ {",
		"tweets-part2.js": [tweet("3")],
	});
	const { ids, skips, state } = await sync(runTweetsStream, dir);
	assert.deepEqual(ids, ["1", "3"]);
	assert.deepEqual(skips, ["archive_malformed"]);
	assert.equal(state, undefined);
});

test("a missing note part cannot establish an otherwise ambiguous long post match", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", SHORT)],
		"note-tweet.js": [note(LONG)],
		"manifest.js": fileList({
			tweets: { "tweets.js": "1" },
			noteTweet: { "note-tweet.js": "1", "note-tweet-part1.js": "1" },
		}),
	});
	const { rows, skips } = await sync(runTweetsStream, dir);
	assert.equal(rows[0]?.text, PLAIN_SHORT);
	assert.deepEqual(skips, ["archive_incomplete"]);
});

test("two archive naming families are reported instead of silently hiding the older list", async (t) => {
	const dir = await writeArchive(t, {
		"tweets.js": [tweet("1", SHORT)],
		"tweet.js": [tweet("2")],
		"note-tweet.js": [note(LONG)],
	});
	const { ids, rows, skips } = await sync(runTweetsStream, dir);
	assert.deepEqual(ids, ["1"]);
	assert.equal(rows[0]?.text, LONG);
	assert.deepEqual(skips, ["archive_incomplete"]);
});
