// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { FingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { ordersSchema } from "./schemas.ts";
import type { OrdersRecord } from "./types.ts";

// Only already-emitted fields that the fallback cannot reconstruct. Compact
// positional encoding avoids repeating field names for every order.
const fields = ordersSchema.pick({
	status: true,
	status_code: true,
	store_name: true,
	timeslot_start: true,
	timeslot_end: true,
	unfulfilled_count: true,
});
type Fields = Pick<
	OrdersRecord,
	| "status"
	| "status_code"
	| "store_name"
	| "timeslot_start"
	| "timeslot_end"
	| "unfulfilled_count"
>;
type Projection = [
	Fields["status"],
	Fields["status_code"],
	Fields["store_name"],
	Fields["timeslot_start"],
	Fields["timeslot_end"],
	Fields["unfulfilled_count"],
];

function project(record: Fields): Projection {
	return [
		record.status,
		record.status_code,
		record.store_name,
		record.timeslot_start,
		record.timeslot_end,
		record.unfulfilled_count,
	];
}

function decode(raw: unknown): Fields | undefined {
	if (!Array.isArray(raw) || raw.length !== 6) return undefined;
	const parsed = fields.safeParse({
		status: raw[0],
		status_code: raw[1],
		store_name: raw[2],
		timeslot_start: raw[3],
		timeslot_end: raw[4],
		unfulfilled_count: raw[5],
	});
	return parsed.success ? parsed.data : undefined;
}

/** The existing full-record fingerprint is the commitment to the projection.
 * Store candidates by fingerprint so skipped/refused emissions cannot replace
 * the saved values when the existing cursor rolls back its fingerprint. */
export class OrderProjectionCursor {
	private readonly candidates = new Map<string, Map<string, Fields>>();
	private readonly observed = new Set<string>();

	private readonly fingerprints: FingerprintCursor;

	constructor(fingerprints: FingerprintCursor, raw: unknown) {
		this.fingerprints = fingerprints;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		for (const [id, value] of Object.entries(raw)) {
			const fingerprint = fingerprints.priorFingerprint(id);
			const projection = decode(value);
			if (fingerprint && projection)
				this.candidates.set(id, new Map([[fingerprint, projection]]));
		}
	}

	/** The fields of the order as it was sent, when the position holds them. */
	private sent(id: string): Fields | undefined {
		const fingerprint = this.observed.has(id)
			? this.fingerprints.toState()[id]
			: this.fingerprints.priorFingerprint(id);
		return fingerprint ? this.candidates.get(id)?.get(fingerprint) : undefined;
	}

	/** Whether sending the record could take a field away from the stored one.
	 * What a visible card cannot say is filled by `mergeFallback`. */
	saysLess(record: OrdersRecord, source: "structured" | "dom"): boolean {
		const sent = this.sent(record.id);
		const now = project(record);
		if (!sent) return now.includes(null);
		return (
			source === "structured" &&
			project(sent).some((value, i) => value !== null && now[i] === null)
		);
	}

	/** Fills what the visible page cannot say from the order as it was sent. A
	 * position of an earlier version holds no such values: the order is then
	 * sent as the page shows it, because a change must never be held back. */
	mergeFallback(record: OrdersRecord): void {
		const previous = this.sent(record.id);
		if (previous) {
			const status = record.status ?? previous.status;
			Object.assign(record, previous, { status });
			// Both belong to the status before: beside a new one they are not known.
			if (status !== previous.status) {
				record.status_code = null;
				record.unfulfilled_count = null;
			}
		}
	}

	note(record: OrdersRecord): void {
		this.observed.add(record.id);
		let candidates = this.candidates.get(record.id);
		if (!candidates) {
			candidates = new Map();
			this.candidates.set(record.id, candidates);
		}
		const {
			status,
			status_code,
			store_name,
			timeslot_start,
			timeslot_end,
			unfulfilled_count,
		} = record;
		candidates.set(recordFingerprint(record), {
			status,
			status_code,
			store_name,
			timeslot_start,
			timeslot_end,
			unfulfilled_count,
		});
	}

	toState(): Record<string, Projection> {
		const fingerprints = this.fingerprints.toState();
		const entries: Array<[string, Projection]> = [];
		for (const [id, fingerprint] of Object.entries(fingerprints)) {
			const previous = this.candidates.get(id)?.get(fingerprint);
			if (previous) entries.push([id, project(previous)]);
		}
		return Object.fromEntries(entries);
	}
}
