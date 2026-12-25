// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { BrowserCollectContext, DetailGapStartEntry, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { consentTimeFieldResolver } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAllStreams, isICloudNotesTombstone } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const ROUTE = "https://www.icloud.com/notes";
const VALIDATE = "https://setup.icloud.com/setup/ws/1/validate";
const CK = "https://p00-ckdatabasews.icloud.com:443";
const DSID = "12345";
const DB = CK + "/database/1/com.apple.notes/production/private";
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const A = "folder-a";
const B = "folder-b";
type Row = { id: string; title: string; folder: string; timestamp: number };
type Step = { change?: number | undefined; fault?: "page" | "row" | "stop" | "position" | "unidentified" | undefined; permanent?: boolean | undefined };
function row(id: string, n: number): Row {
	return { id, title: "fixture-" + id, folder: n % 2 ? A : B, timestamp: 1767225600000 + n * 60000 };
}
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
}
function wire(r: Row) {
	return { recordName: r.id, recordType: "Note", fields: {
		TitleEncrypted: { value: b64(r.title) },
		SnippetEncrypted: { value: null }, Folder: { value: { recordName: r.folder } },
		IsPinned: { value: 0 }, CreationDate: { value: 1767225600000 },
		ModificationDate: { value: r.timestamp }, Attachments: { value: [] },
		TextDataEncrypted: { value: "" },
	} };
}
function fakePage(rows: Row[], step: Step): BrowserCollectContext["page"] {
	let faulted = false;
	const evaluate = async (_fn: unknown, arg: unknown) => {
		if (arg === "icloud-notes-location") return ROUTE;
		if (arg === undefined) return { href: ROUTE, readyState: "complete", blocked: false };
		if (arg === VALIDATE) return { status: 200, json: {
			dsInfo: { dsid: DSID, fullName: "Fixture User" }, webservices: { ckdatabasews: { url: CK } },
		} };
		const { evalUrl, evalBody } = arg as { evalUrl?: string; evalBody?: { continuationMarker?: string; records?: { recordName: string }[] } };
		if (evalUrl === DB + "/changes/zone?dsid=" + DSID) return { status: 200, json: { zones: [{
			zoneID: { zoneName: "Notes" }, records: [A, B].map((id) => ({ recordName: id, recordType: "Folder", fields: { TitleEncrypted: { value: b64(id) } } })),
			moreComing: false, syncToken: "end-of-fixture",
		}] } };
		if (evalUrl === DB + "/records/lookup?dsid=" + DSID) {
			// Every source ID remains present; no synthetic deletion is asserted.
			return { status: 200, json: { records: (evalBody?.records ?? []).map(({recordName}) => ({ recordName, fields: { Deleted: { value: 0 } } })) } };
		}
		assert.equal(evalUrl, DB + "/records/query?dsid=" + DSID, "unexpected fake route");
		const offset = Number(evalBody?.continuationMarker ?? 0);
		const sorted = [...rows].sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
		if (offset > 0 && !faulted && (step.fault === "page" || step.fault === "position")) {
			faulted = true;
			return { status: step.fault === "page" ? 503 : 400, json: {} };
		}
		const chunk = sorted.slice(offset, offset + 4);
		const records: unknown[] = chunk.map(wire);
		if (offset === 0 && records.length && (step.fault === "unidentified" || step.permanent)) {
			records[0] = { recordType: "Note", fields: {} };
		} else if (offset === 0 && records.length && step.fault === "row") {
			const bad = wire(chunk[0]!);
			bad.fields.TitleEncrypted.value = "/w==";
			records[0] = bad;
		}
		return { status: 200, json: { records,
			...(offset + 4 < sorted.length ? { continuationMarker: String(offset + 4) } : {}),
		} };
	};
	// evaluate never executes its callback, or performs a network request.
	return { evaluate, url: () => ROUTE, waitForLoadState: async () => {}, goto: async () => null } as unknown as BrowserCollectContext["page"];
}

async function journey(host: Host, steps: Step[]) {
	const rows = Array.from({ length: 10 }, (_, i) => row("note-" + i, i + 10));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		if (step.change !== undefined) {
			const n = step.change;
			rows.push(row("new-" + n, 30 + n), row("late-" + n, n));
			const changed = rows[n % 10]!;
			changed.folder = changed.folder === A ? B : A;
			changed.title += "-changed-" + n;
			// A changed note can move to the head; a late note keeps its old time.
			changed.timestamp += n * 60000;
		}
		let emitted = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: ["notes"], validateRecord,
			isTombstone: isICloudNotesTombstone, timeRangeFieldFor: consentTimeFieldResolver("icloud_notes"),
			collect: (ctx) => collectAllStreams({
				...ctx, page: fakePage(rows, step),
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emitted === 3) throw new Error("synthetic stop after two rows");
					await ctx.emitRecord(stream, data);
				},
			} as BrowserCollectContext),
		}, kept);
		const decision = host.decide(run);
		if (step.permanent) {
			assert.ok(run.messages.some((m) => m.type === "RECORD" && m.stream === "notes" && String(m.key) === "note-0"), "healthy tail reached despite unidentified head row");
			assert.equal(run.messages.some((m) => m.type === "STATE" && m.stream === "notes"), false, "never checkpoint incomplete inventory");
		}
		if (decision.rows && decision.replaced.includes("notes")) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === "notes" && decision.rows) {
				const key = String(message.key);
				if (message.op === "delete") stored.delete(key);
				else stored.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
	}
	assert.equal(stored.size, rows.length, "every source row once");
	for (const r of rows) {
		assert.equal(stored.get(r.id)?.title, r.title, "latest title " + r.id);
		assert.equal(stored.get(r.id)?.folder_id, r.folder, "latest folder " + r.id);
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const choices = ["page", "row", "stop", "position", "unidentified"] as const;
	const steps: Step[] = [{}];
	for (let i = 1; i <= 3; i++) steps.push({ change: i, fault: choices[rng(choices.length)] });
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(1, -2);
	for (const subset of Array.from({length: 1 << prefix.length}, (_, bits) => prefix.filter((_, i) => bits & (1 << i))).sort((a,b) => a.length-b.length)) {
		const trial = [{}, ...subset, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("malformed head does not starve a changed healthy tail or checkpoint incomplete inventory", async () => {
	for (const host of HOSTS) await journey(host, [{permanent: true}, {permanent: true, change: 0}, {}, {}]);
});
test("200 fixture-only seeded iCloud Notes host-model journeys", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x494300 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest ${JSON.stringify(await shortest(host, steps))}`); }
	}
});
