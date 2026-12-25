// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { assertPlaceMoves } from "../_conformance/host-model/moves-on.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectMessageInventory } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAM = "messages";
const OWNER = "100000000000000001";
const SERVERS = ["100000000000000002", "100000000000000003", "100000000000000004"];
const NAMES = new Map(SERVERS.map((id, i) => [id, `Synthetic server ${i + 1}`]));
const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const hour = (n: number) => new Date(BASE + n * 3600000).toISOString();
const idAt = (iso: string, seq: number) =>
	String(((BigInt(Date.parse(iso)) - 1_420_070_400_000n) << 22n) | BigInt(seq));

type Raw = {
	id: string;
	author: { id: string };
	channel_id: string;
	content: string;
	timestamp: string;
	edited_timestamp?: string;
	attachments?: unknown[];
	hit: true;
};
type Fault = "page" | "row" | "stop";
type Step = {
	change?: number;
	since?: string;
	until?: string;
	fault?: Fault;
	target?: string | undefined;
};

function message(server: number, time: number, serial: number): Raw {
	return {
		id: idAt(hour(time), server * 1000 + serial),
		author: { id: OWNER },
		channel_id: String(100000000000000010n + BigInt(server * 2 + serial % 2)),
		content: `Synthetic message ${server}/${serial}`,
		timestamp: hour(time),
		hit: true,
	};
}

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor(state / 0x100000000 * n);
	};
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["page", "row", "stop"];
	const steps: Step[] = [{}];
	for (let i = 0; i < 3; i++) {
		const mode = rng(4);
		const fault = faults.splice(rng(faults.length), 1)[0]!;
		steps.push({
			change: i + 1,
			fault,
			target: SERVERS[rng(SERVERS.length)]!,
			...(mode & 1 ? { since: hour(1 + rng(7)) } : {}),
			...(mode & 2 ? { until: hour(fault === "stop" ? 28 : 18 + rng(7)) } : {}),
		});
	}
	return [...steps, {}, {}];
}

function initial(large: boolean) {
	return new Map(SERVERS.map((id, server) => [
		id, [
			...Array.from({ length: 9 }, (_, i) => message(server, 8 + i, i)),
			...(large ? Array.from({ length: 18 }, (_, i) => message(server, 8 + (i + 1) / 100, 30 + i)) : []),
		],
	]));
}

/** Fictional response listing. This is the data-only interface to the
 * inventory phase; no browser, credentials, network, or account actions. */
function sourceReader(source: Map<string, Raw[]>, step: Step, exclusive: boolean) {
	let requests = 0;
	let failed = false;
	const visited = new Set<string>();
	const api: Parameters<typeof collectMessageInventory>[1]["api"] = {
		get: async (path) => {
			requests++;
			const query = new URL(path, "https://example.invalid");
			const id = query.pathname.split("/")[2]!;
			assert.ok(source.has(id));
			assert.equal(query.searchParams.get("author_id"), OWNER);
			visited.add(id);
			if (!failed && step.fault === "page" && id === step.target) {
				failed = true;
				return { kind: "stop", stop: "collection_interrupted", endpointLocal: true };
			}
			const upper = query.searchParams.get("max_id");
			const lower = query.searchParams.get("min_id");
			const offset = Number(query.searchParams.get("offset"));
			const rows = source.get(id)!.filter((row) =>
				(!upper || (exclusive ? BigInt(row.id) < BigInt(upper) : BigInt(row.id) <= BigInt(upper))) &&
				(!lower || BigInt(row.id) > BigInt(lower)),
			).sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
			const groups: unknown[][] = rows.slice(offset, offset + 25).map((row) => [row]);
			if (!failed && step.fault === "row" && id === step.target && groups.length >= 3) {
				failed = true;
				groups[1] = [{ hit: true, timestamp: "unreadable" }];
			}
			return { kind: "response", status: 200, waitMs: null, json: {
				total_results: rows.length, messages: groups,
			} };
		},
		requests: () => requests,
		waitBeforeNext: () => {},
	};
	return { api, failed: () => failed, visited };
}

function expected(source: Map<string, Raw[]>): Map<string, RecordData> {
	return new Map([...source].flatMap(([server, rows]) => rows.map((row) => [
		row.id, {
			id: row.id, server_id: server, server_name: NAMES.get(server)!,
			channel_id: row.channel_id, content: row.content, timestamp: row.timestamp,
			edited_timestamp: row.edited_timestamp ?? null,
			type: null, pinned: null, reply_to_message_id: null, attachments: [], embed_count: 0,
		},
	] as [string, RecordData])));
}

async function journey(host: Host, steps: readonly Step[], large: boolean) {
	const source = initial(large);
	const stored = new Map<string, RecordData>();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	for (const step of steps) {
		if (step.change !== undefined) {
			const n = step.change;
			for (const [i, id] of SERVERS.entries()) {
				const rows = source.get(id)!;
				rows.push(message(i, 20 + n, 100 + n), message(i, 20 + n, 300 + n), message(i, 2 + n / 10, 200 + n));
				const edited = rows.find((row) => row.id === idAt(hour(16), i * 1000 + 8))!;
				edited.content = `Edited ${i}/${n}`;
				edited.edited_timestamp = hour(24 + n);
			}
		}
		const reader = sourceReader(source, step, large);
		const range = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		const prior = (kept.positions[STREAM] as { servers?: Record<string, unknown> } | undefined)?.servers?.[step.target ?? ""];
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [{ name: STREAM, ...range }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("discord_browser"),
			collect: (ctx) => collectMessageInventory(ctx, {
				api: reader.api, ownerId: OWNER, serverIds: SERVERS, serverNames: NAMES,
				options: {
					maxMessages: step.fault === "stop" ? 1 : 1000,
					maxServers: step.fault === "stop" ? 1 : 25,
				},
			}),
		}, kept);
		if (step.fault === "page" || step.fault === "row") assert.ok(reader.failed(), "synthetic fault actually occurred");
		if (step.fault === "page") {
			assert.equal(reader.visited.size, SERVERS.length, "a local service failure does not stop healthy servers");
			const state = run.messages.find((m) => m.type === "STATE" && m.stream === STREAM);
			assert.ok(state && state.type === "STATE");
			const cursor = state.cursor as { servers?: Record<string, { resume?: unknown[] }> };
			const after = cursor.servers?.[step.target!];
			assert.ok(isDeepStrictEqual(after, prior) || (after?.resume?.length ?? 0) > 0,
				"failed server retains its prior position or an open one");
		}
		if (step.fault === "row") {
			const state = run.messages.find((m) => m.type === "STATE" && m.stream === STREAM);
			assert.ok(state && state.type === "STATE");
			const cursor = state.cursor as { servers?: Record<string, { repair?: unknown[] }> };
			assert.ok((cursor.servers?.[step.target!]?.repair?.length ?? 0) > 0,
				"bounded unreadable group remains repair debt");
		}
		if (step.fault === "stop") {
			assert.ok(reader.visited.size < SERVERS.length, "synthetic budget cut actually occurred");
			const state = run.messages.find((m) => m.type === "STATE" && m.stream === STREAM);
			assert.ok(state && state.type === "STATE");
			const cursor = state.cursor as { servers?: Record<string, { resume?: unknown[] }> };
			assert.ok(Object.values(cursor.servers ?? {}).some((s) => (s.resume?.length ?? 0) > 0),
				"one server was cut in the middle");
		}
		assert.equal(run.done.status, "succeeded", run.error ?? "");
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(STREAM)) stored.clear();
		const offered = new Set<string>();
		for (const msg of run.messages) {
			if (msg.type === "RECORD" && msg.stream === STREAM) {
				const key = String(msg.key);
				assert.ok(!offered.has(key), `duplicate offer within one sync: ${key}`);
				offered.add(key);
				if (msg.op === "delete") assert.fail("source absence is not deletion evidence");
				else if (decision.rows) stored.set(key, msg.data);
			}
			if (msg.type === "STATE" && decision.positions.includes(msg.stream))
				kept.positions[msg.stream] = msg.cursor;
			if (msg.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(msg.gap_id);
			if (msg.type === "DETAIL_GAP" && (msg as { retryable?: boolean }).retryable !== false) {
				const key = JSON.stringify([msg.stream, msg.record_key]);
				kept.gaps.set(key, { ...msg, gap_id: key } as DetailGapStartEntry);
			}
		}
		if (!step.fault && !step.since && !step.until && step === steps.at(-1)) {
			const truth = expected(source);
			assert.equal(stored.size, truth.size, "every key stored exactly once");
			for (const [id, row] of truth) assert.deepEqual(stored.get(id), row, `latest record ${id}`);
		}
	}
}

async function shortest(host: Host, steps: Step[], large: boolean): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const subsets = Array.from({ length: 1 << prefix.length }, (_, bits) => prefix.filter((_, i) => bits & (1 << i)))
		.sort((a, b) => a.length - b.length);
	for (const subset of subsets) {
		const trial = [...subset, {}, {}];
		try { await journey(host, trial, large); } catch { return trial; }
	}
	return steps;
}

test("200 seeded Discord message inventory journeys preserve every current key and recent edit", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x444200 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		const large = i % 4 === 0;
		try { await journey(host, steps, large); } catch (error) {
			const minimal = await shortest(host, steps, large);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});

test("a server-local failure leaves neighboring server inventory readable", async () => {
	for (const host of HOSTS) {
		await journey(host, [
			{},
			{ change: 1, fault: "page", target: SERVERS[0]! },
			{},
			{},
		], false);
	}
});

test("account-wide stops still stop the message walk immediately", async () => {
	for (const stop of ["sign_in_required", "verification_required", "rate_limited", "collection_interrupted"] as const) {
		let calls = 0;
		await collectMessageInventory({
			requested: new Map([[STREAM, { name: STREAM }]]),
			state: {},
			emit: async () => {},
			emitRecord: async () => assert.fail("a stopped source cannot emit a record"),
		}, {
			api: {
				get: async () => { calls++; return { kind: "stop", stop }; },
				requests: () => calls,
				waitBeforeNext: () => {},
			},
			options: {},
			ownerId: OWNER, serverIds: SERVERS, serverNames: NAMES,
		});
		assert.equal(calls, 1, `${stop} must not be treated as a local omission`);
	}
});

test("a refused message and dates that move do not cost the place", async () => {
	const source = initial(false);
	const rows = source.get(SERVERS[0]!)!;
	// One message lies before the start date.
	for (const id of SERVERS.slice(1)) source.get(id)!.shift();
	const older = rows[0]!;
	const refused = rows[5]!;
	refused.attachments = [{ id: idAt(hour(8), 1), filename: "x", content_type: "x".repeat(121), size: 1 }];
	const time_range = { since: hour(9), until: hour(20) };
	const newer = message(0, 21, 400);
	rows.push(newer);
	for (const host of HOSTS) await assertPlaceMoves({
		host, manifest: MANIFEST, validateRecord, timeRangeFieldFor: consentTimeFieldResolver("discord_browser"),
		stream: { name: STREAM, time_range }, refused: String(refused.id), older: older.id, newer: newer.id,
		wanted: () => [...source.values()].flat().filter((row) => row !== older && row !== newer && row !== refused).map((row) => String(row.id)),
		collect: (ctx) => collectMessageInventory(ctx, {
			api: sourceReader(source, {}, false).api, ownerId: OWNER, serverIds: SERVERS, serverNames: NAMES,
			options: { maxMessages: 1000, maxServers: 25 },
		}),
	});
});
