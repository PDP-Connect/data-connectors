// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { packageRoot } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectYoutubeBrowser } from "./index.ts";
import { collectYoutubeHistoryPageShim } from "./pageshim.ts";
import { validateRecord } from "./schemas.ts";

/** The fixtures' key for an address: the path and query without the language. */
function pageKey(url: URL): string {
	const plain = new URL(url);
	assert.equal(plain.searchParams.get("hl") ?? "en", "en");
	plain.searchParams.delete("hl");
	return `${plain.pathname}${plain.search}`;
}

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

test("mobile history saves only the rows before an unreadable row and reads no later page", async () => {
	const output: Record<string, unknown>[] = [];
	const records: Record<string, unknown>[] = [];
	const tokens: string[] = [];
	const record = (id: string) => ({
		video_id: id,
		video_url: `https://www.youtube.com/watch?v=${id}`,
		watched_date_label: "Today",
	});
	const ctx = {
		requested: new Map([["watch_history", {}]]),
		page: {
			goto: async () => undefined,
			waitForFunction: async () => ({
				jsonValue: async () => "content",
				dispose: async () => undefined,
			}),
			evaluate: async (
				fn: { name: string },
				arg?: { mode?: string; token?: string },
			) => {
				if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
				if (fn.name === "readListEnd")
					return { pageBlocked: false, verifiedEmpty: false };
				if (fn.name !== "readHistoryApiPage") return [2026, 11, 7];
				const continuation = arg?.mode === "continue";
				if (continuation && arg?.token) tokens.push(arg.token);
				return continuation
					? {
							ok: true,
							signedIn: true,
							evidence: { recognized: true, hasContinuation: false },
							rows: [record("ccccccccccc")],
							rowPositions: [0],
							videoItems: 1,
							skippedItems: 0,
						}
					: {
							ok: true,
							signedIn: true,
							evidence: {
								recognized: true,
								hasContinuation: true,
								nextContinuation: "next-page",
							},
							rows: [record("aaaaaaaaaaa"), record("bbbbbbbbbbb")],
							rowPositions: [0, 2],
							videoItems: 3,
							skippedItems: 0,
						};
			},
		},
		emit: async (message: Record<string, unknown>) => {
			output.push(message);
		},
		emitRecord: async (_stream: string, data: Record<string, unknown>) => {
			records.push(data);
		},
		progress: async () => undefined,
	} as unknown as Parameters<typeof collectYoutubeHistoryPageShim>[0];
	await collectYoutubeHistoryPageShim(ctx);
	assert.deepEqual(tokens, []);
	assert.deepEqual(
		records.map((row) => [row.video_id, row.position]),
		[["aaaaaaaaaaa", 0]],
	);
	assert.equal(
		output.some((message) => message.type === "STATE"),
		false,
	);
	assert.equal(
		output.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				String(message.message).includes("rows_unparsed"),
		),
		true,
	);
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
			const html = pages[pageKey(url)];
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
			"/": '<button id="avatar-btn">Account</button><ytd-active-account-header-renderer><span id="channel-handle">@owner</span></ytd-active-account-header-renderer>',
			"/@owner":
				'<link rel="canonical" href="https://www.youtube.com/channel/UCowner"><h1 id="title">Owner</h1>',
		};
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			const html = pages[pageKey(url)];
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
				["subscriptions", undefined],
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
			const html = pages[pageKey(url)];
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

/** An invented history of 500 entries: 100 in the page, and 100 more for each scroll. */
function longHistoryHtml(browseUrl = "/youtubei/v1/browse"): string {
	const sections = JSON.stringify([
		{ itemSectionRenderer: { contents: Array.from({ length: 100 }, (_, i) => ({ videoRenderer: { videoId: `vid${i}` } })) } },
		{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "t100" } } } },
	]);
	return `<html><style>yt-lockup-view-model, ytd-item-section-renderer { display: block } yt-lockup-view-model { height: 100px }</style><body><button id="avatar-btn">Account</button><div id="list"></div>
<script>var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"selected":true,"content":{"sectionListRenderer":{"contents":${sections}}}}}]}}};</script>
<script>
let next = 0, busy = false;
function add() {
	document.querySelector("ytd-continuation-item-renderer")?.remove();
	const rows = Array.from({ length: 100 }, (_, i) => '<yt-lockup-view-model><a href="/watch?v=vid' + String(next + i).padStart(8, "0") + '"></a><h3 title="Entry ' + (next + i) + '"></h3></yt-lockup-view-model>').join("");
	next += 100;
	document.querySelector("#list").insertAdjacentHTML("beforeend", '<ytd-item-section-renderer><ytd-item-section-header-renderer><div id="header"><div id="title">Sep 22, 2026</div></div></ytd-item-section-header-renderer>' + rows + (next < 500 ? "<ytd-continuation-item-renderer></ytd-continuation-item-renderer>" : "") + "</ytd-item-section-renderer>");
}
add();
addEventListener("scroll", async () => {
	if (busy || next >= 500 || scrollY + innerHeight < document.body.scrollHeight - 1500) return;
	busy = true;
	await (await fetch("${browseUrl}", { method: "POST", body: JSON.stringify({ continuation: "t" + next }) })).json();
	add();
	busy = false;
});
</script></body></html>`;
}

/**
 * Runs the collector against the invented history. It really crashes the tab
 * once, or has the history ask `browseUrl` for its next entries.
 */
async function collectAndCrash(when: "scrolling" | "reading" | "first row" | "likes" | "never", streams: string[], browseUrl?: string) {
	// Chromium keeps a public page from a local server unless it is told not to.
	const browser = await chromium.launch({ headless: true, args: ["--disable-features=LocalNetworkAccessChecks"] });
	try {
		const page = await browser.newPage();
		const devtools = await page.context().newCDPSession(page);
		let crashes = 0;
		page.on("crash", () => {
			crashes += 1;
		});
		let crashSent = false;
		const crash = () => {
			if (crashSent) return;
			crashSent = true;
			// The command gets no answer from a tab that is gone.
			void devtools.send("Page.crash").catch(() => undefined);
		};
		let answers = 0;
		await page.route("https://www.youtube.com/**", async (route) => {
			const url = new URL(route.request().url());
			if (url.pathname === "/youtubei/v1/browse") {
				answers += 1;
				if (when === "scrolling" && answers === 2) return crash();
				const items = [{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: `t${answers * 100 + 100}` } } } }];
				return route.fulfill({ contentType: "application/json", body: JSON.stringify({ onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: items } }] }) });
			}
			const key = pageKey(url);
			const html = key === "/feed/history" ? longHistoryHtml(browseUrl) : pages[key];
			return route.fulfill({ status: html ? 200 : 404, contentType: "text/html", body: html ?? "" });
		});
		const crashingPage = new Proxy(page, {
			get(target, key) {
				if (key === "waitForTimeout")
					return (ms: number) => target.waitForTimeout(Math.min(ms, 50));
				if (key === "evaluate")
					return (fn: never, arg?: { mode?: string; offset?: number }) => {
						if (when === "reading" && arg?.mode === "history" && (arg.offset ?? 0) >= 100) crash();
						if (when === "first row" && arg?.mode === "history") crash();
						if (when === "likes" && target.url().includes("list=LL")) crash();
						return target.evaluate(fn, arg);
					};
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const records: Record<string, unknown>[] = [];
		const states: Array<Record<string, unknown>> = [];
		const notices: Array<Record<string, unknown>> = [];
		const failures: string[] = [];
		await collectYoutubeBrowser({
			page: crashingPage as never,
			collectionMode: "incremental",
			requested: new Map(streams.map((name) => [name, { name }])) as never,
			emitRecord: async (stream, data) => {
				if (stream === "watch_history") records.push(data);
			},
			emit: async (message) => {
				const m = message as Record<string, unknown>;
				if (m.stream !== "watch_history") return;
				(m.type === "STATE" ? states : notices).push(m);
			},
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
			progress: async () => undefined,
		});
		assert.equal(crashes, when === "never" ? 0 : 1);
		return { records, states, notices, failures };
	} finally {
		await browser.close();
	}
}

for (const when of ["scrolling", "reading"] as const)
	test(`a history tab that crashes while ${when} keeps its rows and place, and says incomplete`, { timeout: 60_000 }, async () => {
		const { records, states, notices, failures } = await collectAndCrash(when, ["watch_history"]);
		assert.deepEqual(failures, []);
		assert.equal(records.length, when === "scrolling" ? 200 : 100);
		assert.equal(states.length, 1);
		const cursor = states[0]?.cursor as Record<string, unknown>;
		assert.equal(cursor.complete, false);
		assert.equal(cursor.stop_reason, "page-died");
		// The place is behind the last row that was handed over.
		assert.equal(cursor.position, records.length - 1);
		assert.deepEqual(notices.map((m) => m.type), ["PROGRESS", "DETAIL_COVERAGE"]);
		assert.match(String(notices[0]?.message), /stopped working .* not the older ones\.$/);
		assert.deepEqual([notices[1]?.considered, notices[1]?.covered], [records.length + 1, records.length]);
	});

test("a history tab that crashes before the first row says that the list was not read", { timeout: 60_000 }, async () => {
	const { records, states, notices, failures } = await collectAndCrash("first row", ["watch_history"]);
	assert.deepEqual(failures, ["watch_history"]);
	assert.deepEqual([records, states, notices], [[], [], []]);
});

test("a tab that crashes in an earlier list leaves no call hanging and names each list after it", { timeout: 60_000 }, async () => {
	const { records, states, failures } = await collectAndCrash("likes", ["likes", "watch_later", "watch_history"]);
	assert.deepEqual(failures, ["likes", "watch_later", "watch_history"]);
	assert.deepEqual([records, states], [[], []]);
});

test("an answer that stops halfway does not hold the sync, and its rows are kept", { timeout: 60_000 }, async (t) => {
	// Sends the headers and the start of the answer, then nothing.
	let asked = 0;
	const server = createServer((_request, response) => {
		asked += 1;
		response.writeHead(200, {
			"content-type": "application/json",
			"access-control-allow-origin": "*",
			"access-control-allow-private-network": "true",
		});
		response.write('{"onResponseReceivedActions":[');
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	// The connector's wait for an answer, shortened.
	const wait = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number, ...rest: []) =>
		wait(run, ms === 120_000 ? 1_000 : ms, ...rest)) as typeof setTimeout);
	const { port } = server.address() as AddressInfo;
	const { records, states, failures } = await collectAndCrash(
		"never", ["watch_history"], `http://127.0.0.1:${port}/youtubei/v1/browse`);
	// Without this, an answer that never reached the connector would pass too.
	assert.equal(asked, 1);
	assert.equal(records.length, 100);
	const cursor = states[0]?.cursor as Record<string, unknown>;
	assert.equal(cursor.position, 99);
	// As for any answer that cannot be read, the list is not called complete.
	assert.deepEqual(failures, ["watch_history"]);
});
