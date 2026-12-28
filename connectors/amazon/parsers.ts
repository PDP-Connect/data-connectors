// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Amazon connector. Kept free of Playwright / Node
// I/O so they can be unit-tested in isolation.

import { parseHTML } from "linkedom";
import {
	type AmazonStore,
	absoluteStoreUrl,
	DEFAULT_AMAZON_STORE,
	extractPostalCode,
	parsePostalCode,
} from "./stores.ts";
import type {
	DetailItem,
	ListPageItem,
	ListPageOrder,
	ListPageShipment,
	MergedItem,
	OrderDetail,
	OrderItemRecord,
	OrdersRecord,
	ProfileRecord,
} from "./types.ts";

const CURRENCY_CENTS_MULTIPLIER = 100;
// Strip thousands-separators (commas or locale spaces) before the numeric
// match, otherwise "$1,234.56" was previously misread as "$1.00".
// A money amount in any store's format: "$1,234.56", "CDN$ 12.34",
// "£12.34", "12,34 €", "1.234,56 €", "R$ 1.234,56", "₹1,23,456.00", "￥1,234".
const CURRENCY_DIGITS_RE = /\d[\d.,\s\u00a0\u202f]*/;
const CURRENCY_DECIMAL_RE = /[.,](\d{1,2})$/;
const CURRENCY_SEPARATORS_RE = /[.,\s\u00a0\u202f]/g;
const CURRENCY_WHOLE_RE = /^\d+$/;
const CURRENCY_NEGATIVE_SIGN_RE = /^\s*-|^\s*\(/;
const ITEM_ID_WHITESPACE_RE = /\s+/g;

// Shared regexes for orders-list DOM parsing (hoisted from the old in-browser
// callback — we now parse in Node via linkedom so module-scoped regexes are
// fine).
// A retail order is "701-1234567-1234567"; a digital order, such as a
// subscription charge, is "D01-1234567-1234567" (live amazon.ca, 2026-12).
const ORDER_ID_RE = /^(?:\d{3}|D\d{2})-\d{7}-\d{7}$/;
const DIGITAL_ORDER_ID_RE = /^D\d{2}-/;
// The list card's header labels, in each store's language (the value spans
// are language-neutral). English first: amazon.com/.ca/.co.uk/.com.au/.in.
// A subscription charge's card dates itself "Subscription charged on" where
// an order reads "Order placed" (live amazon.ca, 2026-12).
const HEADER_SUBSCRIPTION_DATE_RE = /^SUBSCRIPTION CHARGED ON$/i;
const HEADER_DATE_RE =
	/^(ORDER PLACED|SUBSCRIPTION CHARGED ON|ORDER DATE|PLACED|BESTELLUNG AUFGEGEBEN|BESTELLT AM|COMMANDE EFFECTU[ÉE]E|COMMANDE PASS[ÉE]E|ORDINE EFFETTUATO|PEDIDO REALIZADO|PEDIDO FEITO|DATA DO PEDIDO|注文日|注文確定日)$/i;
const HEADER_TOTAL_RE = /^(TOTAL|SUMME|GESAMT|GESAMTSUMME|TOTALE|合計)$/i;
// A whole money amount: optional currency (symbol and/or code) on either
// side, digits with any grouping, two decimals; or a whole yen amount.
export const MONEY_VALUE_RE =
	/^(?:-?(?:[A-Z]{1,3}\s?)?(?:[$£€₹]|R\$)?\s?\d{1,3}(?:[.,\s\u00a0\u202f]?\d{2,3})*[.,]\d{2}(?:\s?(?:€|EUR|£))?|(?:[￥¥]|JPY)\s?\d{1,3}(?:,?\d{3})*)$/u;
const TOTAL_VALUE_RE = MONEY_VALUE_RE;
const ASIN_HREF_RE = /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/;
const WHITESPACE_RE = /\s+/g;

// Profile nav-bar parsing. The greeting reads "Hello, <Name>" when signed in
// (never "Hello, Sign in"); Prime membership is a distinct nav element whose
// link text names actual membership ("your prime"/"prime benefits"), not the
// "Try Prime" upsell shown to non-members.
const NAV_GREETING_RE =
	/^(?:(?:Hello|Hallo|Bonjour|Ciao|Hola|Olá)(?:\s*[,，:]\s*|\s+)|こんにちは\s*[,，、:]?\s*)(.+)$/iu;
const ZERO_WIDTH_RE = /[\u200b-\u200f\u2060\ufeff]/g;
// Match the signed-out greeting exactly; an account label can contain "sign in".
const NAV_SIGN_IN_RE = /^hello,\s*sign in[.!]?$/i;
const PRIME_MEMBER_TEXT_RE = /your prime|prime benefits/i;
// The nav's inline config, on every signed-in page of every store:
// `$Nav.declare('config.isPrimeMember',true)` and the menu args'
// `"isPrime":1`. Both read false/0 when signed out, so they are only trusted
// on a signed-in page. `config.customerName` is `false` when signed out.
const NAV_IS_PRIME_MEMBER_RE =
	/\$Nav\.declare\(\s*['"]config\.isPrimeMember['"]\s*,\s*(true|false)\s*\)/;
// Anchored to the nav menu's own config object: an `"isPrime":1` elsewhere on
// the page (an item widget, a recommendation) says nothing about the account.
const NAV_MENU_IS_PRIME_RE =
	/\$Nav\.declare\(\s*['"]config\.dynamicMenuArgs['"]\s*,\s*\{[^{}]*?["']isPrime["']\s*:\s*(1|0|true|false)\b/;
const NAV_CUSTOMER_SIGNED_OUT_RE =
	/\$Nav\.declare\(\s*['"]config\.customerName['"]\s*,\s*false\s*\)/;

// Elements whose text is never shown: a page's inline scripts (Amazon's
// payment widget opens with `try{window.__UPX_HTML_PARSED_TIME__=...`) and
// styles. linkedom's innerText is textContent, so they are removed first.
const NON_VISIBLE_SELECTOR = "script, style, noscript, template";

function textOf(el: Element | null | undefined): string {
	if (!el) {
		return "";
	}
	if (!el.querySelector(NON_VISIBLE_SELECTOR)) {
		return el.textContent ?? "";
	}
	const clone = el.cloneNode(true) as Element;
	for (const hidden of clone.querySelectorAll(NON_VISIBLE_SELECTOR)) {
		hidden.remove();
	}
	return clone.textContent ?? "";
}

/**
 * Visible text with each image read as its alt text: Amazon draws the card
 * brand as `<img alt="Visa">` beside "ending in 1234".
 */
function textWithAlts(el: Element | null | undefined): string {
	if (!el) {
		return "";
	}
	const clone = el.cloneNode(true) as Element;
	for (const hidden of clone.querySelectorAll(NON_VISIBLE_SELECTOR)) {
		hidden.remove();
	}
	for (const img of clone.querySelectorAll("img[alt]")) {
		const alt = img.getAttribute("alt")?.trim();
		const doc = img.ownerDocument;
		if (alt && doc) {
			img.replaceWith(doc.createTextNode(` ${alt} `));
		}
	}
	return (clone.textContent ?? "").replace(WHITESPACE_RE, " ").trim();
}

function findHeaderValue(card: Element, labelPattern: RegExp): string | null {
	const items = card.querySelectorAll<HTMLElement>(
		".order-header__header-list-item",
	);
	for (const item of items) {
		const labelEl = item.querySelector<HTMLElement>(
			".a-color-secondary.a-text-caps",
		);
		const label = textOf(labelEl).trim();
		if (!labelPattern.test(label)) {
			continue;
		}
		const valueEls = [...item.querySelectorAll<HTMLElement>("span")]
			.filter((s) => s !== labelEl)
			.map((s) => textOf(s).trim())
			.filter(Boolean);
		return valueEls[0] || null;
	}
	return null;
}

function findOrderId(card: HTMLElement): string | null {
	const orderIdEl = card.querySelector<HTMLElement>(".yohtmlc-order-id");
	if (!orderIdEl) {
		return null;
	}
	for (const span of orderIdEl.querySelectorAll<HTMLElement>("span")) {
		const txt = textOf(span).trim();
		if (ORDER_ID_RE.test(txt)) {
			return txt;
		}
	}
	return null;
}

function parseListPageItem(
	titleEl: HTMLElement,
	store: AmazonStore,
): ListPageItem | null {
	const name = textOf(titleEl).replace(WHITESPACE_RE, " ").trim();
	if (!name) {
		return null;
	}
	const itemBox =
		titleEl.closest<HTMLElement>(".item-box, .a-fixed-left-grid") ??
		titleEl.parentElement;
	const link =
		itemBox?.querySelector<HTMLAnchorElement>(
			'a[href*="/dp/"], a[href*="/gp/product/"]',
		) ?? titleEl.querySelector<HTMLAnchorElement>("a");
	const href = link?.getAttribute("href") ?? "";
	const url = absoluteStoreUrl(store, href);
	const asin = href.match(ASIN_HREF_RE)?.[1] ?? null;
	return { name, url, asin };
}

function collectListPageItems(
	card: HTMLElement,
	store: AmazonStore,
): ListPageItem[] {
	const items: ListPageItem[] = [];
	const seenAsins = new Set<string>();
	for (const titleEl of card.querySelectorAll<HTMLElement>(
		".yohtmlc-product-title",
	)) {
		const item = parseListPageItem(titleEl, store);
		if (!item) {
			continue;
		}
		if (item.asin) {
			if (seenAsins.has(item.asin)) {
				continue;
			}
			seenAsins.add(item.asin);
		}
		items.push(item);
	}
	return items;
}

// ─── Shipments and refunds on a list card ───────────────────────────────
//
// Every shipment on a Your Orders card is its own `.delivery-box` with its
// own status line, and a returned shipment says so in that box (live
// amazon.ca, 2026-12):
//
//   .delivery-box__primary-text    "Return complete"   | "Refunded"
//   .delivery-box__secondary-text  "Your return is complete. Your refund has been issued."
//                                | "Your return is in transit. Your refund has been issued."
//
// beside boxes still reading "Delivered 27 October" on the same card. A
// replacement reads "Replacement complete" ("Your replacement is complete.")
// and an approved but unfinished return "Return request approved"; neither
// issued a refund. Only English wording is recognised.
const SHIPMENT_REFUNDED_STATUS_RE =
	/^(?:return complete|refunded|refund issued)\b/i;
const SHIPMENT_REFUND_ISSUED_RE = /\byour refund has been issued\b/i;
/** Stores whose order pages are in English, where the wording above applies. */
const REFUND_WORDING_STORES: ReadonlySet<string> = new Set([
	"amazon.com",
	"amazon.ca",
	"amazon.co.uk",
	"amazon.com.au",
	"amazon.in",
]);
const SHIPMENT_STATUS_SELECTOR =
	".delivery-box__primary-text, .yohtmlc-shipment-status-primaryText";

function shipmentAsins(box: Element): string[] {
	const asins = new Set<string>();
	for (const link of box.querySelectorAll(
		'a[href*="/dp/"], a[href*="/gp/product/"]',
	)) {
		const asin = link.getAttribute("href")?.match(ASIN_HREF_RE)?.[1];
		if (asin) {
			asins.add(asin);
		}
	}
	return [...asins];
}

function parseShipment(box: Element): ListPageShipment {
	const statusText = normText(box.querySelector(SHIPMENT_STATUS_SELECTOR));
	const status =
		statusText && statusText.length < STATUS_MAX_LEN ? statusText : null;
	const secondary = normText(
		box.querySelector(".delivery-box__secondary-text"),
	);
	return {
		status,
		refunded:
			SHIPMENT_REFUNDED_STATUS_RE.test(statusText) ||
			SHIPMENT_REFUND_ISSUED_RE.test(secondary),
		asins: shipmentAsins(box),
	};
}

/**
 * The card's shipments. A card without `.delivery-box` wrappers but with a
 * status line is read as one shipment holding the whole card.
 */
function parseShipments(card: HTMLElement): ListPageShipment[] {
	const boxes = [...card.querySelectorAll(".delivery-box")];
	if (boxes.length > 0) {
		return boxes.map(parseShipment);
	}
	return card.querySelector(SHIPMENT_STATUS_SELECTOR)
		? [parseShipment(card)]
		: [];
}

/** `listPageOrderShape` caps deliveryStatus at 200 characters. */
const DELIVERY_STATUS_MAX_LEN = 200;

/**
 * The order's delivery status from its shipment boxes, the same whatever
 * order Amazon lists the boxes in (it reorders them from one load to the
 * next, live amazon.ca 2026-12, so "the first box" flipped between runs).
 * Boxes without a status line are ignored. Shipments that went back are
 * left out when another shipment has a status, because refunded_shipment_count
 * reports them. Distinct statuses are sorted and joined with "; "; if that
 * exceeds the schema's cap, the first of them.
 */
export function cardDeliveryStatus(card: HTMLElement): string | null {
	const boxes = [...card.querySelectorAll<HTMLElement>(".delivery-box")];
	const read = (boxes.length > 0 ? boxes : [card])
		.map((unit) => ({
			refunded: parseShipment(unit).refunded,
			status: normText(unit.querySelector(SHIPMENT_STATUS_SELECTOR)),
		}))
		.filter((s) => s.status.length > 0);
	const delivered = read.filter((s) => !s.refunded);
	const statuses = [
		...new Set((delivered.length > 0 ? delivered : read).map((s) => s.status)),
	].sort();
	const joined = statuses.join("; ");
	if (joined.length <= DELIVERY_STATUS_MAX_LEN) {
		return joined || null;
	}
	return statuses[0]?.slice(0, DELIVERY_STATUS_MAX_LEN) ?? null;
}

function readsRefundWording(storeName: string | null | undefined): boolean {
	return REFUND_WORDING_STORES.has(storeName ?? DEFAULT_AMAZON_STORE.name);
}

/**
 * The status of the refunded shipment an item was in, or null when the card
 * does not tie the item to one. An item is tied to a refund only when every
 * shipment box linking its ASIN was refunded and holds no other product; a
 * box with several products says nothing about which of them went back.
 * When no box links any product, a one-shipment, one-item order ties its
 * item to that shipment.
 */
export function shipmentRefundStatus(
	listOrder: ListPageOrder,
	item: Pick<MergedItem, "asin">,
	itemCount: number,
): string | null {
	const shipments = listOrder.shipments ?? [];
	if (shipments.length === 0 || !readsRefundWording(listOrder.store)) {
		return null;
	}
	const holding = item.asin
		? shipments.filter((s) => s.asins.includes(item.asin as string))
		: [];
	if (holding.length > 0) {
		return holding.every((s) => s.refunded && s.asins.length === 1)
			? (holding[0]?.status ?? null)
			: null;
	}
	const [only] = shipments;
	if (
		shipments.length === 1 &&
		only &&
		only.refunded &&
		only.asins.length === 0 &&
		itemCount === 1
	) {
		return only.status;
	}
	return null;
}

function parseOrderCard(
	card: HTMLElement,
	store: AmazonStore,
): ListPageOrder | null {
	const orderId = findOrderId(card);
	if (!orderId) {
		return null;
	}

	const orderDateRaw = findHeaderValue(card, HEADER_DATE_RE);
	const subscriptionCharge =
		findHeaderValue(card, HEADER_SUBSCRIPTION_DATE_RE) !== null;
	const totalRaw = findHeaderValue(card, HEADER_TOTAL_RE);
	const orderTotal =
		totalRaw && TOTAL_VALUE_RE.test(totalRaw) ? totalRaw : null;

	return {
		orderId,
		orderDateRaw,
		orderTotal,
		deliveryStatus: cardDeliveryStatus(card),
		items: collectListPageItems(card, store),
		shipments: parseShipments(card),
		store: store.name,
		subscriptionCharge,
	};
}

// ─── Order-detail DOM parsing ───────────────────────────────────────────

// Only an explicit whole-order statement may discard items and totals.
// Unknown or item-level wording must not become a guessed order state.
const CANCELLED_RE = /^(?:this|your) order has been cancelled[.!]?$/i;
const ITEM_CANCELLED_RE = /^one item has been cancelled[.!]?$/i;
const STATUS_MARKUP_RE = /<\/?[A-Za-z][^<>]*>/;
const PAY_PREFIX_RE = /^Payment method\s*/i;
const PAY_SUFFIX_RE = /\s*View related transactions.*$/i;
const CARD_PATCH_RE =
	/(Visa|Mastercard|Amex|Discover|Diners|Unknown Credit Card|Credit Card|Debit Card)ending in/gi;
const CARD_ONLY_RE =
	/\b(Visa|Mastercard|Amex|Discover|Diners|Unknown Credit Card|Credit Card|Debit Card)\s+ending in\s+(?:[•●*xX]{2,}\s*)?(\d{3,5})(?!\d)/i;
const UNABLE_RE = /Unable to display payment details/i;
// Script or markup that reached a text node is never a payment method.
const CODE_LIKE_RE = /[{};<>]|=>|\bfunction\b|\bwindow\.|\bdocument\./;
// A subscription charge's summary ends "Total for this Order:" where an
// order's reads "Grand Total:" (live amazon.ca, 2026-12).
const GRAND_TOTAL_RE =
	/(?:Grand Total|Total for this Order):?\s*((?:[A-Z]{1,3}\s?)?(?:[$£€₹]|R\$)?\s?\d[\d.,\s\u00a0\u202f]*[.,]\d{2}(?:\s?€)?)/i;
const ASIN_RE = /\/(?:gp\/product|dp)\/([A-Z0-9]{10})/;
const SOLD_BY_RE = /^Sold by:?\s*(.+)$/i;
const DOLLAR_RE =
	/((?:[A-Z]{1,3}\s?)?(?:[$£€₹]|R\$)\s?\d[\d.,\s\u00a0\u202f]*[.,]\d{2}|\d[\d.,\s\u00a0\u202f]*[.,]\d{2}\s?€)/;
const INT_RE = /^\d+$/;
const FOPO_BR_RE = /<br\s*\/?>/i;
const FOPO_CARD_TAIL_PREFIX_RE = /^\*/;
const HTML_TAG_RE = /<[^>]*>/g;
const FOPO_QTY_RE = /^Qty:\s*(\d+(?:[.,]\d+)?)(?:\s*(lb|oz|kg|g)\b)?/i;
const WEIGHT_NUMBER_RE = /\d+(?:[.,]\d+)*/;
const WEIGHT_UNIT_WORD_RE = /\b(lb|oz|kg|g)\b/i;
const YEN_NUMBER_RE = /\d+(?:,\d{3})*/;
const MONEY_NUMBER_RE = /\d[\d.,\s\u00a0\u202f]*[.,]\d{2}/;
// Item prices: every shape DOLLAR_RE reads, plus whole-yen amounts, which
// carry no decimals ("￥1,234", "JPY 1234", "1,234円").
const ITEM_MONEY_RE =
	/((?:[A-Z]{1,3}\s?)?(?:[$£€₹]|R\$)\s?\d[\d.,\s\u00a0\u202f]*[.,]\d{2}|\d[\d.,\s\u00a0\u202f]*[.,]\d{2}\s?€|(?:[￥¥]|JPY)\s?\d+(?:,\d{3})*|\d+(?:,\d{3})*\s?円)/;
// A price per weight: one amount joined to its /lb, /oz, /kg or /g.
const RATE_PER_WEIGHT_RE = new RegExp(
	`${ITEM_MONEY_RE.source}\\s*\\/\\s*(lb|oz|kg|g)\\b`,
	"gi",
);
const UFPO_ITEM_ROW_ID_RE = /^([A-Z0-9]{10})-item-grid-row$/;
const UFPO_TOTAL_LABEL_RE = /^(?:order\s+)?total\s*:?$/i;

const PAY_METHOD_MAX_LEN = 200;
const ADDRESS_MAX_LEN = 240;
const RECIPIENT_MAX_LEN = 80;
const STATUS_MAX_LEN = 180;
const ITEM_NAME_MAX_LEN = 240;
const SELLER_MAX_LEN = 120;
const ROW_ANCESTOR_SEARCH_DEPTH = 5;

function normText(el: Element | null | undefined): string {
	return textOf(el).replace(WHITESPACE_RE, " ").trim();
}

function parseShippingAddress(
	shipEl: Element | null,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): {
	postal_code: string | null;
	recipient_name: string | null;
	summary: string | null;
} {
	if (!shipEl) {
		return { postal_code: null, recipient_name: null, summary: null };
	}
	// Amazon wraps each address line as <li><span class="a-list-item">…</span></li>.
	// The previous selector "ul li span.a-list-item, ul li" matched BOTH the
	// outer <li> and its inner <span>, producing duplicated entries like
	// "Name, Name, 123 Main St, 123 Main St". Prefer the inner span when
	// present (it's the clean text node); fall back to the <li> text for
	// address layouts without the spans.
	const lis = [...shipEl.querySelectorAll<HTMLElement>("ul li")];
	const lines = lis
		.map((li) => {
			const span = li.querySelector<HTMLElement>("span.a-list-item");
			return normText(span ?? li);
		})
		.filter(Boolean);
	const [first] = lines;
	const recipient_name =
		first && first.length < RECIPIENT_MAX_LEN ? first : null;
	const summary = lines.length
		? lines.join(", ").slice(0, ADDRESS_MAX_LEN)
		: null;
	return {
		postal_code: extractPostalCode(lines, store),
		recipient_name,
		summary,
	};
}

function parsePaymentMethod(payEl: Element | null): string | null {
	if (!payEl) {
		return null;
	}
	let raw = textWithAlts(payEl);
	raw = raw
		.replace(PAY_PREFIX_RE, "")
		.replace(PAY_SUFFIX_RE, "")
		.replace(CARD_PATCH_RE, "$1 ending in")
		.trim();
	const cardOnly = raw.match(CARD_ONLY_RE);
	if (cardOnly?.[1] && cardOnly[2]) {
		return `${cardOnly[1]} ending in ${cardOnly[2]}`;
	}
	if (raw && !UNABLE_RE.test(raw) && !CODE_LIKE_RE.test(raw)) {
		return raw.slice(0, PAY_METHOD_MAX_LEN);
	}
	return null;
}

function parseGrandTotal(chargeEl: Element | null): string | null {
	if (!chargeEl) {
		return null;
	}
	const rows = [
		...chargeEl.querySelectorAll<HTMLElement>("li, .od-line-item-row"),
	];
	for (const r of rows) {
		const t = textOf(r).replace(WHITESPACE_RE, " ");
		const m = t.match(GRAND_TOTAL_RE);
		if (m?.[1]) {
			return m[1].trim();
		}
	}
	const m2 = textOf(chargeEl).replace(WHITESPACE_RE, " ").match(GRAND_TOTAL_RE);
	if (m2?.[1]) {
		return m2[1].trim();
	}
	return null;
}

// A refunded order's charge summary ends with its own row after Grand Total
// (live amazon.ca, 2026-12): "Refund Total" with the amount refunded so far.
// Its "Item(s) refund" / "Tax refund" breakdown sits only in a popover's
// data attribute, never in the row text.
const REFUND_TOTAL_RE =
	/^Refund Total:?\s*((?:[A-Z]{1,3}\s?)?(?:[$£€₹]|R\$)?\s?\d[\d.,\s  ]*[.,]\d{2}(?:\s?€)?)$/i;

function parseRefundTotal(chargeEl: Element | null): string | null {
	if (!chargeEl) {
		return null;
	}
	for (const row of chargeEl.querySelectorAll(".od-line-item-row")) {
		const m = normText(row).match(REFUND_TOTAL_RE);
		if (m?.[1]) {
			return m[1].trim();
		}
	}
	return null;
}

function findRowRoot(rightGrid: Element): Element {
	let rowRoot: Element | null = rightGrid;
	for (let i = 0; i < ROW_ANCESTOR_SEARCH_DEPTH && rowRoot; i += 1) {
		if (rowRoot.querySelector('[data-component="purchasedItemsLeftGrid"]')) {
			return rowRoot;
		}
		rowRoot = rowRoot.parentElement;
	}
	return rightGrid;
}

/**
 * Item price fields, saying what they are. `unit_price` is always the
 * price of one counted unit (null when the page gives no way to derive it
 * without guessing); `line_total` is the amount paid for the whole line;
 * an item sold by weight carries its weight and price per unit of weight
 * instead, with quantity 1 (one line), so quantity keeps meaning counted
 * units.
 */
interface ItemPrices {
	currency: string | null;
	line_total: string | null;
	price_per_weight_unit: string | null;
	unit_price: string | null;
	weight_quantity: number | null;
	weight_unit: string | null;
}

const NO_WEIGHT = {
	price_per_weight_unit: null,
	weight_quantity: null,
	weight_unit: null,
} as const;

// ─── Item money: currency, minor units, derived amounts ─────────────────

/**
 * ISO 4217 minor-unit exponent. Every currency in the store table has two
 * decimals except the yen, which has none: ￥1,234 is 1234 minor units.
 */
const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = { JPY: 0 };

function currencyExponent(currency: string): number {
	return CURRENCY_EXPONENTS[currency] ?? 2;
}

const SYMBOL_CURRENCIES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
	[/R\$/, ["BRL"]],
	[/[￥¥円]/, ["JPY"]],
	[/£/, ["GBP"]],
	[/€/, ["EUR"]],
	[/₹/, ["INR"]],
	[/\b(?:CDN|CA|C)\$/, ["CAD"]],
	[/\b(?:AU|A)\$/, ["AUD"]],
	[/\bMX\$/, ["MXN"]],
	[/\bUS\$/, ["USD"]],
	[/\$/, ["USD", "CAD", "AUD", "MXN"]],
];
const CURRENCY_CODE_RE = /\b(USD|CAD|GBP|EUR|AUD|JPY|INR|MXN|BRL)\b/g;
// Every symbol occurrence, longest spelling first so "US$" is not read as "$".
const CURRENCY_SYMBOL_RE =
	/\b(?:CDN|CA|C)\$|\b(?:AU|A)\$|\bMX\$|\bUS\$|R\$|[￥¥円£€₹]|\$/g;

/** The currencies one shown symbol can mean. */
function currenciesOfSymbol(symbol: string): readonly string[] | null {
	for (const [pattern, currencies] of SYMBOL_CURRENCIES) {
		if (pattern.test(symbol)) return currencies;
	}
	return null;
}

/**
 * The amounts in `text` that are joined to a per-weight unit ("$4.00/kg"),
 * each with its unit. An amount with no unit beside it is not a rate.
 */
function ratesPerWeight(
	text: string,
): ReadonlyArray<{ money: string; unit: string }> {
	return [...text.matchAll(RATE_PER_WEIGHT_RE)].flatMap((match) => {
		const money = match[1]?.trim();
		const unit = match[2];
		return money && unit ? [{ money, unit }] : [];
	});
}

/**
 * The store's currency, unless a shown amount names a currency the store
 * does not use: a marketplace default is not proof of what a page charged.
 */
function resolveCurrency(
	store: AmazonStore,
	shown: ReadonlyArray<string | null>,
): string | null {
	for (const text of shown) {
		if (!text) continue;
		// Every marker shown must agree with the store: codes and symbols that
		// name different currencies prove nothing about the charge.
		for (const [, code] of text.matchAll(CURRENCY_CODE_RE)) {
			if (code !== store.currency) return null;
		}
		for (const [symbol] of text.matchAll(CURRENCY_SYMBOL_RE)) {
			if (!currenciesOfSymbol(symbol)?.includes(store.currency)) return null;
		}
	}
	return store.currency;
}

/**
 * An amount in the currency's minor units (the yen has none), or null when it
 * cannot be read or the currency is unknown. Item prices only:
 * `parseCurrencyCents` keeps its hundredths for order totals.
 */
export function parseMinorUnits(
	raw: string | null | undefined,
	currency: string | null | undefined,
): number | null {
	if (!(raw && currency)) return null;
	if (currencyExponent(currency) === 2) return parseCurrencyCents(raw);
	const text = String(raw);
	const digits = text.match(CURRENCY_DIGITS_RE)?.[0]?.trim();
	if (!digits) return null;
	const decimal = CURRENCY_DECIMAL_RE.exec(digits);
	if (decimal && Number(decimal[1]) !== 0) return null;
	const whole = (decimal ? digits.slice(0, decimal.index) : digits).replace(
		CURRENCY_SEPARATORS_RE,
		"",
	);
	if (!CURRENCY_WHOLE_RE.test(whole)) return null;
	return CURRENCY_NEGATIVE_SIGN_RE.test(text) ? -Number(whole) : Number(whole);
}

/** Re-render minor units in the shape of a shown money string ("$6.00" -> "$3.00", "￥1,234" -> "￥617"). */
function moneyFromMinorUnits(
	template: string,
	minor: number,
	currency: string,
): string {
	if (currencyExponent(currency) === 0) {
		return template.replace(YEN_NUMBER_RE, minor.toLocaleString("en-US"));
	}
	const shown = template.match(MONEY_NUMBER_RE)?.[0] ?? "";
	const decimalSeparator = shown.charAt(shown.length - 3) === "," ? "," : ".";
	const amount = (minor / CURRENCY_CENTS_MULTIPLIER)
		.toFixed(2)
		.replace(".", decimalSeparator);
	return template.replace(MONEY_NUMBER_RE, amount);
}

/**
 * A weight as shown: "1.5", "1,5" (decimal comma), "1,234.5". A lone
 * separator is the decimal point; with both, the last one is.
 */
function parseWeightNumber(text: string | null | undefined): number | null {
	const raw = text?.match(WEIGHT_NUMBER_RE)?.[0];
	if (!raw) return null;
	const separators = raw.match(/[.,]/g) ?? [];
	let normalized = raw;
	if (separators.length > 0) {
		const lastIndex = Math.max(raw.lastIndexOf("."), raw.lastIndexOf(","));
		const decimalChar = raw.charAt(lastIndex);
		const sameKind = separators.filter((sep) => sep === decimalChar).length;
		const mixed = separators.some((sep) => sep !== decimalChar);
		const decimalIsLast = mixed || sameKind === 1;
		normalized = decimalIsLast
			? `${raw.slice(0, lastIndex).replace(/[.,]/g, "")}.${raw.slice(lastIndex + 1)}`
			: raw.replace(/[.,]/g, "");
	}
	const value = Number(normalized);
	return Number.isFinite(value) && value > 0 ? value : null;
}

/** Counted item whose page shows the line total: derive the unit price only on exact division. */
function pricesFromLineTotal(
	line_total: string | null,
	quantity: number,
	store: AmazonStore,
	shown: ReadonlyArray<string | null> = [],
): ItemPrices {
	const currency = resolveCurrency(store, [line_total, ...shown]);
	const lineMinor = parseMinorUnits(line_total, currency);
	const unit_price =
		line_total &&
		currency &&
		lineMinor !== null &&
		quantity > 0 &&
		lineMinor % quantity === 0
			? moneyFromMinorUnits(line_total, lineMinor / quantity, currency)
			: null;
	return { unit_price, line_total, ...NO_WEIGHT, currency };
}

/** Counted item whose page shows the unit price: the line total is implied. */
function pricesFromUnitPrice(
	unit_price: string | null,
	quantity: number,
	store: AmazonStore,
	shown: ReadonlyArray<string | null> = [],
): ItemPrices {
	const currency = resolveCurrency(store, [unit_price, ...shown]);
	const unitMinor = parseMinorUnits(unit_price, currency);
	const line_total =
		unit_price && currency && unitMinor !== null && quantity > 0
			? moneyFromMinorUnits(unit_price, unitMinor * quantity, currency)
			: null;
	return { unit_price, line_total, ...NO_WEIGHT, currency };
}

/**
 * Weighed item: no counted unit price; weight and price per weight unit
 * instead. A weight with no unit is not a weight, and a rate is only a rate
 * when the caller proved its per-weight suffix.
 */
function pricesFromWeight(
	line_total: string | null,
	price_per_weight_unit: string | null,
	weight_quantity: number | null,
	weight_unit: string | null,
	store: AmazonStore,
	shown: ReadonlyArray<string | null> = [],
): ItemPrices {
	return {
		unit_price: null,
		line_total,
		price_per_weight_unit,
		weight_quantity: weight_unit ? weight_quantity : null,
		weight_unit: weight_unit?.toLowerCase() ?? null,
		currency: resolveCurrency(store, [
			line_total,
			price_per_weight_unit,
			...shown,
		]),
	};
}

function parseDetailItem(
	rightGrid: Element,
	store: AmazonStore,
): DetailItem | null {
	const scanRoot = findRowRoot(rightGrid);

	const titleEl = rightGrid.querySelector<HTMLElement>(
		'[data-component="itemTitle"]',
	);
	const titleLink = titleEl?.querySelector<HTMLAnchorElement>("a") ?? null;
	const name = normText(titleLink ?? titleEl);
	const href = titleLink?.getAttribute("href") ?? "";
	const asinM = href.match(ASIN_RE);
	if (!(asinM?.[1] && name)) {
		return null;
	}
	const absoluteHref = absoluteStoreUrl(store, href);

	const merchantEl = rightGrid.querySelector<HTMLElement>(
		'[data-component="orderedMerchant"]',
	);
	let seller: string | null = null;
	if (merchantEl) {
		const t = normText(merchantEl);
		const sm = t.match(SOLD_BY_RE);
		seller = sm?.[1]
			? sm[1].trim().slice(0, SELLER_MAX_LEN)
			: t.slice(0, SELLER_MAX_LEN) || null;
	}

	const priceEl = rightGrid.querySelector<HTMLElement>(
		'[data-component="unitPrice"]',
	);
	let shownPrice: string | null = null;
	let shownWeightUnit: string | null = null;
	let shownRate: string | null = null;
	let priceCellText: string | null = null;
	if (priceEl) {
		const pt = normText(priceEl);
		priceCellText = pt;
		const pm = pt.match(ITEM_MONEY_RE);
		shownPrice = pm?.[1] ? pm[1].trim() : null;
		const rates = ratesPerWeight(pt);
		shownWeightUnit = rates[0]?.unit ?? null;
		// Two rates cannot both be the price per weight.
		shownRate = rates.length === 1 ? (rates[0]?.money ?? null) : null;
	}

	const qtyOverlayEl = scanRoot.querySelector<HTMLElement>(
		".od-item-view-qty span, .od-item-view-qty",
	);
	const qtyOverlayText = textOf(qtyOverlayEl).trim();
	const weighed = shownWeightUnit !== null;
	const count =
		!weighed && INT_RE.test(qtyOverlayText) ? Number(qtyOverlayText) : 1;
	const quantity = count >= 1 && count <= 999 ? count : 1;
	const prices = weighed
		? pricesFromWeight(
				null,
				shownRate,
				parseWeightNumber(qtyOverlayText),
				shownWeightUnit,
				store,
				[priceCellText],
			)
		: pricesFromUnitPrice(shownPrice, count >= 1 && count <= 999 ? quantity : 0, store, [priceCellText]);

	const img = scanRoot.querySelector<HTMLElement>(
		'[data-component="itemImage"] img, [data-component="purchasedItemsLeftGrid"] img',
	);
	const item_image_url = img?.getAttribute("src") ?? null;

	let refund_status: string | null = null;
	const returnEl = rightGrid.querySelector<HTMLElement>(
		'[data-component="itemReturnEligibility"]',
	);
	const returnText = normText(returnEl);
	if (returnText && returnText.length < STATUS_MAX_LEN) {
		refund_status = returnText;
	}

	return {
		asin: asinM[1],
		name: name.slice(0, ITEM_NAME_MAX_LEN),
		url: absoluteHref,
		...prices,
		quantity,
		seller,
		item_image_url,
		refund_status,
	};
}

function parseFopoPaymentMethod(summaryEl: Element | null): string | null {
	const brand = normText(
		summaryEl?.querySelector('[id^="wfm-"][id$="-card-brand"]'),
	);
	const tail = normText(
		summaryEl?.querySelector('[id^="wfm-"][id$="-card-tail"]'),
	).replace(FOPO_CARD_TAIL_PREFIX_RE, "");
	if (brand && tail) {
		return `${brand} ending in ${tail}`.slice(0, PAY_METHOD_MAX_LEN);
	}
	return null;
}

function parseFopoStoreSummary(destinationEl: Element | null): string | null {
	if (!destinationEl) {
		return null;
	}
	const source = destinationEl.querySelector("span") ?? destinationEl;
	const html = (source as { innerHTML?: string }).innerHTML ?? "";
	const lines = (
		html.includes("<br") ? html.split(FOPO_BR_RE) : [textOf(source)]
	)
		.map((line) => line.replace(HTML_TAG_RE, " "))
		.map((line) => line.replace(WHITESPACE_RE, " ").trim())
		.map((line) => line.trim())
		.filter(Boolean);
	return lines.length > 0 ? lines.join(", ").slice(0, ADDRESS_MAX_LEN) : null;
}

function parseFopoDetailItem(
	row: Element,
	store: AmazonStore,
): DetailItem | null {
	const img = row.querySelector<HTMLElement>("img.ufpo-itemListWidget-image");
	const titleLink = row.querySelector<HTMLAnchorElement>(
		'a[href*="/dp/"], a[href*="/gp/product/"]',
	);
	const nameBox = row.querySelector<HTMLElement>(
		".a-column.a-span10 .a-row.a-spacing-none .a-column.a-span10",
	);
	const titleFallback =
		nameBox?.querySelector<HTMLElement>("span.a-size-small") ?? null;
	const titleElement = titleLink ?? titleFallback;
	const name = normText(titleElement);
	if (!name) {
		return null;
	}

	const href = titleLink?.getAttribute("href") ?? "";
	const asinM = href.match(ASIN_RE);
	const absoluteHref = absoluteStoreUrl(store, href);

	// The right-hand amount is the line total ("Qty: 2" beside "$6.00" paid
	// $3.00 each); a weighed row adds "Qty: 1.5 lb @ $3.00/lb" beside its
	// "$4.50" line total.
	const priceText = [
		...row.querySelectorAll<HTMLElement>(".a-text-right span.a-size-small"),
	]
		.map((el) => normText(el))
		.find((text) => ITEM_MONEY_RE.test(text));
	const line_total = priceText?.match(ITEM_MONEY_RE)?.[1]?.trim() ?? null;
	// The quantity and rate are read from the line that carries the "Qty"
	// label, never from the whole row and never from "the first plain line":
	// an unlinked title is also a plain line. A rate fragment on the line
	// directly after it ("@ $3.00/lb") belongs to the quantity too; the title
	// and the line total do not.
	const plainLines = [
		...row.querySelectorAll<HTMLElement>(".a-row.a-spacing-none"),
	]
		.filter(
			(el) =>
				!el.querySelector(".a-text-right, a[href]") &&
				!(
					titleElement &&
					(el.contains(titleElement) || titleElement.contains(el))
				),
		)
		.map((el) => normText(el))
		.filter((text) => text !== "");
	// With no "Qty" label, only a line that shows a per-weight rate (and is not
	// the title) is read; a bare plain line is never taken for the quantity.
	const labelledIndex = plainLines.findIndex((text) => FOPO_QTY_RE.test(text));
	const qtyLineIndex =
		labelledIndex >= 0
			? labelledIndex
			: plainLines.findIndex(
					(text) => !text.includes(name) && ratesPerWeight(text).length > 0,
				);
	const qtyLine = qtyLineIndex >= 0 ? (plainLines[qtyLineIndex] ?? "") : "";
	const nextLine =
		qtyLineIndex >= 0 ? (plainLines[qtyLineIndex + 1] ?? "") : "";
	const rateSubline =
		nextLine !== "" &&
		!FOPO_QTY_RE.test(nextLine) &&
		!nextLine.includes(name) &&
		ratesPerWeight(nextLine).length > 0
			? nextLine
			: "";
	const qtyText = rateSubline ? `${qtyLine} ${rateSubline}` : qtyLine;
	// The same amount-plus-unit collector as the other layouts, on that line:
	// two rates leave the rate unknown, and a currency the line names that the
	// store does not use leaves the rate (and the currency) unknown.
	const rates = ratesPerWeight(qtyText);
	const qtyCurrency = resolveCurrency(store, [qtyText]);
	const shownRate =
		rates.length === 1 && qtyCurrency !== null
			? (rates[0]?.money ?? null)
			: null;
	const qtyMatch = qtyText.match(FOPO_QTY_RE);
	// A quantity is only a number the row shows; an absent one is unknown,
	// not one.
	const shownQty = qtyMatch?.[1] ? parseWeightNumber(qtyMatch[1]) : null;
	const weightUnit = qtyMatch?.[2] ?? rates[0]?.unit ?? null;
	const weighed =
		weightUnit !== null || (shownQty !== null && !Number.isInteger(shownQty));
	// A counted quantity outside the record's range is as good as none shown.
	const counted =
		!weighed && shownQty !== null && shownQty > 0 && shownQty <= 999
			? shownQty
			: null;
	const quantity = counted ?? 1;
	const prices = weighed
		? pricesFromWeight(line_total, shownRate, shownQty, weightUnit, store, [
				priceText ?? null,
				qtyText,
			])
		: // A unit price needs a quantity the row actually shows.
			pricesFromLineTotal(line_total, counted ?? 0, store, [
				priceText ?? null,
			]);

	return {
		asin: asinM?.[1] ?? null,
		name: name.slice(0, ITEM_NAME_MAX_LEN),
		url: absoluteHref,
		...prices,
		quantity,
		seller: null,
		item_image_url: img?.getAttribute("src") ?? null,
		refund_status: null,
	};
}

function parseFopoOrderDetailDom(
	document: Document,
	store: AmazonStore,
): OrderDetail | null {
	const itemList = document.querySelector("#f3_food_ItemList");
	const summaryEl = document.querySelector("#f3_food_WfmInStoreOrderSummary");
	if (!(itemList || summaryEl)) {
		return null;
	}

	const rows = itemList
		? [...itemList.querySelectorAll<HTMLElement>(".a-row.a-spacing-base")]
		: [];
	const items = rows
		.map((row) => parseFopoDetailItem(row, store))
		.filter((item): item is DetailItem => Boolean(item));
	const grandTotal = normText(
		summaryEl?.querySelector("#wfm-grand-total-amount"),
	);
	const status = normText(document.querySelector("#ufpo-order-status-primary"));

	return {
		status_detail: status && status.length < STATUS_MAX_LEN ? status : null,
		recipient_name: null,
		shipping_address_summary: parseFopoStoreSummary(
			document.querySelector("#f3_food_DestinationInfo"),
		),
		payment_method_summary: parseFopoPaymentMethod(summaryEl),
		grand_total: DOLLAR_RE.test(grandTotal)
			? (grandTotal.match(DOLLAR_RE)?.[0] ?? null)
			: null,
		gift_order: false,
		digital_order: false,
		items,
	};
}

function parseUfpoDetailItem(
	row: Element,
	store: AmazonStore,
): DetailItem | null {
	const titleLink = row.querySelector<HTMLAnchorElement>(
		'a[href*="/dp/"], a[href*="/gp/product/"]',
	);
	const name = normText(titleLink);
	const href = titleLink?.getAttribute("href") ?? "";
	const asinM = href.match(ASIN_RE) ?? row.id.match(UFPO_ITEM_ROW_ID_RE);
	if (!(name && asinM?.[1])) {
		return null;
	}

	const absoluteHref = absoluteStoreUrl(store, href);
	const itemRow = titleLink?.closest<HTMLElement>(".a-row") ?? row;
	const cells = [...itemRow.children].filter(
		(child) => child.getAttribute("role") === "gridcell",
	);
	const quantityText = normText(cells[1]);
	const shownQty = parseWeightNumber(quantityText);
	const weightText = normText(cells[2]);
	const weightRates = ratesPerWeight(weightText);
	const weightUnit =
		quantityText.match(WEIGHT_UNIT_WORD_RE)?.[1] ??
		weightRates[0]?.unit ??
		null;
	const weighed =
		weightUnit !== null || (shownQty !== null && !Number.isInteger(shownQty));
	const count =
		!weighed && INT_RE.test(quantityText) ? Number(quantityText) : 1;
	const quantity = count >= 1 && count <= 999 ? count : 1;
	const totalText = normText(cells.at(-1));
	const line_total = totalText.match(ITEM_MONEY_RE)?.[1]?.trim() ?? null;
	// An amount beside the weight is a rate only with a per-weight suffix.
	const pricePerWeight =
		weightRates.length === 1 ? (weightRates[0]?.money ?? null) : null;
	const prices = weighed
		? pricesFromWeight(
				line_total,
				pricePerWeight,
				shownQty,
				weightUnit,
				store,
				[totalText, weightText],
			)
		: pricesFromLineTotal(line_total, count >= 1 && count <= 999 ? quantity : 0, store, [totalText]);
	const itemStatus = normText(row.querySelector(".ufpo-item-status"));

	return {
		asin: asinM[1],
		name: name.slice(0, ITEM_NAME_MAX_LEN),
		url: absoluteHref,
		...prices,
		quantity,
		seller: null,
		item_image_url:
			row
				.querySelector<HTMLImageElement>(".ufpo-item-image-column img")
				?.getAttribute("src") ?? null,
		refund_status:
			itemStatus && itemStatus.length < STATUS_MAX_LEN ? itemStatus : null,
	};
}

function parseUfpoGrandTotal(summaryEl: Element | null): string | null {
	if (!summaryEl) {
		return null;
	}
	for (const row of summaryEl.querySelectorAll<HTMLElement>(".a-row")) {
		const label = normText(row.querySelector("dt"));
		if (!UFPO_TOTAL_LABEL_RE.test(label)) continue;
		const match = normText(row.querySelector("dd")).match(DOLLAR_RE);
		if (match?.[1]) return match[1].trim();
	}
	return null;
}

function parseUfpoOrderDetailDom(
	document: Document,
	store: AmazonStore,
): OrderDetail | null {
	const itemTable = document.querySelector(".ufpo-item-list-table");
	const status = [
		normText(document.querySelector("#ufpo-order-status-primary")),
		normText(document.querySelector("#ufpo-order-status-secondary")),
	]
		.filter(Boolean)
		.join(" · ");
	if (!(itemTable || status)) {
		return null;
	}

	const rows = itemTable
		? [...itemTable.querySelectorAll<HTMLElement>('[id$="-item-grid-row"]')]
		: [];
	const items = rows
		.map((row) => parseUfpoDetailItem(row, store))
		.filter((item): item is DetailItem => Boolean(item));
	if (items.length === 0) {
		return null;
	}

	return {
		status_detail: status && status.length < STATUS_MAX_LEN ? status : null,
		recipient_name: null,
		shipping_address_summary: null,
		payment_method_summary: parsePaymentMethod(
			document.querySelector(".pmts-payments-instrument-details"),
		),
		grand_total: parseUfpoGrandTotal(
			document.querySelector(".ufpo-order-summary-list"),
		),
		gift_order: false,
		digital_order: false,
		items,
	};
}

function parseUffOrderDetailDom(
	document: Document,
	store: AmazonStore,
): OrderDetail | null {
	const card = document.querySelector<HTMLElement>(
		".order-card, .js-order-card",
	);
	const order = card ? parseOrderCard(card, store) : null;
	if (!order || order.items.length === 0) {
		return null;
	}

	return {
		status_detail: order.deliveryStatus,
		recipient_name: null,
		shipping_address_summary: null,
		payment_method_summary: null,
		grand_total: order.orderTotal,
		gift_order: false,
		digital_order: false,
		items: order.items.map((item) => ({
			asin: item.asin,
			name: item.name,
			url: item.url,
			unit_price: null,
			line_total: null,
			price_per_weight_unit: null,
			weight_quantity: null,
			weight_unit: null,
			currency: store.currency,
			quantity: 1,
			seller: null,
			item_image_url: null,
			refund_status: null,
		})),
	};
}

/** The key an item's record id is built from: its ASIN, else its name. */
function itemKey(it: { asin?: string | null; name?: string }): string {
	return it.asin || (it.name ? normalizeItemName(it.name) : "") || "unknown";
}

/** The sum of two shown amounts in the shape of the first, else null. */
function addMoney(
	a: string | null | undefined,
	b: string | null | undefined,
	currency: string | null | undefined,
): string | null {
	const aMinor = parseMinorUnits(a, currency);
	const bMinor = parseMinorUnits(b, currency);
	return a && currency && aMinor !== null && bMinor !== null
		? moneyFromMinorUnits(a, aMinor + bMinor, currency)
		: null;
}

/** Two lines of one order for the same product, as the one line they are. A
 *  value the lines do not agree on is null: neither is true of the whole. */
function addItemLines(a: DetailItem, b: DetailItem): DetailItem {
	const currency = a.currency === b.currency ? (a.currency ?? null) : null;
	const weighed = a.weight_unit != null || b.weight_unit != null;
	const sameWeightUnit = weighed && a.weight_unit === b.weight_unit;
	return {
		...a,
		currency,
		item_image_url: a.item_image_url ?? b.item_image_url,
		line_total: addMoney(a.line_total, b.line_total, currency),
		price_per_weight_unit:
			sameWeightUnit && a.price_per_weight_unit === b.price_per_weight_unit
				? (a.price_per_weight_unit ?? null)
				: null,
		// A weighed item is one unit whatever its weight.
		quantity: weighed ? 1 : Math.min(999, a.quantity + b.quantity),
		refund_status: isActualReturn(b.refund_status)
			? b.refund_status
			: (a.refund_status ?? b.refund_status),
		seller: a.seller === b.seller ? a.seller : null,
		unit_price: a.unit_price === b.unit_price ? a.unit_price : null,
		weight_quantity:
			sameWeightUnit && a.weight_quantity != null && b.weight_quantity != null
				? a.weight_quantity + b.weight_quantity
				: null,
		weight_unit: sameWeightUnit ? (a.weight_unit ?? null) : null,
	};
}

/** One line for each product: an order can list a product more than once (for
 *  example in two shipments), and its record id holds the product only. */
export function combineRepeatedItems(
	items: readonly DetailItem[],
): DetailItem[] {
	const byKey = new Map<string, DetailItem>();
	for (const item of items) {
		const key = itemKey(item);
		const earlier = byKey.get(key);
		byKey.set(key, earlier ? addItemLines(earlier, item) : item);
	}
	return [...byKey.values()];
}

export function parseOrderDetailDom(
	html: string,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): OrderDetail | null {
	const detail = readOrderDetailDom(html, store);
	return detail && { ...detail, items: combineRepeatedItems(detail.items) };
}

function readOrderDetailDom(
	html: string,
	store: AmazonStore,
): OrderDetail | null {
	const { document } = parseHTML(html);
	const od = document.querySelector("#orderDetails");
	if (!od) {
		return (
			parseFopoOrderDetailDom(document, store) ??
			parseUfpoOrderDetailDom(document, store) ??
			parseUffOrderDetailDom(document, store)
		);
	}

	const cancelledEl = od.querySelector('[data-component="cancelled"]');
	const cancelledText = normText(cancelledEl);
	const isCancelled = CANCELLED_RE.test(cancelledText);

	const shipEl = od.querySelector('[data-component="shippingAddress"]');
	const {
		postal_code: shipping_postal_code,
		recipient_name,
		summary: shipping_address_summary,
	} = parseShippingAddress(shipEl, store);

	const payEl = od.querySelector(
		'[data-component="viewPaymentPlanSummaryWidget"]',
	);
	const payment_method_summary = parsePaymentMethod(payEl);

	const chargeEl = od.querySelector('[data-component="chargeSummary"]');
	const grand_total = parseGrandTotal(chargeEl);
	const refund_total = parseRefundTotal(chargeEl);

	let status_detail: string | null = null;
	if (isCancelled) {
		status_detail = "This order has been cancelled";
	} else if (ITEM_CANCELLED_RE.test(cancelledText)) {
		// Preserve the recognized partial cancellation without dropping
		// purchased items. Unrecognized wording falls through to alerts.
		if (cancelledText.length < STATUS_MAX_LEN) {
			status_detail = cancelledText;
		}
	} else {
		const alertsEl = od.querySelector('[data-component="alerts"]');
		const alertText = normText(alertsEl);
		if (
			alertText &&
			alertText.length < STATUS_MAX_LEN &&
			!STATUS_MARKUP_RE.test(alertText)
		) {
			status_detail = alertText;
		}
	}

	const giftEl = od.querySelector(
		'[data-component="giftMessage"], [data-component="giftcardsSender"], [data-component="giftCardDetails"]',
	);
	const gift_order = Boolean(giftEl && textOf(giftEl).trim());
	const digital_order = false;

	if (isCancelled) {
		return {
			status_detail,
			recipient_name: null,
			shipping_address_summary: null,
			payment_method_summary: null,
			grand_total: null,
			gift_order: false,
			digital_order: false,
			items: [],
		};
	}

	const itemContainers = [
		...od.querySelectorAll('[data-component="purchasedItemsRightGrid"]'),
	];
	const items: DetailItem[] = [];
	for (const rightGrid of itemContainers) {
		const item = parseDetailItem(rightGrid, store);
		if (item) {
			items.push(item);
		}
	}

	return {
		status_detail,
		recipient_name,
		shipping_address_summary,
		shipping_postal_code,
		payment_method_summary,
		grand_total,
		refund_total,
		gift_order,
		digital_order,
		items,
	};
}

const ORDER_CARD_SELECTOR = ".order-card, .js-order-card";
/** What only the card of a real order carries: Amazon's own marker on the
 *  card, or an order header. The "Buy it again" row reuses the card class
 *  without either. */
const ORDER_CARD_PARTS_SELECTOR =
	'[data-csa-c-slot-id*="yourorders.order-card"], [class*="order-header"], .order-info, [class*="yohtmlc-order-"]';

/** The page's order cards. An older layout nests one card inside another: that
 *  is one order, unless the cards inside name several. */
function orderCards(within: Document | HTMLElement): HTMLElement[] {
	return [...within.querySelectorAll<HTMLElement>(ORDER_CARD_SELECTOR)]
		.filter((card) => {
			const outer = card.parentElement?.closest(ORDER_CARD_SELECTOR);
			return !outer || outer === within;
		})
		.flatMap((card) => {
			const inner = [
				...card.querySelectorAll<HTMLElement>(ORDER_CARD_SELECTOR),
			];
			const orderIds = new Set(inner.map(findOrderId).filter(Boolean));
			return orderIds.size > 1 ? orderCards(card) : [card];
		});
}

export function parseOrdersListDom(
	html: string,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): ListPageOrder[] {
	const { document } = parseHTML(html);
	const results: ListPageOrder[] = [];
	for (const card of orderCards(document)) {
		const parsed = parseOrderCard(card, store);
		if (parsed) {
			results.push(parsed);
		}
	}
	return results;
}

/** "15", "1,204", "1.204" or "1 204". */
const STATED_ORDERS_RE = /\d{1,3}(?:[.,\s]\d{3})+(?!\d)|\d+/;
const NOT_A_DIGIT_RE = /\D/g;

/** What a list page says about where its year ends. */
export interface OrdersListEnd {
	/** Amazon shows a "Next" control on the page, and it is switched off. */
	isLastPage: boolean;
	/** The number Amazon prints above the list ("15 orders placed in 2024"). */
	statedOrders: number | null;
}

export function parseOrdersListEnd(html: string): OrdersListEnd {
	const { document } = parseHTML(html);
	const stated = STATED_ORDERS_RE.exec(
		document.querySelector(".num-orders")?.textContent ?? "",
	)?.[0];
	return {
		isLastPage:
			document.querySelector("ul.a-pagination li.a-last.a-disabled") !== null,
		statedOrders: stated
			? Number(stated.replace(NOT_A_DIGIT_RE, "")) || null
			: null,
	};
}

/**
 * Count the order cards `parseOrdersListDom` leaves out because no order
 * number could be read on them, so the caller can keep the year open for
 * them. A card with none of the parts of an order (the "Buy it again" row)
 * is not one.
 */
export function countOrderCardsWithoutOrderId(html: string): number {
	const { document } = parseHTML(html);
	return orderCards(document).filter(
		(card) =>
			!findOrderId(card) &&
			(card.matches(ORDER_CARD_PARTS_SELECTOR) ||
				card.querySelector(ORDER_CARD_PARTS_SELECTOR) !== null),
	).length;
}

/**
 * Parse the account nav bar (present on any signed-in Amazon page, not just
 * order pages) for the owner's display name and Prime membership. Both are
 * best-effort: a signed-out or layout-drifted page yields `name: null` and
 * `is_prime: null` rather than a guess (D4 — an unparseable value is null,
 * never guessed). `id` is a stable placeholder ("me") because Amazon's nav
 * bar carries no account id, only a display greeting.
 */
export function parseAmazonProfileDom(
	html: string,
	store: AmazonStore = DEFAULT_AMAZON_STORE,
): ProfileRecord {
	const { document } = parseHTML(html);
	const greetingEl = document.querySelector(
		"#nav-link-accountList .nav-line-1",
	);
	const greeting = normText(greetingEl);
	// "Hello, sign in" is Amazon's signed-out greeting, not a name — the "Hello,"
	// prefix is shared by both states, so the match alone can't tell them apart.
	const isSignedOut =
		NAV_SIGN_IN_RE.test(greeting) || NAV_CUSTOMER_SIGNED_OUT_RE.test(html);
	const nameMatch = isSignedOut ? null : NAV_GREETING_RE.exec(greeting);
	const name = nameMatch?.[1]?.trim() || null;

	const is_prime = isSignedOut ? null : parsePrimeMembership(document, html);

	// The nav's "Deliver to" location is the account's default delivery
	// address while signed in: "Deliver to Ada" / "Toronto M6J 0B3". Only its
	// postal code is kept, never the street. It is in the shape of the
	// country delivered to, which an amazon.com account can set to Canada.
	const postal_code = isSignedOut
		? null
		: parsePostalCode([navDeliverToText(document)], store, {
				skipFirst: false,
			});

	return { id: "me", name, is_prime, postal_code, store: store.name };
}

/**
 * Prime membership on a signed-in page. The nav's inline config states it on
 * every store (`config.isPrimeMember`, then the menu args' `isPrime`). The old
 * `#nav-prime-menu`/`#navbar-prime` elements are gone from amazon.com's nav
 * and are only a fallback. Null when the page carries none of these.
 */
function parsePrimeMembership(
	document: Document,
	html: string,
): boolean | null {
	const declared = NAV_IS_PRIME_MEMBER_RE.exec(html)?.[1];
	if (declared) {
		return declared === "true";
	}
	const menu = NAV_MENU_IS_PRIME_RE.exec(html)?.[1];
	if (menu) {
		return menu === "1" || menu === "true";
	}
	const primeEl = document.querySelector("#nav-prime-menu, #navbar-prime");
	return primeEl ? PRIME_MEMBER_TEXT_RE.test(normText(primeEl)) : null;
}

/** The nav's whole "Deliver to" text: both lines, or the one-line layout. */
function navDeliverToText(document: Document): string {
	const parts = [
		"#glow-ingress-line1",
		"#glow-ingress-line2",
		"#glow-ingress-single-line",
	]
		.map((selector) => normText(document.querySelector(selector)))
		.filter(Boolean);
	const text = parts.length
		? parts.join(" ")
		: normText(document.querySelector("#nav-global-location-slot"));
	return text.replace(ZERO_WIDTH_RE, "");
}

// Month names of every store's language, by their first three letters after
// accents are removed (French "juin"/"juillet" need four). English, German,
// French, Italian, Spanish, Portuguese.
const MONTH_PREFIX: Readonly<Record<string, number>> = {
	jan: 1,
	ene: 1,
	gen: 1,
	feb: 2,
	fev: 2,
	mar: 3,
	apr: 4,
	abr: 4,
	avr: 4,
	may: 5,
	mai: 5,
	mag: 5,
	jun: 6,
	giu: 6,
	juin: 6,
	jul: 7,
	lug: 7,
	juil: 7,
	aug: 8,
	ago: 8,
	aou: 8,
	sep: 9,
	set: 9,
	oct: 10,
	okt: 10,
	ott: 10,
	out: 10,
	nov: 11,
	dec: 12,
	dez: 12,
	dic: 12,
};
const JP_DATE_RE = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/;
const ACCENTS_RE = /[\u0300-\u036f]/g;
const DATE_WORD_RE = /[a-z]+|\d+/g;
const DIGITS_ONLY_RE = /^\d+$/;
const MIN_ORDER_YEAR = 1994;
const MAX_ORDER_YEAR = 2100;

function isoDate(year: number, month: number, day: number): string | null {
	if (year < MIN_ORDER_YEAR || year > MAX_ORDER_YEAR || day < 1) {
		return null;
	}
	const d = new Date(Date.UTC(year, month - 1, day));
	if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
		return null;
	}
	return d.toISOString().slice(0, 10);
}

/** A day written with a month NAME in any store's language: "15 March 2024", "15. März 2024", "15 de março de 2024", "2024年3月15日". */
function parseLocalizedDate(raw: string): string | null {
	const jp = JP_DATE_RE.exec(raw);
	if (jp) {
		return isoDate(Number(jp[1]), Number(jp[2]), Number(jp[3]));
	}
	const words =
		raw
			.normalize("NFD")
			.replace(ACCENTS_RE, "")
			.toLowerCase()
			.match(DATE_WORD_RE) ?? [];
	let month: number | undefined;
	let year: number | undefined;
	let day: number | undefined;
	for (const word of words) {
		if (DIGITS_ONLY_RE.test(word)) {
			if (word.length === 4 && year === undefined) {
				year = Number(word);
			} else if (word.length <= 2 && day === undefined) {
				day = Number(word);
			}
		} else if (month === undefined) {
			month = MONTH_PREFIX[word.slice(0, 4)] ?? MONTH_PREFIX[word.slice(0, 3)];
		}
	}
	if (month === undefined || year === undefined || day === undefined) {
		return null;
	}
	return isoDate(year, month, day);
}

export function parseOrderDate(raw: string | null | undefined): string | null {
	if (!raw) {
		return null;
	}
	const localized = parseLocalizedDate(raw);
	if (localized) {
		return localized;
	}
	const value = raw.trim();
	const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (iso) {
		return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
	}
	// Date parses zone-less text in the host zone. Accept it only when the text
	// carries both a time and an explicit zone, so the UTC day is host-independent.
	if (
		!/(?:T|\s)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:Z|[+-]\d{2}:?\d{2}|(?:GMT|UTC)(?:[+-]\d{2}:?\d{2})?|UT|[ECMP][SD]T)$/i.test(
			value,
		)
	) {
		return null;
	}
	const d = new Date(value);
	if (Number.isNaN(d.getTime())) {
		return null;
	}
	return d.toISOString().slice(0, 10);
}

export function parseCurrencyCents(
	raw: string | null | undefined,
): number | null {
	if (!raw) {
		return null;
	}
	const s = String(raw);
	const negative = CURRENCY_NEGATIVE_SIGN_RE.test(s);
	const digits = s.match(CURRENCY_DIGITS_RE)?.[0]?.trim();
	if (!digits) {
		return null;
	}
	// The decimal separator is the LAST "." or "," followed by one or two
	// digits ("1,234.56", "1.234,56", "12,34"); every other separator groups
	// thousands ("$1,000,000", "₹1,23,456.00", "￥1,234").
	const decimal = CURRENCY_DECIMAL_RE.exec(digits);
	const whole = (decimal ? digits.slice(0, decimal.index) : digits).replace(
		CURRENCY_SEPARATORS_RE,
		"",
	);
	if (!CURRENCY_WHOLE_RE.test(whole)) {
		return null;
	}
	const fraction = decimal?.[1] ? decimal[1].padEnd(2, "0") : "00";
	const cents = Number(whole) * CURRENCY_CENTS_MULTIPLIER + Number(fraction);
	return negative ? -cents : cents;
}

/**
 * Canonical form for name-based item identity. Collapses runs of whitespace
 * (so "Item  Name" and "Item\tName" dedupe), trims, and lowercases. Used as
 * the map key in mergeDetailByKey and by itemId's name fallback, so both
 * sides agree on what "same item" means.
 */
function normalizeItemName(name: string): string {
	return name.replace(ITEM_ID_WHITESPACE_RE, " ").trim().toLowerCase();
}

export function itemId(
	orderId: string,
	it: { asin?: string | null; name?: string },
): string {
	return `${orderId}|${itemKey(it)}`;
}

export function mergeDetailByKey(detailItems: DetailItem[]): {
	byAsin: Map<string, DetailItem>;
	byName: Map<string, DetailItem>;
} {
	const byAsin = new Map<string, DetailItem>();
	const byName = new Map<string, DetailItem>();
	for (const di of detailItems) {
		if (di.asin) {
			byAsin.set(di.asin, di);
		} else if (di.name) {
			byName.set(normalizeItemName(di.name), di);
		}
	}
	return { byAsin, byName };
}

// ─── Order record + item merge ───────────────────────────────────────────

export function isActualReturn(status: string | null | undefined): boolean {
	if (!status) {
		return false;
	}
	// Affirmative phrases win even when eligibility text is also present.
	// Window/eligibility wording alone does not match these phrases.
	const actions = status
		.replace(/\b(?:(?:can(?:not)?|could|may)(?:\s+(?:no\s+longer|also|still|only|\w+ly))*|(?:in)?eligible\s+to)\s+be(?:\s+\w+ly)?\s+returned(?:\s+or\s+refunded)?\b/gi, "")
		.replace(/(?:\bnot|\bnever|\bno\s+items?|n['’]t)(?:\s+(?:yet|be|been|was|were|\w+ly))*\s+(?:returned|refunded)\b/gi, "");
	return /\breturned\b|\breturn\s+(?:(?:is|was|has\s+been)\s+)?(?:started|completed?|received)\b|\brefund\s+(?:(?:was|has\s+been)\s+)?issued\b|\brefunded\b/i.test(
		actions,
	);
}

/**
 * The detail row of a list item without an ASIN, when just one row has its
 * name and no other list item has the row's ASIN: that one takes the row, and
 * a second item with its price would count the money twice. The row's ASIN is left out: it would change the item's id, and a
 * stored item would come back as a second one.
 */
function onlyNamesake(
	item: ListPageOrder["items"][number],
	listItems: ListPageOrder["items"],
	detailItems: DetailItem[],
): Partial<DetailItem> | undefined {
	const name = normalizeItemName(item.name ?? "");
	if (item.asin || !name) return undefined;
	const [row, ...others] = detailItems.filter(
		(di) => di.name && normalizeItemName(di.name) === name,
	);
	if (!row || others.length > 0) return undefined;
	if (listItems.some((other) => other.asin && other.asin === row.asin))
		return undefined;
	return { ...row, asin: null };
}

/**
 * Merge list-page items with detail-page items into the final emit-ordered
 * sequence. Preserves original collect() semantics exactly:
 *   1. For each list-page item, find its detail-page counterpart (ASIN first,
 *      then normalized name, see onlyNamesake), spread list→detail, emit.
 *   2. After that, append any detail-page items not seen in the list
 *      (dedup by ASIN or normalized name against list items).
 *   3. Dedup emitted items by their final itemId() so repeats within a
 *      single order aren't duplicated.
 */
export function mergeOrderItems(
	listOrder: ListPageOrder,
	detail: OrderDetail | null,
): MergedItem[] {
	const detailItems = detail?.items ?? [];
	const { byAsin: detailByAsin, byName: detailByName } =
		mergeDetailByKey(detailItems);
	const emittedIds = new Set<string>();
	const out: MergedItem[] = [];

	const push = (merged: MergedItem): void => {
		const id = itemId(listOrder.orderId, merged);
		if (emittedIds.has(id)) {
			return;
		}
		emittedIds.add(id);
		out.push(merged);
	};

	for (const it of listOrder.items) {
		const d: Partial<DetailItem> =
			(it.asin ? detailByAsin.get(it.asin) : undefined) ??
			(it.name ? detailByName.get(normalizeItemName(it.name)) : undefined) ??
			onlyNamesake(it, listOrder.items, detailItems) ??
			{};
		push({ ...it, ...d });
	}
	// Detail-page items that weren't in the list.
	for (const di of detailItems) {
		const dupByAsin =
			di.asin && listOrder.items.some((x) => x.asin === di.asin);
		const diNorm = di.name ? normalizeItemName(di.name) : "";
		// A shared name is not the same item when the detail page also has the
		// list item's own product number: the two are separate purchases.
		const dupByName =
			diNorm &&
			listOrder.items.some(
				(x) =>
					x.name &&
					normalizeItemName(x.name) === diNorm &&
					!(di.asin && x.asin && detailByAsin.has(x.asin)),
			);
		if (!(dupByAsin || dupByName)) {
			push(di);
		}
	}
	// Amazon prints a returned item's status on its shipment, not on the item
	// (the detail page's per-item return line is empty for it), so an item
	// without a status of its own takes its refunded shipment's status.
	return out.map((item) => {
		if (item.refund_status) {
			return item;
		}
		const carried = shipmentRefundStatus(listOrder, item, out.length);
		return carried ? { ...item, refund_status: carried } : item;
	});
}

/** Build the emitted OrderItemRecord for a single merged item. */
export function buildOrderItemRecord(
	orderId: string,
	orderDate: string,
	merged: MergedItem,
): OrderItemRecord {
	return {
		id: itemId(orderId, merged),
		order_id: orderId,
		order_date: orderDate,
		asin: merged.asin || null,
		name: merged.name,
		url: merged.url || null,
		unit_price: merged.unit_price || null,
		unit_price_cents: parseMinorUnits(merged.unit_price, merged.currency),
		line_total: merged.line_total || null,
		line_total_cents: parseMinorUnits(merged.line_total, merged.currency),
		price_per_weight_unit: merged.price_per_weight_unit || null,
		price_per_weight_unit_cents: parseMinorUnits(
			merged.price_per_weight_unit,
			merged.currency,
		),
		weight_quantity: merged.weight_quantity ?? null,
		weight_unit: merged.weight_unit || null,
		currency: merged.currency || null,
		quantity: merged.quantity ?? 1,
		seller: merged.seller || null,
		item_image_url: merged.item_image_url || null,
		returned: isActualReturn(merged.refund_status),
		refund_status: merged.refund_status || null,
	};
}

/**
 * Build the emitted OrdersRecord for a list-page order, optionally enriched
 * with the detail-page fetch. Prefers detail-page grand total (includes tax)
 * over the list-page total.
 */
/**
 * True when the list card shows fewer products than the order has: a shipment
 * box links a product no title names, or shows no product while another box
 * does. Amazon titles the items of a small shipment and collapses a larger
 * one, so the titles of a two-shipment order can be one shipment's items only.
 * A card whose boxes link no product at all lists its items outside them, so
 * the boxes say nothing about what is missing.
 */
function listCardHidesItems(listOrder: ListPageOrder): boolean {
	const shipments = listOrder.shipments ?? [];
	const boxesHoldItems = shipments.some((s) => s.asins.length > 0);
	const titled = new Set(listOrder.items.map((item) => item.asin));
	// An item titled without a link is in the box that links nothing.
	const hasUnlinkedTitle = titled.has(null);
	return (
		boxesHoldItems &&
		shipments.some((shipment) =>
			shipment.asins.length > 0
				? shipment.asins.some((asin) => !titled.has(asin))
				: !hasUnlinkedTitle,
		)
	);
}

/**
 * Resolve the order's item count, or null when neither surface can prove one.
 *
 * Amazon asserts no item count anywhere we read; the number is the count of
 * item elements we managed to parse, from two independent surfaces. That makes
 * a zero ambiguous, and the ambiguity was being resolved the wrong way.
 *
 * The list card only renders item titles for SMALL orders. Live data is
 * unambiguous about this: across 1,183 collected orders, `item_count === 0`
 * NEVER occurs on an order holding 1 or 2 items, and occurs on 53 orders
 * holding 3-7 — Amazon collapses 3+ item orders behind a "+N more items"
 * affordance that renders no per-item titles. For those orders the list
 * contributes 0 and the count rests entirely on the order-detail page.
 *
 * When that detail fetch is deferred (per-run attempt budget, temporary-failure
 * cap, or a latched session repair) `detail` is null, and the previous
 * `Math.max(list, detail ?? 0)` collapsed to a confident `0`. Every one of
 * those 53 orders also has a null `shipping_address_summary`, confirming the
 * detail page — not the parse — is what was missing. The record then claimed an
 * empty order while the database held 3-7 item rows for it.
 *
 * A non-nullable count cannot express "not fetched", so a fetch failure was
 * indistinguishable from a genuinely empty order. Returning null when no
 * surface saw an item keeps a real empty order (which reaches here with a
 * successful detail) reporting 0, while an unfetched one reports unknown.
 */
function resolveItemCount(
	listOrder: ListPageOrder,
	detail: OrderDetail | null,
): number | null {
	if (!detail && listCardHidesItems(listOrder)) {
		return null;
	}
	const counted = Math.max(listOrder.items.length, detail?.items?.length ?? 0);
	if (counted > 0) {
		return counted;
	}
	// Nothing counted. Only the detail page can distinguish an empty order from
	// an unobserved one: with it we looked and found nothing, without it we never
	// looked at the surface that carries items for anything but a tiny order.
	return detail ? 0 : null;
}

/**
 * Shipment counts from the list card: how many shipment boxes it shows and
 * how many of them say a refund was issued. Both null when the card shows no
 * shipment box; the refunded count is also null on a store whose wording is
 * not recognised, where 0 would claim "no refund" without evidence.
 */
function shipmentCounts(listOrder: ListPageOrder): {
	refunded_shipment_count: number | null;
	shipment_count: number | null;
} {
	const shipments = listOrder.shipments ?? [];
	if (shipments.length === 0) {
		return { refunded_shipment_count: null, shipment_count: null };
	}
	return {
		refunded_shipment_count: readsRefundWording(listOrder.store)
			? shipments.filter((s) => s.refunded).length
			: null,
		shipment_count: shipments.length,
	};
}

export function buildOrderRecord(
	listOrder: ListPageOrder,
	detail: OrderDetail | null,
	orderDate: string,
	// `emittedAt` (the run clock) is accepted for call-site/signature stability
	// across every build*Record sibling but intentionally unused: PDPP
	// spec-core now forbids a connector from putting its own collection time
	// into `data` (that is the envelope's `emitted_at`, stamped by the
	// runtime, not the connector). Kept as a parameter so fingerprint-cursor
	// helpers like `listSurfaceFingerprint` don't need their own signatures
	// disturbed.
	_emittedAt: string,
): OrdersRecord {
	const orderTotalRaw = detail?.grand_total || listOrder.orderTotal || null;
	const refundTotalRaw = detail?.refund_total || null;
	return {
		id: listOrder.orderId,
		order_date: orderDate,
		order_total: orderTotalRaw,
		order_total_cents: parseCurrencyCents(orderTotalRaw),
		delivery_status: listOrder.deliveryStatus || null,
		status_detail: detail?.status_detail || null,
		recipient_name: detail?.recipient_name || null,
		shipping_address_summary: detail?.shipping_address_summary || null,
		shipping_postal_code: detail?.shipping_postal_code || null,
		store: listOrder.store ?? null,
		payment_method_summary: detail?.payment_method_summary || null,
		gift_order: detail?.gift_order ?? false,
		digital_order:
			(detail?.digital_order ?? false) ||
			DIGITAL_ORDER_ID_RE.test(listOrder.orderId),
		subscription_order: listOrder.subscriptionCharge ?? false,
		item_count: resolveItemCount(listOrder, detail),
		...shipmentCounts(listOrder),
		refund_total: refundTotalRaw,
		refund_total_cents: parseCurrencyCents(refundTotalRaw),
	};
}
