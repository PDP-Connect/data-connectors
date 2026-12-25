// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const undoByRecord = new WeakMap<object, () => void>();
const undoSkipByRecord = new WeakMap<object, () => void>();

/**
 * Note how to undo what a cursor stored for `record`. A cursor stores a row
 * before the runtime checks it, so it cannot know that the row was refused.
 */
export function onRefused(record: object, undo: () => void): void {
	undoByRecord.set(record, undo);
}

/** The runtime refused this row: undo what a cursor stored for it. */
export function recordRefused(record: object): void {
	undoByRecord.get(record)?.();
	undoByRecord.delete(record);
}

/**
 * Note how to put back what a cursor held before it stored `record`, for a row
 * that the person's choice leaves out. The link is the object itself: a caller
 * that sends a copy calls this for the copy too.
 */
export function onSkipped(record: object, undo: () => void): void {
	undoSkipByRecord.set(record, undo);
}

/** The person's choice left this row out: put back what a cursor held. */
export function recordSkipped(record: object): void {
	undoSkipByRecord.get(record)?.();
	undoSkipByRecord.delete(record);
}
