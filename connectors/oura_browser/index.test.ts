// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright";
import type { BrowserCollectContext, EmittedMessage, RecordData, StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectOuraBrowser, initialStartDate } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const DAY = "2026-09-23";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ACCESS = { accessToken: "synthetic-access", account: "account-a" };
const replay = JSON.parse(readFileSync(new URL("./fixtures/api-v2-replay.json", import.meta.url), "utf8")) as {
  sleep: Array<Record<string, unknown>>;
  daily_sleep: Array<Record<string, unknown>>;
  daily_readiness: Array<Record<string, unknown>>;
  daily_activity: Array<Record<string, unknown>>;
};

const UNBOUNDED = Number.POSITIVE_INFINITY;
type Answer = { data?: Array<Record<string, unknown>>; next_token?: string | null; status?: number };
function harness(options: {
  streams?: string[];
  since?: string;
  until?: string;
  answers?: (endpoint: string, token: string | null, window: { start: string | null; end: string | null }) => Answer;
  state?: Record<string, unknown>;
  /** Omit the requested time range, so a stored cursor decides the start. */
  openRange?: boolean;
  untilOnly?: boolean;
} = {}) {
  const calls: Array<{ endpoint: string; start: string | null; end: string | null; token: string | null }> = [];
  const records: Array<{ stream: string; data: RecordData }> = [];
  const messages: EmittedMessage[] = [];
  const page = Object.assign(Object.create(null) as Page, {
    context: () => ({ request: { get: async (raw: string) => {
      const url = new URL(raw);
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      const token = url.searchParams.get("next_token");
      calls.push({ endpoint, start: url.searchParams.get("start_date"), end: url.searchParams.get("end_date"), token });
      const window = { start: url.searchParams.get("start_date"), end: url.searchParams.get("end_date") };
      const answer = options.answers?.(endpoint, token, window) ?? { data: replay[endpoint as keyof typeof replay] ?? [], next_token: null };
      const status = answer.status ?? 200;
      return { ok: () => status >= 200 && status < 300, status: () => status, json: async () => answer, dispose: async () => {} };
    } } }),
  });
  const streams = options.streams ?? ["sleep", "readiness", "activity"];
  const ctx = Object.assign(Object.create(null) as BrowserCollectContext, {
    page,
    requested: new Map(streams.map((stream) => [stream, (options.openRange ? { name: stream } : { name: stream, time_range: {
      ...(options.untilOnly ? {} : { since: options.since ?? `${DAY}T00:00:00Z` }),
      until: options.until ?? "2026-09-24T00:00:00Z",
    } }) as StreamScope])),
    state: options.state ?? {},
    emit: async (message: EmittedMessage) => { messages.push(message); },
    emitRecord: async (stream: string, data: RecordData) => {
      assert.equal(validateRecord(stream, data).ok, true, JSON.stringify(data));
      records.push({ stream, data });
    },
    progress: async () => {},
  });
  return { ctx, calls, records, messages };
}

test("API v2 replay preserves every legacy document and mapped field", async () => {
  const h = harness();
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.calls.map((call) => call.endpoint), ["daily_sleep", "sleep", "daily_readiness", "daily_activity"]);
  assert.ok(h.calls.every((call) => call.start === DAY && call.end === "2026-09-24"));
  assert.deepEqual(h.records.map((record) => record.data.id), [id(101), id(201), id(301), id(401)]);
  const session = h.records[0]?.data;
  assert.equal(session?.awake_time, 1200);
  assert.equal(session?.average_hrv, 42);
  assert.equal(session?.restless_periods, 3);
  const score = h.records[1]?.data;
  assert.equal(score?.record_type, "daily_score");
  assert.equal(score?.daily_sleep_timestamp, "2026-09-23T08:15:00+00:00");
  assert.deepEqual(score?.contributors, { efficiency: 91 });
  assert.equal(h.records[2]?.data.timestamp, "2026-09-23T08:15:00+00:00");
  assert.equal(h.records[3]?.data.timestamp, "2026-09-23T08:15:00+00:00");
  assert.equal(h.records[3]?.data.inactivity_alerts, 2);
  assert.equal(h.messages.filter((message) => message.type === "STATE").length, 3);
  assert.equal(h.messages.some((message) => message.type === "SKIP_RESULT"), false);
});

test("a terminal token is required; a partial page is upserted without STATE", async () => {
  const h = harness({ streams: ["readiness"], answers: () => ({ data: replay.daily_readiness }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.records.length, 1);
  assert.equal(h.messages.some((message) => message.type === "STATE"), false);
  assert.deepEqual(h.messages.filter((message) => message.type === "SKIP_RESULT").map((message) => message.reason), ["inventory_not_proven_complete"]);
  assert.deepEqual(h.messages.find((message) => message.type === "SKIP_RESULT")?.recovery_hint,
    { action: "retry_by_runtime", retryable: true });
});

test("a malformed row does not discard valid rows from the same page", async () => {
  const h = harness({ streams: ["readiness"], answers: () => ({
    data: [...replay.daily_readiness, { id: id(999) }], next_token: null,
  }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.records.length, 1);
  assert.equal(h.messages.some((message) => message.type === "STATE"), false);
  assert.equal(h.messages.find((message) => message.type === "SKIP_RESULT")?.reason, "inventory_not_proven_complete");
});

test("repeated page tokens retain read rows but cannot complete inventory", async () => {
  const h = harness({ streams: ["activity"], answers: (_endpoint, token) =>
    token ? { data: [], next_token: "again" } : { data: replay.daily_activity, next_token: "again" } });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.calls.length, 2);
  assert.equal(h.records.length, 1);
  assert.equal(h.messages.some((message) => message.type === "STATE"), false);
});

for (const [status, action, note] of [
  [401, "refresh_credentials", /Sign in to Oura again/],
  [403, "not_retriable", /Check your Oura account permissions/],
  [503, "retry_by_runtime", /Oura did not finish reading this date range/],
] as const) {
  test(`page-two HTTP ${status} retains page-one rows without STATE`, async () => {
    const h = harness({ streams: ["readiness"], answers: (_endpoint, token) =>
      token ? { status } : { data: [{ id: id(301), day: DAY }], next_token: "page-two" } });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    assert.deepEqual(h.records.map(({ data }) => data.id), [id(301)]);
    const refusal = h.messages.find((message) => message.type === "SKIP_RESULT");
    assert.equal(refusal?.reason, "inventory_not_proven_complete");
    assert.match(refusal?.message ?? "", note);
    assert.deepEqual(refusal?.recovery_hint, { action, retryable: status === 503 });
    assert.equal(h.messages.some((message) => message.type === "STATE"), false);
  });
}

test("mixed access and temporary failures keep retryable partial coverage", async () => {
  const h = harness({ streams:["sleep"], answers: endpoint =>
    ({ status: endpoint === "daily_sleep" ? 403 : 503 }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  const refusal = h.messages.find((message) => message.type === "SKIP_RESULT");
  assert.match(refusal?.message ?? "", /Oura did not finish reading this date range/);
  assert.deepEqual(refusal?.recovery_hint, { action:"retry_by_runtime", retryable:true });
  assert.equal(h.messages.some((message) => message.type === "STATE"), false);
});

test("an exclusive until and a lower bound constrain requests and emitted records", async () => {
  const h = harness({ streams: ["readiness"], since: "2026-09-23T12:00:00Z", until: "2026-09-24T00:00:00Z",
    answers: () => ({ data: [...replay.daily_readiness, { ...replay.daily_readiness[0], id: id(302), day: "2026-09-25" }], next_token: null }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.records.length, 1);
  assert.equal(h.calls[0]?.start, DAY);
  assert.equal(h.calls[0]?.end, "2026-09-24");
});

function noSkip(h: ReturnType<typeof harness>) {
  assert.equal(h.messages.some((message) => message.type === "SKIP_RESULT"), false);
  assert.equal(h.messages.filter((message) => message.type === "STATE").length, 1);
}

const today = new Date(Date.now()).toISOString().slice(0, 10);
const cursor = { api_v2: true, next_day: "2999-01-01", refresh_from: "2999-01-01", requested_since: null };
for (const [label, stored, start] of [
  ["a legacy cursor for the same account backfills history once", { ...cursor, account: "account-a" },
    initialStartDate()],
  ["a cursor from another account is ignored; a fresh snapshot starts", { ...cursor, account: "account-b" },
    initialStartDate()],
  ["a cursor without an account is ignored; a fresh snapshot starts", cursor,
    initialStartDate()],
] as const) {
  test(label, async () => {
    const h = harness({ streams: ["readiness"], openRange: true, state: { readiness: stored },
      answers: () => ({ data: [], next_token: null }) });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    assert.equal(h.calls[0]?.start, today, "new days are read before history");
    assert.equal(h.calls[1]?.start, start);
    noSkip(h);
    const state = h.messages.find((message) => message.type === "STATE") as { cursor?: { account?: string } } | undefined;
    assert.equal(state?.cursor?.account, "account-a");
  });
}

// Oura's end_date is inclusive: a chunk asking for [from, to] also returns the day after `to`.
function inclusiveWindow(rows: Array<Record<string, unknown>>) {
  return (_endpoint: string, _token: string | null, window: { start: string | null; end: string | null }): Answer => ({
    data: rows.filter((row) => String(row.day) >= String(window.start) && String(row.day) <= String(window.end)),
    next_token: null,
  });
}
// A 31-day window splits into a 30-day chunk (08-01..08-30) and a 1-day chunk (08-31).
const WINDOW = { since: "2026-08-01T00:00:00Z", until: "2026-09-01T00:00:00Z" };
const BOUNDARY = "2026-08-31";

test("a boundary day returned by two chunks is emitted once per id", async () => {
  const rows = [
    { ...replay.daily_readiness[0], id: id(501), day: "2026-08-10", timestamp: "2026-08-10T08:15:00+00:00" },
    { ...replay.daily_readiness[0], id: id(502), day: BOUNDARY, timestamp: `${BOUNDARY}T08:15:00+00:00` },
  ];
  const h = harness({ streams: ["readiness"], ...WINDOW, answers: inclusiveWindow(rows) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.calls.map((call) => [call.start, call.end]), [["2026-08-01", "2026-08-31"], ["2026-08-31", "2026-09-01"]]);
  assert.deepEqual(h.records.map(({ data }) => data.id), [id(501), id(502)]);
  noSkip(h);
});

test("a boundary day shared by sleep sessions and daily scores is emitted once per id", async () => {
  const sessions = [{ ...replay.sleep[0], id: id(601), day: BOUNDARY }];
  const scores = [{ ...replay.daily_sleep[0], id: id(602), day: BOUNDARY }];
  const h = harness({ streams: ["sleep"], ...WINDOW, answers: (endpoint, token, window) =>
    inclusiveWindow(endpoint === "sleep" ? sessions : scores)(endpoint, token, window) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.calls.length, 4);
  assert.deepEqual(h.records.map(({ data }) => [data.record_type, data.id]),
    [["sleep_session", id(601)], ["daily_score", id(602)]]);
  noSkip(h);
});

test("of two copies of one id, the copy with more filled fields is kept", async () => {
  const sparse = { ...replay.daily_readiness[0], id: id(502), day: BOUNDARY, timestamp: `${BOUNDARY}T08:15:00+00:00`, score: null };
  const full = { ...sparse, score: 77 };
  // The first chunk returns the sparse copy; the second chunk returns the full copy.
  const h = harness({ streams: ["readiness"], ...WINDOW, answers: (_endpoint, _token, window) =>
    ({ data: [window.start === "2026-08-01" ? sparse : full], next_token: null }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.records.map(({ data }) => [data.id, data.score]), [[id(502), 77]]);
});

test("a window inside one chunk emits each row once, as before", async () => {
  const rows = [
    { ...replay.daily_readiness[0], id: id(501), day: "2026-08-10", timestamp: "2026-08-10T08:15:00+00:00" },
    { ...replay.daily_readiness[0], id: id(502), day: "2026-08-11", timestamp: "2026-08-11T08:15:00+00:00" },
  ];
  const h = harness({ streams: ["readiness"], since: "2026-08-10T00:00:00Z", until: "2026-08-12T00:00:00Z",
    answers: inclusiveWindow(rows) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.records.map(({ data }) => data.id), [id(501), id(502)]);
  noSkip(h);
});

test("a session takes a daily score only when that score is the only one for its day", async () => {
  const session = (n: number) => ({ ...replay.sleep[0], id: id(n) });
  const score = (n: number, value: number) => ({ ...replay.daily_sleep[0], id: id(n), score: value });
  const links = async (sleep: Array<Record<string, unknown>>, dailySleep: Array<Record<string, unknown>>) => {
    const h = harness({ streams: ["sleep"], answers: (endpoint) =>
      ({ data: endpoint === "sleep" ? sleep : dailySleep, next_token: null }) });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    noSkip(h);
    // Score documents always stand alone, whatever the sessions link to.
    assert.equal(h.records.filter(({ data }) => data.record_type === "daily_score").length,
      new Set(dailySleep.map((score) => score.id)).size);
    return h.records.filter(({ data }) => data.record_type === "sleep_session")
      .map(({ data }) => [data.id, data.daily_sleep_id, data.sleep_score, data.daily_sleep_timestamp, data.contributors]);
  };
  // One score for the day: every session that day carries it.
  assert.deepEqual(await links([session(101), session(102)], [score(201, 88)]), [
    [id(101), id(201), 88, "2026-09-23T08:15:00+00:00", { efficiency: 91 }],
    [id(102), id(201), 88, "2026-09-23T08:15:00+00:00", { efficiency: 91 }],
  ]);
  // Two score documents for one day: no session claims either, in any page order.
  const unlinked = [[id(101), null, null, null, {}]];
  assert.deepEqual(await links([session(101)], [score(201, 88), score(202, 61)]), unlinked);
  assert.deepEqual(await links([session(101)], [score(202, 61), score(201, 88)]), unlinked);
  // The same document repeated is still one score.
  assert.deepEqual(await links([session(101)], [score(201, 88), score(201, 88)]),
    [[id(101), id(201), 88, "2026-09-23T08:15:00+00:00", { efficiency: 91 }]]);
});

for (const malformed of ["", "not-a-day", "2026-02-30", "2026-9-23", "2026-09-23T00:00:00Z"]) {
  test(`a terminal page with day ${JSON.stringify(malformed)} keeps valid rows and withholds STATE`, async () => {
    const h = harness({ streams: ["readiness"], answers: () => ({
      data: [...replay.daily_readiness, { ...replay.daily_readiness[0], id: id(999), day: malformed }], next_token: null,
    }) });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    assert.deepEqual(h.records.map(({ data }) => data.id), [id(301)]);
    assert.equal(h.messages.some((message) => message.type === "STATE"), false);
    assert.equal(h.messages.find((message) => message.type === "SKIP_RESULT")?.reason, "inventory_not_proven_complete");
  });
}

// Precise edges for the Sep 23 chunk (inclusive requested API end Sep 24):
// one day before the start and one day past the tolerated trailing day must
// both withhold STATE, so a bound widened by a day cannot pass.
for (const outside of ["2026-09-22", "2026-09-25", "2026-08-01", "2026-10-01"]) {
  test(`a terminal Oura chunk cannot checkpoint an out-of-window activity day ${outside}`, async () => {
    const h = harness({ streams: ["activity"], answers: () => ({
      data: [...replay.daily_activity, { ...replay.daily_activity[0], id: id(999), day: outside }],
      next_token: null,
    }) });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    assert.deepEqual(h.records.map(({ data }) => data.id), [id(401)]);
    assert.equal(h.messages.some((message) => message.type === "STATE"), false);
    assert.equal(h.messages.find((message) => message.type === "SKIP_RESULT")?.reason, "inventory_not_proven_complete");
  });
}

test("empty and adjacent end-date terminal activity pages still complete", async () => {
  const empty = harness({ streams: ["activity"], answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser(empty.ctx, ACCESS, UNBOUNDED);
  assert.equal(empty.records.length, 0);
  assert.equal(empty.messages.some((message) => message.type === "STATE"), true);
  const edge = harness({ streams: ["activity"], answers: (_endpoint, _token, window) => ({
    data: [...replay.daily_activity, { ...replay.daily_activity[0], id: id(999), day: window.end }],
    next_token: null,
  }) });
  await collectOuraBrowser(edge.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(edge.records.map(({ data }) => data.id), [id(401)]);
  assert.equal(edge.messages.some((message) => message.type === "STATE"), true);
});

test("a terminal page with an empty id withholds STATE", async () => {
  const h = harness({ streams: ["readiness"], answers: () => ({
    data: [...replay.daily_readiness, { ...replay.daily_readiness[0], id: "" }], next_token: null,
  }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.records.map(({ data }) => data.id), [id(301)]);
  assert.equal(h.messages.some((message) => message.type === "STATE"), false);
});

test("an incomplete sleep endpoint preserves its records and does not block readiness STATE", async () => {
  const h = harness({ streams: ["sleep", "readiness"], answers: (endpoint) =>
    endpoint === "sleep" ? { status: 503 } :
      { data: replay[endpoint as keyof typeof replay], next_token: null } });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.calls.map(({ endpoint }) => endpoint), ["daily_sleep", "sleep", "daily_readiness"]);
  assert.deepEqual(h.records.map(({ stream, data }) => [stream, data.id]),
    [["sleep", id(201)], ["readiness", id(301)]]);
  assert.deepEqual(h.messages.flatMap((message) => message.type === "SKIP_RESULT" ?
    [[message.stream, message.reason]] : []), [["sleep", "inventory_not_proven_complete"]]);
  assert.deepEqual(h.messages.flatMap((message) => message.type === "STATE" ? [message.stream] : []),
    ["readiness"]);
});

test("50 distinct advancing tokens with no terminal page cannot advance STATE", async () => {
  const h = harness({ streams: ["readiness"], answers: (_endpoint, token) => ({
    data: token === null ? replay.daily_readiness : [],
    next_token: String(Number(token) + 1),
  }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.calls.map(({ token }) => token), [null, ...Array.from({ length: 49 }, (_, i) => String(i + 1))]);
  assert.deepEqual(h.records.map(({ data }) => data.id), [id(301)]);
  assert.equal(h.messages.find((message) => message.type === "SKIP_RESULT")?.reason, "inventory_not_proven_complete");
  assert.equal(h.messages.some((message) => message.type === "STATE"), false);
});

test("an unbounded full refresh ignores a same-account cursor and requests the full history", async () => {
  const h = harness({ streams: ["readiness"], openRange: true,
    state: { readiness: { ...cursor, account: ACCESS.account } },
    answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser({ ...h.ctx, collectionMode: "full_refresh" }, ACCESS, UNBOUNDED);
  assert.equal(h.calls[0]?.start, today);
  assert.equal(h.calls[1]?.start, initialStartDate());
  assert.ok(h.calls.length > 3);
  noSkip(h);
  const nextDay = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const state = h.messages.find((message) => message.type === "STATE");
  assert.deepEqual(state, { type: "STATE", stream: "readiness", cursor: {
    account: ACCESS.account, api_v2: true, next_day: nextDay,
    requested_since: null, requested_until: null,
    history_end: new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10),
    history_next: today, forward_next: nextDay,
  } });
});

function savedReadiness(h: ReturnType<typeof harness>): Record<string, unknown> {
  const readiness = savedPosition(h.messages, "readiness");
  assert.ok(readiness, "the app keeps the position");
  return { readiness };
}

test("first open sync passes a year-long empty history gap and finds the oldest row", async t => {
  t.mock.method(Date, "now", () => Date.parse("2016-09-23T12:00:00Z"));
  const old = { ...replay.daily_readiness[0], id: id(901), day: "2015-02-03" };
  const h = harness({ streams: ["readiness"], openRange: true, answers: inclusiveWindow([old]) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.equal(h.calls[0]?.start, "2016-09-23");
  assert.equal(h.calls[1]?.start, "2015-01-01");
  assert.ok(h.calls.some(call => call.start?.startsWith("2016-")));
  assert.ok(h.calls.some(call => call.start === "2016-09-23"));
  assert.deepEqual(h.records.map(record => record.data.id), [id(901)]);
  noSkip(h);
});

test("an interrupted walk resumes its unread window and still collects new days", async t => {
  let now = Date.parse("2017-09-23T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const cut = harness({ streams: ["readiness"], openRange: true, answers: (_endpoint, _token, { start }) =>
    start === "2015-01-31" ? { status: 503 } : { data: [], next_token: null } });
  await collectOuraBrowser(cut.ctx, ACCESS, UNBOUNDED);
  assert.ok(cut.messages.some(message => message.type === "SKIP_RESULT"));
  assert.deepEqual(cut.calls.map(call => call.start), ["2017-09-23", "2015-01-01", "2015-01-31"]);
  now = Date.parse("2017-09-24T12:00:00Z");
  const resume = harness({ streams: ["readiness"], openRange: true, state: savedReadiness(cut),
    answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser(resume.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(resume.calls.slice(0, 2).map(call => call.start), ["2017-09-24", "2017-09-23"],
    "the new day first, then the days read before, up to the open history");
  assert.ok(resume.calls.some(call => call.start === "2015-01-31"));
  assert.ok(!resume.calls.some(call => call.start === "2015-01-01"));
  assert.equal(resume.calls[0]?.end, "2017-09-25");
  noSkip(resume);
});

test("a first run on a long history saves STATE after its chunk budget and the next run continues", async t => {
  let now = Date.parse("2026-09-23T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  // One readiness row at the start of every chunk, so every chunk counts toward the budget.
  const answers = (_endpoint: string, _token: string | null, { start }: { start: string | null; end: string | null }): Answer => ({
    data: [{ ...replay.daily_readiness[0], id: id(Number(String(start).replaceAll("-", ""))), day: String(start) }],
    next_token: null,
  });
  const first = harness({ streams: ["readiness"], openRange: true, answers });
  await collectOuraBrowser(first.ctx, ACCESS);
  const state = first.messages.find(message => message.type === "STATE");
  assert.ok(state && state.type === "STATE", "STATE saved after the budget");
  const saved = state.cursor as { history_next: string };
  assert.ok(saved.history_next > "2015-01-01" && saved.history_next < "2026-01-01", saved.history_next);
  assert.ok(first.messages.some(message => message.type === "SKIP_RESULT"), "history is not complete yet");
  // Recent days still ran in the same run.
  assert.ok(first.calls.some(call => call.start === "2026-09-23"));
  now = Date.parse("2026-09-24T12:00:00Z");
  const second = harness({ streams: ["readiness"], openRange: true, answers, state: savedReadiness(first) });
  await collectOuraBrowser(second.ctx, ACCESS);
  assert.deepEqual([second.calls[0]?.start, second.calls[0]?.end], ["2026-09-24", "2026-09-25"]);
  assert.ok(second.calls.some(call => call.start === saved.history_next));
  assert.ok(!second.calls.some(call => call.start === "2015-01-01"));
});

test("a long empty history saves a bounded checkpoint and resumes on the next run", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-09-23T12:00:00Z"));
  const answers = () => ({ data: [], next_token: null });
  const first = harness({ streams: ["readiness"], openRange: true, answers });
  await collectOuraBrowser(first.ctx, ACCESS, 3);
  assert.equal(first.calls[0]?.start, "2026-09-23");
  assert.equal(first.calls.length, 4);
  const saved = savedReadiness(first).readiness as { history_next: string };
  assert.equal(saved.history_next, "2015-04-01");
  assert.ok(first.messages.some(message => message.type === "SKIP_RESULT"));
  const second = harness({ streams: ["readiness"], openRange: true, answers, state: savedReadiness(first) });
  await collectOuraBrowser(second.ctx, ACCESS, 3);
  assert.equal(second.calls.find(call => String(call.start).startsWith("2015-"))?.start, saved.history_next);
  assert.ok(second.calls.every(call => call.start !== "2015-01-01"));
});

test("a run that only runs out of its history budget says so with a deferred reason the phone host keeps state for", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-09-23T12:00:00Z"));
  const h = harness({ streams: ["readiness"], openRange: true, answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser(h.ctx, ACCESS, 3);
  const skips = h.messages.filter(message => message.type === "SKIP_RESULT");
  assert.equal(skips.length, 1);
  const skip = skips[0] as Extract<EmittedMessage, { type: "SKIP_RESULT" }>;
  assert.equal(skip.reason, "oura_browser_window_deferred");
  assert.deepEqual(skip.recovery_hint, { action: "retry_by_runtime", retryable: true });
  // PageShim keeps the checkpoint only for a `_deferred` skip with no uncovered-inventory counts.
  assert.deepEqual(Object.keys(skip.diagnostics ?? {}), ["failures"]);
  assert.equal(h.messages.filter(message => message.type === "STATE").length, 1);
});

for (const [label, broken] of [["longer than one run allows", null], ["with days Oura cannot serve once", "2017-01-20"]] as const) {
  test(`on the desktop, a history ${label} is read to its last open day by the runs after it`, async t => {
    t.mock.method(Date, "now", () => Date.parse("2026-09-23T12:00:00Z"));
    let state: Record<string, unknown> = {};
    let refused = false;
    const starts: string[] = [];
    let runs = 0;
    for (let open = true; open && runs < 10; runs += 1) {
      const h = harness({ streams: ["readiness"], openRange: true, state, answers: (_endpoint, _token, { start, end }) => {
        if (broken && !refused && String(start) <= broken && broken < String(end)) {
          refused = true;
          return { status: 503 };
        }
        return { data: [], next_token: null };
      } });
      // The desktop app gives both; a failure it is told of drops the position.
      const ctx = Object.assign(Object.create(h.ctx) as BrowserCollectContext, {
        browserSurface: "desktop" as never,
        reportStreamFailure: async (stream: string, message: string) => {
          h.messages.push({ type: "SKIP_RESULT", stream, reason: "stream_collection_failed", message });
        },
      });
      await collectOuraBrowser(ctx, ACCESS);
      state = { readiness: savedPosition(h.messages, "readiness", state.readiness) };
      starts.push(...h.calls.map(call => String(call.start)).filter(start => start < "2026-01-01"));
      const skips = h.messages.filter(message => message.type === "SKIP_RESULT");
      // The phone app keeps the position only for a reason with this ending.
      assert.ok(skips.every(skip => String(skip.reason).endsWith("_deferred")), JSON.stringify(skips));
      open = skips.length > 0;
    }
    assert.ok(runs > 1 && runs < 10, `${runs} runs`);
    assert.equal(refused, broken !== null);
    const { history_next, history_end } = state.readiness as { history_next: string; history_end: string };
    assert.ok(history_next > history_end, `${history_next} ${history_end}`);
    // Only the refused days are asked for twice.
    assert.equal(starts.length - new Set(starts).size, broken ? 1 : 0);
  });
}

test("a budget stop together with a real read failure stays an unproven enumeration", async t => {
  t.mock.method(Date, "now", () => Date.parse("2026-09-23T12:00:00Z"));
  // Sleep reads two endpoints per chunk: the first succeeds, the second hits the budget after a 500 on activity.
  const h = harness({ streams: ["sleep", "activity"], openRange: true,
    answers: endpoint => endpoint === "daily_activity" ? { status: 500 } : { data: [], next_token: null } });
  await collectOuraBrowser(h.ctx, ACCESS, 3);
  const reasons = Object.fromEntries(h.messages.flatMap(message => message.type === "SKIP_RESULT" ? [[message.stream, message.reason]] : []));
  assert.equal(reasons.activity, "inventory_not_proven_complete");
  assert.equal(reasons.sleep, "oura_browser_window_deferred");
});

test("new days of all streams are read before the shared history request budget", async t => {
  const current = "2026-09-23";
  t.mock.method(Date, "now", () => Date.parse(`${current}T12:00:00Z`));
  const h = harness({ streams: ["sleep", "readiness", "activity"], openRange: true,
    answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser(h.ctx, ACCESS, 7);
  assert.deepEqual(h.calls.slice(0, 4).map(call => [call.endpoint, call.start]),
    ["daily_sleep", "sleep", "daily_readiness", "daily_activity"].map(endpoint => [endpoint, current]));
  assert.equal(h.calls.length, 11, "seven requests in history, shared over all endpoints");
  for (const stream of ["sleep", "readiness", "activity"]) {
    assert.ok(h.messages.some(m => m.type === "STATE" && m.stream === stream));
    assert.ok(h.messages.some(m => m.type === "SKIP_RESULT" && m.stream === stream));
  }
});

test("an until-only grant in 2015 reads its days and keeps the exclusive end", async () => {
  const inside = { ...replay.daily_readiness[0], id: id(903), day: "2015-01-03" };
  const outside = { ...replay.daily_readiness[0], id: id(904), day: "2015-01-04" };
  const h = harness({ streams: ["readiness"], untilOnly: true, until: "2015-01-04T00:00:00Z",
    answers: inclusiveWindow([inside, outside]) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.calls.map(call => [call.start, call.end]), [["2015-01-01", "2015-01-04"]]);
  assert.deepEqual(h.records.map(record => record.data.id), [id(903)]);
  noSkip(h);
});

test("after a completed open history walk the next run reads the new day and rereads the last days", async t => {
  let now = Date.parse("2016-01-03T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const answers = () => ({ data: [], next_token: null });
  const first = harness({ streams: ["readiness"], openRange: true, answers });
  await collectOuraBrowser(first.ctx, ACCESS, UNBOUNDED);
  now = Date.parse("2016-01-04T12:00:00Z");
  const second = harness({ streams: ["readiness"], openRange: true, answers, state: savedReadiness(first) });
  await collectOuraBrowser(second.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(second.calls.map(call => [call.start, call.end]), [["2016-01-04", "2016-01-05"], ["2015-11-22", "2015-12-22"], ["2015-12-22", "2016-01-04"]]);
  noSkip(second);
});

test("a day Oura revises after a completed run is read again on the next run", async t => {
  let now = Date.parse("2016-01-03T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const row = { ...replay.daily_readiness[0], id: id(905), day: "2016-01-02", score: 70 };
  const first = harness({ streams: ["readiness"], openRange: true, answers: inclusiveWindow([row]) });
  await collectOuraBrowser(first.ctx, ACCESS, UNBOUNDED);
  assert.equal(first.records.find(record => record.data.id === id(905))?.data.score, 70);
  noSkip(first);
  now = Date.parse("2016-01-04T12:00:00Z");
  const second = harness({ streams: ["readiness"], openRange: true, state: savedReadiness(first),
    answers: inclusiveWindow([{ ...row, score: 82 }]) });
  await collectOuraBrowser(second.ctx, ACCESS, UNBOUNDED);
  assert.equal(second.records.find(record => record.data.id === id(905))?.data.score, 82);
  // Proved history stays skipped: only the last days and the new day are requested.
  assert.ok(second.calls.every(call => (call.start ?? "") >= "2015-11-22"));
  noSkip(second);
});

test("nights that reach Oura late are read even when the last run was long ago", async t => {
  let now = Date.parse("2016-03-10T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const first = harness({ streams: ["readiness"], openRange: true, answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser(first.ctx, ACCESS, UNBOUNDED);
  noSkip(first);
  // The ring held these days when the first run read them; it synced afterwards.
  const late = ["2016-01-28", "2016-03-04", "2016-03-10"].map((day, n) => ({ ...replay.daily_readiness[0], id: id(910 + n), day }));
  now = Date.parse("2016-07-01T12:00:00Z");
  const second = harness({ streams: ["readiness"], openRange: true, state: savedReadiness(first), answers: inclusiveWindow(late) });
  await collectOuraBrowser(second.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(second.records.map(record => record.data.day), late.map(row => row.day));
  noSkip(second);
});

test("a history walk that was almost done reads its last days again before it closes", async t => {
  let now = Date.parse("2016-03-10T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  // 2015-01-01 plus 14 chunks of 30 days is 2016-02-25: only the last chunk of history fails.
  const cut = harness({ streams: ["readiness"], openRange: true, answers: (_endpoint, _token, { start }) =>
    start === "2016-02-25" ? { status: 503 } : { data: [], next_token: null } });
  await collectOuraBrowser(cut.ctx, ACCESS, UNBOUNDED);
  assert.equal((savedReadiness(cut).readiness as { history_next: string }).history_next, "2016-02-25");
  const late = { ...replay.daily_readiness[0], id: id(920), day: "2016-02-20" };
  now = Date.parse("2016-07-01T12:00:00Z");
  const second = harness({ streams: ["readiness"], openRange: true, state: savedReadiness(cut), answers: inclusiveWindow([late]) });
  await collectOuraBrowser(second.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(second.records.map(record => record.data.day), ["2016-02-20"]);
  noSkip(second);
});

test("an interrupted run never moves its saved position backwards", async t => {
  let now = Date.parse("2016-01-03T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const first = harness({ streams: ["readiness"], openRange: true, answers: () => ({ data: [], next_token: null }) });
  await collectOuraBrowser(first.ctx, ACCESS, UNBOUNDED);
  now = Date.parse("2016-01-20T12:00:00Z");
  // The first of the older days would be read; the new days, read before them, fail.
  const cut = harness({ streams: ["readiness"], openRange: true, state: savedReadiness(first),
    answers: (_endpoint, _token, { start }) => start === "2015-11-22" ? { data: [], next_token: null } : { status: 503 } });
  await collectOuraBrowser(cut.ctx, ACCESS, UNBOUNDED);
  assert.equal(cut.messages.some(message => message.type === "STATE"), false);
  assert.ok(cut.messages.some(message => message.type === "SKIP_RESULT"));
});

test("a night carries the temperature deviation Oura puts in its readiness", async () => {
  const h = harness({ streams: ["sleep"], answers: (endpoint) => ({ next_token: null, data: endpoint === "sleep"
    ? [{ ...replay.sleep[0], readiness: { score: 80, temperature_deviation: -0.3, contributors: {} } }, { ...replay.sleep[0], id: id(102), readiness: null }]
    : [] }) });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(h.records.map(({ data }) => data.temperature_delta), [-0.3, null]);
});

type Answers = NonNullable<NonNullable<Parameters<typeof harness>[0]>["answers"]>;

/** Open syncs on the days given, each from the position the one before saved. */
function syncs(mock: { method: (object: typeof Date, name: "now", value: () => number) => unknown }, stream: string) {
  let now = 0;
  mock.method(Date, "now", () => now);
  let state: Record<string, unknown> = {};
  return async (today: string, answers: Answers = () => ({ data: [], next_token: null })) => {
    now = Date.parse(`${today}T12:00:00Z`);
    const h = harness({ streams: [stream], openRange: true, state, answers });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    state = { [stream]: savedPosition(h.messages, stream, state[stream]) };
    const skip = h.messages.find(message => message.type === "SKIP_RESULT");
    return { ...h, cursor: state[stream] as Record<string, unknown>, note: skip?.type === "SKIP_RESULT" ? skip.message : null };
  };
}
const sessionsOf = (h: Pick<ReturnType<typeof harness>, "records">) => h.records
  .filter(({ data }) => data.record_type === "sleep_session")
  .map(({ data }) => [data.id, data.sleep_score, data.daily_sleep_id]);

for (const status of [503, 403]) {
  test(`a saved night keeps its score when the daily scores answer ${status} on the re-read`, async t => {
    const sync = syncs(t.mock, "sleep");
    const nights = [["2016-02-10", 1], ["2016-03-11", 2]] as const;
    const good: Answers = (endpoint, token, window) => inclusiveWindow(nights.map(([day, n]) => endpoint === "sleep"
      ? { ...replay.sleep[0], id: id(700 + n), day } : { ...replay.daily_sleep[0], id: id(710 + n), day, score: 80 + n }))(endpoint, token, window);
    assert.deepEqual(sessionsOf(await sync("2016-03-10", good)), [[id(701), 81, id(711)]]);
    const cut = await sync("2016-03-11", (endpoint, token, window) =>
      endpoint === "daily_sleep" && String(window.start) < "2016-03-01" ? { status } : good(endpoint, token, window));
    // The new night is whole; the saved one is not sent without its score.
    assert.deepEqual(sessionsOf(cut), [[id(702), 82, id(712)]]);
    assert.equal(cut.cursor.forward_next, "2016-03-12");
    assert.ok(cut.note);
    const next = await sync("2016-03-12", good);
    assert.deepEqual(sessionsOf(next).sort(), [[id(701), 81, id(711)], [id(702), 82, id(712)]]);
    noSkip(next);
  });
}

test("a session for the day after a chunk is not sent without that day's score", async () => {
  // Only the sleep answer holds the day after the first chunk, and that day's own score does not load.
  const h = harness({ streams: ["sleep"], ...WINDOW, answers: (endpoint, token, window) =>
    endpoint === "sleep" ? inclusiveWindow([{ ...replay.sleep[0], id: id(701), day: BOUNDARY }])(endpoint, token, window)
      : window.start === BOUNDARY ? { status: 503 } : { data: [], next_token: null } });
  await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
  assert.deepEqual(sessionsOf(h), []);
  assert.ok(h.messages.some(message => message.type === "SKIP_RESULT"));
});

const BAD_DAY = "2016-02-01";
const holdsBadDay = (window: { start: string | null; end: string | null }) =>
  String(window.start) <= BAD_DAY && String(window.end) > BAD_DAY;
const badRow: Answer = { data: [{ ...replay.daily_readiness[0], id: "", day: BAD_DAY }], next_token: null };

for (const [name, broken] of [["one bad row", badRow], ["a 503", { status: 503 }]] as const) {
  test(`${name} in days read before does not stop new days, and the old days stay owed`, async t => {
    const sync = syncs(t.mock, "readiness");
    const good = inclusiveWindow([BAD_DAY, "2016-03-11", "2016-05-01"]
      .map((day, n) => ({ ...replay.daily_readiness[0], id: id(801 + n), day })));
    const bad: Answers = (endpoint, token, window) => holdsBadDay(window) ? broken : good(endpoint, token, window);
    await sync("2016-03-10");
    const second = await sync("2016-03-11", bad);
    assert.deepEqual(second.records.map(({ data }) => data.day), ["2016-03-11"]);
    assert.equal(second.cursor.forward_next, "2016-03-12");
    assert.equal(second.note, "Your newest Oura days are saved. Some older days could not be read again; the next sync tries them again.");
    // Weeks later the bad day lies before the days every sync reads again.
    const third = await sync("2016-05-01", bad);
    assert.ok(third.records.some(({ data }) => data.day === "2016-05-01"));
    assert.ok(third.note);
    assert.ok(third.cursor.owed);
    const fourth = await sync("2016-05-02", good);
    assert.ok(fourth.records.some(({ data }) => data.day === BAD_DAY));
    noSkip(fourth);
    assert.equal(fourth.cursor.owed, undefined);
    const fifth = await sync("2016-05-03", good);
    assert.ok(fifth.calls.every(call => String(call.start) > "2016-03-01"));
  });
}

test("days not read again because the new days stopped halfway stay owed", async t => {
  const sync = syncs(t.mock, "readiness");
  const good = inclusiveWindow([{ ...replay.daily_readiness[0], id: id(811), day: BAD_DAY }]);
  await sync("2016-03-10");
  // Two months later the first 30 new days load and the next ones do not: nothing more is asked for.
  const cut = await sync("2016-05-10", (endpoint, token, window) =>
    window.start === "2016-04-10" ? { status: 503 } : good(endpoint, token, window));
  assert.deepEqual(cut.calls.map(call => call.start), ["2016-03-11", "2016-04-10"]);
  assert.equal(cut.cursor.forward_next, "2016-04-10");
  assert.deepEqual(cut.cursor.owed, [{ from: "2016-01-28", to: "2016-02-26" }]);
  const next = await sync("2016-05-11", good);
  assert.deepEqual(next.records.map(({ data }) => data.day), [BAD_DAY]);
  noSkip(next);
});

test("days Oura keeps refusing are asked for once a sync and do not grow", async t => {
  const sync = syncs(t.mock, "readiness");
  await sync("2016-03-10");
  const bad: Answers = (_endpoint, _token, window) => holdsBadDay(window) ? badRow : { data: [], next_token: null };
  const dayOf = (n: number) => new Date(Date.parse("2016-04-15") + n * 86_400_000).toISOString().slice(0, 10);
  const runs: Array<Awaited<ReturnType<typeof sync>>> = [];
  for (let n = 0; n < 40; n++) runs.push(await sync(dayOf(n), bad));
  assert.deepEqual(runs.at(-1)?.cursor.owed, runs[0]?.cursor.owed);
  for (const run of runs) {
    assert.equal(run.calls.filter(call => holdsBadDay(call)).length, 1);
    assert.ok(run.calls.length <= 5, `${run.calls.length} requests`);
  }
});

test("a saved position with damaged owed days starts the inventory again", async t => {
  const { cursor: whole } = await syncs(t.mock, "readiness")("2016-03-10");
  for (const owed of ["x", [null], [{ from: "2016-02-02", to: "2016-02-01" }], [{ from: "2016-02-01", to: "2017-02-01" }]]) {
    const h = harness({ streams: ["readiness"], openRange: true, state: { readiness: { ...whole, owed } } });
    await collectOuraBrowser(h.ctx, ACCESS, UNBOUNDED);
    assert.ok(h.calls.some(call => call.start === "2015-01-01"), JSON.stringify(owed));
  }
});
