// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import {
	activityUrl,
	type CollectorContext,
	collectFacebook,
	type FacebookServices,
	type GraphqlCall,
	HEARTBEAT_MS,
	type PageDeadlines,
	type PageGraphqlResult,
	type PageSnapshot,
	streamFailureHint,
} from "./collect.ts";
import {
	evaluateInMainWorld,
	graphqlPageCall,
	PAGE_FUNCTIONS,
	probeFacebookSession,
} from "./index.ts";
import {
	asRecord,
	type CapturedOperation,
	GRAPHQL_PATH,
	type JsonRecord,
	newTextCounter,
	operationMatches,
	parsePostNode,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import {
	ACTIVITY,
	FRIENDS,
	loadFixture,
	TIMELINE,
	TIMELINE_VIEWER,
} from "./test-helpers.ts";

describe("timeline post id parsing", () => {
	it("uses a valid nested ID when the optional outer ID is not usable", () => {
		const makePost = (outerId: unknown, nestedId: unknown) => ({
			actors: [{ id: "1001" }],
			creation_time: 1704067200,
			post_id: outerId,
			comet_sections: { content: { story: { post_id: nestedId } } },
		});
		const parse = (outerId: unknown, nestedId: unknown) =>
			parsePostNode(makePost(outerId, nestedId), "1001", newTextCounter());

		for (const outer of ["", 2002, "not-an-id"]) {
			const parsed = parse(outer, "2002");
			assert.equal(parsed.kind, "post");
			if (parsed.kind === "post") assert.equal(parsed.record.id, "2002");
		}
		const primary = parse("2001", "2002");
		assert.equal(primary.kind, "post");
		if (primary.kind === "post") assert.equal(primary.record.id, "2001");
		assert.deepEqual(parse("", "bad-id"), { kind: "unreadable" });
	});
});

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

/** The friends fixture with its ids shifted, so a second page holds new friends. */
function friendsPage(
	shift: number,
	pageInfo: { end_cursor: string | null; has_next_page: boolean },
): JsonRecord {
	const payload = loadFixture(FRIENDS);
	const items = ((payload.data as JsonRecord).node as JsonRecord)
		.pageItems as JsonRecord;
	for (const edge of items.edges as JsonRecord[]) {
		const node = edge.node as JsonRecord;
		const inner = node.node as JsonRecord;
		inner.id = String(Number(inner.id) + shift);
		node.id = `${String(node.id)}-${shift}`;
	}
	items.page_info = pageInfo;
	return payload;
}

function response(body: unknown, status = 200): PageGraphqlResult {
	return {
		kind: "response",
		status,
		url: `https://www.facebook.com${GRAPHQL_PATH}`,
		contentType: "text/html; charset=utf-8",
		mitigated: null,
		text: `for (;;);${typeof body === "string" ? body : JSON.stringify(body)}`,
	};
}

interface Harness {
	calls: GraphqlCall[];
	ctx: CollectorContext;
	emitted: { message: unknown; type: string }[];
	failures: { message: string; stream: string }[];
	opened: string[];
	progress: string[];
	records: { data: Record<string, unknown>; stream: string }[];
	scrolls: number;
	services: FacebookServices;
	tickers: { ms: number; stopped: boolean; tick: () => void }[];
}

function harness(args: {
	captured?: CapturedOperation[];
	moduleDocIds?: Record<string, string>;
	mode?: "full_refresh" | "incremental";
	pages: Record<string, PageSnapshot>;
	/** Answers in order; an Error stands for a connection that broke off. */
	replies: (PageGraphqlResult | Error)[];
	state?: Record<string, unknown>;
	streams: string[];
}): Harness {
	const h: Harness = {
		progress: [],
		tickers: [],
		calls: [],
		emitted: [],
		failures: [],
		opened: [],
		records: [],
		scrolls: 0,
		ctx: {
			emit: async (message) => {
				h.emitted.push({ type: message.type, message });
			},
			emitRecord: async (stream, data) => {
				const check = validateRecord(stream, data);
				assert.equal(check.ok, true, `${stream} record validates`);
				h.records.push({ stream, data });
				h.emitted.push({ type: "RECORD", message: { stream } });
			},
			progress: async (message) => {
				h.progress.push(message);
			},
			reportStreamFailure: async (stream, message) => {
				h.failures.push({ stream, message });
			},
			requested: new Map(args.streams.map((stream) => [stream, {} as never])),
			state: args.state ?? {},
			collectionMode: args.mode ?? "incremental",
		},
		services: {
			open: async (url) => {
				h.opened.push(url);
				const page = args.pages[url];
				if (!page) throw new Error(`unexpected navigation to ${url}`);
				return page;
			},
			scroll: async () => {
				h.scrolls += 1;
			},
			takeCaptured: (spec) =>
				args.captured?.find((op) => operationMatches(spec, op.friendlyName)) ??
				null,
			resolveModule: async (name) => ({
				docId: args.moduleDocIds?.[name] ?? null,
				provided: {},
			}),
			graphql: async (call) => {
				const { path } = graphqlPageCall(call);
				if (!(path === "/api/graphql/"))
					throw new Error(`unexpected request path ${path}`);
				h.calls.push(call);
				const reply = args.replies.shift();
				if (!reply) throw new Error("no more replies");
				if (reply instanceof Error) throw reply;
				return reply;
			},
			sleep: async () => undefined,
			random: () => 0.5,
			observesRequests: true,
			every: (ms, tick) => {
				const ticker = { ms, tick, stopped: false };
				h.tickers.push(ticker);
				return () => {
					ticker.stopped = true;
				};
			},
		},
	};
	return h;
}

const ME = "https://www.facebook.com/me";
const FRIENDS_URL = "https://www.facebook.com/me/friends_all";
const INTRO_SCRIPT = preloaded("adp_profile", {
	data: {
		user: {
			id: TIMELINE_VIEWER,
			profile_intro_card: {
				bio: { text: "Swimmer." },
				context_items: { nodes: [] },
			},
		},
	},
});
const meSnapshot: PageSnapshot = {
	landedUrl: "https://www.facebook.com/ada.example",
	scripts: [VIEWER_SCRIPT, INTRO_SCRIPT],
};
const FRIENDS_OP: CapturedOperation = {
	friendlyName:
		"ProfileCometAppCollectionSelfFriendsListRendererPaginationQuery",
	docId: "24123456789012345",
	variables: {
		count: 8,
		cursor: "from-page",
		scale: 2,
		search: null,
		id: "YXBwX2NvbGxlY3Rpb246MQ==",
	},
	asbdId: null,
};

function stateFor(h: Harness, stream: string): unknown {
	return h.emitted.find(
		(entry) =>
			entry.type === "STATE" &&
			(entry.message as { stream: string }).stream === stream,
	)?.message;
}

describe("collectFacebook", () => {
	it("walks friends from the preloaded first page to the source's end signal", async () => {
		const first = friendsPage(0, {
			end_cursor: "cursor-1",
			has_next_page: true,
		});
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [VIEWER_SCRIPT, preloaded("adp_f", { data: first.data })],
				},
			},
			captured: [FRIENDS_OP],
			replies: [
				response(
					friendsPage(1000, { end_cursor: "cursor-2", has_next_page: false }),
				),
			],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 6);
		assert.equal(h.calls.length, 1);
		const call = h.calls[0];
		assert.ok(call);
		assert.equal(call.docId, FRIENDS_OP.docId);
		assert.equal(graphqlPageCall(call).path, "/api/graphql/");
		assert.deepEqual(JSON.parse(call.variables), {
			...FRIENDS_OP.variables,
			cursor: "cursor-1",
		});
		assert.doesNotMatch(call.variables, /fb_dtsg|lsd/);
		const types = h.emitted.map((entry) => entry.type);
		assert.deepEqual(types.slice(-2), ["DETAIL_COVERAGE", "STATE"]);
		assert.deepEqual(stateFor(h, "friends"), {
			type: "STATE",
			stream: "friends",
			cursor: {},
		});
	});

	it("fails the stream as an outdated query when the page reveals no query, after scrolling for one", async () => {
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [
						preloaded("adp_f", {
							data: friendsPage(0, { end_cursor: "c1", has_next_page: true })
								.data,
						}),
					],
				},
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.equal(h.failures.length, 1);
		assert.match(h.failures[0]?.message ?? "", /^facebook_query_outdated/);
		assert.equal(h.scrolls, 4);
		assert.equal(stateFor(h, "friends"), undefined);
		assert.equal(h.calls.length, 0);
	});

	it("does not claim completion when the cursor repeats", async () => {
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [
						preloaded("adp_f", {
							data: friendsPage(0, { end_cursor: "c1", has_next_page: true })
								.data,
						}),
					],
				},
			},
			captured: [FRIENDS_OP],
			replies: [
				response(friendsPage(1000, { end_cursor: "c1", has_next_page: true })),
			],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(
			h.failures[0]?.message ?? "",
			/^facebook_list_not_proven_complete: friends: the list repeated its cursor/,
		);
		assert.equal(stateFor(h, "friends"), undefined);
	});

	it("does not claim completion when a page lacks page_info", async () => {
		const page = friendsPage(1000, { end_cursor: "c2", has_next_page: false });
		delete (
			((page.data as JsonRecord).node as JsonRecord).pageItems as JsonRecord
		).page_info;
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts: [] },
			},
			captured: [FRIENDS_OP],
			replies: [response(page)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(h.failures[0]?.message ?? "", /without an end signal/);
		assert.equal(stateFor(h, "friends"), undefined);
	});

	it("reads posts with a module-resolved query, keeps only the viewer's own, and marks the walk complete", async () => {
		const timeline = loadFixture(TIMELINE);
		const units = ((timeline.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		units.page_info = { end_cursor: null, has_next_page: false };
		const h = harness({
			streams: ["profile", "posts"],
			pages: { [ME]: meSnapshot },
			moduleDocIds: { ProfileCometTimelineFeedRefetchQuery: "9876543210123" },
			replies: [response(timeline)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.deepEqual(
			h.records.map((record) => record.stream),
			["profile", "posts"],
		);
		const variables = JSON.parse(h.calls[0]?.variables ?? "{}") as JsonRecord;
		assert.equal(variables.id, TIMELINE_VIEWER);
		assert.equal(variables.cursor, null);
		assert.deepEqual(stateFor(h, "posts"), {
			type: "STATE",
			stream: "posts",
			cursor: {},
		});
	});

	it("restarts from the top when the preloaded timeline has no end signal, without counting the first page twice", async () => {
		const first = loadFixture(TIMELINE);
		const page1 = loadFixture(TIMELINE);
		const units1 = ((page1.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		units1.page_info = { end_cursor: "t1", has_next_page: true };
		const page2 = loadFixture(TIMELINE);
		const units2 = ((page2.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		const node2 = ((units2.edges as JsonRecord[])[0] as JsonRecord)
			.node as JsonRecord;
		node2.post_id = "100012";
		node2.id = "UzpfSTEwMDAxMg==";
		node2.creation_time = 1_646_500_000;
		units2.page_info = { end_cursor: "t2", has_next_page: false };
		const h = harness({
			streams: ["posts"],
			pages: {
				[ME]: {
					...meSnapshot,
					scripts: [VIEWER_SCRIPT, preloaded("adp_tl", { data: first.data })],
				},
			},
			moduleDocIds: { ProfileCometTimelineFeedRefetchQuery: "9876543210123" },
			replies: [response(page1), response(page2)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.deepEqual(
			h.records.map((record) => record.data.id),
			["100011", "100012"],
		);
		assert.deepEqual(
			h.calls.map((call) => (JSON.parse(call.variables) as JsonRecord).cursor),
			[null, "t1"],
		);
		assert.deepEqual(stateFor(h, "posts"), {
			type: "STATE",
			stream: "posts",
			cursor: {},
		});
	});

	it("walks the activity log to its end even when a saved time is newer than the page (finding 1)", async () => {
		const page1 = loadFixture(ACTIVITY);
		const stories1 = ((page1.data as JsonRecord).node as JsonRecord)
			.activity_log_stories as JsonRecord;
		for (const [index, edge] of (stories1.edges as JsonRecord[]).entries()) {
			(edge.node as JsonRecord).id = `S:_I1:VK:${index}`;
		}
		stories1.page_info = { end_cursor: "a1", has_next_page: true };
		const page2 = loadFixture(ACTIVITY);
		const stories2 = ((page2.data as JsonRecord).node as JsonRecord)
			.activity_log_stories as JsonRecord;
		for (const [index, edge] of (stories2.edges as JsonRecord[]).entries()) {
			(edge.node as JsonRecord).id = `S:_I1:VK:${10 + index}`;
		}
		stories2.page_info = { end_cursor: "a2", has_next_page: false };
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const h = harness({
			streams: ["reactions"],
			state: { reactions: { newest_time: "2030-01-01T00:00:00.000Z" } },
			pages: { [ME]: meSnapshot, [url]: { landedUrl: url, scripts: [] } },
			moduleDocIds: {
				CometActivityLogStoriesListPaginationQuery: "5555555555",
			},
			replies: [response(page1), response(page2)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 6);
		assert.equal(
			h.calls.length,
			2,
			"followed has_next_page past the saved time",
		);
		assert.equal(
			(JSON.parse(h.calls[0]?.variables ?? "{}") as JsonRecord).category_key,
			"LIKEDPOSTS",
		);
		assert.deepEqual(stateFor(h, "reactions"), {
			type: "STATE",
			stream: "reactions",
			cursor: {},
		});
	});

	it("re-reads old posts every run, so an edit to an old post is collected (finding 2)", async () => {
		const newer = loadFixture(TIMELINE);
		const newerUnits = ((newer.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		newerUnits.page_info = { end_cursor: "t1", has_next_page: true };
		const older = loadFixture(TIMELINE);
		const olderUnits = ((older.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		const node = ((olderUnits.edges as JsonRecord[])[0] as JsonRecord)
			.node as JsonRecord;
		node.post_id = "100012";
		node.id = "UzpfSTEwMDAxMg==";
		node.creation_time = 1_600_000_000;
		const story = ((node.comet_sections as JsonRecord).content as JsonRecord)
			.story as JsonRecord;
		story.post_id = "100012";
		story.message = { text: "Edited words" };
		olderUnits.page_info = { end_cursor: "t2", has_next_page: false };
		const h = harness({
			streams: ["posts"],
			state: { posts: { newest_create_time: "2022-03-20T00:00:00.000Z" } },
			pages: { [ME]: meSnapshot },
			moduleDocIds: { ProfileCometTimelineFeedRefetchQuery: "9876543210123" },
			replies: [response(newer), response(older)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.calls.length, 2, "walked past the saved creation time");
		assert.equal(
			h.records.find((record) => record.data.id === "100012")?.data.text,
			"Edited words",
		);
	});

	it("ends the whole run on a rate limit", async () => {
		const h = harness({
			streams: ["friends", "groups"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts: [] },
			},
			captured: [FRIENDS_OP],
			replies: [response("", 429)],
		});
		await assert.rejects(
			collectFacebook(h.ctx, h.services),
			/^Error: facebook_rate_limited/,
		);
		assert.equal(
			h.opened.includes("https://www.facebook.com/groups/joins/"),
			false,
		);
	});

	it("fails as signed out when the page shows no person", async () => {
		const h = harness({
			streams: ["profile"],
			pages: { [ME]: { landedUrl: ME, scripts: [] } },
			replies: [],
		});
		await assert.rejects(
			collectFacebook(h.ctx, h.services),
			/^Error: facebook_auth_failed/,
		);
	});
});

describe("mobile host", () => {
	it("does not scroll for a request it cannot see, and takes the query id from the page's modules", async () => {
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [
						preloaded("adp_f", {
							data: friendsPage(0, { end_cursor: "c1", has_next_page: true })
								.data,
						}),
					],
				},
			},
			moduleDocIds: { [FRIENDS_OP.friendlyName]: FRIENDS_OP.docId },
			replies: [
				response(friendsPage(1000, { end_cursor: "c2", has_next_page: false })),
			],
		});
		h.services.observesRequests = false;
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.scrolls, 0);
		assert.equal(h.records.length, 6);
		assert.equal(h.calls[0]?.docId, FRIENDS_OP.docId);
	});
});

describe("page functions", () => {
	it("stay self-contained when serialized into the page", () => {
		for (const [name, fn] of Object.entries(PAGE_FUNCTIONS)) {
			const source = fn.toString();
			assert.doesNotMatch(
				source,
				/__name|__publicField|_\$\w+\(/,
				`${name} carries a Node-only helper`,
			);
			assert.doesNotThrow(
				() => new Function(`return (${source});`),
				`${name} reparses on its own`,
			);
		}
	});

	it("blank the page's tokens before scripts leave the page", () => {
		const fake = {
			querySelectorAll: () => [
				{
					textContent:
						'{"x":["DTSGInitialData",[],{"token":"SECRET1"}],"y":"RelayPrefetchedStreamCache"}',
				},
				{ textContent: '{"unrelated":true}' },
			],
		};
		const saved = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			value: fake,
			configurable: true,
		});
		try {
			const out = PAGE_FUNCTIONS.readScriptsInPage({
				markers: ["RelayPrefetchedStreamCache"],
				secretKeys: ["token"],
			});
			assert.equal(out.length, 1);
			assert.doesNotMatch(out[0] ?? "", /SECRET1/);
			assert.deepEqual(JSON.parse(out[0] ?? ""), {
				x: ["DTSGInitialData", [], { token: "" }],
				y: "RelayPrefetchedStreamCache",
			});
		} finally {
			Object.defineProperty(globalThis, "document", {
				value: saved,
				configurable: true,
			});
		}
	});
});

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
const SHORT: PageDeadlines = {
	open: 50,
	graphql: 50,
	resolveModule: 50,
	scroll: 50,
};

describe("bounded waits", () => {
	it("fails a stream whose query never answers as a page timeout and moves on to the next stream", async () => {
		const groupsUrl = "https://www.facebook.com/groups/joins/";
		const h = harness({
			streams: ["friends", "groups"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts: [] },
				[groupsUrl]: { landedUrl: groupsUrl, scripts: [] },
			},
			captured: [FRIENDS_OP],
			replies: [],
		});
		h.services.graphql = () => never();
		await collectFacebook(h.ctx, h.services, SHORT);
		assert.equal(h.failures[0]?.stream, "friends");
		assert.match(h.failures[0]?.message ?? "", /^facebook_page_timeout/);
		assert.ok(h.opened.includes(groupsUrl), "the next stream still ran");
		assert.equal(h.failures[1]?.stream, "groups");
		assert.match(h.failures[1]?.message ?? "", /^facebook_query_outdated/);
	});

	it("fails as an outdated query when the query lookup in the page hangs", async () => {
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts: [] },
			},
			replies: [],
		});
		h.services.resolveModule = () => never();
		await collectFacebook(h.ctx, h.services, SHORT);
		assert.match(
			h.failures[0]?.message ?? "",
			/^facebook_query_outdated: .* could not be found in the page in time/,
		);
		assert.equal(
			h.scrolls,
			4,
			"scrolling for the page's own request is bounded",
		);
	});

	it("bounds a page that never finishes opening", async () => {
		const h = harness({
			streams: ["friends", "reactions"],
			pages: { [ME]: meSnapshot },
			replies: [],
		});
		const open = h.services.open;
		h.services.open = (url) => (url === ME ? open(url) : never());
		await collectFacebook(h.ctx, h.services, SHORT);
		assert.deepEqual(
			h.failures.map((failure) => failure.stream),
			["friends", "reactions"],
		);
		for (const failure of h.failures)
			assert.match(failure.message, /^facebook_page_timeout: opening/);
	});

	it("bounds the first page too, ending the run with an error instead of hanging", async () => {
		const h = harness({ streams: ["profile"], pages: {}, replies: [] });
		h.services.open = () => never();
		await assert.rejects(
			collectFacebook(h.ctx, h.services, SHORT),
			/^Error: facebook_page_timeout/,
		);
		assert.equal(h.tickers[0]?.stopped, true);
	});

	it("sends a heartbeat PROGRESS naming the current step, and stops it when the run ends", async () => {
		const h = harness({
			streams: ["profile"],
			pages: { [ME]: meSnapshot },
			replies: [],
		});
		await collectFacebook(h.ctx, h.services, SHORT);
		const ticker = h.tickers[0];
		assert.ok(ticker);
		assert.ok(ticker.ms <= 30_000 && ticker.ms === HEARTBEAT_MS);
		assert.equal(ticker.stopped, true);
		ticker.tick();
		await Promise.resolve();
		assert.equal(h.progress.at(-1), "Reading your Facebook profile");
	});

	it("gives up on a sign-in probe that hangs", async () => {
		const page = {
			url: () => "https://www.facebook.com/",
			evaluate: () => never(),
		};
		const context = {
			cookies: async () => [
				{ name: "c_user", value: "1" },
				{ name: "xs", value: "x" },
			],
		};
		const started = Date.now();
		const live = await probeFacebookSession({ context, page } as never, 50);
		assert.equal(live, false);
		assert.ok(Date.now() - started < 2000);
	});
});

describe("main-world evaluation", () => {
	it("asks Patchright for the main world, where Facebook's require lives", async () => {
		const seen: unknown[][] = [];
		const page = {
			evaluate: (...args: unknown[]) => {
				seen.push(args);
				return Promise.resolve("100476");
			},
		};
		const result = await evaluateInMainWorld(
			page as never,
			PAGE_FUNCTIONS.viewerIdInPage,
			undefined,
		);
		assert.equal(result, "100476");
		assert.equal(seen[0]?.[3], false);
	});

	it("reads the viewer from server-rendered data when require is not visible", () => {
		const fake = {
			querySelectorAll: () => [
				{
					textContent:
						'{"define":[["CurrentUserInitialData",[],{"USER_ID":"100476"},270]]}',
				},
			],
		};
		const saved = globalThis.document;
		Object.defineProperty(globalThis, "document", {
			value: fake,
			configurable: true,
		});
		try {
			assert.equal(PAGE_FUNCTIONS.viewerIdInPage(), "100476");
		} finally {
			Object.defineProperty(globalThis, "document", {
				value: saved,
				configurable: true,
			});
		}
	});
});

describe("review round 1", () => {
	it("fails the stream instead of nulling text Facebook sent as binary (finding 3)", async () => {
		const page = loadFixture(ACTIVITY);
		const stories = ((page.data as JsonRecord).node as JsonRecord)
			.activity_log_stories as JsonRecord;
		for (const [index, edge] of (stories.edges as JsonRecord[]).entries()) {
			(edge.node as JsonRecord).id = `S:_I1:VK:${index}`;
		}
		((stories.edges as JsonRecord[])[0]?.node as JsonRecord).message = {
			text: "bad\u0000bytes",
		};
		stories.page_info = { end_cursor: null, has_next_page: false };
		const url = activityUrl(TIMELINE_VIEWER, "comment");
		const h = harness({
			streams: ["comments"],
			pages: { [ME]: meSnapshot, [url]: { landedUrl: url, scripts: [] } },
			moduleDocIds: {
				CometActivityLogStoriesListPaginationQuery: "5555555555",
			},
			replies: [response(page)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(h.failures[0]?.message ?? "", /^facebook_unsafe_text/);
		assert.equal(stateFor(h, "comments"), undefined);
	});

	it("fails the stream when a GraphQL error nulled a field a record is built from (finding 4)", async () => {
		const page = loadFixture(TIMELINE);
		const units = ((page.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		units.page_info = { end_cursor: null, has_next_page: false };
		page.errors = [
			{
				message: "A server error field_exception occured.",
				severity: "ERROR",
				path: [
					"node",
					"timeline_list_feed_units",
					"edges",
					0,
					"node",
					"comet_sections",
					"content",
					"story",
					"message",
				],
			},
		];
		const h = harness({
			streams: ["posts"],
			pages: { [ME]: meSnapshot },
			moduleDocIds: { ProfileCometTimelineFeedRefetchQuery: "9876543210123" },
			replies: [response(page)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(
			h.failures[0]?.message ?? "",
			/Facebook reported errors on 1 item/,
		);
		assert.equal(stateFor(h, "posts"), undefined);
	});

	it("tolerates the live activity log's errors on privacy fields the records never read (finding 4)", async () => {
		const page = loadFixture(ACTIVITY);
		const stories = ((page.data as JsonRecord).node as JsonRecord)
			.activity_log_stories as JsonRecord;
		for (const [index, edge] of (stories.edges as JsonRecord[]).entries()) {
			(edge.node as JsonRecord).id = `S:_I1:VK:${index}`;
		}
		stories.page_info = { end_cursor: null, has_next_page: false };
		page.errors = (page.errors as JsonRecord[]).map((error, index) => ({
			...error,
			path: [
				"node",
				"activity_log_stories",
				"edges",
				index,
				"node",
				"privacy_scope",
				"label",
			],
		}));
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const h = harness({
			streams: ["reactions"],
			pages: { [ME]: meSnapshot, [url]: { landedUrl: url, scripts: [] } },
			moduleDocIds: {
				CometActivityLogStoriesListPaginationQuery: "5555555555",
			},
			replies: [response(page)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 3);
	});

	it("fails the profile when the page did not include the intro card (finding 5)", async () => {
		const h = harness({
			streams: ["profile"],
			pages: { [ME]: { ...meSnapshot, scripts: [VIEWER_SCRIPT] } },
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.equal(h.records.length, 0);
		assert.match(h.failures[0]?.message ?? "", /intro card/);
	});

	it("does not emit friend suggestions next to the friends list (finding 6)", async () => {
		const friends = friendsPage(0, { end_cursor: null, has_next_page: false });
		const suggestions = friendsPage(5000, {
			end_cursor: null,
			has_next_page: false,
		});
		const items = ((suggestions.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const longer = [
			...(items.edges as JsonRecord[]),
			...structuredClone(items.edges as JsonRecord[]),
		];
		for (const [index, edge] of longer.entries()) {
			const node = edge.node as JsonRecord;
			(node.node as JsonRecord).id = String(900_000 + index);
			node.id = `suggestion-${index}`;
			(
				(node.actions_renderer as JsonRecord).action as JsonRecord
			).profile_owner = {
				id: String(900_000 + index),
				name: "Someone",
				friendship_status: "CAN_REQUEST",
			};
			const handler = (
				((node.actions_renderer as JsonRecord).action as JsonRecord)
					.client_handler as JsonRecord
			).profile_action as JsonRecord;
			(handler.restrictable_profile_owner as JsonRecord).friendship_status =
				"CAN_REQUEST";
		}
		items.edges = longer;
		const scripts = [
			preloaded("adp_friends", { data: friends.data }),
			preloaded("adp_suggestions", { data: { suggestions: suggestions.data } }),
		];
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 3, "the three confirmed friends");
		for (const record of h.records)
			assert.ok(Number(record.data.id) < 900_000, "no suggestion emitted");
		assert.equal(
			h.records.length,
			new Set(h.records.map((record) => record.data.id)).size,
		);
	});

	it("completes an empty friends list shown in the profile's FRIENDS section (finding 8)", async () => {
		const scripts = [
			preloaded("adp_f", {
				data: {
					user: {
						timeline_nav_app_sections: {
							edges: [
								{
									node: {
										section_type: "FRIENDS",
										all_collections: {
											edges: [
												{
													node: {
														style_renderer: {
															collection: {
																id: "YXBwX2NvbGxlY3Rpb246MQ==",
																pageItems: {
																	edges: [],
																	page_info: {
																		end_cursor: null,
																		has_next_page: false,
																	},
																},
															},
														},
													},
												},
											],
										},
									},
								},
							],
						},
					},
				},
			}),
		];
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 0);
		assert.deepEqual(stateFor(h, "friends"), {
			type: "STATE",
			stream: "friends",
			cursor: {},
		});
		const coverage = h.emitted.find((entry) => entry.type === "DETAIL_COVERAGE")
			?.message as JsonRecord;
		assert.equal(coverage.considered, 0);
	});

	it("emits a post once when the timeline shows it twice under different wrappers (finding 9)", async () => {
		const page = loadFixture(TIMELINE);
		const units = ((page.data as JsonRecord).node as JsonRecord)
			.timeline_list_feed_units as JsonRecord;
		const edges = units.edges as JsonRecord[];
		const copy = structuredClone(edges[0] as JsonRecord);
		(copy.node as JsonRecord).id = "UzpfSTpinnedcopy";
		edges.push(copy);
		units.page_info = { end_cursor: null, has_next_page: false };
		const h = harness({
			streams: ["posts"],
			pages: { [ME]: meSnapshot },
			moduleDocIds: { ProfileCometTimelineFeedRefetchQuery: "9876543210123" },
			replies: [response(page)],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 1);
	});

	for (const observesRequests of [true, false]) {
		it(`keeps independent groups after a posts JSON 5xx (observesRequests=${observesRequests})`, async () => {
			const url = "https://www.facebook.com/groups/joins/";
			const h = harness({
				streams: ["posts", "groups"],
				pages: {
					[ME]: meSnapshot,
					[url]: {
						landedUrl: url,
						scripts: [
							groupsPage([joinedGroup(1)], {
								end_cursor: null,
								has_next_page: false,
							}),
						],
					},
				},
				moduleDocIds: { ProfileCometTimelineFeedRefetchQuery: "9876543210123" },
				replies: [response({ error: "synthetic failure" }, 500)],
			});
			h.services.observesRequests = observesRequests;
			const hints: unknown[] = [];
			const report = h.ctx.reportStreamFailure;
			h.ctx.reportStreamFailure = async (stream, message, options) => {
				hints.push(options?.recoveryHint);
				await report?.(stream, message, options);
			};

			await collectFacebook(h.ctx, h.services);

			assert.equal(h.failures.length, 1);
			assert.equal(h.failures[0]?.stream, "posts");
			assert.match(h.failures[0]?.message ?? "", /^facebook_http_5xx/);
			assert.deepEqual(hints, [
				{ action: "retry_by_runtime", retryable: true },
			]);
			assert.equal(stateFor(h, "posts"), undefined);
			assert.deepEqual(
				h.records.map(({ stream, data }) => [stream, data.id]),
				[["groups", "1"]],
			);
			assert.deepEqual(stateFor(h, "groups"), {
				type: "STATE",
				stream: "groups",
				cursor: {},
			});
		});
	}

	it("on the mobile host, fails visibly as an outdated query when the page has not loaded the groups query module (finding 12)", async () => {
		const scripts = [
			groupsPage([joinedGroup(1)], { end_cursor: "g1", has_next_page: true }),
		];
		const url = "https://www.facebook.com/groups/joins/";
		const h = harness({
			streams: ["groups"],
			pages: { [ME]: meSnapshot, [url]: { landedUrl: url, scripts } },
			replies: [],
		});
		h.services.observesRequests = false;
		await collectFacebook(h.ctx, h.services);
		assert.match(h.failures[0]?.message ?? "", /^facebook_query_outdated/);
		assert.equal(stateFor(h, "groups"), undefined);
		assert.equal(h.scrolls, 0);
	});

	it("fails when a continuation says more follows but brings nothing (P3)", async () => {
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [
						preloaded("adp_f", {
							data: friendsPage(0, { end_cursor: "c1", has_next_page: true })
								.data,
						}),
					],
				},
			},
			captured: [FRIENDS_OP],
			replies: [
				response({
					data: {
						node: {
							id: (
								(
									friendsPage(0, { end_cursor: null, has_next_page: false })
										.data as JsonRecord
								).node as JsonRecord
							).id,
							pageItems: {
								edges: [],
								page_info: { end_cursor: "c2", has_next_page: true },
							},
						},
					},
				}),
			],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(
			h.failures[0]?.message ?? "",
			/said more follows but added nothing new/,
		);
		assert.equal(stateFor(h, "friends"), undefined);
	});
});

/** A joined group in the live `/groups/joins/` shape (keys observed live; values invented). */
const joinedGroup = (id: number, state = "MEMBER") => ({
	node: {
		__typename: "Group",
		id: String(id),
		if_viewer_can_see_membership_questions: false,
		name: `Group ${id}`,
		profile_picture: { uri: "https://example.com/item/1" },
		subspace_type: "NONE",
		url: `https://www.facebook.com/groups/${id}/`,
		viewer_join_state: state,
		viewer_last_visited_time: 1_792_600_000,
	},
});
/** The other group list on the same page, which is not the membership list. */
const nonAdminGroup = (id: number) => ({
	node: {
		has_viewer_pinned: false,
		id: String(id),
		last_post_time: 1_792_600_000,
		name: `Group ${id}`,
		profile_picture_48: { uri: "https://example.com/item/2" },
		url: `https://www.facebook.com/groups/${id}/`,
	},
});
const GROUPS_URL = "https://www.facebook.com/groups/joins/";
const groupsPage = (
	joined: unknown[],
	pageInfo: JsonRecord,
	others: unknown[] = [],
) =>
	preloaded("adp_groups", {
		data: {
			viewer: {
				all_joined_groups: {
					tab_groups_list: { edges: joined, page_info: pageInfo },
				},
			},
			nonAdminGroups: {
				groups_tab: {
					tab_groups_list: {
						edges: others,
						page_info: { end_cursor: null, has_next_page: false },
					},
				},
			},
		},
	});

describe("review round 2", () => {
	it("reads joined groups from viewer.all_joined_groups only, never the other group list (finding 1)", async () => {
		const scripts = [
			groupsPage(
				[joinedGroup(1), joinedGroup(2)],
				{ end_cursor: null, has_next_page: false },
				[nonAdminGroup(3), nonAdminGroup(4), nonAdminGroup(5)],
			),
		];
		const h = harness({
			streams: ["groups"],
			pages: {
				[ME]: meSnapshot,
				[GROUPS_URL]: { landedUrl: GROUPS_URL, scripts },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.deepEqual(
			h.records.map((record) => record.data.id),
			["1", "2"],
		);
	});

	it("fails the stream when a listed group is not a membership (finding 1)", async () => {
		const scripts = [
			groupsPage([joinedGroup(1), joinedGroup(2, "CAN_REQUEST")], {
				end_cursor: null,
				has_next_page: false,
			}),
		];
		const h = harness({
			streams: ["groups"],
			pages: {
				[ME]: meSnapshot,
				[GROUPS_URL]: { landedUrl: GROUPS_URL, scripts },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(
			h.failures[0]?.message ?? "",
			/groups: 1 item\(s\) could not be read/,
		);
		assert.equal(stateFor(h, "groups"), undefined);
	});

	it("completes an account with no joined groups (finding 2)", async () => {
		const scripts = [
			groupsPage([], { end_cursor: null, has_next_page: false }, [
				nonAdminGroup(3),
			]),
		];
		const h = harness({
			streams: ["groups"],
			pages: {
				[ME]: meSnapshot,
				[GROUPS_URL]: { landedUrl: GROUPS_URL, scripts },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 0);
		assert.deepEqual(stateFor(h, "groups"), {
			type: "STATE",
			stream: "groups",
			cursor: {},
		});
	});

	it("takes the FRIENDS section's list over a smaller list of friends elsewhere (finding 5)", async () => {
		const full = friendsPage(0, { end_cursor: null, has_next_page: false });
		const fullItems = ((full.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const family = friendsPage(7000, {
			end_cursor: null,
			has_next_page: false,
		});
		const familyItems = ((family.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		familyItems.edges = (familyItems.edges as unknown[]).slice(0, 1);
		const scripts = [
			preloaded("adp_f", {
				data: {
					user: {
						timeline_nav_app_sections: {
							edges: [
								{
									node: {
										section_type: "FRIENDS",
										collection: {
											id: "YXBwX2NvbGxlY3Rpb246MQ==",
											pageItems: fullItems,
										},
									},
								},
							],
						},
						family_members: { id: "family", pageItems: familyItems },
					},
				},
			}),
		];
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 3);
	});

	it("accepts an empty final continuation of the joined-groups list as its end (finding 6)", async () => {
		const scripts = [
			groupsPage([joinedGroup(1)], { end_cursor: "g1", has_next_page: true }),
		];
		const h = harness({
			streams: ["groups"],
			pages: {
				[ME]: meSnapshot,
				[GROUPS_URL]: { landedUrl: GROUPS_URL, scripts },
			},
			captured: [
				{
					friendlyName: "GroupsCometAllJoinedGroupsSectionPaginationQuery",
					docId: "7777777777",
					variables: { count: 20, cursor: "g1", scale: 2 },
					asbdId: null,
				},
			],
			replies: [
				response({
					data: {
						viewer: {
							all_joined_groups: {
								tab_groups_list: {
									edges: [],
									page_info: { end_cursor: null, has_next_page: false },
								},
							},
						},
					},
				}),
			],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 1);
		assert.deepEqual(stateFor(h, "groups"), {
			type: "STATE",
			stream: "groups",
			cursor: {},
		});
	});

	it("does not blame the selected list for an error on another list with the same key (finding 7)", async () => {
		const friends = friendsPage(0, { end_cursor: null, has_next_page: false });
		const items = ((friends.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const page = {
			data: {
				node: { id: "collection", pageItems: items },
				recommendations: { id: "recs", pageItems: { edges: [{ node: null }] } },
			},
			errors: [
				{
					message: "field error",
					severity: "ERROR",
					path: ["recommendations", "pageItems", "edges", 0, "node", "title"],
				},
			],
		};
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [preloaded("adp_f", page)],
				},
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 3);
	});
});

describe("review round 3", () => {
	it("pages a joined-groups list on the mobile host with the query looked up by its exact name", async () => {
		const scripts = [
			groupsPage([joinedGroup(1)], { end_cursor: "g1", has_next_page: true }),
		];
		const h = harness({
			streams: ["groups"],
			pages: {
				[ME]: meSnapshot,
				[GROUPS_URL]: { landedUrl: GROUPS_URL, scripts },
			},
			moduleDocIds: {
				GroupsCometAllJoinedGroupsSectionPaginationQuery: "7777777777",
			},
			replies: [
				response({
					data: {
						viewer: {
							all_joined_groups: {
								tab_groups_list: {
									edges: [joinedGroup(2)],
									page_info: { end_cursor: "g2", has_next_page: false },
								},
							},
						},
					},
				}),
			],
		});
		h.services.observesRequests = false;
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.deepEqual(
			h.records.map((record) => record.data.id),
			["1", "2"],
		);
		assert.equal(
			h.calls[0]?.friendlyName,
			"GroupsCometAllJoinedGroupsSectionPaginationQuery",
		);
		assert.equal(
			(JSON.parse(h.calls[0]?.variables ?? "{}") as JsonRecord).cursor,
			"g1",
		);
		assert.deepEqual(stateFor(h, "groups"), {
			type: "STATE",
			stream: "groups",
			cursor: {},
		});
	});

	it("does not complete the friends list from an unrelated list that shares its key and parent key (P1)", async () => {
		const first = friendsPage(0, { end_cursor: "c1", has_next_page: true });
		const items = ((first.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const scripts = [
			preloaded("adp_f", {
				data: {
					user: {
						timeline_nav_app_sections: {
							edges: [
								{
									node: {
										section_type: "FRIENDS",
										collection: {
											id: "YXBwX2NvbGxlY3Rpb246MQ==",
											pageItems: items,
										},
									},
								},
							],
						},
					},
				},
			}),
		];
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts },
			},
			captured: [FRIENDS_OP],
			replies: [
				response({
					data: {
						user: {
							family: {
								collection: {
									pageItems: {
										edges: [],
										page_info: { end_cursor: null, has_next_page: false },
									},
								},
							},
						},
					},
				}),
			],
		});
		await collectFacebook(h.ctx, h.services);
		assert.equal(h.failures[0]?.stream, "friends");
		assert.equal(stateFor(h, "friends"), undefined);
	});

	it("does not blame the chosen list for an error at the same nested path in another section (finding 7)", async () => {
		const friends = friendsPage(0, { end_cursor: null, has_next_page: false });
		const items = ((friends.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const page = {
			data: {
				user: {
					timeline_nav_app_sections: {
						edges: [
							{
								node: {
									section_type: "FRIENDS",
									collection: {
										id: "YXBwX2NvbGxlY3Rpb246MQ==",
										pageItems: items,
									},
								},
							},
							{
								node: {
									section_type: "PHOTOS",
									collection: {
										id: "photos",
										pageItems: { edges: [{ node: null }] },
									},
								},
							},
						],
					},
				},
			},
			errors: [
				{
					message: "field error",
					severity: "ERROR",
					path: [
						"user",
						"timeline_nav_app_sections",
						"edges",
						1,
						"node",
						"collection",
						"pageItems",
						"edges",
						0,
						"node",
						"title",
					],
				},
			],
		};
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [preloaded("adp_f", page)],
				},
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 3);
	});

	it("still fails the chosen list for an error at its own position (finding 7)", async () => {
		const friends = friendsPage(0, { end_cursor: null, has_next_page: false });
		const items = ((friends.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const page = {
			data: {
				user: {
					timeline_nav_app_sections: {
						edges: [
							{
								node: {
									section_type: "FRIENDS",
									collection: {
										id: "YXBwX2NvbGxlY3Rpb246MQ==",
										pageItems: items,
									},
								},
							},
						],
					},
				},
			},
			errors: [
				{
					message: "field error",
					severity: "ERROR",
					path: [
						"user",
						"timeline_nav_app_sections",
						"edges",
						0,
						"node",
						"collection",
						"pageItems",
						"edges",
						0,
						"node",
						"title",
					],
				},
			],
		};
		const h = harness({
			streams: ["friends"],
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [preloaded("adp_f", page)],
				},
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.match(
			h.failures[0]?.message ?? "",
			/Facebook reported errors on 1 item/,
		);
	});
});

function ownershipFriendsNode(
	shift: number,
	pageInfo: { end_cursor: string | null; has_next_page: boolean },
): JsonRecord {
	const page = friendsPage(shift, pageInfo);
	const node = asRecord(asRecord(page.data)?.node);
	assert.ok(node);
	return node;
}

function ownershipFriendsHarness(
	scripts: string[],
	replies: PageGraphqlResult[],
): Harness {
	return harness({
		streams: ["friends"],
		pages: {
			[ME]: meSnapshot,
			[FRIENDS_URL]: { landedUrl: FRIENDS_URL, scripts },
		},
		captured: [FRIENDS_OP],
		replies,
	});
}

function assertNoCompletion(h: Harness, stream: string): void {
	assert.equal(stateFor(h, stream), undefined);
	assert.equal(
		h.emitted.some(
			(entry) =>
				entry.type === "DETAIL_COVERAGE" &&
				asRecord(entry.message)?.stream === stream,
		),
		false,
	);
}

describe("read ownership regressions", () => {
	for (const reversed of [false, true]) {
		it(`selects FRIENDS before collapsing equal first edges (reversed=${reversed})`, async () => {
			const friends = ownershipFriendsNode(0, {
				end_cursor: "c1",
				has_next_page: true,
			});
			const family = ownershipFriendsNode(0, {
				end_cursor: null,
				has_next_page: false,
			});
			family.id = "family";
			const scripts = [
				preloaded("friends", {
					data: { user: { section_type: "FRIENDS", collection: friends } },
				}),
				preloaded("family", {
					data: { user: { section_type: "FAMILY", collection: family } },
				}),
			];
			if (reversed) scripts.reverse();
			const h = ownershipFriendsHarness(scripts, [
				response(friendsPage(1000, { end_cursor: null, has_next_page: false })),
			]);
			await collectFacebook(h.ctx, h.services);
			assert.deepEqual(h.failures, []);
			assert.equal(h.calls.length, 1);
			assert.equal(JSON.parse(h.calls[0]?.variables ?? "{}").cursor, "c1");
			assert.equal(h.records.length, 6);
			assert.ok(stateFor(h, "friends"));
			const coverage = h.emitted.find(
				(entry) => entry.type === "DETAIL_COVERAGE",
			);
			assert.equal(asRecord(coverage?.message)?.considered, 6);
		});

		it(`rejects contradictory pagination for the same collection (reversed=${reversed})`, async () => {
			const scripts = [
				preloaded("ongoing", {
					data: {
						node: ownershipFriendsNode(0, {
							end_cursor: "c1",
							has_next_page: true,
						}),
					},
				}),
				preloaded("terminal", {
					data: {
						node: ownershipFriendsNode(0, {
							end_cursor: null,
							has_next_page: false,
						}),
					},
				}),
			];
			if (reversed) scripts.reverse();
			const h = ownershipFriendsHarness(scripts, []);
			await collectFacebook(h.ctx, h.services);
			assert.equal(h.failures.length, 1);
			assert.match(h.failures[0]?.message ?? "", /^facebook_shape_changed/);
			assert.equal(h.records.length, 0);
			assert.equal(h.calls.length, 0);
			assertNoCompletion(h, "friends");
		});
	}

	it("keeps equivalent preloads as one complete walk", async () => {
		const first = {
			data: {
				node: ownershipFriendsNode(0, {
					end_cursor: "c1",
					has_next_page: true,
				}),
			},
		};
		const h = ownershipFriendsHarness(
			[preloaded("first", first), preloaded("copy", structuredClone(first))],
			[response(friendsPage(1000, { end_cursor: null, has_next_page: false }))],
		);
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 6);
		assert.equal(h.calls.length, 1);
		assert.ok(stateFor(h, "friends"));
	});

	for (const difference of [
		"owner",
		"path",
		"section",
		"cursor",
		"missing page_info",
	]) {
		it(`does not deduplicate equal edges across different ${difference}`, async () => {
			const first = ownershipFriendsNode(0, {
				end_cursor: "c1",
				has_next_page: false,
			});
			const other = structuredClone(first);
			const items = asRecord(other.pageItems);
			assert.ok(items);
			if (difference === "owner") other.id = "another-collection";
			if (difference === "cursor")
				items.page_info = { end_cursor: "c2", has_next_page: false };
			if (difference === "missing page_info") delete items.page_info;
			const firstData = { node: first };
			const otherData =
				difference === "path"
					? { another: other }
					: {
							node:
								difference === "section"
									? { ...other, section_type: "FAMILY" }
									: other,
						};
			const h = ownershipFriendsHarness(
				[
					preloaded("first", { data: firstData }),
					preloaded("other", { data: otherData }),
				],
				[],
			);
			await collectFacebook(h.ctx, h.services);
			assert.equal(h.failures.length, 1);
			assert.equal(h.records.length, 0);
			assertNoCompletion(h, "friends");
		});
	}

	for (const field of [
		["profile_intro_card"],
		["profile_intro_card", "bio"],
		["profile_intro_card", "bio", "text"],
		["profile_intro_card", "context_items"],
		["profile_intro_card", "context_items", "nodes", 0, "title", "text"],
	]) {
		it(`refuses a failed profile read at ${field.join(".")} while retaining friends`, async () => {
			const profile = {
				data: {
					user: { profile_intro_card: { bio: null, context_items: null } },
				},
				errors: [{ message: "field error", path: ["user", ...field] }],
			};
			const h = harness({
				streams: ["profile", "friends"],
				pages: {
					[ME]: {
						...meSnapshot,
						scripts: [VIEWER_SCRIPT, preloaded("profile", profile)],
					},
					[FRIENDS_URL]: {
						landedUrl: FRIENDS_URL,
						scripts: [
							preloaded(
								"friends",
								friendsPage(0, { end_cursor: null, has_next_page: false }),
							),
						],
					},
				},
				replies: [],
			});
			await collectFacebook(h.ctx, h.services);
			assert.equal(h.failures.length, 1);
			assert.equal(h.failures[0]?.stream, "profile");
			assert.match(
				h.failures[0]?.message ?? "",
				/^facebook_list_not_proven_complete/,
			);
			assert.equal(
				h.records.filter((record) => record.stream === "profile").length,
				0,
			);
			assertNoCompletion(h, "profile");
			assert.equal(
				h.records.filter((record) => record.stream === "friends").length,
				3,
			);
			assert.ok(stateFor(h, "friends"));
		});
	}

	for (const contextItems of [null, { nodes: [] }]) {
		it(`accepts legitimate empty profile fields (${contextItems === null ? "null" : "empty"})`, async () => {
			const h = harness({
				streams: ["profile"],
				pages: {
					[ME]: {
						...meSnapshot,
						scripts: [
							VIEWER_SCRIPT,
							preloaded("profile", {
								data: {
									user: {
										profile_intro_card: {
											bio: null,
											context_items: contextItems,
										},
									},
								},
							}),
						],
					},
				},
				replies: [],
			});
			await collectFacebook(h.ctx, h.services);
			assert.deepEqual(h.failures, []);
			assert.equal(h.records.length, 1);
			assert.equal(h.records[0]?.data.bio, null);
			assert.deepEqual(h.records[0]?.data.intro, []);
		});
	}

	it("keeps healthy intro text when an error hits a title field the intro never reads", async () => {
		const h = harness({
			streams: ["profile"],
			pages: {
				[ME]: {
					...meSnapshot,
					scripts: [
						VIEWER_SCRIPT,
						preloaded("profile", {
							data: {
								user: {
									profile_intro_card: {
										bio: { text: "Healthy bio" },
										context_items: {
											nodes: [
												{ title: { text: "Healthy intro", ranges: null } },
											],
										},
									},
								},
							},
							errors: [
								{
									message: "field error",
									path: [
										"user",
										"profile_intro_card",
										"context_items",
										"nodes",
										0,
										"title",
										"ranges",
									],
								},
							],
						}),
					],
				},
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records[0]?.data.bio, "Healthy bio");
		assert.deepEqual(h.records[0]?.data.intro, ["Healthy intro"]);
	});

	it("isolates profile errors by payload, field and list position", async () => {
		const h = harness({
			streams: ["profile"],
			pages: {
				[ME]: {
					...meSnapshot,
					scripts: [
						VIEWER_SCRIPT,
						preloaded("unrelated", {
							data: {},
							errors: [
								{
									message: "field error",
									path: ["users", 0, "profile_intro_card", "bio"],
								},
							],
						}),
						preloaded("profile", {
							data: {
								users: [
									{
										profile_intro_card: {
											bio: { text: "Healthy bio" },
											context_items: {
												nodes: [{ title: { text: "Healthy intro" } }],
											},
										},
									},
								],
							},
							errors: [
								{
									message: "field error",
									path: ["users", 1, "profile_intro_card", "bio"],
								},
								{
									message: "field error",
									path: ["users", 0, "profile_picture"],
								},
								{
									message: "field error",
									path: ["users", 0, "profile_intro_card", "privacy_scope"],
								},
							],
						}),
					],
				},
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records[0]?.data.bio, "Healthy bio");
		assert.deepEqual(h.records[0]?.data.intro, ["Healthy intro"]);
	});

	for (const field of [
		["attached_story"],
		["attached_story", "message"],
		["attached_story", "message", "text"],
	]) {
		it(`does not checkpoint activity with an error at ${field.join(".")}`, async () => {
			const page = loadFixture(ACTIVITY);
			const stories = asRecord(asRecord(page.data)?.node);
			const connection = asRecord(stories?.activity_log_stories);
			assert.ok(connection);
			assert.ok(Array.isArray(connection.edges));
			const first = asRecord(asRecord(connection.edges[0])?.node);
			assert.ok(first);
			first.attached_story = null;
			for (const [index, edge] of connection.edges.entries()) {
				const node = asRecord(asRecord(edge)?.node);
				assert.ok(node);
				node.id = `ownership-activity-${index}`;
			}
			connection.page_info = { end_cursor: null, has_next_page: false };
			page.errors = [
				{
					message: "field error",
					path: ["node", "activity_log_stories", "edges", 0, "node", ...field],
				},
			];
			const url = activityUrl(TIMELINE_VIEWER, "reaction");
			const h = harness({
				streams: ["reactions"],
				pages: {
					[ME]: meSnapshot,
					[url]: { landedUrl: url, scripts: [preloaded("activity", page)] },
				},
				replies: [],
			});
			await collectFacebook(h.ctx, h.services);
			assert.equal(h.failures.length, 1);
			assert.match(
				h.failures[0]?.message ?? "",
				/Facebook reported errors on 1 item/,
			);
			assert.equal(h.records.length, 0);
			assertNoCompletion(h, "reactions");
		});
	}

	it("keeps healthy activity and legitimate null target text with unrelated sibling errors", async () => {
		const page = loadFixture(ACTIVITY);
		const connection = asRecord(
			asRecord(asRecord(page.data)?.node)?.activity_log_stories,
		);
		assert.ok(connection);
		assert.ok(Array.isArray(connection.edges));
		for (const [index, edge] of connection.edges.entries()) {
			const node = asRecord(asRecord(edge)?.node);
			assert.ok(node);
			node.id = `ownership-activity-${index}`;
			node.attached_story =
				index === 0 ? null : { message: { text: "Healthy target" } };
		}
		connection.page_info = { end_cursor: null, has_next_page: false };
		page.errors = [
			{
				message: "field error",
				path: [
					"node",
					"activity_log_stories",
					"edges",
					0,
					"node",
					"attached_story",
					"privacy_scope",
				],
			},
		];
		const url = activityUrl(TIMELINE_VIEWER, "reaction");
		const h = harness({
			streams: ["reactions"],
			pages: {
				[ME]: meSnapshot,
				[url]: { landedUrl: url, scripts: [preloaded("activity", page)] },
			},
			replies: [],
		});
		await collectFacebook(h.ctx, h.services);
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 3);
		assert.equal(h.records[0]?.data.target_text, null);
		assert.equal(h.records[1]?.data.target_text, "Healthy target");
		assert.ok(stateFor(h, "reactions"));
	});
});

describe("resumable list walks", () => {
	const cursorOf = (h: Harness): Record<string, unknown> =>
		(stateFor(h, "friends") as { cursor: Record<string, unknown> }).cursor;
	const continuationsOf = (h: Harness): unknown[] =>
		h.emitted.flatMap((entry) =>
			entry.type === "SKIP_RESULT"
				? [(entry.message as { continuation?: unknown }).continuation]
				: [],
		);
	const runFriends = async (args: {
		budget?: number;
		head?: JsonRecord;
		mode?: "full_refresh";
		replies: (PageGraphqlResult | Error)[];
		state?: Record<string, unknown>;
	}): Promise<Harness> => {
		const head =
			args.head ??
			friendsPage(0, { end_cursor: "cursor-1", has_next_page: true });
		const h = harness({
			streams: ["friends"],
			...(args.mode ? { mode: args.mode } : {}),
			state: args.state ?? {},
			pages: {
				[ME]: meSnapshot,
				[FRIENDS_URL]: {
					landedUrl: FRIENDS_URL,
					scripts: [VIEWER_SCRIPT, preloaded("adp_f", { data: head.data })],
				},
			},
			captured: [FRIENDS_OP],
			replies: args.replies,
		});
		await collectFacebook(h.ctx, h.services, SHORT, args.budget);
		return h;
	};
	/** What DataConnect hands to the next run. */
	const saved = (h: Harness, prior: Record<string, unknown> = {}) =>
		savedState("facebook", {
			messages: h.emitted.map((entry) => entry.message as EmittedMessage),
			prior,
			requested: ["friends"],
		});
	const cursors = (h: Harness): unknown[] =>
		h.calls.map((call) => JSON.parse(call.variables).cursor as unknown);
	const page = (shift: number, next: string | null): PageGraphqlResult =>
		response(
			friendsPage(shift, { end_cursor: next, has_next_page: next !== null }),
		);
	const invalidCursor = () =>
		response({ errors: [{ message: "Invalid cursor" }] });

	it("reads a list of 60 pages in one run, as before the list could resume", async () => {
		const replies = Array.from({ length: 59 }, (_, index) =>
			page(1000 * (index + 1), index === 58 ? null : `cursor-${index + 2}`),
		);
		const h = await runFriends({ replies });
		assert.deepEqual(h.failures, []);
		assert.equal(h.records.length, 180);
		assert.deepEqual(continuationsOf(h), []);
		assert.deepEqual(saved(h), { friends: {} });
	});

	for (const [what, reply] of [
		["a broken connection", () => new Error("fetch failed")],
		["a timeout", () => new Error("facebook_page_timeout: no answer")],
		["a cut-off answer", () => response('{"data":{"node":')],
		["a server error", () => response({}, 503)],
		[
			"a failure on Facebook's side",
			() => response({ errors: [{ message: "Something went wrong" }] }),
		],
		["an answer without the list", () => response({ data: { node: null } })],
	] as const)
		it(`over several runs: ${what} at the saved place does not lose it`, async () => {
			const first = await runFriends({
				budget: 2,
				replies: [page(1000, "cursor-2")],
			});
			const place = saved(first);
			const second = await runFriends({
				budget: 2,
				state: place,
				replies: [reply()],
			});
			assert.equal(second.failures.length, 1);
			assert.deepEqual(cursors(second), ["cursor-2"]);
			assert.ok(!second.emitted.some(({ type }) => type === "STATE"));

			const third = await runFriends({
				budget: 2,
				state: place,
				replies: [page(2000, null)],
			});
			assert.deepEqual(third.failures, []);
			assert.deepEqual(cursors(third), ["cursor-2"]);
			assert.deepEqual(saved(third, place), { friends: {} });
		});

	it("over several runs: a place that Facebook refuses every time is not more to come", async () => {
		const first = await runFriends({
			budget: 3,
			replies: [page(1000, "cursor-2"), page(2000, "cursor-3")],
		});
		const refused = (state: Record<string, unknown>, turn: string) =>
			runFriends({
				budget: 3,
				state,
				replies: [
					invalidCursor(),
					page(0, `again-1-${turn}`),
					page(1000, `again-2-${turn}`),
				],
			});
		// The first time the walk starts again from the top and saves a new place.
		const second = await refused(saved(first), "b");
		assert.deepEqual(second.failures, []);
		assert.equal(continuationsOf(second)[0] !== undefined, true);
		const place = saved(second, saved(first));
		assert.notDeepEqual(place, saved(first));
		// The second time the same pages were read again: no claim of progress.
		const third = await refused(place, "c");
		assert.deepEqual(continuationsOf(third), [undefined]);
		assert.deepEqual(saved(third, place), place);
		// Once a saved place works again, the list goes on from there.
		const fourth = await runFriends({
			budget: 3,
			state: place,
			replies: [page(2000, "cursor-3"), page(3000, "cursor-4")],
		});
		assert.equal(continuationsOf(fourth)[0] !== undefined, true);
		assert.equal(cursorOf(fourth).restarted, undefined);
	});

	it("a full refresh reads from the top and not from the saved place", async () => {
		const first = await runFriends({
			budget: 2,
			replies: [page(1000, "cursor-2")],
		});
		const second = await runFriends({
			budget: 5,
			mode: "full_refresh",
			state: saved(first),
			replies: [page(1000, "cursor-2"), page(2000, null)],
		});
		assert.deepEqual(second.failures, []);
		assert.deepEqual(cursors(second), ["cursor-1", "cursor-2"]);
		assert.equal(second.records.length, 9);
	});

	/** The usual first page with one new friend at its head. */
	const headWithNew = (): JsonRecord => {
		const page = friendsPage(0, {
			end_cursor: "cursor-1",
			has_next_page: true,
		});
		const items = ((page.data as JsonRecord).node as JsonRecord)
			.pageItems as JsonRecord;
		const edges = items.edges as JsonRecord[];
		const fresh = JSON.parse(JSON.stringify(edges[0])) as JsonRecord;
		const node = fresh.node as JsonRecord;
		const inner = node.node as JsonRecord;
		inner.id = String(Number(inner.id) + 9000);
		node.id = `${String(node.id)}-9000`;
		edges.unshift(fresh);
		return page;
	};

	it("drains a long list across budget-limited runs, reading a new head item first", async () => {
		const first = await runFriends({
			budget: 2,
			replies: [
				response(
					friendsPage(1000, { end_cursor: "cursor-2", has_next_page: true }),
				),
			],
		});
		assert.deepEqual(first.failures, []);
		assert.equal(first.calls.length, 1);
		assert.equal(first.records.length, 6);
		// The app may run again by itself: six friends are read and saved.
		assert.deepEqual(continuationsOf(first), [
			{
				boundary: "list items",
				considered: 6,
				covered: 6,
				owner: "runtime",
				remaining: true,
				slice_end: 6,
				slice_start: 0,
			},
		]);
		assert.equal(cursorOf(first).incomplete, true);
		assert.equal(cursorOf(first).next_cursor, "cursor-2");
		assert.ok(cursorOf(first).newest_id);
		assert.ok(!first.emitted.some((entry) => entry.type === "DETAIL_COVERAGE"));

		// A new friend arrives; the head is read first, then the tail resumes.
		const second = await runFriends({
			budget: 2,
			head: headWithNew(),
			state: { friends: cursorOf(first) },
			replies: [
				response(
					friendsPage(2000, { end_cursor: "cursor-3", has_next_page: true }),
				),
			],
		});
		assert.deepEqual(second.failures, []);
		assert.equal(second.calls.length, 1);
		assert.equal(
			JSON.parse(second.calls[0]?.variables ?? "{}").cursor,
			"cursor-2",
		);
		assert.equal(cursorOf(second).incomplete, true);
		assert.equal(cursorOf(second).next_cursor, "cursor-3");
		assert.notEqual(cursorOf(second).newest_id, cursorOf(first).newest_id);

		const third = await runFriends({
			budget: 2,
			head: headWithNew(),
			state: { friends: cursorOf(second) },
			replies: [
				response(friendsPage(3000, { end_cursor: null, has_next_page: false })),
			],
		});
		assert.deepEqual(third.failures, []);
		assert.equal(
			JSON.parse(third.calls[0]?.variables ?? "{}").cursor,
			"cursor-3",
		);
		assert.deepEqual(cursorOf(third), {});
		assert.deepEqual(continuationsOf(third), []);
		assert.ok(!third.emitted.some((entry) => entry.type === "DETAIL_COVERAGE"));
		const ids = new Set(
			[...first.records, ...second.records, ...third.records].map(
				(record) => record.data.id,
			),
		);
		// Every page of the list was copied, including the new head friend.
		assert.equal(ids.size, 13);
	});

	it("saves the new contiguous prefix if the old anchor is beyond one budget", async () => {
		const first = await runFriends({
			budget: 2,
			replies: [
				response(
					friendsPage(1000, { end_cursor: "cursor-2", has_next_page: true }),
				),
			],
		});
		const head = friendsPage(4000, {
			end_cursor: "new-1",
			has_next_page: true,
		});
		const second = await runFriends({
			budget: 2,
			head,
			state: { friends: cursorOf(first) },
			replies: [
				response(
					friendsPage(3000, { end_cursor: "new-2", has_next_page: true }),
				),
			],
		});
		assert.equal(cursorOf(second).next_cursor, "new-2");
		assert.ok(second.emitted.some(({ type }) => type === "SKIP_RESULT"));
		const third = await runFriends({
			budget: 2,
			head,
			state: { friends: cursorOf(second) },
			replies: [
				response(
					friendsPage(2000, { end_cursor: "new-3", has_next_page: true }),
				),
			],
		});
		assert.deepEqual(third.failures, []);
		assert.equal(JSON.parse(third.calls[0]?.variables ?? "{}").cursor, "new-2");
		assert.equal(cursorOf(third).next_cursor, "new-3");
		assert.ok(!third.emitted.some(({ type }) => type === "DETAIL_COVERAGE"));
	});

	it("restarts the tail from the head when Facebook rejects the saved cursor", async () => {
		const first = await runFriends({
			budget: 2,
			replies: [
				response(
					friendsPage(1000, { end_cursor: "cursor-2", has_next_page: true }),
				),
			],
		});
		const second = await runFriends({
			budget: 10,
			state: { friends: cursorOf(first) },
			replies: [
				response({ errors: [{ message: "Invalid cursor" }] }),
				response(
					friendsPage(0, { end_cursor: "cursor-1", has_next_page: true }),
				),
				response(
					friendsPage(1000, { end_cursor: "cursor-2", has_next_page: true }),
				),
				response(friendsPage(2000, { end_cursor: null, has_next_page: false })),
			],
		});
		assert.deepEqual(second.failures, []);
		assert.deepEqual(
			second.calls.map(
				(call) => JSON.parse(call.variables).cursor as string | null,
			),
			["cursor-2", null, "cursor-1", "cursor-2"],
		);
		assert.deepEqual(cursorOf(second), {});
		assert.equal(second.records.length, 9);
	});

	it("still works from an old empty STATE and ignores another account's checkpoint", async () => {
		const states = [
			{ friends: {} },
			{
				friends: {
					v: 1,
					account: "999999",
					scope: "friends",
					next_cursor: "bogus",
					newest_id: "1",
					incomplete: true,
				},
			},
		];
		await Promise.all(
			states.map(async (state) => {
				const h = await runFriends({
					budget: 10,
					state,
					replies: [
						response(
							friendsPage(1000, { end_cursor: null, has_next_page: false }),
						),
					],
				});
				assert.deepEqual(h.failures, []);
				assert.equal(
					JSON.parse(h.calls[0]?.variables ?? "{}").cursor,
					"cursor-1",
				);
				assert.deepEqual(cursorOf(h), {});
				assert.equal(h.records.length, 6);
			}),
		);
	});
});

describe("stream failure recovery directions", () => {
	it("waits for a connector upgrade for an outdated query or explicitly refused operation", () => {
		for (const message of [
			"facebook_query_outdated: saved query is unavailable",
			"facebook_mutation_refused: operation classified as non-read-only",
		]) {
			assert.deepEqual(streamFailureHint(message), {
				action: "retry_on_connector_upgrade",
				retryable: false,
			});
		}
	});

	it("keeps an incomplete or timed-out stream retryable even if details mention an outdated query", () => {
		for (const message of [
			"facebook_list_not_proven_complete: missing terminal evidence",
			"facebook_page_timeout: diagnostic mentioned facebook_query_outdated",
		]) {
			assert.deepEqual(streamFailureHint(message), {
				action: "retry_by_runtime",
				retryable: true,
			});
		}
	});
});
