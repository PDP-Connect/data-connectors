// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { resourceSet } from "@pdpp/connector-protocol";
import type { FetchMessageObject } from "imapflow";
import { MAX_REPLACEMENT_BYTES, trackReplacements } from "../../packages/polyfill-connectors/src/replace-records.ts";
import { decodeBodystructureForAttachments, isInTimeRange, withoutControlChars } from "./parsers.ts";
import { GMAIL_MESSAGE_ID_RE, PART_INDEX_RE, validateRecord } from "./schemas.ts";
import type { AttachmentRecord, StreamRequest } from "./types.ts";

type Emit = (stream: string, data: Record<string, unknown>) => Promise<boolean | void>;
export type AttachmentReplacementPair = [string, string, string[]];
const notSent = Symbol("attachment record not sent");

function attachmentId(id: unknown): id is string {
	if (typeof id !== "string") return false;
	const [message, part, extra] = id.split(":");
	return extra === undefined && GMAIL_MESSAGE_ID_RE.test(message ?? "") && PART_INDEX_RE.test(part ?? "");
}
const messageId = (id: string): string => id.split(":")[0]!;
function validDate(date: unknown): date is string {
	return typeof date === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) &&
		Number.isFinite(Date.parse(date)) && new Date(Date.parse(date)).toISOString() === date;
}

/** A saved pair contains only structural ids and the received date. */
export function readAttachmentReplacementPairs(raw: unknown): AttachmentReplacementPair[] {
	const pairs = new Map<string, AttachmentReplacementPair>();
	if (!Array.isArray(raw)) return [];
	for (const row of raw) {
		if (!Array.isArray(row) || row.length !== 3) continue;
		const [old, date, by] = row;
		if (!attachmentId(old) || !validDate(date) || !Array.isArray(by) || by.length === 0 ||
			!by.every((id) => attachmentId(id) && messageId(id) === messageId(old) && id !== old)) continue;
		const prior = pairs.get(old);
		if (prior && prior[1] !== date) continue;
		pairs.set(old, [old, date, [...new Set([...(prior?.[2] ?? []), ...by])]]);
	}
	return [...pairs.values()];
}

export function createAttachmentReplacements(deps: {
	emitRecord: Emit;
	emitDelete?: ((...args: [...Parameters<Emit>, keyField: "id", replacedBy: readonly string[] | undefined]) => ReturnType<Emit>) | undefined;
	/** See `appliesConditionalRecords`. Without it no old record is deleted, and the pairs stay saved. */
	conditionalRecords?: boolean | undefined;
	requested?: ReadonlyMap<string, StreamRequest> | undefined;
	prior?: unknown;
}) {
	const pairs = new Map(readAttachmentReplacementPairs(deps.prior).map((pair) => [pair[0], pair]));
	const targetIds = new Set([...pairs.values()].flatMap((pair) => pair[2]));
	const observed = new Set<string>();
	const neededToday = new Set<string>();
	const attempted = new Set<string>();
	const accepted = new Set<string>();
	const selected = (id: string, date: string): boolean => {
		if (!validDate(date) || !attachmentId(id)) return false;
		const scope = deps.requested?.get("attachments");
		if (deps.requested && !scope) return false;
		const resources = scope ? resourceSet(scope) : null;
		return (resources === null || resources.has(id)) && isInTimeRange(date, scope?.time_range);
	};
	const replacements = trackReplacements({
		conditionalRecords: deps.conditionalRecords,
		isRecordSelected: (_stream, data) =>
			typeof data.id === "string" && typeof data.message_received_at === "string" &&
			selected(data.id, data.message_received_at) &&
			(data.deleted === true || (data.hydration_status === "hydrated" && data.blob_ref != null)),
		emitRecord: async (_stream, record, options) => {
			const result = record.deleted === true
				? await (deps.emitDelete?.("attachments", { id: record.id, message_received_at: record.message_received_at }, "id", options?.replacedBy) ?? false)
				: await deps.emitRecord("attachments", record);
			// Gmail's boolean result is stronger than the shared void emitter.
			// Never let the tracker credit a refusal.
			if (result === false) throw notSent;
		},
	}, validateRecord, "attachments");

	return {
		/** Re-derive all candidates from one complete BODYSTRUCTURE, before any delete. */
		observe(msg: Pick<FetchMessageObject, "bodyStructure">, id: string, date: string) {
			if (!msg.bodyStructure || !GMAIL_MESSAGE_ID_RE.test(id) || !validDate(date)) return;
			const right = decodeBodystructureForAttachments(msg.bodyStructure, id, date);
			const wrong = decodeBodystructureForAttachments(msg.bodyStructure, id, date, true);
			const rightIds = new Set(right.map((row) => row.id));
			for (const key of rightIds) {
				neededToday.add(key);
				pairs.delete(key);
				observed.delete(key);
			}
			if (right.length !== wrong.length) return;
			const grouped = new Map<string, Set<string>>();
			for (const [index, legacy] of wrong.entries()) {
				const next = right[index]?.id;
				if (!next || !attachmentId(legacy.id) || !attachmentId(next) || rightIds.has(legacy.id)) continue;
				const by = grouped.get(legacy.id) ?? new Set<string>();
				by.add(next);
				grouped.set(legacy.id, by);
			}
			for (const [old, by] of grouped) {
				if (neededToday.has(old)) continue;
				const prior = pairs.get(old);
				if (prior && prior[1] !== date) continue;
				const merged = [...new Set([...(prior?.[2] ?? []), ...by])];
				pairs.set(old, [old, date, merged]);
				for (const key of merged) targetIds.add(key);
				// A changed mapping is unresolved, not proof to shrink the pair.
				if (merged.every((key) => by.has(key))) observed.add(old);
				else observed.delete(old);
			}
		},
		noteAttempt(id: string) { attempted.add(id); },
		async emitRecord(record: AttachmentRecord): Promise<boolean> {
			attempted.add(record.id);
			const data = withoutControlChars({ ...record });
			// Gmail's existing emitter strips this text before validating.
			// Do not send a known replacement refusal through its plain-skip
			// path: the caller reports the attachment-specific gap instead.
			if (targetIds.has(record.id) && (!selected(record.id, record.message_received_at) ||
				record.hydration_status !== "hydrated" || record.blob_ref == null ||
				Buffer.byteLength(JSON.stringify(data)) + 4096 > MAX_REPLACEMENT_BYTES ||
				!validateRecord("attachments", data).ok)) return false;
			try {
				await replacements.emitRecord(data);
				if (record.hydration_status === "hydrated" && record.blob_ref != null && selected(record.id, record.message_received_at) &&
					validateRecord("attachments", data).ok) accepted.add(record.id);
				return true;
			} catch (error) {
				if (error === notSent) return false;
				throw error;
			}
		},
		/** Retry only saved candidate ids not already attempted in this run. */
		retryTargets(): Map<string, Set<string>> {
			const targets = new Map<string, Set<string>>();
			// The old record would stay, so each sync would download the same files again.
			if (!deps.conditionalRecords) return targets;
			for (const [old, date, by] of pairs.values()) {
				if (!selected(old, date) || !by.every((key) => selected(key, date))) continue;
				for (const key of by) {
					if (attempted.has(key)) continue;
					const id = messageId(key);
					const set = targets.get(id) ?? new Set<string>();
					set.add(key);
					targets.set(id, set);
				}
			}
			return targets;
		},
		/** Revalidated full mapping + all replacements admitted in this run. */
		async flush(): Promise<void> {
			for (const [old, date, by] of pairs.values()) {
				if (!observed.has(old) || neededToday.has(old) || !by.every((key) => accepted.has(key))) continue;
				try {
					if (await replacements.replace({ id: old, message_received_at: date, deleted: true }, by)) pairs.delete(old);
				} catch (error) {
					if (error !== notSent) throw error;
				}
			}
		},
		snapshot(): AttachmentReplacementPair[] {
			// Let unattempted debts have a turn before repeating one that
			// still could not be read in this run.
			return [...pairs.values()].sort((a, b) =>
				Number(a[2].some((key) => attempted.has(key))) - Number(b[2].some((key) => attempted.has(key))))
				.map(([old, date, by]) => [old, date, [...by]]);
		},
	};
}

export type AttachmentReplacements = ReturnType<typeof createAttachmentReplacements>;
