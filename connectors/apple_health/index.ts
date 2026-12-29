#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Apple Health Connector: an import of the export the Health app makes.
 *
 * The owner opens Health on their iPhone, taps their picture and chooses
 * "Export All Health Data", then uploads the `export.zip`, or the
 * `export.xml` inside it, through the console's manual-upload flow, or places
 * it under APPLE_HEALTH_EXPORT_DIR (default ~/.pdpp/imports/apple_health/).
 * Apple offers no cloud API for Health data; HealthKit is reachable only from
 * an app on the device that holds it, so the export is the only route to the
 * data off the device.
 *
 * No network request is made and only the `filesystem` binding is declared,
 * so the reachability probe and the mock-mutation check report UNKNOWN by
 * design: there is no endpoint to probe and no request path to mutate. See
 * the exemption rule in packages/polyfill-connectors/CONNECTOR-CHECKLIST.md.
 *
 * Each Record goes to the stream of its type's health area (areas.ts), so an
 * owner can share sleep without sharing reproductive health; workouts have a
 * stream of their own, and coverage_diagnostics one receipt per data stream.
 * The XML is scanned as a stream and never held whole, and an uploaded `.zip`
 * is streamed to disk (uploads.ts, which also chooses the upload read).
 *
 * Not collected: device and application names, free-form record metadata,
 * workout weather, GPS routes, and the `<Me>` element's date of birth, blood
 * type and biological sex; schemas.ts gives each reason. Route files are
 * counted, never parsed.
 */

import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMainModule, resourceSet } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	runConnector,
	type CollectContext,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	isOutsideTimeRange,
	parseIsoInstant,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	HEALTH_AREA_STREAMS,
	healthAreaOf,
	isListedHealthType,
} from "./areas.ts";
import { IdentityTable } from "./identity-table.ts";
import {
	APPLE_HEALTH_PENDING_TAG_RE,
	buildHealthRecord,
	buildWorkoutEvent,
	buildWorkoutRecord,
	buildWorkoutStatistics,
	detachedAttrs,
	hashId,
	isoDate,
	isTotalStatistic,
	isUntypedFigure,
	MAX_PENDING_TAG_BYTES,
	MAX_TRACKED_CHILDREN_PER_ELEMENT,
	newElementGaps,
	newGapCounts,
	nextTag,
	noteField,
	parseAttrs,
	ScanBuffer,
	type ScannedTag,
	sniffLeadingAttrs,
	tallyUnconvertibleUnit,
	tallyUnrecognizedType,
	wasUserEnteredEntry,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	AppleHealthAttrs,
	AppleHealthCoverageReason,
	AppleHealthElement,
	AppleHealthGapCounts,
	AppleHealthProvenance,
	CoverageDiagnosticOut,
	HealthRecordOut,
	StreamParseArgs,
	WorkoutRecordOut,
} from "./types.ts";
import {
	MAX_UPLOADS,
	resolveUploadedExport,
	UPLOAD_LIMITS,
} from "./uploads.ts";

// Streaming buffer size — 64 KB balances memory and syscalls on large exports.
const READ_BUFFER_SIZE = 65_536;
// Emit a PROGRESS every N events so operators see progress on multi-GB exports.
const PROGRESS_INTERVAL_EVENTS = 10_000;
/**
 * Duplicate suppression remembers each stream's identities in one of two
 * fixed tables (identity-table.ts): one shared by the thirteen health-area
 * streams, one reserved for workouts. Memory is bounded by the budgets, not
 * the stream count: a table per stream, each able to hold the budget, would
 * cost thirteen times as much, while a shared one costs the same whichever
 * streams spend it. Workouts have their own because records precede them in
 * an export and could spend a shared budget before the first workout is
 * checked. The worst case, both spent, is measured against the bound by the
 * identity-budget test in index.test.ts.
 *
 * Past its budget a stream still emits every record, so a later copy of an
 * identity it could not remember is re-sent under the same id and upserted,
 * and its receipt lists duplicates_discarded under fields_unavailable, since
 * that count is then a floor.
 */
const MAX_REMEMBERED_RECORD_IDS = 400_000;
const MAX_REMEMBERED_WORKOUT_IDS = 100_000;

/** Why an import read nothing, or only a part: the reasons of its notices. */
type ImportSkipReason = Extract<
	AppleHealthCoverageReason,
	| "awaiting_upload"
	| "collection_interrupted"
	| "export_extraction_failed"
	| "newer_upload_too_large"
	| "records_unreadable"
	| "source_unreadable"
>;
const IMPORT_SKIP_REASON: Record<ImportSkipReason, string> = {
	awaiting_upload: "awaiting_upload",
	collection_interrupted: "collection_interrupted",
	export_extraction_failed: "export_extraction_failed",
	newer_upload_too_large: "newer_upload_too_large",
	records_unreadable: "records_unreadable",
	source_unreadable: "source_unreadable",
};

/** Every data stream, in the order the manifest declares them; each gets its own receipt. */
const DATA_STREAMS = [...HEALTH_AREA_STREAMS, "workouts"] as const;
const COVERAGE_STREAM = "coverage_diagnostics";
// A character XML does not count as whitespace (XML 1.0 production S).
const XML_NON_WHITESPACE_RE = /[^\t\n\r ]/;

function newElement(
	tag: "Record" | "Workout",
	attrs: AppleHealthAttrs,
): AppleHealthElement {
	return {
		tag,
		attrs,
		metadata: [],
		pending: newElementGaps(),
		unreadable: false,
		workoutEvents: [],
		workoutStatistics: [],
		activityStatistics: [],
		statisticsIncomplete: false,
	};
}

/** Attach a nested MetadataEntry/WorkoutEvent/WorkoutStatistics child to whichever Record/Workout is currently open. WorkoutRoute (GPS geometry) is counted in `gaps`, never captured. */
function attachChild(
	current: AppleHealthElement,
	openTag: string,
	attrString: string | null,
	gaps: AppleHealthGapCounts,
): void {
	if (openTag === "WorkoutRoute") {
		gaps.workoutRoutesUncaptured += 1;
		return;
	}
	const attrs = parseAttrs(attrString);
	if (attrs === null) {
		// A child that could not be decoded is dropped, and the field it would
		// have filled is named on the parent's receipt if the parent is emitted.
		// A lost statistic may be one a workout total needs.
		gaps.malformedElementsSkipped += 1;
		const field = UNDECODABLE_CHILD_FIELD[`${current.tag}/${openTag}`];
		if (field) {
			noteField(current.pending, field);
		}
		current.statisticsIncomplete ||= openTag === "WorkoutStatistics";
		return;
	}
	if (openTag === "MetadataEntry" && attrs.key !== undefined) {
		// Only HKWasUserEntered is published, so only its first entry is kept:
		// others kept up to a cap could crowd it out and turn was_user_entered
		// null, and every copy kept would grow without bound.
		if (attrs.key === "HKWasUserEntered" && current.metadata.length === 0) {
			current.metadata.push(wasUserEnteredEntry(attrs.value));
		}
		return;
	}
	// Capped as each child is attached, so a list never grows past the cap in
	// memory; the element's gaps name the list that was cut.
	if (openTag === "WorkoutEvent") {
		if (current.workoutEvents.length >= MAX_TRACKED_CHILDREN_PER_ELEMENT) {
			current.pending.eventsTruncated += 1;
			return;
		}
		current.workoutEvents.push(buildWorkoutEvent(attrs, current.pending));
	} else if (openTag === "WorkoutStatistics") {
		if (current.workoutStatistics.length >= MAX_TRACKED_CHILDREN_PER_ELEMENT) {
			current.pending.statisticsTruncated += 1;
			return;
		}
		current.statisticsIncomplete ||= isUntypedFigure(attrs);
		// Bounded at parse time: unknown attributes are dropped here rather than
		// forwarded onto a published stream.
		current.workoutStatistics.push(
			buildWorkoutStatistics(attrs, current.pending),
		);
	}
}

/**
 * Keep aside a statistic from inside one of the workout's WorkoutActivity
 * children if a workout total may need it: one of distance or active energy,
 * for a workout with no statistic of that kind of its own (workoutTotal in
 * parsers.ts). Nothing else an activity holds is kept. A statistic that
 * cannot be kept, or that states a figure but no type, marks the rest
 * incomplete, so no total is summed short.
 */
function attachActivityChild(
	current: AppleHealthElement,
	openTag: string,
	attrString: string | null,
	gaps: AppleHealthGapCounts,
): void {
	if (openTag !== "WorkoutStatistics") {
		return;
	}
	const attrs = parseAttrs(attrString);
	if (attrs === null) {
		gaps.malformedElementsSkipped += 1;
		current.statisticsIncomplete = true;
		return;
	}
	if (isUntypedFigure(attrs)) {
		current.statisticsIncomplete = true;
		return;
	}
	const statistic = buildWorkoutStatistics(attrs);
	if (!isTotalStatistic(statistic.type)) {
		return;
	}
	if (current.activityStatistics.length >= MAX_TRACKED_CHILDREN_PER_ELEMENT) {
		current.statisticsIncomplete = true;
		return;
	}
	current.activityStatistics.push(statistic);
}

/**
 * The published field an undecodable child would have filled, by parent and
 * child. A MetadataEntry under a Record may have been HKWasUserEntered; one
 * under a Workout feeds nothing published.
 */
const UNDECODABLE_CHILD_FIELD: Readonly<Record<string, string>> = {
	"Record/MetadataEntry": "was_user_entered",
	"Workout/WorkoutEvent": "events",
	"Workout/WorkoutStatistics": "statistics",
};

/**
 * Count a Record or Workout whose open tag could not be decoded. Its stream's
 * receipt is charged only if the reader would have received it, the same test
 * a dropped oversized element gets; what that needs is read from the raw tag,
 * since a startDate never needs a character reference.
 */
function countUndecodable(
	kind: "Record" | "Workout",
	attrString: string,
	gaps: AppleHealthGapCounts,
	chargeUnreadable: StreamParseArgs["chargeUnreadable"],
): void {
	gaps.malformedElementsSkipped += 1;
	chargeUnreadable(kind, `<${kind}${attrString}`);
}

/** Mutable scan state threaded through one streamParse pass. */
interface ScanState {
	/**
	 * How many WorkoutActivity elements are open inside the current Workout.
	 * While any is, children belong to the activity and are not the
	 * workout's; see attachActivityChild.
	 */
	activityDepth: number;
	/** Whether </HealthData> has been read. */
	closed: boolean;
	current: AppleHealthElement | null;
	/**
	 * A WorkoutActivity under the current Workout, dropped as oversized, whose
	 * tag is still being read to the next '<': whether its first '>' has been
	 * read and whether a '/' came before it, whether the text before that '>'
	 * so far ends with a '/', and whether anything but whitespace has followed
	 * it. Null when none is.
	 */
	droppedActivity: {
		ended: boolean;
		selfClosing: boolean;
		slash: boolean;
		unclear: boolean;
	} | null;
	recordCount: number;
	workoutCount: number;
}

/** Close out `state.current` on its matching `</Record>`/`</Workout>`, emitting the assembled element. */
async function handleCloseTag(
	closeTag: "Record" | "Workout",
	state: ScanState,
	onRecord: StreamParseArgs["onRecord"],
	onWorkout: StreamParseArgs["onWorkout"],
): Promise<void> {
	if (!(state.current && state.current.tag === closeTag)) {
		return;
	}
	if (state.current.unreadable) {
		// Already counted when it opened.
	} else if (closeTag === "Record") {
		await onRecord(state.current);
		state.recordCount += 1;
	} else {
		await onWorkout(state.current);
		state.workoutCount += 1;
	}
	state.current = null;
	state.activityDepth = 0;
}

/** Handle a Record/Workout open tag: emit immediately if self-closing, otherwise open a span for nested children. */
async function handleTopLevelOpenTag(
	openTag: "Record" | "Workout",
	attrs: AppleHealthAttrs,
	selfClose: string,
	state: ScanState,
	onRecord: StreamParseArgs["onRecord"],
	onWorkout: StreamParseArgs["onWorkout"],
): Promise<void> {
	if (selfClose !== "/") {
		// Non-self-closing: children (MetadataEntry/WorkoutEvent/
		// WorkoutStatistics) arrive before the matching close tag, perhaps many
		// chunks later, so its attributes are held as detached copies.
		state.current = newElement(openTag, detachedAttrs(attrs));
		state.activityDepth = 0;
		return;
	}
	if (openTag === "Record") {
		await onRecord(newElement("Record", attrs));
		state.recordCount += 1;
	} else {
		await onWorkout(newElement("Workout", attrs));
		state.workoutCount += 1;
	}
}

/** Handle one tag against the running scan state, emitting a completed Record/Workout when its span closes. */
async function handleTagMatch(
	tag: ScannedTag,
	state: ScanState,
	gaps: AppleHealthGapCounts,
	onRecord: StreamParseArgs["onRecord"],
	onWorkout: StreamParseArgs["onWorkout"],
	chargeUnreadable: StreamParseArgs["chargeUnreadable"],
): Promise<void> {
	const { open: openTag, attrs: attrString, close: closeTag } = tag;
	const selfClose = tag.selfClosing ? "/" : "";
	if (closeTag === "HealthData") {
		state.closed = true;
		return;
	}
	if (closeTag === "WorkoutActivity") {
		state.activityDepth = Math.max(0, state.activityDepth - 1);
		return;
	}
	if (closeTag === "Record" || closeTag === "Workout") {
		await handleCloseTag(closeTag, state, onRecord, onWorkout);
		return;
	}
	if (openTag === "ActivitySummary") {
		gaps.activitySummariesUncaptured += 1;
		return;
	}
	if (openTag === "WorkoutActivity") {
		// iOS 16 and later nest a WorkoutActivity in a Workout, with children
		// of its own that are not the workout's: attached, a single-activity
		// workout's markers and statistics would count twice. Only statistics a
		// total may need are kept aside (attachActivityChild).
		if (selfClose !== "/" && state.current?.tag === "Workout") {
			state.activityDepth += 1;
		}
		return;
	}
	if (openTag === "Record" || openTag === "Workout") {
		const attrs = parseAttrs(attrString);
		if (attrs === null) {
			countUndecodable(openTag, attrString ?? "", gaps, chargeUnreadable);
			if (selfClose !== "/") {
				state.current = { ...newElement(openTag, {}), unreadable: true };
				state.activityDepth = 0;
			}
			return;
		}
		await handleTopLevelOpenTag(
			openTag,
			attrs,
			selfClose ?? "",
			state,
			onRecord,
			onWorkout,
		);
		return;
	}
	if (state.current && openTag) {
		if (state.activityDepth === 0) {
			attachChild(state.current, openTag, attrString, gaps);
		} else {
			attachActivityChild(state.current, openTag, attrString, gaps);
		}
	}
}

/**
 * Read on through the rest of a dropped WorkoutActivity's tag, which runs to
 * the next '<'. Only one not closed by `/>` has children to come, so only
 * that one opens an activity, as for one that is read.
 *
 * Apple writes only whitespace between a tag and the next. Anything else
 * after the first '>' leaves the tag's end unknown, as text may hold a '>'
 * and so may a value: the activity state is then left as it was, and the
 * workout's totals are marked incomplete rather than summed from statistics
 * that may be misfiled.
 */
function skipDroppedActivity(text: string, state: ScanState): void {
	const dropped = state.droppedActivity;
	if (dropped === null) {
		return;
	}
	const next = text.indexOf("<");
	const rest = next === -1 ? text : text.slice(0, next);
	let after = 0;
	if (!dropped.ended) {
		const end = rest.indexOf(">");
		if (end !== -1) {
			dropped.ended = true;
			dropped.selfClosing = end === 0 ? dropped.slash : rest[end - 1] === "/";
			after = end + 1;
		} else if (rest.length > 0) {
			dropped.slash = rest.endsWith("/");
		}
	}
	dropped.unclear ||=
		dropped.ended && XML_NON_WHITESPACE_RE.test(rest.slice(after));
	if (next !== -1) {
		if (dropped.unclear && state.current) {
			state.current.statisticsIncomplete = true;
		} else if (!dropped.selfClosing) {
			state.activityDepth += 1;
		}
		state.droppedActivity = null;
	}
}

/**
 * Walk Record and Workout tags, their children and their close tags in
 * document order across chunk boundaries. Apple nests neither Record nor
 * Workout in the other, so the one element open is context enough to
 * attribute a child, and no tree is built. Returns whether the document is
 * truncated: a file that stops before its end is an interrupted copy, with a
 * different next action from an export that held nothing.
 */
async function streamParse({
	path,
	onRecord,
	onWorkout,
	onProgress,
	gaps,
	chargeUnreadable,
}: StreamParseArgs): Promise<{ truncated: boolean }> {
	// Async iteration pauses the stream between awaits, so no chunk is lost to
	// an async handler.
	const stream = createReadStream(path, { highWaterMark: READ_BUFFER_SIZE });
	const pending = new ScanBuffer();
	const state: ScanState = {
		activityDepth: 0,
		closed: false,
		current: null,
		droppedActivity: null,
		recordCount: 0,
		workoutCount: 0,
	};
	const scan = async (): Promise<void> => {
		const text = pending.text();
		skipDroppedActivity(text, state);
		let at = 0;
		for (let tag = nextTag(text, at); tag !== null; tag = nextTag(text, at)) {
			await handleTagMatch(
				tag,
				state,
				gaps,
				onRecord,
				onWorkout,
				chargeUnreadable,
			);
			at = tag.end;
		}
		// Keep from the last '<': no tag can start before it, as XML forbids a
		// raw '<' in an attribute value. Otherwise a long run of elements the
		// scanner ignores, such as a GPS route's thousands of <Location>s, would
		// accumulate in memory. This reads tag-shaped text, not XML: comments,
		// CDATA and processing instructions, which Apple's export does not use,
		// are not understood, and Record-shaped text inside one would be read.
		pending.keep(text, at);
	};
	for await (const chunk of stream as AsyncIterable<Buffer>) {
		if (!pending.push(chunk)) {
			continue;
		}
		await scan();
		if (pending.bytes > MAX_PENDING_TAG_BYTES) {
			// An element still open at the ceiling. Throwing would end the run
			// after a partial emit with no receipt, so it is dropped and counted
			// where the element would have been published, and scanning resumes
			// at the next tag. The tail begins at a '<', so its head names it.
			const head = pending.head();
			const kind = APPLE_HEALTH_PENDING_TAG_RE.exec(head)?.[1];
			const parent = state.current;
			if (kind === "Record" || kind === "Workout") {
				// Charged only if the reader would have received it, the test a
				// record that is read passes; otherwise a drop dated outside the
				// window would degrade a window covered in full.
				if (!chargeUnreadable(kind, head)) {
					gaps.oversizedOutOfScopeSkipped += 1;
				} else if (kind === "Record") {
					gaps.oversizedRecordsSkipped += 1;
				} else {
					gaps.oversizedWorkoutsSkipped += 1;
				}
			} else if (kind === "WorkoutActivity" && parent?.tag === "Workout") {
				// Its children, read after it, are still the activity's and never
				// the workout's, as for one that is read. Whether it has any is
				// known once its tag's end arrives (skipDroppedActivity).
				gaps.oversizedOtherSkipped += 1;
				state.droppedActivity = {
					ended: false,
					selfClosing: false,
					slash: pending.endsWithSlash(),
					unclear: false,
				};
			} else if (state.activityDepth > 0) {
				// A child of a WorkoutActivity, which is never published. A lost
				// statistic may be one a workout total needs, so no total is
				// summed from the activities without it.
				gaps.oversizedOtherSkipped += 1;
				if (kind === "WorkoutStatistics" && parent) {
					parent.statisticsIncomplete = true;
				}
			} else if (kind === "MetadataEntry" && parent?.tag === "Record") {
				// A child is held on its parent and reaches a receipt only if the
				// parent is emitted, like any other gap in that record.
				parent.pending.oversizedMetadata += 1;
			} else if (kind === "WorkoutEvent" && parent?.tag === "Workout") {
				parent.pending.oversizedEvents += 1;
			} else if (kind === "WorkoutStatistics" && parent?.tag === "Workout") {
				parent.pending.oversizedStatistics += 1;
			} else {
				// A MetadataEntry under a Workout, a route, or an element this
				// connector never publishes. Nothing a reader would have received
				// was lost, so it goes in the gap summary and no receipt.
				gaps.oversizedOtherSkipped += 1;
			}
			pending.clear();
		}
		const total = state.recordCount + state.workoutCount;
		if (total > 0 && total % PROGRESS_INTERVAL_EVENTS === 0) {
			await onProgress(state.recordCount, state.workoutCount);
		}
	}
	// Whatever arrived since the last scan.
	await scan();
	await onProgress(state.recordCount, state.workoutCount);
	// Truncated when a Record or Workout is still open, the tail is a tag with
	// no '>', or </HealthData> was never read. The first alone would call a
	// file cut between two self-closing Records complete.
	const partialTag = pending.bytes > 0 && !pending.hasClose();
	return {
		truncated: state.current !== null || partialTag || !state.closed,
	};
}

/** Per-stream tally, mutated across callbacks. */
interface StreamRef {
	/** Emitted, after the requested time range AND schema validation. */
	emitted: number;
	/** Built and in range, but rejected by the schema, so never emitted. */
	failedValidation: number;
	/** Dropped because an identical record had already been seen this run. */
	duplicates: number;
	differingDuplicates: number;
	/** Earliest and latest start_date actually emitted. */
	coveredFrom: string | undefined;
	coveredTo: string | undefined;
	/**
	 * Earliest start_date of any readable element of this stream in the export,
	 * before the requested window or resource list is applied. Whether the
	 * export reaches back to the requested start is a fact about the export,
	 * not about what the window let through.
	 */
	earliestSeen: string | undefined;
	/** Published fields left null or cut short on at least one EMITTED record. */
	fieldsUnavailable: Set<string>;
	/**
	 * Elements of this stream that could not be read at all: no parseable
	 * start date, too large to read, or an attribute that could not be
	 * decoded. The latter two only when the reader would have received them,
	 * and none under a resource list (see chargeUnreadable).
	 */
	unreadable: number;
	/**
	 * A Record whose type could not be read may belong here. Its receipt is
	 * `other`'s, but this stream may lack it too.
	 */
	mayLackUntyped: boolean;
	/**
	 * This stream met a new identity after its identity budget was spent. That
	 * identity was not remembered, so a later copy of it is emitted and the
	 * stream's duplicates count is a floor; its receipt says so.
	 */
	duplicateCapReached: boolean;
	/**
	 * Emitted records whose type the area table does not list. They belong to
	 * `other`, so only its count can be non-zero.
	 */
	typeUnrecognized: number;
}

function newStreamRef(): StreamRef {
	return {
		emitted: 0,
		failedValidation: 0,
		duplicates: 0,
		differingDuplicates: 0,
		coveredFrom: undefined,
		coveredTo: undefined,
		earliestSeen: undefined,
		fieldsUnavailable: new Set(),
		unreadable: 0,
		mayLackUntyped: false,
		duplicateCapReached: false,
		typeUnrecognized: 0,
	};
}

type TimeRange = NonNullable<StreamScope["time_range"]>;

function rangeOf(scope: StreamScope | undefined): TimeRange {
	return scope?.time_range ?? {};
}

/**
 * Whether a record falls inside the window the runtime applies, so a receipt
 * counts what the runtime keeps. It is the runtime's own test, instants
 * compared with `until` exclusive (Collection Profile §5.1); any divergence
 * would set the receipt against the records.
 */
function withinRange(startDate: string, range: TimeRange): boolean {
	return !isOutsideTimeRange(range, startDate, "date-time");
}

function noteSeen(ref: StreamRef, startDate: string): void {
	if (ref.earliestSeen === undefined || startDate < ref.earliestSeen) {
		ref.earliestSeen = startDate;
	}
}

/** One requested data stream: what was asked of it and what it has done. */
interface Lane {
	/** The table remembering this stream's identities, on the budget it draws on. */
	identities: IdentityTable;
	range: TimeRange;
	ref: StreamRef;
	/**
	 * The runtime's resource filter for this stream, built with its own
	 * helper, or null for everything. The runtime drops records not asked for
	 * inside emitRecord, so the receipt applies the same filter first.
	 */
	resources: ReadonlySet<string> | null;
	/** This stream's tag in its table: its place in DATA_STREAMS, from 1. */
	tag: number;
}

type DataStream = (typeof DATA_STREAMS)[number];

/** A saved date is evidence of a complete ordinary import, not a row cursor. */
function savedExportDate(
	state: Record<string, unknown> | undefined,
	stream: DataStream,
): string | undefined {
	const saved = state?.[stream];
	if (!saved || typeof saved !== "object" || !("exported_at" in saved)) return;
	const value = saved.exported_at;
	if (typeof value !== "string") return;
	const timestamp = Date.parse(value);
	if (Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value)
		return value;
	return undefined;
}

/** A lane for each requested data stream, and none for any other. */
function buildLanes(
	requested: ReadonlyMap<string, StreamScope>,
): Map<DataStream, Lane> {
	// The area streams share one table and workouts have their own (see
	// MAX_REMEMBERED_RECORD_IDS).
	const areaIdentities = new IdentityTable(MAX_REMEMBERED_RECORD_IDS);
	const workoutIdentities = new IdentityTable(MAX_REMEMBERED_WORKOUT_IDS);
	const lanes = new Map<DataStream, Lane>();
	for (const [index, stream] of DATA_STREAMS.entries()) {
		if (requested.has(stream)) {
			const scope = requested.get(stream);
			lanes.set(stream, {
				identities: stream === "workouts" ? workoutIdentities : areaIdentities,
				range: rangeOf(scope),
				ref: newStreamRef(),
				resources: resourceSet(scope),
				tag: index + 1,
			});
		}
	}
	return lanes;
}

/** Remember the identity of a record the reader is receiving. Bounded; stops remembering rather than growing without limit. */
function remember(lane: Lane, id: string, measurementHash: string): void {
	if (!lane.identities.add(lane.tag, id, measurementHash)) {
		// Past the budget: a later copy of this identity will be emitted, so
		// the receipt says its duplicate count is a floor.
		lane.ref.duplicateCapReached = true;
	}
}

/** What every handler needs for one run. */
interface RunContext {
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>;
	gaps: AppleHealthGapCounts;
	lanes: ReadonlyMap<DataStream, Lane>;
	provenance: AppleHealthProvenance;
}

/** Route a Record to the stream of its health area (see areas.ts), if that stream was requested. */
async function handleRecord(
	el: AppleHealthElement,
	run: RunContext,
): Promise<void> {
	const stream = healthAreaOf(el.attrs.type);
	const lane = run.lanes.get(stream);
	if (!lane) {
		return;
	}
	const rec = buildHealthRecord(el, run.gaps, run.provenance);
	if (!rec) {
		chargeUnreadable(lane);
		return;
	}
	const emitted = await admit(stream, el, rec, lane, run);
	// Counted once delivered, like everything else on a receipt: a type no
	// area claims still arrives, on other, and the owner can see how many.
	if (emitted && !isListedHealthType(el.attrs.type)) {
		lane.ref.typeUnrecognized += 1;
		tallyUnrecognizedType(el.attrs.type, run.gaps);
	}
}

async function handleWorkout(
	el: AppleHealthElement,
	run: RunContext,
): Promise<void> {
	const lane = run.lanes.get("workouts");
	if (!lane) {
		return;
	}
	const rec = buildWorkoutRecord(el, run.gaps, run.provenance);
	if (!rec) {
		chargeUnreadable(lane);
		return;
	}
	await admit("workouts", el, rec, lane, run);
}

/**
 * Count an element of this stream that could not be read, on its receipt;
 * not under a resource list, where an element with no id cannot be matched
 * to one the host asked for. Returns whether it was charged.
 */
function chargeUnreadable(lane: Lane): boolean {
	if (lane.resources !== null) {
		return false;
	}
	lane.ref.unreadable += 1;
	return true;
}

/**
 * Charge a Record or Workout that could not be read to its stream, if the
 * reader would have received it (StreamParseArgs.chargeUnreadable). A Record
 * whose type cannot be read is charged to `other`, as an unlisted type is,
 * so one receipt states the loss rather than none or all of them.
 */
function chargeUnreadableElement(
	lanes: ReadonlyMap<DataStream, Lane>,
	kind: "Record" | "Workout",
	head: string,
): boolean {
	const { startDate, type } = sniffLeadingAttrs(head);
	const startIso = startDate === undefined ? null : isoDate(startDate);
	const asked = (lane: Lane): boolean =>
		startIso === null || withinRange(startIso, lane.range);
	// Apple's types have no "&", so one in it is part of the damage.
	if (kind === "Record" && (type === undefined || type.includes("&"))) {
		for (const [stream, lane] of lanes) {
			if (stream !== "workouts" && asked(lane)) lane.ref.mayLackUntyped = true;
		}
	}
	const lane = lanes.get(kind === "Record" ? healthAreaOf(type) : "workouts");
	if (!lane || !asked(lane)) {
		return false;
	}
	return chargeUnreadable(lane);
}

/** Compare actual retained measurements, not devices or presentation metadata. */
function measurementFingerprint(
	rec: HealthRecordOut | WorkoutRecordOut,
): string {
	if ("value" in rec)
		return hashId(JSON.stringify([rec.value ?? rec.value_raw, rec.unit]));
	const statistics =
		rec.statistics
			?.map((s) =>
				JSON.stringify([
					s.type,
					s.unit,
					s.average,
					s.maximum,
					s.minimum,
					s.sum,
				]),
			)
			.sort() ?? null;
	return hashId(
		JSON.stringify([
			rec.duration_minutes,
			rec.total_distance_km,
			rec.total_energy_burned_kcal,
			statistics,
		]),
	);
}

/**
 * Emit a built record if the reader is to receive it, and account for it on
 * the receipt only then. Window and resource list come first, since they
 * decide whether the reader receives it; identity and schema are judged only
 * for records it does, so no count or gap on the receipt comes from a record
 * the reader does not hold. The identity is remembered last, once the schema
 * accepts the record, so a rejected one spends no budget and makes no later
 * copy a duplicate. Returns whether the record was emitted.
 */
async function admit(
	stream: string,
	el: AppleHealthElement,
	rec: HealthRecordOut | WorkoutRecordOut,
	lane: Lane,
	run: RunContext,
): Promise<boolean> {
	const { ref, range, resources } = lane;
	const { gaps, emitRecord } = run;
	noteSeen(ref, rec.start_date);
	// Not asked for: the runtime would drop it inside emitRecord.
	const outOfScope =
		!withinRange(rec.start_date, range) ||
		(resources !== null && !resources.has(rec.id));
	if (outOfScope) {
		settleNotEmitted(el, gaps);
		return false;
	}
	const measurementHash = measurementFingerprint(rec);
	if (lane.identities.has(lane.tag, rec.id)) {
		if (lane.identities.differs(lane.tag, rec.id, measurementHash))
			ref.differingDuplicates += 1;
		ref.duplicates += 1;
		gaps.duplicatesDiscarded += 1;
		settleNotEmitted(el, gaps);
		return false;
	}
	// Validated before it is counted: the runtime turns a failure into a
	// SKIP_RESULT, not a RECORD.
	if (!validateRecord(stream, { ...rec }).ok) {
		ref.failedValidation += 1;
		gaps.invalidEntriesSkipped += 1;
		settleNotEmitted(el, gaps);
		return false;
	}
	remember(lane, rec.id, measurementHash);
	ref.emitted += 1;
	ref.coveredFrom =
		ref.coveredFrom === undefined || rec.start_date < ref.coveredFrom
			? rec.start_date
			: ref.coveredFrom;
	ref.coveredTo =
		ref.coveredTo === undefined || rec.start_date > ref.coveredTo
			? rec.start_date
			: ref.coveredTo;
	settleEmitted(el, ref, gaps);
	await emitRecord(stream, { ...rec });
	return true;
}

/** Charge an emitted element's gaps to its stream's receipt and the gap summary. */
function settleEmitted(
	el: AppleHealthElement,
	ref: StreamRef,
	gaps: AppleHealthGapCounts,
): void {
	const p = el.pending;
	for (const field of p.fields) {
		ref.fieldsUnavailable.add(field);
	}
	if (p.fields.includes("value")) {
		gaps.emptyValues += 1;
	}
	for (const { field, unit } of p.units) {
		tallyUnconvertibleUnit(unit, gaps);
		ref.fieldsUnavailable.add(field);
	}
	if (p.oversizedMetadata > 0) {
		// The entry that would have said so could not be read, so
		// was_user_entered may be null where the export had a value.
		ref.fieldsUnavailable.add("was_user_entered");
	}
	if (p.eventsTruncated > 0 || p.oversizedEvents > 0) {
		ref.fieldsUnavailable.add("events");
	}
	if (p.statisticsTruncated > 0 || p.oversizedStatistics > 0) {
		ref.fieldsUnavailable.add("statistics");
	}
	gaps.oversizedRecordMetadataSkipped += p.oversizedMetadata;
	gaps.oversizedWorkoutEventsSkipped += p.oversizedEvents;
	gaps.oversizedWorkoutStatisticsSkipped += p.oversizedStatistics;
	gaps.workoutEventsTruncated += p.eventsTruncated;
	gaps.workoutStatisticsTruncated += p.statisticsTruncated;
}

/**
 * An element that was not emitted costs no receipt anything. A child dropped
 * as oversized from it stays visible in the gap summary as out of scope.
 */
function settleNotEmitted(
	el: AppleHealthElement,
	gaps: AppleHealthGapCounts,
): void {
	const p = el.pending;
	gaps.oversizedOutOfScopeSkipped +=
		p.oversizedMetadata + p.oversizedEvents + p.oversizedStatistics;
}

/** `n` with the word for one or for many of it. */
function noun(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

/**
 * Report the gap tally: one plain owner line on PROGRESS, the raw tally as a
 * diagnostic. Never silent: an empty tally still reports, and an export that
 * ended early says so first, since its receipts say collection_interrupted.
 */
async function reportGapSummary(
	gaps: AppleHealthGapCounts,
	truncated: boolean,
	progress: (message: string) => Promise<void>,
): Promise<void> {
	const tally = (counts: Map<string, number>): string =>
		[...counts.entries()].map(([key, count]) => `${key}:${count}`).join(",");
	const oversized: Array<[string, number]> = [
		["records", gaps.oversizedRecordsSkipped],
		["workouts", gaps.oversizedWorkoutsSkipped],
		["record_metadata", gaps.oversizedRecordMetadataSkipped],
		["workout_events", gaps.oversizedWorkoutEventsSkipped],
		["workout_statistics", gaps.oversizedWorkoutStatisticsSkipped],
		["other", gaps.oversizedOtherSkipped],
		["out_of_scope", gaps.oversizedOutOfScopeSkipped],
	];
	const oversizedSkipped = oversized.filter(([, n]) => n > 0);
	connectorDiagnostic("apple_health", "gap_summary", {
		truncated,
		records_dropped_missing_start_date: gaps.recordsMissingStartDate,
		workouts_dropped_missing_start_date: gaps.workoutsMissingStartDate,
		unrecognized_record_types: tally(gaps.unrecognizedRecordTypes),
		unrecognized_records_of_unnamed_types: gaps.unrecognizedRecordsUnnamed,
		unconvertible_units: tally(gaps.unrecognizedUnits),
		unconvertible_quantities_of_unnamed_units: gaps.unrecognizedUnitsUnnamed,
		empty_values: gaps.emptyValues,
		malformed_elements_skipped: gaps.malformedElementsSkipped,
		invalid_entries_skipped: gaps.invalidEntriesSkipped,
		workout_routes_uncaptured: gaps.workoutRoutesUncaptured,
		activity_summaries_uncaptured: gaps.activitySummariesUncaptured,
		duplicates_discarded: gaps.duplicatesDiscarded,
		oversized_elements_skipped: oversizedSkipped
			.map(([kind, n]) => `${kind}:${n}`)
			.join(","),
		workout_events_truncated: gaps.workoutEventsTruncated,
		workout_statistics_truncated: gaps.workoutStatisticsTruncated,
	});
	const parts: string[] = [];
	const skipped: string[] = [];
	if (gaps.recordsMissingStartDate > 0) {
		skipped.push(noun(gaps.recordsMissingStartDate, "record", "records"));
	}
	if (gaps.workoutsMissingStartDate > 0) {
		skipped.push(noun(gaps.workoutsMissingStartDate, "workout", "workouts"));
	}
	if (skipped.length > 0) {
		parts.push(`Skipped ${skipped.join(" and ")} with no date`);
	}
	if (gaps.unrecognizedRecordTypes.size > 0) {
		const types = noun(
			gaps.unrecognizedRecordTypes.size,
			"record type",
			"record types",
		);
		parts.push(
			gaps.unrecognizedRecordsUnnamed > 0
				? `More than ${types} not supported yet`
				: `${types} not supported yet`,
		);
	}
	const unconvertible =
		[...gaps.unrecognizedUnits.values()].reduce((sum, n) => sum + n, 0) +
		gaps.unrecognizedUnitsUnnamed;
	if (unconvertible > 0) {
		parts.push(
			`${noun(unconvertible, "value", "values")} left out because ${unconvertible === 1 ? "its unit" : "their units"} could not be converted`,
		);
	}
	if (gaps.emptyValues > 0) {
		parts.push(
			`${noun(gaps.emptyValues, "record", "records")} with a blank value`,
		);
	}
	const unreadable = gaps.malformedElementsSkipped + gaps.invalidEntriesSkipped;
	if (unreadable > 0) {
		parts.push(`${noun(unreadable, "entry", "entries")} could not be read`);
	}
	if (gaps.workoutRoutesUncaptured > 0) {
		parts.push(
			`${noun(gaps.workoutRoutesUncaptured, "workout route", "workout routes")} not captured`,
		);
	}
	if (gaps.activitySummariesUncaptured > 0) {
		parts.push(
			`Activity rings (daily move, exercise and stand goals) for ${noun(gaps.activitySummariesUncaptured, "day", "days")} not included`,
		);
	}
	if (gaps.duplicatesDiscarded > 0) {
		parts.push(
			`${noun(gaps.duplicatesDiscarded, "duplicate", "duplicates")} left out`,
		);
	}
	const tooLarge = oversizedSkipped.reduce((sum, [, n]) => sum + n, 0);
	if (tooLarge > 0) {
		parts.push(
			`${noun(tooLarge, "entry", "entries")} too large to read ${tooLarge === 1 ? "was" : "were"} skipped`,
		);
	}
	const beyondLimit = [
		...(gaps.workoutEventsTruncated > 0
			? [noun(gaps.workoutEventsTruncated, "workout event", "workout events")]
			: []),
		...(gaps.workoutStatisticsTruncated > 0
			? [
					noun(
						gaps.workoutStatisticsTruncated,
						"workout statistic",
						"workout statistics",
					),
				]
			: []),
	];
	if (beyondLimit.length > 0) {
		parts.push(
			`${beyondLimit.join(" and ")} past the limit per workout left out`,
		);
	}
	if (truncated) {
		parts.unshift(
			"Your export file ended earlier than expected, so some records may be missing",
		);
	}
	await progress(
		parts.length === 0
			? "Everything you asked for in your export was read"
			: parts.join("; "),
	);
}

/**
 * Fields of this stream that this import left empty on a record it emitted
 * (see admit), each named by the gap that hit it, so a column of nulls is
 * never taken for readings never recorded.
 */
function fieldsUnavailable(
	ref: StreamRef,
	provenance: AppleHealthProvenance,
): string[] {
	const out: string[] = [];
	if (provenance.exported_at === null) {
		out.push("exported_at");
	}
	out.push(...[...ref.fieldsUnavailable].sort());
	if (ref.duplicateCapReached) {
		// The one entry naming a field of the receipt: its identity budget ran
		// out, so duplicates_discarded is a floor.
		out.push("duplicates_discarded");
	}
	return out;
}

/**
 * A requested window bound as the runtime applied it, in UTC, with every
 * significant fractional digit (three at least), so one instant has one
 * spelling: the receipt's id hashes it. The runtime refuses a stream whose
 * bound is not a date-time with an offset before collection begins, so only
 * those reach here. A bound whose UTC year leaves 0000-9999 has no RFC 3339
 * spelling, so it is null, as no bound is.
 */
function requestedBound(value: string | undefined): string | null {
	const instant = value ? parseIsoInstant(value) : null;
	if (instant === null) {
		return null;
	}
	const utc = new Date(instant.second);
	const year = utc.getUTCFullYear();
	if (year < 0 || year > 9999) {
		return null;
	}
	const fraction = instant.fraction.replace(/0+$/, "").padEnd(3, "0");
	return `${utc.toISOString().slice(0, 19)}.${fraction}Z`;
}

interface StreamOutcome {
	reason: AppleHealthCoverageReason;
	status: CoverageDiagnosticOut["status"];
}

interface ReceiptArgs extends StreamOutcome {
	lane: Lane;
	provenance: AppleHealthProvenance;
	stream: string;
}

function buildReceipt(args: ReceiptArgs): CoverageDiagnosticOut {
	const { stream, status, reason, lane, provenance } = args;
	const { ref, range } = lane;
	const requestedFrom = requestedBound(range.since);
	const requestedTo = requestedBound(range.until);
	return {
		id: hashId(
			`${stream}|${provenance.exported_at ?? ""}|${requestedFrom ?? ""}|${requestedTo ?? ""}|${reason}`,
		),
		stream,
		status,
		reason,
		record_count: ref.emitted,
		duplicates_discarded: ref.duplicates,
		// Rows that could not be used: unreadable elements, or records rejected
		// by the schema. Both fail identically on every retry, so to an owner
		// they are one category with one next action, which is none.
		records_skipped_unreadable: ref.unreadable + ref.failedValidation,
		records_type_unrecognized: ref.typeUnrecognized,
		fields_unavailable: fieldsUnavailable(ref, provenance),
		window_requested_from: requestedFrom,
		window_requested_to: requestedTo,
		window_covered_from: ref.coveredFrom ?? null,
		window_covered_to: ref.coveredTo ?? null,
		freshness: "snapshot",
		exported_at: provenance.exported_at,
	};
}

/**
 * Each stream's own outcome, chosen by the owner's next action, most needed
 * first: a truncated file; unreadable rows, which outrank "nothing in range"
 * since what was there could not be read; a window the data does not reach
 * back to; then a newer .zip refused for its size, whose export may
 * supersede what was read, in place of covered_in_full or nothing_in_range
 * only, so it never hides worse news. One outcome stamped on every receipt
 * would tell the owner of an export with no workouts that every workout was
 * imported.
 */
function outcomeOf(
	lane: Lane,
	truncated: boolean,
	newerTooLarge: boolean,
	notAllCompared: boolean,
): StreamOutcome {
	const { ref, range } = lane;
	const emitted = ref.emitted > 0;
	const skipped = ref.unreadable + ref.failedValidation;
	// Asked for history the data does not reach: the window starts before the
	// earliest record in the export, emitted or not, since every one emitted
	// is inside the window. An instant, as the runtime applies the bound.
	const short = Boolean(
		range.since &&
			ref.earliestSeen &&
			isOutsideTimeRange({ since: ref.earliestSeen }, range.since, "date-time"),
	);
	if (truncated) {
		return {
			reason: "collection_interrupted",
			status: emitted ? "partial" : "empty",
		};
	}
	if (skipped > 0) {
		return {
			reason: "records_unreadable",
			status: emitted ? "partial" : "empty",
		};
	}
	if (short) {
		return {
			reason: "window_unavailable",
			status: emitted ? "partial" : "empty",
		};
	}
	if (newerTooLarge) {
		return {
			reason: "newer_upload_too_large",
			status: emitted ? "partial" : "empty",
		};
	}
	if (notAllCompared) {
		return {
			reason: "uploads_not_all_compared",
			status: emitted ? "partial" : "empty",
		};
	}
	if (!emitted) {
		return { reason: "nothing_in_range", status: "empty" };
	}
	return { reason: "covered_in_full", status: "complete" };
}

export async function collectAppleHealth(
	dir: string,
	{
		requested,
		emit,
		emitRecord,
		progress,
		state,
		collectionMode,
	}: Pick<CollectContext, "requested" | "emit" | "emitRecord" | "progress"> &
		Partial<Pick<CollectContext, "state" | "collectionMode">>,
): Promise<void> {
		const gaps = newGapCounts();
		const lanes = buildLanes(requested);

		/** One receipt per requested data stream, each with its own outcome. Every exit path goes through here. */
		const emitReceipts = async (
			outcome: (lane: Lane) => StreamOutcome,
			provenance: AppleHealthProvenance = { exported_at: null },
		): Promise<void> => {
			if (!requested.has(COVERAGE_STREAM)) {
				return;
			}
			for (const [stream, lane] of lanes) {
				await emitRecord(
					COVERAGE_STREAM,
					buildReceipt({
						stream,
						lane,
						provenance,
						...outcome(lane),
					}) as unknown as Record<string, unknown>,
				);
			}
		};
		/** The receipts of an import that read nothing. */
		const empty = (reason: AppleHealthCoverageReason) => (): StreamOutcome => ({
			reason,
			status: "empty",
		});
		// An import that read nothing, only the part of an export before a cut, or
		// an older export than the newest sends a notice for every requested list: an app that replaces a list on a full read keeps the
		// stored rows of a list with a notice. A freshness date advances only after
		// a completed ordinary import. The receipts get no notice of their own.
		const skipLists = async (
			reason: ImportSkipReason,
			message: string,
			streams: readonly DataStream[],
		): Promise<void> => {
			for (const stream of streams) {
				await emit({
					type: "SKIP_RESULT",
					stream,
					reason: IMPORT_SKIP_REASON[reason],
					message,
				});
			}
		};
		const skipEveryList = (
			reason: ImportSkipReason,
			message: string,
		): Promise<void> => {
			const streams = DATA_STREAMS.filter((stream) => requested.has(stream));
			return skipLists(
				reason,
				message,
				streams.length > 0 ? streams : DATA_STREAMS.slice(0, 1),
			);
		};

		let unreadableDirectories = 0;
		let passedOver = 0;
		const resolved = await resolveUploadedExport(
			dir,
			UPLOAD_LIMITS,
			() => {
				unreadableDirectories += 1;
			},
			(count) => {
				passedOver = count;
			},
		);
		// Hosts show PROGRESS to the owner as written (§5.9): plain words there,
		// a count in the run log, and no folder's path in either.
		if (unreadableDirectories > 0) {
			connectorDiagnostic("apple_health", "unreadable_directories", {
				count: unreadableDirectories,
			});
			await progress(
				"Some folders among your uploads could not be read and were skipped",
			);
		}

		// Uploads past MAX_UPLOADS were not inspected, and the newest export
		// may be among them, so the owner is told of them too.
		const notAllCompared = `You have more than ${MAX_UPLOADS} uploads and only ${MAX_UPLOADS} were checked, so a newer export among the others may not have been read.`;
		if (passedOver > 0) {
			connectorDiagnostic("apple_health", "uploads_passed_over", {
				compared: MAX_UPLOADS,
				passed_over: passedOver,
			});
			await progress(notAllCompared);
		}
		if (resolved.kind === "failed") {
			await emitReceipts(empty("export_extraction_failed"));
			await skipEveryList(
				"export_extraction_failed",
				passedOver > 0
					? `${resolved.message} ${notAllCompared}`
					: resolved.message,
			);
			return;
		}
		// A folder among the uploads that could not be listed may hold the
		// export, so the owner is told of it beside what was found.
		const unlisted = unreadableDirectories > 0;
		if (resolved.kind === "not_export") {
			await emitReceipts(empty("source_unreadable"));
			await skipEveryList(
				"source_unreadable",
				[
					"That file isn't an Apple Health export we can read. Upload the export.zip your iPhone produced, or the export.xml from inside it.",
					...(unlisted
						? ["Some folders among your uploads could not be read."]
						: []),
					...(passedOver > 0 ? [notAllCompared] : []),
				].join(" "),
			);
			return;
		}
		if (resolved.kind === "none") {
			// The likeliest first-run state, and the one a real person is most
			// likely to see. It is an ordinary waiting state, not a failure.
			await emitReceipts(empty("awaiting_upload"));
			await skipEveryList(
				"awaiting_upload",
				unlisted
					? "No Apple Health export was found, and some folders among your uploads could not be read. Produce an export from the Health app on your iPhone and upload it here."
					: "No Apple Health export has been uploaded yet. Produce one from the Health app on your iPhone and upload it here.",
			);
			return;
		}
		const { path } = resolved;
		if (resolved.newerTooLarge !== undefined) {
			connectorDiagnostic("apple_health", "newer_upload_too_large", {
				message: resolved.newerTooLarge,
			});
			await progress(
				"A newer .zip among your uploads could not be opened here, so an older export is being read",
			);
		}

		// The age of the data, read with the head that identified the export,
		// before anything is emitted, so every record can carry it.
		const provenance: AppleHealthProvenance = {
			exported_at: resolved.exportedAt,
		};

		// This metadata does not skip any row of an equal or newer export.
		// Full refresh keeps its existing explicit replacement behavior; not
		// every host supplies its previous position for a full refresh.
		const exportedAt = provenance.exported_at;
		const checkAge = collectionMode !== "full_refresh";
		const olderLanes = new Set<Lane>();
		const readingLanes = new Map(lanes);
		if (!exportedAt) {
			await progress(
				"This Apple Health export has no usable export date, so its age cannot be checked. It will be imported as before.",
			);
		} else if (checkAge) {
			for (const [stream, lane] of lanes) {
				const savedDate = savedExportDate(state, stream);
				if (savedDate && exportedAt < savedDate) {
					olderLanes.add(lane);
					readingLanes.delete(stream);
					await emit({
						type: "SKIP_RESULT",
						stream,
						reason: "older_export",
						message: `This Apple Health export dated ${exportedAt} is older than the ${savedDate} export already imported for this kind of data. Import the newest export, or a newer one, instead.`,
					});
				}
			}
		}
		if (readingLanes.size === 0 && olderLanes.size > 0) {
			await emitReceipts(empty("older_export"), provenance);
			return;
		}
		const run: RunContext = { emitRecord, gaps, lanes: readingLanes, provenance };

		connectorDiagnostic("apple_health", "stream_parse_start", {
			phase: "emit",
			pass: "emit",
			exported_at: provenance.exported_at ?? "unknown",
		});
		await progress("Reading your Apple Health export");

		const { truncated } = await streamParse({
			gaps,
			path,
			// The same test an ordinary record passes before it is counted, so a
			// dropped element is judged by the same standard.
			chargeUnreadable: (kind, head): boolean =>
				chargeUnreadableElement(readingLanes, kind, head),
			onProgress: (rc, wc): Promise<void> => {
				connectorDiagnostic("apple_health", "stream_parse_progress", {
					phase: "emit",
					pass: "emit",
					records_parsed: rc,
					workouts_parsed: wc,
				});
				return progress(
					`Read ${noun(rc, "health record", "health records")} and ${noun(wc, "workout", "workouts")} so far`,
					{ count: rc + wc },
				);
			},
			onRecord: (el): Promise<void> => handleRecord(el, run),
			onWorkout: (el): Promise<void> => handleWorkout(el, run),
		});

		await reportGapSummary(gaps, truncated, progress);
		const differing = [...readingLanes.values()].reduce(
			(total, lane) => total + lane.ref.differingDuplicates,
			0,
		);
		if (differing > 0) {
			const qualifier = [...readingLanes.values()].some(
				(lane) => lane.ref.duplicateCapReached,
			)
				? "At least "
				: "";
			await progress(
				`${qualifier}${noun(differing, "reading or workout was", "readings or workouts were")} left out because the values differed from those kept for the same type and time.`,
			);
		}
		const newerTooLarge = resolved.newerTooLarge !== undefined;
		if (truncated) {
			await skipEveryList(
				"collection_interrupted",
				"Your Apple Health export ended earlier than expected, so only the part before the cut was read. Export again from the Health app and upload the new file.",
			);
		} else if (newerTooLarge) {
			await skipEveryList(
				"newer_upload_too_large",
				"A newer .zip among your uploads could not be opened here, so an older export was read instead. Unzip that .zip on a computer and upload the export XML inside it.",
			);
		} else {
			await skipLists(
				"records_unreadable",
				"Some entries in your Apple Health export could not be read. The other entries were imported.",
				[...readingLanes]
					.filter(
						([, { ref }]) =>
							ref.unreadable + ref.failedValidation > 0 || ref.mayLackUntyped,
					)
					.map(([stream]) => stream),
			);
		}
		await emitReceipts(
			(lane) =>
				olderLanes.has(lane)
					? empty("older_export")()
					: outcomeOf(lane, truncated, newerTooLarge, passedOver > 0),
			provenance,
		);
		// Do not stamp a missing kind, a restricted read, or a partial export.
		// Only a complete nonempty read is trusted for the next import, including the initial read.
		if (exportedAt && !truncated && !newerTooLarge && passedOver === 0) {
			for (const [stream, lane] of readingLanes) {
				if (
					lane.resources !== null ||
					lane.range.since ||
					lane.range.until ||
					lane.ref.emitted === 0 ||
					lane.ref.unreadable + lane.ref.failedValidation > 0 ||
					lane.ref.mayLackUntyped
				)
					continue;
				await emit({
					type: "STATE",
					stream,
					cursor: { exported_at: exportedAt },
				});
			}
		}
}

if (isMainModule(import.meta.url))
	runConnector({
		name: "apple_health",
		validateRecord,
		// Full refresh retains its existing behavior; ordinary imports remember only export dates.
		async collect(ctx) {
			const dir =
				process.env.APPLE_HEALTH_EXPORT_DIR ||
				join(homedir(), ".pdpp/imports/apple_health");
			await collectAppleHealth(dir, ctx);
		},
	});
