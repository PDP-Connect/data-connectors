// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Run via index.test.ts (the existing, entirely synthetic web-app fixture).
 * The fixture is passed in rather than importing the other tests. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectXBrowser, type XCollectContext, type XCollectOptions } from "./index.ts";
import { validateRecord } from "./schemas.ts";

type Stream = "likes" | "posts";
interface Row { id: string; createdAt: string; value: number }
interface Step { relike?: boolean; mutate?: number; since?: string; until?: string; fault?: "page" | "row" | "stop"; cap?: number }
type Factory = (stream: Stream, rows: readonly Row[], step: Step) => {
	page: XCollectContext["page"]; faulted: () => boolean;
};
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const time = (day: number) => new Date(Date.UTC(2026, 9, day + 1, 12)).toISOString();
const row = (id: number, day: number, value = id): Row => ({ id: "199000000000000" + String(id).padStart(4, "0"), createdAt: time(day), value });
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
const fast: XCollectOptions = { actionDelayMs: [0, 0], ownerHandleRetryMs: 0 };

function stepsFor(seed: number, stream: Stream): Step[] {
	const rng = random(seed);
	const bounds = (): Pick<Step, "since" | "until"> => {
		if (stream !== "posts") return {}; // likes have no action-time field
		const type = rng(4);
		return {
			...(type & 1 ? { since: time(rng(6)) } : {}),
			...(type & 2 ? { until: time(8 + rng(10)) } : {}),
		};
	};
	const steps: Step[] = [
		{ ...bounds(), cap: 5 + 5 * rng(2) },
		{ ...bounds(), mutate: 1, relike: stream === "likes", fault: rng(2) ? "page" : "row" },
		{ mutate: 2, fault: "stop" },
	];
	if (rng(2)) steps.push(bounds());
	return [...steps, {}, {}];
}

async function journey(make: Factory, host: Host, stream: Stream, steps: readonly Step[]) {
	let source = Array.from({ length: 15 }, (_, i) => row(1014 - i, 14 - i));
	const stored = new Map<string, RecordData>();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const trace: unknown[] = [];
	let observedFault = false, observedStop = false;
	for (const step of steps) {
		if (step.mutate === 1) {
			// A new head and a late row (for likes an older post, newly liked).
			source = [row(1020, 20), row(1016, stream === "likes" ? -3 : 16), ...source];
			source.find((r) => r.id === row(1014, 14).id)!.value += 100;
		}
		if (step.mutate === 2) source = [...Array.from({ length: 5 }, (_, i) => row(1030 - i, 30 - i)), ...source];
		if (step.relike && stream === "likes") {
			// An old post returns to the action-ordered head, above the newly liked ones.
			const i = source.findIndex(r => r.id === row(1012, 12).id);
			if (i >= 0) source = [source[i]!, ...source.filter((_, j) => i !== j)];
		}
		const { page, faulted } = make(stream, source, step);
		let emits = 0;
		const range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const run = await runOnce({
			host, manifest, streams: [{ name: stream, ...(Object.keys(range).length ? { time_range: range } : {}) }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("x_browser"),
			collect: ctx => collectXBrowser({
				...ctx, page,
				emitRecord: async (name, record) => {
					if (step.fault === "stop" && ++emits === 3) {
						observedStop = true;
						throw new Error("synthetic stop between records");
					}
					await ctx.emitRecord(name, record);
				},
			}, {
				...fast, viewPostCaps: { likes: step.cap ?? 40, originals: step.cap ?? 40, replies: 40 },
			}),
		}, kept);
		observedFault ||= faulted();
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(stream)) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === stream && decision.rows) {
				const id = String(message.key);
				assert.equal(id, message.data.id, "a record retains its source identity");
				if (message.op === "delete") stored.delete(id);
				else stored.set(id, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = structuredClone(message.cursor);
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP") {
				const id = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		trace.push({ step, end: run.done, error: run.error, position: kept.positions[stream], stored: stored.size });
	}
	// X shows no list of changes, so an edit of a post that was already copied is not expected.
	const edited = steps.some((step) => step.mutate === 1) ? row(1014, 14).id : null;
	const expected = source.map(r => r.id === edited ? [r.id] : [r.id, r.value, "fictional value " + r.value]).sort();
	const actual = [...stored].map(([id, r]) => id === edited ? [id] : [id, r.like_count, r.text]).sort();
	return { mismatch: JSON.stringify(actual) !== JSON.stringify(expected), actual, expected, trace, observedFault, observedStop };
}

/** Shortest failing subsequence of the pre-drain steps, retaining both clean drains. */
async function shortest(make: Factory, host: Host, stream: Stream, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, mask) =>
		[...prefix.filter((_, i) => mask & (1 << i)), ...steps.slice(-2)]).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const result = await journey(make, host, stream, candidate);
		if (result.mismatch) return { steps: candidate, ...result };
	}
	return { steps, ...await journey(make, host, stream, steps) };
}

export function registerRandomSyncs(make: Factory) {
	test("72 random series of syncs store every post and like once", { timeout: 60_000 }, async () => {
		for (let i = 0; i < 72; i++) {
			const seed = 0x582500 + i;
			const host = HOSTS[i % HOSTS.length]!;
			const stream: Stream = Math.floor(i / HOSTS.length) % 2 ? "likes" : "posts";
			const steps = stepsFor(seed, stream);
			const result = await journey(make, host, stream, steps);
			assert.ok(result.observedFault && result.observedStop, `synthetic fault not reached: ${seed} ${host.name} ${stream}`);
			if (result.mismatch)
				assert.fail(JSON.stringify({ seed, host: host.name, stream, shortest: await shortest(make, host, stream, steps) }));
		}
	});

	const bounded = { until: time(20), cap: 5 };
	const written: Record<string, Step[]> = {
		"an end date in a later sync does not hide a post that was not read yet": [{ cap: 5 }, { mutate: 1, until: time(18) }, {}],
		"the same end date in each sync comes to the end of the list, five posts at a time": Array.from({ length: 5 }, () => bounded),
		"a narrower range, then a wider one": [{ since: time(2), until: time(12) }, { since: time(5), until: time(9) }, { until: time(12) }, {}],
		"a start date moved one day back": [{ since: time(5) }, { since: time(4) }, { since: time(-5) }],
	};
	for (const [name, steps] of Object.entries(written))
		test(name, async () => {
			for (const host of HOSTS) {
				// The desktop app keeps no place after a stop at the limit, so it reads the first posts again.
				if (host.name === "desktop" && steps.every((step) => step.cap)) continue;
				const { actual, expected } = await journey(make, host, "posts", steps);
				assert.deepEqual(actual, expected, host.name);
			}
		});

	test("a post at the exclusive until stays owed, and a fractional instant admits it", async () => {
		const source = [row(1002, 2), row(1001, 1), row(1000, 0)];
		const host = HOSTS.find(h => h.name === "server")!;
		for (const fractional of [false, true]) {
			const kept: Parameters<typeof runOnce>[1] = { positions: {}, gaps: new Map() };
			const until = fractional ? time(1).replace(".000Z", ".0001Z") : time(1);
			const run = await runOnce({
				host, manifest, streams: [{ name: "posts", time_range: { until } }],
				validateRecord, timeRangeFieldFor: consentTimeFieldResolver("x_browser"),
				collect: ctx => collectXBrowser({ ...ctx, page: make("posts", source, {}).page }, fast),
			}, kept);
			const ids = run.messages.flatMap(m => m.type === "RECORD" && m.stream === "posts" ? [String(m.key)] : []);
			assert.deepEqual(ids, fractional ? [source[1]!.id, source[2]!.id] : [source[2]!.id]);
			assert.ok(host.decide(run).positions.includes("posts"), "an out-of-range boundary is not a withheld emission");
		}
	});
}
