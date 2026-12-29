#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP YNAB Connector (v0.2.0)
 *
 * Polyfills YNAB's v1 API into the PDPP Collection Profile. Reads
 * YNAB_PERSONAL_ACCESS_TOKEN or YNAB_PAT from the environment. Emits RECORD/STATE/DONE
 * messages over stdout; reads START from stdin.
 *
 * Streams:
 *   budgets, accounts, category_groups, categories, payees, payee_locations,
 *   transactions, scheduled_transactions, months, month_categories
 *
 * State shape:
 *   {
 *     budgets:                { fetched_at?: string },
 *     accounts:               { [budget_id]: { server_knowledge } },
 *     categories:             { [budget_id]: { server_knowledge } },
 *     payees:                 { [budget_id]: { server_knowledge } },
 *     transactions:           { [budget_id]: { server_knowledge, scope_fingerprint?, history_backfilled?, hidden_match_reconciled?, pending_hidden_check? } },
 *     scheduled_transactions: { [budget_id]: { server_knowledge } },
 *     months:                 { [budget_id]: { server_knowledge } },
 *     month_categories:       { [budget_id]: { last_fetched_month?: string, missed_months?: string[] } },
 *   }
 *
 * Rate limit: 200 req/hour per token. A typical run is ~7×budgets requests,
 * plus one request per month walked when `month_categories` is in scope
 * (historical months are frozen; incremental runs only refetch the current
 * and most-recent month).
 */

import { isMainModule, resourceSet } from "@pdpp/connector-protocol";
import { redactTransportDetail } from "@pdpp/connector-protocol/http-retry";
import {
	type ConnectorHttpGovernor,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	emitDetailCoverage,
	type ItemNotRead,
	itemNotRead,
	type NormalizeTerminalError,
	nowIso,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	moreToCome,
	placeMoved,
} from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { ynabPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { validateRecord } from "./schemas.ts";

const API_BASE = "https://api.ynab.com/v1";

// Single per-provider send governor + retry layer. `maxAttempts: 1` keeps the
// 429 throw byte-identical to the prior hand-rolled path (cross-run cooldown via
// `retryablePattern`); raising it activates the wired Retry-After honor.
// §3 ProviderProfile: ynab declares its own AUDITED pacing ceiling (20000ms ≈
// 3 req/min, set BELOW the 200-req/hour rolling sustained rate so even a long run
// stays under budget at the ceiling; a typical run is only tens of requests;
// WI-1b). NOT a borrow of ChatGPT's 250ms. See src/provider-profile.ts →
// ynabPacingProfile and docs/research/per-connector-rate-profiles-2026-06-13.md.
const httpGovernor = createConnectorHttpGovernor({
	name: "ynab",
	maxAttempts: 1,
	profile: ynabPacingProfile(),
});

interface YnabFetchOptions {
	knowledge?: number;
	sinceDate?: string;
}

interface YnabBudget {
	currency_format?: {
		iso_code?: string | null;
		currency_symbol?: string | null;
		symbol_first?: boolean | null;
		decimal_digits?: number | null;
		decimal_separator?: string | null;
		group_separator?: string | null;
	} | null;
	date_format?: { format?: string | null } | null;
	first_month?: string | null;
	id: string;
	last_modified_on?: string | null;
	last_month?: string | null;
	name: string;
}

interface YnabAccount {
	balance: number;
	cleared_balance: number;
	closed: boolean;
	debt_escrow_amounts?: Record<string, unknown> | null;
	debt_interest_rates?: Record<string, unknown> | null;
	debt_minimum_payments?: Record<string, unknown> | null;
	deleted: boolean;
	direct_import_in_error?: boolean | null;
	direct_import_linked?: boolean | null;
	id: string;
	last_reconciled_at?: string | null;
	name: string;
	note?: string | null;
	on_budget: boolean;
	transfer_payee_id?: string | null;
	type: string;
	uncleared_balance: number;
}

interface YnabCategory {
	activity: number;
	balance: number;
	budgeted: number;
	category_group_id?: string | null;
	category_group_name?: string | null;
	deleted: boolean;
	goal_cadence?: number | null;
	goal_cadence_frequency?: number | null;
	goal_creation_month?: string | null;
	goal_day?: number | null;
	goal_months_to_budget?: number | null;
	goal_needs_whole_amount?: boolean | null;
	goal_overall_funded?: number | null;
	goal_overall_left?: number | null;
	goal_percentage_complete?: number | null;
	goal_snoozed_at?: string | null;
	goal_target?: number | null;
	goal_target_date?: string | null;
	goal_type?: string | null;
	goal_under_funded?: number | null;
	hidden: boolean;
	id: string;
	name: string;
	note?: string | null;
}

interface YnabCategoryGroup {
	categories: YnabCategory[];
	deleted: boolean;
	hidden: boolean;
	id: string;
	name: string;
	note?: string | null;
}

interface YnabPayee {
	deleted: boolean;
	id: string;
	name: string;
	transfer_account_id?: string | null;
}

interface YnabPayeeLocation {
	deleted: boolean;
	id: string;
	latitude: string;
	longitude: string;
	payee_id: string;
}

interface YnabSubtransaction {
	id: string;
	[field: string]: unknown;
}

interface YnabTransaction {
	account_id: string;
	account_name?: string | null;
	amount: number;
	approved: boolean;
	category_id?: string | null;
	category_name?: string | null;
	cleared: string;
	date: string;
	debt_transaction_type?: string | null;
	deleted: boolean;
	flag_color?: string | null;
	flag_name?: string | null;
	id: string;
	import_id?: string | null;
	import_payee_name?: string | null;
	import_payee_name_original?: string | null;
	matched_transaction_id?: string | null;
	memo?: string | null;
	payee_id?: string | null;
	payee_name?: string | null;
	subtransactions?: YnabSubtransaction[];
	transfer_account_id?: string | null;
	transfer_transaction_id?: string | null;
}

interface YnabScheduledTransaction {
	account_id: string;
	account_name?: string | null;
	amount: number;
	category_id?: string | null;
	category_name?: string | null;
	date_first: string;
	date_next: string;
	deleted: boolean;
	flag_color?: string | null;
	flag_name?: string | null;
	frequency: string;
	id: string;
	memo?: string | null;
	payee_id?: string | null;
	payee_name?: string | null;
	subtransactions?: YnabSubtransaction[];
	transfer_account_id?: string | null;
}

interface YnabMonth {
	activity: number;
	age_of_money?: number | null;
	budgeted: number;
	categories?: YnabCategory[];
	deleted: boolean;
	income: number;
	month: string;
	note?: string | null;
	to_be_budgeted: number;
}

interface YnabBudgetsResponse {
	data: { budgets: YnabBudget[] };
}

interface YnabUserResponse {
	data?: { user?: { id?: string } };
}

interface YnabAccountList {
	accounts: YnabAccount[];
	server_knowledge: number;
}

interface YnabCategoriesResponse {
	data: { category_groups: YnabCategoryGroup[]; server_knowledge: number };
}

interface YnabPayeesResponse {
	data: { payees: YnabPayee[]; server_knowledge: number };
}

interface YnabPayeeLocationsResponse {
	data: { payee_locations: YnabPayeeLocation[] };
}

interface YnabTransactionsResponse {
	data: { transactions: YnabTransaction[]; server_knowledge: number };
}

interface YnabScheduledTransactionsResponse {
	data: {
		scheduled_transactions: YnabScheduledTransaction[];
		server_knowledge: number;
	};
}

interface YnabMonthsResponse {
	data: { months: YnabMonth[]; server_knowledge: number };
}

interface YnabMonthDetailResponse {
	data: { month: YnabMonth };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireYnabObject<T extends object = Record<string, unknown>>(
	value: unknown,
	field: string,
): T {
	if (!isObjectRecord(value)) {
		throw new Error(`ynab_response_malformed: ${field} must be an object`);
	}
	return value as T;
}

function requireYnabArray<T>(value: unknown, field: string): T[] {
	if (!Array.isArray(value)) {
		throw new Error(`ynab_response_malformed: ${field} must be an array`);
	}
	return value as T[];
}

/** Check a list before any of its rows is sent. */
function requireYnabRows(res: unknown, field: string): void {
	const envelope = requireYnabObject(res, "wire envelope");
	const data = requireYnabObject(envelope.data, "data");
	const rows = requireYnabArray(data[field], `data.${field}`);
	for (const item of rows) {
		const row = requireYnabObject(item, `data.${field}[]`);
		if (row.subtransactions === undefined || row.subtransactions === null) continue;
		requireYnabArray(row.subtransactions, `data.${field}[].subtransactions`);
	}
}

function parseCategoriesResponse(res: YnabCategoriesResponse): {
	categoryCount: number;
	categoryGroups: YnabCategoryGroup[];
} {
	const envelope = requireYnabObject(res, "wire envelope");
	const data = requireYnabObject(envelope.data, "data");
	const categoryGroups = requireYnabArray<YnabCategoryGroup>(
		data.category_groups,
		"data.category_groups",
	);
	for (const [groupIndex, group] of categoryGroups.entries()) {
		if (!isObjectRecord(group)) {
			throw new Error(
				`ynab_response_malformed: data.category_groups[${String(groupIndex)}] must be an object`,
			);
		}
		const field = `data.category_groups[${String(groupIndex)}].categories`;
		for (const category of requireYnabArray(group.categories, field)) {
			requireYnabObject(category, `${field}[]`);
		}
	}
	return {
		categoryCount: categoryGroups.reduce(
			(sum, group) => sum + group.categories.length,
			0,
		),
		categoryGroups,
	};
}

const BUDGET_ID_PATH_SEGMENT = /\/budgets\/[^/]+/;
const MONTH_PATH_SEGMENT = /\/months\/[^/]+$/;

/**
 * The stable, non-identifying shape of a request path, for terminal-error
 * attribution: `/budgets/{budget_id}/categories` rather than the live path.
 *
 * Which ENDPOINT failed is the diagnostic — one failing endpoint across every
 * budget is a different defect from one failing budget across every endpoint,
 * and the bare "HTTP request failed" message distinguished neither. The budget
 * UUID and the month are owner data, so they are templated out: a terminal
 * `message` is read by operators and must carry no account content (the
 * connectors' `message` vs `diagnostics` split).
 */
function endpointLabel(path: string): string {
	return path
		.replace(BUDGET_ID_PATH_SEGMENT, "/budgets/{budget_id}")
		.replace(MONTH_PATH_SEGMENT, "/months/{month}");
}

/** Bound for the response-body diagnostic in a terminal message. */
const ERROR_DETAIL_MAX = 200;

/**
 * Reduce a non-2xx response body to a diagnostic safe for a terminal message.
 *
 * The body is attacker- and proxy-influenced text: YNAB's own errors are a small
 * closed envelope, but an intercepting proxy, a gateway error page, or a WAF can
 * return anything, and an echoed request URL or account content in that text
 * would land verbatim in a terminal DB row. Slicing to 200 chars bounded the size
 * and enforced nothing.
 *
 * Two layers, allowlist first:
 *
 *  1. YNAB documents `{ error: { id, name, detail } }`. When the body parses to
 *     that shape we emit only those fields — `id`/`name` are closed machine codes
 *     (`401`/`unauthorized`, `403.1`/`subscription_lapsed`) and are exactly what
 *     an operator needs. `detail` is free prose, so it still goes through the
 *     shared redactor rather than being trusted for being inside a known shape.
 *  2. Anything else — HTML, a proxy dump, malformed JSON — is not a shape we can
 *     reason about, so it is redacted wholesale and bounded.
 *
 * `redactTransportDetail` is reused deliberately: one deterministic sanitizer for
 * every third-party string that can reach terminal text, rather than a second
 * policy that drifts from the first.
 */
export function errorDetail(body: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		parsed = null;
	}
	const envelope =
		parsed && typeof parsed === "object"
			? (parsed as { error?: Record<string, unknown> }).error
			: undefined;
	if (envelope && typeof envelope === "object") {
		const { id, name, detail } = envelope;
		const fields = [
			typeof id === "string" || typeof id === "number"
				? `id=${String(id)}`
				: "",
			typeof name === "string" ? `name=${name}` : "",
			typeof detail === "string" && detail.length > 0 ? `detail=${detail}` : "",
		].filter((field) => field.length > 0);
		if (fields.length > 0) {
			return redactTransportDetail(fields.join(" ")).slice(0, ERROR_DETAIL_MAX);
		}
	}
	return redactTransportDetail(body).slice(0, ERROR_DETAIL_MAX);
}

interface YnabRawResponse {
	body: string;
	headers?: Record<string, string | undefined>;
	status: number;
}

export type YnabRequest = <T>(
	path: string,
	token: string,
	options?: YnabFetchOptions,
	progress?: ProgressFn,
	extra?: Parameters<ProgressFn>[1],
) => Promise<T>;

export class YnabHttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

export function createYnabRequest(
	governor: Pick<ConnectorHttpGovernor, "request">,
): YnabRequest {
	return async function request<T>(
		path: string,
		token: string,
		{ knowledge, sinceDate }: YnabFetchOptions = {},
		progress?: ProgressFn,
		extra?: Parameters<ProgressFn>[1],
	): Promise<T> {
		const url = new URL(`${API_BASE}${path}`);
		if (knowledge !== undefined) {
			url.searchParams.set("last_knowledge_of_server", String(knowledge));
		}
		if (sinceDate) {
			url.searchParams.set("since_date", sinceDate);
		}
		let result: YnabRawResponse;
		try {
			const r = await governor.request<YnabRawResponse, YnabRawResponse>(
				async () => {
					const res = await fetch(url, {
						headers: { Authorization: `Bearer ${token}` },
					});
					const retryAfter = res.headers.get("retry-after");
					return {
						body: res.ok
							? await res.text()
							: await res.text().catch((): string => ""),
						...(retryAfter === null
							? {}
							: { headers: { "retry-after": retryAfter } }),
						status: res.status,
					};
				},
				(raw) => ({
					status: raw.status,
					...(raw.headers === undefined ? {} : { headers: raw.headers }),
					value: raw,
				}),
			);
			result = r.value;
		} catch (error) {
			// Terminal rate-limit: emit the same progress side-effect the hand-rolled
			// path did, then rethrow `ynab_rate_limited` for the cross-run contract.
			// The message is the whole contract here — the runtime pattern-matches it —
			// so it is rethrown untouched.
			if (error instanceof Error && error.message === "ynab_rate_limited") {
				await progress?.("YNAB request rate limited", {
					...extra,
					phase: "rate_limit",
					rate_limit_pressure: 1,
				});
				throw error;
			}
			// Every other governor throw (transport fault, exhausted retryable status)
			// reaches the owner as the terminal error. The retry layer folds in the
			// transport cause; only this frame knows WHICH endpoint failed, so it is
			// attached here. `endpointLabel` is the templated path — never the resolved
			// URL, which carries no token today but would silently start leaking one if
			// YNAB ever moved to a query-string credential.
			if (error instanceof Error) {
				throw new Error(`${error.message} [endpoint ${endpointLabel(path)}]`, {
					cause: error,
				});
			}
			throw error;
		}
		if (result.status === 401) {
			throw new Error("ynab_auth_failed");
		}
		if (result.status < 200 || result.status >= 300) {
			throw new YnabHttpError(
				result.status,
				`ynab_http_${String(result.status)} [endpoint ${endpointLabel(path)}]: ${errorDetail(result.body)}`,
			);
		}
		return JSON.parse(result.body) as T;
	};
}

export const ynab = createYnabRequest(httpGovernor);

/**
 * The shape of `ynab<T>()`, extracted so `ynabCollect` and every per-budget
 * collector can take it as an injected dependency instead of calling the
 * module-level `ynab` directly. Production always defaults to `ynab` itself
 * (below); tests supply a deterministic fake that returns fixture data
 * synchronously, never touching `httpGovernor` or `fetch` — so a test run
 * incurs none of `ynabPacingProfile()`'s real per-request pacing floor.
 */
const YNAB_RETRYABLE_PATTERN =
	/rate_limited|ECONN|ETIMEDOUT|fetch failed|retryable status \d+/i;

export function isYnabRetryableError(error: unknown): boolean {
	return error instanceof Error && YNAB_RETRYABLE_PATTERN.test(error.message);
}

interface TimeRange {
	since?: string;
	until?: string;
}

function withinTimeRange(
	dateStr: string,
	timeRange: TimeRange | undefined,
): boolean {
	if (!timeRange) {
		return true;
	}
	const dayStart = Date.parse(`${dateStr}T00:00:00.000Z`);
	if (
		Number.isNaN(dayStart) ||
		new Date(dayStart).toISOString().slice(0, 10) !== dateStr
	) {
		return false;
	}
	const dayEnd = dayStart + 86_400_000;
	const since = timeRange.since ? Date.parse(timeRange.since) : undefined;
	const until = timeRange.until ? Date.parse(timeRange.until) : undefined;
	if (
		(since !== undefined && Number.isNaN(since)) ||
		(until !== undefined && Number.isNaN(until)) ||
		(since !== undefined && dayEnd <= since) ||
		(until !== undefined && dayStart >= until)
	) {
		return false;
	}
	return true;
}

function utcDateForTimestamp(value: string): string | undefined {
	const timestamp = Date.parse(value);
	return Number.isNaN(timestamp)
		? undefined
		: new Date(timestamp).toISOString().slice(0, 10);
}

interface ScopedKnowledge {
	/** Per-record content fingerprints, kept so an unchanged row is not re-emitted. */
	fingerprints?: Record<string, string>;
	server_knowledge?: number;
	scope_fingerprint?: string;
	/** The budget currency every committed row carries; see `currencyAnnotation`. */
	currency_annotation?: string;
}

/** Streams read through a scoped `server_knowledge` cursor whose rows hold money. */
const CURRENCY_CURSOR_STREAMS: ReadonlySet<string> = new Set([
	"categories",
	"months",
	"month_categories",
	"scheduled_transactions",
]);

/**
 * True when committed rows may lack the budget's currency: they were read
 * before the connector sent it, while YNAB left it out, or under another one.
 * The stream is then read again once. A budget that reports no currency has
 * nothing to add, so it never causes a re-read.
 */
function rowsLackCurrency(
	currencyIsoCode: string | undefined,
	cursor: { currency_annotation?: string } | undefined,
): boolean {
	return (
		currencyIsoCode !== undefined &&
		cursor?.currency_annotation !== currencyIsoCode
	);
}

/**
 * The currency to record beside a committed cursor. When YNAB left the
 * currency out of this read, live rows just emitted have none, so the earlier
 * mark no longer holds; with no such rows it still does.
 */
function currencyAnnotation(
	currencyIsoCode: string | undefined,
	cursor: { currency_annotation?: string } | undefined,
	rows: Iterable<RecordData | YnabTransaction>,
): { currency_annotation?: string } {
	const mark =
		currencyIsoCode ??
		([...rows].some((row) => row.deleted !== true)
			? undefined
			: cursor?.currency_annotation);
	return mark === undefined ? {} : { currency_annotation: mark };
}

type YnabStreamScope = {
	time_range?: TimeRange;
	resources?: readonly unknown[];
};

function scopeFingerprint(
	scope: YnabStreamScope | undefined,
	includeUntil = true,
): string {
	const resources = resourceSet(scope);
	const timeRange = scope?.time_range;
	return JSON.stringify([
		resources ? [...resources].sort() : null,
		timeRange?.since ? Date.parse(timeRange.since) : null,
		...(includeUntil
			? [timeRange?.until ? Date.parse(timeRange.until) : null]
			: []),
	]);
}

function scopedKnowledgeWindow(ctx: BudgetCtx, streams: readonly string[]) {
	let knowledge: number | undefined;
	let fresh = false;
	let replay = false;
	for (const stream of streams) {
		if (!ctx.requested.has(stream)) continue;
		const cursors = ctx.state[stream] as
			| Record<string, ScopedKnowledge>
			| undefined;
		const cursor = cursors?.[ctx.budgetId];
		if (cursor?.server_knowledge === undefined) {
			fresh = true;
		} else if (
			(ctx.collectionMode === "full_refresh" && ["categories", "category_groups", "payees"].includes(stream)) ||
			cursor.scope_fingerprint !==
				scopeFingerprint(ctx.requested.get(stream)) ||
			(CURRENCY_CURSOR_STREAMS.has(stream) &&
				rowsLackCurrency(ctx.currencyIsoCode, cursor))
		) {
			replay = true;
		} else {
			knowledge = Math.min(
				knowledge ?? cursor.server_knowledge,
				cursor.server_knowledge,
			);
		}
	}
	// A stream without a position shares this read with one that has a position.
	// A plain read shows no deletions, so read the whole list of changes instead.
	if (fresh && knowledge !== undefined) replay = true;
	return {
		knowledge: replay ? 1 : fresh ? undefined : knowledge,
		fresh: replay || fresh || knowledge === undefined,
	};
}

function checkpointAdmitsRecord(
	ctx: BudgetCtx,
	stream: string,
	record: RecordData,
): boolean {
	const resources = resourceSet(ctx.requested.get(stream));
	return (
		validateRecord(stream, record).ok &&
		(ctx.isRecordSelected?.(stream, record) ??
			(!resources ||
				(typeof record.id === "string" && resources.has(record.id))))
	);
}

/**
 * Open the per-budget fingerprint cursor for a stream whose rows come from a
 * `server_knowledge` delta (categories, category groups, payees). The delta
 * answers "what changed since the cursor", but an empty delta makes the
 * collector re-read the whole collection, and a replay or widened scope
 * re-reads it too. The fingerprints keep those re-reads from re-emitting rows
 * whose content did not change.
 */
function openScopedFingerprintCursor(
	ctx: BudgetCtx,
	stream: string,
): FingerprintCursor {
	const cursors = ctx.state[stream] as
		| Record<string, ScopedKnowledge>
		| undefined;
	return openFingerprintCursor(cursors?.[ctx.budgetId], { collectionMode: ctx.collectionMode });
}

/**
 * Emit a delta row only when its content changed since the last saved run.
 * A row the checkpoint would not admit (outside the selection, or invalid) is
 * passed through so the runtime reports it, and is never fingerprinted. A
 * soft-deleted row arrives with `deleted: true`, which changes its content, so
 * the tombstone is emitted once.
 */
async function emitWhenChanged(
	ctx: BudgetCtx,
	stream: string,
	cursor: FingerprintCursor,
	record: RecordData,
): Promise<void> {
	if (
		!checkpointAdmitsRecord(ctx, stream, record) ||
		cursor.shouldEmit(record)
	) {
		await ctx.trackAndEmit(stream, record);
	}
}

/** How long, and in how many saved runs, a record must be missing before it is
 *  deleted. */
const MISSING_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
const MISSED_RUNS = 3;

/** What a full-list stream saves about the records it knows. */
interface ListedCheckpoint {
	fingerprints: Record<string, string>;
	/** Saved records YNAB leaves out of its full lists -> the dates of the first
	 *  runs that saw it. */
	missed?: Record<string, readonly string[]>;
}

/**
 * Settle the records saved earlier that YNAB no longer lists. YNAB leaves a
 * deleted account, budget or payee location out of its full lists without
 * saying so, but a wrong answer looks the same. So the first `MISSED_RUNS`
 * saved runs that miss a record only note the date, and the next one deletes it
 * if the first date is `MISSING_WAIT_MS` ago. The runs count as well, because
 * one wrong clock can make 7 days pass at once. An empty list can also be a
 * failed answer: it deletes nothing and does not count. Call only after every
 * row of a full list was readable: an unreadable row would look deleted.
 */
async function settleMissing(
	stream: string,
	cursor: FingerprintCursor,
	prior: Partial<ListedCheckpoint> | undefined,
	emit: EmitFn,
	trackAndEmit: TrackedEmitRecord,
): Promise<ListedCheckpoint> {
	const saved = cursor.toState();
	const known = Object.keys(saved).filter(
		(id) => cursor.priorFingerprint(id) !== undefined,
	);
	cursor.dropUnseenIds();
	const fingerprints = cursor.toState();
	const missing = known.filter((id) => !Object.hasOwn(fingerprints, id));
	const listsNone = Object.keys(fingerprints).length === 0;
	const now = nowIso();
	const missed: Record<string, readonly string[]> = {};
	for (const id of missing) {
		const dates = prior?.missed?.[id] ?? [];
		const waited = dates.length >= MISSED_RUNS;
		if (
			waited &&
			!listsNone &&
			Date.parse(now) - Date.parse(String(dates[0])) >= MISSING_WAIT_MS
		) {
			await trackAndEmit(stream, { id, deleted: true });
			continue;
		}
		missed[id] = waited || listsNone ? dates : [...dates, now];
		fingerprints[id] = saved[id] ?? "";
	}
	const held = Object.keys(missed).length;
	if (held === 0) return { fingerprints };
	const label = stream.replace("_", " ");
	await emit({
		type: "PROGRESS",
		stream,
		message: listsNone
			? `YNAB lists no ${label}, but ${held} are saved. They are kept`
			: `YNAB no longer lists ${held} of ${known.length} saved ${label}. They are kept for now, and deleted if YNAB leaves them out for 7 days and at least 3 syncs`,
	});
	return { fingerprints, missed };
}

/**
 * The dates to keep after a list that settles nothing, because a row was
 * unreadable or its owner is unknown. It cannot show that a record is missing,
 * but a record that it names exists, so that one starts over.
 */
function stillMissed(
	prior: Partial<ListedCheckpoint> | undefined,
	listed: readonly { id: string }[],
): Pick<ListedCheckpoint, "missed"> {
	const named = new Set(listed.map(({ id }) => id));
	const missed = Object.entries(prior?.missed ?? {}).filter(
		([id]) => !named.has(id),
	);
	return missed.length > 0 ? { missed: Object.fromEntries(missed) } : {};
}

async function checkpointScopedRows(
	ctx: BudgetCtx,
	stream: string,
	serverKnowledge: number,
	records: readonly RecordData[],
	fingerprints?: Record<string, string>,
): Promise<void> {
	if (
		!ctx.requested.has(stream) ||
		!records.every((record) => checkpointAdmitsRecord(ctx, stream, record))
	)
		return;
	const cursors =
		(ctx.newState[stream] as Record<string, ScopedKnowledge> | undefined) ?? {};
	cursors[ctx.budgetId] = {
		server_knowledge: serverKnowledge,
		scope_fingerprint: scopeFingerprint(ctx.requested.get(stream)),
		...(CURRENCY_CURSOR_STREAMS.has(stream)
			? currencyAnnotation(
					ctx.currencyIsoCode,
					(ctx.state[stream] as Record<string, ScopedKnowledge> | undefined)?.[
						ctx.budgetId
					],
					records,
				)
			: {}),
		...(fingerprints === undefined ? {} : { fingerprints }),
	};
	ctx.newState[stream] = cursors;
	await ctx.emit({ type: "STATE", stream, cursor: cursors });
}

// Rewind an ISO month (YYYY-MM-DD, day is always 01 from YNAB) by one month.
// Used to keep the cutoff one step behind the highest month we've fetched, so
// the most recent closed month gets one more pass on the next run.
export function rewindOneMonth(monthIso: string): string {
	const parts = monthIso.split("-").map(Number);
	const y = parts[0] ?? 0;
	const m = parts[1] ?? 1;
	const prevM = m === 1 ? 12 : m - 1;
	const prevY = m === 1 ? y - 1 : y;
	return `${String(prevY)}-${String(prevM).padStart(2, "0")}-01`;
}

// ─── Record builders ────────────────────────────────────────────────────

/**
 * Fields excluded from the `budgets` fingerprint.
 *
 * `last_month` and `last_modified_on` move without a corresponding change to
 * the budget-summary content this stream actually projects:
 *
 *   - `last_month` is the most-recent budget month YNAB has materialized.
 *     YNAB rolls active budgets forward automatically, so this advances on
 *     the 1st of every calendar month even when the owner has touched
 *     nothing. It is a clock, not a user edit to a budget-summary field.
 *   - `last_modified_on` is the budget's last-modified timestamp. It ticks
 *     on *any* edit anywhere in the budget — a single transaction, a
 *     category assignment, a memo — none of which change the fields this
 *     stream emits (name, currency locale, date format, first month).
 *     Those edits surface in their own streams (`transactions`,
 *     `categories`, …); re-emitting the budget summary for them is the
 *     unbounded forward churn this gate removes (~273 versions/budget in the
 *     2026-05-26 churn report).
 *
 * Every remaining field — name, currency locale, date format, and
 * `first_month` — is a real budget-summary source fact, so a genuine edit to
 * any of them still re-emits the budget. This matches the design-note rule
 * "exclude volatile collection-time fields from durable record identity
 * unless those fields are source facts"
 * (design-notes/record-version-churn-and-noop-semantics-2026-05-26.md).
 */
export const BUDGET_FINGERPRINT_EXCLUDE = [
	"last_month",
	"last_modified_on",
] as const;

function budgetCurrencyCode(budget: YnabBudget): string | undefined {
	const value = budget.currency_format?.iso_code;
	if (typeof value !== "string") return undefined;
	const code = value.trim().toUpperCase();
	return /^[A-Z]{3}$/.test(code) ? code : undefined;
}

function currencyFields(currencyIsoCode: string | undefined): {
	currency_iso_code?: string;
} {
	return currencyIsoCode === undefined
		? {}
		: { currency_iso_code: currencyIsoCode };
}

/**
 * The parts a split has now. A list of changes also names the parts that were
 * removed; every later sync reads such a list, so they are dropped here.
 */
function subtransactionRecords(
	items: YnabSubtransaction[] | undefined,
	currencyIsoCode: string | undefined,
): YnabSubtransaction[] {
	const current = (items ?? []).filter((item) => item?.deleted !== true);
	return current.map((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		// The budget's currency is the only source: drop any currency the provider put on the split.
		const { currency_iso_code: _providerCurrency, ...rest } =
			item as YnabSubtransaction & { currency_iso_code?: unknown };
		return { ...rest, ...currencyFields(currencyIsoCode) };
	});
}

export function budgetRecord(b: YnabBudget): RecordData {
	return {
		id: b.id,
		name: b.name,
		last_modified_on: b.last_modified_on ?? null,
		first_month: b.first_month ?? null,
		last_month: b.last_month ?? null,
		currency_iso_code: b.currency_format?.iso_code ?? null,
		currency_symbol: b.currency_format?.currency_symbol ?? null,
		currency_symbol_first: b.currency_format?.symbol_first ?? null,
		currency_decimal_digits: b.currency_format?.decimal_digits ?? null,
		currency_decimal_separator: b.currency_format?.decimal_separator ?? null,
		currency_group_separator: b.currency_format?.group_separator ?? null,
		date_format_string: b.date_format?.format ?? null,
		deleted: false,
	};
}

/**
 * Open the per-record fingerprint cursor for the `budgets` stream.
 *
 * Unlike the per-budget streams, `/budgets` is a single full-collection
 * fetch keyed by budget id, so there is one cursor for the whole stream
 * rather than one per budget. The prior fingerprints live alongside the
 * existing `fetched_at` marker under `state.budgets.fingerprints`; the
 * cursor's tolerant decoder ignores `fetched_at` and any legacy shape.
 *
 * `BUDGET_FINGERPRINT_EXCLUDE` drops the two calendar/clock fields so an
 * unchanged budget no-ops across runs (see the constant's doc comment).
 */
export function openBudgetCursor(
	state: Record<string, unknown>,
	collectionMode?: CollectContext["collectionMode"],
): FingerprintCursor {
	return openFingerprintCursor(state.budgets, {
		collectionMode,
		excludeFromFingerprint: BUDGET_FINGERPRINT_EXCLUDE,
	});
}

// Account entity record: identity and settings fields only. The
// point-in-time balance metrics (`balance`, `cleared_balance`,
// `uncleared_balance`) are projected into the `account_stats` observation
// stream so a balance move does not version this entity record. See
// `accountStatsRecord` and the `split-ynab-account-balance-observation-stream`
// OpenSpec change.
export function accountRecord(
	a: YnabAccount,
	budgetId: string,
	currencyIsoCode?: string,
): RecordData {
	return {
		id: a.id,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		name: a.name,
		type: a.type,
		on_budget: a.on_budget,
		closed: a.closed,
		transfer_payee_id: a.transfer_payee_id ?? null,
		direct_import_linked: a.direct_import_linked ?? null,
		direct_import_in_error: a.direct_import_in_error ?? null,
		last_reconciled_at: a.last_reconciled_at ?? null,
		note: a.note ?? null,
		debt_interest_rates: a.debt_interest_rates ?? null,
		debt_minimum_payments: a.debt_minimum_payments ?? null,
		debt_escrow_amounts: a.debt_escrow_amounts ?? null,
		deleted: a.deleted,
	};
}

// Account balance observation record: point-in-time balances keyed by
// `{account_id}:{observed_on}` (UTC date). One record per account per
// calendar day; re-emitting on the same day with the same balances is
// idempotent under the runtime byte-equivalence check. A later day appends a
// new record, accumulating a daily balance time series.
export function accountStatsRecord(
	a: YnabAccount,
	budgetId: string,
	observedOn: string,
	currencyIsoCode?: string,
): RecordData {
	return {
		id: `${a.id}:${observedOn}`,
		account_id: a.id,
		// Name from the same account object this run fetched; null when the API
		// returned none, never inferred from another source.
		account_name: a.name || null,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		observed_on: observedOn,
		balance: a.balance,
		cleared_balance: a.cleared_balance,
		uncleared_balance: a.uncleared_balance,
	};
}

function categoryGroupRecord(
	group: YnabCategoryGroup,
	budgetId: string,
): RecordData {
	return {
		id: group.id,
		budget_id: budgetId,
		name: group.name,
		hidden: group.hidden,
		note: group.note ?? null,
		deleted: group.deleted,
	};
}

function categoryRecord(
	c: YnabCategory,
	group: YnabCategoryGroup,
	budgetId: string,
	currencyIsoCode?: string,
): RecordData {
	return {
		id: c.id,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		category_group_id: group.id,
		category_group_name: group.name,
		name: c.name,
		hidden: c.hidden,
		budgeted: c.budgeted,
		activity: c.activity,
		balance: c.balance,
		note: c.note ?? null,
		goal_type: c.goal_type ?? null,
		goal_needs_whole_amount: c.goal_needs_whole_amount ?? null,
		goal_day: c.goal_day ?? null,
		goal_cadence: c.goal_cadence ?? null,
		goal_cadence_frequency: c.goal_cadence_frequency ?? null,
		goal_creation_month: c.goal_creation_month ?? null,
		goal_target: c.goal_target ?? null,
		goal_target_date: c.goal_target_date ?? null,
		goal_percentage_complete: c.goal_percentage_complete ?? null,
		goal_months_to_budget: c.goal_months_to_budget ?? null,
		goal_under_funded: c.goal_under_funded ?? null,
		goal_overall_funded: c.goal_overall_funded ?? null,
		goal_overall_left: c.goal_overall_left ?? null,
		goal_snoozed_at: c.goal_snoozed_at ?? null,
		deleted: c.deleted,
	};
}

function payeeRecord(p: YnabPayee, budgetId: string): RecordData {
	return {
		id: p.id,
		budget_id: budgetId,
		name: p.name,
		transfer_account_id: p.transfer_account_id ?? null,
		deleted: p.deleted,
	};
}

export function payeeLocationRecord(
	loc: YnabPayeeLocation,
	budgetId: string,
): RecordData {
	return {
		id: loc.id,
		budget_id: budgetId,
		payee_id: loc.payee_id,
		latitude: loc.latitude,
		longitude: loc.longitude,
		deleted: loc.deleted,
	};
}

function transactionRecord(
	t: YnabTransaction,
	budgetId: string,
	accountTypeById: Map<string, string>,
	currencyIsoCode?: string,
): RecordData {
	const subtransactions = subtransactionRecords(
		t.subtransactions,
		currencyIsoCode,
	);
	return {
		id: t.id,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		account_id: t.account_id,
		account_name: t.account_name ?? null,
		account_type: accountTypeById.get(t.account_id) ?? null,
		date: t.date,
		amount: t.amount,
		payee_id: t.payee_id ?? null,
		payee_name: t.payee_name ?? null,
		category_id: t.category_id ?? null,
		category_name: t.category_name ?? null,
		memo: t.memo ?? null,
		cleared: t.cleared,
		approved: t.approved,
		flag_color: t.flag_color ?? null,
		flag_name: t.flag_name ?? null,
		transfer_account_id: t.transfer_account_id ?? null,
		transfer_transaction_id: t.transfer_transaction_id ?? null,
		matched_transaction_id: t.matched_transaction_id ?? null,
		import_id: t.import_id ?? null,
		import_payee_name: t.import_payee_name ?? null,
		import_payee_name_original: t.import_payee_name_original ?? null,
		debt_transaction_type: t.debt_transaction_type ?? null,
		is_split: subtransactions.length > 0,
		subtransactions,
		deleted: t.deleted,
	};
}

function scheduledTransactionRecord(
	s: YnabScheduledTransaction,
	budgetId: string,
	currencyIsoCode?: string,
): RecordData {
	return {
		id: s.id,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		date_first: s.date_first,
		date_next: s.date_next,
		frequency: s.frequency,
		amount: s.amount,
		account_id: s.account_id,
		account_name: s.account_name ?? null,
		payee_id: s.payee_id ?? null,
		payee_name: s.payee_name ?? null,
		category_id: s.category_id ?? null,
		category_name: s.category_name ?? null,
		memo: s.memo ?? null,
		transfer_account_id: s.transfer_account_id ?? null,
		flag_color: s.flag_color ?? null,
		flag_name: s.flag_name ?? null,
		subtransactions: subtransactionRecords(s.subtransactions, currencyIsoCode),
		deleted: s.deleted,
	};
}

export function monthRecord(
	m: YnabMonth,
	budgetId: string,
	currencyIsoCode?: string,
): RecordData {
	return {
		id: `${budgetId}|${m.month}`,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		month: m.month,
		income: m.income,
		budgeted: m.budgeted,
		activity: m.activity,
		to_be_budgeted: m.to_be_budgeted,
		age_of_money: m.age_of_money ?? null,
		note: m.note ?? null,
		deleted: m.deleted,
	};
}

export function monthCategoryRecord(
	c: YnabCategory,
	month: string,
	budgetId: string,
	currencyIsoCode?: string,
): RecordData {
	return {
		id: `${budgetId}:${month}:${c.id}`,
		budget_id: budgetId,
		...currencyFields(currencyIsoCode),
		month,
		category_id: c.id,
		category_name: c.name,
		category_group_id: c.category_group_id ?? null,
		category_group_name: c.category_group_name ?? null,
		budgeted: c.budgeted ?? 0,
		activity: c.activity ?? 0,
		balance: c.balance ?? 0,
		goal_type: c.goal_type ?? null,
		goal_target: c.goal_target ?? null,
		goal_percentage_complete: c.goal_percentage_complete ?? null,
		goal_months_to_budget: c.goal_months_to_budget ?? null,
		goal_creation_month: c.goal_creation_month ?? null,
		goal_under_funded: c.goal_under_funded ?? null,
		goal_overall_funded: c.goal_overall_funded ?? null,
		goal_overall_left: c.goal_overall_left ?? null,
		hidden: c.hidden ?? false,
		note: c.note ?? null,
		deleted: c.deleted ?? false,
	};
}

// ─── Per-budget stream collectors ───────────────────────────────────────

type EmitFn = CollectContext["emit"];

type TrackedEmitRecord = (stream: string, data: RecordData) => Promise<void>;

interface CoverageFact {
	considered: number;
	covered: number;
	enumeratedFresh: boolean;
}

function coverageForRecords(
	stream: string,
	records: readonly RecordData[],
	enumeratedFresh = false,
): CoverageFact {
	return {
		considered: records.length,
		covered: records.reduce(
			(count, record) => count + (validateRecord(stream, record).ok ? 1 : 0),
			0,
		),
		enumeratedFresh,
	};
}

function aggregateCoverageFacts(
	facts: readonly CoverageFact[],
): CoverageFact | null {
	if (facts.length === 0) {
		return null;
	}
	return facts.reduce(
		(total, fact) => ({
			considered: total.considered + fact.considered,
			covered: total.covered + fact.covered,
			enumeratedFresh: total.enumeratedFresh && fact.enumeratedFresh,
		}),
		{ considered: 0, covered: 0, enumeratedFresh: true },
	);
}

type ProgressFn = (
	message: string,
	extra?: {
		count?: number;
		cursor_present?: boolean;
		item_count?: number;
		offset_ordinal?: number;
		phase?: string;
		rate_limit_pressure?: number;
		stream?: string;
		total?: number;
		total_seen?: number;
	},
) => Promise<void>;

export interface BudgetCtx {
	budgetId: string;
	collectionMode?: CollectContext["collectionMode"];
	currencyIsoCode?: string | undefined;
	budgetOrdinal?: number;
	emit: EmitFn;
	transactionDetails?: { remaining: number; budgetsLeft: number };
	/** Absent: read every month in this sync, and fail on the first that fails. */
	monthWalk?: MonthWalk | undefined;
	isRecordSelected?: CollectContext["isRecordSelected"];
	itemNotRead?: CollectContext["itemNotRead"];
	newState: Record<string, unknown>;
	progress: ProgressFn;
	request: YnabRequest;
	requested: Map<
		string,
		{ time_range?: TimeRange; resources?: readonly unknown[] }
	>;
	state: Record<string, unknown>;
	token: string;
	trackAndEmit: TrackedEmitRecord;
}

/**
 * Per-budget fingerprint cursor for the `accounts` entity stream. After the
 * balance fields move to `account_stats`, the entity record carries only
 * identity and settings fields, so a full fingerprint (no exclusions) is
 * correct: the record re-emits only when one of those fields actually changes.
 *
 * State shape: `state.accounts[budgetId].fingerprints`, opened per budget so a
 * multi-budget owner cannot cross-contaminate fingerprint maps. The per-budget
 * entry also carries the existing `server_knowledge` cursor; this wrapper reads
 * only the `fingerprints` field.
 */
export function openAccountCursor(
	state: Record<string, unknown>,
	budgetId: string,
	collectionMode?: CollectContext["collectionMode"],
): FingerprintCursor {
	const streamState = state.accounts;
	let budgetEntry: unknown;
	if (
		streamState &&
		typeof streamState === "object" &&
		!Array.isArray(streamState)
	) {
		budgetEntry = (streamState as Record<string, unknown>)[budgetId];
	}
	return openFingerprintCursor(budgetEntry, { collectionMode });
}

/**
 * One budget's contribution to the whole-stream self-coverage proof for
 * `accounts` and/or `account_stats` (both fetched from the same
 * `/budgets/{id}/accounts` call).
 *
 * The account list is fetched once per budget and also supplies the account
 * type on transactions. The request never passes a `server_knowledge` cursor
 * because a delta has no total count. The full list is what lets every run
 * measure `considered`.
 *
 * `accountsCovered`/`accountStatsCovered` follow the `budgets`/usaa/
 * `scheduled_transactions` precedent: emitted-and-valid plus
 * suppressed-because-unchanged, tallied at the per-record loop from
 * `validateRecord` (the same shape-check the runtime's real emitRecord
 * applies) — never aliased to the emitted count, so a steady-state
 * (all-suppressed) run still reads `covered === considered`, while a row
 * this run attempted and the runtime silently SKIPped for a bad shape is
 * never claimed as covered. A suppressed-unchanged row is counted without
 * re-validating: its fingerprint can only exist because an earlier run's
 * identical content already passed the real emitRecord shape-check.
 *
 * `undefined` on `accountsCovered`/`accountStatsCovered` means that stream
 * was not requested this run — the aggregate must not fabricate a zero for
 * an unrequested stream.
 */
export interface AccountsBudgetFact {
	accountStatsCovered?: number;
	accountsCovered?: number;
	budgetId: string;
	considered: number;
}

interface EmitAccountsAndStatsArgs {
	ctx: BudgetCtx;
	accounts: readonly YnabAccount[];
	budgetId: string;
	entityCursor: FingerprintCursor;
	observedOn: string;
	trackAndEmit: TrackedEmitRecord;
	wantsEntity: boolean;
	wantsStats: boolean;
}

/**
 * Per-record loop for `collectAccounts`: emits (or suppresses-as-unchanged)
 * the `accounts` entity record and/or the `account_stats` observation record
 * for each returned account, tallying `covered` for each requested stream.
 *
 * Covered tallies are measured here, never aliased to the emitted count (see
 * `AccountsBudgetFact` doc comment). A record the fingerprint cursor
 * suppresses as unchanged is counted without re-validating: its fingerprint
 * can only exist because an earlier run's `shouldEmit` was true for the
 * identical content, which passed through trackAndEmit's real
 * (shape-checking) emitRecord at that time. A record attempted THIS run
 * (shouldEmit true) is gated on `validateRecord` — mirroring
 * `collectScheduledTransactions` — so a row the runtime silently SKIPs for a
 * bad shape is never claimed as covered.
 */
async function emitAccountsAndStats({
	ctx,
	accounts,
	budgetId,
	entityCursor,
	observedOn,
	trackAndEmit,
	wantsEntity,
	wantsStats,
}: EmitAccountsAndStatsArgs): Promise<{
	accountStatsCovered: number;
	accountsComplete: boolean;
	accountsCovered: number;
}> {
	let accountsCovered = 0;
	let accountStatsCovered = 0;
	for (const a of accounts) {
		if (wantsEntity) {
			const entityRec = accountRecord(a, budgetId, ctx.currencyIsoCode);
			const admitted = checkpointAdmitsRecord(ctx, "accounts", entityRec);
			// Let the runtime report invalid rows without fingerprinting them.
			if (!admitted || entityCursor.shouldEmit(entityRec)) {
				await trackAndEmit("accounts", entityRec);
			}
			if (admitted) accountsCovered += 1;
		}
		// Observation stream: append-keyed daily balance snapshot. Emitted
		// unconditionally for returned accounts; the date-scoped key + runtime
		// byte-equivalence make same-day same-balance re-emits idempotent.
		if (wantsStats) {
			const statsRec = accountStatsRecord(
				a,
				budgetId,
				observedOn,
				ctx.currencyIsoCode,
			);
			if (validateRecord("account_stats", statsRec).ok) {
				accountStatsCovered += 1;
			}
			await trackAndEmit("account_stats", statsRec);
		}
	}
	return {
		accountStatsCovered,
		accountsComplete: accountsCovered === accounts.length,
		accountsCovered,
	};
}

async function fetchBudgetAccounts(
	ctx: BudgetCtx,
): Promise<YnabAccountList> {
	const {
		budgetId,
		budgetOrdinal = 0,
		request,
		token,
		progress,
		requested,
	} = ctx;
	const stream = requested.has("accounts")
		? "accounts"
		: requested.has("account_stats")
			? "account_stats"
			: "transactions";
	const requestExtra = {
		stream,
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: false,
	};
	await progress("Fetching YNAB accounts window", requestExtra);
	const res = await request<{ data: YnabAccountList }>(
		`/budgets/${budgetId}/accounts`,
		token,
		{},
		progress,
		requestExtra,
	);
	requireYnabRows(res, "accounts");
	const { data } = res;
	if (
		!data.accounts.every((account) => typeof account.id === "string") ||
		!Number.isSafeInteger(data.server_knowledge) ||
		data.server_knowledge < 0
	) {
		throw new Error("ynab_response_malformed: data.accounts");
	}
	await progress("Fetched YNAB accounts window", {
		stream,
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: data.accounts.length,
		total_seen: data.accounts.length,
		cursor_present: true,
		count: data.accounts.length,
		total: data.accounts.length,
	});
	return data;
}

async function collectAccounts(
	ctx: BudgetCtx,
	data: YnabAccountList,
): Promise<AccountsBudgetFact> {
	const { budgetId, state, newState, requested, emit, trackAndEmit } = ctx;

	// Entity stream: gate on a per-record fingerprint so an unchanged account
	// is not re-emitted. `/accounts` is now always a full-collection call (see
	// AccountsBudgetFact doc comment), so an id that stays absent was deleted at
	// the source: `settleMissing` prunes it then, so a future re-creation
	// triggers a fresh emit instead of silently no-opping against a stale
	// fingerprint. A real deletion also arrives as a returned record with
	// `deleted: true`, which the fingerprint treats as a normal field change.
	const priorAccounts = state.accounts as
		| Record<
				string,
				Partial<ListedCheckpoint> & { selected_fingerprints?: true }
		  >
		| undefined;
	// Old fingerprints might have been recorded before runtime selection.
	const entityCursor = openAccountCursor(
		priorAccounts?.[budgetId]?.selected_fingerprints === true ? state : {},
		budgetId,
		ctx.collectionMode,
	);
	const wantsEntity = requested.has("accounts");
	const wantsStats = requested.has("account_stats");
	const observedOn = nowIso().slice(0, 10);
	const { accountsCovered, accountsComplete, accountStatsCovered } =
		await emitAccountsAndStats({
			accounts: data.accounts,
			budgetId,
			ctx,
			entityCursor,
			observedOn,
			trackAndEmit,
			wantsEntity,
			wantsStats,
		});

	if (wantsEntity && accountsComplete) {
		const listed = await settleMissing(
			"accounts",
			entityCursor,
			priorAccounts?.[budgetId],
			emit,
			trackAndEmit,
		);
		const accounts =
			(newState.accounts as
				| Record<
						string,
						{
							server_knowledge: number;
							fingerprints?: Record<string, string>;
							selected_fingerprints?: true;
						}
				  >
				| undefined) ?? {};
		accounts[budgetId] = {
			server_knowledge: data.server_knowledge,
			...listed,
			selected_fingerprints: true,
		};
		newState.accounts = accounts;
		await emit({
			type: "STATE",
			stream: "accounts",
			cursor: newState.accounts,
		});
	} else {
		const accounts =
			(newState.accounts as
				| Record<
						string,
						Partial<ListedCheckpoint> & { server_knowledge?: number }
				  >
				| undefined) ?? {};
		const { missed = {}, ...saved } = accounts[budgetId] ?? {};
		const kept = stillMissed({ missed }, data.accounts);
		const isNamedAgain =
			Object.keys(kept.missed ?? {}).length < Object.keys(missed).length;
		// An unreadable list saves nothing, except that an account is back.
		if (!wantsEntity || isNamedAgain) {
			accounts[budgetId] = {
				...saved,
				...kept,
				server_knowledge: data.server_knowledge,
			};
			newState.accounts = accounts;
			await emit({
				type: "STATE",
				stream: "accounts",
				cursor: newState.accounts,
			});
		}
	}

	if (wantsStats) {
		await emit({
			type: "STATE",
			stream: "account_stats",
			cursor: { observed_on: observedOn, fetched_at: nowIso() },
		});
	}

	return {
		budgetId,
		considered: data.accounts.length,
		...(wantsEntity ? { accountsCovered } : {}),
		...(wantsStats ? { accountStatsCovered } : {}),
	};
}

/**
 * Aggregate per-budget `AccountsBudgetFact`s into the whole-stream
 * self-coverage proof for `accounts` and, separately, `account_stats`. Every
 * fact already reflects a full-boundary walk (see `AccountsBudgetFact` doc
 * comment — `collectAccounts` never sends a delta cursor), so no freshness
 * gate is needed; this mirrors `aggregatePayeeLocationsCoverage`. Returns
 * `null` for a stream that had no facts (wasn't requested by any budget, or
 * zero budgets ran).
 */
export function aggregateAccountsCoverage(
	facts: readonly AccountsBudgetFact[],
): {
	accountStats: { considered: number; covered: number } | null;
	accounts: { considered: number; covered: number } | null;
} {
	const accountsFacts = facts.filter((f) => f.accountsCovered !== undefined);
	const accounts =
		accountsFacts.length > 0
			? {
					considered: accountsFacts.reduce((sum, f) => sum + f.considered, 0),
					covered: accountsFacts.reduce(
						(sum, f) => sum + (f.accountsCovered ?? 0),
						0,
					),
				}
			: null;

	const statsFacts = facts.filter((f) => f.accountStatsCovered !== undefined);
	const accountStats =
		statsFacts.length > 0
			? {
					considered: statsFacts.reduce((sum, f) => sum + f.considered, 0),
					covered: statsFacts.reduce(
						(sum, f) => sum + (f.accountStatsCovered ?? 0),
						0,
					),
				}
			: null;

	return { accounts, accountStats };
}

export async function collectCategoriesAndGroups(ctx: BudgetCtx): Promise<{
	categoryGroups: CoverageFact;
	categories: CoverageFact;
}> {
	const {
		budgetId,
		currencyIsoCode,
		budgetOrdinal = 0,
		request,
		token,
		requested,
		progress,
	} = ctx;
	const window = scopedKnowledgeWindow(ctx, ["categories", "category_groups"]);
	const { knowledge } = window;
	await progress("Fetching YNAB categories window", {
		stream: "categories",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: knowledge !== undefined,
	});
	const requestExtra = {
		stream: "categories",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: knowledge !== undefined,
	};
	let res = await request<YnabCategoriesResponse>(
		`/budgets/${budgetId}/categories`,
		token,
		knowledge === undefined ? {} : { knowledge },
		progress,
		requestExtra,
	);
	let parsed = parseCategoriesResponse(res);
	let enumeratedFresh = window.fresh;
	if (
		!enumeratedFresh &&
		(parsed.categoryGroups.length === 0 || parsed.categoryCount === 0)
	) {
		res = await request<YnabCategoriesResponse>(
			`/budgets/${budgetId}/categories`,
			token,
			{},
			progress,
			{
				...requestExtra,
				cursor_present: false,
			},
		);
		// Only the list of changes names a deleted group; keep it.
		const deletedGroups = parsed.categoryGroups.filter(
			(group) => group.deleted === true,
		);
		parsed = parseCategoriesResponse(res);
		parsed.categoryGroups = [...deletedGroups, ...parsed.categoryGroups];
		enumeratedFresh = true;
	}
	const { categoryCount, categoryGroups } = parsed;
	await progress("Fetched YNAB categories window", {
		stream: "categories",
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: categoryCount,
		total_seen: categoryCount,
		cursor_present: true,
		count: categoryCount,
		total: categoryCount,
	});
	const categoryGroupRecords: RecordData[] = [];
	const categoryRecords: RecordData[] = [];
	const groupCursor = openScopedFingerprintCursor(ctx, "category_groups");
	const categoryCursor = openScopedFingerprintCursor(ctx, "categories");
	for (const group of categoryGroups) {
		if (requested.has("category_groups")) {
			const record = categoryGroupRecord(group, budgetId);
			categoryGroupRecords.push(record);
			await emitWhenChanged(ctx, "category_groups", groupCursor, record);
		}
		if (requested.has("categories")) {
			for (const c of group.categories) {
				const record = categoryRecord(c, group, budgetId, currencyIsoCode);
				categoryRecords.push(record);
				await emitWhenChanged(ctx, "categories", categoryCursor, record);
			}
		}
	}
	// A whole-collection read shows what still exists; a delta shows only
	// what changed, so only the whole read may forget a fingerprint.
	if (enumeratedFresh) {
		groupCursor.dropUnseenIds();
		categoryCursor.dropUnseenIds();
	}
	await checkpointScopedRows(
		ctx,
		"categories",
		res.data.server_knowledge,
		categoryRecords,
		categoryCursor.toState(),
	);
	await checkpointScopedRows(
		ctx,
		"category_groups",
		res.data.server_knowledge,
		categoryGroupRecords,
		groupCursor.toState(),
	);
	return {
		categoryGroups: coverageForRecords(
			"category_groups",
			categoryGroupRecords,
			enumeratedFresh,
		),
		categories: coverageForRecords(
			"categories",
			categoryRecords,
			enumeratedFresh,
		),
	};
}

export async function collectPayees(ctx: BudgetCtx): Promise<CoverageFact> {
	const { budgetId, budgetOrdinal = 0, request, token, progress } = ctx;
	const window = scopedKnowledgeWindow(ctx, ["payees"]);
	const { knowledge } = window;
	await progress("Fetching YNAB payees window", {
		stream: "payees",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: knowledge !== undefined,
	});
	const requestExtra = {
		stream: "payees",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: knowledge !== undefined,
	};
	let res = await request<YnabPayeesResponse>(
		`/budgets/${budgetId}/payees`,
		token,
		knowledge === undefined ? {} : { knowledge },
		progress,
		requestExtra,
	);
	let enumeratedFresh = window.fresh;
	requireYnabRows(res, "payees");
	if (!enumeratedFresh && res.data.payees.length === 0) {
		res = await request<YnabPayeesResponse>(
			`/budgets/${budgetId}/payees`,
			token,
			{},
			progress,
			{
				...requestExtra,
				cursor_present: false,
			},
		);
		requireYnabRows(res, "payees");
		enumeratedFresh = true;
	}
	await progress("Fetched YNAB payees window", {
		stream: "payees",
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: res.data.payees.length,
		total_seen: res.data.payees.length,
		cursor_present: true,
		count: res.data.payees.length,
		total: res.data.payees.length,
	});
	const records = res.data.payees.map((p) => payeeRecord(p, budgetId));
	const cursor = openScopedFingerprintCursor(ctx, "payees");
	for (const record of records) {
		await emitWhenChanged(ctx, "payees", cursor, record);
	}
	if (enumeratedFresh) cursor.dropUnseenIds();
	await checkpointScopedRows(
		ctx,
		"payees",
		res.data.server_knowledge,
		records,
		cursor.toState(),
	);
	return coverageForRecords("payees", records, enumeratedFresh);
}

/**
 * Open a per-record fingerprint cursor for one budget's payee_locations.
 *
 * YNAB exposes `server_knowledge` deltas on payees/transactions/etc., but
 * NOT on `/payee_locations` — the full collection re-returns every run.
 * Without a connector-side gate, every run appends a new version per
 * location (77 keys × 270 versions in the live churn report). The cursor
 * fingerprints the full emitted record; nothing is excluded — lat/long
 * are user-provided in the YNAB UI and never re-geocoded silently, so
 * they are valid change signals, and YNAB does not stamp a run-clock
 * field into the payload.
 *
 * State shape: `state.payee_locations[budgetId].fingerprints` — opened
 * per budget so a multi-budget owner cannot cross-contaminate fingerprint
 * maps.
 */
export function openPayeeLocationCursor(
	state: Record<string, unknown>,
	budgetId: string,
	collectionMode?: CollectContext["collectionMode"],
): FingerprintCursor {
	const streamState = state.payee_locations;
	let budgetEntry: unknown;
	if (
		streamState &&
		typeof streamState === "object" &&
		!Array.isArray(streamState)
	) {
		budgetEntry = (streamState as Record<string, unknown>)[budgetId];
	}
	return openFingerprintCursor(budgetEntry, { collectionMode });
}

/**
 * One budget's contribution to the whole-stream `payee_locations`
 * self-coverage proof. Unlike `accounts`/`scheduled_transactions`,
 * `/payee_locations` carries no `server_knowledge` delta — it is a true
 * full-collection endpoint on every call — so no freshness gating is needed;
 * every call measures the full boundary.
 *
 * `covered` is emitted-and-valid plus suppressed-because-unchanged, tallied
 * at the per-record loop via `validateRecord` (mirroring
 * `scheduled_transactions`) — never aliased to the emitted count, so a
 * steady-state run still reads `covered === considered`, while a
 * newly-attempted row the runtime silently SKIPs for a bad shape is never
 * claimed as covered.
 */
export interface PayeeLocationsBudgetFact {
	budgetId: string;
	considered: number;
	covered: number;
}

async function collectPayeeLocations(
	ctx: BudgetCtx,
): Promise<PayeeLocationsBudgetFact> {
	const {
		budgetId,
		budgetOrdinal = 0,
		request,
		token,
		state,
		newState,
		emit,
		trackAndEmit,
		progress,
	} = ctx;
	await progress("Fetching YNAB payee locations window", {
		stream: "payee_locations",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: false,
	});
	const res = await request<YnabPayeeLocationsResponse>(
		`/budgets/${budgetId}/payee_locations`,
		token,
		{},
		progress,
		{
			stream: "payee_locations",
			phase: "fetch",
			offset_ordinal: budgetOrdinal,
			cursor_present: false,
		},
	);
	requireYnabRows(res, "payee_locations");
	await progress("Fetched YNAB payee locations window", {
		stream: "payee_locations",
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: res.data.payee_locations.length,
		total_seen: res.data.payee_locations.length,
		cursor_present: true,
		count: res.data.payee_locations.length,
		total: res.data.payee_locations.length,
	});
	const cursor = openPayeeLocationCursor(state, budgetId, ctx.collectionMode);
	// covered tallies emitted + suppressed-unchanged, measured at the loop
	// (see PayeeLocationsBudgetFact doc comment).
	let covered = 0;
	for (const loc of res.data.payee_locations) {
		const record = payeeLocationRecord(loc, budgetId);
		const readable = validateRecord("payee_locations", record).ok;
		if (readable) covered += 1;
		// Let the runtime report an unreadable row without fingerprinting it: a
		// fingerprint would make it look unchanged, and readable, next time.
		if (!readable || cursor.shouldEmit(record)) {
			await trackAndEmit("payee_locations", record);
		}
	}
	const prior = (
		state.payee_locations as
			| Record<string, Partial<ListedCheckpoint>>
			| undefined
	)?.[budgetId];
	const listed =
		covered === res.data.payee_locations.length
			? await settleMissing(
					"payee_locations",
					cursor,
					prior,
					emit,
					trackAndEmit,
				)
			: {
					fingerprints: cursor.toState(),
					...stillMissed(prior, res.data.payee_locations),
				};
	const payeeLocsState =
		(newState.payee_locations as
			| Record<string, Partial<ListedCheckpoint>>
			| undefined) ?? {};
	payeeLocsState[budgetId] = listed;
	newState.payee_locations = payeeLocsState;
	await emit({
		type: "STATE",
		stream: "payee_locations",
		cursor: newState.payee_locations,
	});
	return { budgetId, considered: res.data.payee_locations.length, covered };
}

/**
 * Aggregate per-budget `PayeeLocationsBudgetFact`s into the whole-stream
 * `payee_locations` self-coverage proof. No freshness gate is needed (see
 * `PayeeLocationsBudgetFact` doc comment); every budget that ran contributes
 * a measured boundary.
 */
export function aggregatePayeeLocationsCoverage(
	facts: readonly PayeeLocationsBudgetFact[],
): { considered: number; covered: number } | null {
	if (facts.length === 0) {
		return null;
	}
	return {
		considered: facts.reduce((sum, f) => sum + f.considered, 0),
		covered: facts.reduce((sum, f) => sum + f.covered, 0),
	};
}

const TRANSACTION_HISTORY_FLOOR = "1900-01-01";

interface YnabTransactionCursor {
	server_knowledge?: number;
	scope_fingerprint?: string;
	currency_annotation?: string;
	history_backfilled?: true;
	hidden_match_reconciled?: true;
	pending_hidden_check?: string[];
	/** Null means the original request had no knowledge (full window). */
	held?: { from: number | null; tries: number };
}

const HELD_WINDOW_TRIES = 5;

function heldTransactionWindow(
	prior: YnabTransactionCursor | undefined,
): YnabTransactionCursor["held"] {
	const held = prior?.held;
	if (
		held && Number.isSafeInteger(held.tries) && held.tries > 0 &&
		held.tries < HELD_WINDOW_TRIES &&
		(held.from === null ||
			(Number.isSafeInteger(held.from) && held.from >= 0 &&
				typeof prior?.server_knowledge === "number" && held.from <= prior.server_knowledge))
	) return held;
	return undefined;
}

/** Only a local transaction-window read can be deferred to the next sync. */
class TransactionWindowUnavailable extends Error {}

/** YNAB did not give this one list: a 5xx after the retries, or an answer that
 *  cannot be read. Access, rate limit and network errors hold for every list. */
function isListUnavailable(error: unknown): boolean {
	return isServerFault(error) || error instanceof SyntaxError ||
		(error instanceof Error && error.message.startsWith("ynab_response_malformed:"));
}

function isServerFault(error: unknown): boolean {
	if (error instanceof YnabHttpError) return error.status >= 500 && error.status < 600;
	return error instanceof Error && /\bretryable status 5\d\d\b/i.test(error.message);
}

const transactionWindowKey = (budgetId: string) => `${budgetId}:transactions-window`;

/** Hosts that cannot store the gap get the specified plain skip instead.
 * They must keep their older position rather than pretending it advanced. */
async function transactionGap(
	ctx: Pick<BudgetCtx, "emit" | "itemNotRead">,
	item: ItemNotRead,
): Promise<void> {
	if (ctx.itemNotRead) {
		await ctx.itemNotRead(item);
	} else {
		await ctx.emit(itemNotRead(item, new Set()));
	}
}

// YNAB allows 200 requests per hour per token; share the detail budget across budgets.
const MATCH_CHECK_LIMIT = 60;

function matchedImport(row: YnabTransaction): boolean {
	return (
		row.deleted === false &&
		typeof row.import_id === "string" &&
		row.import_id.length > 0 &&
		typeof row.matched_transaction_id === "string" &&
		row.matched_transaction_id.length > 0
	);
}

function validTransactionId(id: unknown): id is string {
	return (
		typeof id === "string" &&
		validateRecord("transactions", { id, deleted: true }).ok
	);
}

/** The token or its rights are the problem, so every request would fail. */
function isYnabAccessError(error: unknown): boolean {
	return (
		(error instanceof YnabHttpError && [401, 403].includes(error.status)) ||
		(error instanceof Error && error.message === "ynab_auth_failed")
	);
}

function isYnabRateLimit(error: unknown): boolean {
	return (
		(error instanceof YnabHttpError && error.status === 429) ||
		(error instanceof Error && error.message === "ynab_rate_limited")
	);
}

function stopTransactionDetails(error: unknown): boolean {
	return (
		isYnabRetryableError(error) ||
		isYnabRateLimit(error) ||
		isYnabAccessError(error)
	);
}

export async function collectTransactions(
	ctx: BudgetCtx,
	accounts: readonly YnabAccount[],
): Promise<CoverageFact> {
	const {
		budgetId,
		currencyIsoCode,
		budgetOrdinal = 0,
		request,
		token,
		state,
		newState,
		requested,
		emit,
		transactionDetails = { remaining: MATCH_CHECK_LIMIT, budgetsLeft: 1 },
		isRecordSelected,
		trackAndEmit,
		progress,
	} = ctx;
	const stream = requested.get("transactions");
	const txnState = state.transactions as
		| Record<string, YnabTransactionCursor>
		| undefined;
	const prior = txnState?.[budgetId];
	const timeRange = stream?.time_range;
	const scopeSince = timeRange?.since
		? utcDateForTimestamp(timeRange.since)
		: undefined;
	if (
		(timeRange?.since && !scopeSince) ||
		(timeRange?.until && !utcDateForTimestamp(timeRange.until))
	) {
		throw new Error("ynab_invalid_transaction_time_range");
	}
	const sinceDate =
		scopeSince && scopeSince > TRANSACTION_HISTORY_FLOOR
			? scopeSince
			: TRANSACTION_HISTORY_FLOOR;
	const resources = resourceSet(stream);
	const dateScoped = Boolean(timeRange?.since || timeRange?.until);
	const unscoped = !resources && !dateScoped;
	// `until` stays out of the fingerprint: the runtime refuses to save STATE
	// after withholding a row at or after `until`, so such a cursor never
	// passes a row a wider sync would need.
	const fingerprint = scopeFingerprint(stream, false);
	const priorKnowledge = prior?.server_knowledge;
	const scopeChanged =
		priorKnowledge !== undefined &&
		(prior?.scope_fingerprint !== fingerprint ||
			rowsLackCurrency(currencyIsoCode, prior));
	const knowledge = scopeChanged ? undefined : priorKnowledge;
	const held = scopeChanged ? undefined : heldTransactionWindow(prior);
	const from = scopeChanged ? 1 : held ? held.from : (knowledge ?? null);
	const inScope = (row: YnabTransaction) =>
		withinTimeRange(row.date, timeRange);
	const fetchContext = {
		stream: "transactions",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
	};
	await progress("Fetching YNAB transactions window", fetchContext);
	const accountTypeById = new Map(
		accounts.map((account) => [account.id, account.type]),
	);

	const transactionPath = `/budgets/${budgetId}/transactions`;
	const readWindow = async (
		options: YnabFetchOptions,
		floor = options.knowledge,
	) => {
		const res = await request<YnabTransactionsResponse>(
			transactionPath,
			token,
			options,
			progress,
			{ ...fetchContext, cursor_present: options.knowledge !== undefined },
		);
		if (
			!Array.isArray(res?.data?.transactions) ||
			!Number.isSafeInteger(res.data.server_knowledge) ||
			res.data.server_knowledge < 0
		) {
			throw new Error("ynab_response_malformed: invalid transaction window");
		}
		if (floor !== undefined && res.data.server_knowledge < floor)
			throw new Error("ynab_response_stale: transaction window");
		return res.data;
	};
	let backfill: YnabTransactionsResponse["data"] | undefined;
	if (unscoped && knowledge !== undefined && from !== null && !prior?.history_backfilled) {
		try {
			backfill = await readWindow({ sinceDate }, knowledge);
		} catch (error) {
			if (stopTransactionDetails(error)) transactionDetails.remaining = 0;
		}
	}
	// YNAB leaves out rows older than a year unless `since_date` is sent, also
	// from a list of changes, while its position moves on: always send it.
	// Rewind through changes (including deletes), not a live-only inventory.
	let window: YnabTransactionsResponse["data"];
	try {
		window = await readWindow(
			from === null ? { sinceDate } : {
				knowledge: from,
				sinceDate: scopeChanged ? TRANSACTION_HISTORY_FLOOR : sinceDate,
			},
			priorKnowledge,
		);
	} catch (error) {
		if (!isListUnavailable(error)) throw error;
		throw new TransactionWindowUnavailable("YNAB transaction window unavailable", { cause: error });
	}
	const cursor = window.server_knowledge;
	const pending = new Set(
		Array.isArray(prior?.pending_hidden_check)
			? prior.pending_hidden_check.filter(validTransactionId)
			: [],
	);
	const current = new Map<string, YnabTransaction>();
	let invalidIds = 0;
	for (const row of window.transactions) {
		if (!validTransactionId(row?.id)) {
			invalidIds += 1;
			continue;
		}
		current.set(row.id, row);
		if (matchedImport(row)) pending.add(row.id);
	}
	const invalidWindowIds = invalidIds;
	let invalidBackfill = false;
	const staged = new WeakMap<
		YnabTransaction,
		{ record: RecordData; valid: boolean }
	>();
	const stage = (row: YnabTransaction) => {
		let entry = staged.get(row);
		if (!entry) {
			const date =
				typeof row.date === "string" &&
				utcDateForTimestamp(row.date) === row.date
					? row.date
					: undefined;
			// Do not let a malformed split array throw before the other
			// transactions can be staged. The invalid row is accounted below.
			const malformedSplit = row.deleted !== true && row.subtransactions != null &&
				!Array.isArray(row.subtransactions);
			const record =
				row.deleted === true
					? { id: row.id, deleted: true, ...(date ? { date } : {}) }
					: malformedSplit ? { id: row.id }
						: transactionRecord(row, budgetId, accountTypeById, currencyIsoCode);
			entry = {
				record,
				valid:
					row.deleted === true
						? validTransactionId(row.id)
						: validateRecord("transactions", record).ok,
			};
			staged.set(row, entry);
		}
		return entry;
	};
	// The scope-change replay already checked the hidden history when unscoped.
	let reconciled =
		prior?.hidden_match_reconciled === true || (scopeChanged && unscoped);
	const replayNeeded = knowledge !== undefined && unscoped && !reconciled;
	if (replayNeeded) {
		try {
			const replay =
				from === 1
					? window
					: await readWindow(
							{ knowledge: 1, sinceDate: TRANSACTION_HISTORY_FLOOR },
							knowledge,
						);
			for (const row of replay.transactions) {
				if (!validTransactionId(row?.id) || !matchedImport(row)) continue;
				const newer = current.get(row.id);
				if (!newer || matchedImport(newer) || !stage(newer).valid)
					pending.add(row.id);
			}
			reconciled = true;
		} catch (error) {
			if (stopTransactionDetails(error)) transactionDetails.remaining = 0;
		}
	}

	const rows = new Map<string, YnabTransaction>();
	for (const row of backfill?.transactions ?? []) {
		if (!validTransactionId(row?.id)) {
			invalidIds += 1;
			invalidBackfill = true;
		} else if (row.deleted === false && !pending.has(row.id))
			rows.set(row.id, row);
	}
	for (const [id, row] of current) {
		if (
			pending.has(id) &&
			(((scopeChanged || knowledge !== undefined) && matchedImport(row)) ||
				!stage(row).valid ||
				(row.deleted !== true && !inScope(row)))
		) {
			rows.delete(id);
		} else {
			rows.set(id, row);
		}
	}
	const allowance = Math.ceil(
		transactionDetails.remaining / transactionDetails.budgetsLeft,
	);
	const unresolved = [...pending].filter((id) => !rows.has(id));
	let full =
		backfill && backfill.server_knowledge >= cursor ? backfill : undefined;
	if (!full && unresolved.length > allowance && allowance > 0) {
		try {
			full = await readWindow({ sinceDate: TRANSACTION_HISTORY_FLOOR }, cursor);
		} catch (error) {
			if (stopTransactionDetails(error)) transactionDetails.remaining = 0;
		}
	}
	// A full list supplies only positive evidence. A malformed current row is not superseded by a list observation.
	for (const row of full?.transactions ?? []) {
		if (
			row?.deleted !== false ||
			!pending.has(row.id) ||
			rows.has(row.id) ||
			!inScope(row) ||
			!stage(row).valid
		)
			continue;
		const newer = current.get(row.id);
		if (!newer || matchedImport(newer)) rows.set(row.id, row);
	}

	const deletes = new Set<string>();
	const retried = new Set<string>();
	for (const id of unresolved
		.filter((key) => !rows.has(key))
		.slice(0, allowance)) {
		if (transactionDetails.remaining === 0) break;
		transactionDetails.remaining -= 1;
		retried.add(id);
		try {
			const detail = await request<{ data: { transaction: YnabTransaction } }>(
				`${transactionPath}/${encodeURIComponent(id)}`,
				token,
			);
			const row = detail?.data?.transaction;
			if (row?.id === id && stage(row).valid) {
				rows.set(id, row);
			}
		} catch (error) {
			if (error instanceof YnabHttpError && error.status === 404) {
				deletes.add(id);
				continue;
			}
			if (stopTransactionDetails(error)) {
				transactionDetails.remaining = 0;
				break;
			}
		}
	}

	const considered = new Set(pending);
	const unreadableWindowIds = new Set<string>();
	let covered = 0;
	const emitTransaction = async (
		id: string,
		record: RecordData,
		valid = true,
	) => {
		considered.add(id);
		// A bare delete has no date with which to authorize a scoped emission.
		if (record.deleted === true && dateScoped && !record.date) {
			pending.add(id);
			return;
		}
		await trackAndEmit("transactions", record);
		if (
			valid &&
			(isRecordSelected?.("transactions", record) ??
				(!resources || resources.has(id)))
		) {
			covered += 1;
			pending.delete(id);
		}
	};
	for (const [id, row] of rows) {
		if (pending.has(id) && row.deleted !== true && !inScope(row)) continue;
		const { record, valid } = stage(row);
		if (!valid) {
			// A runtime shape skip would discard the whole multi-budget
			// cursor. Account for the missing row, retaining the window below;
			// a hidden-match ID already has its independent detail queue.
			considered.add(id);
			if (!pending.has(id)) {
				if (current.has(id)) unreadableWindowIds.add(id);
				else invalidBackfill = true;
			}
			continue;
		}
		await emitTransaction(id, record);
	}
	// After the new rows: an import that YNAB merged into another goes only once
	// the row that holds it was sent.
	for (const id of deletes) await emitTransaction(id, { id, deleted: true });
	const unreadable = invalidWindowIds + unreadableWindowIds.size;
	const tries = (held?.tries ?? 0) + 1;
	const nextHeld = unreadable > 0 && tries < HELD_WINDOW_TRIES ? { from, tries } : undefined;
	if (nextHeld) {
		// Re-reading a failed window is not a planned continuation. STATE
		// retains the rewind and coverage below reports the real shortfall.
		await progress("YNAB has unreadable transaction rows; their change window remains owed.", { stream: "transactions" });
	} else if (unreadable > 0) {
		const permanent = async (recordKey: string, locator: NonNullable<ItemNotRead["locator"]>) =>
			transactionGap(ctx, {
				stream: "transactions", recordKey, locator,
				reason: "source_unrepresentable",
				message: "YNAB still returned an unreadable transaction after five reads.",
				otherwise: { reason: "ynab_transaction_unrepresentable",
					recovery_hint: { action: "manual_action_required", retryable: false } },
			});
		for (const id of unreadableWindowIds)
			await permanent(id, { kind: "ynab.transaction", budget_id: budgetId, transaction_id: id });
		// No usable record identity exists: refer to the window, not a
		// fabricated transaction or any financial row content.
		if (invalidWindowIds > 0)
			await permanent(`${transactionWindowKey(budgetId)}:unreadable:${from ?? "initial"}`,
				{ kind: "ynab.transaction_window", budget_id: budgetId, from_knowledge: from });
	}
	const enumeratedFull =
		unscoped &&
		((!scopeChanged && from === null) || backfill !== undefined);
	const enumeratedFresh =
		enumeratedFull && unreadable === 0 && !invalidBackfill &&
		pending.size === 0 && (!replayNeeded || reconciled);
	const windowLabel =
		replayNeeded && !reconciled
			? "Processed YNAB transactions checkpoint window; older duplicate checks still pending"
			: enumeratedFresh
				? "Processed YNAB transactions window"
				: "Processed YNAB transactions checkpoint window";
	await progress(windowLabel, {
		...fetchContext,
		phase: "page",
		item_count: rows.size,
		total_seen: rows.size,
		cursor_present: true,
		count: covered,
		total: rows.size,
	});
	const txns =
		(newState.transactions as
			| Record<string, YnabTransactionCursor>
			| undefined) ?? {};
	txns[budgetId] = {
		server_knowledge: cursor,
		scope_fingerprint: fingerprint,
		...(nextHeld ? { held: nextHeld } : {}),
		...currencyAnnotation(currencyIsoCode, prior, rows.values()),
		...(reconciled ? { hidden_match_reconciled: true } : {}),
		...(pending.size
			? {
					pending_hidden_check: [...pending].sort(
						(a, b) => Number(retried.has(a)) - Number(retried.has(b)),
					),
				}
			: {}),
		// One old row that can never be read must not start the whole history
		// read again at each sync; the coverage says that it is missing.
		...(prior?.history_backfilled || (enumeratedFull && !nextHeld)
			? { history_backfilled: true }
			: {}),
	};
	newState.transactions = txns;
	await emit({
		type: "STATE",
		stream: "transactions",
		cursor: newState.transactions,
	});
	return { considered: considered.size + invalidIds, covered, enumeratedFresh };
}

/**
 * One budget's contribution to the `scheduled_transactions` whole-stream
 * coverage proof. A delta response can prove nonzero coverage, but an empty
 * delta response is reconciled with one uncursored walk before it can prove a
 * source boundary.
 */
export interface ScheduledTransactionsBudgetFact {
	budgetId: string;
	/** Rows this call's response held — the enumerated boundary size. */
	considered: number;
	/**
	 * Rows this run objectively accounted for (validated + emitted) — NEVER
	 * aliased to `considered`. A row present in the response is "considered"
	 * but not automatically "covered": `validateRecord` (the same shape-check
	 * the runtime's emitRecord applies) can reject a malformed row, in which
	 * case it never emits and must not be claimed as covered — else the proof
	 * would overclaim coverage of a row that was in fact dropped.
	 */
	covered: number;
	enumeratedFresh: boolean;
}

export async function collectScheduledTransactions(
	ctx: BudgetCtx,
): Promise<ScheduledTransactionsBudgetFact> {
	const {
		budgetId,
		currencyIsoCode,
		budgetOrdinal = 0,
		request,
		token,
		trackAndEmit,
		progress,
	} = ctx;
	const window = scopedKnowledgeWindow(ctx, ["scheduled_transactions"]);
	const { knowledge } = window;
	await progress("Fetching YNAB scheduled transactions window", {
		stream: "scheduled_transactions",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: knowledge !== undefined,
	});
	let res = await request<YnabScheduledTransactionsResponse>(
		`/budgets/${budgetId}/scheduled_transactions`,
		token,
		knowledge === undefined ? {} : { knowledge },
		progress,
		{
			stream: "scheduled_transactions",
			phase: "fetch",
			offset_ordinal: budgetOrdinal,
			cursor_present: knowledge !== undefined,
		},
	);
	let enumeratedFresh = window.fresh;
	requireYnabRows(res, "scheduled_transactions");
	if (!enumeratedFresh && res.data.scheduled_transactions.length === 0) {
		res = await request<YnabScheduledTransactionsResponse>(
			`/budgets/${budgetId}/scheduled_transactions`,
			token,
			{},
			progress,
			{
				stream: "scheduled_transactions",
				phase: "fetch",
				offset_ordinal: budgetOrdinal,
				cursor_present: false,
			},
		);
		requireYnabRows(res, "scheduled_transactions");
		enumeratedFresh = true;
	}
	await progress("Fetched YNAB scheduled transactions window", {
		stream: "scheduled_transactions",
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: res.data.scheduled_transactions.length,
		total_seen: res.data.scheduled_transactions.length,
		cursor_present: true,
		count: res.data.scheduled_transactions.length,
		total: res.data.scheduled_transactions.length,
	});
	// `covered` must equal what this run objectively accounted for — never
	// aliased to the raw response length. A row present in
	// `res.data.scheduled_transactions` is "considered" but not automatically
	// "covered": `validateRecord` (the same shape-check the runtime's
	// emitRecord applies) can reject a malformed row, in which case it never
	// emits and must not be claimed as covered either. `id` is a required
	// string on `YnabScheduledTransaction`, so unlike the runtime's generic
	// emitRecord gate, no separate null-id check is needed here.
	let covered = 0;
	// A readable row outside the chosen dates or records is not missing.
	let leftOut = 0;
	const records: RecordData[] = [];
	for (const s of res.data.scheduled_transactions) {
		const record = scheduledTransactionRecord(s, budgetId, currencyIsoCode);
		records.push(record);
		if (checkpointAdmitsRecord(ctx, "scheduled_transactions", record)) {
			covered += 1;
		} else if (validateRecord("scheduled_transactions", record).ok) {
			leftOut += 1;
		}
		await trackAndEmit("scheduled_transactions", record);
	}
	await checkpointScopedRows(
		ctx,
		"scheduled_transactions",
		res.data.server_knowledge,
		records,
	);
	return {
		budgetId,
		considered: res.data.scheduled_transactions.length - leftOut,
		covered,
		enumeratedFresh,
	};
}

/**
 * Aggregate per-budget `scheduled_transactions` facts into the whole-stream
 * self-coverage proof. Nonzero delta facts remain usable, while a zero fact is
 * emitted only when every budget performed the uncursored reconciliation.
 *
 * `considered` and `covered` are summed independently, never aliased to one
 * another: a per-budget row that failed `validateRecord` raises that
 * budget's `considered` (the API said it existed) without raising `covered`
 * (it was never emitted), so a run with any rejected row honestly reads
 * `partial` rather than a false `complete`.
 */
export function aggregateScheduledTransactionsCoverage(
	facts: readonly ScheduledTransactionsBudgetFact[],
): { considered: number; covered: number } | null {
	if (facts.length === 0) {
		return null;
	}
	return {
		considered: facts.reduce((sum, f) => sum + f.considered, 0),
		covered: facts.reduce((sum, f) => sum + f.covered, 0),
	};
}

async function fetchMonthsIfNeeded(
	ctx: BudgetCtx,
	shouldFetch: boolean,
): Promise<{
	/** Oldest month YNAB named as changed since the last sync. */
	changedFrom?: string;
	/** Every month of the budget, for `month_categories`. */
	detailMonths: YnabMonth[];
	enumeratedFresh: boolean;
	fullScanForDetails: boolean;
	monthList: YnabMonth[];
	serverKnowledge: number;
} | null> {
	if (!shouldFetch) {
		return null;
	}
	const {
		currencyIsoCode,
		budgetId,
		budgetOrdinal = 0,
		request,
		token,
		requested,
		trackAndEmit,
		progress,
	} = ctx;
	const window = scopedKnowledgeWindow(ctx, ["months", "month_categories"]);
	const { knowledge } = window;
	const fullScanForDetails = window.fresh;
	await progress("Fetching YNAB months window", {
		stream: "months",
		phase: "fetch",
		offset_ordinal: budgetOrdinal,
		cursor_present: knowledge !== undefined,
	});
	let res = await request<YnabMonthsResponse>(
		`/budgets/${budgetId}/months`,
		token,
		knowledge === undefined ? {} : { knowledge },
		progress,
		{
			stream: "months",
			phase: "fetch",
			offset_ordinal: budgetOrdinal,
			cursor_present: knowledge !== undefined,
		},
	);
	let enumeratedFresh = window.fresh;
	requireYnabRows(res, "months");
	if (!enumeratedFresh && res.data.months.length === 0) {
		res = await request<YnabMonthsResponse>(
			`/budgets/${budgetId}/months`,
			token,
			{},
			progress,
			{
				stream: "months",
				phase: "fetch",
				offset_ordinal: budgetOrdinal,
				cursor_present: false,
			},
		);
		requireYnabRows(res, "months");
		enumeratedFresh = true;
	}
	const monthList = res.data.months;
	await progress("Fetched YNAB months window", {
		stream: "months",
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: monthList.length,
		total_seen: monthList.length,
		cursor_present: true,
		count: monthList.length,
		total: monthList.length,
	});
	const changedFrom = enumeratedFresh
		? undefined
		: monthList
				.filter((month) => !month.deleted)
				.map((month) => month.month)
				.sort()[0];
	let detailMonths = monthList;
	if (!enumeratedFresh && requested.has("month_categories")) {
		// A category's balance carries over into every later month, and YNAB need
		// not name those months. Only the full list says which ones exist.
		const all = await request<YnabMonthsResponse>(
			`/budgets/${budgetId}/months`,
			token,
			{},
			progress,
			{
				stream: "month_categories",
				phase: "fetch",
				offset_ordinal: budgetOrdinal,
				cursor_present: false,
			},
		);
		requireYnabRows(all, "months");
		detailMonths = all.data.months;
	}
	if (requested.has("months")) {
		const records = monthList.map((month) =>
			monthRecord(month, budgetId, currencyIsoCode),
		);
		for (const record of records) {
			await trackAndEmit("months", record);
		}
		await checkpointScopedRows(
			ctx,
			"months",
			res.data.server_knowledge,
			records,
		);
	}
	return {
		...(changedFrom === undefined ? {} : { changedFrom }),
		detailMonths,
		monthList,
		enumeratedFresh,
		fullScanForDetails,
		serverKnowledge: res.data.server_knowledge,
	};
}

/**
 * How many months one sync asks for, about 20 minutes at YNAB's pace. The app
 * keeps a place only when the sync ends by itself, so a longer walk ends here
 * and the next sync goes on.
 */
export const MONTHS_PER_SYNC = 60;
/** After so many failed months in a row YNAB is down, and not one month bad. */
const MONTHS_FAILED_IN_A_ROW = 3;

/** The walk through the months of one sync, shared by all its budgets. */
interface MonthWalk {
	/** Budgets that still wait for their share of `remaining`. */
	budgetsLeft: number;
	/** A walk that an earlier sync left unfinished has now asked for every month. */
	caughtUp: boolean;
	/** The first failure that did not end the sync. */
	error?: unknown;
	/**
	 * An earlier sync left months of some budget unread. No budget reads its last
	 * months again before those are read: two long plans would take turns, and
	 * the history would hardly ever be complete.
	 */
	goesOn: boolean;
	/** Months that YNAB did not give. The place names them. */
	missed: number;
	/** YNAB asked for a pause, which holds for every budget. */
	rateLimited: boolean;
	/** Months that arrived. */
	read: number;
	remaining: number;
	stopped?: "limit" | "pause";
}

/** One budget's part of the walk. */
interface MonthCategoriesRead {
	/** How many months it wants. */
	months: number;
	read: () => Promise<CoverageFact>;
}

/**
 * Reads the list of months and returns the walk through their categories. The
 * walk comes after everything else of the sync, so nothing else waits for it.
 */
async function collectMonthStreams(ctx: BudgetCtx): Promise<{
	months?: CoverageFact;
	readCategories?: MonthCategoriesRead;
}> {
	const monthsStream = ctx.requested.get("months");
	const monthCategoriesStream = ctx.requested.get("month_categories");
	const monthFetch = await fetchMonthsIfNeeded(
		ctx,
		Boolean(monthsStream || monthCategoriesStream),
	);
	if (!monthFetch) {
		return {};
	}
	const {
		changedFrom,
		detailMonths,
		enumeratedFresh,
		fullScanForDetails,
		monthList,
		serverKnowledge,
	} = monthFetch;

	const facts: Awaited<ReturnType<typeof collectMonthStreams>> = {};
	if (monthsStream) {
		facts.months = coverageForRecords(
			"months",
			monthList.map((month) =>
				monthRecord(month, ctx.budgetId, ctx.currencyIsoCode),
			),
			enumeratedFresh,
		);
	}
	if (monthCategoriesStream) {
		facts.readCategories = {
			months: monthsToRead(
				ctx,
				monthsInScope(detailMonths, monthCategoriesStream),
				monthCategoriesStream,
				fullScanForDetails,
				changedFrom,
			).length,
			read: () =>
				collectMonthCategories(
					ctx,
					detailMonths,
					monthCategoriesStream,
					fetchMonthDetail,
					enumeratedFresh,
					fullScanForDetails,
					serverKnowledge,
					changedFrom,
				),
		};
	}
	return facts;
}

type MonthDetailFetcher = (
	budgetId: string,
	month: string,
	token: string,
	request: YnabRequest,
) => Promise<YnabMonth>;

async function fetchMonthDetail(
	budgetId: string,
	month: string,
	token: string,
	request: YnabRequest,
): Promise<YnabMonth> {
	const monthRes = await request<YnabMonthDetailResponse>(
		`/budgets/${budgetId}/months/${month}`,
		token,
	);
	const envelope = requireYnabObject(monthRes, "wire envelope");
	const data = requireYnabObject(envelope.data, "data");
	const responseMonth = requireYnabObject<YnabMonth>(data.month, "data.month");
	const field = "data.month.categories";
	for (const category of requireYnabArray(responseMonth.categories, field)) {
		requireYnabObject(category, `${field}[]`);
	}
	return responseMonth;
}

type MonthCategoriesCursor = ScopedKnowledge & {
	/**
	 * Every month was asked for once, and the next walk starts here. A walk that
	 * ended before that leaves it out.
	 */
	last_fetched_month?: string;
	/**
	 * Months still to read, in this order: those the walk did not come to, then
	 * those YNAB did not give. A month leaves when it was read, or when the full
	 * list no longer has it.
	 */
	missed_months?: string[];
};

/** Whether an earlier sync ended before it had asked for every month. */
const isUnfinished = (place: MonthCategoriesCursor | undefined): boolean =>
	place?.missed_months !== undefined && place.last_fetched_month === undefined;

/** The months of the budget that the person asked for, oldest first. */
function monthsInScope(
	monthList: readonly YnabMonth[],
	scope: YnabStreamScope,
): string[] {
	return monthList
		.filter((m) => !m.deleted && withinTimeRange(m.month, scope.time_range))
		.map((m) => m.month)
		.sort();
}

/**
 * The months this sync wants, in the order to ask for them. Those that wait
 * from an earlier sync come first, so no edit can keep them waiting. Then come
 * the months from the oldest one YNAB named as changed. When the walks of all
 * budgets are finished, each starts again at its last months, or at the current
 * month when the budget is planned further ahead.
 */
function monthsToRead(
	ctx: BudgetCtx,
	inScope: readonly string[],
	scope: YnabStreamScope,
	fullScan: boolean,
	changedFrom?: string,
): string[] {
	const saved = (
		ctx.state.month_categories as
			| Record<string, MonthCategoriesCursor>
			| undefined
	)?.[ctx.budgetId];
	const { last_fetched_month: last, missed_months: waiting } =
		saved?.scope_fingerprint === scopeFingerprint(scope) ? saved : {};
	if (fullScan || (last === undefined && waiting === undefined)) {
		return [...inScope];
	}
	const [from] = [
		...(last === undefined || ctx.monthWalk?.goesOn
			? []
			: [last, `${nowIso().slice(0, 7)}-01`]),
		...(changedFrom === undefined ? [] : [changedFrom]),
	].sort();
	const known = new Set(inScope);
	return [
		...new Set([
			...(waiting ?? []).filter((month) => known.has(month)),
			...inScope.filter((month) => from !== undefined && month >= from),
		]),
	];
}

export async function collectMonthCategories(
	ctx: BudgetCtx,
	monthList: YnabMonth[],
	monthCategoriesStream: YnabStreamScope,
	fetchMonth: MonthDetailFetcher = fetchMonthDetail,
	enumeratedFresh = false,
	fullScanForDetails = enumeratedFresh,
	serverKnowledge?: number,
	changedFrom?: string,
): Promise<CoverageFact> {
	const {
		budgetId,
		currencyIsoCode,
		budgetOrdinal = 0,
		request,
		token,
		state,
		newState,
		emit,
		trackAndEmit,
		progress,
		monthWalk,
	} = ctx;
	const prior = (
		state.month_categories as Record<string, MonthCategoriesCursor> | undefined
	)?.[budgetId];
	const inScope = monthsInScope(monthList, monthCategoriesStream);
	const months = monthsToRead(
		ctx,
		inScope,
		monthCategoriesStream,
		fullScanForDetails,
		changedFrom,
	);
	const unread = [...months];
	const records: RecordData[] = [];
	const missed: string[] = [];
	let failedInARow = 0;
	// The budgets that want the fewest months come first, so what they leave
	// goes to the others.
	let share = 0;
	if (monthWalk) {
		share = Math.ceil(monthWalk.remaining / monthWalk.budgetsLeft);
		monthWalk.budgetsLeft -= 1;
	}
	// Without a place to save, a walk that ends early would never get further.
	let admitted = true;
	while (unread.length > 0) {
		if (monthWalk && admitted) {
			if (monthWalk.rateLimited) break;
			if (failedInARow === MONTHS_FAILED_IN_A_ROW) {
				monthWalk.stopped = "pause";
				break;
			}
			if (share === 0) {
				monthWalk.stopped ??= "limit";
				break;
			}
			share -= 1;
			monthWalk.remaining -= 1;
		}
		// After a failure try the other end, so that a few bad months in a row
		// don't look like a YNAB that is down.
		const at = failedInARow % 2 === 0 ? 0 : unread.length - 1;
		const month = unread[at] ?? "";
		const asked = months.length - unread.length;
		await progress("Fetching YNAB month categories window", {
			stream: "month_categories",
			phase: "fetch",
			offset_ordinal: budgetOrdinal,
			count: asked + 1,
			total: months.length,
			total_seen: asked,
			cursor_present: Boolean(
				(fullScanForDetails ? undefined : prior?.last_fetched_month) ??
					monthCategoriesStream.time_range?.since,
			),
		});
		let monthCategories: YnabCategory[] = [];
		try {
			const monthDetail = await fetchMonth(budgetId, month, token, request);
			monthCategories = requireYnabArray<YnabCategory>(
				requireYnabObject(monthDetail, "data.month").categories,
				"data.month.categories",
			);
			failedInARow = 0;
			if (monthWalk) monthWalk.read += 1;
		} catch (error) {
			if (!(monthWalk && admitted) || isYnabAccessError(error)) throw error;
			monthWalk.error ??= error;
			if (isYnabRateLimit(error)) {
				monthWalk.rateLimited = true;
				monthWalk.stopped = "pause";
				break;
			}
			missed.push(month);
			monthWalk.missed += 1;
			failedInARow += 1;
		}
		unread.splice(at, 1);
		for (const c of monthCategories) {
			const record = monthCategoryRecord(c, month, budgetId, currencyIsoCode);
			records.push(record);
			admitted &&= checkpointAdmitsRecord(ctx, "month_categories", record);
			await trackAndEmit("month_categories", record);
		}
	}
	const asked = months.length - unread.length;
	await progress("Fetched YNAB month categories windows", {
		stream: "month_categories",
		phase: "page",
		offset_ordinal: budgetOrdinal,
		item_count: asked,
		total_seen: asked,
		cursor_present: asked > 0,
		count: months.length,
		total: months.length,
	});
	// The place that would name the missed months cannot be saved.
	if (!admitted && missed.length > 0) throw monthWalk?.error;
	if (!admitted || (asked === 0 && months.length > 0)) {
		return coverageForRecords("month_categories", records, enumeratedFresh);
	}
	const mcNew =
		(newState.month_categories as
			| Record<string, MonthCategoriesCursor>
			| undefined) ?? {};
	// Rewind by one month so the most recently closed month gets one more pass
	// next run (guards against late-arriving edits). A walk that ended early
	// names every month it did not read instead, so the new `server_knowledge`
	// hides none of them.
	const newest = inScope.at(-1);
	const lastFetched = newest
		? rewindOneMonth(newest)
		: prior?.last_fetched_month;
	const waiting = [...unread, ...missed];
	if (monthWalk && unread.length === 0 && isUnfinished(prior)) {
		monthWalk.caughtUp = true;
	}
	mcNew[budgetId] = {
		scope_fingerprint: scopeFingerprint(monthCategoriesStream),
		...currencyAnnotation(currencyIsoCode, prior, records),
		...(serverKnowledge === undefined
			? {}
			: { server_knowledge: serverKnowledge }),
		...(lastFetched === undefined || unread.length > 0
			? {}
			: { last_fetched_month: lastFetched }),
		...(waiting.length === 0 ? {} : { missed_months: waiting }),
	};
	newState.month_categories = mcNew;
	await emit({
		type: "STATE",
		stream: "month_categories",
		cursor: newState.month_categories,
	});
	return coverageForRecords("month_categories", records, enumeratedFresh);
}

/**
 * What the sync says about the months it did not read, instead of the usual
 * counts. False: there are none.
 */
async function reportUnreadMonths(
	ctx: CollectContext,
	walk: MonthWalk,
	{ considered, covered }: { considered: number; covered: number },
): Promise<boolean> {
	const { missed, stopped } = walk;
	if (!stopped && missed === 0) return false;
	const missedWords =
		missed === 0
			? []
			: [
					missed === 1
						? "YNAB did not give 1 month of your category history, and the next sync asks for it again."
						: `YNAB did not give ${missed} months of your category history, and the next sync asks for them again.`,
				];
	const message = [
		...(stopped === "limit"
			? [
					"Your monthly category history is too long for one sync, so the next syncs read the rest.",
				]
			: stopped === "pause"
				? [
						"YNAB asked for a pause or did not answer, so the next sync reads the rest of your monthly category history.",
					]
				: []),
		...missedWords,
	].join(" ");
	// A refused month is still owed, not part of a complete continuation.
	if (stopped && missed === 0 && !ctx.dropsPlaceBesideNotice) {
		await ctx.emit(
			moreToCome({
				stream: "month_categories",
				reason: "ynab_month_history_deferred",
				message,
				boundary: "month_categories",
				positionSaved: true,
				read: covered,
			}),
		);
		return true;
	}
	for (const part of notedMissing({
		ctx,
		// Always short: at least one month is missing.
		considered: considered + Math.max(missed, 1),
		covered,
		message,
		reason: "ynab_months_unread_deferred",
		stream: "month_categories",
		notedInState: true,
	})) {
		await ctx.emit(part);
	}
	return true;
}

interface CollectForBudgetFacts {
	accounts?: AccountsBudgetFact;
	categories?: CoverageFact;
	categoryGroups?: CoverageFact;
	months?: CoverageFact;
	payeeLocations?: PayeeLocationsBudgetFact;
	payees?: CoverageFact;
	readMonthCategories?: MonthCategoriesRead;
	scheduledTransactions?: ScheduledTransactionsBudgetFact;
	transactions?: CoverageFact;
}

/** What this sync could not read, over all its budgets. */
interface UnreadLists {
	/** Streams with a list that did not come, and for how many budgets. */
	incomplete: Map<string, number>;
	/** The list asked for last did not come, with an error of YNAB's server. */
	lastFailed: boolean;
	/** Budgets whose transactions did not come. */
	transactions: string[];
}

/**
 * Read one list of one budget. A list that YNAB does not give waits for the
 * next sync, and the other lists go on. When YNAB's server fails twice in a
 * row, YNAB is down, so the sync ends. A damaged answer does not say that.
 */
async function readList<T>(
	unread: UnreadLists,
	streams: readonly string[],
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		const list = await read();
		unread.lastFailed = false;
		return list;
	} catch (error) {
		if (!isListUnavailable(error)) throw error;
		const isDown = isServerFault(error);
		if (isDown && unread.lastFailed) throw error;
		unread.lastFailed = isDown;
		for (const stream of streams)
			unread.incomplete.set(stream, (unread.incomplete.get(stream) ?? 0) + 1);
		return undefined;
	}
}

async function collectForBudget(
	ctx: BudgetCtx,
	unread: UnreadLists,
): Promise<CollectForBudgetFacts> {
	const { requested } = ctx;
	const wantsAccountRecords =
		requested.has("accounts") || requested.has("account_stats");
	const wantsTransactions = requested.has("transactions");
	let accounts: AccountsBudgetFact | undefined;
	let transactions: CoverageFact | undefined;
	const accountList =
		wantsAccountRecords || wantsTransactions
			? await readList(
					unread,
					// A stats-only run also updates the accounts checkpoint on success.
					[
						...(wantsAccountRecords ? ["accounts", "account_stats"] : []),
						"transactions",
					],
					() => fetchBudgetAccounts(ctx),
				)
			: undefined;
	if (wantsAccountRecords && accountList) {
		accounts = await collectAccounts(ctx, accountList);
	}
	const { categories, categoryGroups } =
		(requested.has("categories") || requested.has("category_groups")
			? await readList(unread, ["categories", "category_groups"], () =>
					collectCategoriesAndGroups(ctx),
				)
			: undefined) ?? {};
	const payees = requested.has("payees")
		? await readList(unread, ["payees"], () => collectPayees(ctx))
		: undefined;
	const payeeLocations = requested.has("payee_locations")
		? await readList(unread, ["payee_locations"], () =>
				collectPayeeLocations(ctx),
			)
		: undefined;
	if (wantsTransactions && accountList) {
		try {
			transactions = await collectTransactions(ctx, accountList.accounts);
			unread.lastFailed = false;
		} catch (error) {
			if (!(error instanceof TransactionWindowUnavailable)) throw error;
			const isDown = isServerFault(error.cause);
			if (isDown && unread.lastFailed) throw error.cause;
			unread.lastFailed = isDown;
			unread.transactions.push(ctx.budgetId);
		}
	}
	const scheduledTransactions = requested.has("scheduled_transactions")
		? await readList(unread, ["scheduled_transactions"], () =>
				collectScheduledTransactions(ctx),
			)
		: undefined;
	const { months, readCategories } =
		(requested.has("months") || requested.has("month_categories")
			? await readList(unread, ["months", "month_categories"], () =>
					collectMonthStreams(ctx),
				)
			: undefined) ?? {};

	return {
		...(accounts === undefined ? {} : { accounts }),
		...(categories === undefined ? {} : { categories }),
		...(categoryGroups === undefined ? {} : { categoryGroups }),
		...(months === undefined ? {} : { months }),
		...(payeeLocations === undefined ? {} : { payeeLocations }),
		...(payees === undefined ? {} : { payees }),
		...(readCategories === undefined
			? {}
			: { readMonthCategories: readCategories }),
		...(scheduledTransactions === undefined ? {} : { scheduledTransactions }),
		...(transactions === undefined ? {} : { transactions }),
	};
}

/** Inputs for the `budgets` full-sync stream, extracted from `collect()` so the
 *  considered/covered declaration is unit-testable without the live API. */
export interface BudgetsStreamDeps {
	collectionMode?: CollectContext["collectionMode"];
	budgets: readonly YnabBudget[];
	emit: CollectContext["emit"];
	newState: Record<string, unknown>;
	state: Record<string, unknown>;
	trackAndEmit: TrackedEmitRecord;
	/** The YNAB user the access token belongs to. */
	userId?: string | undefined;
}

/**
 * Emit the `budgets` entity stream. `/budgets` is a full-collection endpoint
 * with no `server_knowledge` delta, so the run re-enumerates the whole budget
 * inventory every time and gates each row through a per-record fingerprint
 * (excluding the two calendar/clock fields, see `BUDGET_FINGERPRINT_EXCLUDE`) so
 * an unchanged budget is not re-emitted — without this gate each run appended a
 * new version per budget (~273/budget in the 2026-05-26 churn report).
 *
 * Because the run suppresses unchanged rows, on a steady-state run `collected`
 * is a churn-reduced subset (often 0), not a coverage count. The stream declares
 * `considered = budgets.length` (the enumerated boundary) alongside an objective
 * `covered` count — emitted plus suppressed-because-unchanged, tallied at the
 * loop site from per-record outcomes — so the Collection Report reads `complete`
 * instead of a false `partial` (define-connector-progress-evidence-contract
 * task 4.4). `covered` is counted independently from `budgets.length`: a future
 * malformed-row drop before the gate would raise `considered` without raising
 * `covered`, leaving an honest `partial`. Empty required/hydrated key sets — a
 * list stream with no detail-hydration phase, so considered-vs-covered is the
 * only coverage axis.
 */
export async function emitBudgetsStream(
	deps: BudgetsStreamDeps,
): Promise<void> {
	const { budgets, state, newState, emit, trackAndEmit, userId } = deps;
	const cursor = openBudgetCursor(state, deps.collectionMode);
	const prior = state.budgets as
		| (Partial<ListedCheckpoint> & { user_id?: string })
		| undefined;
	let covered = 0;
	for (const b of budgets) {
		const record = budgetRecord(b);
		if (!validateRecord("budgets", record).ok) {
			continue;
		}
		if (!cursor.shouldEmit(record)) {
			// Suppressed because unchanged since the prior run. The budget is still
			// accounted for as covered — `/budgets` re-enumerated it and the run
			// deliberately chose not to re-emit it.
			covered += 1;
			continue;
		}
		await trackAndEmit("budgets", record);
		covered += 1;
	}
	await emitDetailCoverage(
		{ emit },
		{
			stream: "budgets",
			stateStream: "budgets",
			requiredKeys: [],
			hydratedKeys: [],
			considered: budgets.length,
			covered,
		},
	);
	const settle = async (): Promise<object> => {
		// Whose budgets these are is unknown: this list settles nothing.
		if (userId === undefined && prior?.user_id !== undefined) {
			const { missed: _, ...rest } = prior;
			return { ...rest, ...stillMissed(prior, budgets) };
		}
		const sameUser = userId !== undefined && prior?.user_id === userId;
		// Another user's budgets are not in this list, and that says nothing about
		// them: forget them without deleting them.
		if (!sameUser) cursor.dropUnseenIds();
		const user = userId === undefined ? {} : { user_id: userId };
		if (!sameUser) return { ...user, fingerprints: cursor.toState() };
		const listed =
			covered === budgets.length
				? await settleMissing("budgets", cursor, prior, emit, trackAndEmit)
				: { fingerprints: cursor.toState(), ...stillMissed(prior, budgets) };
		return { ...user, ...listed };
	};
	const budgetsCursor = { ...(await settle()), fetched_at: nowIso() };
	await emit({ type: "STATE", stream: "budgets", cursor: budgetsCursor });
	newState.budgets = budgetsCursor;
}

/**
 * Emit a whole-stream self-coverage DETAIL_COVERAGE for one aggregated
 * `{ considered, covered }` pair, or do nothing when the stream wasn't
 * requested (`aggregate` passed as `null`) or the aggregator withheld proof
 * (e.g. a stray non-fresh budget, or zero budgets ran — see
 * `aggregateAccountsCoverage`/`aggregatePayeeLocationsCoverage`/
 * `aggregateScheduledTransactionsCoverage`). Centralizes the identical
 * `stream === stateStream`, empty-key-sets shape shared by every
 * required-by-default whole-stream proof in this connector.
 */
async function emitWholeStreamCoverage(
	emit: CollectContext["emit"],
	stream: string,
	aggregate: {
		considered: number;
		covered: number;
		enumeratedFresh?: boolean;
	} | null,
	enumeratedFresh = aggregate?.enumeratedFresh ?? false,
): Promise<void> {
	if (!aggregate) {
		return;
	}
	if (aggregate.considered === 0 && !enumeratedFresh) {
		return;
	}
	await emitDetailCoverage(
		{ emit },
		{
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered: aggregate.considered,
			covered: aggregate.covered,
		},
	);
}

interface YnabCoverageFacts {
	accounts: AccountsBudgetFact[];
	categories: CoverageFact[];
	categoryGroups: CoverageFact[];
	monthCategories: CoverageFact[];
	months: CoverageFact[];
	payeeLocations: PayeeLocationsBudgetFact[];
	payees: CoverageFact[];
	scheduledTransactions: ScheduledTransactionsBudgetFact[];
	transactions: CoverageFact[];
}

function appendBudgetFacts(
	collection: YnabCoverageFacts,
	facts: CollectForBudgetFacts,
): void {
	if (facts.accounts) {
		collection.accounts.push(facts.accounts);
	}
	if (facts.categories) {
		collection.categories.push(facts.categories);
	}
	if (facts.categoryGroups) {
		collection.categoryGroups.push(facts.categoryGroups);
	}
	if (facts.months) {
		collection.months.push(facts.months);
	}
	if (facts.payeeLocations) {
		collection.payeeLocations.push(facts.payeeLocations);
	}
	if (facts.payees) {
		collection.payees.push(facts.payees);
	}
	if (facts.scheduledTransactions) {
		collection.scheduledTransactions.push(facts.scheduledTransactions);
	}
	if (facts.transactions) {
		collection.transactions.push(facts.transactions);
	}
}

/** How much of a stream came, over the budgets whose list was read. */
function coverageOf(
	stream: string,
	facts: YnabCoverageFacts,
): { considered: number; covered: number } | null {
	const accounts = aggregateAccountsCoverage(facts.accounts);
	switch (stream) {
		case "accounts":
			return accounts.accounts;
		case "account_stats":
			return accounts.accountStats;
		case "categories":
			return aggregateCoverageFacts(facts.categories);
		case "category_groups":
			return aggregateCoverageFacts(facts.categoryGroups);
		case "month_categories":
			return aggregateCoverageFacts(facts.monthCategories);
		case "months":
			return aggregateCoverageFacts(facts.months);
		case "payee_locations":
			return aggregatePayeeLocationsCoverage(facts.payeeLocations);
		case "payees":
			return aggregateCoverageFacts(facts.payees);
		case "scheduled_transactions":
			return aggregateScheduledTransactionsCoverage(facts.scheduledTransactions);
		case "transactions":
			return aggregateCoverageFacts(facts.transactions);
		default:
			return null;
	}
}

async function emitYnabCoverage(
	emit: CollectContext["emit"],
	requested: ReadonlyMap<string, unknown>,
	facts: YnabCoverageFacts,
): Promise<void> {
	if (requested.has("accounts") || requested.has("account_stats")) {
		const { accounts, accountStats } = aggregateAccountsCoverage(
			facts.accounts,
		);
		await emitWholeStreamCoverage(
			emit,
			"accounts",
			requested.has("accounts") ? accounts : null,
			true,
		);
		await emitWholeStreamCoverage(
			emit,
			"account_stats",
			requested.has("account_stats") ? accountStats : null,
			true,
		);
	}

	if (requested.has("payee_locations")) {
		await emitWholeStreamCoverage(
			emit,
			"payee_locations",
			aggregatePayeeLocationsCoverage(facts.payeeLocations),
			true,
		);
	}
	if (requested.has("category_groups")) {
		await emitWholeStreamCoverage(
			emit,
			"category_groups",
			aggregateCoverageFacts(facts.categoryGroups),
		);
	}
	if (requested.has("categories")) {
		await emitWholeStreamCoverage(
			emit,
			"categories",
			aggregateCoverageFacts(facts.categories),
		);
	}
	if (requested.has("payees")) {
		await emitWholeStreamCoverage(
			emit,
			"payees",
			aggregateCoverageFacts(facts.payees),
		);
	}
	if (requested.has("transactions")) {
		await emitWholeStreamCoverage(
			emit,
			"transactions",
			aggregateCoverageFacts(facts.transactions),
		);
	}
	if (requested.has("months")) {
		await emitWholeStreamCoverage(
			emit,
			"months",
			aggregateCoverageFacts(facts.months),
		);
	}
	if (requested.has("month_categories")) {
		await emitWholeStreamCoverage(
			emit,
			"month_categories",
			aggregateCoverageFacts(facts.monthCategories),
		);
	}
	if (requested.has("scheduled_transactions")) {
		await emitWholeStreamCoverage(
			emit,
			"scheduled_transactions",
			aggregateScheduledTransactionsCoverage(facts.scheduledTransactions),
			facts.scheduledTransactions.length > 0 &&
				facts.scheduledTransactions.every((fact) => fact.enumeratedFresh),
		);
	}
}

/**
 * The production `collect()` callback `runConnector` invokes. Extracted to a
 * named export so integration tests can drive the exact same top-level
 * orchestration (budgets fetch → per-budget loop → whole-stream coverage
 * aggregation) that a real run executes, rather than re-implementing a
 * parallel path that could silently diverge from production.
 *
 * `request` is the sole seam for a deterministic test double: it defaults to
 * the real governed `ynab()` (pacing + retry via the module-level
 * `httpGovernor`), and every downstream fetch — including the ones inside
 * `collectForBudget`/`fetchMonthDetail` — flows through this single injected
 * function via `BudgetCtx.request`. A test override never touches the
 * governor or `fetch`, so a fixture-driven run incurs none of
 * `ynabPacingProfile()`'s real per-request pacing floor. This is a plain
 * function-injection seam — no test-only env flag, no mutable global, no
 * parallel orchestration.
 */
export async function ynabCollect(
	ctx: CollectContext,
	request: YnabRequest = ynab,
): Promise<void> {
	const {
		state,
		collectionMode,
		replacesLists,
		requested,
		credentials,
		emit,
		emitRecord: trackAndEmit,
		isRecordSelected,
		itemNotRead,
		detailGaps,
		progress,
		reportStreamFailure,
	} = ctx;
	const token = credentials.YNAB_PERSONAL_ACCESS_TOKEN;
	if (!token) {
		throw new Error("ynab_auth_failed");
	}

	const newState: Record<string, unknown> = JSON.parse(JSON.stringify(state));
	const runProgress: ProgressFn = progress;
	const incomplete = new Map<string, number>();
	const transactionFailures: string[] = [];
	const unread: UnreadLists = {
		incomplete,
		lastFailed: false,
		transactions: transactionFailures,
	};
	const transactionSuccesses = new Set<string>();
	// Each checkpoint has a place for every budget, and a budget whose list did
	// not come keeps its old one there. `account_stats` only has the day.
	const heldState = new Map<string, Parameters<EmitFn>[0]>();
	const emitBudgetMessage: EmitFn = (message) => {
		if (message.type === "STATE") {
			heldState.set(message.stream, message);
			return Promise.resolve();
		}
		return emit(message);
	};

	// 1. Budgets — always fetched; needed to enumerate downstream streams.
	await runProgress("Fetching budgets", {
		stream: "budgets",
		phase: "fetch",
		cursor_present: false,
	});
	const budgetsRes = await request<YnabBudgetsResponse>(
		"/budgets",
		token,
		{},
		progress,
		{
			stream: "budgets",
			phase: "fetch",
			cursor_present: false,
		},
	);
	const { budgets } = budgetsRes.data;
	const budgetIds = budgets.map((b) => b.id);
	const transactionDetails = {
		remaining: MATCH_CHECK_LIMIT,
		budgetsLeft: budgetIds.length,
	};
	await runProgress("Fetched budgets", {
		stream: "budgets",
		phase: "page",
		item_count: budgets.length,
		total_seen: budgets.length,
		cursor_present: true,
		count: budgets.length,
		total: budgets.length,
	});

	if (requested.has("budgets")) {
		// The user is only needed to tell a deleted budget from another user's.
		let userId: string | undefined;
		try {
			const user = await request<YnabUserResponse>(
				"/user",
				token,
				{},
				progress,
				{ stream: "budgets", phase: "fetch", cursor_present: false },
			);
			userId = user.data?.user?.id;
		} catch {
			await runProgress(
				"YNAB did not say whose budgets these are. Budgets that are no longer listed are kept until it does",
				{ stream: "budgets" },
			);
		}
		await emitBudgetsStream({
			budgets,
			collectionMode,
			state,
			newState,
			emit,
			trackAndEmit,
			userId,
		});
	}

	const coverageFacts: YnabCoverageFacts = {
		accounts: [],
		categories: [],
		categoryGroups: [],
		monthCategories: [],
		months: [],
		payeeLocations: [],
		payees: [],
		scheduledTransactions: [],
		transactions: [],
	};
	const monthPlaces = state.month_categories as
		| Record<string, MonthCategoriesCursor>
		| undefined;
	// An app that replaces its lists must get every month in one sync.
	const monthWalk: MonthWalk | undefined = replacesLists
		? undefined
		: {
				budgetsLeft: 0,
				caughtUp: false,
				goesOn: budgetIds.some((id) => isUnfinished(monthPlaces?.[id])),
				missed: 0,
				rateLimited: false,
				read: 0,
				remaining: MONTHS_PER_SYNC,
			};
	const monthCategoryReads: MonthCategoriesRead[] = [];
	for (
		let budgetOrdinal = 0;
		budgetOrdinal < budgetIds.length;
		budgetOrdinal += 1
	) {
		const budget = budgets[budgetOrdinal];
		const budgetId = budget?.id;
		if (!budget || !budgetId) {
			continue;
		}
		const facts = await collectForBudget(
			{
				budgetId,
				currencyIsoCode: budgetCurrencyCode(budget),
				collectionMode,
				budgetOrdinal,
				request,
				token,
				state,
				newState,
				transactionDetails,
				monthWalk,
				isRecordSelected,
				itemNotRead,
				requested,
				emit: emitBudgetMessage,
				trackAndEmit,
				progress,
			},
			unread,
		);
		transactionDetails.budgetsLeft -= 1;
		appendBudgetFacts(coverageFacts, facts);
		if (facts.transactions) transactionSuccesses.add(budgetId);
		if (facts.readMonthCategories)
			monthCategoryReads.push(facts.readMonthCategories);
	}
	if (monthWalk) monthWalk.budgetsLeft = monthCategoryReads.length;
	monthCategoryReads.sort((a, b) => a.months - b.months);
	for (const { read } of monthCategoryReads) {
		coverageFacts.monthCategories.push(await read());
	}
	// Nothing new to go on from: the next sync would do the same again.
	if (
		monthWalk?.error !== undefined &&
		((monthWalk.read === 0 && !monthWalk.caughtUp) ||
			(monthWalk.stopped === "pause" &&
				!placeMoved(state.month_categories, newState.month_categories)))
	) {
		throw monthWalk.error;
	}
	if (transactionFailures.length > 0 && transactionSuccesses.size === 0) {
		incomplete.set("transactions", transactionFailures.length);
	} else {
		for (const budgetId of transactionFailures) {
			await transactionGap({ emit, itemNotRead }, {
				stream: "transactions", recordKey: transactionWindowKey(budgetId),
				reason: "temporary_unavailable",
				locator: { kind: "ynab.transaction_window_unavailable", budget_id: budgetId },
				message: "One YNAB budget's transaction window could not be read; its previous position stays.",
				otherwise: { reason: "ynab_budget_transaction_window_unavailable",
					recovery_hint: { action: "retry_by_runtime", retryable: true } },
			});
		}
	}
	for (const gap of detailGaps ?? []) {
		const budgetId = gap.detail_locator?.budget_id;
		if (gap.stream !== "transactions" ||
			gap.detail_locator?.kind !== "ynab.transaction_window_unavailable" ||
			typeof budgetId !== "string" || !transactionSuccesses.has(budgetId) ||
			gap.record_key !== transactionWindowKey(budgetId)) continue;
		await emit({
			type: "DETAIL_GAP_RECOVERED", stream: "transactions",
			gap_id: gap.gap_id, record_key: gap.record_key,
			reference_only: true, ...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
		});
	}
	const finishStream = async (stream: string): Promise<void> => {
		const checkpoint = heldState.get(stream);
		if (checkpoint) await emit(checkpoint);
		const budgetsUnread = incomplete.get(stream);
		if (budgetsUnread === undefined || !requested.has(stream)) return;
		const message = stream === "transactions" && transactionFailures.length > 0
			? "YNAB transaction windows could not be read for one or more budgets, and the next sync asks for them again."
			: `YNAB ${["account_stats", "transactions"].includes(stream) ? "accounts" : stream.replaceAll("_", " ")} could not be read for one or more budgets, and the next sync asks for them again.`;
		if (checkpoint) {
			// The next sync asks again for these budgets alone, so the others go on.
			const read = coverageOf(stream, coverageFacts);
			for (const part of notedMissing({
				ctx,
				considered: (read?.considered ?? 0) + budgetsUnread,
				covered: read?.covered ?? 0,
				message,
				reason: "ynab_list_unread_deferred",
				stream,
				notedInState: true,
			})) {
				await emit(part);
			}
		} else if (reportStreamFailure && heldState.size === 0) {
			// Nothing at all was read.
			await reportStreamFailure(stream, message, { retryable: true });
		} else {
			// A reported stream failure would cost the other streams their places.
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "ynab_list_unread",
				message,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
	};
	for (const stream of new Set([...heldState.keys(), ...incomplete.keys()])) {
		await finishStream(stream);
	}
	const monthCounts = aggregateCoverageFacts(coverageFacts.monthCategories);
	if (
		monthWalk &&
		monthCounts &&
		!incomplete.has("month_categories") &&
		(await reportUnreadMonths(ctx, monthWalk, monthCounts))
	) {
		incomplete.set("month_categories", 1);
	}
	await emitYnabCoverage(
		emit,
		new Map([...requested].filter(([stream]) => !incomplete.has(stream))),
		coverageFacts,
	);
}

/**
 * A stopped YNAB sync gives DataConnect a reason it knows (a recovery hint)
 * and one plain sentence. The thrown text, with its endpoint label, goes to
 * the run log.
 */
export const normalizeYnabTerminalError: NormalizeTerminalError = plainStops(
	"ynab",
	[
		{
			hint: "refresh_credentials",
			match: /ynab_auth_failed/,
			sentence: "YNAB did not accept the access token, so add a new one.",
		},
		{
			hint: "manual_action_required",
			match: /ynab_http_403/,
			sentence:
				"YNAB refused this request, so check your YNAB account and access token.",
		},
		{
			hint: "retry_by_runtime",
			match: /ynab_rate_limited/,
			sentence:
				"YNAB asked DataConnect to slow down, and the next sync will try again.",
		},
		{
			hint: "retry_by_runtime",
			match: /fetch failed|ECONN|ETIMEDOUT|retry budget|retryable status \d+/i,
			sentence: "YNAB did not respond, and the next sync will try again.",
		},
		{
			hint: "retry_on_connector_upgrade",
			match: /ynab_response_malformed|ynab_response_stale/,
			sentence: "YNAB sent an answer this connector cannot read.",
		},
	],
);

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "ynab",
		normalizeTerminalError: normalizeYnabTerminalError,
		// Transport vocabulary (`fetch failed`, `ECONN…`, `ETIMEDOUT`) plus YNAB's
		// own `ynab_rate_limited`. `retryable status \d+` covers the retry layer's
		// exhausted-5xx/408/429 wording: those statuses are retryable BY
		// CONSTRUCTION — `retryHttp` only calls them that after `shouldRetry`
		// classified them so — and exhausting a bounded in-run budget against a
		// transient upstream fault does not make the fault permanent. Without it a
		// YNAB 503 terminals the connection as permanently failed and the owner is
		// asked to reconnect a credential that was never the problem.
		retryablePattern: YNAB_RETRYABLE_PATTERN,
		// YNAB marks deleted records with `deleted: true` in-band. Runtime strips
		// to { id } and emits with op: 'delete'.
		isTombstone: (_stream, d) => d.deleted === true,
		auth: {
			kind: "env",
			required: [["YNAB_PERSONAL_ACCESS_TOKEN", "YNAB_PAT"]],
		},
		validateRecord,
		collect: ynabCollect,
	});
}
