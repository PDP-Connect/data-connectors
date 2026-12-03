// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { packageRoot } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectYoutubeBrowser } from "./index.ts";
import { collectYoutubeHistoryPageShim } from "./pageshim.ts";
import { validateRecord } from "./schemas.ts";

test("mobile history navigation failure does not claim it read a prefix", async () => {
	const emitted: unknown[] = [];
	const ctx = {
		requested: new Map([["watch_history", {}]]),
		page: {
			goto: async () => {
				throw new Error("invented navigation failure");
			},
		},
		emit: async (message: unknown) => {
			emitted.push(message);
		},
	} as unknown as Parameters<typeof collectYoutubeHistoryPageShim>[0];
	await collectYoutubeHistoryPageShim(ctx);
	assert.deepEqual(emitted, [
		{
			type: "SKIP_RESULT",
			stream: "watch_history",
			reason: "inventory_not_proven_complete",
			message:
				"YouTube mobile history could not be opened. No history was read. Reopen YouTube and retry.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		},
	]);
});

const card =
	'<yt-lockup-view-model class="content-id-abc123XYZ0"><a href="/watch?v=abc123XYZ0"></a><h3 title="Real title"></h3><span aria-label="Go to channel Creator"></span><span class="ytBadgeShapeText">4:30</span></yt-lockup-view-model>';
const pages: Record<string, string> = {
	"/": '<button id="avatar-btn">Account</button><ytd-active-account-header-renderer></ytd-active-account-header-renderer><ytd-multi-page-menu-renderer><ytd-compact-link-renderer><a href="/@owner"><span id="label">Your channel</span></a></ytd-compact-link-renderer></ytd-multi-page-menu-renderer>',
	"/@owner":
		'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1>Owner</h1>',
	"/@owner/about":
		"<ytd-channel-about-metadata-renderer><span>Joined Jan 3, 2020</span><span>1.2K subscribers</span><span>32 videos</span><span>4K views</span></ytd-channel-about-metadata-renderer>",
	"/feed/channels":
		'<ytd-channel-renderer><ytd-channel-name><yt-formatted-string id="text">Creator</yt-formatted-string><badge-shape></badge-shape></ytd-channel-name><a id="main-link" href="/channel/UCcreator"></a><div id="metadata"><span id="video-count">1.2K subscribers</span></div><button aria-label="All notifications"></button></ytd-channel-renderer>',
	"/feed/playlists": '<a href="/playlist?list=PL1">My playlist</a>',
	"/playlist?list=PL1": '<h1 id="title">My playlist</h1>' + card,
	"/playlist?list=LL": card,
	"/playlist?list=WL": card,
	"/feed/history":
		'<button id="avatar-btn">Account</button><ytd-item-section-renderer><ytd-item-section-header-renderer><div id="header"><div id="title">Yesterday</div></div></ytd-item-section-header-renderer><yt-lockup-view-model><a href="/watch?v=abc123XYZ0"></a><h3 title="Real title"></h3><span class="yt-content-metadata-view-model__metadata-text">1.2K views</span></yt-lockup-view-model></ytd-item-section-renderer><script>var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"selected":true,"content":{"sectionListRenderer":{"contents":[{"itemSectionRenderer":{"contents":[{"videoRenderer":{"videoId":"abc123XYZ0"}}]}}]}}}}]}}};</script>',
};

test("routed browser collection emits seven schema-valid streams without a Takeout file", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			if (url.pathname === "/youtubei/v1/browse") {
				await route.fulfill({
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						onResponseReceivedActions: [
							{ appendContinuationItemsAction: { continuationItems: [] } },
						],
					}),
				});
				return;
			}
			const html = pages[`${url.pathname}${url.search}`];
			await route.fulfill({
				status: html ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${html ?? ""}</body></html>`,
			});
		});
		const fastPage = new Proxy(page, {
			get(target, key) {
				if (key === "waitForTimeout") return async () => undefined;
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const streams = [
			"profile",
			"subscriptions",
			"playlists",
			"playlist_items",
			"likes",
			"watch_later",
			"watch_history",
		];
		const records = new Map<string, Record<string, unknown>[]>();
		await collectYoutubeBrowser({
			page: fastPage as never,
			requested: new Map(streams.map((name) => [name, { name }])) as never,
			emitRecord: async (stream, data) => {
				assert.equal(
					validateRecord(stream, data).ok,
					true,
					`${stream}: ${JSON.stringify(data)}`,
				);
				records.set(stream, [...(records.get(stream) ?? []), data]);
			},
			emit: async () => undefined,
			// The routed pages carry no source end evidence, so lists report failures.
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		for (const stream of streams)
			assert.ok(records.get(stream)?.length, stream);
		assert.equal(records.get("profile")?.[0]?.subscriber_count, 1200);
		assert.equal(records.get("subscriptions")?.[0]?.notifications, true);
		assert.equal(
			records.get("subscriptions")?.[0]?.subscriber_count_text,
			"1.2K subscribers",
		);
		assert.equal(records.get("playlist_items")?.[0]?.video_title, "Real title");
		assert.equal(records.get("playlist_items")?.[0]?.duration_text, "4:30");
		assert.equal(records.get("watch_history")?.[0]?.watched_at, undefined);
		assert.equal(
			records.get("watch_history")?.[0]?.watched_date_label,
			"Yesterday",
		);
		assert.equal(records.get("watch_history")?.[0]?.views_text, "1.2K views");
		assert.equal(records.get("watch_history")?.[0]?.position, 0);
	} finally {
		await browser.close();
	}
});

test("browser fixture completes START to RECORD to DONE through the connector protocol", async () => {
	const result = await runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: fileURLToPath(
			new URL("./__fixtures__/protocol.ts", import.meta.url),
		),
		start: { type: "START", scope: { streams: [{ name: "watch_history" }] } },
	});
	const messages = result.messages as Array<{
		type: string;
		stream?: string;
		data?: Record<string, unknown>;
	}>;
	const history = messages.find(
		(message) =>
			message.type === "RECORD" && message.stream === "watch_history",
	);
	assert.ok(history);
	assert.equal(history.data?.video_title, "Real title");
	assert.equal(history.data?.watched_at, undefined);
	assert.equal(messages.filter((message) => message.type === "DONE").length, 1);
});

test("bounded history reports its date precision as unsupported", async () => {
	const result = await runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: fileURLToPath(
			new URL("./__fixtures__/protocol.ts", import.meta.url),
		),
		start: {
			type: "START",
			scope: {
				streams: [
					{
						name: "watch_history",
						time_range: {
							since: "2026-09-22T00:00:00Z",
							until: "2026-09-23T00:00:00Z",
						},
					},
				],
			},
		},
	});
	const records = result.messages.filter(
		(message) =>
			message.type === "RECORD" && message.stream === "watch_history",
	);
	assert.equal(records.length, 0);
	assert.equal(
		result.messages.filter(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.stream === "watch_history" &&
				message.reason === "scope_not_supported",
		).length,
		1,
	);
	assert.equal(
		result.messages.filter((message) => message.type === "DONE").length,
		1,
	);
});

test("history waits for delayed client DOM before recording", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			await route.fulfill({
				contentType: "text/html",
				body: `<html><body><button id="avatar-btn">Account</button><script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<ytd-item-section-renderer><ytd-item-section-header-renderer><div id="header"><div id="title">Sep 22, 2026</div></div></ytd-item-section-header-renderer><yt-lockup-view-model><a href="/watch?v=delayed123"></a><h3 title="Delayed title"></h3></yt-lockup-view-model></ytd-item-section-renderer>'), 75)</script></body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: Record<string, unknown>[] = [];
		const failures: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["watch_history", { name: "watch_history" }],
			]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message as Record<string, unknown>);
			},
			reportStreamFailure: async (stream, _message, options) => {
				failures.push([stream, options]);
			},
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.video_title, "Delayed title");
		// The page shows no end of the list: a stream failure, not a completion.
		assert.deepEqual(failures, [["watch_history", { retryable: true }]]);
		assert.equal(skips.length, 1);
		assert.equal(skips[0]?.type, "STATE");
		assert.equal((skips[0]?.cursor as Record<string, unknown>).complete, false);
	} finally {
		await browser.close();
	}
});

/** A history page that loads 20 more rows when the viewport nears its end. */
function scrollingHistoryPage(pageCount: number, renderLagMs: number): string {
	const ids = (n: number) =>
		Array.from({ length: 20 }, (_, i) =>
			`h${String(n).padStart(2, "0")}v${String(i).padStart(5, "0")}x`.slice(
				0,
				11,
			),
		);
	const lockup = (id: string) => ({
		lockupViewModel: {
			contentId: id,
			contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
		},
	});
	const section = (label: string, list: string[]) => ({
		itemSectionRenderer: {
			header: { itemSectionHeaderRenderer: { title: { simpleText: label } } },
			contents: list.map(lockup),
		},
	});
	const next = (token: string) => ({
		continuationItemRenderer: {
			continuationEndpoint: { continuationCommand: { token } },
		},
	});
	const initial = {
		responseContext: { mainAppWebResponseContext: { loggedOut: false } },
		contents: {
			twoColumnBrowseResultsRenderer: {
				tabs: [
					{
						tabRenderer: {
							selected: true,
							content: {
								sectionListRenderer: {
									contents: [section("Today", ids(0)), next("tok-1")],
								},
							},
						},
					},
				],
			},
		},
	};
	const rows = (list: string[]) =>
		list
			.map(
				(id) =>
					`<yt-lockup-view-model style="display:block;height:120px"><a href="/watch?v=${id}"></a><h3 title="Video ${id}"></h3></yt-lockup-view-model>`,
			)
			.join("");
	const responses = Object.fromEntries(
		Array.from({ length: pageCount - 1 }, (_, i) => {
			const n = i + 1;
			return [
				`tok-${n}`,
				{
					responseContext: initial.responseContext,
					onResponseReceivedActions: [
						{
							appendContinuationItemsAction: {
								continuationItems: [
									section("Yesterday", ids(n)),
									...(n < pageCount - 1 ? [next(`tok-${n + 1}`)] : []),
								],
							},
						},
					],
				},
			];
		}),
	);
	return `<html><body><button id="avatar-btn">Account</button>
<ytd-item-section-renderer><ytd-item-section-header-renderer><div id="header"><div id="title">Today</div></div></ytd-item-section-header-renderer>${rows(ids(0))}</ytd-item-section-renderer>
<ytd-continuation-item-renderer style="display:block;height:50px"></ytd-continuation-item-renderer>
<script>window.ytInitialData = ${JSON.stringify(initial)};
const responses = ${JSON.stringify(responses)};
const rowHtml = ${rows.toString()};
let token = "tok-1", busy = false;
addEventListener("scroll", async () => {
	if (busy || !token || innerHeight + scrollY < document.body.scrollHeight - 1500) return;
	busy = true;
	const body = await (await fetch("/youtubei/v1/browse", { method: "POST", body: JSON.stringify({ continuation: token }) })).json();
	setTimeout(() => {
		const items = body.onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems;
		const loader = document.querySelector("ytd-continuation-item-renderer");
		loader.insertAdjacentHTML("beforebegin", '<ytd-item-section-renderer><ytd-item-section-header-renderer><div id="header"><div id="title">Yesterday</div></div></ytd-item-section-header-renderer>' + rowHtml(items[0].itemSectionRenderer.contents.map((c) => c.lockupViewModel.contentId)) + "</ytd-item-section-renderer>");
		token = items[1]?.continuationItemRenderer.continuationEndpoint.continuationCommand.token ?? null;
		if (!token) loader.remove();
		busy = false;
	}, ${renderLagMs});
});
</script></body></html>`;
}

for (const renderLagMs of [0, 400])
	test(`history read with a condition wait completes with every row (rows render ${renderLagMs} ms after the response)`, async () => {
		const pageCount = 5;
		const html = scrollingHistoryPage(pageCount, renderLagMs);
		const responses = JSON.parse(
			/const responses = (.*);\n/.exec(html)?.[1] ?? "{}",
		);
		const browser = await chromium.launch({ headless: true });
		try {
			const page = await browser.newPage({
				viewport: { width: 1280, height: 900 },
			});
			await page.route("https://www.youtube.com/**", async (route) => {
				const url = new URL(route.request().url());
				if (url.pathname === "/youtubei/v1/browse") {
					const token = JSON.parse(
						route.request().postData() ?? "{}",
					).continuation;
					await new Promise((resolve) => setTimeout(resolve, 200));
					await route.fulfill({
						status: 200,
						contentType: "application/json",
						body: JSON.stringify(responses[token]),
					});
					return;
				}
				await route.fulfill({ contentType: "text/html", body: html });
			});
			const ids = new Set<unknown>();
			let cursor: Record<string, unknown> | null = null;
			const failures: unknown[] = [];
			await collectYoutubeBrowser({
				page: page as never,
				requested: new Map([
					["watch_history", { name: "watch_history" }],
				]) as never,
				emitRecord: async (_stream, data) => {
					ids.add(data.video_id);
				},
				emit: async (message) => {
					const state = message as {
						type: string;
						cursor?: Record<string, unknown>;
					};
					if (state.type === "STATE") cursor = state.cursor ?? null;
				},
				reportStreamFailure: async (stream) => {
					failures.push(stream);
				},
				progress: async () => undefined,
			});
			assert.equal(ids.size, pageCount * 20);
			assert.deepEqual(failures, []);
			assert.equal((cursor as Record<string, unknown> | null)?.complete, true);
		} finally {
			await browser.close();
		}
	});

test("an empty-list message that shows before the list hydrates is read again, not trusted", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			await route.fulfill({
				contentType: "text/html",
				body: `<html><body><button id="avatar-btn">Account</button><ytd-message-renderer>No subscriptions yet</ytd-message-renderer><script>setTimeout(() => { document.querySelector("ytd-message-renderer").remove(); document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(pages["/feed/channels"])}); }, 500)</script></body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["subscriptions", { name: "subscriptions" }],
			]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async () => undefined,
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.channel_title, "Creator");
	} finally {
		await browser.close();
	}
});

test("scrubbed live subscription DOM scrolls its app container and reports missing end evidence", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		const html = readFileSync(
			new URL(
				"./__fixtures__/real-shape/subscriptions-before-scroll.html",
				import.meta.url,
			),
			"utf8",
		);
		await page.route("https://www.youtube.com/**", async (route) => {
			await route.fulfill({ contentType: "text/html", body: html });
		});
		const records: Record<string, unknown>[] = [];
		const failures: string[] = [];
		const messages: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["subscriptions", { name: "subscriptions" }],
			]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				messages.push(message as Record<string, unknown>);
			},
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
			progress: async () => undefined,
		});
		const scrollTop = await page.evaluate(
			() => document.querySelector(".ytd-app")?.scrollTop ?? 0,
		);
		assert.equal(records.length, 4);
		assert.ok(scrollTop > 0, "the captured YouTube app container was scrolled");
		assert.deepEqual(failures, ["subscriptions"]);
		assert.equal(
			messages.some((message) => message.type === "STATE"),
			false,
		);
		assert.equal(
			await page.locator("ytd-continuation-item-renderer").count(),
			0,
		);
		const afterScrollPage = await browser.newPage();
		await afterScrollPage.setContent(
			readFileSync(
				new URL(
					"./__fixtures__/real-shape/subscriptions-after-scroll.html",
					import.meta.url,
				),
				"utf8",
			),
		);
		assert.equal(
			await afterScrollPage.locator("ytd-channel-renderer").count(),
			records.length,
		);
	} finally {
		await browser.close();
	}
});

test("scrubbed live playlist DOM accepts modern lockups before scrolling", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		const html = readFileSync(
			new URL(
				"./__fixtures__/real-shape/playlist-index-before-scroll.html",
				import.meta.url,
			),
			"utf8",
		);
		await page.route("https://www.youtube.com/**", async (route) => {
			await route.fulfill({ contentType: "text/html", body: html });
		});
		const failures: string[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["playlists", { name: "playlists" }],
				["playlist_items", { name: "playlist_items" }],
			]) as never,
			emitRecord: async () => undefined,
			emit: async () => undefined,
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
			progress: async () => undefined,
		});
		assert.ok(
			(await page.evaluate(
				() => document.querySelector(".ytd-app")?.scrollTop ?? 0,
			)) > 0,
			"the captured YouTube app container was scrolled",
		);
		assert.deepEqual(failures, ["playlists", "playlist_items"]);
		const afterScrollPage = await browser.newPage();
		await afterScrollPage.setContent(
			readFileSync(
				new URL(
					"./__fixtures__/real-shape/playlist-index-after-scroll.html",
					import.meta.url,
				),
				"utf8",
			),
		);
		assert.equal(
			await afterScrollPage.locator("yt-lockup-view-model").count(),
			2,
		);
	} finally {
		await browser.close();
	}
});

test("current empty lockup playlist index, liked message and subscription data complete without stream failures", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		const fixture = (name: string) =>
			readFileSync(
				new URL(`./__fixtures__/real-shape/${name}`, import.meta.url),
				"utf8",
			);
		const pages: Record<string, string> = {
			"/feed/playlists": fixture("playlist-index-builtins-only.html"),
			"/playlist?list=LL": fixture("liked-videos-empty-tab.html"),
			"/feed/channels": fixture("subscriptions-four-source-items.html"),
		};
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			const html = pages[`${url.pathname}${url.search}`];
			await route.fulfill({
				status: html ? 200 : 404,
				contentType: "text/html",
				body: html ?? "",
			});
		});
		const fastPage = new Proxy(page, {
			get(target, key) {
				if (key === "waitForTimeout") return async () => undefined;
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const failures: Array<[string, string]> = [];
		const messages: Array<Record<string, unknown>> = [];
		const subscriptions: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: fastPage as never,
			requested: new Map(
				["playlists", "playlist_items", "likes", "subscriptions"].map(
					(name) => [name, { name }],
				),
			) as never,
			emitRecord: async (stream, data) => {
				if (stream === "subscriptions") subscriptions.push(data);
			},
			emit: async (message) => {
				messages.push(message as Record<string, unknown>);
			},
			reportStreamFailure: async (stream, message) => {
				failures.push([stream, message]);
			},
			progress: async () => undefined,
		});
		assert.deepEqual(failures, []);
		assert.deepEqual(
			messages
				.filter((message) => message.type === "STATE")
				.map((message) => [
					message.stream,
					(message.cursor as Record<string, unknown>).evidence,
				])
				.sort(([a], [b]) => String(a).localeCompare(String(b))),
			[
				["likes", "youtube_page_data_empty"],
				["playlist_items", "youtube_page_data_empty"],
				["playlists", "youtube_page_data_empty"],
			],
		);
		assert.equal(subscriptions.length, 4);
	} finally {
		await browser.close();
	}
});

test("history empty messages without a supported target proof fail honestly", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const run = async (text: string, withTargetList = false) => {
			const page = await browser.newPage();
			await page.route("https://www.youtube.com/**", async (route) => {
				const contents = {
					...(withTargetList
						? { playlistVideoListRenderer: { contents: [] } }
						: {}),
					messageRenderer: { text: { runs: [{ text }] } },
				};
				await route.fulfill({
					contentType: "text/html",
					body: `<html><body><script>var ytInitialData = ${JSON.stringify({ contents })};</script></body></html>`,
				});
			});
			const records: Record<string, unknown>[] = [];
			const messages: Record<string, unknown>[] = [];
			await collectYoutubeBrowser({
				page: page as never,
				requested: new Map([
					["watch_history", { name: "watch_history" }],
				]) as never,
				emitRecord: async (_stream, data) => {
					records.push(data);
				},
				emit: async (message) => {
					messages.push(message as Record<string, unknown>);
				},
				reportStreamFailure: async (stream, message) => {
					messages.push({
						type: "SKIP_RESULT",
						stream,
						reason: "stream_collection_failed",
						message,
					});
				},
				progress: async () => undefined,
			});
			assert.equal(records.length, 0);
			return messages.map((message) => [
				message.type,
				message.stream,
				message.reason,
			]);
		};
		assert.deepEqual(await run("You haven't watched any videos yet"), [
			["SKIP_RESULT", "watch_history", "stream_collection_failed"],
		]);
		assert.deepEqual(await run("You haven't watched any videos yet", true), [
			["SKIP_RESULT", "watch_history", "stream_collection_failed"],
		]);
		assert.deepEqual(await run("Sign in to see your watch history", true), [
			["SKIP_RESULT", "watch_history", "stream_collection_failed"],
		]);
	} finally {
		await browser.close();
	}
});

test("profile waits past a generic h1 shell until channel identity and title arrive", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body =
					'<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>';
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1>Loading</h1><script>setTimeout(() => document.querySelector("h1").textContent = "Real Owner", 500)</script>';
			else if (url.pathname === "/@owner/about")
				body =
					"<ytd-channel-about-metadata-renderer><span>Joined Jan 3, 2020</span><span>1.2K subscribers</span></ytd-channel-about-metadata-renderer>";
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message);
			},
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.title, "Real Owner");
		assert.equal(skips.length, 0);
	} finally {
		await browser.close();
	}
});

test("profile accepts page-header title after empty channel headings", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body =
					'<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>';
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1></h1><h1> </h1><yt-page-header-view-model><div class="yt-page-header-view-model__page-header-title"><h1><span>Real Owner</span></h1></div></yt-page-header-view-model>';
			else if (url.pathname === "/@owner/about")
				body =
					"<ytd-channel-about-metadata-renderer><span>Joined Jan 3, 2020</span><span>1.2K subscribers</span></ytd-channel-about-metadata-renderer>";
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message);
			},
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.title, "Real Owner");
		assert.equal(skips.length, 0);
	} finally {
		await browser.close();
	}
});

test("profile waits past a generic About span shell until fields arrive", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body =
					'<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>';
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1>Real Owner</h1>';
			else if (url.pathname === "/@owner/about")
				body =
					'<ytd-channel-about-metadata-renderer><span>Loading</span></ytd-channel-about-metadata-renderer><script>setTimeout(() => document.querySelector("ytd-channel-about-metadata-renderer").innerHTML = "<span>Joined Jan 3, 2020</span><span>1.2K subscribers</span>", 500)</script>';
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message);
			},
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.subscriber_count, 1200);
		assert.equal(records[0]?.joined_at, "Jan 3, 2020");
		assert.equal(skips.length, 0);
	} finally {
		await browser.close();
	}
});

test("profile reads joined date when About fields are outside legacy renderers", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body =
					'<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>';
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><yt-page-header-view-model><div class="yt-page-header-view-model__page-header-title"><h1><span>Real Owner</span></h1></div></yt-page-header-view-model>';
			else if (url.pathname === "/@owner/about")
				body = "<span>Joined Jan 3, 2020</span><span>32 videos</span>";
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message);
			},
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.title, "Real Owner");
		assert.equal(records[0]?.joined_at, "Jan 3, 2020");
		assert.equal(records[0]?.video_count, null);
		assert.equal(skips.length, 0);
	} finally {
		await browser.close();
	}
});

test("profile emits email-only authenticated accounts without a channel link", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			const body =
				url.pathname === "/"
					? '<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="email">owner@example.com</span></ytd-active-account-header-renderer>'
					: "";
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message);
			},
			progress: async () => undefined,
		});
		assert.deepEqual(skips, []);
		assert.equal(records.length, 1);
		assert.equal(records[0]?.id, "owner@example.com");
		assert.equal(records[0]?.email, "owner@example.com");
		assert.equal(records[0]?.channel_id, null);
		assert.equal(records[0]?.channel_url, null);
		assert.equal(records[0]?.title, null);
	} finally {
		await browser.close();
	}
});

const SWITCH_ACCOUNT_MENU =
	'<ytd-multi-page-menu-renderer><ytd-compact-link-renderer><a id="endpoint"><span id="label">Switch account</span></a></ytd-compact-link-renderer></ytd-multi-page-menu-renderer>';

async function collectProfileWithSwitchView(
	switchView: string,
	handlerOn: "renderer" | "anchor" = "renderer",
) {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body = `<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span><span id="email"></span></ytd-active-account-header-renderer>${SWITCH_ACCOUNT_MENU}<script>document.querySelector(${JSON.stringify(handlerOn === "anchor" ? "a#endpoint" : "ytd-compact-link-renderer")}).addEventListener("click", () => document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(switchView)}))</script>`;
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1>Real Owner</h1>';
			else if (url.pathname === "/@owner/about")
				body =
					"<ytd-channel-about-metadata-renderer><span>Joined Jan 3, 2020</span></ytd-channel-about-metadata-renderer>";
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async () => undefined,
			progress: async () => undefined,
		});
		return records;
	} finally {
		await browser.close();
	}
}

test("profile reads the owner's email from the Switch account view, not other listed accounts", async () => {
	const records = await collectProfileWithSwitchView(
		'<ytd-google-account-header-renderer><yt-formatted-string id="email">owner@example.com</yt-formatted-string></ytd-google-account-header-renderer><ytd-account-item-renderer><span id="email">other@example.com</span></ytd-account-item-renderer>',
	);
	assert.equal(records.length, 1);
	assert.equal(records[0]?.email, "owner@example.com");
	assert.equal(records[0]?.title, "Real Owner");
});

test("profile reads the email when the Switch account click handler is on the nested anchor", async () => {
	const records = await collectProfileWithSwitchView(
		'<ytd-google-account-header-renderer><yt-formatted-string id="email">owner@example.com</yt-formatted-string></ytd-google-account-header-renderer>',
		"anchor",
	);
	assert.equal(records[0]?.email, "owner@example.com");
});

test("profile omits email when the Switch account view does not show one", async () => {
	const records = await collectProfileWithSwitchView(
		'<ytd-google-account-header-renderer><yt-formatted-string id="email"></yt-formatted-string></ytd-google-account-header-renderer>',
	);
	assert.equal(records.length, 1);
	assert.equal("email" in (records[0] ?? {}), false);
	assert.equal(records[0]?.title, "Real Owner");
});

test("profile never reads document-level counts outside About metadata", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body =
					'<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>';
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1>Real Owner</h1>';
			else if (url.pathname === "/@owner/about")
				body =
					"<aside><span>999 views</span><span>77 videos</span></aside><span>Joined Jan 3, 2020</span>";
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		const skips: unknown[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				skips.push(message);
			},
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.joined_at, "Jan 3, 2020");
		assert.equal(records[0]?.view_count, null);
		assert.equal(records[0]?.video_count, null);
		assert.equal(skips.length, 0);
	} finally {
		await browser.close();
	}
});

test("profile ignores channel chrome counts while About metadata is loading", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			let body = "";
			if (url.pathname === "/")
				body =
					'<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>';
			else if (url.pathname === "/@owner")
				body =
					'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1>Real Owner</h1>';
			else if (url.pathname === "/@owner/about")
				body =
					'<span>32 videos</span><ytd-channel-about-metadata-renderer><span>Loading</span></ytd-channel-about-metadata-renderer><script>setTimeout(() => document.querySelector("ytd-channel-about-metadata-renderer").innerHTML = "<span>Joined Jan 3, 2020</span><span>1.2K subscribers</span>", 500)</script>';
			await route.fulfill({
				status: body ? 200 : 404,
				contentType: "text/html",
				body: `<html><body>${body}</body></html>`,
			});
		});
		const records: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async () => undefined,
			progress: async () => undefined,
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.joined_at, "Jan 3, 2020");
		assert.equal(records[0]?.subscriber_count, 1200);
	} finally {
		await browser.close();
	}
});

async function collectRouted(
	pages: Record<string, string>,
	requested: string[],
): Promise<{
	failures: string[];
	states: Array<[unknown, unknown]>;
}> {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			const html = pages[`${url.pathname}${url.search}`];
			await route.fulfill({
				status: html ? 200 : 404,
				contentType: "text/html",
				body: html ?? "",
			});
		});
		const fastPage = new Proxy(page, {
			get(target, key) {
				if (key === "waitForTimeout") return async () => undefined;
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const failures: string[] = [];
		const states: Array<[unknown, unknown]> = [];
		await collectYoutubeBrowser({
			page: fastPage as never,
			requested: new Map(requested.map((name) => [name, { name }])) as never,
			emitRecord: async () => undefined,
			emit: async (message) => {
				const m = message as Record<string, unknown>;
				if (m.type === "STATE")
					states.push([
						m.stream,
						(m.cursor as Record<string, unknown>).evidence,
					]);
			},
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
			progress: async () => undefined,
		});
		return { failures: failures.sort(), states };
	} finally {
		await browser.close();
	}
}

const builtInWatchLaterCard =
	'<yt-lockup-view-model><a href="/playlist?list=WL"><yt-collection-thumbnail-view-model></yt-collection-thumbnail-view-model></a></yt-lockup-view-model>';

test("a rejected page-data message vetoes an otherwise empty playlist index", async () => {
	const data = {
		contents: {
			twoColumnBrowseResultsRenderer: {
				tabs: [
					{
						tabRenderer: {
							selected: true,
							content: {
								sectionListRenderer: {
									contents: [
										{
											itemSectionRenderer: {
												contents: [
													{
														richGridRenderer: {
															contents: [
																{
																	richItemRenderer: {
																		content: {
																			lockupViewModel: {
																				contentId: "WL",
																				contentType:
																					"LOCKUP_CONTENT_TYPE_PLAYLIST",
																			},
																		},
																	},
																},
															],
														},
													},
													{
														messageRenderer: {
															text: {
																simpleText: "Something went wrong. Try again",
															},
														},
													},
												],
											},
										},
									],
								},
							},
						},
					},
				],
			},
		},
	};
	const { failures, states } = await collectRouted(
		{
			"/feed/playlists": `<html><body><button id="avatar-btn"></button>${builtInWatchLaterCard}<script>var ytInitialData = ${JSON.stringify(data)};</script></body></html>`,
		},
		["playlists", "playlist_items"],
	);
	assert.deepEqual(states, []);
	assert.deepEqual(failures, ["playlist_items", "playlists"]);
});

test("a DOM end marker behind a sign-in wall never proves a playlist index empty", async () => {
	const { failures, states } = await collectRouted(
		{
			"/feed/playlists": `<html><body>${builtInWatchLaterCard}<a href="https://accounts.google.com/ServiceLogin">Sign in</a><div id="contents"><div id="message">No more videos</div></div></body></html>`,
		},
		["playlists", "playlist_items"],
	);
	assert.deepEqual(states, []);
	assert.deepEqual(failures, ["playlist_items", "playlists"]);
});

test("a vanished continuation with zero rows never proves a playlist index empty", async () => {
	const { failures, states } = await collectRouted(
		{
			"/feed/playlists": `<html><body><button id="avatar-btn"></button>${builtInWatchLaterCard}<ytd-rich-grid-renderer><ytd-continuation-item-renderer></ytd-continuation-item-renderer></ytd-rich-grid-renderer><script>window.scrollBy = () => document.querySelector("ytd-continuation-item-renderer")?.remove();</script></body></html>`,
		},
		["playlists", "playlist_items"],
	);
	assert.deepEqual(states, []);
	assert.deepEqual(failures, ["playlist_items", "playlists"]);
});

test("a DOM end marker with zero rows never proves subscriptions empty", async () => {
	const { failures, states } = await collectRouted(
		{
			"/feed/channels":
				'<html><body><button id="avatar-btn"></button><div id="contents"><ytd-message-renderer><div id="message">No more videos</div></ytd-message-renderer></div></body></html>',
		},
		["subscriptions"],
	);
	assert.deepEqual(states, []);
	assert.deepEqual(failures, ["subscriptions"]);
});
