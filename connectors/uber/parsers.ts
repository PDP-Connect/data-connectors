// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure parsers for the Uber connector. No fetch / Node I/O / Playwright here
 * so they can be unit-tested offline (see parsers.test.ts). The GraphQL
 * fetch, session handling, and pagination loop live in index.ts.
 *
 * Ground truth: a real live session captured 2026-09-22 (see the connector
 * cutover report's "Live evidence" section and capability-map.json's
 * `lead_decision_live` for uber). The Activities list feed carries only a
 * trip UUID — no structured date, status, currency, address, or
 * vehicle-type field. Every field the capability map's `uber.trips`
 * field_map declared is therefore hydrated per-trip from `GetTrip`
 * (`tripRecord`), not read off the list row. `GetReceipt`'s `receiptData`
 * HTML supplies the itemized fare breakdown consumed by `receiptRecord`.
 */

import { parseHTML } from "linkedom";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	currencyMinorDigits,
	currencyMinorUnits,
} from "../../packages/polyfill-connectors/src/currency-minor-units.ts";
import type {
	UberActivity,
	UberFareBreakdownLine,
	UberGetTripResponse,
	UberReceiptSummary,
	UberTrip,
} from "./types.ts";

// Module-scoped regexes (Biome useTopLevelRegex).
// Digits with separators: "1,234.50", "1.234,50", "1’234.50", "1 234,50".
const AMOUNT_NUMBER_RE = /\d+(?:[.,'’\s]\d+)*/;
const AMOUNT_GROUPED_RE = /^\d{1,3}(?:[.,'’\s]\d{2,3})*[.,'’\s]\d{3}$|^\d+$/;
/** "-€6.44", "–6,44 €" (long dash), "6,44- €", "6,44 €-" or "(€6.44)". */
const AMOUNT_NEGATIVE_RE = /^\D*[-−–]|\d\s*[-−–]\D{0,4}$|[-−–]$|^\(.*\)$/;
const NON_DIGIT_RE = /\D/g;
const AMOUNT_ONLY_RE = /^[\s()+−–\-\d.,'’]+$/;
const TRIP_URL_UUID_RE = /\/trips\/([a-f0-9-]+)/i;
const FARE_LINE_ITEM_RE =
	/data-testid="fare_line_item_label_([a-z0-9_]+)"[^>]*>([^<]+)<[\s\S]*?data-testid="fare_line_item_amount_\1"[^>]*>([^<]+)</g;
const CURRENCY_CODE_RE = /(?<![A-Z])[A-Z]{3}(?![A-Z$])/;
const CURRENCY_CODES = new Set(Intl.supportedValuesOf("currency"));
const CURRENCY_SYMBOL_RE =
	/[A-Z]{1,2}\$|CN¥|(?<![A-Z])[€£¥₹₩₪₽₺฿₫₦₱₴]|zł|Kč|(?<![A-Za-z])(?:Ft(?![A-Za-z])|R(?=\s?\d))/;
const CURRENCY_SYMBOL_TO_CODE: Record<string, string> = {
	US$: "USD",
	CA$: "CAD",
	A$: "AUD",
	NZ$: "NZD",
	MX$: "MXN",
	R$: "BRL",
	"€": "EUR",
	"£": "GBP",
	"¥": "JPY",
	"CN¥": "CNY",
	NT$: "TWD",
	"₹": "INR",
	"₩": "KRW",
	"₪": "ILS",
	"₽": "RUB",
	"₺": "TRY",
	"฿": "THB",
	"₫": "VND",
	"₦": "NGN",
	"₱": "PHP",
	"₴": "UAH",
	zł: "PLN",
	Kč: "CZK",
	Ft: "HUF",
	R: "ZAR",
};
/** A bare "$", which names no country, before a number ("$1,234.50"). */
const BARE_DOLLAR_RE =
	/(?<![A-Z])\$\s*[-−–]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{2})?(?![\d.,])/;
/** Rupees of several countries, every one with two decimals. */
const RUPEE_RE = /(?<![A-Za-z])Rs(?![A-Za-z])|₨/;
const TWO_DECIMAL_RE = /[.,](\d{1,2})$/;
const THREE_DECIMAL_RE = /[.,](\d{1,3})$/;
const FOUR_DECIMAL_RE = /[.,](\d{1,4})$/;

/**
 * A shown amount ("$18.42", "40,95 €", "1.234,50 €", "¥1,500") in its
 * currency's smallest unit. The last separator is the decimal point when the
 * digits after it fit the displayed currency; other separators group thousands.
 * Uber shows whole Iraqi dinars even though the standard has three decimals.
 */
export function parseCurrencyCents(
	raw: string | null | undefined,
): number | null {
	const text = raw?.trim() ?? "";
	const number = text.match(AMOUNT_NUMBER_RE)?.[0];
	if (!number) {
		return null;
	}
	const code = parseCurrencyCode(text);
	const digits = currencyMinorDigits(code);
	const decimalPattern =
		digits === 4
			? FOUR_DECIMAL_RE
			: digits === 3 && code !== "IQD"
				? THREE_DECIMAL_RE
				: TWO_DECIMAL_RE;
	const fraction = number.match(decimalPattern)?.[1] ?? "";
	const whole = fraction ? number.slice(0, -fraction.length - 1) : number;
	// Keep bare-dollar values and unambiguous plain numbers from the current
	// parser, but not an unknown symbol followed by a whole amount.
	if (
		!AMOUNT_GROUPED_RE.test(whole) ||
		!(
			code ||
			fraction ||
			(!whole.includes(".") &&
				(text.includes("$") ||
					RUPEE_RE.test(text) ||
					AMOUNT_ONLY_RE.test(text)))
		)
	) {
		return null;
	}
	const units = currencyMinorUnits(
		Number(`${whole.replace(NON_DIGIT_RE, "")}.${fraction}`),
		code,
	);
	return AMOUNT_NEGATIVE_RE.test(text) ? -units : units;
}

/**
 * The ISO 4217 code a shown amount names, by code ("CHF21.31") or by a symbol
 * ("€40.95", "CA$18.42"). Null for a bare "$": Canada, Australia, Mexico and
 * others show it too, and nothing here says in which country the trip was.
 */
export function parseCurrencyCode(
	raw: string | null | undefined,
): string | null {
	const code = raw?.match(CURRENCY_CODE_RE)?.[0];
	if (code && (CURRENCY_CODES.has(code) || currencyMinorDigits(code) !== 2)) {
		return code;
	}
	const symbol = raw?.match(CURRENCY_SYMBOL_RE)?.[0];
	return symbol ? (CURRENCY_SYMBOL_TO_CODE[symbol] ?? null) : null;
}

/**
 * Whether the trip list shows that this trip cost nothing ("$0.00 •
 * Canceled"). Uber has no receipt for such a trip.
 */
export function activityCostNothing(activity: UberActivity): boolean {
	return parseCurrencyCents(activity.description?.split("•")[0]) === 0;
}

/**
 * ISO-8601 passthrough with validation; null on unparseable input.
 * Handles both ISO strings and `GetTrip`'s JS `Date.toString()` format
 * ("Tue Sep 08 2026 02:09:32 GMT+0000 ...") — `new Date(...)` parses both.
 */
export function parseIsoDateTime(
	raw: string | null | undefined,
): string | null {
	// Do not let Date normalize hour 24 into the following calendar day.
	if (!raw || /^\d{4}-\d{2}-\d{2}T24:/i.test(raw)) {
		return null;
	}
	const d = new Date(raw);
	if (Number.isNaN(d.getTime())) {
		return null;
	}
	return d.toISOString();
}

/** Extract the trip UUID from an activity, falling back to the Details button URL. */
export function activityTripId(activity: UberActivity): string | null {
	if (activity.uuid) {
		return activity.uuid;
	}
	for (const btn of activity.buttons ?? []) {
		const m = (btn.url ?? "").match(TRIP_URL_UUID_RE);
		if (m?.[1]) {
			return m[1];
		}
	}
	return null;
}

const KILOMETERS_TO_METERS = 1000;
const MILES_TO_METERS = 1609.344;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const DURATION_HOURS_RE = /(\d+)\s*(?:hours?|hrs?)\b/i;
const DURATION_MINUTES_RE = /(\d+)\s*(?:minutes?|mins?)\b/i;

/** "29.49" + "kilometers"|"miles" -> meters. Null on an unrecognized unit or unparseable number — never guessed. */
export function parseDistanceMeters(
	distance: string | null | undefined,
	unitLabel: string | null | undefined,
): number | null {
	if (!distance?.trim()) {
		return null;
	}
	const value = Number(distance);
	if (Number.isNaN(value)) {
		return null;
	}
	if (unitLabel === "kilometers") {
		return value * KILOMETERS_TO_METERS;
	}
	if (unitLabel === "miles") {
		return value * MILES_TO_METERS;
	}
	return null;
}

/** "35 minutes" / "1 hour 12 minutes" -> seconds. Null when neither an hour nor a minute component is found. */
export function parseDurationSeconds(
	duration: string | null | undefined,
): number | null {
	if (!duration) {
		return null;
	}
	const hoursMatch = duration.match(DURATION_HOURS_RE);
	const minutesMatch = duration.match(DURATION_MINUTES_RE);
	if (!(hoursMatch || minutesMatch)) {
		return null;
	}
	const hours = hoursMatch?.[1] ? Number(hoursMatch[1]) : 0;
	const minutes = minutesMatch?.[1] ? Number(minutesMatch[1]) : 0;
	return hours * SECONDS_PER_HOUR + minutes * SECONDS_PER_MINUTE;
}

/**
 * A one-line name for a trip, built only from what the trip carries:
 * "pickup to dropoff" when both places are known, "Trip to dropoff" or
 * "Trip from pickup" when only one is, else the product type. Null when the
 * trip carries none of them — a title is never invented.
 */
export function tripTitle(
	pickup: string | null | undefined,
	dropoff: string | null | undefined,
	productType: string | null | undefined,
): string | null {
	const from = pickup?.trim();
	const to = dropoff?.trim();
	if (from && to) {
		return `${from} to ${to}`;
	}
	if (to) {
		return `Trip to ${to}`;
	}
	if (from) {
		return `Trip from ${from}`;
	}
	return productType?.trim() || null;
}

/**
 * `trips` record for one trip, hydrated from `GetTrip`'s `trip`/`receipt`
 * (D5 revised per capability-map.json's `lead_decision_live`: the Activities
 * list carries only a trip id, so every other field comes from GetTrip, not
 * the list row). Returns null when GetTrip produced no usable trip — the
 * caller records that trip as an unhydrated key rather than emitting a
 * mostly-null record.
 */
export function tripRecord(
	tripId: string,
	trip: UberTrip | undefined,
	receiptSummary: UberReceiptSummary | undefined,
): RecordData | null {
	if (!trip) {
		return null;
	}
	const waypoints = trip.waypoints ?? [];
	const pickupAddress = waypoints[0] ?? null;
	const dropoffAddress =
		waypoints.length > 1 ? waypoints[waypoints.length - 1] : null;
	const productType =
		receiptSummary?.vehicleType || trip.vehicleDisplayName || null;
	const title = tripTitle(pickupAddress, dropoffAddress, productType);
	return {
		id: tripId,
		...(title ? { title } : {}),
		status: trip.status ?? null,
		requested_at: parseIsoDateTime(trip.beginTripTime),
		completed_at: parseIsoDateTime(trip.dropoffTime),
		pickup_address: pickupAddress,
		dropoff_address: dropoffAddress,
		driver_name: trip.driver || null,
		fare_total: trip.fare ?? null,
		fare_total_cents: parseCurrencyCents(trip.fare),
		currency: parseCurrencyCode(trip.fare),
		distance_meters: parseDistanceMeters(
			receiptSummary?.distance,
			receiptSummary?.distanceLabel,
		),
		duration_seconds: parseDurationSeconds(receiptSummary?.duration),
		distance_display:
			typeof receiptSummary?.distance === "string" &&
			typeof receiptSummary.distanceLabel === "string" &&
			["kilometers", "miles"].includes(receiptSummary.distanceLabel)
				? `${receiptSummary.distance} ${receiptSummary.distanceLabel}`
				: null,
		duration_display:
			typeof receiptSummary?.duration === "string"
				? receiptSummary.duration
				: null,
		product_type: productType,
		is_surge: trip.isSurgeTrip ?? null,
	};
}

/** The text a browser shows for a piece of HTML text: "1&nbsp;234" -> "1 234". */
function shownText(html: string | undefined): string | undefined {
	return parseHTML(`<p>${html ?? ""}</p>`)
		.document.querySelector("p")
		?.textContent?.trim();
}

/** Extract `{label, amountCents}` fare-breakdown lines from a GetReceipt `receiptData` HTML blob via structural `data-testid` attributes (never text-regex over rendered content — see authoring guide §2). */
export function parseFareBreakdown(
	receiptDataHtml: string | null | undefined,
): UberFareBreakdownLine[] {
	if (!receiptDataHtml) {
		return [];
	}
	const lines: UberFareBreakdownLine[] = [];
	for (const m of receiptDataHtml.matchAll(FARE_LINE_ITEM_RE)) {
		const slug = m[1];
		const label = shownText(m[2]);
		const amountRaw = shownText(m[3]);
		if (slug && label && amountRaw) {
			lines.push({ amountRaw, label, slug });
		}
	}
	return lines;
}

/**
 * The total of a receipt that shows none: the sum of its lines, which is the
 * fare Uber shows for the trip. Null when the lines name more than one currency
 * or none, or when one has no amount. Lines that all show a bare "$" are in one
 * currency, although it is not known which.
 */
function sumOfLines(
	lines: readonly UberFareBreakdownLine[],
): { cents: number; currency: string | null } | null {
	const unitOf = (raw: string | undefined): string | null =>
		parseCurrencyCode(raw) ?? (raw && BARE_DOLLAR_RE.test(raw) ? "$" : null);
	const unit = unitOf(lines[0]?.amountRaw);
	let total = 0;
	for (const { amountRaw } of lines) {
		const cents = parseCurrencyCents(amountRaw);
		if (!unit || unitOf(amountRaw) !== unit || cents === null) {
			return null;
		}
		total += cents;
	}
	return unit ? { cents: total, currency: unit === "$" ? null : unit } : null;
}

/**
 * 1:1 `receipts` record per trip, built entirely from the fare-breakdown
 * lines parsed out of `GetReceipt`'s HTML blob (fare_breakdown, currency,
 * and the receipt's headline total) — see capability-map.json's
 * `uber.receipts` field_map. Returns null when `GetReceipt` produced no
 * fare-breakdown evidence at all (neither a total line nor any itemized
 * line), or no total line and no sum either: an honest "not hydrated" signal,
 * not an empty total in place of a good one stored earlier.
 */
export function receiptRecord(
	tripId: string,
	fareBreakdown: UberFareBreakdownLine[],
): RecordData | null {
	if (fareBreakdown.length === 0) {
		return null;
	}
	const totalLine = fareBreakdown.find((l) => l.slug === "fare_total");
	const breakdownLines = fareBreakdown.filter((l) => l.slug !== "fare_total");
	const lines = breakdownLines.map((l) => ({
		label: l.label,
		amount_cents: parseCurrencyCents(l.amountRaw),
		currency: parseCurrencyCode(l.amountRaw),
	}));
	const fareRaw = totalLine?.amountRaw ?? null;
	const total = totalLine
		? {
				cents: parseCurrencyCents(fareRaw),
				currency: parseCurrencyCode(fareRaw),
			}
		: sumOfLines(breakdownLines);
	if (!total) {
		return null;
	}
	// Named from the receipt's own total, so the name is the same on every run.
	const title = fareRaw ? `Receipt for ${fareRaw}` : null;
	return {
		// The runtime's emit gate requires a literal `id` field regardless of
		// the manifest's declared `primary_key` (see connector-runtime.ts's
		// makeEmitRecord: `data.id == null` silently no-ops the emit) — a
		// production bug caught on this connector's first live run (2026-09-22,
		// see the connector cutover report's "Live evidence" section): every
		// receipts RECORD was silently dropped because this field was missing.
		id: tripId,
		trip_id: tripId,
		...(title ? { title } : {}),
		currency: total.currency,
		fare_total: fareRaw,
		fare_total_cents: total.cents,
		fare_breakdown: lines,
	};
}

// Kept for parsers.test.ts's direct exercising of the GetTrip response shape.
export type { UberGetTripResponse };
