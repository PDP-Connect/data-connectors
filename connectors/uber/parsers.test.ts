// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	activityTripId,
	parseCurrencyCents,
	parseCurrencyCode,
	parseDistanceMeters,
	parseDurationSeconds,
	parseFareBreakdown,
	parseIsoDateTime,
	receiptRecord,
	tripRecord,
	tripTitle,
} from "./parsers.ts";
import type { UberActivity, UberReceiptSummary, UberTrip } from "./types.ts";

test("parseCurrencyCents: parses a plain dollar string", () => {
	assert.equal(parseCurrencyCents("$18.42"), 1842);
});

test("parseCurrencyCents: parses a non-USD currency-symbol string", () => {
	assert.equal(parseCurrencyCents("CHF21.31"), 2131);
	assert.equal(parseCurrencyCents("€40.95"), 4095);
});

test("parseCurrencyCents: parses a comma-thousands string", () => {
	assert.equal(parseCurrencyCents("$1,234.56"), 123_456);
});

test("parseCurrencyCents: parses a negative (promotion/refund) string", () => {
	assert.equal(parseCurrencyCents("-$4.50"), -450);
	assert.equal(parseCurrencyCents("-€6.44"), -644);
});

test("parseCurrencyCents: returns null for empty/unparseable input", () => {
	assert.equal(parseCurrencyCents(""), null);
	assert.equal(parseCurrencyCents(null), null);
	assert.equal(parseCurrencyCents("Unable to display"), null);
});

test("tripRecord preserves the sign of a padded refund fare", () => {
	const fare = "  -$4.50  ";
	const record = tripRecord("fixture-trip", { fare }, undefined);
	assert.ok(record);
	assert.equal(record.fare_total, fare);
	assert.equal(record.fare_total_cents, -450);
	assert.equal(parseCurrencyCents(" ($4.50) "), -450);
});

test("parseCurrencyCode: resolves a known currency symbol", () => {
	assert.equal(parseCurrencyCode("€40.95"), "EUR");
	assert.equal(parseCurrencyCode("CHF21.31"), "CHF");
});

// Shown text -> [minor units, currency].
for (const [shown, cents, currency] of [
	// Many countries show a bare "$", so it names no currency.
	["$18.42", 1842, null],
	["$1,234.50", 123_450, null],
	["$12", 1200, null],
	["-$5", -500, null],
	["-500", -50_000, null],
	["(500)", -50_000, null],
	["$18.42 (USD)", 1842, "USD"],
	["$1.234,50", 123_450, null],
	["18.42 $", 1842, null],
	["$3.500", null, null],
	["US$18.42", 1842, "USD"],
	["CA$18.42", 1842, "CAD"],
	["18.42 CAD", 1842, "CAD"],
	["40,95 €", 4095, "EUR"],
	["R$ 21,50", 2150, "BRL"],
	["1.234,50 €", 123_450, "EUR"],
	["1\u202f234,50 €", 123_450, "EUR"],
	["CHF1’234.50", 123_450, "CHF"],
	["¥1,500", 1500, "JPY"],
	["₩12,000", 12_000, "KRW"],
	["CN¥12.50", 1250, "CNY"],
	["E£50.00", 5000, null],
	// Whole dinars, although the standard gives the Iraqi dinar three decimals.
	["IQD 5,000", 5_000_000, "IQD"],
	["HUF 3.450", 345_000, "HUF"],
	["PKR 550.50", 55_050, "PKR"],
	["COP 12500.50", 1_250_050, "COP"],
	["KWD 1.250", 1250, "KWD"],
	["CLF 1.2345", 12_345, "CLF"],
	["JOD 3.50", 3500, "JOD"],
	["₹250", 25_000, "INR"],
	["NT$150", 15_000, "TWD"],
	["₪250", 25_000, "ILS"],
	["₪250.50", 25_050, "ILS"],
	["₽1,000", 100_000, "RUB"],
	["₺250", 25_000, "TRY"],
	["฿250", 25_000, "THB"],
	["₫12,000", 12_000, "VND"],
	["₦1,500", 150_000, "NGN"],
	["₱250", 25_000, "PHP"],
	["₴250", 25_000, "UAH"],
	["25 zł", 2500, "PLN"],
	["250 Kč", 25_000, "CZK"],
	["3 450 Ft", 345_000, "HUF"],
	["R250", 25_000, "ZAR"],
	["R 250.50", 25_050, "ZAR"],
	["R$25", 2500, "BRL"],
	// Rupees of several countries: the amount is sure, the country is not.
	["Rs 550", 55_000, null],
	["Rs. 250", 25_000, null],
	["₨550", 55_000, null],
	// Crowns are written alike in Sweden and, without decimals, in Iceland.
	["kr 250", null, null],
	["€1,234", 123_400, "EUR"],
	["-€6.44", -644, "EUR"],
	["€-6.44", -644, "EUR"],
	["−6,44 €", -644, "EUR"],
	["(€6.44)", -644, "EUR"],
	["6,44- €", -644, "EUR"],
	["6,44 €-", -644, "EUR"],
	["–6,44 €", -644, "EUR"],
	["6.44- CHF", -644, "CHF"],
	["$–6.44", -644, null],
	["€1.23.4", null, "EUR"],
] as const) {
	test(`the shown amount ${JSON.stringify(shown)} is ${String(cents)} ${String(currency)}`, () => {
		assert.equal(parseCurrencyCents(shown), cents);
		assert.equal(parseCurrencyCode(shown), currency);
	});
}

test("parseCurrencyCode: returns null for an unrecognized or missing symbol", () => {
	assert.equal(parseCurrencyCode("18.42"), null);
	assert.equal(parseCurrencyCode(null), null);
	assert.equal(parseCurrencyCode(""), null);
});

test("parseIsoDateTime: normalizes an ISO-8601 string", () => {
	assert.equal(
		parseIsoDateTime("2026-05-01T18:00:00Z"),
		"2026-05-01T18:00:00.000Z",
	);
});

test("parseIsoDateTime: normalizes GetTrip's Date.toString() format", () => {
	assert.equal(
		parseIsoDateTime(
			"Thu Jan 15 2026 10:00:00 GMT+0000 (Coordinated Universal Time)",
		),
		"2026-01-15T10:00:00.000Z",
	);
});

test("parseIsoDateTime: returns null for unparseable input", () => {
	assert.equal(parseIsoDateTime("not a date"), null);
	assert.equal(parseIsoDateTime(null), null);
});
test("parseIsoDateTime: returns null for a missing or empty timestamp", () => {
	assert.equal(parseIsoDateTime(undefined), null);
	assert.equal(parseIsoDateTime(""), null);
});

test("parseIsoDateTime: rejects an out-of-range clock with an explicit offset", () => {
	assert.equal(parseIsoDateTime("2026-04-15T12:60:00+01:30"), null);
	assert.equal(
		parseIsoDateTime("2026-04-15T12:59:00+01:30"),
		"2026-04-15T11:29:00.000Z",
	);
});

test("parseDistanceMeters: converts kilometers to meters", () => {
	assert.equal(parseDistanceMeters("29.49", "kilometers"), 29_490);
});

test("parseDistanceMeters: a blank display distance is missing, not zero", () => {
	assert.equal(parseDistanceMeters("   ", "miles"), null);
	assert.equal(parseDistanceMeters("0", "miles"), 0);
});

test("parseDistanceMeters: converts miles to meters", () => {
	assert.equal(parseDistanceMeters("10", "miles"), 16_093.44);
});

test("parseDistanceMeters: returns null for an unrecognized unit", () => {
	assert.equal(parseDistanceMeters("10", "furlongs"), null);
	assert.equal(parseDistanceMeters("10", null), null);
});

test("parseDistanceMeters: returns null for unparseable input", () => {
	assert.equal(parseDistanceMeters(null, "kilometers"), null);
	assert.equal(parseDistanceMeters("not a number", "kilometers"), null);
});

test("parseDurationSeconds: parses a minutes-only display string", () => {
	assert.equal(parseDurationSeconds("35 minutes"), 2100);
});

test("parseDurationSeconds: parses an hours-and-minutes display string", () => {
	assert.equal(parseDurationSeconds("1 hour 12 minutes"), 4320);
});

test("parseDurationSeconds preserves an hours-only duration", () => {
	assert.equal(parseDurationSeconds("2 hours"), 7200);
});

test("receiptRecord preserves a fare label when its amount is unavailable", () => {
	const record = receiptRecord("invented-trip", [
		{ slug: "fare_total", label: "Total", amountRaw: "$11.00" },
		{ slug: "example_fee", label: "Example fee", amountRaw: "Unavailable" },
	]);
	assert.equal(record?.fare_total_cents, 1100);
	assert.deepEqual(record?.fare_breakdown, [
		{ label: "Example fee", amount_cents: null, currency: null },
	]);
});

test("parseDurationSeconds recognises receipt abbreviations", () => {
	assert.equal(parseDurationSeconds("1 hr 5 min"), 3900);
	assert.equal(parseDurationSeconds("2 hrs"), 7200);
	assert.equal(parseDurationSeconds("45 mins"), 2700);
});

test("parseIsoDateTime rejects impossible clock and offset components", () => {
	for (const value of [
		"24:00:00+01:30",
		"25:00:00+01:30",
		"12:59:60+01:30",
		"12:59:00+24:00",
		"12:59:00+99:99",
		"12:59:00+01:60",
		"12:59:00-24:00",
	]) {
		assert.equal(parseIsoDateTime(`2026-04-15T${value}`), null, value);
	}
	assert.equal(
		parseIsoDateTime("2026-04-15T23:59:59+01:30"),
		"2026-04-15T22:29:59.000Z",
	);
	assert.equal(
		parseIsoDateTime("2026-04-15T00:30:00+01:30"),
		"2026-04-14T23:00:00.000Z",
	);
});

test("parseDurationSeconds: returns null for empty/unparseable input", () => {
	assert.equal(parseDurationSeconds(null), null);
	assert.equal(parseDurationSeconds(""), null);
	assert.equal(parseDurationSeconds("unavailable"), null);
});

test("parseDistanceMeters: zero remains a measured distance in either supported unit", () => {
	assert.equal(parseDistanceMeters("0", "kilometers"), 0);
	assert.equal(parseDistanceMeters("0", "miles"), 0);
	assert.equal(parseDistanceMeters("", "miles"), null);
});

test("parseDurationSeconds: hour-only and explicit zero are valid durations", () => {
	assert.equal(parseDurationSeconds("2 hours"), 7200);
	assert.equal(parseDurationSeconds("0 minutes"), 0);
});

test("activityTripId: prefers the uuid field", () => {
	const activity: UberActivity = { uuid: "abc-123" };
	assert.equal(activityTripId(activity), "abc-123");
});

test("activityTripId: falls back to the Details button URL", () => {
	const activity: UberActivity = {
		buttons: [{ url: "https://riders.uber.com/trips/def-456" }],
	};
	assert.equal(activityTripId(activity), "def-456");
});

test("activityTripId: returns null with no usable identity", () => {
	assert.equal(activityTripId({}), null);
});

test("tripRecord: builds a full trips record from GetTrip's trip + receipt", () => {
	const trip: UberTrip = {
		beginTripTime:
			"Thu Jan 15 2026 10:00:00 GMT+0000 (Coordinated Universal Time)",
		dropoffTime:
			"Thu Jan 15 2026 10:35:24 GMT+0000 (Coordinated Universal Time)",
		driver: "Example Driver",
		fare: "€41.36",
		isSurgeTrip: false,
		status: "COMPLETED",
		vehicleDisplayName: "",
		waypoints: [
			"Example Straße 1, 10115 Example City",
			"Example Airport Terminal 1, 12345 Example City",
		],
	};
	const receipt: UberReceiptSummary = {
		distance: "29.49",
		distanceLabel: "kilometers",
		duration: "35 minutes",
		vehicleType: "UberX",
	};
	const record = tripRecord("trip-1", trip, receipt);
	assert.ok(record);
	assert.equal(record.id, "trip-1");
	assert.equal(record.status, "COMPLETED");
	assert.equal(record.requested_at, "2026-01-15T10:00:00.000Z");
	assert.equal(record.completed_at, "2026-01-15T10:35:24.000Z");
	assert.equal(record.pickup_address, "Example Straße 1, 10115 Example City");
	assert.equal(
		record.dropoff_address,
		"Example Airport Terminal 1, 12345 Example City",
	);
	assert.equal(record.driver_name, "Example Driver");
	assert.equal(record.fare_total, "€41.36");
	assert.equal(record.fare_total_cents, 4136);
	assert.equal(record.distance_meters, 29_490);
	assert.equal(record.duration_seconds, 2100);
	assert.equal(record.distance_display, "29.49 kilometers");
	assert.equal(record.duration_display, "35 minutes");
	assert.equal(record.product_type, "UberX");
	assert.equal(record.is_surge, false);
	// Detail-only fields that belong to receipts must never appear here (D3).
	assert.ok(!("fare_breakdown" in record));
	assert.equal(record.currency, "EUR");
	assert.equal(
		record.title,
		"Example Straße 1, 10115 Example City to Example Airport Terminal 1, 12345 Example City",
	);
});

test("tripTitle: names the trip from the places it carries, never inventing one", () => {
	assert.equal(tripTitle("A St", "B Ave", "UberX"), "A St to B Ave");
	assert.equal(tripTitle(null, "B Ave", "UberX"), "Trip to B Ave");
	assert.equal(tripTitle("A St", null, "UberX"), "Trip from A St");
	assert.equal(tripTitle(null, null, "UberX"), "UberX");
	assert.equal(tripTitle("  ", "", null), null);
	assert.equal(tripTitle(undefined, undefined, undefined), null);
});

test("tripRecord: carries no title when the trip has no places and no vehicle type", () => {
	const record = tripRecord("trip-t", { fare: "$5.00" }, undefined);
	assert.ok(record);
	assert.ok(!("title" in record));
});

test("receiptRecord: is named from its own total, the same on every run", () => {
	const lines = [
		{ amountRaw: "$47.43", label: "Fare total", slug: "fare_total" },
	];
	const first = receiptRecord("t1", lines);
	const again = receiptRecord("t1", lines);
	assert.ok(first && again);
	assert.equal(first.title, "Receipt for $47.43");
	assert.deepEqual(first, again);
	// A receipt carries no date of its own, and none is carried in from a trip.
	assert.ok(!("requested_at" in first));
	const noTotal = receiptRecord("t1", [
		{ amountRaw: "$1.00", label: "Tip", slug: "tip" },
	]);
	assert.ok(noTotal);
	assert.ok(!("title" in noTotal));
});

test("tripRecord: falls back to vehicleDisplayName when receipt carries no vehicleType", () => {
	const record = tripRecord(
		"trip-2",
		{ vehicleDisplayName: "UberX" },
		undefined,
	);
	assert.ok(record);
	assert.equal(record.product_type, "UberX");
});

test("tripRecord: intermediate waypoints do not replace the first and last labels", () => {
	const got = tripRecord(
		"synthetic-waypoints",
		{
			waypoints: ["Start", "Intermediate A", "Intermediate B", "Finish"],
		},
		undefined,
	);
	assert.equal(got?.pickup_address, "Start");
	assert.equal(got?.dropoff_address, "Finish");
});

test("tripRecord: prefers a supplied receipt product over a different trip display name", () => {
	const got = tripRecord(
		"synthetic-product",
		{
			vehicleDisplayName: "Legacy Label",
		},
		{ vehicleType: "Current Label" },
	);
	assert.equal(got?.product_type, "Current Label");
});

test("tripRecord: nulls every field cleanly with no trip evidence beyond an id", () => {
	const record = tripRecord("trip-3", {}, undefined);
	assert.ok(record);
	assert.equal(record.status, null);
	assert.equal(record.requested_at, null);
	assert.equal(record.completed_at, null);
	assert.equal(record.pickup_address, null);
	assert.equal(record.dropoff_address, null);
	assert.equal(record.driver_name, null);
	assert.equal(record.fare_total, null);
	assert.equal(record.fare_total_cents, null);
	assert.equal(record.distance_meters, null);
	assert.equal(record.duration_seconds, null);
	assert.equal(record.distance_display, null);
	assert.equal(record.duration_display, null);
	assert.equal(record.product_type, null);
	assert.equal(record.is_surge, null);
});

test("tripRecord: keeps the source's distance unit and duration text as display fields", () => {
	const record = tripRecord(
		"trip-5",
		{},
		{ distance: "12.3", distanceLabel: "miles", duration: "1 hr 5 min" },
	);
	assert.ok(record);
	assert.equal(record.distance_display, "12.3 miles");
	assert.equal(record.duration_display, "1 hr 5 min");
	assert.equal(record.duration_seconds, 3900);
});

test("tripRecord: leaves distance_display null for an unrecognised unit", () => {
	const record = tripRecord(
		"trip-6",
		{},
		{ distance: "12.3", distanceLabel: "furlongs" },
	);
	assert.ok(record);
	assert.equal(record.distance_display, null);
});

test("tripRecord: returns null when GetTrip produced no trip at all", () => {
	assert.equal(tripRecord("trip-4", undefined, undefined), null);
});

test("tripRecord preserves the sign of a fare padded with whitespace", () => {
	const fare = " -$4.50 ";
	const record = tripRecord("synthetic-trip", { fare }, undefined);
	assert.ok(record);
	assert.equal(record.fare_total, fare);
	assert.equal(record.fare_total_cents, -450);
});

test("parseFareBreakdown: extracts label/amount pairs by data-testid, ignoring unrelated HTML", () => {
	const html = `<div class="fare-breakdown-wrapper"><div class="fare-breakdown-item"><span data-testid="fare_line_item_label_trip_fare" class="fare-breakdown-name">Trip fare</span><span data-testid="fare_line_item_amount_trip_fare" class="fare-breakdown-amount">€40.95</span></div><div class="fare-breakdown-item"><span data-testid="fare_line_item_label_promotion" class="fare-breakdown-name">Promotion</span><span data-testid="fare_line_item_amount_promotion" class="fare-breakdown-amount">-€6.44</span></div></div><div class="unrelated"><span>Not a fare line</span></div>`;
	const lines = parseFareBreakdown(html);
	assert.deepEqual(lines, [
		{ amountRaw: "€40.95", label: "Trip fare", slug: "trip_fare" },
		{ amountRaw: "-€6.44", label: "Promotion", slug: "promotion" },
	]);
});

test("parseFareBreakdown: returns an empty array for missing/empty input", () => {
	assert.deepEqual(parseFareBreakdown(null), []);
	assert.deepEqual(parseFareBreakdown(""), []);
	assert.deepEqual(parseFareBreakdown("<html>no fare lines here</html>"), []);
});

test("activityTripId: skips unavailable buttons before a usable trip link", () => {
	assert.equal(
		activityTripId({
			buttons: [{}, { url: "/help" }, { url: "/trips/def-456" }],
		}),
		"def-456",
	);
});

test("parseFareBreakdown: does not combine labels and amounts with different item keys", () => {
	const html =
		'<span data-testid="fare_line_item_label_example">Example</span>' +
		'<span data-testid="fare_line_item_amount_other">$2</span>';
	assert.deepEqual(parseFareBreakdown(html), []);
});

test("parseFareBreakdown: reads the text a browser shows, not its HTML codes", () => {
	const html = ["1&nbsp;234,50 €", "CHF1&#39;234.50", "&euro;40.95"]
		.map(
			(amount, index) =>
				`<span data-testid="fare_line_item_label_line_${index}">Taxes &amp; fees</span>` +
				`<span data-testid="fare_line_item_amount_line_${index}">${amount}</span>`,
		)
		.join("");
	assert.deepEqual(
		parseFareBreakdown(html).map(({ amountRaw, label }) => [
			label,
			parseCurrencyCents(amountRaw),
			parseCurrencyCode(amountRaw),
		]),
		[
			["Taxes & fees", 123_450, "EUR"],
			["Taxes & fees", 123_450, "CHF"],
			["Taxes & fees", 4095, "EUR"],
		],
	);
});

test("receiptRecord: builds a full detail record from fare_breakdown lines", () => {
	const fareBreakdown = [
		{ amountRaw: "€40.95", label: "Trip fare", slug: "trip_fare" },
		{ amountRaw: "€2.00", label: "Booking Fee", slug: "booking_fee" },
		{ amountRaw: "€4.30", label: "Tip", slug: "tip" },
		{ amountRaw: "-€6.44", label: "Promotion", slug: "promotion" },
		{
			amountRaw: "$0.64",
			label: "Currency conversion fee",
			slug: "currency_conversion_fee",
		},
		{ amountRaw: "$47.43", label: "Fare total", slug: "fare_total" },
	];
	const record = receiptRecord("trip-1", fareBreakdown);
	assert.ok(record);
	// Regression: connector-runtime.ts's emitRecord silently no-ops when
	// `data.id` is missing, regardless of the manifest's declared
	// primary_key — a real bug caught on this connector's first live run
	// (2026-09-22) where every receipts RECORD was silently dropped.
	assert.equal(record.id, "trip-1");
	assert.equal(record.trip_id, "trip-1");
	// fare_total's own line — the settled/converted total — is the source of truth.
	assert.equal(record.fare_total, "$47.43");
	assert.equal(record.fare_total_cents, 4743);
	assert.equal(record.currency, null);
	// fare_total's own line is excluded from the itemized breakdown (it IS the total).
	assert.deepEqual(record.fare_breakdown, [
		{ label: "Trip fare", amount_cents: 4095, currency: "EUR" },
		{ label: "Booking Fee", amount_cents: 200, currency: "EUR" },
		{ label: "Tip", amount_cents: 430, currency: "EUR" },
		{ label: "Promotion", amount_cents: -644, currency: "EUR" },
		{ label: "Currency conversion fee", amount_cents: 64, currency: null },
	]);
});

const fareLines = (...amounts: string[]) =>
	amounts.map((amountRaw, i) => ({
		amountRaw,
		label: `Line ${i}`,
		slug: `line_${i}`,
	}));

test("a receipt without a total line has the sum of its lines", () => {
	const record = receiptRecord("trip-2", fareLines("CHF21.31", "CHF2.00"));
	assert.ok(record);
	assert.equal(record.fare_total, null);
	assert.equal(record.fare_total_cents, 2331);
	assert.equal(record.currency, "CHF");
});

test("a receipt with only bare dollars and no total line keeps its sum", () => {
	const record = receiptRecord("trip-2", fareLines("$21.31", "$2.00"));
	assert.ok(record);
	assert.equal(record.fare_total_cents, 2331);
	assert.equal(record.currency, null);
});

for (const [why, amounts] of [
	["two currencies", ["€40.95", "$0.64"]],
	["a named and an unnamed dollar", ["CA$40.95", "$0.64"]],
	["no known currency", ["E£40.95", "E£2.00"]],
	["a line without an amount", ["€40.95", "€"]],
] as const) {
	test(`a receipt without a total line and with ${why} is unread`, () => {
		assert.equal(receiptRecord("trip-2", fareLines(...amounts)), null);
	});
}

test("tripRecord: the fare has its currency", () => {
	for (const [fare, currency] of [
		["CHF 23.31", "CHF"],
		["€41.36", "EUR"],
		["$47.43", null],
		["E£50.00", null],
	] as const) {
		assert.equal(tripRecord("trip-1", { fare }, undefined)?.currency, currency);
	}
});

test("receiptRecord: returns null with no fare-breakdown evidence at all", () => {
	assert.equal(receiptRecord("trip-3", []), null);
});

test("tripRecord: a single waypoint is the pickup only, not also the drop-off", () => {
	const record = tripRecord(
		"trip-wp",
		{ waypoints: ["12 Main St"] },
		undefined,
	);
	assert.ok(record);
	assert.equal(record.pickup_address, "12 Main St");
	assert.equal(record.dropoff_address, null);
	const two = tripRecord(
		"trip-wp2",
		{ waypoints: ["12 Main St", "99 Oak Ave"] },
		undefined,
	);
	assert.ok(two);
	assert.equal(two.dropoff_address, "99 Oak Ave");
});
test("parseDistanceMeters: preserves an explicit zero in a supported unit", () => {
	assert.equal(parseDistanceMeters("0", "kilometers"), 0);
	assert.equal(parseDistanceMeters("0", "miles"), 0);
});

test("parseDurationSeconds: preserves zero minutes and accepts an hours-only display", () => {
	assert.equal(parseDurationSeconds("0 minutes"), 0);
	assert.equal(parseDurationSeconds("2 hours"), 7200);
});

test("tripRecord uses the trip vehicle label if the receipt label is empty", () => {
	const record = tripRecord(
		"invented-ride",
		{ vehicleDisplayName: "Standard" },
		{ vehicleType: "" },
	);
	assert.ok(record);
	assert.equal(record.product_type, "Standard");
	assert.equal(record.title, "Standard");
});

test("tripRecord keeps the source address but trims the title's dropoff label", () => {
	const record = tripRecord(
		"invented-ride",
		{ waypoints: ["Start", "  Finish  "] },
		undefined,
	);
	assert.ok(record);
	assert.equal(record.dropoff_address, "  Finish  ");
	assert.equal(record.title, "Start to Finish");
});

test("tripRecord counts hours in an uppercase receipt duration", () => {
	const record = tripRecord("invented-ride", {}, { duration: "1 HR 5 MIN" });
	assert.ok(record);
	assert.equal(record.duration_display, "1 HR 5 MIN");
	assert.equal(record.duration_seconds, 3900);
});
