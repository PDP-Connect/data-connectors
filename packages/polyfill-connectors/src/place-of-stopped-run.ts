// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RunBudget } from "./run-budget.ts";

/** A run that goes on to the end. */
export const NO_RUN_LIMIT: Pick<RunBudget, "shouldStop"> = {
	shouldStop: () => false,
};

/**
 * Whether this host has said that it keeps the place a stopped run leaves. One
 * that drops it, or says nothing (the phone), would read the same part again,
 * run after run, so there no run may stop early.
 */
export function keepsPlaceOfStoppedRun(host: {
	dropsPlaceBesideNotice?: boolean | undefined;
}): boolean {
	return host.dropsPlaceBesideNotice === false;
}
