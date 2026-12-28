// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ValidateRecord } from "@pdpp/connector-protocol/connector-runtime-protocol";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	MAX_REPLACEMENT_BYTES,
	trackReplacements,
} from "../../packages/polyfill-connectors/src/replace-records.ts";
import type { PhotoRecordOut } from "./types.ts";

export type PhotoReplacementState = Record<string, [string, string[]]>;

const PHOTO_ID = /^[0-9a-f]{24}$/;
const isId = (id: unknown): id is string =>
	typeof id === "string" && PHOTO_ID.test(id);

/** Only ids and the old record's consent date belong in this cursor. */
function readPairs(value: unknown): Map<string, [string, string[]]> {
	const pairs = new Map<string, [string, string[]]>();
	if (!value || typeof value !== "object" || Array.isArray(value)) return pairs;
	for (const [id, pair] of Object.entries(value)) {
		if (
			isId(id) &&
			Array.isArray(pair) &&
			pair.length === 2 &&
			typeof pair[0] === "string" &&
			/^\d{4}-\d{2}-\d{2}T/.test(pair[0]) &&
			Number.isFinite(Date.parse(pair[0])) &&
			Array.isArray(pair[1]) &&
			pair[1].length > 0 &&
			pair[1].every(isId)
		) {
			pairs.set(id, [
				new Date(pair[0]).toISOString(),
				[...new Set<string>(pair[1])],
			]);
		}
	}
	return pairs;
}

export function trackPhotoReplacements(
	run: {
		emitRecord: CollectContext["emitRecord"];
		isRecordSelected?: CollectContext["isRecordSelected"] | undefined;
		conditionalRecords?: boolean | undefined;
	},
	validateRecord: ValidateRecord,
	saved: unknown,
	savedHydrated: unknown = undefined,
) {
	const pending = readPairs(saved);
	const awaited = new Set([...pending.values()].flatMap(([, by]) => by));
	const current = new Set<string>();
	const incomplete = new Set<string>();
	const hydrated = new Set<string>(
		Array.isArray(savedHydrated) ? savedHydrated.filter(isId) : [],
	);
	const replacements = trackReplacements(run, validateRecord, "photos");

	return {
		/**
		 * Whether the deletion of an older record waits for this photo in this
		 * run. Only a photo that the run sends can take that record's place, so it
		 * is sent again even if nothing about it changed. A host without such
		 * deletions gets nothing from that; there the older record stays owed.
		 */
		isAwaited: (id: string): boolean =>
			run.conditionalRecords === true && awaited.has(id),

		/** The photo is stored and stays as it is: its id is in use. */
		leaveAsStored(id: string): void {
			current.add(id);
		},

		/** Returns whether the photo was sent with its file and accepted. */
		async emitRecord(
			record: PhotoRecordOut,
			formerId?: string,
		): Promise<boolean> {
			const data = { ...record };
			current.add(record.id);
			if (formerId !== undefined && formerId !== record.id && isId(formerId)) {
				const prior = pending.get(formerId);
				pending.set(formerId, [
					prior?.[0] ?? record.file_modified_at,
					[...new Set([...(prior?.[1] ?? []), record.id])],
				]);
				awaited.add(record.id);
			}

			// A replacement with a refused shape is already represented by its
			// owed pair. Don't emit a retryable stream skip that discards it.
			if (awaited.has(record.id) && !validateRecord("photos", data).ok) {
				incomplete.add(record.id);
				return false;
			}
			if (record.hydration_status !== "hydrated" || record.blob_ref === null) {
				// Metadata still goes out as before, but missing original bytes
				// are not a replacement. A later failed duplicate must not let
				// an earlier successful emit authorize deletion.
				incomplete.add(record.id);
				// A failed copy must not replace a picture already sent under this id.
				if (!hydrated.has(record.id)) await run.emitRecord("photos", data);
				return false;
			}
			const accepted =
				isId(record.id) &&
				validateRecord("photos", data).ok &&
				(run.isRecordSelected?.("photos", data) ?? true) &&
				Buffer.byteLength(JSON.stringify(data)) + 4096 <= MAX_REPLACEMENT_BYTES;
			await replacements.emitRecord(data);
			if (accepted) hydrated.add(record.id);
			return accepted;
		},

		hydratedIds(): string[] {
			return [...hydrated].sort();
		},

		/** Every older record still owed, also when the scan could not end well. */
		owed(): PhotoReplacementState {
			return Object.fromEntries(pending);
		},

		async finish(): Promise<PhotoReplacementState> {
			// Only after the entire input scan: a later file may still need an
			// old id, or another new id may belong to that same old record.
			for (const [id, [date, by]] of pending) {
				if (current.has(id)) {
					pending.delete(id);
					continue;
				}
				if (by.some((next) => incomplete.has(next))) continue;
				if (
					await replacements.replace(
						{ id, file_modified_at: date, deleted: true },
						by,
					)
				) {
					pending.delete(id);
				}
			}
			return Object.fromEntries(pending);
		},
	};
}
