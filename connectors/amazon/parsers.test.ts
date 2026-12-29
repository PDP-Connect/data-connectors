// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixturesDir } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import {
	buildOrderItemRecord,
	buildOrderRecord,
	countOrderCardsWithoutOrderId,
	itemId,
	mergeDetailByKey,
	mergeOrderItems,
	parseAmazonProfileDom,
	parseCurrencyCents,
	parseOrderDate,
	parseOrderDetailDom,
	parseOrdersListDom,
	isActualReturn,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import { AMAZON_STORES } from "./stores.ts";
import type { DetailItem, ListPageOrder, OrderDetail } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dirname, "__fixtures__");
const LOCAL_RAW_DIR = join(
	__dirname,
	"..",
	"..",
	"fixtures",
	"amazon",
	"raw",
	"2026-04-23T00-13-01-167Z",
	"dom",
);
const SCRUBBED_FIXTURE_DIR = join(
	fixturesDir("amazon"),
	"scrubbed",
	"pilot-real-shape",
	"dom",
);

function readFixture(relPath: string): string {
	return readFileSync(join(FIXTURE_DIR, relPath), "utf8");
}

// ─── parseOrderDate ──────────────────────────────────────────────────────

test("parseOrderDate: common value-span forms", () => {
	const cases: [string, string][] = [
		["January 5, 2024", "2024-01-05"],
		["Jan 5, 2024", "2024-01-05"],
		["December 31, 2023", "2023-12-31"],
		// ISO date (Date parses as UTC midnight)
		["2024-01-05", "2024-01-05"],
		// RFC 2822-ish
		["Fri, 05 Jan 2024 00:00:00 GMT", "2024-01-05"],
	];
	for (const [raw, expected] of cases) {
		assert.equal(parseOrderDate(raw), expected, `input=${JSON.stringify(raw)}`);
	}
});

test("parseOrderDate: returns null for empty / nullish / malformed", () => {
	assert.equal(parseOrderDate(undefined), null);
	assert.equal(parseOrderDate(null), null);
	assert.equal(parseOrderDate(""), null);
	assert.equal(parseOrderDate("not a date at all"), null);
	assert.equal(parseOrderDate("Febtober 99, 2099"), null);
});

test("parseOrderDate: V8 Date parser is lenient with label-prefixed input", () => {
	// Discovered while writing tests: `new Date("Ordered on January 5, 2024")`
	// is accepted by V8 and yields the correct day — it silently ignores
	// the prefix. In practice the connector never passes such strings
	// (it calls findHeaderValue which returns the value span separately
	// from the label), so this is a harmless quirk, not a bug. Recording
	// the behavior in a test so any future divergence is intentional.
	assert.equal(parseOrderDate("Ordered on January 5, 2024"), "2024-01-05");
});

// ─── parseCurrencyCents ──────────────────────────────────────────────────

test("parseCurrencyCents: basic dollar amounts", () => {
	assert.equal(parseCurrencyCents("$0.99"), 99);
	assert.equal(parseCurrencyCents("$1"), 100);
	assert.equal(parseCurrencyCents("$15.54"), 1554);
});

test("parseCurrencyCents: handles thousands separators", () => {
	// Regression: the old regex stopped at the comma and read "$1,234.56" as
	// 100 cents. Amazon totals >= $1,000 would be dramatically understated.
	assert.equal(parseCurrencyCents("$1,234.56"), 123_456);
	assert.equal(parseCurrencyCents("$12,345.00"), 1_234_500);
	assert.equal(parseCurrencyCents("$1,000,000"), 100_000_000);
});

test("parseCurrencyCents: handles negative values (leading minus or parens)", () => {
	// Refund amounts on detail pages can be negative. Previously the sign
	// was dropped and a refund was recorded as a positive charge.
	assert.equal(parseCurrencyCents("-$5.00"), -500);
	assert.equal(parseCurrencyCents("($5.00)"), -500);
	assert.equal(parseCurrencyCents("-$1,234.56"), -123_456);
});

test("parseCurrencyCents: unparseable / empty / nullish returns null", () => {
	assert.equal(parseCurrencyCents(undefined), null);
	assert.equal(parseCurrencyCents(null), null);
	assert.equal(parseCurrencyCents(""), null);
	assert.equal(parseCurrencyCents("Free"), null);
	assert.equal(parseCurrencyCents("$"), null);
	assert.equal(parseCurrencyCents("no digits here"), null);
});

// ─── itemId ──────────────────────────────────────────────────────────────

test("itemId: prefers ASIN when present", () => {
	assert.equal(
		itemId("111-2222222-3333333", { asin: "B01ABCDEFG", name: "Widget" }),
		"111-2222222-3333333|B01ABCDEFG",
	);
});

test("itemId: falls back to normalized name when ASIN missing", () => {
	assert.equal(
		itemId("111-2222222-3333333", { asin: null, name: "Super Widget" }),
		"111-2222222-3333333|super widget",
	);
});

test("itemId: normalizes whitespace in name fallback", () => {
	assert.equal(
		itemId("111-2222222-3333333", { name: "  Super   Widget\tPro\n" }),
		"111-2222222-3333333|super widget pro",
	);
});

test("itemId: falls back to 'unknown' when both ASIN and name are absent/empty", () => {
	assert.equal(
		itemId("111-2222222-3333333", {}),
		"111-2222222-3333333|unknown",
	);
	assert.equal(
		itemId("111-2222222-3333333", { asin: null, name: "" }),
		"111-2222222-3333333|unknown",
	);
	// Whitespace-only name collapses to empty -> falsy -> "unknown"
	assert.equal(
		itemId("111-2222222-3333333", { name: "   " }),
		"111-2222222-3333333|unknown",
	);
});

// ─── mergeDetailByKey (covered as a sanity check on the extracted helper) ─

// ─── parseOrdersListDom ──────────────────────────────────────────────────

test("parseOrdersListDom: scrubbed real-shape fixture extracts full orders", () => {
	const html = readFileSync(
		join(SCRUBBED_FIXTURE_DIR, "orders-list-2026.html"),
		"utf8",
	);
	const orders = parseOrdersListDom(html);
	assert.equal(orders.length, 1);
	const [o] = orders;
	assert.ok(o);
	assert.equal(o.orderId, "113-7654321-4567890");
	assert.equal(o.orderDateRaw, "April 18, 2026");
	assert.equal(o.orderTotal, "$86.42");
	assert.equal(
		o.deliveryStatus,
		"Delivered April 20 to [REDACTED_NAME] at [REDACTED_ADDRESS]",
	);
	assert.equal(o.items.length, 2);
	assert.deepEqual(o.items[0], {
		name: "Noise Canceling Headphones",
		url: "https://www.amazon.com/dp/B0REALSH1A?ref=ppx_yo_dt_b_product_details",
		asin: "B0REALSH1A",
	});
	assert.deepEqual(o.items[1], {
		name: "USB-C Travel Charger",
		url: "https://www.amazon.com/gp/product/B0REALSH2B?ref=ppx_yo_dt_b_product_details",
		asin: "B0REALSH2B",
	});
});

test("parseOrdersListDom: empty page returns []", () => {
	assert.deepEqual(
		parseOrdersListDom(
			"<!doctype html><html><body><div>no orders</div></body></html>",
		),
		[],
	);
	assert.deepEqual(parseOrdersListDom(""), []);
});

test("parseOrdersListDom: current order-card.js-order-card markup parses its header fields", () => {
	const html = `<!doctype html><html><body><div id="ordersContainer">
	  <div class="order-card js-order-card">
	    <div class="order-header">
	      <ul>
	        <li class="order-header__header-list-item">
	          <span class="a-color-secondary a-text-caps">Order placed</span>
	          <span>October 17, 2023</span>
	        </li>
	        <li class="order-header__header-list-item">
	          <span class="a-color-secondary a-text-caps">Total</span>
	          <span>$24.68</span>
	        </li>
	        <li class="order-header__header-list-item">
	          <span class="a-color-secondary a-text-caps">Order #</span>
	          <div class="yohtmlc-order-id"><span dir="ltr">114-0000000-0000000</span></div>
	        </li>
	      </ul>
	    </div>
	    <div class="delivery-box__primary-text">Delivered</div>
	  </div>
	</div></body></html>`;
	const orders = parseOrdersListDom(html);
	assert.equal(orders.length, 1);
	assert.equal(orders[0]?.orderId, "114-0000000-0000000");
	assert.equal(orders[0]?.orderDateRaw, "October 17, 2023");
	assert.equal(orders[0]?.orderTotal, "$24.68");
});

// A card that matches `.order-card`/`.js-order-card` but has no
// `.yohtmlc-order-id` (e.g. a never-shipped/cancelled Subscribe & Save order
// rendering under a variant Amazon uses for that order type) is dropped by
// `parseOrdersListDom` with no signal anywhere else in the connector: it
// never reaches the shape-check, so it produces no SKIP_RESULT, no
// coverage-considered id, and no rejection. `countOrderCardsWithoutOrderId`
// is the one place that gap becomes visible.
const NORMAL_CARD_HTML = `
  <div class="order-card js-order-card">
    <div class="order-header">
      <ul>
        <li class="order-header__header-list-item">
          <span class="a-color-secondary a-text-caps">Order placed</span>
          <span>October 17, 2023</span>
        </li>
        <li class="order-header__header-list-item">
          <span class="a-color-secondary a-text-caps">Order #</span>
          <div class="yohtmlc-order-id">
            <span class="a-color-secondary a-text-caps">Order #</span>
            <span dir="ltr">114-0000000-0000000</span>
          </div>
        </li>
      </ul>
    </div>
  </div>`;
const CARD_WITHOUT_ORDER_ID_HTML = `
  <div class="order-card js-order-card">
    <div class="order-header">
      <ul>
        <li class="order-header__header-list-item">
          <span class="a-color-secondary a-text-caps">Order placed</span>
          <span>October 17, 2023</span>
        </li>
      </ul>
    </div>
    <div class="delivery-box">
      <div class="delivery-box__primary-text yohtmlc-shipment-status-primaryText">Cancelled</div>
    </div>
  </div>`;

test("countOrderCardsWithoutOrderId: 0 when every card has a .yohtmlc-order-id", () => {
	const html = `<!doctype html><html><body><div id="ordersContainer">${NORMAL_CARD_HTML}</div></body></html>`;
	assert.equal(countOrderCardsWithoutOrderId(html), 0);
	assert.equal(parseOrdersListDom(html).length, 1);
});

test("countOrderCardsWithoutOrderId: counts a card with no .yohtmlc-order-id that parseOrdersListDom silently drops", () => {
	const html = `<!doctype html><html><body><div id="ordersContainer">${NORMAL_CARD_HTML}${CARD_WITHOUT_ORDER_ID_HTML}</div></body></html>`;
	// The card without an order id vanishes from parseOrdersListDom's output —
	// this is the pre-existing, unfixed behavior of parseOrderCard/findOrderId.
	const orders = parseOrdersListDom(html);
	assert.equal(
		orders.length,
		1,
		"only the normal card survives parseOrdersListDom",
	);
	// countOrderCardsWithoutOrderId is what makes that loss visible.
	assert.equal(countOrderCardsWithoutOrderId(html), 1);
});

test("order cards: a product row in the card style is not an order, and a nested card is one order", () => {
	const page = (cards: string): string =>
		`<!doctype html><html><body><div id="ordersContainer">${cards}</div></body></html>`;
	const buyAgain =
		'<div class="order-card"><h2>Buy it again</h2><a href="/dp/B000000001">Widget</a></div>';
	assert.equal(
		countOrderCardsWithoutOrderId(page(NORMAL_CARD_HTML + buyAgain)),
		0,
	);
	const nested = page(`<div class="order-card">${NORMAL_CARD_HTML}</div>`);
	assert.equal(parseOrdersListDom(nested).length, 1);
	assert.equal(countOrderCardsWithoutOrderId(nested), 0);
	const second = NORMAL_CARD_HTML.replaceAll(
		"114-0000000-0000000",
		"111-0000000-0000002",
	);
	const unreadable =
		'<div class="order-card" data-csa-c-slot-id="amzn1.yourorders.order-card.2"></div>';
	const group = page(
		`<div class="js-order-card">${NORMAL_CARD_HTML}<div class="order-card">${second}</div>${unreadable}</div>`,
	);
	assert.deepEqual(
		parseOrdersListDom(group).map((order) => order.orderId),
		["114-0000000-0000000", "111-0000000-0000002"],
	);
	assert.equal(countOrderCardsWithoutOrderId(group), 1);
	// A card whose content did not load still carries the order marker.
	const notLoaded =
		'<div class="order-card" data-csa-c-slot-id="amzn1.yourorders.order-card.1"></div>';
	assert.equal(countOrderCardsWithoutOrderId(page(notLoaded)), 1);
});

test("parseOrdersListDom: local real fixture parses ≥5 orders with ids + dates", {
	skip: !existsSync(LOCAL_RAW_DIR),
}, () => {
	const path = join(LOCAL_RAW_DIR, "orders-list-2024.html");
	if (!existsSync(path)) {
		return;
	}
	const html = readFileSync(path, "utf8");
	const orders = parseOrdersListDom(html);
	assert.ok(orders.length >= 5, `expected ≥5 orders, got ${orders.length}`);
	for (const o of orders) {
		assert.match(o.orderId, /^\d{3}-\d{7}-\d{7}$/);
		assert.ok(o.orderDateRaw, `order ${o.orderId} missing orderDateRaw`);
	}
});

// A cancelled Subscribe & Save order never ships, so its list card has no
// `.item-box`/`.yohtmlc-product-title` (no items to show) and no parseable
// `$N.NN` total (nothing was charged). `.yohtmlc-shipment-status-primaryText`
// carries the literal text "Cancelled" — confirmed against a real captured
// list page, where Amazon's own inline per-card script string-matches that
// exact class + text to decide whether to hide the "Ask Alexa" pill. Order
// header structure (`.yohtmlc-order-id`, `.order-header__header-list-item`)
// is unchanged from a normal card.
const CANCELLED_LIST_CARD_HTML = `<!doctype html>
<html>
  <body>
    <div id="ordersContainer">
      <div class="order-card js-order-card">
        <div class="order-header">
          <ul>
            <li class="order-header__header-list-item">
              <div>
                <span class="a-color-secondary a-text-caps">Order placed</span>
                <span>October 17, 2023</span>
              </div>
            </li>
            <li class="order-header__header-list-item">
              <div>
                <span class="a-color-secondary a-text-caps">Order #</span>
              </div>
              <div class="yohtmlc-order-id">
                <span class="a-color-secondary a-text-caps">Order #</span>
                <span class="a-color-secondary" dir="ltr">114-8946969-6494660</span>
              </div>
            </li>
          </ul>
        </div>
        <div class="delivery-box">
          <div class="delivery-box__primary-text yohtmlc-shipment-status-primaryText">
            Cancelled
          </div>
        </div>
      </div>
      <div class="order-card js-order-card">
        <div class="order-header">
          <ul>
            <li class="order-header__header-list-item">
              <div>
                <span class="a-color-secondary a-text-caps">Order placed</span>
                <span>October 17, 2023</span>
              </div>
            </li>
            <li class="order-header__header-list-item">
              <div>
                <span class="a-color-secondary a-text-caps">Total</span>
                <span>$14.99</span>
              </div>
            </li>
            <li class="order-header__header-list-item">
              <div>
                <span class="a-color-secondary a-text-caps">Order #</span>
              </div>
              <div class="yohtmlc-order-id">
                <span class="a-color-secondary a-text-caps">Order #</span>
                <span class="a-color-secondary" dir="ltr">114-0000000-0000000</span>
              </div>
            </li>
          </ul>
        </div>
        <div class="delivery-box">
          <div class="delivery-box__primary-text yohtmlc-shipment-status-primaryText">
            Delivered October 19
          </div>
        </div>
        <div class="item-box">
          <div class="a-fixed-left-grid">
            <a href="/dp/B0REALSH1A?ref=fake">
              <img src="https://example.com/img.jpg" />
            </a>
            <span class="yohtmlc-product-title">Synthetic Widget Model A</span>
          </div>
        </div>
      </div>
    </div>
  </body>
</html>`;

test("parseOrdersListDom: cancelled order (no items, no total) parses alongside a normal order on the same page", () => {
	const orders = parseOrdersListDom(CANCELLED_LIST_CARD_HTML);
	assert.equal(
		orders.length,
		2,
		"both the cancelled card and the normal card must be extracted",
	);
	const [cancelled, normal] = orders;
	assert.ok(cancelled);
	assert.equal(cancelled.orderId, "114-8946969-6494660");
	assert.equal(cancelled.orderDateRaw, "October 17, 2023");
	assert.equal(cancelled.orderTotal, null);
	assert.equal(cancelled.deliveryStatus, "Cancelled");
	assert.deepEqual(cancelled.items, []);
	assert.ok(normal);
	assert.equal(normal.orderId, "114-0000000-0000000");
});

// ─── parseOrderDetailDom ─────────────────────────────────────────────────

function syntheticCancellationDetail(message: string, alert = ""): OrderDetail {
	const detail = parseOrderDetailDom(`<div id="orderDetails">
		<div data-component="cancelled">${message}</div>
		<div data-component="alerts">${alert}</div>
		<div data-component="chargeSummary">Grand Total: $42.99</div>
		<div data-component="purchasedItemsRightGrid">
			<div data-component="itemTitle"><a href="/dp/B01ABCDEFG">Synthetic remaining item</a></div>
			<div data-component="unitPrice">$42.99</div>
		</div>
	</div>`);
	assert.ok(detail);
	return detail;
}

function assertWholeOrderCancellationControl(): void {
	for (const text of [
		"This order has been cancelled",
		"Your order has been cancelled.",
	]) {
		const detail = syntheticCancellationDetail(text);
		assert.equal(detail.status_detail, "This order has been cancelled");
		assert.deepEqual(detail.items, []);
		assert.equal(detail.grand_total, null);
	}
}

test("parseOrderDetailDom: item cancellation preserves purchase unlike whole-order cancellation", () => {
	assertWholeOrderCancellationControl();
	const detail = syntheticCancellationDetail("One item has been cancelled");
	assert.equal(detail.status_detail, "One item has been cancelled");
	assert.equal(detail.grand_total, "$42.99");
	assert.equal(detail.items.length, 1);
	assert.equal(detail.items[0]?.asin, "B01ABCDEFG");
	assert.equal(detail.items[0]?.unit_price, "$42.99");
});

test("parseOrderDetailDom: unrecognized cancellation wording never destroys an order", () => {
	assertWholeOrderCancellationControl();
	for (const text of [
		"A delivery option has been cancelled",
		"Not this order has been cancelled",
		"This order has been cancelled? Contact support",
		"Cancellation pending",
	]) {
		const detail = syntheticCancellationDetail(text);
		assert.equal(detail.status_detail, null, text);
		assert.equal(detail.grand_total, "$42.99", text);
		assert.equal(detail.items.length, 1, text);
		assert.equal(detail.items[0]?.asin, "B01ABCDEFG", text);
	}
});

test("parseOrderDetailDom: unrecognized cancellation keeps independent alert evidence", () => {
	const detail = syntheticCancellationDetail(
		"Cancellation pending",
		"Arriving tomorrow",
	);
	assert.equal(detail.status_detail, "Arriving tomorrow");
	assert.equal(detail.grand_total, "$42.99");
	assert.equal(detail.items.length, 1);
	assert.equal(detail.items[0]?.asin, "B01ABCDEFG");
	assert.equal(detail.items[0]?.unit_price, "$42.99");
});

test("parseOrderDetailDom: recognized item cancellation takes precedence over alerts", () => {
	const detail = syntheticCancellationDetail(
		"One item has been cancelled",
		"Arriving tomorrow",
	);
	assert.equal(detail.status_detail, "One item has been cancelled");
	assert.equal(detail.grand_total, "$42.99");
	assert.equal(detail.items.length, 1);
	assert.equal(detail.items[0]?.asin, "B01ABCDEFG");
	assert.equal(detail.items[0]?.unit_price, "$42.99");
});

test("parseOrderDetailDom: synthetic-minimal fixture parses full OrderDetail", () => {
	const html = readFixture("order-detail-minimal.html");
	const d = parseOrderDetailDom(html);
	assert.ok(d, "expected non-null OrderDetail");
	assert.equal(d.grand_total, "$42.99");
	assert.equal(d.recipient_name, "Fictional Person");
	assert.equal(
		d.shipping_address_summary,
		"Fictional Person, 123 Placeholder Ln, Fakeville, TX 00000",
	);
	assert.equal(d.payment_method_summary, "Visa ending in 1234");
	assert.equal(d.gift_order, false);
	assert.equal(d.digital_order, false);
	assert.equal(d.status_detail, null);
	assert.equal(d.items.length, 1);
	const [item] = d.items;
	assert.ok(item);
	assert.equal(item.asin, "B01ABCDEFG");
	assert.equal(item.name, "Synthetic Widget Model A");
	assert.equal(item.url, "https://www.amazon.com/dp/B01ABCDEFG?ref=fake");
	assert.equal(item.seller, "Fictional Seller Inc");
	assert.equal(item.unit_price, "$39.99");
	assert.equal(item.line_total, "$39.99");
	assert.equal(item.price_per_weight_unit, null);
	assert.equal(item.weight_quantity, null);
	assert.equal(item.weight_unit, null);
	assert.equal(item.currency, "USD");
	assert.equal(item.quantity, 1);
	assert.equal(item.item_image_url, "https://example.com/img.jpg");
	assert.equal(item.refund_status, null);
	const rec = buildOrderItemRecord("111-2222222-3333333", "2024-01-15", {
		...item,
	});
	assert.equal(rec.unit_price_cents, 3999);
	assert.equal(rec.line_total_cents, 3999);
});

test("buildOrderItemRecord: line total and weight fields pass through; inexact unit stays null", () => {
	const rec = buildOrderItemRecord("111-2222222-3333333", "2024-01-15", {
		name: "Widget",
		unit_price: null,
		line_total: "$10.00",
		price_per_weight_unit: null,
		weight_quantity: null,
		weight_unit: null,
		currency: "USD",
		quantity: 3,
	});
	assert.equal(rec.unit_price_cents, null);
	assert.equal(rec.line_total_cents, 1000);
	assert.equal(rec.currency, "USD");
});

test("parseOrderDetailDom: fopo Whole Foods detail fixture parses alternate detail shape", () => {
	const html = readFixture("order-detail-fopo-minimal.html");
	const d = parseOrderDetailDom(html);
	assert.ok(d, "expected non-null OrderDetail");
	assert.equal(d.grand_total, "$10.50");
	assert.equal(d.payment_method_summary, "Visa ending in 1234");
	assert.equal(
		d.shipping_address_summary,
		"Whole Foods Market, 123 Placeholder Rd, Fakeville, TX 00000",
	);
	assert.equal(
		d.status_detail,
		"Purchased at Whole Foods Market - Fictional Store",
	);
	assert.equal(d.gift_order, false);
	assert.equal(d.digital_order, false);
	assert.equal(d.items.length, 2);
	// Weighed: 1.5 lb at $3.00/lb, $4.50 for the line. The per-pound price
	// is not a unit price and 1.5 is not a counted quantity.
	assert.deepEqual(d.items[0], {
		asin: "B01FOPO001",
		name: "Fictional Market Apples",
		url: "https://www.amazon.com/dp/B01FOPO001?ref_=wfmInStore_food_od_product_details",
		unit_price: null,
		line_total: "$4.50",
		price_per_weight_unit: "$3.00",
		weight_quantity: 1.5,
		weight_unit: "lb",
		currency: "USD",
		quantity: 1,
		seller: null,
		item_image_url: "https://example.com/fopo-a.jpg",
		refund_status: null,
	});
	// Counted: Qty 2 beside $6.00 is the line total, so one unit is $3.00.
	assert.deepEqual(d.items[1], {
		asin: null,
		name: "Fictional Bulk Peaches",
		url: null,
		unit_price: "$3.00",
		line_total: "$6.00",
		price_per_weight_unit: null,
		weight_quantity: null,
		weight_unit: null,
		currency: "USD",
		quantity: 2,
		seller: null,
		item_image_url: "https://example.com/fopo-b.jpg",
		refund_status: null,
	});
	const weighed = buildOrderItemRecord("111-2222222-3333333", "2024-01-15", {
		...d.items[0],
	});
	assert.equal(weighed.unit_price_cents, null);
	assert.equal(weighed.line_total_cents, 450);
	assert.equal(weighed.price_per_weight_unit_cents, 300);
	assert.equal(weighed.weight_quantity, 1.5);
	assert.equal(weighed.weight_unit, "lb");
	assert.equal(weighed.quantity, 1);
	assert.equal(weighed.currency, "USD");
	const counted = buildOrderItemRecord("111-2222222-3333333", "2024-01-15", {
		...d.items[1],
	});
	assert.equal(counted.unit_price_cents, 300);
	assert.equal(counted.line_total_cents, 600);
	assert.equal(counted.quantity, 2);
});

for (const linked of [false, true]) {
	test(`fopo distinguishes real quantity from Qty in ${linked ? "a linked title" : "an unlinked title"}`, () => {
		const base = readFixture("order-detail-fopo-minimal.html");
		const title = "Qty: 12 Bulk Peaches";
		const label = `<span class="a-size-small">${title}</span>`;
		const itemTitle = linked ? `<a href="/dp/B02FOPO002">${label}</a>` : label;
		const html = base
			.replace(
				'<span class="a-size-small">Fictional Bulk Peaches</span>',
				itemTitle,
			)
			.replace(
				/(<div class="a-column a-span2 a-span-last">\s*<div class="a-section a-text-right">\s*<span class="a-size-small">\$6\.00<\/span>)/,
				'</div><div class="a-row a-spacing-none">$1',
			)
			.replace(
				'<span class="a-size-small">Qty: 2</span>',
				'<span class="a-size-small">Package says Qty: 12</span></div><div class="a-row a-spacing-none"><span class="a-size-small">Qty: 2</span>',
			);
		assert.notEqual(html, base);
		const item = parseOrderDetailDom(html)?.items.find(
			(value) => value.name === title,
		);
		assert.ok(item);
		assert.equal(item.quantity, 2);
		assert.equal(item.unit_price, "$3.00");
		assert.equal(item.line_total, "$6.00");
	});
}

test("parseOrderDetailDom: ufpo grocery detail fixture parses current alternate detail shape", () => {
	const html = readFixture("order-detail-ufpo-minimal.html");
	const d = parseOrderDetailDom(html);
	assert.ok(d, "expected non-null OrderDetail");
	assert.equal(d.grand_total, "$10.50");
	assert.equal(
		d.status_detail,
		"Delivered today · Arrived during the selected window",
	);
	assert.equal(d.payment_method_summary, null);
	assert.equal(d.gift_order, false);
	assert.equal(d.digital_order, false);
	assert.equal(d.items.length, 2);
	assert.deepEqual(d.items[0], {
		asin: "B01UFPO001",
		name: "Fictional Grocery Apples",
		url: "https://www.amazon.com/gp/product/B01UFPO001?ref_=uff_od_product",
		unit_price: "$3.00",
		line_total: "$3.00",
		price_per_weight_unit: null,
		weight_quantity: null,
		weight_unit: null,
		currency: "USD",
		quantity: 1,
		seller: null,
		item_image_url: "https://example.com/ufpo-a.jpg",
		refund_status: "Delivered",
	});
	// The total column is the line total: Qty 2, $6.00 line, $3.00 a unit.
	assert.deepEqual(d.items[1], {
		asin: "B02UFPO002",
		name: "Fictional Grocery Peaches",
		url: "https://www.amazon.com/dp/B02UFPO002?ref_=uff_od_product",
		unit_price: "$3.00",
		line_total: "$6.00",
		price_per_weight_unit: null,
		weight_quantity: null,
		weight_unit: null,
		currency: "USD",
		quantity: 2,
		seller: null,
		item_image_url: "https://example.com/ufpo-b.jpg",
		refund_status: null,
	});
});

test("parseOrderDetailDom: a shown count out of range does not invent a line total", () => {
	const html = readFixture("order-detail-minimal.html").replace(
		'<div data-component="unitPrice">',
		'<div class="od-item-view-qty"><span>1000</span></div><div data-component="unitPrice">',
	);
	const item = parseOrderDetailDom(html)?.items[0];
	assert.ok(item);
	assert.equal(item.quantity, 1);
	assert.equal(item.line_total, null);
	assert.equal(item.unit_price, "$39.99");
});

test("parseOrderDetailDom: a ufpo count out of range does not invent a unit price", () => {
	const html = readFixture("order-detail-ufpo-minimal.html").replace(
		'role="gridcell" tabindex="0">1</div>',
		'role="gridcell" tabindex="0">1000</div>',
	);
	const item = parseOrderDetailDom(html)?.items[0];
	assert.ok(item);
	assert.equal(item.quantity, 1);
	assert.equal(item.line_total, "$3.00");
	assert.equal(item.unit_price, null);
});

test("parseOrderDetailDom: uff order-card detail fixture parses alternate detail shape", () => {
	const html = readFixture("order-detail-uff-card-minimal.html");
	const d = parseOrderDetailDom(html);
	assert.ok(d, "expected non-null OrderDetail");
	assert.equal(d.grand_total, "$42.99");
	assert.equal(d.status_detail, "Delivered January 17");
	assert.equal(d.gift_order, false);
	assert.equal(d.digital_order, false);
	assert.equal(d.items.length, 2);
	assert.deepEqual(d.items[0], {
		asin: "B01ABCDEFG",
		name: "Synthetic Widget Model A",
		url: "https://www.amazon.com/dp/B01ABCDEFG?ref=fake",
		unit_price: null,
		line_total: null,
		price_per_weight_unit: null,
		weight_quantity: null,
		weight_unit: null,
		currency: "USD",
		quantity: 1,
		seller: null,
		item_image_url: null,
		refund_status: null,
	});
});

test("parseOrderDetailDom: shipping address <li>-only fallback (no inner span)", () => {
	// Old Amazon layouts render address lines as plain <li> without the
	// a-list-item <span>. The parser must still extract one line per <li>,
	// not match both outer + inner and duplicate.
	const html = `<!doctype html><html><body><div id="orderDetails">
    <div data-component="shippingAddress">
      <ul>
        <li>Jane Doe</li>
        <li>456 Main St</li>
        <li>Oakland, CA 94607</li>
      </ul>
    </div>
  </div></body></html>`;
	const d = parseOrderDetailDom(html);
	assert.ok(d);
	assert.equal(d.recipient_name, "Jane Doe");
	assert.equal(
		d.shipping_address_summary,
		"Jane Doe, 456 Main St, Oakland, CA 94607",
	);
});

test("parseOrderDetailDom: missing #orderDetails container returns null", () => {
	assert.equal(
		parseOrderDetailDom(
			"<!doctype html><html><body><div>no details</div></body></html>",
		),
		null,
	);
	assert.equal(parseOrderDetailDom(""), null);
});

test("parseOrderDetailDom: #orderDetails present but no data-components returns empty-ish OrderDetail", () => {
	// Matches the original browser-context behavior: container exists → returns an
	// OrderDetail with every structural field null and items=[].
	const html =
		'<!doctype html><html><body><div id="orderDetails"></div></body></html>';
	const d = parseOrderDetailDom(html);
	assert.ok(d);
	assert.equal(d.grand_total, null);
	assert.equal(d.recipient_name, null);
	assert.equal(d.shipping_address_summary, null);
	assert.equal(d.payment_method_summary, null);
	assert.equal(d.status_detail, null);
	assert.equal(d.gift_order, false);
	assert.equal(d.digital_order, false);
	assert.deepEqual(d.items, []);
});

test("parseOrderDetailDom: cancelled order returns cancelled shape with empty items", () => {
	const html = `<!doctype html><html><body>
    <div id="orderDetails">
      <div data-component="cancelled">This order has been cancelled</div>
      <div data-component="purchasedItemsRightGrid">
        <div data-component="itemTitle"><a href="/dp/B01ABCDEFG">Synthetic Widget</a></div>
      </div>
    </div>
  </body></html>`;
	const d = parseOrderDetailDom(html);
	assert.ok(d);
	assert.equal(d.status_detail, "This order has been cancelled");
	assert.equal(d.recipient_name, null);
	assert.equal(d.grand_total, null);
	assert.deepEqual(d.items, []);
});

test("parseOrderDetailDom: local real fixtures yield items and grand_total", {
	skip: !existsSync(LOCAL_RAW_DIR),
}, () => {
	for (const name of [
		"order-detail-111-1177311-6377828.html",
		"order-detail-111-2841132-0656246.html",
	]) {
		const path = join(LOCAL_RAW_DIR, name);
		if (!existsSync(path)) {
			continue;
		}
		const html = readFileSync(path, "utf8");
		const d = parseOrderDetailDom(html);
		assert.ok(d, `${name}: expected non-null OrderDetail`);
		assert.ok(d.items.length >= 1, `${name}: expected at least 1 item`);
		assert.ok(d.grand_total, `${name}: expected non-null grand_total`);
		assert.match(d.grand_total, /^\$[\d,]+\.\d{2}$/);
	}
});

// ─── mergeOrderItems + buildOrderRecord + buildOrderItemRecord ──────────

function makeListOrder(overrides: Partial<ListPageOrder> = {}): ListPageOrder {
	return {
		orderId: "111-2222222-3333333",
		orderDateRaw: "January 15, 2024",
		orderTotal: "$10.00",
		deliveryStatus: "Delivered Jan 17",
		items: [],
		...overrides,
	};
}

function makeDetailItem(overrides: Partial<DetailItem> = {}): DetailItem {
	return {
		asin: null,
		name: "",
		url: null,
		unit_price: null,
		quantity: 1,
		seller: null,
		item_image_url: null,
		refund_status: null,
		...overrides,
	};
}

function makeDetail(overrides: Partial<OrderDetail> = {}): OrderDetail {
	return {
		status_detail: null,
		recipient_name: null,
		shipping_address_summary: null,
		payment_method_summary: null,
		grand_total: null,
		gift_order: false,
		digital_order: false,
		items: [],
		...overrides,
	};
}

test("mergeOrderItems: merges list-page + detail items by ASIN, preferring detail enrichment", () => {
	const listOrder = makeListOrder({
		items: [
			{ asin: "B01ABCDEFG", name: "Widget", url: "/dp/B01ABCDEFG" },
			{ asin: "B02HIJKLMN", name: "Gadget", url: "/dp/B02HIJKLMN" },
		],
	});
	const detail = makeDetail({
		items: [
			makeDetailItem({
				asin: "B01ABCDEFG",
				name: "Widget Pro Edition",
				unit_price: "$9.99",
				quantity: 2,
				seller: "FirstSeller",
				item_image_url: "https://ex/img.jpg",
			}),
			makeDetailItem({
				asin: "B02HIJKLMN",
				name: "Gadget X",
				unit_price: "$14.99",
				quantity: 1,
				seller: "SecondSeller",
			}),
		],
	});
	const merged = mergeOrderItems(listOrder, detail);
	assert.equal(merged.length, 2);
	// First item: list fields (url, asin) present, spread of detail wins for
	// name/unit_price/seller. Spread order in parsers.ts: ...it, ...d — so
	// detail fields override list fields.
	assert.equal(merged[0]?.asin, "B01ABCDEFG");
	assert.equal(merged[0]?.name, "Widget Pro Edition");
	assert.equal(merged[0]?.unit_price, "$9.99");
	assert.equal(merged[0]?.seller, "FirstSeller");
	assert.equal(merged[0]?.quantity, 2);
	assert.equal(merged[1]?.asin, "B02HIJKLMN");
	assert.equal(merged[1]?.unit_price, "$14.99");
});

test("mergeOrderItems: detail null — list items emitted as-is", () => {
	const listOrder = makeListOrder({
		items: [
			{ asin: "B01ABCDEFG", name: "Widget", url: "/dp/B01ABCDEFG" },
			{ asin: null, name: "Unboxed Thing", url: null },
		],
	});
	const merged = mergeOrderItems(listOrder, null);
	assert.equal(merged.length, 2);
	assert.equal(merged[0]?.asin, "B01ABCDEFG");
	assert.equal(merged[0]?.name, "Widget");
	assert.equal(merged[1]?.name, "Unboxed Thing");
	// Unit price is undefined since list items carry no price.
	assert.equal(merged[0]?.unit_price, undefined);
});

test("mergeOrderItems: detail has items the list page missed — appended after list items", () => {
	const listOrder = makeListOrder({
		items: [{ asin: "B01ABCDEFG", name: "Widget", url: "/dp/B01ABCDEFG" }],
	});
	const detail = makeDetail({
		items: [
			makeDetailItem({
				asin: "B01ABCDEFG",
				name: "Widget",
				unit_price: "$9.99",
			}),
			makeDetailItem({
				asin: "B09EXTRA01",
				name: "Bonus Extra",
				unit_price: "$5.00",
			}),
		],
	});
	const merged = mergeOrderItems(listOrder, detail);
	assert.equal(merged.length, 2);
	assert.equal(merged[0]?.asin, "B01ABCDEFG");
	assert.equal(merged[0]?.unit_price, "$9.99");
	// Detail-only item appended.
	assert.equal(merged[1]?.asin, "B09EXTRA01");
	assert.equal(merged[1]?.name, "Bonus Extra");
});

test("mergeOrderItems: matches by normalized name when ASIN missing", () => {
	// Matching collapses internal whitespace + trims + lowercases, so two
	// items that differ only in whitespace / case still merge.
	const listOrder = makeListOrder({
		items: [{ asin: null, name: "  Super   Widget\tPro ", url: null }],
	});
	const detail = makeDetail({
		items: [
			makeDetailItem({
				asin: null,
				name: "super widget pro",
				unit_price: "$7.50",
				seller: "NameMatch",
			}),
		],
	});
	const merged = mergeOrderItems(listOrder, detail);
	assert.equal(merged.length, 1);
	assert.equal(merged[0]?.name, "super widget pro");
	assert.equal(merged[0]?.seller, "NameMatch");
	assert.equal(merged[0]?.unit_price, "$7.50");
});

test("mergeOrderItems: a list item without an ASIN takes price and seller from the only row with its name", () => {
	const listOrder = makeListOrder({
		items: [{ asin: null, name: "Super Widget", url: null }],
	});
	const row = (asin: string, unit_price: string) =>
		makeDetailItem({ asin, name: "super  widget", unit_price, seller: "S" });
	const one = mergeOrderItems(
		listOrder,
		makeDetail({ items: [row("B01AAAAAAAA", "$7.50")] }),
	);
	assert.equal(one.length, 1);
	assert.equal(one[0]?.unit_price, "$7.50");
	assert.equal(one[0]?.seller, "S");
	// The id stays the one an earlier sync stored.
	assert.equal(
		itemId("1", one[0] ?? {}),
		itemId("1", { name: "Super Widget" }),
	);

	const two = mergeOrderItems(
		listOrder,
		makeDetail({
			items: [row("B01AAAAAAAA", "$7.50"), row("B01BBBBBBBB", "$9.00")],
		}),
	);
	assert.equal(two[0]?.unit_price, undefined);

	// The same product listed twice, once without its link: one price only.
	const twice = mergeOrderItems(
		makeListOrder({
			items: [
				{ asin: null, name: "Super Widget", url: null },
				{ asin: "B01AAAAAAAA", name: "Super Widget", url: null },
			],
		}),
		makeDetail({ items: [row("B01AAAAAAAA", "$7.50")] }),
	);
	assert.deepEqual(
		twice.map((item) => item.unit_price),
		[undefined, "$7.50"],
	);
});

test("mergeOrderItems: keeps a second product with the same title and another product number", () => {
	const listOrder = makeListOrder({
		items: [{ asin: "B01AAAAAAAA", name: "Super Widget", url: null }],
	});
	const row = (asin: string, unit_price: string) =>
		makeDetailItem({ asin, name: "Super Widget", unit_price });
	const both = mergeOrderItems(
		listOrder,
		makeDetail({
			items: [row("B01AAAAAAAA", "$7.50"), row("B01BBBBBBBB", "$9.00")],
		}),
	);
	assert.deepEqual(
		both.map((item) => item.unit_price),
		["$7.50", "$9.00"],
	);

	// The two pages give one item two numbers: still one item.
	const renumbered = mergeOrderItems(
		listOrder,
		makeDetail({ items: [row("B01BBBBBBBB", "$9.00")] }),
	);
	assert.equal(renumbered.length, 1);
});

test("mergeOrderItems: dedups duplicate ASINs across list+detail", () => {
	// Deduping is by final itemId (orderId|asin). If the list and detail
	// both reference ASIN B01X only the first emission is kept.
	const listOrder = makeListOrder({
		items: [
			{ asin: "B01DUPDUPDX", name: "A", url: null },
			{ asin: "B01DUPDUPDX", name: "A again", url: null },
		],
	});
	const merged = mergeOrderItems(listOrder, null);
	assert.equal(merged.length, 1);
	assert.equal(merged[0]?.name, "A");
});

test("buildOrderRecord: both list + detail present — detail wins for enrichment fields", () => {
	const listOrder = makeListOrder({
		orderId: "111-2222222-3333333",
		orderTotal: "$10.00",
		deliveryStatus: "Arriving tomorrow",
		items: [{ asin: "B01", name: "A", url: null }],
	});
	const detail = makeDetail({
		grand_total: "$11.50",
		recipient_name: "Fictional Person",
		shipping_address_summary: "Somewhere",
		payment_method_summary: "Visa ending in 1234",
		gift_order: false,
		items: [
			makeDetailItem({ asin: "B01", name: "A" }),
			makeDetailItem({ asin: "B02", name: "B" }),
		],
	});
	const rec = buildOrderRecord(
		listOrder,
		detail,
		"2024-01-15",
		"2024-01-20T00:00:00Z",
	);
	assert.equal(rec.id, "111-2222222-3333333");
	assert.equal(rec.order_date, "2024-01-15");
	assert.equal(rec.order_total, "$11.50");
	assert.equal(rec.order_total_cents, 1150);
	assert.equal(rec.delivery_status, "Arriving tomorrow");
	assert.equal(rec.recipient_name, "Fictional Person");
	assert.equal(rec.payment_method_summary, "Visa ending in 1234");
	// Both surfaces saw items, so the larger count wins: max(1, 2) = 2. The
	// zero case is where the two surfaces stop being interchangeable — see
	// item-count-honesty.test.ts.
	assert.equal(rec.item_count, 2);
});

test("buildOrderRecord: detail null — falls back to list-page fields", () => {
	const listOrder = makeListOrder({
		orderTotal: "$42.99",
		items: [
			{ asin: "B01", name: "A", url: null },
			{ asin: "B02", name: "B", url: null },
		],
	});
	const rec = buildOrderRecord(
		listOrder,
		null,
		"2024-01-15",
		"2024-01-20T00:00:00Z",
	);
	assert.equal(rec.order_total, "$42.99");
	// Parse bug: commas aren't consumed; "$42.99" has no comma so 4299.
	assert.equal(rec.order_total_cents, 4299);
	assert.equal(rec.recipient_name, null);
	assert.equal(rec.payment_method_summary, null);
	assert.equal(rec.gift_order, false);
	assert.equal(rec.digital_order, false);
	assert.equal(rec.item_count, 2);
});

test("buildOrderItemRecord: builds emit-ready shape with cents, returned flag, and itemId", () => {
	const rec = buildOrderItemRecord("111-2222222-3333333", "2024-01-15", {
		asin: "B01ABCDEFG",
		name: "Widget",
		url: "https://www.amazon.com/dp/B01ABCDEFG",
		unit_price: "$9.99",
		currency: "USD",
		quantity: 3,
		seller: "Amazon.com",
		item_image_url: "https://img",
		refund_status: "Returned January 20",
	});
	assert.equal(rec.id, "111-2222222-3333333|B01ABCDEFG");
	assert.equal(rec.order_id, "111-2222222-3333333");
	assert.equal(rec.order_date, "2024-01-15");
	assert.equal(rec.asin, "B01ABCDEFG");
	assert.equal(rec.name, "Widget");
	assert.equal(rec.unit_price, "$9.99");
	assert.equal(rec.unit_price_cents, 999);
	assert.equal(rec.line_total, null);
	assert.equal(rec.line_total_cents, null);
	assert.equal(rec.price_per_weight_unit_cents, null);
	assert.equal(rec.weight_quantity, null);
	assert.equal(rec.currency, "USD");
	assert.equal(rec.quantity, 3);
	assert.equal(rec.seller, "Amazon.com");
	assert.equal(rec.returned, true);
	assert.equal(rec.refund_status, "Returned January 20");
});

test("buildOrderItemRecord: distinguishes returns from return-window wording", () => {
	const cases: [string | null, boolean][] = [
		["This item can be returned until January 31", false],
		["May be returned for 30 days", false],
		["This item can also be returned until January 31", false],
		["This item can be returned until January 31. Refund issued", true],
		["Return or replace items: Eligible through November 30, 2026", false],
		["Return window closed on October 4, 2026", false],
		["Eligible for Return", false],
		["Return items: Eligible through Dec 1, 2026", false],
		[null, false],
		["", false],
		["Unknown status", false],
		["Returned January 20", true],
		["Return started", true],
		["Return started. Return window closed on January 5", true],
		["Refunded. Eligible for return through February 1", true],
		["Return window closed on Jan 5", false],
		["Eligible for return through Feb 1", false],
		["Return window", false],
		["Unreturned", false],
		["Return complete", true],
		["Return received", true],
		["Refund issued", true],
		["Refunded", true],
		["Your return is complete. Your refund has been issued.", true],
		["Item returned", true],
	];
	for (const [status, returned] of cases) {
		const rec = buildOrderItemRecord("111-2222222-3333333", "2024-01-15", {
			name: "Widget",
			refund_status: status,
		});
		assert.equal(rec.returned, returned, `status=${JSON.stringify(status)}`);
		assert.equal(rec.refund_status, status || null);
	}
});

test("mergeDetailByKey: buckets by ASIN first, name second", () => {
	const items: DetailItem[] = [
		{
			asin: "B01ABCDEFG",
			name: "Widget",
			url: null,
			unit_price: null,
			quantity: 1,
			seller: null,
			item_image_url: null,
			refund_status: null,
		},
		{
			asin: null,
			name: "Gadget",
			url: null,
			unit_price: null,
			quantity: 1,
			seller: null,
			item_image_url: null,
			refund_status: null,
		},
	];
	const { byAsin, byName } = mergeDetailByKey(items);
	assert.equal(byAsin.size, 1);
	assert.equal(byAsin.get("B01ABCDEFG")?.name, "Widget");
	assert.equal(byName.size, 1);
	assert.equal(byName.get("gadget")?.name, "Gadget");
});

test("parseAmazonProfileDom: signed-in Prime member nav bar", () => {
	const html = `<html><body>
		<div id="nav-link-accountList"><span class="nav-line-1">Hello, Jane Doe</span></div>
		<div id="nav-prime-menu">Your Prime</div>
	</body></html>`;
	const record = parseAmazonProfileDom(html);
	assert.deepEqual(record, {
		id: "me",
		name: "Jane Doe",
		is_prime: true,
		postal_code: null,
		store: "amazon.com",
	});
});

test("parseAmazonProfileDom: signed-in non-Prime nav bar (Try Prime upsell is not membership)", () => {
	const html = `<html><body>
		<div id="nav-link-accountList"><span class="nav-line-1">Hello, Jane Doe</span></div>
		<div id="navbar-prime">Try Prime</div>
	</body></html>`;
	const record = parseAmazonProfileDom(html);
	assert.deepEqual(record, {
		id: "me",
		name: "Jane Doe",
		is_prime: false,
		postal_code: null,
		store: "amazon.com",
	});
});

test("parseAmazonProfileDom does not confuse a signed-in name with the sign-in greeting", () => {
	const parse = (greeting: string) =>
		parseAmazonProfileDom(
			`<a id="nav-link-accountList"><span class="nav-line-1">${greeting}</span></a>`,
		);
	assert.equal(parse("Hello, Design Interiors").name, "Design Interiors");
	assert.equal(parse("Hello, sign in").name, null);
	assert.equal(parse("Hello, Sign in!").is_prime, null);
});

test("parseAmazonProfileDom: signed-out nav bar yields null name and null is_prime", () => {
	const html = `<html><body>
		<div id="nav-link-accountList"><span class="nav-line-1">Hello, sign in</span></div>
	</body></html>`;
	const record = parseAmazonProfileDom(html);
	assert.equal(record.name, null);
	assert.equal(
		record.is_prime,
		null,
		"no Prime nav element present at all — unobservable, not false",
	);
});

test("parseAmazonProfileDom: missing nav bar entirely (selector drift) degrades to nulls, not a throw", () => {
	const record = parseAmazonProfileDom(
		"<html><body>unexpected layout</body></html>",
	);
	assert.deepEqual(record, {
		id: "me",
		name: null,
		is_prime: null,
		postal_code: null,
		store: "amazon.com",
	});
});

test("parseOrderDate: calendar dates and explicit-zone instants are host-zone independent", () => {
	const cases: [string | null | undefined, string | null][] = [
		["January 5, 2024", "2024-01-05"],
		["Jan 5, 2024", "2024-01-05"],
		["December 31, 2023", "2023-12-31"],
		["2024-01-05", "2024-01-05"],
		["5 January 2024", "2024-01-05"],
		["29 Feb 2024", "2024-02-29"],
		["February 29, 2000", "2000-02-29"],
		["February 29, 1900", null],
		["February 30, 2024", null],
		["2024-02-30", null],
		["2023-02-29", null],
		["2024-13-01", null],
		["2024-01-00", null],
		["Febtober 99, 2099", null],
		["Fri, 05 Jan 2024 00:00:00 GMT", "2024-01-05"],
		["2024-01-05T00:00:00Z", "2024-01-05"],
		["2024-01-05T00:00:00+09:00", "2024-01-04"],
		["2024-01-05T23:00:00-06:00", "2024-01-06"],
		["2024-01-05T00:00:00", null],
		["not a date at all", null],
		["", null],
		[null, null],
		[undefined, null],
	];
	const previousTZ = process.env.TZ;
	try {
		for (const zone of ["UTC", "America/Chicago", "Asia/Tokyo"]) {
			process.env.TZ = zone;
			for (const [raw, expected] of cases) {
				assert.equal(
					parseOrderDate(raw),
					expected,
					"TZ=" + zone + " input=" + JSON.stringify(raw),
				);
			}
		}
	} finally {
		if (previousTZ === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = previousTZ;
		}
	}
});

for (const greeting of [
	"Hallo,",
	"Bonjour",
	"Ciao,",
	"Hola,",
	"Olá,",
	"こんにちは、",
]) {
	test(`parseAmazonProfileDom: named account after ${greeting}`, () => {
		const html = `<div id="nav-link-accountList"><span class="nav-line-1">${greeting} Ada Example</span></div>`;
		assert.equal(parseAmazonProfileDom(html).name, "Ada Example");
	});
}

for (const labels of [
	[
		["Total", "$10.50"],
		["Total savings", "$1.20"],
	],
	[
		["Total savings", "$1.20"],
		["Total:", "$10.50"],
		["Subtotal", "$8.00"],
	],
	[
		["Subtotal", "$8.00"],
		["Total", "$10.50"],
		["Total", "$1.20"],
	],
	[
		["Subtotal", "$8.00"],
		["Order Total:", "$10.50"],
		["Total savings", "$1.20"],
	],
	[["ORDER   TOTAL", "$10.50"]],
]) {
	test(`parseOrderDetailDom: finds the first exact total after ${labels[0]?.[0]}`, () => {
		const rows = labels
			.map(
				([label, value]) =>
					`<div class="a-row"><dt>${label}</dt><dd>${value}</dd></div>`,
			)
			.join("");
		const fixture = readFixture("order-detail-ufpo-minimal.html").replace(
			/(<dl[^>]*ufpo-order-summary-list[^>]*>)[\s\S]*?(<\/dl>)/,
			(_match, open, close) => open + rows + close,
		);
		assert.equal(parseOrderDetailDom(fixture)?.grand_total, "$10.50");
	});
}

// ─── Item prices: currency exponent, weights, evidence ───────────────────

function storeNamed(name: string) {
	const found = AMAZON_STORES.find((candidate) => candidate.name === name);
	assert.ok(found, name);
	return found;
}

const REGULAR_UNIT_PRICE_RE =
	/(<div data-component="unitPrice">)[^<]*(<\/div>)/;

function regularDetailWithPrice(priceText: string, quantity?: string): string {
	let html = readFixture("order-detail-minimal.html").replace(
		REGULAR_UNIT_PRICE_RE,
		(_m, open, close) => open + priceText + close,
	);
	if (quantity !== undefined) {
		html = html.replace(
			'<div data-component="unitPrice">',
			`<div class="od-item-view-qty"><span>${quantity}</span></div><div data-component="unitPrice">`,
		);
	}
	return html;
}

function firstItem(html: string, store = storeNamed("amazon.com")) {
	const detail = parseOrderDetailDom(html, store);
	assert.ok(detail);
	const item = detail.items[0];
	assert.ok(item);
	return item;
}

function itemRecord(item: DetailItem) {
	return buildOrderItemRecord("111-2222222-3333333", "2024-01-15", { ...item });
}

test("Japanese store: a whole-yen detail price is read, and its minor units are yen, not hundredths", () => {
	const store = storeNamed("amazon.co.jp");
	const item = firstItem(regularDetailWithPrice("￥1,234 ￥1,234"), store);
	assert.equal(item.unit_price, "￥1,234");
	assert.equal(item.currency, "JPY");
	const rec = itemRecord(item);
	assert.equal(rec.unit_price_cents, 1234);
	assert.equal(rec.line_total_cents, 1234);
});

test("Japanese store: a counted line divides in whole yen and refuses an inexact split", () => {
	const store = storeNamed("amazon.co.jp");
	const ufpo = (total: string) =>
		readFixture("order-detail-ufpo-minimal.html").replace(
			'<span id="B02UFPO002-item-total-price">$6.00</span>',
			`<span id="B02UFPO002-item-total-price">${total}</span>`,
		);
	const even = parseOrderDetailDom(ufpo("￥1,234"), store)?.items[1];
	assert.equal(even?.line_total, "￥1,234");
	assert.equal(even?.unit_price, "￥617");
	assert.equal(itemRecord(even as DetailItem).unit_price_cents, 617);
	const odd = parseOrderDetailDom(ufpo("￥1,235"), store)?.items[1];
	assert.equal(odd?.unit_price, null, "1235 yen does not split between two");
	assert.equal(itemRecord(odd as DetailItem).line_total_cents, 1235);
});

test("an order of more than 100,000 yen or rupees is stored", () => {
	for (const [total, cents] of [
		["￥128,000", 12_800_000],
		["₹1,50,000.00", 15_000_000],
	] as const) {
		const order = buildOrderRecord(
			makeListOrder({ orderTotal: total }),
			null,
			"2024-01-15",
			"2024-01-20T00:00:00Z",
		);
		assert.equal(order.order_total_cents, cents);
		const checked = validateRecord("orders", { ...order });
		assert.equal(checked.ok, true, JSON.stringify(checked));
	}
	const item = firstItem(
		regularDetailWithPrice("₹1,50,000.00 ₹1,50,000.00"),
		storeNamed("amazon.in"),
	);
	assert.equal(itemRecord(item).unit_price_cents, 15_000_000);
	const checked = validateRecord("order_items", { ...itemRecord(item) });
	assert.equal(checked.ok, true, JSON.stringify(checked));
});

test("a price in a currency the store does not use leaves the currency and its minor units unknown", () => {
	const item = firstItem(regularDetailWithPrice("€5.00 €5.00"));
	assert.equal(item.unit_price, "€5.00");
	assert.equal(item.currency, null);
	assert.equal(itemRecord(item).unit_price_cents, null);
	assert.equal(itemRecord(item).currency, null);
	// A symbol the store does use keeps its currency.
	assert.equal(
		firstItem(regularDetailWithPrice("$5.00 $5.00")).currency,
		"USD",
	);
	assert.equal(
		firstItem(regularDetailWithPrice("CDN$ 5.00"), storeNamed("amazon.ca"))
			.currency,
		"CAD",
	);
});

test("a European line total keeps its comma decimal when the unit price is derived", () => {
	const store = storeNamed("amazon.de");
	const html = readFixture("order-detail-ufpo-minimal.html").replace(
		'<span id="B02UFPO002-item-total-price">$6.00</span>',
		'<span id="B02UFPO002-item-total-price">6,00 €</span>',
	);
	const item = parseOrderDetailDom(html, store)?.items[1];
	assert.equal(item?.line_total, "6,00 €");
	assert.equal(item?.unit_price, "3,00 €");
	assert.equal(itemRecord(item as DetailItem).unit_price_cents, 300);
	assert.equal(item?.currency, "EUR");
});

test("fopo: bought weight with no displayed quantity leaves the weight unknown, not one", () => {
	const html = readFixture("order-detail-fopo-minimal.html").replace(
		'<span class="a-size-small">Qty: 1.5 lb</span>',
		"",
	);
	const item = firstItem(html);
	assert.equal(item.weight_quantity, null);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, "$3.00");
	assert.equal(item.line_total, "$4.50");
	assert.equal(item.quantity, 1);
	assert.equal(item.unit_price, null);
});

test("fopo: an at-price with no per-weight suffix is not a price per weight", () => {
	const html = readFixture("order-detail-fopo-minimal.html").replace(
		'<span class="a-size-small">$3.00/lb</span>',
		'<span class="a-size-small">$3.00</span>',
	);
	const item = firstItem(html);
	assert.equal(item.weight_quantity, 1.5);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, null);
});

test("ufpo: a decimal-comma weight is read as a decimal and a bare amount is not a price per weight", () => {
	const withCells = (quantity: string, weightCell: string) =>
		readFixture("order-detail-ufpo-minimal.html")
			.replace(
				'<div class="a-column a-span1 a-text-center" role="gridcell" tabindex="0">1</div>',
				`<div class="a-column a-span1 a-text-center" role="gridcell" tabindex="0">${quantity}</div>`,
			)
			.replace(
				'<span id="B01UFPO001-item-priced-by-quantity">$3.00</span>',
				weightCell,
			);
	const metric = firstItem(
		withCells(
			"1,5 kg",
			'<span id="B01UFPO001-item-priced-by-quantity">$3.00/kg</span>',
		),
	);
	assert.equal(metric.weight_quantity, 1.5);
	assert.equal(metric.weight_unit, "kg");
	assert.equal(metric.price_per_weight_unit, "$3.00");
	const bare = firstItem(
		withCells(
			"1.5 lb",
			'<span id="B01UFPO001-item-priced-by-quantity">$4.50</span>',
		),
	);
	assert.equal(bare.weight_quantity, 1.5);
	assert.equal(bare.weight_unit, "lb");
	assert.equal(
		bare.price_per_weight_unit,
		null,
		"an amount with no per-weight suffix is not a rate",
	);
});

test("a weight of ten thousand grams is a valid item", () => {
	const item = firstItem(readFixture("order-detail-fopo-minimal.html"));
	const rec = {
		...itemRecord(item),
		weight_quantity: 10_000,
		weight_unit: "g",
	};
	assert.equal(validateRecord("order_items", rec).ok, true);
});

function ufpoWithCells(quantity: string, weightCellText: string): string {
	return readFixture("order-detail-ufpo-minimal.html")
		.replace(
			'<div class="a-column a-span1 a-text-center" role="gridcell" tabindex="0">1</div>',
			`<div class="a-column a-span1 a-text-center" role="gridcell" tabindex="0">${quantity}</div>`,
		)
		.replace(
			'<span id="B01UFPO001-item-priced-by-quantity">$3.00</span>',
			`<span id="B01UFPO001-item-priced-by-quantity">${weightCellText}</span>`,
		);
}

test("detail and UFPO counted quantities outside the supported range use the absent-quantity fallback", () => {
	for (const shown of ["0", "1000", "999", "2"]) {
		const expected = shown === "0" || shown === "1000" ? 1 : Number(shown);
		assert.equal(
			firstItem(regularDetailWithPrice("$3.00", shown)).quantity,
			expected, `detail quantity ${shown}`,
		);
		assert.equal(
			firstItem(ufpoWithCells(shown, "$3.00")).quantity,
			expected, `UFPO quantity ${shown}`,
		);
	}
});
test("ufpo: the rate is the amount joined to its per-weight unit, not another amount in the cell", () => {
	const item = firstItem(ufpoWithCells("1.5 kg", "Savings $1.00; $4.00/kg"));
	assert.equal(item.weight_unit, "kg");
	assert.equal(item.price_per_weight_unit, "$4.00");
	const two = firstItem(ufpoWithCells("1.5 kg", "$4.00/kg or $2.00/lb"));
	assert.equal(
		two.price_per_weight_unit,
		null,
		"two rates leave the rate unknown",
	);
	const none = firstItem(ufpoWithCells("1.5 kg", "Savings $1.00 per kg"));
	assert.equal(none.price_per_weight_unit, null);
});

test("a regular detail row with two amounts takes the one joined to its unit as the rate", () => {
	const item = firstItem(
		regularDetailWithPrice("Savings $1.00; $4.00/kg", "1.5"),
	);
	assert.equal(item.weight_unit, "kg");
	assert.equal(item.price_per_weight_unit, "$4.00");
	const two = firstItem(regularDetailWithPrice("$4.00/kg $2.00/lb", "1.5"));
	assert.equal(two.price_per_weight_unit, null);
});

test("an ISO code and a symbol that disagree with the store leave the currency unknown", () => {
	const item = firstItem(regularDetailWithPrice("USD €1.00 USD €1.00"));
	assert.equal(item.currency, null);
	assert.equal(itemRecord(item).unit_price_cents, null);
	assert.equal(
		firstItem(regularDetailWithPrice("USD $1.00 USD $1.00")).currency,
		"USD",
	);
	assert.equal(
		firstItem(regularDetailWithPrice("EUR $1.00 EUR $1.00")).currency,
		null,
	);
});

function fopoWithRateText(rateSpans: string): string {
	return readFixture("order-detail-fopo-minimal.html").replace(
		'<span class="a-size-small">$3.00/lb</span>',
		rateSpans,
	);
}

test("fopo: two per-weight amounts after the quantity leave the rate unknown", () => {
	const item = firstItem(
		fopoWithRateText(
			'<span class="a-size-small">$3.00/lb</span> <span class="a-size-small">@</span> <span class="a-size-small">$2.00/lb</span>',
		),
	);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, null);
});

test("fopo: an amount with an ISO code before its symbol is still the rate", () => {
	const item = firstItem(
		fopoWithRateText('<span class="a-size-small">USD $3.00/lb</span>'),
	);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, "USD $3.00");
	assert.equal(item.currency, "USD");
	assert.equal(
		firstItem(readFixture("order-detail-fopo-minimal.html"))
			.price_per_weight_unit,
		"$3.00",
	);
});

test("ufpo: a conflicting code shown after the price leaves the currency and the unit price unknown", () => {
	const withTotal = (total: string) =>
		parseOrderDetailDom(
			readFixture("order-detail-ufpo-minimal.html").replace(
				'<span id="B02UFPO002-item-total-price">$6.00</span>',
				`<span id="B02UFPO002-item-total-price">${total}</span>`,
			),
			storeNamed("amazon.com"),
		)?.items[1];
	const conflict = withTotal("USD $6.00 EUR");
	assert.equal(conflict?.currency, null);
	assert.equal(conflict?.unit_price, null);
	assert.equal(itemRecord(conflict as DetailItem).unit_price_cents, null);
	for (const total of ["USD $6.00", "$6.00"]) {
		const ok = withTotal(total);
		assert.equal(ok?.currency, "USD", total);
		assert.equal(ok?.unit_price?.endsWith("$3.00"), true, total);
	}
});

test("fopo: a currency code after the unit in the quantity text leaves the rate and the currency unknown", () => {
	const item = firstItem(
		fopoWithRateText(
			'<span class="a-size-small">$3.00/lb</span> <span class="a-size-small">EUR</span>',
		),
	);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, null);
	assert.equal(item.currency, null);
	assert.equal(itemRecord(item).line_total_cents, null);
});

test('fopo: "Qty: 1.5 lb @ $3.00/lb EUR" in one span leaves the rate and the currency unknown on a US store', () => {
	const item = firstItem(
		readFixture("order-detail-fopo-minimal.html").replace(
			/<span class="a-size-small">Qty: 1\.5 lb<\/span>\s*<span class="a-size-small">@<\/span>\s*<span class="a-size-small">\$3\.00\/lb<\/span>/,
			'<span class="a-size-small">Qty: 1.5 lb @ $3.00/lb EUR</span>',
		),
	);
	assert.equal(item.weight_quantity, 1.5);
	assert.equal(item.price_per_weight_unit, null);
	assert.equal(item.currency, null);
});

test("fopo: another amount and unit in the item title does not hide the rate shown with the quantity", () => {
	const item = firstItem(
		readFixture("order-detail-fopo-minimal.html").replace(
			"Fictional Market Apples",
			"Fictional Market Apples $2.00/kg bag",
		),
	);
	assert.equal(item.weight_quantity, 1.5);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, "$3.00");
	assert.equal(item.currency, "USD");
});

function peachesItem(html: string) {
	const item = parseOrderDetailDom(html, storeNamed("amazon.com"))?.items[1];
	assert.ok(item);
	return item;
}

const FOPO_PEACHES_ROW = `<div class="a-row a-spacing-none">
            <div class="a-column a-span10">
              <span class="a-size-small">Fictional Bulk Peaches</span>
            </div>
            <div class="a-column a-span2 a-span-last">
              <div class="a-section a-text-right">
                <span class="a-size-small">$6.00</span>
              </div>
            </div>
          </div>
          <div class="a-row a-spacing-none">
            <span class="a-size-small">Qty: 2</span>
          </div>`;

function fopoPeachesWith(rows: string): string {
	const html = readFixture("order-detail-fopo-minimal.html");
	assert.ok(html.includes(FOPO_PEACHES_ROW));
	return html.replace(FOPO_PEACHES_ROW, rows);
}

test("fopo: a counted quantity outside the supported range uses the absent-quantity fallback", () => {
	for (const shown of ["0", "1000"]) {
		const item = peachesItem(
			fopoPeachesWith(FOPO_PEACHES_ROW.replace("Qty: 2", `Qty: ${shown}`)),
		);
		assert.equal(item.quantity, 1, `quantity ${shown}`);
		assert.equal(item.unit_price, null, `unit price for ${shown}`);
	}
});

test("fopo: an unlinked title row before the Qty line is never read as the quantity", () => {
	const item = peachesItem(
		fopoPeachesWith(`<div class="a-row a-spacing-none">
            <div class="a-column a-span10">
              <span class="a-size-small">Fictional Bulk Peaches</span>
            </div>
          </div>
          <div class="a-row a-spacing-none">
            <div class="a-column a-span2 a-span-last">
              <div class="a-section a-text-right">
                <span class="a-size-small">$6.00</span>
              </div>
            </div>
          </div>
          <div class="a-row a-spacing-none">
            <span class="a-size-small">Qty: 2</span>
          </div>`),
	);
	assert.equal(item.name, "Fictional Bulk Peaches");
	assert.equal(item.quantity, 2);
	assert.equal(item.line_total, "$6.00");
	assert.equal(item.unit_price, "$3.00");
});

test("fopo: with no Qty line the quantity is unknown and no unit price is invented", () => {
	const item = peachesItem(
		fopoPeachesWith(`<div class="a-row a-spacing-none">
            <div class="a-column a-span10">
              <span class="a-size-small">Fictional Bulk Peaches</span>
            </div>
            <div class="a-column a-span2 a-span-last">
              <div class="a-section a-text-right">
                <span class="a-size-small">$6.00</span>
              </div>
            </div>
          </div>
          <div class="a-row a-spacing-none">
            <span class="a-size-small">Fictional Bulk Peaches</span>
          </div>`),
	);
	assert.equal(item.line_total, "$6.00");
	assert.equal(item.unit_price, null);
});

test("fopo: a rate on its own subline under the Qty line is the rate", () => {
	const item = peachesItem(
		fopoPeachesWith(`<div class="a-row a-spacing-none">
            <div class="a-column a-span10">
              <span class="a-size-small">Fictional Bulk Peaches</span>
            </div>
            <div class="a-column a-span2 a-span-last">
              <div class="a-section a-text-right">
                <span class="a-size-small">$6.00</span>
              </div>
            </div>
          </div>
          <div class="a-row a-spacing-none">
            <span class="a-size-small">Qty: 1.5 lb</span>
          </div>
          <div class="a-row a-spacing-none">
            <span class="a-size-small">@ $4.00/lb</span>
          </div>`),
	);
	assert.equal(item.weight_unit, "lb");
	assert.equal(item.price_per_weight_unit, "$4.00");
	assert.equal(item.line_total, "$6.00");
});

test("isActualReturn: says yes only when the item went back", () => {
	for (const [status, returned] of [
		["Returned on January 1", true],
		["Return received", true],
		["Refund issued", true],
		["This item cannot be returned. Refund issued", true],
		["This item cannot be returned", false],
		["This item can't be returned", false],
		["This item has not been returned", false],
		["This item hasn't been returned yet", false],
		["Not yet returned", false],
		["This item has not been refunded", false],
		["This item can be easily returned", false],
		["This item can still easily be returned", false],
		["This item may also be returned until January 31", false],
		["This item can no longer be returned", false],
		["This item is not eligible to be returned", false],
		["This item is no longer eligible to be returned or refunded", false],
		["This item is not eligible to be returned. Refund issued", true],
		["This item could be returned", false],
		["This item was never returned", false],
		["This item has not yet been fully refunded", false],
		["No items returned", false],
		["This item can be returned or refunded", false],
		["Return has been received", true],
		["Refund was issued", true],
		["Return completed", true],
	] as const) {
		assert.equal(isActualReturn(status), returned, status);
	}
});
