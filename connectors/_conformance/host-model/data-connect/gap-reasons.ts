// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The reasons of a gap that the server takes. */

// ---- Copied unchanged. See originals.json. ----
export const RETRYABLE_DETAIL_GAP_REASONS = [
  // This version of the connector cannot read this one entry. A later version may.
  "connector_transform_failed",
  "rate_limited",
  "retry_exhausted",
  "temporary_unavailable",
  "upstream_pressure",
] as const;

/**
 * The portable reason for a permanent `DETAIL_GAP` (`retryable: false`): a detail
 * record the connector can never hydrate in full from the source in its current
 * form. A runtime never schedules, requests, or offers a refetch of such a gap.
 */
export const PERMANENT_DETAIL_GAP_REASON = "source_unrepresentable" as const;
