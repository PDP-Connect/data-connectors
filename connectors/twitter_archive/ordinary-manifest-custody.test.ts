// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordRefused } from "../../packages/polyfill-connectors/src/refused-record.ts";
import { runDirectMessagesStream, runTweetsStream } from "./index.ts";
import type { StreamState } from "./types.ts";

const OLD = "2026-02-01T00:00:00.000Z";
const NEW = "2026-03-01T00:00:00.000Z";
const tweet = (id: string, likes: number, text = "Invented post " + id) => ({
	tweet: { id_str: id, created_at: "Wed Jun 05 13:45:22 +0000 2024",
		full_text: text, favorite_count: String(likes), retweet_count: "0" },
});
const assign = (value: unknown) => "window.YTD.data.part0 = " + JSON.stringify(value);
async function folder(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "twitter-ordinary-manifest-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "data"));
	return dir;
}
const put = (dir: string, name: string, value: unknown) =>
	writeFile(join(dir, "data", name), assign(value));
const manifest = (dir: string, date: string, files: Record<string, number>) =>
	put(dir, "manifest.js", {
		archiveInfo: { generationDate: date },
		dataTypes: { entries: { files: Object.entries(files).map(([name, count]) => ({
			fileName: "data/" + name, count: String(count),
		})) } },
	});
async function sync(dir: string, state?: StreamState, timeRange?: { since: string }, dms = false, refuse?: string) {
	const rows: Record<string, unknown>[] = [];
	const messages: EmittedMessage[] = [];
	const run = dms ? runDirectMessagesStream : runTweetsStream;
	await run({ importDir: dir, state, timeRange,
		emit: async m => { messages.push(m); },
		emitRecord: async (_stream, row) => {
			if (row.id === refuse) recordRefused(row);
			else rows.push(row);
		},
	});
	return { rows, messages, state: messages.find(m => m.type === "STATE")?.cursor as StreamState | undefined };
}

test("a spare unlisted tweets part never replaces a previously stored post", async t => {
	const dir = await folder(t);
	await manifest(dir, OLD, { "tweets.js": 1 });
	await put(dir, "tweets.js", [tweet("1", 10)]);
	const first = await sync(dir);
	await manifest(dir, NEW, { "tweets.js": 1 });
	await put(dir, "tweets.js", [tweet("1", 20)]);
	await put(dir, "tweets-part1.js", [tweet("1", 1), tweet("2", 2)]);
	const mixed = await sync(dir, first.state);
	assert.deepEqual(mixed.rows.map(r => [r.id, r.favorite_count]), [["1", 20], ["2", 2]]);
	assert.equal(mixed.messages.filter(m => m.type === "SKIP_RESULT" && m.reason === "archive_incomplete").length, 1);
	assert.equal(mixed.state?.archive_generated_at, OLD);
	assert.notEqual(mixed.state?.archive_counts_checked_at, NEW);
	// The same file becomes authoritative only when its correct inventory is present.
	await manifest(dir, NEW, { "tweets.js": 1, "tweets-part1.js": 1 });
	await put(dir, "tweets-part1.js", [tweet("2", 22)]);
	const repaired = await sync(dir, mixed.state);
	assert.deepEqual(repaired.rows.map(r => [r.id, r.favorite_count]), [["1", 20], ["2", 22]]);
	assert.equal(repaired.state?.archive_counts_checked_at, NEW);
});

test("a spare note part cannot enrich an already stored post as if it were listed", async t => {
	const dir = await folder(t);
	const prefix = "Invented words ".repeat(25).trimEnd();
	const short = prefix + "…";
	const long = prefix + " and the rest";
	await manifest(dir, OLD, { "tweets.js": 1 });
	await put(dir, "tweets.js", [tweet("1", 10, short)]);
	const first = await sync(dir);
	await manifest(dir, NEW, { "tweets.js": 1 });
	await put(dir, "tweets.js", [tweet("1", 20, short)]);
	await put(dir, "note-tweet.js", [{ noteTweet: { createdAt: "2024-06-05T13:45:22.417Z", core: { text: long, urls: [] } } }]);
	const mixed = await sync(dir, first.state);
	assert.equal(mixed.rows[0]?.text, short);
	assert.equal(mixed.messages.filter(m => m.type === "SKIP_RESULT" && m.reason === "archive_incomplete").length, 1);
	assert.notEqual(mixed.state?.archive_counts_checked_at, NEW);
	await manifest(dir, NEW, { "tweets.js": 1, "note-tweet.js": 1 });
	const corrected = await sync(dir, mixed.state);
	assert.equal(corrected.rows[0]?.text, long);
	assert.equal(corrected.state?.archive_counts_checked_at, NEW);
});

test("an ordinary dated read does not run or seal the upgrade refresh", async t => {
	const dir = await folder(t);
	await manifest(dir, NEW, { "tweets.js": 1 });
	await put(dir, "tweets.js", [tweet("1", 22)]);
	const legacy: StreamState = { archive_generated_at: NEW, seen_ids: ["1"], last_created_at: "2024-06-05T13:45:22.000Z" };
	const dated = await sync(dir, legacy, { since: "2024-01-01T00:00:00.000Z" });
	assert.equal(dated.rows.length, 0, "an existing record stays on the original dated-refetch behavior");
	assert.equal(dated.state?.archive_counts_checked_at, undefined);
	const freshDated = await sync(dir, undefined, { since: "2024-01-01T00:00:00.000Z" });
	assert.equal(freshDated.rows.length, 1);
	assert.equal(freshDated.state?.archive_counts_checked_at, undefined);
	const complete = await sync(dir, dated.state);
	assert.equal(complete.rows.length, 1);
	assert.equal(complete.rows[0]?.favorite_count, 22);
	assert.equal(complete.state?.archive_counts_checked_at, NEW);
});

test("a short direct message part adds only a notice, with identical ordinary rows and saved position", async t => {
	const dir = await folder(t);
	await put(dir, "direct-messages.js", [{ dmConversation: {
		conversationId: "1-2", messages: [{ messageCreate: {
			id: "1", senderId: "1", recipientId: "2",
			createdAt: "2024-06-05T13:45:22.000Z", text: "Invented message",
		} }, { messageCreate: {
			id: "2", senderId: "2", recipientId: "1",
			createdAt: "2024-06-05T13:46:22.000Z", text: "Another invented message",
		} }],
	} }]);
	await manifest(dir, NEW, { "direct-messages.js": 1 });
	const complete = await sync(dir, undefined, undefined, true);
	await manifest(dir, NEW, { "direct-messages.js": 2 });
	const short = await sync(dir, undefined, undefined, true);
	assert.equal(complete.rows.length, 2, "the manifest counts one conversation, not its two messages");
	assert.equal(complete.messages.filter(m => m.type === "PROGRESS" && m.message.includes("different number of entries")).length, 0);
	assert.deepEqual(short.rows, complete.rows);
	assert.deepEqual(short.state, complete.state);
	assert.deepEqual(short.messages.filter(m => m.type !== "PROGRESS"), complete.messages.filter(m => m.type !== "PROGRESS"));
	assert.equal(short.messages.filter(m => m.type === "PROGRESS" && m.message.includes("different number of entries")).length, 1);
});

test("a first counted archive with a refused ordinary record cannot attest checked generation", async t => {
	const dir = await folder(t);
	await manifest(dir, NEW, { "tweets.js": 2 });
	await put(dir, "tweets.js", [tweet("1", 11), tweet("2", 22)]);
	const partial = await sync(dir, undefined, undefined, false, "2");
	assert.deepEqual(partial.rows.map(r => r.id), ["1"]);
	assert.equal(partial.state?.archive_counts_checked_at, undefined);
	const repaired = await sync(dir, partial.state);
	assert.deepEqual(repaired.rows.map(r => r.id), ["1", "2"]);
	assert.equal(repaired.state?.archive_counts_checked_at, NEW);
});
