#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Discord browser connector (v0.1.0).
 *
 * Exports the signed-in owner's own Discord data from the discord.com web
 * app: their profile, the servers they are in, their linked accounts, and the
 * messages they themselves wrote in servers.
 *
 * Terms of service and legal basis. Discord's terms forbid automating a user
 * account outside its OAuth2 and bot APIs, and Discord can suspend or
 * terminate an account for it. Discord's OAuth2 scopes cannot read a user's
 * messages, so this data is not reachable through the permitted APIs. The
 * owner runs this connector on their own account, in their own signed-in
 * browser session, to obtain a copy of their own personal data: the right of
 * access and the right to data portability (GDPR Articles 15 and 20), and the
 * right to know (CCPA section 1798.110). It reads nothing that belongs to
 * another person: messages are kept only when the owner is the author. The
 * owner accepts the account risk by running it; README.md states that risk.
 * Discord's own "Request all of my Data" export is the route its terms allow.
 *
 * Collection. Every request is a same-origin GET made from inside the
 * discord.com page; nothing is fetched from the host. The connector does not
 * read the session token. It waits for the Discord client to send one of its
 * own API requests, keeps that request's headers in a closure in the page,
 * and reuses them (see page-script.ts). If the client sends no request in
 * time, the run ends; it never looks for the token elsewhere. There is no
 * credential in this code and no credential form: the owner signs in in the
 * browser, and the connector never types into the page or answers a captcha.
 *
 * Not collected: direct messages, group DMs and the friends list. The page
 * reader refuses every path but the four below, so those endpoints cannot be
 * reached through it. No WebSocket is opened, and every request the connector
 * makes is a GET. Prompting an idle client through the in-app Shop link makes
 * the Discord client save its own settings state (PATCH
 * /users/@me/settings-proto/1); that client-side write is an accepted side
 * effect (product owner, 2026-10-09).
 *
 *   GET /users/@me                        -> profile
 *   GET /users/@me/guilds                 -> servers
 *   GET /users/@me/connections            -> connections
 *   GET /guilds/{id}/messages/search      -> messages (author_id = owner)
 *
 * Budget (the constants below): one request at a time with a 3-5 s pause;
 * the owner's full message history (or from a requested since date); about
 * 1,000 messages and 25 servers per run. A queue in STATE carries the
 * remaining servers to later runs, which then stop each server at the first
 * message already collected. A walk cut short by the message or request
 * budget saves the unread ranges in STATE and the next run resumes them
 * after reading newer messages; coverage is complete only once no unread
 * range remains. Search offsets never pass Discord's ceiling: the walk
 * slices by max_id instead. Cuts resume at the end of the last handled
 * message's millisecond: that whole tied group is read again and the ids
 * already handled in it are skipped, so neither an inclusive or exclusive
 * max_id nor a tied group in any id order loses or repeats a message.
 * Each search is bounded by its since/until window. A readable page with a
 * bounded unreadable hit leaves repair debt; a whole unreadable answer or
 * refusal keeps the prior position.
 * Every server attempted in a run, finished or not, moves to the back of that
 * queue, so no server is retried before every other has been attempted.
 *
 * Tested surfaces (as of 2026-10-08): the header capture, the /shop
 * navigation that triggers it, and one 200 answer from each of the four
 * endpoints were checked by hand in a signed-in desktop session, English
 * locale. This code has not itself run against discord.com: its tests use
 * synthetic fixtures. Known untested: the signed-out redirect, 202, 429 and
 * captcha answers, search pages past the first, other locales, and the
 * mobile WebView. README.md keeps the full list.
 *
 * Reachability probe: exempt. Collection needs a signed-in browser session
 * and has no endpoint that answers without one.
 *
 * Streams: profile, servers, connections, messages.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	connectorDiagnostic,
	DIAGNOSTIC_LINE_MAX_CHARS,
	formatConnectorDiagnostic,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	BrowserCollectContext,
	EnsureSessionArgs,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openPlace } from "../../packages/polyfill-connectors/src/keep-the-place.ts";
import {
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	apiGetExpression,
	DISCORD_ORIGIN,
	nudgeExpression,
	type PageApiResult,
	PROBE_EXPRESSION,
	VIEW_EXPRESSION,
	WATCH_EXPRESSION,
} from "./page-script.ts";
import {
	buildConnectionRecords,
	buildProfileRecord,
	buildServerRecords,
	compareSnowflakes,
	hasVerificationChallenge,
	isGlobalRateLimit,
	parseSearchPage,
	retryAfterMs,
	type SearchedServer,
	type SearchHit,
	snowflake,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

export const APP_URL = `${DISCORD_ORIGIN}/channels/@me`;
export const LOGIN_URL = `${DISCORD_ORIGIN}/login`;

/** Most messages saved in one run, across all servers. */
export const MAX_MESSAGES_PER_RUN = 1000;
/** Most servers searched in one run; the rest wait in the STATE queue. */
export const MAX_SERVERS_PER_RUN = 25;
/**
 * A finished server is read again this far below its newest stored message, so
 * an edit made after collection replaces the stored text. The page that reaches
 * the stored messages is always re-read in full, since it is already here.
 */
export const REREAD_MS = 7 * 86_400_000;
/** No further page is asked for once this many stored messages were re-read. */
export const MAX_REREAD_MESSAGES = 100;
/** Hard stop on requests in one run, whatever the other limits allow. */
export const MAX_REQUESTS_PER_RUN = 100;
/** Shortest pause between two requests. */
export const REQUEST_PAUSE_MIN_MS = 3000;
/** Longest pause between two requests; each pause is random in the range. */
export const REQUEST_PAUSE_MAX_MS = 5000;
/** A 429 that asks for a longer wait than this ends the run instead. */
export const RATE_LIMIT_MAX_WAIT_MS = 10_000;
/** A search index that asks for a longer wait than this skips the server. */
export const SEARCH_INDEX_MAX_WAIT_MS = 10_000;
/** This many servers refusing the search in a row ends the run. */
export const MAX_CONSECUTIVE_SERVER_REFUSALS = 3;
/** How long to wait for the Discord client to send a request of its own. */
export const HEADER_CAPTURE_TIMEOUT_MS = 30_000;
/** How long one in-page request may take. Under the PageShim bridge timeout. */
const REQUEST_TIMEOUT_MS = 20_000;
/** Results per search page. Discord fixes it; the walk only relies on it. */
// Advance search by the raw positions explained by each response, not a fixed page size.
/** Discord refuses a search offset past this. */
const MAX_SEARCH_OFFSET = 9975;
// A resume bucket can contain only the results reachable by Discord search.
const MAX_RESUME_BUCKET_IDS = MAX_SEARCH_OFFSET + 25;
const MAX_SAVED_RESUME_GAPS = MAX_RESUME_BUCKET_IDS;
/** How long the app may take to show its signed-in or signed-out view. */
const APP_VIEW_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 500;
/** Polls before the first in-app navigation, and before the second. */
const PASSIVE_CAPTURE_POLLS = 6;
const AWAY_CAPTURE_POLLS = 24;

const PROFILE = "profile";
const SERVERS = "servers";
const CONNECTIONS = "connections";
const MESSAGES = "messages";
const STREAMS = [PROFILE, SERVERS, CONNECTIONS, MESSAGES] as const;
type Stream = (typeof STREAMS)[number];

/**
 * The part of the collect context this connector uses. Structural, so the
 * desktop runtime and the PageShim runtime both satisfy it.
 */
export interface DiscordCollectContext {
	collectionMode?: BrowserCollectContext["collectionMode"];
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	page: DiscordPage;
	replacesLists?: BrowserCollectContext["replacesLists"];
	requested: BrowserCollectContext["requested"];
	state: Record<string, unknown>;
}

type DiscordPage = Pick<Page, "evaluate" | "goto">;

export interface DiscordCollectOptions {
	/** Test seams. Production uses the constants above and the real clock. */
	delay?: (ms: number) => Promise<void>;
	maxMessages?: number;
	maxRequests?: number;
	maxServers?: number;
	now?: () => number;
	random?: () => number;
}

/**
 * A server's saved coverage, with unread ranges and bounded repair ranges.
 * `floor_ms` and `until_ms` bind the walk; `newest_id` is where a later
 * run stops. An unreadable whole answer or refusal leaves prior state intact.
 */
interface ResumeGap {
	/** Query max_id for this unread range; null means from the newest. */
	max_id: string | null;
	/** Collected id below the range; the walk stops at or below it. */
	after_id: string | null;
	/**
	 * Messages already handled in the one millisecond just below `max_id`.
	 * Discord sorts by timestamp, so messages sharing a millisecond can come
	 * back in any id order; `max_id` is the first id of the next millisecond so
	 * the whole tied group is read again, and these ids are skipped.
	 */
	handled_ids?: string[];
}
interface RepairGap extends ResumeGap {
	max_id: string;
	after_id: string;
	unreadable: number;
	/** Readable messages at the ends of the range; absent means two. */
	neighbors?: 0 | 1;
	/**
	 * The days on which the whole range was readable and still held fewer
	 * messages than noted. After `QUIET_DAYS` of them the message is taken for
	 * deleted, so one deleted message is not looked for in every later sync.
	 */
	quiet_days?: string[];
}
const QUIET_DAYS = 3;

interface ServerCursor {
	/**
	 * The walk asked for age-restricted channels too. A cursor without this
	 * proves nothing about them, so it is not trusted.
	 */
	age_restricted: true;
	/** Lower bound of the walk that proved (or is proving) this coverage. */
	floor_ms: number;
	/** Newest collected message id; a later run stops there. */
	newest_id: string | null;
	/** Upper bound of that walk; null means no upper bound. */
	until_ms: number | null;
	/** Unread ranges left by a budget-limited walk; absent when complete. */
	resume?: ResumeGap[];
	/** Bounded ranges with unreadable groups; never proof of completion. */
	repair?: RepairGap[];
	/** Part of the unfinished walk was read while Discord was still indexing. */
	indexing?: true;
}

/** The `messages` cursor. Ids, instants and offsets only. */
interface MessagesState {
	/** The account this position belongs to. Another account starts its own. */
	owner_id?: string;
	/** Server ids in the order later runs search them. */
	queue?: string[];
	/**
	 * With more servers than one run searches, a round takes several runs. It
	 * is over when every server had its turn. Absent between two rounds.
	 */
	round?: Round;
	servers?: Record<string, ServerCursor>;
}

interface Round {
	/** Servers that had their turn. */
	had: string[];
	/** Those of them that could not be searched. */
	missed: string[];
}

/** Why a run stops making requests. */
type RunStop =
	| "collection_interrupted"
	| "headers_unavailable"
	| "rate_limited"
	| "request_limit"
	| "sign_in_required"
	| "source_unreadable"
	| "verification_required";

const realDelay = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Evaluate in the page's own JavaScript world. Patchright isolates
 * evaluate() by default, and the reader has to see the same
 * XMLHttpRequest and fetch the Discord client uses. PageShim has one world
 * and ignores the extra arguments. A failed evaluation reads as null.
 */
async function evaluateInPage<T>(
	page: DiscordPage,
	expression: string,
): Promise<T | null> {
	try {
		return await (
			page as unknown as {
				evaluate(
					expression: string,
					arg: undefined,
					options: undefined,
					isolatedContext: false,
				): Promise<T | null>;
			}
		).evaluate(expression, undefined, undefined, false);
	} catch {
		return null;
	}
}

/**
 * Whether the page shows a signed-in Discord app. It only reads the page, so
 * it is safe to repeat while the owner is part way through signing in.
 */
export async function probeDiscordBrowserSession(
	page: DiscordPage,
): Promise<boolean> {
	return (await evaluateInPage<boolean>(page, PROBE_EXPRESSION)) === true;
}

type AppView = "loading" | "signed_in" | "signed_out";

/**
 * Open the app and wait until it shows its signed-in or signed-out view.
 * Signed out, discord.com sends /channels/@me to /login after it loads.
 */
export async function openDiscordApp(
	page: DiscordPage,
	delay: (ms: number) => Promise<void> = realDelay,
): Promise<AppView> {
	await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
	let view: AppView = "loading";
	for (
		let waited = 0;
		waited < APP_VIEW_TIMEOUT_MS && view === "loading";
		waited += POLL_INTERVAL_MS
	) {
		await delay(POLL_INTERVAL_MS);
		view = (await evaluateInPage<AppView>(page, VIEW_EXPRESSION)) ?? "loading";
	}
	return view;
}

/** The session check that may navigate: used where no one is signing in. */
async function hasDiscordSession(page: DiscordPage): Promise<boolean> {
	if (await probeDiscordBrowserSession(page)) return true;
	await openDiscordApp(page);
	return probeDiscordBrowserSession(page);
}

export async function ensureDiscordSession(
	args: EnsureSessionArgs,
): Promise<void> {
	const { assist, capture, completeAssistance, page, sendInteraction } = args;
	if (await hasDiscordSession(page)) {
		return;
	}
	await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
	const ready = await manualBrowserLogin({
		assist,
		capture,
		completeAssistance,
		isProbeSuccessful: (ok) => ok === true,
		message:
			"Sign in to Discord in the secure browser, then continue. Collection starts once the session is verified.",
		page,
		probe: () => hasDiscordSession(page),
		readinessProbe: probeDiscordBrowserSession,
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds: 30 * 60,
	});
	if (!ready) {
		throw new Error("discord_session_dead");
	}
}

interface CaptureStatus {
	captured?: boolean;
	transport?: string | null;
	version?: string | null;
	wrongPage?: boolean;
}

/** How the capture got the client to send the request that carried the headers. */
type HeaderCaptureMode = "nudged" | "passive";

interface HeaderCapture {
	status: CaptureStatus;
	/** "passive" when the client sent a request on its own; "nudged" after the click. */
	mode: HeaderCaptureMode;
	/** Milliseconds the capture waited before the headers appeared. */
	waitedMs: number;
}

/**
 * Wait for the Discord client to send an API request of its own, so the page
 * reader holds the client's headers. An idle client sends none, so after a
 * short wait the page makes one in-app navigation away from Friends, then one
 * back. Returns null when no request was seen in time.
 */
async function captureClientHeaders(
	page: DiscordPage,
	delay: (ms: number) => Promise<void>,
): Promise<HeaderCapture | null> {
	const polls = Math.ceil(HEADER_CAPTURE_TIMEOUT_MS / POLL_INTERVAL_MS);
	let away = false;
	let mode: HeaderCaptureMode = "passive";
	let waitedMs = 0;
	for (let poll = 0; poll < polls; poll += 1) {
		const status = await evaluateInPage<CaptureStatus>(page, WATCH_EXPRESSION);
		if (!status || status.wrongPage) return null;
		if (status.captured) {
			// Leave the app where the owner had it.
			if (away) await evaluateInPage(page, nudgeExpression("home"));
			return { status, mode, waitedMs };
		}
		if (poll === PASSIVE_CAPTURE_POLLS) {
			away = true;
			mode = "nudged";
			await evaluateInPage(page, nudgeExpression("away"));
		} else if (poll === PASSIVE_CAPTURE_POLLS + AWAY_CAPTURE_POLLS) {
			away = false;
			await evaluateInPage(page, nudgeExpression("home"));
		}
		await delay(POLL_INTERVAL_MS);
		waitedMs += POLL_INTERVAL_MS;
	}
	return null;
}

/** The numeric API version behind the page's "v9" string, or null. */
function apiVersionNumber(version: string | null | undefined): number | null {
	if (typeof version !== "string") return null;
	const digits = /^v(\d{1,2})$/.exec(version)?.[1];
	return digits === undefined ? null : Number(digits);
}

type ApiOutcome =
	| { kind: "stop"; stop: RunStop; endpointLocal?: true }
	| { kind: "response"; status: number; json: unknown; waitMs: number | null };

/**
 * The one path to the Discord API: one request at a time, a random pause
 * before each but the first, a request limit, and the rules for 401, 429,
 * captcha and server errors. A "stop" outcome ends the run.
 */
function createApi(page: DiscordPage, options: DiscordCollectOptions) {
	const delay = options.delay ?? realDelay;
	const random = options.random ?? Math.random;
	const maxRequests = options.maxRequests ?? MAX_REQUESTS_PER_RUN;
	let requests = 0;
	let rateLimits = 0;
	let extraPauseMs = 0;

	const send = async (path: string): Promise<PageApiResult | null> => {
		if (requests > 0) {
			const jitter = Math.floor(
				random() * (REQUEST_PAUSE_MAX_MS - REQUEST_PAUSE_MIN_MS + 1),
			);
			await delay(REQUEST_PAUSE_MIN_MS + jitter + extraPauseMs);
		}
		extraPauseMs = 0;
		requests += 1;
		return evaluateInPage<PageApiResult>(
			page,
			apiGetExpression(path, REQUEST_TIMEOUT_MS),
		);
	};

	const get = async (path: string): Promise<ApiOutcome> => {
		for (;;) {
			if (requests >= maxRequests) {
				return { kind: "stop", stop: "request_limit" };
			}
			const result = await send(path);
			if (result?.kind !== "response") {
				// The page reloaded, left discord.com, or the request did not finish.
				return { kind: "stop", stop: "collection_interrupted" };
			}
			const { json, status } = result;
			if (hasVerificationChallenge(json)) {
				return { kind: "stop", stop: "verification_required" };
			}
			if (status === 401) {
				return { kind: "stop", stop: "sign_in_required" };
			}
			const waitMs = retryAfterMs(json, result.retryAfterSeconds);
			if (status === 429) {
				rateLimits += 1;
				connectorDiagnostic("discord_browser", "rate_limited", {
					count: rateLimits,
					global: isGlobalRateLimit(json),
					retry_after_ms: waitMs,
				});
				if (
					rateLimits > 1 ||
					waitMs === null ||
					waitMs > RATE_LIMIT_MAX_WAIT_MS ||
					isGlobalRateLimit(json)
				) {
					return { kind: "stop", stop: "rate_limited" };
				}
				extraPauseMs = waitMs;
				continue;
			}
			if (status >= 500) {
				return {
					kind: "stop",
					stop: "collection_interrupted",
					endpointLocal: true,
				};
			}
			return { kind: "response", status, json, waitMs };
		}
	};

	return {
		get,
		/** Add to the pause before the next request. */
		waitBeforeNext: (ms: number) => {
			extraPauseMs = Math.max(extraPauseMs, ms);
		},
		requests: () => requests,
	};
}

type Api = ReturnType<typeof createApi>;

/** Preserve account-wide stops while distinguishing an unreadable endpoint. */
async function getSessionResource(
	api: Api,
	path: string,
): Promise<
	| { ok: true; json: unknown }
	| { ok: false; stop: RunStop; endpointLocal?: true }
> {
	const outcome = await api.get(path);
	if (outcome.kind === "stop")
		return {
			ok: false,
			stop: outcome.stop,
			...(outcome.endpointLocal ? { endpointLocal: true } : {}),
		};
	if (outcome.status === 403) {
		return { ok: false, stop: "verification_required" };
	}
	if (outcome.status !== 200)
		return { ok: false, stop: "source_unreadable", endpointLocal: true };
	return { ok: true, json: outcome.json };
}

type ServerOutcome =
	/** A single readable walk covered the whole requested range. */
	| { kind: "complete"; cursor: ServerCursor }
	/** The run's message limit was reached part way through. */
	| { kind: "limit"; cursor?: ServerCursor }
	/**
	 * The walk reached the end, but Discord was still indexing the server, so
	 * hits may be absent anywhere. `restart` drops the unfinished walk's cursor.
	 */
	| { kind: "indexing"; restart: boolean }
	/** This server could not be fully read now; the run goes on. */
	| {
			kind: "skipped";
			refused: boolean;
			cursor?: ServerCursor;
			/** Discord failed on a request before everything new was read. */
			cutOff?: true;
	  }
	| { kind: "pending"; cursor: ServerCursor }
	| { kind: "stop"; stop: RunStop; cursor?: ServerCursor };

interface ServerWalk {
	api: Api;
	budget: { messagesLeft: number };
	emitMessage: (record: RecordData) => Promise<void>;
	/** Re-read of a message an earlier run stored: replaced in place by its id. */
	emitStored: (record: RecordData) => Promise<void>;
	/** Messages sent before this instant are outside the window. */
	floorMs: number;
	ownerId: string;
	/** This run's time. */
	now: number;
	prior: ServerCursor | null;
	server: SearchedServer;
	untilMs: number | null;
}

/**
 * Whether a stored cursor proves the current request's range is collected: the
 * request must be equal to or narrower than the walk that wrote it.
 */
function cursorCovers(
	prior: ServerCursor | null,
	floorMs: number,
	untilMs: number | null,
): boolean {
	if (!prior || (prior.resume?.length ?? 0) > 0 || (prior.repair?.length ?? 0) > 0) return false;
	if (floorMs < prior.floor_ms) return false;
	if (prior.until_ms === null) return true;
	return untilMs !== null && untilMs <= prior.until_ms;
}

/**
 * Whether an instant lies inside the coverage a stored cursor already proved.
 */
function cursorCollected(prior: ServerCursor | null, ms: number): boolean {
	if (!prior || (prior.resume?.length ?? 0) > 0 || (prior.repair?.length ?? 0) > 0) return false;
	if (ms < prior.floor_ms) return false;
	return prior.until_ms === null || ms < prior.until_ms;
}

/** Consecutive positions collapse to `start-end`; others stay single. */
function packPositions(positions: number[]): string[] {
	const sorted = [...positions].sort((a, b) => a - b);
	const tokens: string[] = [];
	let start: number | null = null;
	let previous: number | null = null;
	for (const position of sorted) {
		if (previous !== null && position === previous + 1) {
			previous = position;
			continue;
		}
		if (start !== null && previous !== null) {
			tokens.push(start === previous ? String(start) : `${start}-${previous}`);
		}
		start = position;
		previous = position;
	}
	if (start !== null && previous !== null) {
		tokens.push(start === previous ? String(start) : `${start}-${previous}`);
	}
	return tokens;
}

/** Split packed position tokens so each chunk fits one diagnostic line. */
function chunkTokens(tokens: string[], budget: number): string[] {
	const chunks: string[] = [];
	let current: string[] = [];
	for (const token of tokens) {
		const candidate = [...current, token].join(",");
		if (current.length > 0 && candidate.length > budget) {
			chunks.push(current.join(","));
			current = [token];
		} else {
			current.push(token);
		}
	}
	if (current.length > 0) chunks.push(current.join(","));
	return chunks;
}

/**
 * Report a search page's unreadable positions, split across as many
 * diagnostic lines as the phone host's budget needs so no line is cut.
 */
function reportUnreadable(
	count: number,
	rawPositions: number[],
	offset: number,
): void {
	const absolute = rawPositions.map((at) => offset + at);
	const overhead = formatConnectorDiagnostic(
		"discord_browser",
		"search_hits_unreadable",
		{ count, offset, positions: "" },
	).length;
	const budget = Math.max(1, DIAGNOSTIC_LINE_MAX_CHARS - overhead);
	for (const positions of chunkTokens(packPositions(absolute), budget)) {
		connectorDiagnostic("discord_browser", "search_hits_unreadable", {
			count,
			offset,
			positions,
		});
	}
}

/**
 * Read the owner's messages in one server, newest first.
 *
 * A stored cursor is trusted only when a completed walk proved its bounds and
 * the current request is equal to or narrower. It is then safe to stop a
 * little below the known head, after re-reading recent messages for edits. Any
 * other cursor is ignored for stopping: the walk covers the
 * whole requested range again, skipping only instants the cursor already
 * proved.
 *
 * Whole-answer failures keep the old cursor, and so does a page without one
 * readable hit. Any other unreadable hit leaves a repair range between the
 * readable messages around it, also those of the pages before and after, while
 * the rest of the walk can checkpoint; a server with repair debt is not complete.
 */
async function searchServer(walk: ServerWalk): Promise<ServerOutcome> {
	const { api, budget, floorMs, now, ownerId, prior, server, untilMs } = walk;
	const priorNewest = prior?.newest_id ?? null;
	const covered = cursorCovers(prior, floorMs, untilMs);
	// Resume ranges are only trusted for the bounds that created them; a
	// different request walks the whole range again.
	const resume =
		prior && prior.floor_ms === floorMs && prior.until_ms === untilMs
			? (prior.resume ?? [])
			: [];
	// Read newer messages first, then each unread range left by earlier runs.
	// Each preceding head segment owns ids above its lower watermark,
	// including higher ids in the same millisecond as that watermark.
	// Partition the pending ranges so a head re-read and a gap cannot both
	// emit a newly visible tied id, even if either segment is cut again.
	const repair = prior && prior.floor_ms === floorMs && prior.until_ms === untilMs
		? (prior.repair ?? []).map((gap) => ({ ...gap })) : [];
	const repairToTry = repair[0];
	let ceiling: bigint | null = null;
	const forward = [
		{
			max_id: null,
			after_id: resume.length > 0 || repair.length > 0 || covered ? priorNewest : null,
		},
		...resume,
	].map((gap): ResumeGap => {
		const clipped = clipResumeGap(gap, ceiling);
		if (gap.after_id !== null) {
			const boundary = BigInt(gap.after_id) + 1n;
			if (ceiling === null || boundary < ceiling) ceiling = boundary;
		}
		return clipped;
	});
	// Forward work comes first. Only one old repair range is attempted per run.
	const segments = [...forward, ...(repairToTry ? [repairToTry] : [])];
	let newestEmitted: string | null = null;
	let sawUnreadable = false;
	let indexing = (resume.length > 0 || repair.length > 0) && prior?.indexing === true;
	// Set once a covered walk is below the known head: nothing new can follow.
	let belowHead = false;
	let reread = 0;

	const newestId = (): string | null => {
		if (newestEmitted === null) return priorNewest;
		if (priorNewest === null) return newestEmitted;
		return compareSnowflakes(newestEmitted, priorNewest) > 0
			? newestEmitted
			: priorNewest;
	};

	const finish = (): ServerOutcome => {
		if (indexing) return { kind: "indexing", restart: resume.length > 0 || repairToTry !== undefined || repair.length > 0 };
		if (sawUnreadable) return { kind: "skipped", refused: false };
		const cursor: ServerCursor = {
			age_restricted: true,
			newest_id: newestId(),
			floor_ms: floorMs,
			until_ms: untilMs,
			...(repair.length > 0 ? { repair } : {}),
		};
		return repair.length > 0 ? { kind: "pending", cursor } : { kind: "complete", cursor };
	};

	/** Partial cursor for a budget stop; undefined if nothing is proven yet. */
	const partial = (gaps: ResumeGap[]): ServerCursor | undefined => {
		if (sawUnreadable || (gaps.length === 0 && repair.length === 0)) return undefined;
		// A head gap with no bound and no newer message read proves nothing
		// beyond the prior cursor; keep the prior cursor in that case.
		if (
			gaps.length === 1 &&
			gaps[0]?.max_id === null &&
			newestEmitted === null &&
			resume.length === 0
		) {
			return undefined;
		}
		return {
			age_restricted: true,
			newest_id: newestId(),
			floor_ms: floorMs,
			until_ms: untilMs,
			...(gaps.length > 0 ? { resume: gaps } : {}),
			...(repair.length > 0 ? { repair } : {}),
			...(indexing ? { indexing: true } : {}),
		};
	};

	/** Notes `unreadable` hits between two ids; false when there is no place. */
	const noteRange = (
		{ max, neighbors, unreadable }: { max: bigint; neighbors: number; unreadable: number },
		after: bigint,
		below: 0 | 1,
	): boolean => {
		const max_id = snowflake(String(max));
		const after_id = snowflake(String(after));
		if (max_id === null || after_id === null || max <= after) return false;
		const existing = repair.find((gap) => gap.max_id === max_id && gap.after_id === after_id);
		if (existing) {
			existing.unreadable = Math.max(existing.unreadable, unreadable);
			return true;
		}
		if (repair.length >= MAX_SAVED_RESUME_GAPS) return false;
		repair.push({
			max_id,
			after_id,
			unreadable,
			...(neighbors + below < 2 ? { neighbors: (neighbors + below) as 0 | 1 } : {}),
		});
		return true;
	};

	for (let seg = 0; seg < segments.length; seg += 1) {
		const segment = segments[seg] as ResumeGap;
		const repairing = seg >= forward.length;
		const remaining = forward.slice(seg + 1);
		let repairUnreadable = false;
		const repairRead = new Set<string>();
		// A repair's lower bound includes the full neighboring millisecond.
		const repairFloor = repairing && segment.after_id !== null
			? Math.max(floorMs, idMs(segment.after_id) + 1) : floorMs;
		let offset = 0;
		// The overlap point: the last message this segment already handled.
		// Discord does not document whether max_id is inclusive, so the walk
		// re-reads from the anchor and skips it by id; it loses nothing either way.
		let anchor: string | null = segment.max_id;
		// The millisecond group being read and the ids already handled in it.
		// A cut saves the group's end as the bound and these ids as skips, so a
		// message tied with the last one is never left above the bound.
		let skip = new Set(segment.handled_ids ?? []);
		let groupMs: number | null =
			skip.size > 0 && anchor !== null ? bucketBelow(anchor) : null;
		let groupIds = new Set(skip);
		let progressed = false;
		const ceiling = segment.max_id === null ? null : BigInt(segment.max_id);
		const cutGap = (): ResumeGap => {
			if (groupMs === null || !progressed) return segment;
			return clipResumeGap(
				{
					max_id: String(snowflakeAt(groupMs + 1)),
					after_id: segment.after_id,
					...(groupIds.size > 0 ? { handled_ids: [...groupIds] } : {}),
				},
				ceiling,
			);
		};
		let oldestSeen: string | null = null;
		// Matches Discord counted with the last page, and the message up to
		// which all is handled when the walk has to step back.
		let total: number | null = null;
		let handled: string | null = null;
		let steppedBack = false;
		// The unreadable hits since the last readable one, `above`. The next
		// readable hit closes their range, also when it is on the next page. When
		// the walk is cut before that, its resume range covers them.
		let above: string | null = null;
		let open: { max: bigint; unreadable: number; neighbors: number } | null = null;
		let segmentDone = false;
		while (!segmentDone) {
			const query =
				`author_id=${ownerId}&sort_by=timestamp&sort_order=desc&include_nsfw=true&offset=${offset}` +
				windowBounds(anchor, repairFloor, untilMs);
			const path = `/guilds/${server.id}/messages/search?${query}`;
			const rereading = belowHead;
			let outcome = await api.get(path);
			// Everything new is already read; only the check for edits is cut short.
			if (
				rereading &&
				(outcome.kind === "stop"
					? outcome.stop === "request_limit"
					: outcome.status !== 200)
			) {
				return finish();
			}
			if (outcome.kind === "response" && outcome.status === 202) {
				if (
					outcome.waitMs === null ||
					outcome.waitMs > SEARCH_INDEX_MAX_WAIT_MS
				) {
					return { kind: "skipped", refused: false };
				}
				api.waitBeforeNext(outcome.waitMs);
				outcome = await api.get(path);
			}
			if (outcome.kind === "stop") {
				if (placeStays(outcome.stop)) {
					// Every answer before this request was handled in full, so the
					// place is the same whether we, Discord or the network ended it.
					const done = rereading ? finish() : null;
					const cursor = done
						? "cursor" in done
							? done.cursor
							: undefined
						: partial(repairing ? [] : [cutGap(), ...remaining]);
					// The reader distinguished a local service failure from a
					// session-wide stop: the healthy servers beside it still run.
					if (outcome.endpointLocal && outcome.stop === "collection_interrupted") {
						return {
							kind: "skipped",
							refused: false,
							// A server that is only checked for edits has nothing new left.
							...(done ? {} : { cutOff: true }),
							...(cursor ? { cursor } : {}),
						};
					}
					return {
						kind: "stop",
						stop: outcome.stop,
						...(cursor ? { cursor } : {}),
					};
				}
				return { kind: "stop", stop: outcome.stop };
			}
			if (outcome.status !== 200) {
				return { kind: "skipped", refused: outcome.status === 403 };
			}
			const page = parseSearchPage(outcome.json, server);
			if (!page.ok) return { kind: "stop", stop: "source_unreadable" };
			if (page.indexing) indexing = true;
			// Messages deleted since the last page move the rest up, past this
			// offset: step back by as many and read again.
			const gone: number = total === null ? 0 : total - page.total;
			total = page.total;
			if (gone > 0 && offset > 0) {
				offset = Math.max(0, offset - gone);
				handled = oldestSeen;
				steppedBack = true;
				continue;
			}
			const refused = page.hits.filter((hit) => isOwnMessage(hit, ownerId) && !validateRecord(MESSAGES, hit.record).ok);
			let unreadablePositions = [...page.unreadablePositions, ...refused.map((hit) => hit.position)].sort((a, b) => a - b);
			if (steppedBack && handled !== null) {
				// Read again: those before a handled message were counted, and so
				// were as many after it as the open range already holds.
				const last: number = Math.max(-1, ...page.hits
					.filter((hit) => compareSnowflakes(hit.id, handled as string) >= 0)
					.map((hit) => hit.position));
				unreadablePositions = unreadablePositions.filter((at) => at > last).slice(open?.unreadable ?? 0);
			}
			steppedBack = false;
			if (unreadablePositions.length > 0) {
				reportUnreadable(unreadablePositions.length, unreadablePositions, offset);
				if (repairing) repairUnreadable = true;
				// Without one readable hit the answer may have changed its shape.
				else if (page.hits.length === 0) sawUnreadable = true;
			}
			if (!repairing && page.hits.length > 0) {
				const entries = [
					...unreadablePositions.map((position) => ({ position, id: null })),
					...page.hits.filter((hit) => !refused.includes(hit)),
				].sort((a, b) => a.position - b.position);
				for (const { id } of entries) {
					if (id === null) {
						open ??= {
							max: above === null
								? (ceiling ?? snowflakeAt((untilMs ?? now + 60_000) + 1))
								: snowflakeAt(idMs(above) + 1),
							unreadable: 0,
							neighbors: above === null ? 0 : 1,
						};
						open.unreadable += 1;
						continue;
					}
					// A page can list again what the page before it ended with.
					if (above !== null && compareSnowflakes(id, above) >= 0) continue;
					if (open && !noteRange(open, snowflakeAt(idMs(id)) - 1n, 1))
						sawUnreadable = true;
					open = null;
					above = id;
				}
			}
			for (const hit of page.hits) {
				// The overlap re-read: already handled, never charged to the budget.
				if (anchor !== null && compareSnowflakes(hit.id, anchor) >= 0) {
					continue;
				}
				if (handled !== null && compareSnowflakes(hit.id, handled) >= 0) {
					continue;
				}
				const hitMs = idMs(hit.id);
				if (hitMs !== groupMs) {
					groupMs = hitMs;
					groupIds = new Set();
					skip = new Set();
				}
				if (skip.has(hit.id)) continue;
				if (refused.includes(hit)) continue;
				const handledGap = cutGap();
				progressed = true;
				oldestSeen = hit.id;
				if (hit.timestampMs < floorMs) {
					segmentDone = true;
					break;
				}
				if (
					covered &&
					priorNewest !== null &&
					compareSnowflakes(hit.id, priorNewest) <= 0
				) {
					// A new message can still follow within the head's own millisecond.
					belowHead ||= hitMs < idMs(priorNewest);
					reread += 1;
					if (
						isOwnMessage(hit, ownerId) &&
						(untilMs === null || hit.timestampMs < untilMs)
					) {
						await walk.emitStored(hit.record);
					}
					continue;
				}
				if (segment.after_id !== null) {
					if (hitMs < idMs(segment.after_id)) {
						segmentDone = true;
						break;
					}
					if (compareSnowflakes(hit.id, segment.after_id) <= 0) continue;
				}
				if (
					seg === 0 &&
					resume.length === 0 &&
					priorNewest !== null &&
					compareSnowflakes(hit.id, priorNewest) <= 0 &&
					cursorCollected(prior, hit.timestampMs)
				) {
					continue;
				}
				if (!isOwnMessage(hit, ownerId)) continue;
				if (untilMs !== null && hit.timestampMs >= untilMs) continue;
				if (budget.messagesLeft <= 0) {
					const cursor = partial(repairing ? [] : [handledGap, ...remaining]);
					return { kind: "limit", ...(cursor ? { cursor } : {}) };
				}
				await walk.emitMessage(hit.record);
				if (repairing) repairRead.add(hit.id);
				budget.messagesLeft -= 1;
				if (
					newestEmitted === null ||
					compareSnowflakes(hit.id, newestEmitted) > 0
				) {
					newestEmitted = hit.id;
				}
				groupIds.add(hit.id);
			}
			if (segmentDone) break;
			if (offset + page.groups >= page.total) break;
			if (
				belowHead &&
				(reread >= MAX_REREAD_MESSAGES ||
					page.groups === 0 ||
					idMs(oldestSeen ?? "0") < idMs(priorNewest ?? "0") - REREAD_MS)
			) {
				break;
			}
			if (page.groups === 0) return { kind: "skipped", refused: false };
			if (offset + page.groups > MAX_SEARCH_OFFSET) {
				// Slice by id instead of passing Discord's offset ceiling.
				if (oldestSeen === null || groupMs === null) {
					return { kind: "skipped", refused: false };
				}
				anchor = cutGap().max_id;
				skip = new Set(groupIds);
				offset = 0;
				total = handled = null;
				// The next slice lists again what came after the last readable hit.
				open = null;
			} else {
				offset += page.groups;
			}
		}
		if (open) {
			// Nothing readable came after them, so their range ends with the walk's.
			const floor = Math.max(
				floorMs,
				Number(DISCORD_EPOCH_MS) + 1,
				segment.after_id === null ? 0 : idMs(segment.after_id),
			);
			if (belowHead || !noteRange(open, snowflakeAt(floor) - 1n, 0))
				sawUnreadable = true;
		}
		if (repairing && repairToTry) {
			const index = repair.indexOf(repairToTry);
			if (index >= 0) {
				repair.splice(index, 1);
				const short = repairRead.size < repairToTry.unreadable + (repairToTry.neighbors ?? 2);
				// One quiet or sparse answer alone does not settle missing messages.
				if (repairUnreadable) repair.push(repairToTry);
				else if (short) {
					const day = new Date(now).toISOString().slice(0, 10);
					const quiet_days = [...new Set([...(repairToTry.quiet_days ?? []), day])];
					if (quiet_days.length < QUIET_DAYS) repair.push({ ...repairToTry, quiet_days });
				}
			}
		}
	}
	return finish();
}

const DISCORD_EPOCH_MS = 1_420_070_400_000n;

/** The millisecond a snowflake was created. */
function idMs(id: string): number {
	return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
}

/** The timestamp of the last admissible id below an exclusive anchor. */
function bucketBelow(anchor: string): number {
	return idMs(String(BigInt(anchor) - 1n));
}

function clipResumeGap(gap: ResumeGap, ceiling: bigint | null): ResumeGap {
	if (
		ceiling === null ||
		(gap.max_id !== null && BigInt(gap.max_id) <= ceiling)
	)
		return gap;
	const maxId = String(ceiling);
	const bucket = bucketBelow(maxId);
	const handled = gap.handled_ids?.filter(
		(id) => BigInt(id) < ceiling && idMs(id) === bucket,
	);
	return {
		max_id: maxId,
		after_id: gap.after_id,
		...(handled && handled.length > 0 ? { handled_ids: handled } : {}),
	};
}

/** The smallest snowflake created at `ms`. */
function snowflakeAt(ms: number): bigint {
	return (BigInt(ms) - DISCORD_EPOCH_MS) << 22n;
}

/**
 * Search query bounds. Discord's guild search accepts min_id and max_id, so
 * the request itself is limited to the current since/until window and the
 * resume anchor. The lower bound sits one id below the window, so an
 * inclusive or exclusive min_id both keep the edge message; the upper bound
 * is the first id of the until instant, which no in-window message reaches.
 * The per-message since/until guards in the walk stay the exact filter and
 * the fallback if Discord ignores either parameter.
 */
function windowBounds(
	anchor: string | null,
	floorMs: number,
	untilMs: number | null,
): string {
	let upper: bigint | null = anchor === null ? null : BigInt(anchor);
	if (untilMs !== null && untilMs > Number(DISCORD_EPOCH_MS)) {
		const untilId = snowflakeAt(untilMs);
		if (upper === null || untilId < upper) upper = untilId;
	}
	const lower =
		floorMs > Number(DISCORD_EPOCH_MS) ? snowflakeAt(floorMs) - 1n : null;
	return (
		(lower === null ? "" : `&min_id=${lower}`) +
		(upper === null ? "" : `&max_id=${upper}`)
	);
}

/** Only the owner's own messages are kept. */
function isOwnMessage(hit: SearchHit, ownerId: string): boolean {
	return hit.authorId === ownerId;
}

/** A non-negative integer instant, or null when the value is not one. */
function validInstant(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

function readMessagesState(
	value: unknown,
	ownerId: string,
): Required<Pick<MessagesState, "queue" | "round" | "servers">> {
	const saved = (value ?? {}) as MessagesState;
	const state = saved.owner_id === ownerId ? saved : {};
	const queue = Array.isArray(state.queue)
		? state.queue.filter((id): id is string => snowflake(id) !== null)
		: [];
	const servers: Record<string, ServerCursor> = {};
	if (state.servers && typeof state.servers === "object") {
		for (const [id, cursor] of Object.entries(state.servers)) {
			if (snowflake(id) === null || !cursor || typeof cursor !== "object") {
				continue;
			}
			// Only a completed walk's own bounds are trusted. A legacy cursor,
			// or one carrying the removed resume marker, is dropped so the
			// server is read afresh.
			const floor = validInstant(cursor.floor_ms);
			const hasUntil =
				"until_ms" in cursor &&
				(cursor.until_ms === null || validInstant(cursor.until_ms) !== null);
			if (floor === null || !hasUntil || "backfill" in cursor) continue;
			// Walked without the age-restricted channels: read the server afresh.
			if (cursor.age_restricted !== true) continue;
			const resumeRaw = (cursor as ServerCursor).resume;
			const resume: ResumeGap[] = [];
			let resumeOk = resumeRaw === undefined;
			if (
				Array.isArray(resumeRaw) &&
				resumeRaw.length <= MAX_SAVED_RESUME_GAPS
			) {
				resumeOk = true;
				for (const gap of resumeRaw) {
					if (!gap || typeof gap !== "object") {
						resumeOk = false;
						break;
					}
					const maxOk = gap.max_id === null || snowflake(gap.max_id) !== null;
					const afterOk =
						gap.after_id === null || snowflake(gap.after_id) !== null;
					const handled = (gap as ResumeGap).handled_ids;
					const handledOk =
						handled === undefined ||
						(Array.isArray(handled) &&
							handled.length <= MAX_RESUME_BUCKET_IDS &&
							(handled.length === 0 ||
								(maxOk &&
									gap.max_id !== null &&
									handled.every((id) => {
										const validId = snowflake(id);
										return (
											validId !== null &&
											compareSnowflakes(validId, gap.max_id as string) < 0 &&
											idMs(validId) === bucketBelow(gap.max_id as string)
										);
									}))));
					if (!maxOk || !afterOk || !handledOk) {
						resumeOk = false;
						break;
					}
					resume.push({
						max_id: gap.max_id === null ? null : snowflake(gap.max_id),
						after_id: gap.after_id === null ? null : snowflake(gap.after_id),
						...(handled && handled.length > 0
							? { handled_ids: handled.map((id) => snowflake(id) as string) }
							: {}),
					});
				}
			}
			if (!resumeOk) continue;
			const repairRaw = cursor.repair;
			const repair: RepairGap[] = [];
			if (repairRaw !== undefined) {
				if (!Array.isArray(repairRaw) || repairRaw.length > MAX_SAVED_RESUME_GAPS) continue;
				let valid = true;
				for (const gap of repairRaw) {
					if (!gap || typeof gap !== "object" || snowflake(gap.max_id) === null || snowflake(gap.after_id) === null ||
						compareSnowflakes(gap.max_id, gap.after_id) <= 0 || !Number.isSafeInteger(gap.unreadable) || gap.unreadable <= 0 ||
						BigInt(gap.max_id) !== snowflakeAt(idMs(gap.max_id)) ||
						BigInt(gap.after_id) !== snowflakeAt(idMs(gap.after_id) + 1) - 1n) {
						valid = false;
						break;
					}
					const days = Array.isArray(gap.quiet_days)
						? gap.quiet_days.filter((day: unknown) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)).slice(0, QUIET_DAYS)
						: [];
					repair.push({
						max_id: gap.max_id,
						after_id: gap.after_id,
						unreadable: gap.unreadable,
						...(gap.neighbors === 0 || gap.neighbors === 1 ? { neighbors: gap.neighbors } : {}),
						...(days.length > 0 ? { quiet_days: days } : {}),
					});
				}
				if (!valid) continue;
			}
			servers[id] = {
				age_restricted: true,
				newest_id: snowflake(cursor.newest_id),
				floor_ms: floor,
				until_ms:
					cursor.until_ms === null ? null : validInstant(cursor.until_ms),
				...(resume.length > 0 ? { resume } : {}),
				...(repair.length > 0 ? { repair } : {}),
				...((resume.length > 0 || repair.length > 0) && cursor.indexing === true
					? { indexing: true }
					: {}),
			};
		}
	}
	const idsOf = (ids: unknown): string[] =>
		Array.isArray(ids) ? ids.filter((id) => snowflake(id) !== null) : [];
	return {
		queue,
		round: { had: idsOf(state.round?.had), missed: idsOf(state.round?.missed) },
		servers,
	};
}

/**
 * Stops inside the messages that end only this sync. The server keeps no place
 * beside a plain skip, so with one of these every sync would start at the same
 * server again. The other stops need the person or a new version.
 */
function placeStays(
	stop: RunStop,
): stop is "request_limit" | "rate_limited" | "collection_interrupted" {
	return (
		stop === "request_limit" ||
		stop === "rate_limited" ||
		stop === "collection_interrupted"
	);
}

async function emitStop(
	ctx: Pick<DiscordCollectContext, "emit">,
	stream: Stream,
	stop: RunStop,
	endpointLocal = false,
): Promise<void> {
	switch (stop) {
		case "sign_in_required":
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_sign_in_required",
				recovery_hint: { action: "refresh_credentials", retryable: false },
				message: "Discord asked for a new login, so the run stopped.",
			});
			return;
		case "verification_required":
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_verification_required",
				recovery_hint: { action: "manual_action_required", retryable: false },
				message:
					"Discord asked for a captcha or an account check, or refused the request, so the run stopped without retrying.",
			});
			return;
		case "rate_limited":
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_rate_limited",
				recovery_hint: { action: "upstream_unblock", retryable: false },
				message: "Discord asked the run to slow down, so it stopped.",
			});
			return;
		case "headers_unavailable":
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_client_request_not_seen",
				recovery_hint: { action: "unknown", retryable: false },
				message:
					"The Discord app did not send a request of its own in time, so nothing was read.",
			});
			return;
		case "request_limit":
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_run_limit_deferred",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"This run reached its request limit. The next run continues where this one stopped.",
			});
			return;
		case "source_unreadable":
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_source_unreadable",
				recovery_hint: {
					action: endpointLocal
						? "retry_by_runtime"
						: "retry_on_connector_upgrade",
					retryable: endpointLocal,
				},
				message: endpointLocal
					? "Discord returned unreadable data for this stream. A later run can retry it."
					: "Discord answered in a form this connector does not recognise, so nothing more was read.",
			});
			return;
		default:
			await ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason: "discord_collection_interrupted",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message: endpointLocal
					? "This stream could not be read from Discord. A later run can retry it."
					: "Discord stopped answering or the page changed part way through.",
			});
	}
}

async function emitUnreadable(
	ctx: DiscordCollectContext,
	stream: Stream,
	count: number,
): Promise<void> {
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "discord_records_unreadable",
		recovery_hint: { action: "retry_on_connector_upgrade", retryable: false },
		message: `${count} ${count === 1 ? "entry" : "entries"} in Discord's answer had no usable id and ${count === 1 ? "was" : "were"} skipped.`,
	});
}

/** Why the walk through the servers ended early, when it had got somewhere. */
function stopMessage(stop: RunStop, saved: number): string {
	const after = `after ${plural(saved, "message", "messages")}, so it ended early.`;
	switch (stop) {
		case "rate_limited":
			return `Discord asked this sync to slow down ${after} The next sync goes on with the rest. Better wait a day before you start a Discord sync yourself again.`;
		case "sign_in_required":
			return `Discord asked for a new login ${after} Sign in to Discord again, and the next sync goes on with the rest.`;
		case "verification_required":
			return `Discord asked for a captcha or an account check, or refused the request, ${after} Open Discord and see if it asks you for something. The next sync goes on with the other servers.`;
		case "source_unreadable":
			return `Discord answered in a form this connector does not recognise ${after} The next sync goes on with the other servers.`;
		default:
			return `Discord stopped answering ${after} The next sync goes on with the rest.`;
	}
}

const plural = (count: number, one: string, many: string): string =>
	`${count} ${count === 1 ? one : many}`;

export async function collectDiscordBrowser(
	ctx: DiscordCollectContext,
	options: DiscordCollectOptions = {},
): Promise<void> {
	const requested = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (requested.length === 0) {
		return;
	}
	const delay = options.delay ?? realDelay;
	const now = (options.now ?? Date.now)();
	const finished = new Set<Stream>();
	const fetchedAt = new Date(now).toISOString();
	const checkpoint = async (stream: Stream): Promise<void> => {
		finished.add(stream);
		await ctx.emit({
			type: "STATE",
			stream,
			cursor: { fetched_at: fetchedAt },
		});
	};
	/** Report an interruption for all unfinished streams, or just its dependencies. */
	const stopRun = async (
		stop: RunStop,
		dependents?: Stream[],
	): Promise<void> => {
		if (!dependents)
			connectorDiagnostic("discord_browser", "run_stopped", { stop });
		for (const stream of dependents ?? requested) {
			if (!ctx.requested.has(stream) || finished.has(stream)) continue;
			if (dependents) finished.add(stream);
			await emitStop(ctx, stream, stop, dependents !== undefined);
		}
	};

	if (!(await probeDiscordBrowserSession(ctx.page))) {
		const view = await openDiscordApp(ctx.page, delay);
		if (view === "signed_out") {
			await stopRun("sign_in_required");
			return;
		}
	}
	const capture = await captureClientHeaders(ctx.page, delay);
	if (!capture) {
		await stopRun("headers_unavailable");
		return;
	}
	// One line per run: how the client's headers were obtained, no header data.
	connectorDiagnostic("discord_browser", "header_capture", {
		v: apiVersionNumber(capture.status.version),
		ct: capture.status.transport,
		n: capture.mode,
		ms: capture.waitedMs,
	});
	const api = createApi(ctx.page, options);

	// The owner's id decides which messages are theirs, so it is read first.
	await ctx.emit({
		type: "PROGRESS",
		stream: PROFILE,
		message: "Reading your Discord profile",
	});
	const me = await getSessionResource(api, "/users/@me");
	if (!me.ok) {
		await stopRun(me.stop);
		return;
	}
	const profile = buildProfileRecord(me.json);
	if (!profile) {
		await stopRun("source_unreadable");
		return;
	}
	const ownerId = String(profile.id);
	if (ctx.requested.has(PROFILE)) {
		await ctx.emitRecord(PROFILE, profile);
		await checkpoint(PROFILE);
	}

	let serverIds: string[] = [];
	let unreadServers = 0;
	const serverNames = new Map<string, string | null>();
	if (ctx.requested.has(SERVERS) || ctx.requested.has(MESSAGES)) {
		await ctx.emit({
			type: "PROGRESS",
			stream: SERVERS,
			message: "Reading your Discord servers",
		});
		const guilds = await getSessionResource(api, "/users/@me/guilds");
		if (!guilds.ok && !guilds.endpointLocal) {
			await stopRun(guilds.stop);
			return;
		}
		const servers = guilds.ok ? buildServerRecords(guilds.json) : null;
		if (!servers?.ok) {
			await stopRun(guilds.ok ? "source_unreadable" : guilds.stop, [
				SERVERS,
				MESSAGES,
			]);
		} else {
			serverIds = servers.records.map((record) => String(record.id));
			unreadServers = servers.unreadable;
			for (const record of servers.records) {
				serverNames.set(
					String(record.id),
					typeof record.name === "string" ? record.name : null,
				);
			}
			if (ctx.requested.has(SERVERS)) {
				for (const record of servers.records) {
					await ctx.emitRecord(SERVERS, record);
				}
				if (servers.unreadable > 0) {
					finished.add(SERVERS);
					await emitUnreadable(ctx, SERVERS, servers.unreadable);
				} else {
					await checkpoint(SERVERS);
				}
			}
		}
	}

	if (ctx.requested.has(CONNECTIONS)) {
		await ctx.emit({
			type: "PROGRESS",
			stream: CONNECTIONS,
			message: "Reading your linked accounts",
		});
		const linked = await getSessionResource(api, "/users/@me/connections");
		if (!linked.ok && !linked.endpointLocal) {
			await stopRun(linked.stop);
			return;
		}
		const connections = linked.ok ? buildConnectionRecords(linked.json) : null;
		if (!connections?.ok) {
			await stopRun(linked.ok ? "source_unreadable" : linked.stop, [
				CONNECTIONS,
			]);
		} else {
			for (const record of connections.records) {
				await ctx.emitRecord(CONNECTIONS, record);
			}
			if (connections.unreadable > 0) {
				finished.add(CONNECTIONS);
				await emitUnreadable(ctx, CONNECTIONS, connections.unreadable);
			} else {
				await checkpoint(CONNECTIONS);
			}
		}
	}

	if (!ctx.requested.has(MESSAGES) || finished.has(MESSAGES)) {
		return;
	}

	await collectMessageInventory(ctx, {
		api, options, ownerId, serverIds, serverNames, unreadServers,
		captureStatus: capture.status,
	});
}

/** The message inventory/state phase, after the signed-in owner and joined
 * servers have been resolved. The API interface is an already established
 * reader; this phase never establishes a session or opens any transport. */
export async function collectMessageInventory(
	ctx: Pick<DiscordCollectContext, "collectionMode" | "emit" | "emitRecord" | "replacesLists" | "requested" | "state">,
	{
		api, options, ownerId, serverIds, serverNames, captureStatus,
		unreadServers = 0,
	}: {
		api: Api;
		options: DiscordCollectOptions;
		ownerId: string;
		serverIds: readonly string[];
		serverNames: ReadonlyMap<string, string | null>;
		captureStatus?: CaptureStatus;
		/** Server entries of this run's list that could not be read. */
		unreadServers?: number;
	},
): Promise<void> {
	// A server behind an unreadable entry is not searched. An app that replaces
	// its list would drop that server's messages; beside a notice it keeps them,
	// and saves no place.
	const keepsList = ctx.replacesLists === true && unreadServers > 0;
	const placeCtx: typeof ctx = keepsList
		? { ...ctx, emit: (m) => (m.type === "STATE" ? Promise.resolve() : ctx.emit(m)) }
		: ctx;
	const names = unreadServers > 0
		? { one: "Discord server", many: "Discord servers" }
		: { one: "Discord message", many: "Discord messages" };
	const place = openPlace(placeCtx, {
		deferredReason: "discord_run_limit_deferred",
		names,
		stream: MESSAGES,
		timeField: { field: "timestamp", format: "date-time" },
		unreadable: (message) =>
			ctx.emit({
				type: "SKIP_RESULT",
				stream: MESSAGES,
				reason: "discord_source_unreadable",
				recovery_hint: {
					action: "retry_on_connector_upgrade",
					retryable: false,
				},
				message,
			}),
		validate: validateRecord,
	});
	const part = place.part();
	// A new full refresh reads every server again; one under way goes on. Whether
	// other dates need a new walk is decided for each server (`cursorCovers`).
	const startsOver =
		ctx.collectionMode === "full_refresh" && part.needsFullRead;
	const stored = readMessagesState(startsOver ? null : part.at, ownerId);
	const joined = new Set(serverIds);
	const cursors: Record<string, ServerCursor> = {};
	for (const [id, cursor] of Object.entries(stored.servers)) {
		// A server missing from a list with unreadable entries may be one of them.
		if (joined.has(id) || unreadServers > 0) cursors[id] = cursor;
	}
	const cursorsBefore = JSON.stringify(cursors);
	// Servers never searched come first, then the stored order.
	const known = stored.queue.filter((id) => joined.has(id));
	const knownSet = new Set(known);
	const queue = [...serverIds.filter((id) => !knownSet.has(id)), ...known];

	const timeRange = ctx.requested.get(MESSAGES)?.time_range;
	const sinceMs = timeRange?.since ? Date.parse(timeRange.since) : Number.NaN;
	const untilParsed = timeRange?.until
		? Date.parse(timeRange.until)
		: Number.NaN;
	// Full history unless the request asks for a later start.
	const floorMs = Number.isNaN(sinceMs) ? 0 : sinceMs;
	const untilMs = Number.isNaN(untilParsed) ? null : untilParsed;
	// A turn under narrower dates does not count for the dates of now.
	const missed = new Set(stored.round.missed.filter((id) => joined.has(id)));
	const hadTurn = new Set(
		stored.round.had.filter((id) => {
			const cursor = cursors[id];
			return (
				missed.has(id) ||
				(cursor !== undefined &&
					cursorCovers(
						{ ...cursor, repair: [], resume: [] },
						floorMs,
						untilMs,
					))
			);
		}),
	);
	const budget = { messagesLeft: options.maxMessages ?? MAX_MESSAGES_PER_RUN };
	const maxServers = options.maxServers ?? MAX_SERVERS_PER_RUN;
	const searched: string[] = [];
	let saved = 0;
	let listed = 0;
	const take = async (record: RecordData): Promise<boolean> => {
		listed += 1;
		return (await part.take(record)) === "sent";
	};
	let skippedServers = 0;
	let indexingServers = 0;
	const skippedIds = new Set<string>();
	const cutOffIds = new Set<string>();
	let refusals = 0;
	let limitReached = false;
	/** A limit stopped a server part way, not merely between servers. */
	let limitCutWork = false;
	let cut = false;
	let stop: RunStop | null = null;

	for (const serverId of queue.slice(0, maxServers)) {
		if (budget.messagesLeft <= 0) {
			limitReached = true;
			break;
		}
		await ctx.emit({
			type: "PROGRESS",
			stream: MESSAGES,
			message: `Searching your messages in server ${searched.length + 1} of ${queue.length}`,
			count: saved,
		});
		const outcome = await searchServer({
			api,
			budget,
			emitMessage: async (record) => {
				if (await take(record)) saved += 1;
			},
			emitStored: async (record) => {
				await take(record);
			},
			floorMs,
			now: (options.now ?? Date.now)(),
			ownerId,
			prior: cursors[serverId] ?? null,
			server: { id: serverId, name: serverNames.get(serverId) ?? null },
			untilMs,
		});
		// Every attempted server moves to the back, complete or not, so a walk
		// that did not finish cannot starve the servers that never ran.
		searched.push(serverId);
		// A finished forward walk can still carry repair debt. Other endings
		// leave the prior trusted cursor unless they have a bounded continuation.
		if (outcome.kind === "complete" || outcome.kind === "pending") cursors[serverId] = outcome.cursor;
		if (
			(outcome.kind === "limit" ||
				outcome.kind === "stop" ||
				outcome.kind === "skipped") &&
			outcome.cursor
		) {
			cursors[serverId] = outcome.cursor;
		}
		if (outcome.kind === "indexing") {
			indexingServers += 1;
			skippedIds.add(serverId);
			if (outcome.restart) delete cursors[serverId];
		}
		if (outcome.kind === "stop") {
			cut = !outcome.cursor;
			if (outcome.stop === "request_limit") {
				limitReached = true;
				limitCutWork = true;
			} else {
				stop = outcome.stop;
				if (placeStays(stop)) cutOffIds.add(serverId);
			}
			if (!outcome.cursor) skippedIds.add(serverId);
			break;
		}
		if (outcome.kind === "limit") {
			limitReached = true;
			limitCutWork = true;
			break;
		}
		if (outcome.kind === "skipped") {
			skippedServers += 1;
			skippedIds.add(serverId);
			if (outcome.cutOff) cutOffIds.add(serverId);
			refusals = outcome.refused ? refusals + 1 : 0;
			if (refusals >= MAX_CONSECUTIVE_SERVER_REFUSALS) {
				stop = "verification_required";
				cut = true;
				break;
			}
		} else {
			refusals = 0;
		}
	}

	// Every server attempted this run goes to the back, finished or not; the
	// servers never reached keep their place at the front and run first.
	const searchedSet = new Set(searched);
	const unreached = queue.filter((id) => !searchedSet.has(id));
	for (const id of searched) {
		// Where the run was cut before it got anything, the server still waits.
		if (cut && (id === searched.at(-1) || skippedIds.has(id))) continue;
		hadTurn.add(id);
		missed.delete(id);
		if (skippedIds.has(id)) missed.add(id);
	}
	const leftInRound = queue.filter((id) => !hadTurn.has(id)).length;
	const missedServers =
		skippedServers + [...missed].filter((id) => !searchedSet.has(id)).length;
	// Among the attempted servers, those that Discord cut off come first. Else a
	// failure at the same request would come before their turn in every sync.
	const nextQueue = [
		...unreached,
		...searched.filter((id) => cutOffIds.has(id)),
		...searched.filter((id) => !cutOffIds.has(id)),
	];
	// A skipped server is still waiting even when an older complete cursor
	// survives: its newest messages were not read this run, so the run must
	// end deferred rather than complete.
	const waitingIds = queue.filter(
		(id) =>
			skippedIds.has(id) ||
			missed.has(id) ||
			!hadTurn.has(id) ||
			cursors[id] === undefined ||
			(cursors[id]?.resume?.length ?? 0) > 0 ||
			(cursors[id]?.repair?.length ?? 0) > 0,
	);
	const waiting = waitingIds.length;
	// A server that was read to its end but for some unreadable messages does not
	// end the sync early: those messages are counted as missing instead.
	const unfinished = waitingIds.filter(
		(id) =>
			skippedIds.has(id) ||
			missed.has(id) ||
			!hadTurn.has(id) ||
			cursors[id] === undefined ||
			(cursors[id]?.resume?.length ?? 0) > 0,
	).length;
	for (const [id, { repair = [] }] of Object.entries(cursors)) {
		for (const { max_id, unreadable } of repair) {
			for (let nth = 0; nth < unreadable; nth += 1) {
				part.pass(`${id}:${max_id}:${nth}`, "unreadable");
				listed += 1;
			}
		}
	}
	// An unreadable server entry is owed like any entry. It must not end the sync
	// early: a read that never ends is never begun again, so no later full
	// refresh would read old, edited messages.
	for (let nth = 0; nth < unreadServers; nth += 1) {
		part.pass(`server-entry:${nth}`, "unreadable");
		listed += 1;
	}
	part.page(listed);
	// The shared place counts both kinds of entry together. Give its
	// notice the breakdown, including messages rejected during delivery.
	let breakdown = "";
	if (unreadServers > 0) {
		const { ids, more } = part.owed();
		const unreadMessages = ids.length + more - unreadServers;
		if (unreadMessages > 0) {
			breakdown = `${plural(unreadServers, "server", "servers")} and ${plural(unreadMessages, "message", "messages")}`;
			names.many = `Discord entries (${breakdown})`;
		}
	}
	if (unreadServers > 0) {
		const message = `${plural(unreadServers, "server", "servers")} in your Discord list could not be read, so their messages were not searched.`;
		await ctx.emit(
			keepsList
				? {
						type: "SKIP_RESULT",
						stream: MESSAGES,
						reason: "discord_records_unreadable",
						recovery_hint: { action: "retry_on_connector_upgrade", retryable: false },
						message,
					}
				: { type: "PROGRESS", stream: MESSAGES, message },
		);
	}

	const result = {
		at: {
			owner_id: ownerId,
			queue: nextQueue,
			servers: cursors,
			...(leftInRound > 0
				? { round: { had: [...hadTurn], missed: [...missed] } }
				: {}),
		},
		// Each server's own bounds say what was read, so the end of this walk is
		// the end of a read under the dates of now, and of no others.
		fresh: true,
		leftOut: true,
		// The servers that were not reached come first next time, so also a sync
		// in which the first ones all refused gets further. After a lost sign-in
		// no other server would answer either. A new order alone is a move after a
		// slow-down: else the next sync would stop at the same request again, and
		// the server that was cut off would never have its turn.
		moved:
			saved > 0 ||
			JSON.stringify(cursors) !== cursorsBefore ||
			(unreached.length > 0 && stop !== "sign_in_required") ||
			(stop !== null &&
				placeStays(stop) &&
				nextQueue.join() !== stored.queue.join()),
	};
	const endEarly = (message: string, notice: () => Promise<void>): void =>
		// Not "limit": the app would start the next sync at once, and the limits
		// are there to ask little of Discord.
		part.done({ ...result, end: "stopped", why: { message, notice } });

	// A budget that runs out between servers defers nothing by itself: when
	// every server had its turn in the round and none is unfinished, the
	// servers behind them in the queue are repeats, not servers left.
	if (stop) {
		connectorDiagnostic("discord_browser", "run_stopped", { stop });
		const reached = stop;
		endEarly(stopMessage(reached, saved), () =>
			emitStop(breakdown ? {
				emit: (m) => ctx.emit(m.type === "SKIP_RESULT"
					? { ...m, message: `${m.message} We could not read ${breakdown}.` } : m),
			} : ctx, MESSAGES, reached),
		);
	} else if (limitCutWork || unfinished > 0) {
		const indexingNote =
			indexingServers > 0
				? ` Discord is still preparing the search of ${plural(indexingServers, "server", "servers")}, so messages from there may be missing until a later run reads it again.`
				: "";
		const message =
			(limitReached || leftInRound > 0
				? unfinished > 0
					? `This run saved ${plural(saved, "message", "messages")} and reached its limit, so ${plural(unfinished, "server is", "servers are")} left for the next run.`
					: `This run saved ${plural(saved, "message", "messages")} and reached its limit, so the next run continues where this one stopped.`
				: missedServers > 0
					? unfinished > missedServers
						? `${plural(missedServers, "server", "servers")} could not be searched this time and ${plural(unfinished, "server is", "servers are")} left for the next run.`
						: `${plural(missedServers, "server", "servers")} could not be searched this time, so a later run tries again.`
					: `${plural(unfinished, "server", "servers")} ${unfinished === 1 ? "still has" : "still have"} messages left to search in the next run.`) +
			indexingNote;
		endEarly(message, () =>
			ctx.emit({
				type: "SKIP_RESULT",
				stream: MESSAGES,
				reason: "discord_run_limit_deferred",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message,
			}),
		);
	} else part.done({ ...result, end: "whole" });

	connectorDiagnostic("discord_browser", "coverage", {
		s: MESSAGES,
		st: stop
			? "stopped"
			: limitCutWork ||
					unfinished > 0 ||
					skippedServers > 0 ||
					waiting > 0 ||
					unreadServers > 0
				? "partial"
				: "complete",
		v: captureStatus?.version,
		ct: captureStatus?.transport,
		rq: api.requests(),
		n: queue.length,
		sc: searched.length,
		sk: skippedServers,
		w: waiting,
		m: saved,
	});
	await ctx.emit({
		type: "PROGRESS",
		stream: MESSAGES,
		count: saved,
		message:
			waiting > 0
				? `Finished this Discord run: ${plural(saved, "message", "messages")} saved, ${plural(waiting, "server", "servers")} still to search`
				: `Finished reading Discord: ${plural(saved, "message", "messages")} saved`,
	});
	await place.close();
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "discord_browser",
		validateRecord,
		browser: { profileName: "discord_browser" },
		ensureSession: ensureDiscordSession,
		probeSession: ({ page }) => hasDiscordSession(page),
		probeSessionIsAuthoritative: true,
		collect: (ctx: BrowserCollectContext) => collectDiscordBrowser(ctx),
	});
}
