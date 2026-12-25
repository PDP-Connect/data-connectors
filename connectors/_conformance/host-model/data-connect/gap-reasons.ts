// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The reasons of a gap that the server takes. */

// ---- Copied unchanged. See originals.json. ----
export const RETRYABLE_DETAIL_GAP_REASONS = [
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
