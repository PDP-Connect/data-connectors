// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated. The first syncs ran with
 * version 0.1.35 (commit 1a98f14c). Its saved positions and its rows are
 * literals here, exactly as it wrote them for the archive below; the syncs in
 * these tests run with the code of today. The archive is made up.
 *
 * Version 0.1.35 saves `{ last_created_at }` for each stream, at the end of
 * `runTweetsStream` and `runDirectMessagesStream` (index.ts), and nothing for a
 * stream with a row it could not read. It never sent a row older than that
 * time, and it read only the first file of each kind.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { runDirectMessagesStream, runTweetsStream } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { StreamState } from "./types.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

// ─── The made-up archive ───────────────────────────────────────────────────

const at = (day: number) =>
	`2026-01-${String(day).padStart(2, "0")}T12:00:00.000Z`;
const LONG_START = "a made-up long post ".repeat(8).trim();
const LONG_TEXT = `${LONG_START} that goes on to its end`;

interface Post {
	id: string;
	day: number;
	likes: number;
	text: string;
}
interface Note {
	id: string;
	day: number;
}
interface Archive {
	/** The first file of each kind. */
	posts: Post[];
	messages: Note[];
	/** Files that version 0.1.35 did not read. */
	morePosts: Post[];
	groupMessages: Note[];
	/** When the archive was made; `null` for one that does not say. */
	madeAt: string | null;
	unreadablePost?: boolean;
}
const FIRST: Archive = {
	posts: [
		{ id: "1", day: 5, likes: 1, text: "one" },
		{ id: "2", day: 10, likes: 2, text: "salt &amp; pepper" },
		{ id: "3", day: 12, likes: 3, text: `${LONG_START}…` },
		{ id: "4", day: 15, likes: 4, text: "four" },
	],
	messages: [
		{ id: "11", day: 5 },
		{ id: "12", day: 15 },
	],
	morePosts: [{ id: "5", day: 1, likes: 5, text: "five" }],
	groupMessages: [{ id: "13", day: 1 }],
	madeAt: "2026-02-01T00:00:00.000Z",
};
/** A later archive: other likes, a new post, and rows from before the saved time. */
const NEWER: Archive = {
	...FIRST,
	posts: [
		...FIRST.posts.map((post) =>
			post.id === "1" ? { ...post, likes: 100 } : post,
		),
		{ id: "6", day: 2, likes: 6, text: "six" },
		{ id: "7", day: 20, likes: 7, text: "seven" },
	],
	messages: [...FIRST.messages, { id: "14", day: 2 }, { id: "15", day: 20 }],
	madeAt: "2026-03-01T00:00:00.000Z",
};

const assign = (value: unknown) =>
	`window.YTD.made_up.part0 = ${JSON.stringify(value)}`;
const tweetOf = ({ id, day, likes, text }: Post) => ({
	tweet: {
		id_str: id,
		created_at: at(day),
		full_text: text,
		favorite_count: String(likes),
		retweet_count: "0",
	},
});
const conversation = (conversationId: string, notes: Note[]) => ({
	dmConversation: {
		conversationId,
		messages: notes.map(({ id, day }) => ({
			messageCreate: {
				id,
				createdAt: at(day),
				text: `message ${id}`,
				senderId: "100",
				recipientId: "200",
			},
		})),
	},
});
const filesOf = (archive: Archive): Record<string, string> => ({
	"tweets.js": assign([
		...archive.posts.map(tweetOf),
		...(archive.unreadablePost
			? [{ tweet: { id_str: "9", created_at: "no date" } }]
			: []),
	]),
	"tweets-part1.js": assign(archive.morePosts.map(tweetOf)),
	"note-tweet.js": assign([
		{ noteTweet: { createdAt: at(12), core: { text: LONG_TEXT, urls: [] } } },
	]),
	"direct-messages.js": assign([conversation("100-200", archive.messages)]),
	"direct-messages-group.js": assign([
		conversation("group", archive.groupMessages),
	]),
	...(archive.madeAt
		? {
				"manifest.js": assign({
					archiveInfo: { generationDate: archive.madeAt },
					dataTypes: {},
				}),
			}
		: {}),
});

// ─── What version 0.1.35 saved and stored for FIRST ────────────────────────

const LAST = { last_created_at: "2026-01-15T12:00:00.000Z" };
const POSITION = { direct_messages: LAST, tweets: LAST };

const storedPost = (
	id: string,
	created_at: string,
	favorite_count: number,
	text: string,
): RecordData => ({
	id,
	text,
	created_at,
	favorite_count,
	retweet_count: 0,
	in_reply_to_status_id: null,
	in_reply_to_screen_name: null,
	lang: null,
	media_count: 0,
	url_count: 0,
});
const storedMessage = (id: string, created_at: string): RecordData => ({
	id,
	conversation_id: "100-200",
	sender_id: "100",
	recipient_id: "200",
	created_at,
	text: `message ${id}`,
});
const ROWS = {
	tweets: [
		storedPost("1", "2026-01-05T12:00:00.000Z", 1, "one"),
		storedPost("2", "2026-01-10T12:00:00.000Z", 2, "salt &amp; pepper"),
		storedPost("3", "2026-01-12T12:00:00.000Z", 3, `${LONG_START}…`),
		storedPost("4", "2026-01-15T12:00:00.000Z", 4, "four"),
	],
	direct_messages: [
		storedMessage("11", "2026-01-05T12:00:00.000Z"),
		storedMessage("12", "2026-01-15T12:00:00.000Z"),
	],
};

// ─── Syncs after the update ────────────────────────────────────────────────

const memory = (
	positions: Record<string, unknown>,
	rows: Record<string, RecordData[]>,
) => ({
	gaps: new Map<string, DetailGapStartEntry>(),
	positions: structuredClone(positions),
	rows: new Map(
		["tweets", "direct_messages"].map((stream) => [
			stream,
			new Map((rows[stream] ?? []).map((row) => [String(row.id), row])),
		]),
	),
});
type Kept = ReturnType<typeof memory>;

async function importFolder(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "twitter-update-fixture-"));
	t.after(() => rm(dir, { force: true, recursive: true }));
	return dir;
}

/** Returns how many rows the sync sent. */
async function sync(
	host: Host,
	dir: string,
	kept: Kept,
	archive: Archive,
	since?: string,
): Promise<number> {
	await rm(dir, { force: true, recursive: true });
	await mkdir(join(dir, "data"), { recursive: true });
	for (const [name, content] of Object.entries(filesOf(archive))) {
		await writeFile(join(dir, "data", name), content);
	}
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: ["tweets", "direct_messages"].map((name) => ({
				name,
				...(since ? { time_range: { since } } : {}),
			})),
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("twitter_archive"),
			collect: async (ctx) => {
				const state = ctx.state as Record<string, StreamState | undefined>;
				const common = {
					importDir: dir,
					detailGaps: ctx.detailGaps,
					emit: ctx.emit,
					emitRecord: ctx.emitRecord,
					timeRange: since ? { since } : undefined,
					...(ctx.isRecordSelected
						? { isRecordSelected: ctx.isRecordSelected }
						: {}),
					...(ctx.itemNotRead ? { itemNotRead: ctx.itemNotRead } : {}),
				};
				await runTweetsStream({ ...common, state: state.tweets });
				await runDirectMessagesStream({
					...common,
					state: state.direct_messages,
				});
			},
		},
		kept,
	);
	assert.equal(run.error, undefined, `${host.name}: the sync does not fail`);
	const decision = host.decide(run);
	assert.ok(decision.rows, `${host.name}: the rows are stored`);
	let sent = 0;
	for (const msg of run.messages) {
		if (msg.type === "RECORD") {
			assert.notEqual(msg.op, "delete");
			kept.rows.get(msg.stream)?.set(String(msg.key), msg.data);
			sent += 1;
		}
		if (msg.type === "STATE" && decision.positions.includes(msg.stream)) {
			kept.positions[msg.stream] = msg.cursor;
		}
		if (msg.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(msg.gap_id);
		if (msg.type === "DETAIL_GAP") {
			const id = JSON.stringify([msg.stream, msg.record_key]);
			kept.gaps.set(id, { ...msg, gap_id: id } as DetailGapStartEntry);
		}
	}
	return sent;
}

type Shown = [id: string, likes: number, text: string];
const posts = (kept: Kept): Shown[] =>
	[...(kept.rows.get("tweets")?.values() ?? [])]
		.map(
			(row): Shown => [
				String(row.id),
				Number(row.favorite_count),
				String(row.text),
			],
		)
		.sort(([a], [b]) => Number(a) - Number(b));
const messages = (kept: Kept): string[] =>
	[...(kept.rows.get("direct_messages")?.keys() ?? [])].sort();

/** FIRST as it is now read: texts whole and decoded, and all of its files. */
const FIRST_SHOWN: Shown[] = [
	["1", 1, "one"],
	["2", 2, "salt & pepper"],
	["3", 3, LONG_TEXT],
	["4", 4, "four"],
	["5", 5, "five"],
];
const NEWER_SHOWN: Shown[] = [
	["1", 100, "one"],
	...FIRST_SHOWN.slice(1),
	["6", 6, "six"],
	["7", 7, "seven"],
];

for (const host of HOSTS) {
	for (const [name, positions, rows] of [
		["finished syncs", POSITION, ROWS],
		// A post without a readable date held back the position of the posts.
		["syncs with an unreadable post", { direct_messages: LAST }, ROWS],
		// The desktop app stores nothing of a sync that stopped.
		[
			"a first sync that stopped",
			{},
			host.name === "desktop" ? {} : { tweets: ROWS.tweets.slice(0, 2) },
		],
	] as const) {
		test(`the same archive again, then a newer one, after ${name}, ${host.name}`, async (t) => {
			const dir = await importFolder(t);
			const kept = memory(positions, rows);
			// Once all eight rows again, because no position names them yet.
			assert.equal(await sync(host, dir, kept, FIRST), 8);
			assert.deepEqual(posts(kept), FIRST_SHOWN);
			assert.deepEqual(messages(kept), ["11", "12", "13"]);
			assert.equal(await sync(host, dir, kept, FIRST), 0);

			// A newer archive sends its posts again for their likes.
			assert.equal(await sync(host, dir, kept, NEWER), 7 + 2);
			assert.deepEqual(posts(kept), NEWER_SHOWN);
			assert.deepEqual(messages(kept), ["11", "12", "13", "14", "15"]);
			assert.equal(await sync(host, dir, kept, NEWER), 0);
		});
	}

	test(`a newer archive at once, with a post that cannot be read, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(POSITION, ROWS);
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, { ...NEWER, unreadablePost: true });
			assert.deepEqual(posts(kept), NEWER_SHOWN);
			assert.deepEqual(messages(kept), ["11", "12", "13", "14", "15"]);
		}
		await sync(host, dir, kept, NEWER);
		assert.equal(await sync(host, dir, kept, NEWER), 0);
	});

	test(`archives that do not say when they were made, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(POSITION, ROWS);
		await sync(host, dir, kept, { ...FIRST, madeAt: null });
		for (const sent of [2 + 2, 0]) {
			assert.equal(
				await sync(host, dir, kept, { ...NEWER, madeAt: null }),
				sent,
			);
			// Which likes are the later ones is not known, so the stored ones stay.
			assert.deepEqual(posts(kept), [["1", 1, "one"], ...NEWER_SHOWN.slice(1)]);
			assert.deepEqual(messages(kept), ["11", "12", "13", "14", "15"]);
		}
	});

	test(`a start date, later taken away, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(POSITION, {
			tweets: ROWS.tweets.slice(1),
			direct_messages: ROWS.direct_messages.slice(1),
		});
		const start = "2026-01-08T00:00:00.000Z";
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, NEWER, start);
			assert.deepEqual(
				posts(kept).map(([id]) => id),
				["2", "3", "4", "7"],
			);
			assert.deepEqual(messages(kept), ["12", "15"]);
		}
		await sync(host, dir, kept, NEWER);
		assert.deepEqual(posts(kept), NEWER_SHOWN);
		assert.deepEqual(messages(kept), ["11", "12", "13", "14", "15"]);
		assert.equal(await sync(host, dir, kept, NEWER), 0);
	});

	test(`an older archive first, and then the later one again, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(POSITION, ROWS);
		const older: Archive = {
			...FIRST,
			posts: [
				{ id: "1", day: 5, likes: 0, text: "one" },
				{ id: "8", day: 3, likes: 8, text: "deleted since" },
			],
			messages: FIRST.messages.slice(0, 1),
			madeAt: "2026-01-20T00:00:00.000Z",
		};
		await sync(host, dir, kept, older);
		// No row goes. The saved position has no archive date, so the likes of
		// the first archive read are taken, here the older ones.
		assert.deepEqual(
			posts(kept).map(([id, likes]) => [id, likes]),
			[
				["1", 0],
				["2", 2],
				["3", 3],
				["4", 4],
				["5", 5],
				["8", 8],
			],
		);
		assert.deepEqual(messages(kept), ["11", "12", "13"]);
		// The later archive sets them right, and the older one stays without effect.
		for (const archive of [FIRST, older]) {
			await sync(host, dir, kept, archive);
			assert.deepEqual(posts(kept), [
				...FIRST_SHOWN,
				["8", 8, "deleted since"],
			]);
		}
	});
}
