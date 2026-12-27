// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import {
	type EmitDeps, type OrdersStateShape, type RunFlags,
	walkOrderYears, planIncrementalYears, newOrdersCoverage, emitOrdersCoverage,
	processListOrder,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { ListPageDiagnostics, ListPageOrder } from "./types.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const RUN_AT = "2026-06-01T12:00:00.000Z";
const NO_WAIT = async () => undefined;
type Model = { id: string; year: number; day: number; cents: number; status: string };
type Step = { mutate?: number | undefined; fault?: "year" | "stop" | "row" | undefined; budget?: number | undefined };
const money = (cents: number) => "$" + (cents / 100).toFixed(2);
const id = (n: number) => "126-0000000-" + n.toString().padStart(7, "0");
function order(n: number, year: number, day: number): Model {
	return { id: id(n), year, day, cents: 1000 + n, status: "Shipped" };
}
function flags(pageBudget?: number): RunFlags {
	return { detailAttempts: 0, detailCaptured: false, failedDetailCaptured: false, repairAttempted: false,
		sessionRepairRequired: false, temporaryDetailFailures: 0, listPagesRead: 0,
		maxListPages: pageBudget ?? 100 };
}

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}

/** Fixture-only page: never uses a real browser/account or fetch. */
function fakePage(rows: Model[], step: Step): Page {
	let html = "";
	let failed = false;
	let failRead = false;
	let latestCount = 0;
	let laterPage = false;
	const card = (row: Model, unreadable: boolean) =>
		`<div class="order-card js-order-card"><ul>
		<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Order placed</span><span>${unreadable ? "unknown date" : "March " + row.day + ", " + row.year}</span></li>
		<li class="order-header__header-list-item"><span class="a-color-secondary a-text-caps">Total</span><span>${money(row.cents)}</span></li>
		<li><div class="yohtmlc-order-id"><span class="a-text-caps">Order #</span><span>${row.id}</span></div></li>
		</ul><div class="delivery-box"><span class="delivery-box__primary-text">${row.status}</span></div></div>`;
	return {
		goto: async (url: string) => {
			const params = new URL(url).searchParams;
			const year = Number(params.get("timeFilter")?.replace("year-", ""));
			const index = Number(params.get("startIndex"));
			assert.ok([2025, 2026].includes(year));
			assert.equal(index % 10, 0);
			failRead = step.fault === "year" && year === 2025 && !failed;
			if (failRead) failed = true;
			const page = rows.filter(row => row.year === year).sort((a, b) => b.day - a.day || a.id.localeCompare(b.id)).slice(index, index + 10);
			latestCount = page.length;
			laterPage = index > 0;
			html = `<html><body><div id="ordersContainer">${page.map((row, i) => card(row, step.fault === "row" && year === 2026 && index === 0 && i === 0)).join("")}</div></body></html>`;
			return null;
		},
		content: async () => {
			if (failRead) throw new Error("page_content_timeout after 10000ms");
			return html;
		},
		evaluate: async (): Promise<ListPageDiagnostics> => ({
			any_card: latestCount, any_order_header: latestCount, order_cards: latestCount,
			body_preview: "", captcha: "false", no_orders_text: String(latestCount === 0 && laterPage), sign_in_form: false,
			title: "Your Orders", url: "https://www.amazon.com/your-orders/orders",
		}),
		locator: () => ({ first: () => ({ waitFor: async () => null }) }),
	} as unknown as Page;
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = [order(1, 2026, 5), order(2, 2026, 4), order(3, 2025, 1)];
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		const n = step.mutate;
		if (n !== undefined) {
			source.push(order(100 + n, 2026, 10 + n), order(200 + n, 2025, 1));
			source[n % 3]!.status = "Delivered";
			source[n % 3]!.cents += 125;
		}
		const prior = (kept.positions.orders ?? {}) as OrdersStateShape;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: ["orders"], validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("amazon"),
			collect: async ctx => {
				let emitted = 0;
				const fingerprint = openFingerprintCursor(prior, { excludeFromFingerprint: ["fetched_at"] });
				const coverage = newOrdersCoverage();
				const deps: EmitDeps = {
					capture: null, emit: ctx.emit, emittedAt: RUN_AT, progress: ctx.progress, isRecordSelected: ctx.isRecordSelected,
					emitRecord: async (stream, data, options) => {
						if (step.fault === "stop" && ++emitted === 2) throw new Error("synthetic interruption");
						await ctx.emitRecord(stream, data, options);
					},
					skipDetail: true, wantsOrders: true, wantsItems: false, ordersFingerprintCursor: fingerprint, ordersCoverage: coverage,
				};
				const planned = planIncrementalYears([2026, 2025], prior.years ?? {}, 2026).planned;
				const result = await walkOrderYears(fakePage(source, step), deps, flags(step.budget), planned,
					{ years: prior.years ?? {}, ...(prior.resume ? { resume: prior.resume } : {}) },
					walked => ({ ...walked, fingerprints: fingerprint.toState() }), NO_WAIT);
				if (result.yearSweepFinished) await emitOrdersCoverage(deps, coverage);
			},
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes("orders")) stored.clear();
		const seen = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === "orders" && decision.rows) {
				const key = String(message.key);
				assert.ok(!seen.has(key), "duplicate order in one walk: " + key);
				seen.add(key);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
		}
	}
	assert.equal(stored.size, source.length);
	for (const row of source) {
		const got = stored.get(row.id);
		assert.equal(got?.order_total_cents, row.cents, row.id + " latest total");
		assert.equal(got?.delivery_status, row.status, row.id + " latest status");
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["year", "row", "stop"];
	return [ {}, ...Array.from({ length: 3 }, (_, i) => ({
		mutate: i + 1, fault: faults.splice(rng(faults.length), 1)[0]!,
		budget: 3 + rng(4),
	})), {}, {} ];
}
async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const candidate = [...subset, {}, {}];
		try { await journey(host, candidate); } catch { return candidate; }
	}
	return steps;
}

test("216 seeded Amazon current/previous-year series store the latest list totals and statuses", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const seed = 0x32be00 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing series ${JSON.stringify(minimal)}`);
		}
	}
});

/** Direct detail path, using only invented markup; no auth or navigation side effect. */
function detailPage(html: string): Page {
	return {
		goto: async () => null, waitForSelector: async () => null,
		content: async () => html,
		url: () => "https://www.amazon.com/gp/your-account/order-details?orderID=fixture",
	} as unknown as Page;
}
const detail = (cents: number) => `<!doctype html><html><body><div id="orderDetails">
<div data-component="chargeSummary">Grand Total: ${money(cents)}</div>
<div data-component="purchasedItemsRightGrid">
<div data-component="itemTitle"><a href="/dp/B01ABCDEFG">Fictional widget</a></div>
<div data-component="unitPrice">${money(cents)} ${money(cents)}</div></div></div></body></html>`;
for (const host of HOSTS) {
	test(`unreadable order detail does not erase a known order or stop a healthy sibling on ${host.name}`, async () => {
		const stored = new Map<string, RecordData>();
		const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
		const a = id(400), b = id(401);
		let baseline = new Map<string, string>();
		for (let turn = 0; turn < 5; turn++) {
			const row = (key: string, cents: number): ListPageOrder => ({
				orderId: key, orderDateRaw: "March 1, 2026", orderTotal: money(cents),
				deliveryStatus: turn === 0 ? "Shipped" : "Delivered",
				items: [{ asin: "B01ABCDEFG", name: "Fictional widget", url: null }],
			});
			const next = new Map(baseline);
			const run = await runOnce({
				host, manifest: MANIFEST, streams: ["orders"], validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("amazon"),
				collect: async ctx => {
					const deps: EmitDeps = { capture: null, emit: ctx.emit, emitRecord: ctx.emitRecord, progress: ctx.progress,
						isRecordSelected: ctx.isRecordSelected, emittedAt: RUN_AT, skipDetail: false,
						wantsOrders: true, wantsItems: false, enrichedOrders: next };
					const f = flags();
					await processListOrder(detailPage(turn === 0 || turn === 4 ? detail(turn === 0 ? 1000 : 1250) : "<html><body>not a detail page</body></html>"), deps, f, row(a, turn === 0 ? 1000 : 1250));
					if (turn > 0) await processListOrder(detailPage(detail(2000)), deps, f, row(b, 2000));
				},
			}, kept);
			const decision = host.decide(run);
			if (decision.rows) {
				for (const m of run.messages) if (m.type === "RECORD" && m.stream === "orders" && m.op !== "delete") stored.set(String(m.key), m.data);
				// A connector-local evidence map is safe here only when the
				// synthetic host accepted the emitted rows; not full cursor proof.
				baseline = next;
			}
			assert.equal(stored.get(a)?.order_total_cents, turn === 4 ? 1250 : 1000);
			if (turn > 0) assert.equal(stored.get(b)?.order_total_cents, 2000);
		}
	});
}
