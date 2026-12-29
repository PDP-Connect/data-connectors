// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs a connector's real collect function several times against a made-up
 * source, keeps between syncs only what the given host would keep, and
 * compares the stored rows with the source. See README.md.
 */

import assert from "node:assert/strict";
import * as connectorRuntime from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type CollectContext,
	type DetailGapStartEntry,
	type EmittedMessage,
	makeEmitRecord,
	type StreamScope,
	withholdsBoundedProgress,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchReportFaults } from "../../../packages/polyfill-connectors/src/held-position.ts";
import { unclosedPlaces } from "../../../packages/polyfill-connectors/src/keep-the-place.ts";
import { RequestedStreamsOnly } from "../../../packages/polyfill-connectors/src/requested-streams-only.ts";
import { TerminalError } from "../../../packages/polyfill-connectors/src/terminal-error.ts";
import { timeRangeUnsupportedReason } from "../../../packages/polyfill-connectors/src/time-range.ts";
import {
	isUnprovenEnumerationSkip,
	portableUnprovenEnumerationSkip,
} from "../../../packages/polyfill-connectors/src/unproven-enumeration.ts";
import type { Host, StreamFacts, SyncRun } from "./hosts.ts";
import { isDropped, ServerMessages } from "./server-messages.ts";

/**
 * The runtime's own `itemNotRead` (#997). Until the runtime has it, no
 * connector gets the call, here or in a real sync. The same change makes a
 * thrown error after a reported stream failure end as that stream failure.
 */
const { itemNotRead } = connectorRuntime as {
	itemNotRead?: (
		item: never,
		storedGaps: ReadonlySet<string>,
		host?: { collectionMode?: string | undefined; replacesLists?: boolean },
	) => EmittedMessage;
};

type EmitDeps = Parameters<typeof makeEmitRecord>[0];
type Rows = Record<string, Iterable<string>>;

export interface SyncPlan {
	host: Host;
	/** The connector's manifest.json, parsed. */
	manifest: { streams: readonly StreamFacts[] };
	/** The streams to collect; a scope object adds a time range. */
	streams: readonly (string | StreamScope)[];
	/** Calls the connector's own collect function with its own fake source. */
	collect: (ctx: CollectContext) => Promise<void>;
	/** The record keys the source holds now, per stream. This is the truth. */
	rows: () => Rows;
	/** As passed to the connector's runConnector(). */
	validateRecord?: EmitDeps["validateRecord"];
	isTombstone?: EmitDeps["isTombstone"];
	recordKeyFields?: EmitDeps["recordKeyFields"];
	timeRangeFieldFor?: EmitDeps["timeRangeFieldFor"];
	/** Changes to the source, by the number of the sync they come before (1 is the first). */
	changes?: Record<number, () => void>;
	/**
	 * Streams of `streams` that the person left out: they are not asked for, and
	 * the host stores nothing of them. Rows are not expected while they are off.
	 */
	leftOut?: readonly string[];
	/** The first sync that asks for the left-out streams again. */
	turnedOnAt?: number;
	/** Syncs that ask for a full refresh, by number. */
	fullRefresh?: readonly number[];
	/** Requests (or any unit) used so far, and the most one sync may use. */
	work?: { used: () => number; perSync: number };
	/** Set when the connector says it reports deletions: deleted rows must then go. */
	reportsDeletions?: boolean;
	maxSyncs?: number;
}

export type Check =
	/** The host calls the stream complete, but a source row is not stored. */
	| "false_complete"
	/** Rows are still missing and syncs no longer get further. */
	| "stuck"
	/** Rows are still missing and the host believes there is nothing left to do. */
	| "lost"
	/** A stored row the source never had, or one row stored under two keys. */
	| "invented"
	/** A stored row went away while the source still has it. */
	| "wrongly_deleted"
	/** The source deleted the row and it is still stored. */
	| "deletion_ignored"
	/** One sync used more than `work.perSync`. */
	| "too_much_work";

export interface Fault {
	check: Check;
	stream: string;
	/** The first sync that showed it. */
	sync: number;
	detail: string;
}

export interface SyncReport {
	faults: Fault[];
	host: Host["name"];
	/** What the host kept after each sync, for reading a failure. */
	syncs: Array<{
		complete: string[];
		end: string;
		positions: Record<string, unknown>;
		stored: Record<string, number>;
		/** The keys of the stored rows. */
		keys: Record<string, string[]>;
	}>;
}

/** What the host keeps between two syncs. Nothing else survives. */
interface Kept {
	gaps: Map<string, DetailGapStartEntry>;
	positions: Record<string, unknown>;
	rows: Map<string, Set<string>>;
}

/** Saved data goes through JSON, as on every host. */
const saved = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const keyOf = (key: unknown): string =>
	typeof key === "string" ? key : JSON.stringify(key);

function snapshot(rows: Rows, streams: Iterable<string>) {
	return new Map([...streams].map((s) => [s, new Set(rows[s] ?? [])]));
}

/**
 * One sync: the messages the connector's runtime would send for this collect
 * call, and how it would end. It repeats the wiring of connector-runtime.ts's
 * `run()`; runtime-parity.test.ts compares the two.
 */
export async function runOnce(
	plan: Omit<SyncPlan, "rows">,
	kept: Pick<Kept, "gaps" | "positions">,
	fullRefresh = false,
	leftOut: ReadonlySet<string> = new Set(plan.leftOut),
): Promise<SyncRun & { error?: string }> {
	const { host } = plan;
	const requested = new Map<string, StreamScope>(
		plan.streams
			.map((s) => (typeof s === "string" ? { name: s } : s))
			.filter((s) => !leftOut.has(s.name))
			.map((s) => [s.name, s]),
	);
	assert.ok(requested.size > 0, "a sync needs one stream that is not left out");
	const dropped = host.name === "server" ? leftOut : new Set<string>();
	const timeRangeFieldFor = plan.timeRangeFieldFor ?? (() => null);
	// The real runtime would skip the stream; in a test this is a mistake.
	for (const [stream, scope] of requested)
		assert.equal(
			timeRangeUnsupportedReason(
				stream,
				scope.time_range,
				timeRangeFieldFor(stream),
			),
			null,
		);
	const messages: EmittedMessage[] = [];
	let streamFailed = false;
	watchReportFaults();
	const requestedOnly = new RequestedStreamsOnly(
		requested.keys(),
		Object.fromEntries(
			plan.manifest.streams.map(({ name, parent_streams, state_stream }) => [
				name,
				[...(parent_streams ?? []), ...(state_stream ? [state_stream] : [])],
			]),
		),
	);
	const lines = new ServerMessages(
		plan.manifest.streams,
		requested.keys(),
		dropped,
	);
	const send = async (message: EmittedMessage): Promise<void> => {
		messages.push(...requestedOnly.shown(message).map(saved));
	};
	const emittedAt = new Date().toISOString();
	const records = makeEmitRecord({
		requested,
		emit: send,
		emittedAt,
		validateRecord: plan.validateRecord,
		isTombstone: host.carriesDeletions ? plan.isTombstone : undefined,
		recordKeyFields: plan.recordKeyFields,
		timeRangeFieldFor,
		...{ storedGaps: host.storedGapReasons },
		conditionalRecords: host.conditionalRecords,
	});
	// The server hands a sync the gaps of the streams it asks for.
	const knownGaps = host.storedGapReasons.size
		? [...kept.gaps.values()].filter((gap) => requested.has(gap.stream))
		: [];
	const state =
		fullRefresh && !host.fullRefreshGetsState ? {} : saved(kept.positions);
	const firstSync = Object.keys(state).length === 0;
	const collectionMode = host.tellsMode
		? fullRefresh || (firstSync && host.firstSyncIsFullRefresh)
			? ("full_refresh" as const)
			: ("incremental" as const)
		: undefined;
	const replacesLists =
		fullRefresh && host.tellsMode && host.storedGapReasons.size === 0;
	// The phone's runner says nothing about it.
	const dropsPlaceBesideNotice = host.tellsMode
		? { dropsPlaceBesideNotice: host.storedGapReasons.size === 0 }
		: {};
	const withItemNotRead: object = itemNotRead
		? {
				itemNotRead: (item: never) =>
					send(
						itemNotRead(item, host.storedGapReasons, {
							collectionMode,
							replacesLists,
						}),
					),
			}
		: {};
	const ctx: Partial<CollectContext> = {
		credentials: {},
		detailGaps: knownGaps,
		emit: async (message) => {
			if (withholdsBoundedProgress(message, records.withheldAtOrAfterUntil))
				return;
			if (!isUnprovenEnumerationSkip(message)) return send(message);
			streamFailed = true;
			return send(portableUnprovenEnumerationSkip(message));
		},
		emitRecord: records.emit,
		isRecordSelected: records.isSelected,
		conditionalRecords: host.conditionalRecords,
		emittedAt,
		progress: async (message, extra = {}) => {
			for (const line of requestedOnly.shown({
				type: "PROGRESS" as const,
				message,
				...extra,
			}))
				lines.check(line);
		},
		recoveryOnly: false,
		reportStreamFailure: async (stream, message, options = {}) => {
			streamFailed = true;
			await send({
				type: "SKIP_RESULT",
				stream,
				reason: "stream_collection_failed",
				message,
				recovery_hint: options.recoveryHint ?? {
					action: "retry_by_runtime",
					retryable: options.retryable === true,
				},
			});
		},
		requestDetailGapPage: async () => [],
		requested,
		state,
		replacesLists,
		...dropsPlaceBesideNotice,
		...(collectionMode ? { collectionMode } : {}),
		...withItemNotRead,
	};
	let done: SyncRun["done"] = { status: "succeeded", threw: false };
	let error: string | undefined;
	unclosedPlaces.clear();
	try {
		await plan.collect(ctx as CollectContext);
		// Without close() the place and the held deletions are never sent.
		assert.deepEqual([...unclosedPlaces], [], "place.close() was not called");
		if (streamFailed)
			done = {
				status: "failed",
				code: "stream_collection_failed",
				threw: false,
			};
	} catch (thrown) {
		// A mistake in the test must not pass for a failed sync.
		if (thrown instanceof assert.AssertionError) throw thrown;
		error = thrown instanceof Error ? thrown.message : String(thrown);
		const ownCode = thrown instanceof TerminalError ? thrown.code : undefined;
		const code =
			streamFailed && itemNotRead ? "stream_collection_failed" : ownCode;
		done = { status: "failed", threw: true, ...(code ? { code } : {}) };
	}
	messages.push(...requestedOnly.heldPlaces<EmittedMessage>().map(saved));
	return {
		messages,
		done,
		fullRefresh,
		knownGaps,
		leftOut: dropped,
		manifest: plan.manifest.streams,
		requested,
		withheldAtOrAfterUntil: records.withheldAtOrAfterUntil,
		...(error === undefined ? {} : { error }),
	};
}

/** Applies the host's decision to what it had. */
function store(host: Host, kept: Kept, run: SyncRun): string[] {
	const decision = host.decide(run);
	const messages = run.messages.filter((m) => !isDropped(m, run.leftOut));
	if (decision.rows) {
		for (const stream of decision.replaced) kept.rows.get(stream)?.clear();
		for (const message of messages) {
			if (message.type !== "RECORD") continue;
			const rows = kept.rows.get(message.stream);
			if (message.op === "delete") {
				const { replaced_by } = message as { replaced_by?: readonly string[] };
				if (replaced_by?.every((key) => rows?.has(key)) ?? true)
					rows?.delete(keyOf(message.key));
			}
			else rows?.add(keyOf(message.key));
		}
	}
	for (const message of messages) {
		if (message.type === "STATE" && decision.positions.includes(message.stream))
			kept.positions[message.stream] = message.cursor;
		if (message.type === "DETAIL_GAP_RECOVERED")
			kept.gaps.delete(message.gap_id);
		if (
			message.type === "DETAIL_GAP" &&
			(message as { retryable?: boolean }).retryable !== false
		) {
			const id = keyOf([message.stream, message.record_key ?? null]);
			kept.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
		}
	}
	return decision.complete;
}

type Snapshot = ReadonlyMap<string, ReadonlySet<string>>;
type Report = (check: Check, stream: string, detail: string) => void;

const some = (keys: string[]): string =>
	`${keys.length} row(s), for example ${keys.slice(0, 3).join(", ")}`;

const absentFrom = (
	keys: Iterable<string> = [],
	other: ReadonlySet<string> = new Set(),
): string[] => [...keys].filter((key) => !other.has(key));

/** What one sync did to one stream. `source` and `held` are before and after it. */
function checkSync(
	stream: string,
	source: [Snapshot, Snapshot],
	held: [Snapshot, Snapshot],
	everInSource: ReadonlySet<string>,
	complete: boolean,
	fault: Report,
): void {
	const [before, after] = source.map((s) => s.get(stream));
	const [had, has] = held.map((s) => s.get(stream));
	// Only rows the source had for the whole sync count against the connector.
	const steady = [...(before ?? [])].filter((key) => after?.has(key));
	const unstored = absentFrom(steady, has);
	if (complete && unstored.length > 0)
		fault(
			"false_complete",
			stream,
			`the host shows this stream as complete without ${some(unstored)}`,
		);
	const gone = unstored.filter((key) => had?.has(key));
	if (gone.length > 0)
		fault("wrongly_deleted", stream, `the source still has ${some(gone)}`);
	const invented = absentFrom(has, everInSource);
	if (invented.length > 0)
		fault("invented", stream, `the source never had ${some(invented)}`);
}

/** What is left of one stream once no sync gets further. */
function checkEnd(
	stream: string,
	source: Snapshot,
	held: Snapshot,
	complete: boolean,
	reportsDeletions: boolean,
	lastSync: string,
	fault: Report,
): void {
	const missing = absentFrom(source.get(stream), held.get(stream));
	if (complete && missing.length > 0)
		fault("lost", stream, `no later sync will fetch ${some(missing)}`);
	else if (missing.length > 0)
		fault("stuck", stream, `${lastSync}, still without ${some(missing)}`);
	else if (!complete)
		fault("stuck", stream, `${lastSync}, never complete with every row stored`);
	const leftover = absentFrom(held.get(stream), source.get(stream));
	if (reportsDeletions && leftover.length > 0)
		fault(
			"deletion_ignored",
			stream,
			`the source no longer has ${some(leftover)}`,
		);
}

/** Runs syncs until every source row is stored, or no sync gets further. */
export async function runSyncs(plan: SyncPlan): Promise<SyncReport> {
	const { host, changes = {}, fullRefresh = [], maxSyncs = 30, work } = plan;
	const streams = plan.streams.map((s) => (typeof s === "string" ? s : s.name));
	const kept: Kept = {
		gaps: new Map(),
		positions: {},
		rows: new Map(streams.map((s) => [s, new Set<string>()])),
	};
	const report: SyncReport = { faults: [], host: host.name, syncs: [] };
	let sync = 0;
	const fault: Report = (check, stream, detail) => {
		if (!report.faults.some((f) => f.check === check && f.stream === stream))
			report.faults.push({ check, stream, sync, detail });
	};
	const source = (): Snapshot => snapshot(plan.rows(), streams);
	const held = (): Snapshot => snapshot(Object.fromEntries(kept.rows), streams);
	const everInSource = new Map(streams.map((s) => [s, new Set<string>()]));
	/** Everything the next sync can depend on, to see whether a sync changed it. */
	const contents = (): string =>
		JSON.stringify([
			[...kept.rows].map(([s, r]) => [s, [...r]]),
			kept.positions,
			[...kept.gaps],
		]);

	const lastPlanned = Math.max(
		0,
		...Object.keys(changes).map(Number),
		...fullRefresh,
		plan.turnedOnAt ?? 0,
	);
	/** The streams that are off in the sync of this number. */
	const off = (at: number): ReadonlySet<string> =>
		new Set(at >= (plan.turnedOnAt ?? Infinity) ? [] : plan.leftOut);
	const on = (): string[] => streams.filter((s) => !off(sync).has(s));
	assert.ok(lastPlanned <= maxSyncs, "a change is planned after maxSyncs");
	let idle = 0;
	let complete: string[] = [];
	let finished = false;
	// Two idle syncs, because a source may fail once and answer the next time.
	while (!finished && idle < 2 && sync < maxSyncs) {
		sync += 1;
		changes[sync]?.();
		const [sourceBefore, heldBefore] = [source(), held()];
		const [contentsBefore, usedBefore] = [contents(), work?.used() ?? 0];

		const run = await runOnce(
			plan,
			kept,
			fullRefresh.includes(sync),
			off(sync),
		);
		complete = store(host, kept, run);

		const [sourceAfter, heldAfter] = [source(), held()];
		for (const stream of on()) {
			const ever = everInSource.get(stream) ?? new Set();
			for (const s of [sourceBefore, sourceAfter])
				for (const key of s.get(stream) ?? []) ever.add(key);
			checkSync(
				stream,
				[sourceBefore, sourceAfter],
				[heldBefore, heldAfter],
				ever,
				complete.includes(stream),
				fault,
			);
		}
		const used = (work?.used() ?? 0) - usedBefore;
		if (work && used > work.perSync)
			fault("too_much_work", "*", `one sync used ${used}, not ${work.perSync}`);
		report.syncs.push({
			complete,
			end: run.error ?? run.done.code ?? run.done.status,
			positions: saved(kept.positions),
			stored: Object.fromEntries([...heldAfter].map(([s, r]) => [s, r.size])),
			keys: Object.fromEntries([...heldAfter].map(([s, r]) => [s, [...r]])),
		});
		if (sync < lastPlanned) continue;
		idle = contents() === contentsBefore ? idle + 1 : 0;
		finished = on().every(
			(s) =>
				complete.includes(s) &&
				absentFrom(sourceAfter.get(s), heldAfter.get(s)).length === 0,
		);
	}
	const lastSync = `after ${sync} syncs (the last: ${report.syncs.at(-1)?.end})`;
	for (const stream of on())
		checkEnd(
			stream,
			source(),
			held(),
			complete.includes(stream),
			plan.reportsDeletions ?? false,
			lastSync,
			fault,
		);
	return report;
}

/** A fault a connector has today. `why` says what a person sees and names the repair, if there is one. */
export interface KnownFault {
	check: Check;
	stream: string;
	why: string;
}

/**
 * Fails on a fault that is not marked as known, and on a known one that no
 * longer happens, so that a repair must remove its mark.
 */
export function assertSyncs(
	report: SyncReport,
	known: readonly KnownFault[] = [],
): void {
	const same = (a: KnownFault | Fault, b: KnownFault | Fault): boolean =>
		a.check === b.check && a.stream === b.stream;
	const unexpected = report.faults.filter(
		(f) => !known.some((k) => same(k, f)),
	);
	const repaired = known.filter((k) => !report.faults.some((f) => same(k, f)));
	const lines = [
		...unexpected.map(
			(f) => `${f.check} in ${f.stream}, sync ${f.sync}: ${f.detail}`,
		),
		...repaired.map(
			(k) =>
				`${k.check} in ${k.stream} no longer happens; remove its mark (${k.why})`,
		),
	];
	assert.equal(
		lines.length,
		0,
		`on the ${report.host} host:\n${lines.join("\n")}\n${JSON.stringify(report.syncs.slice(-3).map(({ keys: _keys, ...sync }) => sync))}`,
	);
}
