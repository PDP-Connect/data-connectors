// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Page } from "playwright";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectOrders } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const originalTimer = globalThis.setTimeout;
const originalFetch = globalThis.fetch;
before(() => {
	globalThis.setTimeout = ((fn: () => void) => { fn(); return 0; }) as unknown as typeof setTimeout;
	globalThis.fetch = () => { throw new Error("unexpected network in fictional fixture"); };
});
after(() => {
	globalThis.setTimeout = originalTimer;
	globalThis.fetch = originalFetch;
});

type Model = { number: number; date: string; cancelled: boolean; quantity: number; product?: string };
type Step = { mutation?: boolean | undefined; fault?: "listing" | "detail" | "stop" | undefined; listStopAt?: number | undefined };
const id = (n: number) => "111-1111111-" + String(n).padStart(7, "0");
const product = "B012345678";
const row = (m: Model) => `<div class="a-fixed-left-grid"><div class="a-row"><a title="View order details" href="/your-orders/order-details?orderID=${id(m.number)}">View order details</a><span>Ordered on ${m.date}</span></div><a href="/dp/${m.product ?? product}">Fictional oats ${m.product ?? product}</a></div>`;
const detail = (m: Model) => `<html><body><div id="progress-tracker-refresh-data" data-orderid="${id(m.number)}"></div><div>Order placed ${m.date}</div>${m.cancelled ? '<div data-component="cancelled">This order has been cancelled.</div>' : `<div data-component="purchasedItemsRightGrid"><a href="/dp/${m.product ?? product}">Fictional oats ${m.product ?? product}</a><span>Qty: ${m.quantity}</span></div>`}</body></html>`;
function fictionalPage(models: Model[], step: Step, bad?: number): Page {
	let html = "", url = "";
	const ordered = [...models].sort((a,b) => b.number - a.number);
	// The late row is actually older than the existing orders: its position is
	// not determined by the ID sequence in the fixture.
	ordered.sort((a,b) => Date.parse(b.date) - Date.parse(a.date));
	return {
		content: async () => html,
		url: () => url,
		locator: () => ({ first: () => ({ waitFor: async () => {} }) }),
		goto: async (target: string) => {
			url = target;
			const { pathname, searchParams } = new URL(target);
			if (pathname.includes("order-details")) {
				const m = models.find(m => id(m.number) === searchParams.get("orderID"));
				assert.ok(m);
				html = (step.fault === "detail" && m.number === 1) || m.number === bad
					? "<html><body>Incomplete fictional page</body></html>" : detail(m);
				return null;
			}
			if (pathname.startsWith("/dp/")) {
				const pid = pathname.split("/").at(-1);
				assert.ok(pid === product || pid === "B012345679", "fictional product only");
				html = `<html><body><input type="hidden" id="ASIN" value="${pid}"><h1 id="title"><span id="productTitle">Fictional oats ${pid}</span></h1>${pid === product ? '<div id="nic-nutrition-facts">Nutrition Facts Calories 150 Total Fat 8g Total Carbohydrate 37g Protein 3g</div>' : ""}</body></html>`;
				return null;
			}
			if (pathname === "/search") {
				html = "<html><body>No matching products</body></html>";
				return null;
			}
			assert.ok(pathname.includes("your-orders/search"), "only fictional order list expected");
			const page = Number(searchParams.get("page"));
			if (page === (step.listStopAt ?? 2) && step.fault === "listing") return { ok: () => false, status: () => 503 };
			const start = (page - 1) * 2;
			const next = start + 2 < ordered.length;
			html = `<html><body><div class="hzsearch-content-container"><p class="hzsearch-results-summary">${models.length} orders matching "Whole Foods Market"</p>${ordered.slice(start, start+2).map(row).join("")}<ul class="a-pagination"><li class="a-selected">${page}</li>${next ? `<li class="a-last"><a href="?page=${page+1}">Next</a></li>` : '<li class="a-last a-disabled">Next</li>'}</ul></div></body></html>`;
			return null;
		},
	} as unknown as Page;
}

async function journey(host: Host, steps: Step[], variant: number, seed: number) {
	const initial = 2 + (seed % 3);
	const quantity = 2 + ((seed >>> 3) % 3);
	const models: Model[] = Array.from({ length: initial }, (_, i) => ({ number: i+1, date: `March ${i+3}, 2026`, cancelled: false, quantity: 1 }));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const rows = new Map<string, Map<string, RecordData>>([["orders", new Map()], ["order_items", new Map()]]);
	for (const step of steps) {
		if (step.mutation) {
			models[variant % 2]!.cancelled = true;
			models[(variant + 1) % 2]!.quantity = quantity;
			models.push({ number: initial+1, date: "April 1, 2026", cancelled: false, quantity: 1 },
				{ number: initial+2, date: "February 1, 2026", cancelled: false, quantity: 1 });
		}
		let emitted = 0;
		const run = await runOnce({
			host, manifest, streams: ["orders", "order_items"], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("wholefoods"),
			collect: ctx => collectOrders({ ...ctx, reportStreamFailure: ctx.reportStreamFailure!, page: fictionalPage(models, step),
				emitRecord: async (stream, record) => {
					if (step.fault === "stop" && ++emitted === 2) throw new Error("fictional stop");
					await ctx.emitRecord(stream, record);
				},
			}),
		}, kept);
		const decision = host.decide(run);
		for (const stream of decision.replaced) rows.get(stream)?.clear();
		const seen = new Set<string>();
		for (const m of run.messages) {
			if (m.type === "RECORD" && decision.rows) {
				const key = String(m.key);
				assert.ok(!seen.has(m.stream + ":" + key), "duplicate in run " + key);
				seen.add(m.stream + ":" + key);
				const store = rows.get(m.stream)!;
				if (m.op === "delete") store.delete(key); else store.set(key, m.data);
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	const orders = rows.get("orders")!;
	const items = rows.get("order_items")!;
	assert.equal(orders.size, models.length);
	for (const m of models) {
		const order = orders.get(id(m.number));
		assert.equal(order?.status, m.cancelled ? "Cancelled" : null, "order status " + m.number);
		assert.equal(order?.item_count, m.cancelled ? 0 : 1, "item count " + m.number);
		if (!m.cancelled) assert.equal(items.get(id(m.number) + "#" + product)?.quantity, m.quantity, "item quantity " + m.number);
	}
	// No guarantee of deletion of a previously delivered item for a cancelled order.
	assert.ok([...items.keys()].every(key => models.some(m => key === id(m.number) + "#" + product)));
}

function variant(seed: number) {
	const mixed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return { fault: (["listing", "detail", "stop"] as const)[(mixed >>> 8) % 3]!, changed: (mixed >>> 12) % 2 };
}
test("200 seeded Whole Foods order journeys converge to the newest source values", async () => {
	for (let i=0; i<200; i++) {
		const seed = 0x38a100+i;
		const host = HOSTS[i % HOSTS.length]!;
		const { fault, changed } = variant(seed);
		const steps: Step[] = [{}, { mutation: true, fault }, ...Array.from({ length: 1 + (seed % 4) }, () => ({}))];
		try { await journey(host, steps, changed, seed); } catch (error) {
			let shortest = steps;
			const candidates = Array.from({ length: 1 << (steps.length - 1) }, (_, bits) => [
				...steps.slice(0, -1).filter((_, index) => bits & (1 << index)), {},
			]).sort((a,b) => a.length - b.length);
			for (const candidate of candidates) {
				try { await journey(host,candidate,changed,seed); } catch { shortest = candidate; break; }
			}
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing series ${JSON.stringify(shortest)}`);
		}
	}
});

test("all Whole Foods consent time fields are null; date-scoped runs are unsupported", () => {
	const fieldFor = consentTimeFieldResolver("wholefoods");
	for (const stream of ["orders", "order_items", "nutrition", "profile"]) assert.equal(fieldFor(stream), null);
});
for (const host of HOSTS) {
	test(`${host.name}: unreadable order never claims completion; healthy siblings are still emitted`, async () => {
		const models: Model[] = [
			{ number: 1, date: "March 3, 2026", cancelled: false, quantity: 1 },
			{ number: 2, date: "March 4, 2026", cancelled: false, quantity: 1 },
			{ number: 3, date: "March 5, 2026", cancelled: false, quantity: 1 },
		];
		const kept = { positions: {}, gaps: new Map<string, DetailGapStartEntry>() };
		for (let i = 0; i < 2; i++) {
			const run = await runOnce({
				host, manifest, streams: ["orders", "order_items"], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("wholefoods"),
				collect: ctx => collectOrders({ ...ctx, reportStreamFailure: ctx.reportStreamFailure!, page: fictionalPage(models, {}, 2) }),
			}, kept);
			const decision = host.decide(run);
			assert.equal(run.done.status, "failed");
			assert.deepEqual(decision.complete, []);
			assert.deepEqual(decision.positions, []);
			const emitted = run.messages.flatMap(m => m.type === "RECORD" && m.stream === "orders" ? [m.key] : []);
			assert.deepEqual(emitted.sort(), [id(1), id(3)]);
			assert.equal(decision.rows, host.name !== "desktop", "host's failed-run retention rule");
		}
	});
	test(`${host.name}: a product without nutrition does not strand a healthy product`, async () => {
		const models: Model[] = [
			{ number: 1, date: "March 3, 2026", cancelled: false, quantity: 1 },
			{ number: 2, date: "March 4, 2026", cancelled: false, quantity: 1, product: "B012345679" },
		];
		const run = await runOnce({
			host, manifest, streams: ["orders", "order_items", "nutrition"], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("wholefoods"),
			collect: ctx => collectOrders({ ...ctx, reportStreamFailure: ctx.reportStreamFailure!, page: fictionalPage(models, {}) }),
		}, { positions: {}, gaps: new Map<string, DetailGapStartEntry>() });
		const nutrition = run.messages.flatMap(m => m.type === "RECORD" && m.stream === "nutrition" ? [m.key] : []);
		assert.deepEqual(nutrition, [product]);
		assert.ok(host.decide(run).positions.includes("nutrition"), "the position is saved");
		assert.equal(host.decide(run).rows, true);
	});
}

for (const host of HOSTS) {
	test(`${host.name}: a long partial listing is replayed from the head when a new order arrives`, async () => {
		const models: Model[] = Array.from({ length: 24 }, (_, i) => ({
			number: i+1, date: `March ${i+1}, 2026`, cancelled: false, quantity: 1,
		}));
		const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
		const stored = new Set<string>();
		for (let step = 0; step < 3; step++) {
			if (step === 1) models.push({ number: 25, date: "April 1, 2026", cancelled: false, quantity: 1 });
			const run = await runOnce({
				host, manifest, streams: ["orders"], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("wholefoods"),
				collect: ctx => collectOrders({ ...ctx, reportStreamFailure: ctx.reportStreamFailure!, page: fictionalPage(models, step === 0 ? { fault: "listing", listStopAt: 7 } : {}) }),
			}, kept);
			const decision = host.decide(run);
			assert.equal(run.done.status, step === 0 ? "failed" : "succeeded");
			if (decision.replaced.includes("orders")) stored.clear();
			for (const m of run.messages) {
				if (m.type === "RECORD" && decision.rows) stored.add(String(m.key));
				if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			}
			if (step === 0) assert.equal(decision.positions.includes("orders"), false);
		}
		assert.deepEqual([...stored].sort(), models.map(m => id(m.number)).sort());
	});
}
