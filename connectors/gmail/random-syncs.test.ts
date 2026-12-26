// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { FetchMessageObject, ListResponse } from "imapflow";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type EmittedMessage,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { runAllMailPasses } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAM = "messages";
const ALL_MAIL = { path: "Synthetic mailbox" } as ListResponse;
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("gmail");
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1, 12)).toISOString();
type Step = { mutation?: number | undefined; fault?: "fetch" | "body" | "stop" | undefined; since?: string | undefined; until?: string | undefined; resetEpoch?: boolean | undefined };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
function message(uid: number, id: number, date: number): FetchMessageObject {
	return {
		seq: uid, uid, emailId: id.toString(16), threadId: "99",
		flags: new Set(["\\Seen"]), labels: new Set(["synthetic"]),
		internalDate: new Date(day(date)), size: 20, headers: Buffer.from(""),
		envelope: { subject: "Synthetic message", from: [{ address: "fixture@example.invalid" }] },
		bodyStructure: { type: "text/plain", part: "1", encoding: "7bit" },
	};
}
function imapDay(value: unknown) {
	if (value instanceof Date) return Math.floor(value.getTime() / 86_400_000);
	const [d, mon, y] = String(value).split("-");
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(String(mon));
	return Math.floor(Date.UTC(Number(y), month, Number(d)) / 86_400_000);
}

// A range-respecting in-memory mailbox as in progress-regression.test.ts.
// No socket, client construction, login, real account or actual mail.
function mailbox(rows: FetchMessageObject[], epoch: bigint, step: Step) {
	const box = {
		path: ALL_MAIL.path, delimiter: "/", exists: rows.length,
		flags: new Set<string>(), uidNext: Math.max(...rows.map(row => row.uid)) + 1,
		uidValidity: epoch,
	};
	let failed = false;
	const inRange = (range: string, uid: number) => range.split(",").some(part => {
		const [a, b] = part.split(":");
		return b === undefined ? Number(a) === uid :
			uid >= Number(a) && uid <= (b === "*" ? box.uidNext - 1 : Number(b));
	});
	return {
		mailbox: box, usable: true, close() {},
		async search(query: { threadId?: string; or?: { threadId: string }[]; since?: unknown; before?: unknown }) {
			return rows.filter(row =>
				(query.threadId === undefined || row.threadId === query.threadId) &&
				(query.or === undefined || query.or.some(clause => clause.threadId === row.threadId)) &&
				(query.since === undefined || imapDay(row.internalDate) >= imapDay(query.since)) &&
				(query.before === undefined || imapDay(row.internalDate) < imapDay(query.before)),
			).map(row => row.uid);
		},
		async fetchOne(uid: string | number) {
			if (step.fault === "body" && !failed) {
				failed = true;
				throw new Error("Synthetic transient body failure");
			}
			const row = rows.find(row => row.uid === Number(uid));
			return row ? { ...row, bodyParts: new Map([["1", Buffer.from("invented example")]]) } : false;
		},
		async *fetch(range: string) {
			for (const row of [...rows].sort((a, b) => a.uid - b.uid)) {
				if (!inRange(range, row.uid)) continue;
				if (step.fault === "fetch" && !failed) {
					failed = true;
					continue;
				}
				yield row;
			}
		},
	} as unknown as Parameters<typeof runAllMailPasses>[0];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = Array.from({ length: 8 }, (_, i) => message(i + 1, i + 1, i + 5));
	let epoch = 123n;
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			const uid = Math.max(...source.map(row => row.uid)) + 1;
			source.push(message(uid, 100 + id, 20 + id), message(uid + 1, 200 + id, id % 4));
			source[id % 8]!.labels = new Set(["synthetic", "edited"]);
		}
		if (step.resetEpoch) {
			epoch += 1n;
			// Stable message IDs despite changed fixture mailbox numbering.
			source.forEach((row, i) => { row.uid = source.length - i; row.seq = row.uid; });
		}
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [{ name: STREAM, ...(step.since || step.until ? { time_range } : {}) }];
		const client = mailbox(source, epoch, step);
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			collect: async ctx => {
				// The collector writes protocol to stdout; capture its own
				// synthetic test messages and pass them to the host model.
				const protocol: EmittedMessage[] = [];
				const original = process.stdout.write;
				process.stdout.write = ((data: string) => {
					try { protocol.push(JSON.parse(data) as EmittedMessage); } catch { /* nonprotocol */ }
					return true;
				}) as typeof process.stdout.write;
				try {
					await runAllMailPasses(client, ALL_MAIL, ctx.state, {
						emittedAt: day(40),
						requested: ctx.requested as Parameters<typeof runAllMailPasses>[3]["requested"],
						async emitRecord(stream, data) {
							if (step.fault === "stop" && ++emits === 3)
								throw new Error("Synthetic interruption");
							if (!validateRecord(stream, data).ok) return false;
							const selected = ctx.isRecordSelected?.(stream, data) ?? true;
							await ctx.emitRecord(stream, data);
							return selected;
						},
					});
				} finally {
					process.stdout.write = original;
					for (const event of protocol) await ctx.emit(event);
				}
			},
		}, kept);
		const decision = host.decide(run);
		const previous = new Set(stored.keys());
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		for (const event of run.messages) {
			if (event.type === "RECORD" && event.stream === STREAM && decision.rows) {
				assert.notEqual(event.op, "delete");
				stored.set(String(event.key), event.data);
			}
			if (event.type === "STATE" && decision.positions.includes(event.stream))
				kept.positions[event.stream] = event.cursor;
			if (event.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(event.gap_id);
			if (event.type === "DETAIL_GAP" && (event as { retryable?: boolean }).retryable !== false) {
				const id = JSON.stringify([event.stream, event.record_key]);
				kept.gaps.set(id, { ...event, gap_id: id } as DetailGapStartEntry);
			}
		}
		for (const id of previous) assert.ok(stored.has(id), "previous accepted message retained");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			assert.equal(stored.size, source.length, "all stable message IDs accounted for");
			for (const row of source) assert.deepEqual([...((stored.get(row.emailId!)?.labels as string[]) ?? [])].sort(),
				[...(row.labels ?? [])].sort(), `latest selected labels for ${row.emailId}`);
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["fetch", "body", "stop"];
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) {
		const kind = rng(4);
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: day(3 + rng(5)) } : {}),
			...(kind & 2 ? { until: day(13 + rng(5)) } : {}),
		});
	}
	if (rng(2)) steps.push({ mutation: 4 });
	// Explicit epoch renewal is the known mechanism forcing a full metadata
	// reread of these fictional rows. It does not qualify old MODSEQ edits.
	return [...steps, { resetEpoch: true }, {}];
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
test("201 seeded synthetic Gmail message journeys through host storage policies", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 201; i++) {
		const seed = 0x733000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
