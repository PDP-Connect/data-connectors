// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "@pdpp/connector-protocol";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, mock, test } from "node:test";
import type { BrowserContext, Page } from "playwright";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { buildServedAccountTransactionGapLookup, buildServedAccountTransactionWindowLookup, type EmitDeps, openTransactionFingerprintCursor, runTransactionsStream } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { DashboardAccount } from "./types.ts";

const STREAM = "transactions";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("usaa");
const fixtures = ["fixture-a", "fixture-b"];
const accounts: DashboardAccount[] = fixtures.map((id, i) => ({
	account_id_raw: id, account_type: "checking",
	account_url: `/my/checking?accountId=${id}`,
	balance_cents: 100, last_four: `000${i + 1}`, name: `Fictional ${i + 1}`, raw_text: "",
}));

// Local synthetic export-dialog fixture based on transactions-once.test.ts.
// No actual bank page, account, credential, download or transaction.
function exportPage(
	csvFor: (start: string, url: string) => string | null,
	refusal = "Please try again later",
): {
	ends: string[];
	page: Page;
	starts: string[];
} {
	const ends: string[] = [];
	const starts: string[] = [];
	const listeners = new Map<string, Set<(arg: unknown) => void>>();
	const values = { end: "", start: "" };
	let active: "end" | "start" | null = null;
	let url = "";
	const submit = (): void => {
		starts.push(values.start);
		ends.push(values.end);
		const csv = csvFor(values.start, url);
		if (csv === null) {
			return;
		}
		const response = {
			body: async () => Buffer.from(csv),
			headers: () => ({
				"content-disposition": 'attachment; filename="export.csv"',
				"content-type": "text/csv",
			}),
			request: () => ({ method: () => "GET" }),
			status: () => 200,
			url: () => "https://www.usaa.com/export.csv",
		};
		for (const [event, arg] of [
			["response", response],
			["download", {}],
		] as const) {
			for (const listener of listeners.get(event) ?? []) {
				listener(arg);
			}
		}
	};
	const locator = (selector: string): Record<string, unknown> => {
		const field = /fromDate|startDate/.test(selector)
			? "start"
			: selector.includes("endDate")
				? "end"
				: null;
		const isError = /errorMessage|no transactions/.test(selector);
		const absent = selector.includes("selectionType");
		const self: Record<string, unknown> = {
			click: async () => {
				if (selector.includes('type="submit"')) {
					submit();
				} else if (field) {
					active = field;
				}
			},
			count: async () => (absent ? 0 : 1),
			filter: () => self,
			first: () => self,
			innerHTML: async () => "",
			isEditable: async () => true,
			isEnabled: async () => true,
			isVisible: async () => true,
			locator: (child: string) => locator(child),
			pressSequentially: async (text: string) => {
				if (field) {
					values[field] += text;
				}
			},
			textContent: async () => (isError ? refusal : null),
			waitFor: async ({ state }: { state: string }) => {
				const refused = isError && csvFor(values.start, url) === null;
				if (state === "visible" && (absent || (isError && !refused))) {
					throw new Error("not shown");
				}
			},
		};
		return self;
	};
	const page = {
		context: () => ({
			newCDPSession: () => Promise.reject(new Error("no CDP in a fixture")),
		}),
		evaluate: async () => null,
		goto: async (next: string) => {
			url = next;
			return null;
		},
		keyboard: {
			press: async () => {
				if (active) {
					values[active] = "";
				}
			},
		},
		locator,
		off: (event: string, fn: (arg: unknown) => void) =>
			listeners.get(event)?.delete(fn),
		on: (event: string, fn: (arg: unknown) => void) =>
			listeners.set(event, (listeners.get(event) ?? new Set()).add(fn)),
		url: () => url,
	};
	return { ends, page: page as unknown as Page, starts };
}


type Row = { account: string; date: string; description: string; amount: number; balance: number };
type Step = { mutation?: number | undefined; fault?: "account" | "row" | "stop" | undefined; refresh?: boolean | undefined };
const day = (i: number) => `2026-08-${String(i).padStart(2, "0")}`;
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
function csv(source: Row[], start: string, url: string, step: Step): string {
	const id = fixtures.find(id => url.includes(id));
	assert.ok(id, "only fictional accounts may be requested");
	const selected = source.filter(row => row.account === id);
	const head = "Date,Description,Original Description,Category,Amount,Status,Balance";
	if (id === fixtures[1] && step.fault === "account")
		return head + "\ninvalid\n";
	const startDate = /^\d\d\/\d\d\/\d{4}$/.test(start) ?
		`${start.slice(6)}-${start.slice(0, 2)}-${start.slice(3, 5)}` : "";
	const lines = selected.filter(row => !startDate || row.date >= startDate).map((row, i) =>
		step.fault === "row" && id === fixtures[0] && i === 0 ? "unreadable" :
			[row.date, row.description, row.description, "Fixture", (row.amount / 100).toFixed(2), "Posted",
				(row.balance / 100).toFixed(2)].join(","));
	return [head, ...lines].join("\n") + "\n";
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Row[] = fixtures.flatMap(account => Array.from({ length: 3 }, (_, i) => ({
		account, date: day(12 + i), description: `Invented ${i}`, amount: -100 * (i + 1), balance: 1000,
	})));
	// Exactly equal purchases are distinct occurrences, not duplicate IDs.
	source.push({ ...source[0]! });
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ account: fixtures[0]!, date: day(15 + id), description: `New ${id}`, amount: -200, balance: 900 },
				{ account: fixtures[1]!, date: day(10 + id), description: `Late ${id}`, amount: -300, balance: 1100 });
			source[(id % 2) + 1]!.balance += 100;
		}
		const { page } = exportPage((start, url) => csv(source, start, url, step));
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [STREAM], validateRecord, timeRangeFieldFor,
			collect: async ctx => {
				const cursor = openTransactionFingerprintCursor(ctx.state, {});
				const gaps = ctx.detailGaps ?? [];
				const served = buildServedAccountTransactionGapLookup(gaps);
				const deps = {
					emit: ctx.emit,
					itemNotRead: ctx.itemNotRead,
					servedAccountTransactionGaps: served,
					servedAccountTransactionWindows: buildServedAccountTransactionWindowLookup(gaps, served),
					emitRecord: async (stream: string, data: RecordData) => {
						if (step.fault === "stop" && ++emits === 3)
							throw new Error("Synthetic interruption");
						await ctx.emitRecord(stream, data);
					},
				} as unknown as EmitDeps;
				const position = await runTransactionsStream(
					deps, {} as BrowserContext, page,
					async () => { throw new Error("Unexpected fixture interaction"); },
					accounts, ctx.state, ctx.requested,
					{ sessionDeadMidRun: false, sessionRepairAttempted: false }, cursor,
				);
				await ctx.emit({ type: "STATE", stream: STREAM, cursor: { ...position, fingerprints: cursor.toState() } });
			},
		}, kept, step.refresh);
		const decision = host.decide(run);
		if (step.fault === "row" && host.name === "server") {
			assert.ok(decision.positions.includes(STREAM), "a partial account must not hold healthy accounts");
			assert.ok(!decision.complete.includes(STREAM), "the unread account remains owed");
		}
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "no duplicate transaction key within a sync");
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
		for (const id of previous) assert.ok(stored.has(id), "retain previously accepted rows");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			const actual = [...stored.values()].map(row => JSON.stringify([
				row.account_id, row.date, row.original_description, row.amount, row.balance_after_cents,
			])).sort();
			const expected = source.map(row => JSON.stringify([
				row.account, row.date, row.description, row.amount, row.balance,
			])).sort();
			assert.deepEqual(actual, expected, "all invented purchases with latest balance, preserving multiplicity");
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["account", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) steps.push({
		mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0], refresh: Boolean(rng(2)),
	});
	if (rng(2)) steps.push({ mutation: 4 });
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
after(skipPoliteDelays());
for (const host of HOSTS) {
	test(`one damaged account stays owed while healthy transactions arrive on ${host.name}`, async () => {
		mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-20T12:00Z") });
		try {
			await journey(host, [
				{ mutation: 5, fault: "row" },
				{ mutation: 6, fault: "row" },
				{}, {},
			]);
		} finally { mock.timers.reset(); }
	});
}
test("201 seeded fictional USAA CSV journeys through three host storage policies", { timeout: 60_000 }, async () => {
	assert.equal(timeRangeFieldFor(STREAM), null);
	mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-20T12:00Z") });
	try {
		for (let i = 0; i < 201; i++) {
			const seed = 0x735000 + i;
			const host = HOSTS[i % HOSTS.length]!;
			const steps = stepsFor(seed);
			try { await journey(host, steps); }
			catch (error) {
				const minimal = await shortest(host, steps);
				assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
			}
		}
	} finally { mock.timers.reset(); }
});

test("a file that starts after the saved place holds that place until a second file agrees", async () => {
	type Saved = Record<string, { last_date: string; late_start?: string }>;
	let saved: Record<string, unknown> = {};
	const sent: EmittedMessage[] = [];
	let host: { collectionMode?: "incremental" } = { collectionMode: "incremental" };
	const sync = async (days: number[]) => {
		sent.length = 0;
		const rows = days.map((i) => `${day(i)},Invented ${i},Invented ${i},Fixture,-1.00,Posted,10.00`);
		const { page } = exportPage(() =>
			["Date,Description,Original Description,Category,Amount,Status,Balance", ...rows].join("\n") + "\n");
		const cursor = openTransactionFingerprintCursor(saved, {});
		const position = await runTransactionsStream(
			{ emit: async (message: EmittedMessage) => { sent.push(message); }, emitRecord: async () => {}, host } as unknown as EmitDeps,
			{} as BrowserContext, page,
			async () => { throw new Error("Unexpected fixture interaction"); },
			accounts.slice(0, 1), saved, new Map([[STREAM, { name: STREAM }]]),
			{ sessionDeadMidRun: false, sessionRepairAttempted: false }, cursor,
		);
		saved = { [STREAM]: { ...position, fingerprints: cursor.toState() } };
		return (position as unknown as Saved)[fixtures[0]!]!;
	};
	assert.equal((await sync([3, 4])).last_date, day(4));
	assert.equal((await sync([20])).last_date, day(4), "a short file");
	// Days are missing: the sync says so, and keeps the place it just saved.
	const counts = () => sent.flatMap((m) =>
		m.type === "DETAIL_COVERAGE" && m.state_stream === STREAM ? [[m.considered, m.covered]] : []);
	const notices = () => sent.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.reason] : []));
	assert.deepEqual(counts(), [[1, 0]]);
	assert.deepEqual(notices(), []);
	const before = saved;
	host = {};
	saved = {};
	await sync([3, 4]);
	await sync([20]);
	// The phone keeps a saved place only beside a notice of this kind.
	assert.deepEqual(notices(), ["transactions_late_start_deferred"]);
	saved = before;
	// The next file is whole: the place moves on and nothing is remembered.
	const whole = await sync([3, 4, 9, 20]);
	assert.equal(whole.last_date, day(20));
	assert.ok(!("late_start" in whole));
	// The bank really lists nothing that old now: the same answer twice is accepted.
	assert.equal((await sync([25])).last_date, day(20));
	const accepted = await sync([25]);
	assert.equal(accepted.last_date, day(25));
	assert.ok(!("late_start" in accepted));
});

/** Syncs of one account: the days its export file holds, or `null` for USAA's "no transactions". */
function fileSyncs() {
	type Saved = { last_date: string; late_start?: string };
	let saved: Record<string, unknown> = {};
	const starts: string[] = [];
	return { starts, sync: async (days: number[] | null) => {
		const sent: EmittedMessage[] = [];
		const fake = exportPage(() => days === null ? null :
			["Date,Description,Original Description,Category,Amount,Status,Balance",
				...days.map((i) => `${day(i)},Invented ${i},Invented ${i},Fixture,-1.00,Posted,10.00`)].join("\n") + "\n",
			"There are no transactions for the selected date range.");
		const cursor = openTransactionFingerprintCursor(saved, {});
		const position = await runTransactionsStream(
			{ emit: async (message: EmittedMessage) => { sent.push(message); }, emitRecord: async () => {},
				host: { collectionMode: "incremental" } } as unknown as EmitDeps,
			{} as BrowserContext, fake.page,
			async () => { throw new Error("Unexpected fixture interaction"); },
			accounts.slice(0, 1), saved, new Map([[STREAM, { name: STREAM }]]),
			{ sessionDeadMidRun: false, sessionRepairAttempted: false }, cursor,
		);
		saved = { [STREAM]: { ...position, fingerprints: cursor.toState() } };
		starts.push(...fake.starts);
		return {
			position: (position as unknown as Record<string, Saved>)[fixtures[0]!]!,
			told: sent.some((m) => m.type === "DETAIL_COVERAGE" && m.state_stream === STREAM && m.covered === 0),
			skips: sent.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.reason] : [])),
		};
	} };
}

test("a USAA window that moves forward is accepted on the second late file", async () => {
	const { sync } = fileSyncs();
	await sync([3, 4]);
	assert.equal((await sync([20, 30])).position.last_date, day(4));
	assert.equal((await sync([15, 30])).position.last_date, day(4), "earlier than the first: held");
	const moved = await sync([17, 30]);
	assert.equal(moved.position.last_date, day(30));
	assert.ok(!moved.told);
	assert.ok(!("late_start" in moved.position));
});

for (const [kind, empty] of [["headers-only file", []], ["refusal to export", null]] as const)
	test(`USAA: a ${kind} where the saved day has a row is held once, then accepted`, async () => {
		const { sync } = fileSyncs();
		await sync([3, 4]);
		const first = await sync(empty === null ? null : [...empty]);
		assert.equal(first.position.last_date, day(4));
		assert.ok(first.told, "missing days are said");
		assert.deepEqual(first.skips, [], "in the form that keeps the place");
		for (let i = 0; i < 2; i += 1) {
			const later = await sync(empty === null ? null : [...empty]);
			assert.ok(!later.told, "no notice at each sync");
			assert.deepEqual(later.skips, []);
			assert.equal(later.position.last_date, day(4));
		}
		assert.ok(!("late_start" in (await sync([3, 4, 9])).position));
	});

test("a quiet USAA account is asked for its saved day and gets no notice", async () => {
	const { sync, starts } = fileSyncs();
	await sync([3, 4]);
	for (let i = 0; i < 2; i += 1) {
		starts.length = 0;
		const read = await sync([3, 4]);
		const [month, date, year] = starts[0]!.split("/");
		const asked = starts[0]!.includes("/") ? `${year}-${month}-${date}` : starts[0]!;
		assert.ok(asked < day(4), `the range holds the saved day: ${asked}`);
		assert.ok(!read.told);
		assert.ok(!("late_start" in read.position));
	}
});
