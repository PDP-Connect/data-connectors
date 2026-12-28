// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { parseHTML } from "linkedom";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	collectYoutubeBrowser,
	historyIdentity,
	readPageReadiness,
	resolveWatchedDate,
	youtubeConnectorConfig,
	youtubeRecordId,
} from "./index.ts";
import { readSubscriptions } from "./browser-dom.ts";
import {
	enumerationEnded,
	readHistoryResponseEvidence,
	readListEnd,
} from "./page-evidence.ts";
import { validateRecord } from "./schemas.ts";
import { consentTimeFieldResolver } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { desktop } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";

const VIDEO = {
	video_id: "abc123XYZ0",
	video_url: "https://www.youtube.com/watch?v=abc123XYZ0",
	video_title: "Real video title",
	channel_title: "Creator",
	channel_url: "https://www.youtube.com/@creator",
	duration_text: "4:30",
	thumbnail_url: "https://i.ytimg.com/vi/abc123XYZ0/default.jpg",
	watched_date_label: "Yesterday",
	views_text: "1.2K views",
	description: "Snippet",
};
const SYNC_LIMIT_MS = 3 * 60 * 60_000;
const VIDEO_HISTORY_KEY = (videoId: string) =>
	`${videoId}|${resolveWatchedDate(VIDEO.watched_date_label, new Date())}`;

function withBrowserGlobals(
	html: string,
	run: () => void,
	url = "https://www.youtube.com/",
): void {
	const { document, window } = parseHTML(html);
	Object.defineProperty(window, "location", {
		configurable: true,
		value: new URL(url),
	});
	const globals = globalThis as typeof globalThis & {
		document?: Document;
		window?: Window;
	};
	const previousDocument = globals.document;
	const previousWindow = globals.window;
	globals.document = document as unknown as Document;
	globals.window = window as unknown as Window & typeof globalThis;
	try {
		run();
	} finally {
		globals.document = previousDocument;
		globals.window = previousWindow;
	}
}

/** Mirrors the runtime's reportStreamFailure: one stream_collection_failed SKIP_RESULT. */
function failureReporter(messages: Record<string, unknown>[]) {
	return async (stream: string, message: string) => {
		messages.push({
			type: "SKIP_RESULT",
			stream,
			reason: "stream_collection_failed",
			message,
		});
	};
}

class FixturePage {
	url = "";
	private readonly responseListeners = new Set<(response: never) => void>();
	private readonly waitStates: Array<
		"content" | "empty" | "json-empty" | "unreadable"
	>;
	private lastWaitState: "content" | "empty" | "json-empty" = "content";
	on(_event: "response", listener: (response: never) => void): this {
		this.responseListeners.add(listener);
		return this;
	}
	off(_event: "response", listener: (response: never) => void): this {
		this.responseListeners.delete(listener);
		return this;
	}
	private readonly ownAccount: {
		channel_url: string | null;
		email: string | null;
	};
	constructor(
		waitStates: Array<"content" | "empty" | "json-empty" | "unreadable"> = [],
		ownAccount: { channel_url: string | null; email: string | null } = {
			channel_url: "https://www.youtube.com/@owner",
			email: "owner@example.com",
		},
	) {
		this.waitStates = waitStates;
		this.ownAccount = ownAccount;
	}
	async goto(url: string) {
		this.url = url;
	}
	locator() {
		return {
			first: () => ({ click: async () => undefined }),
			count: async () => 0,
		};
	}
	async waitForTimeout() {
		/* fixture has no renderer delay */
	}
	async waitForFunction() {
		const state = this.waitStates.shift() ?? "content";
		if (state === "unreadable") throw new Error("fixture page read timed out");
		this.lastWaitState = state;
		if (state === "json-empty")
			return { jsonValue: async () => "empty", dispose: async () => undefined };
		return { jsonValue: async () => state, dispose: async () => undefined };
	}
	async evaluate(fn: Function, arg?: unknown): Promise<unknown> {
		if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
		if (
			fn.name === "readListEnd" ||
			(typeof arg === "object" && arg !== null && "kind" in arg)
		) {
			const empty =
				this.lastWaitState === "empty" || this.lastWaitState === "json-empty";
			const kind =
				typeof arg === "object" && arg !== null && "kind" in arg
					? (arg as { kind: string }).kind
					: "";
			const readable = !empty && kind !== "history";
			const request =
				typeof arg === "object" && arg !== null
					? (arg as { latestHistoryResponse?: unknown })
					: {};
			return {
				dataReadable: readable,
				dataItemCount: readable ? 1 : 0,
				dataHasContinuation: !empty,
				domHasContinuation: false,
				declaredTotal: null,
				domItemCount: null,
				domHasEndMarker: false,
				verifiedEmpty: empty,
				pageBlocked: false,
				latestHistoryResponse: request.latestHistoryResponse ?? null,
			};
		}
		if (fn.name === "readOwnAccount") return this.ownAccount;
		if (fn.name === "readChannelPage")
			return {
				channel_id: "UCowner",
				channel_url: this.url,
				title: "Owner",
				handle: "@owner",
				avatar_url: null,
			};
		if (fn.name === "readSubscriptions")
			return [
				{
					channel_url: "https://www.youtube.com/@creator",
					channel_id: null,
					channel_title: "Creator",
					handle: "@creator",
					avatar_url: null,
					description: null,
					subscriber_count_text: "1.2K subscribers",
					is_verified: true,
					notifications: true,
				},
			];
		if (fn.name === "readPlaylistLinks")
			return [{ id: "PL1", url: "https://www.youtube.com/playlist?list=PL1" }];
		if (fn.name === "readPlaylistHeader")
			return {
				title: "My list",
				owner: "Owner",
				owner_url: "https://www.youtube.com/@owner",
				visibility: "Public",
				video_count_text: "1 video",
				view_count_text: "No views",
			};
		if (
			fn.name === "readVideos" ||
			arg === "playlist" ||
			arg === "history" ||
			(typeof arg === "object" && arg !== null && "offset" in arg)
		) {
			if (typeof arg === "object" && arg !== null && "offset" in arg) {
				const request = arg as { offset: number; limit: number };
				if (
					this.lastWaitState === "empty" ||
					this.lastWaitState === "json-empty"
				)
					return { offset: request.offset, totalRows: 0, rows: [] };
				return {
					offset: request.offset,
					totalRows: 1,
					rows: request.offset === 0 ? [{ ...VIDEO }] : [],
				};
			}
			return [{ ...VIDEO }];
		}
		return undefined;
	}
}

function historyFixturePage(
	videos: Record<string, unknown>[],
	end: Partial<{
		dataReadable: boolean;
		dataItemCount: number;
		dataHasContinuation: boolean;
		domHasContinuation: boolean;
		declaredTotal: number | null;
		domItemCount: number | null;
		domHasEndMarker: boolean;
		verifiedEmpty: boolean;
		pageBlocked: boolean;
	}> = {},
): FixturePage {
	const page = new FixturePage();
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (
			fn.name === "readVideos" ||
			(typeof arg === "object" && arg !== null && "offset" in arg)
		) {
			if (typeof arg === "object" && arg !== null && "offset" in arg) {
				const request = arg as { offset: number; limit: number };
				return {
					offset: request.offset,
					totalRows: videos.length,
					rows: videos.slice(request.offset, request.offset + request.limit),
				};
			}
			return videos;
		}
		if (
			fn.name === "readListEnd" ||
			(typeof arg === "object" && arg !== null && "kind" in arg)
		)
			return {
				dataReadable: true,
				dataItemCount: videos.length,
				dataHasContinuation: false,
				domHasContinuation: false,
				declaredTotal: null,
				domItemCount: videos.length,
				domHasEndMarker: false,
				verifiedEmpty: false,
				pageBlocked: false,
				latestHistoryResponse:
					typeof arg === "object" &&
					arg !== null &&
					"latestHistoryResponse" in arg
						? (arg as { latestHistoryResponse: unknown }).latestHistoryResponse
						: null,
				...end,
			};
		return undefined;
	};
	return page;
}

test("subscriptions emit optional raw count text from channel renderers", async () => {
	const html = readFileSync(
		new URL("./__fixtures__/subscriptions-subscriber-count.html", import.meta.url),
		"utf8",
	);
	const { document } = parseHTML(html);
	const subscriptions = readSubscriptions(document as unknown as Document);
	const page = new FixturePage();
	const evaluate = page.evaluate.bind(page);
	page.evaluate = async (fn: Function, arg?: unknown) =>
		fn.name === "readSubscriptions" ? subscriptions : evaluate(fn, arg);
	const records: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map([["subscriptions", { name: "subscriptions" }]]) as never,
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		emit: async () => undefined,
		reportStreamFailure: async () => undefined,
		progress: async () => undefined,
	});
	assert.equal(records.length, 4);
	assert.equal(records[0]?.subscriber_count_text, "1.2M subscribers");
	assert.equal(records[0]?.subscriber_count, 1_200_000);
	assert.equal(records[3]?.subscriber_count_text, "1,2 M d’abonnés");
	for (const record of records.slice(1, 3)) {
		assert.equal(Object.hasOwn(record, "subscriber_count_text"), false);
		assert.equal(record.subscriber_count, null);
	}
	for (const record of records) {
		assert.equal(validateRecord("subscriptions", record).ok, true);
		const withoutCountText = { ...record };
		delete withoutCountText.subscriber_count_text;
		assert.equal(validateRecord("subscriptions", withoutCountText).ok, true);
	}
});

test("subscription and playlist parsers enumerate beyond legacy caps", async () => {
	const { readPlaylistLinks } = await import("./browser-dom.ts");
	const subscriptions = Array.from({ length: 21 }, (_, index) =>
		`<ytd-channel-renderer><ytd-channel-name><yt-formatted-string id="text">Channel ${index}</yt-formatted-string></ytd-channel-name><a id="main-link" href="/@channel${index}"></a></ytd-channel-renderer>`,
	).join("");
	const playlists = Array.from({ length: 51 }, (_, index) =>
		`<a href="/playlist?list=PL${index + 1}">Playlist ${index + 1}</a>`,
	).join("");
	withBrowserGlobals(subscriptions + playlists, () => {
		assert.equal(readSubscriptions().length, 21);
		const found = readPlaylistLinks();
		assert.equal(found.length, 51);
		assert.equal(found[50]?.id, "PL51");
	});
});

test("profile skips report a redacted branch code for each unreadable page", async () => {
	const scenarios = [
		{
			name: "home page is not ready",
			page: new FixturePage(["empty"]),
			reason: "youtube_profile_home_not_ready",
		},
		{
			name: "account menu has no channel link",
			page: new FixturePage(["content", "content"], {
				channel_url: null,
				email: null,
			}),
			reason: "youtube_profile_channel_link_unavailable",
		},
		{
			name: "account header is empty",
			page: new FixturePage(["content", "empty"]),
			reason: "youtube_profile_account_header_unreadable",
		},
		{
			name: "account header is unreadable",
			page: new FixturePage(["content", "unreadable"]),
			reason: "youtube_profile_account_header_unreadable",
		},
		{
			name: "channel page identity is unreadable",
			page: new FixturePage(["content", "content", "unreadable"]),
			reason: "youtube_profile_channel_page_unreadable",
		},
		{
			name: "channel About page is unreadable",
			page: new FixturePage(["content", "content", "content", "unreadable"]),
			reason: "youtube_profile_about_page_unreadable",
		},
	];

	for (const scenario of scenarios) {
		const skips: Array<Record<string, unknown>> = [];
		await collectYoutubeBrowser({
			page: scenario.page as never,
			requested: new Map([["profile", { name: "profile" }]]) as never,
			emitRecord: async () => undefined,
			emit: async (event) => {
				skips.push(event as Record<string, unknown>);
			},
			progress: async () => undefined,
		});

		assert.equal(skips.length, 1, scenario.name);
		assert.equal(skips[0]?.type, "SKIP_RESULT", scenario.name);
		assert.equal(skips[0]?.reason, scenario.reason, scenario.name);
		assert.doesNotMatch(
			JSON.stringify(skips[0]),
			/youtube\.com|owner@example\.com/,
		);
	}
});

test("profile account-header skips do not suppress later requested streams", async () => {
	const skips: Array<Record<string, unknown>> = [];
	const records = new Map<string, Record<string, unknown>[]>();
	await collectYoutubeBrowser({
		page: new FixturePage(["content", "empty"]) as never,
		requested: new Map(
			["profile", "subscriptions", "watch_history"].map((name) => [
				name,
				{ name },
			]),
		) as never,
		emitRecord: async (stream, data) => {
			records.set(stream, [...(records.get(stream) ?? []), data]);
		},
		emit: async (event) => {
			skips.push(event as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(skips),
		progress: async () => undefined,
	});

	assert.equal(skips.length, 4);
	assert.equal(skips[0]?.reason, "youtube_profile_account_header_unreadable");
	assert.ok(
		skips.slice(1).some((skip) => skip.reason === "stream_collection_failed"),
	);
	assert.equal(
		skips.some((skip) => skip.type === "STATE"),
		true,
	);
	assert.equal(records.get("subscriptions")?.length, 1);
	assert.equal(records.get("watch_history")?.length, 1);
});

test("profile emits an email-only record when the account has no channel link", async () => {
	const skips: Array<Record<string, unknown>> = [];
	const records: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: new FixturePage(["content", "content"], {
			channel_url: null,
			email: "owner@example.com",
		}) as never,
		requested: new Map([["profile", { name: "profile" }]]) as never,
		emitRecord: async (stream, data) => {
			assert.equal(stream, "profile");
			assert.equal(validateRecord(stream, data).ok, true);
			records.push(data);
		},
		emit: async (event) => {
			skips.push(event as Record<string, unknown>);
		},
		progress: async () => undefined,
	});

	assert.equal(skips.length, 0);
	assert.deepEqual(records, [
		{
			id: "owner@example.com",
			channel_id: null,
			channel_url: null,
			title: null,
			handle: null,
			email: "owner@example.com",
			joined_at: null,
			avatar_url: null,
			description: null,
			country: null,
			subscriber_count: null,
			view_count: null,
			video_count: null,
		},
	]);
});

test("date resolver keeps day precision and rejects unknown labels", () => {
	const now = new Date(2026, 8, 23, 12);
	assert.equal(resolveWatchedDate("Today", now), "2026-09-23");
	assert.equal(resolveWatchedDate("Yesterday", now), "2026-09-22");
	assert.equal(resolveWatchedDate("Sep 21, 2026", now), "2026-09-21");
	assert.equal(resolveWatchedDate("Feb 30, 2026", now), null);
	assert.equal(resolveWatchedDate("Unknown", now), null);
});

test("history streams beyond one batch and checkpoints its accounted prefix", async () => {
	const page = historyFixturePage(
		Array.from({ length: 60 }, (_, i) => ({
			...VIDEO,
			video_id: `video${i}`,
			video_url: `https://www.youtube.com/watch?v=video${i}`,
		})),
		{},
	);
	const history: Record<string, unknown>[] = [];
	const messages: Record<string, unknown>[] = [];
	const progress: string[] = [];
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	try {
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["watch_history", { name: "watch_history" }],
			]) as never,
			emitRecord: async (_stream, data) => {
				history.push(data);
			},
			emit: async (message) => {
				messages.push(message as Record<string, unknown>);
			},
			reportStreamFailure: async () => undefined,
			progress: async (message) => {
				progress.push(message);
			},
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.equal(history.length, 60);
	assert.equal(history[0]?.video_id, "video0");
	assert.equal(history[59]?.video_id, "video59");
	assert.equal(history[59]?.position, 59);
	assert.equal("watched_at" in history[0]!, false);
	assert.deepEqual(
		messages
			.filter((message) => message.type === "STATE")
			.map((message) => message.cursor),
		[
			{
				complete_video_ids: history.map(record => String(record.id)).sort().join(""),
				version: 2,
				scope: "watch_history",
				phase: "head_reconciliation",
				backfill_anchor_id: VIDEO_HISTORY_KEY("video59"),
				position: 59,
				head_anchor_ids: ["video0", "video1", "video2"].map(VIDEO_HISTORY_KEY),
				complete: true,
				stop_reason: "source-end",
				evidence: "readable-data",
			},
		],
	);

	const prefix = "[youtube-diagnostic] coverage ";
	const coverageLines = diagnostics.filter((line) => line.startsWith(prefix));
	assert.equal(coverageLines.length, 1);
	const coverage = JSON.parse(coverageLines[0]!.slice(prefix.length));
	assert.match(coverage.next_checkpoint, /^[a-f0-9]{24}$/);
	delete coverage.next_checkpoint;
	assert.deepEqual(coverage, {
		stream: "watch_history",
		requested: true,
		source: "browser",
		emitted_count: 60,
		time_range_requested: false,
		enumerated_count: 60,
		parsed_count: 60,
		deduped_count: 0,
		stop_reason: "source-end",
		incomplete: false,
		unresolved_date_count: 0,
	});
	assert.doesNotMatch(
		diagnostics.join("\n"),
		/Real video title|Creator|youtube\.com|abc123XYZ0/,
	);
	assert.deepEqual(progress, ["Finished YouTube: 60 items saved"]);
	assertUserFacingProgress(
		progress.map((message) => ({ type: "PROGRESS", message })),
	);
});

test("history resumes after the last seen video checkpoint", async () => {
	const videos = Array.from({ length: 110 }, (_, i) => ({
		...VIDEO,
		video_id: `video${i}`,
		video_url: `https://www.youtube.com/watch?v=video${i}`,
	}));
	const run = async (state: Record<string, unknown> = {}) => {
		const records: Record<string, unknown>[] = [];
		const messages: Record<string, unknown>[] = [];
		const failures: string[] = [];
		await collectYoutubeBrowser({
			page: historyFixturePage(videos) as never,
			requested: new Map([
				["watch_history", { name: "watch_history" }],
			]) as never,
			state,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async (message) => {
				messages.push(message as Record<string, unknown>);
			},
			reportStreamFailure: async (_stream, message) => {
				failures.push(message);
			},
			progress: async () => undefined,
		});
		return { records, messages, failures };
	};

	const first = await run();
	const firstState = first.messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.deepEqual(first.failures, []);
	assert.deepEqual(
		first.records.map((record) => record.video_id),
		Array.from({ length: 110 }, (_, i) => `video${i}`),
	);
	assert.equal(firstState.backfill_anchor_id, VIDEO_HISTORY_KEY("video109"));
	assert.equal(firstState.complete, true);

	const second = await run({ watch_history: firstState });
	const secondState = second.messages.find(
		(message) => message.type === "STATE",
	)?.cursor as Record<string, unknown>;
	assert.deepEqual(second.failures, []);
	assert.deepEqual(
		second.records.map((record) => record.video_id),
		Array.from({ length: 110 }, (_, i) => `video${i}`),
	);
	assert.equal(secondState.backfill_anchor_id, VIDEO_HISTORY_KEY("video109"));
	assert.equal(secondState.position, 109);
	assert.equal(secondState.complete, true);
});

test("the way back and the new reading share the one limit of the sync, earlier streams included", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const videos = [0, 1, 2, 3].map((i) => ({
		...VIDEO,
		video_id: `video${i}`,
		video_url: `https://www.youtube.com/watch?v=video${i}`,
	}));
	const page = historyFixturePage(videos);
	const goto = page.goto.bind(page);
	page.goto = async (...args: Parameters<typeof goto>) => {
		// The liked videos, read before the history, take almost the whole limit.
		if (String(args[0]).includes("list=LL")) now = SYNC_LIMIT_MS - 1_000;
		return goto(...args);
	};
	const ids: unknown[] = [];
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map([["likes", { name: "likes" }], ["watch_history", { name: "watch_history" }]]) as never,
		state: { watch_history: { last_seen_video_id: "video1", position: 1 } },
		emitRecord: async (stream, data) => {
			if (stream !== "watch_history") return;
			ids.push(data.video_id);
			if (data.video_id === "video0") now = SYNC_LIMIT_MS - 500;
			if (data.video_id === "video1") now = SYNC_LIMIT_MS + 100;
		},
		emit: async (message) => { messages.push(message as Record<string, unknown>); },
		reportStreamFailure: async () => undefined,
		progress: async () => undefined,
	});
	assert.deepEqual(ids, ["video0", "video1"]);
	const cursor = messages.find((message) => message.type === "STATE" && message.stream === "watch_history")
		?.cursor as Record<string, unknown>;
	assert.equal(cursor.complete, false);
	assert.equal(cursor.stop_reason, "time-budget");
});

test("a clean history budget yield retains a moved place without a plain failure", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const videos = [0, 1, 2].map((i) => ({
		...VIDEO, video_id: `synthetic${i}`, video_url: `https://www.youtube.com/watch?v=synthetic${i}`,
	}));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		emitRecord: async () => { now = SYNC_LIMIT_MS + 1_000; },
		emit: async (message) => { messages.push(message as Record<string, unknown>); },
		reportStreamFailure: async (_stream, message) => { failures.push(message); },
		progress: async () => undefined,
	});
	assert.deepEqual(failures, []);
	assert.ok(messages.some((m) => m.type === "STATE"));
	const skip = messages.find((m) => m.type === "SKIP_RESULT");
	assert.equal(skip?.reason, "watch_history_deferred");
	assert.deepEqual(skip?.continuation, {
		boundary: "watch_history", considered: 1, covered: 1, owner: "runtime",
		remaining: true, slice_end: 1, slice_start: 0,
	});
});

const historyWithBadAddress = async (count: number, bad: (i: number) => boolean) => {
	const videos = Array.from({ length: count }, (_, i) => ({
		...VIDEO,
		video_id: `synthetic${i}`,
		video_url: bad(i) ? "not an address" : `https://www.youtube.com/watch?v=synthetic${i}`,
	}));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	const said: string[] = [];
	const offered: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		emitRecord: async (_stream, record) => { offered.push(record); },
		emit: async (message) => { messages.push(message as Record<string, unknown>); },
		reportStreamFailure: async (_stream, message) => { failures.push(message); },
		progress: async (message) => { said.push(message); },
	});
	assert.deepEqual(failures, []);
	assert.equal(offered.length, count);
	return { messages, offered, said };
};

test("a history row with one value that cannot be stored is saved without it, and the position moves on", async () => {
	const { messages, offered, said } = await historyWithBadAddress(3, (i) => i === 1);
	assert.deepEqual(offered.map((record) => record.video_id), ["synthetic0", "synthetic1", "synthetic2"]);
	assert.equal(offered[1]?.video_url, null);
	assert.ok(offered.every((record) => youtubeConnectorConfig.validateRecord("watch_history", record).ok));
	assert.ok(messages.some((m) => m.type === "STATE"));
	assert.ok(said.some((message) => message.includes("1 watch history entries had a value")));
});

test("when many history rows cannot be stored, the position waits", async () => {
	const { messages, offered } = await historyWithBadAddress(25, () => true);
	assert.equal(offered.filter((record) => record.video_url === null).length, 20);
	assert.ok(!messages.some((m) => m.type === "STATE"));
});

test("a history date in another language reaches the record", async () => {
	const dates: unknown[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage([
			{ ...VIDEO, watched_date_label: "Heute", watched_date_locale: "de" },
		]) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		emitRecord: async (_stream, record) => { dates.push(record.watched_date); },
		emit: async () => undefined,
		reportStreamFailure: async () => undefined,
		progress: async () => undefined,
	});
	assert.equal(dates.length, 1);
	assert.match(String(dates[0]), /^\d{4}-\d{2}-\d{2}/);
});

test("a long history with a start date keeps its place, although older rows are not stored", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const videos = [0, 1].map((i) => ({ ...VIDEO, video_id: `synthetic${i}`,
		video_url: `https://www.youtube.com/watch?v=synthetic${i}` }));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		isRecordSelected: () => false,
		emitRecord: async () => { now = SYNC_LIMIT_MS + 1_000; },
		emit: async (message) => { messages.push(message as Record<string, unknown>); },
		reportStreamFailure: async (_stream, message) => { failures.push(message); },
		progress: async () => undefined,
	});
	assert.deepEqual(failures, []);
	assert.ok(messages.some((m) => m.type === "STATE"));
	assert.ok(messages.some((m) => m.continuation));
});

test("a watch history read to its end with a start date is complete", async () => {
	const videos = [0, 1].map((i) => ({ ...VIDEO, video_id: `synthetic${i}`,
		video_url: `https://www.youtube.com/watch?v=synthetic${i}` }));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		isRecordSelected: (_stream, data) => data.video_id === "synthetic0",
		emitRecord: async () => undefined,
		emit: async (message) => { messages.push(message as Record<string, unknown>); },
		reportStreamFailure: async (_stream, message) => { failures.push(message); },
		progress: async () => undefined,
	});
	assert.deepEqual(failures, []);
	assert.ok(messages.some((m) => m.type === "STATE"));
});

test("history checkpoints an accounted prefix but reports a pending continuation", async () => {
	const videos = Array.from({ length: 41 }, (_, i) => ({
		...VIDEO,
		video_id: `video${i}`,
		video_url: `https://www.youtube.com/watch?v=video${i}`,
	}));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos, {
			dataHasContinuation: true,
			domHasContinuation: true,
		}) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		state: {
			watch_history: { last_seen_video_id: "video9", position: 9 },
		},
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: async (_stream, message) => {
			failures.push(message);
		},
		progress: async () => undefined,
	});

	const checkpoint = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(failures.length, 1);
	assert.equal(checkpoint.backfill_anchor_id, VIDEO_HISTORY_KEY("video40"));
	assert.equal(checkpoint.position, 40);
	assert.equal(checkpoint.complete, false);
	assert.equal(checkpoint.evidence, "youtube_history_safe_prefix_before_gap");
});

test("history no-progress after a checkpoint reports a gap and does not checkpoint", async () => {
	const videos = Array.from({ length: 50 }, (_, i) => ({
		...VIDEO,
		video_id: `video${i}`,
		video_url: `https://www.youtube.com/watch?v=video${i}`,
	}));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	const records: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos, {
			dataHasContinuation: true,
			domHasContinuation: true,
		}) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		state: {
			watch_history: { last_seen_video_id: "video49", position: 49 },
		},
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: async (_stream, message) => {
			failures.push(message);
		},
		progress: async () => undefined,
	});

	assert.equal(failures.length, 1);
	assert.equal(records.length, 50);
	const safePrefix = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(safePrefix?.complete, false);
});

test("history source-end evidence completes the checkpoint", async () => {
	const videos = Array.from({ length: 3 }, (_, i) => ({
		...VIDEO,
		video_id: `video${i}`,
		video_url: `https://www.youtube.com/watch?v=video${i}`,
	}));
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	await collectYoutubeBrowser({
		page: historyFixturePage(videos) as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: async (_stream, message) => {
			failures.push(message);
		},
		progress: async () => undefined,
	});

	assert.deepEqual(failures, []);
	const state = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(state.backfill_anchor_id, VIDEO_HISTORY_KEY("video2"));
	assert.equal(state.position, 2);
	assert.equal(state.complete, true);
	assert.equal(state.evidence, "readable-data");
});

test("a blocked history page vetoes completion and emits no checkpoint", async () => {
	const { messages, outcome } = await collectFromDocuments(
		() =>
			`${SIGNED_IN}<a href="https://accounts.google.com/ServiceLogin">Sign in</a>${historyRow}${END_OF_LIST}`,
		["watch_history"],
	);
	assert.deepEqual(outcome("watch_history"), ["stream_collection_failed"]);
	assert.equal(
		messages.some((message) => message.type === "STATE"),
		false,
	);
});

test("history reconciliation emits a re-watched row beyond the head window", async () => {
	const firstOrder = Array.from({ length: 90 }, (_, index) => `v${index}`);
	const insertedHead = Array.from({ length: 151 }, (_, index) => `new${index}`);
	const cursor = {
		last_seen_video_id: "v49",
		position: 49,
		complete: false,
	};
	const movedOrder = [
		...insertedHead.slice(0, 150),
		"v70",
		insertedHead[150]!,
		...firstOrder.filter((id) => id !== "v70"),
	];
	const rows = movedOrder
		.map(
			(id) =>
				`<yt-lockup-view-model><a href="/watch?v=${id}"></a><h3>${id}</h3></yt-lockup-view-model>`,
		)
		.join("");
	const sourceItems = movedOrder.map((contentId) => ({
		lockupViewModel: { contentId },
	}));
	const { records, messages } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${resolvedHistoryHeader}${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: sourceItems } }))}${END_OF_LIST}`,
		["watch_history"],
		undefined,
		{ watch_history: cursor },
	);

	assert.equal(
		records.get("watch_history")?.some((record) => record.video_id === "v70"),
		true,
	);
	const state = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(state?.complete, true);
});

test("history anchor re-watch is reconciled instead of skipped", async () => {
	const order = [
		"v49",
		...Array.from({ length: 90 }, (_, index) => `v${index}`).filter(
			(id) => id !== "v49",
		),
	];
	const rows = order
		.map(
			(id) =>
				`<yt-lockup-view-model><a href="/watch?v=${id}"></a><h3>${id}</h3></yt-lockup-view-model>`,
		)
		.join("");
	const sourceItems = order.map((contentId) => ({
		lockupViewModel: { contentId },
	}));
	const { records } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: sourceItems } }))}${END_OF_LIST}`,
		["watch_history"],
		undefined,
		{
			watch_history: {
				last_seen_video_id: "v49",
				position: 49,
				complete: false,
			},
		},
	);

	assert.equal(
		records.get("watch_history")?.some((record) => record.video_id === "v49"),
		true,
	);
});

test("a normal target-list continuation is not a blocked page", () => {
	const rows = Array.from(
		{ length: 55 },
		(_, index) =>
			`<yt-lockup-view-model><a href="/watch?v=v${index}"></a></yt-lockup-view-model>`,
	).join("");
	const sourceItems = Array.from({ length: 55 }, (_, index) => ({
		lockupViewModel: { contentId: `v${index}` },
	}));
	const continuationItem = {
		continuationItemRenderer: {
			continuationEndpoint: { continuationCommand: { token: "next" } },
		},
	};
	const html = `${SIGNED_IN}<ytd-item-section-renderer>${rows}<ytd-continuation-item-renderer></ytd-continuation-item-renderer></ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: [...sourceItems, continuationItem] } }))}`;
	let end: ReturnType<typeof readListEnd> | undefined;
	withBrowserGlobals(
		html,
		() => {
			end = readListEnd({ kind: "history", sessionPresent: true });
		},
		"https://www.youtube.com/feed/history",
	);

	assert.equal(end?.domHasContinuation, true);
	assert.equal(end?.pageBlocked, false);
});

test("a real continuation permits a safe incomplete checkpoint", async () => {
	const rows = Array.from(
		{ length: 55 },
		(_, index) =>
			`<yt-lockup-view-model><a href="/watch?v=cont${index}"></a><h3>cont${index}</h3></yt-lockup-view-model>`,
	).join("");
	const sourceItems = Array.from({ length: 55 }, (_, index) => ({
		lockupViewModel: { contentId: `cont${index}` },
	}));
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
			`${SIGNED_IN}<ytd-item-section-renderer>${rows}<ytd-continuation-item-renderer></ytd-continuation-item-renderer></ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: [...sourceItems, { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "next" } } } }] } }))}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 55);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
	const state = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(state.complete, false);
});

test("a parsed suffix cannot checkpoint across a malformed history card", async () => {
	const rows = Array.from({ length: 10 }, (_, index) =>
		index === 5
			? `<yt-lockup-view-model><h3>hydrating</h3></yt-lockup-view-model>`
			: `<yt-lockup-view-model><a href="/watch?v=v${index}"></a><h3>v${index}</h3></yt-lockup-view-model>`,
	).join("");
	const sourceItems = Array.from({ length: 10 }, (_, index) => ({
		lockupViewModel: { contentId: `v${index}` },
	}));
	const { messages, records } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: sourceItems } }))}`,
		["watch_history"],
		undefined,
		{
			watch_history: { last_seen_video_id: "v2", position: 2, complete: false },
		},
	);

	const state = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(state?.complete, false);
	assert.equal(state?.position, 4);
	assert.equal(
		records.get("watch_history")?.find((record) => record.video_id === "v9")?.position,
		9,
	);
	assert.equal(
		state?.backfill_anchor_id,
		"v4|unresolved:unknown-section",
	);
	assert.equal(
		messages.some((message) => message.reason === "stream_collection_failed"),
		true,
	);
});

test("history salvages later batches after an unreadable first card without checkpointing", async () => {
	const ids = Array.from({ length: 52 }, (_, index) => `v${index}`);
	const rows = ids
		.map((id, index) =>
			index === 0
				? `<yt-lockup-view-model><h3>hydrating</h3></yt-lockup-view-model>`
				: `<yt-lockup-view-model><a href="/watch?v=${id}"></a><h3>${id}</h3></yt-lockup-view-model>`,
		)
		.join("");
	const { messages, records, outcome } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${resolvedHistoryHeader}${rows}</ytd-item-section-renderer>${historyBootstrap(ids)}${END_OF_LIST}`,
		["watch_history"],
	);

	assert.deepEqual(
		records.get("watch_history")?.map((record) => [
			record.video_id,
			record.position,
		]),
		ids.slice(1).map((id, index) => [id, index + 1]),
	);
	assert.deepEqual(outcome("watch_history"), ["stream_collection_failed"]);
	assert.equal(messages.some((message) => message.type === "STATE"), false);
});

test("a complete HTML bootstrap ends a resumed cursor with no unread suffix", async () => {
	const rows = Array.from(
		{ length: 3 },
		(_, index) =>
			`<yt-lockup-view-model><a href="/watch?v=v${index}"></a></yt-lockup-view-model>`,
	).join("");
	const { records, messages } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer><ytd-item-section-header-renderer><div id="header"><div id="title">Today</div></div></ytd-item-section-header-renderer>${rows}</ytd-item-section-renderer>${historyBootstrap(["v0", "v1", "v2"])}`,
		["watch_history"],
		undefined,
		{
			watch_history: { last_seen_video_id: "v2", position: 2, complete: false },
		},
	);

	const state = messages.find((message) => message.type === "STATE")
		?.cursor as Record<string, unknown>;
	assert.equal(
		records
			.get("watch_history")
			?.some(
				(record) => typeof record.position === "number" && record.position > 2,
			),
		false,
	);
	assert.equal(state?.complete, true);
});

test("a repeated bootstrap continuation reports a gap and never completes", async () => {
	const ids = ["aaaaaaaaaaa"];
	const { messages, outcome } = await collectFromDocuments(
		() => `${historyCards(ids)}${historyBootstrap(ids, "bootstrap-C")}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesOnScroll: [
				{ requested: "bootstrap-C", next: "bootstrap-C" },
			],
		},
	);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		false,
	);
});

test("history preserves the same video when its watch date differs", async () => {
	const page = new FixturePage();
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
		if (
			fn.name === "readVideos" ||
			(typeof arg === "object" && arg !== null && "offset" in arg)
		) {
			const request = arg as { offset: number; limit: number };
			return {
				offset: request.offset,
				totalRows: 2,
				rows: [
					{ ...VIDEO, watched_date_label: "Today" },
					{ ...VIDEO, watched_date_label: "Yesterday" },
				].slice(request.offset, request.offset + request.limit),
			};
		}
		if (
			fn.name === "readListEnd" ||
			(typeof arg === "object" && arg !== null && "kind" in arg)
		)
			return {
				dataReadable: true,
				dataItemCount: 2,
				dataHasContinuation: false,
				domHasContinuation: false,
				declaredTotal: 2,
				domItemCount: 2,
				domHasEndMarker: true,
				verifiedEmpty: false,
				pageBlocked: false,
				latestHistoryResponse:
					typeof arg === "object" &&
					arg !== null &&
					"latestHistoryResponse" in arg
						? (arg as { latestHistoryResponse: unknown }).latestHistoryResponse
						: null,
			};
		return undefined;
	};
	const history: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		emitRecord: async (_stream, data) => {
			history.push(data);
		},
		emit: async () => undefined,
		reportStreamFailure: async () => undefined,
		progress: async () => undefined,
	});
	assert.equal(history.length, 2);
	assert.deepEqual(history.map((record) => record.watched_date_label), ["Today", "Yesterday"]);
	assert.notEqual(history[0]?.id, history[1]?.id);
});

test("unresolved localized history dates keep section rows distinct and finish the proven walk", async () => {
	const page = new FixturePage();
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
		if (fn.name === "readVideos" || (typeof arg === "object" && arg !== null && "offset" in arg)) {
			const request = arg as { offset: number; limit: number };
			return {
				offset: request.offset,
				totalRows: 2,
				rows: [
					{ ...VIDEO, watched_date_label: "Heute" },
					{ ...VIDEO, watched_date_label: "Gestern" },
				].slice(request.offset, request.offset + request.limit),
			};
		}
		if (fn.name === "readListEnd" || (typeof arg === "object" && arg !== null && "kind" in arg))
			return {
				dataReadable: true,
				dataItemCount: 2,
				dataHasContinuation: false,
				domHasContinuation: false,
				declaredTotal: 2,
				domItemCount: 2,
				domHasEndMarker: true,
				verifiedEmpty: false,
				pageBlocked: false,
				latestHistoryResponse: null,
			};
		return undefined;
	};
	const history: Record<string, unknown>[] = [];
	const messages: Record<string, unknown>[] = [];
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	try {
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
			emitRecord: async (_stream, data) => { history.push(data); },
			emit: async (message) => { messages.push(message as Record<string, unknown>); },
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.equal(history.length, 2);
	assert.notEqual(history[0]?.id, history[1]?.id);
	assert.deepEqual(history.map((record) => record.watched_date), [null, null]);
	const cursor = messages.find((message) => message.type === "STATE")?.cursor as Record<string, unknown>;
	assert.equal(cursor?.complete, true);
	assert.equal(cursor?.phase, "head_reconciliation");
	const coverage = diagnostics.find((line) => line.startsWith("[youtube-diagnostic] coverage "));
	assert.ok(coverage);
	assert.equal(
		JSON.parse(coverage.slice("[youtube-diagnostic] coverage ".length))
			.unresolved_date_count,
		2,
	);
});

test("unresolved relative history labels keep the same record identity across days", async () => {
	const collectId = async (browserDate: [number, number, number]) => {
		const page = new FixturePage();
		page.evaluate = async (fn: Function, arg?: unknown) => {
			if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
			if (fn.name === "readBrowserDate") return browserDate;
			if (
				fn.name === "readVideos" ||
				(typeof arg === "object" && arg !== null && "offset" in arg)
			) {
				const request = arg as { offset: number; limit: number };
				return {
					offset: request.offset,
					totalRows: 1,
					rows: [{ ...VIDEO, watched_date_label: "Heute" }].slice(
						request.offset,
						request.offset + request.limit,
					),
				};
			}
			if (
				fn.name === "readListEnd" ||
				(typeof arg === "object" && arg !== null && "kind" in arg)
			)
				return {
					dataReadable: true,
					dataItemCount: 1,
					dataHasContinuation: false,
					domHasContinuation: false,
					declaredTotal: 1,
					domItemCount: 1,
					domHasEndMarker: true,
					verifiedEmpty: false,
					pageBlocked: false,
					latestHistoryResponse: null,
				};
			return undefined;
		};
		const history: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([[
				"watch_history",
				{ name: "watch_history" },
			]]) as never,
			emitRecord: async (_stream, data) => {
				history.push(data);
			},
			emit: async () => undefined,
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		return history[0]?.id;
	};

	const firstVisit = await collectId([2026, 8, 23]);
	const laterVisit = await collectId([2026, 8, 24]);
	assert.ok(firstVisit);
	assert.ok(laterVisit);
	assert.equal(firstVisit, laterVisit);
});

test("resolved history dates keep the same record identity across runs", async () => {
	const collectRecord = async (browserDate: [number, number, number]) => {
		const page = new FixturePage();
		page.evaluate = async (fn: Function, arg?: unknown) => {
			if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
			if (fn.name === "readBrowserDate") return browserDate;
			if (
				fn.name === "readVideos" ||
				(typeof arg === "object" && arg !== null && "offset" in arg)
			) {
				const request = arg as { offset: number; limit: number };
				return {
					offset: request.offset,
					totalRows: 1,
					rows: [{ ...VIDEO, watched_date_label: "Sep 21, 2026" }].slice(
						request.offset,
						request.offset + request.limit,
					),
				};
			}
			if (
				fn.name === "readListEnd" ||
				(typeof arg === "object" && arg !== null && "kind" in arg)
			)
				return {
					dataReadable: true,
					dataItemCount: 1,
					dataHasContinuation: false,
					domHasContinuation: false,
					declaredTotal: 1,
					domItemCount: 1,
					domHasEndMarker: true,
					verifiedEmpty: false,
					pageBlocked: false,
					latestHistoryResponse: null,
				};
			return undefined;
		};
		const history: Record<string, unknown>[] = [];
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([[
				"watch_history",
				{ name: "watch_history" },
			]]) as never,
			emitRecord: async (_stream, data) => {
				history.push(data);
			},
			emit: async () => undefined,
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		return history[0];
	};

	const firstRun = await collectRecord([2026, 8, 23]);
	const secondRun = await collectRecord([2026, 8, 24]);
	assert.ok(firstRun);
	assert.ok(secondRun);
	assert.equal(firstRun.watched_date, "2026-09-21");
	assert.equal(secondRun.watched_date, "2026-09-21");
	assert.equal(firstRun.id, secondRun.id);
});

test("video primary keys survive playlist index changes", async () => {
	const collectKeys = async (
		index: number,
		videoId: string | null = VIDEO.video_id,
	) => {
		const page = new FixturePage();
		page.evaluate = async (fn: Function) =>
			fn.name === "readVideos"
				? [
						{
							...VIDEO,
							video_id: videoId,
							video_url: `${VIDEO.video_url}&list=PL1&index=${index}`,
						},
					]
				: fn.name === "readPlaylistLinks"
					? [{ id: "PL1", url: "https://www.youtube.com/playlist?list=PL1" }]
					: fn.name === "readPlaylistHeader"
						? {
								title: "My list",
								owner: null,
								owner_url: null,
								visibility: null,
								video_count_text: null,
								view_count_text: null,
							}
						: undefined;
		const keys = new Map<string, string>();
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map(
				["playlist_items", "likes", "watch_later"].map((name) => [
					name,
					{ name },
				]),
			) as never,
			emitRecord: async (stream, data) => {
				keys.set(stream, String(data.id));
			},
			emit: async () => undefined,
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		return keys;
	};
	assert.deepEqual(await collectKeys(1), await collectKeys(9));
	assert.deepEqual(await collectKeys(1, null), await collectKeys(9, null));
});

test("unreadable list DOM emits a skip instead of a successful zero-row snapshot", async () => {
	const page = new FixturePage();
	page.waitForFunction = async () => {
		throw new Error("read deadline");
	};
	const skipped: Record<string, unknown>[] = [];
	const records: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map(
			["subscriptions"].map((name) => [name, { name }]),
		) as never,
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		emit: async (message) => {
			skipped.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(skipped),
		progress: async () => undefined,
	});
	assert.deepEqual(
		skipped.map((message) => [message.type, message.stream, message.reason]),
		[["SKIP_RESULT", "subscriptions", "stream_collection_failed"]],
	);
	assert.equal(records.length, 0);
});

test("an empty grid without rendered built-in playlist links is not empty evidence", () => {
	withBrowserGlobals(
		`<script>var ytInitialData = {"contents":{"twoColumnBrowseResultsRenderer":{"tabs":[{"tabRenderer":{"content":{"richGridRenderer":{"contents":[]}}}}]}}};</script>`,
		() => {
			assert.equal(
				readPageReadiness({
					content: "yt-lockup-view-model",
					empty: "ytd-message-renderer",
				}),
				false,
			);
		},
	);
});

test("an unbound empty message in page data is not target-list evidence", () => {
	withBrowserGlobals(
		`<script>var ytInitialData = {"contents":{"messageRenderer":{"text":{"runs":[{"text":"No videos yet"}]}}}};</script>`,
		() => {
			assert.equal(
				readPageReadiness({
					content: "yt-lockup-view-model",
					empty: "ytd-message-renderer",
				}),
				false,
			);
		},
	);
});

test("page readiness rejects sign-in and error message renderers as empty evidence", () => {
	for (const text of [
		"Sign in to confirm you're not a bot",
		"Something went wrong. Try again later.",
	]) {
		withBrowserGlobals(
			`<script>var ytInitialData = {"contents":{"messageRenderer":{"text":{"runs":[{"text":${JSON.stringify(text)}}]}}}};</script>`,
			() => {
				assert.equal(
					readPageReadiness({
						content: "yt-lockup-view-model",
						empty: "ytd-message-renderer",
					}),
					false,
					text,
				);
			},
		);
	}
});

test("empty YouTube page data completes requested empty browser lists", async () => {
	const records = new Map<string, Record<string, unknown>[]>();
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: new FixturePage([
			"json-empty",
			"json-empty",
			"json-empty",
			"json-empty",
		]) as never,
		requested: new Map(
			[
				"playlists",
				"playlist_items",
				"likes",
				"watch_later",
				"watch_history",
			].map((name) => [name, { name }]),
		) as never,
		emitRecord: async (stream, data) => {
			records.set(stream, [...(records.get(stream) ?? []), data]);
		},
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(messages),
		progress: async () => undefined,
	});

	for (const stream of [
		"playlists",
		"playlist_items",
		"likes",
		"watch_later",
		"watch_history",
	])
		assert.equal(records.get(stream)?.length ?? 0, 0, stream);
	assert.deepEqual(
		messages.map((message) => [
			message.type,
			message.stream,
			(message.cursor as Record<string, unknown> | undefined)?.evidence,
		]),
		[
			["STATE", "playlists", "youtube_page_data_empty"],
			["STATE", "playlist_items", "youtube_page_data_empty"],
			["DETAIL_COVERAGE", "playlist_items", undefined],
			["STATE", "likes", "youtube_page_data_empty"],
			["DETAIL_COVERAGE", "likes", undefined],
			["STATE", "watch_later", "youtube_page_data_empty"],
			["STATE", "watch_history", "youtube_page_data_empty"],
		],
	);
});

test("a proven-empty likes list reports that it read the whole list", async () => {
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: new FixturePage(["json-empty"]) as never,
		requested: new Map([["likes", { name: "likes" }]]) as never,
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(messages),
		progress: async () => undefined,
	});
	assert.deepEqual(
		messages.filter((message) => message.type === "DETAIL_COVERAGE"),
		[
			{
				type: "DETAIL_COVERAGE",
				reference_only: true,
				whole_stream: true,
				stream: "likes",
				state_stream: "likes",
				required_keys: [],
				hydrated_keys: [],
				considered: 0,
				covered: 0,
			},
		],
	);
});

test("unreadable YouTube empty-target pages do not emit served STATE", async () => {
	const page = new FixturePage();
	page.waitForFunction = async () => {
		throw new Error("read deadline");
	};
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map(
			["likes", "watch_later", "watch_history"].map((name) => [name, { name }]),
		) as never,
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(messages),
		progress: async () => undefined,
	});

	assert.deepEqual(
		messages.map((message) => [message.type, message.stream, message.reason]),
		[
			["SKIP_RESULT", "likes", "stream_collection_failed"],
			["SKIP_RESULT", "watch_later", "stream_collection_failed"],
			["SKIP_RESULT", "watch_history", "stream_collection_failed"],
		],
	);
	assert.equal(
		messages.some((message) => message.type === "STATE"),
		false,
	);
});

test("content pages that parse zero videos are not verified empty", async () => {
	const page = new FixturePage(["content"]);
	page.evaluate = async (fn: Function) =>
		fn.name === "readVideos" ? [] : undefined;
	const records = new Map<string, Record<string, unknown>[]>();
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map(["likes"].map((name) => [name, { name }])) as never,
		emitRecord: async (stream, data) => {
			records.set(stream, [...(records.get(stream) ?? []), data]);
		},
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(messages),
		progress: async () => undefined,
	});

	assert.deepEqual(
		messages.map((message) => [message.type, message.stream, message.reason]),
		[["SKIP_RESULT", "likes", "stream_collection_failed"]],
	);
	assert.equal(records.get("likes")?.length ?? 0, 0);
	assert.equal(
		messages.some((message) => message.type === "STATE"),
		false,
	);
});

test("DOM sign-in and error renderers are not empty evidence", () => {
	for (const text of [
		"Sign in to view your videos",
		"Something went wrong. Try again.",
		"Loading",
	]) {
		withBrowserGlobals(
			`<ytd-message-renderer>${text}</ytd-message-renderer>`,
			() => {
				assert.equal(
					readPageReadiness({
						content: "yt-lockup-view-model",
						empty: "ytd-message-renderer",
					}),
					false,
					text,
				);
			},
		);
	}
});

test("unreadable enumeration calls reportStreamFailure with retryable true", async () => {
	const failures: unknown[] = [];
	const messages: unknown[] = [];
	await collectYoutubeBrowser({
		page: new FixturePage(["unreadable"]) as never,
		requested: new Map([["likes", { name: "likes" }]]) as never,
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message);
		},
		reportStreamFailure: async (stream, _message, options) => {
			failures.push([stream, options]);
		},
		progress: async () => undefined,
	});
	assert.deepEqual(failures, [["likes", { retryable: true }]]);
	assert.deepEqual(messages, []);
});

test("parse mismatch fails instead of completing a zero-row list", async () => {
	const page = new FixturePage(["content"]);
	page.evaluate = async () => [];
	const failures: unknown[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map([["likes", { name: "likes" }]]) as never,
		emitRecord: async () => undefined,
		emit: async () => undefined,
		reportStreamFailure: async (stream, _message, options) => {
			failures.push([stream, options]);
		},
		progress: async () => undefined,
	});
	assert.deepEqual(failures, [["likes", { retryable: true }]]);
});

test("each requested enumeration reports timeout and parse mismatch as retryable failure", async () => {
	await Promise.all(
		[
			"subscriptions",
			"playlists",
			"playlist_items",
			"likes",
			"watch_later",
			"watch_history",
		].map(async (stream) => {
			await Promise.all(
				(["unreadable", "content"] as const).map(async (state) => {
					const page = new FixturePage([state]);
					page.evaluate = async () => [];
					const failures: unknown[] = [];
					const messages: unknown[] = [];
					await collectYoutubeBrowser({
						page: page as never,
						requested: new Map([[stream, { name: stream }]]) as never,
						emitRecord: async () => undefined,
						emit: async (message) => {
							messages.push(message);
						},
						reportStreamFailure: async (name, _message, options) => {
							failures.push([name, options]);
						},
						progress: async () => undefined,
					});
					assert.deepEqual(
						failures,
						[[stream, { retryable: true }]],
						`${stream}: ${state}`,
					);
					assert.deepEqual(messages, []);
				}),
			);
		}),
	);
});

test("subscription source empty evidence completes with STATE", async () => {
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: new FixturePage(["empty"]) as never,
		requested: new Map([["subscriptions", { name: "subscriptions" }]]) as never,
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		progress: async () => undefined,
	});
	assert.equal(messages[0]?.type, "STATE");
	assert.equal(messages[0]?.stream, "subscriptions");
});

test("nonempty enumerations without source-end evidence fail with stream_collection_failed", async () => {
	await Promise.all(
		[
			"subscriptions",
			"playlists",
			"playlist_items",
			"likes",
			"watch_later",
			"watch_history",
		].map(async (stream) => {
			const messages: Record<string, unknown>[] = [];
			const records: Record<string, unknown>[] = [];
			await collectYoutubeBrowser({
				page: new FixturePage() as never,
				requested: new Map([[stream, { name: stream }]]) as never,
				emitRecord: async (_stream, data) => {
					records.push(data);
				},
				emit: async (message) => {
					messages.push(message as Record<string, unknown>);
				},
				reportStreamFailure: failureReporter(messages),
				progress: async () => undefined,
			});
			assert.ok(
				messages.some(
					(message) =>
						message.stream === stream &&
						message.reason === "stream_collection_failed",
				),
				stream,
			);
			assert.ok(
				messages.every(
					(message) =>
						(stream === "watch_history" || message.type !== "STATE") &&
						message.reason !== "bounded_browser_snapshot",
				),
				stream,
			);
			// Records already read are still emitted.
			assert.ok(records.length > 0, stream);
		}),
	);
});

test("empty source list with continuation does not prove completion", () => {
	withBrowserGlobals(
		'<script>var ytInitialData = {"contents":{"playlistVideoListRenderer":{"contents":[],"continuations":[{"nextContinuationData":{"continuation":"next"}}]}}};</script>',
		() => {
			assert.equal(
				readPageReadiness({
					content: "ytd-playlist-video-renderer",
					empty: "ytd-message-renderer",
				}),
				false,
			);
		},
	);
});

test("browser navigation failures report each requested enumeration as retryable", async () => {
	await Promise.all(
		[
			"subscriptions",
			"playlists",
			"playlist_items",
			"likes",
			"watch_later",
			"watch_history",
		].map(async (stream) => {
			const page = new FixturePage();
			page.goto = async () => {
				throw new Error("navigation failed");
			};
			const failures: unknown[] = [];
			await collectYoutubeBrowser({
				page: page as never,
				requested: new Map([[stream, { name: stream }]]) as never,
				emitRecord: async () => undefined,
				emit: async () => undefined,
				reportStreamFailure: async (name, _message, options) => {
					failures.push([name, options]);
				},
				progress: async () => undefined,
			});
			assert.deepEqual(failures, [[stream, { retryable: true }]], stream);
		}),
	);
});

test("LL empty-state JSON text may contain braces and escaped quotes", () => {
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
														messageRenderer: {
															text: { simpleText: 'No videos } yet "saved"' },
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
	withBrowserGlobals(
		`<script>var ytInitialData = ${JSON.stringify(data)};</script>`,
		() => {
			assert.equal(
				readPageReadiness({
					content: "ytd-playlist-video-renderer",
					empty: "ytd-message-renderer",
				}),
				"empty",
			);
		},
		"https://www.youtube.com/playlist?list=LL",
	);
});

test("a stream failure is reported once across several playlists", async () => {
	const page = new FixturePage();
	const evaluate = page.evaluate.bind(page);
	page.evaluate = async (fn: Function) => {
		if (fn.name === "readPlaylistLinks")
			return [1, 2, 3].map((n) => ({
				id: `PL${n}`,
				url: `https://www.youtube.com/playlist?list=PL${n}`,
			}));
		if (fn.name === "readVideos" && page.url.includes("list=PL2")) return [];
		return evaluate(fn);
	};
	const failures: unknown[] = [];
	const messages: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map(
			["playlists", "playlist_items"].map((name) => [name, { name }]),
		) as never,
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: async (stream, _message, options) => {
			failures.push([stream, options]);
		},
		progress: async () => undefined,
	});
	// The index shows no end (both streams), and playlist PL2 read nothing.
	assert.deepEqual(failures, [
		["playlists", { retryable: true }],
		["playlist_items", { retryable: true }],
	]);
	assert.deepEqual(messages, []);
});

test("playlist items reach the 51st enumerated playlist", async () => {
	const playlists = Array.from({ length: 51 }, (_, index) => ({
		id: `PL${index + 1}`,
		url: `https://www.youtube.com/playlist?list=PL${index + 1}`,
	}));
	const page = new FixturePage();
	const evaluate = page.evaluate.bind(page);
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (fn.name === "readPlaylistLinks") return playlists;
		if (
			fn.name === "readListEnd" &&
			typeof arg === "object" && arg !== null && "kind" in arg
		) {
			const kind = (arg as { kind: string }).kind;
			const total = kind === "playlist-index" ? 51 : 1;
			return {
				dataReadable: true,
				dataItemCount: total,
				dataHasContinuation: false,
				domHasContinuation: false,
				declaredTotal: total,
				domItemCount: total,
				domHasEndMarker: true,
				verifiedEmpty: false,
				pageBlocked: false,
			};
		}
		return evaluate(fn, arg);
	};
	const items: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map([["playlist_items", { name: "playlist_items" }]]) as never,
		emitRecord: async (_stream, data) => {
			items.push(data);
		},
		emit: async () => undefined,
		reportStreamFailure: async () => undefined,
		progress: async () => undefined,
	});
	assert.equal(items.at(-1)?.playlist_id, "PL51");
});

// ── Source-end evidence and list scoping, run against parsed pages ──────────

const pageData = (data: unknown) =>
	`<script>var ytInitialData = ${JSON.stringify(data)};</script>`;

/** A browse page whose list region is the selected tab's content. */
const tabbedData = (content: unknown, extra: Record<string, unknown> = {}) => ({
	contents: {
		twoColumnBrowseResultsRenderer: {
			tabs: [{ tabRenderer: { selected: true, content } }],
			...extra,
		},
	},
});

const playlistRow = `<ytd-playlist-video-renderer><a href="/watch?v=abc123XYZ0&list=LL"></a><h3>Real video title</h3></ytd-playlist-video-renderer>`;
const historyRow = `<ytd-item-section-renderer><yt-lockup-view-model><a href="/watch?v=aaaaaaaaaaa"></a><h3>Seen</h3></yt-lockup-view-model></ytd-item-section-renderer>`;
const channelRow = `<ytd-channel-renderer><a id="main-link" href="/@creator"></a><ytd-channel-name><yt-formatted-string id="text">Creator</yt-formatted-string></ytd-channel-name></ytd-channel-renderer>`;
const END_OF_LIST = `<div id="contents"><div id="message">No more videos</div></div>`;
const END_OF_PLAYLIST_INDEX = `<div id="contents"><div id="message">No more items</div></div>`;
/** The page-local session probe needs the account avatar. */
const SIGNED_IN = `<button id="avatar-btn"></button>`;
const headerTotal = (text: string) =>
	`<div class="yt-content-metadata-view-model__metadata-text">${text}</div>`;
const playlistPageData = (itemCount: number, continuation = false) =>
	pageData(
		tabbedData({
			playlistVideoListRenderer: {
				contents: [
					...Array.from({ length: itemCount }, () => ({
						playlistVideoRenderer: { videoId: "abc123XYZ0" },
					})),
					...(continuation
						? [{ continuationItemRenderer: { token: "next" } }]
						: []),
				],
			},
		}),
	);

const historyBootstrap = (videoIds: string[], continuation?: string) =>
	pageData(
		tabbedData({
			sectionListRenderer: {
				contents: [
					{
						itemSectionRenderer: {
							contents: [
								...videoIds.map((videoId) => ({
									lockupViewModel: { contentId: videoId },
								})),
								...(continuation
									? [
											{
												continuationItemRenderer: {
													continuationEndpoint: {
														continuationCommand: { token: continuation },
													},
												},
											},
										]
									: []),
							],
						},
					},
				],
			},
		}),
	);

const resolvedHistoryHeader =
	'<ytd-item-section-header-renderer><div id="header"><div id="title">Today</div></div></ytd-item-section-header-renderer>';

const historyCards = (videoIds: string[]) =>
	`<ytd-item-section-renderer>${resolvedHistoryHeader}${videoIds
		.map(
			(videoId) =>
				`<yt-lockup-view-model><a href="/watch?v=${videoId}"></a><h3>Seen</h3></yt-lockup-view-model>`,
		)
		.join("")}</ytd-item-section-renderer>`;

type HistoryResponseAfterReadListEnd = {
	readNumber: number;
	requested: string;
	next: string | null;
	initialRequest?: boolean;
	duringJson?: {
		requested: string;
		next: string | null;
		initialRequest?: boolean;
		jsonDelayMs?: number;
	};
	jsonDelayMs?: number;
};

/** Runs the connector's real page functions against parsed HTML, one page per URL. */
class DocumentPage {
	url = "";
	private readonly responseListeners = new Set<(response: never) => void>();
	private readonly pageFor: (url: string) => string;
	private readonly forcedReadiness: "content" | "empty" | undefined;
	private readonly historyResponsesOnScroll: Array<{
		requested: string;
		next: string | null;
	}>;
	private readonly historyResponsesOnGoto: Array<{
		requested: string;
		next: string | null;
	}>;
	private readonly historyResponseOnReadListEnd:
		| { readNumber: number; requested: string; next: string | null }
		| undefined;
	private readonly historyResponsesAfterReadListEnd: HistoryResponseAfterReadListEnd[];
	private readListEndCount = 0;
	private pendingHistoryScroll = false;
	constructor(
		pageFor: (url: string) => string,
		forcedReadiness?: "content" | "empty",
		options: {
			historyResponsesOnScroll?: Array<{
				requested: string;
				next: string | null;
			}>;
			historyResponsesOnGoto?: Array<{
				requested: string;
				next: string | null;
			}>;
			historyResponseOnReadListEnd?: {
				readNumber: number;
				requested: string;
				next: string | null;
			};
		historyResponsesAfterReadListEnd?: HistoryResponseAfterReadListEnd[];
		} = {},
	) {
		this.pageFor = pageFor;
		this.forcedReadiness = forcedReadiness;
		this.historyResponsesOnScroll = options.historyResponsesOnScroll ?? [];
		this.historyResponsesOnGoto = options.historyResponsesOnGoto ?? [];
		this.historyResponseOnReadListEnd = options.historyResponseOnReadListEnd;
		this.historyResponsesAfterReadListEnd =
			options.historyResponsesAfterReadListEnd ?? [];
	}
	on(_event: "response", listener: (response: never) => void): this {
		this.responseListeners.add(listener);
		return this;
	}
	off(_event: "response", listener: (response: never) => void): this {
		this.responseListeners.delete(listener);
		return this;
	}
	readonly visits: string[] = [];
	async goto(url: string) {
		this.url = url;
		this.visits.push(url);
		for (const response of this.historyResponsesOnGoto.splice(0))
			this.emitHistoryResponse(response.requested, response.next);
	}
	private emitHistoryResponse(
		requested: string,
		next: string | null,
		options: {
			jsonDelayMs?: number;
			initialRequest?: boolean;
			duringJson?: {
				requested: string;
				next: string | null;
				initialRequest?: boolean;
				jsonDelayMs?: number;
			};
		} = {},
	): void {
		const continuationItems = next
			? [
					{
						continuationItemRenderer: {
							continuationEndpoint: { continuationCommand: { token: next } },
						},
					},
				]
			: [];
		const response = {
			url: () => "https://www.youtube.com/youtubei/v1/browse",
			request: () => ({
				postDataJSON: () => options.initialRequest
					? { browseId: "FEhistory" }
					: { continuation: requested },
			}),
			status: () => 200,
			json: async () => {
				if (options.jsonDelayMs)
					await new Promise((resolve) =>
						setTimeout(resolve, options.jsonDelayMs),
					);
				if (options.duringJson) {
					await new Promise((resolve) =>
						setTimeout(resolve, options.duringJson?.jsonDelayMs ?? 0),
					);
					this.emitHistoryResponse(
						options.duringJson.requested,
						options.duringJson.next,
						{
							...(options.duringJson.initialRequest !== undefined
								? { initialRequest: options.duringJson.initialRequest }
								: {}),
							...(options.duringJson.jsonDelayMs !== undefined
								? { jsonDelayMs: options.duringJson.jsonDelayMs }
								: {}),
						},
					);
				}
				return {
					onResponseReceivedActions: [
						{ appendContinuationItemsAction: { continuationItems } },
					],
				};
			},
		};
		for (const listener of this.responseListeners) listener(response as never);
	}
	locator(selector: string) {
		return {
			first: () => ({ click: async () => undefined }),
			count: async () =>
				this.inPage(() => document.querySelectorAll(selector).length),
		};
	}
	async waitForTimeout() {
		if (!this.pendingHistoryScroll) return;
		this.pendingHistoryScroll = false;
		const response = this.historyResponsesOnScroll.shift();
		if (response) this.emitHistoryResponse(response.requested, response.next);
	}
	private inPage<T>(run: () => T): T {
		const { document, window } = parseHTML(this.pageFor(this.url));
		for (const owner of [window, document])
			Object.defineProperty(owner, "location", {
				configurable: true,
				value: new URL(this.url || "https://www.youtube.com/"),
			});
		(window as unknown as { scrollBy: () => void }).scrollBy = () => undefined;
		const globals = globalThis as Record<string, unknown>;
		const previous = { document: globals.document, window: globals.window };
		globals.document = document;
		globals.window = window;
		try {
			return run();
		} finally {
			globals.document = previous.document;
			globals.window = previous.window;
		}
	}
	async waitForFunction(fn: Function, arg: unknown) {
		const value = this.forcedReadiness ?? this.inPage(() => fn(arg));
		if (!value) throw new Error("page read timed out");
		return { jsonValue: async () => value, dispose: async () => undefined };
	}
	async evaluate(fn: Function, arg?: unknown) {
		if (fn.name === "readListEnd") {
			this.readListEndCount += 1;
			if (
				this.readListEndCount ===
				this.historyResponseOnReadListEnd?.readNumber
			) {
				this.emitHistoryResponse(
					this.historyResponseOnReadListEnd.requested,
					this.historyResponseOnReadListEnd.next,
				);
			}
		}
		const value = this.inPage(() => {
			if (fn.name === "hasYoutubeSessionOnCurrentPage")
				return Boolean(document.querySelector("button#avatar-btn"));
			return fn(arg);
		});
		if (
			fn.name === "readListEnd" &&
			this.historyResponsesAfterReadListEnd.some(
				(response) => response.readNumber === this.readListEndCount,
			)
		) {
			for (const response of this.historyResponsesAfterReadListEnd)
				if (response.readNumber === this.readListEndCount)
					this.emitHistoryResponse(response.requested, response.next, {
						...(response.initialRequest !== undefined
							? { initialRequest: response.initialRequest }
							: {}),
						...(response.jsonDelayMs !== undefined
							? { jsonDelayMs: response.jsonDelayMs }
							: {}),
						...(response.duringJson
							? { duringJson: response.duringJson }
							: {}),
					});
		}
		if (
			fn.toString().includes("scrollable=Array.from(document.querySelectorAll")
		)
			this.pendingHistoryScroll = true;
		return value;
	}
}

/** The pages that show which channel is signed in; null shows none. */
function ownChannelPage(url: string, channel: string | null): string | null {
	const pathname = url && new URL(url).pathname;
	if (pathname === "/")
		return `${SIGNED_IN}${channel ? `<ytd-active-account-header-renderer><span id="channel-handle">@${channel}</span></ytd-active-account-header-renderer>` : ""}`;
	return channel && pathname === `/@${channel}`
		? `<link rel="canonical" href="https://www.youtube.com/channel/${channel}"><h1 id="title">Owner</h1>`
		: null;
}

async function collectFromDocuments(
	pageFor: (url: string) => string,
	streams: string[],
	forcedReadiness?: "content" | "empty",
	state: Record<string, unknown> = {},
	pageOptions: ConstructorParameters<typeof DocumentPage>[2] = {},
	channel: string | null = "UCowner",
) {
	const records = new Map<string, Record<string, unknown>[]>();
	const messages: Record<string, unknown>[] = [];
	const diagnostics: string[] = [];
	const page = new DocumentPage(
		(url) => {
			const own = ownChannelPage(url, channel);
			if (own !== null) return own;
			const html = pageFor(url);
			return url.includes("/feed/history") && !html.includes("avatar-btn")
				? `${SIGNED_IN}${html}`
				: html;
		},
		forcedReadiness,
		pageOptions,
	);
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	try {
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map(streams.map((name) => [name, { name }])) as never,
			state,
			emitRecord: async (stream, data) => {
				records.set(stream, [...(records.get(stream) ?? []), data]);
			},
			emit: async (message) => {
				messages.push(message as Record<string, unknown>);
			},
			reportStreamFailure: failureReporter(messages),
			progress: async () => undefined,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	const outcome = (stream: string) =>
		messages
			.filter((message) => message.stream === stream)
			.map((message) => message.reason ?? message.type);
	return { records, messages, outcome, diagnostics, visits: page.visits };
}

test("finding 1: a matching source total without a terminal marker still fails", async () => {
	const { records, outcome } = await collectFromDocuments(
		() => `${playlistRow}${headerTotal("1 video")}${playlistPageData(1, true)}`,
		["likes", "watch_later"],
	);
	assert.equal(records.get("likes")?.length, 1);
	assert.equal(records.get("watch_later")?.length, 1);
	assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
	assert.deepEqual(outcome("watch_later"), ["stream_collection_failed"]);
});

test("finding 1: source entries left unread do not prove completion without a next-page token", async () => {
	const pages = (url: string) =>
		url.includes("feed/history")
			? `${historyRow}${pageData(tabbedData({ sectionListRenderer: { contents: [{ lockupViewModel: { contentId: "aaaaaaaaaaa" } }, { lockupViewModel: { contentId: "bbbbbbbbbbb" } }] } }))}`
			: url.includes("feed/channels")
				? `${channelRow}${pageData(tabbedData({ sectionListRenderer: { contents: [{ channelRenderer: { channelId: "UC1" } }, { channelRenderer: { channelId: "UC2" } }] } }))}`
				: "";
	const { records, outcome } = await collectFromDocuments(pages, [
		"watch_history",
		"subscriptions",
	]);
	assert.equal(records.get("watch_history")?.length, 1);
	assert.equal(records.get("subscriptions")?.length, 1);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
	assert.deepEqual(outcome("subscriptions"), ["stream_collection_failed"]);
});

test("a playlist index and each playlist with explicit end markers complete", async () => {
	const pages = (url: string) =>
		url.includes("feed/playlists")
			? `${SIGNED_IN}<a href="/playlist?list=PL1">My list</a>${pageData(tabbedData({ gridRenderer: { items: [{ gridPlaylistRenderer: { playlistId: "PL1" } }] } }))}${END_OF_PLAYLIST_INDEX}`
			: `${SIGNED_IN}<h1><yt-formatted-string>My list</yt-formatted-string></h1>${playlistRow}${headerTotal("1 video")}${playlistPageData(1)}${END_OF_LIST}`;
	const { records, outcome } = await collectFromDocuments(pages, [
		"playlists",
		"playlist_items",
	]);
	assert.equal(records.get("playlists")?.length, 1);
	assert.equal(records.get("playlist_items")?.length, 1);
	assert.deepEqual(outcome("playlists"), ["STATE"]);
	assert.deepEqual(outcome("playlist_items"), ["STATE"]);
});

test("playlist item collection continues when playlist header details are unreadable", async () => {
	const { records, outcome } = await collectFromDocuments(
		(url) =>
			url.includes("feed/playlists")
				? `${SIGNED_IN}<a href="/playlist?list=PL1">My list</a>${pageData(tabbedData({ gridRenderer: { items: [{ gridPlaylistRenderer: { playlistId: "PL1" } }] } }))}${END_OF_PLAYLIST_INDEX}`
				: `${SIGNED_IN}${playlistRow}${headerTotal("1 video")}${playlistPageData(1)}${END_OF_LIST}`,
		["playlists", "playlist_items"],
	);
	assert.equal(records.get("playlists")?.length, undefined);
	assert.equal(records.get("playlist_items")?.length, 1);
	assert.deepEqual(outcome("playlists"), ["stream_collection_failed"]);
	assert.deepEqual(outcome("playlist_items"), ["STATE"]);
});

test("finding 1: a list with a next page still pending fails with stream_collection_failed", async () => {
	const pages = (url: string) =>
		url.includes("feed/history")
			? `${historyRow}<ytd-continuation-item-renderer></ytd-continuation-item-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: [{ lockupViewModel: { contentId: "aaaaaaaaaaa" } }, { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "next" } } } }] } }))}`
			: `${playlistRow}${headerTotal("5 videos")}<ytd-continuation-item-renderer></ytd-continuation-item-renderer>${playlistPageData(1, true)}`;
	const { records, outcome } = await collectFromDocuments(pages, [
		"watch_history",
		"likes",
	]);
	assert.equal(records.get("likes")?.length, 1);
	assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
});

test("history streams all loaded rows and uses latest target response for end evidence", async () => {
	const sourceItems = Array.from({ length: 60 }, () => ({
		lockupViewModel: {},
	}));
	const rows = Array.from(
		{ length: 60 },
		(_, n) =>
			`<yt-lockup-view-model><a href="/watch?v=vid${String(n).padStart(8, "0")}"></a><h3>V${n}</h3></yt-lockup-view-model>`,
	).join("");
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
				`<ytd-item-section-renderer>${resolvedHistoryHeader}${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: sourceItems } }))}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 60);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		true,
	);
});

test("latest history response can prove end despite stale bootstrap row counts", async () => {
	const cases = [false, true];
	for (const withEndMarker of cases) {
		const sourceItems = [
			...Array.from({ length: 30 }, () => ({ lockupViewModel: {} })),
			{
				continuationItemRenderer: {
					continuationEndpoint: {
						continuationCommand: { token: "bootstrap-C" },
					},
				},
			},
		];
		const rows = Array.from(
			{ length: 60 },
			(_, n) =>
				`<yt-lockup-view-model><a href="/watch?v=vid${String(n).padStart(8, "0")}"></a><h3>V${n}</h3></yt-lockup-view-model>`,
		).join("");
		const { records, messages, outcome } = await collectFromDocuments(
			() =>
				`<ytd-item-section-renderer>${resolvedHistoryHeader}${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: sourceItems } }))}${withEndMarker ? END_OF_LIST : ""}`,
			["watch_history"],
			undefined,
			{},
			{
				historyResponsesOnScroll: [{ requested: "bootstrap-C", next: null }],
			},
		);
		assert.equal(records.get("watch_history")?.length, 60);
		assert.deepEqual(outcome("watch_history"), ["STATE"]);
		assert.equal(
			(
				messages.find((message) => message.type === "STATE")?.cursor as Record<
					string,
					unknown
				>
			)?.complete,
			true,
		);
	}
});

test("HTML history bootstrap with one complete page proves end without a browse fetch", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { records, messages, outcome } = await collectFromDocuments(
		() => `${historyCards(videoIds)}${historyBootstrap(videoIds)}`,
		["watch_history"],
		undefined,
		{},
		{},
	);
	assert.equal(records.get("watch_history")?.length, videoIds.length);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		true,
	);
});

test("HTML history bootstrap accounts for legacy videoRenderer rows", async () => {
	const videoId = "legacyvid01";
	const html = `<ytd-item-section-renderer>${resolvedHistoryHeader}<ytd-video-renderer><a href="/watch?v=${videoId}"></a><h3>Legacy row</h3></ytd-video-renderer></ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ videoRenderer: { videoId } }] } }] } }))}`;
	const { records, messages, outcome } = await collectFromDocuments(
		() => html,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 1);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		true,
	);
});

test("HTML history continuation chain is correlated and terminal response beats stale bootstrap token", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
			`${historyCards(videoIds)}${historyBootstrap(videoIds, "bootstrap-C")}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesOnScroll: [{ requested: "bootstrap-C", next: null }],
		},
	);
	assert.equal(records.get("watch_history")?.length, videoIds.length);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		true,
	);
});

test("history responses received during navigation are replayed after HTML tokens seed", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
			`${historyCards(videoIds)}${historyBootstrap(videoIds, "bootstrap-C")}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesOnGoto: [
				{ requested: "bootstrap-C", next: "continuation-D" },
			],
			historyResponsesOnScroll: [
				{ requested: "continuation-D", next: null },
			],
		},
	);
	assert.equal(records.get("watch_history")?.length, videoIds.length);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		true,
	);
});

test("history completion is revoked when the final refresh receives a continuation cycle", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { messages, outcome } = await collectFromDocuments(
		() =>
			`${historyCards(videoIds)}${historyBootstrap(videoIds, "bootstrap-C")}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesOnScroll: [
				{ requested: "bootstrap-C", next: null },
			],
			historyResponseOnReadListEnd: {
				readNumber: 3,
				requested: "bootstrap-C",
				next: "continuation-D",
			},
		},
	);
	assert.deepEqual(outcome("watch_history"), ["stream_collection_failed", "STATE"]);
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" &&
				(message.cursor as Record<string, unknown>)?.complete === true,
		),
		false,
	);
});

test("final history refresh rechecks a response that arrives while its flush is pending", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { messages, outcome } = await collectFromDocuments(
		() => `${historyCards(videoIds)}${historyBootstrap(videoIds)}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesAfterReadListEnd: [
				{
					readNumber: 3,
					requested: "initial-history-request",
					next: null,
					initialRequest: true,
					duringJson: {
						requested: "invalidating-history-request",
						next: "continuation-D",
						initialRequest: true,
						jsonDelayMs: 30,
					},
				},
			],
		},
	);
	assert.deepEqual(outcome("watch_history"), ["stream_collection_failed", "STATE"]);
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" &&
				(message.cursor as Record<string, unknown>)?.complete === true,
		),
		false,
	);
});

test("a response arriving during the final page evaluation invalidates that end snapshot", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { messages, outcome, diagnostics } = await collectFromDocuments(
		() => `${historyCards(videoIds)}${historyBootstrap(videoIds)}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesAfterReadListEnd: [
				{
					// Calls 1–2 are bootstrap reads, call 3 is the main-loop end
					// check, and call 4 is the final refresh. DocumentPage emits
					// after readListEnd returns but before evaluate resolves.
					readNumber: 4,
					requested: "initial-history-request",
					next: "continuation-D",
					initialRequest: true,
				},
			],
		},
	);
	assert.deepEqual(
		outcome("watch_history"),
		["stream_collection_failed", "STATE"],
	);
	const coverageLine = diagnostics.find(
		(line) =>
			line.startsWith("[youtube-diagnostic] coverage ") &&
			line.includes('"stream":"watch_history"'),
	);
	assert.ok(coverageLine);
	const coverage = JSON.parse(
		coverageLine.slice("[youtube-diagnostic] coverage ".length),
	) as Record<string, unknown>;
	assert.equal(coverage.stop_reason, "final-proof-invalidated");
	assert.equal(coverage.incomplete, true);
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" &&
				message.stream === "watch_history" &&
				(message.cursor as Record<string, unknown>)?.complete === true,
		),
		false,
	);
});

test("history end remains unproven when responses invalidate all final refresh retries", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { messages, outcome, diagnostics } = await collectFromDocuments(
		() => `${historyCards(videoIds)}${historyBootstrap(videoIds)}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesAfterReadListEnd: [4, 5, 6].map((readNumber) => ({
				readNumber,
				requested: `history-request-${readNumber}`,
				next: `continuation-${readNumber}`,
				initialRequest: true,
			})),
		},
	);
	assert.deepEqual(outcome("watch_history"), ["stream_collection_failed"]);
	const coverageLine = diagnostics.find(
		(line) =>
			line.startsWith("[youtube-diagnostic] coverage ") &&
			line.includes('"stream":"watch_history"'),
	);
	assert.ok(coverageLine);
	const coverage = JSON.parse(
		coverageLine.slice("[youtube-diagnostic] coverage ".length),
	) as Record<string, unknown>;
	assert.equal(coverage.stop_reason, "history-evidence-changed-during-final-refresh");
	assert.equal(coverage.incomplete, true);
	assert.equal(
		messages.some(
			(message) => message.type === "STATE" && message.stream === "watch_history",
		),
		false,
	);
});

test("second unchanged scroll rechecks newly arrived terminal continuation evidence", async () => {
	const videoIds = ["aaaaaaaaaaa"];
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
			`${historyCards(videoIds)}${historyBootstrap(videoIds, "bootstrap-C")}`,
		["watch_history"],
		undefined,
		{},
		{
			historyResponsesOnScroll: [
				{ requested: "bootstrap-C", next: "continuation-D" },
				{ requested: "continuation-D", next: null },
			],
		},
	);
	assert.equal(records.get("watch_history")?.length, videoIds.length);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
	assert.equal(
		(
			messages.find((message) => message.type === "STATE")?.cursor as Record<
				string,
				unknown
			>
		)?.complete,
		true,
	);
});

test("playlist total mismatch cannot be excused by unrelated DOM text", async () => {
	const phrase = "100 unavailable videos are hidden";
	for (const placement of [
		"none",
		"notice",
		"title",
		"description",
		"sidebar",
	]) {
		const rows = Array.from(
			{ length: 4 },
			(_, n) =>
				`<ytd-playlist-video-renderer><a href="/watch?v=vid${String(n).padStart(8, "0")}&list=PL1"></a><h3>V${n}</h3></ytd-playlist-video-renderer>`,
		).join("");
		const rowsWithPhrase =
			placement === "title"
				? rows.replace("<h3>V0</h3>", `<h3>${phrase}</h3>`)
				: placement === "description"
					? rows.replace(
							"<h3>V0</h3>",
							`<h3>V0</h3><div id="description">${phrase}</div>`,
						)
					: rows;
		const data = pageData(
			tabbedData({
				playlistVideoListRenderer: {
					contents: Array.from({ length: 4 }, (_, n) => ({
						playlistVideoRenderer: {
							videoId: `vid${String(n).padStart(8, "0")}`,
						},
					})),
				},
			}),
		);
		const { records, outcome } = await collectFromDocuments(
			() =>
				`${rowsWithPhrase}${headerTotal("5 videos")}${data}${placement === "notice" ? `<div>Unavailable videos are hidden</div>` : placement === "sidebar" ? `<ytd-guide-renderer><span>${phrase}</span></ytd-guide-renderer>` : ""}${END_OF_LIST}`,
			["likes"],
		);
		assert.equal(records.get("likes")?.length, 4);
		assert.deepEqual(outcome("likes"), ["stream_collection_failed"], placement);
	}
});

test("exactly 50 data-backed history rows can end without an end marker", async () => {
	const ids = Array.from(
		{ length: 50 },
		(_, n) => `vid${String(n).padStart(8, "0")}`,
	);
	const rows = ids
		.map(
			(id, n) =>
				`<yt-lockup-view-model><a href="/watch?v=${id}"></a><h3>V${n}</h3></yt-lockup-view-model>`,
		)
		.join("");
	const { records, outcome } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: ids.map((contentId) => ({ lockupViewModel: { contentId } })) } }))}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 50);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
});

test("delayed DOM rows beyond readable data do not prove completion", async () => {
	const rows = Array.from(
		{ length: 2 },
		(_, n) =>
			`<ytd-playlist-video-renderer><a href="/watch?v=vid${String(n).padStart(8, "0")}&list=PL1"></a><h3>V${n}</h3></ytd-playlist-video-renderer>`,
	).join("");
	const { records, outcome } = await collectFromDocuments(
		() => `${rows}${playlistPageData(1)}`,
		["likes"],
	);
	assert.equal(records.get("likes")?.length, 2);
	assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
});

test("verified empty list evidence is vetoed by current DOM rows or continuation", async () => {
	for (const currentDom of [
		`<ytd-channel-renderer><a id="main-link" href="/@creator"></a><ytd-channel-name><yt-formatted-string id="text">Creator</yt-formatted-string></ytd-channel-name></ytd-channel-renderer>`,
		`<ytd-expanded-shelf-contents-renderer><ytd-continuation-item-renderer></ytd-continuation-item-renderer></ytd-expanded-shelf-contents-renderer>`,
	]) {
		withBrowserGlobals(
			`${currentDom}${pageData(tabbedData({ sectionListRenderer: { contents: [{ messageRenderer: { text: { simpleText: "No subscriptions" } } }, { richGridRenderer: { contents: [] } }] } }))}`,
			() =>
				assert.equal(enumerationEnded(readListEnd("subscriptions"), 0), false),
			"https://www.youtube.com/feed/channels",
		);
		const { outcome } = await collectFromDocuments(
			() =>
				`${currentDom}${pageData(tabbedData({ sectionListRenderer: { contents: [{ messageRenderer: { text: { simpleText: "No subscriptions" } } }, { richGridRenderer: { contents: [] } }] } }))}`,
			["subscriptions"],
			"empty",
		);
		assert.deepEqual(outcome("subscriptions"), ["stream_collection_failed"]);
	}
});

test("verified empty video evidence is vetoed by current DOM rows or continuation", async () => {
	for (const currentDom of [
		playlistRow,
		`<ytd-playlist-video-list-renderer><ytd-continuation-item-renderer></ytd-continuation-item-renderer></ytd-playlist-video-list-renderer>`,
	]) {
		withBrowserGlobals(
			`${currentDom}${pageData(
				tabbedData({
					messageRenderer: { text: { simpleText: "No videos" } },
					playlistVideoListRenderer: { contents: [] },
				}),
			)}`,
			() => assert.equal(readListEnd("playlist").verifiedEmpty, false),
		);
		const { outcome } = await collectFromDocuments(
			() =>
				`${currentDom}${pageData(
					tabbedData({
						messageRenderer: { text: { simpleText: "No videos" } },
						playlistVideoListRenderer: { contents: [] },
					}),
				)}`,
			["likes"],
			"empty",
		);
		// No end, so no report that the whole list was read.
		assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
	}
});

const SIDEBAR_EMPTY = { richGridRenderer: { contents: [] } };
const TARGET_NON_EMPTY = {
	playlistVideoListRenderer: {
		contents: [{ playlistVideoRenderer: { videoId: "abc123XYZ0" } }],
	},
};

test("finding 2: an unrelated empty list cannot prove a non-empty target list empty", () => {
	const ready = (html: string) => {
		let state: unknown;
		withBrowserGlobals(html, () => {
			state = readPageReadiness({
				content: "ytd-playlist-video-renderer",
				empty: "ytd-message-renderer",
			});
		});
		return state;
	};
	// An empty list beside the target list in the same tab.
	assert.equal(
		ready(
			pageData(
				tabbedData({
					sectionListRenderer: { contents: [TARGET_NON_EMPTY, SIDEBAR_EMPTY] },
				}),
			),
		),
		false,
		"sibling in the tab",
	);
	// An empty list outside the selected tab: sidebar and a hidden tab.
	assert.equal(
		ready(
			pageData(
				tabbedData(TARGET_NON_EMPTY, { secondaryContents: SIDEBAR_EMPTY }),
			),
		),
		false,
		"sidebar",
	);
	assert.equal(
		ready(
			pageData({
				contents: {
					twoColumnBrowseResultsRenderer: {
						tabs: [
							{ tabRenderer: { selected: true, content: TARGET_NON_EMPTY } },
							{ tabRenderer: { content: SIDEBAR_EMPTY } },
						],
					},
				},
			}),
		),
		false,
		"other tab",
	);
	// An empty section is not a target-bound completion marker for arbitrary lists.
	assert.equal(
		ready(
			pageData(
				tabbedData(SIDEBAR_EMPTY, { secondaryContents: TARGET_NON_EMPTY }),
			),
		),
		false,
		"empty payload without a target end marker",
	);
});

test("finding 2: a non-empty target playlist that has not rendered fails instead of completing empty", async () => {
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
			pageData(
				tabbedData({
					sectionListRenderer: { contents: [TARGET_NON_EMPTY, SIDEBAR_EMPTY] },
				}),
			),
		["likes"],
	);
	assert.equal(records.get("likes")?.length ?? 0, 0);
	assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
	assert.equal(
		messages.some((message) => message.type === "STATE"),
		false,
	);
});

const PLAYLIST_INDEX = {
	content: 'a[href*="playlist?list="]',
	empty: "ytd-message-renderer",
	playlistIndex: true,
};
const BUILT_IN_LINKS = `<a href="/playlist?list=LL">Liked videos</a><a href="/playlist?list=WL">Watch later</a>`;
const NO_PLAYLISTS = `<ytd-message-renderer>No playlists yet</ytd-message-renderer>`;

test("finding 3: the playlist index counts only the playlists the connector enumerates", () => {
	const ready = (html: string) => {
		let state: unknown;
		withBrowserGlobals(html, () => {
			state = readPageReadiness(PLAYLIST_INDEX);
		});
		return state;
	};
	assert.notEqual(ready(`${BUILT_IN_LINKS}${NO_PLAYLISTS}`), "empty");
	assert.equal(ready(BUILT_IN_LINKS), false);
	assert.equal(
		ready(`${BUILT_IN_LINKS}<a href="/playlist?list=PL1">Mine</a>`),
		"content",
	);
	// An empty-message section beside built-ins is not the playlist grid's end proof.
	assert.equal(
		ready(
			`${BUILT_IN_LINKS}${pageData(
				tabbedData({
					sectionListRenderer: {
						contents: [
							{ lockupViewModel: { contentId: "LL" } },
							{ gridPlaylistRenderer: { playlistId: "WL" } },
							{
								messageRenderer: {
									text: { runs: [{ text: "No playlists yet" }] },
								},
							},
						],
					},
				}),
			)}`,
		),
		false,
	);
});

test("finding 3: readiness and readPlaylistLinks agree on which links are playlists", async () => {
	const { readPlaylistLinks } = await import("./browser-dom.ts");
	const cases = [
		{ html: BUILT_IN_LINKS, ready: false, playlists: 0 },
		{
			html: `${BUILT_IN_LINKS}<a href="/playlist?list=PL1">Mine</a>`,
			ready: true,
			playlists: 1,
		},
		{
			html: `<a href="https://evil.example/playlist?list=PL9">Elsewhere</a>`,
			ready: false,
			playlists: 0,
		},
		{
			html: `<a href="/playlist?list=PL1">A</a><a href="/playlist?list=PL1&amp;x=1">Again</a>`,
			ready: true,
			playlists: 1,
		},
		{
			html: `<yt-lockup-view-model>${BUILT_IN_LINKS}</yt-lockup-view-model>`,
			ready: true,
			playlists: 0,
		},
	];
	for (const { html, ready, playlists } of cases) {
		withBrowserGlobals(html, () => {
			const readiness = readPageReadiness(PLAYLIST_INDEX);
			assert.equal(readiness === "content", ready, html);
			assert.equal(readPlaylistLinks().length, playlists, html);
		});
	}
});

test("built-in lists plus page-data empty evidence complete both playlist streams", async () => {
	const builtIns = (id: "LL" | "WL") => ({
		content: {
			lockupViewModel: {
				contentId: id,
				contentType: "LOCKUP_CONTENT_TYPE_PLAYLIST",
				rendererContext: {
					commandContext: {
						onTap: { innertubeCommand: { watchEndpoint: { playlistId: id } } },
					},
				},
			},
		},
	});
	const { records, messages, outcome } = await collectFromDocuments(
		() =>
			`<button id="avatar-btn"></button><div id="contents"><yt-lockup-view-model><a href="/playlist?list=WL"></a><yt-collection-thumbnail-view-model></yt-collection-thumbnail-view-model></yt-lockup-view-model><yt-lockup-view-model><a href="/playlist?list=LL"></a><yt-collection-thumbnail-view-model></yt-collection-thumbnail-view-model></yt-lockup-view-model></div>${pageData(
				tabbedData({
					richGridRenderer: {
						contents: [
							{ richItemRenderer: builtIns("WL") },
							{ richItemRenderer: builtIns("LL") },
						],
					},
				}),
			)}`,
		["playlists", "playlist_items"],
	);
	assert.equal(records.size, 0);
	// Desktop requires both declared inventory authority and a matching proof
	// before an empty stream can replace stored data and serve an empty view.
	const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));
	assert.equal(manifest.streams.find((stream: { name: string }) => stream.name === "playlist_items").coverage_strategy, "full_inventory");
	assert.deepEqual(messages.find((message) => message.type === "DETAIL_COVERAGE" && message.stream === "playlist_items"), {
		type: "DETAIL_COVERAGE", reference_only: true, whole_stream: true,
		stream: "playlist_items", state_stream: "playlist_items",
		required_keys: [], hydrated_keys: [], considered: 0, covered: 0,
	});
	assert.deepEqual(outcome("playlists"), ["STATE"]);
	assert.deepEqual(outcome("playlist_items"), ["STATE", "DETAIL_COVERAGE"]);
	assert.equal(
		messages.some((message) => message.reason === "stream_collection_failed"),
		false,
	);
});

test("finding 3: an index of only built-in lists with no empty evidence fails both playlist streams", async () => {
	const { outcome } = await collectFromDocuments(
		() => BUILT_IN_LINKS,
		["playlists", "playlist_items"],
	);
	assert.deepEqual(outcome("playlists"), ["stream_collection_failed"]);
	assert.deepEqual(outcome("playlist_items"), ["stream_collection_failed"]);
});

// ── Review round 2: no completion without the source's own end ──────────────

test("round 2: a header total and source payload larger than the rows read fail the stream", async () => {
	const { records, messages, outcome } = await collectFromDocuments(
		() => `${playlistRow}${headerTotal("3 videos")}${playlistPageData(3)}`,
		["likes"],
	);
	// One valid row was read and emitted. The list is not complete.
	assert.equal(records.get("likes")?.length, 1);
	assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
	assert.equal(
		messages.some((message) => message.type === "STATE"),
		false,
	);
});

test("round 2: a header total that differs from the rows read fails even with no next page", async () => {
	const { records, outcome } = await collectFromDocuments(
		() => `${playlistRow}${headerTotal("5 videos")}${playlistPageData(1)}`,
		["watch_later"],
	);
	assert.equal(records.get("watch_later")?.length, 1);
	assert.deepEqual(outcome("watch_later"), ["stream_collection_failed"]);
});

test("round 2: source entries left unread with no header total fail the stream", async () => {
	const { records, outcome } = await collectFromDocuments(
		() =>
			`${historyRow}${pageData(tabbedData({ sectionListRenderer: { contents: [1, 2, 3].map(() => ({ lockupViewModel: { contentId: "aaaaaaaaaaa" } })) } }))}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 1);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
});

test("round 2: a next page in the source data with no rendered control is not an end", async () => {
	const { records, outcome } = await collectFromDocuments(
		() =>
			`${historyRow}${pageData(tabbedData({ sectionListRenderer: { contents: [{ lockupViewModel: { contentId: "aaaaaaaaaaa" } }, { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "next" } } } }] } }))}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 1);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
});

test("round 2: no stream is ever reported as a bounded browser snapshot", async () => {
	const { messages } = await collectFromDocuments(
		() => `${playlistRow}${playlistPageData(1, true)}`,
		["likes", "watch_later", "watch_history"],
	);
	assert.equal(
		messages.some((message) => message.reason === "bounded_browser_snapshot"),
		false,
	);
	assert.equal(
		messages.filter((message) => message.reason === "stream_collection_failed")
			.length,
		3,
	);
});

// ── Review round 3: unreadable regions and exact-limit lists ────────────────

test("round 3: a page-data region with no recognized list does not prove completion", async () => {
	const regions = [
		{ contents: {} },
		{
			contents: {
				messageRenderer: { text: { simpleText: "Something went wrong" } },
			},
		},
	];
	const runs = await Promise.all(
		regions.map((data) =>
			collectFromDocuments(() => `${playlistRow}${pageData(data)}`, ["likes"]),
		),
	);
	for (const { records, messages, outcome } of runs) {
		assert.equal(records.get("likes")?.length, 1);
		assert.deepEqual(outcome("likes"), ["stream_collection_failed"]);
		assert.equal(
			messages.some((message) => message.type === "STATE"),
			false,
		);
	}
});

test("round 3: exactly 50 complete history items with source-end evidence complete the stream", async () => {
	const ids = Array.from(
		{ length: 50 },
		(_, n) => `vid${String(n).padStart(8, "0")}`,
	);
	const rows = ids
		.map(
			(id, n) =>
				`<yt-lockup-view-model><a href="/watch?v=${id}"></a><h3>V${n}</h3></yt-lockup-view-model>`,
		)
		.join("");
	const { records, outcome } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: ids.map((contentId) => ({ lockupViewModel: { contentId } })) } }))}${END_OF_LIST}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 50);
	assert.deepEqual(outcome("watch_history"), ["STATE"]);
});

test("exactly 50 history items with a next page pending checkpoint partial progress", async () => {
	const ids = Array.from(
		{ length: 50 },
		(_, n) => `vid${String(n).padStart(8, "0")}`,
	);
	const rows = ids
		.map(
			(id, n) =>
				`<yt-lockup-view-model><a href="/watch?v=${id}"></a><h3>V${n}</h3></yt-lockup-view-model>`,
		)
		.join("");
	const { records, outcome } = await collectFromDocuments(
		() =>
			`<ytd-item-section-renderer>${rows}</ytd-item-section-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: [...ids.map((contentId) => ({ lockupViewModel: { contentId } })), { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "next" } } } }] } }))}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 50);
	assert.deepEqual(outcome("watch_history"), [
		"stream_collection_failed",
		"STATE",
	]);
});

test("playlist items prove empty only after every owned playlist and the index end", async () => {
 for (const unreadable of [false, true]) {
  const { records, messages } = await collectFromDocuments(
   (url) => url.includes("feed/playlists")
    ? `${SIGNED_IN}<a href="/playlist?list=PL1">My list</a>${pageData(tabbedData({ gridRenderer: { items: [{ gridPlaylistRenderer: { playlistId: "PL1" } }] } }))}${END_OF_PLAYLIST_INDEX}`
    : unreadable ? `${SIGNED_IN}<main>Loading</main>`
    : `${SIGNED_IN}<ytd-message-renderer>No videos</ytd-message-renderer>${pageData(tabbedData({ sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ messageRenderer: { text: { simpleText: "No videos" } } }] } }] } }))}`,
   ["playlist_items"],
  );
  assert.equal(records.size, 0);
  const proof = messages.find((message) => message.type === "DETAIL_COVERAGE");
  assert.equal(Boolean(proof), !unreadable);
  if (proof) assert.equal(proof.considered, 0);
 }
});

test("unsupported watch history range still flushes completed likes coverage", async () => {
	const page = new FixturePage([], { channel_url: null, email: null });
	const goto = page.goto.bind(page);
	page.goto = async (url: string) => {
		assert.ok(!url.includes("/feed/history"), "unsupported history must not be read");
		await goto(url);
	};
	const streams: string[] = [];
	const coverage: string[] = [];
	const messages: Record<string, unknown>[] = [];
	setConnectorDiagnosticSink((line) => coverage.push(line));
	try {
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["likes", { name: "likes" }],
				[
					"watch_history",
					{
						name: "watch_history",
						time_range: { since: "2026-01-01T00:00:00Z" },
					},
				],
			]) as never,
			emitRecord: async (stream) => { streams.push(stream); },
			emit: async (message) => { messages.push(message as Record<string, unknown>); },
			reportStreamFailure: failureReporter(messages),
			progress: async () => undefined,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.deepEqual(streams, ["likes"]);
	assert.deepEqual(
		messages.filter((message) => message.stream === "watch_history").map(({ type, reason }) => [type, reason]),
		[["SKIP_RESULT", "scope_not_supported"]],
	);
	assert.ok(
		coverage.some((line) => line.includes('"stream":"likes"') && line.includes('"emitted_count":1')),
		"completed likes coverage must be reported",
	);
});

// ── Playlist read failures name their branch ─────────────────────────────────

const playlistEnd = (overrides: Record<string, unknown> = {}) => ({
	dataReadable: true,
	dataItemCount: 1,
	dataHasContinuation: false,
	domHasContinuation: false,
	declaredTotal: null,
	domItemCount: null,
	domHasEndMarker: false,
	verifiedEmpty: false,
	pageBlocked: false,
	latestHistoryResponse: null,
	...overrides,
});

const syntheticVideo = (n: number) => ({
	...VIDEO,
	video_id: `vid${String(n).padStart(8, "0")}`,
	video_url: `https://www.youtube.com/watch?v=vid${String(n).padStart(8, "0")}`,
});

/**
 * One playlist, PL1, whose rendered rows grow by `step` per read up to
 * `total`. The page keeps a continuation until every row is rendered, then
 * shows its end marker.
 */
function growingPlaylistPage(
	total: number,
	step: number,
	options: {
		end?: (rendered: number) => Record<string, unknown>;
		waitStates?: Array<"content" | "empty" | "unreadable">;
		readVideos?: (rendered: number) => unknown;
	} = {},
): FixturePage {
	const page = new FixturePage(options.waitStates ?? []);
	const evaluate = page.evaluate.bind(page);
	let rendered = 0;
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (
			fn.name === "readListEnd" &&
			typeof arg === "object" &&
			arg !== null &&
			(arg as { kind?: string }).kind === "playlist"
		)
			return (
				options.end?.(rendered) ??
				playlistEnd({
					dataItemCount: rendered,
					domItemCount: rendered,
					domHasContinuation: rendered < total,
					domHasEndMarker: rendered >= total,
				})
			);
		if (fn.name === "readListEnd")
			return playlistEnd({
				domHasEndMarker: true,
				dataItemCount: 1,
				domItemCount: 1,
			});
		if (fn.name === "readVideos" && arg === "playlist") {
			rendered = Math.min(total, rendered + step);
			if (options.readVideos) return options.readVideos(rendered);
			return Array.from({ length: rendered }, (_, index) =>
				syntheticVideo(index),
			);
		}
		return evaluate(fn, arg);
	};
	return page;
}

async function collectPlaylistItems(page: FixturePage) {
	const records: Record<string, unknown>[] = [];
	const failures: Array<[string, string]> = [];
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	try {
		await collectYoutubeBrowser({
			page: page as never,
			requested: new Map([
				["playlist_items", { name: "playlist_items" }],
			]) as never,
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			emit: async () => undefined,
			reportStreamFailure: async (stream, message) => {
				failures.push([stream, message]);
			},
			progress: async () => undefined,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	const readFailures = diagnostics.filter((line) =>
		line.includes(" list_failed "),
	);
	return { records, failures, readFailures };
}

test("a large playlist is read until YouTube shows its end, not cut at a fixed scroll count", async () => {
	// 600 videos rendered 10 per scroll step: far more steps than any fixed budget.
	const { records, failures } = await collectPlaylistItems(
		growingPlaylistPage(600, 10),
	);
	assert.deepEqual(failures, []);
	assert.equal(records.length, 600);
});

for (const [name, page, code, end] of [
	[
		"content never appears",
		() => growingPlaylistPage(5, 5, { waitStates: ["content", "unreadable"] }),
		"page_unreadable",
		undefined,
	],
	[
		"an empty page without empty proof",
		() => growingPlaylistPage(5, 5, { waitStates: ["content", "empty"] }),
		"empty_not_proven",
		"continuation",
	],
	[
		"no rows parse",
		() => growingPlaylistPage(5, 5, { readVideos: () => [] }),
		"rows_unparsed",
		undefined,
	],
	[
		"the read throws",
		() =>
			growingPlaylistPage(5, 5, {
				readVideos: () => {
					throw new Error("evaluate timed out");
				},
			}),
		"read_threw",
		undefined,
	],
	[
		"rows stop growing while a continuation shows",
		() =>
			growingPlaylistPage(5, 5, {
				end: (rendered) =>
					playlistEnd({
						dataItemCount: 5,
						domItemCount: rendered,
						domHasContinuation: true,
					}),
			}),
		"no_growth_without_end",
		"continuation",
	],
	[
		"rows stop growing short of the declared total",
		() =>
			growingPlaylistPage(5, 5, {
				end: (rendered) =>
					playlistEnd({
						dataItemCount: 5,
						domItemCount: rendered,
						declaredTotal: 7,
						domHasEndMarker: true,
					}),
			}),
		"no_growth_without_end",
		"declared_mismatch",
	],
	// The page-load data holds only the first page; continuation rows render
	// beyond it. Whether YouTube updates that data in place is unproven.
	[
		"rendered rows exceed the page-load data",
		() =>
			growingPlaylistPage(300, 100, {
				end: (rendered) =>
					playlistEnd({
						dataItemCount: 100,
						domItemCount: rendered,
						domHasEndMarker: rendered >= 300,
					}),
			}),
		"no_growth_without_end",
		"dom_exceeds_data",
	],
	[
		"rows stop growing with no end marker",
		() =>
			growingPlaylistPage(5, 5, {
				end: (rendered) =>
					playlistEnd({
						dataReadable: false,
						dataItemCount: 0,
						domItemCount: rendered,
					}),
			}),
		"no_growth_without_end",
		"no_end_proof",
	],
] as const) {
	test(`a playlist read failure names its branch: ${name}`, async () => {
		const { failures, readFailures } = await collectPlaylistItems(page());
		assert.equal(failures.length, 1);
		const [stream, message] = failures[0] ?? ["", ""];
		assert.equal(stream, "playlist_items");
		assert.ok(message.startsWith(`playlist_items_${code}: `), message);
		assert.ok(message.includes("PL1"), message);
		assert.equal(readFailures.length, 1, readFailures.join("\n"));
		const line = readFailures[0] ?? "";
		const fields = JSON.parse(line.slice(line.indexOf("{")));
		assert.equal(fields.list, "PL1");
		assert.equal(fields.code, code);
		assert.equal(typeof fields.rows, "number");
		assert.equal(fields.end, end);
		// Bounded: fits the phone host's line budget and carries no row content.
		assert.ok(line.length <= 150, `${line.length}: ${line}`);
		assert.ok(
			!line.includes(VIDEO.video_title) && !line.includes("vid0"),
			line,
		);
	});
}

test("a playlist read failure reports a long playlist id within the line budget", async () => {
	const longId = `PL${"x".repeat(32)}`;
	const page = growingPlaylistPage(5000, 5000, {
		end: () =>
			playlistEnd({
				dataItemCount: 5000,
				domItemCount: 5000,
				declaredTotal: 5001,
				domHasEndMarker: true,
			}),
	});
	const evaluate = page.evaluate.bind(page);
	page.evaluate = async (fn: Function, arg?: unknown) =>
		fn.name === "readPlaylistLinks"
			? [{ id: longId, url: `https://www.youtube.com/playlist?list=${longId}` }]
			: evaluate(fn, arg);
	const { readFailures } = await collectPlaylistItems(page);
	const [line = ""] = readFailures;
	assert.equal(readFailures.length, 1);
	assert.ok(line.includes(longId), line);
	assert.ok(line.length <= 150, `${line.length}: ${line}`);
});

// A history page that renders `loaded` rows and adds `perScroll` on each scroll,
// up to `growUntil` (default: every row). While rows remain, its page data
// shows a continuation; once every row is rendered, it shows the end.
function growingHistoryPage(
	videos: Record<string, unknown>[],
	{ loaded, perScroll, growUntil = videos.length }: { loaded: number; perScroll: number; growUntil?: number },
): FixturePage {
	const page = historyFixturePage(videos);
	const base = page.evaluate.bind(page);
	let rendered = loaded;
	let scrollY = 0;
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (arg === "yt-lockup-view-model") {
			const before = rendered;
			rendered = Math.min(growUntil, rendered + perScroll);
			if (rendered > before) scrollY += 1000;
			return { containerFound: false, containerHeight: null, containerClientHeight: null, containerTop: null,
				documentHeight: null, windowHeight: 800, windowScrollY: scrollY };
		}
		if (typeof arg === "object" && arg !== null && "offset" in arg) {
			const request = arg as { offset: number; limit: number };
			return { offset: request.offset, totalRows: rendered,
				rows: videos.slice(0, rendered).slice(request.offset, request.offset + request.limit) };
		}
		const value = await base(fn, arg);
		if (typeof arg === "object" && arg !== null && "kind" in arg) {
			const more = rendered < videos.length;
			return { ...(value as object), dataItemCount: rendered, domItemCount: rendered,
				dataHasContinuation: more, domHasContinuation: more };
		}
		return value;
	};
	return page;
}

const historyVideos = (count: number) =>
	Array.from({ length: count }, (_, i) => ({
		...VIDEO,
		video_id: `video${i}`,
		video_url: `https://www.youtube.com/watch?v=video${i}`,
	}));

async function runHistory(page: FixturePage, state: Record<string, unknown> = {}, host: Record<string, unknown> = { collectionMode: "incremental" }) {
	const records: Record<string, unknown>[] = [];
	const messages: Record<string, unknown>[] = [];
	const failures: string[] = [];
	const progress: string[] = [];
	await collectYoutubeBrowser({
		page: page as never,
		requested: new Map([["watch_history", { name: "watch_history" }]]) as never,
		state,
		...host,
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: async (_stream, message) => {
			failures.push(message);
		},
		progress: async (line) => {
			progress.push(line);
		},
	});
	const states = messages.filter((message) => message.type === "STATE").map((message) => message.cursor as Record<string, unknown>);
	// What the sync says beside its position: how much is missing, and why.
	const notices = messages.filter((message) => message.type !== "STATE");
	return { records, states, failures, progress, notices };
}

const completeHistoryCursor = (count: number) => ({
	version: 2,
	scope: "watch_history",
	phase: "head_reconciliation",
	backfill_anchor_id: VIDEO_HISTORY_KEY(`video${count - 1}`),
	position: count - 1,
	head_anchor_ids: ["video0", "video1", "video2"].map(VIDEO_HISTORY_KEY),
	complete: true,
	stop_reason: "source-end",
	evidence: "readable-data",
});

test("after a complete run, history reads rows below the newest 150 and completes only at the end", async () => {
	const prior = completeHistoryCursor(3);
	const { records, states, failures } = await runHistory(historyFixturePage(historyVideos(200)), { watch_history: prior });
	assert.deepEqual(failures, []);
	assert.equal(records.length, 200);
	// The cursor keeps Desktop's shape, including head_anchor_ids.
	assert.deepEqual(states, [{...completeHistoryCursor(200), complete_video_ids: records.map(record=>String(record.id)).sort().join("")}]);
});

test("after a complete run, history scrolls past three rounds to the end before completing", async () => {
	const videos = historyVideos(300);
	const { records, states, failures } = await runHistory(growingHistoryPage(videos, { loaded: 50, perScroll: 50 }),
		{ watch_history: completeHistoryCursor(3) });
	assert.deepEqual(failures, []);
	assert.deepEqual(records.map((record) => record.video_id), videos.map((video) => video.video_id));
	assert.deepEqual(states, [{...completeHistoryCursor(300), complete_video_ids: records.map(record=>String(record.id)).sort().join("")}]);
});

test("after a complete run, a history scroll that stalls keeps its rows and is not complete", async () => {
	const { records, states, failures } = await runHistory(
		growingHistoryPage(historyVideos(400), { loaded: 50, perScroll: 50, growUntil: 250 }),
		{ watch_history: completeHistoryCursor(3) },
	);
	assert.equal(records.length, 250);
	assert.equal(failures.length, 1);
	const resume = {
		complete_video_ids: records.map(record=>String(record.id)).sort().join(""),
		version: 2,
		scope: "watch_history",
		phase: "backfill",
		backfill_anchor_id: VIDEO_HISTORY_KEY("video249"),
		position: 249,
		head_anchor_ids: ["video0", "video1", "video2"].map(VIDEO_HISTORY_KEY),
		complete: false,
		stop_reason: "stalled",
		evidence: "youtube_history_safe_prefix_before_gap",
	};
	assert.deepEqual(states, [resume]);
	// The next run resumes from that cursor and completes only at the end.
	const next = await runHistory(growingHistoryPage(historyVideos(400), { loaded: 50, perScroll: 50 }), { watch_history: resume });
	assert.deepEqual(next.failures, []);
	assert.equal(next.records.length, 400);
	assert.deepEqual(next.states, [{...completeHistoryCursor(400), complete_video_ids: next.records.map(record=>String(record.id)).sort().join("")}]);
});

test("after a complete run, history that runs out of time keeps its rows and is not complete", async () => {
	const videos = historyVideos(400);
	const page = growingHistoryPage(videos, { loaded: 50, perScroll: 50 });
	const realNow = performance.now.bind(performance);
	let jump = 0;
	const base = page.evaluate.bind(page);
	page.evaluate = async (fn: Function, arg?: unknown) => {
		// The clock passes the history read deadline after the fourth scroll.
		if (arg === "yt-lockup-view-model" && ++jump === 4) {
			Object.defineProperty(performance, "now", { configurable: true, value: () => realNow() + SYNC_LIMIT_MS + 60_000 });
		}
		return base(fn, arg);
	};
	try {
		const { records, states, failures } = await runHistory(page, { watch_history: completeHistoryCursor(3) });
		// Rows read before the deadline: 200 of the 250 rendered.
		assert.equal(records.length, 200);
		assert.equal(failures.length, 0);
		assert.deepEqual(states, [{
			complete_video_ids: records.map(record=>String(record.id)).sort().join(""),
			version: 2,
			scope: "watch_history",
			phase: "backfill",
			backfill_anchor_id: VIDEO_HISTORY_KEY("video199"),
			position: 199,
			head_anchor_ids: ["video0", "video1", "video2"].map(VIDEO_HISTORY_KEY),
			complete: false,
			stop_reason: "time-budget",
			evidence: "youtube_history_budget_yield",
		}]);
	} finally {
		delete (performance as unknown as { now?: unknown }).now;
	}
});

test("a place saved under an older date reading does not stop a history longer than one sync", async (t) => {
	// The version before marked its places with `true`. The heading they name has
	// a date now, so a walk that looks for them runs out of time in every sync.
	for (const mark of [undefined, true]) {
		let now = 0;
		const clock = t.mock.method(performance, "now", () => now);
		const page = growingHistoryPage(historyVideos(400), { loaded: 50, perScroll: 50 });
		const base = page.evaluate.bind(page);
		page.evaluate = async (fn: Function, arg?: unknown) => {
			if (arg === "yt-lockup-view-model") now += 50 * 60_000;
			return base(fn, arg);
		};
		const { states } = await runHistory(page, { watch_history: {
			...completeHistoryCursor(3), complete: false,
			backfill_anchor_id: "video100|unresolved:12 sept",
			...(mark ? { stable_date_keys: mark } : {}),
		} });
		assert.equal(states[0]?.backfill_anchor_id, VIDEO_HISTORY_KEY("video199"), `mark ${mark}`);
		clock.mock.restore();
	}
});

test("resuming after a deleted history anchor keeps new rows above and between existing rows", async () => {
	const original = historyVideos(350);
	const first = await runHistory(
		growingHistoryPage(original, { loaded: 50, perScroll: 50, growUntil: 200 }),
		{ watch_history: completeHistoryCursor(3) },
	);
	assert.equal(first.states.length, 1);
	const [resume] = first.states;
	assert.equal(resume?.complete, false);
	assert.equal(resume?.backfill_anchor_id, VIDEO_HISTORY_KEY("video199"));

	const added = (id: string) => ({
		...VIDEO,
		video_id: id,
		video_url: `https://www.youtube.com/watch?v=${id}`,
	});
	const updated = [
		added("new-above"),
		...original.slice(0, 90),
		added("new-between"),
		...original.slice(90, 199),
		...original.slice(200),
	];
	const stalled = await runHistory(
		growingHistoryPage(updated, { loaded: 50, perScroll: 50, growUntil: 250 }),
		{ watch_history: resume },
	);
	assert.equal(stalled.failures.length, 1);
	assert.equal(stalled.states.length, 1);
	assert.equal(stalled.states[0]?.complete, false);
	assert.equal(stalled.states[0]?.stop_reason, "stalled");
	assert.deepEqual(stalled.records.map((record) => record.video_id), updated.slice(0, 250).map((video) => video.video_id));

	const finished = await runHistory(
		growingHistoryPage(updated, { loaded: 50, perScroll: 50 }),
		{ watch_history: resume },
	);
	assert.deepEqual(finished.failures, []);
	// Exact ordered equality catches each skipped row and any duplicate after restarting at the head.
	assert.deepEqual(finished.records.map((record) => record.video_id), updated.map((video) => video.video_id));
	assert.deepEqual(finished.states, [{
		...completeHistoryCursor(updated.length),
		complete_video_ids: [...new Set([...first.records,...finished.records].map(record=>String(record.id)))].sort().join(""),
		backfill_anchor_id: VIDEO_HISTORY_KEY("video349"),
		head_anchor_ids: ["new-above", "video0", "video1"].map(VIDEO_HISTORY_KEY),
	}]);
});

test("zero readable history rows do not write STATE or report end after an earlier complete run", async () => {
	const result = await runHistory(
		growingHistoryPage(historyVideos(350), { loaded: 0, perScroll: 0 }),
		{ watch_history: completeHistoryCursor(3) },
	);
	assert.deepEqual(result.records, []);
	assert.deepEqual(result.states, []);
	assert.equal(result.failures.length, 1);
	assert.ok(result.progress.some((line) =>
		line.includes("watch history incomplete (empty-unproven; 0 rows parsed, 0 repeated rows)")));
});

/** A history that loads while one scrolls, on a clock that each scroll moves. */
function timedHistoryPage(
	t: TestContext,
	videos: Record<string, unknown>[],
	{ msPerScroll, ...growth }: { msPerScroll: number; loaded: number; perScroll: number; growUntil?: number; silentScrolls?: { after: number; count: number } },
) {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const { silentScrolls, ...options } = growth;
	const page = growingHistoryPage(videos, options);
	const base = page.evaluate.bind(page);
	const count = { scrolls: 0 };
	let asked = 0;
	let lastPosition: unknown = null;
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (arg !== "yt-lockup-view-model") return base(fn, arg);
		count.scrolls += 1;
		now += msPerScroll;
		// A slow answer: for a while a scroll brings no row and moves nothing.
		if (silentScrolls && count.scrolls > silentScrolls.after && count.scrolls <= silentScrolls.after + silentScrolls.count)
			return lastPosition;
		asked += 1;
		lastPosition = await base(fn, arg);
		assert.ok(asked < 100_000, "the history read does not end");
		return lastPosition;
	};
	return { page, count };
}

test("a history of 1,000 entries arrives in one sync, with a progress line for each 100", async (t) => {
	const videos = historyVideos(1_000);
	const { page } = timedHistoryPage(t, videos, { loaded: 1, perScroll: 1, msPerScroll: 5_000 });
	const { records, states, failures, progress } = await runHistory(page);
	assert.deepEqual(failures, []);
	assert.equal(records.length, 1_000);
	assert.equal(states[0]?.complete, true);
	assert.deepEqual(progress.slice(0, -1), Array.from({ length: 10 }, (_, i) =>
		`YouTube: ${(i + 1) * 100} watch history items read`));
	assertUserFacingProgress(progress.map((message) => ({ type: "PROGRESS", message })));
});

test("the limit saves a place, and the next sync brings new watches first and gets further", async (t) => {
	const videos = historyVideos(300);
	const first = await runHistory(timedHistoryPage(t, videos, { loaded: 1, perScroll: 1, msPerScroll: 60_000 }).page);
	assert.deepEqual(first.failures, []);
	assert.equal(first.states[0]?.complete, false);
	assert.equal(first.states[0]?.stop_reason, "time-budget");
	assert.equal(first.records.length, 180);
	assert.equal(first.states[0]?.backfill_anchor_id, VIDEO_HISTORY_KEY("video179"));
	assert.equal(first.notices.find((notice) => notice.type === "SKIP_RESULT")?.message,
		"This sync reached its time limit. Not all of your watch history was read.");
	// Two videos watched since then. This time the answers come twice as fast.
	const added = ["new-1", "new-2"].map((id) => ({ ...VIDEO, video_id: id, video_url: `https://www.youtube.com/watch?v=${id}` }));
	const second = await runHistory(
		timedHistoryPage(t, [...added, ...videos], { loaded: 1, perScroll: 1, msPerScroll: 30_000 }).page,
		{ watch_history: first.states[0] },
	);
	assert.deepEqual(second.failures, []);
	assert.deepEqual(second.records.slice(0, 2).map((record) => record.video_id), ["new-1", "new-2"]);
	assert.equal(second.records.at(-1)?.video_id, "video299");
	assert.equal(second.states[0]?.complete, true);
});

test("a limit that ends the way back keeps the old place and says so", async (t) => {
	const videos = historyVideos(300);
	const first = await runHistory(timedHistoryPage(t, videos, { loaded: 1, perScroll: 1, msPerScroll: 60_000 }).page);
	const second = await runHistory(
		timedHistoryPage(t, videos, { loaded: 1, perScroll: 1, msPerScroll: 120_000 }).page,
		{ watch_history: first.states[0] },
	);
	assert.equal(second.records.length, 90);
	assert.equal(second.states[0]?.backfill_anchor_id, first.states[0]?.backfill_anchor_id);
	assert.equal(second.states[0]?.position, first.states[0]?.position);
	assert.equal(second.states[0]?.complete, false);
	// A failed sync would lose these rows on the desktop app.
	assert.deepEqual(second.failures, []);
	assert.deepEqual(second.notices.map((notice) => notice.type), ["PROGRESS", "DETAIL_COVERAGE"]);
	assert.equal(second.notices[0]?.message,
		"This sync reached its time limit. It read your newest watch history entries, not the older ones.");
});

test("a way back that brings nothing stops long before the limit", async (t) => {
	const videos = historyVideos(400);
	const { page, count } = timedHistoryPage(t, videos, { loaded: 50, perScroll: 0, msPerScroll: 1_000 });
	const { records, failures } = await runHistory(page, { watch_history: {
		...completeHistoryCursor(200), complete: false, phase: "backfill",
	} });
	assert.equal(records.length, 50);
	assert.equal(failures.length, 1);
	// It waits for a slow answer, goes back to the top once, waits again and ends.
	assert.ok(count.scrolls >= 40 && count.scrolls <= 45, `${count.scrolls} scrolls`);
});

test("a saved entry that was deleted starts the read from the top, once", async (t) => {
	const videos = historyVideos(300);
	const { page, count } = timedHistoryPage(t, videos, { loaded: 50, perScroll: 50, msPerScroll: 60_000 });
	const { records, states, failures } = await runHistory(page, { watch_history: {
		...completeHistoryCursor(3), complete: false, backfill_anchor_id: VIDEO_HISTORY_KEY("deleted"),
	} });
	assert.deepEqual(failures, []);
	assert.deepEqual(records.map((record) => record.video_id), videos.map((video) => video.video_id));
	assert.equal(states[0]?.complete, true);
	assert.equal(count.scrolls, 5);
});

test("a history page that is slow once does not end the read", async (t) => {
	const videos = historyVideos(150);
	// 15 scrolls of about one second each pass before the next rows come.
	const { page } = timedHistoryPage(t, videos, {
		loaded: 50, perScroll: 50, msPerScroll: 1_000, silentScrolls: { after: 1, count: 15 },
	});
	const { records, states, failures } = await runHistory(page);
	assert.deepEqual(failures, []);
	assert.equal(records.length, 150);
	assert.equal(states[0]?.complete, true);
});

test("repeated watches on different days are kept and an exact repeat after 500 rows is not re-emitted", async () => {
	const repeat = { ...VIDEO, video_id: "repeat", video_url: "https://www.youtube.com/watch?v=repeat", watched_date_label: "Today" };
	const videos = [repeat, ...historyVideos(501), repeat, { ...repeat, watched_date_label: "Yesterday" }];
	const { records, states, failures } = await runHistory(historyFixturePage(videos));
	assert.deepEqual(failures, []);
	assert.deepEqual(
		records.filter((record) => record.video_id === "repeat").map((record) => record.watched_date_label),
		["Today", "Yesterday"],
	);
	assert.equal(states[0]?.complete, true);
});

test("an old bare last_seen_video_id cursor is found again and older history is read", async (t) => {
	const videos = historyVideos(406);
	const first = await runHistory(
		timedHistoryPage(t, videos, { loaded: 1, perScroll: 1, msPerScroll: 27_000 }).page,
		{ watch_history: { last_seen_video_id: "video2" } },
	);
	assert.equal(first.failures.length, 0);
	assert.equal(first.states[0]?.complete, false);
	assert.equal(first.states[0]?.backfill_anchor_id, VIDEO_HISTORY_KEY("video399"));
	const second = await runHistory(
		timedHistoryPage(t, videos, { loaded: 1, perScroll: 1, msPerScroll: 1_000 }).page,
		{ watch_history: first.states[0] },
	);
	assert.deepEqual(second.failures, []);
	assert.ok(second.records.some((record) => record.video_id === "video405"));
	assert.equal(second.states[0]?.complete, true);
	assert.equal(second.states[0]?.backfill_anchor_id, VIDEO_HISTORY_KEY("video405"));
});

// ── Dates, Shorts, long lists and removed items ─────────────────────────────

test("every YouTube page is opened in English, and its address is not stored", async () => {
	const opened: string[] = [];
	const { records } = await collectFromDocuments(
		(url) => {
			opened.push(url);
			if (url.includes("feed/playlists"))
				return `${SIGNED_IN}<a href="/playlist?list=PL1">My list</a>`;
			if (url.includes("feed/channels")) return channelRow;
			return url.includes("feed/history") ? historyRow : playlistRow;
		},
		[
			"subscriptions",
			"playlists",
			"playlist_items",
			"likes",
			"watch_later",
			"watch_history",
		],
	);
	assert.ok(opened.length > 0);
	assert.deepEqual(
		opened.filter((url) => new URL(url).searchParams.get("hl") !== "en"),
		[],
	);
	assert.equal(JSON.stringify([...records.values()]).includes("hl=en"), false);
});

test("a dated label gives one id on every collection day, in any language", () => {
	const video = { ...VIDEO, watched_date_label: "12. Dez. 2025" };
	assert.equal(
		historyIdentity(video, new Date(2025, 11, 24, 12)),
		historyIdentity(video, new Date(2025, 11, 25, 12)),
	);
	assert.notEqual(
		historyIdentity(video, new Date(2025, 11, 24, 12)),
		historyIdentity(
			{ ...VIDEO, watched_date_label: "13. Dez. 2025" },
			new Date(2025, 11, 24, 12),
		),
	);
});

test("localized relative watch dates and weekdays use the page locale", () => {
	const now = new Date(2026, 8, 23, 12);
	assert.equal(resolveWatchedDate("Heute", now, "de"), "2026-09-23");
	assert.equal(resolveWatchedDate("Gestern", now, "de"), "2026-09-22");
	assert.equal(resolveWatchedDate("Montag", now, "de"), "2026-09-21");
	assert.equal(resolveWatchedDate("miércoles", now, "es"), "2026-09-16");
	assert.equal(resolveWatchedDate("今日", now, "ja"), "2026-09-23");
	assert.equal(resolveWatchedDate("Yesterday", now, "de"), null);
	assert.equal(resolveWatchedDate("unknown", now, "not_a_locale"), null);
	assert.equal(
		historyIdentity({ ...VIDEO, watched_date_label: "Heute", watched_date_locale: "de" }, now),
		historyIdentity({ ...VIDEO, watched_date_label: "Gestern", watched_date_locale: "de" }, new Date(2026, 8, 24, 12)),
	);
});

test("September in Spanish is read in both of its short forms", () => {
	const now = new Date(2026, 9, 1, 12);
	for (const locale of ["es", "es-ES", "es-419", "es-MX", "es-US"])
		for (const label of ["12 sep", "12 sept", "12 sept.", "12 de sep.", "12 sept 2026", "12 de septiembre"])
			assert.equal(resolveWatchedDate(label, now, locale), "2026-09-12", `${locale}: ${label}`);
});

test("a history first read in another language is stored once more, then each entry keeps its id", async () => {
	const rows = (address: string, day: number) =>
		new URL(address).searchParams.get("hl") === "en"
			? [
					{ ...VIDEO, watched_date_label: day === 23 ? "Today" : "Sep 23" },
					{ ...VIDEO, watched_date_label: "Aug 12" },
				]
			: [
					{ ...VIDEO, watched_date_label: day === 23 ? "Heute" : "23. Sept." },
					{ ...VIDEO, watched_date_label: "12. Aug." },
				];
	const stored = new Map<string, unknown>();
	let state: Record<string, unknown> = {
		// As the version before saved it: the day of reading is in the position.
		watch_history: {
			version: 2,
			phase: "backfill",
			backfill_anchor_id: `${VIDEO.video_id}|unresolved:2026-09-22:12. aug.`,
			head_anchor_ids: [],
			position: 0,
			complete: false,
		},
	};
	const sync = async (day: number) => {
		const page = new FixturePage();
		let address = "";
		page.goto = async (url: string) => {
			address = url;
		};
		page.evaluate = async (fn: Function, arg?: unknown) => {
			if (fn.name === "hasYoutubeSessionOnCurrentPage") return true;
			if (fn.name === "readBrowserDate") return [2026, 8, day];
			if (typeof arg === "object" && arg !== null && "offset" in arg) {
				const { limit, offset } = arg as { offset: number; limit: number };
				const all = rows(address, day);
				return {
					offset,
					totalRows: all.length,
					rows: all.slice(offset, offset + limit),
				};
			}
			if (typeof arg === "object" && arg !== null && "kind" in arg)
				return {
					dataReadable: true,
					dataItemCount: 2,
					dataHasContinuation: false,
					domHasContinuation: false,
					declaredTotal: 2,
					domItemCount: 2,
					domHasEndMarker: true,
					verifiedEmpty: false,
					pageBlocked: false,
					latestHistoryResponse: null,
				};
			return undefined;
		};
		await collectYoutubeBrowser({
			page: page as never,
			state,
			requested: new Map([
				["watch_history", { name: "watch_history" }],
			]) as never,
			emitRecord: async (_stream, data) => {
				stored.set(String(data.id), data.watched_date);
			},
			emit: async (message) => {
				if (message.type === "STATE") state = { watch_history: message.cursor };
			},
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		return stored.size;
	};

	assert.deepEqual(
		[await sync(23), await sync(24), await sync(25)],
		[2, 2, 2],
		"a later day adds no copy",
	);
	assert.deepEqual([...stored.values()], ["2026-09-23", "2026-08-12"]);
	assert.equal(
		(state.watch_history as Record<string, unknown>).complete,
		true,
	);
});

test("day-first English dates resolve like month-first ones", () => {
	const now = new Date(2025, 11, 24, 12);
	assert.equal(resolveWatchedDate("12 Dec 2025", now), "2025-12-12");
	assert.equal(resolveWatchedDate("Dec 12, 2025", now), "2025-12-12");
	assert.equal(resolveWatchedDate("30 Dec", now), "2024-12-30");
	assert.equal(resolveWatchedDate("31 Feb 2025", now), null);
});

test("locale calendar headings preserve their day across the year and leap day", () => {
	const locales = ["de", "fr", "es", "pt-BR", "it", "nl", "fi", "hu", "pl", "tr", "ru", "uk", "ja", "ko", "zh-CN", "ar", "hi"];
	const forms: Intl.DateTimeFormatOptions[] = [
		{ day: "numeric", month: "short" }, { day: "numeric", month: "long" },
		{ day: "numeric", month: "short", year: "numeric" },
		{ day: "numeric", month: "long", year: "numeric" },
		{ day: "numeric", month: "numeric", year: "numeric" },
	];
	const local = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
	for (const locale of locales) {
		for (const now of [new Date(2026, 0, 3, 12), new Date(2024, 1, 29, 12)]) {
			const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
			const dateAt = (delta: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate()-delta, 12);
			for (const delta of [0, 1])
				assert.equal(resolveWatchedDate(relative.format(-delta, "day"), now, locale), local(dateAt(delta)), locale);
			for (const delta of [1, 2, 3])
				assert.equal(resolveWatchedDate(new Intl.DateTimeFormat(locale, { weekday: "long" }).format(dateAt(delta)), now, locale), local(dateAt(delta)), locale);
			for (const date of [dateAt(1), new Date(now.getFullYear()-1, 11, 25, 12)])
				for (const form of forms)
					assert.equal(resolveWatchedDate(new Intl.DateTimeFormat(locale, form).format(date), now, locale), local(date), `${locale} ${JSON.stringify(form)}`);
			assert.equal(resolveWatchedDate("unknown heading xyz", now, locale), null);
		}
	}
});

test("the page locale decides an otherwise ambiguous heading", () => {
	const now = new Date(2026, 8, 23, 12);
	assert.equal(resolveWatchedDate("ma", now, "hu"), "2026-09-23");
	assert.equal(resolveWatchedDate("ma", now, "nl"), "2026-09-21");
	assert.equal(resolveWatchedDate("ma", now, "fi"), "2026-09-21");
	assert.equal(resolveWatchedDate("Yesterday", now, "not_a_locale"), "2026-09-22");
});

test("a German watch keeps its identity when Heute becomes the calendar date", () => {
	const first = new Date(2026, 11, 25, 12), later = new Date(2027, 0, 2, 12);
	assert.equal(historyIdentity({ ...VIDEO, watched_date_label: "Heute", watched_date_locale: "de" }, first),
		historyIdentity({ ...VIDEO, watched_date_label: "25. Dez.", watched_date_locale: "de" }, later));
});

const shortsShelf = (count: number) => ({
	reelShelfRenderer: {
		items: Array.from({ length: count }, (_, index) => ({
			shortsLockupViewModel: { entityId: `short-${index}` },
		})),
	},
});

test("a history with a Shorts shelf reads to its end", async () => {
	const data = tabbedData({
		sectionListRenderer: {
			contents: [
				{
					itemSectionRenderer: {
						contents: [
							{ lockupViewModel: { contentId: "aaaaaaaaaaa" } },
							shortsShelf(3),
							{ lockupViewModel: { contentId: "bbbbbbbbbbb" } },
						],
					},
				},
			],
		},
	});
	const { records, messages } = await collectFromDocuments(
		() => `${historyCards(["aaaaaaaaaaa", "bbbbbbbbbbb"])}${pageData(data)}`,
		["watch_history"],
	);
	assert.equal(records.get("watch_history")?.length, 2);
	assert.deepEqual(
		messages.map((message) => message.type),
		["STATE"],
	);
});

test("Shorts on a later history page are not counted as unread rows", () => {
	const evidence = readHistoryResponseEvidence(
		{
			onResponseReceivedActions: [
				{
					appendContinuationItemsAction: {
						continuationItems: [
							{
								itemSectionRenderer: {
									contents: [
										{ lockupViewModel: { contentId: "aaaaaaaaaaa" } },
										shortsShelf(3),
									],
								},
							},
						],
					},
				},
			],
		},
		"token",
		new Set(),
	);
	assert.equal(evidence.itemCount, 1);
});

/** Subscriptions or a playlist index that shows `step` more entries per scroll. */
function growingListPage(total: number, step: number): FixturePage {
	const page = new FixturePage();
	const evaluate = page.evaluate.bind(page);
	let rendered = step;
	page.locator = ((selector: string) => ({
		first: () => ({ click: async () => undefined }),
		count: async () =>
			selector.includes("continuation") ? Number(rendered < total) : rendered,
	})) as never;
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (typeof arg === "string" && fn.toString().includes("scrollBy")) {
			rendered = Math.min(total, rendered + step);
			return undefined;
		}
		if (fn.name === "readSubscriptions")
			return Array.from({ length: rendered }, (_, index) => ({
				channel_url: `https://www.youtube.com/@channel${index}`,
				channel_id: null,
				channel_title: `Channel ${index}`,
				handle: `@channel${index}`,
				avatar_url: null,
				description: null,
				subscriber_count_text: null,
				is_verified: false,
				notifications: null,
			}));
		if (fn.name === "readPlaylistLinks")
			return Array.from({ length: rendered }, (_, index) => ({
				id: `PL${index}`,
				url: `https://www.youtube.com/playlist?list=PL${index}`,
			}));
		return evaluate(fn, arg);
	};
	return page;
}

for (const stream of ["subscriptions", "playlists"])
	test(`${stream} are read past the first pages`, async () => {
		const ids = new Set<unknown>();
		await collectYoutubeBrowser({
			page: growingListPage(300, 30) as never,
			requested: new Map([[stream, { name: stream }]]) as never,
			emitRecord: async (_stream, data) => {
				ids.add(data.id);
			},
			emit: async () => undefined,
			reportStreamFailure: async () => undefined,
			progress: async () => undefined,
		});
		assert.equal(ids.size, 300);
	});

const videoRow = (videoId: string) =>
	`<ytd-playlist-video-renderer><a href="/watch?v=${videoId}"></a><h3>${videoId}</h3></ytd-playlist-video-renderer>`;
const videoListPage = (videoIds: string[], extra: Record<string, unknown> = {}) =>
	`${videoIds.map(videoRow).join("")}${headerTotal(`${videoIds.length} videos`)}${END_OF_LIST}${pageData(
		{
			...tabbedData({
				playlistVideoListRenderer: {
					contents: videoIds.map((videoId) => ({
						playlistVideoRenderer: { videoId },
					})),
				},
			}),
			...extra,
		},
	)}`;

test("a playlist that holds a video twice reads to its end", async () => {
	const { records, outcome } = await collectFromDocuments(
		() => `${SIGNED_IN}${videoListPage(["one", "two", "one"])}`,
		["likes"],
	);
	assert.equal(records.get("likes")?.length, 2);
	assert.deepEqual(outcome("likes"), ["STATE"]);
});

const channelList = (handles: string[]) =>
	`${SIGNED_IN}${handles
		.map(
			(handle) =>
				`<ytd-channel-renderer><a id="main-link" href="/@${handle}"></a><ytd-channel-name><yt-formatted-string id="text">${handle}</yt-formatted-string></ytd-channel-name></ytd-channel-renderer>`,
		)
		.join("")}${pageData(
		tabbedData({
			sectionListRenderer: {
				contents: handles.map((handle) => ({
					channelRenderer: { channelId: handle },
				})),
			},
		}),
	)}`;

const savedCursor = (result: { messages: Record<string, unknown>[] }, stream: string) =>
	result.messages.findLast(
		(message) => message.type === "STATE" && message.stream === stream,
	)?.cursor;

/** Ids the desktop runtime deletes, by the connector's own delete rule. */
const deletedIds = (
	result: { records: Map<string, Record<string, unknown>[]> },
	stream: string,
) =>
	(result.records.get(stream) ?? [])
		.filter((data) => youtubeConnectorConfig.isTombstone(stream, data))
		.map((data) => data.id);

test("a channel the person left is deleted after a complete read", async () => {
	const first = await collectFromDocuments(
		() => channelList(["stays", "leaves"]),
		["subscriptions"],
	);
	assert.deepEqual(deletedIds(first, "subscriptions"), []);
	const state = { subscriptions: savedCursor(first, "subscriptions") };
	const second = await collectFromDocuments(
		() => channelList(["stays"]),
		["subscriptions"],
		undefined,
		state,
	);
	assert.deepEqual(deletedIds(second, "subscriptions"), [
		"https://www.youtube.com/@leaves",
	]);
	const third = await collectFromDocuments(
		() => channelList(["stays"]),
		["subscriptions"],
		undefined,
		{ subscriptions: savedCursor(second, "subscriptions") },
	);
	assert.deepEqual(deletedIds(third, "subscriptions"), []);
});

test("a channel with a new address that cannot be stored keeps its old record", async () => {
	const first = await collectFromDocuments(
		() => channelList(["stays", "old"]),
		["subscriptions"],
	);
	// The new address comes with a title longer than a record can hold.
	const moved = await collectFromDocuments(
		() => channelList(["stays", "new"]).replace(">new<", `>${"n".repeat(501)}<`),
		["subscriptions"],
		undefined,
		{ subscriptions: savedCursor(first, "subscriptions") },
	);
	assert.deepEqual(deletedIds(moved, "subscriptions"), []);
	// Once the new record is stored, the old one goes.
	const stored = await collectFromDocuments(
		() => channelList(["stays", "new"]),
		["subscriptions"],
		undefined,
		{ subscriptions: savedCursor(moved, "subscriptions") },
	);
	assert.deepEqual(deletedIds(stored, "subscriptions"), [
		"https://www.youtube.com/@old",
	]);
});

test("a like the person removed is deleted, also when it was the last one", async () => {
	const first = await collectFromDocuments(
		() => `${SIGNED_IN}${videoListPage(["one", "two"])}`,
		["likes"],
	);
	const state = { likes: savedCursor(first, "likes") };
	const second = await collectFromDocuments(
		() => `${SIGNED_IN}${videoListPage(["one"])}`,
		["likes"],
		undefined,
		state,
	);
	assert.deepEqual(deletedIds(second, "likes"), [
		await youtubeRecordId("likes|two"),
	]);
	const emptied = await collectFromDocuments(
		() =>
			`${SIGNED_IN}${pageData(tabbedData({ sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ messageRenderer: { text: { simpleText: "No videos in this playlist yet" } } }] } }] } }))}`,
		["likes"],
		undefined,
		state,
	);
	assert.equal(deletedIds(emptied, "likes").length, 2);
});

test("nothing is deleted when the list was not read to its end", async () => {
	const first = await collectFromDocuments(
		() => `${SIGNED_IN}${videoListPage(["one", "two"])}`,
		["likes"],
	);
	const second = await collectFromDocuments(
		() => `${SIGNED_IN}${videoRow("one")}${headerTotal("2 videos")}`,
		["likes"],
		undefined,
		{ likes: savedCursor(first, "likes") },
	);
	assert.deepEqual(deletedIds(second, "likes"), []);
	assert.equal(savedCursor(second, "likes"), undefined);
});

test("a video YouTube hides as unavailable stays stored and is still known", async () => {
	const first = await collectFromDocuments(
		() => `${SIGNED_IN}${videoListPage(["one", "two"])}`,
		["likes"],
	);
	const hidden = await collectFromDocuments(
		() =>
			`${SIGNED_IN}${videoListPage(["one"], {
				alerts: [
					{
						alertWithButtonRenderer: {
							type: "INFO",
							text: { simpleText: "Unavailable videos are hidden" },
						},
					},
				],
			})}`,
		["likes"],
		undefined,
		{ likes: savedCursor(first, "likes") },
	);
	assert.deepEqual(deletedIds(hidden, "likes"), []);
	assert.deepEqual(savedCursor(hidden, "likes"), savedCursor(first, "likes"));
});

test("a deleted playlist takes its items with it", async () => {
	const pages = (playlists: string[]) => (url: string) =>
		url.includes("feed/playlists")
			? `${SIGNED_IN}${playlists.map((id) => `<a href="/playlist?list=${id}">${id}</a>`).join("")}${pageData(tabbedData({ gridRenderer: { items: playlists.map((playlistId) => ({ gridPlaylistRenderer: { playlistId } })) } }))}${END_OF_PLAYLIST_INDEX}`
			: `${SIGNED_IN}<h1 id="title">List</h1>${videoListPage(["one"])}`;
	const streams = ["playlists", "playlist_items"];
	const first = await collectFromDocuments(pages(["PL1", "PL2"]), streams);
	const second = await collectFromDocuments(pages(["PL1"]), streams, undefined, {
		playlists: savedCursor(first, "playlists"),
		playlist_items: savedCursor(first, "playlist_items"),
	});
	assert.deepEqual(deletedIds(second, "playlists"), ["PL2"]);
	assert.deepEqual(deletedIds(second, "playlist_items"), [
		await youtubeRecordId("playlist_item|PL2|one"),
	]);
});

const LIST_STREAMS = [
	"subscriptions",
	"playlists",
	"playlist_items",
	"likes",
	"watch_later",
];

/** One run over every list of `channel`, whose lists hold these entries. */
const readLists = (
	channel: string | null,
	entries: string[],
	state: Record<string, unknown> = {},
	streams = LIST_STREAMS,
) =>
	collectFromDocuments(
		(url) => {
			if (url.includes("feed/channels")) return channelList(entries);
			if (url.includes("feed/playlists"))
				return `${SIGNED_IN}${entries.map((id) => `<a href="/playlist?list=PL${id}">${id}</a>`).join("")}${pageData(tabbedData({ gridRenderer: { items: entries.map((id) => ({ gridPlaylistRenderer: { playlistId: `PL${id}` } })) } }))}${END_OF_PLAYLIST_INDEX}`;
			return `${SIGNED_IN}<h1 id="title">List</h1>${videoListPage(entries)}`;
		},
		streams,
		undefined,
		state,
		{},
		channel,
	);

const savedState = (result: { messages: Record<string, unknown>[] }) =>
	Object.fromEntries(
		LIST_STREAMS.map((stream) => [stream, savedCursor(result, stream)]),
	);

test("another channel deletes nothing that was saved from the first one", async () => {
	const first = await readLists("UCfirst", ["a", "b"]);
	const second = await readLists("UCsecond", ["c", "d"], savedState(first));
	for (const stream of LIST_STREAMS)
		assert.deepEqual(deletedIds(second, stream), [], stream);
	assert.deepEqual(
		savedState(second),
		savedState(await readLists("UCsecond", ["c", "d"])),
	);

	// What the second channel's owner removes is still found.
	const third = await readLists("UCsecond", ["c"], savedState(second));
	assert.deepEqual(deletedIds(third, "playlists"), ["PLd"]);
	for (const stream of LIST_STREAMS)
		assert.notDeepEqual(deletedIds(third, stream), [], stream);

	// Nor does the first channel, on its return, delete the second one's.
	const back = await readLists("UCfirst", ["a", "b"], savedState(second));
	for (const stream of LIST_STREAMS)
		assert.deepEqual(deletedIds(back, stream), [], stream);
});

test("a run that cannot tell which channel it reads deletes nothing and keeps the position", async () => {
	const state = savedState(await readLists("UCfirst", ["a", "b"]));
	const unknown = await readLists(null, ["a"], state);
	for (const stream of LIST_STREAMS)
		assert.deepEqual(deletedIds(unknown, stream), [], stream);
	assert.deepEqual(savedState(unknown), state);
	const next = await readLists("UCfirst", ["a"], savedState(unknown));
	assert.deepEqual(deletedIds(next, "playlists"), ["PLb"]);
});

test("a saved position without its channel deletes nothing", async () => {
	const state = Object.fromEntries(
		LIST_STREAMS.map((stream) => [stream, { record_ids: ["gone"] }]),
	);
	const next = await readLists("UCfirst", ["a"], state);
	for (const stream of LIST_STREAMS)
		assert.deepEqual(deletedIds(next, stream), [], stream);
	assert.deepEqual(savedState(next), savedState(await readLists("UCfirst", ["a"])));
});

test("the signed-in channel is read once a run", async () => {
	const homeVisits = (result: { visits: string[] }) =>
		result.visits.filter((url) => new URL(url).pathname === "/").length;
	const lists = await readLists("UCfirst", ["a"]);
	assert.equal(homeVisits(lists), 1);
	// The profile has read it already.
	const both = await readLists("UCfirst", ["a"], {}, ["profile", ...LIST_STREAMS]);
	assert.equal(homeVisits(both), 1);
	assert.deepEqual(savedState(both), savedState(lists));
	const hidden = await readLists(null, ["a"]);
	assert.equal(homeVisits(hidden), 1);
});

const EMPTY_LIST = { itemSectionRenderer: { contents: [{ messageRenderer: { text: { simpleText: "No videos in this playlist yet" } } }] } };

/** One run in which likes and the only playlist are proven empty. */
const readEmptyLists = async (options: { canDeleteRecords?: boolean; alerts?: unknown[] }) => {
	const messages: Record<string, unknown>[] = [];
	const lists = {
		...tabbedData({ sectionListRenderer: { contents: [EMPTY_LIST] } }),
		...(options.alerts ? { alerts: options.alerts } : {}),
	};
	await collectYoutubeBrowser({
		page: new DocumentPage((url) =>
			url.includes("feed/playlists")
				? `${SIGNED_IN}<a href="/playlist?list=PL1">My list</a>${pageData(tabbedData({ gridRenderer: { items: [{ gridPlaylistRenderer: { playlistId: "PL1" } }] } }))}${END_OF_PLAYLIST_INDEX}`
				: `${SIGNED_IN}<ytd-message-renderer>No videos</ytd-message-renderer>${pageData(lists)}`,
		) as never,
		requested: new Map(["playlist_items", "likes"].map((name) => [name, { name }])) as never,
		...(options.canDeleteRecords === undefined ? {} : { canDeleteRecords: options.canDeleteRecords }),
		emitRecord: async () => undefined,
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(messages),
		progress: async () => undefined,
	});
	const of = (type: string) =>
		messages.filter((message) => message.type === type).map((message) => message.stream);
	return { whole: of("DETAIL_COVERAGE"), saved: of("STATE") };
};

test("an empty list replaces nothing while YouTube hides videos in it", async () => {
	const streams = ["playlist_items", "likes"];
	assert.deepEqual(await readEmptyLists({}), { whole: streams, saved: streams });
	const hidden = await readEmptyLists({
		alerts: [
			{
				alertWithButtonRenderer: {
					type: "INFO",
					text: { simpleText: "Unavailable videos are hidden" },
				},
			},
		],
	});
	assert.deepEqual(hidden, { whole: [], saved: streams });
});

test("an empty list replaces nothing on a host that cannot delete records", async () => {
	assert.deepEqual(await readEmptyLists({ canDeleteRecords: false }), {
		whole: [],
		saved: ["playlist_items", "likes"],
	});
});

test("a host that cannot delete records gets no delete and no list position", async () => {
	const messages: Record<string, unknown>[] = [];
	const records: Record<string, unknown>[] = [];
	await collectYoutubeBrowser({
		page: new DocumentPage(() => channelList(["stays"])) as never,
		requested: new Map([["subscriptions", { name: "subscriptions" }]]) as never,
		state: { subscriptions: { record_ids: ["https://www.youtube.com/@leaves"] } },
		canDeleteRecords: false,
		emitRecord: async (_stream, data) => {
			records.push(data);
		},
		emit: async (message) => {
			messages.push(message as Record<string, unknown>);
		},
		reportStreamFailure: failureReporter(messages),
		progress: async () => undefined,
	});
	assert.deepEqual(
		records.map((record) => record.id),
		["https://www.youtube.com/@stays"],
	);
	assert.deepEqual(messages, []);
});

const NEWEST_ONLY = "This sync read your newest 20,000 watch history entries. It did not read older ones.";
const newWatches = (...ids: string[]) =>
	ids.map((id) => ({ ...VIDEO, video_id: id, video_url: `https://www.youtube.com/watch?v=${id}` }));

test("one sync stops at 20,000 history entries and says that older ones are not here yet", async () => {
	const videos = historyVideos(30_000);
	// All loaded at once, and loaded by scrolling up to exactly 20,000.
	for (const page of [historyFixturePage(videos), growingHistoryPage(videos, { loaded: 500, perScroll: 500 })]) {
		const { records, states, failures, notices, progress } = await runHistory(page);
		// The closing line shows no internal word.
		assert.match(progress.at(-1) ?? "", /watch history incomplete \(20000 rows parsed, 0 repeated rows\)/);
		assert.equal(records.length, 20_000);
		assert.equal(records.at(-1)?.video_id, "video19999");
		assert.deepEqual(failures, []);
		assert.equal(states[0]?.complete, false);
		assert.equal(states[0]?.stop_reason, "entry-limit");
		assert.equal(states[0]?.backfill_anchor_id, VIDEO_HISTORY_KEY("video19999"));
		// No SKIP_RESULT, and no promise that the next sync continues.
		assert.deepEqual(notices.map((notice) => notice.type), ["PROGRESS", "DETAIL_COVERAGE"]);
		assert.equal(notices[0]?.message, NEWEST_ONLY);
		assert.deepEqual([notices[1]?.considered, notices[1]?.covered], [20_001, 20_000]);
	}
});

test("a history of exactly 20,000 entries is complete", async () => {
	const { records, states, failures, notices } = await runHistory(historyFixturePage(historyVideos(20_000)));
	assert.equal(records.length, 20_000);
	assert.equal(states[0]?.complete, true);
	assert.deepEqual([failures, notices], [[], []]);
});

test("with 30,000 entries the next syncs bring the new watches and keep the saved place", async () => {
	const videos = historyVideos(30_000);
	const first = await runHistory(historyFixturePage(videos));
	// The saved entry is now below the 20,000, so the way back does not reach it.
	const second = await runHistory(
		historyFixturePage([...newWatches("new-1", "new-2"), ...videos]),
		{ watch_history: first.states[0] },
	);
	assert.deepEqual(second.records.slice(0, 2).map((record) => record.video_id), ["new-1", "new-2"]);
	assert.equal(second.records.length, 20_000);
	assert.deepEqual(second.failures, []);
	assert.equal(second.notices[0]?.message, NEWEST_ONLY);
	assert.deepEqual(
		[second.states[0]?.backfill_anchor_id, second.states[0]?.position, second.states[0]?.complete],
		[first.states[0]?.backfill_anchor_id, 19_999, false],
	);
	const third = await runHistory(
		historyFixturePage([...newWatches("new-3", "new-1", "new-2"), ...videos]),
		{ watch_history: second.states[0] },
	);
	assert.equal(third.records[0]?.video_id, "new-3");
	assert.deepEqual(third.failures, []);
});

test("a video that goes private after a sync at the limit does not replace its stored title", async () => {
	const videos = historyVideos(30_000);
	const first = await runHistory(historyFixturePage(videos));
	const [watched] = newWatches("private-later");
	// The saved entry slides below the 20,000, so the way back does not reach it.
	const second = await runHistory(historyFixturePage([watched!, ...videos]), { watch_history: first.states[0] });
	assert.equal(second.records[0]?.video_id, "private-later");
	const gone = { ...watched, video_title: "[Private video]", channel_title: null, channel_url: null, unavailable: true };
	// A host keeps the old position when a sync saves none.
	const third = await runHistory(
		historyFixturePage([...newWatches("new-1"), gone, ...videos]),
		{ watch_history: second.states[0] ?? first.states[0] },
	);
	assert.equal(third.records[0]?.video_id, "new-1");
	assert.deepEqual(third.records.filter((record) => record.video_id === "private-later"), []);
});

/** One sync of the history as the desktop app before 0.20.0 runs and judges it. */
async function oldDesktopSync(source: Record<string, unknown>[], positions: Record<string, unknown>, fullRefresh: boolean) {
	const run = await runOnce(
		{
			host: desktop,
			manifest: (JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"]),
			streams: ["watch_history"],
			collect: (ctx) => collectYoutubeBrowser({ ...ctx, page: historyFixturePage(source) as never }),
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("youtube"),
		},
		{ gaps: new Map(), positions },
		fullRefresh,
	);
	return { run, decision: desktop.decide(run) };
}

test("the desktop app before 0.20.0 does not show a history cut at 20,000 as complete", async () => {
	const { run, decision } = await oldDesktopSync(historyVideos(30_000), {}, false);
	assert.equal(run.done.status, "succeeded");
	assert.deepEqual([decision.rows, decision.complete], [true, []]);
	// What that costs: this app saves no position beside a notice.
	assert.deepEqual(decision.positions, []);
});

test("the 20,000 stop removes nothing from an app that replaces lists, over two syncs", async () => {
	const videos = historyVideos(30_000);
	// The person already has 25,000 entries stored.
	const stored = new Set(Array.from({ length: 25_000 }, (_, i) => `stored-${i}`));
	let source = videos;
	const kept: Record<string, unknown> = {};
	for (let sync = 1; sync <= 2; sync += 1) {
		const { run, decision } = await oldDesktopSync(source, kept, true);
		assert.equal(run.done.status, "succeeded");
		assert.equal(decision.rows, true);
		assert.deepEqual([decision.complete, decision.replaced], [[], []]);
		if (decision.replaced.includes("watch_history")) stored.clear();
		for (const message of run.messages)
			if (message.type === "RECORD") stored.add(String(message.key));
		source = [...newWatches(`new-${sync}`), ...source];
	}
	// 25,000 from before, 20,000 from the first sync, one new watch in the second.
	assert.equal(stored.size, 45_001);
});

/** One answer of YouTube that the connector does not recognise, at the first scroll. */
function unrecognisedAtFirstScroll(page: FixturePage): FixturePage {
	const base = page.evaluate.bind(page);
	let sent = false;
	page.evaluate = async (fn: Function, arg?: unknown) => {
		if (arg === "yt-lockup-view-model" && !sent) {
			sent = true;
			const response = {
				url: () => "https://www.youtube.com/youtubei/v1/browse",
				request: () => ({ postDataJSON: () => ({ browseId: "FEhistory" }) }),
				status: () => 200,
				json: async () => ({ somethingNew: true }),
			};
			const { responseListeners } = page as unknown as { responseListeners: Set<(value: unknown) => void> };
			for (const listener of responseListeners) listener(response);
		}
		return base(fn, arg);
	};
	return page;
}

test("an unrecognised answer does not turn a stop at the limit into a failed sync", async (t) => {
	const { page } = timedHistoryPage(t, historyVideos(300), { loaded: 1, perScroll: 1, msPerScroll: 60_000 });
	const { records, states, failures, notices } = await runHistory(unrecognisedAtFirstScroll(page));
	assert.equal(records.length, 180);
	assert.deepEqual(failures, []);
	assert.equal(states[0]?.complete, false);
	// Nor does it promise that the next sync continues.
	assert.deepEqual(notices.map((notice) => notice.type), ["PROGRESS", "DETAIL_COVERAGE"]);
});

test("an unrecognised answer without a limit still fails the list", async () => {
	// The list stops growing far below the limit.
	const page = unrecognisedAtFirstScroll(growingHistoryPage(historyVideos(300), { loaded: 1, perScroll: 1, growUntil: 100 }));
	const { failures } = await runHistory(page);
	assert.equal(failures.length, 1);
});
