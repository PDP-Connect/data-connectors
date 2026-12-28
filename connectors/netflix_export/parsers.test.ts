// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Parser tests for the Netflix export connector. Tests CSV parsing with
 * proper RFC 4180 quote/encoding handling, duplicate row detection,
 * malformed row resilience, and archive path resolution.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildViewingActivityRecord,
	detectViewingActivitySchema,
	directHistoryOccurrences,
	hashId,
	inferDirectHistoryDateOrder,
	inferDirectHistoryDateOrderFromRows,
	parseCSVContentForValidation,
	parseCSVFile,
	parseCSVLine,
	parseDirectHistoryDate,
	parseFullExportDurationSeconds,
	parseFullExportStartTime,
} from "./parsers.ts";

test("parseCSVFile preserves UTF-8 text split across file reads", async () => {
	const dir = await mkdtemp(join(tmpdir(), "netflix-parser-"));
	try {
		const file = join(dir, "synthetic.csv");
		const header = "Title,Date\n";
		const prefix = "x".repeat(64 * 1024 - Buffer.byteLength(header) - 1);
		const title = prefix + "\u00e9\u{1f3ac}";
		await writeFile(file, `${header}${title},2026-04-03\n`);
		const parsed = await parseCSVFile(file);
		assert.equal(parsed.error, undefined);
		assert.equal(parsed.malformedCount, 0);
		assert.equal(parsed.rows.length, 1);
		assert.equal(parsed.rows[0]?.title?.length, title.length);
		assert.equal(parsed.rows[0]?.title?.slice(-3), title.slice(-3));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("parseCSVFile labels a failed read as unreadable, not too large", async () => {
	const dir = await mkdtemp(join(tmpdir(), "netflix-unreadable-"));
	try {
		const parsed = await parseCSVFile(dir);
		assert.match(parsed.error ?? "", /could not be read/);
		assert.equal(parsed.rows.length, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("parseCSVLine handles basic comma-separated fields", () => {
	const headers = [
		"title",
		"watched at",
		"device type",
		"watch duration",
		"profile name",
	];
	const line = "Show A,2024-01-15,TV,85%,Main Profile";
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Show A");
	assert.equal(result["watched at"], "2024-01-15");
	assert.equal(result["device type"], "TV");
	assert.equal(result["watch duration"], "85%");
	assert.equal(result["profile name"], "Main Profile");
});

test("parseCSVLine handles quoted fields with embedded commas", () => {
	const headers = ["title", "watched at", "device type"];
	const line = '"Show, Season 1",2024-01-15,TV';
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Show, Season 1");
	assert.equal(result["watched at"], "2024-01-15");
	assert.equal(result["device type"], "TV");
});

test("parseCSVLine handles escaped quotes (doubled quotes)", () => {
	const headers = ["title", "watched at"];
	const line = '"Movie with ""Quotes"" Inside",2024-01-15';
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, 'Movie with "Quotes" Inside');
	assert.equal(result["watched at"], "2024-01-15");
});

test("parseCSVLine handles empty quoted fields", () => {
	const headers = ["title", "watched at", "device type"];
	const line = '"",2024-01-15,TV';
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, undefined); // empty string becomes undefined
	assert.equal(result["watched at"], "2024-01-15");
});

test("parseCSVLine handles fields with no values", () => {
	const headers = ["title", "watched at", "device type", "duration"];
	const line = "Show,2024-01-15,,85%";
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Show");
	assert.equal(result["watched at"], "2024-01-15");
	assert.equal(result["device type"], undefined);
	assert.equal(result.duration, "85%");
});

test("parseCSVLine handles quoted field with newline (should preserve)", () => {
	const headers = ["title", "watched at"];
	const line = '"Multi\nLine Title",2024-01-15';
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Multi\nLine Title");
	assert.equal(result["watched at"], "2024-01-15");
});

test("parseCSVLine handles special characters and UTF-8", () => {
	const headers = ["title", "profile name"];
	const line = '"Café: naïve™",Français';
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Café: naïve™");
	assert.equal(result["profile name"], "Français");
});

test("parseCSVLine trims whitespace outside quotes", () => {
	const headers = ["title", "watched at"];
	const line = '  "Show A"  ,  2024-01-15  ';
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Show A");
	assert.equal(result["watched at"], "2024-01-15");
});

test("parseCSVLine handles many fields", () => {
	const headers = ["a", "b", "c", "d", "e", "f"];
	const line = '"val1","val2","val3","val4","val5","val6"';
	const result = parseCSVLine(line, headers);

	assert.equal(result.a, "val1");
	assert.equal(result.b, "val2");
	assert.equal(result.c, "val3");
	assert.equal(result.d, "val4");
	assert.equal(result.e, "val5");
	assert.equal(result.f, "val6");
});

test("parseCSVLine handles unquoted field at end", () => {
	const headers = ["title", "device"];
	const line = "Show,TV";
	const result = parseCSVLine(line, headers);

	assert.equal(result.title, "Show");
	assert.equal(result.device, "TV");
});

// ─── detectViewingActivitySchema ─────────────────────────────────────────

test("detectViewingActivitySchema recognizes the direct_history header set (Title,Date)", () => {
	assert.equal(
		detectViewingActivitySchema(["title", "date"]),
		"direct_history",
	);
	assert.equal(
		detectViewingActivitySchema(["Title", "Date"]),
		"direct_history",
	);
});

test("detectViewingActivitySchema recognizes the full_export header set", () => {
	const headers = [
		"Profile Name",
		"Start Time (UTC)",
		"Duration (H:MM:SS)",
		"Attributes",
		"Title",
		"Supplemental Video Type",
		"Device Type",
		"Bookmark",
		"Latest Bookmark",
		"Country",
	];
	assert.equal(detectViewingActivitySchema(headers), "full_export");
});

test("detectViewingActivitySchema rejects an unrecognized or mixed header row", () => {
	assert.equal(
		detectViewingActivitySchema(["title", "watched at", "device type"]),
		null,
	);
	assert.equal(detectViewingActivitySchema(["title"]), null);
	assert.equal(detectViewingActivitySchema([]), null);
	// Partial full_export headers (missing most columns) must not match either schema.
	assert.equal(detectViewingActivitySchema(["title", "profile name"]), null);
});

// ─── parseDirectHistoryDate ───────────────────────────────────────────────

test("parseDirectHistoryDate handles ISO YYYY-MM-DD", () => {
	const result = parseDirectHistoryDate("2024-01-15");
	assert.equal(result, "2024-01-15T00:00:00.000Z");
});

test("parseDirectHistoryDate handles unambiguous DD/MM/YYYY (day > 12)", () => {
	// 25/03/2024 can only be DD/MM/YYYY since 25 can't be a month.
	const result = parseDirectHistoryDate("25/03/2024");
	assert.equal(result, "2024-03-25T00:00:00.000Z");
});

test("parseDirectHistoryDate handles unambiguous MM/DD/YYYY (day > 12)", () => {
	// 03/25/2024: second field (25) can't be a month, so it's MM/DD/YYYY.
	const result = parseDirectHistoryDate("03/25/2024");
	assert.equal(result, "2024-03-25T00:00:00.000Z");
});

test("parseDirectHistoryDate handles unambiguous DD.MM.YY with dot separator and 2-digit year", () => {
	// A real observed export shape: dot separator, 2-digit year. 25 > 12 disambiguates as DMY.
	const result = parseDirectHistoryDate("25.03.24");
	assert.equal(result, "2024-03-25T00:00:00.000Z");
});

test("parseDirectHistoryDate expands 2-digit years using the 69/00 pivot", () => {
	assert.equal(parseDirectHistoryDate("25.03.24"), "2024-03-25T00:00:00.000Z");
	assert.equal(parseDirectHistoryDate("25.03.69"), "1969-03-25T00:00:00.000Z");
	assert.equal(parseDirectHistoryDate("25.03.68"), "2068-03-25T00:00:00.000Z");
});

test("parseDirectHistoryDate refuses to guess an ambiguous DD/MM vs MM/DD date with no order supplied", () => {
	// 05/03/2024: both fields <= 12, genuinely ambiguous without locale context.
	assert.equal(parseDirectHistoryDate("05/03/2024"), null);
	assert.equal(parseDirectHistoryDate("05/03/2024", null), null);
});

test("parseDirectHistoryDate applies a dataset-inferred order to an ambiguous row", () => {
	// 05/03/2024 alone is ambiguous, but WITH an inferred order it resolves.
	assert.equal(
		parseDirectHistoryDate("05/03/2024", "DMY"),
		"2024-03-05T00:00:00.000Z",
	);
	assert.equal(
		parseDirectHistoryDate("05/03/2024", "MDY"),
		"2024-05-03T00:00:00.000Z",
	);
});

test("parseDirectHistoryDate self-evident rows ignore a supplied order that would contradict them", () => {
	// 25/03/2024 is unambiguous (25 can't be a month) regardless of what
	// dataset-level order is passed in — the row's own evidence wins.
	assert.equal(
		parseDirectHistoryDate("25/03/2024", "MDY"),
		"2024-03-25T00:00:00.000Z",
	);
});

test("parseDirectHistoryDate ISO dates parse regardless of supplied order", () => {
	assert.equal(
		parseDirectHistoryDate("2024-01-15", "MDY"),
		"2024-01-15T00:00:00.000Z",
	);
	assert.equal(
		parseDirectHistoryDate("2024-01-15", null),
		"2024-01-15T00:00:00.000Z",
	);
});

test("parseDirectHistoryDate rejects malformed or missing dates", () => {
	assert.equal(parseDirectHistoryDate("not-a-date"), null);
	assert.equal(parseDirectHistoryDate(""), null);
	assert.equal(parseDirectHistoryDate(undefined), null);
	assert.equal(parseDirectHistoryDate("2024-13-01"), null);
	assert.equal(parseDirectHistoryDate("2024-01-32"), null);
});

// ─── inferDirectHistoryDateOrder (dataset-level) ──────────────────────────

test("inferDirectHistoryDateOrder finds DMY from a single unambiguous row (day > 12)", () => {
	const order = inferDirectHistoryDateOrder([
		"05/03/2024",
		"25/03/2024",
		"01/01/2024",
	]);
	assert.equal(order, "DMY");
});

test("inferDirectHistoryDateOrder finds MDY from a single unambiguous row (month field > 12)", () => {
	const order = inferDirectHistoryDateOrder([
		"03/05/2024",
		"03/25/2024",
		"01/01/2024",
	]);
	assert.equal(order, "MDY");
});

test("inferDirectHistoryDateOrder resolves a mixed dataset using the row that disambiguates it", () => {
	// The file mostly has ambiguous dates, but ONE row (day 25) proves DMY for
	// the whole dataset — every other ambiguous row should be read with that order.
	const dates = ["05/03/2024", "07/02/2024", "25/03/2024", "01/01/2024"];
	assert.equal(inferDirectHistoryDateOrder(dates), "DMY");
});

test("inferDirectHistoryDateOrder rejects conflicting evidence in either row order", () => {
	for (const dates of [
		["25/03/2024", "03/25/2024"],
		["03/25/2024", "25/03/2024"],
	]) {
		assert.equal(inferDirectHistoryDateOrder(dates), null);
	}
});

test("inferDirectHistoryDateOrder retains consistent evidence across multiple rows", () => {
	assert.equal(
		inferDirectHistoryDateOrder(["25/03/2024", "26/03/2024", "05/03/2024"]),
		"DMY",
	);
});

test("inferDirectHistoryDateOrder ignores ISO rows when inferring order (they don't inform DMY/MDY)", () => {
	const order = inferDirectHistoryDateOrder([
		"2024-01-15",
		"2024-02-20",
		"25/03/2024",
	]);
	assert.equal(order, "DMY");
});

test("inferDirectHistoryDateOrder returns null when every date in the dataset is genuinely ambiguous", () => {
	const order = inferDirectHistoryDateOrder([
		"05/03/2024",
		"07/02/2024",
		"01/01/2024",
	]);
	assert.equal(order, null);
});

test("inferDirectHistoryDateOrder returns null for an all-ISO dataset (no ambiguity to resolve)", () => {
	const order = inferDirectHistoryDateOrder(["2024-01-15", "2024-02-20"]);
	assert.equal(order, null);
});

test("inferDirectHistoryDateOrderFromRows works over parsed CSV row objects", () => {
	const rows = [{ date: "05/03/2024" }, { date: "25/03/2024" }];
	assert.equal(inferDirectHistoryDateOrderFromRows(rows), "DMY");
});

// ─── parseFullExportStartTime ─────────────────────────────────────────────

test("parseFullExportStartTime handles YYYY-MM-DD HH:MM:SS as real UTC instant", () => {
	const result = parseFullExportStartTime("2024-01-15 14:30:00");
	assert.equal(result, "2024-01-15T14:30:00.000Z");
});

test("parseFullExportStartTime handles a date-only value as UTC midnight", () => {
	const result = parseFullExportStartTime("2024-01-15");
	assert.equal(result, "2024-01-15T00:00:00.000Z");
});

test("parseFullExportStartTime rejects malformed or missing timestamps", () => {
	assert.equal(parseFullExportStartTime("not-a-date"), null);
	assert.equal(parseFullExportStartTime(""), null);
	assert.equal(parseFullExportStartTime(undefined), null);
});

// ─── parseFullExportDurationSeconds ───────────────────────────────────────

test("parseFullExportDurationSeconds parses H:MM:SS into whole seconds", () => {
	assert.equal(parseFullExportDurationSeconds("0:42:10"), 2530);
	assert.equal(parseFullExportDurationSeconds("1:00:00"), 3600);
	assert.equal(parseFullExportDurationSeconds("0:00:05"), 5);
});

test("parseFullExportDurationSeconds rejects malformed or missing durations", () => {
	assert.equal(parseFullExportDurationSeconds("85%"), null);
	assert.equal(parseFullExportDurationSeconds("not-a-duration"), null);
	assert.equal(parseFullExportDurationSeconds(""), null);
	assert.equal(parseFullExportDurationSeconds(undefined), null);
});

test("same-day direct-history rewatches retain each occurrence and the original first ID", () => {
	const row = { title: "Invented Moon Garden", date: "2024-06-05" };
	const original = hashId("Invented Moon Garden|2024-06-05T00:00:00.000Z");
	for (const count of [2, 3]) {
		const rows = Array.from({ length: count }, () => ({ ...row }));
		const occurrences = directHistoryOccurrences(rows);
		const records = rows.map((item, index) =>
			buildViewingActivityRecord(
				item,
				"direct_history",
				null,
				occurrences[index],
			),
		);
		assert.ok(records.every((record) => record !== null));
		assert.equal(new Set(records.map((record) => record?.id)).size, count);
		assert.equal(records[0]?.id, original);
		for (let index = 1; index < count; index += 1) {
			assert.equal(
				records[index]?.id,
				hashId(`Invented Moon Garden|2024-06-05T00:00:00.000Z|${index + 1}`),
			);
		}
	}
	assert.equal(buildViewingActivityRecord(row, "direct_history")?.id, original);
	assert.deepEqual(
		directHistoryOccurrences([
			row,
			{ title: "Invented River", date: "2024-06-05" },
			{ ...row, date: "2024-06-06" },
			row,
		]),
		[1, 1, 1, 2],
	);
});

test("full-export IDs ignore direct-history occurrence numbers", () => {
	const row = { title: "Invented River", "start time": "2024-02-29 23:59:59" };
	assert.deepEqual(
		buildViewingActivityRecord(row, "full_export", null, 3),
		buildViewingActivityRecord(row, "full_export"),
	);
});

test("full-export timestamps reject calendar rollover but accept leap days", () => {
	for (const value of [
		"2024-02-30 12:00:00",
		"2023-02-29",
		"2024-06-05 24:00:00",
	]) {
		assert.equal(parseFullExportStartTime(value), null);
	}
	assert.equal(
		parseFullExportStartTime("2024-02-29 23:59:59"),
		"2024-02-29T23:59:59.000Z",
	);
	assert.equal(
		parseFullExportStartTime("2024-02-29"),
		"2024-02-29T00:00:00.000Z",
	);
	assert.equal(
		parseFullExportStartTime("2024-02-29 23:59"),
		"2024-02-29T23:59:00.000Z",
	);
});

test("parseCSV preserves a blank line inside a quoted field and skips inter-record blank lines", () => {
	const parsed = parseCSVContentForValidation(
		'Title,Date\n"First\n\nSecond",2024-01-15\n\nPlain,2024-01-16\n',
	);
	assert.equal(parsed.error, undefined);
	assert.equal(parsed.malformedCount, 0);
	assert.equal(parsed.rows.length, 2);
	assert.equal(parsed.rows[0]?.title, "First\n\nSecond");
	assert.equal(parsed.rows[0]?.date, "2024-01-15");
	assert.equal(parsed.rows[1]?.title, "Plain");
	assert.equal(parsed.rows[1]?.date, "2024-01-16");
});

test("parseCSV preserves a CRLF blank inside a quoted value without creating an inter-record row", () => {
	const parsed = parseCSVContentForValidation(
		'Title,Date\r\n"First\r\n\r\nSecond",2024-01-15\r\n\r\nPlain,2024-01-16\r\n',
	);
	assert.equal(parsed.error, undefined);
	assert.equal(parsed.malformedCount, 0);
	assert.deepEqual(parsed.rows, [
		{ title: "First\r\n\r\nSecond", date: "2024-01-15" },
		{ title: "Plain", date: "2024-01-16" },
	]);
});
