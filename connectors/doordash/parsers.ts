// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the DoorDash connector. Kept free of Playwright / Node
// I/O so they can be unit-tested in isolation. The network-capture loop,
// browser lifecycle, and orchestration live in index.ts.

import { orderItemId } from "./removed-items.ts";
import type {
	DoorDashItemExtra,
	DoorDashMonetaryFields,
	DoorDashOrderItem,
	DoorDashOrderNode,
	OrderItemRecord,
	OrderRecord,
} from "./types.ts";

// ─── Field helpers ──────────────────────────────────────────────────────

/**
 * DoorDash's own GraphQL money envelope is `{ unitAmount: <cents>, displayString }`.
 * `unitAmount` is already integer minor units (cents) — contract D4. Some
 * responses (and the legacy scraper's DOM fallback) instead hand back a bare
 * display string like `"$12.34"`; parse that as a last resort. Never guess a
 * value from a display string that doesn't parse cleanly — return null.
 */
const DOLLAR_STRING_RE = /^\$?(\d+|\d{1,3}(?:,\d{3})+)\.(\d{2})$/;

export function centsFromMonetary(
	value: DoorDashMonetaryFields | string | number | null | undefined,
): number | null {
	if (value === null || value === undefined) {
		return null;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? Math.round(value) : null;
	}
	if (typeof value === "string") {
		const m = DOLLAR_STRING_RE.exec(value.trim());
		if (!m) {
			return null;
		}
		const dollars = Number(m[1]?.replace(/,/g, ""));
		const cents = Number(m[2]);
		if (!(Number.isFinite(dollars) && Number.isFinite(cents))) {
			return null;
		}
		return Math.round(dollars * 100 + cents);
	}
	if (
		typeof value.unitAmount === "number" &&
		Number.isFinite(value.unitAmount)
	) {
		return Math.round(value.unitAmount);
	}
	if (value.displayString) {
		return centsFromMonetary(value.displayString);
	}
	return null;
}

/**
 * DoorDash's `createdAt` is an ISO-8601 datetime on every observed shape
 * (legacy scraper's `createdAt`/`submittedAt` fields). Reject anything that
 * doesn't parse as a valid date rather than guessing — contract D4: an
 * unparseable value is null, never fabricated.
 */
export function normalizeOrderDate(
	raw: string | null | undefined,
): string | null {
	if (!raw) {
		return null;
	}
	const d = new Date(raw);
	if (Number.isNaN(d.getTime())) {
		return null;
	}
	return d.toISOString();
}

export function deliveryAddressText(
	address: DoorDashOrderNode["deliveryAddress"],
): string | null {
	if (!address) {
		return null;
	}
	return (
		address.printableAddress ??
		address.formattedAddress ??
		address.shortName ??
		null
	);
}

export function restaurantName(
	store: DoorDashOrderNode["store"],
): string | null {
	return store?.name ?? null;
}

/** Stable, source-local order id. DoorDash's `orderUuid` is the platform's
 *  own primary key for an order — never derive a synthetic id. */
export function orderId(node: DoorDashOrderNode): string | null {
	const id = node.orderUuid;
	return typeof id === "string" && id.trim().length > 0 ? id : null;
}

/** The items of every cart in the order. `unread` is true when the order, or
 *  one of its carts, came without an item list. Such an order gives no items:
 *  item ids count across the carts, so the items of the readable carts would
 *  take the ids, and overwrite the stored records, of others. */
export function orderItems(node: DoorDashOrderNode): {
	items: DoorDashOrderItem[];
	unread: boolean;
} {
	const carts = Array.isArray(node.orders)
		? node.orders.map((cart) => cart?.items)
		: [node.orderItems];
	const read = carts.filter((items) => Array.isArray(items));
	const items = read.flat();
	const unread = read.length < carts.length || items.length === 0;
	return { items: unread ? [] : items, unread };
}

const CURRENCY_RE = /^[A-Z]{3}$/;

function orderCurrency(node: DoorDashOrderNode): string | null {
	const currency = node.totalCharged?.currency ?? node.grandTotal?.currency;
	return currency && CURRENCY_RE.test(currency) ? currency : null;
}

function orderStatus(node: DoorDashOrderNode): string | null {
	if (node.deliveryStatus) return node.deliveryStatus;
	if (node.cancelledAt) return "cancelled";
	return node.fulfilledAt ? "fulfilled" : null;
}

export type OrderPhase = "open" | "delivered" | "cancelled";

/** `fulfilledAt` and `cancelledAt` are what the orders page asks for;
 *  `deliveryStatus` is an older shape. Anything unknown counts as open. */
export function orderPhase(node: DoorDashOrderNode): OrderPhase {
	const status = node.deliveryStatus?.toLowerCase() ?? "";
	if (node.cancelledAt || /cancel/.test(status)) return "cancelled";
	if (node.fulfilledAt || status === "delivered") return "delivered";
	return "open";
}

function paymentMethod(card: DoorDashOrderNode["paymentCard"]): string | null {
	return card?.type && card.last4
		? `${card.type} ending in ${card.last4}`
		: null;
}

// ─── Record builders ────────────────────────────────────────────────────

export function orderRecord(node: DoorDashOrderNode): OrderRecord | null {
	const id = orderId(node);
	if (!id) {
		return null;
	}
	const { items, unread } = orderItems(node);
	return {
		id,
		order_date: normalizeOrderDate(node.createdAt),
		restaurant_name: restaurantName(node.store),
		status: orderStatus(node),
		subtotal_cents: centsFromMonetary(node.subtotal),
		tax_cents: centsFromMonetary(node.tax),
		tip_cents: centsFromMonetary(node.tip),
		delivery_fee_cents: centsFromMonetary(node.deliveryFee),
		service_fee_cents: centsFromMonetary(node.serviceFee),
		total_cents:
			centsFromMonetary(node.totalCharged) ??
			centsFromMonetary(node.grandTotal),
		currency: orderCurrency(node),
		delivery_address: deliveryAddressText(node.deliveryAddress),
		payment_method_summary: paymentMethod(node.paymentCard),
		item_count: unread ? null : items.length,
	};
}

function itemName(item: DoorDashOrderItem | null): string | null {
	const name = item?.name;
	return typeof name === "string" && name.trim().length > 0 ? name : null;
}

/** Names of the options chosen for an item, including options of options. */
function chosenOptions(
	extras: DoorDashItemExtra[] | null | undefined,
): string[] {
	return (extras ?? []).flatMap((extra) =>
		(extra?.orderItemExtraOptions ?? []).flatMap((option) => [
			...(option?.name ? [option.name] : []),
			...chosenOptions(option?.orderItemExtras),
		]),
	);
}

/**
 * Build the child `order_items` records for one order. DoorDash's order
 * items do not carry a stable platform-issued item id in the shapes the
 * legacy scraper observed, so the record key is composed from the parent
 * order id + a stable positional index — stable across runs because
 * DoorDash's own order-items array order is stable for an immutable,
 * already-delivered order (contract: historical orders don't reorder their
 * own line items).
 */
export function orderItemRecords(
	parentOrderId: string,
	items: readonly DoorDashOrderItem[] | null | undefined,
	currency: string | null = null,
): OrderItemRecord[] {
	if (!items) {
		return [];
	}
	const out: OrderItemRecord[] = [];
	items.forEach((item, index) => {
		const name = itemName(item);
		if (!name) {
			return;
		}
		const quantityRaw = item.quantity;
		const quantity =
			typeof quantityRaw === "number" && Number.isFinite(quantityRaw)
				? Math.max(0, Math.round(quantityRaw))
				: 1;
		out.push({
			id: orderItemId(parentOrderId, index),
			order_id: parentOrderId,
			name,
			quantity,
			unit_price_cents: centsFromMonetary(item.originalItemPrice ?? item.price),
			currency,
			customizations: chosenOptions(item.orderItemExtras),
		});
	});
	return out;
}

// ─── Response walking ───────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * DoorDash's GraphQL response envelope nests the order list at a path that
 * varies with the operation (`getConsumerOrdersWithDetails` vs. per-order
 * detail queries) and DoorDash has changed that nesting before (the legacy
 * scraper's own `findOrdersInResponse` walks the whole tree for exactly this
 * reason). This applies the same structural heuristic — the first array of
 * objects whose first non-null element looks like an order (has a `store`,
 * `orderUuid`, or `createdAt` field) — rather than a single brittle path.
 * A known partial response may have an unreadable entry before a valid sibling.
 */
function looksLikeOrderNode(value: unknown): value is DoorDashOrderNode {
	if (!isRecord(value)) {
		return false;
	}
	return (
		"orderUuid" in value ||
		"store" in value ||
		"createdAt" in value ||
		"deliveryStatus" in value
	);
}

function looksLikeOrderList(
	values: unknown[],
	recoverLaterSibling: boolean,
): boolean {
	return recoverLaterSibling
		? values.some(looksLikeOrderNode)
		: looksLikeOrderNode(values.find((node) => node !== null));
}

/** Counts are non-enumerable so existing array consumers see only valid orders. */
export type ParsedDoorDashOrders = DoorDashOrderNode[] & {
	readonly rawLength: number;
	readonly invalidMembers: number;
	/** A list of orders was identified, even if it contributed no new orders. */
	readonly recognized: boolean;
	/** True only when the response carried an explicit empty orders list:
	 * DoorDash's own end-of-history signal, distinct from a missing or
	 * unparseable list. */
	readonly explicitEmpty: boolean;
};

function withOrderCounts(
	rows: readonly unknown[],
	explicitEmpty = false,
	recognized = true,
): ParsedDoorDashOrders {
	const orders = rows.filter(
		(row): row is DoorDashOrderNode => isRecord(row) && orderId(row) !== null,
	);
	return Object.defineProperties(orders, {
		rawLength: { value: rows.length },
		invalidMembers: { value: rows.length - orders.length },
		explicitEmpty: { value: explicitEmpty },
		recognized: { value: recognized },
	}) as ParsedDoorDashOrders;
}

export function findOrderNodesInResponse(
	body: unknown,
	depth = 0,
	recoverLaterSibling = false,
): ParsedDoorDashOrders | null {
	let fallback: readonly unknown[] | undefined;
	const matched = findOrderList(body, depth, recoverLaterSibling, (rows) => {
		fallback ??= rows;
	});
	return (
		matched ??
		(fallback ? withOrderCounts(fallback, fallback.length === 0) : null)
	);
}

/** Names under which an order list with no order-like entry, such as the
 *  empty page that ends the history, is still known to be the order list. */
const ORDER_LIST_KEYS = new Set(["getConsumerOrdersWithDetails", "orders"]);

function findOrderList(
	body: unknown,
	depth: number,
	recoverLaterSibling: boolean,
	noteFallback: (rows: readonly unknown[]) => void,
): ParsedDoorDashOrders | null {
	if (body === null || body === undefined || depth > 6) {
		return null;
	}
	if (Array.isArray(body)) {
		if (looksLikeOrderList(body, recoverLaterSibling)) {
			return withOrderCounts(body);
		}
		for (const entry of body) {
			const found = findOrderList(
				entry,
				depth + 1,
				recoverLaterSibling,
				noteFallback,
			);
			if (found) {
				return found;
			}
		}
		return null;
	}
	if (isRecord(body)) {
		for (const key of Object.keys(body)) {
			const value = body[key];
			if (
				Array.isArray(value) &&
				looksLikeOrderList(value, recoverLaterSibling)
			) {
				return withOrderCounts(value);
			}
		}
		for (const key of Object.keys(body)) {
			const value = body[key];
			if (ORDER_LIST_KEYS.has(key) && Array.isArray(value)) {
				noteFallback(value);
			}
			const found = findOrderList(
				value,
				depth + 1,
				recoverLaterSibling,
				noteFallback,
			);
			if (found) {
				return found;
			}
		}
	}
	return null;
}

/** Parse one `getConsumerOrdersWithDetails`-shaped GraphQL response body
 *  into order nodes. An unmatched response is an unrecognized empty array,
 *  not an explicit empty orders page. */
export function parseOrdersResponse(
	body: unknown,
	recoverLaterSibling = false,
): ParsedDoorDashOrders {
	const data = isRecord(body) && "data" in body ? body.data : body;
	return (
		findOrderNodesInResponse(data, 0, recoverLaterSibling) ??
		withOrderCounts([], false, false)
	);
}
