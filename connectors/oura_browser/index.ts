// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Oura's owner-app browser profile. The PAT profile remains `oura`. */

import { isMainModule } from "@pdpp/connector-protocol";
import type { APIResponse } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import type {
  BrowserCollectContext,
  EnsureSessionArgs,
  RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { validateRecord } from "./schemas.ts";
import { ensureOuraApiAccess, type OuraApiAccess, probeOuraPortalSession, probeOuraSignInInProgress, readOuraCachedAccess } from "./api-access.ts";

const API = "https://api.ouraring.com/v2/usercollection";
// The first Oura ring shipped in 2015; this is the connector’s assumption, not a provider limit.
const HISTORY_START = "2015-01-01";
const CHUNK_DAYS = 30;
// Older history is read until this many API requests have been made in a run, shared by
// the requested streams, so every run reaches STATE even if the host stops it
// early; the next run continues from the saved checkpoint. Every request counts, with rows or
// without, so the empty years before an account began cannot loop for ever. New days and the
// days read again are read outside this budget.
const HISTORY_REQUESTS_PER_RUN = 48;
interface RequestBudget { remaining: number }
// A ring keeps its days until it next meets the phone, so a day can reach Oura long after a run
// has read past it. Every run reads again at least as many days before its saved position as a
// ring can store. Oura Ring 5 stores up to three days, Ring 4 and Gen3 up to seven:
// https://support.ouraring.com/hc/en-us/articles/360025428394-Product-Safety-Use
// Rings before Gen3 are reported to store up to six weeks; Oura's page for them is no longer
// readable, so the longer number is used. It also covers scores Oura corrects later.
const OVERLAP_DAYS = 6 * 7 + 1;

interface DailySleep {
  contributors?: Record<string, unknown>;
  day: string;
  id: string;
  score?: number | null;
  timestamp?: string | null;
}

interface SleepSession {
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
  readiness?: { temperature_deviation?: number | null } | null;
  time_in_bed?: number | null;
  total_sleep_duration?: number | null;
  type?: string | null;
}

interface DailyReadiness {
  contributors?: Record<string, unknown>;
  day: string;
  id: string;
  score?: number | null;
  timestamp?: string | null;
  temperature_deviation?: number | null;
  temperature_trend_deviation?: number | null;
}

interface DailyActivity {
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
  timestamp?: string | null;
  sedentary_time?: number | null;
  steps?: number | null;
  target_calories?: number | null;
  total_calories?: number | null;
}

interface OuraDailyData {
  daily_activities?: DailyActivity[];
  daily_readinesses?: DailyReadiness[];
  daily_sleeps?: DailySleep[];
  sleeps?: SleepSession[];
}

export async function probeOuraBrowserSession(page: BrowserCollectContext["page"]): Promise<boolean> {
  return (await probeOuraSignInInProgress(page)) || probeOuraPortalSession(page);
}

export async function ensureOuraSession(args: EnsureSessionArgs): Promise<void> {
  await ensureOuraApiAccess(args.page, async (url, message, ready) => {
    if (await args.page.evaluate(() => location.href).catch(() => "") !== url)
      await args.page.goto(url, { waitUntil: "domcontentloaded" });
    const ok = await manualBrowserLogin({
      assist: args.assist,
      capture: args.capture,
      completeAssistance: args.completeAssistance,
      isProbeSuccessful: (value) => value === true,
      message,
      page: args.page,
      probe: ready,
      readinessProbe: ready,
      readinessProbeOnHandoffPage: true,
      sendInteraction: args.sendInteraction,
      timeoutSeconds: 30 * 60,
    });
    if (!ok) throw new Error("oura_authorization_incomplete");
  });
}

type CoverageFailure = "sign_in_required" | "access_denied" | "incomplete" | "transport" | "invalid_json" | "run_budget";

interface CollectionResult<T> {
  rows: T[];
  complete: boolean;
  failure?: CoverageFailure;
}

async function fetchCollection<T extends { id: string; day: string }>(page: BrowserCollectContext["page"], token: string,
  endpoint: string, start: string, end: string, budget?: RequestBudget): Promise<CollectionResult<T>> {
  const rows: T[] = [];
  const seen = new Set<string>();
  let nextToken: string | null = null;
  for (let pages = 0; pages < 50; pages++) {
    if (budget && budget.remaining <= 0) return { rows, complete: false, failure: "run_budget" };
    if (budget) budget.remaining -= 1;
    const query = new URLSearchParams({ start_date: start, end_date: addDays(end, 1) });
    if (nextToken) query.set("next_token", nextToken);
    let response: APIResponse;
    try {
      response = await page.context().request.get(`${API}/${endpoint}?${query}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        timeout: 30_000,
      });
    } catch {
      return { rows, complete: false, failure: "transport" };
    }
    try {
      const status = response.status();
      if (status === 401) return { rows, complete: false, failure: "sign_in_required" };
      if (status === 403) return { rows, complete: false, failure: "access_denied" };
      if (!response.ok()) return { rows, complete: false, failure: status === 429 || status >= 500 ? "transport" : "incomplete" };
      let value: unknown;
      try { value = await response.json(); }
      catch { return { rows, complete: false, failure: "invalid_json" }; }
      if (!value || typeof value !== "object" || Array.isArray(value)) return { rows, complete: false };
      const payload = value as Record<string, unknown>;
      if (!Array.isArray(payload.data)) return { rows, complete: false };
      let invalidRow = false;
      for (const row of payload.data) {
        // Every row must belong to this API chunk, including the tolerated
        // end-date boundary. Otherwise the page cannot prove completeness.
        if (!row || typeof row !== "object" || Array.isArray(row) ||
          typeof row.id !== "string" || !row.id || !isUtcDay(row.day) || row.day < start || row.day > addDays(end, 1)) {
          invalidRow = true;
          continue;
        }
        rows.push(row as T);
      }
      if (invalidRow) return { rows, complete: false };
      // A terminal next_token is Oura's only source evidence of a complete inventory.
      if (!("next_token" in payload)) return { rows, complete: false };
      if (payload.next_token === null) return { rows, complete: true };
      if (typeof payload.next_token !== "string" || !payload.next_token || seen.has(payload.next_token))
        return { rows, complete: false };
      nextToken = payload.next_token;
      seen.add(nextToken);
    } finally { await response.dispose().catch(() => {}); }
  }
  return { rows, complete: false };
}

function day(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function requestedUtcDay(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp).toISOString().slice(0, 10);
}

export function initialStartDate(): string {
  return HISTORY_START;
}

function addDays(value: string, days: number): string {
  const result = day(value);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

function laterDay(a: string, b: string): string {
  return a > b ? a : b;
}

interface DayRange { from: string; to: string }

interface OuraCursor {
  /** Key of the account whose inventory this cursor describes. */
  account?: string;
  api_v2?: true;
  next_day?: string;
  requested_since?: string | null;
  requested_until?: string | null;
  history_end?: string;
  history_next?: string;
  forward_next?: string;
  /** Days that could not be read again and that the next run would not reach by itself. */
  owed?: DayRange[];
}

function isUtcDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    requestedUtcDay(value) === value;
}

/** The stored owed days, or null when they are not days between `start` and `end`. */
function owedDays(value: unknown, start: string, end: string): DayRange[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const ranges = value as Array<Partial<DayRange> | null>;
  return ranges.every((range) => isUtcDay(range?.from) && isUtcDay(range.to) &&
    range.from >= start && range.from <= range.to && range.to <= end) ? ranges as DayRange[] : null;
}

/** The days of `ranges`, each once, oldest first, in windows of one request each. */
function chunksOf(ranges: DayRange[]): DayRange[] {
  const joined: DayRange[] = [];
  for (const { from, to } of [...ranges].sort((a, b) => a.from < b.from ? -1 : 1)) {
    const last = joined.at(-1);
    if (last && from <= addDays(last.to, 1)) last.to = laterDay(last.to, to);
    else joined.push({ from, to });
  }
  return joined.flatMap(({ from, to }) => {
    const chunks: DayRange[] = [];
    for (let start = from; start <= to; start = addDays(start, CHUNK_DAYS)) {
      const end = addDays(start, CHUNK_DAYS - 1);
      chunks.push({ from: start, to: end < to ? end : to });
    }
    return chunks;
  });
}

function daysBetween(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000));
}

async function fetchWindow(
  ctx: BrowserCollectContext, token: string, stream: string,
  startDate: string, endDate: string, budget?: RequestBudget
): Promise<{ data: OuraDailyData; nextDay: string; failures: CoverageFailure[] }> {
  const data: OuraDailyData = {};

  let start = day(startDate);
  const end = day(endDate);
  const endpoints = stream === "sleep" ? ["daily_sleep", "sleep"] :
    stream === "readiness" ? ["daily_readiness"] : ["daily_activity"];
  while (start <= end) {
    const chunkEnd = new Date(start);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + CHUNK_DAYS - 1);
    if (chunkEnd > end) chunkEnd.setTime(end.getTime());
    const from = start.toISOString().slice(0, 10);
    const to = chunkEnd.toISOString().slice(0, 10);
    await ctx.progress(`Fetching ${stream}: ${from} to ${to}`, { stream });
    const failures = new Set<CoverageFailure>();
    let scoresRead = false;
    for (const endpoint of endpoints) {
      try {
        if (endpoint === "daily_sleep") {
          const result = await fetchCollection<DailySleep>(ctx.page, token, endpoint, from, to, budget);
          if (!result.complete) failures.add(result.failure ?? "incomplete");
          scoresRead = result.complete;
          data.daily_sleeps = [...(data.daily_sleeps ?? []), ...result.rows];
        } else if (endpoint === "sleep") {
          const result = await fetchCollection<SleepSession>(ctx.page, token, endpoint, from, to, budget);
          if (!result.complete) failures.add(result.failure ?? "incomplete");
          // A session carries its day's score. Sent without a score that was not read, it would
          // empty the one an earlier sync saved; so it waits for a run that reads both. The day
          // after `to`, which Oura may add to either answer, belongs to the next chunk.
          if (scoresRead) data.sleeps = [...(data.sleeps ?? []), ...result.rows.filter((row) => row.day <= to)];
        } else if (endpoint === "daily_readiness") {
          const result = await fetchCollection<DailyReadiness>(ctx.page, token, endpoint, from, to, budget);
          if (!result.complete) failures.add(result.failure ?? "incomplete");
          data.daily_readinesses = [...(data.daily_readinesses ?? []), ...result.rows];
        } else {
          const result = await fetchCollection<DailyActivity>(ctx.page, token, endpoint, from, to, budget);
          if (!result.complete) failures.add(result.failure ?? "incomplete");
          data.daily_activities = [...(data.daily_activities ?? []), ...result.rows];
        }
      } catch {
        failures.add("transport");
        connectorDiagnostic("oura_browser", "collection_failed", { stream, endpoint, from, to, failure: "transport" });
      }
    }
    if (failures.size) return { data, nextDay: from, failures: [...failures] };
    start = new Date(chunkEnd);
    start.setUTCDate(start.getUTCDate() + 1);
  }
  return { data, nextDay: addDays(endDate, 1), failures: [] };
}

// One record per id: Oura repeats chunk-boundary days; keep the copy with more filled fields, ties keep the first.
function oneRecordPerId(records: RecordData[]): RecordData[] {
  const byId = new Map<unknown, RecordData>();
  for (const record of records) {
    const known = byId.get(record.id);
    if (!known || filledFields(record) > filledFields(known)) byId.set(record.id, record);
  }
  return [...byId.values()];
}

function filledFields(record: RecordData): number {
  return Object.values(record).filter((value) => value !== null && value !== undefined).length;
}

function sleepRecord(session: SleepSession, daily?: DailySleep): RecordData {
  return {
    record_type: "sleep_session",
    id: session.id,
    day: session.day,
    bedtime_start: session.bedtime_start ?? null,
    bedtime_end: session.bedtime_end ?? null,
    total_sleep_duration: session.total_sleep_duration ?? null,
    rem_sleep_duration: session.rem_sleep_duration ?? null,
    deep_sleep_duration: session.deep_sleep_duration ?? null,
    light_sleep_duration: session.light_sleep_duration ?? null,
    efficiency: session.efficiency ?? null,
    latency: session.latency ?? null,
    average_heart_rate: session.average_heart_rate ?? null,
    lowest_heart_rate: session.lowest_heart_rate ?? null,
    average_hrv: session.average_hrv ?? null,
    temperature_delta: session.readiness?.temperature_deviation ?? null,
    sleep_score: daily?.score ?? null,
    daily_sleep_id: daily?.id ?? null,
    daily_sleep_timestamp: daily?.timestamp ?? null,
    awake_time: session.awake_time ?? null,
    average_breath: session.average_breath ?? null,
    restless_periods: session.restless_periods ?? null,
    time_in_bed: session.time_in_bed ?? null,
    type: session.type ?? null,
    contributors: daily?.contributors ?? {},
  };
}

function dailyScoreRecord(daily: DailySleep): RecordData {
  return {
    record_type: "daily_score",
    id: daily.id,
    day: daily.day,
    bedtime_start: null,
    bedtime_end: null,
    total_sleep_duration: null,
    rem_sleep_duration: null,
    deep_sleep_duration: null,
    light_sleep_duration: null,
    efficiency: null,
    latency: null,
    average_heart_rate: null,
    lowest_heart_rate: null,
    average_hrv: null,
    temperature_delta: null,
    sleep_score: daily.score ?? null,
    daily_sleep_id: daily.id,
    daily_sleep_timestamp: daily.timestamp ?? null,
    awake_time: null,
    average_breath: null,
    restless_periods: null,
    time_in_bed: null,
    type: null,
    contributors: daily.contributors ?? {},
  };
}

function readinessRecord(row: DailyReadiness): RecordData {
  return {
    id: row.id,
    day: row.day,
    score: row.score ?? null,
    timestamp: row.timestamp ?? null,
    temperature_deviation: row.temperature_deviation ?? null,
    temperature_trend_deviation: row.temperature_trend_deviation ?? null,
    contributors: row.contributors ?? {},
  };
}

function activityRecord(row: DailyActivity): RecordData {
  return {
    id: row.id,
    day: row.day,
    score: row.score ?? null,
    timestamp: row.timestamp ?? null,
    active_calories: row.active_calories ?? null,
    total_calories: row.total_calories ?? null,
    steps: row.steps ?? null,
    target_calories: row.target_calories ?? null,
    equivalent_walking_distance: row.equivalent_walking_distance ?? null,
    high_activity_time: row.high_activity_time ?? null,
    medium_activity_time: row.medium_activity_time ?? null,
    low_activity_time: row.low_activity_time ?? null,
    sedentary_time: row.sedentary_time ?? null,
    resting_time: row.resting_time ?? null,
    inactivity_alerts: row.inactivity_alerts ?? null,
    contributors: row.contributors ?? {},
  };
}

/**
 * Oura sleep sessions carry no daily_sleep id, so a session can share a score
 * only by day. A day maps to its score only when it has exactly one distinct
 * score document. A day with more maps to null: no score belongs to its
 * sessions, and each score stays a daily_score record. Page order cannot
 * change the result.
 */
function dailyScoreByDay(scores: DailySleep[]): Map<string, DailySleep | null> {
  const byDay = new Map<string, DailySleep | null>();
  for (const score of scores) {
    const known = byDay.get(score.day);
    byDay.set(score.day, known === undefined || known?.id === score.id ? score : null);
  }
  return byDay;
}

export async function collectOuraBrowser(
  ctx: BrowserCollectContext, cachedAccess?: OuraApiAccess, historyRequestsPerRun = HISTORY_REQUESTS_PER_RUN
): Promise<void> {
  const access = cachedAccess ?? await readOuraCachedAccess(ctx.page);
  const today = new Date(Date.now()).toISOString().slice(0, 10);
  const accessToken = access.accessToken;
  const plans: Array<{
    historyOpen: boolean;
    fresh: () => Promise<void>;
    again: () => Promise<void>;
    history: (budget?: RequestBudget) => Promise<void>;
    finish: () => Promise<void>;
  }> = [];
  for (const stream of ["sleep", "readiness", "activity"] as const) {
    if (!ctx.requested.has(stream)) continue;
    const stored = ctx.state[stream] as OuraCursor | undefined;
    // A cursor written for another account says nothing about this one.
    const previous = ctx.collectionMode === "full_refresh" || stored?.api_v2 !== true ||
      stored.account !== access.account ? undefined : stored;
    const requestedSince = requestedUtcDay(ctx.requested.get(stream)?.time_range?.since);
    const rawUntil = ctx.requested.get(stream)?.time_range?.until;
    const until = requestedUtcDay(rawUntil);
    const untilTimestamp = rawUntil ? Date.parse(rawUntil) : Number.NaN;
    const untilEnd = until
      ? (untilTimestamp % 86_400_000 === 0 ? addDays(until, -1) : until)
      : today;
    const endDate = untilEnd < today ? untilEnd : today;
    const startDate = requestedSince && requestedSince > HISTORY_START ? requestedSince : HISTORY_START;
    if (startDate > endDate) continue;
    const stateSince = ctx.requested.get(stream)?.time_range?.since ?? null;
    const stateUntil = rawUntil ?? null;
    const owedBefore = owedDays(previous?.owed, startDate, endDate);
    // Legacy cursors prove only the old snapshot, not full history. Restart from the assumption once.
    const saved = previous?.requested_since === stateSince && previous.requested_until === stateUntil &&
      isUtcDay(previous.history_end) && isUtcDay(previous.history_next) && isUtcDay(previous.forward_next) &&
      previous.history_end >= addDays(startDate, -1) && previous.history_end <= endDate &&
      previous.history_next >= startDate && previous.history_next <= addDays(previous.history_end, 1) &&
      previous.forward_next > previous.history_end && owedBefore !== null
      ? { historyEnd: previous.history_end, historyNext: previous.history_next, forwardNext: previous.forward_next, owed: owedBefore }
      : null;
    // An open range reads its newest day on a separate track even when older history is interrupted.
    const historyEnd = saved?.historyEnd ?? (until && untilEnd <= today ? endDate : addDays(endDate, -1));
    const historyStart = saved?.historyNext ?? startDate;
    const forwardStart = saved?.forwardNext ?? addDays(historyEnd, 1);
    const historyOpen = historyStart <= historyEnd;
    // Days before the saved position are read again; see OVERLAP_DAYS. While older history is
    // still open, its own walk takes the part of them that lies in that history.
    const overlapFrom = (position: string) => laterDay(addDays(position, -OVERLAP_DAYS), startDate);
    const dayBeforeNew = addDays(forwardStart, -1) < endDate ? addDays(forwardStart, -1) : endDate;
    const overlap = historyOpen
      ? [{ from: overlapFrom(forwardStart), to: addDays(historyStart, -1) },
        { from: laterDay(overlapFrom(forwardStart), addDays(historyEnd, 1)), to: dayBeforeNew }]
      : [{ from: overlapFrom(forwardStart), to: dayBeforeNew }];
    const readAgain = chunksOf([...(saved?.owed ?? []), ...overlap.filter(({ from, to }) => from <= to)]);
    const notReadAgain: DayRange[] = [];
    let sourceStopped = false;
    let newDaysRead = false;
    const dayAfterHistory = addDays(historyEnd, 1);
    let historyNext = historyStart;
    let forwardNext = forwardStart;
    const failures = new Set<CoverageFailure>();
    const records: RecordData[] = [];
    async function readDays(from: string, to: string, budget?: RequestBudget) {
      const result = await fetchWindow(ctx, accessToken, stream, from, to, budget);
      for (const failure of result.failures) failures.add(failure);
      // A bad row or answer concerns its own days; anything else would meet the next request too.
      if (result.failures.some((failure) => failure !== "incomplete" && failure !== "invalid_json")) sourceStopped = true;
      const data = result.data;
      const scores = stream === "sleep" ? dailyScoreByDay(data.daily_sleeps ?? []) : null;
      const batchRecords = scores
        ? [...(data.sleeps ?? []).map(row => sleepRecord(row, scores.get(row.day) ?? undefined)), ...(data.daily_sleeps ?? []).map(dailyScoreRecord)]
        : stream === "readiness" ? (data.daily_readinesses ?? []).map(readinessRecord) : (data.daily_activities ?? []).map(activityRecord);
      for (const record of batchRecords) {
        if (typeof record.day === "string" && record.day >= from && record.day <= to) records.push(record);
      }
      return result;
    }
    plans.push({
      historyOpen,
      async fresh() {
        if (forwardStart <= endDate) forwardNext = (await readDays(forwardStart, endDate)).nextDay;
        newDaysRead = failures.size === 0;
      },
      async again() {
        for (const days of readAgain) {
          if (sourceStopped || (await readDays(days.from, days.to)).failures.length > 0) notReadAgain.push(days);
        }
      },
      async history(budget) {
        historyNext = (await readDays(historyStart, historyEnd, budget)).nextDay;
      },
      async finish() {
        for (const record of oneRecordPerId(records)) await ctx.emitRecord(stream, record);
        // The next run reads again from its own overlap on; only what lies before it must be remembered.
        const nextOverlap = overlapFrom(forwardNext);
        const owed = notReadAgain.filter(({ from }) => from < nextOverlap)
          .map(({ from, to }) => ({ from, to: to < nextOverlap ? to : addDays(nextOverlap, -1) }));
        const cursor: OuraCursor = {
          account: access.account, api_v2: true, requested_since: stateSince, requested_until: stateUntil,
          history_end: historyEnd, history_next: historyNext, forward_next: forwardNext,
          next_day: historyNext < dayAfterHistory ? historyNext : forwardNext,
          ...(owed.length > 0 ? { owed } : {}),
        };
        // Save only proved progress. A cursor is not a completeness claim while the SKIP_RESULT remains.
        const progressed = historyNext > historyStart || forwardNext > forwardStart ||
          JSON.stringify(owed) !== JSON.stringify(saved?.owed ?? []);
        if (failures.size === 0 || progressed) await ctx.emit({ type: "STATE", stream, cursor });
        if (failures.size > 0) {
          const onlySignIn = failures.size === 1 && failures.has("sign_in_required");
          const onlyAccess = failures.size === 1 && failures.has("access_denied");
          const recoveryHint = () => onlySignIn ? { action: "refresh_credentials" as const, retryable: false }
            : onlyAccess ? { action: "not_retriable" as const, retryable: false }
            : { action: "retry_by_runtime" as const, retryable: true };
          const message = onlySignIn ? "Sign in to Oura again to finish this sync."
          : onlyAccess ? "Check your Oura account permissions to finish this sync."
          : failures.has("run_budget") ? "Some older Oura records still need to be read."
          : newDaysRead && !historyOpen
          ? "Your newest Oura days are saved. Some older days could not be read again; the next sync tries them again."
          : "Oura did not finish reading this date range.";
          const budgetOnly = failures.size === 1 && failures.has("run_budget");
          // The cursor above still lists every day not read, so both apps may keep it. The desktop app
          // does so only with a `continuation` and no reported failure, the phone app only for a
          // `_deferred` reason.
          if (progressed) {
            const read = daysBetween(historyStart, historyNext) + daysBetween(forwardStart, forwardNext);
            await ctx.emit(budgetOnly
              ? moreToCome({ stream, reason: "oura_browser_window_deferred", message, boundary: "days", positionSaved: true, read,
                diagnostics: { failures: [...failures].sort() } })
              : {
                type: "SKIP_RESULT", stream, message,
                reason: recoveryHint().retryable ? "oura_browser_days_deferred" : "oura_browser_account_action_needed",
                diagnostics: { failures: [...failures].sort() },
                recovery_hint: recoveryHint(),
                continuation: {
                  boundary: "days", considered: read + 1, covered: read, owner: "runtime", remaining: true,
                  slice_start: 0, slice_end: read,
                },
              });
            return;
          }
          await ctx.emit({
            type: "SKIP_RESULT", stream, reason: budgetOnly ? "oura_browser_window_deferred" : "inventory_not_proven_complete",
            message,
            diagnostics: { failures: [...failures].sort() },
            recovery_hint: recoveryHint(),
          });
          // Desktop needs its runtime failure latch set before DONE; PageShim
          // derives Partial directly from the inventory skip above.
          if (ctx.browserSurface) await ctx.reportStreamFailure?.(stream, message, { retryable: recoveryHint().retryable, recoveryHint: recoveryHint() });
        }
      },
    });
  }
  // A slow archive must not defer fresh reads for any requested stream.
  for (const plan of plans) await plan.fresh();
  // Nor may a day that was read before and cannot be read now.
  for (const plan of plans) await plan.again();
  let remaining = historyRequestsPerRun;
  let pending = plans.filter((plan) => plan.historyOpen).length;
  for (const plan of plans) {
    if (plan.historyOpen) {
      const slice = Math.ceil(remaining / pending);
      const budget = Number.isFinite(slice) ? { remaining: slice } : undefined;
      await plan.history(budget);
      if (budget) remaining -= slice - budget.remaining;
      pending -= 1;
    }
    await plan.finish();
  }
}

if (isMainModule(import.meta.url)) {
  runConnector({
    name: "oura_browser",
    validateRecord,
    retryablePattern: /oura_api_(?:429|5\d\d)|fetch failed|network|timeout|aborted|inventory_not_proven_complete/i,
    browser: { profileName: "oura_browser" },
    ensureSession: ensureOuraSession,
    probeSession: ({ page }) => probeOuraBrowserSession(page),
    collect: collectOuraBrowser,
  });
}
