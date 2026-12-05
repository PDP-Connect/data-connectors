// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	buildDetailCoverageMessage,
	type DetailCoverageMessage,
	type RecordData,
	type ValidateRecord,
} from "./connector-runtime.ts";

/** Measure independently checkpointed source candidates before emission.
 * Unchanged snapshot records still count. A state_stream child must never emit
 * a receipt (Collection Profile 3.6); its failures invalidate its parent's
 * receipt instead. No failed or deferred source read proves an empty boundary.
 */
export function buildLocalCollectionCoverage(
	validate: ValidateRecord,
	selected: (stream: string, data: RecordData) => boolean = () => true,
	stateParents: Readonly<Record<string, string>> = {},
) {
	const candidates = new Map<string, Set<string>>();
	const incomplete = new Set<string>();
	const parentFor = (stream: string): string => stateParents[stream] ?? stream;
	const validateRecord: ValidateRecord = (stream, data) => {
		const result = validate(stream, data);
		if (!selected(stream, data)) return result;
		if (!result.ok) incomplete.add(parentFor(stream));
		// The parent's candidates, not the child's rows, measure its boundary.
		if (stateParents[stream]) return result;
		const records = candidates.get(stream) ?? new Set<string>();
		records.add(String(data.id));
		candidates.set(stream, records);
		return result;
	};
	return {
		validateRecord,
		unchanged: (stream: string, data: RecordData): void => {
			validateRecord(stream, data);
		},
		incomplete: (stream: string): void => {
			incomplete.add(parentFor(stream));
		},
		messages: (streams: Iterable<string>): DetailCoverageMessage[] =>
			[...streams]
				.filter((stream) => !stateParents[stream] && !incomplete.has(stream))
				.map((stream) => {
					const considered = candidates.get(stream)?.size ?? 0;
					return buildDetailCoverageMessage({
						stream,
						stateStream: stream,
						requiredKeys: [],
						hydratedKeys: [],
						considered,
						covered: considered,
					});
				}),
	};
}
export type LocalCollectionCoverage = ReturnType<
	typeof buildLocalCollectionCoverage
>;
