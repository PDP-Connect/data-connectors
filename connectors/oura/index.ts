#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Oura Connector (v0.1.1)
 *
 * Auth: OURA_PERSONAL_ACCESS_TOKEN env var.
 * Oura no longer issues these tokens (December 2025, https://api.ouraring.com/v2/docs,
 * Authentication). The `oura_browser` connector signs in instead.
 *
 * Streams: sleep, readiness, activity. Incremental via day cursor.
 * API: https://api.ouraring.com/v2/usercollection/*
 *   `sleep` joins two v2 resources by day: /usercollection/sleep (per-session
 *   document) and /usercollection/daily_sleep (score + contributors
 *   aggregate) — see collectSleep.
 * Rate limit: 5000 requests per 5-minute window (V1+V2 API).
 *   Doc: https://cloud.ouraring.com/docs/error-handling
 *
 * No live Oura token is available in this environment (no API access to
 * verify the daily_activity/daily_sleep response shapes below against a
 * real payload). Fields are named and typed per the documented v2 API
 * surface; see legacy-derivability.json (oura.activity, oura.sleep) for the
 * live-proof-pending caveat.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { RetryExhaustedError } from "@pdpp/connector-protocol/http-retry";
import {
	type ConnectorHttpGovernor,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	type EmittedMessage,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { ouraPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { validateRecord } from "./schemas.ts";

const API = "https://api.ouraring.com/v2/usercollection";
// Per-run page budget for each paged walk, not a limit on how much history
// a person can collect: when a walk stops at the budget with pages still
// unread, the unread page's token is saved in the stream cursor and the
// next sync resumes from it (after reading new data first), for as many
// syncs as the history needs.
const PAGES_PER_RUN = 100;
const RETRYABLE_ERROR_PATTERN = /rate_limited|ECONN|fetch failed/i;

// Single per-provider send governor + retry layer (shared convergence
// primitive). `maxAttempts: 1` keeps today's behavior byte-identical: a 429
// throws `oura_rate_limited` immediately (no inline retry), so the runtime
// `retryablePattern` cross-run source-pressure deferral/cooldown contract is
// unchanged. Raising `maxAttempts` (an owner knob) activates the now-wired
// inline Retry-After honor + bounded backoff without touching this call site.
// §3 ProviderProfile: oura declares its own AUDITED pacing ceiling (250ms ≈
// 4 req/s, ~24% of Oura's documented 5000-req/5-min ceiling — a deliberate 4×
// margin; WI-1b). NOT a borrow of ChatGPT's 250ms (same number, independently
// derived from Oura's limit). See src/provider-profile.ts → ouraPacingProfile and
// docs/research/per-connector-rate-profiles-2026-06-13.md for the derivation.
const httpGovernor = createConnectorHttpGovernor({
	name: "oura",
	maxAttempts: 1,
	profile: ouraPacingProfile(),
});

/** Governor the walk actually sends through. Production always uses the paced
 *  module-level one; a test may substitute an unpaced governor so a two-page
 *  fixture does not have to wait out the real rate ceiling. The ceiling itself
 *  stays covered by `ouraPacingProfile()`'s own tests. */
type OuraHttpGovernor = Pick<ConnectorHttpGovernor, "request">;

interface OuraSleepSession {
	average_breath?: number | null;
	awake_time?: number | null;
	average_heart_rate?: number | null;
	average_hrv?: number | null;
	bedtime_end?: string | null;
	bedtime_start?: string | null;
	day: string;
	deep_sleep_duration?: number | null;
	efficiency?: number | null;
	id: string;
	latency?: number | null;
	light_sleep_duration?: number | null;
	lowest_heart_rate?: number | null;
	rem_sleep_duration?: number | null;
	restless_periods?: number | null;
	/** The night's temperature is part of its readiness, not of the sleep itself. */
	readiness?: { temperature_deviation?: number | null } | null;
	time_in_bed?: number | null;
	total_sleep_duration?: number | null;
	type?: string | null;
}

/**
 * GET /v2/usercollection/daily_sleep — the daily sleep-score aggregate,
 * distinct from the per-session /v2/usercollection/sleep document above. Its
 * `contributors` map and `score` are joined onto the sleep record by `day`
 * (see collectSleep) because a nightly sleep session and its daily score are
 * two separate v2 API resources sharing the same date key.
 */
interface OuraDailySleep {
	contributors?: Record<string, unknown>;
	day: string;
	id: string;
	score?: number | null;
	timestamp?: string | null;
}

interface OuraReadiness {
	contributors?: Record<string, unknown>;
	day: string;
	id: string;
	score?: number | null;
	temperature_deviation?: number | null;
	temperature_trend_deviation?: number | null;
	timestamp?: string | null;
}

interface OuraActivity {
	active_calories?: number | null;
	contributors?: Record<string, unknown>;
	day: string;
	equivalent_walking_distance?: number | null;
	high_activity_time?: number | null;
	id: string;
	inactivity_alerts?: number | null;
	low_activity_time?: number | null;
	medium_activity_time?: number | null;
	resting_time?: number | null;
	score?: number | null;
	sedentary_time?: number | null;
	steps?: number | null;
	target_calories?: number | null;
	total_calories?: number | null;
	timestamp?: string | null;
}

type OuraRow = OuraSleepSession | OuraDailySleep | OuraReadiness | OuraActivity;

interface OuraListResponse<T> {
	data: T[];
	next_token?: string | null;
}

interface OuraParams {
	end_date?: string;
	next_token?: string;
	start_date?: string;
}

interface OuraRawResponse {
	body: string;
	retryAfter?: string;
	status: number;
}

async function oura<T>(
	governor: OuraHttpGovernor,
	endpoint: string,
	token: string,
	params: OuraParams,
): Promise<OuraListResponse<T>> {
	const url = new URL(`${API}/${endpoint}`);
	for (const [k, v] of Object.entries(params)) {
		if (v !== undefined) {
			url.searchParams.set(k, v);
		}
	}
	// The governor honors Retry-After and retries 429/5xx inline through ONE
	// pre-flight send governor; terminal 429 exhaustion throws `oura_rate_limited`
	// (the runtime `retryablePattern` cross-run contract). The body is read once
	// per attempt (each attempt is a fresh fetch / fresh Response stream).
	const result = await governor.request<OuraRawResponse, OuraRawResponse>(
		async (): Promise<OuraRawResponse> => {
			const res = await fetch(url, {
				headers: { Authorization: `Bearer ${token}` },
			});
			const retryAfter = res.headers.get("retry-after");
			return {
				body: await res.text(),
				...(retryAfter === null ? {} : { retryAfter }),
				status: res.status,
			};
		},
		(rawResponse) => ({
			status: rawResponse.status,
			headers: { "retry-after": rawResponse.retryAfter },
			value: rawResponse,
		}),
	);
	const raw = result.value;
	if (raw.status === 401) {
		throw new Error("oura_auth_failed");
	}
	if (raw.status < 200 || raw.status >= 300) {
		throw new Error(
			`oura_http_${String(raw.status)}: ${raw.body.slice(0, 200)}`,
		);
	}
	return JSON.parse(raw.body) as OuraListResponse<T>;
}

/**
 * Page one Oura collection, starting either at the newest page or at a
 * saved `initialNextToken` from an earlier run that stopped at its page
 * budget. Exhausting the budget and receiving no `next_token` used to
 * produce a byte-identical return value, so a capped walk read as a
 * finished one. `truncated` plus the returned `nextToken` are what the
 * caller saves in the stream cursor so the next sync resumes exactly
 * where this walk stopped instead of re-reading the same prefix.
 */
async function fetchAll<T>(
	governor: OuraHttpGovernor,
	endpoint: string,
	token: string,
	startDate: string | null,
	maxPages: number,
	initialNextToken?: string,
): Promise<{
	rows: T[];
	truncated: boolean;
	nextToken: string | null;
	pagesFetched: number;
}> {
	const all: T[] = [];
	let nextToken: string | undefined = initialNextToken;
	const walk = await walkPagesWithCeiling({
		maxPages,
		fetchPage: async () => {
			const params: OuraParams = {};
			if (startDate) {
				params.start_date = startDate;
			}
			if (nextToken) {
				params.next_token = nextToken;
			}
			const json = await oura<T>(governor, endpoint, token, params);
			if (!Array.isArray(json?.data)) {
				throw new Error(
					`oura_invalid_page: ${endpoint} response must contain a data array`,
				);
			}
			all.push(...json.data);
			nextToken = json.next_token || undefined;
			return Boolean(nextToken);
		},
	});
	return {
		rows: all,
		truncated: walk.truncated,
		// A truncated walk's nextToken is the first unread page; an exhausted
		// walk has nothing left to resume.
		nextToken: walk.truncated ? (nextToken ?? null) : null,
		pagesFetched: walk.pagesFetched,
	};
}

/**
 * One unread tail of a paged walk: the first page a budget-stopped run did
 * not read, with the `start_date` that walk was using so the saved token is
 * replayed against the same query. Entries live in the stream's STATE
 * cursor next to `last_day`; a stream with entries still saved is
 * incomplete, and the entries are cleared only by a walk that reaches the
 * end of that tail. Record ids are unchanged across runs, so re-emitting a
 * boundary day on resume creates no duplicates downstream. A `next_token`
 * of null is a restart entry: the provider rejected the saved token, so
 * the tail is owed again from its saved `start_date` with no token, and
 * the stream stays incomplete until that restarted walk reaches its end.
 */
interface OuraResumeEntry {
	endpoint: string;
	next_token: string | null;
	start_date: string | null;
}

interface OuraStreamCursor {
	asked_from?: unknown;
	last_day?: string | null;
	resume?: unknown;
	sleep_join?: unknown;
	unread?: unknown;
}

/**
 * Days that a run left outside its requested range, `until` not included.
 * The interval may conservatively include days already saved. A later run
 * that asks for any of it starts there; ordinary overlap alone is not enough.
 */
interface UnreadDays {
	from: string;
	until: string;
}

/** Read the saved unread tails for a stream, ignoring anything malformed
 *  rather than replaying a token the connector did not save. */
function resumeEntries(
	state: Record<string, unknown>,
	stream: string,
): OuraResumeEntry[] {
	const cursor = state[stream] as OuraStreamCursor | undefined;
	if (!Array.isArray(cursor?.resume)) {
		return [];
	}
	const entries: OuraResumeEntry[] = [];
	for (const entry of cursor.resume) {
		if (typeof entry !== "object" || entry === null) {
			continue;
		}
		const {
			endpoint,
			next_token: nextToken,
			start_date: startDate,
		} = entry as Record<string, unknown>;
		if (
			typeof endpoint === "string" &&
			(nextToken === null ||
				(typeof nextToken === "string" && nextToken.length > 0)) &&
			(typeof startDate === "string" || startDate === null)
		) {
			entries.push({
				endpoint,
				next_token: nextToken,
				start_date: startDate,
			});
		}
	}
	return entries;
}

/**
 * One side of sleep's join read before the other side's tail arrived: daily
 * scores whose sessions may still sit in the unread session tail, and
 * sessions whose score may still sit in the unread daily_sleep tail. The
 * two resources need different numbers of pages (naps make sessions
 * outnumber daily documents), so one tail routinely finishes a sync or
 * more before the other; without carrying the unmatched side in the
 * cursor, the finished side's rows are discarded and the later tail joins
 * against nothing, leaving those nights' scores permanently null.
 */
interface OuraSleepJoin {
	daily_sleep?: OuraDailySleep[];
	sessions?: OuraSleepSession[];
}

/** Read the saved unmatched join rows, ignoring anything malformed. */
function sleepJoinEntries(state: Record<string, unknown>): {
	daily_sleep: OuraDailySleep[];
	sessions: OuraSleepSession[];
} {
	const cursor = state.sleep as OuraStreamCursor | undefined;
	const join = cursor?.sleep_join;
	if (typeof join !== "object" || join === null) {
		return { daily_sleep: [], sessions: [] };
	}
	const { daily_sleep: daily, sessions } = join as Record<string, unknown>;
	const rows = <T extends { day: string; id: string }>(value: unknown): T[] =>
		Array.isArray(value)
			? value.filter(
					(entry): entry is T =>
						typeof entry === "object" &&
						entry !== null &&
						typeof (entry as Record<string, unknown>).id === "string" &&
						typeof (entry as Record<string, unknown>).day === "string",
				)
			: [];
	return {
		daily_sleep: rows<OuraDailySleep>(daily),
		sessions: rows<OuraSleepSession>(sessions),
	};
}

/** The STATE cursor for a stream: `last_day` and `asked_from` always, plus
 *  the unread tails (and, for sleep, the unmatched join rows) while any
 *  history is still owed, plus the days a narrower range left out.
 *  `asked_from` is the first day Oura was asked for: HISTORY_START, or the
 *  person's start date. Earlier versions named no first day and wrote no such
 *  field, which is how `owedDays` knows their states. */
function streamCursor(
	askedFrom: string,
	lastDay: string | null,
	resume: readonly OuraResumeEntry[],
	unread: UnreadDays | undefined,
	sleepJoin?: OuraSleepJoin,
): {
	asked_from: string;
	last_day: string | null;
	resume?: OuraResumeEntry[];
	sleep_join?: OuraSleepJoin;
	unread?: UnreadDays;
} {
	return {
		asked_from: askedFrom,
		last_day: lastDay,
		...(unread ? { unread } : {}),
		...(resume.length > 0 ? { resume: [...resume] } : {}),
		...(sleepJoin &&
		((sleepJoin.daily_sleep?.length ?? 0) > 0 ||
			(sleepJoin.sessions?.length ?? 0) > 0)
			? { sleep_join: sleepJoin }
			: {}),
	};
}

interface EndpointWalk<T> {
	resume: OuraResumeEntry[];
	rows: T[];
	/** Newest day any remaining tail may contain; null when not proven. */
	owedThrough: string | null | undefined;
}

function oldestDay(rows: readonly OuraRow[]): string | null {
	if (rows.some(({ day }) => dayBefore(day) !== day)) return null;
	return rows.reduce<string | null>(
		(oldest, row) => (oldest === null || row.day < oldest ? row.day : oldest),
		null,
	);
}

function mergeOwedThrough(
	a: string | null | undefined,
	b: string | null | undefined,
): string | null | undefined {
	if (a === null || b === null) return null;
	if (a === undefined) return b;
	if (b === undefined) return a;
	return a > b ? a : b;
}

/**
 * Spend a run's page budget on one endpoint: new data first, then the
 * unread tails saved by earlier runs, oldest saved tail last. The fresh
 * walk is capped one page short of the budget while a tail is waiting (for
 * any budget of at least two pages), so a long history always makes
 * progress on its tail each sync instead of new data starving it. A fresh
 * walk that itself stops at the budget saves its own tail ahead of the
 * older ones, and the stream stays incomplete until every tail is read to
 * its end.
 */
async function walkEndpoint<T extends OuraRow>(args: {
	endpoint: string;
	governor: OuraHttpGovernor;
	maxPages: number;
	pending: readonly OuraResumeEntry[];
	/** False when a tail is saved but no day has been seen yet, unless
	 *  previously excluded days are now requested. */
	readFresh: boolean;
	startDate: string;
	token: string;
}): Promise<EndpointWalk<T>> {
	const { endpoint, governor, maxPages, pending, readFresh, startDate, token } =
		args;
	const rows: T[] = [];
	const resume: OuraResumeEntry[] = [];
	// Fresh results are the current observation. A saved token can
	// represent an older view; don't let an overlapping tail overwrite a
	// corrected value just fetched from the top. Daily sleep joins by day.
	const seen = new Set<string>();
	const addRows = (incoming: readonly T[]) => {
		for (const row of incoming) {
			const key = endpoint === "daily_sleep" ? row.day : row.id;
			if (seen.has(key)) continue;
			seen.add(key);
			rows.push(row);
		}
	};
	let budget = maxPages;
	let freshThrough: string | null | undefined;

	if (readFresh) {
		const freshBudget =
			pending.length > 0 && maxPages > 1 ? maxPages - 1 : maxPages;
		const fresh = await fetchAll<T>(
			governor,
			endpoint,
			token,
			startDate,
			freshBudget,
		);
		addRows(fresh.rows);
		budget -= fresh.pagesFetched;
		if (fresh.truncated && fresh.nextToken) {
			freshThrough = oldestDay(fresh.rows);
			resume.push({
				endpoint,
				next_token: fresh.nextToken,
				start_date: startDate,
			});
		}
	}

	const resumed = await resumePending<T>({
		endpoint,
		governor,
		budget,
		pending,
		token,
	});
	addRows(resumed.rows);
	resume.push(...resumed.resume);
	return {
		rows,
		resume,
		owedThrough: mergeOwedThrough(freshThrough, resumed.owedThrough),
	};
}

/** A saved page position the provider no longer accepts. Only a request
 *  validation failure (400/422) on a walk that carried the saved token
 *  counts: auth (401, surfaced as `oura_auth_failed`), rate limiting,
 *  server and network failures keep failing as before, so a transient
 *  outage never discards a still-valid saved position. */
function isRejectedResumeToken(error: unknown): boolean {
	return (
		error instanceof Error && /^oura_http_(?:400|422):/.test(error.message)
	);
}

/** Resume saved tails in order until the budget runs out; tails the budget
 *  never reaches stay saved untouched for the next sync. If the provider
 *  rejects a saved token, that entry is replaced with a restart from its
 *  saved `start_date` (no token) instead of throwing: the fresh walk's
 *  rows already read this run are kept by the caller, the stream stays
 *  incomplete, and the next sync re-reads that stretch from its start
 *  rather than retrying the dead token forever. Rows read from the tail
 *  before the rejection are not emitted; the restart re-reads them under
 *  their stable ids. */
async function resumePending<T extends OuraRow>(args: {
	budget: number;
	endpoint: string;
	governor: OuraHttpGovernor;
	pending: readonly OuraResumeEntry[];
	token: string;
}): Promise<EndpointWalk<T>> {
	const { budget, endpoint, governor, pending, token } = args;
	const [head, ...rest] = pending;
	if (!head || budget < 1) {
		return {
			rows: [],
			resume: [...pending],
			owedThrough: pending.length > 0 ? null : undefined,
		};
	}
	// A saved page position is replayed with the query it came from. A tail that
	// starts over is a new query, so it names its first day.
	const startDate =
		head.start_date ?? (head.next_token === null ? HISTORY_START : null);
	let fetched: Awaited<ReturnType<typeof fetchAll<T>>>;
	try {
		fetched = await fetchAll<T>(
			governor,
			endpoint,
			token,
			startDate,
			budget,
			head.next_token ?? undefined,
		);
	} catch (error) {
		if (head.next_token !== null && isRejectedResumeToken(error)) {
			return {
				rows: [],
				owedThrough: null,
				resume: [
					{ endpoint, next_token: null, start_date: head.start_date },
					...rest,
				],
			};
		}
		throw error;
	}
	if (fetched.truncated) {
		return {
			rows: fetched.rows,
			owedThrough: rest.length > 0 ? null : oldestDay(fetched.rows),
			resume: [
				{
					endpoint,
					next_token: fetched.nextToken ?? head.next_token,
					start_date: startDate,
				},
				...rest,
			],
		};
	}
	const tail = await resumePending<T>({
		budget: budget - fetched.pagesFetched,
		endpoint,
		governor,
		pending: rest,
		token,
	});
	return {
		rows: [...fetched.rows, ...tail.rows],
		resume: tail.resume,
		owedThrough: tail.owedThrough,
	};
}

/**
 * `dailySleep` is the same day's /v2/usercollection/daily_sleep document, when
 * one was fetched and matched by day (see collectSleep) — absent for a day
 * whose daily_sleep document is missing or unmatched, which contributes
 * `sleep_score: null` / `contributors: {}` rather than failing the record.
 */
function sleepRecord(
	s: OuraSleepSession,
	dailySleep: OuraDailySleep | undefined,
): RecordData {
	return {
		record_type: "sleep_session",
		id: s.id,
		day: s.day,
		bedtime_start: s.bedtime_start ?? null,
		bedtime_end: s.bedtime_end ?? null,
		total_sleep_duration: s.total_sleep_duration ?? null,
		rem_sleep_duration: s.rem_sleep_duration ?? null,
		deep_sleep_duration: s.deep_sleep_duration ?? null,
		light_sleep_duration: s.light_sleep_duration ?? null,
		efficiency: s.efficiency ?? null,
		latency: s.latency ?? null,
		average_heart_rate: s.average_heart_rate ?? null,
		lowest_heart_rate: s.lowest_heart_rate ?? null,
		average_hrv: s.average_hrv ?? null,
		temperature_delta: s.readiness?.temperature_deviation ?? null,
		sleep_score: dailySleep?.score ?? null,
		daily_sleep_id: dailySleep?.id ?? null,
		daily_sleep_timestamp: dailySleep?.timestamp ?? null,
		awake_time: s.awake_time ?? null,
		average_breath: s.average_breath ?? null,
		restless_periods: s.restless_periods ?? null,
		time_in_bed: s.time_in_bed ?? null,
		type: s.type ?? null,
		contributors: dailySleep?.contributors ?? {},
	};
}

function readinessRecord(r: OuraReadiness): RecordData {
	return {
		id: r.id,
		day: r.day,
		score: r.score ?? null,
		timestamp: r.timestamp ?? null,
		temperature_deviation: r.temperature_deviation ?? null,
		temperature_trend_deviation: r.temperature_trend_deviation ?? null,
		contributors: r.contributors ?? {},
	};
}

function activityRecord(a: OuraActivity): RecordData {
	return {
		id: a.id,
		day: a.day,
		score: a.score ?? null,
		timestamp: a.timestamp ?? null,
		active_calories: a.active_calories ?? null,
		total_calories: a.total_calories ?? null,
		steps: a.steps ?? null,
		target_calories: a.target_calories ?? null,
		equivalent_walking_distance: a.equivalent_walking_distance ?? null,
		high_activity_time: a.high_activity_time ?? null,
		medium_activity_time: a.medium_activity_time ?? null,
		low_activity_time: a.low_activity_time ?? null,
		sedentary_time: a.sedentary_time ?? null,
		resting_time: a.resting_time ?? null,
		inactivity_alerts: a.inactivity_alerts ?? null,
		contributors: a.contributors ?? {},
	};
}

interface StreamConfig<T extends OuraRow> {
	endpoint: string;
	streamName: string;
	toRecord: (row: T) => RecordData;
}

interface RunStreamArgs<T extends OuraRow> {
	config: StreamConfig<T>;
	emit: CollectContext["emit"];
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	governor: OuraHttpGovernor;
	/** Per-run page budget for this walk. Injectable so a test can reach
	 *  the budget-stopped exit with a two-page fixture instead of 100 real pages. */
	maxPages: number;
	progress: (message: string, extra?: { stream?: string }) => Promise<void>;
	reportStreamFailure: CollectContext["reportStreamFailure"];
	requested: Requested;
	state: Record<string, unknown>;
	token: string;
}

/** The first Oura ring shipped in 2015. Oura's API description documents no
 *  default for `start_date`, so a walk always names the day it starts from. */
const HISTORY_START = "2015-01-01";

/**
 * A ring keeps its days until it next meets the phone, so a day can reach
 * Oura long after a sync has read past it. Every sync reads again at least as
 * many days before its saved position as a ring can store. Oura Ring 5 stores
 * up to three days, Ring 4 and Gen3 up to seven:
 * https://support.ouraring.com/hc/en-us/articles/360025428394-Product-Safety-Use
 * Rings before Gen3 are reported to store up to six weeks; Oura's page for
 * them is no longer readable, so the longer number is used. It also covers
 * nights Oura or the wearer corrects later.
 */
const OVERLAP_DAYS = 6 * 7 + 1;

const DAY_MS = 86_400_000;

type Requested = Map<
	string,
	{ time_range?: { since?: string; until?: string } }
>;

const dayBefore = (day: string | null | undefined, days = 0): string | null => {
	const time = Date.parse(day ?? "") - days * DAY_MS;
	return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
};

function unreadDays(value: unknown): UnreadDays | undefined {
	const { from, until } = (value ?? {}) as Record<string, unknown>;
	return typeof from === "string" &&
		typeof until === "string" &&
		dayBefore(from) === from &&
		dayBefore(until) === until &&
		from < until
		? { from, until }
		: undefined;
}

/** Merge owed ranges conservatively rather than discarding a disjoint side. */
function mergeUnread(ranges: readonly UnreadDays[]): UnreadDays | undefined {
	const [first, ...rest] = ranges.filter(({ from, until }) => from < until);
	return (
		first &&
		rest.reduce(
			(all, days) => ({
				from: days.from < all.from ? days.from : all.from,
				until: days.until > all.until ? days.until : all.until,
			}),
			first,
		)
	);
}

/**
 * True for the state of an earlier version. It asked for no first day on its
 * first sync, so its `last_day` does not prove that older days were read.
 */
const fromEarlierVersion = (cursor: OuraStreamCursor | undefined): boolean =>
	Boolean(cursor?.last_day) && typeof cursor?.asked_from !== "string";

/** The days a saved state leaves unread, also those an earlier version may have left out. */
function owedDays(
	cursor: OuraStreamCursor | undefined,
): UnreadDays | undefined {
	const noted = unreadDays(cursor?.unread);
	const lastDay = dayBefore(cursor?.last_day);
	return mergeUnread([
		...(noted ? [noted] : []),
		...(lastDay !== null && fromEarlierVersion(cursor)
			? [{ from: HISTORY_START, until: lastDay }]
			: []),
	]);
}

/** The first day asked for so far: a later sync that starts nearer to today does not change it. */
function askedFrom(
	cursor: OuraStreamCursor | undefined,
	startDate: string,
): string {
	const before = cursor?.asked_from;
	return typeof before === "string" && before < startDate ? before : startDate;
}

/** Plan a fresh walk and retain either side of existing debt outside this range. */
function planRead(
	state: Record<string, unknown>,
	requested: Requested,
	stream: string,
): { startDate: string; unread: UnreadDays | undefined; revisit: boolean } {
	const cursor = state[stream] as OuraStreamCursor | undefined;
	const range = requested.get(stream)?.time_range;
	const since = dayBefore(range?.since);
	const until = dayBefore(range?.until);
	const skipped = owedDays(cursor);
	let start = dayBefore(cursor?.last_day, OVERLAP_DAYS) ?? HISTORY_START;
	const revisit = Boolean(
		skipped &&
			(since === null || since < skipped.until) &&
			(until === null || until > skipped.from),
	);
	if (revisit && skipped && skipped.from < start) start = skipped.from;

	const left: UnreadDays[] = [];
	if (since !== null) {
		// A saved tail reads on in its own range, whose earlier days are not saved now.
		const tails = resumeEntries(state, stream).map(
			(entry) => entry.start_date ?? HISTORY_START,
		);
		left.push(
			...[start, ...tails]
				.filter((from) => from < since)
				.map((from) => ({ from, until: since })),
		);
	}
	if (skipped) {
		if (since !== null && skipped.from < since) {
			left.push({
				from: skipped.from,
				until: skipped.until < since ? skipped.until : since,
			});
		}
		if (until !== null && skipped.until > until) {
			left.push({
				from: skipped.from > until ? skipped.from : until,
				until: skipped.until,
			});
		}
	}
	return {
		startDate: since !== null && since > start ? since : start,
		unread: mergeUnread(left),
		revisit,
	};
}

/**
 * A page token may be consumed under a narrower date range. Record the
 * excluded days before saving that position, including the supporting sleep
 * rows not yet emitted by the join. When no fresh walk ran, keep old debt.
 */
function unreadAfterWalk(
	state: Record<string, unknown>,
	requested: Requested,
	stream: string,
	planned: UnreadDays | undefined,
	rows: readonly OuraRow[],
	readFresh: boolean,
): UnreadDays | undefined {
	const range = requested.get(stream)?.time_range;
	const since = dayBefore(range?.since);
	const until = dayBefore(range?.until);
	const previous = owedDays(state[stream] as OuraStreamCursor | undefined);
	const ranges: UnreadDays[] = planned ? [planned] : [];
	if (!readFresh && previous) ranges.push(previous);
	for (const { day } of rows) {
		if (dayBefore(day) !== day) continue;
		if (since !== null && day < since) ranges.push({ from: day, until: since });
		if (until !== null && day >= until) {
			const nextDay = dayBefore(day, -1);
			if (nextDay) ranges.push({ from: until, until: nextDay });
		}
	}
	return mergeUnread(ranges);
}

/**
 * The newest day read so far. A day after the requested range does not count: the runtime does not
 * save it, so the next run has to read it.
 */
function newestDay(
	rows: readonly OuraRow[],
	before: string | null,
	requested: Requested,
	stream: string,
): string | null {
	const until = dayBefore(requested.get(stream)?.time_range?.until);
	return rows.reduce(
		(newest, { day }) =>
			day && (!newest || day > newest) && (until === null || day < until)
				? day
				: newest,
		before,
	);
}

function accountWide(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.message === "oura_auth_failed" ||
			error.message === "oura_rate_limited")
	);
}

async function reportUnreadStream(
	{
		emit,
		reportStreamFailure,
	}: Pick<RunStreamArgs<OuraRow>, "emit" | "reportStreamFailure">,
	stream: string,
	message: string,
	error: unknown,
): Promise<void> {
	if (accountWide(error)) throw error;
	const detail = error instanceof Error ? error.message : String(error);
	const retryable =
		error instanceof RetryExhaustedError ||
		error instanceof SyntaxError ||
		/^(?:oura_http_5[0-9]{2}:|oura_invalid_page:)/.test(detail) ||
		RETRYABLE_ERROR_PATTERN.test(detail);
	if (reportStreamFailure) {
		await reportStreamFailure(stream, message, { retryable });
		return;
	}
	await emit({
		type: "SKIP_RESULT",
		stream,
		reason: "stream_collection_failed",
		message,
		recovery_hint: { action: "retry_by_runtime", retryable },
	});
}

/**
 * What a run says when it leaves older pages. The STATE sent with it lists them in `resume`; without
 * the `continuation` in both forms, the app would drop that position and read the same pages again.
 */
function olderPagesNotice(
	stream: string,
	resume: readonly OuraResumeEntry[],
	maxPages: number,
	read: number,
): EmittedMessage {
	const message =
		"Some of your older Oura history is still being collected and will continue on the next sync.";
	const diagnostics = {
		page_limit: maxPages,
		total_seen: read,
		unread_pages: 1,
	};
	if (resume.every((entry) => entry.next_token !== null)) {
		return moreToCome({
			stream,
			reason: "oura_history_deferred",
			message,
			boundary: "days",
			positionSaved: true,
			read,
			diagnostics,
		});
	}
	// Oura refused a saved page, so pages read before are read again from their first day.
	return {
		type: "SKIP_RESULT",
		stream,
		reason: "older_pages_deferred_page_budget",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message,
		diagnostics,
		continuation: {
			boundary: "days",
			considered: read + 1,
			covered: read,
			owner: "runtime",
			remaining: true,
			slice_start: 0,
			slice_end: read,
		},
	};
}

async function runStream<T extends OuraRow>(
	args: RunStreamArgs<T>,
): Promise<void> {
	const {
		config,
		token,
		state,
		requested,
		emit,
		emitRecord,
		progress,
		maxPages,
		governor,
	} = args;
	const { streamName, endpoint, toRecord } = config;
	await progress(`Fetching ${streamName}`, { stream: streamName });
	const { startDate, unread, revisit } = planRead(state, requested, streamName);
	const streamState = state[streamName] as OuraStreamCursor | undefined;
	const priorDay: string | null = streamState?.last_day || null;
	const pending = resumeEntries(state, streamName).filter(
		(entry) => entry.endpoint === endpoint,
	);
	const readFresh = pending.length === 0 || priorDay !== null || revisit;
	let walked: EndpointWalk<T>;
	try {
		walked = await walkEndpoint<T>({
			endpoint,
			governor,
			maxPages,
			pending,
			readFresh,
			startDate,
			token,
		});
	} catch (error) {
		await reportUnreadStream(
			args,
			streamName,
			`Could not read Oura ${streamName}`,
			error,
		);
		return;
	}
	const { rows, resume } = walked;
	for (const row of rows) await emitRecord(streamName, toRecord(row));

	if (resume.length > 0) {
		// History is still owed: disclose the stream as incomplete and let the
		// runtime retry it, with the unread tail saved in STATE below so the
		// next sync resumes instead of re-reading this run's pages.
		await emit(olderPagesNotice(streamName, resume, maxPages, rows.length));
	}

	await emit({
		type: "STATE",
		stream: streamName,
		// The next run reads new data from shortly before `last_day`. It may advance
		// past unread older pages only because those pages' tokens are saved in
		// `resume`; without them, advancing would skip days never read.
		cursor: streamCursor(
			askedFrom(streamState, startDate),
			newestDay(rows, priorDay, requested, streamName),
			resume,
			unreadAfterWalk(state, requested, streamName, unread, rows, readFresh),
		),
	});
}

/**
 * `sleep` joins two v2 API resources by `day`: /usercollection/sleep (the
 * per-session document — bedtime, durations, average_breath,
 * restless_periods, time_in_bed, type) and /usercollection/daily_sleep (the
 * daily score + contributors aggregate). Oura can emit more than one sleep
 * session for a day (naps); every session for a day is joined against that
 * same day's single daily_sleep document. The daily_sleep walk shares the
 * sleep stream's own cursor/truncation state (`state.sleep`) rather than a
 * separate `state.daily_sleep`, since daily_sleep is sleep's supporting
 * fetch, not an independently-requestable stream.
 */
async function collectSleep(
	args: Omit<RunStreamArgs<OuraSleepSession>, "config">,
): Promise<void> {
	const {
		token,
		state,
		requested,
		emit,
		emitRecord,
		progress,
		maxPages,
		governor,
	} = args;
	const streamName = "sleep";
	await progress(`Fetching ${streamName}`, { stream: streamName });
	const { startDate, unread, revisit } = planRead(state, requested, streamName);
	const streamState = state[streamName] as OuraStreamCursor | undefined;
	const priorDay: string | null = streamState?.last_day || null;
	const pending = resumeEntries(state, streamName);
	const sessionPending = pending.filter((entry) => entry.endpoint === "sleep");
	const dailyPending = pending.filter(
		(entry) => entry.endpoint === "daily_sleep",
	);
	const savedJoin = sleepJoinEntries(state);
	// Each endpoint reads new data first, then resumes its own saved tail.
	// With a tail saved but no day seen yet, neither endpoint can tell new
	// data from the tail's own walk, so both go straight to resuming unless
	// previously excluded days are now requested.
	const readFresh = pending.length === 0 || priorDay !== null || revisit;

	const [sessionWalk, dailyWalk] = await Promise.allSettled([
		walkEndpoint<OuraSleepSession>({
			endpoint: "sleep",
			governor,
			maxPages,
			pending: sessionPending,
			readFresh,
			startDate,
			token,
		}),
		walkEndpoint<OuraDailySleep>({
			endpoint: "daily_sleep",
			governor,
			maxPages,
			pending: dailyPending,
			readFresh,
			startDate,
			token,
		}),
	]);
	// Both requests are already in flight. Do not let one stream-local
	// failure hide an account-wide result from the other sleep resource.
	for (const walk of [sessionWalk, dailyWalk]) {
		if (walk.status === "rejected" && accountWide(walk.reason))
			throw walk.reason;
	}
	if (sessionWalk.status === "rejected") {
		await reportUnreadStream(
			args,
			streamName,
			"Could not read Oura sleep sessions",
			sessionWalk.reason,
		);
		return;
	}
	if (dailyWalk.status === "rejected") {
		await reportUnreadStream(
			args,
			streamName,
			"Could not read Oura daily sleep scores",
			dailyWalk.reason,
		);
		return;
	}
	const sessions = sessionWalk.value;
	const dailySleep = dailyWalk.value;
	const resume = [...sessions.resume, ...dailySleep.resume];

	// Join against this run's rows plus the unmatched rows saved by earlier
	// runs: the two tails finish in different syncs whenever the resources
	// need different numbers of pages, and neither side is re-read once its
	// tail exhausts (the fresh walk starts near last_day), so a score or a
	// session read in an earlier sync only survives in the cursor.
	const dailySleepByDay = new Map<string, OuraDailySleep>();
	for (const d of [...savedJoin.daily_sleep, ...dailySleep.rows]) {
		dailySleepByDay.set(d.day, d);
	}
	const sessionsById = new Map<string, OuraSleepSession>();
	for (const row of [...savedJoin.sessions, ...sessions.rows]) {
		sessionsById.set(row.id, row);
	}

	// Emit a session once it is joined, or when the daily walk is complete.
	// While a daily tail is owed, unmatched sessions stay in the cursor.
	// Keep daily rows for every still-owed session tail, not merely the
	// oldest row in the union of fresh and resumed walks. An unread fresh
	// tail can contain more recent days than the oldest resumed tail.
	// If a tail was not reached or restarted, its upper day is unknown;
	// conservatively hold the scores until the remaining tails are read.
	// Excluded rows are represented by unread days instead of copying them
	// into the join cursor under the narrower request.
	const range = requested.get(streamName)?.time_range;
	const since = dayBefore(range?.since);
	const until = dayBefore(range?.until);
	const inRange = ({ day }: OuraRow) =>
		(since === null || day >= since) && (until === null || day < until);
	const dailyOwed = dailySleep.resume.length > 0;
	const sessionsOwed = sessions.resume.length > 0;
	const heldSessions: OuraSleepSession[] = [];
	for (const row of sessionsById.values()) {
		const daily = dailySleepByDay.get(row.day);
		if (!daily && dailyOwed) {
			if (inRange(row)) heldSessions.push(row);
			continue;
		}
		await emitRecord(streamName, sleepRecord(row, daily));
	}
	const heldDaily = sessionsOwed
		? [...dailySleepByDay.values()].filter(
				(row) =>
					inRange(row) &&
					(sessions.owedThrough == null || row.day <= sessions.owedThrough),
			)
		: [];
	const sleepJoin: OuraSleepJoin = {
		...(heldDaily.length > 0 ? { daily_sleep: heldDaily } : {}),
		...(heldSessions.length > 0 ? { sessions: heldSessions } : {}),
	};

	if (resume.length > 0) {
		await emit(
			olderPagesNotice(streamName, resume, maxPages, sessions.rows.length),
		);
	}

	await emit({
		type: "STATE",
		stream: streamName,
		cursor: streamCursor(
			askedFrom(streamState, startDate),
			newestDay([...sessionsById.values()], priorDay, requested, streamName),
			resume,
			unreadAfterWalk(
				state,
				requested,
				streamName,
				unread,
				[...sessionsById.values(), ...dailySleepByDay.values()],
				readFresh,
			),
			sleepJoin,
		),
	});
}

export interface OuraCollectOptions {
	/** @see OuraHttpGovernor */
	readonly httpGovernor?: OuraHttpGovernor;
	/** Per-run page budget for each stream's walk. Injectable so a test can
	 *  reach the budget-stopped exit with a two-page fixture. */
	readonly maxPages?: number;
}

export async function collectOura(
	ctx: CollectContext,
	options: OuraCollectOptions = {},
): Promise<void> {
	const { requested, credentials, emit, emitRecord, progress } = ctx;
	// The saved position still comes with a full refresh, which reads without it.
	const state = ctx.collectionMode === "full_refresh" ? {} : ctx.state;
	const maxPages = options.maxPages ?? PAGES_PER_RUN;
	const governor = options.httpGovernor ?? httpGovernor;
	const token = credentials.OURA_PERSONAL_ACCESS_TOKEN;
	if (!token) {
		throw new Error("oura_auth_failed");
	}

	const readsOlderDays = ["sleep", "readiness", "activity"].some(
		(stream) =>
			requested.has(stream) &&
			fromEarlierVersion(state[stream] as OuraStreamCursor | undefined) &&
			planRead(state, requested, stream).revisit,
	);
	if (readsOlderDays)
		await progress(
			"This sync also reads older Oura days that an earlier version may have left out.",
		);

	if (requested.has("sleep")) {
		await collectSleep({
			token,
			state,
			requested,
			emit,
			emitRecord,
			progress,
			reportStreamFailure: ctx.reportStreamFailure,
			maxPages,
			governor,
		});
	}

	if (requested.has("readiness")) {
		await runStream<OuraReadiness>({
			config: {
				streamName: "readiness",
				endpoint: "daily_readiness",
				toRecord: readinessRecord,
			},
			token,
			state,
			requested,
			emit,
			emitRecord,
			progress,
			reportStreamFailure: ctx.reportStreamFailure,
			maxPages,
			governor,
		});
	}

	if (requested.has("activity")) {
		await runStream<OuraActivity>({
			config: {
				streamName: "activity",
				endpoint: "daily_activity",
				toRecord: activityRecord,
			},
			token,
			state,
			requested,
			emit,
			emitRecord,
			progress,
			reportStreamFailure: ctx.reportStreamFailure,
			maxPages,
			governor,
		});
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "oura",
		validateRecord,
		retryablePattern: RETRYABLE_ERROR_PATTERN,
		auth: { kind: "env", required: ["OURA_PERSONAL_ACCESS_TOKEN"] },
		collect: (ctx) => collectOura(ctx),
	});
}
