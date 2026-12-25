// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const undoByRecord = new WeakMap<object, () => void>();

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
