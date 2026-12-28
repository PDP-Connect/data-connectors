// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type EmittedMessage,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectNotion, type NotionIO } from "./collect.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const day = (i: number) => new Date(Date.UTC(2026, 0, i + 1)).toISOString();
const id = (i: number) => "11111111-2222-4333-8444-" + i.toString(16).padStart(12, "0");
type Stream = "pages" | "databases";
type Model = { id: number; day: number; edit: number; value: string };
type Step = { mutation?: number; since?: string; until?: string; fault?: "listing" | "detail" | "stop"; moving?: boolean };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}

function metadata(row: Model, object: string) {
	return {
		id: id(object === "data_source" ? row.id + 1000 : row.id),
		object,
		in_trash: false,
		created_time: day(row.day),
		last_edited_time: day(row.edit),
		parent: object === "data_source"
			? { type: "database_id", database_id: id(row.id) }
			: { type: "workspace", workspace: true },
		title: [{ plain_text: row.value }],
		...(object === "data_source" ? { properties: { [row.value]: { type: "number" } } } : {}),
	};
}

/** Fake, bounded source: no network, real token, timers, files or account. */
function fakeIO(source: Model[], stream: Stream, step: Step): NotionIO {
	let missed = false;
	const object = stream === "pages" ? "page" : "data_source";
	const rows = [...source].sort((a, b) => b.edit - a.edit || b.id - a.id);
	return {
		read: async (path, _token, init) => {
			if (path === "/search") {
				if (init.body?.filter?.in_trash) return { results: [], has_more: false, next_cursor: null };
				assert.equal(init.body?.filter?.value, object);
				if (init.body?.start_cursor) {
					assert.equal(init.body.start_cursor, "second");
					if (step.fault === "listing" && !missed) {
						missed = true;
						throw new Error("synthetic listing temporarily unavailable");
					}
					return {
						results: [
							...rows.slice(2).map(row => metadata(row, object)),
							...(step.moving ? [metadata({ ...rows[0]!, edit: 0, value: "older observed version" }, object)] : []),
						],
						has_more: false, next_cursor: null,
					};
				}
				return { results: rows.slice(0, 2).map(row => metadata(row, object)), has_more: true, next_cursor: "second" };
			}
			const match = /^\/(?:databases|blocks)\/([^/?]+)/.exec(path);
			assert.ok(match, "unexpected fictional read");
			const row = source.find(model => id(model.id) === match[1]);
			assert.ok(row);
			if (step.fault === "detail" && !missed) {
				missed = true;
				throw new Error("synthetic detail temporarily unavailable");
			}
			return stream === "databases"
				? metadata(row, "database")
				: { results: [{ id: id(row.id + 2000), type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: row.value }] } }], has_more: false, next_cursor: null };
		},
	};
}

async function journey(host: Host, stream: Stream, steps: readonly Step[]) {
	const source: Model[] = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, day: i + 1, edit: i + 1, value: "initial " + i }));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const step of steps) {
		const n = step.mutation;
		if (n !== undefined) {
			source.push(
				{ id: 100 + n, day: 6 + n, edit: 10 + n, value: "new " + n },
				{ id: 200 + n, day: 1, edit: 2, value: "late " + n },
			);
			const changed = source[n % 5]!;
			changed.value = "changed " + n;
			changed.edit = 20 + n;
		}
		const io = fakeIO(source, stream, step);
		const scope = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		let emits = 0;
		const run = await runOnce({
			host,
			manifest: MANIFEST,
			streams: [{ name: stream, ...scope }],
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("notion"),
			collect: ctx => collectNotion({
				...ctx,
				credentials: { NOTION_API_TOKEN: "fictional-fixture" },
				emitRecord: async (name, data) => {
					if (step.fault === "stop" && ++emits === 3) throw new Error("synthetic stop");
					await ctx.emitRecord(name, data);
				},
			}, io),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(stream)) stored.clear();
		const seen = new Set<string>();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === stream && decision.rows) {
				const key = String(message.key);
				assert.ok(!seen.has(key), "duplicate in one enumeration " + key);
				seen.add(key);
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
		if (step.moving && !step.fault && !step.since && !step.until) {
			for (const row of source) assert.equal(stored.get(id(row.id))?.title, row.value, "latest observed title in moving list");
		}
	}
	if (host.storedGapReasons.size) assert.deepEqual([...kept.gaps.keys()], [], "nothing that came is still noted as missing");
	assert.equal(stored.size, source.length);
	for (const row of source) {
		const saved = stored.get(id(row.id));
		assert.equal(saved?.title, row.value, "title " + row.id);
		assert.equal(saved?.last_edited_time, day(row.edit), "edit " + row.id);
		if (stream === "pages") assert.equal(saved?.body_text, row.value, "body " + row.id);
		else assert.deepEqual(saved?.property_names, [row.value], "columns " + row.id);
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["listing", "detail", "stop"];
	const prefix: Step[] = [{}];
	for (let n = 1; n <= 3; n++) {
		const fault = faults.splice(rng(faults.length), 1)[0]!;
		const kind = fault === "stop" ? 0 : rng(4);
		prefix.push({ mutation: n, fault, moving: Boolean(rng(2)),
			...(kind & 1 ? { since: day(1 + rng(3)) } : {}),
			...(kind & 2 ? { until: day(5 + rng(3)) } : {}),
		});
	}
	return [...prefix, {}, {}];
}

async function shortest(host: Host, stream: Stream, steps: Step[]) {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i)),
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, stream, trial); } catch { return trial; }
	}
	return steps;
}

test("216 seeded Notion sync journeys retain the newest values on every host", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 216; i++) {
		const seed = 0x29a000 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const stream = i % 2 === 0 ? "pages" : "databases";
		const steps = stepsFor(seed);
		try { await journey(host, stream, steps); } catch (error) {
			const minimal = await shortest(host, stream, steps);
			assert.fail(`seed ${seed} ${host.name} ${stream}: ${String(error)}; shortest failing series ${JSON.stringify(minimal)}`);
		}
	}
});

for (const host of HOSTS) for (const stream of ["pages", "databases"] as const) {
	test(`moving ${stream} keeps the latest observed title on ${host.name}`, async () => {
		await journey(host, stream, [{ mutation: 1, moving: true }, {}, {}]);
	});
}

for (const stream of ["pages", "databases"] as const) {
	for (const host of HOSTS) {
		test(`a rate limit after every two ${stream} still brings them all over the syncs on ${host.name}`, async () => {
			const source: Model[] = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, day: i + 1, edit: i + 1, value: `text ${i}` }));
			const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
			const stored = new Set<string>();
			let syncs = 0;
			for (let done = false; !done; syncs += 1) {
				assert.ok(syncs < 8, "every sync must get further");
				const io = fakeIO(source, stream, {});
				let reads = 0;
				const run = await runOnce({
					host, manifest: MANIFEST, streams: [{ name: "pages" }, { name: "databases" }].filter(({ name }) => name === stream || stream === "pages"),
					validateRecord,
					collect: (ctx) => collectNotion({ ...ctx, credentials: { NOTION_API_TOKEN: "fictional-fixture" } }, {
						...io,
						read: async (path, ...rest) => {
							if (path === "/search" && rest[1].body?.filter?.value === "data_source" && stream === "pages")
								return { results: [], has_more: false, next_cursor: null };
							if (path !== "/search" && ++reads > 2) throw new Error("notion_rate_limited");
							return io.read(path, ...rest);
						},
					} as NotionIO),
				}, kept);
				const decision = host.decide(run);
				for (const message of run.messages) {
					if (message.type === "RECORD" && decision.rows) stored.add(String(message.key));
					if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
				}
				done = stored.size === source.length;
				// The desktop app from before December does not read the counts of a
				// stop, so it shows the list as complete until the rest is read.
				if (!done && host.name !== "desktop") assert.ok(!decision.complete.includes(stream), "an unfinished list is not complete");
			}
			assert.ok(syncs <= 5);
		});
	}
}

test("a rate limit after databases that cannot be saved is an error, not a place to go on from", async () => {
	const source: Model[] = Array.from({ length: 4 }, (_, i) => ({ id: i + 1, day: i + 1, edit: i + 1, value: "x".repeat(5_000) }));
	const io = fakeIO(source, "databases", {});
	let reads = 0;
	const reasons: string[] = [];
	const positions: string[] = [];
	const requested = new Map([["databases", { name: "databases" }]]);
	await assert.rejects(
		collectNotion({
			credentials: { NOTION_API_TOKEN: "fictional-fixture" },
			emit: async (message: EmittedMessage) => {
				if (message.type === "SKIP_RESULT") reasons.push(message.reason);
				if (message.type === "STATE") positions.push(message.stream);
			},
			emitRecord: async () => undefined,
			progress: async () => undefined,
			requested,
			state: {},
		} as unknown as Parameters<typeof collectNotion>[0], {
			...io,
			read: async (path, ...rest) => {
				if (path !== "/search" && ++reads > 2) throw new Error("notion_rate_limited");
				return io.read(path, ...rest);
			},
		} as NotionIO),
		/notion_rate_limited/u,
	);
	assert.deepEqual([reasons, positions], [[], []]);
});

test("each kind of data left out, and turned on again", () =>
	assertLeftOut(() => {
		const source: Model[] = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, day: i + 1, edit: i + 1, value: "initial " + i }));
		// The fake source orders its rows when it is made: one for each request.
		const io: NotionIO = {
			read: (path, token, init) => {
				const wantsDatabases = path.startsWith("/databases/") || init.body?.filter?.value === "data_source";
				return fakeIO(source, wantsDatabases ? "databases" : "pages", {}).read(path, token, init);
			},
		};
		return {
			manifest: MANIFEST, validateRecord, timeRangeFieldFor: consentTimeFieldResolver("notion"),
			streams: ["pages", "databases"],
			rows: () => ({ pages: source.map((r) => id(r.id)), databases: source.map((r) => id(r.id)) }),
			changes: { 2: () => source.push({ id: 100, day: 7, edit: 11, value: "new" }, { id: 200, day: 1, edit: 2, value: "late" }) },
			collect: (ctx) => collectNotion({ ...ctx, credentials: { NOTION_API_TOKEN: "fictional-fixture" } }, io),
		};
	}));
