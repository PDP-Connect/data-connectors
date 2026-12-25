// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP grant semantics: `time_range` and `resources` narrow the walk at the
 * source, the runtime's own record gate still decides what is delivered, and
 * the manifest says what the code does. Records pass through the runtime's
 * real `makeEmitRecord`, so window and resource filtering here is the
 * runtime's, not a test double's.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	BrowserHandoffReadinessTimedOutError,
	BrowserSignInCancelledError,
} from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	consentTimeFieldResolver,
	type EmittedMessage,
	makeEmitRecord,
	withholdsBoundedProgress,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import { establishSession } from "../../packages/polyfill-connectors/src/session-establish.ts";
import { TerminalError } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import {
	activityUrl,
	type CollectorContext,
	collectFacebook,
	type FacebookServices,
	type GraphqlCall,
	PAGE_DEADLINES,
	type PageGraphqlResult,
	type PageSnapshot,
	PUSHED_BOUND_SLACK_SECONDS,
	streamFailureHint,
} from "./collect.ts";
import { makeEnsureFacebookSession, probeFacebookSession } from "./index.ts";
import {
	asRecord,
	type CapturedOperation,
	ERROR_CLASSES,
	GRAPHQL_PATH,
	type JsonRecord,
	operationMatches,
	RETRYABLE_PATTERN,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import {
	ACTIVITY,
	FRIENDS,
	loadFixture,
	TIMELINE,
	TIMELINE_VIEWER,
} from "./test-helpers.ts";

// ─── Page and source doubles ────────────────────────────────────────────

const ME = "https://www.facebook.com/me";
const FRIENDS_URL = "https://www.facebook.com/me/friends_all";
const TIMELINE_QUERY = "ProfileCometTimelineFeedRefetchQuery";
const ACTIVITY_QUERY = "CometActivityLogStoriesListPaginationQuery";
const FRIENDS_QUERY =
	"ProfileCometAppCollectionSelfFriendsListRendererPaginationQuery";

const VIEWER_SCRIPT = JSON.stringify({
	define: [
		[
			"CurrentUserInitialData",
			[],
			{ USER_ID: TIMELINE_VIEWER, NAME: "Ada Example" },
			270,
		],
	],
});

function preloaded(id: string, result: unknown): string {
	return JSON.stringify({
		require: [
			[
				"ScheduledServerJS",
				"handle",
				null,
				[
					{
						__bbox: {
							require: [
								[
									"RelayPrefetchedStreamCache",
									"next",
									[],
									[id, { __bbox: { result, sequence_number: 0 } }],
								],
							],
						},
					},
				],
			],
		],
	});
}

/** Noon UTC on a day of January 2024, in epoch seconds. */
const day = (n: number): number => Date.UTC(2024, 0, n, 12) / 1000;
/** Midnight UTC starting a day of January 2024, as RFC 3339. */
const dayStart = (n: number): string =>
	new Date(Date.UTC(2024, 0, n)).toISOString();

interface Item {
	id: string;
	time: number;
}

/** Ids and times for `count` items, one a day, newest first. */
function daily(count: number, id: (n: number) => string): Item[] {
	return Array.from({ length: count }, (_, index) => {
		const n = count - index;
		return { id: id(n), time: day(n) };
	});
}

const postId = (n: number): string => String(200_000 + n);
const activityId = (n: number): string => `S:_I1:VK:${n}`;

function timelinePage(
	items: readonly Item[],
	pageInfo: JsonRecord,
): JsonRecord {
	const page = loadFixture(TIMELINE);
	const units = asRecord(
		asRecord(asRecord(page.data)?.node)?.timeline_list_feed_units,
	);
	assert.ok(units && Array.isArray(units.edges));
	const template = JSON.stringify(units.edges[0]);
	units.edges = items.map((item) => {
		const edge = JSON.parse(template) as JsonRecord;
		const node = asRecord(edge.node);
		assert.ok(node);
		node.post_id = item.id;
		node.id = `unit-${item.id}`;
		node.creation_time = item.time;
		const story = asRecord(
			asRecord(asRecord(node.comet_sections)?.content)?.story,
		);
		if (story) story.post_id = item.id;
		const stamp = asRecord(
			asRecord(asRecord(node.comet_sections)?.timestamp)?.story,
		);
		if (stamp) stamp.creation_time = item.time;
		return edge;
	});
	units.page_info = pageInfo;
	return page;
}

function activityPage(
	items: readonly Item[],
	pageInfo: JsonRecord,
): JsonRecord {
	const page = loadFixture(ACTIVITY);
	delete page.errors;
	const stories = asRecord(
		asRecord(asRecord(page.data)?.node)?.activity_log_stories,
	);
	assert.ok(stories && Array.isArray(stories.edges));
	const template = JSON.stringify(stories.edges[0]);
	stories.edges = items.map((item) => {
		const edge = JSON.parse(template) as JsonRecord;
		const node = asRecord(edge.node);
		assert.ok(node);
		node.id = item.id;
		node.creation_time = item.time;
		return edge;
	});
	stories.page_info = pageInfo;
	return page;
}

type DateHandling =
	| "honors"
	| "ignores"
	| "empties"
	| "rejects"
	| "rejects-later";

/**
 * A newest-first list served `size` items a page with numeric cursors, as
 * the source pages it. `dates` says what the source does with `afterTime`
 * and `beforeTime`: applies them, ignores them, answers nothing for them, or
 * fails the query.
 */
function listSource(
	items: readonly Item[],
	size: number,
	build: (items: readonly Item[], pageInfo: JsonRecord) => JsonRecord,
	dates: DateHandling = "honors",
) {
	return (variables: JsonRecord): JsonRecord => {
		const after = variables.afterTime;
		const before = variables.beforeTime;
		const dated = typeof after === "number" || typeof before === "number";
		if (
			dated &&
			(dates === "rejects" ||
				(dates === "rejects-later" && variables.cursor !== null))
		)
			return {
				errors: [{ message: "Variable beforeTime got an invalid value" }],
			};
		let list = [...items];
		if (dated && dates === "empties") list = [];
		if (dated && dates === "honors")
			list = list.filter(
				(item) =>
					(typeof after !== "number" || item.time >= after) &&
					(typeof before !== "number" || item.time < before),
			);
		const start = variables.cursor === null ? 0 : Number(variables.cursor);
		const end = start + size;
		return build(list.slice(start, end), {
			end_cursor: String(end),
			has_next_page: end < list.length,
		});
	};
}

function response(body: unknown): PageGraphqlResult {
	return {
		kind: "response",
		status: 200,
		url: `https://www.facebook.com${GRAPHQL_PATH}`,
		contentType: "text/html; charset=utf-8",
		mitigated: null,
		text: `for (;;);${JSON.stringify(body)}`,
	};
}

interface Scope {
	resources?: string[];
	time_range?: { since?: string; until?: string };
}

interface Run {
	calls: GraphqlCall[];
	ctx: CollectorContext;
	emitted: JsonRecord[];
	failures: { message: string; options: unknown; stream: string }[];
	services: FacebookServices;
}

/** Records the runtime delivered for a stream, by id. */
function delivered(run: Run, stream: string): string[] {
	return run.emitted
		.filter((m) => m.type === "RECORD" && m.stream === stream)
		.map((m) => String(m.key));
}

function stateOf(run: Run, stream: string): JsonRecord | undefined {
	return run.emitted.find((m) => m.type === "STATE" && m.stream === stream);
}

function variablesOf(call: GraphqlCall | undefined): JsonRecord {
	return JSON.parse(call?.variables ?? "{}") as JsonRecord;
}

function runOf(args: {
	/** As the real page observer does: the connector's own requests are captured too. */
	capturesOwnRequests?: boolean;
	captured?: CapturedOperation[];
	pages: Record<string, PageSnapshot>;
	scopes: Record<string, Scope>;
	sources: Record<string, (variables: JsonRecord) => JsonRecord>;
	state?: Record<string, unknown> | undefined;
}): Run {
	const requested = new Map(
		Object.entries(args.scopes).map(([name, scope]) => [
			name,
			{ name, ...scope },
		]),
	);
	const run: Run = {
		calls: [],
		emitted: [],
		failures: [],
		ctx: undefined as never,
		services: {
			open: async (url) => {
				const page = args.pages[url];
				if (!page) throw new Error(`unexpected navigation to ${url}`);
				return page;
			},
			scroll: async () => undefined,
			takeCaptured: (spec) => {
				const own = args.capturesOwnRequests
					? run.calls.findLast((call) =>
							operationMatches(spec, call.friendlyName),
						)
					: undefined;
				if (own)
					return {
						friendlyName: own.friendlyName,
						docId: own.docId,
						variables: JSON.parse(own.variables) as JsonRecord,
						asbdId: null,
					};
				return (
					args.captured?.find((op) =>
						operationMatches(spec, op.friendlyName),
					) ?? null
				);
			},
			resolveModule: async (name) => ({
				docId: name in args.sources ? "9876543210123" : null,
				provided: {},
			}),
			graphql: async (call) => {
				run.calls.push(call);
				const source = args.sources[call.friendlyName];
				if (!source) throw new Error(`no source for ${call.friendlyName}`);
				return response(source(JSON.parse(call.variables) as JsonRecord));
			},
			sleep: async () => undefined,
			random: () => 0.5,
			observesRequests: true,
			every: () => () => undefined,
		},
	};
	const gate = makeEmitRecord({
		requested,
		emit: async (message) => {
			run.emitted.push(message as unknown as JsonRecord);
		},
		emittedAt: "2026-10-26T00:00:00.000Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: consentTimeFieldResolver("facebook"),
	});
	run.ctx = {
		emit: async (message) => {
			// As the runtime does: no checkpoint after a record at or after `until` was withheld.
			if (withholdsBoundedProgress(message, gate.withheldAtOrAfterUntil))
				return;
			run.emitted.push(message as unknown as JsonRecord);
		},
		emitRecord: gate.emit,
		isRecordSelected: gate.isSelected,
		progress: async () => undefined,
		reportStreamFailure: async (stream, message, options) => {
			run.failures.push({ stream, message, options });
		},
		requested,
		state: args.state ?? {},
	};
	return run;
}

const meSnapshot = (timeline: JsonRecord | null): PageSnapshot => ({
	landedUrl: "https://www.facebook.com/ada.example",
	scripts: [
		VIEWER_SCRIPT,
		...(timeline ? [preloaded("adp_tl", { data: timeline.data })] : []),
	],
});

const POSTS = daily(30, postId);
const POST_PAGE = 3;

/** The posts stream over a 30-post timeline, three posts a page, first page server-rendered. */
function postsRun(
	scope: Scope,
	dates: DateHandling = "honors",
	state?: Record<string, unknown>,
): Run {
	const source = listSource(POSTS, POST_PAGE, timelinePage, dates);
	return runOf({
		scopes: { posts: scope },
		pages: { [ME]: meSnapshot(source({ cursor: null })) },
		sources: { [TIMELINE_QUERY]: source },
		state,
	});
}

const ids = (from: number, to: number): string[] =>
	Array.from({ length: to - from + 1 }, (_, index) => postId(to - index));

/** Pages the plain walk of all 30 posts asks for after the server-rendered first one. */
const FULL_POST_CALLS = POSTS.length / POST_PAGE - 1;

// ─── time_range on posts ────────────────────────────────────────────────

describe("posts under time_range", () => {
	it("reads the whole timeline under since and delivers only the window", async () => {
		const run = postsRun({ time_range: { since: dayStart(25) } });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(25, 30));
		// Older posts never end a walk early: order is not guaranteed.
		assert.equal(run.calls.length, FULL_POST_CALLS);
		assert.deepEqual(stateOf(run, "posts")?.cursor, {});
	});

	it("does not stop on one old post out of order", async () => {
		const items = [...POSTS];
		// A back-dated post high on the timeline, then newer posts again.
		items.splice(2, 0, { id: postId(99), time: day(1) - 86_400 * 400 });
		const source = listSource(items, POST_PAGE, timelinePage);
		const run = runOf({
			scopes: { posts: { time_range: { since: dayStart(25) } } },
			pages: { [ME]: meSnapshot(source({ cursor: null })) },
			sources: { [TIMELINE_QUERY]: source },
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(25, 30));
	});

	it("sends until in the timeline's own beforeTime, a day wide, and starts at the query's first page", async () => {
		const until = dayStart(6);
		const run = postsRun({ time_range: { until } });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(1, 5));
		const first = variablesOf(run.calls[0]);
		assert.equal(first.cursor, null);
		assert.equal(
			first.beforeTime,
			Date.parse(until) / 1000 + PUSHED_BOUND_SLACK_SECONDS,
		);
		assert.equal(first.afterTime, null);
		// Six posts before the widened bound: two pages, not the whole timeline.
		assert.equal(run.calls.length, 2);
		// The post on the bound's day was withheld at until, so no checkpoint is saved.
		assert.equal(stateOf(run, "posts"), undefined);
	});

	it("sends since and until together and reads only the window", async () => {
		const since = dayStart(10);
		const until = dayStart(16);
		const run = postsRun({ time_range: { since, until } });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(10, 15));
		const first = variablesOf(run.calls[0]);
		assert.equal(
			first.afterTime,
			Date.parse(since) / 1000 - PUSHED_BOUND_SLACK_SECONDS,
		);
		assert.equal(
			first.beforeTime,
			Date.parse(until) / 1000 + PUSHED_BOUND_SLACK_SECONDS,
		);
		assert.equal(run.calls.length, 3);
	});

	it("is still right when the source ignores the date variables", async () => {
		const run = postsRun(
			{ time_range: { since: dayStart(10), until: dayStart(16) } },
			"ignores",
		);
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(10, 15));
	});

	it("walks without the date variables when the dated walk brings nothing", async () => {
		const run = postsRun({ time_range: { until: dayStart(6) } }, "empties");
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(1, 5));
		assert.equal(
			run.calls.some((call) => variablesOf(call).beforeTime === null),
			true,
		);
	});

	it("walks without the date variables when the dated query fails", async () => {
		const run = postsRun(
			{ time_range: { since: dayStart(10), until: dayStart(16) } },
			"rejects",
		);
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(10, 15));
	});

	it("never sends a date variable the query does not declare", async () => {
		const source = listSource(POSTS, POST_PAGE, timelinePage);
		const run = runOf({
			scopes: { posts: { time_range: { until: dayStart(6) } } },
			pages: { [ME]: meSnapshot(source({ cursor: null })) },
			sources: { [TIMELINE_QUERY]: source },
			captured: [
				{
					friendlyName: TIMELINE_QUERY,
					docId: "1234567890123",
					variables: { count: 3, cursor: "x", id: TIMELINE_VIEWER },
					asbdId: null,
				},
			],
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(1, 5));
		for (const call of run.calls) {
			assert.equal("beforeTime" in variablesOf(call), false);
			assert.equal("afterTime" in variablesOf(call), false);
		}
	});
});

// ─── narrow, then wide ──────────────────────────────────────────────────

describe("a narrow run never shortens a later wide one", () => {
	for (const narrow of [
		{ since: dayStart(25) },
		{ until: dayStart(6) },
		{ since: dayStart(10), until: dayStart(16) },
	]) {
		it(`posts: ${JSON.stringify(narrow)} then no time range`, async () => {
			const first = postsRun({ time_range: narrow });
			await collectFacebook(first.ctx, first.services);
			assert.deepEqual(first.failures, []);
			const saved = stateOf(first, "posts");
			const wide = postsRun({}, "honors", saved ? { posts: saved.cursor } : {});
			await collectFacebook(wide.ctx, wide.services);
			assert.deepEqual(wide.failures, []);
			assert.deepEqual(delivered(wide, "posts"), ids(1, 30));
		});
	}

	it("reactions: since then no time range", async () => {
		const narrow = activityRun({ time_range: { since: dayStart(50) } });
		await collectFacebook(narrow.ctx, narrow.services);
		const saved = stateOf(narrow, "reactions");
		const wide = activityRun({}, saved ? { reactions: saved.cursor } : {});
		await collectFacebook(wide.ctx, wide.services);
		assert.deepEqual(wide.failures, []);
		assert.equal(delivered(wide, "reactions").length, ACTIVITY_ITEMS.length);
	});
});

// ─── time_range on the activity log ─────────────────────────────────────

const ACTIVITY_ITEMS = daily(90, activityId);
const ACTIVITY_PAGE = 10;

function activityRun(
	scope: Scope,
	state?: Record<string, unknown> | undefined,
): Run {
	const source = listSource(ACTIVITY_ITEMS, ACTIVITY_PAGE, activityPage);
	const url = activityUrl(TIMELINE_VIEWER, "reaction");
	return runOf({
		scopes: { reactions: scope },
		pages: {
			[ME]: meSnapshot(null),
			[url]: {
				landedUrl: url,
				scripts: [preloaded("adp_al", { data: source({ cursor: null }).data })],
			},
		},
		sources: { [ACTIVITY_QUERY]: source },
		state,
	});
}

const activityIds = (from: number, to: number): string[] =>
	Array.from({ length: to - from + 1 }, (_, index) => activityId(to - index));

/** Pages of all 90 entries after the server-rendered one. */
const FULL_ACTIVITY_CALLS = ACTIVITY_ITEMS.length / ACTIVITY_PAGE - 1;

describe("reactions under time_range", () => {
	it("reads the whole log under since and delivers only the window", async () => {
		const run = activityRun({ time_range: { since: dayStart(81) } });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "reactions"), activityIds(81, 90));
		assert.equal(run.calls.length, FULL_ACTIVITY_CALLS);
		assert.deepEqual(stateOf(run, "reactions")?.cursor, {});
	});

	it("delivers only before until, and saves no checkpoint after withholding a newer entry", async () => {
		const run = activityRun({ time_range: { until: dayStart(11) } });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "reactions"), activityIds(1, 10));
		assert.equal(stateOf(run, "reactions"), undefined);
	});

	it("delivers only the window with since and until, and still reads to the end", async () => {
		const run = activityRun({
			time_range: { since: dayStart(61), until: dayStart(71) },
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "reactions"), activityIds(61, 70));
		assert.equal(run.calls.length, FULL_ACTIVITY_CALLS);
	});
});

// ─── no page limit ──────────────────────────────────────────────────────

const GROUPS_URL = "https://www.facebook.com/groups/joins/";
const GROUPS_QUERY = "GroupsCometAllJoinedGroupsSectionPaginationQuery";

/** More pages than any limit this connector once had (700 for friends, the highest). */
const LONG_LIST = 702;

const itemId = (n: number): string => String(300_000 + n);
const itemsOf = (count: number): Item[] =>
	Array.from({ length: count }, (_, index) => ({
		id: itemId(count - index),
		time: day(1),
	}));

function friendsList(items: readonly Item[], pageInfo: JsonRecord): JsonRecord {
	const page = loadFixture(FRIENDS);
	const list = asRecord(asRecord(asRecord(page.data)?.node)?.pageItems);
	assert.ok(list && Array.isArray(list.edges));
	const template = JSON.stringify(list.edges[0]);
	list.edges = items.map((item) => {
		const edge = JSON.parse(template) as JsonRecord;
		const outer = asRecord(edge.node);
		const inner = asRecord(outer?.node);
		assert.ok(outer && inner);
		inner.id = item.id;
		outer.id = `friend-${item.id}`;
		return edge;
	});
	list.page_info = pageInfo;
	return page;
}

function joinedGroups(
	items: readonly Item[],
	pageInfo: JsonRecord,
): JsonRecord {
	return {
		data: {
			viewer: {
				all_joined_groups: {
					tab_groups_list: {
						edges: items.map((item) => ({
							node: {
								__typename: "Group",
								id: item.id,
								if_viewer_can_see_membership_questions: false,
								name: `Group ${item.id}`,
								profile_picture: { uri: "https://example.com/item/1" },
								subspace_type: "NONE",
								url: `https://www.facebook.com/groups/${item.id}/`,
								viewer_join_state: "MEMBER",
								viewer_last_visited_time: 1_792_600_000,
							},
						})),
						page_info: pageInfo,
					},
				},
			},
		},
	};
}

type LongStream = "comments" | "friends" | "groups" | "posts" | "reactions";

/** One run of `stream` over `items`, a page of one item at a time. */
function longRun(
	stream: LongStream,
	items: readonly Item[],
	state: Record<string, unknown>,
): Run {
	switch (stream) {
		case "posts": {
			const source = listSource(items, 1, timelinePage);
			return runOf({
				scopes: { posts: {} },
				pages: { [ME]: meSnapshot(source({ cursor: null })) },
				sources: { [TIMELINE_QUERY]: source },
				state,
			});
		}
		case "friends": {
			const source = listSource(items, 1, friendsList);
			return runOf({
				scopes: { friends: {} },
				pages: {
					[ME]: meSnapshot(null),
					[FRIENDS_URL]: {
						landedUrl: FRIENDS_URL,
						scripts: [
							VIEWER_SCRIPT,
							preloaded("adp_f", { data: source({ cursor: null }).data }),
						],
					},
				},
				sources: { [FRIENDS_QUERY]: source },
				captured: [
					{
						friendlyName: FRIENDS_QUERY,
						docId: "24123456789012345",
						variables: {
							count: 8,
							cursor: "c",
							scale: 2,
							search: null,
							id: "x",
						},
						asbdId: null,
					},
				],
				state,
			});
		}
		case "groups": {
			const source = listSource(items, 1, joinedGroups);
			const first = source({ cursor: null });
			return runOf({
				scopes: { groups: {} },
				pages: {
					[ME]: meSnapshot(null),
					[GROUPS_URL]: {
						landedUrl: GROUPS_URL,
						scripts: [
							preloaded("adp_groups", {
								data: {
									...(first.data as JsonRecord),
									nonAdminGroups: {
										groups_tab: {
											tab_groups_list: {
												edges: [],
												page_info: { end_cursor: null, has_next_page: false },
											},
										},
									},
								},
							}),
						],
					},
				},
				sources: { [GROUPS_QUERY]: source },
				captured: [
					{
						friendlyName: GROUPS_QUERY,
						docId: "7777777777",
						variables: { count: 20, cursor: "g", scale: 2 },
						asbdId: null,
					},
				],
				state,
			});
		}
		default: {
			const source = listSource(items, 1, activityPage);
			const url = activityUrl(
				TIMELINE_VIEWER,
				stream === "reactions" ? "reaction" : "comment",
			);
			return runOf({
				scopes: { [stream]: {} },
				pages: {
					[ME]: meSnapshot(null),
					[url]: {
						landedUrl: url,
						scripts: [
							preloaded("adp_al", { data: source({ cursor: null }).data }),
						],
					},
				},
				sources: { [ACTIVITY_QUERY]: source },
				state,
			});
		}
	}
}

describe("a long list is read to its end", () => {
	const streams: LongStream[] = [
		"posts",
		"friends",
		"groups",
		"reactions",
		"comments",
	];
	for (const stream of streams) {
		it(`${stream}: reads past every old page limit, again after a new item, from the cursor the old limit left`, async () => {
			const items = itemsOf(LONG_LIST);
			// The cursor earlier versions saved on a completed run.
			const first = longRun(stream, items, { [stream]: {} });
			await collectFacebook(
				first.ctx,
				first.services,
				PAGE_DEADLINES,
				LONG_LIST + 10,
			);
			assert.deepEqual(first.failures, []);
			const oldest = itemId(1);
			assert.ok(
				delivered(first, stream).includes(oldest),
				"the oldest item is copied",
			);
			assert.equal(delivered(first, stream).length, LONG_LIST);
			assert.ok(
				stateOf(first, stream),
				"a completed walk saves its checkpoint",
			);

			// A new item arrives between runs.
			const newest = { id: itemId(LONG_LIST + 1), time: day(2) };
			const second = longRun(stream, [newest, ...items], {
				[stream]: stateOf(first, stream)?.cursor,
			});
			await collectFacebook(
				second.ctx,
				second.services,
				PAGE_DEADLINES,
				LONG_LIST + 10,
			);
			assert.deepEqual(second.failures, []);
			assert.equal(delivered(second, stream).length, LONG_LIST + 1);
			assert.ok(delivered(second, stream).includes(newest.id));
			assert.ok(delivered(second, stream).includes(oldest));
			assert.ok(stateOf(second, stream));
		});
	}
});

// ─── resources ──────────────────────────────────────────────────────────

describe("resources", () => {
	it("posts: stops once every requested post was read", async () => {
		const run = postsRun({ resources: [postId(28)] });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), [postId(28)]);
		assert.equal(run.calls.length, 0, "the rendered first page held it");
		assert.ok(stateOf(run, "posts"));
	});

	it("posts: walks to the end to prove a requested post is not there", async () => {
		const run = postsRun({ resources: [postId(28), "999999"] });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), [postId(28)]);
		assert.equal(run.calls.length, FULL_POST_CALLS);
	});

	it("reactions: stops once every requested entry was read", async () => {
		const run = activityRun({ resources: [activityId(75)] });
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "reactions"), [activityId(75)]);
		assert.equal(run.calls.length, 1);
	});

	it("friends: stops once every requested friend was read, and claims no full inventory", async () => {
		const first = loadFixture(FRIENDS);
		const items = asRecord(asRecord(asRecord(first.data)?.node)?.pageItems);
		assert.ok(items && Array.isArray(items.edges));
		items.page_info = { end_cursor: "c1", has_next_page: true };
		const wanted = String(
			asRecord(asRecord(asRecord(items.edges[0])?.node)?.node)?.id,
		);
		const run = runOf({
			scopes: { friends: { resources: [wanted] } },
			pages: {
				[ME]: meSnapshot(null),
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [VIEWER_SCRIPT, preloaded("adp_f", { data: first.data })],
				},
			},
			sources: {},
			captured: [
				{
					friendlyName: FRIENDS_QUERY,
					docId: "24123456789012345",
					variables: { count: 8, cursor: "c", scale: 2, search: null, id: "x" },
					asbdId: null,
				},
			],
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "friends"), [wanted]);
		assert.equal(run.calls.length, 0);
		assert.equal(
			run.emitted.some((m) => m.type === "DETAIL_COVERAGE"),
			false,
		);
		assert.ok(stateOf(run, "friends"));
	});
});

// ─── failures ───────────────────────────────────────────────────────────

describe("stream failures", () => {
	it("say a newer connector is needed for an outdated or refused query", () => {
		for (const cls of [ERROR_CLASSES.outdated, ERROR_CLASSES.mutation])
			assert.deepEqual(streamFailureHint(`${cls}: x`), {
				action: "retry_on_connector_upgrade",
				retryable: false,
			});
		for (const cls of [
			ERROR_CLASSES.incomplete,
			ERROR_CLASSES.timeout,
			ERROR_CLASSES.shape,
		])
			assert.deepEqual(streamFailureHint(`${cls}: x`), {
				action: "retry_by_runtime",
				retryable: true,
			});
	});

	it("reports an outdated query with the upgrade hint", async () => {
		const run = runOf({
			scopes: { reactions: {} },
			pages: {
				[ME]: meSnapshot(null),
				[activityUrl(TIMELINE_VIEWER, "reaction")]: {
					landedUrl: activityUrl(TIMELINE_VIEWER, "reaction"),
					scripts: [],
				},
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.equal(run.failures.length, 1);
		assert.match(run.failures[0]?.message ?? "", /^facebook_query_outdated/);
		assert.deepEqual(run.failures[0]?.options, {
			recoveryHint: { action: "retry_on_connector_upgrade", retryable: false },
		});
	});

	it("fails the stream when the runtime drops a record for its shape", async () => {
		const items = daily(3, activityId);
		const page = activityPage(items, {
			end_cursor: null,
			has_next_page: false,
		});
		const stories = asRecord(
			asRecord(asRecord(page.data)?.node)?.activity_log_stories,
		);
		assert.ok(stories && Array.isArray(stories.edges));
		const node = asRecord(asRecord(stories.edges[0])?.node);
		assert.ok(node);
		// Passes the parser's https check, fails the schema's URL check.
		node.url = "https://[not-a-host";
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const run = runOf({
			scopes: { reactions: {} },
			pages: {
				[ME]: meSnapshot(null),
				[url]: {
					landedUrl: url,
					scripts: [preloaded("adp_al", { data: page.data })],
				},
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.equal(
			run.emitted.some((m) => m.type === "SKIP_RESULT"),
			true,
		);
		assert.equal(run.failures.length, 1);
		assert.match(
			run.failures[0]?.message ?? "",
			/did not match the stream's schema/,
		);
		assert.equal(stateOf(run, "reactions"), undefined);
	});
});

// ─── manifest ───────────────────────────────────────────────────────────

interface ManifestStream {
	consent_time_field?: string;
	cursor_field?: string;
	incremental?: boolean;
	name: string;
	schema: { properties: Record<string, { type: unknown }>; required: string[] };
	semantics?: string;
}

const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as {
	reason_display_messages: Record<string, string>;
	runtime_requirements: { bindings: { browser: { features: string[] } } };
	streams: ManifestStream[];
};
const streamNamed = (name: string): ManifestStream => {
	const stream = manifest.streams.find((s) => s.name === name);
	assert.ok(stream, name);
	return stream;
};

describe("manifest says what the code does", () => {
	it("claims no incremental read: STATE is never read back", () => {
		const source = readFileSync(
			new URL("./collect.ts", import.meta.url),
			"utf8",
		);
		// STATE is read only as a page-budget resume checkpoint, never as an
		// incremental cursor for new records.
		for (const match of source.matchAll(/ctx\.state\b/g))
			assert.match(
				source.slice(Math.max(0, match.index - 16), match.index),
				/checkpoint: run\.$/,
			);
		for (const stream of manifest.streams) {
			assert.equal(stream.incremental, false, stream.name);
			assert.equal(stream.cursor_field, undefined, stream.name);
		}
	});

	it("declares reactions and comments mutable: they can be undone or edited", () => {
		assert.equal(streamNamed("reactions").semantics, "mutable_state");
		assert.equal(streamNamed("comments").semantics, "mutable_state");
	});

	it("dates each bounded stream by a source time every record carries", () => {
		for (const [name, field] of [
			["posts", "create_time"],
			["reactions", "time"],
			["comments", "time"],
		] as const) {
			const stream = streamNamed(name);
			assert.equal(stream.consent_time_field, field);
			assert.ok(stream.schema.required.includes(field), name);
			assert.equal(stream.schema.properties[field]?.type, "string", name);
		}
		const record = {
			id: "S:_I1:VK:1",
			kind: "reaction",
			time: null,
			title: null,
			target_url: null,
			target_text: null,
			post_id: null,
			comment_text: null,
		};
		assert.equal(validateRecord("reactions", record).ok, false);
	});

	it("reads no cookie jar: cookie_read is not declared, and the mobile host does not provide it", () => {
		const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
		assert.equal(/\.cookies\(/.test(index), false);
		assert.equal(
			manifest.runtime_requirements.bindings.browser.features.includes(
				"cookie_read",
			),
			false,
		);
	});

	it("proves the session from the page alone, without a cookie jar", async () => {
		const probe = (viewerId: string | null) =>
			probeFacebookSession(
				{
					context: {},
					page: {
						url: () => "https://www.facebook.com/",
						evaluate: async () => viewerId,
					},
				} as never,
				1000,
			);
		assert.equal(await probe(TIMELINE_VIEWER), true);
		assert.equal(await probe("0"), false);
		assert.equal(await probe(null), false);
	});

	it("has copy for every reason this connector's streams can be skipped with", () => {
		for (const reason of [
			"stream_collection_failed",
			"shape_check_failed",
			"scope_not_supported",
		])
			assert.ok(manifest.reason_display_messages[reason], reason);
	});
});

// ─── review round 1 ─────────────────────────────────────────────────────

describe("review round 1", () => {
	it("falls back to the plain walk when the dated walk fails after a good page (P1)", async () => {
		const run = postsRun(
			{ time_range: { since: dayStart(10), until: dayStart(16) } },
			"rejects-later",
		);
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(10, 15));
		assert.equal(
			new Set(delivered(run, "posts")).size,
			6,
			"none delivered twice",
		);
	});

	it("reads on from a restart at the top, under since, and delivers only the window (P1)", async () => {
		// Five old posts head the timeline (pinned or back-dated), newer ones follow.
		const old = Array.from({ length: 5 }, (_, index) => ({
			id: postId(100 + index),
			time: day(1) - 86_400 * (400 + index),
		}));
		const items = [...old, ...POSTS];
		const source = listSource(items, 5, timelinePage);
		const first = source({ cursor: null });
		const units = asRecord(
			asRecord(asRecord(first.data)?.node)?.timeline_list_feed_units,
		);
		assert.ok(units);
		// No usable cursor on the rendered page: the walk restarts from the top.
		units.page_info = { end_cursor: null, has_next_page: true };
		const run = runOf({
			scopes: { posts: { time_range: { since: dayStart(25) } } },
			pages: { [ME]: meSnapshot(first) },
			sources: { [TIMELINE_QUERY]: source },
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(25, 30));
	});

	it("over several runs: a pinned post on top does not hide the new posts below it", async () => {
		const pinned = { id: postId(900), time: day(1) - 86_400 * 900 };
		const newPost = (n: number) => ({ id: postId(1000 + n), time: day(1) + n });
		// Newest first, three to a page. A cursor names the last post it covers.
		const source =
			(posts: readonly Item[]) =>
			(variables: JsonRecord): JsonRecord => {
				const start =
					variables.cursor === null
						? 0
						: posts.findIndex((post) => post.id === variables.cursor) + 1;
				const items = posts.slice(start, start + 3);
				return timelinePage(items, {
					end_cursor: items.at(-1)?.id ?? null,
					has_next_page: start + 3 < posts.length,
				});
			};
		const deliveredIds = new Set<string>();
		let posts: Item[] = Array.from({ length: 30 }, (_, n) => newPost(30 - n));
		let state: Record<string, unknown> = {};
		for (let turn = 0; turn < 12; turn += 1) {
			const rendered = source(posts)({ cursor: null });
			const units = asRecord(
				asRecord(asRecord(rendered.data)?.node)?.timeline_list_feed_units,
			);
			assert.ok(units && Array.isArray(units.edges));
			const top = asRecord(
				asRecord(asRecord(timelinePage([pinned], {}).data)?.node)
					?.timeline_list_feed_units,
			);
			assert.ok(top && Array.isArray(top.edges));
			units.edges.unshift(top.edges[0]);
			const run = runOf({
				scopes: { posts: {} },
				pages: { [ME]: meSnapshot(rendered) },
				sources: { [TIMELINE_QUERY]: source(posts) },
				state,
			});
			await collectFacebook(run.ctx, run.services, undefined, 5);
			assert.deepEqual(run.failures, []);
			for (const id of delivered(run, "posts")) deliveredIds.add(id);
			state = savedState("facebook", {
				messages: run.emitted as unknown as EmittedMessage[],
				prior: state,
				requested: ["posts"],
			});
			// Five new posts, more than the first page shows, after the first run.
			if (turn === 0)
				posts = [
					...Array.from({ length: 5 }, (_, n) => newPost(35 - n)),
					...posts,
				];
			else if (Object.keys(asRecord(state.posts) ?? {}).length === 0) break;
		}
		assert.deepEqual(state, { posts: {} });
		const missing = [pinned, ...posts].filter(
			(post) => !deliveredIds.has(post.id),
		);
		assert.deepEqual(missing, []);
	});

	it("does not parse, or fail on, an unrequested entry before the requested one (P1)", async () => {
		const items = daily(3, activityId);
		const page = activityPage(items, {
			end_cursor: null,
			has_next_page: false,
		});
		const stories = asRecord(
			asRecord(asRecord(page.data)?.node)?.activity_log_stories,
		);
		assert.ok(stories && Array.isArray(stories.edges));
		const unrequested = asRecord(asRecord(stories.edges[0])?.node);
		assert.ok(unrequested);
		delete unrequested.creation_time;
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const run = runOf({
			scopes: { reactions: { resources: [activityId(2)] } },
			pages: {
				[ME]: meSnapshot(null),
				[url]: {
					landedUrl: url,
					scripts: [preloaded("adp_al", { data: page.data })],
				},
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "reactions"), [activityId(2)]);
	});
});

// ─── sign-in failures keep their code ───────────────────────────────────

describe("sign-in failures through the runtime's establishSession", () => {
	const establish = (login: Parameters<typeof makeEnsureFacebookSession>[0]) =>
		establishSession(
			{
				ensureSession: makeEnsureFacebookSession(login),
				probeSession: (args) => probeFacebookSession(args, 1000),
				probeSessionIsAuthoritative: true,
			},
			{
				assist: async () => "assist-1",
				capture: null,
				checkpoint: async () => undefined,
				completeAssistance: async () => undefined,
				context: {} as never,
				name: "facebook",
				page: {
					url: () => "https://www.facebook.com/",
					goto: async () => null,
					waitForFunction: async () => undefined,
					evaluate: async () => "0",
				} as never,
				progress: async () => undefined,
				retryablePattern: RETRYABLE_PATTERN,
				sendInteraction: async () => ({ status: "cancelled" }) as never,
			},
		);

	it("an unfinished sign-in ends as facebook_auth_failed, not retryable", async () => {
		const error = await establish(async () => false).then(
			() => null,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof TerminalError);
		assert.equal(error.code, "facebook_auth_failed");
		assert.equal(error.retryable, false);
	});

	it("a page that breaks during sign-in ends as facebook_interrupted, retryable", async () => {
		const error = await establish(async () => {
			throw new Error(
				"page.goto: Target page, context or browser has been closed",
			);
		}).then(
			() => null,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof TerminalError);
		assert.equal(error.code, "facebook_interrupted");
		assert.equal(error.retryable, true);
	});

	it("a cancelled hand-off is an unfinished sign-in; a hand-off that never got ready is retryable (review round 2)", async () => {
		const cancelled = await establish(async () => {
			throw new BrowserSignInCancelledError();
		}).then(
			() => null,
			(caught: unknown) => caught,
		);
		assert.ok(cancelled instanceof TerminalError);
		assert.equal(cancelled.code, "facebook_auth_failed");
		const timedOut = await establish(async () => {
			throw new BrowserHandoffReadinessTimedOutError();
		}).then(
			() => null,
			(caught: unknown) => caught,
		);
		assert.ok(timedOut instanceof TerminalError);
		assert.equal(timedOut.code, "facebook_interrupted");
		assert.equal(timedOut.retryable, true);
	});

	it("has copy for both codes", () => {
		assert.ok(manifest.reason_display_messages.facebook_auth_failed);
		assert.ok(manifest.reason_display_messages.facebook_interrupted);
	});
});

// ─── review round 2 ─────────────────────────────────────────────────────

describe("review round 2", () => {
	it("does not fail a resource-scoped walk on a GraphQL error on an unrequested entry (P1)", async () => {
		const items = daily(3, activityId);
		const page = activityPage(items, {
			end_cursor: null,
			has_next_page: false,
		});
		page.errors = [
			{
				message: "field error",
				path: ["node", "activity_log_stories", "edges", 0, "node", "title"],
			},
		];
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const run = runOf({
			scopes: { reactions: { resources: [activityId(2)] } },
			pages: {
				[ME]: meSnapshot(null),
				[url]: { landedUrl: url, scripts: [preloaded("adp_al", page)] },
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "reactions"), [activityId(2)]);
	});

	it("still fails on a GraphQL error on the requested entry", async () => {
		const items = daily(3, activityId);
		const page = activityPage(items, {
			end_cursor: null,
			has_next_page: false,
		});
		page.errors = [
			{
				message: "field error",
				path: ["node", "activity_log_stories", "edges", 1, "node", "title"],
			},
		];
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const run = runOf({
			scopes: { reactions: { resources: [activityId(2)] } },
			pages: {
				[ME]: meSnapshot(null),
				[url]: { landedUrl: url, scripts: [preloaded("adp_al", page)] },
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.equal(run.failures.length, 1);
		assert.equal(stateOf(run, "reactions"), undefined);
	});

	it("skips an unrequested group known only by its URL (P2)", async () => {
		const group = (id: number, extra: JsonRecord = {}) => ({
			node: {
				__typename: "Group",
				name: `Group ${id}`,
				url: `https://www.facebook.com/groups/${id}/`,
				viewer_join_state: "MEMBER",
				...extra,
			},
		});
		const groupsUrl = "https://www.facebook.com/groups/joins/";
		const script = preloaded("adp_groups", {
			data: {
				viewer: {
					all_joined_groups: {
						tab_groups_list: {
							edges: [
								// Unrequested, URL-keyed, and unreadable (no name).
								group(111, { name: null }),
								group(222, { id: "222" }),
							],
							page_info: { end_cursor: null, has_next_page: false },
						},
					},
				},
			},
		});
		const run = runOf({
			scopes: { groups: { resources: ["222"] } },
			pages: {
				[ME]: meSnapshot(null),
				[groupsUrl]: { landedUrl: groupsUrl, scripts: [script] },
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "groups"), ["222"]);
	});
});

// ─── review round 3 ─────────────────────────────────────────────────────

describe("review round 3", () => {
	it("the plain fallback clears the date filter even when the page captured the dated request (P1)", async () => {
		const source = listSource(POSTS, POST_PAGE, timelinePage, "empties");
		const run = runOf({
			capturesOwnRequests: true,
			scopes: { posts: { time_range: { until: dayStart(6) } } },
			pages: { [ME]: meSnapshot(source({ cursor: null })) },
			sources: { [TIMELINE_QUERY]: source },
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "posts"), ids(1, 5));
	});

	it("skips an unrequested friend keyed by its profile owner id (P1)", async () => {
		const first = loadFixture(FRIENDS);
		const items = asRecord(asRecord(asRecord(first.data)?.node)?.pageItems);
		assert.ok(items && Array.isArray(items.edges));
		items.page_info = { end_cursor: null, has_next_page: false };
		const unrequested = asRecord(asRecord(items.edges[0])?.node);
		assert.ok(unrequested);
		// An opaque inner id, a numeric owner id, and no readable name.
		const inner = asRecord(unrequested.node);
		assert.ok(inner);
		inner.id = "opaque-id";
		unrequested.title = null;
		const owner = asRecord(
			asRecord(asRecord(unrequested.actions_renderer)?.action)?.profile_owner,
		);
		assert.ok(owner);
		owner.name = null;
		const wanted = String(
			asRecord(asRecord(asRecord(items.edges[1])?.node)?.node)?.id,
		);
		const run = runOf({
			scopes: { friends: { resources: [wanted] } },
			pages: {
				[ME]: meSnapshot(null),
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [VIEWER_SCRIPT, preloaded("adp_f", { data: first.data })],
				},
			},
			sources: {},
		});
		await collectFacebook(run.ctx, run.services);
		assert.deepEqual(run.failures, []);
		assert.deepEqual(delivered(run, "friends"), [wanted]);
	});
});
