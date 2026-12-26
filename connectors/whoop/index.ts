#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	type EmittedMessage,
	type EnsureSessionArgs,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	planRead,
	type ReadPlan,
	type ReadSince,
} from "../../packages/polyfill-connectors/src/start-date.ts";
import {
	bodyRecord,
	cycleRecord,
	parseBootstrapResponse,
	profileRecord,
	recoveryRecord,
	sleepRecords,
	workoutRecords,
} from "./parsers.ts";
import {
	sourceCycleSchema,
	sourceRecoverySchema,
	sourceSleepSchema,
	sourceWorkoutSchema,
	validateRecord,
} from "./schemas.ts";
import type { WhoopBootstrap, WhoopFetchResult } from "./types.ts";

const API_BASE = "https://api.prod.whoop.com";
const APP_URL = "https://app.whoop.com";
const BOOTSTRAP_PATH = "/users-service/v2/bootstrap?apiVersion=7";
const HISTORY_FALLBACK = "2015-09-01T00:00:00.000Z";
const WINDOW_DAYS = 200;
// Each run reads again at least as many days as the device can store, so nights
// and workouts that reach WHOOP late are still found. WHOOP: the device "stores
// up to 14 days of unsynced data"
// (https://support.whoop.com/s/article/Why-is-my-WHOOP-Catching-Up); one more
// day covers the cycle that was under way when the device went out of reach.
const OVERLAP_DAYS = 14 + 1;
/** How long a night without a score is read again. */
const PENDING_SCORE_DAYS = 60;
const MAX_WINDOWS = 40;
const DAY_MS = 86_400_000;
const AGGREGATE_STREAMS = [
	"cycles",
	"recoveries",
	"sleeps",
	"workouts",
] as const;

export type WhoopFetch = (path: string) => Promise<WhoopFetchResult>;

interface CollectWhoopArgs {
	collectionMode?: BrowserCollectContext["collectionMode"];
	emit: (message: EmittedMessage) => Promise<void>;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	isRecordSelected?: BrowserCollectContext["isRecordSelected"];
	fetchPath: WhoopFetch;
	now: Date;
	requested: ReadonlySet<string>;
	/** The start date asked for, for each stream that has one. */
	startDates?: ReadonlyMap<string, string>;
	state: Record<string, unknown>;
}

function decodeJsonResponse(status: number, text: string): WhoopFetchResult {
	try {
		return { status, json: JSON.parse(text) as unknown };
	} catch {
		return { status, json: null, invalidJson: true };
	}
}

export function makeWhoopPageFetch(page: Page): WhoopFetch {
	// The token source (0 cookie, 1 whoop.security.accessToken, 2 Cognito) that
	// last answered with a 2xx. The page body tries it first, so a run whose
	// cookie token is refused pays the 401 once, not on every request.
	let preferredSource: number | null = null;
	return async (path: string): Promise<WhoopFetchResult> => {
		const { source, ...result } = await page.evaluate(
			async ({
				apiBase,
				requestPath,
				preferredSource,
			}): Promise<{
				invalidJson?: boolean;
				json: unknown;
				source?: number;
				status: number;
			}> => {
				// The web app's own access token, read and used here and never
				// returned. WHOOP's web app (whoop-web 5.1.10, app.whoop.com
				// assets/shared.js WhoopAuth.putState) writes the token it got from
				// the login response to both the `whoop-auth-token` cookie (domain
				// .whoop.com, raw value, its own Cookies.put: no encodeURIComponent)
				// and localStorage `whoop.security.accessToken` (angular-local-storage
				// with prefix "whoop", which may JSON-quote a string). Its readState
				// takes the localStorage value first and the cookie second; its API
				// interceptor then sends `bearer ` + that token, as here. The cookie
				// is read first here: the sign-in on id.whoop.com hands the session
				// over in .whoop.com cookies (clearState also removes
				// whoop-auth-refresh-token and whoop-auth-expiry cookies that putState
				// never writes), so right after sign-in the cookie is the one store
				// known to hold a token; after putState both hold the same value.
				// When the stores disagree and the first token is refused with a
				// 401, the next distinct one is tried once in the same call: on the
				// remote surface, fresh sign-ins whose cookie was accepted still got
				// a 401 on the first read, and the other store is where the app
				// itself would have looked. URL-decoding and unquoting are
				// defensive: a JWT is unchanged by either, and a quoted localStorage
				// string needs the quotes gone. The Cognito key is kept last for
				// sessions written by older builds of the app; the current bundle
				// has no such key. (No named helper here: this body is serialized
				// into the page, where a transpiler's name helper would not exist.)
				const candidates: Array<{ source: number; value: string }> = [];
				try {
					const cookiePrefix = "whoop-auth-token=";
					const authCookie = document.cookie
						.split(";")
						.map((cookie) => cookie.trim())
						.find((cookie) => cookie.startsWith(cookiePrefix));
					for (let source = 0; source < 3; source += 1) {
						let raw: string | null | undefined;
						try {
							if (source === 0) {
								raw = authCookie?.slice(cookiePrefix.length);
							} else if (source === 1) {
								raw = localStorage.getItem("whoop.security.accessToken");
							} else {
								const cognitoKey = Object.keys(localStorage).find(
									(key) =>
										key.startsWith("CognitoIdentityServiceProvider.") &&
										key.endsWith(".accessToken"),
								);
								raw = cognitoKey ? localStorage.getItem(cognitoKey) : null;
							}
						} catch {
							// A store that cannot be read (storage disabled for the
							// origin) gives no token; the others still count.
							continue;
						}
						if (!raw) continue;
						let value = raw;
						try {
							value = decodeURIComponent(value);
						} catch {
							// Not URL-encoded after all: use it as it is.
						}
						if (value.startsWith('"')) {
							try {
								const parsed: unknown = JSON.parse(value);
								value = typeof parsed === "string" ? parsed : "";
							} catch {
								value = "";
							}
						}
						value = value.trim();
						if (value && !candidates.some((c) => c.value === value)) {
							candidates.push({ source, value });
						}
					}
				} catch {
					return { status: 401, json: null };
				}
				// The source that answered the previous read goes first.
				const preferredIndex = candidates.findIndex(
					(c) => c.source === preferredSource,
				);
				if (preferredIndex > 0) {
					candidates.unshift(...candidates.splice(preferredIndex, 1));
				}
				const first = candidates[0];
				if (!first) {
					return { status: 401, json: null };
				}
				const second = candidates[1];
				const url = `${apiBase}${requestPath}`;
				let attempt = first;
				let response: Response;
				try {
					// No cookies: the bearer token is the sign-in. With them the
					// request headers can pass the API's size limit, and it then
					// answers 431 without CORS headers: a failed fetch here.
					response = await fetch(url, {
						credentials: "omit",
						headers: {
							accept: "application/json",
							authorization: `bearer ${attempt.value}`,
						},
					});
				} catch {
					return { status: 0, json: null };
				}
				if (response.status === 401 && second) {
					// One retry with the next distinct token; a failed retry keeps
					// the 401 it was answering.
					try {
						const retry = await fetch(url, {
							credentials: "omit",
							headers: {
								accept: "application/json",
								authorization: `bearer ${second.value}`,
							},
						});
						attempt = second;
						response = retry;
					} catch {
						// The first answer stands.
					}
				}
				const text = await response.text();
				try {
					return {
						status: response.status,
						json: JSON.parse(text) as unknown,
						source: attempt.source,
					};
				} catch {
					return {
						status: response.status,
						json: null,
						invalidJson: true,
						source: attempt.source,
					};
				}
			},
			{ apiBase: API_BASE, requestPath: path, preferredSource },
		);
		if (source !== undefined && result.status >= 200 && result.status < 300) {
			preferredSource = source;
		}
		return result;
	};
}

/** How many more times a read is made when a navigation dropped it. */
const NAVIGATION_RETRIES = 3;
const NAVIGATION_SETTLE_MS = 1500;

/**
 * The same reads, made again when the page dropped one (`evaluate` throws while a
 * navigation is under way, as WHOOP renews its session on a saved sign-in): a
 * pause for the page to land, then the same read. A request the page did make
 * and lost answers status 0 and is not made again here. The owner's sign-in tab
 * is polled with `makeWhoopPageFetch` itself, which never waits.
 */
export function rereadAfterNavigation(
	fetchPath: WhoopFetch,
	sleep: (ms: number) => Promise<void> = (ms) =>
		new Promise((resolve) => setTimeout(resolve, ms)),
): WhoopFetch {
	return async (path) => {
		for (let retry = 0; ; retry += 1) {
			try {
				return await fetchPath(path);
			} catch (error) {
				if (
					retry >= NAVIGATION_RETRIES ||
					(error instanceof Error && error.name === "AbortError")
				)
					throw error;
				await sleep(NAVIGATION_SETTLE_MS);
			}
		}
	};
}

function assertSourceResponse(
	result: WhoopFetchResult,
	endpoint: string,
): unknown {
	if (result.status === 0) {
		throw new Error(`whoop_network_error: ${endpoint}`);
	}
	if (result.status === 401 || result.status === 403) {
		throw new Error(
			`whoop_owner_repair_required: ${String(result.status)} on ${endpoint}`,
		);
	}
	if (result.status === 429) {
		throw new Error(`whoop_rate_limited: 429 on ${endpoint}`);
	}
	if (result.status < 200 || result.status >= 300) {
		throw new Error(`whoop_http_${String(result.status)}: ${endpoint}`);
	}
	if (result.invalidJson) {
		throw new Error(`whoop_invalid_json: ${endpoint}`);
	}
	return result.json;
}

export async function fetchBootstrap(
	fetchPath: WhoopFetch,
): Promise<WhoopBootstrap> {
	const result = await fetchPath(BOOTSTRAP_PATH);
	return parseBootstrapResponse(assertSourceResponse(result, "bootstrap"));
}

export async function probeWhoopReadinessPage(
	page: Page,
): Promise<WhoopBootstrap | null> {
	await page
		.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	const result = await makeWhoopPageFetch(page)(BOOTSTRAP_PATH);
	if (result.status === 401 || result.status === 403) {
		return null;
	}
	return parseBootstrapResponse(
		assertSourceResponse(result, "bootstrap-after-owner-login"),
	);
}

/** Readiness check for the owner's sign-in tab. Do not navigate it: while
 *  WHOOP auth can open an identity-provider popup, the opener may remain on
 *  the app origin with refreshed cookie/localStorage credentials. Probe only
 *  after that page is back on the app origin. */
export async function probeWhoopReadinessOnOwnerPage(
	page: Page,
): Promise<WhoopBootstrap | null> {
	try {
		if (new URL(page.url()).origin !== APP_URL) return null;
	} catch {
		return null;
	}
	let result: WhoopFetchResult;
	try {
		result = await makeWhoopPageFetch(page)(BOOTSTRAP_PATH);
	} catch {
		// A poll can race the owner tab's navigation back from the identity
		// provider. Retry on the next interval after the execution context settles.
		return null;
	}
	if (result.status === 0 || result.status === 401 || result.status === 403) {
		return null;
	}
	return parseBootstrapResponse(
		assertSourceResponse(result, "bootstrap-after-owner-login"),
	);
}

export function whoopAllowsInteractiveAuthRepair(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const trigger = env.PDPP_RUN_TRIGGER_KIND?.trim();
	return !trigger || trigger === "manual";
}

export async function ensureWhoopSession(args: {
	assist?: EnsureSessionArgs["assist"];
	capture?: Parameters<typeof manualBrowserLogin>[0]["capture"];
	completeAssistance?: EnsureSessionArgs["completeAssistance"];
	fetchPath: WhoopFetch;
	interactive: boolean;
	manualLogin?: () => Promise<void>;
	page: Page;
	sendInteraction: EnsureSessionArgs["sendInteraction"];
}): Promise<void> {
	await args.page
		.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	const initial = await args.fetchPath(BOOTSTRAP_PATH);
	if (initial.status >= 200 && initial.status < 300) {
		parseBootstrapResponse(assertSourceResponse(initial, "bootstrap"));
		return;
	}
	if (initial.status !== 401 && initial.status !== 403) {
		assertSourceResponse(initial, "bootstrap");
	}
	if (!args.interactive) {
		throw new Error(
			"whoop_owner_repair_required: unattended refresh cannot open interactive login",
		);
	}
	if (args.manualLogin) {
		await args.manualLogin();
	} else {
		await manualBrowserLogin({
			...(args.assist ? { assist: args.assist } : {}),
			...(args.capture ? { capture: args.capture } : {}),
			...(args.completeAssistance
				? { completeAssistance: args.completeAssistance }
				: {}),
			isProbeSuccessful: (bootstrap) => bootstrap !== null,
			message:
				"Sign in to WHOOP in the secure browser. The connector will continue automatically once the session is live.",
			page: args.page,
			probe: async () => {
				const reprobe = await args.fetchPath(BOOTSTRAP_PATH);
				return parseBootstrapResponse(
					assertSourceResponse(reprobe, "bootstrap-after-owner-login"),
				);
			},
			readinessProbe: probeWhoopReadinessOnOwnerPage,
			readinessProbeOnHandoffPage: true,
			reason: "login",
			sendInteraction: args.sendInteraction,
			timeoutSeconds: 1800,
		});
	}
	const reprobe = await args.fetchPath(BOOTSTRAP_PATH);
	parseBootstrapResponse(
		assertSourceResponse(reprobe, "bootstrap-after-owner-login"),
	);
}

function addDays(value: Date, days: number): Date {
	return new Date(value.getTime() + days * DAY_MS);
}

function cursorThrough(
	state: Record<string, unknown>,
	stream: string,
): string | null {
	const streamState = state[stream];
	if (
		!streamState ||
		typeof streamState !== "object" ||
		Array.isArray(streamState)
	) {
		return null;
	}
	const through = Reflect.get(streamState, "through");
	return typeof through === "string" && Number.isFinite(Date.parse(through))
		? through
		: null;
}

function historyStart(bootstrap: WhoopBootstrap, cursor: string | null): Date {
	if (cursor) {
		return addDays(new Date(cursor), -OVERLAP_DAYS);
	}
	// WHOOP does not document account.created_at as an exhaustive-history
	// guarantee, but owner data cannot practically predate account creation.
	const candidate = bootstrap.account.created_at;
	return new Date(
		candidate && Number.isFinite(Date.parse(candidate))
			? candidate
			: HISTORY_FALLBACK,
	);
}

function cyclesPath(userId: number, start: Date, end: Date): string {
	const query = new URLSearchParams({
		id: String(userId),
		startTime: start.toISOString(),
		endTime: end.toISOString(),
	});
	return `/core-details-bff/v0/cycles/details?${query.toString()}`;
}

type AggregateStream = (typeof AGGREGATE_STREAMS)[number];
type Window = [start: number, end: number];
type Counts = { ids: Set<unknown>; malformed: number; unknown: boolean; pendingScore?: boolean };

function objectFields(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function mergeWindows(windows: Window[]): Window[] {
	const merged: Window[] = [];
	for (const [start, end] of windows.sort((a, b) => a[0] - b[0])) {
		if (start >= end) continue;
		const last = merged.at(-1);
		if (last && start <= last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	return merged;
}

function savedWindows(
	value: unknown,
	min: number,
	max: number,
): Window[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const windows: Window[] = [];
	for (const pair of value) {
		if (
			!Array.isArray(pair) ||
			pair.length !== 2 ||
			typeof pair[0] !== "number" ||
			typeof pair[1] !== "number" ||
			!Number.isSafeInteger(pair[0]) ||
			!Number.isSafeInteger(pair[1]) ||
			pair[0] < min ||
			pair[1] > max ||
			pair[0] >= pair[1]
		)
			return undefined;
		windows.push([pair[0], pair[1]]);
	}
	return mergeWindows(windows);
}

function historyPlan(
	bootstrap: WhoopBootstrap,
	read: ReadPlan<ReadSince>,
	stream: AggregateStream,
	now: number,
) {
	const accountStart = historyStart(bootstrap, null).getTime();
	const saved = objectFields(read.prior);
	const top = saved?.history_top;
	const validTop =
		typeof top === "number" &&
		Number.isSafeInteger(top) &&
		top >= accountStart &&
		top <= now;
	const savedPending = validTop
		? savedWindows(saved?.history_pending, accountStart, top)
		: undefined;
	const savedDebt =
		validTop && saved?.history_debt !== undefined
			? savedWindows(saved.history_debt, accountStart, top)
			: [];
	const through = cursorThrough({ [stream]: read.prior }, stream);
	const start =
		through && Date.parse(through) <= now
			? historyStart(bootstrap, through).getTime()
			: accountStart;
	const pending: Window[] =
		validTop && savedPending && savedDebt
			? mergeWindows([
					...savedPending,
					[Math.max(accountStart, top - OVERLAP_DAYS * DAY_MS), now],
				])
			: [[start, now]];
	return {
		stream,
		counts: newCounts(),
		pending,
		debt: savedDebt ?? [],
		failed: [] as Window[],
		unscored: [] as Window[],
		// Every window still owed is saved with the position, so the position
		// always accounts for the whole history under this start date.
		readSince: read.finished,
		unreadable: false,
	};
}

function nextWindow(ranges: Window[], newest: boolean): Window | undefined {
	const range = newest ? ranges.at(-1) : ranges[0];
	if (!range) return undefined;
	const span = WINDOW_DAYS * DAY_MS;
	return newest
		? [Math.max(range[0], range[1] - span), range[1]]
		: [range[0], Math.min(range[1], range[0] + span)];
}

function takeWindow(ranges: Window[], window: Window, newest: boolean): void {
	const range = newest ? ranges.at(-1) : ranges[0];
	if (!range) return;
	if (newest) range[1] = window[0];
	else range[0] = window[1];
	if (range[0] === range[1]) {
		if (newest) ranges.pop();
		else ranges.shift();
	}
}

async function emitCoverage(
	args: CollectWhoopArgs,
	stream: string,
	counts: Counts,
): Promise<void> {
	await args.emit(
		buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			covered: counts.ids.size,
			...(counts.unknown
				? {}
				: { considered: counts.ids.size + counts.malformed }),
			requiredKeys: [],
			hydratedKeys: [],
		}),
	);
}

function skipCoverage(
	args: CollectWhoopArgs,
	stream: string,
	reason: string,
	message: string,
): Promise<void> {
	return args.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		message,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	});
}

async function emitCounted(
	args: CollectWhoopArgs,
	stream: string,
	counts: Counts,
	data: RecordData,
): Promise<void> {
	if (!validateRecord(stream, data).ok) {
		counts.malformed += 1;
		return;
	}
	if (args.isRecordSelected?.(stream, data) === false) return;
	await args.emitRecord(stream, data);
	counts.ids.add(data.id);
}

function newCounts(): Counts {
	return { ids: new Set(), malformed: 0, unknown: false };
}

function projectAggregate(
	stream: AggregateStream,
	raw: unknown,
	counts: Counts,
): RecordData[] {
	const row = objectFields(raw);
	const id = objectFields(row?.cycle)?.id;
	if (stream === "cycles") {
		const cycle = sourceCycleSchema.safeParse(row?.cycle);
		if (cycle.success) return [cycleRecord({ cycle: cycle.data, sleeps: [] })];
		counts.malformed += 1;
		return [];
	}
	if (!row) {
		counts.unknown = true;
		return [];
	}
	const cycle = typeof id === "number" && Number.isInteger(id) ? { id } : null;
	if (stream === "recoveries") {
		const parsed = sourceRecoverySchema.nullish().safeParse(row.recovery);
		if (!parsed.success || (!cycle && parsed.data)) counts.malformed += 1;
		if (parsed.success && parsed.data === null && objectFields(row.recovery)?.state === "pending") counts.pendingScore = true;
		if (!parsed.success || !parsed.data || !cycle) return [];
		const record = recoveryRecord({ cycle, recovery: parsed.data, sleeps: [] });
		return record ? [record] : [];
	}
	const entries = row[stream];
	if (stream === "workouts" && entries === undefined) return [];
	if (!Array.isArray(entries)) {
		counts.unknown = true;
		return [];
	}
	const records: RecordData[] = [];
	for (const entry of entries) {
		if (stream === "sleeps") {
			const parsed = sourceSleepSchema.safeParse(entry);
			if (!parsed.success || (!cycle && parsed.data)) counts.malformed += 1;
			if (parsed.success && parsed.data === null && objectFields(entry)?.state === "pending") counts.pendingScore = true;
			if (parsed.success && parsed.data && cycle) {
				records.push(...sleepRecords({ cycle, sleeps: [parsed.data] }));
			}
		} else {
			const parsed = sourceWorkoutSchema.safeParse(entry);
			if (!parsed.success || !cycle) {
				counts.malformed += 1;
				continue;
			}
			const projected = workoutRecords({
				cycle,
				sleeps: [],
				workouts: [parsed.data],
			});
			if (projected.length === 0) counts.malformed += 1;
			else records.push(...projected);
		}
	}
	return records;
}

export async function collectWhoop(args: CollectWhoopArgs): Promise<void> {
	let bootstrap: WhoopBootstrap;
	try {
		bootstrap = await fetchBootstrap(args.fetchPath);
	} catch (error) {
		// Preserve explicit sign-in repair, throttling and cancellation; do not
		// mistake those for an empty account.
		if (
			error instanceof Error &&
			(error.name === "AbortError" ||
				/^whoop_(?:owner_repair_required|rate_limited):/u.test(error.message))
		)
			throw error;
		for (const stream of args.requested) {
			const counts = newCounts();
			counts.unknown = true;
			await emitCoverage(args, stream, counts);
			await skipCoverage(
				args,
				stream,
				"whoop_account_unreadable",
				"WHOOP account data could not be read, so this stream will be retried.",
			);
		}
		throw error;
	}
	for (const stream of ["profile", "body"] as const) {
		if (!args.requested.has(stream)) continue;
		const counts = newCounts();
		await emitCounted(
			args,
			stream,
			counts,
			stream === "profile" ? profileRecord(bootstrap) : bodyRecord(bootstrap),
		);
		await emitCoverage(args, stream, counts);
		if (counts.malformed) {
			await skipCoverage(
				args,
				stream,
				"whoop_record_unreadable",
				"One WHOOP record could not be read, so this stream will be retried.",
			);
			continue;
		}
		await args.emit({
			type: "STATE",
			stream,
			cursor: { observed_at: args.now.toISOString() },
		});
	}

	const streams = AGGREGATE_STREAMS.filter((stream) =>
		args.requested.has(stream),
	);
	if (!streams.length) return;
	const now = args.now.getTime();
	// The saved positions still come with a full refresh, which reads without them.
	const state = args.collectionMode === "full_refresh" ? {} : args.state;
	const reads = streams.map((stream) => ({
		stream,
		read: planRead<ReadSince>(
			objectFields(state[stream]),
			args.startDates?.get(stream),
			stream === "cycles" ? "date" : "date-time",
		),
	}));
	await Promise.all(
		reads.map(({ stream, read: { readAgain } }) =>
			readAgain
				? args.emit({ type: "PROGRESS", stream, message: readAgain })
				: undefined,
		),
	);
	const plans = reads.map(({ stream, read }) =>
		historyPlan(bootstrap, read, stream, now),
	);
	const warmed = new Set<AggregateStream>();
	let turn = 0;
	for (let windows = 0; windows < MAX_WINDOWS; windows += 1) {
		// Fresh ends run first on every stream. Alternate recovery debt and
		// ordinary backlog afterwards; one broken window cannot pin either.
		const order = [...plans.slice(turn), ...plans.slice(0, turn)];
		const firstFresh = order.find(
			(plan) => !warmed.has(plan.stream) && plan.pending.length > 0,
		);
		const debtFirst = !firstFresh && windows % 2 === 1;
		const selected = firstFresh
			? { plan: firstFresh, debt: false }
			: debtFirst
				? order.find((plan) => plan.debt.length > 0)
					? { plan: order.find((plan) => plan.debt.length > 0), debt: true }
					: { plan: order.find((plan) => plan.pending.length > 0), debt: false }
				: order.find((plan) => plan.pending.length > 0)
					? { plan: order.find((plan) => plan.pending.length > 0), debt: false }
					: { plan: order.find((plan) => plan.debt.length > 0), debt: true };
		if (!selected.plan) break;
		turn = (plans.indexOf(selected.plan) + 1) % plans.length;
		const bucket = selected.debt ? "debt" : "pending";
		const window = nextWindow(selected.plan[bucket], !selected.debt);
		if (!window) break;
		const [start, end] = window;
		// The API returns every aggregate in one response. Share a read when
		// the exact same window is scheduled, but never share progress state.
		const readers = plans.filter((plan) => {
			const own = nextWindow(plan[bucket], !selected.debt);
			return own !== undefined && own[0] === start && own[1] === end;
		});
		for (const plan of readers) {
			takeWindow(plan[bucket], window, !selected.debt);
			warmed.add(plan.stream);
		}
		let response: WhoopFetchResult | undefined;
		let rows: unknown;
		try {
			response = await args.fetchPath(
				cyclesPath(bootstrap.user.id, new Date(start), new Date(end)),
			);
			const history = assertSourceResponse(response, "cycles/details");
			rows = Array.isArray(history) ? history : objectFields(history)?.records;
		} catch (error) {
			if (
				response?.status === 401 ||
				response?.status === 403 ||
				response?.status === 429 ||
				(error instanceof Error && error.name === "AbortError")
			)
				throw error;
		}
		for (const plan of readers) {
			if (!Array.isArray(rows)) {
				plan.unreadable = true;
				plan.failed.push(window);
				continue;
			}
			const observation: Counts = {
				ids: plan.counts.ids,
				malformed: 0,
				unknown: false,
			};
			for (const raw of rows) {
				for (const record of projectAggregate(plan.stream, raw, observation)) {
					await emitCounted(args, plan.stream, observation, record);
				}
			}
			plan.counts.malformed += observation.malformed;
			plan.counts.unknown ||= observation.unknown;
			if (observation.unknown || observation.malformed > 0)
				plan.failed.push(window);
			// WHOOP may still score this row, also after the device overlap. Some are
			// never scored, so it is asked for again for a limited time only. Nothing
			// failed, so no notice: the app would drop the position for one.
			const scored = Math.max(start, now - PENDING_SCORE_DAYS * DAY_MS);
			if (observation.pendingScore && scored < end) {
				plan.unscored.push([scored, end]);
			}
		}
	}

	for (const plan of plans) {
		const { stream, counts, pending, debt, failed, readSince, unreadable } =
			plan;
		const needsMore = pending.length + debt.length + failed.length > 0;
		const resumedDebt = mergeWindows([...debt, ...failed, ...plan.unscored]);
		const incompleteRecord = counts.unknown || counts.malformed > 0;
		counts.unknown ||= unreadable || pending.length > 0 || debt.length > 0;
		await emitCoverage(args, stream, counts);
		await args.emit({
			type: "STATE",
			stream,
			cursor:
				needsMore || resumedDebt.length > 0
					? {
							history_top: now,
							history_pending: pending,
							...(resumedDebt.length > 0 ? { history_debt: resumedDebt } : {}),
							...readSince,
						}
					: { through: args.now.toISOString(), ...readSince },
		});
		const read = counts.ids.size;
		if (unreadable || incompleteRecord) {
			await args.emit({
				type: "SKIP_RESULT",
				stream,
				reason: unreadable
					? "whoop_history_unreadable"
					: "whoop_record_unreadable",
				message: unreadable
					? "A WHOOP history window could not be read, so this stream will be retried."
					: counts.malformed && !counts.unknown
						? `${counts.malformed} WHOOP ${stream === "workouts" ? (counts.malformed === 1 ? "workout" : "workouts") : counts.malformed === 1 ? "record" : "records"} could not be read and will be retried.`
						: "Some WHOOP records could not be read and will be retried.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				// The position above still lists these windows. Without this, the
				// app would drop it and never read them.
				continuation: {
					boundary: "whoop_history",
					considered: read + Math.max(1, counts.malformed),
					covered: read,
					owner: "runtime",
					remaining: true,
					slice_start: 0,
					slice_end: read,
				},
			});
		} else if (needsMore) {
			await args.emit(
				moreToCome({
					stream,
					reason: "whoop_history_deferred",
					message:
						"More WHOOP history remains and will be copied on the next sync.",
					boundary: "whoop_history",
					positionSaved: true,
					read,
				}),
			);
		}
	}
}

// Kept exported for hermetic tests that need to prove invalid JSON without a browser.
export const parseFetchTextForTest = decodeJsonResponse;

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "whoop",
		validateRecord,
		retryablePattern:
			/ECONN|ETIMEDOUT|timeout|whoop_rate_limited|whoop_network_error|whoop_http_5\d\d/i,
		browser: { profileName: "whoop" },
		async ensureSession({
			assist,
			capture,
			completeAssistance,
			page,
			sendInteraction,
		}) {
			const fetchPath = rereadAfterNavigation(makeWhoopPageFetch(page));
			await ensureWhoopSession({
				assist,
				...(capture ? { capture } : {}),
				completeAssistance,
				fetchPath,
				interactive: whoopAllowsInteractiveAuthRepair(),
				page,
				sendInteraction,
			});
		},
		async collect(ctx: BrowserCollectContext): Promise<void> {
			await collectWhoop({
				collectionMode: ctx.collectionMode,
				emit: ctx.emit,
				emitRecord: ctx.emitRecord,
				...(ctx.isRecordSelected
					? { isRecordSelected: ctx.isRecordSelected }
					: {}),
				fetchPath: rereadAfterNavigation(makeWhoopPageFetch(ctx.page)),
				now: new Date(ctx.emittedAt),
				requested: new Set(ctx.requested.keys()),
				startDates: new Map(
					[...ctx.requested].flatMap(([stream, { time_range }]) =>
						time_range?.since ? [[stream, time_range.since] as const] : [],
					),
				),
				state: ctx.state,
			});
		},
	});
}
