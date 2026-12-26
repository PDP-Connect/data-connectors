// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const TRANSPORT_REASONS = [
	"rate_limited",
	"retry_exhausted",
	"temporary_unavailable",
	"upstream_pressure",
];

/**
 * The DETAIL_GAP reasons the host of this run stores durably. Some hosts end
 * the run on a gap they do not know, and some accept a gap and forget it, so
 * the connector must know before it sends one.
 *
 * - `detail_gap_reasons` in START is the host's own list.
 * - A server without that field sends `detail_gaps`, also when it is empty, and
 *   stores the transport reasons. One that also sends `protocol_capabilities`
 *   is new enough to store a permanent gap.
 * - The desktop app and the local collector send neither.
 */
export function storedGapReasons(start: object): ReadonlySet<string> {
	const { detail_gap_reasons, detail_gaps, protocol_capabilities } =
		start as Record<string, unknown>;
	if (Array.isArray(detail_gap_reasons)) {
		return new Set(detail_gap_reasons.filter((r) => typeof r === "string"));
	}
	if (!Array.isArray(detail_gaps)) return new Set();
	return new Set(
		Array.isArray(protocol_capabilities)
			? [...TRANSPORT_REASONS, "source_unrepresentable"]
			: TRANSPORT_REASONS,
	);
}

/**
 * True when the host of this run applies `only_if_absent` and `replaced_by` on a
 * RECORD. Another host drops the fields without a word. `missing_fields` goes with
 * the first: a host that does not know it keeps the record it has.
 */
export function appliesConditionalRecords(start: object): boolean {
	const { protocol_capabilities } = start as Record<string, unknown>;
	return (
		Array.isArray(protocol_capabilities) &&
		protocol_capabilities.includes("CONDITIONAL_RECORDS")
	);
}
