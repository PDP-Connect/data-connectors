// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What each host keeps after one sync. One `decide` function per host holds
 * that host's whole rule, so a change in a host is one edit here.
 * `originals.json` names the code each rule came from, and
 * `check-originals.mjs` fails when that code changes.
 */

import type { EmittedMessage, StreamScope } from "@pdpp/connector-protocol";
import { validateRuntimeContinuationFact } from "@pdpp/connector-protocol/connector-runtime-protocol";
import {
	hasUncoveredInventory,
	StreamCoverageObserver,
} from "../../../packages/polyfill-connectors/src/stream-coverage.ts";
import {
	type CoverageReport,
	type DurableGapEvidence,
	decideCheckpointCommits,
	type ReportedOmission,
	streamsCheckpointedBy,
} from "./data-connect/checkpoint-commit-decision.ts";
import {
	PERMANENT_DETAIL_GAP_REASON,
	RETRYABLE_DETAIL_GAP_REASONS,
} from "./data-connect/gap-reasons.ts";
import { CollectionOutcome } from "./phone-outcome.mjs";
import { isDropped, ServerMessages } from "./server-messages.ts";

type Message<T extends EmittedMessage["type"]> = Extract<
	EmittedMessage,
	{ type: T }
>;

/** The manifest fields a host reads to decide what to keep. */
export interface StreamFacts {
	name: string;
	coverage_strategy?: string;
	parent_streams?: string[] | null;
	state_stream?: string | null;
}

/** One finished sync, as the host saw it. */
export interface SyncRun {
	/** Every message the connector's runtime sent, in order. */
	messages: readonly EmittedMessage[];
	/** `threw`: collect() itself threw, as opposed to reporting a failed stream. */
	done: { status: "succeeded" | "failed"; code?: string; threw: boolean };
	fullRefresh: boolean;
	/** Gaps the host remembered from earlier syncs and handed to this one. */
	knownGaps: readonly DurableGapEvidence[];
	/** Kinds of data the person left out. Only the server is told so. */
	leftOut?: ReadonlySet<string>;
	manifest: readonly StreamFacts[];
	requested: ReadonlyMap<string, StreamScope>;
	withheldAtOrAfterUntil: ReadonlySet<string>;
}

export interface Kept {
	/** Streams the host may now show as complete. */
	complete: string[];
	/** Streams whose sent position is saved. */
	positions: string[];
	/** Streams whose earlier rows are dropped before this sync's rows are stored. */
	replaced: string[];
	/** Whether this sync's rows are stored. */
	rows: boolean;
}

export interface Host {
	name: "server" | "desktop" | "phone";
	/** Whether the connector's deletions reach the host at all. */
	carriesDeletions: boolean;
	/** Whether the connector is told `collectionMode`. */
	tellsMode: boolean;
	/** Whether a requested full refresh still receives the saved position. */
	fullRefreshGetsState: boolean;
	/**
	 * Whether a sync with no saved position is a full refresh to the connector.
	 * On the server that holds when the owner starts it, not the schedule.
	 */
	firstSyncIsFullRefresh: boolean;
	/**
	 * The DETAIL_GAP reasons this host remembers. The runtime derives the same
	 * set from START to decide what `itemNotRead` sends.
	 */
	storedGapReasons: ReadonlySet<string>;
	/** Whether the host lists CONDITIONAL_RECORDS: it checks `replaced_by` before it applies a deletion. */
	conditionalRecords: boolean;
	decide: (run: SyncRun) => Kept;
}

const NOTHING: Kept = {
	complete: [],
	positions: [],
	replaced: [],
	rows: false,
};

const ofType = <T extends EmittedMessage["type"]>(
	run: SyncRun,
	type: T,
): Message<T>[] => run.messages.filter((m): m is Message<T> => m.type === type);

/** Streams that sent a position, in first-sent order. */
const staged = (run: SyncRun): string[] => [
	...new Set(ofType(run, "STATE").map((m) => m.stream)),
];

const SERVER_GAP_REASONS: ReadonlySet<string> = new Set([
	...RETRYABLE_DETAIL_GAP_REASONS,
	PERMANENT_DETAIL_GAP_REASON,
]);

type Loose = Record<string, unknown>;

/** A permanent gap is stored and never served again: nothing more will come. */
const isOpen = (gap: object): boolean => (gap as Loose).retryable !== false;

/** The desktop app's envelope check: any other gap ends the sync as failed. */
const desktopTakesGap = (gap: Loose): boolean =>
	gap.status === "pending" &&
	gap.retryable === true &&
	gap.record_key !== undefined &&
	typeof gap.detail_locator === "object" &&
	gap.detail_locator !== null &&
	!Array.isArray(gap.detail_locator);

const FILES_REFUSED = "file_details_invalid";

/**
 * DataConnect's server. Rows are stored while the sync runs, so they stay even
 * when it fails. The commit decision is the server's own file; the code here is
 * the part around it: which notices count as an omission
 * (`handleSkipResultMessage`) and which ends may commit (`handleDoneClose`).
 */
function decideServer(sent: SyncRun): Kept {
	const server = new ServerMessages(
		sent.manifest,
		sent.requested.keys(),
		sent.leftOut,
	);
	for (const message of sent.messages) server.check(message);
	const run = {
		...sent,
		messages: sent.messages.filter((m) => !isDropped(m, sent.leftOut)),
	};
	const skips = ofType(run, "SKIP_RESULT");
	const omissions: ReportedOmission[] = [];
	for (const skip of skips) {
		const stream = skip.stream ?? null;
		if (skip.continuation != null)
			validateRuntimeContinuationFact(skip.continuation);
		if (skip.reason === "stream_collection_failed")
			omissions.push({ source: "stream_collection_failed", stream });
		else if (skip.continuation == null || skip.reason === FILES_REFUSED)
			omissions.push({ source: "retryable_skip", stream });
	}
	// Uploaded files whose key or password was refused: only the places of the
	// lists it names stay. (A first upload that is still to be accepted saves no
	// place at all; that is not modelled.)
	const refused = skips.filter((s) => s.reason === FILES_REFUSED);
	if (refused.some((s) => !s.stream)) return { ...NOTHING, rows: true };
	// After a reported stream failure only a failed end with the same code is
	// accepted; the server refuses any other end, also a succeeded one.
	const acceptedEnd = skips.some(
		(s) => s.stream && s.reason === "stream_collection_failed",
	)
		? run.done.status === "failed" &&
			run.done.code === "stream_collection_failed"
		: run.done.status === "succeeded" ||
			(run.done.status === "failed" &&
				run.done.code === FILES_REFUSED &&
				refused.length > 0);
	if (!acceptedEnd) return { ...NOTHING, rows: true };

	const reports = ofType(run, "DETAIL_COVERAGE");
	const coverageByStateStream = new Map<string, CoverageReport[]>();
	for (const report of reports) {
		const own = coverageByStateStream.get(report.state_stream) ?? [];
		own.push({
			stream: report.stream,
			requiredKeys: (report.required_keys ?? []).map(String),
			hydratedKeys: new Set((report.hydrated_keys ?? []).map(String)),
			rejectedKeys: new Set(),
		});
		coverageByStateStream.set(report.state_stream, own);
	}
	const recovered = new Set(
		ofType(run, "DETAIL_GAP_RECOVERED").map((m) => m.gap_id),
	);
	const gaps: DurableGapEvidence[] = [
		...ofType(run, "DETAIL_GAP").map((gap) => ({ ...gap, status: "pending" })),
		...run.knownGaps
			.filter((gap) => recovered.has((gap as { gap_id: string }).gap_id))
			.map((gap) => ({ ...gap, status: "recovered" })),
	] as DurableGapEvidence[];
	const input = {
		coverageByStateStream,
		detailParentsByStream: new Map(
			run.manifest
				.filter((s) => s.parent_streams?.length)
				.map((s) => [s.name, new Set(s.parent_streams)]),
		),
		durableGaps: gaps,
		inScopeStreams: new Set(run.requested.keys()),
		omissions,
		stagedStateStreams: staged(run),
		stateStreamByStream: new Map(
			run.manifest.flatMap((s) =>
				s.state_stream ? [[s.name, s.state_stream] as const] : [],
			),
		),
	};
	const positions = decideCheckpointCommits(input).commit;

	// The server derives "complete" from far more evidence than this. This is the
	// least it needs: a saved position or a coverage report with no hole, and no
	// notice or open gap on the stream.
	const proven = new Set([
		...positions.flatMap((s) =>
			streamsCheckpointedBy(s, run.requested.keys(), input),
		),
		...reports.map((r) => r.stream),
	]);
	const incomplete = new Set([
		...skips.map((s) => s.stream),
		...gaps
			.filter((g) => g.status === "pending" && isOpen(g))
			.map((g) => g.stream),
		...reports
			.filter((r) => hasUncoveredInventory({ ...r }))
			.map((r) => r.stream),
	]);
	const complete = [...run.requested.keys()].filter(
		(s) => proven.has(s) && !incomplete.has(s) && !incomplete.has(undefined),
	);
	return { complete, positions, replaced: [], rows: true };
}

/**
 * The desktop app before 0.20.0. Nothing of a failed sync is stored. Any notice costs its
 * stream the position, and a full refresh replaces every stream without one
 * (`checkpoints_for_commit`, `snapshot_reset_streams`, `stage_succeeded_run`).
 */
function decideDesktop(run: SyncRun): Kept {
	if (run.done.status !== "succeeded") return NOTHING;
	if (ofType(run, "DETAIL_GAP").some((gap) => !desktopTakesGap({ ...gap })))
		return NOTHING;
	const skips = ofType(run, "SKIP_RESULT");
	const skipped = new Set(skips.map((s) => s.stream));
	const unskipped = (streams: Iterable<string>): string[] =>
		skips.some((s) => !s.stream)
			? []
			: [...streams].filter((s) => !skipped.has(s));
	const complete = unskipped(run.requested.keys());
	return {
		complete,
		positions: unskipped(staged(run)),
		replaced: run.fullRefresh ? complete : [],
		rows: true,
	};
}

/**
 * The phone host. Its position rule and its whole-stream proof are this
 * repository's own classes, so they are used here, not copied. The order of
 * calls is `runOnPageShim`'s (scripts/pageshim/runtime.ts).
 */
function decidePhone(run: SyncRun): Kept {
	if (run.done.threw) return { ...NOTHING, rows: true };
	const outcome = new CollectionOutcome("", run.requested.keys());
	const coverage = new StreamCoverageObserver(run.requested);
	for (const message of run.messages) {
		coverage.observe(message);
		if (message.type === "RECORD") outcome.record(message.stream);
		else if (message.type === "STATE")
			outcome.checkpoint(message.stream, message.cursor);
		else if (message.type === "SKIP_RESULT") outcome.skip({ ...message });
		else if (message.type === "DETAIL_COVERAGE")
			outcome.coverage({ ...message });
		else if (message.type === "DETAIL_GAP") outcome.detailGap(message.stream);
	}
	const withheld = run.withheldAtOrAfterUntil;
	const { streams } = outcome.finalize(new Set(), withheld);
	const inventories = new Set(
		run.manifest
			.filter((s) => s.coverage_strategy === "full_inventory")
			.map((s) => s.name),
	);
	return {
		complete: streams.filter((s) => !s.partial).map((s) => s.stream),
		positions: streams.filter((s) => s.checkpoint).map((s) => s.stream),
		replaced: run.fullRefresh
			? coverage.finish(withheld).covered.filter((s) => inventories.has(s))
			: [],
		rows: true,
	};
}

export const server: Host = {
	name: "server",
	carriesDeletions: true,
	tellsMode: true,
	fullRefreshGetsState: true,
	firstSyncIsFullRefresh: true,
	storedGapReasons: SERVER_GAP_REASONS,
	conditionalRecords: true,
	decide: decideServer,
};

export const desktop: Host = {
	name: "desktop",
	carriesDeletions: true,
	tellsMode: true,
	fullRefreshGetsState: false,
	firstSyncIsFullRefresh: false,
	storedGapReasons: new Set(),
	conditionalRecords: false,
	decide: decideDesktop,
};

export const phone: Host = {
	name: "phone",
	carriesDeletions: false,
	tellsMode: false,
	fullRefreshGetsState: false,
	firstSyncIsFullRefresh: false,
	storedGapReasons: new Set(),
	conditionalRecords: false,
	decide: decidePhone,
};

export const HOSTS: readonly Host[] = [server, desktop, phone];
