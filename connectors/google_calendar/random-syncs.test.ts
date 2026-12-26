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
	type CalendarEvent,
	CalendarApiError,
	CalendarEventsUnreadableError,
	CalendarSyncTokenExpiredError,
	type EventsPage,
} from "./api.ts";
import { type CalendarClientLike, collectGoogleCalendar, isCalendarTombstone } from "./index.ts";
import { validateRecord } from "./schemas.ts";

// No real waiting: the pause between two requests ends at once.
globalThis.setTimeout = ((run: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
	setImmediate(run, ...args)) as unknown as typeof setTimeout;

const STREAM = "events";
const CALENDARS = ["fictional-a", "fictional-b", "fictional-c"];
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const instant = (d: number) => new Date(Date.UTC(2026, 0, d + 1, 12)).toISOString();
const midnight = (d: number) => new Date(Date.UTC(2026, 0, d + 1)).toISOString();

type Step = {
	mutate?: number;
	since?: string;
	until?: string;
	fault?: "page" | "row" | "expired" | "isolated" | "stop";
	cap?: number;
};

const event = (id: string, day: number, revision = 0): CalendarEvent => ({
	id, attendees: [], description: null, end: null, htmlLink: null,
	location: null, organizer: null, recurrence: null, recurringEventId: null, originalStartTime: null,
	start: { date: null, dateTime: instant(day), timeZone: "UTC" },
	status: "confirmed", summary: `Fictional event ${revision}`, updated: instant(revision),
});

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

/** A local append-only fictional change journal; pages bind to a snapshot,
 * and deltas contain only changes since the supplied synthetic position. */
class FictionalCalendar {
	readonly changes = new Map(CALENDARS.map((cal) => [
		cal, Array.from({ length: 4 }, (_, i) => event(`${cal}-${i}`, i * 3)),
	]));

	mutate(revision: number) {
		for (const [cal, log] of this.changes) {
			log.push(
				event(`${cal}-new-${revision}`, 12 + revision, revision),
				event(`${cal}-late-${revision}`, revision % 4, revision),
				{ ...log[revision % 4]!, summary: `Edited fictional event ${revision}`, updated: instant(revision) },
			);
		}
	}

	latest(calendar: string): Map<string, CalendarEvent> {
		const log = this.changes.get(calendar);
		assert.ok(log);
		return new Map(log.map((row) => [row.id, row]));
	}

	client(step: Step): CalendarClientLike {
		let fired = false;
		return {
			listCalendars: async () => CALENDARS.map((id, i) => ({
				id, summary: "Fictional calendar", timeZone: "UTC",
				accessRole: "owner", primary: i === 0,
			})),
			getEvent: async (id, key) => {
				const row = this.latest(id).get(key);
				assert.ok(row, "only an existing fictional row can be read");
				return row;
			},
			listEventsPage: async (id, options): Promise<EventsPage> => {
				const log = this.changes.get(id);
				assert.ok(log);
				const [offset = 0, snapshot = log.length] = options.pageToken?.split(":").map(Number) ?? [];
				const start = Number(options.syncToken ?? 0);
				assert.ok(Number.isSafeInteger(start) && start >= 0 && start <= snapshot);
				assert.ok(Number.isSafeInteger(snapshot) && snapshot <= log.length);
				assert.ok(Number.isSafeInteger(offset) && offset >= 0);
				const rows = [...new Map(log.slice(start, snapshot).map((r) => [r.id, r])).values()];
				const end = offset + 2;
				const last = end >= rows.length;
				const page = rows.slice(offset, end);
				if (!fired && id === CALENDARS[1]) {
					if (step.fault === "expired" && options.syncToken) {
						fired = true;
						throw new CalendarSyncTokenExpiredError();
					}
					if (step.fault === "isolated") {
						fired = true;
						throw new CalendarApiError(403, "fictional calendar temporarily unavailable");
					}
					if (step.fault === "page" && last) {
						fired = true;
						throw new CalendarEventsUnreadableError();
					}
					if (step.fault === "row" && page.length) {
						fired = true;
						page[0] = { ...page[0]!, summary: "x".repeat(4001) };
					}
				}
				return {
					events: page,
					nextPageToken: last ? null : `${end}:${snapshot}`,
					nextSyncToken: last ? String(snapshot) : null,
				};
			},
		};
	}
}

async function journey(host: Host, steps: readonly Step[]): Promise<void> {
	const source = new FictionalCalendar();
	const kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		if (step.mutate !== undefined) source.mutate(step.mutate);
		const scope = step.since || step.until
			? { time_range: {
				...(step.since ? { since: step.since } : {}),
				...(step.until ? { until: step.until } : {}),
			} } : {};
		const client = source.client(step);
		let delivered = 0;
		const run = await runOnce({
			host, manifest: MANIFEST,
			streams: ["calendars", { name: STREAM, ...scope }],
			validateRecord,
			isTombstone: isCalendarTombstone,
			timeRangeFieldFor: consentTimeFieldResolver("google_calendar"),
			collect: (ctx) => collectGoogleCalendar({
				...ctx,
				emitRecord: async (stream, data) => {
					if (stream === STREAM && step.fault === "stop" && ++delivered === 3)
						throw new Error("fictional interrupted delivery");
					await ctx.emitRecord(stream, data);
				},
			}, {
				clientFactory: () => client,
				getAccessToken: async () => ({ accessToken: "fictional-local-only", expiresAt: 0 }),
				maxPagesPerCalendar: step.cap ?? 200,
			}),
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
			if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	const expected = new Map(CALENDARS.flatMap((calendar) =>
		[...source.latest(calendar).values()].map((row) => [
			`${calendar}/${row.id}`, { calendar, summary: row.summary, start: row.start?.dateTime },
		] as const),
	));
	assert.equal(stored.size, expected.size, "each fictional event present under its one id");
	for (const [id, want] of expected) {
		assert.equal(stored.get(id)?.calendar_id, want.calendar, `calendar of ${id}`);
		assert.equal(stored.get(id)?.summary, want.summary, `latest value of ${id}`);
		assert.equal(stored.get(id)?.start, want.start, `date of ${id}`);
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const kinds = ["page", "row", "expired", "isolated"] as const;
	const scope = (): Pick<Step, "since" | "until"> => {
		const kind = rng(4);
		return {
			...(kind === 1 || kind === 3 ? { since: midnight(rng(5)) } : {}),
			...(kind === 2 || kind === 3 ? { until: midnight(7 + rng(10)) } : {}),
		};
	};
	const steps: Step[] = [
		{},
		{ mutate: 1, ...scope(), cap: 1 },
		{ mutate: 2, fault: kinds[rng(kinds.length)]! },
	];
	if (rng(2)) steps.push({ mutate: 3, fault: "stop", ...scope() });
	// At least two clean full syncs to drain the last in-flight source snapshot.
	return [...steps, {}, {}];
}

/** Search subsets of the prefix by length, retaining the two clean final
 * runs. This is shortest among deletions of the generated prefix. */
async function shorterFailure(host: Host, original: Step[]): Promise<Step[]> {
	const prefix = original.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, mask) =>
		[...prefix.filter((_, i) => (mask & (1 << i)) !== 0), ...original.slice(-2)],
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		try { await journey(host, candidate); }
		catch { return candidate; }
	}
	return original;
}

for (const host of HOSTS) {
	test(`80 seeded fictional Google Calendar sync journeys on ${host.name}`, async () => {
		for (let i = 0; i < 80; i++) {
			const seed = 0xcafe2200 + i;
			const steps = stepsFor(seed);
			try { await journey(host, steps); }
			catch (cause) {
				const reduced = await shorterFailure(host, steps);
				throw new Error(`host=${host.name} seed=${seed} shortest subset=${JSON.stringify(reduced)}`, { cause });
			}
		}
	});
}

for (const host of HOSTS) {
	test(`a fictional unread event cannot be lost by a later saved token on ${host.name}`, async () => {
		await journey(host, [{}, { mutate: 1, fault: "row" }, {}, {}]);
	});
	test(`a fictional failed last page cannot advance its token on ${host.name}`, async () => {
		await journey(host, [{}, { mutate: 1, fault: "page" }, {}, {}]);
	});
	test(`a mixed fictional failure and page limit preserve earlier rows on ${host.name}`, async () => {
		await journey(host, [{}, { mutate: 1, fault: "isolated", cap: 1 }, {}, {}]);
	});
}
