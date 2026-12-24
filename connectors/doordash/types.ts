// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Parsed shapes for the DoorDash connector. Extracted from index.ts so
// parsers.ts and tests can import them without pulling in the Playwright-
// flavored runtime entry.
//
// These shapes come from three sources, none of which is a capture made for
// this connector:
//   1. The legacy Playwright scraper's own GraphQL response walk
//      (data-connectors/doordash/doordash-playwright.js), which reads
//      `getConsumerOrdersWithDetails` responses via fields like
//      `store.name`, `orderUuid`, `createdAt`, `totalCharged.unitAmount`,
//      `deliveryStatus`, `orderItems[].name/quantity/price`.
//   2. DoorDash's known public GraphQL conventions (money as a `MonetaryFields`
//      object with `unitAmount` in cents + `displayString`; deliveries expose
//      a `deliveryAddress` object with `printableAddress`).
//   3. The orders page's own query text, as public clients replay it
//      (NateShoffner/doordash-total `orders.py`, bertrandom/doordash-analyzer
//      `app.js`): items in `orders[].items[]`, `grandTotal.currency`,
//      `paymentCard`, `cancelledAt`, `fulfilledAt`. It names no `orderItems`
//      or `deliveryStatus`. `originalItemPrice` is cents for one unit
//      (ennucore/doordash-wrapped multiplies it by `quantity`).
//
// Every field below is optional/nullable at the type level — the parser
// never assumes a field is present and always falls back to `null`.

/** DoorDash's money envelope: cents in `unitAmount`, humanized in `displayString`. */
export interface DoorDashMonetaryFields {
	currency?: string | null;
	displayString?: string | null;
	unitAmount?: number | null;
}

export interface DoorDashDeliveryAddress {
	formattedAddress?: string | null;
	printableAddress?: string | null;
	shortName?: string | null;
}

export interface DoorDashStore {
	name?: string | null;
}

export interface DoorDashItemExtra {
	orderItemExtraOptions?:
		| {
				name?: string | null;
				orderItemExtras?: DoorDashItemExtra[] | null;
		  }[]
		| null;
}

export interface DoorDashOrderItem {
	name?: string | null;
	orderItemExtras?: DoorDashItemExtra[] | null;
	originalItemPrice?: number | null;
	price?: DoorDashMonetaryFields | string | number | null;
	quantity?: number | null;
}

/** One entry from the `getConsumerOrdersWithDetails` GraphQL response
 *  (or the per-order detail query DoorDash's order detail page fires). */
export interface DoorDashOrderNode {
	cancelledAt?: string | null;
	createdAt?: string | null;
	deliveryAddress?: DoorDashDeliveryAddress | null;
	deliveryFee?: DoorDashMonetaryFields | null;
	deliveryStatus?: string | null;
	fulfilledAt?: string | null;
	grandTotal?: DoorDashMonetaryFields | null;
	orderItems?: DoorDashOrderItem[] | null;
	/** One cart per person who ordered; a group order has several. */
	orders?: { items?: DoorDashOrderItem[] | null }[] | null;
	orderUuid?: string | null;
	paymentCard?: { last4?: string | null; type?: string | null } | null;
	serviceFee?: DoorDashMonetaryFields | null;
	store?: DoorDashStore | null;
	subtotal?: DoorDashMonetaryFields | null;
	tax?: DoorDashMonetaryFields | null;
	tip?: DoorDashMonetaryFields | null;
	totalCharged?: DoorDashMonetaryFields | null;
}

// ─── Emitted record shapes ──────────────────────────────────────────────

/** `orders` stream record — see manifests/doordash.json for the wire schema. */
export interface OrderRecord {
	currency: string | null;
	delivery_address: string | null;
	delivery_fee_cents: number | null;
	id: string;
	item_count: number | null;
	order_date: string | null;
	payment_method_summary: string | null;
	restaurant_name: string | null;
	service_fee_cents: number | null;
	status: string | null;
	subtotal_cents: number | null;
	tax_cents: number | null;
	tip_cents: number | null;
	total_cents: number | null;
	[field: string]: unknown;
}

/** `order_items` stream record. */
export interface OrderItemRecord {
	currency: string | null;
	customizations: string[];
	id: string;
	name: string;
	order_id: string;
	quantity: number;
	unit_price_cents: number | null;
	[field: string]: unknown;
}
