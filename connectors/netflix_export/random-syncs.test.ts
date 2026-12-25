// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import {
	buildViewingActivityRecord, detectViewingActivitySchema,
	directHistoryOccurrences, inferDirectHistoryDateOrderFromRows,
	parseCSVContentForValidation,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ViewingActivitySourceSchema } from "./types.ts";

const STREAM = "viewing_activity";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("netflix_export");
type Row = { title: string; day: number; hour: number; country: string };
type Step = { mutation?: number | undefined; fault?: "row" | "stop" | "older" | undefined; since?: string | undefined; until?: string | undefined };
const date = (day: number) => new Date(Date.UTC(2026, 0, day + 1)).toISOString().slice(0, 10);
const instant = (day: number, hour: number) => new Date(Date.UTC(2026, 0, day + 1, hour)).toISOString();
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
// Invented metadata only, not actual viewing history or media.
function csv(rows: Row[], schema: ViewingActivitySourceSchema, step: Step) {
	if (schema === "direct_history") return ["Title,Date", ...rows.map((row, i) =>
		`${row.title},${step.fault === "row" && i === 1 ? "unreadable" : date(row.day)}`)].join("\n");
	const header = "Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country";
	return [header, ...rows.map((row, i) => [
		"Fictional", step.fault === "row" && i === 1 ? "unreadable" :
			instant(row.day, row.hour).slice(0, 19).replace("T", " "),
		"0:10:00", "", row.title, "", "Fixture", "0:10:00", "0:10:00", row.country,
	].join(","))].join("\n");
}

async function journey(host: Host, steps: readonly Step[], schema: ViewingActivitySourceSchema) {
	const source: Row[] = Array.from({ length: 6 }, (_, i) => ({
		title: `Invented title ${i}`, day: i + 3, hour: 10, country: "US",
	}));
	// Direct-history repeats are occurrence-numbered; full export has its own
	// instant precision, so the second view that day has a different time.
	source.push({ ...source[0]!, hour: 11 });
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		const earlier = structuredClone(source);
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ title: `New ${id}`, day: 15 + id, hour: 10, country: "US" },
				{ title: `Late ${id}`, day: id % 3, hour: 10, country: "US" });
			// Country is a non-key field only on full-export records.
			if (schema === "full_export") source[id % 6]!.country = "CA";
		}
		const text = csv(step.fault === "older" ? earlier : source, schema, step);
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [{ name: STREAM, ...(step.since || step.until ? { time_range } : {}) }];
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			// The entrypoint starts the file runtime on import. Drive the
			// exported parser/builders and the same emit order in memory instead.
			// This deliberately does NOT test file discovery, archive security,
			// or the whole production entrypoint.
			collect: async ctx => {
				const parsed = parseCSVContentForValidation(text);
				assert.equal(parsed.error, undefined);
				assert.equal(detectViewingActivitySchema(parsed.headers), schema);
				const order = schema === "direct_history" ?
					inferDirectHistoryDateOrderFromRows(parsed.rows) : null;
				const occurrences = schema === "direct_history" ?
					directHistoryOccurrences(parsed.rows, order) : [];
				let latest = (ctx.state[STREAM] as { last_timestamp?: string } | undefined)?.last_timestamp;
				let skippedCount = 0;
				let emits = 0;
				for (const [i, row] of parsed.rows.entries()) {
					const record = buildViewingActivityRecord(row, schema, order, occurrences[i] ?? 1);
					if (!record) { skippedCount++; continue; }
					if (step.fault === "stop" && ++emits === 3)
						throw new Error("Synthetic interruption");
					await ctx.emitRecord(STREAM, { ...record });
					if (!latest || record.watched_at > latest) latest = record.watched_at;
				}
				if (skippedCount > 0) await ctx.emit({
					type: "SKIP_RESULT", stream: STREAM, reason: "csv_parse_error",
					recovery_hint: { action: "retry_on_connector_upgrade", retryable: false },
					message: "Some invented fixture rows could not be read.",
				});
				await ctx.emit({ type: "STATE", stream: STREAM, cursor: { last_timestamp: latest } });
			},
		}, kept);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "unique viewing occurrence in each fixture export");
				emitted.add(id);
				assert.notEqual(message.op, "delete");
				stored.set(id, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
				const id = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		for (const id of previous) assert.ok(stored.has(id), "previous accepted viewing occurrence retained");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			const actual = [...stored.values()].map(row => JSON.stringify([
				row.title, row.watched_at, row.country,
			])).sort();
			const expected = source.map(row => JSON.stringify([
				row.title, instant(row.day, schema === "direct_history" ? 0 : row.hour),
				schema === "direct_history" ? null : row.country,
			])).sort();
			assert.deepEqual(actual, expected, "all invented viewing occurrences with latest selected metadata");
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["row", "stop", "older"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: instant(2 + rng(3), 0) } : {}),
			...(kind & 2 ? { until: instant(10 + rng(4), 0) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutation: 4 });
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[], schema: ViewingActivitySourceSchema): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial, schema); } catch { return trial; }
	}
	return steps;
}
test("201 seeded fictional Netflix parser/host-policy viewing journeys", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 201; i++) {
		const seed = 0x735100 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const schema = i % 2 === 0 ? "direct_history" : "full_export";
		const steps = stepsFor(seed);
		try { await journey(host, steps, schema); }
		catch (error) {
			const minimal = await shortest(host, steps, schema);
			assert.fail(`seed ${seed} ${host.name} ${schema}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
