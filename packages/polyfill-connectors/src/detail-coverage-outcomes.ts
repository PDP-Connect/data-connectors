// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buildDetailCoverageMessage } from "./connector-runtime.ts";

interface DetailOutcome {
	readonly kind: "hydrated" | "no_activity" | "gap" | "unaccounted";
}

/**
 * Project one outcome per independently enumerated detail into coverage.
 * The caller must know the whole eligible population and classify each
 * outcome. Proven no-activity counts as reached. Unaccounted debt keeps
 * its required key without claiming a gap that the run did not emit.
 */
export function buildKnownDetailCoverage<T extends DetailOutcome>(input: {
	stream: string;
	stateStream: string;
	outcomes: readonly T[];
	keyOf: (outcome: T) => string | number;
}) {
	const requiredKeys: Array<string | number> = [];
	const hydratedKeys: Array<string | number> = [];
	const gapKeys: Array<string | number> = [];
	for (const outcome of input.outcomes) {
		const key = input.keyOf(outcome);
		requiredKeys.push(key);
		if (outcome.kind === "hydrated" || outcome.kind === "no_activity") {
			hydratedKeys.push(key);
		} else if (outcome.kind === "gap") {
			gapKeys.push(key);
		}
	}
	return buildDetailCoverageMessage({
		stream: input.stream,
		stateStream: input.stateStream,
		requiredKeys,
		hydratedKeys,
		gapKeys,
		considered: requiredKeys.length,
		covered: hydratedKeys.length,
	});
}
