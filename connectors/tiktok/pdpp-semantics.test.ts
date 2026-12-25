// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Collection Profile semantics: the run's time_range and resources reach
// TikTok's lists where TikTok's own answers prove it safe, failures carry a
// portable recovery hint, collection gaps are retried only when a retry can
// help, and the manifest says what the code does.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type {
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import { assertSyncs, runOnce, runSyncs, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	collectTikTok,
	pageBeforeSince,
	type TikTokCollectContext,
	type TikTokPage,
} from "./index.ts";
import { parseItemPage } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

type Json = Record<string, unknown>;

const fixture = (name: string): Json =>
	JSON.parse(
		readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8"),
	) as Json;

const ACCOUNT = fixture("passport-account-info-v2.json");
const POSTS = fixture("post-item-list.json");
const LIKED = fixture("favorite-item-list.json");
const COLLECTIONS = fixture("collection-list.json");
const COLLECTION_ITEMS = fixture("collection-item-list.json");
const USERS = fixture("user-list.json");
const COLLECT = fixture("collect-item-list.json");
const SETTINGS = fixture("user-settings.json");

const COLLECTION_A = "7400000000000000001";
const COLLECTION_B = "7400000000000000002";
const BOTH = ["favorite_collections", "collection_items"];

interface Call {
	params: Record<string, string>;
	path: string;
}

const ok = (json: unknown) => ({
	kind: "response",
	status: 200,
	html: false,
	empty: false,
	json,
	signed: true,
	transport: "fetch",
	retryAfterSeconds: null,
});

const GET_CALL = /session\.get\(("[^"]+"), (\{.*?\}), \d+\)/s;

function standardAnswer(call: Call): unknown {
	switch (call.path) {
		case "/passport/account/info/v2/":
			return ok(ACCOUNT);
		case "/api/user/settings/":
			return ok(SETTINGS);
		case "/api/post/item_list/":
			return ok(POSTS);
		case "/api/favorite/item_list/":
			return ok(LIKED);
		case "/api/user/collect/item_list/":
			return ok(COLLECT);
		case "/api/user/list/":
			return ok(USERS);
		case "/api/user/collection_list/":
			return ok(COLLECTIONS);
		case "/api/collection/item_list/":
			return ok(COLLECTION_ITEMS);
		default:
			return { kind: "refused" };
	}
}

function fakePage(
	answer: (call: Call) => unknown,
	watch: (gotos: readonly string[]) => Json = () => ({
		client: true,
		transport: null,
		copied: { "/api/collection/item_list/": true },
	}),
): { calls: Call[]; gotos: string[]; page: TikTokPage } {
	const calls: Call[] = [];
	const gotos: string[] = [];
	const page: TikTokPage = {
		evaluate: async (script: string) => {
			const match = GET_CALL.exec(script);
			if (!match?.[1] || !match[2]) return watch(gotos);
			const call: Call = {
				path: JSON.parse(match[1]) as string,
				params: JSON.parse(match[2]) as Record<string, string>,
			};
			calls.push(call);
			return answer(call);
		},
		goto: async (url: string) => {
			gotos.push(url);
			return null;
		},
	};
	return { calls, gotos, page };
}

interface Failure {
	hint: { action: string; retryable?: boolean } | undefined;
	message: string;
	retryable: boolean;
	stream: string;
}

function harness(
	scopes: (string | StreamScope)[],
	page: TikTokPage,
	extra: Partial<TikTokCollectContext> = {},
) {
	const watch = watchConnectorRun();
	const messages: EmittedMessage[] = [];
	const records: { stream: string; data: RecordData }[] = [];
	const failures: Failure[] = [];
	const requested = new Map<string, StreamScope>(
		scopes.map((scope) =>
			typeof scope === "string"
				? [scope, { name: scope }]
				: [scope.name, scope],
		),
	);
	const ctx: TikTokCollectContext = {
		collectionMode: "incremental",
		emit: async (message: EmittedMessage) => {
			watch(message);
			messages.push(message);
		},
		emitRecord: async (stream: string, data: RecordData) => {
			const valid = validateRecord(stream, data);
			assert.equal(valid.ok, true, JSON.stringify(valid));
			records.push({ stream, data });
			const message = { type: "RECORD", stream, data } as EmittedMessage;
			watch(message);
			messages.push(message);
		},
		reportStreamFailure: async (stream, message, options) => {
			failures.push({
				stream,
				message,
				retryable: options?.retryable === true,
				hint: options?.recoveryHint,
			});
		},
		page,
		requested,
		state: {},
		...extra,
	};
	return { ctx, failures, messages, records };
}

const noDelay = { delay: async () => {}, random: () => 0 };

const asRecord = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null
		? Object.fromEntries(Object.entries(value))
		: {};

const ofType = (h: { messages: EmittedMessage[] }, type: string) =>
	h.messages.filter((m) => m.type === type).map(asRecord);

const stateOf = (h: { messages: EmittedMessage[] }, stream: string) =>
	ofType(h, "STATE").find((m) => m.stream === stream);

const BASE_VIDEO = (POSTS.itemList as Json[])[0] as Json;

/** An own video posted at `seconds` (Unix), optionally pinned. */
const video = (id: string, seconds: number, pinned?: boolean): Json => ({
	...BASE_VIDEO,
	id,
	createTime: seconds,
	...(pinned === undefined ? {} : { isPinnedItem: pinned }),
});

const SINCE = "2026-01-01T00:00:00Z";
const SINCE_S = Date.parse(SINCE) / 1000;
const DAY = 86_400;

/**
 * Three pages of own videos, newest first: page one inside the window (with
 * an old pinned video on top), page two entirely before `since`, page three
 * older still.
 */
const POST_PAGES: Record<string, Json> = {
	"0": {
		...POSTS,
		hasMore: true,
		total: 100,
		cursor: String((SINCE_S + 5 * DAY) * 1000),
		itemList: [
			video("900", SINCE_S - 400 * DAY, true),
			video("901", SINCE_S + 7 * DAY),
			video("902", SINCE_S + 5 * DAY),
		],
	},
	[String((SINCE_S + 5 * DAY) * 1000)]: {
		...POSTS,
		hasMore: true,
		total: 100,
		cursor: String((SINCE_S - 3 * DAY) * 1000),
		itemList: [
			video("903", SINCE_S - 2 * DAY),
			video("904", SINCE_S - 3 * DAY),
		],
	},
	[String((SINCE_S - 3 * DAY) * 1000)]: {
		...POSTS,
		hasMore: false,
		total: 100,
		cursor: String((SINCE_S - 9 * DAY) * 1000),
		itemList: [video("905", SINCE_S - 9 * DAY)],
	},
};

const postPages =
	(pages: Record<string, Json>) =>
	(call: Call): unknown =>
		call.path === "/api/post/item_list/"
			? ok(pages[call.params.cursor ?? ""] ?? { hasMore: false })
			: standardAnswer(call);

const postCursors = (calls: Call[]) =>
	calls
		.filter((c) => c.path === "/api/post/item_list/")
		.map((c) => c.params.cursor);

const ids = (
	h: { records: { stream: string; data: RecordData }[] },
	s: string,
) => h.records.filter((r) => r.stream === s).map((r) => String(r.data.id));

test("own videos continue a bounded unscoped inventory without changing record ids", async () => {
	const pages = Object.fromEntries(
		Object.entries(POST_PAGES).map(([key, value]) => [key, { ...value, total: 6 }]),
	);
	const first = harness(["videos"], fakePage(postPages(pages)).page);
	await collectTikTok(first.ctx, { ...noDelay, maxPages: 2 });
	assert.deepEqual(first.failures, []);
	assert.deepEqual(ids(first, "videos"), ["900", "901", "902", "903", "904"]);
	const saved = stateOf(first, "videos")?.cursor;
	const resume = asRecord(asRecord(saved).resume);
	assert.ok(resume.cursor);
	assert.deepEqual(resume.headIds, ["901", "902"]);
	assert.ok(ofType(first, "SKIP_RESULT").some((message) => message.reason === "tiktok_list_deferred"));

	const second = harness(["videos"], fakePage(postPages(pages)).page, {
		state: { videos: saved },
	});
	await collectTikTok(second.ctx, { ...noDelay, maxPages: 2 });
	assert.deepEqual(second.failures, []);
	assert.ok(ids(second, "videos").includes("905"));
	assert.equal(asRecord(stateOf(second, "videos")?.cursor).resume, undefined);

	const scoped = harness(
		[{ name: "videos", time_range: { since: SINCE } } as StreamScope],
		fakePage(postPages(pages)).page,
		{ state: { videos: saved } },
	);
	await collectTikTok(scoped.ctx, noDelay);
	assert.equal(stateOf(scoped, "videos"), undefined);
});

test("own videos: a refused new video does not move the place when only the first page is read", async () => {
	const pages = Object.fromEntries(
		Object.entries(POST_PAGES).map(([key, value]) => [key, { ...value, total: 6 }]),
	);
	const first = harness(["videos"], fakePage(postPages(pages)).page);
	await collectTikTok(first.ctx, { ...noDelay, maxPages: 2 });
	const saved = stateOf(first, "videos")?.cursor;
	const second = harness(["videos"], fakePage(postPages(pages)).page, {
		isRecordSelected: (_stream, record) => record.id !== "901",
		state: { videos: saved },
	});
	await collectTikTok(second.ctx, { ...noDelay, maxPages: 1 });
	assert.equal(stateOf(second, "videos"), undefined);
	assert.ok(second.failures.some((failure) => failure.stream === "videos"));
});

test("own videos with an unaccepted item retain the prior position", async () => {
	const pages = Object.fromEntries(
		Object.entries(POST_PAGES).map(([key, value]) => [key, { ...value, total: 6 }]),
	);
	const h = harness(["videos"], fakePage(postPages(pages)).page, {
		isRecordSelected: (_stream, record) => record.id !== "904",
	});
	await collectTikTok(h.ctx, noDelay);
	assert.ok(ids(h, "videos").includes("905"));
	assert.equal(ids(h, "videos").includes("904"), false);
	assert.equal(stateOf(h, "videos"), undefined);
	assert.ok(h.failures.some((failure) => failure.stream === "videos"));
});

// ─── time_range push-down (videos) ───────────────────────────────────────

test("time_range: videos stop after the first page TikTok proves is wholly before since", async () => {
	const { calls, page } = fakePage(postPages(POST_PAGES));
	const h = harness(
		[{ name: "videos", time_range: { since: SINCE } } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	// The third page is never asked for, and TikTok's count of the whole list
	// (100) is not held against a walk the window ended.
	assert.equal(postCursors(calls).length, 2);
	assert.deepEqual(ids(h, "videos"), ["900", "901", "902", "903", "904"]);
	assert.deepEqual(stateOf(h, "videos")?.cursor, { count: 5 });
});

test("time_range: an old pinned video on top neither stops the walk nor breaks the order", async () => {
	const pages = {
		...POST_PAGES,
		// Page one holds only the pinned video and in-window videos: the walk
		// goes on even though the pinned video is older than since.
		"0": {
			...(POST_PAGES["0"] as Json),
			itemList: [
				video("900", SINCE_S - 400 * DAY, true),
				video("901", SINCE_S + 7 * DAY),
			],
		},
	};
	const { calls, page } = fakePage(postPages(pages));
	const h = harness(
		[{ name: "videos", time_range: { since: SINCE } } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.equal(postCursors(calls).length, 2);
});

test("time_range: an unmarked old video on top breaks the newest-first proof, so the whole list is read", async () => {
	const pages = {
		...POST_PAGES,
		"0": {
			...(POST_PAGES["0"] as Json),
			itemList: [
				video("900", SINCE_S - 400 * DAY),
				video("901", SINCE_S + 7 * DAY),
				video("902", SINCE_S + 5 * DAY),
			],
		},
	};
	const { calls, page } = fakePage(postPages(pages));
	const h = harness(
		[{ name: "videos", time_range: { since: SINCE } } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.equal(postCursors(calls).length, 3);
});

test("time_range: a cursor that is not a posting time proves nothing, so the walk goes on", async () => {
	const second = String((SINCE_S + 5 * DAY) * 1000);
	const pages = {
		...POST_PAGES,
		[second]: { ...(POST_PAGES[second] as Json), cursor: "30" },
		"30": POST_PAGES[String((SINCE_S - 3 * DAY) * 1000)] as Json,
	};
	const { calls, page } = fakePage(postPages(pages));
	const h = harness(
		[{ name: "videos", time_range: { since: SINCE } } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.equal(postCursors(calls).length, 3);
});

test("time_range: until alone is not pushed down; the whole list is read", async () => {
	const { calls, page } = fakePage(postPages(POST_PAGES));
	const h = harness(
		[{ name: "videos", time_range: { until: SINCE } } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.equal(postCursors(calls).length, 3);
	// Without the early stop, TikTok's count (100) above the 6 read still
	// fails the stream, as before.
	assert.match(h.failures[0]?.message ?? "", /^tiktok_list_incomplete/);
});

test("time_range: narrow then wide: STATE holds no list position, so a wider later run delivers every video the narrow run left out", async () => {
	const WIDE = "2025-12-01T00:00:00Z";
	/** The records the runtime keeps under `since` (selectRecord's rule). */
	const kept = (h: ReturnType<typeof harness>, since: string) =>
		h.records
			.filter(
				(r) =>
					r.stream === "videos" &&
					!isOutsideTimeRange({ since }, r.data.created_at),
			)
			.map((r) => String(r.data.id));
	const narrow = fakePage(postPages(POST_PAGES));
	const first = harness(
		[{ name: "videos", time_range: { since: SINCE } } as StreamScope],
		narrow.page,
	);
	await collectTikTok(first.ctx, noDelay);
	assert.deepEqual(kept(first, SINCE), ["901", "902"]);
	// The STATE the narrow run leaves is a count only: no cursor, newest time
	// or "already read" set a later run could skip from.
	const state: Record<string, unknown> = {};
	for (const message of ofType(first, "STATE"))
		state[String(message.stream)] = message.cursor;
	assert.deepEqual(state, { videos: { count: 5 } });
	const wide = fakePage(postPages(POST_PAGES));
	const second = harness(
		[{ name: "videos", time_range: { since: WIDE } } as StreamScope],
		wide.page,
		{ state, collectionMode: "incremental" },
	);
	await collectTikTok(second.ctx, noDelay);
	// Every video posted since WIDE is delivered by the wider run, including
	// 903-905, which the narrow run read but the runtime dropped (903, 904)
	// or never read (905).
	assert.deepEqual(kept(second, WIDE), ["901", "902", "903", "904", "905"]);
});

test("time_range: pageBeforeSince needs every unpinned video and the cursor before since", () => {
	const page = (json: Json) => {
		const parsed = parseItemPage(json);
		assert.ok(parsed);
		return parsed;
	};
	const second = POST_PAGES[String((SINCE_S + 5 * DAY) * 1000)] as Json;
	assert.equal(pageBeforeSince(page(second), SINCE), true);
	assert.equal(pageBeforeSince(page(POST_PAGES["0"] as Json), SINCE), false);
	// A cursor later than the page's oldest video is not a posting-time cursor.
	assert.equal(
		pageBeforeSince(
			page({ ...second, cursor: String((SINCE_S + 30 * DAY) * 1000) }),
			SINCE,
		),
		false,
	);
	// A page of pinned videos only proves nothing.
	assert.equal(
		pageBeforeSince(
			page({ ...second, itemList: [video("1", SINCE_S - DAY, true)] }),
			SINCE,
		),
		false,
	);
	// A video whose time cannot be read proves nothing and does not throw.
	assert.equal(
		pageBeforeSince(
			page({ ...second, itemList: [video("1", 1e15, false)] }),
			SINCE,
		),
		false,
	);
});

// ─── resources push-down ─────────────────────────────────────────────────

test("resources: a videos walk ends once every requested video was read", async () => {
	const { calls, page } = fakePage(postPages(POST_PAGES));
	const h = harness(
		[{ name: "videos", resources: ["901"] } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.equal(postCursors(calls).length, 1);
});

test("resources: a requested video not in the list is looked for to the end", async () => {
	const { calls, page } = fakePage(postPages(POST_PAGES));
	const h = harness(
		[{ name: "videos", resources: ["901", "999"] } as StreamScope],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.equal(postCursors(calls).length, 3);
});

test("resources: likes and followers end once the requested ids were read", async () => {
	const liked = LIKED.itemList as Json[];
	const likedId = String(liked[0]?.id);
	const likedPages = (call: Call): unknown => {
		if (call.path === "/api/favorite/item_list/")
			return ok({ ...LIKED, hasMore: true, cursor: `c${calls.length}` });
		if (call.path === "/api/user/list/")
			return ok({ ...USERS, hasMore: true, minCursor: calls.length });
		return standardAnswer(call);
	};
	const { calls, page } = fakePage(likedPages);
	const userId = String(
		asRecord(asRecord((USERS.userList as Json[])[0]).user).id,
	);
	const h = harness(
		[
			{ name: "likes", resources: [likedId] } as StreamScope,
			{ name: "followers", resources: [userId] } as StreamScope,
		],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.equal(
		calls.filter((c) => c.path === "/api/favorite/item_list/").length,
		1,
	);
	assert.equal(calls.filter((c) => c.path === "/api/user/list/").length, 1);
});

test("resources: collection_items reads only the collections its resources name", async () => {
	const { calls, page } = fakePage(standardAnswer);
	const h = harness(
		[
			"favorite_collections",
			{
				name: "collection_items",
				resources: [`${COLLECTION_B}:300001`],
			} as StreamScope,
		],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_B],
	);
	const [coverage] = ofType(h, "DETAIL_COVERAGE");
	assert.deepEqual(coverage?.required_keys, [COLLECTION_B]);
	assert.deepEqual(coverage?.hydrated_keys, [COLLECTION_B]);
});

// ─── likes / favorites count above listed ────────────────────────────────

test("count above listed: likes read to hasMore:false twice with the same ids complete below TikTok's count", async () => {
	const { calls, page } = fakePage((call) =>
		call.path === "/api/favorite/item_list/"
			? ok({ ...LIKED, total: 5 })
			: standardAnswer(call),
	);
	const h = harness(["likes"], page);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.equal(
		calls.filter((c) => c.path === "/api/favorite/item_list/").length,
		2,
	);
	assert.equal(ids(h, "likes").length, 3, "each video emitted once");
	assert.deepEqual(stateOf(h, "likes")?.cursor, { count: 3 });
});

test("count above listed: favorites that read differently every time still fail", async () => {
	const base = (COLLECT.itemList as Json[] | undefined) ?? [];
	const one = (LIKED.itemList as Json[])[0] as Json;
	let reads = 0;
	const { page } = fakePage((call) => {
		if (call.path !== "/api/user/collect/item_list/")
			return standardAnswer(call);
		reads += 1;
		return ok({
			...COLLECT,
			total: 9,
			itemList: [...base, { ...one, id: String(500000 + reads) }],
		});
	});
	const h = harness(["favorites"], page);
	await collectTikTok(h.ctx, noDelay);
	assert.equal(h.failures.length, 1);
	assert.match(h.failures[0]?.message ?? "", /^tiktok_list_incomplete/);
	assert.equal(stateOf(h, "favorites"), undefined);
});

// ─── recovery hints ──────────────────────────────────────────────────────

test("recovery hints: each failure carries the portable action that fits it", async () => {
	const unreadable = fakePage((call) =>
		call.path === "/api/post/item_list/"
			? ok({ unexpected: true })
			: standardAnswer(call),
	);
	const h1 = harness(["videos", "collection_items"], unreadable.page);
	await collectTikTok(h1.ctx, noDelay);
	assert.deepEqual(
		h1.failures.map((f) => [f.stream, f.hint, f.retryable]),
		[
			[
				"videos",
				{ action: "retry_on_connector_upgrade", retryable: false },
				false,
			],
			[
				"collection_items",
				{ action: "manual_action_required", retryable: false },
				false,
			],
		],
	);
	const limited = fakePage((call) =>
		call.path === "/api/post/item_list/"
			? { ...ok({}), status: 429 }
			: standardAnswer(call),
	);
	const h2 = harness(["videos"], limited.page);
	await collectTikTok(h2.ctx, noDelay);
	assert.deepEqual(h2.failures[0]?.hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	const challenged = fakePage((call) =>
		call.path === "/api/post/item_list/"
			? { ...ok(null), status: 403, html: true }
			: standardAnswer(call),
	);
	const h3 = harness(["videos"], challenged.page);
	await collectTikTok(h3.ctx, noDelay);
	assert.deepEqual(h3.failures[0]?.hint, {
		action: "manual_action_required",
		retryable: false,
	});
});

test("recovery hints: without reportStreamFailure the SKIP_RESULT uses the portable reason", async () => {
	const { page } = fakePage((call) =>
		call.path === "/api/post/item_list/"
			? ok({ unexpected: true })
			: standardAnswer(call),
	);
	const h = harness(["videos"], page, { reportStreamFailure: undefined });
	await collectTikTok(h.ctx, noDelay);
	const [skip] = ofType(h, "SKIP_RESULT");
	assert.equal(skip?.reason, "stream_collection_failed");
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_on_connector_upgrade",
		retryable: false,
	});
});

// ─── collections ─────────────────────────────────────────────────────────

test("collections: a first collection without an owner name reads with the value another collection's page gave", async () => {
	const list = COLLECTIONS.collectionList as Json[];
	const { calls, gotos, page } = fakePage(
		(call) =>
			call.path === "/api/user/collection_list/"
				? ok({
						...COLLECTIONS,
						collectionList: [{ ...list[0], userName: undefined }, list[1]],
					})
				: standardAnswer(call),
		(opened) => ({
			client: true,
			transport: null,
			copied: { "/api/collection/item_list/": opened.length > 0 },
		}),
	);
	const h = harness(BOTH, page);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.deepEqual(gotos, [
		`https://www.tiktok.com/@synthetic_owner/collection/Synthetic%20travel-${COLLECTION_B}`,
	]);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_A, COLLECTION_B],
	);
});

test("collections: a bounded collection resumes independently until two passes agree", async () => {
	const list = COLLECTIONS.collectionList as Json[];
	const sample = (COLLECTION_ITEMS.itemList as Json[])[0]!;
	const childPages: Record<string, Json> = {
		"0": { ...COLLECTION_ITEMS, total: 3, hasMore: true, cursor: 1, itemList: [{ ...sample, id: "310001" }] },
		"1": { ...COLLECTION_ITEMS, total: 3, hasMore: true, cursor: 2, itemList: [{ ...sample, id: "310002" }] },
		"2": { ...COLLECTION_ITEMS, total: 3, hasMore: false, itemList: [{ ...sample, id: "310003" }] },
	};
	let state: Record<string, unknown> = {};
	const saved = new Set<string>();
	const expectedCursors = [["0", "1"], ["0", "2"], ["0", "1"], ["0", "2"]];
	for (const [run, expected] of expectedCursors.entries()) {
		const { calls, page } = fakePage((call) => {
			if (call.path === "/api/user/collection_list/")
				return ok({ ...COLLECTIONS, collectionList: [{ ...list[0], total: "3" }, list[1]] });
			if (call.path === "/api/collection/item_list/" && call.params.collectionId === COLLECTION_A)
				return ok(childPages[call.params.cursor!]);
			return standardAnswer(call);
		});
		const h = harness(BOTH, page, { state });
		await collectTikTok(h.ctx, { ...noDelay, maxPages: 2 });
		assert.deepEqual(h.failures, []);
		assert.deepEqual(calls.filter((call) => call.path === "/api/collection/item_list/" && call.params.collectionId === COLLECTION_A).map((call) => call.params.cursor), expected);
		assert.equal(calls.filter((call) => call.path === "/api/collection/item_list/" && call.params.collectionId === COLLECTION_B).length, 1);
		for (const id of ids(h, "collection_items")) saved.add(id);
		const cursor = stateOf(h, "collection_items")?.cursor;
		assert.ok(cursor, "the safely emitted slice has a checkpoint");
		const coverage = ofType(h, "DETAIL_COVERAGE")[0];
		if (run < expectedCursors.length - 1) {
			assert.ok(asRecord(cursor).resume, "the ongoing proof and completed sibling survive");
			assert.ok(!((coverage?.hydrated_keys as string[]).includes(COLLECTION_A)));
			assert.ok(ofType(h, "SKIP_RESULT").some((m) => m.reason === "tiktok_list_deferred"));
		} else {
			assert.equal(asRecord(cursor).resume, undefined);
			assert.ok((coverage?.hydrated_keys as string[]).includes(COLLECTION_A));
		}
		state = { collection_items: cursor };
	}
	for (const id of ["310001", "310002", "310003"]) assert.ok(saved.has(`${COLLECTION_A}:${id}`));
});

test("collections: an upstream error in one collection does not stop a healthy sibling", async () => {
	const { page } = fakePage((call) =>
		call.path === "/api/collection/item_list/" && call.params.collectionId === COLLECTION_A
			? { ...ok({}), status: 503 }
			: standardAnswer(call),
	);
	const h = harness(BOTH, page);
	await collectTikTok(h.ctx, noDelay);
	assert.ok(ids(h, "collection_items").some((id) => id.startsWith(COLLECTION_B + ":")));
	assert.ok(stateOf(h, "collection_items"));
	assert.deepEqual(h.failures, []);
	assert.ok(ofType(h, "DETAIL_GAP").some((gap) => gap.record_key === COLLECTION_A));
});

test("collections: a record the runtime would withhold cannot advance the position", async () => {
	const { page } = fakePage(standardAnswer);
	const h = harness(BOTH, page, { isRecordSelected: () => false });
	await collectTikTok(h.ctx, noDelay);
	assert.equal(stateOf(h, "collection_items"), undefined);
	assert.equal(ids(h, "collection_items").length, 0);
	assert.equal(h.failures[0]?.stream, "collection_items");
});

test("collections: an unreadable collection fails the stream instead of leaving a gap retried forever", async () => {
	const { page } = fakePage((call) =>
		call.path === "/api/collection/item_list/" &&
		call.params.collectionId === COLLECTION_B
			? ok({ unexpected: true })
			: standardAnswer(call),
	);
	const h = harness(BOTH, page);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(ofType(h, "DETAIL_GAP"), []);
	assert.deepEqual(
		h.failures.map((f) => [f.stream, f.hint?.action]),
		[["collection_items", "retry_on_connector_upgrade"]],
	);
	const [coverage] = ofType(h, "DETAIL_COVERAGE");
	assert.deepEqual(coverage?.required_keys, [COLLECTION_A, COLLECTION_B]);
	assert.deepEqual(coverage?.hydrated_keys, [COLLECTION_A]);
	assert.equal(coverage?.gap_keys, undefined);
	assert.equal(stateOf(h, "collection_items"), undefined);
	assert.ok(stateOf(h, "favorite_collections"));
});

const pendingGap = (gapId: string, collectionId: string) => ({
	gap_id: gapId,
	status: "pending" as const,
	stream: "collection_items",
	parent_stream: "favorite_collections",
	record_key: collectionId,
	detail_locator: { kind: "tiktok.collection", collection_id: collectionId },
});

test("collections: gap-only recovery and a short inventory keep an older unfinished sibling's position", async () => {
	const list = COLLECTIONS.collectionList as Json[];
	const sample = (COLLECTION_ITEMS.itemList as Json[])[0]!;
	const firstPage = fakePage((call) => {
		if (call.path === "/api/user/collection_list/")
			return ok({ ...COLLECTIONS, collectionList: [{ ...list[0], total: "3" }, list[1]] });
		if (call.path === "/api/collection/item_list/" && call.params.collectionId === COLLECTION_A) {
			const index = Number(call.params.cursor);
			return ok({ ...COLLECTION_ITEMS, total: 3, hasMore: index < 2, cursor: index + 1,
				itemList: [{ ...sample, id: String(310001 + index) }] });
		}
		return standardAnswer(call);
	});
	const first = harness(BOTH, firstPage.page);
	await collectTikTok(first.ctx, { ...noDelay, maxPages: 2 });
	const previous = stateOf(first, "collection_items")?.cursor;
	assert.ok(previous);
	const old = asRecord(asRecord(asRecord(previous).resume).collections)[COLLECTION_A];
	assert.ok(old && asRecord(old).complete === false);

	const recovered = fakePage(standardAnswer);
	const repair = harness(BOTH, recovered.page, {
		state: { collection_items: previous },
		recoveryOnly: true,
		detailGaps: [pendingGap("owed-b", COLLECTION_B)],
	});
	await collectTikTok(repair.ctx, noDelay);
	assert.deepEqual(repair.failures, []);
	assert.deepEqual(stateOf(repair, "collection_items")?.cursor, previous);
	assert.ok(ofType(repair, "DETAIL_GAP_RECOVERED").some((m) => m.gap_id === "owed-b"));
	assert.ok(!recovered.calls.some((c) =>
		c.path === "/api/collection/item_list/" && c.params.collectionId === COLLECTION_A));

	// A short but otherwise confirmed inventory lists only B; A's
	// outstanding page cannot be treated as deleted or quietly forgotten.
	const short = fakePage((call) =>
		call.path === "/api/user/collection_list/"
			? ok({ ...COLLECTIONS, total: 2, collectionList: [list[1]] })
			: standardAnswer(call),
	);
	const next = harness(BOTH, short.page, { state: { collection_items: previous } });
	await collectTikTok(next.ctx, noDelay);
	assert.deepEqual(next.failures, []);
	const nextCursor = asRecord(stateOf(next, "collection_items")?.cursor);
	assert.deepEqual(asRecord(asRecord(nextCursor.resume).collections)[COLLECTION_A], old);
	const skip = ofType(next, "SKIP_RESULT").find((m) => m.stream === "collection_items");
	assert.ok(skip);
	assert.equal(skip.continuation, undefined, "no planned-progress proof for an unvisited collection");
});

test("collections: a later gap cannot be closed by reusing an earlier complete collection", async () => {
	const list = COLLECTIONS.collectionList as Json[];
	const sample = (COLLECTION_ITEMS.itemList as Json[])[0]!;
	const answer = (call: Call) => {
		if (call.path === "/api/user/collection_list/")
			return ok({ ...COLLECTIONS, collectionList: [{ ...list[0], total: "3" }, { ...list[1], total: "2" }] });
		if (call.path === "/api/collection/item_list/") {
			const size = call.params.collectionId === COLLECTION_A ? 3 : 2;
			const index = Number(call.params.cursor);
			return ok({ ...COLLECTION_ITEMS, total: size, hasMore: index + 1 < size, cursor: index + 1,
				itemList: [{ ...sample, id: String(320000 + index) }] });
		}
		return standardAnswer(call);
	};
	const first = harness(BOTH, fakePage(answer).page);
	await collectTikTok(first.ctx, { ...noDelay, maxPages: 2 });
	const cursor = stateOf(first, "collection_items")?.cursor;
	assert.ok(asRecord(cursor).resume);
	let asked = 0;
	const next = fakePage(answer);
	const second = harness(BOTH, next.page, {
		state: { collection_items: cursor },
		requestDetailGapPage: async () => asked++ === 0 ? [pendingGap("late", COLLECTION_B)] : [],
	});
	await collectTikTok(second.ctx, { ...noDelay, maxPages: 2 });
	assert.equal(next.calls.filter((call) => call.path === "/api/collection/item_list/" && call.params.collectionId === COLLECTION_B).length, 1);
	assert.ok(!ofType(second, "DETAIL_GAP_RECOVERED").some((message) => message.gap_id === "late"));
	const coverage = ofType(second, "DETAIL_COVERAGE")[0];
	assert.ok(!(coverage?.hydrated_keys as string[]).includes(COLLECTION_B));
	assert.ok((coverage?.gap_keys as string[]).includes(COLLECTION_B));
});

test("gap pages: an ordinary run settles gaps the runtime pages in after START", async () => {
	const { page } = fakePage(standardAnswer);
	const pages = [[pendingGap("g2", COLLECTION_B)], []];
	let asked = 0;
	const h = harness(BOTH, page, {
		detailGaps: [pendingGap("g1", COLLECTION_A)],
		requestDetailGapPage: async () => pages[asked++] ?? [],
	});
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.deepEqual(
		ofType(h, "DETAIL_GAP_RECOVERED").map((m) => m.gap_id),
		["g1", "g2"],
	);
	const coverage = h.messages.findIndex((m) => m.type === "DETAIL_COVERAGE");
	const lastRecovered = h.messages.findLastIndex(
		(m) => m.type === "DETAIL_GAP_RECOVERED",
	);
	assert.ok(lastRecovered < coverage);
});

test("gap pages: a recovery run reads the collections a later page names, parent first", async () => {
	const { calls, page } = fakePage(standardAnswer);
	const pages = [[pendingGap("g2", COLLECTION_B)], []];
	let asked = 0;
	const h = harness(BOTH, page, {
		recoveryOnly: true,
		detailGaps: [pendingGap("g1", COLLECTION_A)],
		requestDetailGapPage: async () => pages[asked++] ?? [],
	});
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_A, COLLECTION_B],
	);
	assert.deepEqual(
		h.records.map((r) => [r.stream, r.data.id]),
		[
			["favorite_collections", COLLECTION_A],
			["collection_items", `${COLLECTION_A}:300001`],
			["collection_items", `${COLLECTION_A}:300002`],
			["favorite_collections", COLLECTION_B],
			["collection_items", `${COLLECTION_B}:300001`],
			["collection_items", `${COLLECTION_B}:300002`],
		],
	);
	const [coverage] = ofType(h, "DETAIL_COVERAGE");
	assert.deepEqual(coverage?.required_keys, [COLLECTION_A, COLLECTION_B]);
	assert.deepEqual(
		ofType(h, "DETAIL_GAP_RECOVERED").map((m) => m.gap_id),
		["g1", "g2"],
	);
});

test("gap pages: a recovery run with no gap in START asks the runtime for one page", async () => {
	const { calls, page } = fakePage(standardAnswer);
	const pages = [[pendingGap("g2", COLLECTION_B)], []];
	let asked = 0;
	const h = harness(BOTH, page, {
		recoveryOnly: true,
		detailGaps: [],
		requestDetailGapPage: async () => pages[asked++] ?? [],
	});
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_B],
	);
});

// ─── manifest ────────────────────────────────────────────────────────────

test("manifest: likes and favorites are mutable state, and no stream claims a cursor nobody reads", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as {
		streams: {
			consent_time_field?: string;
			cursor_field?: string;
			incremental?: boolean;
			name: string;
			semantics: string;
		}[];
	};
	const byName = new Map(manifest.streams.map((s) => [s.name, s]));
	assert.equal(byName.get("likes")?.semantics, "mutable_state");
	assert.equal(byName.get("favorites")?.semantics, "mutable_state");
	for (const stream of manifest.streams) {
		assert.equal(stream.incremental, false, stream.name);
		assert.equal(stream.cursor_field, undefined, stream.name);
	}
	assert.equal(byName.get("videos")?.consent_time_field, "created_at");
	// Likes and saves carry no time TikTok reports for the owner's action.
	assert.equal(byName.get("likes")?.consent_time_field, undefined);
	assert.equal(byName.get("favorites")?.consent_time_field, undefined);
});

// ─── review 1 ────────────────────────────────────────────────────────────

test("review 1: a page whose pin marker came in another type proves nothing", () => {
	const second = POST_PAGES[String((SINCE_S + 5 * DAY) * 1000)] as Json;
	const parsed = parseItemPage({
		...second,
		itemList: [
			{ ...video("903", SINCE_S - 2 * DAY), isPinnedItem: "yes" },
			video("904", SINCE_S - 3 * DAY),
		],
	});
	assert.ok(parsed);
	assert.ok(parsed.dropped.includes("isPinnedItem"));
	assert.equal(pageBeforeSince(parsed, SINCE), false);
});

test("review 1: a requested collection without an owner name gets the app's value from another listed collection's page", async () => {
	const list = COLLECTIONS.collectionList as Json[];
	const { calls, gotos, page } = fakePage(
		(call) =>
			call.path === "/api/user/collection_list/"
				? ok({
						...COLLECTIONS,
						collectionList: [{ ...list[0], userName: undefined }, list[1]],
					})
				: standardAnswer(call),
		(opened) => ({
			client: true,
			transport: null,
			copied: { "/api/collection/item_list/": opened.length > 0 },
		}),
	);
	const h = harness(
		[
			"favorite_collections",
			{
				name: "collection_items",
				resources: [`${COLLECTION_A}:300001`],
			} as StreamScope,
		],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.equal(gotos.length, 1);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_A],
	);
});

test("review 1: favorite_collections resources limit which collections' videos are read", async () => {
	const { calls, page } = fakePage(standardAnswer);
	const h = harness(
		[
			{
				name: "favorite_collections",
				resources: [COLLECTION_A],
			} as StreamScope,
			"collection_items",
		],
		page,
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_A],
	);
});

test("review 1: likes that repeat a row are not settled below TikTok's count, however stable", async () => {
	const liked = LIKED.itemList as Json[];
	const { page } = fakePage((call) =>
		call.path === "/api/favorite/item_list/"
			? ok({ ...LIKED, total: 9, itemList: [...liked, liked[0]] })
			: standardAnswer(call),
	);
	const h = harness(["likes"], page);
	await collectTikTok(h.ctx, noDelay);
	assert.equal(h.failures.length, 1);
	assert.match(h.failures[0]?.message ?? "", /^tiktok_list_incomplete/);
	assert.equal(stateOf(h, "likes"), undefined);
});

/** Stable synthetic page tokens. This deliberately does not claim that a
 * mutable live offset cursor has this property. */
const modelManifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
function growingList(stream: string) {
	let rows = Array.from({ length: 330 }, (_, i) => 6000 - i);
	const followers = stream === "following" || stream === "followers";
	const path = followers ? "/api/user/list/" :
		stream === "likes" ? "/api/favorite/item_list/" : "/api/user/collect/item_list/";
	let count = 0;
	const calls: string[] = [];
	const page = fakePage((call) => {
		if (call.path !== path) return standardAnswer(call);
		count++;
		const cursor = followers ? call.params.minCursor : call.params.cursor;
		calls.push(cursor ?? "0");
		const start = !cursor || cursor === "0" ? 0 : rows.indexOf(Number(cursor)) + 1;
		assert.ok(!cursor || cursor === "0" || start > 0, "synthetic cursor must name a previous row");
		const part = rows.slice(start, start + 30);
		const more = start + part.length < rows.length;
		const next = part.at(-1) ?? 0;
		if (followers) {
			const sample = asRecord((USERS.userList as Json[])[0]);
			return ok({ ...USERS, total: rows.length, hasMore: more, minCursor: next,
				userList: part.map((id) => ({ ...sample, user: { ...asRecord(sample.user), id: String(id) } })) });
		}
		const original = stream === "likes" ? LIKED : COLLECT;
		// The recorded Favorites fixture is intentionally an empty list
		// without itemList. Both saved-video streams share the row shape.
		const sample = (LIKED.itemList as Json[])[0]!;
		return ok({ ...original, total: rows.length, hasMore: more, cursor: String(next),
			itemList: part.map((id) => ({ ...sample, id: String(id) })) });
	}).page;
	return {
		page, calls, used: () => count,
		ids: () => rows.map(String),
		prepend(n = 30) { const newest = rows[0]!; rows = [...Array.from({ length: n }, (_, i) => newest + n - i), ...rows]; },
	};
}

for (const stream of ["likes", "favorites", "following", "followers"]) {
	for (const host of HOSTS) {
		test(`${stream}: 30 new rows at each of 12 syncs, three pages, ${host.name}`, async () => {
			const source = growingList(stream);
			const report = await runSyncs({
				host, manifest: modelManifest, streams: [stream], validateRecord,
				rows: () => ({ [stream]: source.ids() }),
				collect: ctx => collectTikTok({ ...ctx, page: source.page }, { ...noDelay, maxPages: 3 }),
				changes: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 2, () => source.prepend()])),
				maxSyncs: 35, work: { used: source.used, perSync: 3 },
			});
			// Desktop's actual documented host decision drops every deferred
			// position. Do not fake a green result or remove its incomplete notice.
			const known = host.name === "desktop" ? [{ check: "stuck" as const, stream,
				why: "desktop discards deferred STATE (host-model/README.md)" }] : [];
			assertSyncs(report, known);
			if (host.name !== "desktop") assert.equal(report.syncs.at(-1)?.stored[stream], source.ids().length);
			else assert.equal(report.syncs[0]?.positions[stream], undefined);
		});
	}
}

for (const host of HOSTS) {
	test(`likes: capped head retains old tail and a named sync keeps the old place, ${host.name}`, async () => {
		const source = growingList("likes");
		const plan = { host, manifest: modelManifest, streams: ["likes"], validateRecord,
			collect: (ctx: Parameters<SyncPlan["collect"]>[0]) =>
				collectTikTok({ ...ctx, page: source.page }, { ...noDelay, maxPages: 3 }) };
		const kept: Parameters<typeof runOnce>[1] = { positions: {}, gaps: new Map() };
		const first = await runOnce(plan, kept);
		const state = first.messages.find((m) => m.type === "STATE" && m.stream === "likes");
		assert.ok(state?.type === "STATE");
		// Even the desktop can receive an already-existing synthetic checkpoint.
		// Its own decision will not store a new deferred one.
		kept.positions.likes = state.cursor;
		const previous = structuredClone(state.cursor);
		const scoped = await runOnce({ ...plan, streams: [{ name: "likes", resources: [source.ids()[0]!] }] }, kept);
		assert.ok(!scoped.messages.some((m) => m.type === "STATE" && m.stream === "likes"));
		assert.ok(!host.decide(scoped).positions.includes("likes"));
		assert.deepEqual(kept.positions.likes, previous);
		source.prepend(90); // exceeds the reserved two head pages
		const tail = String(asRecord(asRecord(previous).resume).cursor);
		source.calls.length = 0;
		const next = await runOnce(plan, kept);
		assert.equal(source.calls.length, 3);
		assert.equal(source.calls.at(-1), tail, "one page still goes to the old tail");
		const saved = next.messages.find((m) => m.type === "STATE" && m.stream === "likes");
		assert.ok(saved?.type === "STATE");
		const resume = asRecord(asRecord(saved.cursor).resume);
		assert.notEqual(resume.cursor, tail);
		assert.deepEqual(resume.headIds, asRecord(asRecord(previous).resume).headIds);
		assert.ok(resume.headResume);
		assert.equal(host.decide(next).positions.includes("likes"), host.name !== "desktop");
	});
}

for (const host of HOSTS) {
	test(`collection sibling position beside one transient failure, ${host.name}`, async () => {
		const list = COLLECTIONS.collectionList as Json[];
		const sample = (COLLECTION_ITEMS.itemList as Json[])[0]!;
		const { page } = fakePage((call) => {
			if (call.path === "/api/user/collection_list/")
				return ok({ ...COLLECTIONS, collectionList: [{ ...list[0], total: "3" }, list[1]] });
			if (call.path === "/api/collection/item_list/") {
				if (call.params.collectionId === COLLECTION_B) return { ...ok({}), status: 503 };
				const index = Number(call.params.cursor);
				return ok({ ...COLLECTION_ITEMS, total: 3, hasMore: index < 2, cursor: index + 1,
					itemList: [{ ...sample, id: String(310001 + index) }] });
			}
			return standardAnswer(call);
		});
		const kept: Parameters<typeof runOnce>[1] = {
			positions: { favorite_collections: { count: 2 }, collection_items: { collections: 0, items: 0 } }, gaps: new Map(),
		};
		const run = await runOnce({
			host, manifest: modelManifest, streams: BOTH, validateRecord,
			collect: ctx => collectTikTok({ ...ctx, page }, { ...noDelay, maxPages: 2 }),
		}, kept);
		const gap = run.messages.find(m => m.type === "DETAIL_GAP" && m.record_key === COLLECTION_B);
		assert.ok(gap, "only the failed collection is owed");
		const staged = run.messages.find(m => m.type === "STATE" && m.stream === "collection_items");
		assert.ok(staged?.type === "STATE");
		assert.ok(asRecord(asRecord(asRecord(staged.cursor).resume).collections)[COLLECTION_A]);
		const decision = host.decide(run);
		// Server maps a detail omission to its declared parent state stream.
		// The separately staged child cursor holds the healthy sibling's
		// unfinished read; the failed sibling is a durable individual gap.
		// Phone and desktop still drop the child position on the plain notice.
		if (host.name === "server") {
			assert.ok(decision.positions.includes("collection_items"));
			assert.ok(!decision.positions.includes("favorite_collections"));
		} else {
			assert.ok(!decision.positions.includes("collection_items"));
		}
	});
}

// ─── review 2 ────────────────────────────────────────────────────────────

test("review 2: a cursor exactly at since does not stop the walk", () => {
	const second = POST_PAGES[String((SINCE_S + 5 * DAY) * 1000)] as Json;
	const parsed = parseItemPage({
		...second,
		itemList: [video("903", SINCE_S - 2 * DAY), video("904", SINCE_S)],
	});
	assert.ok(parsed);
	// A video posted at since is inside the window, so the page proves nothing.
	assert.equal(pageBeforeSince(parsed, SINCE), false);
	const atSince = parseItemPage({
		...second,
		cursor: String(SINCE_S * 1000),
		itemList: [video("903", SINCE_S + 1), video("904", SINCE_S + 1)],
	});
	assert.ok(atSince);
	assert.equal(pageBeforeSince(atSince, SINCE), false);
	// One millisecond earlier, with every video before since, is a proof.
	const justBefore = parseItemPage({
		...second,
		cursor: String(SINCE_S * 1000 - 1),
		itemList: [video("903", SINCE_S - 1), video("904", SINCE_S - 1)],
	});
	assert.ok(justBefore);
	assert.equal(pageBeforeSince(justBefore, SINCE), true);
});

test("review 2: a recovery run with favorite_collections resources does not read a gapped collection outside them from a later page", async () => {
	const { calls, page } = fakePage(standardAnswer);
	const pages = [[pendingGap("g2", COLLECTION_B)], []];
	let asked = 0;
	const h = harness(
		[
			{
				name: "favorite_collections",
				resources: [COLLECTION_A],
			} as StreamScope,
			"collection_items",
		],
		page,
		{
			recoveryOnly: true,
			detailGaps: [pendingGap("g1", COLLECTION_A)],
			requestDetailGapPage: async () => pages[asked++] ?? [],
		},
	);
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(h.failures, []);
	assert.deepEqual(
		calls
			.filter((c) => c.path === "/api/collection/item_list/")
			.map((c) => c.params.collectionId),
		[COLLECTION_A],
	);
	assert.equal(
		h.records.some((r) => r.data.id === COLLECTION_B),
		false,
	);
	assert.deepEqual(
		ofType(h, "DETAIL_GAP_RECOVERED").map((m) => m.gap_id),
		["g1"],
	);
});

test("review 2: a gap page holding only gaps this run cannot settle still leads to the next page", async () => {
	const { page } = fakePage(standardAnswer);
	const pages = [
		// Not this connector's stream, and a locator that names no collection.
		[
			{ ...pendingGap("x1", COLLECTION_A), stream: "other" },
			{
				...pendingGap("x2", "not-a-collection"),
				detail_locator: { kind: "tiktok.collection" },
			},
		],
		[pendingGap("g2", COLLECTION_B)],
		[],
	];
	let asked = 0;
	const h = harness(BOTH, page, {
		detailGaps: [],
		requestDetailGapPage: async () => pages[asked++] ?? [],
	});
	await collectTikTok(h.ctx, noDelay);
	assert.deepEqual(
		ofType(h, "DETAIL_GAP_RECOVERED").map((m) => m.gap_id),
		["g2"],
	);
});

test("review 2: a count re-read the request budget cannot cover fails only that stream, and likes run after the others", async () => {
	const liked = LIKED.itemList as Json[];
	const { calls, page } = fakePage((call) => {
		if (call.path === "/api/favorite/item_list/") {
			const n = calls.filter((c) => c.path === call.path).length;
			return ok({
				...LIKED,
				total: 99,
				hasMore: n < 3,
				cursor: `c${n}`,
				itemList: liked.map((item) => ({ ...item, id: `${item.id}${n}` })),
			});
		}
		return standardAnswer(call);
	});
	const h = harness(["likes", "following"], page);
	// account + following + 3 likes pages, then 2 left: not enough for a
	// 3-page re-read.
	await collectTikTok(h.ctx, { ...noDelay, maxRequests: 7 });
	assert.deepEqual(
		calls.map((c) => c.path),
		[
			"/passport/account/info/v2/",
			"/api/user/list/",
			"/api/favorite/item_list/",
			"/api/favorite/item_list/",
			"/api/favorite/item_list/",
		],
	);
	assert.deepEqual(
		h.failures.map((f) => [f.stream, f.message.split(":")[0]]),
		[["likes", "tiktok_list_incomplete"]],
	);
	assert.ok(stateOf(h, "following"));
	assert.equal(stateOf(h, "likes"), undefined);
});
