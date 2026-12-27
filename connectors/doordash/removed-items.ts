// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Items that were taken out of an order while it was still open.
 *
 * An item id is the order id and the item's place in the list, so a list that
 * became shorter leaves the records of its former last places behind. DoorDash
 * states no item count, so a short list alone proves nothing. Items are removed
 * only when the order was delivered and two syncs read the same shorter list.
 *
 * The position holds an order from the time it is seen open until its delivered
 * list is as long as what is stored, or the difference is settled. An order
 * that was cancelled keeps all its items. An order that a whole walk no longer
 * shows is forgotten, and its items stay.
 */

import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import type { OrderPhase } from "./parsers.ts";
import type { OrderItemRecord } from "./types.ts";

interface OpenOrder {
	/** How many places of this order may be stored. */
	readonly stored: number;
	/** The shorter list that one sync read after the delivery. */
	readonly shorter?: string;
}

export interface OrderItemsPosition {
	readonly open_orders: Readonly<Record<string, OpenOrder>>;
}

export const orderItemId = (orderId: string, place: number): string =>
	`${orderId}-item-${place}`;

function readPosition(value: unknown): Map<string, OpenOrder> {
	const orders = (value as Partial<OrderItemsPosition> | null | undefined)
		?.open_orders;
	const known = new Map<string, OpenOrder>();
	if (typeof orders !== "object" || orders === null) return known;
	for (const [id, entry] of Object.entries(orders)) {
		const { stored, shorter } = (entry ?? {}) as Partial<OpenOrder>;
		if (typeof stored !== "number" || !Number.isInteger(stored) || stored < 1)
			continue;
		known.set(id, {
			stored,
			...(typeof shorter === "string" ? { shorter } : {}),
		});
	}
	return known;
}

export interface ReadOrder {
	readonly id: string;
	/** How many items the list named, readable or not. */
	readonly listed: number;
	readonly phase: OrderPhase;
	readonly records: readonly OrderItemRecord[];
	/** Every part of the order had a list and every item in it can be stored. */
	readonly whole: boolean;
}

export function openRemovedItems(saved: unknown): {
	/** Takes one order as read; returns the ids of items to remove. */
	take: (order: ReadOrder) => string[];
	/** Undefined when nothing is saved and nothing has to be. `wholeHistory`:
	 * the sync read the order list to its end. */
	position: (wholeHistory: boolean) => OrderItemsPosition | undefined;
} {
	const orders = readPosition(saved);
	const hadOrders = orders.size > 0;
	const shown = new Set<string>();
	return {
		take({ id, listed, phase, records, whole }) {
			shown.add(id);
			const known = orders.get(id);
			const stored = Math.max(known?.stored ?? 0, listed);
			if (phase === "cancelled") {
				orders.delete(id);
				return [];
			}
			if (!whole) {
				// Not a reading of the list: it neither counts nor resets.
				if (stored > 0 && (known || phase === "open"))
					orders.set(id, { ...known, stored });
				return [];
			}
			if (phase === "open") {
				orders.set(id, { stored });
				return [];
			}
			if (records.length === stored) {
				orders.delete(id);
				return [];
			}
			const list = recordFingerprint({ id, items: records });
			if (known?.shorter !== list) {
				orders.set(id, { stored, shorter: list });
				return [];
			}
			orders.delete(id);
			return Array.from({ length: stored - records.length }, (_, i) =>
				orderItemId(id, records.length + i),
			);
		},
		position(wholeHistory) {
			const kept = [...orders].filter(([id]) => !wholeHistory || shown.has(id));
			return kept.length > 0 || hadOrders
				? { open_orders: Object.fromEntries(kept) }
				: undefined;
		},
	};
}
