// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wall-clock budget, in ms, for one collection run of a connector that cannot
 * finish a long sync in one go.
 *
 * The hosted runtime stops a run after its default 25-minute limit and exposes
 * no deadline to the connector. Stopping new work at 18 minutes leaves time to
 * finish the request or page in flight, emit the retryable skip and save the
 * sync state before that limit, so the next run continues where this one
 * stopped.
 */
export const RUN_WALL_CLOCK_BUDGET_MS = 18 * 60_000;
