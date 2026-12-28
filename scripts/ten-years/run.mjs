// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first import of ten years of data, for each connector that has an
 * invented service or an invented export in its tests.
 *
 *   node scripts/ten-years/run.mjs <connector>     one connector, as JSON
 *   node scripts/ten-years/run.mjs --all           every connector, as a table
 *   ... --scale 0.1                                a tenth of the history
 *   ... --stop-hours 1                             a host that ends a sync then, not after 4 hours; 0: never
 *   ... --scheduled                                the schedule starts the syncs, not the owner
 *
 * Needs Node 24. See README.md for what the numbers mean.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		all: { type: "boolean", default: false },
		// With --all: one JSON line as each connector ends, instead of the table.
		json: { type: "boolean", default: false },
		scale: { type: "string", default: "1" },
		"max-syncs": { type: "string", default: "400" },
		scheduled: { type: "boolean", default: false },
		"stop-hours": { type: "string", default: "4" },
		verbose: { type: "boolean", default: false },
	},
});
const SCALE = Number(values.scale);
const MAX_SYNCS = Number(values["max-syncs"]);
const HERE = fileURLToPath(import.meta.url);
const HOST_LIMIT_MS = 4 * 3_600_000;
/** What one answer of a service is assumed to take. */
const ANSWER_MS = 300;
const HOUR = 3_600_000;
const REAL_LIMIT_MS = 600_000;
/** The largest saved place that the DataConnect server takes, for each list. */
const PLACE_LIMIT_BYTES = 50 * 1024 * 1024;
const placeBytes = (stream, place) =>
	Buffer.byteLength(JSON.stringify({ state: { [stream]: place } }));
/** The parts of a place, the largest first. */
const partsOf = (place) =>
	place === null || typeof place !== "object"
		? []
		: Object.entries(place)
				.map(([part, value]) => ({
					part,
					bytes: Buffer.byteLength(JSON.stringify(value) ?? ""),
					entries:
						value !== null && typeof value === "object"
							? Object.keys(value).length
							: 1,
				}))
				.sort((a, b) => b.bytes - a.bytes)
				.slice(0, 3);

if (values.all) await runAll();
else await runOneConnector(positionals[0]);

async function runOneConnector(name) {
	const { replacements, standIns } = await import("./hooks.mjs");
	const { clock } = await import("./clock.mjs");
	const { sources } = await import("./sources.mjs");
	const source = sources[name];
	if (!source) throw new Error(`no source for ${name}`);
	const root = new URL("../../", import.meta.url);
	const path = (file) =>
		fileURLToPath(new URL(`connectors/${name}/${file}`, root));
	for (const [file, list] of Object.entries(source.replace ?? {}))
		replacements.set(path(file), list);
	// The runner keeps of each record only what the host's decision needs, so
	// that the memory is the connector's own and not this script's.
	const harness = fileURLToPath(
		new URL("connectors/_conformance/host-model/run-syncs.ts", root),
	);
	replacements.set(harness, [
		[
			"messages.push(...requestedOnly.shown(message).map(saved));",
			"for (const m of requestedOnly.shown(message)) messages.push(globalThis.__tenYearsKeep(m, saved));",
		],
	]);
	// A sync is a process of its own; here all of them share one, so the start
	// of the run is asked for each time.
	replacements.set(
		fileURLToPath(
			new URL(
				"packages/polyfill-connectors/src/run-wall-clock-budget.ts",
				root,
			),
		),
		[
			[
				"startedAtMs: number = RUN_STARTED_AT_MS",
				"startedAtMs: number = (globalThis as any).__tenYearsSyncStart",
			],
		],
	);
	globalThis.__tenYearsSyncStart = clock.now();
	clock.install();
	const T = await import(
		new URL(
			`connectors/${name}/${source.test ?? "random-syncs.test.ts"}?ten-years`,
			root,
		)
	);
	// Some index.ts files start the connector when they are imported.
	const X = source.startsOnImport
		? {}
		: await import(new URL(`connectors/${name}/index.ts`, root));
	const { runOnce } = await import(
		new URL("connectors/_conformance/host-model/run-syncs.ts", root)
	);
	const { server: ownerStarts } = await import(
		new URL("connectors/_conformance/host-model/hosts.ts", root)
	);
	// The server calls a first sync that the owner starts a full refresh.
	const server = values.scheduled
		? { ...ownerStarts, firstSyncIsFullRefresh: false }
		: ownerStarts;
	const { consentTimeFieldResolver } = await import(
		new URL("packages/polyfill-connectors/src/connector-runtime.ts", root)
	);
	const schemas = await import(new URL(`connectors/${name}/schemas.ts`, root));
	clock.install();

	const seenRequests = new Map();
	let requests = 0;
	let repeatedRequests = 0;
	let sync = 0;
	let stoppedSync = -1;
	const stopMs = Number(values["stop-hours"]) * HOUR;
	let hostStops = () => {};
	// The host's limit is looked at with each request, not with a timer: the
	// clock does not see real work, so a timer would end a sync that reads a file.
	const timeIsUp = () =>
		stopMs > 0 && clock.now() - globalThis.__tenYearsSyncStart >= stopMs;
	const answered = async (id) => {
		const mine = sync;
		if (timeIsUp()) hostStops();
		if (stoppedSync === mine) return new Promise(() => {});
		requests++;
		if (id !== undefined) {
			const before = seenRequests.get(id);
			if (before !== undefined && before < sync) repeatedRequests++;
			seenRequests.set(id, sync);
		}
		await clock.latency(ANSWER_MS);
		if (timeIsUp()) hostStops();
		if (stoppedSync === mine) await new Promise(() => {});
	};
	const n = (count) => Math.max(1, Math.round(count * SCALE));
	const plan = await source.make({ T, X, n, answered, clock, root });
	const kept = { positions: {}, gaps: new Map() };
	const stored = new Map(plan.streams.map((s) => [s, new Map()]));
	const expected = plan.rows();
	const made = Object.fromEntries(
		Object.entries(expected).map(([s, keys]) => [s, new Set(keys)]),
	);

	let resent = 0;
	let resentSame = 0;
	let recordsThisSync = 0;
	globalThis.__tenYearsKeep = (message, saved) => {
		if (message.type !== "RECORD") return saved(message);
		recordsThisSync++;
		const key =
			typeof message.key === "string"
				? message.key
				: JSON.stringify(message.key);
		const digest = createHash("sha1")
			.update(JSON.stringify(message.data))
			.digest("base64")
			.slice(0, 12);
		return {
			type: "RECORD",
			stream: message.stream,
			key,
			op: message.op,
			digest,
		};
	};

	let peak = 0;
	const memory = () => {
		peak = Math.max(peak, process.memoryUsage.rss());
	};
	const baseline = process.memoryUsage.rss();
	const sampler = setInterval(memory, 20);
	const missing = () =>
		Object.fromEntries(
			Object.entries(made).map(([s, keys]) => [
				s,
				[...keys].filter((key) => !stored.get(s)?.has(key)),
			]),
		);
	const syncs = [];
	let positionBytes = 0;
	let largestPlace = { stream: null, bytes: 0, refused: false, filledBy: [] };
	const refusedPlaces = new Set();
	const timeRangeFieldFor = consentTimeFieldResolver(name);
	/** The host ends the sync: nothing more is answered, and collect() fails. */
	const stopped = (collect) => async (ctx) => {
		const end = new Promise((_, reject) => {
			hostStops = () => {
				stoppedSync = sync;
				reject(new Error("the host's time limit"));
			};
		});
		await Promise.race([collect(ctx), end]);
	};
	async function oneSync() {
		sync++;
		recordsThisSync = 0;
		globalThis.__tenYearsSyncStart = clock.now();
		const before = {
			requests,
			repeatedRequests,
			paused: clock.pausedMs(),
			at: clock.now(),
			real: clock.realNow(),
			resent,
			resentSame,
		};
		const beforeState = JSON.stringify([kept.positions, [...kept.gaps]]);
		const run = await runOnce(
			{
				host: server,
				manifest: T.MANIFEST ?? T.manifest,
				streams: plan.streams,
				validateRecord: schemas.validateRecord,
				timeRangeFieldFor,
				...plan.extras,
				collect: stopMs > 0 ? stopped(plan.collect) : plan.collect,
			},
			kept,
		);
		const decision = server.decide(run);
		let fresh = 0;
		if (decision.rows)
			for (const m of run.messages) {
				if (m.type !== "RECORD") continue;
				const rows = stored.get(m.stream);
				if (!rows) continue;
				if (m.op === "delete") {
					rows.delete(m.key);
					continue;
				}
				const held = rows.get(m.key);
				if (held === undefined) fresh++;
				else {
					resent++;
					if (held === m.digest) resentSame++;
				}
				rows.set(m.key, m.digest);
			}
		for (const m of run.messages) {
			if (m.type === "STATE" && decision.positions.includes(m.stream)) {
				const bytes = placeBytes(m.stream, m.cursor);
				const refused = bytes > PLACE_LIMIT_BYTES;
				if (refused) refusedPlaces.add(m.stream);
				else kept.positions[m.stream] = m.cursor;
				if (bytes > largestPlace.bytes)
					largestPlace = {
						stream: m.stream,
						bytes,
						refused,
						filledBy: partsOf(m.cursor),
					};
			}
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && m.retryable !== false) {
				const id = JSON.stringify([m.stream, m.record_key ?? null]);
				kept.gaps.set(id, { ...m, gap_id: id });
			}
		}
		positionBytes = Math.max(
			positionBytes,
			Buffer.byteLength(JSON.stringify(kept.positions)),
		);
		const result = {
			sync,
			end: run.error ?? run.done.code ?? run.done.status,
			complete: decision.complete.filter((s) => plan.streams.includes(s)),
			records: recordsThisSync,
			fresh,
			resent: resent - before.resent,
			resentSame: resentSame - before.resentSame,
			requests: requests - before.requests,
			repeatedRequests: repeatedRequests - before.repeatedRequests,
			lengthMs: clock.now() - before.at,
			pausedMs: clock.pausedMs() - before.paused,
			realMs: Math.round(clock.realNow() - before.real),
			changed:
				fresh > 0 ||
				JSON.stringify([kept.positions, [...kept.gaps]]) !== beforeState,
			notices: [
				...new Set(
					run.messages
						.filter((m) => m.type === "SKIP_RESULT" || m.type === "DETAIL_GAP")
						.map(
							(m) =>
								`${m.stream}:${m.reason}${values.verbose ? ` ${m.message ?? ""} ${JSON.stringify(m.diagnostics ?? "")}` : ""}`,
						),
				),
			].slice(0, 6),
		};
		if (values.verbose) console.error(JSON.stringify(result));
		clock.advance(HOUR);
		return result;
	}
	const isComplete = (result) =>
		plan.streams.every((s) => result.complete.includes(s));
	// A connector that sends neither a position nor a coverage report cannot be
	// shown as complete; it is at its end when a sync without a notice adds nothing.
	const isQuiet = (result) =>
		result.end === "succeeded" &&
		result.notices.length === 0 &&
		!result.changed;
	const startedReal = clock.realNow();
	let completeTooEarly = null;
	let idle = 0;
	let finished = false;
	while (
		sync < MAX_SYNCS &&
		idle < 3 &&
		!finished &&
		clock.realNow() - startedReal < REAL_LIMIT_MS
	) {
		const result = await oneSync();
		syncs.push(result);
		const ended = isComplete(result) || isQuiet(result);
		const short =
			ended &&
			(Object.values(missing()).some((keys) => keys.length > 0) ||
				Object.entries(plan.count ?? {}).some(
					([s, wanted]) => stored.get(s).size < wanted,
				));
		if (short) completeTooEarly ??= sync;
		// Shown as complete with rows missing: the next syncs may still bring them.
		finished = ended && !short;
		idle = result.changed && result.end === "succeeded" ? 0 : idle + 1;
		memory();
	}
	const importResent = resent;
	const left = missing();
	// One ordinary sync more: what does it do again?
	const next = finished ? await oneSync() : null;
	clearInterval(sampler);
	// Where only the number of rows is known, the ids stored are counted.
	const counted = Object.entries(plan.count ?? {}).map(([s, wanted]) => ({
		stream: s,
		wanted,
		got: stored.get(s).size,
	}));
	const sum = (o) =>
		Object.values(o).reduce((a, v) => a + (v.size ?? v.length), 0);
	const longest = syncs.reduce((a, b) => (b.lengthMs > a.lengthMs ? b : a));
	const invented = [...stored].flatMap(([s, rows]) =>
		made[s] ? [...rows.keys()].filter((key) => !made[s].has(key)) : [],
	);
	console.log(
		JSON.stringify({
			connector: name,
			history: plan.history,
			made: sum(made) + counted.reduce((a, c) => a + c.wanted, 0),
			arrived:
				sum(made) -
				sum(left) +
				counted.reduce((a, c) => a + Math.min(c.got, c.wanted), 0),
			countedOnly: counted,
			missing: Object.fromEntries(
				Object.entries(left)
					.filter(([, keys]) => keys.length > 0)
					.map(([s, keys]) => [
						s,
						{ rows: keys.length, first: keys[0], last: keys.at(-1) },
					]),
			),
			invented: invented.length,
			finished,
			completeTooEarly,
			syncs: syncs.length,
			lastEnd: syncs.at(-1).end,
			incomplete: plan.streams.filter(
				(s) => !syncs.at(-1).complete.includes(s),
			),
			notices: syncs.at(-1).notices,
			longest: {
				hours: Number((longest.lengthMs / HOUR).toFixed(2)),
				sync: longest.sync,
				requests: longest.requests,
				pausedMs: longest.pausedMs,
				realMs: longest.realMs,
			},
			totalHours: Number(
				(syncs.reduce((a, s) => a + s.lengthMs, 0) / HOUR).toFixed(2),
			),
			requests: syncs.reduce((a, s) => a + s.requests, 0),
			repeatedRequests: syncs.reduce((a, s) => a + s.repeatedRequests, 0),
			resent: importResent,
			resentSame: syncs.reduce((a, s) => a + s.resentSame, 0),
			next: next && {
				records: next.records,
				resentSame: next.resentSame,
				requests: next.requests,
				hours: Number((next.lengthMs / HOUR).toFixed(2)),
			},
			peakMb: Math.round(peak / 1048576),
			baselineMb: Math.round(baseline / 1048576),
			positionBytes,
			largestPlace,
			refusedPlaces: [...refusedPlaces],
			overHostLimit: longest.lengthMs > HOST_LIMIT_MS,
			standIns: [...standIns].sort(),
		}),
	);
	await plan.dispose?.();
	process.exit(0);
}

async function runAll() {
	const { sources } = await import("./sources.mjs");
	const queue =
		positionals.length > 0 ? [...positionals] : Object.keys(sources);
	const results = [];
	const child = (name) =>
		new Promise((done) => {
			const run = spawn(
				process.execPath,
				[
					"--no-warnings",
					HERE,
					name,
					"--scale",
					values.scale,
					"--max-syncs",
					values["max-syncs"],
					"--stop-hours",
					values["stop-hours"],
					...(values.scheduled ? ["--scheduled"] : []),
				],
				{ stdio: ["ignore", "pipe", "pipe"], timeout: 900_000 },
			);
			let out = "";
			let error = "";
			run.stdout.on("data", (d) => (out += d));
			run.stderr.on("data", (d) => (error += d));
			run.on("close", (code) => {
				try {
					results.push(JSON.parse(out.trim().split("\n").at(-1)));
				} catch {
					const line = error.split("\n").find((l) => /Error|PACKAGE/.test(l));
					results.push({
						connector: name,
						failed: line ?? `ended with ${code}: ${error.trim().slice(-200)}`,
					});
				}
				if (values.json) console.log(JSON.stringify(results.at(-1)));
				done();
			});
		});
	const workers = Math.max(1, Math.min(4, availableParallelism() - 1));
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (queue.length > 0) await child(queue.shift());
		}),
	);
	results.sort((a, b) => a.connector.localeCompare(b.connector));
	if (values.json) return;
	console.log(
		"| Connector | History | Made / arrived | Syncs | Longest sync (h): requests, pauses, real | Memory MB (start) | Largest place, MB | Sent again in the import | The next sync |",
	);
	console.log("|---|---|---|---|---|---|---|---|---|");
	for (const r of results) {
		if (r.failed) {
			console.log(
				`| ${r.connector} | did not run: ${r.failed.slice(0, 120)} | | | | | | | |`,
			);
			continue;
		}
		const { longest: l, next } = r;
		console.log(
			`| ${r.connector} | ${r.history} | ${r.made} / ${r.arrived} | ${r.syncs}${r.finished ? "" : " (not finished)"} | ${l.hours}: ${l.requests}, ${Math.round(l.pausedMs / 1000)} s, ${(l.realMs / 1000).toFixed(1)} s | ${r.peakMb} (${r.baselineMb}) | ${(r.largestPlace.bytes / 1048576).toFixed(2)} (${r.largestPlace.stream})${r.refusedPlaces.length > 0 ? ", refused" : ""} | ${r.resent} records, ${r.repeatedRequests} requests | ${next ? `${next.records} records, ${next.requests} requests` : "-"} |`,
		);
	}
}
