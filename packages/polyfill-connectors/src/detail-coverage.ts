// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one place that writes a DETAIL_COVERAGE report: what was listed, saved,
 * missing and left out. It needs nothing of a runtime, so a collector that runs
 * in a page can use it as well.
 */

import type { DetailCoverageMessage } from "@pdpp/connector-protocol";
import { noteReportFault } from "./report-faults.ts";

/**
 * Inputs for a per-run detail coverage report. A list+detail connector passes
 * the keys it considered for detail (`requiredKeys`, the denominator) and the
 * subset it hydrated (`hydratedKeys`, the numerator), so the console can tell a
 * partial run from a complete one without inferring it from gaps.
 */
export interface DetailCoverageParams {
	/**
	 * Optional explicit `considered` denominator: how many items the run weighed
	 * for this stream (the source inventory or boundary it enumerated). When
	 * present it is preferred over `requiredKeys.length` so a list stream that has
	 * no detail-hydration phase can still declare partial-vs-complete by passing
	 * empty `requiredKeys`/`hydratedKeys` and a measured `considered` count. It
	 * MUST be measured independently at the enumeration site, never aliased to the
	 * collected/emitted count — the runtime never infers it from collected.
	 */
	considered?: number;
	/**
	 * Optional explicit `covered` count: how many of the `considered` in-boundary
	 * items the run accounted for — the items it emitted plus the items it
	 * deliberately suppressed as unchanged (a full-sync stream gated by a per-record
	 * fingerprint). When present, the projection compares `considered` against
	 * `covered` instead of the collected count, so a steady-state run that suppressed
	 * every unchanged record reads `complete` rather than a false `partial`. It MUST
	 * be measured at the enumeration site from objective per-record outcomes
	 * (emitted, or suppressed-because-unchanged) and MUST NOT count a weighed-but-
	 * dropped item — a dropped item is in neither the collected nor the covered
	 * count, so it still reads `partial`. Never aliased to the collected count.
	 */
	covered?: number;
	/** Keys for which a DETAIL_GAP was emitted and should be retried next run. */
	gapKeys?: ReadonlyArray<string | number>;
	/** Subset of requiredKeys whose detail was fetched and emitted. */
	hydratedKeys: ReadonlyArray<string | number>;
	/** Keys skipped by explicit policy, such as selection scope. */
	optionalSkipKeys?: ReadonlyArray<string | number>;
	/** Full set of keys considered for detail fetch this run. */
	requiredKeys: ReadonlyArray<string | number>;
	/** The list/parent stream whose cursor anchors the detail pass. */
	stateStream: string;
	/** The detail stream the coverage report describes. */
	stream: string;
}

/**
 * Build one parent-boundary DETAIL_COVERAGE message after that detail work
 * settles. A shared detail stream emits one message per independently
 * checkpointed parent. Pure: the caller owns when/whether to emit. Empty
 * optional key sets are omitted so a fully hydrated boundary carries no gap
 * fields.
 *
 * DataConnect's server ends the whole sync for a key that stands twice, stands
 * in two sets, or has an outcome without being required. So each key gets one
 * outcome here, the first of hydrated, gap and skipped. A hydrated key or a gap
 * is required. A skipped key is not made so: the server counts it as unread,
 * and would hold the position back in every sync. It is left out instead.
 */
export function buildDetailCoverageMessage(
	params: DetailCoverageParams,
): DetailCoverageMessage {
	const {
		stream,
		stateStream,
		requiredKeys,
		hydratedKeys,
		gapKeys,
		optionalSkipKeys,
		considered,
		covered,
	} = params;
	const seen = new Set<string>();
	let isTwice = false;
	/** The keys not seen before. The server compares them as text. */
	const unseen = (keys: ReadonlyArray<string | number> = []) =>
		keys.filter((key) => {
			const known = seen.has(String(key));
			seen.add(String(key));
			isTwice ||= known;
			return !known;
		});
	const hydrated = unseen(hydratedKeys);
	const gaps = unseen(gapKeys);
	const skipped = unseen(optionalSkipKeys);
	seen.clear();
	const named = unseen(requiredKeys);
	if (isTwice) noteReportFault(`DETAIL_COVERAGE of ${stream}, a key twice`);
	const added = [...hydrated, ...gaps].filter((key) => !seen.has(String(key)));
	const required = [...named, ...added];
	const skippedRequired = skipped.filter((key) => seen.has(String(key)));
	if (added.length > 0 || skippedRequired.length < skipped.length)
		noteReportFault(`DETAIL_COVERAGE of ${stream}, a key not required`);
	return {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		stream,
		state_stream: stateStream,
		required_keys: required,
		hydrated_keys: hydrated,
		// Only emit `considered` when the connector supplied a non-negative integer.
		// The runtime re-validates and drops anything unsafe to `unknown`; omitting
		// it here keeps a no-considered run byte-identical to the prior shape.
		...(typeof considered === "number" &&
		Number.isInteger(considered) &&
		considered >= 0
			? { considered }
			: {}),
		// Same drop-don't-fabricate posture for the optional `covered` count: omitting
		// it when absent or unsafe keeps a no-covered run byte-identical to the prior
		// shape, so every existing declarer is unaffected.
		...(typeof covered === "number" && Number.isInteger(covered) && covered >= 0
			? { covered }
			: {}),
		...(gaps.length ? { gap_keys: gaps } : {}),
		...(skippedRequired.length ? { optional_skip_keys: skippedRequired } : {}),
	};
}

/**
 * Build the self-coverage DETAIL_COVERAGE for a full-scan stream: one whose
 * whole boundary is re-enumerated every run and which has no separate detail
 * hydration phase, so the key sets stay empty and `stream === state_stream`.
 *
 * `considered` is the enumerated boundary size, measured at the enumeration
 * site (see `DetailCoverageParams.considered`). The counts describe the source
 * enumeration, including items suppressed as unchanged.
 *
 * A host can replace stored rows only after receiving every distinct record
 * from that enumeration. A successful empty enumeration declares zero for
 * both counts.
 *
 * Emit only after successfully enumerating the entire unbounded stream.
 * A fetch or parse failure cannot prove that the enumeration reached its end.
 */
export function buildFullScanCoverageMessage(
	stream: string,
	considered: number,
): DetailCoverageMessage & { whole_stream: true } {
	return {
		...buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered,
			covered: considered,
		}),
		whole_stream: true,
	};
}
