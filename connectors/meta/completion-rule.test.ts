// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import "./ads-dom.test.ts";
import "./session-handoff.test.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Frame, Page, Response } from "playwright";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { TerminalError } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { classifyAdsDialogInPage, collectAllStreams } from "./index.ts";
import { validateRecord } from "./schemas.ts";

// The scripted dialogs offer no expansion control.
const NO_EXPANSION_CONTROL = { clicked: false, visible: false, failed: false, loading: false, rows: [] };
const isExpansionProbe = (arg: unknown): boolean =>
	typeof arg === "object" && arg !== null && "click" in arg && "token" in arg && "label" in arg;


for (const wantsProfile of [false, true]) {
	for (const { label, user, proven } of [
		{ label: "unobserved", user: null, proven: false },
		{ label: "unknown", user: {}, proven: false },
		{ label: "null", user: { media_count: null }, proven: false },
		{ label: "malformed", user: { media_count: "0" }, proven: false },
		{ label: "negative", user: { media_count: -1 }, proven: false },
		{ label: "fractional", user: { media_count: 0.5 }, proven: false },
		{ label: "different id", user: { id: "other", media_count: 0 }, proven: false },
		{ label: "different username", user: { username: "other", media_count: 0 }, proven: false },
		{ label: "positive", user: { media_count: 3 }, proven: false },
		{ label: "proven zero", user: { media_count: 0 }, proven: true },
	]) {
		test(`empty timeline requires same-owner exact zero: ${label}, profile requested=${wantsProfile}`, async () => {
			const requested = [...(wantsProfile ? ["profile"] : []), "posts", "post_likes"];
			const { ctx, emitNavigation, emitRequest, emitResponse, failures, harness } = setup(requested);
			let pendingResolve: ((response: Response) => void) | null = null;
			let profileReads = 0;
			ctx.progress = async (message) => {
				if (message === "Fetching Instagram profile counts") profileReads += 1;
			};
			ctx.page.waitForResponse = (() => new Promise<Response>((resolve) => {
				pendingResolve = resolve;
			})) as Page["waitForResponse"];
			ctx.page.goto = (() => {
				emitNavigation();
				if (user !== null) {
					emitResponse({
						url: () => "https://www.instagram.com/api/graphql",
						request: () => ({
							method: () => "POST",
							postData: () => "PolarisProfilePageContentQuery",
						}),
						status: () => 200,
						json: async () => ({ data: { user: {
							id: "u1", username: "testuser", follower_count: 1,
							following_count: 1, is_verified: false, ...user,
						} } }),
					});
				}
				if (pendingResolve) {
					const response = nonterminalPostsResponse([], null, ctx.page);
					response.json = async () => ({ data: { user: {id: "u1", username: "testuser"},
						xdt_api__v1__feed__user_timeline_graphql_connection: {
							edges: [], page_info: { end_cursor: null, has_next_page: false },
						},
					} });
					emitRequest(response.request());
					pendingResolve(response);
					pendingResolve = null;
				}
				return Promise.resolve(null);
			}) as Page["goto"];
			await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK);
			for (const stream of ["posts", "post_likes"]) {
				assert.equal(harness.protocolMessages.some(message => message.type === "STATE" && message.stream === stream), proven, `${stream} STATE`);
				assert.equal(failures.includes(stream), !proven, `${stream} failure`);
			}
			assert.equal(profileReads, 1, "profile-count evidence is gathered independently of requested output");
			if (!wantsProfile) {
				assert.equal(failures.includes("profile"), false);
				assert.equal(harness.emitted.some(record => record.stream === "profile"), false);
			}
		});
	}
}
for (const malformed of [{ is_verified: "false" }, { is_private: 1 }, { full_name: {} }, { profile_pic_url: "invalid" }, { pk: 12 }, { username: 12 }]) {
 for (const later of [false, true]) {
  test(`following malformed ${JSON.stringify(malformed)} later=${later} preserves readable rows without STATE`, async () => {
   const terminal = { status: 200, json: { status: "ok", users: [{ pk: "bad", username: "bad", ...malformed }, { pk: "good", username: "good" }], has_more: false, next_max_id: null } };
   const prefix = { status: 200, json: { users: [{ pk: "prefix", username: "prefix" }], has_more: true, next_max_id: "next" } };
   const { ctx, failures, harness } = setup(["following"], later ? [prefix, terminal] : [terminal]);
   await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK);
   assert.deepEqual(failures, ["following"]);
   assert.deepEqual(harness.emitted.map(record => record.data.username), later ? ["prefix", "good"] : ["good"]);
   assert.equal(harness.protocolMessages.some(message => message.type === "STATE"), false);
  });
 }
}


const FAST_POSTS_CLOCK = { sleep: async (): Promise<void> => undefined };
const FAST_ADS_CLOCK = {
	now: () => 0,
	sleep: async (): Promise<void> => undefined,
};
const FAST_PROFILE_CLOCK = { sleep: async (): Promise<void> => undefined };

for (const blocked of [false, true]) {
 test(`missing initial identity classifies authentication before emitting inventory failures: blocked=${blocked}`, async () => {
  const {ctx, harness, failures} = setup(["posts", "following"]);
  ctx.page.evaluate = ((fn: unknown) => Promise.resolve(String(fn).includes("verificationCode") ? blocked : null)) as Page["evaluate"];
  if (blocked) {
   await assert.rejects(collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK), error => {
    assert.ok(error instanceof TerminalError);
    assert.equal(error.code, "meta_session_required");
    assert.match(error.message, /authentication/);
    assert.equal(error.retryable, false);
    assert.deepEqual(error.recoveryHint, { action: "manual_action_required", retryable: false });
    return true;
   });
   assert.deepEqual(failures, []);
   assert.equal(harness.protocolMessages.some(message => message.type === "SKIP_RESULT"), false);
  } else {
   await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK);
   assert.deepEqual(failures, ["posts", "following"]);
  }
  assert.equal(harness.protocolMessages.some(message => message.type === "STATE"), false);
 });
}

function setup(streams: string[], followingPages: unknown[] = []) {
	const harness = makeRecordingEmit(validateRecord);
	const failures: string[] = [];
	const requestListeners = new Set<(request: unknown) => void>();
	const responseListeners = new Set<(response: unknown) => void>();
	const navigationListeners = new Set<(frame: unknown) => void>();
	let currentUrl = "https://www.instagram.com/testuser/";
	let currentNavigationRequest: unknown = null;
	let page: Partial<Page>;
	const mainFrame = {
		page: () => page as Page,
		url: () => currentUrl,
	};
	const emitNavigation = (): void => {
		currentUrl = "https://www.instagram.com/testuser/";
		currentNavigationRequest = {
			frame: () => mainFrame,
			isNavigationRequest: () => true,
			redirectedFrom: () => null,
			url: () => currentUrl,
		};
		for (const listener of requestListeners) listener(currentNavigationRequest);
		for (const listener of responseListeners) {
			listener({
				request: () => currentNavigationRequest,
				status: () => 200,
				url: () => currentUrl,
			});
		}
		for (const listener of navigationListeners) listener(mainFrame);
	};
	page = {
		url: () => "https://www.instagram.com/testuser/",
		goto: () => {
			emitNavigation();
			return Promise.resolve(null);
		},
		mainFrame: () => mainFrame as Frame,
		waitForResponse: () => Promise.reject(new Error("no response")),
		on: ((event: string, listener: (value: unknown) => void) => {
			if (event === "request") requestListeners.add(listener);
			if (event === "response") responseListeners.add(listener);
			if (event === "framenavigated") navigationListeners.add(listener);
			return page as Page;
		}) as Page["on"],
		off: ((event: string, listener: (value: unknown) => void) => {
			if (event === "request") requestListeners.delete(listener);
			if (event === "response") responseListeners.delete(listener);
			if (event === "framenavigated") navigationListeners.delete(listener);
			return page as Page;
		}) as Page["off"],
		waitForFunction: () => Promise.reject(new Error("no control")),
		evaluate: ((fn: unknown, arg?: unknown) => {
			if (isExpansionProbe(arg)) return Promise.resolve(NO_EXPANSION_CONTROL);
			if (String(fn).includes("PolarisViewer")) {
				return Promise.resolve({ id: "u1", username: "testuser" });
			}
			if (arg && typeof arg === "object" && "path" in arg) {
				return Promise.resolve(followingPages.shift());
			}
			return Promise.resolve(false);
		}) as Page["evaluate"],
	};
	const ctx: BrowserCollectContext = {
		assist: async () => {
			throw new Error("unused assistance");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: async (message) => {
			if (message.type === "SKIP_RESULT" && message.reason === "inventory_not_proven_complete") failures.push(message.stream);
			await harness.emit(message);
		},
		emitRecord: harness.emitRecord,
		emittedAt: "2026-09-22T12:00:00.000Z",
		page: page as Page,
		progress: async () => undefined,
		reportStreamFailure: async (stream, message, options) => {
			assert.equal(options?.retryable, true);
			failures.push(stream);
			await harness.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "stream_collection_failed",
				message,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				...(options?.diagnostics === undefined
					? {}
					: { diagnostics: options.diagnostics }),
			});
		},
		requestDetailGapPage: async () => [],
		requested: new Map(streams.map((name) => [name, { name }])),
		scope: { streams: [] },
		sendInteraction: async () => {
			throw new Error("unused interaction");
		},
		state: {},
	};
	return {
		ctx,
		emitNavigation,
		emitResponse: (response: unknown) => {
			for (const listener of responseListeners) listener(response);
		},
		emitRequest: (request: unknown) => {
			for (const listener of requestListeners) listener(request);
		},
		failures,
		harness,
	};
}

test("completion rule: unavailable posts and child likes report retryable stream failures", async () => {
	const { ctx, failures, harness } = setup(["posts", "post_likes"]);
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["posts", "post_likes"]);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("completion rule: a failed posts read without a failure callback fails the run as stream_collection_failed", async () => {
	const { ctx, harness } = setup(["posts"]);
	delete ctx.reportStreamFailure;
	await assert.rejects(
		collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK),
		{ code: "stream_collection_failed", retryable: true },
	);
	assert.equal(harness.protocolMessages.some(message => message.type === "SKIP_RESULT" &&
		message.reason === "inventory_not_proven_complete"), false);
});

test("completion rule: missing ads controls skip only the ads stream as unproven", async () => {
	const { ctx, failures, harness } = setup(["ads"]);
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["ads"]);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("completion rule: ads cannot claim empty after a positive source count disappears", async () => {
	const { ctx, failures, harness } = setup(["ads"]);
	const page = ctx.page as Partial<Page>;
	const classifierCalls = new Map<string, number>();
	const samples = new Map<string, unknown[]>([
		[
			"No advertisers",
			[
				{ hasPositiveSourceTotal: true, kind: "loading" },
				{ kind: "verified_empty" },
			],
		],
		["No ad topics", [{ kind: "verified_empty" }]],
		["No categories", [{ kind: "verified_empty" }]],
	]);
	page.waitForFunction = (() =>
		Promise.resolve(true)) as unknown as Page["waitForFunction"];
	page.evaluate = ((fn: unknown, arg?: unknown) => {
		if (isExpansionProbe(arg)) return Promise.resolve(NO_EXPANSION_CONTROL);
		if (arg && typeof arg === "object" && "emptyMessage" in arg) {
			const message = String(arg.emptyMessage);
			classifierCalls.set(message, (classifierCalls.get(message) ?? 0) + 1);
			const sequence = samples.get(message) ?? [];
			return Promise.resolve(sequence.shift() ?? { kind: "verified_empty" });
		}
		const source = String(fn);
		if (
			source.includes("advertiser") ||
			source.includes("Manage info") ||
			source.includes("Categories used to reach you")
		) {
			return Promise.resolve(true);
		}
		return Promise.resolve(false);
	}) as Page["evaluate"];
	let now = 0;
	const clock = {
		now: () => now,
		sleep: async (ms: number): Promise<void> => {
			now += ms;
		},
	};

	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		clock,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["ads"]);
	assert.ok((classifierCalls.get("No advertisers") ?? 0) > 0);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("completion rule: a page script error during ads scraping skips only the ads stream", async () => {
	const { ctx, failures, harness } = setup(["ads"]);
	const page = ctx.page as Partial<Page>;
	const baseEvaluate = page.evaluate as Page["evaluate"];
	page.waitForFunction = (() =>
		Promise.resolve(true)) as unknown as Page["waitForFunction"];
	page.evaluate = ((fn: unknown, arg?: unknown) => {
		if (String(fn).includes("PolarisViewer")) {
			return baseEvaluate(fn as never, arg as never);
		}
		return Promise.reject(
			new Error("page.evaluate: Execution context was destroyed"),
		);
	}) as Page["evaluate"];
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["ads"]);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("completion rule: ads classifier executes after browser serialization without host helpers", () => {
	const result = runInNewContext(
		`(${String(classifyAdsDialogInPage)})({ emptyMessage: "No advertisers" })`,
		{
			document: { querySelectorAll: () => [] },
		},
	);
	assert.equal(result.kind, "unavailable");
});

const failedFollowingPages = [
	{ label: "HTTP failure", page: { json: { users: [] }, status: 503 } },
	{ label: "missing payload", page: { json: null, status: 200 } },
	{
		label: "failure envelope",
		page: { json: { status: "fail", users: [] }, status: 200 },
	},
	{ label: "missing users", page: { json: {}, status: 200 } },
	{ label: "invalid users", page: { json: { users: [null] }, status: 200 } },
	{
		label: "invalid cursor",
		page: { json: { users: [], next_max_id: 42 }, status: 200 },
	},
	{
		label: "contradictory next page",
		page: { json: { users: [], has_more: true }, status: 200 },
	},
	{
		label: "contradictory terminal cursor",
		page: {
			json: { users: [], has_more: false, next_max_id: "next" },
			status: 200,
		},
	},
	{
		label: "string continuation flag",
		page: { json: { users: [], has_more: "true" }, status: 200 },
	},
	{
		label: "number continuation flag",
		page: { json: { users: [], has_more: 1 }, status: 200 },
	},
	{
		label: "null continuation flag",
		page: { json: { users: [], has_more: null }, status: 200 },
	},
	{
		label: "missing terminal flag",
		page: { json: { users: [], next_max_id: null }, status: 200 },
	},
];

for (const { label, page } of failedFollowingPages) {
	test(`completion rule: following ${label} cannot complete as empty`, async () => {
		const { ctx, failures, harness } = setup(["following"], [page]);
		await collectAllStreams(
			ctx,
			async () => undefined,
			FAST_POSTS_CLOCK,
			FAST_ADS_CLOCK,
			FAST_PROFILE_CLOCK,
		);
		assert.deepEqual(failures, ["following"]);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			false,
		);
	});
}

test("completion rule: malformed following continuation flag on a later page cannot complete the prefix", async () => {
	const { ctx, failures, harness } = setup(
		["following"],
		[
			{
				json: { users: [{ id: "f1", username: "alice" }], has_more: true, next_max_id: "next" },
				status: 200,
			},
			{ json: { users: [], has_more: "false" }, status: 200 },
		],
	);
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["following"]);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("completion rule: a page evaluation error during following fails only following", async () => {
	const { ctx, failures, harness } = setup(["following"]);
	const page = ctx.page as Partial<Page>;
	const baseEvaluate = page.evaluate as Page["evaluate"];
	page.evaluate = ((fn: unknown, arg?: unknown) => {
		if (arg && typeof arg === "object" && "path" in arg) {
			return Promise.reject(
				new Error("page.evaluate: Execution context was destroyed"),
			);
		}
		return baseEvaluate(fn as never, arg as never);
	}) as Page["evaluate"];
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["following"]);
	assert.deepEqual(
		harness.emitted.map((record) => record.stream),
		[],
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
});

test("completion rule: a page evaluation error on a later following page keeps the earlier users and fails following", async () => {
	const { ctx, failures, harness } = setup(
		["following"],
		[
			{
				json: { users: [{ id: "f1", username: "alice" }], has_more: true, next_max_id: "next" },
				status: 200,
			},
		],
	);
	const page = ctx.page as Partial<Page>;
	const baseEvaluate = page.evaluate as Page["evaluate"];
	let followingCalls = 0;
	page.evaluate = ((fn: unknown, arg?: unknown) => {
		if (
			arg &&
			typeof arg === "object" &&
			"path" in arg &&
			followingCalls++ > 0
		) {
			return Promise.reject(
				new Error("page.evaluate: Execution context was destroyed"),
			);
		}
		return baseEvaluate(fn as never, arg as never);
	}) as Page["evaluate"];
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["following"]);
	assert.deepEqual(
		harness.emitted.map((record) => `${record.stream}:${record.data.username}`),
		["following:alice"],
	);
});

test("completion rule: a non-meta error inside the posts walk fails posts and post_likes", async () => {
	const { ctx, failures, harness } = setup(["posts", "post_likes"]);
	const response: Partial<Response> = {
		json: async () => ({
			data: {
				xdt_api__v1__feed__user_timeline_graphql_connection: {
					edges: [],
					page_info: { has_next_page: true },
				},
			},
		}),
		status: () => 200,
	};
	ctx.page.waitForResponse = (() =>
		Promise.resolve(response as Response)) as Page["waitForResponse"];
	// The walk paces itself with `delay` after each non-terminal page; any
	// error raised there is not a meta_posts_* proof failure.
	await collectAllStreams(
		ctx,
		async () => {
		throw new Error("page.evaluate: Execution context was destroyed");
		},
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["posts", "post_likes"]);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
	);
	// The read itself failed: a stream failure, not an unproven list.
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => message.type === "SKIP_RESULT" && message.reason),
		["stream_collection_failed", "stream_collection_failed"],
	);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => message.type === "SKIP_RESULT" && [message.message, message.diagnostics]),
		[
			["The posts read failed before the source's end.", { items_read: 0, source_reason: "read_failed" }],
			["The post_likes read failed before the source's end.", { items_read: 0, source_reason: "read_failed" }],
		],
	);
});

test("completion rule: explicit empty following payload without profile total remains unproven", async () => {
	const { ctx, failures, harness } = setup(
		["following"],
		[{ json: { users: [], has_more: false, next_max_id: null, status: "ok" }, status: 200 }],
	);
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["following"]);
	assert.deepEqual(harness.emitted, []);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "SKIP_RESULT"),
		true,
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "following",
		),
		false,
	);
});

test("completion rule: following without a terminal second page fails and keeps its first page", async () => {
	const { ctx, failures, harness } = setup(
		["following"],
		[
			{
				json: { users: [{ id: "f1", username: "alice" }], has_more: true, next_max_id: "next" },
				status: 200,
			},
			{ json: null, status: 0 },
		],
	);
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, ["following"]);
	assert.deepEqual(
		harness.emitted.map((record) => record.stream),
		["following"],
	);
});

function nonterminalPostsResponse(
	edges: unknown[],
	after: string | null,
	page: Page,
): Response {
	const operation = "PolarisProfilePostsQuery";
	const variables = {
		...(after ? { after } : {}),
		user_id: "u1",
		username: "testuser",
	};
	const request = {
		frame: () => page.mainFrame?.() as never,
		headers: () => ({ "x-fb-friendly-name": operation }),
		method: () => "POST",
		postData: () =>
			`fb_api_req_friendly_name=${operation}&variables=${encodeURIComponent(JSON.stringify(variables))}`,
		url: () => "https://www.instagram.com/graphql/query",
	};
	return {
		request: () => request,
		json: async () => ({
			data: {
				xdt_api__v1__feed__user_timeline_graphql_connection: {
					edges,
					page_info: { end_cursor: "next", has_next_page: true },
				},
			},
		}),
		status: () => 200,
	} as unknown as Response;
}

test("completion rule: a capped posts walk defers posts with a saved position, and post_likes with it", async () => {
	const { ctx, emitNavigation, emitRequest, failures, harness } = setup([
		"posts",
		"post_likes",
	]);
	let pendingResolve: ((response: Response) => void) | null = null;
	let pageNumber = 0;
	const respond = (): void => {
		const response = nonterminalPostsResponse(
			[],
			pageNumber === 0 ? null : "next",
			ctx.page,
		);
		pageNumber += 1;
		emitRequest(response.request());
		pendingResolve?.(response);
		pendingResolve = null;
	};
	ctx.page.waitForResponse = (() =>
		new Promise<Response>((resolve) => {
			pendingResolve = resolve;
		})) as Page["waitForResponse"];
	ctx.page.goto = (() => {
		emitNavigation();
		// Profile evidence navigation has no pending timeline response.
		if (pendingResolve) respond();
		return Promise.resolve(null);
	}) as Page["goto"];
	const evaluate = ctx.page.evaluate;
	ctx.page.evaluate = ((fn: unknown, arg?: unknown) => {
		if (String(fn).includes("scrollTo")) respond();
		return evaluate?.(fn as never, arg as never) as ReturnType<
			Page["evaluate"]
		>;
	}) as Page["evaluate"];
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	// The walk stops at its page budget. The likes are read with their posts,
	// so a plain skip on them would drop the position saved for posts.
	assert.deepEqual(failures, []);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => `${message.stream}:${message.reason}`)
			.sort(),
		["post_likes:inventory_resume_deferred", "posts:inventory_resume_deferred"],
	);
	const states = harness.protocolMessages.filter((message) => message.type === "STATE");
	assert.deepEqual(
		states.map((message) => message.stream),
		["posts", "post_likes"],
	);
	// Each of the two streams keeps its own place, so one can be refused alone.
	for (const state of states) assert.deepEqual(state.cursor, { pages_read: 100 });
});

test("completion rule: a capped posts walk keeps emitted records and defers only requested streams", async () => {
	const { ctx, emitNavigation, emitRequest, failures, harness } = setup([
		"posts",
	]);
	let pageNumber = 0;
	let pendingResolve: ((response: Response) => void) | null = null;
	const respond = (): void => {
		const response = nonterminalPostsResponse(
			pageNumber === 0 ? [{ node: { id: "p1", taken_at: 1_700_000_000 } }] : [],
			pageNumber === 0 ? null : "next",
			ctx.page,
		);
		pageNumber += 1;
		emitRequest(response.request());
		pendingResolve?.(response);
		pendingResolve = null;
	};
	ctx.page.waitForResponse = (() =>
		new Promise<Response>((resolve) => {
			pendingResolve = resolve;
		})) as Page["waitForResponse"];
	ctx.page.goto = (() => {
		emitNavigation();
		// Profile evidence navigation has no pending timeline response.
		if (pendingResolve) respond();
		return Promise.resolve(null);
	}) as Page["goto"];
	const evaluate = ctx.page.evaluate;
	ctx.page.evaluate = ((fn: unknown, arg?: unknown) => {
		if (String(fn).includes("scrollTo")) respond();
		return evaluate?.(fn as never, arg as never) as ReturnType<
			Page["evaluate"]
		>;
	}) as Page["evaluate"];
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, []);
	assert.deepEqual(
		harness.emitted.map((record) => record.stream),
		["posts"],
	);
	const skip = harness.protocolMessages.find((message) => message.type === "SKIP_RESULT");
	assert.equal(skip?.reason, "inventory_resume_deferred");
	assert.deepEqual(skip?.recovery_hint, { action: "retry_by_runtime", retryable: true });
	const state = harness.protocolMessages.find((message) => message.type === "STATE");
	assert.deepEqual(state?.cursor, { pages_read: 100 });
});

test("completion rule: a capped following walk keeps its users and defers following with a saved position", async () => {
	const pages: unknown[] = [];
	for (let index = 0; index < 500; index += 1) {
		pages.push({
			json: {
				users: [{ id: `f${index}`, username: `user${index}` }],
				has_more: true,
				next_max_id: `cursor${index}`,
			},
			status: 200,
		});
	}
	const { ctx, failures, harness } = setup(["following"], pages);
	await collectAllStreams(
		ctx,
		async () => undefined,
		FAST_POSTS_CLOCK,
		FAST_ADS_CLOCK,
		FAST_PROFILE_CLOCK,
	);
	assert.deepEqual(failures, []);
	assert.ok(
		harness.emitted.filter((record) => record.stream === "following").length >
			1,
	);
	assert.deepEqual(
		harness.protocolMessages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => message.reason),
		["inventory_resume_deferred"],
	);
	const state = harness.protocolMessages.find((message) => message.type === "STATE");
	assert.equal(typeof (state?.cursor as { resume_cursor?: unknown }).resume_cursor, "string");
});

for (const malformed of [
 { full_name: { text: "Alice" } }, { biography: 17 },
 { profile_pic_url: false }, { external_url: {} }, { media_count: 1.5 },
 { is_private: "false" }, { is_business_account: 1 },
 { profile_pic_url: "invalid-url" },
]) {
 test(`profile unreadable mapped source retains retryable gap: ${JSON.stringify(malformed)}`, async () => {
  const { ctx, failures, harness, emitResponse } = setup(["profile"]);
  const observed = { id: "u1", username: "testuser", follower_count: 1, following_count: 2, media_count: 3, is_verified: false, ...malformed };
  ctx.page.goto = (() => {
   emitResponse({
    status: () => 200,
    url: () => "https://www.instagram.com/graphql/query/",
    request: () => ({
     headers: () => ({}), method: () => "POST",
     postData: () => "fb_api_req_friendly_name=ProfilePageQuery",
    }),
    json: async () => ({ data: { user: observed } }),
   });
   return Promise.resolve(null);
  }) as Page["goto"];
  await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK);
  assert.deepEqual(failures, ["profile"]);
  assert.equal(harness.protocolMessages.some(message => message.type === "STATE"), false);
  for (const record of harness.emitted) {
   assert.notEqual(record.data.post_count, 1);
  }
 });
}

test("ads schema-rejected rows preserve readable records and suppress surface coverage", async () => {
 const { ctx, failures, harness } = setup(["ads"]);
 ctx.page.waitForFunction = (() => Promise.resolve(true)) as unknown as Page["waitForFunction"];
 ctx.page.evaluate = ((fn: unknown, arg?: unknown) => {
  if (isExpansionProbe(arg)) return Promise.resolve(NO_EXPANSION_CONTROL);
  if (arg && typeof arg === "object" && "emptyMessage" in arg) {
   return Promise.resolve(arg.emptyMessage === "No advertisers"
    ? { kind: "data", complete: true, items: ["Readable advertiser", "x".repeat(501)] }
    : { kind: "verified_empty" });
  }
  const source = String(fn);
  return Promise.resolve(source.includes("advertiser") || source.includes("Manage info") || source.includes("Categories used to reach you"));
 }) as Page["evaluate"];
 let now = 0;
 await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, {
  now: () => now, sleep: async (ms: number) => { now += ms; },
 }, FAST_PROFILE_CLOCK);
 assert.deepEqual(failures, ["ads"]);
 assert.deepEqual(harness.emitted.map(record => record.data.name), ["Readable advertiser"]);
});


function isRetryable(message: {recovery_hint?: unknown}): boolean {
 const hint = message.recovery_hint;
 return typeof hint === "object" && hint !== null && (hint as {retryable?: unknown}).retryable === true;
}

async function sourceRun(options: {
 stream: "posts" | "post_likes" | "following";
 total?: unknown; pageInfo?: unknown; followingEnd?: boolean | undefined;
 likeCount?: number | undefined; duplicate?: boolean;
 owner?: unknown; empty?: boolean; profile?: boolean; challenge?: "dom" | "body" | "late" | undefined; profileOwner?: unknown;
 extraStreams?: string[]; envelopeOwner?: unknown; nodeOwner?: unknown;
 nodes?: Record<string, unknown>[]; reached?: string[];
 viewerOwner?: unknown; followingIdentity?: Record<string, unknown> | undefined;
}) {
 const following = options.empty ? [] : [{ pk: "f1", username: "one" }];
 const owner = options.owner === undefined ? {id: "u1", username: "testuser"} : options.owner;
 const result = setup([options.stream, ...(options.profile ? ["profile"] : []), ...(options.extraStreams ?? [])], [{ status: 200, json: {
  ...(owner == null ? {} : {owner}), ...options.followingIdentity,
  users: options.duplicate ? [...following, ...following] : following,
  ...(options.followingEnd !== undefined ? { has_more: options.followingEnd } : {}),
 } }]);
 const {ctx, emitNavigation, emitRequest, emitResponse} = result;
 ctx.reportStreamFailure = async () => { assert.fail("enrichment must not report a fatal stream failure"); };
 let challenge = options.challenge === "dom";
 ctx.progress = async message => { options.reached?.push(message); if (options.challenge === "late" && message === "Fetching Instagram following list") challenge = true; };
 const evaluate = ctx.page.evaluate;
 ctx.page.evaluate = ((fn: unknown, arg?: unknown) => {
  if (arg && typeof arg === "object" && "path" in arg) {
   assert.match(String(arg.path), /^\/api\/v1\/friendships\/u1\/following\/\?/);
  }
  return String(fn).includes("verificationCode")
   ? Promise.resolve(challenge) : evaluate(fn as never, arg as never);
 }) as Page["evaluate"];
 let pending: ((response: Response) => void) | null = null;
 // Only the first page is ever answered: a walk that asks for more times out.
 let answered = false;
 ctx.page.waitForResponse = (() => answered ? Promise.reject(new Error("no response"))
  : new Promise<Response>(resolve => { pending = resolve; })) as Page["waitForResponse"];
 ctx.page.goto = (() => {
  emitNavigation();
  if (options.total !== undefined) emitResponse({
   status: () => 200, url: () => "https://www.instagram.com/api/graphql",
   request: () => ({ method: () => "POST", postData: () => "PolarisProfilePageContentQuery" }),
   json: async () => ({ data: { user: { id: "u1", username: "testuser",
    media_count: options.total, following_count: options.total,
    ...(options.profileOwner && typeof options.profileOwner === "object" ? options.profileOwner : {}) } } }),
  });
  if (pending) {
   const edge = {node: {...(options.nodeOwner !== undefined ? {user: options.nodeOwner} : {}), id: "p1", caption: {text: "Preserved caption"},
    like_count: options.likeCount,
    facepile_top_likers: [{id: "l1", username: "liker", profile_pic_url: ""}]}};
   const response = nonterminalPostsResponse(options.duplicate ? [edge, edge] : [edge], null, ctx.page);
   response.json = async () => ({...(options.challenge === "body" ? {challenge: {url: "/challenge/"}} : {}), data: {...(options.envelopeOwner !== undefined ? {user: options.envelopeOwner} : {}), ...(options.viewerOwner !== undefined ? {xdt_viewer: {user: options.viewerOwner}} : {}), xdt_api__v1__feed__user_timeline_graphql_connection: {
    ...(owner == null ? {} : {owner}), edges: options.nodes ? options.nodes.map(node => ({node})) : options.empty ? [] : options.duplicate ? [edge, edge] : [edge],
    ...(options.pageInfo !== undefined ? {page_info: options.pageInfo} : {}),
   }}});
   emitRequest(response.request());
   pending(response); pending = null; answered = true;
  }
  return Promise.resolve(null);
 }) as Page["goto"];
 // A signed-out or challenged session ends the run; the caller asserts it.
 let sessionFailure: Error | null = null;
 await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK)
  .catch((error: unknown) => {
   if (error instanceof TerminalError && error.code === "meta_session_required") sessionFailure = error;
   else throw error;
  });
 return Object.assign(result.harness, { sessionFailure: sessionFailure as Error | null });
}

for (const stream of ["posts", "following"] as const) {
 for (const {name, total, end, complete} of [
  {name: "exact total", total: 1, end: false, complete: true},
  {name: "explicit source end", total: undefined, end: true, complete: true},
  {name: "mismatched total vetoes end", total: 2, end: true, complete: false},
  {name: "no evidence", total: undefined, end: false, complete: false},
  {name: "abbreviated total", total: "1.2k", end: false, complete: false},
 ]) {
  test(`source evidence: ${stream} ${name}`, async () => {
   const harness = await sourceRun({stream, total,
    pageInfo: end ? {has_next_page: false} : undefined,
    followingEnd: end ? false : undefined, duplicate: true});
   assert.equal(harness.emitted.length, 1, "distinct readable item retained");
   assert.equal(harness.protocolMessages.some(m => m.type === "DETAIL_COVERAGE"), complete);
   assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), complete);
   const skips = harness.protocolMessages.filter(m => m.type === "SKIP_RESULT");
   assert.equal(skips.some(m => m.reason === "inventory_not_proven_complete" && isRetryable(m)), !complete);
   assert.ok(harness.protocolMessages.every(m => (m as {op?: string}).op !== "delete"), "no deletes without proof");
   if (stream === "posts") assert.equal(harness.emitted[0]?.data.caption, "Preserved caption");
  });
 }
}

for (const {name, count, complete} of [
 {name: "exact per-post like total", count: 1, complete: true},
 // The declared stream is Instagram's bounded sample, so a smaller sample is
 // counted but never checkpointed as a full list.
 {name: "sample smaller than like total", count: 2, complete: false},
 {name: "no like total", count: undefined, complete: false},
]) {
 test(`source evidence: post_likes ${name}`, async () => {
  const harness = await sourceRun({stream: "post_likes", total: 1,
   pageInfo: {has_next_page: false}, likeCount: count});
  assert.equal(harness.emitted.length, 1);
  assert.equal(harness.emitted[0]?.data.profile_pic_url, "", "retain actual empty source value");
  assertNoOwnCounts(harness.protocolMessages);
  assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), complete);
 });
}

/**
 * `post_likes` read to the end: no skip, and no counts either. The manifest gives
 * it a `state_stream`, and the server ends a sync in which such a stream sends them.
 */
function assertNoOwnCounts(messages: readonly unknown[]): void {
 const own = (messages as Array<Record<string, unknown>>).filter(m => m.stream === "post_likes");
 assert.deepEqual(own.filter(m => m.type === "SKIP_RESULT" || m.type === "DETAIL_COVERAGE"), []);
}

/** One plain count for `stream`: no skip and no whole-stream claim. */
function assertPlainCounts(messages: readonly unknown[], stream: string, read: number): void {
 const own = (messages as Array<Record<string, unknown>>).filter(m => m.stream === stream);
 assert.deepEqual(own.filter(m => m.type === "SKIP_RESULT"), []);
 const reports = own.filter(m => m.type === "DETAIL_COVERAGE");
 assert.deepEqual(reports.map(m => [m.considered, m.covered, "whole_stream" in m]), [[read, read, false]]);
}

// Instagram showed its last page and nothing says a row is missing: counts
// only, with no checkpoint. Anything else about the walk stays a skip.
for (const {name, stream, options, plain, reason} of [
 {name: "posts whose response names no owner", stream: "posts", options: {owner: null, total: 1, pageInfo: {has_next_page: false}}, plain: true},
 {name: "posts with an unknown total and no owner", stream: "posts", options: {owner: null, pageInfo: {has_next_page: false}}, plain: true},
 {name: "posts above the profile total", stream: "posts", options: {total: 0, pageInfo: {has_next_page: false}}, plain: true},
 {name: "posts below the profile total", stream: "posts", options: {total: 2, pageInfo: {has_next_page: false}}, plain: false, reason: "source_total_above_rows_read"},
 {name: "posts that stopped paging", stream: "posts", options: {total: 2, pageInfo: {has_next_page: true, end_cursor: "next"}}, plain: false, reason: "source_end_not_seen"},
 {name: "posts without page info", stream: "posts", options: {owner: null, total: 1}, plain: false, reason: "source_end_not_seen"},
 {name: "posts with an unreadable date", stream: "posts", options: {owner: null, total: 1, nodes: [{id: "p1", taken_at: 1e20}], pageInfo: {has_next_page: false}}, plain: false, reason: "posts_timeline_contradictory"},
 {name: "likes under posts that stopped paging", stream: "post_likes", options: {total: 2, pageInfo: {has_next_page: true, end_cursor: "next"}}, plain: false, reason: "source_end_not_seen"},
 {name: "likes with no sample although the post has likes", stream: "post_likes", options: {total: 1, nodes: [{id: "p1", like_count: 3, facepile_top_likers: []}], pageInfo: {has_next_page: false}}, plain: false, reason: "no_liker_sample"},
 {name: "following above the profile total", stream: "following", options: {total: 0, followingEnd: false}, plain: true},
 {name: "following below the profile total", stream: "following", options: {total: 2, followingEnd: false}, plain: false, reason: "source_total_above_rows_read"},
] as const) {
 test(`read to the source's end: ${name}`, async () => {
  const harness = await sourceRun({stream, ...options} as Parameters<typeof sourceRun>[0]);
  assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
  if (plain) {
   assert.equal(harness.emitted.length, 1);
   assertPlainCounts(harness.protocolMessages, stream, 1);
   return;
  }
  assert.equal(harness.protocolMessages.some(m => m.type === "DETAIL_COVERAGE"), false);
  const skips = harness.protocolMessages.filter(m => m.type === "SKIP_RESULT");
  assert.deepEqual(skips.map(m => [m.stream, m.reason, isRetryable(m)]), [[stream, "inventory_not_proven_complete", true]]);
  const diagnostics = (skips[0] as {diagnostics?: {source_reason?: string; enumeration?: Record<string, unknown>}}).diagnostics;
  assert.equal(diagnostics?.source_reason, reason);
  assert.equal(typeof diagnostics?.enumeration?.source_end, "boolean");
 });
}

test("a run whose lists were read to the end reports no failed stream", async () => {
 const harness = await sourceRun({stream: "posts", extraStreams: ["post_likes", "following"], owner: null,
  likeCount: 9, pageInfo: {has_next_page: false}, followingEnd: false});
 for (const stream of ["posts", "following"]) assertPlainCounts(harness.protocolMessages, stream, 1);
 assert.equal(harness.emitted.filter(r => r.stream === "post_likes").length, 1);
 assertNoOwnCounts(harness.protocolMessages);
 assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
});

for (const completeLooking of [true, false, undefined]) {
 test(`ads stays upsert-only without genuine source evidence: diagnostic=${completeLooking}`, async () => {
  const {ctx, harness} = setup(["ads"]);
  // The categories section stays out of reach, so the ads list is never proven.
  ctx.page.waitForFunction = ((_fn: unknown, arg?: {linkText?: string}) => arg?.linkText?.startsWith("Categories")
   ? Promise.reject(new Error("timeout")) : Promise.resolve(true)) as unknown as Page["waitForFunction"];
  ctx.page.evaluate = ((fn: unknown, arg?: unknown) => {
   if (isExpansionProbe(arg)) return Promise.resolve(NO_EXPANSION_CONTROL);
   if (arg && typeof arg === "object" && "emptyMessage" in arg) {
    return Promise.resolve(arg.emptyMessage === "No advertisers" ?
     {kind: "data", complete: completeLooking, items: ["Read advertiser"]} : {kind: "verified_empty"});
   }
   return Promise.resolve(String(fn).includes("advertiser"));
  }) as Page["evaluate"];
  let now = 0;
  await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, {
   now: () => now, sleep: async (ms: number) => {now += ms;},
  }, FAST_PROFILE_CLOCK);
  assert.deepEqual(harness.emitted.map(r => r.data.name), ["Read advertiser"]);
  assert.equal(harness.protocolMessages.some(m => m.type === "DETAIL_COVERAGE" || m.type === "STATE"), false);
  assert.ok(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.reason === "inventory_not_proven_complete"));
 });
}

for (const stream of ["posts", "following"] as const) {
 for (const owner of [null, {id: "other"}, {username: "other"}, {id: "u1", username: "other"}]) {
  for (const exact of [false, true]) {
   test(`response owner evidence gates ${stream}, owner=${JSON.stringify(owner)}, exact=${exact}`, async () => {
    const harness = await sourceRun({stream, owner, total: exact ? 1 : undefined,
     pageInfo: {has_next_page: false}, followingEnd: false});
    assert.equal(harness.emitted.length, owner === null ? 1 : 0);
    const complete = stream === "following" && owner === null && exact;
    assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), complete);
    // A response that names nobody can be counted, never checkpointed on that alone.
    assert.equal(harness.protocolMessages.some(m => m.type === "DETAIL_COVERAGE"), owner === null);
   });
  }
 }
 for (const total of [undefined, null, 1, 0]) {
  test(`empty ${stream} requires same-owner zero total: ${total}`, async () => {
   const harness = await sourceRun({stream, total, empty: true, pageInfo: {has_next_page: false}, followingEnd: false});
   assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), total === 0);
   assert.equal(harness.emitted.length, 0);
  });
 }
 test(`empty ${stream} rejects different-owner profile zero`, async () => {
  const harness = await sourceRun({stream, total: 0, profileOwner: {id: "other"}, empty: true,
   pageInfo: {has_next_page: false}, followingEnd: false});
  assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
 });
}

for (const challenge of ["dom", "body", "late"] as const) {
 for (const empty of [false, true]) {
  test(`authentication veto ends the run as a session failure, keeps upserts: ${challenge}, empty=${empty}`, async () => {
   const harness = await sourceRun({stream: "posts", extraStreams: ["post_likes", "following"],
    challenge, empty, total: empty ? 0 : 1, likeCount: 1,
    pageInfo: {has_next_page: false}, followingEnd: false});
   assert.equal(harness.protocolMessages.some(m => m.type === "STATE" || m.type === "DETAIL_COVERAGE"), false);
   assert.equal(harness.emitted.length, empty ? 0 : 3);
   // A sign-in or challenge wall is not an unproven list: no stream-scoped
   // skip, the run fails with the session error.
   assert.ok(harness.sessionFailure instanceof TerminalError);
   assert.equal(harness.sessionFailure.code, "meta_session_required");
   assert.equal(harness.sessionFailure.retryable, false);
   assert.deepEqual(harness.sessionFailure.recoveryHint, { action: "manual_action_required", retryable: false });
   assert.equal(harness.sessionFailure.message,
    "meta_session_required: Instagram authentication was rejected or challenged during this run");
   assert.equal(harness.protocolMessages.some(m => m.type === "SKIP_RESULT"), false);
  });
 }
}

test("profile enrichment retryable skip leaves other stream STATE intact", async () => {
 const harness = await sourceRun({stream: "posts", extraStreams: ["following"], profile: true,
  total: 1, pageInfo: {has_next_page: false}, followingEnd: false});
 assert.ok(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.stream === "profile" && isRetryable(m)));
 for (const stream of ["posts", "following"]) assert.ok(harness.protocolMessages.some(m => m.type === "STATE" && m.stream === stream));
 assert.ok(harness.emitted.some(r => r.stream === "profile"));
});

for (const nodeOwner of [{id: "u1", username: "testuser"}, {id: "other"}]) {
 test(`timeline media-owner evidence: ${JSON.stringify(nodeOwner)}`, async () => {
  const harness = await sourceRun({stream: "posts", owner: null, nodeOwner, total: 1, pageInfo: {has_next_page: false}});
  assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), nodeOwner.id === "u1");
 });
}
test("matching timeline owner cannot override mismatched envelope owner", async () => {
 const harness = await sourceRun({stream: "posts", envelopeOwner: {id: "other"}, total: 1, pageInfo: {has_next_page: false}});
 assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
 assert.equal(harness.emitted.length, 0);
});

test("matching envelope cannot override mismatched media owner", async () => {
 const harness = await sourceRun({stream: "posts", nodeOwner: {id: "other"}, total: 1, pageInfo: {has_next_page: false}});
 assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
 assert.equal(harness.emitted.length, 0);
});

for (const {name, total, identity, challenge, complete, counted = complete} of [
 {name: "matching distinct total", total: 1, complete: true},
 {name: "mismatching total", total: 2, complete: false},
 {name: "missing total despite terminal response", complete: false, counted: true},
 {name: "different user id", total: 1, identity: {user_id: "other"}, complete: false},
 {name: "different user object", total: 1, identity: {user: {id: "other"}}, complete: false},
 {name: "challenge latched", total: 1, challenge: "late" as const, complete: false},
]) {
 test(`owner-less following: ${name}`, async () => {
  const harness = await sourceRun({stream: "following", owner: null, total,
   followingIdentity: identity, challenge, duplicate: true, followingEnd: false});
  assert.equal(harness.emitted.length, identity ? 0 : 1, "only non-conflicting rows retained");
  assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), complete);
  assert.equal(harness.protocolMessages.some(m => m.type === "DETAIL_COVERAGE"), counted);
  assert.equal(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" &&
   m.reason === "inventory_not_proven_complete" && isRetryable(m)), !counted && !challenge);
  assert.equal(harness.sessionFailure !== null, Boolean(challenge));
 });
}

for (const {name, total, viewerOwner, envelopeOwner, challenge, complete} of [
 {name: "matching viewer and zero total", total: 0, viewerOwner: {id: "u1"}, complete: true},
 {name: "positive total", total: 1, viewerOwner: {id: "u1"}, complete: false},
 {name: "unknown total", viewerOwner: {id: "u1"}, complete: false},
 {name: "different viewer", total: 0, viewerOwner: {id: "other"}, complete: false},
 {name: "conflicting envelope", total: 0, viewerOwner: {id: "u1"}, envelopeOwner: {id: "other"}, complete: false},
 {name: "body challenge", total: 0, viewerOwner: {id: "u1"}, challenge: "body" as const, complete: false},
 {name: "DOM challenge", total: 0, viewerOwner: {id: "u1"}, challenge: "dom" as const, complete: false},
]) {
 test(`empty timeline viewer evidence: ${name}`, async () => {
  const harness = await sourceRun({stream: "posts", extraStreams: ["post_likes"],
   owner: null, empty: true, total, viewerOwner, envelopeOwner, challenge,
   pageInfo: {has_next_page: false}});
  assert.equal(harness.emitted.length, 0);
  for (const stream of ["posts", "post_likes"]) {
   assert.equal(harness.protocolMessages.some(m => m.type === "STATE" && m.stream === stream), complete);
   assert.equal(harness.protocolMessages.some(m => m.type === "DETAIL_COVERAGE" && m.stream === stream), complete && stream === "posts");
   assert.equal(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.stream === stream &&
    m.reason === "inventory_not_proven_complete" && isRetryable(m)), !complete && !challenge);
  }
  assert.equal(harness.sessionFailure !== null, Boolean(challenge));
 });
}

for (const later of [false, true]) {
 for (const kind of ["date", "liker"] as const) {
  test(`malformed ${kind} row later=${later} preserves readable rows and later streams`, async () => {
   const good = {id: "good", taken_at: 1_700_000_000, like_count: 1,
    facepile_top_likers: [{id: "good-liker", username: "good"}]};
   const bad = kind === "date" ? {id: "bad", taken_at: 1e20} :
    {id: "bad", like_count: 3, facepile_top_likers: [null, {id: "retained", username: "retained"}, {id: 12}]};
   const reached: string[] = [];
   const harness = await sourceRun({stream: "posts", extraStreams: ["post_likes", "following", "ads"],
    nodes: later ? [good, bad] : [bad, good], total: 2, pageInfo: {has_next_page: false}, followingEnd: false, reached});
   assert.ok(harness.emitted.some(r => r.stream === "posts" && r.data.id === "good"));
   assert.ok(harness.emitted.some(r => r.stream === "post_likes" && r.data.user_id === "good-liker"));
   if (kind === "date") assert.equal(harness.emitted.some(r => r.stream === "posts" && r.data.id === "bad"), false);
   else assert.ok(harness.emitted.some(r => r.stream === "post_likes" && r.data.user_id === "retained"));
   const affected = kind === "date" ? "posts" : "post_likes";
   assert.ok(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.stream === affected &&
    m.reason === "inventory_not_proven_complete" && isRetryable(m)));
   assert.equal(harness.protocolMessages.some(m => m.type === "STATE" && m.stream === affected), false);
   assert.ok(harness.emitted.some(r => r.stream === "following"));
   assert.ok(reached.includes("Fetching Instagram ad preferences"));
   assert.ok(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.stream === "ads"), "ads reaches its result boundary");
  });
 }
}
test("conflicting timeline owner rejects child likes", async () => {
 const harness = await sourceRun({stream: "post_likes", owner: {id: "other"}, total: 1,
  likeCount: 1, pageInfo: {has_next_page: false}});
 assert.equal(harness.emitted.length, 0);
 assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
});

test("following conflict on later page retains only the validated prefix", async () => {
 const {ctx, harness} = setup(["following"], [
  {status: 200, json: {owner: {id: "u1"}, users: [{id: "good", username: "good"}], has_more: true, next_max_id: "next"}},
  {status: 200, json: {owner: {id: "other"}, users: [{id: "bad", username: "bad"}], has_more: false}},
 ]);
 await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK);
 assert.deepEqual(harness.emitted.map(r => r.data.id), ["good"]);
 assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
 assert.ok(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && isRetryable(m)));
});
test("posts conflict on later page retains only the validated prefix and its likes", async () => {
 const {ctx, harness, emitRequest, emitNavigation} = setup(["posts", "post_likes"]);
 let pending: ((response: Response) => void) | null = null;
 let pageNumber = 0;
 const respond = () => {
  const first = pageNumber++ === 0;
  const id = first ? "good" : "bad";
  const response = nonterminalPostsResponse([], first ? null : "next", ctx.page);
  response.json = async () => ({data: {xdt_api__v1__feed__user_timeline_graphql_connection: {
   owner: {id: first ? "u1" : "other"},
   edges: [{node: {id, like_count: 1, facepile_top_likers: [{id: id + "-liker"}]}}],
   page_info: {has_next_page: first, end_cursor: first ? "next" : null},
  }}});
  emitRequest(response.request()); pending?.(response); pending = null;
 };
 ctx.page.waitForResponse = (() => new Promise<Response>(resolve => {pending = resolve;})) as Page["waitForResponse"];
 ctx.page.goto = (() => {emitNavigation(); if (pending) respond(); return Promise.resolve(null);}) as Page["goto"];
 const evaluate = ctx.page.evaluate;
 ctx.page.evaluate = ((fn: unknown, arg?: unknown) => {
  if (String(fn).includes("scrollTo")) respond();
  return evaluate(fn as never, arg as never);
 }) as Page["evaluate"];
 await collectAllStreams(ctx, async () => undefined, FAST_POSTS_CLOCK, FAST_ADS_CLOCK, FAST_PROFILE_CLOCK);
 assert.deepEqual(harness.emitted.map(r => r.stream === "posts" ? r.data.id : r.data.post_id), ["good", "good"]);
 assert.equal(harness.protocolMessages.some(m => m.type === "STATE"), false);
 for (const stream of ["posts", "post_likes"]) assert.ok(harness.protocolMessages.some(m => m.type === "SKIP_RESULT" && m.stream === stream && isRetryable(m)));
});
