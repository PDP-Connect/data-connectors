// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectShopify } from "./index.ts";
import { createOrderHistoryApiReader, type OrderHistoryApiReply } from "./order-history-api.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "orders";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("shopify");
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
type Row = { id: string; day: number; status: string; archived: boolean };
type Step = { mutation?: number | undefined; fault?: "page" | "stop" | "move" | "limit" | undefined; since?: string | undefined; until?: string | undefined };
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
function orderNode(row: Row) {
	return {
		__typename: "Order", id: row.id, createdAt: day(row.day),
		displayStatus: row.status,
		effectiveTotalPrice: { __typename: "MoneyV2", amount: "10.00", currencyCode: "USD" },
		totalPriceAfterOfferApplied: null, totalItemCount: 1,
		shop: { __typename: "Shop", name: "Example Shop" },
		lineItems: { __typename: "LineItemConnection", nodes: [
			{ __typename: "LineItem", productTitle: "Example Item" },
		] },
	};
}
function reply(rows: Row[], end: number, total: number): OrderHistoryApiReply {
	return {
		status: 200,
		body: { deliveriesOrdersList: {
			__typename: "DeliveriesOrdersListConnection",
			nodes: rows.map(orderNode),
			pageInfo: { __typename: "PageInfo", hasNextPage: end < total,
				endCursor: end < total ? String(end) : null },
		}, accounts: [] },
	};
}

// All responses are made-up data from an in-memory source. The product reader
// is injected with the fake callback, never a real account, fetch or browser.
function readerFor(source: Row[], step: Step) {
	let failed = false;
	let moved = false;
	return createOrderHistoryApiReader({
		...(step.fault === "limit" ? { maxPages: 2 } : {}),
		fetchPage: async ({ after, archived, pageSize }) => {
			const start = Number(after ?? 0);
			if (step.fault === "page" && start > 0 && !failed) {
				failed = true;
				return { status: 503, body: null };
			}
			if (step.fault === "move" && !archived && start > 0 && !moved) {
				const row = source.filter(r => !r.archived).sort((a, b) => b.day - a.day)[0]!;
				row.archived = true;
				row.status = "delivered";
				moved = true;
			}
			const rows = source.filter(r => r.archived === archived).sort(
				(a, b) => b.day - a.day || a.id.localeCompare(b.id));
			return reply(rows.slice(start, start + pageSize), start + pageSize, rows.length);
		},
	});
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Row[] = Array.from({ length: 32 }, (_, i) => ({
		id: `order-${i}`, day: i, archived: i < 12, status: "paid",
	}));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ id: `new-${id}`, day: 50 + id, archived: false, status: "paid" },
				{ id: `late-${id}`, day: id % 8, archived: true, status: "delivered" });
			source[id % 12]!.status = "delivered";
		}
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [{ name: STREAM, ...(step.since || step.until ? { time_range } : {}) }];
		const reader = readerFor(source, step);
		const wait = (ms: number) => { mock.timers.tick(ms); return Promise.resolve(); };
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			collect: ctx => collectShopify({
				...ctx, readCache: () => reader.read(), scroll: async () => {},
				wait, evidenceWait: wait,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 3)
						throw new Error("Synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			}),
		}, kept);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "no duplicate order emission within a sync");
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
		for (const id of previous) assert.ok(stored.has(id), "previously accepted orders preserved");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			assert.equal(stored.size, source.length, "all invented orders accounted for");
			for (const row of source) assert.equal(stored.get(row.id)?.status,
				row.status, `newest status for ${row.id}`);
		}
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "stop", "move", "limit"];
	const steps: Step[] = [];
	for (let i = 0; i < 4; i++) {
		const kind = rng(4);
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: day(4 + rng(10)) } : {}),
			...(kind & 2 ? { until: day(20 + rng(10)) } : {}),
		});
	}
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
test("201 seeded multi-sync Shop journeys preserve orders and newest status", { timeout: 60_000 }, async () => {
	mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
	try {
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
	} finally { mock.timers.reset(); }
});
