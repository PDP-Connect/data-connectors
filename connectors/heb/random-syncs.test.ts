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
import { hebConnector } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "orders";
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("heb");
const key = (id: number) => `HEB${1000000000 + id}`;
type Row = { id: number; day: number; status: string };
type Step = { mutation?: number; fault?: "page" | "row" | "stop" | undefined; refresh?: boolean };
const day = (i: number) => `Dec ${i + 1}, 2026`;

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}

// Local HTML with the same list proof format as list-end.test.ts.
// No details, browser, account, or actual network calls.
function fakePage(rows: Row[], step: Step) {
	const ordered = [...rows].sort((a, b) => b.day - a.day || b.id - a.id);
	const size = 3;
	const last = Math.ceil(ordered.length / size);
	const nums = Array.from({ length: last }, (_, i) => i + 1);
	let content = "";
	let url = "about:blank";
	let failed = false;
	return {
		content: async () => content,
		url: () => url,
		waitForSelector: async () => null,
		waitForTimeout: async () => {},
		goto: async (target: string) => {
			url = target;
			const page = Number(new URL(target).searchParams.get("page"));
			assert.ok(page >= 1, "only invented order-list pages are served");
			if (step.fault === "page" && page === 2 && !failed) {
				failed = true;
				content = "<html><body>Unavailable</body></html>";
				return { ok: () => false };
			}
			assert.ok(page <= last, "fixture has that page");
			const cards = ordered.slice((page - 1) * size, page * size).map(row =>
				`<div data-qe-id="orderDetailsCard"><a href="/my-account/order-history/${key(row.id)}">${step.fault === "row" && row.id === 2 ? "Date unavailable" : day(row.day)} $10.00, 1 items\nStatus: ${row.status}</a></div>`);
			const links = nums.map(n =>
				`<a aria-current="${n === page}" href="/my-account/your-orders?page=${n}">${n}</a>`).join("");
			const data = JSON.stringify({ props: { pageProps: {
				errorMessage: null, page, pages: nums.map(n => ({ to: `?page=${n}` })),
			} } });
			content = `<html><body><main>${cards.join("")}<nav aria-label="Pagination Navigation">${links}</nav><script id="__NEXT_DATA__" type="application/json">${data}</script></main></body></html>`;
			return { ok: () => true };
		},
	} as unknown as Parameters<typeof hebConnector.collect>[0]["page"];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source: Row[] = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, day: i + 12, status: "Processing" }));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			source.push({ id: 100 + id, day: 17 + id, status: "Processing" },
				{ id: 200 + id, day: 12 + id % 3, status: "Delivered" });
			source[(id * 3) % 4]!.status = "Delivered";
		}
		const page = fakePage(source, step);
		let emittedCount = 0;
		const streams = [{ name: STREAM }];
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			collect: ctx => hebConnector.collect({
				...ctx, page, scope: { streams },
				sendInteraction: async () => { throw new Error("Unexpected interaction in fixture"); },
				emitRecord: async (stream: string, data: Record<string, unknown>) => {
					if (step.fault === "stop" && ++emittedCount === 2)
						throw new Error("Synthetic interruption");
					await ctx.emitRecord(stream, data);
				},
			} as unknown as Parameters<typeof hebConnector.collect>[0]),
		}, kept, step.refresh);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const emitted = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === STREAM && decision.rows) {
				const id = String(message.key);
				assert.ok(!emitted.has(id), "no duplicate order in a sync");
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
		for (const id of previous) assert.ok(stored.has(id), "retain previously accepted orders");
		if (index >= steps.length - 2) {
			// Two clean, ordinary syncs have no synthetic faults or scope bounds.
			if (index === steps.length - 1) {
				assert.equal(run.done.status, "succeeded", run.error ?? "");
				assert.equal(stored.size, source.length, "all invented orders accounted for");
				for (const row of source) assert.equal(stored.get(key(row.id))?.status,
					row.status, `newest listed status for ${row.id}`);
			}
		}
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["page", "row", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) steps.push({
		mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
		refresh: Boolean(rng(2)),
	});
	if (rng(2)) steps.push({ mutation: 4, refresh: Boolean(rng(2)) });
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

test("201 seeded H-E-B list journeys retain orders and current listed status", { timeout: 60_000 }, async t => {
	// All declared H-E-B streams reject time ranges. Vary full refresh instead.
	assert.equal(timeRangeFieldFor(STREAM), null);
	t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
		queueMicrotask(() => fn(...args));
		return {} as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout);
	for (let i = 0; i < 201; i++) {
		const seed = 0x731000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
