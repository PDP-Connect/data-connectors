// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the Meta (Instagram) connector's `collect()` layer.
 *
 * Network collection fakes `page.evaluate` to route each in-page fetch to
 * scripted responses keyed by URL path, mirroring the Reddit connector's
 * `RedditListingFetch` test pattern. DOM-only calls (dialog scraping) are
 * routed by inspecting the evaluate function's source for a distinguishing
 * marker, since those calls take no serializable argument to key off of.
 * The ads classifier and scrape fixtures also run in real headless Chromium
 * to prove browser geometry and visibility; ads-dom.test.ts provides
 * serialized DOM/virtual-clock coverage without launching a browser.
 *
 * Every emitted record is run through the real zod schema the runtime
 * applies in production via `makeRecordingEmit(validateRecord)` — a record
 * that would SKIP_RESULT in production fails here too.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { Page } from "playwright";
import { chromium } from "playwright";
import type {
	BrowserCollectContext,
	EmittedMessage,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import { TerminalError } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	classifyAdsDialogInPage,
	collectAllStreams,
	pageShowsLoginOrChallengeControls,
	scrapeAdTopics,
	scrapeAdvertisers,
	scrapeTargetingCategories,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const EMITTED_AT = "2026-09-22T12:00:00.000Z";
const NO_DELAY = (): Promise<void> => Promise.resolve();
const TEST_POSTS_CLOCK = { sleep: async (): Promise<void> => undefined };
const TEST_PROFILE_CLOCK = { sleep: async (): Promise<void> => undefined };
const makeVirtualAdsClock = (): {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
} => {
	let now = 0;
	return {
		now: () => now,
		sleep: async (ms: number): Promise<void> => {
			now += ms;
		},
	};
};

const makeReportStreamFailure =
	(
		emit: BrowserCollectContext["emit"],
	): NonNullable<BrowserCollectContext["reportStreamFailure"]> =>
	async (stream, message, options): Promise<void> => {
		await emit({
			message,
			reason: "stream_collection_failed",
			recovery_hint: {
				action: "retry_by_runtime",
				retryable: options?.retryable ?? true,
			},
			stream,
			type: "SKIP_RESULT",
		});
	};

interface ScriptedFetch {
	json: unknown;
	status: number;
}

/** One scripted page of the posts timeline connection, as
 *  `fetchAllPosts`'s `waitForResponse`-driven interception would observe it:
 *  a fake Playwright Response exposing `.json()`/`.status()`. `null` means
 *  "the page never triggers this request" (used to prove the
 *  `meta_posts_response_not_observed` failure path). */
type ScriptedPostsPage = {
	json: unknown;
	status: number;
	operationName?: string;
	fromCurrentPage?: boolean;
	requestUsername?: string;
	requestUserId?: string;
	requestCursor?: string | null;
} | null;

/** Build a fake Playwright Page whose `evaluate` serves scripted JSON
 *  fetches keyed by URL path prefix, and scripted DOM-scrape results keyed
 *  by a marker string embedded in the evaluate function's source.
 *  `postsScript`, when provided, drives `waitForResponse`/`goto`/`evaluate`
 *  (scroll) for `fetchAllPosts`'s passive-network-capture pattern: page 1's
 *  response resolves on the `goto` that follows, later pages resolve on the
 *  scroll-triggered `evaluate` call. */
function makeFakePage(options: {
	categoriesAvailable?: boolean;
	categoryDestinationReached?: boolean;
	categoryComplete?: boolean;
	categoryRows?: Array<{ description: string | null; name: string }>;
	dialogClassifications?: Array<ReturnType<typeof classifyAdsDialogInPage>>;
	dialogComplete?: boolean[];
	dialogScrapes?: string[][];
	dialogReached?: boolean[];
	dialogEmptyMessages?: boolean[];
	delayFirstDialogItems?: boolean;
	waitEmptySettle?: boolean;
	fetchScript: Record<string, ScriptedFetch[]>;
	navigationFailures?: string[];
	postsScript?: ScriptedPostsPage[];
	scrollFailure?: boolean;
	categoryEmptyMessage?: boolean;
	challengePage?: boolean;
	profilePageUser?: unknown;
	profileEnvelope?: Record<string, unknown>;
	webInfoUser?: unknown;
}): {
	calls: string[];
	page: Page;
	waitConditions: string[];
	waitRejections: string[];
	waitTimeouts: number[];
} {
	const calls: string[] = [];
	const waitConditions: string[] = [];
	const waitRejections: string[] = [];
	const waitTimeouts: number[] = [];
	const cursors: Record<string, number> = {};
	const dialogQueue = [...(options.dialogScrapes ?? [])];
	const dialogReachedQueue = [...(options.dialogReached ?? [])];
	const postsQueue = [...(options.postsScript ?? [])];
	let pendingPostsResolve: ((value: unknown) => void) | null = null;
	let pendingPostsPredicate: ((value: unknown) => boolean) | null = null;
	let adsListWait = 0;
	let activeAdsSurface: "categories" | "advertisers" | "ad_topics" | null = null;
	let dialogClassificationSequenceIndex = 0;
	let dialogScrapeCount = 0;
	let firstDialogItemsReady = options.delayFirstDialogItems !== true;
	const responseListeners = new Set<(response: unknown) => void>();
	const requestListeners = new Set<(request: unknown) => void>();
	const navigationListeners = new Set<(frame: unknown) => void>();
	let frameUrl = "https://www.instagram.com/testuser/";
	let currentNavigationRequest: unknown = null;
	let page: Page;
	const mainFrame = {
		page: () => page,
		url: () => frameUrl,
	};
	let nextPostsCursor: string | null = null;
	const resolveReadiness = (ready: boolean): Promise<unknown> =>
		ready
			? Promise.resolve(true)
			: Promise.reject(new Error("Timeout while waiting for fake DOM"));

	const resolveNextPostsPage = (): void => {
		const profilePageUser = options.profilePageUser;
		const profileResponse = profilePageUser
			? {
					json: () =>
						Promise.resolve({ data: { user: profilePageUser }, ...options.profileEnvelope }),
					request: () => ({
						headers: () => ({ "x-fb-friendly-name": "ProfilePageQuery" }),
						method: () => "POST",
						postData: () => "fb_api_req_friendly_name=ProfilePageQuery",
					}),
					status: () => 200,
					url: () => "https://www.instagram.com/graphql/query",
				}
			: null;
		if (profileResponse) {
			for (const listener of responseListeners) listener(profileResponse);
		}
		const next = pendingPostsResolve;
		pendingPostsResolve = null;
		if (!next) {
			return;
		}
		if (profileResponse) {
			if (pendingPostsPredicate?.(profileResponse)) {
				next(profileResponse);
				return;
			}
		}
		const scripted = postsQueue.shift();
		if (scripted === undefined || scripted === null) {
			// Mirrors production: a `waitForResponse` timeout rejects, and
			// `fetchAllPosts` catches that into `null`. Resolving `null`
			// directly here (rather than leaving the promise pending forever)
			// reaches the same code path without a real timeout in tests.
			next(null);
			return;
		}
		const operationName = scripted.operationName ?? "PolarisProfilePostsQuery";
		const cursor = scripted.requestCursor ?? nextPostsCursor;
		const variables = {
			user_id: scripted.requestUserId ?? "u1",
			username: scripted.requestUsername ?? "testuser",
			...(cursor ? { after: cursor } : {}),
		};
		const request = {
			frame: () =>
				scripted.fromCurrentPage === false
					? { page: () => ({}) as Page, url: () => frameUrl }
					: mainFrame,
			headers: () => ({ "x-fb-friendly-name": operationName }),
			method: () => "POST",
			postData: () =>
				`fb_api_req_friendly_name=${operationName}&variables=${encodeURIComponent(JSON.stringify(variables))}`,
			url: () => "https://www.instagram.com/graphql/query",
		};
		const response = {
			json: () => Promise.resolve(scripted.json),
			request: () => request,
			status: () => scripted.status,
			url: () => "https://www.instagram.com/graphql/query",
		};
		for (const listener of requestListeners) listener(request);
		for (const listener of responseListeners) {
			listener(response);
		}
		if (pendingPostsPredicate && !pendingPostsPredicate(response)) {
			next(null);
			return;
		}
		const connection = (
			scripted.json as {
				data?: {
					xdt_api__v1__feed__user_timeline_graphql_connection?: {
				page_info?: { end_cursor?: string | null };
					};
				};
			}
		)?.data?.xdt_api__v1__feed__user_timeline_graphql_connection;
		nextPostsCursor = connection?.page_info?.end_cursor ?? null;
		next(response);
	};

	page = {
		mainFrame: () => mainFrame,
		url: () =>
			options.challengePage
				? "https://www.instagram.com/challenge/"
				: "https://www.instagram.com/testuser/",
		goto: (url?: string): Promise<null> => {
			if (
				url &&
				options.navigationFailures?.some((path) => url.includes(path))
			) {
				return Promise.reject(new Error("scripted navigation failure"));
			}
			frameUrl = url ?? "https://www.instagram.com/testuser/";
			if (frameUrl.includes("/ads/ad_topics/")) activeAdsSurface = "ad_topics";
			currentNavigationRequest = {
				frame: () => mainFrame,
				isNavigationRequest: () => true,
				redirectedFrom: () => null,
				url: () => frameUrl,
			};
			for (const listener of requestListeners) listener(currentNavigationRequest);
			for (const listener of responseListeners) {
				listener({
					request: () => currentNavigationRequest,
					status: () => 200,
					url: () => frameUrl,
				});
			}
			for (const listener of navigationListeners) listener(mainFrame);
			resolveNextPostsPage();
			return Promise.resolve(null);
		},
		off: (
			event: "request" | "response" | "framenavigated",
			listener: (value: unknown) => void,
		): void => {
			if (event === "response") {
				responseListeners.delete(listener as (response: unknown) => void);
			} else if (event === "framenavigated") {
				navigationListeners.delete(listener);
			} else {
				requestListeners.delete(listener);
			}
		},
		on: (
			event: "request" | "response" | "framenavigated",
			listener: (value: unknown) => void,
		): void => {
			if (event === "response") {
				responseListeners.add(listener as (response: unknown) => void);
			} else if (event === "framenavigated") {
				navigationListeners.add(listener);
			} else {
				requestListeners.add(listener);
			}
		},
		waitForResponse: (predicate: unknown, _opts?: unknown): Promise<unknown> =>
			new Promise((resolve) => {
				pendingPostsResolve = resolve;
				pendingPostsPredicate = predicate as (value: unknown) => boolean;
			}),
		waitForFunction: (
			condition: unknown,
			arg?: unknown,
			waitOptions?: { timeout?: number },
		): Promise<unknown> => {
			const source = String(condition);
			const opensDialog = source.includes("__pdppAdsDialog");
			const linkText = String((arg as { linkText?: string; text?: string } | undefined)?.[opensDialog ? "text" : "linkText"] ?? "");
			if (linkText) activeAdsSurface = linkText.startsWith("Categories") ? "categories" : "advertisers";
			waitConditions.push(`${source} ${linkText}`);
			if (waitOptions?.timeout !== undefined) {
				waitTimeouts.push(waitOptions.timeout);
			}
			const readiness = (ready: boolean): Promise<unknown> => {
				if (!ready) {
					waitRejections.push(source);
				}
				return resolveReadiness(ready);
			};
			if (source.includes("Manage info")) {
				return readiness(options.categoriesAvailable === true);
			}
			if (source.includes("verify you are human")) {
				return readiness(false);
			}
			if (source.includes("Categories used to reach you")) {
				activeAdsSurface = "categories";
				return readiness(options.categoriesAvailable === true);
			}
			if (source.includes("View all")) {
				return readiness(true);
			}
			if (source.includes("advertiser") && !opensDialog) {
				return readiness(true);
			}
			if (
				source.includes('[role="dialog"] [role="list"]') &&
				!source.includes('[role="listitem"]')
			) {
				if (activeAdsSurface === "categories") {
					return readiness(options.categoryDestinationReached !== false);
				}
				const index = adsListWait++;
				if (index < 2) {
					const reached = dialogReachedQueue[0];
					const ready = reached ?? dialogQueue[0] !== undefined;
					if (!ready) {
						// A timed-out surface is not scraped, so consume its scripted
						// slot here to keep the next surface aligned with the UI flow.
						dialogQueue.shift();
						dialogReachedQueue.shift();
					}
					return readiness(ready);
				}
				return readiness(options.categoryDestinationReached !== false);
			}
			if (
				source.includes('[role="dialog"] [role="list"]') &&
				source.includes('[role="listitem"]')
			) {
				if (activeAdsSurface === "categories") {
					return readiness((options.categoryRows?.length ?? 0) > 0);
				}
				const index = adsListWait - 1;
				const ready =
					index < 2
						? (dialogQueue[0]?.some((item) => item.trim().length > 0) ?? false)
						: (options.categoryRows?.length ?? 0) > 0;
				if (index === 0 && ready && options.delayFirstDialogItems) {
					return new Promise((resolve) => {
						setTimeout(() => {
							firstDialogItemsReady = true;
							resolve(true);
						}, 5);
					});
				}
				if (ready) {
					return readiness(true);
				}
				if (options.waitEmptySettle) {
					return new Promise((_, reject) => {
						setTimeout(
							() => reject(new Error("Timeout while waiting for fake DOM")),
							waitOptions?.timeout ?? 0,
						);
					});
				}
				return readiness(false);
			}
			return readiness(true);
		},
		evaluate: (fn: unknown, arg?: unknown): Promise<unknown> => {
			const fnSource = String(fn);
			if (
				typeof arg === "object" &&
				arg !== null &&
				"token" in arg &&
				"click" in arg &&
				"label" in arg
			) {
				// Traversal probe: the scripted dialog is already fully expanded, so no
				// control is offered and the rows read are the scripted category rows.
				const { label } = arg as { label: string };
				return Promise.resolve({
					clicked: false,
					failed: false,
					loading: false,
					rows: label === "View all" ? (options.categoryRows ?? []) : [],
					visible: false,
				});
			}
			if (fnSource.includes("classifyAdsDialogInPage")) {
				if (options.dialogClassifications) {
					const index = Math.min(
						dialogClassificationSequenceIndex,
						options.dialogClassifications.length - 1,
					);
					dialogClassificationSequenceIndex += 1;
					return Promise.resolve(options.dialogClassifications[index]);
				}
				const args = arg as {
					emptyMessage: string;
					requiredAffordance?: string;
					uiOnlyPatternSource?: string;
				};
				if (args.emptyMessage === "No categories") {
					const items = options.categoryRows?.map((row) => [row.name, row.description].filter(Boolean).join(" ")) ?? [];
					if (items.length > 0) {
						return Promise.resolve({
							complete: options.categoryComplete === true,
							items,
							kind: "data",
						});
					}
					return Promise.resolve(
						options.categoryEmptyMessage
							? { kind: "verified_empty" }
							: { kind: "unavailable" },
					);
				}
				const index = Math.max(adsListWait - 1, 0);
				const items = dialogQueue[index] ?? [];
				const filteredItems = args.uiOnlyPatternSource
					? items.filter(
							(item) =>
								!new RegExp(args.uiOnlyPatternSource ?? "", "i").test(item),
						)
					: items;
				const reached =
					dialogReachedQueue[index] ?? dialogQueue[index] !== undefined;
				const hasEmptyMessage = options.dialogEmptyMessages?.[index] === true;
				const complete = options.dialogComplete?.[index] === true;
				if (filteredItems.length > 0) {
					return Promise.resolve({
						complete,
						items: filteredItems,
						kind: "data",
					});
				}
				return Promise.resolve(
					reached && hasEmptyMessage
						? { kind: "verified_empty" }
						: { kind: "unavailable" },
				);
			}
			if (fnSource.includes("scrollTo")) {
				if (options.scrollFailure) {
					return Promise.reject(new Error("scripted scroll failure"));
				}
				resolveNextPostsPage();
				return Promise.resolve(undefined);
			}
			if (fnSource.includes("PolarisViewer")) {
				calls.push("/accounts/web_info/");
				return Promise.resolve(options.webInfoUser ?? null);
			}
			if (
				arg &&
				typeof arg === "object" &&
				"path" in (arg as Record<string, unknown>)
			) {
				const { path } = arg as { path: string };
				calls.push(path);
				const endpoint = path.split("?")[0] ?? path;
				const responses = options.fetchScript[endpoint];
				if (!responses) {
					throw new Error(`no scripted response for ${endpoint}`);
				}
				const i = cursors[endpoint] ?? 0;
				const r = responses[Math.min(i, responses.length - 1)];
				cursors[endpoint] = i + 1;
				if (!r) {
					throw new Error(`scripted response undefined at ${endpoint}#${i}`);
				}
				return Promise.resolve(r);
			}
			// Dialog-scrape / close-dialog calls (no serializable arg). Distinguish
			// "read listitems" from "click Close" by function length in source —
			// simplest robust marker without parsing the closure body.
			if (fnSource.includes("aria-label") && fnSource.includes("advertiser")) {
				return Promise.resolve(true);
			}
			if (fnSource.includes('role="tab"') || fnSource.includes("Manage info")) {
				return Promise.resolve(options.categoriesAvailable === true);
			}
			if (fnSource.includes("Categories used to reach you")) {
				activeAdsSurface = "categories";
				return Promise.resolve(options.categoriesAvailable === true);
			}
			if (fnSource.includes("Advertisers using your activity")) {
				activeAdsSurface = "advertisers";
				return Promise.resolve(true);
			}
			if (fnSource.includes("View all")) {
				return Promise.resolve(undefined);
			}
			if (fnSource.includes("Removed categories")) {
				return Promise.resolve({
					items: options.categoryRows ?? [],
					reached: options.categoryDestinationReached !== false,
				});
			}
			if (
				fnSource.includes("querySelectorAll") &&
				fnSource.includes("listitem")
			) {
				const items = dialogQueue[0];
				if (dialogScrapeCount++ === 0 && !firstDialogItemsReady) {
					return Promise.resolve({ items: [], reached: true });
				}
				dialogQueue.shift();
				return Promise.resolve({
					items: items ?? [],
					reached: dialogReachedQueue.shift() ?? items !== undefined,
				});
			}
			if (fnSource.includes('[role="dialog"] [role="list"]')) {
				return Promise.resolve(true);
			}
			return Promise.resolve(undefined);
		},
	} as unknown as Page;

	return { calls, page, waitConditions, waitRejections, waitTimeouts };
}

const WEB_INFO_USER = {
	biography: "hi",
	fbid: "u1",
	full_name: "Test User",
	id: "u1",
	is_private: false,
	username: "testuser",
};

function makeCtx(args: {
	pageOptions?: {
		categoriesAvailable?: boolean;
		categoryComplete?: boolean;
		categoryDestinationReached?: boolean;
		categoryRows?: Array<{ description: string | null; name: string }>;
		categoryEmptyMessage?: boolean;
		challengePage?: boolean;
		dialogScrapes?: string[][];
		dialogComplete?: boolean[];
		dialogReached?: boolean[];
		dialogEmptyMessages?: boolean[];
		navigationFailures?: string[];
		scrollFailure?: boolean;
	};
	fetchScript: Record<string, ScriptedFetch[]>;
	harness: ReturnType<typeof makeRecordingEmit>;
	profilePageUser?: unknown;
	profileEnvelope?: Record<string, unknown>;
	postsScript?: ScriptedPostsPage[];
	requestedStreams: string[];
	webInfoUser?: unknown;
}): { calls: string[]; ctx: BrowserCollectContext } {
	const { calls, page } = makeFakePage({
		...args.pageOptions,
		fetchScript: args.fetchScript,
		...(args.profileEnvelope === undefined ? {} : { profileEnvelope: args.profileEnvelope }),
		...(args.postsScript ? { postsScript: args.postsScript } : {}),
		...(args.profilePageUser ? { profilePageUser: args.profilePageUser } : {}),
		webInfoUser:
			args.webInfoUser === undefined ? WEB_INFO_USER : args.webInfoUser,
	});
	const requested = new Map(args.requestedStreams.map((s) => [s, { name: s }]));
	const ctx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("mock assist not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: args.harness.emit,
		emitRecord: args.harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(args.harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("mock sendInteraction not implemented");
		},
		state: {},
	};
	return { calls, ctx };
}

const EMPTY_POSTS: ScriptedPostsPage = {
	json: {
		data: {
			user: {id: "u1", username: "testuser"},
			xdt_api__v1__feed__user_timeline_graphql_connection: {
				edges: [],
				page_info: { has_next_page: false },
			},
		},
	},
	status: 200,
};

// ─── Invariant 1: only requested streams emit ──────────────────────────

test("collectAllStreams: unrequested streams emit nothing", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { calls, ctx } = makeCtx({
		fetchScript: {},
		harness,
		profilePageUser: {
			follower_count: 12,
			following_count: 8,
			id: "u1",
			is_verified: false,
			media_count: 3,
			username: "testuser",
		},
		requestedStreams: ["profile"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted.map((e) => e.stream),
		["profile"],
	);
	assert.deepEqual(
		calls,
		["/accounts/web_info/"],
		"only the profile fetch may run when posts/following are not requested",
	);
	assert.ok(
		calls.every((c) => c.startsWith("/accounts/web_info/")),
		"every observed call must be the web_info path when only profile is requested",
	);
});

test("collectAllStreams: requesting posts+post_likes but not profile emits no profile record", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [EMPTY_POSTS],
		requestedStreams: ["posts", "post_likes"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.ok(!harness.emitted.some((e) => e.stream === "profile"));
});

// ─── Invariant 2: profile emits only with observed profile-page evidence ─

test("collectAllStreams: profile stream emits only with complete profile-page enrichment", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		profilePageUser: {
			follower_count: 12,
			following_count: 8,
			id: "u1",
			is_verified: false,
			media_count: 3,
			username: "testuser",
		},
		requestedStreams: ["profile"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.equal(harness.emitted.length, 1);
	assert.equal(harness.emitted[0]?.data.id, "u1");
	assert.equal(harness.emitted[0]?.data.username, "testuser");
	assert.equal(harness.emitted[0]?.data.follower_count, 12);
	assert.equal(harness.emitted[0]?.data.is_verified, false);
	assert.equal(harness.skipped.length, 0);
	// The run says that it read the profile: a host that sees a failed run can
	// then tell this stream from one the run never reached.
	const counts = harness.protocolMessages.filter((message) => message.type === "DETAIL_COVERAGE");
	assert.deepEqual(counts.map((message) => ("considered" in message ? [message.stream, message.considered, message.covered] : [])), [["profile", 1, 1]]);
});

test("collectAllStreams: missing profile enrichment emits a partial record with a stream gap", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		profilePageUser: {
			follower_count: 12,
			id: "u1",
			is_verified: false,
			username: "testuser",
		},
		requestedStreams: ["profile"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.equal(harness.emitted.length, 1);
	assert.equal(harness.emitted[0]?.data.follower_count, 12);
	assert.deepEqual(unprovenInventories(harness), ["profile"]);
});

test("collectAllStreams: no authenticated web_info reports a profile gap", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		requestedStreams: ["profile"],
		webInfoUser: null,
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.deepEqual(streamFailures(harness), ["profile"]);
	assert.equal(harness.emitted.length, 0);
});

// ─── Invariant 3: posts + post_likes split from one paginated walk ──────

test("collectAllStreams: posts and post_likes both derive from the same timeline walk", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [
			{
				json: {
					data: {
						user: {id: "u1", username: "testuser"},
						xdt_api__v1__feed__user_timeline_graphql_connection: {
							edges: [
								{
									node: {
										caption: { text: "post one" },
										facepile_top_likers: [
											{
												id: "liker1",
												pk: "liker-pk1",
												profile_pic_url: "https://example.com/alice.jpg",
												username: "alice",
											},
											{ id: "liker2" },
											{ username: "unkeyed" },
										],
										id: "p1",
										image_versions2: {
											candidates: [{ url: "https://example.com/1.jpg" }],
										},
										like_count: 3,
										taken_at: 1_700_000_000,
									},
								},
							],
							page_info: { has_next_page: false },
						},
					},
				},
				status: 200,
			},
		],
		requestedStreams: ["posts", "post_likes"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const posts = harness.emitted.filter((e) => e.stream === "posts");
	const likes = harness.emitted.filter((e) => e.stream === "post_likes");
	assert.equal(posts.length, 1);
	assert.equal(posts[0]?.data.id, "p1");
	assert.equal(likes.length, 3);
	assert.deepEqual(
		likes.map((like) => like.data),
		[
			{
				liker_ordinal: "0",
				post_id: "p1",
				profile_pic_url: "https://example.com/alice.jpg",
				pk: "liker-pk1",
				id: "liker1",
				user_id: "liker1",
				username: "alice",
			},
			{
				liker_ordinal: "1",
				post_id: "p1",
				profile_pic_url: "",
				pk: "liker2",
				id: "liker2",
				user_id: "liker2",
				username: "",
			},
			{
				liker_ordinal: "2",
				post_id: "p1",
				profile_pic_url: "",
				pk: "",
				id: "",
				user_id: "",
				username: "unkeyed",
			},
		],
	);
	const unkeyedLike = likes.find((e) => e.data.liker_ordinal === "2")?.data;
	assert.ok(unkeyedLike, "an identity-free source liker must be preserved");
	assert.equal(unkeyedLike.user_id, "");
	assert.equal(unkeyedLike.id, "");
	assert.equal(unkeyedLike.pk, "");
	// The walk ended on the source's own end signal, but
	// one liker has no source identity: posts completes. The likers Instagram
	// sampled were all read, so post_likes is counted without a checkpoint.
	assert.deepEqual(
		harness.protocolMessages
			.filter((m) => m.type === "STATE")
			.map((m) => (m as { stream: string }).stream),
		["posts"],
	);
	assert.deepEqual(unprovenInventories(harness), []);
});

test("collectAllStreams: an unrequested posts stream never emits STATE", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [EMPTY_POSTS],
		requestedStreams: ["post_likes"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "STATE" && m.stream === "posts",
		),
		false,
	);
});

test("collectAllStreams: a post_likes-only request does not emit an unrequested posts STATE", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [EMPTY_POSTS],
		profilePageUser: {
			follower_count: 12,
			following_count: 8,
			id: "u1",
			is_verified: false,
			media_count: 0,
			username: "testuser",
		},
		requestedStreams: ["post_likes"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "STATE")
			.map((message) => message.stream),
		["post_likes"],
	);
});

test("collectAllStreams: posts pagination walks a scroll-triggered second page", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page1: ScriptedPostsPage = {
		json: {
			data: {
				xdt_api__v1__feed__user_timeline_graphql_connection: {
					edges: [{ node: { id: "p1", taken_at: 100 } }],
					page_info: { end_cursor: "cursor-a", has_next_page: true },
				},
			},
		},
		status: 200,
	};
	const page2: ScriptedPostsPage = {
		json: {
			data: {
				xdt_api__v1__feed__user_timeline_graphql_connection: {
					edges: [{ node: { id: "p2", taken_at: 50 } }],
					page_info: { has_next_page: false },
				},
			},
		},
		status: 200,
	};
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [page1, page2],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const posts = harness.emitted.filter((e) => e.stream === "posts");
	assert.deepEqual(
		posts.map((p) => p.data.id),
		["p1", "p2"],
		"a scroll-triggered second page (has_next_page:true → the scroll evaluate call resolves page 2) must be walked and both pages' posts emitted",
	);
});

test("collectAllStreams: posts request never observed emits a stream skip, not empty completion", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [null],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT" && message.stream === "posts",
		),
	);
});

test("collectAllStreams: a terminal empty posts fixture completes with zero records", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const json = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.empty.json", import.meta.url),
			"utf8",
		),
	);
	json.data.user = {id: "u1", username: "testuser"};
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [{ json, status: 200 }],
		profilePageUser: {
			follower_count: 12,
			following_count: 8,
			id: "u1",
			is_verified: false,
			media_count: 0,
			username: "testuser",
		},
		requestedStreams: ["posts", "post_likes"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(harness.emitted, []);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "STATE")
			.map((message) => message.stream)
			.sort(),
		["post_likes", "posts"],
	);
});

test("collectAllStreams: populated posts fixture emits records and completes only on the source's end signal", async () => {
	const fixture = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.loaded.json", import.meta.url),
			"utf8",
		),
	);
	fixture.data.user = {id: "u1", username: "testuser"};
	const withoutEnd = structuredClone(fixture);
	delete withoutEnd.data.xdt_api__v1__feed__user_timeline_graphql_connection
		.page_info;
	for (const { json, complete } of [
		{ json: fixture, complete: true },
		{ json: withoutEnd, complete: false },
	]) {
		const harness = makeRecordingEmit(validateRecord);
		const { ctx } = makeCtx({
			fetchScript: {},
			harness,
			postsScript: [{ json, status: 200 }],
			requestedStreams: ["posts"],
		});

		await collectAllStreams(
			ctx,
			NO_DELAY,
			TEST_POSTS_CLOCK,
			makeVirtualAdsClock(),
			TEST_PROFILE_CLOCK,
		);

		assert.equal(
			harness.emitted.filter((record) => record.stream === "posts").length,
			1,
			"the post row upserts with or without an end signal",
		);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			complete,
		);
		assert.deepEqual(unprovenInventories(harness), complete ? [] : ["posts"]);
	}
});

test("collectAllStreams: failed posts fixture cannot complete as empty", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const json = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.failed.json", import.meta.url),
			"utf8",
		),
	);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [{ json, status: 200 }],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT" && message.stream === "posts",
		),
		"a failed timeline load is skipped without claiming empty completion",
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("collectAllStreams: status fail with empty timeline edges cannot complete", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const json = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.empty.json", import.meta.url),
			"utf8",
		),
	);
	json.status = "fail";
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [{ json, status: 200 }],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT" && message.stream === "posts",
		),
	);
});

test("collectAllStreams: an HTTP error carrying empty edges is skipped", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const json = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.empty.json", import.meta.url),
			"utf8",
		),
	);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [{ json, status: 500 }],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT" && message.stream === "posts",
		),
	);
});

test("collectAllStreams: empty responses from unrelated operations or pages are skipped", async () => {
	const json = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.empty.json", import.meta.url),
			"utf8",
		),
	);
	await Promise.all(
		[
			{ json, status: 200, operationName: "ProfilePageQuery" },
			{ json, status: 200, fromCurrentPage: false },
		].map(async (response) => {
			const harness = makeRecordingEmit(validateRecord);
			const { ctx } = makeCtx({
				fetchScript: {},
				harness,
				postsScript: [response],
				requestedStreams: ["posts"],
			});

			await collectAllStreams(
				ctx,
				NO_DELAY,
				TEST_POSTS_CLOCK,
				makeVirtualAdsClock(),
				TEST_PROFILE_CLOCK,
			);
			assert.equal(
				harness.protocolMessages.some((message) => message.type === "STATE"),
				false,
			);
			assert.ok(
				harness.protocolMessages.some(
					(message) =>
						message.type === "SKIP_RESULT" && message.stream === "posts",
				),
			);
		}),
	);
});

test("collectAllStreams: an empty nonterminal timeline does not complete posts", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [
			{
				json: {
					data: {
						xdt_api__v1__feed__user_timeline_graphql_connection: {
							edges: [],
							page_info: { has_next_page: true },
						},
					},
				},
				status: 200,
			},
			null,
		],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT" && message.stream === "posts",
		),
	);
});

test("collectAllStreams: a login challenge ends the run as a session failure even with same-owner exact-zero evidence", async () => {
	const ended = JSON.parse(
		await readFile(
			new URL("./fixtures/posts.empty.json", import.meta.url),
			"utf8",
		),
	);
	ended.data.user = {id: "u1", username: "testuser"};
	const unended = structuredClone(ended);
	delete unended.data.xdt_api__v1__feed__user_timeline_graphql_connection
		.page_info;
	for (const { json, complete } of [
		{ json: ended, complete: false },
		{ json: unended, complete: false },
	]) {
		const harness = makeRecordingEmit(validateRecord);
		const { ctx } = makeCtx({
			fetchScript: {},
			harness,
			pageOptions: { challengePage: true },
			profilePageUser: {id: "u1", username: "testuser", media_count: 0},
			postsScript: [{ json, status: 200 }],
			requestedStreams: ["posts"],
		});

		// A login challenge ends the run as a session failure.
		await assert.rejects(
			collectAllStreams(
				ctx,
				NO_DELAY,
				TEST_POSTS_CLOCK,
				makeVirtualAdsClock(),
				TEST_PROFILE_CLOCK,
			),
			(error: unknown) => {
				assert.ok(error instanceof TerminalError);
				assert.equal(error.code, "meta_session_required");
				assert.equal(error.retryable, false);
				assert.deepEqual(error.recoveryHint, { action: "manual_action_required", retryable: false });
				assert.equal(error.message, "meta_session_required: Instagram authentication was rejected or challenged during this run");
				return true;
			},
		);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			complete,
		);
		assert.deepEqual(unprovenInventories(harness), []);
	}
});

test("scrapeAdvertisers distinguishes explicit empty, populated, and failed fixtures", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		await Promise.all(
			(
				[
					[
						"ads.empty.html",
						{
							items: [],
							reached: true,
							step: "reached_empty",
							surface: "advertisers",
						},
					],
					[
						"ads.loaded.html",
						{
							items: ["Example Advertiser"],
							reached: true,
							step: null,
							surface: "advertisers",
						},
					],
					[
						"ads.failed.html",
						{
							items: [],
							reached: false,
							step: "destination_list_not_found",
							surface: "advertisers",
						},
					],
					[
						"ads.blank.html",
						{
							items: [],
							reached: false,
							step: "destination_list_not_found",
							surface: "advertisers",
						},
					],
				] as const
			).map(async ([fixture, expected]) => {
				const html = await readFile(
					new URL(`./fixtures/${fixture}`, import.meta.url),
					"utf8",
				);
				const page = await browser.newPage();
				try {
					await page.route("https://accountscenter.instagram.com/**", (route) =>
						route.fulfill({
							body: html,
							contentType: "text/html",
							status: 200,
						}),
					);
					assert.deepEqual(await scrapeAdvertisers(page), expected, fixture);
				} finally {
					await page.close();
				}
			}),
		);
	} finally {
		await browser.close();
	}
});

test("classifyAdsDialogInPage requires visible surface-specific empty messages", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		await Promise.all(
			(
				[
					["ads.topics.empty.html", "No ad topics"],
					["ads.categories.empty.html", "No categories"],
				] as const
			).map(async ([fixture, emptyMessage]) => {
				const page = await browser.newPage();
				try {
					const html = await readFile(
						new URL(`./fixtures/${fixture}`, import.meta.url),
						"utf8",
					);
					await page.setContent(html);
					assert.deepEqual(
						await page.evaluate(classifyAdsDialogInPage, { emptyMessage }),
						{ kind: "verified_empty" },
						fixture,
					);
				} finally {
					await page.close();
				}
			}),
		);
		const page = await browser.newPage();
		try {
			const blank = await readFile(
				new URL("./fixtures/ads.blank.html", import.meta.url),
				"utf8",
			);
			await page.setContent(blank);
			assert.deepEqual(
				await page.evaluate(classifyAdsDialogInPage, {
					emptyMessage: "No advertisers",
				}),
				{ kind: "unavailable" },
			);
			await page.setContent(
				'<div role="dialog"><div role="list" style="height:0"></div><p>No advertisers</p><p>Something went wrong</p></div>',
			);
			assert.deepEqual(
				await page.evaluate(classifyAdsDialogInPage, {
					emptyMessage: "No advertisers",
				}),
				{ kind: "unavailable" },
				"error text overrides a coincident empty marker",
			);
			await page.setContent(
				'<div role="dialog"><div role="list" style="height:0"></div><p>No advertisers</p></div>',
			);
			assert.deepEqual(
				await page.evaluate(classifyAdsDialogInPage, {
					emptyMessage: "No advertisers",
				}),
				{ kind: "verified_empty" },
				"a visible source message proves empty even if list geometry is zero",
			);
		} finally {
			await page.close();
		}
	} finally {
		await browser.close();
	}
});

// ─── Invariant 4: following walks to completion or reports honest coverage ──

test("collectAllStreams: following paginates to completion with no truncation SKIP_RESULT", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {
			"/api/v1/friendships/u1/following/": [
				{
					json: {
						owner: {id: "u1", username: "testuser"},
						has_more: true,
						next_max_id: "page2",
						users: [{ pk: "f1", username: "followed1" }],
					},
					status: 200,
				},
				{
					json: {
						owner: {id: "u1", username: "testuser"},
						has_more: false,
						next_max_id: null,
						users: [{ pk: "f2", username: "followed2" }],
					},
					status: 200,
				},
			],
		},
		harness,
		requestedStreams: ["following"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const following = harness.emitted.filter((e) => e.stream === "following");
	assert.deepEqual(
		following.map((f) => f.data.username),
		["followed1", "followed2"],
	);
	assert.equal(
		harness.protocolMessages.some(
			(m) =>
				m.type === "SKIP_RESULT" && m.reason === "stream_collection_failed",
		),
		false,
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "following",
		),
		true,
	);
});

test("collectAllStreams: following accepts the record builder's id fallback when id is empty", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {
			"/api/v1/friendships/u1/following/": [
				{
					json: {
						has_more: false,
						next_max_id: null,
						users: [{ id: "", pk: "fallback-id", username: "followed1" }],
					},
					status: 200,
				},
			],
		},
		harness,
		requestedStreams: ["following"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted.map((record) => record.data.id),
		["fallback-id"],
	);
	assert.deepEqual(streamFailures(harness), []);
});

test("collectAllStreams: following hitting the page ceiling keeps its rows and defers the rest instead of silently truncating", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const fetchScript: Record<string, ScriptedFetch[]> = {};
	// Every page reports a next cursor forever — forces the FOLLOWING_MAX_PAGES ceiling.
	fetchScript["/api/v1/friendships/u1/following/"] = [
		{
			json: {
				has_more: true,
				next_max_id: "always-more",
				users: [{ pk: "f1", username: "followed1" }],
			},
			status: 200,
		},
	];
	const { ctx } = makeCtx({
		fetchScript,
		harness,
		requestedStreams: ["following"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const skip = harness.protocolMessages.find(
		(m) => m.type === "SKIP_RESULT" && m.reason === "inventory_resume_deferred",
	);
	assert.ok(skip, "expected an inventory_resume_deferred SKIP_RESULT");
	assert.equal((skip as { stream: string }).stream, "following");
	assert.deepEqual((skip as { recovery_hint?: unknown }).recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.ok(
		harness.emitted.some((e) => e.stream === "following"),
		"records read before the cap are kept",
	);
});

// ─── Later-page failures keep the records already read ──────────────────

const timelinePage = (
	id: string,
	hasNextPage: boolean,
	status = 200,
): ScriptedPostsPage => ({
	json: {
		data: {
			xdt_api__v1__feed__user_timeline_graphql_connection: {
				edges: [{ node: { id, taken_at: 100 } }],
				page_info: {
					...(hasNextPage ? { end_cursor: `cursor-${id}` } : {}),
					has_next_page: hasNextPage,
				},
			},
		},
	},
	status,
});

const streamFailures = (
	harness: ReturnType<typeof makeRecordingEmit>,
): string[] =>
	harness.protocolMessages
		.filter(
			(m) =>
				m.type === "SKIP_RESULT" && m.reason === "stream_collection_failed",
		)
		.map((m) => String((m as { stream: string }).stream))
		.sort();

const recordIndex = (
	harness: ReturnType<typeof makeRecordingEmit>,
	stream: string,
): number =>
	harness.protocolMessages.findIndex(
		(m) => m.type === "RECORD" && m.stream === stream,
	);

/** Streams whose inventory was not proven complete: rows upsert, no STATE. */
const unprovenInventories = (
	harness: ReturnType<typeof makeRecordingEmit>,
): string[] =>
	harness.protocolMessages
		.filter(
			(m) =>
				m.type === "SKIP_RESULT" && m.reason === "inventory_not_proven_complete",
		)
		.map((m) => String((m as { stream: string }).stream))
		.sort();

const unprovenIndex = (harness: ReturnType<typeof makeRecordingEmit>): number =>
	harness.protocolMessages.findIndex(
		(m) => m.type === "SKIP_RESULT" && m.reason === "inventory_not_proven_complete",
	);

/** Streams whose read failed (navigation, an unsuccessful page, a browser
 *  error): reported through reportStreamFailure, rows upsert, no STATE. */
const failedReads = (harness: ReturnType<typeof makeRecordingEmit>): string[] =>
	harness.protocolMessages
		.filter(
			(m) => m.type === "SKIP_RESULT" && m.reason === "stream_collection_failed",
		)
		.map((m) => String((m as { stream: string }).stream))
		.sort();

const failedReadIndex = (harness: ReturnType<typeof makeRecordingEmit>): number =>
	harness.protocolMessages.findIndex(
		(m) => m.type === "SKIP_RESULT" && m.reason === "stream_collection_failed",
	);

test("collectAllStreams: a posts timeout after a valid page emits that page, then skips the stream as unproven", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [timelinePage("p1", true), null],
		requestedStreams: ["posts", "post_likes"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted.filter((e) => e.stream === "posts").map((e) => e.data.id),
		["p1"],
	);
	assert.deepEqual(unprovenInventories(harness), ["post_likes", "posts"]);
	assert.ok(
		recordIndex(harness, "posts") < unprovenIndex(harness),
		"records are emitted before the failure is reported",
	);
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "STATE"),
		false,
		"a failed walk never finishes with STATE",
	);
});

test("collectAllStreams: an HTTP 503 on a later posts page emits earlier pages, then reports the stream as a failed read", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [
			timelinePage("p1", true),
			timelinePage("p2", true),
			{ json: { errors: [{ message: "unavailable" }] }, status: 503 },
		],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted.filter((e) => e.stream === "posts").map((e) => e.data.id),
		["p1", "p2"],
	);
	assert.deepEqual(failedReads(harness), ["posts"]);
	assert.ok(recordIndex(harness, "posts") < failedReadIndex(harness));
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "STATE"),
		false,
	);
});

test("collectAllStreams: a browser error while advancing posts keeps the earlier page and reports a failed read", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		pageOptions: { scrollFailure: true },
		postsScript: [timelinePage("p1", true)],
		requestedStreams: ["post_likes", "posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted.filter((e) => e.stream === "posts").map((e) => e.data.id),
		["p1"],
	);
	assert.deepEqual(failedReads(harness), ["post_likes", "posts"]);
	assert.ok(recordIndex(harness, "posts") < failedReadIndex(harness));
});

test("collectAllStreams: a first-page posts failure emits nothing and reports the stream as a failed read", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: [{ json: {}, status: 503 }],
		requestedStreams: ["posts"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.equal(harness.emitted.filter((e) => e.stream === "posts").length, 0);
	assert.deepEqual(failedReads(harness), ["posts"]);
});

test("collectAllStreams: an HTTP 503 on a later following page emits earlier pages, then reports the stream as a failed read", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {
			"/api/v1/friendships/u1/following/": [
				{
					json: {
						has_more: true,
						next_max_id: "page2",
						users: [{ pk: "f1", username: "followed1" }],
					},
					status: 200,
				},
				{ json: { message: "unavailable" }, status: 503 },
			],
		},
		harness,
		requestedStreams: ["following"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted
			.filter((e) => e.stream === "following")
			.map((e) => e.data.username),
		["followed1"],
	);
	assert.deepEqual(failedReads(harness), ["following"]);
	assert.ok(recordIndex(harness, "following") < failedReadIndex(harness));
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "STATE"),
		false,
	);
});

test("collectAllStreams: a browser error on a later following page keeps earlier pages and reports a failed read", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {
			"/api/v1/friendships/u1/following/": [
				{
					json: {
						has_more: true,
						next_max_id: "page2",
						users: [{ pk: "f1", username: "followed1" }],
					},
					status: 200,
				},
				// An undefined slot makes the fake page.evaluate throw.
				undefined as unknown as ScriptedFetch,
			],
		},
		harness,
		requestedStreams: ["following"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(
		harness.emitted
			.filter((e) => e.stream === "following")
			.map((e) => e.data.username),
		["followed1"],
	);
	assert.deepEqual(failedReads(harness), ["following"]);
	assert.ok(recordIndex(harness, "following") < failedReadIndex(harness));
});

test("collectAllStreams: a first-page following failure emits nothing and reports the stream as a failed read", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {
			"/api/v1/friendships/u1/following/": [
				{ json: { message: "unavailable" }, status: 503 },
			],
		},
		harness,
		requestedStreams: ["following"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.equal(
		harness.emitted.filter((e) => e.stream === "following").length,
		0,
	);
	assert.deepEqual(failedReads(harness), ["following"]);
});

// ─── Invariant 5: ads merges three DOM-scraped lists with a kind discriminator ──

test("collectAllStreams: ads completes independently when profile web_info is unavailable, with every surface reached", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { calls, page, waitConditions } = makeFakePage({
		categoriesAvailable: true,
		categoryComplete: true,
		categoryRows: [{ description: "Music affinity", name: "Music" }],
		dialogComplete: [true, true, true],
		dialogScrapes: [["Acme Corp"], ["Sports & Fitness"]],
		fetchScript: {},
		webInfoUser: null,
	});
	const requested = new Map([
		["profile", { name: "profile" }],
		["ads", { name: "ads" }],
	]);
	const harnessCtx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		state: {},
	};

	await collectAllStreams(
		harnessCtx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const ads = harness.emitted.filter((e) => e.stream === "ads");
	const kinds = ads.map((a) => a.data.kind).sort();
	assert.deepEqual(kinds, ["ad_category", "ad_topic", "advertiser"]);
	assert.ok(
		waitConditions.some((condition) => condition.includes("Advertisers using your activity")),
	);
	assert.ok(
		waitConditions.some((condition) => condition.includes("Manage info")),
	);
	assert.ok(
		waitConditions.some((condition) =>
			condition.includes("Categories used to reach you"),
		),
	);
	assert.deepEqual(streamFailures(harness), ["profile"]);
	assert.equal(calls.includes("/accounts/web_info/"), true);
	assertAdsComplete(harness, 3);
});

test("collectAllStreams: ads with every surface reached and verified empty is proven complete", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { page } = makeFakePage({
		categoriesAvailable: true,
		categoryEmptyMessage: true,
		categoryRows: [],
		dialogScrapes: [[], []],
		dialogEmptyMessages: [true, true],
		fetchScript: {},
		webInfoUser: WEB_INFO_USER,
	});
	const requested = new Map([["ads", { name: "ads" }]]);
	const harnessCtx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		state: {},
	};

	await collectAllStreams(
		harnessCtx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.equal(harness.emitted.length, 0);
	// Every section shows its source-authored empty message, so each surface is
	// reached and the empty ads inventory is proven complete.
	assertAdsComplete(harness, 0);
});

test("collectAllStreams: positive advertiser source count vetoes stale empty copy", async () => {
	const harness = await collectAdsInChromium({
		ads: htmlPage(
			advertisersControl(
				'<div role="dialog"><div role="list" aria-setsize="2"></div><p>No advertisers</p></div>',
			),
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list" aria-setsize="0"></div><p>No categories</p></div>',
				),
			),
		),
		adTopics: htmlPage(
			'<div role="dialog"><div role="list" aria-setsize="0"></div><p>No ad topics</p></div>',
		),
	});

	assert.equal(
		adsCoverage(harness),
		undefined,
		"ads layout never earns surface coverage",
	);
	assertAdsStreamFailure(harness, "advertisers");
});

test("collectAllStreams: nonempty ads with one surface unreached emits records but skips as not proven complete", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { page } = makeFakePage({
		categoriesAvailable: true,
		categoryRows: [{ description: "Music affinity", name: "Music" }],
		dialogComplete: [true, true],
		dialogScrapes: [["Acme Corp"], ["Sports & Fitness"]],
		fetchScript: {},
		webInfoUser: WEB_INFO_USER,
	});
	const requested = new Map([["ads", { name: "ads" }]]);
	const harnessCtx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		state: {},
	};

	await collectAllStreams(
		harnessCtx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	assert.deepEqual(harness.emitted.map((record) => record.data.kind).sort(), [
		"ad_category",
		"ad_topic",
		"advertiser",
	]);
	// The rows upsert; a surface that was not reached keeps the list unproven.
	const skip = assertAdsUnproven(harness);
	assert.match(String((skip.diagnostics as { reason?: string } | undefined)?.reason), /sections not reached/);
});

test("scrapeAdvertisers waits for items that arrive after the list shell", async () => {
	const { page, waitConditions } = makeFakePage({
		delayFirstDialogItems: true,
		dialogComplete: [true],
		dialogScrapes: [["Acme Corp"]],
		fetchScript: {},
	});

	assert.deepEqual(await scrapeAdvertisers(page), {
		items: ["Acme Corp"],
		reached: true,
		step: null,
		surface: "advertisers",
	});
	assert.ok(
		waitConditions.some((condition) =>
			condition.includes('[role="dialog"] [role="list"]'),
		),
		"the scrape must wait for the dialog list shell before settling",
	);
});

test("scrapeAdvertisers waits for hidden-then-revealed rows to settle", async () => {
	const clock = makeVirtualAdsClock();
	const { page } = makeFakePage({
		dialogClassifications: [
			{ kind: "loading" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ complete: true, items: ["Acme Corp"], kind: "data" },
		],
		dialogReached: [true],
		dialogScrapes: [["Acme Corp"]],
		fetchScript: {},
	});

	assert.deepEqual(await scrapeAdvertisers(page, clock), {
		items: ["Acme Corp"],
		reached: true,
		step: null,
		surface: "advertisers",
	});
	assert.ok(clock.now() >= 2_500);
});

test("scrapeAdvertisers rejects transient data followed by stable unavailable", async () => {
	const clock = makeVirtualAdsClock();
	const { page } = makeFakePage({
		dialogClassifications: [
			{ complete: true, items: ["Acme Corp"], kind: "data" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
			{ kind: "unavailable" },
		],
		dialogReached: [true],
		dialogScrapes: [["Acme Corp"]],
		fetchScript: {},
	});

	assert.deepEqual(await scrapeAdvertisers(page, clock), {
		items: [],
		reached: false,
		step: "destination_list_not_found",
		surface: "advertisers",
	});
	assert.ok(clock.now() >= 2_500);
});

test("scrapeAdvertisers preserves a genuine empty list after the settle window", async () => {
	const { page } = makeFakePage({
		dialogScrapes: [[]],
		fetchScript: {},
		dialogEmptyMessages: [true],
		waitEmptySettle: true,
	});
	const startedAt = Date.now();

	assert.deepEqual(await scrapeAdvertisers(page), {
		items: [],
		reached: true,
		step: "reached_empty",
		surface: "advertisers",
	});
	assert.ok(Date.now() - startedAt >= 2_500);
});

test("scrapeTargetingCategories ignores hidden stale dialogs before the active categories dialog", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://accountscenter.instagram.com/**", (route) =>
			route.fulfill({
				contentType: "text/html",
				status: 200,
				body: `
					<html><body>
						<div role="tab">Manage info</div>
						<div role="tabpanel"><a>Categories used to reach you</a></div>
						<div role="dialog" style="display:none">
							<div role="list">
								<div role="listitem"><span>Hidden stale category</span><button>Remove</button></div>
							</div>
						</div>
						<div role="dialog">
							<div role="list" aria-setsize="1">
								<div role="listitem" aria-posinset="1" aria-setsize="1"><span>Music</span><span>Based on activity</span><button>Remove</button></div>
							</div>
						</div>
					</body></html>`,
			}),
		);

		assert.deepEqual(await scrapeTargetingCategories(page), {
			items: [{ description: "Based on activity", name: "Music" }],
			reached: true,
			step: null,
			surface: "targeting_categories",
		});
	} finally {
		await browser.close();
	}
});

test("collectAllStreams: ads missing a surface keeps its rows and skips only the ads stream", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { page, waitRejections } = makeFakePage({
		categoriesAvailable: false,
		dialogComplete: [true, true, true],
		dialogScrapes: [["Acme Corp"], ["Sports & Fitness"]],
		fetchScript: {},
		webInfoUser: WEB_INFO_USER,
	});
	const requested = new Map([["ads", { name: "ads" }]]);
	const harnessCtx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		state: {},
	};

	await collectAllStreams(
		harnessCtx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	// An unreachable optional section never fails the run: the ads rows that
	// were read still upsert and only the ads stream is skipped, retryably.
	assert.deepEqual(
		harness.emitted.map((record) => record.data.kind).sort(),
		["ad_topic", "advertiser"],
	);
	assertAdsStreamFailure(harness, "targeting_categories");
	assert.deepEqual(streamFailures(harness), []);
	assert.ok(
		waitRejections.some((condition) => condition.includes("Manage info")),
		"an unavailable Manage info tab must reject its Playwright-style wait",
	);
});

test("collectAllStreams: an unreachable ads section does not fail the run or the other streams", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {
			"/api/v1/friendships/u1/following/": [
				{
					json: {
						owner: {id: "u1", username: "testuser"},
						has_more: false,
						next_max_id: null,
						users: [{ pk: "f1", username: "followed1" }],
					},
					status: 200,
				},
			],
		},
		harness,
		pageOptions: {
			categoriesAvailable: false,
			dialogComplete: [true, true],
			dialogScrapes: [["Acme Corp"], ["Sports & Fitness"]],
		},
		requestedStreams: ["following", "ads"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	// The run reports no stream failure, so the runtime ends it DONE succeeded.
	assert.deepEqual(streamFailures(harness), []);
	// Ads rows still upsert; the unreachable section becomes a retryable skip
	// for the ads stream only.
	assert.deepEqual(
		harness.emitted
			.filter((record) => record.stream === "ads")
			.map((record) => record.data.kind)
			.sort(),
		["ad_topic", "advertiser"],
	);
	assertAdsStreamFailure(harness, "targeting_categories");
	// The other stream completes from its own end signal and keeps its STATE.
	assert.deepEqual(
		harness.emitted
			.filter((record) => record.stream === "following")
			.map((record) => record.data.username),
		["followed1"],
	);
	assert.deepEqual(
		harness.protocolMessages
			.filter((m) => m.type === "STATE")
			.map((m) => (m as { stream: string }).stream),
		["following"],
	);
	assert.deepEqual(unprovenInventories(harness), ["ads"]);
});

test("collectAllStreams: dialog without its intended list emits SKIP_RESULT", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { page } = makeFakePage({
		categoriesAvailable: true,
		categoryEmptyMessage: true,
		categoryRows: [],
		dialogReached: [false, true],
		dialogScrapes: [[], []],
		dialogEmptyMessages: [true, true],
		fetchScript: {},
		webInfoUser: WEB_INFO_USER,
	});
	const harnessCtx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested: new Map([["ads", { name: "ads" }]]),
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		state: {},
	};

	await collectAllStreams(
		harnessCtx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const skip = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT" && m.stream === "ads",
	);
	assert.ok(
		skip,
		"a dialog without its list must not count as a reached surface",
	);
	assert.equal(skip.reason, "inventory_not_proven_complete");
	assert.ok(skip.message?.includes("advertisers ("));
	assert.ok(skip.message?.includes("ad_topics ("));
});

test("collectAllStreams: successful category clicks without a destination list emit SKIP_RESULT", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { page } = makeFakePage({
		categoriesAvailable: true,
		categoryDestinationReached: false,
		categoryRows: [],
		dialogScrapes: [[], []],
		dialogEmptyMessages: [true, true],
		fetchScript: {},
		webInfoUser: WEB_INFO_USER,
	});
	const harnessCtx: BrowserCollectContext = {
		assist: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		reportStreamFailure: makeReportStreamFailure(harness.emit),
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested: new Map([["ads", { name: "ads" }]]),
		scope: { streams: [] },
		sendInteraction: async (): Promise<never> => {
			throw new Error("not implemented");
		},
		state: {},
	};

	await collectAllStreams(
		harnessCtx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const skip = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT" && m.stream === "ads",
	);
	assert.ok(
		skip,
		"clicking through without a destination list must not count as reached",
	);
	assert.equal(skip.reason, "inventory_not_proven_complete");
	assert.ok(skip.message?.includes("targeting_categories ("));
});

test("collectAllStreams: ads navigation failure reports only a bounded surface step", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		pageOptions: {
			categoriesAvailable: true,
			categoryComplete: true,
			categoryRows: [{ description: null, name: "Music" }],
			dialogComplete: [true, true],
			dialogScrapes: [["Acme"], ["Sports"]],
			navigationFailures: ["/ads/ad_topics/"],
		},
		requestedStreams: ["ads"],
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);

	const skip = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT" && m.stream === "ads",
	);
	assert.ok(skip);
	assert.equal(skip.reason, "inventory_not_proven_complete");
	assert.ok(skip.message?.includes("ad_topics ("));
	assert.deepEqual(
		harness.emitted.map((record) => record.data.kind),
		["advertiser", "ad_category"],
	);
});

// ─── Real-Chromium ports of the #221 ads classifier fixtures ───────────
//
// These tests prove browser geometry and visibility that linkedom cannot.
// Completion rule: a surface is reached only on the source's exact visible
// empty message or a source ARIA total that matches the visible items.
// Static fixtures use the virtual ads clock; race fixtures (transient,
// hidden-then-revealed, appended-after-View-all) use the real clock so the
// page script actually races the settle window.

const ACCOUNTS_CENTER_ROUTE = "https://accountscenter.instagram.com/**";
const TOPIC_UI_ONLY_PATTERN = "^(?:special topic|see less)$";

/** Serve `body` for every Accounts Center path in a fresh headless Chromium
 *  page, run `scrape`, and always close the browser. */
async function withAccountsCenterPage<T>(
	body: string,
	scrape: (page: Page) => Promise<T>,
): Promise<T> {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route(ACCOUNTS_CENTER_ROUTE, (route) =>
			route.fulfill({ body, contentType: "text/html", status: 200 }),
		);
		return await scrape(page);
	} finally {
		await browser.close();
	}
}

const htmlPage = (...parts: string[]): string =>
	`<html><body>${parts.join("")}</body></html>`;

/** Legacy advertisers button that opens `dialogHtml` (no single quotes) on click. */
const legacyAdvertisersControl = (dialogHtml: string): string => `
	<div role="button" aria-label="Advertisers">Advertisers</div>
	<script>
		document.querySelector('[role="button"][aria-label]').addEventListener('click', () => {
			document.body.insertAdjacentHTML('beforeend', '${dialogHtml}');
		});
	</script>`;

/** Manage info tab and advertisers link that opens `dialogHtml` (no single quotes). */
const advertisersControl = (dialogHtml: string): string => `
	<div role="tab">Manage info</div>
	<div role="tabpanel"><a>Advertisers using your activity</a></div>
	<script>
		document.querySelector('[role="tabpanel"] a').addEventListener('click', () => {
			document.body.insertAdjacentHTML('beforeend', '${dialogHtml}');
		});
	</script>`;

/** Manage info tab and categories link that run `clickScript` on click. */
const categoriesControl = (
	clickScript: string,
	entry: "button" | "link" = "link",
): string => `
	<div role="tab">Manage info</div>
	<div role="tabpanel">${entry === "button" ? "<button>Categories used to reach you</button>" : "<div role=\"link\">Categories used to reach you</div>"}</div>
	<script>
		document.querySelector('${entry === "button" ? "[role=tabpanel] button" : "[role=link]"}').addEventListener('click', () => {
			${clickScript}
		});
	</script>`;

const insertDialog = (dialogHtml: string): string =>
	`document.body.insertAdjacentHTML('beforeend', '${dialogHtml}');`;

const INSTAGRAM_WEB_INFO_HTML = `<html><body><script type="application/json" data-sjs>${JSON.stringify(
	["PolarisViewer", "u1", { data: WEB_INFO_USER }],
)}</script></body></html>`;

/** Run `collectAllStreams` for the ads stream against a real Chromium page.
 *  Instagram web_info and both Accounts Center paths are served locally. */
async function collectAdsInChromium(pages: {
	ads: string;
	adTopics: string;
	observePath?: (path: string, cookie: string) => void;
}): Promise<ReturnType<typeof makeRecordingEmit>> {
	const harness = makeRecordingEmit(validateRecord);
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route("https://www.instagram.com/**", (route) =>
			route.fulfill({
				body: new URL(route.request().url()).pathname.startsWith(
					"/accounts/web_info/",
				)
					? INSTAGRAM_WEB_INFO_HTML
					: "<html><body></body></html>",
				contentType: "text/html",
				status: 200,
			}),
		);
		await page.route(ACCOUNTS_CENTER_ROUTE, (route) => {
			pages.observePath?.(
				new URL(route.request().url()).pathname,
				route.request().headers().cookie ?? "",
			);
			return route.fulfill({
				body: new URL(route.request().url()).pathname.startsWith(
					"/ads/ad_topics/",
				)
					? pages.adTopics
					: pages.ads,
				contentType: "text/html",
				status: 200,
			});
		});
		const ctx: BrowserCollectContext = {
			assist: async (): Promise<never> => {
				throw new Error("not implemented");
			},
			capture: null,
			completeAssistance: async () => undefined,
			context: {} as BrowserCollectContext["context"],
			credentials: {},
			detailGaps: [],
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			emittedAt: EMITTED_AT,
			page,
			progress: async () => undefined,
			reportStreamFailure: makeReportStreamFailure(harness.emit),
			requestDetailGapPage: async (): Promise<readonly never[]> => [],
			requested: new Map([["ads", { name: "ads" }]]),
			scope: { streams: [] },
			sendInteraction: async (): Promise<never> => {
				throw new Error("not implemented");
			},
			state: {},
		};
		await collectAllStreams(
			ctx,
			NO_DELAY,
			TEST_POSTS_CLOCK,
			makeVirtualAdsClock(),
			TEST_PROFILE_CLOCK,
		);
		return harness;
	} finally {
		await browser.close();
	}
}

test("collectAllStreams: opens targeting categories before advertiser and topic pagination", async () => {
	const requests: Array<{ cookie: string; path: string }> = [];
	const ads = htmlPage(
		`<button type="button" aria-label="Advertisers">Advertisers</button>
		<script>document.querySelector('button').addEventListener('click', () => {
			document.cookie = 'advertiser=1; path=/';
			document.body.insertAdjacentHTML('beforeend', '<section role="dialog"><div role="list" aria-setsize="0"></div><p>No advertisers</p></section>');
		});</script>`,
		categoriesControl(
			`document.cookie = 'targeting=1; path=/'; document.body.insertAdjacentHTML('beforeend', '<section role="dialog"><div role="list" aria-setsize="1"><div role="listitem" aria-posinset="1"><span>Sample Category</span><button>Remove</button></div></div></section>');`,
			"button",
		),
	);
	const harness = await collectAdsInChromium({
		ads,
		adTopics: htmlPage(
			'<section role="dialog"><div role="list"></div><p>No ad topics</p></section>',
		),
		observePath: (path, cookie) => requests.push({ path, cookie }),
	});

	assert.ok(
		requests.some(
			({ cookie, path }) => path === "/ads/" && cookie.includes("targeting=1"),
		) &&
			requests.some(
				({ cookie, path }) =>
					path === "/ads/ad_topics/" && cookie.includes("targeting=1"),
			),
		`targeting categories must be clicked before advertiser pagination; visited ${JSON.stringify(requests.map(({ path, cookie }) => ({ path, targetingSeen: cookie.includes("targeting=1") })))}`,
	);
	assert.equal(
		harness.emitted.filter((record) => record.data.kind === "ad_category").length,
		1,
	);
});

function adsCoverage(
	harness: ReturnType<typeof makeRecordingEmit>,
): EmittedMessage | undefined {
	return harness.protocolMessages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "ads",
	);
}

/** Ads rows still upsert; an unproven ads scan becomes a retryable skip for
 * that stream only, never coverage or STATE. */
function assertAdsUnproven(
	harness: ReturnType<typeof makeRecordingEmit>,
): Extract<EmittedMessage, { type: "SKIP_RESULT" }> {
	const skip = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT" && m.stream === "ads",
	);
	assert.ok(skip, "an unproven ads scan must skip the ads stream");
	assert.equal(skip.reason, "inventory_not_proven_complete");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "ads",
		),
		false,
	);
	assert.equal(
		adsCoverage(harness),
		undefined,
		"an unreached ads surface never earns coverage",
	);
	return skip;
}

/** Every ads surface reached: coverage and STATE are emitted, and no skip. */
function assertAdsComplete(
	harness: ReturnType<typeof makeRecordingEmit>,
	read: number,
): void {
	const coverage = adsCoverage(harness);
	assert.ok(coverage, "every ads surface reached must emit DETAIL_COVERAGE");
	assert.equal(coverage.type === "DETAIL_COVERAGE" && coverage.considered, read);
	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "STATE" && m.stream === "ads",
		),
		true,
		"every ads surface reached must emit STATE",
	);
	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "SKIP_RESULT" && m.stream === "ads",
		),
		false,
		"a proven ads scan must not skip the stream",
	);
}

function assertAdsStreamFailure(
	harness: ReturnType<typeof makeRecordingEmit>,
	missingSurfaces: string,
): void {
	const skip = assertAdsUnproven(harness);
	for (const surface of missingSurfaces.split(", ")) {
		assert.ok(
			skip.message?.includes(`${surface} (`),
			`the skip names the unreached ${surface} section`,
		);
	}
}

const ADVERTISERS_UNAVAILABLE = {
	items: [],
	reached: false,
	step: "destination_list_not_found",
	surface: "advertisers",
} as const;
const AD_TOPICS_UNAVAILABLE = {
	items: [],
	reached: false,
	step: "destination_list_not_found",
	surface: "ad_topics",
} as const;
// A row read before the dialog failed stays emitted; completion is what fails.
const CATEGORIES_UNAVAILABLE_AFTER_ROW = {
	items: [{ description: null, name: "Category A" }],
	reached: false,
	step: "destination_list_not_found",
	surface: "targeting_categories",
} as const;

const CATEGORIES_UNAVAILABLE = {
	items: [],
	reached: false,
	step: "destination_list_not_found",
	surface: "targeting_categories",
} as const;

test("ads re-land: a reappearing expansion control keeps categories partial", async () => {
	const result = await withAccountsCenterPage(htmlPage(categoriesControl(`
		${insertDialog('<div role="dialog"><div role="list"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button id="returning-control">View all</button></div>')}
		const control = document.querySelector('#returning-control');
		control.addEventListener('click', () => {
			control.style.display = 'none';
			document.querySelector('[role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category B</span><button role="button">Remove</button></div>');
			setTimeout(() => { control.style.display = ''; }, 2000);
		});`)), (page) => scrapeTargetingCategories(page));
	assert.deepEqual(result.items.map((item) => item.name), ["Category A", "Category B"]);
	assert.equal(result.reached, false);
	assert.equal(result.step, "destination_list_not_found");
});

test("ads re-land: page-local topic totals do not hide the second page", async () => {
	const result = await withAccountsCenterPage(`<html><body>
		<div role="dialog"><div role="list" aria-setsize="2">
			<div role="listitem" aria-posinset="1" aria-setsize="2">Travel</div>
			<div role="listitem" aria-posinset="2" aria-setsize="2">Sports</div>
		</div><button id="topic-more">See more</button></div>
		<script>document.querySelector('#topic-more').addEventListener('click', (event) => {
			event.currentTarget.style.display = 'none';
			document.querySelector('[role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem">Music</div>');
		});</script></body></html>`, (page) => scrapeAdTopics(page, makeVirtualAdsClock()));
	assert.deepEqual(result.items, ["Travel", "Sports", "Music"]);
	assert.equal(result.reached, false, "the source total contradicts three observed topics");
});

test("ads re-land: expanding one topics list does not prove a second list complete", async () => {
	const result = await withAccountsCenterPage(`<html><body>
		<div role="dialog">
			<div role="list" id="topics-a"><div role="listitem">Travel</div></div>
			<button id="topic-more">See more</button>
			<div role="list" id="topics-b"><div role="listitem">Music</div></div>
		</div>
		<script>document.querySelector('#topic-more').addEventListener('click', (event) => {
			event.currentTarget.remove();
			document.querySelector('#topics-a').insertAdjacentHTML('beforeend', '<div role="listitem">Sports</div>');
		});</script></body></html>`, (page) => scrapeAdTopics(page, makeVirtualAdsClock()));
	assert.deepEqual([...result.items].sort(), ["Music", "Sports", "Travel"]);
	assert.equal(result.reached, false, "list B has no count and was never expanded");
});

test("ads re-land: legacy advertisers expand without emitting the See more control", async () => {
	const result = await withAccountsCenterPage(htmlPage(
		legacyAdvertisersControl('<div role="dialog"><div role="list"><div role="listitem"><button>Advertiser A</button></div><div role="listitem"><button id="legacy-more">See more</button></div></div></div>'),
		`<script>document.addEventListener('click', (event) => {
			if (event.target.id !== 'legacy-more') return;
			event.target.closest('[role="listitem"]').remove();
			document.querySelector('[role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem"><button>Advertiser B</button></div>');
		});</script>`,
	), (page) => scrapeAdvertisers(page, makeVirtualAdsClock()));
	assert.deepEqual(result.items, ["Advertiser A", "Advertiser B"]);
	assert.equal(result.reached, true);
});

test("ads re-land: a failed ads emit preserves the following result", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: { "/api/v1/friendships/u1/following/": [{
			json: { owner: {id: "u1", username: "testuser"}, has_more: false,
				next_max_id: null, users: [{pk: "f1", username: "followed1"}] }, status: 200,
		}] },
		harness,
		pageOptions: {categoriesAvailable: false, dialogComplete: [true, true],
			dialogScrapes: [["Acme Corp"], ["Sports & Fitness"]]},
		requestedStreams: ["following", "ads"],
	});
	const emitRecord = ctx.emitRecord;
	ctx.emitRecord = async (stream, data) => {
		if (stream === "ads") throw new Error("synthetic ads emit failure");
		await emitRecord(stream, data);
	};
	await collectAllStreams(ctx, NO_DELAY, TEST_POSTS_CLOCK, makeVirtualAdsClock(), TEST_PROFILE_CLOCK);
	assert.deepEqual(streamFailures(harness), ["ads"]);
	assert.ok(harness.protocolMessages.some((item) => item.type === "STATE" && item.stream === "following"));
});

test("Meta browser-bound code does not use eval workarounds", async () => {
	const source = await readFile(new URL("./index.ts", import.meta.url), "utf8");
	assert.equal(source.includes("new Function"), false);
	assert.equal(source.includes("eval("), false);
	assert.equal(source.includes("globalThis.__name"), false);
});

test("classifyAdsDialogInPage returns closed states for reviewer fixtures", async () => {
	const cases: Array<{
		body: string;
		expected: ReturnType<typeof classifyAdsDialogInPage>;
		name: string;
	}> = [
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list" style="display:none"><div role="listitem">Travel</div></div></div>',
			expected: { kind: "loading" },
			name: "hidden list holding data",
		},
		{
			body: '<main><form action="/accounts/login/"><input type="password"></form></main>',
			expected: { kind: "unavailable" },
			name: "login wall without a reached ads dialog",
		},
		{
			body: '<main><form action="/challenge/"><h2>Confirm it is you</h2></form></main>',
			expected: { kind: "unavailable" },
			name: "challenge page without a reached ads dialog",
		},
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem" aria-setsize="2" aria-posinset="1">Travel</div></div></div>',
			expected: { complete: false, items: ["Travel"], kind: "data" },
			name: "partial ads dialog without a continuation control",
		},
		{
			body: '<div role="dialog"><div role="progressbar" aria-label="Loading ad topics"></div><div role="list" style="min-height:40px"></div></div>',
			expected: { kind: "loading" },
			name: "progressbar",
		},
		{
			body: '<div role="dialog"><div role="list" style="min-height:40px"></div><div role="list"><div role="listitem">Travel</div></div></div>',
			expected: { complete: false, items: ["Travel"], kind: "data" },
			name: "later populated list without a source total",
		},
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem"><button>Special topic</button></div><div role="listitem"><button>See less</button></div></div></div>',
			expected: { kind: "unavailable" },
			name: "control-only interface rows without an empty message",
		},
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem">Special topic</div><div role="listitem">See less</div></div></div>',
			expected: { complete: false, items: ["Special topic", "See less"], kind: "data" },
			name: "plain-text rows named like interface labels are data",
		},
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem">Special topic</div><div role="listitem"><span style="display:none">Travel</span><button>See less</button></div></div></div>',
			expected: { kind: "loading" },
			name: "hidden Travel plus known control",
		},
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem"><span style="display:none">Travel</span><button>See less</button></div><div role="listitem">Travel</div></div></div>',
			expected: { kind: "loading" },
			name: "hidden unresolved sibling keeps a visible topic loading",
		},
		{
			body: '<div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem" style="display:none">Hidden topic</div><div role="listitem">Travel</div></div></div>',
			expected: { kind: "loading" },
			name: "hidden listitem sibling keeps a visible topic loading",
		},
		{
			body: '<div role="dialog"><div role="list"><div role="listitem"><button>Special topic</button></div><div role="listitem"><button>See less</button></div></div><div>No ad topics</div></div>',
			expected: { kind: "verified_empty" },
			name: "control-only interface rows with empty copy",
		},
	];
	const topicArgs = {
		emptyMessage: "No ad topics",
		uiOnlyPatternSource: TOPIC_UI_ONLY_PATTERN,
	};
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		const actual: Array<{
			name: string;
			result: ReturnType<typeof classifyAdsDialogInPage>;
		}> = [];
		for (const fixture of cases) {
			await page.setContent(`<html><body>${fixture.body}</body></html>`);
			actual.push({
				name: fixture.name,
				result: await page.evaluate(classifyAdsDialogInPage, topicArgs),
			});
		}
		assert.deepEqual(
			actual,
			cases.map(({ expected, name }) => ({ name, result: expected })),
		);

		await page.setContent(`
			<html><body>
				<div role="dialog"><h2>Ad topics</h2><div role="list">
					<div role="listitem"><button>Special topic</button></div>
					<div role="listitem"><span id="topic" style="display:none">Travel</span><button>See less</button></div>
				</div></div>
			</body></html>`);
		assert.deepEqual(await page.evaluate(classifyAdsDialogInPage, topicArgs), {
			kind: "loading",
		});
		await page.evaluate(() => {
			const topic = document.querySelector("#topic") as HTMLElement | null;
			if (topic) topic.style.display = "inline";
		});
		assert.deepEqual(await page.evaluate(classifyAdsDialogInPage, topicArgs), {
			complete: false,
			items: ["Travel"],
			kind: "data",
		});

		await page.setContent(
			'<html><body><div role="dialog"><div role="list"><div role="listitem"><button>Acme Corp</button></div></div></div></body></html>',
		);
		assert.deepEqual(
			await page.evaluate(classifyAdsDialogInPage, {
				emptyMessage: "No advertisers",
			}),
			{ complete: false, items: ["Acme Corp"], kind: "data" },
		);
	} finally {
		await browser.close();
	}
});

// ─── scrapeAdvertisers ───────────────────────────────────────────────────

test("scrapeAdvertisers keeps a settled blank list unavailable", async () => {
	const clock = makeVirtualAdsClock();
	const result = await withAccountsCenterPage(
		htmlPage(
			advertisersControl(
				'<div role="dialog" style="width:200px;min-height:80px"><div role="list" style="min-height:40px"></div></div>',
			),
		),
		(page) => scrapeAdvertisers(page, clock),
	);

	assert.deepEqual(result, ADVERTISERS_UNAVAILABLE);
	assert.ok(clock.now() >= 2_500, "the blank list settled before rejection");
});

test("scrapeAdvertisers rejects visible rows when an advertiser error is present", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			advertisersControl(
				'<div role="dialog"><div role="list"><div role="listitem">Advertiser A</div></div><div role="alert">Some advertisers could not be loaded. Try again.</div></div>',
			),
		),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, ADVERTISERS_UNAVAILABLE);
});

test("scrapeAdvertisers accepts a visible exact empty marker", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			advertisersControl(
				'<div role="dialog"><div role="list" style="min-height:40px"></div><div>No advertisers</div></div>',
			),
		),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [],
		reached: true,
		step: "reached_empty",
		surface: "advertisers",
	});
});

test("scrapeAdvertisers keeps busy exact empty marker unavailable", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			advertisersControl(
				'<div role="dialog" aria-busy="true"><div role="list"></div><div>No advertisers</div></div>',
			),
		),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, ADVERTISERS_UNAVAILABLE);
});

test("scrapeAdvertisers keeps busy rows unavailable", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			advertisersControl(
				'<div role="dialog" aria-busy="true"><div role="list"><div role="listitem">Advertiser A</div></div></div>',
			),
		),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, ADVERTISERS_UNAVAILABLE);
});

// ─── scrapeAdTopics ──────────────────────────────────────────────────────

test("scrapeAdTopics keeps a settled blank list unavailable", async () => {
	const clock = makeVirtualAdsClock();
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog" style="width:200px;min-height:80px"><div role="list" style="min-height:40px"></div></div></body></html>',
		(page) => scrapeAdTopics(page, clock),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
	assert.ok(clock.now() >= 2_500, "the blank list settled before rejection");
});

test("scrapeAdTopics keeps a hidden blank list unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list" style="display:none"></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps an ancestor-hidden blank list unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><section style="display:none"><div role="list"></div></section></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps an opacity-hidden blank list unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list" style="opacity:0;min-height:40px"></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps an ancestor-opacity-hidden blank list unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><section style="opacity:0"><div role="list" style="min-height:40px"></div></section></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps a zero-size blank list unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps hidden later list data unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list" style="min-height:40px"></div><div role="list" style="display:none"><div role="listitem">Fixture topic</div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps visible rows unavailable while another list holds hidden data", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list"><div role="listitem">Visible topic</div></div><div role="list" style="display:none"><div role="listitem">Hidden topic</div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps visible rows unavailable beside a hidden data list even when the source total matches", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list" aria-setsize="1"><div role="listitem">Visible topic</div></div><div role="list" style="display:none"><div role="listitem">Hidden topic</div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps a transient topic followed by hidden data unavailable", async () => {
	const result = await withAccountsCenterPage(
		`
			<html><body>
				<div role="dialog">
					<div role="list" style="min-height:40px"><div role="listitem" id="visible-topic">Visible topic</div></div>
					<div role="list" style="display:none"><div role="listitem">Hidden topic</div></div>
					<div>No ad topics</div>
				</div>
				<script>
					setTimeout(() => document.querySelector('#visible-topic')?.remove(), 1000);
				</script>
			</body></html>`,
		(page) => scrapeAdTopics(page),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps a transient topic followed by a hidden blank list unavailable", async () => {
	const result = await withAccountsCenterPage(
		`
			<html><body>
				<div role="dialog">
					<div role="list" style="min-height:40px"><div role="listitem" id="visible-topic">Visible topic</div></div>
					<div role="list" style="display:none"></div>
					<div>No ad topics</div>
				</div>
				<script>
					setTimeout(() => document.querySelector('#visible-topic')?.remove(), 1000);
				</script>
			</body></html>`,
		(page) => scrapeAdTopics(page),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps semantic loading indicators unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="progressbar" aria-label="Loading ad topics"></div><div role="list" style="min-height:40px"></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics collects visible rows from later dialog lists but cannot complete without a source total", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list" style="min-height:40px"></div><div role="list"><div role="listitem">Travel</div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: ["Travel"],
		reached: false,
		step: "destination_list_not_found",
		surface: "ad_topics",
	});
});

test("scrapeAdTopics ignores hidden list rows and hidden empty marker", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list"><div role="listitem" style="display:none">Hidden Topic</div></div><div><span style="display:none">No ad topics</span></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics keeps settled UI-only rows without an empty marker unavailable", async () => {
	const clock = makeVirtualAdsClock();
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem"><button type="button">Special topic</button></div><div role="listitem"><button type="button">See less</button></div></div></div></body></html>',
		(page) => scrapeAdTopics(page, clock),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
	assert.ok(clock.now() >= 2_500, "the UI-only rows settled before rejection");
});

test("scrapeAdTopics reads plain-text rows named like interface labels as data", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem">Special topic</div><div role="listitem">See less</div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: ["Special topic", "See less"],
		reached: false,
		step: "destination_list_not_found",
		surface: "ad_topics",
	});
});

test("scrapeAdTopics accepts UI-only rows with an empty marker as verified empty", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list"><div role="listitem"><button type="button">Special topic</button></div><div role="listitem"><button type="button">See less</button></div></div><div>No ad topics</div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [],
		reached: true,
		step: "reached_empty",
		surface: "ad_topics",
	});
});

test("scrapeAdTopics collects visible real rows alongside UI-only rows but cannot complete without a source total", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem"><button type="button">Special topic</button></div><div role="listitem">Travel</div><div role="listitem"><button type="button">See less</button></div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: ["Travel"],
		reached: false,
		step: "destination_list_not_found",
		surface: "ad_topics",
	});
});

test("scrapeAdTopics completes real rows alongside UI-only rows when row ARIA positions match", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem"><button type="button">Special topic</button></div><div role="listitem" aria-posinset="1" aria-setsize="1">Travel</div><div role="listitem"><button type="button">See less</button></div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: ["Travel"],
		reached: true,
		step: null,
		surface: "ad_topics",
	});
});

test("scrapeAdTopics keeps unknown control rows unavailable", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem"><button type="button">Special topic</button></div><div role="listitem"><button type="button">Manage topic preferences</button></div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

test("scrapeAdTopics ignores hidden text beside visible controls", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><h2>Ad topics</h2><div role="list"><div role="listitem">Special topic</div><div role="listitem"><span style="display:none">Travel</span><button type="button">Manage topic preferences</button></div></div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, AD_TOPICS_UNAVAILABLE);
});

const hiddenTopicRevealPage = (rowAttributes: string): string => `
	<html><body>
		<div role="dialog"><h2>Ad topics</h2><div role="list">
			<div role="listitem"><button type="button">Special topic</button></div>
			<div role="listitem"${rowAttributes}>
				<span id="topic" style="display:none">Travel</span><button>See less</button>
			</div>
		</div></div>
		<script>
			setTimeout(() => {
				document.getElementById('topic').style.display = 'inline';
			}, 800);
		</script>
	</body></html>`;

test("scrapeAdTopics waits for hidden topic text beside known controls to settle visible", async () => {
	const startedAt = Date.now();
	const result = await withAccountsCenterPage(
		hiddenTopicRevealPage(""),
		(page) => scrapeAdTopics(page),
	);

	assert.deepEqual(result, {
		items: ["Travel"],
		reached: false,
		step: "destination_list_not_found",
		surface: "ad_topics",
	});
	assert.ok(Date.now() - startedAt >= 2_500);
});

test("scrapeAdTopics completes hidden-then-revealed topic text when row ARIA positions match", async () => {
	const startedAt = Date.now();
	const result = await withAccountsCenterPage(
		hiddenTopicRevealPage(' aria-posinset="1" aria-setsize="1"'),
		(page) => scrapeAdTopics(page),
	);

	assert.deepEqual(result, {
		items: ["Travel"],
		reached: true,
		step: null,
		surface: "ad_topics",
	});
	assert.ok(Date.now() - startedAt >= 2_500);
});

test("scrapeAdTopics accepts a visible exact empty marker", async () => {
	const result = await withAccountsCenterPage(
		'<html><body><div role="dialog"><div role="list" style="min-height:40px"></div><div>No ad topics</div></div></body></html>',
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [],
		reached: true,
		step: "reached_empty",
		surface: "ad_topics",
	});
});

// ─── scrapeTargetingCategories ───────────────────────────────────────────

test("scrapeTargetingCategories keeps a self-hiding View all without new rows partial", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			'<button role="button">View all</button>',
			categoriesControl(`
				${insertDialog('<div role="dialog"><div role="list"><div role="listitem"><span>Category</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
					event.currentTarget.style.display = 'none';
				});`),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [{ description: null, name: "Category" }],
		reached: false,
		step: "destination_list_not_found",
		surface: "targeting_categories",
	});
});

const expandedCategoriesPage = (
	firstListAttributes: string,
	laterListAttributes: string,
	hiddenCategoryList = "",
): string =>
	htmlPage(
		categoriesControl(`
			${insertDialog(`<div role="dialog"><div role="list"${firstListAttributes}><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>`)}
			document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
				event.currentTarget.style.display = 'none';
				document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', '<div role="list"${laterListAttributes}><div role="listitem"><span>Category B</span><button role="button">Remove</button></div></div>${hiddenCategoryList}');
			});`),
	);

test("scrapeTargetingCategories keeps a View all that grows only list A from proving a second unchanged list complete", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog"><div id="categories-a" role="list"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button><div id="categories-b" role="list"><div role="listitem"><span>Category C</span><button role="button">Remove</button></div></div></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
					event.currentTarget.remove();
					document.querySelector('#categories-a').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category B</span><button role="button">Remove</button></div>');
				});`),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual([...result.items.map(item => item.name)].sort(), ["Category A", "Category B", "Category C"]);
	assert.equal(result.reached, false, "list B has no count and View all never grew it");
});

test("scrapeTargetingCategories keeps an unrelated appended list from proving an unchanged list complete", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog"><div id="categories-a" role="list"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button><div id="categories-b" role="list"><div role="listitem"><span>Category C</span><button role="button">Remove</button></div></div></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
					event.currentTarget.remove();
					document.querySelector('#categories-a').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category B</span><button role="button">Remove</button></div>');
					document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', '<div id="categories-c" role="list"><div role="listitem"><span>Category D</span><button role="button">Remove</button></div></div>');
				});`),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual([...result.items.map(item => item.name)].sort(), ["Category A", "Category B", "Category C", "Category D"]);
	assert.equal(result.reached, false, "list B was never reached; an appended list does not prove it");
});

test("scrapeTargetingCategories collects visible removable rows across all expanded dialog lists and withholds completion while list A stayed unchanged", async () => {
	const result = await withAccountsCenterPage(
		expandedCategoriesPage("", ""),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [
			{ description: null, name: "Category A" },
			{ description: null, name: "Category B" },
		],
		// List A is visible and unchanged with no total: a new list B does not prove A complete.
		reached: false,
		step: "destination_list_not_found",
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories completes expanded dialog lists when each source total matches", async () => {
	const result = await withAccountsCenterPage(
		expandedCategoriesPage(' aria-setsize="1"', ' aria-setsize="1"'),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [
			{ description: null, name: "Category A" },
			{ description: null, name: "Category B" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories withholds completion when a hidden category row with data remains after View all", async () => {
	const result = await withAccountsCenterPage(
		expandedCategoriesPage("", "", '<div role="list"><div role="listitem" style="display:none"><span>Hidden Category</span><button role="button">Remove</button></div></div>'),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.equal(result.reached, false);
	assert.equal(result.step, "destination_list_not_found");
});

test("scrapeTargetingCategories completes categories that carry a description", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog"><div id="first-screen" role="list"><div role="listitem"><span>Category A</span><span>Based on activity</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
					event.currentTarget.style.display = 'none';
					document.querySelector('#first-screen').style.display = 'none';
					document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', '<div role="list"><div role="listitem"><span>Category A</span><span>Based on activity</span><button role="button">Remove</button></div><div role="listitem"><span>Category B</span><span>Based on activity</span><button role="button">Remove</button></div></div>');
				});`),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [
			{ description: "Based on activity", name: "Category A" },
			{ description: "Based on activity", name: "Category B" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

const appendedAfterViewAllPage = (listAttributes: string): string =>
	htmlPage(
		categoriesControl(`
			${insertDialog(`<div role="dialog"><div role="list"${listAttributes}><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>`)}
			document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
				event.currentTarget.style.display = 'none';
				setTimeout(() => {
					document.querySelector('[role="dialog"] [role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category B</span><button role="button">Remove</button></div><div role="listitem"><span>Category C</span><button role="button">Remove</button></div>');
				}, 500);
			});`),
	);

test("scrapeTargetingCategories waits for rows appended after View all hides, then completes without a source total", async () => {
	const result = await withAccountsCenterPage(
		appendedAfterViewAllPage(""),
		(page) => scrapeTargetingCategories(page),
	);

	assert.deepEqual(result, {
		items: [
			{ description: null, name: "Category A" },
			{ description: null, name: "Category B" },
			{ description: null, name: "Category C" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories completes rows appended after View all hides when the source total matches", async () => {
	const result = await withAccountsCenterPage(
		appendedAfterViewAllPage(' aria-setsize="3"'),
		(page) => scrapeTargetingCategories(page),
	);

	assert.deepEqual(result, {
		items: [
			{ description: null, name: "Category A" },
			{ description: null, name: "Category B" },
			{ description: null, name: "Category C" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories returns unavailable when the dialog list is replaced by an error during settle", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog" style="min-height:40px"><div role="list"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div></div>')}
				setTimeout(() => { document.querySelector('[role="dialog"]').innerHTML = '<div role="alert">Temporarily unavailable</div>'; }, 300);`),
		),
		(page) => scrapeTargetingCategories(page),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE_AFTER_ROW);
});

test("scrapeTargetingCategories waits out a busy dialog before completing after View all", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog" aria-busy="true"><div role="list"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
					event.currentTarget.style.display = 'none';
					document.querySelector('[role="dialog"] [role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category B</span><button role="button">Remove</button></div>');
					setTimeout(() => {
						document.querySelector('[role="dialog"] [role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category C</span><button role="button">Remove</button></div>');
						document.querySelector('[role="dialog"]').setAttribute('aria-busy', 'false');
					}, 3500);
				});`),
		),
		(page) => scrapeTargetingCategories(page),
	);

	assert.deepEqual(result, {
		items: [
			{ description: null, name: "Category A" },
			{ description: null, name: "Category B" },
			{ description: null, name: "Category C" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories ignores hidden empty categories marker", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list"></div><div style="display:none">No categories</div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE);
});

test("scrapeTargetingCategories keeps display-none list with empty marker unavailable", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list" style="display:none"></div><div>No categories</div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE);
});

test("scrapeTargetingCategories ignores visible wrapper with hidden empty text", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list"></div><div><span style="display:none">No categories</span></div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE);
});

test("scrapeTargetingCategories keeps semantic loading indicator unavailable", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="progressbar" aria-label="Loading categories"></div><div role="list" style="min-height:40px"></div><div>No categories</div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE);
});

test("scrapeTargetingCategories treats no-categories alert as unavailable", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list"></div><div role="alert">No categories could not be loaded. Try again.</div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE);
});

test("scrapeTargetingCategories rejects rows when a visible category error is present", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><div role="alert">Some categories could not be loaded. Try again.</div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE_AFTER_ROW);
});

test("scrapeTargetingCategories accepts explicit empty categories marker", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list" style="min-height:40px"></div><div>No categories</div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [],
		reached: true,
		step: "reached_empty",
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories keeps blank categories list without empty marker unavailable", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(
				insertDialog(
					'<div role="dialog" style="width:200px;min-height:80px"><div role="list" style="min-height:40px"></div></div>',
				),
			),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, CATEGORIES_UNAVAILABLE);
});

// ─── collectAllStreams ads completion in Chromium ────────────────────────

const BLANK_ADVERTISERS_DIALOG =
	'<div role="dialog" style="width:200px;min-height:80px"><div role="list" style="min-height:40px"></div></div>';
const BLANK_AD_TOPICS_PAGE =
	'<html><body><div role="dialog" style="width:200px;min-height:80px"><div role="list" style="min-height:40px"></div></div></body></html>';
const EMPTY_AD_TOPICS_PAGE =
	'<html><body><div role="dialog"><div role="list" style="min-height:40px"></div><div>No ad topics</div></div></body></html>';

test("collectAllStreams: category View all ignores hidden page-wide buttons after dialog expansion", async () => {
	const harness = await collectAdsInChromium({
		adTopics: EMPTY_AD_TOPICS_PAGE,
		ads: htmlPage(
			'<button style="display:none">View all</button>',
			advertisersControl(
				'<div role="dialog"><div role="list" style="min-height:40px"></div><div>No advertisers</div></div>',
			),
			categoriesControl(`
				${insertDialog('<div role="dialog"><div role="list" aria-setsize="2"><div role="listitem"><span>Category A</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', (event) => {
					event.currentTarget.style.display = 'none';
					document.querySelector('[role="dialog"] [role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem"><span>Category B</span><button role="button">Remove</button></div>');
				});`),
		),
	});

	// Advertisers and ad topics are verified empty and categories load every
	// row after "View all" is gone, so all three surfaces are reached.
	assertAdsComplete(harness, 2);
	assert.deepEqual(
		harness.emitted
			.filter((record) => record.stream === "ads")
			.map((record) => record.data.kind),
		["ad_category", "ad_category"],
	);
});

test("collectAllStreams: category-only ads reach skips only the ads stream as unproven", async () => {
	const harness = await collectAdsInChromium({
		adTopics: BLANK_AD_TOPICS_PAGE,
		ads: htmlPage(
			advertisersControl(BLANK_ADVERTISERS_DIALOG),
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list" aria-setsize="1"><div role="listitem"><span>Category</span><button role="button">Remove</button></div></div></div>',
				),
			),
		),
	});

	assert.equal(
		adsCoverage(harness),
		undefined,
		"ads layout never earns surface coverage",
	);
	assert.deepEqual(
		harness.emitted.map((record) => record.data.kind),
		["ad_category"],
	);
	assertAdsStreamFailure(harness, "advertisers, ad_topics");
});

test("collectAllStreams: settled blank advertiser and ad-topic lists report an ads stream failure", async () => {
	const harness = await collectAdsInChromium({
		adTopics: BLANK_AD_TOPICS_PAGE,
		ads: htmlPage(
			advertisersControl(BLANK_ADVERTISERS_DIALOG),
			categoriesControl(
				insertDialog(
					'<div role="dialog"><div role="list" style="min-height:40px"></div><div>No categories</div></div>',
				),
			),
		),
	});

	assert.equal(harness.emitted.length, 0);
	assert.equal(
		adsCoverage(harness),
		undefined,
		"ads layout never earns surface coverage",
	);
	assertAdsStreamFailure(harness, "advertisers, ad_topics");
});

test("collectAllStreams: verified empty ad topics alone skips only the ads stream as unproven", async () => {
	const harness = await collectAdsInChromium({
		adTopics: EMPTY_AD_TOPICS_PAGE,
		ads: htmlPage(
			advertisersControl(BLANK_ADVERTISERS_DIALOG),
			categoriesControl(
				insertDialog(
					'<div role="dialog" style="width:200px;min-height:80px"><div role="list" style="min-height:40px"></div></div>',
				),
			),
		),
	});

	assert.equal(harness.emitted.length, 0);
	assert.equal(
		adsCoverage(harness),
		undefined,
		"ads layout never earns surface coverage",
	);
	assertAdsStreamFailure(harness, "advertisers, targeting_categories");
});

// ─── Invariant 6: shape-check catches a drifted record ──────────────────

test("collectAllStreams: profile missing username reports a stream gap without emitting", async () => {
	const harness = makeRecordingEmit(validateRecord);
	// id present but username absent → profileRecord() itself returns null and
	// nothing is emitted, so this proves the null-guard rather than schema
	// rejection; schema-level drift is covered by synthetic-fixture.test.ts.
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		requestedStreams: ["profile"],
		webInfoUser: { id: "u1" },
	});

	await collectAllStreams(
		ctx,
		NO_DELAY,
		TEST_POSTS_CLOCK,
		makeVirtualAdsClock(),
		TEST_PROFILE_CLOCK,
	);
	assert.deepEqual(streamFailures(harness), ["profile"]);
	assert.equal(harness.emitted.length, 0);
});

test("pageShowsLoginOrChallengeControls ignores ordinary profile text and finds real challenge controls", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		const detect = () => page.evaluate(pageShowsLoginOrChallengeControls);

		await page.setContent(
			'<html><body><h1>challenge_runner</h1><p>I enjoy a challenge. checkpoint tracker. security code ideas.</p><a href="/challenge_runner/">profile</a></body></html>',
		);
		assert.equal(await detect(), false);

		await page.setContent(
			'<html><body><p>Verify you are human</p><div data-sitekey="k"></div></body></html>',
		);
		assert.equal(await detect(), true);

		await page.setContent(
			'<html><body><p>Welcome back</p><input type="email" name="email"></body></html>',
		);
		assert.equal(await detect(), true);

		await page.setContent(
			'<html><body><form><input name="verificationCode"></form></body></html>',
		);
		assert.equal(await detect(), true);

		await page.setContent(
			'<html><body><form action="/challenge/action/abc/"><button>Continue</button></form></body></html>',
		);
		assert.equal(await detect(), true);
	} finally {
		await browser.close();
	}
});

// ─── Live-shaped Accounts Center pages and the profile post-count guard ───
// Structure observed live 2026-10-16; every name and count is synthetic.

const LIVE_AD_TOPICS_PAGE = (emptyMessage: string): string =>
	htmlPage(
		`<div role="dialog">
			<h2>Ad topics</h2>
			<h3>Your activity-based topics</h3>
			${emptyMessage}
			<h3>Special topics</h3>
			<div role="list"><div role="listitem"><div role="button"><div><div>Special topics</div><div>Quickly manage if you want to see ads about special topics.</div></div></div></div></div>
			<h3>Your ad topic choices</h3>
			<div role="list"><div role="listitem"><div role="button"><div><div>See less</div><div>You haven't chosen any topics to see less of.</div></div></div></div></div>
		</div>`,
	);

test("scrapeAdTopics proves the live empty page: interface rows are chrome and the source says there are no activity-based topics", async () => {
	const result = await withAccountsCenterPage(
		LIVE_AD_TOPICS_PAGE(
			"<p>You don't currently have any activity-based topics</p>",
		),
		(page) => scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [],
		reached: true,
		step: "reached_empty",
		surface: "ad_topics",
	});
});

test("scrapeAdTopics does not call the live page empty without the source's empty message", async () => {
	const result = await withAccountsCenterPage(LIVE_AD_TOPICS_PAGE(""), (page) =>
		scrapeAdTopics(page, makeVirtualAdsClock()),
	);

	assert.equal(result.reached, false);
	assert.deepEqual(result.items, []);
});

const manageInfoAdvertisersPage = (seeMoreScript: string): string => {
	const rows = (from: number, to: number): string =>
		Array.from(
			{ length: to - from + 1 },
			(_, index) =>
				`<div role="listitem"><div role="button">Advertiser ${from + index}</div></div>`,
		).join("");
	const dialog = `<div role="dialog"><div role="list">${rows(1, 4)}<div role="listitem"><div role="button" id="see-more">See more</div></div></div></div>`;
	return htmlPage(`
		<div role="tab">Manage info</div>
		<div role="tabpanel"><div role="button" id="advertisers-link">Advertisers using your activity or information</div></div>
		<script>
			document.querySelector('#advertisers-link').addEventListener('click', () => {
				document.body.insertAdjacentHTML('beforeend', '${dialog}');
				document.querySelector('#see-more').addEventListener('click', () => {
					${seeMoreScript.replace("ROWS", rows(5, 10))}
				});
			});
		</script>`);
};

test("scrapeAdvertisers opens the live Manage info dialog, expands See more and completes without an ARIA total", async () => {
	const result = await withAccountsCenterPage(
		manageInfoAdvertisersPage(`
			document.querySelector('#see-more').closest('[role="listitem"]').remove();
			setTimeout(() => document.querySelector('[role="list"]').insertAdjacentHTML('beforeend', 'ROWS'), 300);`),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: Array.from({ length: 10 }, (_, index) => `Advertiser ${index + 1}`),
		reached: true,
		step: null,
		surface: "advertisers",
	});
});

test("scrapeAdvertisers stays incomplete when See more stops loading rows", async () => {
	const result = await withAccountsCenterPage(
		manageInfoAdvertisersPage(""),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.equal(result.reached, false);
	assert.equal(result.step, "destination_list_not_found");
});

test("scrapeAdvertisers reports a missing advertisers link on the Manage info tab", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			'<div role="tab">Manage info</div><div role="tabpanel"><div role="button">Something else</div></div>',
		),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [],
		reached: false,
		step: "link_not_found",
		surface: "advertisers",
	});
});

/** An Ads page whose controls are on screen before they handle clicks. The tab
 * and the link each ignore clicks for the given time; clicks are counted. */
const lateAdsPage = (options: {
	dialog: string; link: string; linkDeafMs?: number; list?: string; listAfterMs?: number; tabDeafMs?: number;
}): string => htmlPage(`
	<div role="tab" aria-selected="false">Manage info</div>
	<div id="panel"></div>
	<script>
		const count = (name) => { document.body.dataset[name] = String(Number(document.body.dataset[name] ?? 0) + 1); };
		const tab = document.querySelector('[role="tab"]');
		const start = performance.now();
		tab.addEventListener('click', () => {
			count('tabClicks');
			if (performance.now() - start < ${options.tabDeafMs ?? 0} || tab.getAttribute('aria-selected') === 'true') return;
			tab.setAttribute('aria-selected', 'true');
			document.querySelector('#panel').innerHTML = '<div role="tabpanel"><a>${options.link}</a></div>';
			const shown = performance.now();
			document.querySelector('#panel a')?.addEventListener('click', () => {
				count('linkClicks');
				if (performance.now() - shown < ${options.linkDeafMs ?? 0}) return;
				document.body.insertAdjacentHTML('beforeend', '${options.dialog}');
				setTimeout(() => {
					document.querySelector('[role="dialog"]:last-of-type').innerHTML += '${options.list ?? ""}';
				}, ${options.listAfterMs ?? 0});
			});
		});
	</script>`);
const adsClicks = (page: Page): Promise<{ dialogs: number; link: number; tab: number }> => page.evaluate(() => ({
	dialogs: document.querySelectorAll('[role="dialog"]').length,
	link: Number(document.body.dataset.linkClicks ?? 0),
	tab: Number(document.body.dataset.tabClicks ?? 0),
}));
const CATEGORY_LIST = '<div role="list" aria-setsize="1"><div role="listitem"><span>Travel</span><button>Remove</button></div></div>';
const ADVERTISER_LIST = '<div role="list" aria-setsize="1"><div role="listitem"><button>Acme Corp</button></div></div>';

test("scrapeTargetingCategories opens Manage info when the page ignores clicks for the first second", async () => {
	const { clicks, result } = await withAccountsCenterPage(
		lateAdsPage({ dialog: '<div role="dialog"></div>', link: "Categories used to reach you", list: CATEGORY_LIST, tabDeafMs: 1_000 }),
		async (page) => ({ result: await scrapeTargetingCategories(page, makeVirtualAdsClock()), clicks: await adsClicks(page) }),
	);
	assert.deepEqual(result, {
		items: [{ description: null, name: "Travel" }], reached: true, step: null, surface: "targeting_categories",
	});
	assert.ok(clicks.tab >= 2 && clicks.tab <= 4, `tab clicks: ${clicks.tab}`);
	assert.equal(clicks.link, 1);
});

test("scrapeAdvertisers clicks a section link again when its first click opened nothing", async () => {
	const { clicks, result } = await withAccountsCenterPage(
		lateAdsPage({ dialog: '<div role="dialog"></div>', link: "Advertisers using your activity", linkDeafMs: 1_000, list: ADVERTISER_LIST }),
		async (page) => ({ result: await scrapeAdvertisers(page, makeVirtualAdsClock()), clicks: await adsClicks(page) }),
	);
	assert.deepEqual(result.items, ["Acme Corp"]);
	assert.equal(result.reached, true);
	assert.ok(clicks.link >= 2, `link clicks: ${clicks.link}`);
	assert.equal(clicks.dialogs, 1);
});

test("an open dialog is never clicked behind while its list is still loading", async () => {
	const { clicks, result } = await withAccountsCenterPage(
		lateAdsPage({ dialog: '<div role="dialog"></div>', link: "Categories used to reach you", list: CATEGORY_LIST, listAfterMs: 3_000 }),
		async (page) => ({ result: await scrapeTargetingCategories(page, makeVirtualAdsClock()), clicks: await adsClicks(page) }),
	);
	assert.equal(result.reached, true);
	assert.deepEqual(clicks, { dialogs: 1, link: 1, tab: 1 });
});

test("the failed step names the control: tab, link or dialog", async () => {
	const step = async (options: Parameters<typeof lateAdsPage>[0]) => (await withAccountsCenterPage(
		lateAdsPage(options), (page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	)).step;
	const link = "Categories used to reach you";
	assert.deepEqual(await Promise.all([
		step({ dialog: "", link, tabDeafMs: 60_000 }),
		step({ dialog: "", link: "Something else" }),
		step({ dialog: "", link, linkDeafMs: 60_000 }),
	]), ["tab_not_opened", "link_not_found", "dialog_not_opened"]);
});

/** The two advertisers lists: "Customize ads" offers the ones whose ads were
 * seen, and "Manage info" the ones using the owner's activity. */
const twoAdvertiserLists = (tabAfterMs: number | null): string => {
	const dialog = (name: string): string => `<div role="dialog"><div role="list" aria-setsize="1"><div role="listitem"><button>${name}</button></div></div></div>`;
	return htmlPage(`
	<div role="button" aria-label="See all advertisers you saw ads from">See all</div><div id="late"></div>
	<script>
		const count = (name) => { document.body.dataset[name] = String(Number(document.body.dataset[name] ?? 0) + 1); };
		document.querySelector('[role="button"]').addEventListener('click', () => {
			count('linkClicks');
			document.body.insertAdjacentHTML('beforeend', '${dialog("Seen Corp")}');
		});
		const addTab = () => {
			document.querySelector('#late').innerHTML = '<div role="tab" aria-selected="false">Manage info</div><div id="panel"></div>';
			const tab = document.querySelector('[role="tab"]');
			tab.addEventListener('click', () => {
				tab.setAttribute('aria-selected', 'true');
				document.querySelector('#panel').innerHTML = '<div role="tabpanel"><a>Advertisers using your activity</a></div>';
				document.querySelector('#panel a').addEventListener('click', () =>
					document.body.insertAdjacentHTML('beforeend', '${dialog("Acme Corp")}'));
			});
		};
		${tabAfterMs === null ? "" : tabAfterMs === 0 ? "addTab();" : `setTimeout(addTab, ${tabAfterMs});`}
	</script>`);
};
for (const [when, tabAfterMs] of [["together with", 0], ["before", 4_000]] as const) {
	test(`scrapeAdvertisers uses Manage info when the seen-ads button is there ${when} the tab`, async () => {
		const { clicks, result } = await withAccountsCenterPage(twoAdvertiserLists(tabAfterMs), async (page) => ({
			result: await scrapeAdvertisers(page, makeVirtualAdsClock()), clicks: await adsClicks(page),
		}));
		assert.deepEqual(result, { items: ["Acme Corp"], reached: true, step: null, surface: "advertisers" });
		assert.equal(clicks.link, 0);
	});
}

test("scrapeAdvertisers never opens the seen-ads list, even when no tab comes", async () => {
	const { clicks, result } = await withAccountsCenterPage(twoAdvertiserLists(null), async (page) => ({
		result: await scrapeAdvertisers(page, makeVirtualAdsClock()), clicks: await adsClicks(page),
	}));
	assert.deepEqual(result, { items: [], reached: false, step: "control_not_found", surface: "advertisers" });
	assert.equal(clicks.link, 0);
});

test("scrapeAdvertisers uses the legacy button, without the full wait, on a page with no tab", async (t) => {
	const result = await withAccountsCenterPage(
		legacyAdvertisersControl(`<div role="dialog">${ADVERTISER_LIST}</div>`),
		async (page) => {
			// Observe the real entry wait. It must resolve on the legacy
			// grace condition, not reject on the full browser timeout.
			const wait = t.mock.method(page, "waitForFunction");
			const answer = await scrapeAdvertisers(page, makeVirtualAdsClock());
			const entry = wait.mock.calls[0];
			assert.ok(entry, "the entry was checked");
			await assert.doesNotReject(async () => { await entry.result; });
			return answer;
		},
	);
	assert.deepEqual(result, { items: ["Acme Corp"], reached: true, step: null, surface: "advertisers" });
});

test("scrapeAdvertisers uses a tab that comes after the legacy button", async () => {
	const result = await withAccountsCenterPage(
		twoAdvertiserLists(1_500).replace("See all advertisers you saw ads from", "Advertisers"),
		(page) => scrapeAdvertisers(page, makeVirtualAdsClock()),
	);
	assert.deepEqual(result.items, ["Acme Corp"]);
});

test("a control that only mentions an advertiser is never clicked", async () => {
	const { clicks, result } = await withAccountsCenterPage(
		htmlPage(`<button aria-label="Hide this advertiser">Hide</button><script>
			document.querySelector('button').addEventListener('click', () => {
				document.body.dataset.linkClicks = String(Number(document.body.dataset.linkClicks ?? 0) + 1);
			});</script>`),
		async (page) => ({ result: await scrapeAdvertisers(page, makeVirtualAdsClock()), clicks: await adsClicks(page) }),
	);
	assert.equal(result.step, "control_not_found");
	assert.equal(clicks.link, 0);
});

test("scrapeAdTopics clicks See more again when the page ignored the first click", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(`<div role="dialog"><div role="list"><div role="listitem">Music</div></div><button>See more</button></div><script>
			const start = performance.now();
			const more = document.querySelector('button');
			more.addEventListener('click', () => {
				if (performance.now() - start < 1000) return;
				document.querySelector('[role="list"]').insertAdjacentHTML('beforeend', '<div role="listitem">Travel</div>');
				more.remove();
			});</script>`),
		(page) => scrapeAdTopics(page),
	);
	assert.deepEqual(result, { items: ["Music", "Travel"], reached: true, step: null, surface: "ad_topics" });
});

test("scrapeTargetingCategories completes the live View all screen: the earlier screen stays hidden and Removed categories is interface", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog"><div id="first-screen" role="list"><div role="listitem"><span>Category A</span><span>Based on activity</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', () => {
					document.querySelector('#first-screen').style.display = 'none';
					document.querySelector('#dialog-view-all').style.display = 'none';
					document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', '<div role="list"><div role="listitem"><span>Category A</span><span>Based on activity</span><button role="button">Remove</button></div><div role="listitem"><span>Category B</span><span>Based on activity</span><button role="button">Remove</button></div></div><div role="list"><div role="listitem"><div role="button">Removed categories</div></div></div>');
				});`),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [
			{ description: "Based on activity", name: "Category A" },
			{ description: "Based on activity", name: "Category B" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories completes when the earlier screen stays visible for a moment after View all", async () => {
	const row = (name: string): string => `<div role="listitem"><span>${name}</span><button>Remove</button></div>`;
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog(`<div role="dialog"><div id="first-screen" role="list">${row("Category A")}</div><button id="dialog-view-all">View all</button></div>`)}
				document.querySelector('#dialog-view-all').addEventListener('click', () => {
					document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', '<div role="list">${row("Category A")}${row("Category B")}</div><div role="list"><div role="listitem"><div role="button">Removed categories</div></div></div>');
					setTimeout(() => {
						document.querySelector('#first-screen').style.display = 'none';
						document.querySelector('#dialog-view-all').style.display = 'none';
					}, 400);
				});`),
		),
		// The page ends the overlap on its own timer, so this needs real time.
		(page) => scrapeTargetingCategories(page),
	);
	assert.deepEqual(result, {
		items: [{ description: null, name: "Category A" }, { description: null, name: "Category B" }],
		reached: true, step: null, surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories withholds completion when the hidden earlier View all screen holds a category the new screen does not show", async () => {
	const result = await withAccountsCenterPage(
		htmlPage(
			categoriesControl(`
				${insertDialog('<div role="dialog"><div id="first-screen" role="list"><div role="listitem"><span>Category A</span><span>Based on activity</span><button role="button">Remove</button></div><div role="listitem"><span>Category Z</span><span>Based on activity</span><button role="button">Remove</button></div></div><button role="button" id="dialog-view-all">View all</button></div>')}
				document.querySelector('#dialog-view-all').addEventListener('click', () => {
					document.querySelector('#first-screen').style.display = 'none';
					document.querySelector('#dialog-view-all').style.display = 'none';
					document.querySelector('[role="dialog"]').insertAdjacentHTML('beforeend', '<div role="list"><div role="listitem"><span>Category A</span><span>Based on activity</span><button role="button">Remove</button></div><div role="listitem"><span>Category B</span><span>Based on activity</span><button role="button">Remove</button></div></div><div role="list"><div role="listitem"><div role="button">Removed categories</div></div></div>');
				});`),
		),
		(page) => scrapeTargetingCategories(page, makeVirtualAdsClock()),
	);

	assert.deepEqual(result, {
		items: [
			{ description: "Based on activity", name: "Category A" },
			{ description: "Based on activity", name: "Category Z" },
			{ description: "Based on activity", name: "Category B" },
		],
		reached: false,
		step: "destination_list_not_found",
		surface: "targeting_categories",
	});
});

for (const { label, mediaCount, proven } of [
	{ label: "a profile that reports posts", mediaCount: 3, proven: false },
	{ label: "a profile that reports zero posts", mediaCount: 0, proven: true },
]) {
	test(`collectAllStreams: an empty timeline for ${label} ${proven ? "completes" : "is not proven empty"}`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const { ctx } = makeCtx({
			fetchScript: {},
			harness,
			postsScript: [EMPTY_POSTS],
			profilePageUser: {
				follower_count: 12,
				following_count: 8,
				id: "u1",
				is_verified: false,
				media_count: mediaCount,
				username: "testuser",
			},
			requestedStreams: ["profile", "posts", "post_likes"],
		});

		await collectAllStreams(
			ctx,
			NO_DELAY,
			TEST_POSTS_CLOCK,
			makeVirtualAdsClock(),
			TEST_PROFILE_CLOCK,
		);

		for (const stream of ["posts", "post_likes"]) {
			assert.equal(
				harness.protocolMessages.some(
					(message) => message.type === "STATE" && message.stream === stream,
				),
				proven,
				`${stream} STATE`,
			);
			assert.equal(
				harness.protocolMessages.some(
					(message) =>
						message.type === "SKIP_RESULT" && message.stream === stream,
				),
				!proven,
				`${stream} SKIP_RESULT`,
			);
		}
	});
}


for (const [label, envelope, complete] of [
	["valid final", { status: "ok", extensions: { is_final: true } }, true],
	["failed status", { status: "fail" }, false],
	["not ok", { ok: false }, false],
	["GraphQL errors", { errors: [{ message: "incomplete" }] }, false],
	["partial extension", { extensions: { partial: true } }, false],
	["nonfinal extension", { extensions: { is_final: false } }, false],
	["nonfinal envelope", { is_final: false }, false],
	["partial envelope", { partial: true }, false],
	["error envelope", { error: "failed" }, false],
	["malformed errors", { errors: {} }, false],
	["different owner", { data: { user: { id: "other", username: "testuser", media_count: 0, following_count: 0 } } }, false],
	["unbound owner", { data: { user: { media_count: 0, following_count: 0 } } }, false],
] as const) {
	test(`collectAllStreams: ${label} profile zero counts with empty inventories`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const { ctx } = makeCtx({
			harness, requestedStreams: ["posts", "post_likes", "following"],
			profilePageUser: { id: "u1", username: "testuser", media_count: 0, following_count: 0 },
			profileEnvelope: envelope,
			postsScript: [EMPTY_POSTS],
			fetchScript: { "/api/v1/friendships/u1/following/": [
				{ status: 200, json: { status: "ok", users: [], has_more: false, next_max_id: null } },
			] },
		});
		await collectAllStreams(ctx, NO_DELAY, TEST_POSTS_CLOCK, makeVirtualAdsClock(), TEST_PROFILE_CLOCK);
		assert.equal(harness.emitted.length, 0);
		for (const stream of ["posts", "post_likes", "following"]) {
			assert.equal(harness.protocolMessages.some(m => m.type === "STATE" && m.stream === stream), complete, `${stream} STATE`);
			assert.equal(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.stream === stream), !complete, `${stream} SKIP_RESULT`);
		}
	});
}


/** The posts timeline as the profile page shows it, two posts to a page. */
const timelineScript = (ids: readonly string[]): ScriptedPostsPage[] =>
	Array.from({ length: Math.ceil(ids.length / 2) }, (_, index) => {
		const shown = ids.slice(index * 2, index * 2 + 2);
		const before = index === 0 ? null : `after-${ids[index * 2 - 1]}`;
		return {
			json: {
				data: {
					user: { id: "u1", username: "testuser" },
					xdt_api__v1__feed__user_timeline_graphql_connection: {
						edges: shown.map((id) => ({
							node: { id, taken_at: 1_700_000_000, like_count: 0 },
						})),
						page_info:
							index * 2 + 2 < ids.length
								? { has_next_page: true, end_cursor: `after-${shown.at(-1)}` }
								: { has_next_page: false },
					},
				},
			},
			requestCursor: before,
			status: 200,
		};
	});

test("posts and likes over several runs: more pages than two runs read, with a new post between runs", async () => {
	let ids = Array.from({ length: 460 }, (_, n) => `p${460 - n}`);
	let state: Record<string, unknown> = {};
	const read = new Set<string>();
	const reports: string[][] = [];
	for (let turn = 0; turn < 4; turn += 1) {
		const harness = makeRecordingEmit(validateRecord);
		const requestedStreams = ["posts", "post_likes"];
		const { ctx } = makeCtx({
			fetchScript: {},
			harness,
			postsScript: timelineScript(ids),
			requestedStreams,
		});
		ctx.state = state;
		await collectAllStreams(ctx, NO_DELAY, TEST_POSTS_CLOCK, makeVirtualAdsClock(), TEST_PROFILE_CLOCK);
		for (const row of harness.emitted)
			if (row.stream === "posts") read.add(String(row.data.id));
		reports.push(
			harness.protocolMessages.flatMap((m) =>
				m.type === "SKIP_RESULT" && m.stream === "posts" ? [m.reason] : []),
		);
		state = savedState("meta", {
			messages: harness.protocolMessages,
			prior: state,
			requested: requestedStreams,
		});
		// One new post shifts every page boundary.
		if (turn === 0) ids = ["p461", ...ids];
	}
	assert.deepEqual(ids.filter((id) => !read.has(id)), []);
	// The list is read whole in the third run, and again in the run after it.
	assert.deepEqual(reports, [
		["inventory_resume_deferred"],
		["inventory_resume_deferred"],
		[],
		[],
	]);
	assert.deepEqual(state.posts, { pages_read: 231 });
});

test("posts: a list that ends below Instagram's own total is not complete after a saved place", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx } = makeCtx({
		fetchScript: {},
		harness,
		postsScript: timelineScript(["p3", "p2", "p1"]),
		profilePageUser: { id: "u1", username: "testuser", media_count: 5 },
		requestedStreams: ["posts"],
	});
	ctx.state = { posts: { pages_read: 100, resume_cursor: "after-p2" } };
	await collectAllStreams(ctx, NO_DELAY, TEST_POSTS_CLOCK, makeVirtualAdsClock(), TEST_PROFILE_CLOCK);
	assert.deepEqual(
		harness.protocolMessages.map((m) => `${m.type}:${"reason" in m ? m.reason : ""}`),
		["SKIP_RESULT:inventory_not_proven_complete"],
	);
});

test("following over two runs: finished also when Instagram does not name the list's owner", async () => {
	const followingPage = (ids: number[], next: string | null): ScriptedFetch => ({
		json: {
			has_more: next !== null,
			next_max_id: next,
			users: ids.map((id) => ({ pk: `f${id}`, username: `followed${id}` })),
		},
		status: 200,
	});
	const run = async (
		pages: ScriptedFetch[],
		prior: Record<string, unknown>,
		mode: "full_refresh" | "incremental" = "incremental",
	) => {
		const harness = makeRecordingEmit(validateRecord);
		const { calls, ctx } = makeCtx({
			fetchScript: { "/api/v1/friendships/u1/following/": pages },
			harness,
			requestedStreams: ["following"],
		});
		Object.assign(ctx, { collectionMode: mode, state: prior });
		await collectAllStreams(ctx, NO_DELAY, TEST_POSTS_CLOCK, makeVirtualAdsClock(), TEST_PROFILE_CLOCK);
		const messages = harness.protocolMessages;
		return {
			calls: calls.filter((call) => call.includes("/following/")),
			messages,
			state: savedState("meta", { messages, prior, requested: ["following"] }),
		};
	};
	const first = await run(
		Array.from({ length: 200 }, (_, i) => followingPage([i + 1], `m${i + 1}`)),
		{},
	);
	const second = await run(
		[followingPage([0, 1], "m0"), followingPage([201], null)],
		first.state,
	);
	assert.deepEqual(
		second.messages.filter((m) => m.type === "SKIP_RESULT"),
		[],
	);
	assert.deepEqual(second.state, { following: {} });
	// Three of 202 rows were read in this run: that is no count of the list.
	assert.ok(!second.messages.some((m) => m.type === "DETAIL_COVERAGE"));

	const fresh = await run(
		[followingPage([0, 1], "m0"), followingPage([201], null)],
		first.state,
		"full_refresh",
	);
	assert.ok(fresh.calls[1]?.includes("max_id=m0"), String(fresh.calls[1]));
});

test("collectAllStreams: cap+1 following arrive over two runs with a new follow between them", async () => {
	const followingPage = (n: number, next: string | null, alsoShown: number[] = []) => ({
		json: {
			owner: { id: "u1", username: "testuser" },
			has_more: next !== null,
			next_max_id: next,
			users: [n, ...alsoShown].map((id) => ({ pk: `f${id}`, username: `followed${id}` })),
		},
		status: 200,
	});
	const run = async (
		pages: ReturnType<typeof followingPage>[],
		state: Record<string, unknown>,
	) => {
		const harness = makeRecordingEmit(validateRecord);
		const { calls, ctx } = makeCtx({
			fetchScript: { "/api/v1/friendships/u1/following/": pages },
			harness,
			requestedStreams: ["following"],
		});
		ctx.state = state;
		await collectAllStreams(ctx, NO_DELAY, TEST_POSTS_CLOCK, makeVirtualAdsClock(), TEST_PROFILE_CLOCK);
		return { calls, harness };
	};
	// Run 1 reads the 200-page budget of a 201-page history, stays
	// incomplete with a deferred skip, and saves its frontier cursor.
	const run1 = await run(
		Array.from({ length: 200 }, (_, i) => followingPage(i + 1, `m${i + 1}`)),
		{},
	);
	assert.equal(run1.harness.emitted.filter((e) => e.stream === "following").length, 200);
	const skip = run1.harness.protocolMessages.find(
		(m) => m.type === "SKIP_RESULT" && m.stream === "following",
	) as { continuation?: unknown; reason?: string; recovery_hint?: unknown } | undefined;
	assert.equal(skip?.reason, "inventory_resume_deferred");
	assert.deepEqual(skip?.recovery_hint, { action: "retry_by_runtime", retryable: true });
	assert.deepEqual(skip?.continuation, {
		boundary: "following", considered: 200, covered: 200, owner: "runtime",
		remaining: true, slice_end: 200, slice_start: 0,
	});
	const saved = run1.harness.protocolMessages.find(
		(m) => m.type === "STATE" && m.stream === "following",
	) as { cursor?: unknown } | undefined;
	assert.deepEqual(saved?.cursor, { resume_cursor: "m200", head_ids: ["f1"] });
	// A new follow lands at the head between runs. Run 2 re-reads the head,
	// still sees the follow it saw at the head last time, so it seeks
	// straight to the saved cursor and reaches the 201st follow.
	const run2 = await run(
		[followingPage(0, "m0", [1]), followingPage(201, null)],
		{ following: saved?.cursor },
	);
	assert.deepEqual(
		run2.harness.emitted.filter((e) => e.stream === "following").map((f) => f.data.username),
		["followed0", "followed1", "followed201"],
	);
	// Together the runs hold every follow: only the head shown again repeats.
	const both = [run1, run2].flatMap((r) =>
		r.harness.emitted.filter((e) => e.stream === "following").map((f) => f.data.username),
	);
	assert.deepEqual(
		[...new Set(both)].sort(),
		Array.from({ length: 202 }, (_, i) => `followed${i}`).sort(),
	);
	assert.equal(both.length, 203);
	const followingCalls = run2.calls.filter((c) => c.includes("/following/"));
	assert.equal(followingCalls.length, 2);
	assert.ok(followingCalls[1]?.includes("max_id=m200"), String(followingCalls[1]));
	assert.equal(
		run2.harness.protocolMessages.some((m) => m.type === "SKIP_RESULT" && m.stream === "following"),
		false,
	);
	const cleared = run2.harness.protocolMessages.find(
		(m) => m.type === "STATE" && m.stream === "following",
	) as { cursor?: unknown } | undefined;
	assert.deepEqual(cleared?.cursor, {});
	// More than a page of new follows arrived: the head page no longer shows
	// the follow saved at the head, so nothing proves the pages in between
	// are unchanged. Run 3 must not seek; it walks on page by page.
	const run3 = await run(
		[followingPage(-1, "m-1", [0]), followingPage(5, "m5"), followingPage(201, null)],
		{ following: saved?.cursor },
	);
	const run3Calls = run3.calls.filter((c) => c.includes("/following/"));
	assert.equal(run3Calls.length, 3);
	assert.ok(
		run3Calls.every((c) => !c.includes("max_id=m200")),
		run3Calls.join("\n"),
	);
	// An old saved state ({}) still works: no resume, head walk completes.
	const old = await run([followingPage(1, null)], { following: {} });
	assert.deepEqual(
		old.harness.emitted.filter((e) => e.stream === "following").map((f) => f.data.username),
		["followed1"],
	);
	assert.equal(
		old.harness.protocolMessages.some((m) => m.type === "SKIP_RESULT" && m.stream === "following"),
		false,
	);
});
