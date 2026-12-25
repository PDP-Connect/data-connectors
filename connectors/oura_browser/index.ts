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
import {
  addDays,
  DayDebt,
  type DaySpan,
  dayCount,
  daysWithin,
  isGivenUp,
  type OwedRead,
  type OwedSpan,
  REFUSALS_IN_A_ROW,
  readOwed,
  setApart,
  withoutDays,
} from "../../packages/polyfill-connectors/src/owed-days.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { validateRecord } from "./schemas.ts";
import { ensureOuraApiAccess, type OuraApiAccess, probeOuraPortalSession, probeOuraSignInInProgress, readOuraCachedAccess } from "./api-access.ts";

const API = "https://api.ouraring.com/v2/usercollection";
// The first Oura ring shipped in 2015; this is the connector’s assumption, not a provider limit.
const HISTORY_START = "2015-01-01";
const CHUNK_DAYS = 30;
// What a first run always reads. Everything older is history.
const FIRST_RUN_DAYS = 90;
// Older history is read, newest days first, until this many API requests have been made in a run,
// shared by the requested streams, so every run reaches STATE even if the host stops it early; the
// next run continues from the saved position. Every request counts, with rows or without, so the
// empty years before an account began cannot loop for ever. New days, the days read again and the
// owed days are read outside this budget. A window that was begun is finished.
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

type CoverageFailure = "sign_in_required" | "access_denied" | "rate_limited" | "incomplete" | "transport" | "invalid_json";

/** Whether the next request would meet this too, whichever days it asks for. */
const stopsStream = (failure: CoverageFailure): boolean =>
  failure === "sign_in_required" || failure === "access_denied" || failure === "rate_limited";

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
      if (status === 429) return { rows, complete: false, failure: "rate_limited" };
      if (!response.ok()) return { rows, complete: false, failure: status >= 500 ? "transport" : "incomplete" };
      let value: unknown;
      try { value = await response.json(); }
      catch { return { rows, complete: false, failure: "invalid_json" }; }
      if (!value || typeof value !== "object" || Array.isArray(value)) return { rows, complete: false };
      const payload = value as Record<string, unknown>;
      if (!Array.isArray(payload.data)) return { rows, complete: false };
      let invalidRow = false;
      for (const row of payload.data) {
        // Oura may add the day after `end`. It belongs to the next window, which judges it.
        if (row?.day === addDays(end, 1)) continue;
        // Every other row must belong to this window. Otherwise the page cannot prove completeness.
        if (!row || typeof row !== "object" || Array.isArray(row) ||
          typeof row.id !== "string" || !row.id || !isUtcDay(row.day) || row.day < start || row.day > end) {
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

function requestedUtcDay(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp).toISOString().slice(0, 10);
}

export function initialStartDate(): string {
  return HISTORY_START;
}

function laterDay(a: string, b: string): string {
  return a > b ? a : b;
}

function earlierDay(a: string, b: string): string {
  return a < b ? a : b;
}

/** Every day from `first_day` up to, not including, `next_day` was read, but for the owed ones. */
interface OuraCursor {
  /** Key of the account whose inventory this cursor describes. */
  account?: string;
  api_v2?: true;
  first_day?: string;
  next_day?: string;
  /** Days of that stretch still to be asked for (packages/polyfill-connectors/src/owed-days.ts). */
  owed?: OwedSpan[];
  /** Sleep only: the nights sent with a score, of the days that may be read again. */
  scored?: ScoredNight[];
  /** Sleep only: days read before `scored` was kept. A night there may be saved with a score. */
  unsure?: DaySpan[];
}
interface ScoredNight { id: string; day: string }

const readSpans = (value: unknown): DaySpan[] => readOwed(value).map(({ from, to }) => ({ from, to }));
const readScored = (value: unknown): ScoredNight[] => Array.isArray(value)
  ? value.flatMap((night: Partial<ScoredNight> | null) =>
    typeof night?.id === "string" && isUtcDay(night.day) ? [{ id: night.id, day: night.day }] : [])
  : [];
const holdsDay = (spans: readonly DaySpan[], day: string): boolean =>
  spans.some((span) => span.from <= day && day <= span.to);

/**
 * Which nights an earlier sync may have saved with a score: `scored` by name, and any night of the
 * `unsure` days. Those are all days read so far when the position does not keep `scored`, or is not
 * used because every day is read again.
 */
function readScoreMemory(value: unknown, account: string | undefined, today: string, used: boolean) {
  if (typeof value !== "object" || value === null) return { scored: [], unsure: [] };
  const { account: owner, next_day, scored, unsure } = value as OuraCursor;
  if (owner !== undefined && owner !== account) return { scored: [], unsure: [] };
  if (used && scored !== undefined) return { scored: readScored(scored), unsure: readSpans(unsure) };
  return { scored: [], unsure: [{ from: HISTORY_START, to: isUtcDay(next_day) ? addDays(next_day, -1) : today }] };
}

function isUtcDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    requestedUtcDay(value) === value;
}

/**
 * The stored position, or null when it does not name the stretch of days read for this account.
 * Then the inventory starts again. A position from before `first_day` was saved names only where the
 * next sync began, not which nights it had passed.
 */
function readPosition(value: unknown, account: string | undefined, today: string) {
  const { api_v2, account: owner, first_day, next_day, owed } = (value ?? {}) as OuraCursor;
  if (api_v2 !== true || owner !== account || !isUtcDay(first_day) || !isUtcDay(next_day) ||
    first_day > next_day || first_day > today) return null;
  const debt = readOwed(owed);
  if (owed !== undefined && debt.length !== (owed as unknown[]).length) return null;
  return { firstDay: first_day, nextDay: earlierDay(next_day, addDays(today, 1)), owed: debt };
}

/** The first of the days the next run reads again; see OVERLAP_DAYS. */
const readAgainFrom = ({ firstDay, nextDay }: { firstDay: string; nextDay: string }): string =>
  laterDay(addDays(nextDay, -OVERLAP_DAYS), firstDay);

/** The days from `from` to `to`, newest first, in windows of one request each. */
function windowsOf({ from, to }: DaySpan): DaySpan[] {
  const windows: DaySpan[] = [];
  for (let end = to; end >= from; end = addDays(end, -CHUNK_DAYS))
    windows.push({ from: laterDay(addDays(end, 1 - CHUNK_DAYS), from), to: end });
  return windows;
}

/** Reads one window of a stream. Rows of an answer that failed halfway are kept. */
async function fetchWindow(
  ctx: BrowserCollectContext, token: string, stream: string, { from, to }: DaySpan, budget?: RequestBudget
): Promise<{ data: OuraDailyData; failures: CoverageFailure[]; scoresRead: boolean }> {
  const data: OuraDailyData = {};
  const failures = new Set<CoverageFailure>();
  let scoresRead = true;
  await ctx.progress(`Fetching ${stream}: ${from} to ${to}`, { stream });
  async function read<T extends { id: string; day: string }>(endpoint: string): Promise<CollectionResult<T>> {
    let result: CollectionResult<T>;
    try {
      result = await fetchCollection<T>(ctx.page, token, endpoint, from, to, budget);
    } catch {
      connectorDiagnostic("oura_browser", "collection_failed", { stream, endpoint, from, to, failure: "transport" });
      result = { rows: [], complete: false, failure: "transport" };
    }
    if (!result.complete) failures.add(result.failure ?? "incomplete");
    return result;
  }
  if (stream === "sleep") {
    const scores = await read<DailySleep>("daily_sleep");
    data.daily_sleeps = scores.rows;
    scoresRead = scores.complete;
    data.sleeps = (await read<SleepSession>("sleep")).rows;
  } else if (stream === "readiness") {
    data.daily_readinesses = (await read<DailyReadiness>("daily_readiness")).rows;
  } else {
    data.daily_activities = (await read<DailyActivity>("daily_activity")).rows;
  }
  return { data, failures: [...failures], scoresRead };
}

// One record per id: a refused window is read again in halves; keep the copy with more filled fields, ties keep the first.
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
    recent: () => Promise<void>;
    owed: () => Promise<void>;
    history: (budget?: RequestBudget) => Promise<void>;
    finish: () => Promise<void>;
  }> = [];
  for (const stream of ["sleep", "readiness", "activity"] as const) {
    if (!ctx.requested.has(stream)) continue;
    const requestedSince = requestedUtcDay(ctx.requested.get(stream)?.time_range?.since);
    const rawUntil = ctx.requested.get(stream)?.time_range?.until;
    const until = requestedUtcDay(rawUntil);
    const untilTimestamp = rawUntil ? Date.parse(rawUntil) : Number.NaN;
    const untilEnd = until
      ? (untilTimestamp % 86_400_000 === 0 ? addDays(until, -1) : until)
      : today;
    /** The days asked for. */
    const asked: DaySpan = {
      from: requestedSince ? laterDay(requestedSince, HISTORY_START) : HISTORY_START,
      to: earlierDay(untilEnd, today),
    };
    if (asked.from > asked.to) continue;
    const saved = ctx.collectionMode === "full_refresh" ? null : readPosition(ctx.state[stream], access.account, today);
    const debt = new DayDebt(saved?.owed ?? [], today);
    const dayAfter = addDays(asked.to, 1);
    let position: { firstDay: string; nextDay: string };
    let recent: DaySpan[];
    if (saved) {
      // The position names one stretch of days. Days between it and the days asked for are owed, so
      // that a narrower request keeps the place of the wider one.
      if (saved.nextDay < asked.from) debt.add({ from: saved.nextDay, to: addDays(asked.from, -1) });
      if (dayAfter < saved.firstDay) debt.add({ from: dayAfter, to: addDays(saved.firstDay, -1) });
      position = { firstDay: earlierDay(saved.firstDay, dayAfter), nextDay: laterDay(saved.nextDay, dayAfter) };
      const again = { from: readAgainFrom(saved), to: addDays(saved.nextDay, -1) };
      // The new days, then those before them that are not asked for on their own.
      recent = [{ from: saved.nextDay, to: asked.to }, ...withoutDays(again, setApart(saved.owed)).reverse()]
        .flatMap((span) => daysWithin(span, asked) ?? []);
    } else {
      position = { firstDay: laterDay(addDays(dayAfter, -FIRST_RUN_DAYS), asked.from), nextDay: dayAfter };
      recent = [{ from: position.firstDay, to: asked.to }];
    }
    const historyOpen = asked.from < position.firstDay;
    /** What the request that ended this stream's reading was answered. */
    let stop: CoverageFailure[] | null = null;
    let refusedInARow = 0;
    let daysRead = 0;
    const failures = new Set<CoverageFailure>();
    const records: RecordData[] = [];
    const memory = readScoreMemory(ctx.state[stream], access.account, today, saved !== null);
    const scored = new Map(memory.scored.map((night) => [night.id, night]));
    let { unsure } = memory;
    /**
     * A session carries its day's score. While the scores are not read, a night is sent without
     * one, and again once they are. One that may be saved with a score stays as it is.
     */
    function sleepRecords({ sleeps = [], daily_sleeps = [] }: OuraDailyData, scoresRead: boolean): RecordData[] {
      const scores = dailyScoreByDay(scoresRead ? daily_sleeps : []);
      const nights = scoresRead ? sleeps
        : sleeps.filter((night) => !scored.has(night.id) && !holdsDay(unsure, night.day));
      for (const { id, day } of nights) if (scores.get(day)) scored.set(id, { id, day });
      return [...nights.map((night) => sleepRecord(night, scores.get(night.day) ?? undefined)), ...daily_sleeps.map(dailyScoreRecord)];
    }
    const ended = () => stop !== null || refusedInARow >= REFUSALS_IN_A_ROW;
    async function readWindow(days: DaySpan, budget?: RequestBudget): Promise<OwedRead> {
      const { data, failures: found, scoresRead } = await fetchWindow(ctx, accessToken, stream, days, budget);
      records.push(...stream === "sleep"
        ? sleepRecords(data, scoresRead)
        : stream === "readiness" ? (data.daily_readinesses ?? []).map(readinessRecord) : (data.daily_activities ?? []).map(activityRecord));
      for (const failure of found) failures.add(failure);
      if (found.some(stopsStream)) {
        stop = found;
        return { outcome: "stopped" };
      }
      if (found.length > 0) {
        refusedInARow += 1;
        return { outcome: "refused" };
      }
      refusedInARow = 0;
      daysRead += dayCount(days);
      unsure = unsure.flatMap((span) => withoutDays(span, [days]));
      return { outcome: "read" };
    }
    plans.push({
      historyOpen,
      async recent() {
        for (const days of recent.flatMap(windowsOf)) {
          const outcome = ended() ? "stopped" : (await readWindow(days)).outcome;
          if (outcome === "refused") debt.refused(days);
          else if (outcome === "stopped") debt.add(days);
        }
      },
      async owed() {
        if (ended()) return;
        await debt.pay(asked, CHUNK_DAYS, (days) => readWindow(days));
        // Days Oura has refused for long do not keep the older history from its turn.
        if (daysRead > 0) refusedInARow = 0;
      },
      async history(budget) {
        while (asked.from < position.firstDay && !ended() && (!budget || budget.remaining > 0)) {
          const to = addDays(position.firstDay, -1);
          const days = { from: laterDay(addDays(to, 1 - CHUNK_DAYS), asked.from), to };
          const { outcome } = await readWindow(days, budget);
          if (outcome === "stopped") return;
          if (outcome === "refused") debt.refused(days);
          position.firstDay = days.from;
        }
      },
      async finish() {
        for (const record of oneRecordPerId(records)) await ctx.emitRecord(stream, record);
        const owed = debt.owed(readAgainFrom(position));
        // Save only proved progress. A cursor is not a completeness claim while the SKIP_RESULT remains.
        const progressed = daysRead > 0 || failures.size === 0;
        if (progressed) {
          const cursor: OuraCursor = {
            account: access.account, api_v2: true, first_day: position.firstDay, next_day: position.nextDay,
            ...(owed.length > 0 ? { owed } : {}),
            ...(stream === "sleep" ? {
              scored: [...scored.values()].filter(({ day }) => day >= readAgainFrom(position) || holdsDay(owed, day)),
              ...(unsure.length > 0 ? { unsure } : {}),
            } : {}),
          };
          await ctx.emit({ type: "STATE", stream, cursor });
        }
        const open = owed.filter((span) => !isGivenUp(span) && daysWithin(span, asked));
        const days = (spans: OwedSpan[]) => spans.reduce((sum, span) => sum + dayCount(span), 0);
        const refused = days(open.filter((span) => span.tries));
        const gaveUp = days(debt.gaveUp);
        const more = asked.from < position.firstDay || open.some((span) => !span.tries);
        // A day refused and then given in the same run is not missing.
        const missing = stop !== null || !progressed || refused > 0 || gaveUp > 0;
        if (!missing && !more) return;
        const onlySignIn = stop?.every((failure) => failure === "sign_in_required");
        const onlyAccess = stop?.every((failure) => failure === "access_denied");
        const recoveryHint = () => onlySignIn ? { action: "refresh_credentials" as const, retryable: false }
          : onlyAccess ? { action: "not_retriable" as const, retryable: false }
          : { action: "retry_by_runtime" as const, retryable: true };
        const message = [
          onlySignIn ? "Sign in to Oura again to finish this sync."
            : onlyAccess ? "Check your Oura account permissions to finish this sync."
            : progressed && !stop ? "" : "Oura did not finish reading this date range.",
          progressed && refused > 0
            ? `Oura did not give ${refused} day(s) in full; the next syncs ask for them again, and the other days are saved.` : "",
          progressed && gaveUp > 0
            ? `Oura did not give ${gaveUp} day(s) in full on three different days, so they are no longer asked for. A full refresh asks for them again.` : "",
          progressed && !stop && more ? "Some older Oura records still need to be read." : "",
        ].filter(Boolean).join(" ");
        // The cursor above lists every day not read, so both apps may keep it. The desktop app does so
        // only with a `continuation` and no reported failure, the phone app only for a `_deferred` reason.
        if (!missing) {
          await ctx.emit(moreToCome({
            stream, reason: "oura_browser_window_deferred", message, boundary: "days", positionSaved: true, read: daysRead,
          }));
          return;
        }
        const diagnostics = { failures: [...failures].sort() };
        if (progressed) {
          await ctx.emit({
            type: "SKIP_RESULT", stream, message, diagnostics,
            reason: recoveryHint().retryable ? "oura_browser_days_deferred" : "oura_browser_account_action_needed",
            recovery_hint: recoveryHint(),
            continuation: {
              boundary: "days", considered: daysRead + 1, covered: daysRead, owner: "runtime", remaining: true,
              slice_start: 0, slice_end: daysRead,
            },
          });
          return;
        }
        await ctx.emit({
          type: "SKIP_RESULT", stream, reason: "inventory_not_proven_complete", message, diagnostics, recovery_hint: recoveryHint(),
        });
        // Desktop needs its runtime failure latch set before DONE; PageShim
        // derives Partial directly from the inventory skip above.
        if (ctx.browserSurface) await ctx.reportStreamFailure?.(stream, message, { retryable: recoveryHint().retryable, recoveryHint: recoveryHint() });
      },
    });
  }
  // A slow archive must not defer recent reads for any requested stream.
  for (const plan of plans) await plan.recent();
  // Nor may a day that Oura did not give before.
  for (const plan of plans) await plan.owed();
  let remaining = historyRequestsPerRun;
  let pending = plans.filter((plan) => plan.historyOpen).length;
  for (const plan of plans) {
    if (plan.historyOpen) {
      const slice = Math.ceil(Math.max(0, remaining) / pending);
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
