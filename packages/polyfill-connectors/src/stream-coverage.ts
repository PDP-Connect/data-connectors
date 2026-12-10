// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { StreamScope } from "@pdpp/connector-protocol";

type Message = { type: string; [key: string]: unknown };

export type WholeStreamEvidence = {
	state_stream: string;
	considered: number;
	covered: number;
	required_keys: string[];
	hydrated_keys: string[];
};

const isEmptyList = (value: unknown): boolean =>
	Array.isArray(value) && value.length === 0;

const isCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A malformed or incomplete receipt cannot close the inventory. */
export function hasUncoveredInventory(value: Record<string, unknown>): boolean {
	const { considered, covered } = value;
	for (const key of ["considered", "covered"])
		if (Object.hasOwn(value, key) && !isCount(value[key])) return true;
	if (isCount(considered) && isCount(covered) && considered !== covered)
		return true;
	if (Object.hasOwn(value, "gap_keys") && !isEmptyList(value.gap_keys))
		return true;
	for (const key of ["required_keys", "hydrated_keys"])
		if (Object.hasOwn(value, key) && !Array.isArray(value[key])) return true;
	const hydrated = new Set(
		Array.isArray(value.hydrated_keys) ? value.hydrated_keys : [],
	);
	return (
		Array.isArray(value.required_keys) &&
		value.required_keys.some((key) => !hydrated.has(key))
	);
}

const COVERAGE_MESSAGES: ReadonlySet<string> = new Set([
	"RECORD",
	"SKIP_RESULT",
	"DETAIL_GAP",
	"DETAIL_COVERAGE",
	"STREAM_EVIDENCE",
]);

/** STREAM_EVIDENCE that cannot be read, or that counts a gapped or unaccounted item, leaves work undone. */
function accountsForEveryItem(message: Message): boolean {
	const { considered, outcomes } = message;
	if (!isCount(considered) || outcomes === null || typeof outcomes !== "object")
		return false;
	const { emitted, unchanged, gapped, unaccounted } = outcomes as Record<
		string,
		unknown
	>;
	return (
		isCount(emitted) &&
		isCount(unchanged) &&
		gapped === 0 &&
		unaccounted === 0 &&
		emitted + unchanged === considered
	);
}

export function isCollectionSkip(message: Message): boolean {
	// The runtime emits this receipt for a row it kept. It is not omitted work.
	return message.reason !== "shape_check_unmodeled_value";
}

export function isBoundedStreamScope(scope: StreamScope): boolean {
	return Object.keys(scope).some((key) => key !== "name");
}

/** Reject ambiguous input before a duplicate can erase an earlier bound. */
export function normalizeRequestedScopes(
	entries: readonly StreamScope[],
	known?: ReadonlySet<string>,
): Map<string, StreamScope> {
	const requested = new Map<string, StreamScope>();
	for (const entry of entries) {
		if (
			typeof entry?.name !== "string" ||
			entry.name.length === 0 ||
			(known && !known.has(entry.name))
		)
			throw new Error(`unknown requested stream: ${String(entry?.name)}`);
		if (requested.has(entry.name))
			throw new Error(`duplicate requested stream: ${entry.name}`);
		requested.set(entry.name, entry);
	}
	return requested;
}

type StreamFacts = {
	bounded: boolean;
	finished: boolean;
	incomplete: boolean;
	keys: Set<string>;
	wholeStreamCount?: number;
	selfReportSeen: boolean;
};

function readWholeStreamCount(message: Message): number | undefined {
	const { considered, covered } = message;
	if (
		message.whole_stream !== true ||
		message.reference_only !== true ||
		message.state_stream !== message.stream ||
		!isCount(considered) ||
		considered !== covered ||
		Object.hasOwn(message, "keys") ||
		!isEmptyList(message.required_keys) ||
		!isEmptyList(message.hydrated_keys) ||
		(message.optional_skip_keys !== undefined &&
			!isEmptyList(message.optional_skip_keys))
	)
		return undefined;
	return considered;
}

/** Collection Profile §5.1 limits emitted records to the requested scope.
 * A window receipt may have the same counts as a whole stream. Only the
 * producer's explicit attestation can close the inventory.
 */
function streamCoverage(
	stream: string,
	facts: StreamFacts,
): WholeStreamEvidence | undefined {
	const considered = facts.wholeStreamCount;
	if (facts.bounded || facts.incomplete || considered !== facts.keys.size)
		return undefined;
	return {
		state_stream: stream,
		considered,
		covered: considered,
		required_keys: [],
		hydrated_keys: [],
	};
}

/** Consume the same protocol messages for Desktop DONE and PageShim result:done. */
export class StreamCoverageObserver {
	private readonly facts = new Map<string, StreamFacts>();
	private readonly requested: ReadonlyMap<string, StreamScope>;

	constructor(
		requested: ReadonlyMap<string, StreamScope>,
		runBounded = false,
		hostBounded: ReadonlySet<string> = new Set(),
	) {
		this.requested = requested;
		for (const [stream, scope] of requested)
			this.facts.set(stream, {
				bounded:
					runBounded || hostBounded.has(stream) || isBoundedStreamScope(scope),
				finished: false,
				incomplete: false,
				keys: new Set(),
				selfReportSeen: false,
			});
	}

	/** Record an explicit connector claim; final evidence can still withhold it. */
	declareFinished(stream: string): void {
		const facts = this.facts.get(stream);
		if (facts) facts.finished = true;
	}

	observe(sent: { type: string }): void {
		const message = sent as Message;
		const stream = message.stream;
		if (typeof stream !== "string" || stream.length === 0) {
			// A report that names no stream could be about any of them.
			if (COVERAGE_MESSAGES.has(message.type))
				for (const facts of this.facts.values()) facts.incomplete = true;
			return;
		}
		const facts = this.facts.get(stream);
		if (!facts) return;
		switch (message.type) {
			case "RECORD": {
				const { key } = message;
				if (
					typeof key === "string" ||
					(Array.isArray(key) &&
						key.length > 0 &&
						key.every((part) => typeof part === "string"))
				) {
					facts.keys.add(JSON.stringify(key));
				} else {
					facts.incomplete = true;
				}
				return;
			}
			case "SKIP_RESULT":
				facts.incomplete ||= isCollectionSkip(message);
				return;
			case "DETAIL_GAP":
				facts.incomplete = true;
				return;
			case "STREAM_EVIDENCE":
				facts.incomplete ||= !accountsForEveryItem(message);
				return;
			case "DETAIL_COVERAGE": {
				facts.incomplete ||= hasUncoveredInventory(message);
				const marked = Object.hasOwn(message, "whole_stream");
				if (message.state_stream === stream || marked) {
					facts.incomplete ||= facts.selfReportSeen;
					facts.selfReportSeen = true;
				}
				if (marked) {
					const count = readWholeStreamCount(message);
					if (count === undefined) facts.incomplete = true;
					else facts.wholeStreamCount = count;
				}
				return;
			}
			default:
				return;
		}
	}

	/**
	 * A whole-stream report for a bounded stream, without its whole-stream
	 * flag: a host that reads the report itself must not take a scoped read
	 * as the whole list.
	 */
	withoutBoundedClaim<T extends { type: string }>(sent: T): T {
		const message = sent as unknown as Message;
		if (
			message.type !== "DETAIL_COVERAGE" ||
			!Object.hasOwn(message, "whole_stream") ||
			typeof message.stream !== "string"
		)
			return sent;
		const facts = this.facts.get(message.stream);
		const scope = this.requested.get(message.stream);
		if (!facts || !scope) return sent;
		if (!facts.bounded && !isBoundedStreamScope(scope)) return sent;
		const { whole_stream: _claim, ...receipt } = message;
		return receipt as unknown as T;
	}

	finish(withheld?: ReadonlySet<string>): {
		covered: string[];
		finished: string[];
		wholeStreamEvidence: Record<string, WholeStreamEvidence>;
	} {
		const evidence = new Map<string, WholeStreamEvidence>();
		const finished: string[] = [];
		for (const [stream, facts] of this.facts) {
			const scope = this.requested.get(stream);
			if (!scope || withheld?.has(stream) || isBoundedStreamScope(scope))
				continue;
			const proof = streamCoverage(stream, facts);
			if (proof) evidence.set(stream, proof);
			// No whole-stream proof is required, but a supplied proof cannot
			// contradict the observed record keys. Neither a proof nor rows infer an end.
			if (
				facts.finished &&
				!facts.bounded &&
				!facts.incomplete &&
				(facts.wholeStreamCount === undefined || proof !== undefined)
			)
				finished.push(stream);
		}
		return {
			covered: [...evidence.keys()],
			finished,
			wholeStreamEvidence: Object.fromEntries(evidence),
		};
	}
}
