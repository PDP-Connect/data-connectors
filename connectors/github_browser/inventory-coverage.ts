// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	buildDetailCoverageMessage,
	buildFullScanCoverageMessage,
} from "../../packages/polyfill-connectors/src/detail-coverage.ts";

// TODO #418: replace this local compatibility helper with the shared runtime export.
/**
 * Full-inventory authority is supplied by the connector's source enumeration.
 * Counts alone never establish the complete flag. An incomplete aggregate must
 * be withheld by the caller before invoking this helper.
 *
 * A complete read is marked `whole_stream`, the only claim a host counts as
 * covering the stream. A host may then remove saved records the read did not
 * return. `sourceCapped` keeps the plain counts for a snapshot of a window that
 * the source may have cut off or that moves with time: it is saved, but it is
 * not whole and never authorizes a removal.
 */
export function fullInventoryCoverage(
	stream: string,
	enumeration: {
		kind: "enumerated";
		complete: boolean;
		considered: number;
		covered: number;
		sourceCapped?: boolean;
	},
	reason?: string,
): EmittedMessage {
	const { considered, covered } = enumeration;
	if (
		enumeration.kind === "enumerated" &&
		enumeration.complete &&
		Number.isSafeInteger(considered) &&
		considered >= 0 &&
		Number.isSafeInteger(covered) &&
		covered === considered
	) {
		return enumeration.sourceCapped === true
			? buildDetailCoverageMessage({
					stream,
					stateStream: stream,
					requiredKeys: [],
					hydratedKeys: [],
					considered,
					covered: considered,
				})
			: buildFullScanCoverageMessage(stream, considered);
	}
	return {
		type: "SKIP_RESULT",
		stream,
		reason: "inventory_not_proven_complete",
		message: `Source enumeration did not prove the inventory complete${reason ? `: ${reason}` : ""}.`,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		diagnostics: { enumeration, ...(reason ? { reason } : {}) },
	};
}
