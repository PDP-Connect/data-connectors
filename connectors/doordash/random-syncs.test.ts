// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Page } from "playwright";
import {
	type BrowserCollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAllStreams, isDoorDashTombstone } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { DoorDashOrderNode } from "./types.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const date = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
const order = (id: number, offset: number): DoorDashOrderNode => ({
	orderUuid: `fixture-order-${id}`,
	createdAt: date(offset),
	store: { name: "Fixture store" },
	deliveryStatus: "in_progress",
	totalCharged: { unitAmount: 1000 + id, currency: "USD" },
	orderItems: [
		{ name: "Fixture item", quantity: 1, price: { unitAmount: 500 } },
		{ name: "Fixture side", quantity: 1, price: { unitAmount: 200 } },
	],
});
const envelope = (orders: DoorDashOrderNode[]) => ({ data: { consumer: { ordersWithDetails: { orders } } } });
type Fault = "page" | "row" | "stop" | "stall" | "persistent";
type Step = { mutate?: number | undefined; since?: string | undefined; until?: string | undefined; fault?: Fault | undefined; full?: boolean | undefined };
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 16) % n;
	};
}

/** In-memory Page-shaped fixture. No browser, HTTP, credentials or actual account. */
function fixturePage(rows: DoorDashOrderNode[], fault: Fault | undefined, missingId?: string): Page {
	const ordered = [...rows].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
	const source = ordered.map((row) =>
		(fault === "row" || fault === "persistent") && row.orderUuid === missingId
			? { ...row, orderItems: null }
			: row);
	const pages: (DoorDashOrderNode[] | "unreadable")[] = [];
	for (let i = 0; i < source.length; i += 4) pages.push(source.slice(i, i + 4));
	if (fault === "page") pages.splice(2, 0, "unreadable");
	if (fault === "stall") pages.splice(2, 0, ...Array(20).fill(pages[1]));
	pages.push([]);
	let cursor = 0;
	const listeners = new Set<(message: unknown) => void>();
	return {
		goto: async () => null,
		evaluate: async () => undefined,
		on: (event: string, listener: (message: unknown) => void) => { if (event === "response") listeners.add(listener); },
		off: (_event: string, listener: (message: unknown) => void) => { listeners.delete(listener); },
		waitForResponse: async () => {
			const body = pages[cursor++] ?? [];
			const response = {
				url: () => "https://fixture.invalid/getConsumerOrdersWithDetails",
				ok: () => body !== "unreadable",
				json: async () => body === "unreadable" ? null : envelope(body),
			};
			for (const listener of listeners) listener(response);
			return response;
		},
	} as unknown as Page;
}

async function journey(host: Host, steps: readonly Step[], permanent = false): Promise<void> {
	const rows = Array.from({ length: 14 }, (_, i) => order(i + 1, i + 7));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>([
		["orders", new Map()], ["order_items", new Map()],
	]);
	for (const step of steps) {
		if (step.mutate !== undefined) {
			const n = step.mutate;
			rows.push(order(100 + n, 1 + n), order(200 + n, 24 + n));
			const edited = rows[n % 10]!;
			edited.deliveryStatus = "delivered";
			edited.totalCharged = { unitAmount: 2000 + n * 17, currency: "USD" };
			edited.orderItems = [{ name: "Fixture item", quantity: n + 1, price: { unitAmount: 500 } }];
		}
		// The edited order above also lost an item before it was delivered.
		// Permanent omission is an old, previously readable order's item list;
		// the order and healthy siblings are still returned.
		const missed = step.fault === "persistent" ? rows[0]?.orderUuid : rows.at(-2)?.orderUuid;
		const page = fixturePage(rows, step.fault, missed ?? undefined);
		let emits = 0;
		const scope = step.since || step.until ? {
			time_range: { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) },
		} : {};
		const run = await runOnce({
			host, manifest: MANIFEST,
			streams: [{ name: "orders", ...scope }, "order_items"],
			validateRecord, isTombstone: isDoorDashTombstone, timeRangeFieldFor: consentTimeFieldResolver("doordash"),
			collect: (ctx) => collectAllStreams({
				...ctx, page, context: {} as BrowserCollectContext["context"],
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 3) throw new Error("synthetic stop");
					await ctx.emitRecord(stream, data);
				},
			}, async () => undefined),
		}, kept, step.full ?? false);
		if (step.fault === "stop") assert.equal(emits, 3, "stop really interrupted emission");
		if (step.fault === "page" || step.fault === "stall") {
			for (const stream of ["orders", "order_items"])
				assert.ok(run.messages.some((m) => m.type === "SKIP_RESULT" && m.stream === stream &&
					m.reason === "doordash_orders_response_unreadable"), `${step.fault}: incomplete ${stream} history signaled`);
		}
		if (step.fault === "row" || step.fault === "persistent") {
			assert.ok(run.messages.some((m) =>
				(m.type === "DETAIL_GAP" && m.stream === "order_items" && m.record_key === "unread-orders") ||
				(m.type === "SKIP_RESULT" && m.stream === "order_items" && m.reason === "doordash_order_unreadable")));
		}
		assert.ok(run.messages.every((m) => m.type !== "STATE" || m.stream === "order_items"), "only the open orders are remembered");
		const decision = host.decide(run);
		for (const stream of decision.replaced) if (decision.rows) stored.get(stream)?.clear();
		for (const m of run.messages) {
			if (m.type === "RECORD" && decision.rows) {
				const key = String(m.key);
				assert.equal(m.data.id, key);
				if (m.op === "delete") stored.get(m.stream)?.delete(key);
				else stored.get(m.stream)?.set(key, m.data);
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
			}
		}
		if (step.fault === "persistent") assert.equal(decision.complete.includes("order_items"), false, "permanently unread item list must not certify complete item inventory");
	}
	if (!permanent) assert.equal(kept.gaps.size, 0, "transient omissions recover on clean whole walks");
	if (permanent && host.storedGapReasons.has("temporary_unavailable"))
		assert.equal(kept.gaps.size, 1, "one durable unresolved gap, not one per walk");
	const orders = stored.get("orders")!, items = stored.get("order_items")!;
	assert.equal(orders.size, rows.length, "every source order stored exactly once");
	const source = rows.flatMap((row) => (row.orderItems ?? []).map((_, i) => `${row.orderUuid}-item-${i}`));
	for (const id of source) assert.ok(items.has(id), `item stored: ${id}`);
	// The phone takes no deletions.
	if (host.name === "server") assert.equal(items.size, source.length, "an item taken out of an order goes away");
	for (const row of rows) {
		const id = row.orderUuid!;
		assert.equal(orders.get(id)?.status, row.deliveryStatus, `latest status: ${id}`);
		assert.equal(orders.get(id)?.total_cents, row.totalCharged?.unitAmount, `latest total: ${id}`);
		assert.equal(orders.get(id)?.order_date, row.createdAt, `old/new order date: ${id}`);
		assert.equal(items.get(`${id}-item-0`)?.quantity, row.orderItems?.[0]?.quantity, `latest item quantity: ${id}`);
		if (permanent && id === rows[0]?.orderUuid) continue;
		assert.equal(orders.get(id)?.item_count, row.orderItems?.length, `latest item count: ${id}`);
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["page", "row", "stop"];
	return [{}, ...Array.from({ length: 3 }, (_, i) => {
		const fault = faults.splice(rng(faults.length), 1)[0]!;
		const scope = rng(4);
		return { mutate: i + 1, fault,
			...(scope & 1 ? { since: date(1 + rng(12)) } : {}),
			...(scope & 2 ? { until: date(14 + rng(12)) } : {}),
		};
	}), {}, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	for (const candidate of Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length)) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded DoorDash journeys retain newest order and item values across both hosts", { timeout: 60_000 }, async () => {
	for (let seed = 1; seed <= 200; seed++) {
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			throw new Error(`seed ${seed} ${host.name}; shortest ${JSON.stringify(await shortest(host, steps))}`, { cause: error });
		}
	}
});
test("a stall in history recovers on a clean later sync", async () => {
	for (const host of HOSTS) await journey(host, [{}, { mutate: 1, fault: "stall" }, {}, {}]);
});
test("unread item list beside new orders never replaces a previously read item on full refresh", async () => {
	for (const host of HOSTS) await journey(host, [{ full: true }, { mutate: 1, fault: "persistent", full: true }, { fault: "persistent", full: true }], true);
});
test("an item removed by the same short list twice comes back with the next full list", async () => {
	const host = HOSTS.find((candidate) => candidate.name === "server")!;
	const row = { ...order(1, 1), cancelledAt: null };
	const [first, second] = row.orderItems ?? [];
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const items = new Set<string>();
	const sizes: number[] = [];
	for (const [status, list] of [
		["in_progress", [first!, second!]],
		["delivered", [first!]],
		["delivered", [first!]],
		["delivered", [first!, second!]],
		["delivered", [first!, second!]],
	] as const) {
		const page = fixturePage([{ ...row, deliveryStatus: status, orderItems: [...list] }], undefined);
		const run = await runOnce({
			host, manifest: MANIFEST, streams: ["orders", "order_items"], validateRecord, isTombstone: isDoorDashTombstone,
			collect: (ctx) => collectAllStreams({ ...ctx, page, context: {} as BrowserCollectContext["context"] }, async () => undefined),
		}, kept, false);
		const decision = host.decide(run);
		for (const m of run.messages) {
			if (m.type === "RECORD" && m.stream === "order_items") items[m.op === "delete" ? "delete" : "add"](String(m.key));
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
		}
		sizes.push(items.size);
	}
	assert.deepEqual(sizes, [2, 2, 1, 2, 2]);
});
