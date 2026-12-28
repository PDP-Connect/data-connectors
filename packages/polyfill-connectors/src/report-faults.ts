// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A report that the shared code had to correct before a host could take it. In
 * a sync nobody hears of it. In a test it fails the test of that connector,
 * unless `known-report-faults.json` still names it: see held-position.ts.
 */

let listener: ((fault: string) => void) | undefined;

/** For tests. */
export function onReportFault(heard: (fault: string) => void): void {
	listener = heard;
}

export function noteReportFault(fault: string): void {
	listener?.(fault);
}
