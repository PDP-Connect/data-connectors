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
import { collectYoutubeHistoryPageShim } from "./pageshim.ts";
import { historyIdentity, resolveWatchedDate } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "watch_history";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("youtube");
type Watch = { id: string; day: number; revision: number; sequence: number };
type Step = { mutation?: number | undefined; fault?: "page" | "row" | "stop" | undefined; locale?: string | undefined; refresh?: boolean | undefined; labels?: Record<string, string> | undefined; reference?: readonly [number, number, number] | undefined };
const date = (day: number) => `2026-12-${String(day).padStart(2, "0")}`;

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
const order = (rows: Watch[]) => [...rows].sort((a, b) =>
	b.day - a.day || b.sequence - a.sequence);

// This fixture only returns invented metadata. No real page, account, media,
// external fetch, browser or interaction is used.
function fakePage(source: Watch[], step: Step) {
	const rows = order(source);
	const size = 4;
	let reads = 0;
	const locale = step.locale ?? "en-US";
	const fmt = new Intl.DateTimeFormat(locale, { year: "numeric", day: "numeric", month: "long", timeZone: "UTC" });
	return {
		goto: async () => undefined,
		locator: () => ({ count: async () => 1, first: () => ({ click: async () => undefined }) }),
		waitForFunction: async () => ({ jsonValue: async () => "content", dispose: async () => undefined }),
		waitForTimeout: async () => undefined,
		evaluate: async (fn: { name: string; toString(): string }) => {
			switch (fn.name) {
				case "hasYoutubeSessionOnCurrentPage": return true;
				case "readListEnd": return { pageBlocked: false, verifiedEmpty: false };
				case "readHistoryApiPage": {
					const start = reads++ * size;
					if (step.fault === "page" && start === size)
						return { ok: false, signedIn: true, failure: "synthetic_unavailable" };
					const slice = rows.slice(start, start + size);
					const entries = slice.map((row, i) => ({ row, i })).filter(({ i }) =>
						!(step.fault === "row" && start === 0 && i === 1));
					const more = start + size < rows.length;
					return {
						ok: true, signedIn: true,
						evidence: { recognized: true, hasContinuation: more,
							nextContinuation: more ? `fixture-${reads}` : undefined },
						rows: entries.map(({ row }) => ({
							video_id: row.id, video_title: `Title revision ${row.revision}`,
							video_url: `https://example.invalid/video/${row.id}`,
							channel_title: "Synthetic creator", channel_url: null,
							watched_date_label: step.labels?.[row.id] ?? fmt.format(new Date(Date.UTC(2026, 11, row.day, 12))),
							watched_date_locale: locale, views_text: null, description: null,
						})),
						rowPositions: entries.map(({ i }) => i), skippedItems: slice.length - entries.length,
						videoItems: slice.length,
					};
				}
				default:
					assert.ok(fn.toString().includes("getFullYear"), "unexpected fake evaluation");
					return step.reference ?? [2026, 11, 25];
			}
		},
	} as unknown as Parameters<typeof collectYoutubeHistoryPageShim>[0]["page"];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Watch[] = Array.from({ length: 6 }, (_, i) => ({
		id: `video-${i}`, day: i + 5, revision: 1, sequence: i,
	}));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ id: `new-${id}`, day: 15 + id, revision: 1, sequence: 100 + id },
				{ id: `late-${id}`, day: 2 + id, revision: 1, sequence: 200 + id },
				// Same video watched twice on the same day. The connector promises
				// one most-recent record per video, not a separate play event.
				{ id: "video-0", day: 15 + id, revision: 2, sequence: 300 + id },
				{ id: "video-0", day: 15 + id, revision: 3, sequence: 400 + id });
			for (const row of source) if (row.id === `video-${id % 6}`) row.revision++;
		}
		const page = fakePage(source, step);
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [STREAM], validateRecord, timeRangeFieldFor,
			collect: ctx => collectYoutubeHistoryPageShim({
				...ctx, page,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 3)
						throw new Error("Synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			}),
		}, kept, step.refresh);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "one record for each video within a sync");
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
		for (const id of previous) assert.ok(stored.has(id), "retain previously accepted videos");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			const expected = new Map<string, Watch>();
			for (const row of order(source)) if (!expected.has(row.id)) expected.set(row.id, row);
			const byVideo = new Map([...stored.values()].map(row => [String(row.video_id), row]));
			assert.equal(stored.size, expected.size);
			assert.equal(byVideo.size, expected.size);
			for (const [id, row] of expected) {
				assert.equal(byVideo.get(id)?.watched_date, date(row.day), `latest date for ${id}`);
				assert.equal(byVideo.get(id)?.video_title, `Title revision ${row.revision}`, `latest title for ${id}`);
			}
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const locales = ["en-US", "de-DE", "fr-FR"];
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) steps.push({
		mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
		locale: locales[rng(locales.length)], refresh: Boolean(rng(2)),
	});
	if (rng(2)) steps.push({ mutation: 4, locale: locales[rng(locales.length)] });
	return [...steps, { locale: "en-US" }, { locale: "de-DE" }];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, ...steps.slice(-2)];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("mobile history emits the parsed German date rather than a null date", async () => {
	await journey(HOSTS.find(host => host.name === "phone")!, [{ locale: "de-DE" }]);
});
test("201 seeded mobile history walks across three host persistence policies", { timeout: 60_000 }, async () => {
	// The generated consent table rejects dates for watch history.
	assert.equal(timeRangeFieldFor(STREAM), null);
	for (let i = 0; i < 201; i++) {
		const seed = 0x732000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
const localizedCases = [
	["en-US", "Today", "Yesterday", "Wednesday", "Dec 25", "Jan 12, 2024"],
	["de-DE", "Heute", "Gestern", "Mittwoch", "25. Dez.", "12. Jan. 2024"],
	["fr-FR", "aujourd’hui", "hier", "mercredi", "25 déc.", "12 janv. 2024"],
	["es-ES", "hoy", "ayer", "miércoles", "25 de dic.", "12 de ene. de 2024"],
	["pt-BR", "hoje", "ontem", "quarta-feira", "25 de dez.", "12 de jan. de 2024"],
	["nl-NL", "vandaag", "gisteren", "woensdag", "25 dec.", "12 jan. 2024"],
	["pl-PL", "dzisiaj", "wczoraj", "środa", "25 gru", "12 sty 2024"],
	["ja-JP", "今日", "昨日", "水曜日", "12月25日", "2024年1月12日"],
] as const;
const expectedDates = ["2026-12-31", "2026-12-30", "2026-12-30", "2026-12-25", "2024-01-12"] as const;

test("localized watch headings survive host persistence and date-label changes", async () => {
	const reference = [2026, 11, 31] as const;
	for (const host of HOSTS) {
		for (const [locale, ...labels] of localizedCases) {
			const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
			const stored = new Map<string, RecordData>();
			for (const [i, label] of [...labels, "not a known heading"].entries()) {
				const id = "fictional-video-" + i;
				const page = fakePage([{ id, day: 25, revision: 1, sequence: 1 }], {
					locale, labels: { [id]: label }, reference,
				});
				const run = await runOnce({
					host, manifest: MANIFEST, streams: [STREAM], validateRecord, timeRangeFieldFor,
					collect: ctx => collectYoutubeHistoryPageShim({ ...ctx, page }),
				}, kept);
				const decision = host.decide(run);
				for (const message of run.messages) {
					if (message.type === "RECORD" && message.stream === STREAM && decision.rows)
						stored.set(String(message.key), message.data);
					if (message.type === "STATE" && decision.positions.includes(message.stream))
						kept.positions[message.stream] = message.cursor;
				}
				const record = [...stored.values()].find(value => value.video_id === id);
				assert.ok(record, host.name + " " + locale + ": " + label);
				assert.equal(record.watched_date, expectedDates[i] ?? null, host.name + " " + locale + ": " + label);
			}
			assert.equal(stored.size, 6, host.name + " " + locale);
		}
	}
});

test("desktop day identity is stable when a relative heading becomes a localized date", () => {
	for (const [locale, today,,, dateLabel] of localizedCases) {
		const video = (label: string) => ({
			video_id: "fictional-same-video",
			video_url: "https://example.invalid/video/fictional-same-video",
			watched_date_label: label, watched_date_locale: locale,
		}) as Parameters<typeof historyIdentity>[0];
		assert.equal(historyIdentity(video(today), new Date(2026, 11, 25, 12)),
			historyIdentity(video(dateLabel), new Date(2026, 11, 31, 12)), locale);
	}
	const now = new Date(2026, 11, 31, 12);
	assert.equal(resolveWatchedDate("ma", now, "hu-HU"), "2026-12-31");
	assert.equal(resolveWatchedDate("ma", now, "nl-NL"), "2026-12-28");
	assert.equal(resolveWatchedDate("ma", now, "fi-FI"), "2026-12-28");
	assert.equal(resolveWatchedDate("25. Dez.", new Date(2027, 0, 2, 12), "de-DE"), "2026-12-25");
	assert.equal(resolveWatchedDate("29. Feb.", now, "de-DE"), "2024-02-29");
	assert.equal(resolveWatchedDate("31. Feb.", now, "de-DE"), null);
});
