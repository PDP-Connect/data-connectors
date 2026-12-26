// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person updates the connector. The first sync after it starts from what the
 * version before saved: meta 0.4.59, commit 1a98f14c. All data is made up.
 *
 * What 0.4.59 saves: `cursor: {}` for a list it proved complete
 * (connectors/meta/index.ts, emitInventoryResult), and nothing for any other
 * list, nor for the profile. It never reads a saved position. Its record keys
 * are the same as now.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Frame, Page } from "playwright";
import {
	type BrowserCollectContext,
	type CollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	collectAllStreams,
	collectPostInventory,
	emitInventoryResult,
	META_RECORD_KEY_FIELDS,
	reportCollectionFailure,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { InstagramTimelineEdge } from "./types.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

type Rows = Map<string, RecordData>;
interface AppData {
	positions: Record<string, unknown>;
	rows: Record<string, Rows>;
}

const keyOf = (key: unknown): string =>
	typeof key === "string" ? key : JSON.stringify(key);

/** One sync with the present code, and what the host keeps of it. */
async function sync(
	host: Host,
	app: AppData,
	streams: SyncPlan["streams"],
	collect: (ctx: CollectContext) => Promise<void>,
) {
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams,
			validateRecord,
			recordKeyFields: META_RECORD_KEY_FIELDS,
			timeRangeFieldFor: consentTimeFieldResolver("meta"),
			collect,
		},
		{ positions: app.positions, gaps: new Map<string, DetailGapStartEntry>() },
	);
	const decision = host.decide(run);
	const sent: Record<string, number> = {};
	for (const stream of decision.rows ? decision.replaced : [])
		app.rows[stream]?.clear();
	for (const message of run.messages) {
		if (message.type === "RECORD" && decision.rows) {
			assert.notEqual(message.op, "delete", "this connector deletes nothing");
			sent[message.stream] = (sent[message.stream] ?? 0) + 1;
			app.rows[message.stream]?.set(keyOf(message.key), message.data);
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream))
			app.positions[message.stream] = message.cursor;
	}
	return { complete: decision.complete, error: run.error, sent };
}

// ─── Posts and their likes ──────────────────────────────────────────────

interface Post {
	id: string;
	caption: string;
	hour: number;
}

const timeOf = (post: Post): number => Date.UTC(2026, 0, 1, post.hour) / 1000;
const isoOf = (post: Post): string =>
	new Date(timeOf(post) * 1000).toISOString();

const edgeOf = (post: Post): InstagramTimelineEdge => ({
	node: {
		id: post.id,
		caption: { text: post.caption },
		comment_count: 4,
		facepile_top_likers: [
			{ id: `liker-of-${post.id}`, username: "made.up.liker" },
		],
		like_count: 1,
		location: { name: "Made-up Square" },
		media_type: 2,
		taken_at: timeOf(post),
	},
});

/** The `posts` record of 0.4.59 (parsers.ts, postRecord): every video was
 *  called an image, and comments and place were always null. */
const oldPost = (post: Post): RecordData => ({
	id: post.id,
	caption: post.caption,
	media_type: "IMAGE",
	media_url: null,
	like_count: 1,
	comment_count: null,
	location_name: null,
	taken_at: isoOf(post),
});

const likeOf = (post: Post): RecordData => ({
	liker_ordinal: "0",
	post_id: post.id,
	profile_pic_url: "",
	pk: `liker-of-${post.id}`,
	id: `liker-of-${post.id}`,
	user_id: `liker-of-${post.id}`,
	username: "made.up.liker",
});
const likeKey = (post: Post): string => JSON.stringify([post.id, "0"]);

/** One post a page, newest first, as deep as the connector asks to read. */
const readPosts =
	(source: readonly Post[]) =>
	(ctx: CollectContext): Promise<void> =>
		collectPostInventory(
			ctx as BrowserCollectContext,
			async (pagesReadBefore) => {
				const all = [...source].sort((a, b) => b.hour - a.hour);
				const read = all.slice(0, pagesReadBefore + 100);
				const stopped = read.length < all.length;
				return {
					edges: read.map(edgeOf),
					sourceEdgeCount: read.length,
					sourceEnd: !stopped,
					truncated: stopped,
					ownerBound: true,
					stoppedAfterPages: stopped ? read.length : null,
					pagesRead: read.length,
				};
			},
			source.length,
			async (own, stream, read, outcome, why, failed, evidence, position) => {
				if (failed) await reportCollectionFailure(own, stream, "not read");
				else
					await emitInventoryResult(
						own,
						stream,
						read,
						outcome,
						why,
						evidence,
						position,
					);
			},
		);

const post = (n: number): Post => ({
	id: String(n),
	caption: `made-up post ${n}`,
	hour: n,
});

interface PostsCase {
	name: string;
	count: number;
	/** How many of the newest posts 0.4.59 had read and stored. */
	stored: number;
	positions: Record<string, unknown>;
	since?: string;
}

const POSTS_CASES: PostsCase[] = [
	{
		name: "both lists proven complete",
		count: 6,
		stored: 6,
		positions: { posts: {}, post_likes: {} },
	},
	{
		// The likes of one post were not a full sample: counts, but no position.
		name: "posts proven complete, likes not",
		count: 6,
		stored: 6,
		positions: { posts: {} },
	},
	{
		// 0.4.59 stopped after 100 pages, said so, and saved no position.
		name: "stopped at the page limit",
		count: 230,
		stored: 100,
		positions: {},
	},
	{
		name: "a start date, kept after the update",
		count: 6,
		stored: 3,
		positions: { posts: {}, post_likes: {} },
		since: isoOf(post(4)),
	},
	{
		name: "a start date, taken away with the update",
		count: 6,
		stored: 3,
		positions: { posts: {}, post_likes: {} },
	},
];

for (const host of HOSTS)
	for (const { name, count, stored, positions, since } of POSTS_CASES)
		test(`posts after an update, ${name}, ${host.name}`, async () => {
			const source = Array.from({ length: count }, (_, i) => post(i + 1));
			const newestFirst = [...source].reverse();
			const app: AppData = {
				positions: structuredClone(positions),
				rows: {
					posts: new Map(
						newestFirst.slice(0, stored).map((p) => [p.id, oldPost(p)]),
					),
					// The start date is of posts only, so the likes of every post came.
					post_likes: new Map(
						newestFirst
							.slice(0, Math.min(count, 100))
							.map((p) => [likeKey(p), likeOf(p)]),
					),
				},
			};
			const streams = [
				{
					name: "posts",
					...(since ? { time_range: { since } } : {}),
				},
				"post_likes",
			];
			const once = () => sync(host, app, streams, readPosts(source));

			// Since the last sync: one new post, one new caption, one post removed.
			const removed = newestFirst[2] as Post;
			source.splice(source.indexOf(removed), 1);
			source.push(post(count + 1));
			(newestFirst[1] as Post).caption = "changed before the update";
			const first = await once();
			assert.equal(first.error, undefined);

			source.push(post(count + 2));
			(newestFirst[0] as Post).caption = "changed after the update";
			assert.equal((await once()).error, undefined);
			const third = await once();
			assert.equal(third.error, undefined);
			const last = await once();
			assert.equal(last.error, undefined);

			// The desktop app keeps no position beside a notice, so there a list
			// above the page limit ends where it ended before the update.
			const reach =
				host.name === "desktop" ? Math.min(100, source.length) : source.length;
			const read = [...source].sort((a, b) => b.hour - a.hour).slice(0, reach);
			const wanted = read.filter((p) => !since || isoOf(p) >= since);
			for (const p of wanted)
				assert.deepEqual(
					app.rows.posts?.get(p.id),
					{
						...oldPost(p),
						media_type: "VIDEO",
						comment_count: 4,
						location_name: "Made-up Square",
					},
					`post ${p.id}`,
				);
			for (const p of read)
				assert.deepEqual(app.rows.post_likes?.get(likeKey(p)), likeOf(p));
			// Nothing that 0.4.59 stored and the source still has went away.
			for (const p of newestFirst.slice(0, stored))
				if (p !== removed) assert.ok(app.rows.posts?.has(p.id), `post ${p.id}`);
			// No second copy under another key: at most the removed post is left.
			const known = new Set([...source, removed].map((p) => p.id));
			for (const id of app.rows.posts?.keys() ?? []) assert.ok(known.has(id));
			assert.equal(
				app.rows.post_likes?.size,
				new Set([...read, ...newestFirst.slice(0, Math.min(count, 100))]).size,
			);
			if (reach === source.length)
				assert.ok(last.complete.includes("posts"), "the list comes to an end");
		});

// ─── Following and profile, through the whole collector ─────────────────

interface Account {
	id: string;
	name: string;
}

const PROFILE = {
	id: "own-1",
	username: "made.up.owner",
	is_private: false,
	is_verified: false,
};

/** A page that answers the three reads the two lists need. Two accounts a page. */
function fakePage(following: readonly Account[]): Page {
	const url = `https://www.instagram.com/${PROFILE.username}/`;
	const listeners = new Set<(response: unknown) => void>();
	const frame = { url: () => url } as Frame;
	const page: Partial<Page> = {
		url: () => url,
		mainFrame: () => frame,
		on: ((event: string, listener: (value: unknown) => void) => {
			if (event === "response") listeners.add(listener);
			return page as Page;
		}) as Page["on"],
		off: ((event: string, listener: (value: unknown) => void) => {
			if (event === "response") listeners.delete(listener);
			return page as Page;
		}) as Page["off"],
		goto: () => {
			for (const listener of listeners)
				listener({
					status: () => 200,
					url: () => "https://www.instagram.com/graphql/query/",
					request: () => ({
						headers: () => ({}),
						method: () => "POST",
						postData: () => "fb_api_req_friendly_name=ProfilePageQuery",
					}),
					json: async () => ({
						data: {
							user: {
								...PROFILE,
								follower_count: 3,
								following_count: following.length,
								media_count: 0,
							},
						},
					}),
				});
			return Promise.resolve(null);
		},
		waitForFunction: () => Promise.reject(new Error("not on this page")),
		waitForResponse: () => Promise.reject(new Error("not on this page")),
		evaluate: ((fn: unknown, arg?: unknown) => {
			if (String(fn).includes("PolarisViewer"))
				return Promise.resolve({ ...PROFILE });
			const path =
				arg && typeof arg === "object" && "path" in arg
					? String(arg.path)
					: null;
			if (path === null) return Promise.resolve(false);
			const start = Number(
				new URL(path, "https://www.instagram.com").searchParams.get("max_id") ??
					0,
			);
			const more = start + 2 < following.length;
			return Promise.resolve({
				status: 200,
				json: {
					status: "ok",
					user: { id: PROFILE.id, username: PROFILE.username },
					users: following.slice(start, start + 2).map((account) => ({
						pk: account.id,
						username: `made.up.${account.id}`,
						full_name: account.name,
					})),
					has_more: more,
					next_max_id: more ? String(start + 2) : null,
				},
			});
		}) as Page["evaluate"],
	};
	return page as Page;
}

/** The `following` record: the same in 0.4.59 (parsers.ts, followingRecord). */
const accountRow = ({ id, name }: Account): RecordData => ({
	id,
	username: `made.up.${id}`,
	full_name: name,
	is_private: null,
	is_verified: null,
	profile_pic_url: null,
});

const account = (n: number): Account => ({ id: `f${n}`, name: `Made up ${n}` });

for (const host of HOSTS)
	for (const { name, count, stored, positions } of [
		{
			name: "proven complete",
			count: 5,
			stored: 5,
			positions: { following: {} },
		},
		{
			// Read to the end without an exact total: counts, but no position.
			name: "never proven complete",
			count: 5,
			stored: 5,
			positions: {},
		},
		{
			// 0.4.59 stopped after its 200 pages and saved no position.
			name: "stopped at the page limit",
			count: 440,
			stored: 400,
			positions: {},
		},
	])
		test(`following and profile after an update, ${name}, ${host.name}`, async () => {
			const source = Array.from({ length: count }, (_, i) => account(i + 1));
			const app: AppData = {
				positions: structuredClone(positions),
				rows: {
					following: new Map(
						source.slice(0, stored).map((a) => [a.id, accountRow(a)]),
					),
					profile: new Map([
						[
							PROFILE.id,
							{
								...PROFILE,
								full_name: null,
								bio: null,
								profile_pic_url: null,
								external_url: null,
								follower_count: 3,
								following_count: count,
								post_count: 0,
								is_business: null,
							},
						],
					]),
				},
			};
			const now = async (): Promise<void> => undefined;
			const once = () =>
				sync(host, app, ["profile", "following"], (ctx) =>
					collectAllStreams(
						{
							...ctx,
							capture: null,
							page: fakePage(source),
						} as BrowserCollectContext,
						now,
						{ sleep: now },
						{ now: () => 0, sleep: now },
						{ sleep: now },
					),
				);

			const [removed] = source.splice(2, 1) as [Account];
			source.unshift(account(count + 1));
			(source[1] as Account).name = "Changed before the update";
			assert.equal((await once()).error, undefined);
			assert.equal(
				app.rows.profile?.get(PROFILE.id)?.following_count,
				source.length,
			);

			source.unshift(account(count + 2));
			(source[2] as Account).name = "Changed after the update";
			for (let i = 0; i < 3; i += 1)
				assert.equal((await once()).error, undefined);

			const reach =
				host.name === "desktop" ? Math.min(400, source.length) : source.length;
			for (const a of source.slice(0, reach))
				assert.deepEqual(app.rows.following?.get(a.id), accountRow(a), a.id);
			for (let n = 1; n <= stored; n += 1)
				assert.ok(app.rows.following?.has(`f${n}`), `f${n} is still stored`);
			const known = new Set([...source, removed].map((a) => a.id));
			for (const id of app.rows.following?.keys() ?? [])
				assert.ok(known.has(id), `${id} is one of the accounts`);
			assert.equal(app.rows.profile?.size, 1);
		});
