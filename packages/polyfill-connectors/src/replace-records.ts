// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ValidateRecord } from "@pdpp/connector-protocol/connector-runtime-protocol";
import type { CollectContext } from "./connector-runtime.ts";

type EmitRecord = CollectContext["emitRecord"];
type RecordData = Parameters<EmitRecord>[1];
type EmitRecordOptions = Parameters<EmitRecord>[2];

/** A host can refuse a longer record for good, and still apply the deletes after it. */
export const MAX_REPLACEMENT_BYTES = 50 * 1024 * 1024;
/** The key, the time and the rest of the message around the data. */
const ENVELOPE_BYTES = 4096;

export interface Replacements {
	/** Sends a record like the run's own `emitRecord`, and notes whether it was let out. */
	readonly emitRecord: (
		data: RecordData,
		options?: EmitRecordOptions,
	) => Promise<void>;
	/**
	 * Deletes `old` when every record in `by` was sent whole before, in this run,
	 * and the host checks that it stored them.
	 * `old` is the delete as the connector's `isTombstone` knows it: the id, the
	 * mark, and the date field of the stream. False: the old record stays. Save
	 * `old` and `by` with the position and ask again on the next sync.
	 * Ask for one `old` with everything that takes its place in one `by`. With two
	 * calls and a different `by` in each, the first complete one deletes it.
	 * `oldLacksTheSame`: the connector knows that `old` has none of the fields that
	 * the records in `by` were sent without (`missingFields`), so they count too.
	 */
	readonly replace: (
		old: RecordData,
		by: readonly string[],
		oldLacksTheSame?: boolean,
	) => Promise<boolean>;
}

/**
 * For a thing that is stored under one id and now gets another. The old record
 * goes only after every record that takes its place was let out in the same run.
 * Otherwise a person can end with neither: `emitRecord` does not say that it
 * held a record back, and the host can refuse one and go on.
 *
 * Checked before the delete: the new record passed the connector's shape check,
 * it is inside the chosen ids and dates, its id is text, and it is not too long
 * for the host. A record sent as `incomplete` or with `missingFields` does not
 * count: the old one can hold what it lacks. The delete itself must be inside
 * the chosen ids and dates too, or the runtime leaves it out without a word.
 *
 * Only the host knows whether it stored the new record, so the delete goes only to
 * a host that checks this itself (`appliesConditionalRecords`). With any other host
 * the old record stays beside the new one, and the pair waits in the position
 * until the host is updated.
 *
 * When the stored id can stay, keep it and send the record under it: no
 * replacement is safer than a safe one. A thing that the source itself says is
 * gone needs no replacement; delete it as usual.
 *
 * A stop between two messages only repeats them, because the position is saved
 * last.
 */
export function trackReplacements(
	run: {
		emitRecord: EmitRecord;
		isRecordSelected?: CollectContext["isRecordSelected"] | undefined;
		conditionalRecords?: boolean | undefined;
	},
	validateRecord: ValidateRecord,
	stream: string,
): Replacements {
	const letOut = new Set<string>();
	const whole = new Set<string>();
	const lacking = new Set<string>();
	const isSelected = (data: RecordData): boolean =>
		run.isRecordSelected?.(stream, data) ?? true;

	return {
		async emitRecord(data, options) {
			const { id } = data;
			const fits =
				Buffer.byteLength(JSON.stringify(data)) + ENVELOPE_BYTES <=
				MAX_REPLACEMENT_BYTES;
			// Asked before the record is sent: a cursor may change it afterwards.
			const accepted =
				typeof id === "string" &&
				id !== "" &&
				fits &&
				isSelected(data) &&
				validateRecord(stream, data).ok;
			await run.emitRecord(stream, data, options);
			if (!accepted) return;
			letOut.add(id);
			if (options?.incomplete) return;
			(options?.missingFields?.length ? lacking : whole).add(id);
		},
		async replace(old, by, oldLacksTheSame = false) {
			const { id } = old;
			if (typeof id !== "string" || by.length === 0) return false;
			// This run stored a record under the old id, so it is in use again.
			if (letOut.has(id)) return true;
			if (!run.conditionalRecords) return false;
			const counts = (next: string): boolean =>
				whole.has(next) || (oldLacksTheSame && lacking.has(next));
			if (!(by.every(counts) && isSelected(old))) return false;
			await run.emitRecord(stream, old, { replacedBy: by });
			return true;
		},
	};
}
