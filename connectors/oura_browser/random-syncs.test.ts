// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  consentTimeFieldResolver, type BrowserCollectContext, type DetailGapStartEntry, type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectOuraBrowser } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "readiness";
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
// These values exist only inside the fixture; no browser or account is accessed.
const access = { accessToken: "synthetic-fixture", account: "fixture-account" };
const today = Date.parse(new Date().toISOString().slice(0, 10));
const day = (offset: number) => new Date(today + offset * 86400000).toISOString().slice(0, 10);
const row = (n: number, offset: number, score: number) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  day: day(offset), score, timestamp: day(offset) + "T08:00:00Z",
});
type Row = ReturnType<typeof row>;
type Step = { since?: string; until?: string; change?: number; fault?: "page" | "stop" };
function random(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % limit;
  };
}
function stepsFor(seed: number): Step[] {
  const next = random(seed);
  const scoped = (): Step => {
    const start = -10 + next(5), end = start + 1 + next(5);
    switch (next(4)) {
      case 0: return {};
      case 1: return { since: day(start) };
      case 2: return { until: day(end) };
      default: return { since: day(start), until: day(end) };
    }
  };
  return [scoped(), { ...scoped(), change: 1, fault: "page" },
    { ...scoped(), change: 2, fault: "stop" }, ...(next(2) ? [scoped()] : []), {}, {}];
}
function fakePage(source: Row[], step: Step): BrowserCollectContext["page"] {
  let failed = false;
  return Object.assign(Object.create(null) as BrowserCollectContext["page"], {
    context: () => ({ request: { get: async (raw: string) => {
      const url = new URL(raw);
      assert.equal(url.pathname.split("/").at(-1), "daily_readiness");
      const start = url.searchParams.get("start_date") ?? "";
      const end = url.searchParams.get("end_date") ?? "9999-12-31";
      const data = source.filter(item => item.day >= start && item.day <= end);
      const fail = step.fault === "page" && !failed && data.length > 0;
      failed ||= fail;
      return {
        ok: () => !fail, status: () => fail ? 503 : 200,
        json: async () => ({ data, next_token: null }), dispose: async () => {},
      };
    } } }),
  });
}
async function journey(host: Host, steps: readonly Step[]) {
  const source = Array.from({ length: 8 }, (_, i) => row(i + 1, i * 2 - 16, 60 + i));
  const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
  const stored = new Map<string, RecordData>();
  for (const step of steps) {
    if (step.change !== undefined) {
      source.push(row(100 + step.change, step.change - 2, 75), row(200 + step.change, -11 + 2 * step.change, 73));
      source[step.change] = { ...source[step.change]!, score: 80 + step.change };
    }
    let emitted = 0;
    const page = fakePage(source, step);
    const scope = step.since || step.until ? { time_range: {
      ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}),
    } } : {};
    const run = await runOnce({
      host, manifest, streams: [{ name: STREAM, ...scope }], validateRecord,
      timeRangeFieldFor: consentTimeFieldResolver("oura_browser"),
      collect: ctx => collectOuraBrowser({
        ...ctx, context: {} as never, page, emitRecord: async (stream, data, options) => {
          if (step.fault === "stop" && ++emitted === 3) throw new Error("fixture interruption");
          await ctx.emitRecord(stream, data, options);
        },
      }, access, Number.POSITIVE_INFINITY),
    }, kept);
    const decision = host.decide(run);
    if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
    for (const message of run.messages) {
      if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
        const key = String(message.key);
        if (message.op === "delete") stored.delete(key);
        else stored.set(key, message.data);
      }
      if (message.type === "STATE" && decision.positions.includes(message.stream))
        kept.positions[message.stream] = message.cursor;
      if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
      if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
        const key = JSON.stringify([message.stream, message.record_key]);
        kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
      }
    }
  }
  assert.equal(stored.size, source.length, "all distinct fixture keys retained");
  for (const expected of source)
    assert.equal(stored.get(expected.id)?.score, expected.score, "latest score for fixture key");
}
// On failure only, check shorter fixture schedules, retaining clean final syncs.
async function shortestFailing(host: Host, steps: readonly Step[]): Promise<readonly Step[]> {
  const prefix = steps.slice(0, -2), tail = steps.slice(-2);
  const candidates: Step[][] = [];
  for (let mask = 1; mask < (1 << prefix.length); mask++) {
    const selected = prefix.filter((_, i) => (mask & (1 << i)) !== 0);
    if (selected.length < prefix.length) candidates.push([...selected, ...tail]);
  }
  candidates.sort((a, b) => a.length - b.length);
  for (const candidate of candidates) {
    try { await journey(host, candidate); }
    catch { return candidate; }
  }
  return steps;
}
test("seeded synthetic readiness syncs on every host", async () => {
  // 201 deterministic schedules, evenly assigned to the three hosts.
  for (let seed = 1; seed <= 201; seed++) {
    const host = HOSTS[(seed - 1) % HOSTS.length]!;
    const steps = stepsFor(seed);
    try { await journey(host, steps); }
    catch (cause) {
      const shortest = await shortestFailing(host, steps);
      throw new Error(`fixture seed=${seed} host=${host.name} steps=${JSON.stringify(shortest)}`, { cause });
    }
  }
});
