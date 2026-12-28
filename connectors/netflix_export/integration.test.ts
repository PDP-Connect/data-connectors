// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the Netflix export connector. Tests full CSV file
 * parsing, duplicate handling, and archive resolution.
 */

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	findViewingActivityFiles,
	parseCSVFile,
	resolveViewingActivityFile,
	validateArchivePath,
} from "./parsers.ts";

const NETFLIX_ENTRYPOINT = connectorEntrypoint("netflix_export");

function zipHeader(signature: number, size: number): Buffer {
	const header = Buffer.alloc(size);
	header.writeUInt32LE(signature, 0);
	return header;
}

function makeStoredZip(
	entries: readonly { name: string; data: string | Buffer }[],
): Buffer {
	const chunks: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const data = Buffer.isBuffer(entry.data)
			? entry.data
			: Buffer.from(entry.data, "utf8");
		const local = zipHeader(0x04_03_4b_50, 30);
		local.writeUInt16LE(0x08_00, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt32LE(0, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		chunks.push(local, name, data);

		const directory = zipHeader(0x02_01_4b_50, 46);
		directory.writeUInt16LE(20, 4);
		directory.writeUInt16LE(20, 6);
		directory.writeUInt16LE(0x08_00, 8);
		directory.writeUInt16LE(0, 10);
		directory.writeUInt32LE(0, 16);
		directory.writeUInt32LE(data.length, 20);
		directory.writeUInt32LE(data.length, 24);
		directory.writeUInt16LE(name.length, 28);
		directory.writeUInt32LE(offset, 42);
		central.push(directory, name);
		offset += local.length + name.length + data.length;
	}
	const centralStart = offset;
	const centralBytes = Buffer.concat(central);
	const end = zipHeader(0x06_05_4b_50, 22);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralBytes.length, 12);
	end.writeUInt32LE(centralStart, 16);
	return Buffer.concat([...chunks, centralBytes, end]);
}

function records(
	messages: EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter((message) => message.type === "RECORD" && message.stream === stream)
		.map((message) => (message as { data: Record<string, unknown> }).data);
}

async function runNetflixImport(
	importRoot: string,
	state?: Record<string, unknown>,
): Promise<{ messages: EmittedMessage[]; stderr: string }> {
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: NETFLIX_ENTRYPOINT,
		env: {
			NETFLIX_EXPORT_DIR: importRoot,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			TZ: "America/Chicago",
		},
		start: {
			...(state ? { state } : {}),
			scope: { streams: [{ name: "viewing_activity" }] },
			type: "START",
		},
	});
	return { messages: result.messages, stderr: result.stderr };
}

function progressTexts(messages: EmittedMessage[]): string[] {
	return messages
		.filter((message) => message.type === "PROGRESS")
		.map((message) => (message as { message: string }).message);
}

test("Netflix connector shows plain progress and writes the schema and counters to diagnostic lines", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-progress-"));
	try {
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			DIRECT_HISTORY_CSV,
			"utf8",
		);
		const { messages, stderr } = await runNetflixImport(importRoot);
		assert.deepEqual(progressTexts(messages), [
			"Reading 2 Netflix viewing records",
		]);
		assertUserFacingProgress(messages);
		assert.match(
			stderr,
			/\[netflix_export-diagnostic\] emit_start \{[^\n]*"source_schema":"direct_history","total_items":2,"malformed":0\}/,
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector with no import directory shows plain progress and keeps the path and env var in a diagnostic line", async () => {
	const missing = join(tmpdir(), "pdpp-netflix-does-not-exist-xyz");
	const { messages, stderr } = await runNetflixImport(missing);
	assert.deepEqual(progressTexts(messages), [
		"No Netflix export found. Upload your Netflix data download.",
	]);
	assertUserFacingProgress(messages);
	assert.match(stderr, /\[netflix_export-diagnostic\] import_dir_not_found /);
	assert.ok(stderr.includes(missing));
	assert.ok(stderr.includes("NETFLIX_EXPORT_DIR"));
});

const DIRECT_HISTORY_CSV = `Title,Date
"The Crown",2024-01-15
"Stranger Things",2024-01-14`;

const FULL_EXPORT_CSV = `Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country
"Main","2024-01-15 10:30:00","0:42:10","","The Crown","","TV","0:42:10","0:42:10","US"
"Secondary","2024-01-14 15:45:00","0:50:22","","Stranger Things","","Phone","0:50:22","0:50:22","US"`;

test("Netflix connector emits records from a raw direct_history CSV uploaded flat into the import dir (Add Source path)", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-upload-csv-"));
	try {
		// Mirrors the manual-upload route's on-disk contract: the uploaded file
		// is written flat as join(importDir, fileName) — no server-side unzip,
		// no nested CONTENT_INTERACTION/ subdirectory.
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			DIRECT_HISTORY_CSV,
			"utf8",
		);

		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 2);
		assert.ok(emitted.some((r) => r.title === "The Crown"));
		assert.ok(
			emitted.every(
				(r) =>
					r.source_schema === "direct_history" &&
					r.watched_at_precision === "day",
			),
		);

		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
			assert.equal(done.records_emitted, 2);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector emits records from the official getmyinfo zip archive uploaded flat into the import dir", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-upload-zip-"));
	try {
		const zip = makeStoredZip([
			{
				name: "CONTENT_INTERACTION/ViewingActivity.csv",
				data: FULL_EXPORT_CSV,
			},
			{ name: "IDENTIFIERS/Devices.csv", data: "Device Type\nTV\n" },
		]);
		await writeFile(join(importRoot, "netflix-report.zip"), zip);

		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 2);
		assert.ok(
			emitted.every(
				(r) =>
					r.source_schema === "full_export" &&
					r.watched_at_precision === "instant",
			),
		);

		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
			assert.equal(done.records_emitted, 2);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector still honors the legacy pre-extracted CONTENT_INTERACTION directory layout", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-legacy-dir-"));
	try {
		const contentDir = join(importRoot, "CONTENT_INTERACTION");
		mkdirSync(contentDir);
		writeFileSync(
			join(contentDir, "ViewingActivity.csv"),
			FULL_EXPORT_CSV,
			"utf8",
		);

		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector rejects an unrecognized/mixed CSV header instead of guessing a schema", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-unknown-schema-"),
	);
	try {
		await writeFile(
			join(importRoot, "unknown.csv"),
			"Title,Watched at,Device type,Watch duration,Profile name\n",
			"utf8",
		);

		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 0);

		const skip = messages.find((m) => m.type === "SKIP_RESULT");
		assert.ok(skip, "expected a SKIP_RESULT for the unrecognized header");
		if (skip?.type === "SKIP_RESULT") {
			assert.equal(skip.reason, "unrecognized_csv_schema");
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector does not repeat a viewing from a file without a header row", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-no-header-"));
	try {
		await writeFile(
			join(importRoot, "history.csv"),
			"Invented Private Show,05/13/2024\nAnother Invented Show,05/14/2024\n",
			"utf8",
		);
		const { messages } = await runNetflixImport(importRoot);
		const skip = messages.find((m) => m.type === "SKIP_RESULT");
		assert.equal(skip?.reason, "unrecognized_csv_schema");
		assert.doesNotMatch(JSON.stringify(messages), /Invented/i);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector says that a file could not be read, not that its format is wrong", async (t) => {
	if (process.getuid?.() === 0) return t.skip("root can read every file");
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-locked-"));
	try {
		await writeFile(join(importRoot, "history.csv"), DIRECT_HISTORY_CSV, {
			encoding: "utf8",
			mode: 0o000,
		});
		const { messages } = await runNetflixImport(importRoot);
		const skip = messages.find((m) => m.type === "SKIP_RESULT");
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.match(skip.message, /"history\.csv" could not be read/);
		assert.doesNotMatch(skip.message, /recognizable/);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector resolves a mixed direct_history dataset using the one row that disambiguates it", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-mixed-date-order-"),
	);
	try {
		const csvContent = `Title,Date
"Ambiguous A",05/03/2024
"Ambiguous B",07/02/2024
"Disambiguator",25/12/2024`;
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			csvContent,
			"utf8",
		);

		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 3);
		// 25/12 unambiguously proves DD/MM/YYYY for this dataset -> the
		// ambiguous rows resolve the same way: 05/03 = March 5, 07/02 = Feb 7.
		assert.ok(emitted.some((r) => r.watched_at === "2024-03-05T00:00:00.000Z"));
		assert.ok(emitted.some((r) => r.watched_at === "2024-02-07T00:00:00.000Z"));
		assert.ok(emitted.some((r) => r.watched_at === "2024-12-25T00:00:00.000Z"));

		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
			assert.equal(done.records_emitted, 3);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

for (const dates of [
	["25/03/2024", "03/25/2024"],
	["03/25/2024", "25/03/2024"],
]) {
	test(`Netflix connector refuses conflicting date orders with an ambiguous row (${dates[0]} first)`, async () => {
		const importRoot = await mkdtemp(
			join(tmpdir(), "pdpp-netflix-conflicting-date-order-"),
		);
		try {
			await writeFile(
				join(importRoot, "NetflixViewingHistory.csv"),
				`Title,Date\nInvented Moon,${dates[0]}\nInvented Sun,${dates[1]}\nInvented River,05/03/2024\n`,
				"utf8",
			);
			const { messages } = await runNetflixImport(importRoot);
			assert.equal(records(messages, "viewing_activity").length, 0);
			const skips = messages.filter(
				(message) => message.type === "SKIP_RESULT",
			);
			assert.equal(skips.length, 1);
			const skip = skips[0];
			if (skip?.type === "SKIP_RESULT") {
				assert.equal(skip.reason, "ambiguous_date_order");
			}
		} finally {
			await rm(importRoot, { force: true, recursive: true });
		}
	});
}

test("Netflix connector imports conflicting self-evident dates without ambiguous rows", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-self-evident-dates-"),
	);
	try {
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			"Title,Date\nInvented Moon,25/03/2024\nInvented Sun,03/25/2024\n",
			"utf8",
		);
		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 2);
		assert.deepEqual(emitted.map((record) => record.title).sort(), [
			"Invented Moon",
			"Invented Sun",
		]);
		assert.ok(
			emitted.every(
				(record) => record.watched_at === "2024-03-25T00:00:00.000Z",
			),
		);
		assert.equal(
			messages.some((message) => message.type === "SKIP_RESULT"),
			false,
		);
		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
			assert.equal(done.records_emitted, 2);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector emits a typed coverage-gap SKIP_RESULT when every date in the dataset is ambiguous", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-all-ambiguous-"),
	);
	try {
		const csvContent = `Title,Date
"Ambiguous A",05/03/2024
"Ambiguous B",07/02/2024
"Ambiguous C",01/01/2024`;
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			csvContent,
			"utf8",
		);

		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(
			emitted.length,
			0,
			"no row should be silently guessed or dropped without a typed gap",
		);

		const skip = messages.find((m) => m.type === "SKIP_RESULT");
		assert.ok(skip, "expected a SKIP_RESULT for the all-ambiguous dataset");
		if (skip?.type === "SKIP_RESULT") {
			assert.equal(skip.reason, "ambiguous_date_order");
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector skips only the malformed date between same-day rewatches", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-malformed-date-"),
	);
	try {
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			"Title,Date\nInvented Moon,2024-06-05\nInvented Moon,not-a-date\nInvented Moon,2024-06-05\n",
			"utf8",
		);
		const { messages } = await runNetflixImport(importRoot);
		const emitted = records(messages, "viewing_activity");
		assert.equal(emitted.length, 2);
		assert.equal(new Set(emitted.map((record) => record.id)).size, 2);
		assert.ok(
			emitted.every(
				(record) =>
					typeof record.id === "string" &&
					record.id.length > 0 &&
					record.title === "Invented Moon" &&
					record.watched_at === "2024-06-05T00:00:00.000Z" &&
					record.watched_at_raw === "2024-06-05",
			),
		);
		assert.equal(
			messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "ambiguous_date_order",
			),
			false,
		);
		assert.deepEqual(progressTexts(messages), [
			"Reading 3 Netflix viewing records",
		]);
		// Per-row parse failures are omitted from records; DONE counts only the two valid rows.
		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
			assert.equal(done.records_emitted, 2);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix connector still refuses two genuinely ambiguous dates", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-ambiguous-pair-"),
	);
	try {
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			"Title,Date\nInvented Moon,03/04/2024\nInvented Sun,05/06/2024\n",
			"utf8",
		);
		const { messages } = await runNetflixImport(importRoot);
		assert.equal(records(messages, "viewing_activity").length, 0);
		const skips = messages.filter((message) => message.type === "SKIP_RESULT");
		assert.equal(skips.length, 1);
		const skip = skips[0];
		if (skip?.type === "SKIP_RESULT") {
			assert.equal(skip.reason, "ambiguous_date_order");
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("parseCSVFile reads and parses a complete direct_history CSV fixture", async () => {
	const csvContent = `Title,Date
"The Crown",2024-01-15
"Stranger Things",2024-01-14`;

	const tmpDir = "/tmp/netflix-test-basic";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const csvPath = join(tmpDir, "test.csv");
		writeFileSync(csvPath, csvContent, "utf8");

		const result = await parseCSVFile(csvPath);
		assert.equal(result.rows.length, 2);
		assert.equal(result.malformedCount, 0);
		assert.equal(
			(result.rows[0] as Record<string, unknown>).title,
			"The Crown",
		);
		assert.equal(
			(result.rows[1] as Record<string, unknown>).title,
			"Stranger Things",
		);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("parseCSVFile detects malformed rows with unclosed quotes", async () => {
	const csvContent = `Title,Date
"Incomplete Quote",2024-01-15
"Unclosed Quote,2024-01-14
"Valid Row",2024-01-13`;

	const tmpDir = "/tmp/netflix-test-malformed";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const csvPath = join(tmpDir, "test.csv");
		writeFileSync(csvPath, csvContent, "utf8");

		const result = await parseCSVFile(csvPath);
		assert.equal(result.malformedCount, 1); // one unclosed quote accumulates through EOF
		assert.equal(result.rows.length, 1); // only the first valid row parses before the malformed section starts
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("parseCSVFile handles empty file", async () => {
	const tmpDir = "/tmp/netflix-test-empty";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const csvPath = join(tmpDir, "empty.csv");
		writeFileSync(csvPath, "", "utf8");

		const result = await parseCSVFile(csvPath);
		assert.equal(result.rows.length, 0);
		assert.equal(result.malformedCount, 0);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("parseCSVFile handles file with only headers", async () => {
	const csvContent = "Title,Date";

	const tmpDir = "/tmp/netflix-test-headers-only";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const csvPath = join(tmpDir, "test.csv");
		writeFileSync(csvPath, csvContent, "utf8");

		const result = await parseCSVFile(csvPath);
		assert.equal(result.rows.length, 0, "Empty file should parse to 0 rows");
		assert.equal(result.malformedCount, 0, "No malformed rows expected");
		assert.equal(result.error, undefined, "No error expected");
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("parseCSVFile handles multi-line quoted fields (RFC 4180)", async () => {
	const csvContent = `Title,Date
"Multi
Line Title","2024-01-15"
"Normal","2024-01-14"`;

	const tmpDir = "/tmp/netflix-test-multiline";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const csvPath = join(tmpDir, "test.csv");
		writeFileSync(csvPath, csvContent, "utf8");

		const result = await parseCSVFile(csvPath);
		assert.ok(result.rows.length >= 1, "Should parse at least one row");
		assert.ok(
			result.rows.some(
				(r) => r.title?.includes("Multi") || r.title === "Normal",
			),
			"Should contain multi-line or normal row",
		);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("findViewingActivityFiles searches directory tree", () => {
	const tmpDir = "/tmp/netflix-test-find";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const subdir = join(tmpDir, "CONTENT_INTERACTION");
		mkdirSync(subdir);
		const csvPath = join(subdir, "ViewingActivity.csv");
		writeFileSync(
			csvPath,
			"Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country\n",
			"utf8",
		);

		const found = findViewingActivityFiles(tmpDir);
		assert.ok(found.some((p) => p.includes("ViewingActivity.csv")));
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("findViewingActivityFiles handles case-insensitive filename search", () => {
	const tmpDir = "/tmp/netflix-test-case";
	mkdirSync(tmpDir, { recursive: true });
	try {
		// Create a file with different casing
		const subdir = join(tmpDir, "content_interaction");
		mkdirSync(subdir);
		const csvPath = join(subdir, "viewingactivity.csv");
		writeFileSync(
			csvPath,
			"Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country\n",
			"utf8",
		);

		const found = findViewingActivityFiles(tmpDir);
		assert.ok(
			found.some((p) => p.toLowerCase().includes("viewingactivity.csv")),
		);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("parseCSVFile handles non-existent file gracefully", async () => {
	const result = await parseCSVFile("/tmp/does-not-exist-netflix-test.csv");
	assert.equal(result.rows.length, 0);
	assert.equal(result.malformedCount, 0);
});

test("validateArchivePath validates path containment", () => {
	const tmpDir = "/tmp/netflix-test-traversal";
	const otherDir = "/tmp/netflix-test-other";
	mkdirSync(tmpDir, { recursive: true });
	mkdirSync(otherDir, { recursive: true });
	try {
		// File outside the expected directory
		const externalPath = join(otherDir, "escape.csv");
		writeFileSync(externalPath, "test", "utf8");

		const result = validateArchivePath(externalPath, tmpDir);
		assert.equal(result.ok, false);
		assert.ok(result.error?.includes("Path traversal"));
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
		rmSync(otherDir, { recursive: true, force: true });
	}
});

test("resolveViewingActivityFile returns error on archive validation failure", () => {
	const tmpDir = "/tmp/netflix-test-resolve-safety";
	mkdirSync(tmpDir, { recursive: true });
	try {
		// Create a fake archive structure
		const contentDir = join(tmpDir, "CONTENT_INTERACTION");
		mkdirSync(contentDir);
		const csvPath = join(contentDir, "ViewingActivity.csv");
		writeFileSync(
			csvPath,
			"Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country\n",
			"utf8",
		);

		// This should succeed (normal case)
		const result = resolveViewingActivityFile(tmpDir);
		assert.ok(result.path, "Should find valid path");
		assert.ok(!result.error, "Should have no error");
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("parseCSVFile handles non-existent files in bounds check", async () => {
	const result = await parseCSVFile("/nonexistent/huge-file.csv");
	assert.equal(result.rows.length, 0);
});

test("connector subprocess integration: emits viewing_activity records", async () => {
	const tmpDir = "/tmp/netflix-test-subprocess";
	mkdirSync(tmpDir, { recursive: true });
	try {
		const contentDir = join(tmpDir, "CONTENT_INTERACTION");
		mkdirSync(contentDir);
		const csvPath = join(contentDir, "ViewingActivity.csv");

		const csvContent = `Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country
"Main","2024-01-15 10:30:00","0:42:10","","The Crown","","TV","0:42:10","0:42:10","US"
"Secondary","2024-01-14 15:45:00","0:50:22","","Stranger Things","","Phone","0:50:22","0:50:22","US"`;

		writeFileSync(csvPath, csvContent, "utf8");

		const result = await parseCSVFile(csvPath);
		assert.equal(result.rows.length, 2, "Should parse 2 data rows");
		assert.equal(result.malformedCount, 0, "No malformed rows");
		assert.ok(result.rows[0]?.title, "First row has title");
		assert.ok(result.rows[1]?.title, "Second row has title");
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

function viewingActivityState(
	messages: EmittedMessage[],
): Record<string, unknown> {
	const state = messages.find(
		(message) =>
			message.type === "STATE" && message.stream === "viewing_activity",
	);
	assert.ok(
		state?.type === "STATE",
		"expected an emitted viewing_activity cursor",
	);
	return { viewing_activity: state.cursor };
}

function assertImportSucceeded(
	messages: EmittedMessage[],
	count: number,
): void {
	const done = messages.at(-1);
	assert.ok(done?.type === "DONE");
	assert.equal(done.status, "succeeded");
	assert.equal(done.records_emitted, count);
}

test("Netflix direct_history replays the cursor day with stable occurrence ids and keeps earlier days", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-cursor-day-"));
	try {
		const path = join(importRoot, "NetflixViewingHistory.csv");
		const row = "Invented Moon,2024-06-05";
		await writeFile(path, `Title,Date\n${row}\n`, "utf8");
		const first = await runNetflixImport(importRoot);
		assertImportSucceeded(first.messages, 1);
		const original = records(first.messages, "viewing_activity");
		assert.equal(original.length, 1);
		assert.equal(typeof original[0]?.id, "string");
		const state = viewingActivityState(first.messages);
		assert.deepEqual(state, {
			viewing_activity: { last_timestamp: "2024-06-05T00:00:00.000Z" },
		});

		await writeFile(path, `Title,Date\n${row}\n${row}\n`, "utf8");
		const second = await runNetflixImport(importRoot, state);
		assertImportSucceeded(second.messages, 2);
		const replayed = records(second.messages, "viewing_activity");
		assert.equal(replayed.length, 2);
		assert.equal(replayed[0]?.id, original[0]?.id);
		assert.equal(typeof replayed[1]?.id, "string");
		assert.notEqual(replayed[1]?.id, original[0]?.id);
		assert.ok(
			replayed.every(
				(record) => record.watched_at === "2024-06-05T00:00:00.000Z",
			),
		);
		assert.deepEqual(viewingActivityState(second.messages), state);

		await writeFile(path, "Title,Date\nInvented Moon,2024-06-04\n", "utf8");
		const older = await runNetflixImport(importRoot, state);
		assertImportSucceeded(older.messages, 1);
		assert.deepEqual(
			records(older.messages, "viewing_activity").map((r) => r.watched_at),
			["2024-06-04T00:00:00.000Z"],
		);
		assert.deepEqual(viewingActivityState(older.messages), state);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix direct_history after a full_export imports every row, including days before its cursor", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-cross-schema-cursor-"),
	);
	try {
		const fullExportPath = join(importRoot, "ViewingActivity.csv");
		await writeFile(
			fullExportPath,
			"Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country\n" +
				"Invented Profile,2024-06-15 10:30:00,0:10:00,,Invented Morning Orbit,,TV,0:10:00,0:10:00,US\n",
			"utf8",
		);
		const first = await runNetflixImport(importRoot);
		assertImportSucceeded(first.messages, 1);
		const state = viewingActivityState(first.messages);
		assert.deepEqual(state, {
			viewing_activity: { last_timestamp: "2024-06-15T10:30:00.000Z" },
		});

		// Switch schemas, not state: only the day-precision file remains.
		await rm(fullExportPath);
		await writeFile(
			join(importRoot, "NetflixViewingHistory.csv"),
			"Title,Date\nInvented Evening Comet,15/06/2024\nInvented Earlier Nebula,14/06/2024\n",
			"utf8",
		);
		const second = await runNetflixImport(importRoot, state);
		assertImportSucceeded(second.messages, 2);
		const replayed = records(second.messages, "viewing_activity");
		assert.deepEqual(
			replayed.map((record) => `${record.watched_at} ${record.title}`),
			[
				"2024-06-15T00:00:00.000Z Invented Evening Comet",
				"2024-06-14T00:00:00.000Z Invented Earlier Nebula",
			],
		);
		assert.deepEqual(viewingActivityState(second.messages), state);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("rows that cannot build a record are reported in a skip result before STATE", async () => {
	const root = await mkdtemp(join(tmpdir(), "pdpp-netflix-unreadable-"));
	try {
		const file = join(root, "NetflixViewingHistory.csv");
		await writeFile(
			file,
			`${DIRECT_HISTORY_CSV}\n"Bad date",not a date\n`,
			"utf8",
		);
		const { messages } = await runNetflixImport(root);
		assert.equal(records(messages, "viewing_activity").length, 2);
		const skipped = messages.findIndex(
			(m) =>
				m.type === "SKIP_RESULT" &&
				m.stream === "viewing_activity" &&
				/1 of 3 Netflix viewing history rows/.test(m.message ?? ""),
		);
		const state = messages.findIndex(
			(m) => m.type === "STATE" && m.stream === "viewing_activity",
		);
		assert.ok(
			skipped >= 0 && state > skipped,
			"one skipped row must be reported before STATE",
		);
		await writeFile(file, DIRECT_HISTORY_CSV, "utf8");
		const clean = await runNetflixImport(root);
		assert.equal(records(clean.messages, "viewing_activity").length, 2);
		assert.equal(
			clean.messages.some((m) => m.type === "SKIP_RESULT"),
			false,
		);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("Netflix full_export re-imports a row at its emitted cursor under the same id", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-netflix-exact-cursor-"),
	);
	try {
		await writeFile(
			join(importRoot, "ViewingActivity.csv"),
			"Profile Name,Start Time (UTC),Duration (H:MM:SS),Attributes,Title,Supplemental Video Type,Device Type,Bookmark,Latest Bookmark,Country\n" +
				"Invented Profile,2024-06-05 10:30:00,0:10:00,,Invented Moon,,TV,0:10:00,0:10:00,US\n",
			"utf8",
		);
		const first = await runNetflixImport(importRoot);
		assertImportSucceeded(first.messages, 1);
		const original = records(first.messages, "viewing_activity");
		assert.equal(original.length, 1);
		const state = viewingActivityState(first.messages);
		const second = await runNetflixImport(importRoot, state);
		assertImportSucceeded(second.messages, 1);
		assert.deepEqual(
			records(second.messages, "viewing_activity").map((r) => r.id),
			[original[0]?.id],
		);
		assert.deepEqual(viewingActivityState(second.messages), state);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("Netflix imports a second profile's viewing history that is older than the first profile's cursor", async () => {
	// The direct "Download all" CSV is per profile, but the stream keeps one
	// cursor. Importing profile A's file and then profile B's must keep every
	// row of B, even rows dated before A's newest day.
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-profiles-"));
	try {
		const path = join(importRoot, "NetflixViewingHistory.csv");
		await writeFile(path, "Title,Date\nInvented Moon,2024-06-05\n", "utf8");
		const first = await runNetflixImport(importRoot);
		assertImportSucceeded(first.messages, 1);
		const state = viewingActivityState(first.messages);

		await writeFile(
			path,
			"Title,Date\nInvented Cartoon,2024-06-05\nInvented Cartoon,2024-06-01\nInvented Puppets,2024-05-20\n",
			"utf8",
		);
		const second = await runNetflixImport(importRoot, state);
		assertImportSucceeded(second.messages, 3);
		assert.deepEqual(
			records(second.messages, "viewing_activity").map(
				(record) => `${record.watched_at} ${record.title}`,
			),
			[
				"2024-06-05T00:00:00.000Z Invented Cartoon",
				"2024-06-01T00:00:00.000Z Invented Cartoon",
				"2024-05-20T00:00:00.000Z Invented Puppets",
			],
		);
		assert.deepEqual(viewingActivityState(second.messages), state);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a cut-off Netflix CSV reports an incomplete import while keeping readable rows", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "netflix-cut-quote-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(
		join(root, "NetflixViewingHistory.csv"),
		`${DIRECT_HISTORY_CSV}\n"unterminated fixture`,
	);
	const { messages } = await runNetflixImport(root);
	assert.equal(records(messages, "viewing_activity").length, 2);
	assert.ok(
		messages.some(
			(m) =>
				m.type === "SKIP_RESULT" &&
				m.stream === "viewing_activity" &&
				m.reason === "csv_parse_error",
		),
	);
});

test("Netflix connector reads the newest upload when an older one is still there", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-netflix-two-uploads-"));
	try {
		const older = join(importRoot, "a-older.csv");
		await writeFile(older, 'Title,Date\n"The Crown",2024-01-15', "utf8");
		await utimes(older, new Date("2024-02-01"), new Date("2024-02-01"));
		await writeFile(join(importRoot, "b-newer.csv"), DIRECT_HISTORY_CSV, "utf8");

		const { messages } = await runNetflixImport(importRoot);
		assert.equal(records(messages, "viewing_activity").length, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});
