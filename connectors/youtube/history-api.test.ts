// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { readHistoryApiPage } from "./history-api.ts";

// Synthetic browse payloads in the shapes YouTube's history list uses.
const lockup = (id: string, title = `Video ${id}`) => ({
	lockupViewModel: {
		contentId: id,
		contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
		contentImage: {
			thumbnailViewModel: {
				image: { sources: [{ url: `https://i.ytimg.com/vi/${id}/hq.jpg` }] },
				overlays: [
					{
						thumbnailOverlayBadgeViewModel: {
							thumbnailBadges: [{ thumbnailBadgeViewModel: { text: "4:30" } }],
						},
					},
				],
			},
		},
		metadata: {
			lockupMetadataViewModel: {
				title: { content: title },
				metadata: {
					contentMetadataViewModel: {
						metadataRows: [
							{
								metadataParts: [
									{
										text: {
											content: "Creator",
											commandRuns: [
												{
													onTap: {
														innertubeCommand: {
															browseEndpoint: {
																browseId: "UCcreator",
																canonicalBaseUrl: "/@creator",
															},
														},
													},
												},
											],
										},
									},
								],
							},
							{ metadataParts: [{ text: { content: "1.2K views" } }] },
						],
					},
				},
			},
		},
	},
});
const videoRenderer = (id: string) => ({
	videoRenderer: {
		videoId: id,
		title: { runs: [{ text: `Old ${id}` }] },
		ownerText: {
			runs: [
				{
					text: "Owner",
					navigationEndpoint: {
						browseEndpoint: { canonicalBaseUrl: "/@owner" },
					},
				},
			],
		},
		lengthText: { simpleText: "1:02" },
		viewCountText: { simpleText: "7 views" },
		descriptionSnippet: { runs: [{ text: "Snippet" }] },
		thumbnail: {
			thumbnails: [
				{ url: "https://i.ytimg.com/a.jpg" },
				{ url: "https://i.ytimg.com/b.jpg" },
			],
		},
	},
});
const section = (label: string, contents: unknown[]) => ({
	itemSectionRenderer: {
		header: { itemSectionHeaderRenderer: { title: { simpleText: label } } },
		contents,
	},
});
const next = (token: string) => ({
	continuationItemRenderer: {
		continuationEndpoint: { continuationCommand: { token } },
	},
});
const signedIn = {
	responseContext: { mainAppWebResponseContext: { loggedOut: false } },
};
const initialData = (items: unknown[]) => ({
	...signedIn,
	contents: {
		twoColumnBrowseResultsRenderer: {
			tabs: [
				{
					tabRenderer: {
						selected: true,
						content: { sectionListRenderer: { contents: items } },
					},
				},
			],
		},
	},
});
const continuation = (items: unknown[], context = signedIn) => ({
	...context,
	onResponseReceivedActions: [
		{ appendContinuationItemsAction: { continuationItems: items } },
	],
});

type Call = {
	url: string;
	init: RequestInit & { headers: Record<string, string> };
};

async function inPage<T>(
	globals: {
		ytInitialData?: unknown;
		ytcfg?: unknown;
		cookie?: string;
		respond?: (call: Call) => Response | Promise<Response>;
	},
	run: () => Promise<T>,
): Promise<{ value: T; calls: Call[] }> {
	const calls: Call[] = [];
	const g = globalThis as Record<string, unknown>;
	const saved = {
		window: g.window,
		document: g.document,
		location: g.location,
		fetch: g.fetch,
	};
	g.window = { ytInitialData: globals.ytInitialData, ytcfg: globals.ytcfg };
	g.document = { cookie: globals.cookie ?? "" };
	g.location = { origin: "https://www.youtube.com" };
	g.fetch = async (url: string, init: Call["init"]) => {
		calls.push({ url, init });
		return globals.respond
			? globals.respond({ url, init })
			: new Response("{}");
	};
	try {
		return { value: await run(), calls };
	} finally {
		Object.assign(g, saved);
	}
}

const ytcfg = (data: Record<string, unknown>) => ({
	get: (key: string) => data[key],
});
const config = ytcfg({
	INNERTUBE_CONTEXT: {
		client: {
			clientName: "WEB",
			clientVersion: "2.20261201",
			visitorData: "visitor",
		},
	},
	INNERTUBE_API_KEY: "synthetic-key",
	INNERTUBE_CONTEXT_CLIENT_NAME: 1,
	INNERTUBE_CLIENT_VERSION: "2.20261201",
	SESSION_INDEX: 0,
});

test("history bootstrap reads rows and the next token from page data", async () => {
	const { value } = await inPage(
		{
			ytInitialData: initialData([
				section("Today", [lockup("aaaaaaaaaaa"), videoRenderer("bbbbbbbbbbb")]),
				next("t1"),
			]),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.equal(value.ok, true);
	assert.equal(value.signedIn, true);
	assert.equal(value.videoItems, 2);
	assert.deepEqual(
		value.rows.map((row) => [row.video_id, row.watched_date_label]),
		[
			["aaaaaaaaaaa", "Today"],
			["bbbbbbbbbbb", "Today"],
		],
	);
	assert.deepEqual(value.rows[0], {
		video_id: "aaaaaaaaaaa",
		video_url: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
		video_title: "Video aaaaaaaaaaa",
		channel_title: "Creator",
		channel_url: "https://www.youtube.com/@creator",
		duration_text: "4:30",
		thumbnail_url: "https://i.ytimg.com/vi/aaaaaaaaaaa/hq.jpg",
		watched_date_label: "Today",
		views_text: "1.2K views",
		description: null,
	});
	assert.equal(value.rows[1]?.description, "Snippet");
	assert.equal(value.rows[1]?.thumbnail_url, "https://i.ytimg.com/b.jpg");
	assert.equal(value.evidence?.recognized, true);
	assert.equal(value.evidence?.hasContinuation, true);
	assert.equal(value.evidence?.nextContinuation, "t1");
});

test("history rows carry the language their day headings are in", async () => {
	const { value } = await inPage(
		{
			ytInitialData: initialData([section("Heute", [lockup("aaaaaaaaaaa")])]),
			ytcfg: ytcfg({ INNERTUBE_CONTEXT: { client: { hl: "de" } } }),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.equal(value.rows[0]?.watched_date_label, "Heute");
	assert.equal(value.rows[0]?.watched_date_locale, "de");
});

test("a history continuation is the page's own signed-in browse request, and its last page has no next token", async () => {
	const { value, calls } = await inPage(
		{
			ytcfg: config,
			cookie: "PREF=x; SAPISID=sap-secret; __Secure-3PAPISID=sap3-secret",
			respond: () =>
				Response.json(
					continuation([section("Yesterday", [lockup("ccccccccccc")])]),
				),
		},
		() =>
			readHistoryApiPage({ mode: "continue", token: "t1", timeoutMs: 1000 }),
	);
	assert.equal(calls.length, 1);
	const [call] = calls;
	assert.equal(
		call?.url,
		"https://www.youtube.com/youtubei/v1/browse?prettyPrint=false&key=synthetic-key",
	);
	assert.equal(call?.init.method, "POST");
	assert.equal(call?.init.credentials, "include");
	assert.deepEqual(JSON.parse(String(call?.init.body)), {
		context: {
			client: {
				clientName: "WEB",
				clientVersion: "2.20261201",
				visitorData: "visitor",
			},
		},
		continuation: "t1",
	});
	const auth = call?.init.headers.authorization ?? "";
	const match =
		/^SAPISIDHASH (\d+)_([0-9a-f]{40}) SAPISID3PHASH \1_([0-9a-f]{40})$/.exec(
			auth,
		);
	assert.ok(match, auth);
	const sha1 = (secret: string) =>
		createHash("sha1")
			.update(`${match[1]} ${secret} https://www.youtube.com`)
			.digest("hex");
	assert.equal(match[2], sha1("sap-secret"));
	assert.equal(match[3], sha1("sap3-secret"));
	assert.equal(call?.init.headers["x-goog-authuser"], "0");
	assert.equal(call?.init.headers["x-youtube-client-name"], "1");
	assert.equal(call?.init.headers["x-goog-visitor-id"], "visitor");
	assert.equal(value.ok, true);
	assert.equal(value.signedIn, true);
	assert.deepEqual(
		value.rows.map((row) => [row.video_id, row.watched_date_label]),
		[["ccccccccccc", "Yesterday"]],
	);
	assert.equal(value.evidence?.recognized, true);
	assert.equal(value.evidence?.hasContinuation, false);
});

test("a history page accounts for video entries it could not parse and skips Shorts shelves", async () => {
	const { value } = await inPage(
		{
			ytInitialData: initialData([
				section("Today", [
					lockup("aaaaaaaaaaa"),
					{ lockupViewModel: { contentType: "LOCKUP_CONTENT_TYPE_VIDEO" } },
					{ reelShelfRenderer: {} },
				]),
			]),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.equal(value.videoItems, 2);
	assert.equal(value.rows.length, 1);
	assert.equal(value.skippedItems, 1);
});

for (const [name, globals, failure, signedInResult] of [
	[
		"a signed-out response",
		{
			ytcfg: config,
			cookie: "SAPISID=s",
			respond: () =>
				Response.json(
					continuation([], {
						responseContext: { mainAppWebResponseContext: { loggedOut: true } },
					}),
				),
		},
		null,
		false,
	],
	[
		"a response with no sign-in context",
		{
			ytcfg: config,
			cookie: "SAPISID=s",
			respond: () => Response.json({ onResponseReceivedActions: [] }),
		},
		null,
		false,
	],
	["no client config", { cookie: "SAPISID=s" }, "no_client_config", false],
	[
		"no sign-in cookie",
		{ ytcfg: config, cookie: "PREF=x" },
		"no_sign_in_cookie",
		false,
	],
	[
		"an HTTP error",
		{
			ytcfg: config,
			cookie: "SAPISID=s",
			respond: () => new Response("no", { status: 401 }),
		},
		"http_status",
		false,
	],
	[
		"a non-JSON body",
		{
			ytcfg: config,
			cookie: "SAPISID=s",
			respond: () => new Response("<html>"),
		},
		"not_json",
		false,
	],
	[
		"a network error",
		{
			ytcfg: config,
			cookie: "SAPISID=s",
			respond: () => {
				throw new TypeError("network");
			},
		},
		"fetch_threw",
		false,
	],
] as const) {
	test(`a history continuation is not proof after ${name}`, async () => {
		const { value } = await inPage(globals as never, () =>
			readHistoryApiPage({ mode: "continue", token: "t1", timeoutMs: 1000 }),
		);
		assert.equal(value.failure, failure);
		assert.equal(value.ok, failure === null);
		assert.equal(value.signedIn, signedInResult);
	});
}

test("a history continuation that outlasts its deadline is a timeout", async () => {
	const { value } = await inPage(
		{
			ytcfg: config,
			cookie: "SAPISID=s",
			respond: ({ init }) =>
				new Promise((_, reject) =>
					init.signal?.addEventListener("abort", () =>
						reject(new Error("aborted")),
					),
				),
		},
		() => readHistoryApiPage({ mode: "continue", token: "t1", timeoutMs: 10 }),
	);
	assert.equal(value.failure, "timeout");
});

test("history video entries outside a dated section are counted, so the walk cannot call them read", async () => {
	const grid = (items: unknown[]) => ({
		richGridRenderer: { contents: items },
	});
	const richItem = (inner: unknown) => ({
		richItemRenderer: { content: inner },
	});
	const unsectioned = await inPage(
		{
			ytInitialData: initialData([
				grid([videoRenderer("ddddddddddd"), videoRenderer("eeeeeeeeeee")]),
			]),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.equal(unsectioned.value.ok, true);
	assert.equal(unsectioned.value.videoItems, 2);
	assert.equal(unsectioned.value.rows.length, 0);

	// A wrapper and the video inside it are one entry, and Shorts outside a
	// section are skipped, not counted as videos.
	const wrapped = await inPage(
		{
			ytInitialData: initialData([
				grid([
					richItem(videoRenderer("fffffffffff")),
					richItem(lockup("ggggggggggg")),
					{ shortsLockupViewModel: { entityId: "short" } },
					{ reelItemRenderer: { videoId: "hhhhhhhhhhh" } },
				]),
			]),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.equal(wrapped.value.videoItems, 2);
	assert.equal(wrapped.value.skippedItems, 2);
	assert.equal(wrapped.value.rows.length, 0);

	const mixed = await inPage(
		{
			ytInitialData: initialData([
				section("Today", [lockup("aaaaaaaaaaa")]),
				grid([videoRenderer("bbbbbbbbbbb")]),
			]),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.equal(mixed.value.videoItems, 2);
	assert.deepEqual(
		mixed.value.rows.map((row) => row.video_id),
		["aaaaaaaaaaa"],
	);
});

test("history page retains source positions around an unreadable video", async () => {
	const { value } = await inPage(
		{
			ytInitialData: initialData([
				section("Today", [
					lockup("aaaaaaaaaaa"),
					videoRenderer("invalid"),
					videoRenderer("bbbbbbbbbbb"),
				]),
				next("t1"),
			]),
		},
		() => readHistoryApiPage({ mode: "bootstrap" }),
	);
	assert.deepEqual(
		value.rows.map((row) => row.video_id),
		["aaaaaaaaaaa", "bbbbbbbbbbb"],
	);
	assert.equal(value.videoItems, 3);
	assert.deepEqual(value.rowPositions, [0, 2]);
});
