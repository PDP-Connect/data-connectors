// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the collector, with a hand-built context. They cover what an
 * end-to-end run cannot reach: the time-gate agreement check, which only
 * fires when the runtime's gate disagrees with this connector's reading of
 * the window (never on the current runtime), a device error part-way through
 * a stream, validation before emission, the precedence of reasons over
 * families, and the day taint's per-member bookkeeping.
 *
 * The runtime's own gate comes from `makeEmitRecord`, the function the
 * runtime builds `ctx.isRecordSelected` with, so "agrees with the runtime"
 * is tested against the real thing; a changed gate is that function wrapped.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type CollectContext,
	consentTimeFieldResolver,
	type EmittedMessage,
	makeEmitRecord,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { TerminalError } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import {
	canonicalMembers,
	canonicalRows,
	canonicalSleepLogs,
	canonicalZip,
	csv,
	dailyRow,
	EXPORTED_AT,
	exercise,
	jsonMember,
	minute,
	partName,
	profileCsv,
	profileMember,
	restingRow,
	scoreCsv,
	sleepScoreMember,
} from "./__fixtures__/synthetic-export.ts";
import { writeZip, type ZipMember } from "./__fixtures__/zip.ts";
import {
	collectFitbit,
	consentTimeField,
	coverageMessage,
	type DailyFamily,
	dailyTaint,
	type FamilyName,
	fieldsUnavailable,
	reasonFor,
	StreamCollector,
	StreamRead,
} from "./collect.ts";
import { type DayTaint, type MemberTaint, WHOLE_HISTORY } from "./days.ts";
import { type Built, buildExercise, buildSleepLog } from "./parsers.ts";
import type { DailyField } from "./schemas.ts";

const TEMP = mkdtempSync(join(tmpdir(), "pdpp-fitbit-collect-test-"));
const EXPORT_DIR_ENV = process.env.FITBIT_EXPORT_DIR;
const TIME_GATE_CODE = "time_range_semantics_changed";

after(() => {
	rmSync(TEMP, { force: true, recursive: true });
});

afterEach(() => {
	setConnectorDiagnosticSink(undefined);
	if (EXPORT_DIR_ENV === undefined) {
		delete process.env.FITBIT_EXPORT_DIR;
	} else {
		process.env.FITBIT_EXPORT_DIR = EXPORT_DIR_ENV;
	}
});

type Gate = (stream: string, data: RecordData) => boolean;

interface Fake {
	readonly ctx: CollectContext;
	/** Every message emitted directly: SKIP_RESULT and PROGRESS. */
	readonly messages: EmittedMessage[];
	/** Every record handed to emitRecord. */
	readonly records: { readonly stream: string; readonly data: RecordData }[];
	/** Every diagnostic line's event and fields, in order. */
	readonly diagnostics: { event: string; fields: Record<string, unknown> }[];
}

const DIAGNOSTIC_RE =
	/^\[fitbit-diagnostic\] (?<event>[a-z_]+) (?<json>\{.*\})$/;

/**
 * A context whose `isRecordSelected` is the runtime's own gate for these
 * scopes, or `gate(stream, data, runtime)` when given, to model a runtime
 * whose gate has changed.
 */
function fakeContext(
	scopes: readonly StreamScope[],
	gate?: (stream: string, data: RecordData, runtime: Gate) => boolean,
	state: Record<string, unknown> = {},
): Fake {
	const requested = new Map(scopes.map((scope) => [scope.name, scope]));
	const runtime = makeEmitRecord({
		requested,
		emit: () => Promise.resolve(),
		emittedAt: EXPORTED_AT,
		validateRecord: undefined,
		isTombstone: undefined,
		timeRangeFieldFor: consentTimeFieldResolver("fitbit"),
	});
	const runtimeGate: Gate = (stream, data) => runtime.isSelected(stream, data);
	const messages: EmittedMessage[] = [];
	const records: { stream: string; data: RecordData }[] = [];
	const diagnostics: Fake["diagnostics"] = [];
	setConnectorDiagnosticSink((line) => {
		const groups = DIAGNOSTIC_RE.exec(line)?.groups;
		assert.ok(groups, `a fitbit diagnostic: ${line}`);
		diagnostics.push({
			event: groups.event ?? "",
			fields: JSON.parse(groups.json ?? "{}") as Record<string, unknown>,
		});
	});
	const ctx = {
		requested,
		state,
		emit: (message: EmittedMessage) => {
			messages.push(message);
			return Promise.resolve();
		},
		emitRecord: (stream: string, data: RecordData) => {
			records.push({ stream, data });
			return Promise.resolve();
		},
		isRecordSelected: (stream: string, data: RecordData) =>
			gate === undefined
				? runtimeGate(stream, data)
				: gate(stream, data, runtimeGate),
	} as unknown as CollectContext;
	return { ctx, diagnostics, messages, records };
}

/** Rejects with the time-gate terminal failure. */
async function assertTimeGateFailure(run: Promise<unknown>): Promise<void> {
	await assert.rejects(run, (error: unknown) => {
		assert.ok(error instanceof TerminalError, "a TerminalError");
		assert.equal(error.code, TIME_GATE_CODE);
		assert.equal(error.retryable, false);
		return true;
	});
}

/** E1 or another canonical exercise, built. */
function builtExercise(logId = 21_000_000_001): Built {
	return buildExercise(exercise({ logId }), EXPORTED_AT);
}

// ─── The time-gate agreement check ───────────────────────────────────────

test("a runtime that drops an in-window record with no resource filter stops the run", async () => {
	const { ctx, records } = fakeContext([{ name: "activities" }], () => false);
	const collector = new StreamCollector(ctx, "activities");
	await assertTimeGateFailure(collector.take(builtExercise()));
	assert.deepEqual(records, [], "the record is never emitted");
});

test("a record the scope's resources leave out is outside the window, not a changed gate", async () => {
	const { ctx, records } = fakeContext([
		{ name: "activities", resources: ["21000000002"] },
	]);
	const collector = new StreamCollector(ctx, "activities");
	await collector.take(builtExercise(21_000_000_001));
	await collector.take(builtExercise(21_000_000_002));
	assert.deepEqual(
		records.map((r) => r.data.id),
		["21000000002"],
	);
	assert.equal(collector.tally.outsideWindow, 1);
	assert.equal(collector.tally.delivered, 1);
});

test("a runtime that keeps a record outside this connector's window stops the run", async () => {
	const { ctx, records } = fakeContext(
		[{ name: "activities", time_range: { since: "2026-04-01T00:00:00Z" } }],
		() => true,
	);
	const collector = new StreamCollector(ctx, "activities");
	await assertTimeGateFailure(collector.take(builtExercise()));
	assert.deepEqual(records, []);
});

test("the window agrees with the runtime's gate at both bounds of a UTC start", async () => {
	// E1 starts 2026-03-13T23:00:00Z: inside [03-13, 03-14), outside [03-14, …) and [… , 03-13T12).
	for (const [range, kept] of [
		[{ since: "2026-03-13T00:00:00Z", until: "2026-03-14T00:00:00Z" }, true],
		[{ since: "2026-03-14T00:00:00Z" }, false],
		[{ until: "2026-03-13T12:00:00Z" }, false],
	] as const) {
		const { ctx, records } = fakeContext([
			{ name: "activities", time_range: range },
		]);
		const collector = new StreamCollector(ctx, "activities");
		await collector.take(builtExercise());
		assert.equal(records.length, kept ? 1 : 0, JSON.stringify(range));
		assert.equal(collector.tally.outsideWindow, kept ? 0 : 1);
	}
});

test("a bound inside a day holds at its instant, read strictly as the runtime reads it", async () => {
	// E1 starts 2026-03-13T23:00:00Z. Cases from review/pr-300-suggested-fixes.
	for (const [range, kept] of [
		[{ since: "2026-03-13T23:30:00Z" }, false],
		[{ since: "2026-03-13T23:00:00Z" }, true],
		[{ since: "2026-03-13T12:00:00-12:00" }, false],
		[{ until: "2026-03-13T23:00:00Z" }, false],
		// Finer than a millisecond: Date.parse alone would read these as 23:00.
		[{ since: "2026-03-13T23:00:00.0001Z" }, false],
		[{ since: "2026-03-13T23:00:00.0000Z" }, true],
		[{ since: "2026-03-13t23:00:00z" }, true],
		[{ since: "2026-03-13t23:00:00.0001z" }, false],
		[{ since: "2026-03-13T22:00:00.0001-01:00" }, false],
		[{ since: "2026-03-13T22:00:00-01:00" }, true],
		[{ since: "0001-01-01T00:00:00Z" }, true],
		// Refused by the runtime's parser (time-range.ts): nothing is kept, and
		// a bound is never read by its date. A space is outside RFC 3339's
		// date-time grammar; a real leap second is valid RFC 3339, refused
		// since #217.
		[{ since: "2026-03-13T23:00:00,0001Z" }, false],
		[{ since: "2026-03-13 23:00:00Z" }, false],
		[{ since: "2016-12-31T23:59:60Z" }, false],
		[{ since: "2026-03-13T23:00Z" }, false],
		[{ since: "2026-03-13" }, false],
		[{ since: "2026-02-30T00:00:00Z" }, false],
		[{ until: "garbage" }, false],
	] as const) {
		const { ctx, records } = fakeContext([
			{ name: "activities", time_range: range },
		]);
		const collector = new StreamCollector(ctx, "activities");
		await collector.take(builtExercise());
		assert.equal(records.length, kept ? 1 : 0, JSON.stringify(range));
		assert.equal(collector.tally.outsideWindow, kept ? 0 : 1);
	}
});

test("a runtime that reads a bound by its date, as before #217, stops the run", async () => {
	// The date rule keeps E1 (2026-03-13T23:00:00Z) for a since of 23:30 that day.
	const since = "2026-03-13T23:30:00Z";
	const { ctx, records } = fakeContext(
		[{ name: "activities", time_range: { since } }],
		(_stream, data) =>
			String(data.start_time).slice(0, 10) >= since.slice(0, 10),
	);
	const collector = new StreamCollector(ctx, "activities");
	await assertTimeGateFailure(collector.take(builtExercise()));
	assert.deepEqual(records, []);
});

test("an unreadable row with a readable id is checked against the runtime's gate too", async () => {
	// A sleep log whose date cannot be read: its id goes to the runtime alone.
	const [log] = canonicalSleepLogs();
	assert.ok(log);
	const built = buildSleepLog(
		{ ...log, dateOfSleep: "03/14/26" },
		EXPORTED_AT,
		new Map(),
		true,
	);
	assert.equal(built.kind, "unreadable");
	const agreeing = fakeContext([{ name: "sleep" }]);
	const collector = new StreamCollector(agreeing.ctx, "sleep");
	await collector.take(built);
	assert.equal(collector.tally.unreadable, 1);

	const changed = fakeContext([{ name: "sleep" }], () => false);
	await assertTimeGateFailure(
		new StreamCollector(changed.ctx, "sleep").take(built),
	);
});

test("the check uses the protocol's own resource set: numeric resources match string ids", async () => {
	// A scope may carry ids as JSON numbers; the runtime compares String(id).
	const numeric = [21_000_000_001] as unknown as readonly string[];
	const agreeing = fakeContext([{ name: "activities", resources: numeric }]);
	const collector = new StreamCollector(agreeing.ctx, "activities");
	await collector.take(builtExercise(21_000_000_001));
	await collector.take(builtExercise(21_000_000_002));
	assert.deepEqual(
		agreeing.records.map((r) => r.data.id),
		["21000000001"],
	);
	assert.equal(collector.tally.outsideWindow, 1);

	// The id is in the scope's resources, so a drop means the gate changed.
	const changed = fakeContext(
		[{ name: "activities", resources: numeric }],
		(stream, data, runtime) =>
			data.id !== "21000000001" && runtime(stream, data),
	);
	await assertTimeGateFailure(
		new StreamCollector(changed.ctx, "activities").take(
			builtExercise(21_000_000_001),
		),
	);
});

// ─── Without a runtime gate ──────────────────────────────────────────────

test("with no runtime gate, as in a hand-built context, this connector's window decides a record", async () => {
	const ungated = (scopes: readonly StreamScope[]): Fake => {
		const fake = fakeContext(scopes);
		Reflect.deleteProperty(fake.ctx, "isRecordSelected");
		return fake;
	};
	// E1 starts 2026-03-13T23:00:00Z: inside [03-13, 03-14), outside [03-14, …).
	const inside = ungated([
		{
			name: "activities",
			time_range: {
				since: "2026-03-13T00:00:00Z",
				until: "2026-03-14T00:00:00Z",
			},
		},
	]);
	const outside = ungated([
		{ name: "activities", time_range: { since: "2026-03-14T00:00:00Z" } },
	]);
	const dropped = new StreamCollector(outside.ctx, "activities");
	await new StreamCollector(inside.ctx, "activities").take(builtExercise());
	await dropped.take(builtExercise());
	assert.equal(inside.records.length, 1);
	assert.deepEqual(outside.records, []);
	assert.equal(dropped.tally.outsideWindow, 1);
});

// ─── A device error part-way through a stream ────────────────────────────

const ALL: readonly StreamScope[] = [
	{ name: "activities" },
	{ name: "daily_summaries" },
	{ name: "sleep" },
];

function canonicalImport(): string {
	const dir = mkdtempSync(join(TEMP, "export-"));
	canonicalZip(dir);
	return dir;
}

/** The stream's one `event` diagnostic, its values as text. */
function diagnosticOf(
	fake: Fake,
	event: string,
	stream: string,
): Readonly<Record<string, string>> {
	const lines = fake.diagnostics.filter(
		(line) => line.event === event && line.fields.stream === stream,
	);
	assert.equal(lines.length, 1, `exactly one ${event} line for ${stream}`);
	return Object.fromEntries(
		Object.entries(lines[0]?.fields ?? {}).map(([name, value]) => [
			name,
			String(value),
		]),
	);
}

/** The stream's one `coverage` diagnostic. */
function coverageOf(
	fake: Fake,
	stream: string,
): Readonly<Record<string, string>> {
	return diagnosticOf(fake, "coverage", stream);
}

test("a device error part-way through daily_summaries stops the stream, delivers what was read and taints what was not", async () => {
	process.env.FITBIT_EXPORT_DIR = canonicalImport();
	const tmp = mkdtempSync(join(TEMP, "tmp-"));
	const tmpBefore = process.env.TMPDIR;
	process.env.TMPDIR = tmp;
	try {
		// The scratch folder vanishes once the steps files are read, as when a
		// device fails: every later extraction fails with ENOENT.
		const fake = fakeContext(ALL);
		const { diagnostics } = fake;
		const push = diagnostics.push.bind(diagnostics);
		diagnostics.push = (...lines) => {
			for (const line of lines) {
				if (
					line.event === "family" &&
					line.fields.stream === "daily_summaries" &&
					line.fields.family === "steps"
				) {
					for (const name of readdirSync(tmp)) {
						rmSync(join(tmp, name), { force: true, recursive: true });
					}
				}
			}
			return push(...lines);
		};
		await collectFitbit(fake.ctx);
		assertUserFacingProgress(fake.messages);

		const records = (stream: string): RecordData[] =>
			fake.records.filter((r) => r.stream === stream).map((r) => r.data);
		assert.equal(coverageOf(fake, "activities").reason, "covered_in_full");
		// The steps files were read in full; the distance file the error hit and
		// every file of the families after it were not, so their fields are
		// blank and named on every delivered day.
		assert.deepEqual(
			records("daily_summaries").map((r) => [
				r.date,
				r.steps,
				r.distance_m,
				r.lightly_active_minutes,
				r.moderately_active_minutes,
				r.very_active_minutes,
				r.resting_heart_rate_bpm,
			]),
			[
				["2026-04-03", 7, null, null, null, null, null],
				["2026-04-04", 150, null, null, null, null, null],
				["2026-04-05", 95, null, null, null, null, null],
				["2026-04-06", 60, null, null, null, null, null],
			],
		);
		const daily = coverageOf(fake, "daily_summaries");
		assert.equal(daily.reason, "device_storage_unavailable");
		assert.equal(daily.status, "partial");
		assert.equal(daily.delivered, "4");
		assert.equal(
			daily.fields_unreadable,
			"distance_m,lightly_active_minutes,moderately_active_minutes,resting_heart_rate_bpm,very_active_minutes",
		);
		assert.equal(daily.fields_unavailable, "none");
		const skip = fake.messages.find(
			(m) => m.type === "SKIP_RESULT" && m.stream === "daily_summaries",
		);
		assert.match(JSON.stringify(skip), /"device_code":"ENOENT"/);
		// The walk stopped at the error: the two steps files and the distance
		// file were walked, and no member of a later family.
		const done = (stream: string): Readonly<Record<string, string>> =>
			diagnosticOf(fake, "done", stream);
		assert.equal(done("daily_summaries").files, "3");
		// Sleep stops at its score file: the logs are never extracted.
		assert.equal(
			coverageOf(fake, "sleep").reason,
			"device_storage_unavailable",
		);
		assert.equal(coverageOf(fake, "sleep").status, "empty");
		assert.equal(done("sleep").files, "1");
	} finally {
		if (tmpBefore === undefined) {
			delete process.env.TMPDIR;
		} else {
			process.env.TMPDIR = tmpBefore;
		}
	}
});

// ─── Validation before emission ──────────────────────────────────────────

test("a record the schema refuses never reaches emitRecord and is counted, not selected", async () => {
	const built = builtExercise();
	assert.equal(built.kind, "record");
	if (built.kind !== "record") {
		return;
	}
	const extraKey = {
		...built,
		record: { ...built.record, calories: 98_765 },
	} as unknown as Built;
	const idless = {
		...built,
		record: { ...built.record, id: "" },
	} as unknown as Built;
	for (const bad of [extraKey, idless]) {
		const asked: unknown[] = [];
		const { ctx, messages, records } = fakeContext(
			[{ name: "activities" }],
			(stream, data, runtime) => {
				asked.push(data.id);
				return runtime(stream, data);
			},
		);
		const collector = new StreamCollector(ctx, "activities");
		const read = new StreamRead(["exercise"]);
		const family = read.family("exercise");
		await collector.take(bad, family);
		assert.equal(records.length, 0, "never emitted");
		assert.deepEqual(asked, [], "never offered to the runtime's gate");
		assert.deepEqual(messages, [], "no message, so no value, is emitted");
		const { tally } = collector;
		assert.equal(tally.schemaRejected, 1);
		assert.ok(tally.schemaIssues >= 1);
		assert.equal(tally.unreadable, 1);
		assert.equal(family.unplaceable, 1);
		// A family of nothing else has changed shape.
		assert.equal(reasonFor(read, tally), "export_format_changed");

		await collector.take(builtExercise(21_000_000_002), family);
		assert.deepEqual(
			records.map((r) => r.data.id),
			["21000000002"],
		);
		assert.equal(family.readable, 1);
		assert.equal(reasonFor(read, tally), "records_unreadable");
	}
});

// ─── Reasons ─────────────────────────────────────────────────────────────

const NOTHING_DELIVERED = {
	unreadable: 0,
	delivered: 0,
	unreadableFields: new Set<string>(),
};
const DELIVERED = { ...NOTHING_DELIVERED, delivered: 3 };

function dailyRead(): StreamRead {
	return new StreamRead([
		"steps",
		"distance",
		"lightly_active_minutes",
		"moderately_active_minutes",
		"very_active_minutes",
		"resting_heart_rate",
	]);
}

function withWalk(
	read: StreamRead,
	name: FamilyName,
	change: Partial<StreamRead["profile"]["walk"]>,
): void {
	const family = read.family(name);
	family.walk = { ...family.walk, ...change };
}

test("sleep-score columns follow trimmed header names rather than column order", async () => {
	const { readScoreRow, resolveScoreColumns } = await import("./parsers.ts");
	const columns = resolveScoreColumns([
		" overall_score ",
		"unused",
		"sleep_log_entry_id",
	]);
	assert.deepEqual(columns, { id: 2, score: 0, width: 3 });
	assert.ok(columns);
	assert.deepEqual(readScoreRow(["72", "ignored", "123"], columns), {
		kind: "value",
		key: "123",
		reading: { value: 72, unreadable: false, present: true },
	});
});

test("a duplicate score header is ambiguous even if only one spelling is padded", async () => {
	const { resolveScoreColumns } = await import("./parsers.ts");
	assert.equal(
		resolveScoreColumns([
			"overall_score",
			" overall_score ",
			"sleep_log_entry_id",
		]),
		null,
	);
});

test("reasonFor: the device beats size, size beats a cut file, a cut file beats a changed layout", () => {
	const device = dailyRead();
	withWalk(device, "steps", { oversizedFiles: 1 });
	withWalk(device, "resting_heart_rate", { deviceError: true });
	assert.equal(reasonFor(device, DELIVERED), "device_storage_unavailable");

	const profileDevice = dailyRead();
	profileDevice.profile.walk = {
		...profileDevice.profile.walk,
		deviceError: true,
	};
	assert.equal(
		reasonFor(profileDevice, DELIVERED),
		"device_storage_unavailable",
	);

	const size = dailyRead();
	withWalk(size, "steps", { interruptedFiles: 1 });
	withWalk(size, "distance", { oversizedFiles: 1 });
	assert.equal(reasonFor(size, DELIVERED), "source_limit_reached");

	const cut = dailyRead();
	withWalk(cut, "steps", { interruptedFiles: 1 });
	cut.family("distance").unplaceable = 2;
	assert.equal(reasonFor(cut, DELIVERED), "collection_interrupted");
});

test("reasonFor: one family whose every row is unreadable is a changed layout beside a readable family", () => {
	const read = dailyRead();
	read.family("steps").readable = 40;
	read.family("resting_heart_rate").valueUnreadable = 8;
	assert.equal(
		reasonFor(read, { ...DELIVERED, unreadable: 2 }),
		"export_format_changed",
	);

	// A family whose only content is shape mismatches, and one of unplaceable rows.
	const shape = new StreamRead(["exercise"]);
	withWalk(shape, "exercise", { shapeMismatch: 1 });
	assert.equal(reasonFor(shape, NOTHING_DELIVERED), "export_format_changed");
	const unplaceable = dailyRead();
	unplaceable.family("steps").readable = 4;
	unplaceable.family("lightly_active_minutes").unplaceable = 1;
	assert.equal(
		reasonFor(unplaceable, { ...DELIVERED, unreadable: 1 }),
		"export_format_changed",
	);

	// A readable row beside the bad ones keeps the layout known.
	const mixed = dailyRead();
	mixed.family("lightly_active_minutes").readable = 1;
	mixed.family("lightly_active_minutes").unplaceable = 1;
	assert.equal(
		reasonFor(mixed, { ...DELIVERED, unreadable: 1 }),
		"records_unreadable",
	);
});

test("reasonFor: a missing Profile.csv is a changed layout; an unusable zone alone is unreadable entries", () => {
	const missing = dailyRead();
	missing.zoneMissing = true;
	missing.zoneUnusable = true;
	assert.equal(reasonFor(missing, DELIVERED), "export_format_changed");

	const unusable = dailyRead();
	unusable.zoneUnusable = true;
	assert.equal(reasonFor(unusable, DELIVERED), "records_unreadable");
});

test("reasonFor: a Google-era counterpart and an unknown score header are changed layouts", () => {
	const googleEra = new StreamRead(["sleep_score", "sleep"]);
	googleEra.googleEra = true;
	assert.equal(
		reasonFor(googleEra, NOTHING_DELIVERED),
		"export_format_changed",
	);

	const header = new StreamRead(["sleep_score", "sleep"]);
	header.family("sleep_score").headerUnknown = true;
	header.family("sleep").readable = 3;
	assert.equal(reasonFor(header, DELIVERED), "export_format_changed");
});

test("reasonFor: unreadable entries beat unreadable values; duplicated members and shape mismatches are unreadable entries", () => {
	const fields = new Set(["steps"]);
	const read = dailyRead();
	read.family("steps").readable = 10;
	assert.equal(
		reasonFor(read, { ...DELIVERED, unreadable: 1, unreadableFields: fields }),
		"records_unreadable",
	);
	assert.equal(
		reasonFor(read, { ...DELIVERED, unreadableFields: fields }),
		"values_unreadable",
	);

	const duplicated = dailyRead();
	duplicated.family("steps").readable = 10;
	duplicated.family("steps").duplicateMembers = 1;
	assert.equal(reasonFor(duplicated, DELIVERED), "records_unreadable");
	const profileCopies = dailyRead();
	profileCopies.profile.duplicateMembers = 1;
	assert.equal(reasonFor(profileCopies, DELIVERED), "records_unreadable");

	const shape = new StreamRead(["exercise"]);
	shape.family("exercise").readable = 3;
	withWalk(shape, "exercise", { shapeMismatch: 1 });
	assert.equal(reasonFor(shape, DELIVERED), "records_unreadable");

	assert.equal(reasonFor(dailyRead(), DELIVERED), "covered_in_full");
	assert.equal(reasonFor(dailyRead(), NOTHING_DELIVERED), "nothing_in_range");
});

// ─── fields_unavailable ──────────────────────────────────────────────────

const SEEN_STEPS_ONLY = { objects: 5, present: new Set(["steps"]) };
const NOT_STEPS = [
	"distance_m",
	"lightly_active_minutes",
	"moderately_active_minutes",
	"very_active_minutes",
	"resting_heart_rate_bpm",
];

test("sleep-score rows of the wrong width cannot be attributed to a log", async () => {
	const { readScoreRow } = await import("./parsers.ts");
	const columns = { id: 0, score: 1, width: 3 };
	assert.deepEqual(readScoreRow(["123", "72"], columns), {
		kind: "unplaceable",
	});
	assert.equal(readScoreRow(["  "], columns), null);
});

test("an unreadable sleep score retains the log key without inventing a value", async () => {
	const { readScoreRow } = await import("./parsers.ts");
	assert.deepEqual(
		readScoreRow(["123", "unavailable"], { id: 0, score: 1, width: 2 }),
		{
			kind: "value",
			key: "123",
			reading: { value: null, unreadable: true, present: true },
		},
	);
});

test("fields_unavailable: the fields no object carried, also beside a row that could not be placed", () => {
	const read = dailyRead();
	assert.deepEqual(
		fieldsUnavailable("daily_summaries", read, SEEN_STEPS_ONLY),
		NOT_STEPS,
	);
	// A row that could not be placed beside a readable one leaves the stream
	// read in full and its layout known, so the fields are still judged.
	read.family("steps").readable = 1;
	read.family("steps").unplaceable = 1;
	assert.deepEqual(
		fieldsUnavailable("daily_summaries", read, SEEN_STEPS_ONLY),
		NOT_STEPS,
	);
	assert.deepEqual(
		fieldsUnavailable("daily_summaries", dailyRead(), {
			objects: 0,
			present: new Set(),
		}),
		[],
		"nothing read, nothing to judge by",
	);
});

test("fields_unavailable: empty when any part of the stream went unread or its layout changed", () => {
	const cases: readonly (readonly [string, (read: StreamRead) => void])[] = [
		["interrupted", (read) => withWalk(read, "steps", { interruptedFiles: 1 })],
		["oversized", (read) => withWalk(read, "distance", { oversizedFiles: 1 })],
		["device", (read) => withWalk(read, "steps", { deviceError: true })],
		["duplicated", (read) => (read.family("steps").duplicateMembers = 1)],
		["profile copies", (read) => (read.profile.duplicateMembers = 1)],
		[
			"profile cut",
			(read) =>
				(read.profile.walk = { ...read.profile.walk, interruptedFiles: 1 }),
		],
		["shape", (read) => withWalk(read, "steps", { shapeMismatch: 1 })],
		["no zone", (read) => (read.zoneUnusable = true)],
	];
	for (const [label, spoil] of cases) {
		const read = dailyRead();
		spoil(read);
		assert.deepEqual(
			fieldsUnavailable("daily_summaries", read, SEEN_STEPS_ONLY),
			[],
			label,
		);
	}
	const header = new StreamRead(["sleep_score", "sleep"]);
	header.family("sleep_score").headerUnknown = true;
	assert.deepEqual(
		fieldsUnavailable("sleep", header, { objects: 3, present: new Set() }),
		[],
	);
	const googleEra = dailyRead();
	googleEra.googleEra = true;
	assert.deepEqual(
		fieldsUnavailable("daily_summaries", googleEra, SEEN_STEPS_ONLY),
		[],
		"a changed layout names nothing",
	);
	const unplacedOnly = dailyRead();
	unplacedOnly.family("resting_heart_rate").unplaceable = 1;
	assert.deepEqual(
		fieldsUnavailable("daily_summaries", unplacedOnly, SEEN_STEPS_ONLY),
		[],
		"a family none of whose rows could be placed has changed layout",
	);
});

// ─── The day taint, member by member ─────────────────────────────────────

const EXPORT_PLUS_ONE = "2026-09-21";

function member(
	nameDate: string,
	tainted = false,
	days: readonly string[] = [],
): MemberTaint {
	return { nameDate, tainted, days: new Set(days) };
}

/** A daily family's members, all clean unless given, and its duplicated name dates. */
function family(
	members: readonly MemberTaint[],
	duplicated: readonly string[] = [],
): readonly MemberTaint[] {
	return [...members, ...duplicated.map((nameDate) => member(nameDate, true))];
}

/** Every daily family read in full: two steps members, one member of each other family. */
function cleanFamilies(): Map<DailyFamily, readonly MemberTaint[]> {
	return new Map<DailyFamily, readonly MemberTaint[]>([
		["steps", family([member("2026-04-04"), member("2026-04-05")])],
		["distance", family([member("2026-04-04")])],
		["lightly_active_minutes", family([member("2026-04-03")])],
		["moderately_active_minutes", family([member("2026-04-03")])],
		["very_active_minutes", family([member("2026-04-03")])],
		["resting_heart_rate", family([member("2026-04-03")])],
	]);
}

function taintOf(
	taint: ReadonlyMap<DailyField, DayTaint>,
	field: DailyField,
): { days: string[]; spans: DayTaint["spans"] } {
	const found = taint.get(field);
	assert.ok(found, field);
	return { days: [...found.days].sort(), spans: found.spans };
}

const UNTAINTED = { days: [], spans: [] };
const ONE_ROW_FIELDS: readonly (readonly [DailyFamily, DailyField])[] = [
	["lightly_active_minutes", "lightly_active_minutes"],
	["moderately_active_minutes", "moderately_active_minutes"],
	["very_active_minutes", "very_active_minutes"],
	["resting_heart_rate", "resting_heart_rate_bpm"],
];

test("day taint: every family read in full taints nothing", () => {
	const taint = dailyTaint(cleanFamilies(), true, EXPORTED_AT);
	for (const field of [
		"steps",
		"distance_m",
		"lightly_active_minutes",
		"moderately_active_minutes",
		"very_active_minutes",
		"resting_heart_rate_bpm",
	] as const) {
		assert.deepEqual(taintOf(taint, field), UNTAINTED, field);
	}
});

test("day taint: the members a device error in distance left unread taint distance_m and every later family, not steps", () => {
	const families = cleanFamilies();
	families.set(
		"distance",
		family([member("2026-04-04", true), member("2026-05-05", true)]),
	);
	for (const [key] of ONE_ROW_FIELDS) {
		families.set(
			key,
			family([member("2026-04-03", true), member("2026-05-03", true)]),
		);
	}
	const taint = dailyTaint(families, true, EXPORTED_AT);
	assert.deepEqual(taintOf(taint, "steps"), UNTAINTED);
	assert.deepEqual(taintOf(taint, "distance_m"), {
		days: [],
		spans: [
			{ from: "2026-04-03", to: "2026-05-05" },
			{ from: "2026-05-04", to: EXPORT_PLUS_ONE },
		],
	});
	for (const [, field] of ONE_ROW_FIELDS) {
		assert.deepEqual(
			taintOf(taint, field),
			{
				days: [],
				spans: [
					{ from: "2026-04-02", to: "2026-05-03" },
					{ from: "2026-05-02", to: EXPORT_PLUS_ONE },
				],
			},
			field,
		);
	}
});

test("day taint: a duplicated steps member taints steps over its own span only", () => {
	const families = cleanFamilies();
	families.set("steps", family([member("2026-04-04")], ["2026-04-05"]));
	const taint = dailyTaint(families, true, EXPORTED_AT);
	assert.deepEqual(taintOf(taint, "steps"), {
		days: [],
		spans: [{ from: "2026-04-04", to: EXPORT_PLUS_ONE }],
	});
	assert.deepEqual(taintOf(taint, "distance_m"), UNTAINTED);

	// Between two read members, the span ends at the next member's name date.
	families.set(
		"steps",
		family([member("2026-04-04"), member("2026-06-04")], ["2026-05-05"]),
	);
	assert.deepEqual(
		taintOf(dailyTaint(families, true, EXPORTED_AT), "steps").spans,
		[{ from: "2026-05-04", to: "2026-06-04" }],
	);
});

test("day taint: a tainted member taints its own days and span, not the next member's", () => {
	const families = cleanFamilies();
	families.set(
		"lightly_active_minutes",
		family([
			member("2026-04-03", true, ["2026-04-03", "2026-04-04"]),
			member("2026-05-03", false, ["2026-05-03"]),
		]),
	);
	const taint = dailyTaint(families, true, EXPORTED_AT);
	assert.deepEqual(taintOf(taint, "lightly_active_minutes"), {
		days: ["2026-04-03", "2026-04-04"],
		spans: [{ from: "2026-04-02", to: "2026-05-03" }],
	});
	assert.deepEqual(taintOf(taint, "moderately_active_minutes"), UNTAINTED);
});

test("day taint: a tainted steps member taints the days it placed rows on and its span, also with no export date", () => {
	const families = cleanFamilies();
	families.set(
		"steps",
		family([
			member("2026-04-04", true, ["2026-04-03", "2026-04-04"]),
			member("2026-04-05"),
		]),
	);
	assert.deepEqual(taintOf(dailyTaint(families, true, null), "steps"), {
		days: ["2026-04-03", "2026-04-04"],
		spans: [{ from: "2026-04-03", to: "2026-04-05" }],
	});
});

test("day taint: with no usable zone, steps and distance_m are tainted over the whole history when their family has a member", () => {
	const both = dailyTaint(cleanFamilies(), false, EXPORTED_AT);
	assert.equal(both.get("steps"), WHOLE_HISTORY);
	assert.equal(both.get("distance_m"), WHOLE_HISTORY);
	assert.deepEqual(taintOf(both, "lightly_active_minutes"), UNTAINTED);

	const stepsOnly = cleanFamilies();
	stepsOnly.set("distance", family([]));
	const taint = dailyTaint(stepsOnly, false, EXPORTED_AT);
	assert.equal(taint.get("steps"), WHOLE_HISTORY);
	assert.deepEqual(taintOf(taint, "distance_m"), UNTAINTED);

	// A family whose only member is duplicated still has a member.
	const copiesOnly = cleanFamilies();
	copiesOnly.set("distance", family([], ["2026-04-04"]));
	assert.equal(
		dailyTaint(copiesOnly, false, EXPORTED_AT).get("distance_m"),
		WHOLE_HISTORY,
	);
});

test("consentTimeField: a UTC start for activities, the date for the daily streams, as the runtime reads the manifest", () => {
	const runtime = consentTimeFieldResolver("fitbit");
	for (const [stream, expected] of [
		["activities", { field: "start_time", format: "date-time" }],
		["daily_summaries", { field: "date", format: "date" }],
		["sleep", { field: "date", format: "date" }],
	] as const) {
		assert.deepEqual(consentTimeField(stream), expected);
		assert.deepEqual(
			runtime(stream),
			expected,
			`${stream}: the manifest agrees`,
		);
	}
	assert.throws(() => new StreamRead(["exercise"]).family("sleep"), RangeError);
});

test("owner progress distinguishes an empty import from a completed import", () => {
	assert.equal(
		coverageMessage("daily_summaries", "empty", 0),
		"Fitbit daily summaries: none imported.",
	);
	assert.equal(
		coverageMessage("sleep", "complete", 2),
		"Fitbit sleep logs: 2 imported.",
	);
});

test("owner progress reports a partial import without hiding saved records", () => {
	assert.equal(
		coverageMessage("activities", "partial", 2),
		"Fitbit activities: 2 imported; some could not be read.",
	);
});

// ─── A delivered month missing from a later export ───────────────────────

/** One import of `members` under a Takeout stamp, for the given scopes and saved state. */
async function importMembers(
	members: readonly ZipMember[],
	scopes: readonly StreamScope[],
	state: Record<string, unknown> = {},
	stamp?: string,
): Promise<Fake> {
	const dir = mkdtempSync(join(TEMP, "export-"));
	writeZip(join(dir, partName(1, 1, stamp)), members);
	process.env.FITBIT_EXPORT_DIR = dir;
	const fake = fakeContext(scopes, undefined, state);
	await collectFitbit(fake.ctx);
	return fake;
}

const PROFILE_UTC: ZipMember = {
	name: profileMember(),
	data: csv([["timezone"], ["UTC"]], "\r\n"),
};

/** A steps member named for `nameDate` holding one minute on each of `days` (MM/DD/26). */
function stepsMember(nameDate: string, days: readonly string[]): ZipMember {
	return jsonMember(
		`steps-${nameDate}.json`,
		days.map((day) => minute(`${day}/26 12:00:00`, "100")),
	);
}

/** A lightly-active member holding one row on each of `days` (MM/DD/26). */
function lightlyMember(days: readonly string[]): ZipMember {
	return jsonMember(
		"lightly_active_minutes-2026-01-01.json",
		days.map((day) => dailyRow(`${day}/26 00:00:00`, "10")),
	);
}

const DAILY: readonly StreamScope[] = [{ name: "daily_summaries" }];

/** A saved place: January and March 15, and seven February days. */
const SAVED_STEPS: Record<string, unknown> = {
	daily_summaries: {
		exported_at: "2026-08-01T00:00:00.000Z",
		daily_months: {
			steps: {
				"2026-01": 1 << 14,
				"2026-02": 0x7f << 14,
				"2026-03": 1 << 14,
			},
		},
	},
};

function dailyDates(fake: Fake): unknown[] {
	return fake.records.map((r) => r.data.date);
}

test("a delivered month missing from a later export withholds those days and reports partial, naming the month and kind", async () => {
	const fake = await importMembers(
		[
			PROFILE_UTC,
			stepsMember("2026-01-01", ["01/15"]),
			stepsMember("2026-03-01", ["03/15"]),
			lightlyMember(["01/15", "02/15", "03/15"]),
		],
		DAILY,
		SAVED_STEPS,
	);
	// February is not emitted at all: a null steps would replace the stored
	// February record, so the day is held back instead.
	assert.deepEqual(dailyDates(fake), ["2026-01-15", "2026-03-15"]);
	const coverage = coverageOf(fake, "daily_summaries");
	assert.equal(coverage.status, "partial");
	assert.equal(coverage.reason, "export_format_changed");
	assert.equal(coverage.fields_unreadable, "steps");
	const skip = fake.messages.find((m) => m.type === "SKIP_RESULT");
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.match(skip.message, /missing steps for February 2026/);
	assert.equal(
		(skip.diagnostics as { file_missing?: number } | undefined)?.file_missing,
		1,
	);
	assert.deepEqual(skip.recovery_hint, {
		action: "manual_action_required",
		retryable: false,
	});
	// Stage a candidate for the otherwise readable missing-only import.
	// Hosts that discard skipped-stream checkpoints retain SAVED_STEPS.
	assert.deepEqual(dailyCursor(fake), {
		exported_at: EXPORTED_AT,
		daily_months: {
			steps: { "2026-01": 1 << 14, "2026-02": 0x7f << 14, "2026-03": 1 << 14 },
			lightly_active_minutes: { "2026-01": 1 << 14, "2026-02": 1 << 14, "2026-03": 1 << 14 },
		},
	});
});

test("a month never delivered is sent as it is, and without a saved place the import works as today", async () => {
	const fake = await importMembers(
		[
			PROFILE_UTC,
			stepsMember("2026-01-01", ["01/15"]),
			stepsMember("2026-03-01", ["03/15"]),
			lightlyMember(["01/15", "02/15", "03/15"]),
		],
		DAILY,
	);
	assert.deepEqual(dailyDates(fake), [
		"2026-01-15",
		"2026-02-15",
		"2026-03-15",
	]);
	assert.equal(coverageOf(fake, "daily_summaries").status, "complete");
	assert.equal(
		fake.messages.some((m) => m.type === "SKIP_RESULT"),
		false,
	);
});

test("the same export again, with its delivered months saved, is complete", async () => {
	const fake = await importMembers(
		[
			PROFILE_UTC,
			stepsMember("2026-01-01", ["01/15"]),
			stepsMember("2026-02-01", ["02/15", "02/16", "02/17", "02/18", "02/19", "02/20", "02/21"]),
			stepsMember("2026-03-01", ["03/15"]),
			lightlyMember(["01/15", "02/15", "03/15"]),
		],
		DAILY,
		SAVED_STEPS,
	);
	assert.deepEqual(dailyDates(fake), [
		"2026-01-15",
		"2026-02-15",
		"2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-21",
		"2026-03-15",
	]);
	assert.equal(coverageOf(fake, "daily_summaries").status, "complete");
});

test("a missing delivered month outside the requested window does not spoil the window", async () => {
	const fake = await importMembers(
		[
			PROFILE_UTC,
			stepsMember("2026-01-01", ["01/15"]),
			stepsMember("2026-03-01", ["03/15"]),
			lightlyMember(["01/15", "02/15", "03/15"]),
		],
		[{ name: "daily_summaries", time_range: { since: "2026-03-01" } }],
		SAVED_STEPS,
	);
	assert.deepEqual(dailyDates(fake), ["2026-03-15"]);
	assert.equal(coverageOf(fake, "daily_summaries").status, "complete");
	assert.equal(coverageOf(fake, "daily_summaries").reason, "covered_in_full");
});

test("without a saved place nothing fires for a month no family covers, the first or last month, a family that ends, or a small export", async () => {
	const cases: readonly (readonly [string, readonly ZipMember[], unknown[]])[] =
		[
			// No device in February: no family has a February reading.
			[
				"no device that month",
				[
					PROFILE_UTC,
					stepsMember("2026-01-01", ["01/15"]),
					stepsMember("2026-03-01", ["03/15"]),
					lightlyMember(["01/15", "03/15"]),
				],
				["2026-01-15", "2026-03-15"],
			],
			// Steps begin in March; February is before its first member.
			[
				"first month",
				[
					PROFILE_UTC,
					stepsMember("2026-03-01", ["03/15"]),
					lightlyMember(["02/15", "03/15"]),
				],
				["2026-02-15", "2026-03-15"],
			],
			// Steps end in January; with no saved place February is sent as today.
			[
				"family ends",
				[
					PROFILE_UTC,
					stepsMember("2026-01-01", ["01/15"]),
					lightlyMember(["01/15", "02/15", "03/15"]),
				],
				["2026-01-15", "2026-02-15", "2026-03-15"],
			],
			// A small export: one member each, nothing bracketed.
			[
				"small export",
				[
					PROFILE_UTC,
					stepsMember("2026-01-01", ["01/15"]),
					lightlyMember(["01/15"]),
				],
				["2026-01-15"],
			],
		];
	for (const [label, members, dates] of cases) {
		const fake = await importMembers(members, DAILY);
		assert.deepEqual(dailyDates(fake), dates, label);
		assert.equal(coverageOf(fake, "daily_summaries").status, "complete", label);
		assert.equal(
			coverageOf(fake, "daily_summaries").reason,
			"covered_in_full",
			label,
		);
		assert.equal(
			fake.messages.some((m) => m.type === "SKIP_RESULT"),
			false,
			label,
		);
	}
});

// ─── An older export after a newer one ───────────────────────────────────

const ACTIVITIES: readonly StreamScope[] = [{ name: "activities" }];

function exerciseMembers(): ZipMember[] {
	return [jsonMember("exercise-0.json", [exercise()])];
}

test("a clean import saves the export time as the stream's position", async () => {
	const fake = await importMembers(exerciseMembers(), ACTIVITIES);
	assert.equal(fake.records.length, 1);
	const state = fake.messages.find((m) => m.type === "STATE");
	assert.ok(state && state.type === "STATE");
	assert.equal(state.stream, "activities");
	assert.deepEqual(state.cursor, { exported_at: EXPORTED_AT });
});

test("importing an older export after a newer one is refused and stores nothing", async () => {
	const fake = await importMembers(
		exerciseMembers(),
		ACTIVITIES,
		{ activities: { exported_at: EXPORTED_AT } },
		"20260820T081500Z",
	);
	assert.deepEqual(fake.records, []);
	const coverage = coverageOf(fake, "activities");
	assert.equal(coverage.status, "empty");
	assert.equal(coverage.reason, "older_export");
	const skip = fake.messages.find((m) => m.type === "SKIP_RESULT");
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.equal(skip.reason, "older_export");
	assert.match(skip.message, /older than the newest export already imported/);
	assert.match(skip.message, /newer export/);
});

test("two exports of the same day are compared by the full time; the same export again is allowed", async () => {
	const earlierSameDay = await importMembers(exerciseMembers(), ACTIVITIES, {
		activities: { exported_at: "2026-09-20T09:00:00.000Z" },
	});
	assert.deepEqual(earlierSameDay.records, [], "08:15 is older than 09:00");

	const sameAgain = await importMembers(exerciseMembers(), ACTIVITIES, {
		activities: { exported_at: EXPORTED_AT },
	});
	assert.equal(sameAgain.records.length, 1, "the same export again");
	assert.equal(coverageOf(sameAgain, "activities").status, "complete");
});

test("a clean daily import saves the delivered months of each kind, growing by months not days", async () => {
	const january = Array.from(
		{ length: 28 },
		(_, i) => `01/${String(i + 1).padStart(2, "0")}`,
	);
	const fake = await importMembers(
		[PROFILE_UTC, stepsMember("2026-01-01", january), lightlyMember(january)],
		DAILY,
	);
	assert.equal(coverageOf(fake, "daily_summaries").status, "complete");
	const state = fake.messages.find((m) => m.type === "STATE");
	assert.ok(state && state.type === "STATE");
	const cursor = dailyCursor(fake);
	assert.equal(cursor.exported_at, EXPORTED_AT);
	assert.deepEqual(cursor.daily_months.steps, { "2026-01": (1 << 28) - 1 });
	assert.deepEqual(cursor.daily_months.lightly_active_minutes, { "2026-01": (1 << 28) - 1 });
});

test("stopped at any write, the saved place does not move", async () => {
	const members = [
		PROFILE_UTC,
		stepsMember("2026-01-01", ["01/15"]),
		lightlyMember(["01/15"]),
	];
	const clean = await importMembers(members, DAILY);
	const writes = clean.messages.length + clean.records.length;
	assert.ok(
		clean.messages.some((m) => m.type === "STATE"),
		"the clean run saves a place",
	);
	for (let stopAt = 1; stopAt <= writes; stopAt += 1) {
		const dir = mkdtempSync(join(TEMP, "export-"));
		writeZip(join(dir, partName(1, 1)), members);
		process.env.FITBIT_EXPORT_DIR = dir;
		const fake = fakeContext(DAILY);
		let count = 0;
		const emit = fake.ctx.emit.bind(fake.ctx);
		const emitRecord = fake.ctx.emitRecord.bind(fake.ctx);
		fake.ctx.emit = (message) => {
			count += 1;
			if (count === stopAt) {
				return Promise.reject(new Error("stopped"));
			}
			return emit(message);
		};
		fake.ctx.emitRecord = (stream, data) => {
			count += 1;
			if (count === stopAt) {
				return Promise.reject(new Error("stopped"));
			}
			return emitRecord(stream, data);
		};
		await assert.rejects(collectFitbit(fake.ctx), /stopped/, `write ${stopAt}`);
		assert.equal(
			fake.messages.some((m) => m.type === "STATE"),
			false,
			`no STATE when stopped at write ${stopAt}`,
		);
	}
});

test("a full refresh, starting without a saved place, takes an older export", async () => {
	const fake = await importMembers(
		exerciseMembers(),
		ACTIVITIES,
		{},
		"20260820T081500Z",
	);
	assert.equal(fake.records.length, 1);
	assert.equal(coverageOf(fake, "activities").status, "complete");
});

test("the connector description says what is deleted in Fitbit stays here", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as { streams: { name: string; description: string }[] };
	const daily = manifest.streams.find(
		(stream) => stream.name === "daily_summaries",
	);
	assert.match(
		daily?.description ?? "",
		/What you delete in Fitbit stays here\./,
	);
});

test("a day the watch was not worn does not make every later import partial", async () => {
	const members = (extra: readonly string[]) => [
		PROFILE_UTC,
		stepsMember("2026-01-01", ["01/10", "01/11", "01/13", ...extra]),
		lightlyMember(["01/10", "01/11", "01/12", "01/13", ...extra]),
	];
	const first = await importMembers(members([]), DAILY);
	assert.equal(coverageOf(first, "daily_summaries").status, "complete");
	const saved = first.messages.find((m) => m.type === "STATE");
	assert.ok(saved && saved.type === "STATE");
	const later = await importMembers(members(["01/14"]), DAILY, {
		daily_summaries: saved.cursor,
	});
	assert.equal(coverageOf(later, "daily_summaries").status, "complete");
	assert.ok(dailyDates(later).includes("2026-01-12"));
	assert.equal(later.messages.some((m) => m.type === "STATE"), true);
});

/** The proposed cursor; actual host acceptance is checked in random-syncs. */
function dailyCursor(fake: Fake) {
	const state = fake.messages.find((m) => m.type === "STATE");
	assert.ok(state && state.type === "STATE");
	return state.cursor as { exported_at: string; daily_months: Record<string, Record<string, number>> };
}

const janDays = (first: number, last: number) =>
	Array.from({ length: last - first + 1 }, (_, i) => `01/${String(first + i).padStart(2, "0")}`);
const dailyMembers = (steps: string[], lightly: string[] = janDays(1, 15)) =>
	[PROFILE_UTC, stepsMember("2026-01-01", steps), lightlyMember(lightly)];

test("sparse resting rate rows never invent absent readings, and day 31 is one valid bit", async () => {
	const days = ["01/01", "01/09", "01/31"];
	const members = [
		PROFILE_UTC,
		lightlyMember(janDays(1, 31)),
		jsonMember("resting_heart_rate-2026-01-01.json",
			days.map(day => restingRow(`${day}/26 00:00:00`, { value: 61, error: 4 }))),
	];
	const first = await importMembers(members, DAILY);
	assert.equal(dailyCursor(first).daily_months.resting_heart_rate?.["2026-01"], (1 << 30) | (1 << 8) | 1);
	const repeat = await importMembers(members, DAILY, { daily_summaries: dailyCursor(first) });
	assert.equal(coverageOf(repeat, "daily_summaries").status, "complete");
	assert.equal(repeat.records.length, 31);
	assert.equal(repeat.records.find(r => r.data.date === "2026-01-02")?.data.resting_heart_rate_bpm, null);
});

test("six missing days are withheld quietly; seven are reported for that kind", async () => {
	const first = await importMembers(dailyMembers(janDays(1, 15)), DAILY);
	const saved = { daily_summaries: dailyCursor(first) };
	const six = await importMembers(dailyMembers(janDays(7, 15)), DAILY, saved, "20260921T081500Z");
	assert.equal(coverageOf(six, "daily_summaries").status, "complete");
	assert.deepEqual(dailyDates(six), janDays(7, 15).map(d => "2026-01-" + d.slice(3)));
	assert.equal(six.messages.some(m => m.type === "SKIP_RESULT"), false);
	assert.equal(dailyCursor(six).daily_months.steps?.["2026-01"], (1 << 15) - 1);
	assert.equal(dailyCursor(six).exported_at, "2026-09-21T08:15:00.000Z");

	const seven = await importMembers(dailyMembers(janDays(8, 15)), DAILY, saved, "20260922T081500Z");
	assert.equal(coverageOf(seven, "daily_summaries").status, "partial");
	assert.deepEqual(dailyDates(seven), janDays(8, 15).map(d => "2026-01-" + d.slice(3)));
	assert.equal(coverageOf(seven, "daily_summaries").fields_unreadable, "steps");
	const notice = seven.messages.find(m => m.type === "SKIP_RESULT");
	assert.ok(notice && notice.type === "SKIP_RESULT");
	assert.match(notice.message, /missing steps for January 2026/);
	assert.equal(dailyCursor(seven).daily_months.steps?.["2026-01"], (1 << 15) - 1);
	assert.equal(dailyCursor(seven).exported_at, "2026-09-22T08:15:00.000Z");
});

test("a shifted profile timezone holds an old edge day quietly and adds the new day", async () => {
	const minutes = jsonMember("steps-2026-01-01.json", [
		minute("01/10/26 01:00:00", "100"),
		minute("01/11/26 12:00:00", "100"),
	]);
	const first = await importMembers([PROFILE_UTC, minutes, lightlyMember(janDays(9, 11))], DAILY);
	const zone = { name: profileMember(), data: csv([["timezone"], ["America/Los_Angeles"]], "\r\n") };
	const second = await importMembers([zone, minutes, lightlyMember(janDays(9, 11))], DAILY, { daily_summaries: dailyCursor(first) });
	assert.equal(coverageOf(second, "daily_summaries").status, "complete");
	assert.deepEqual(dailyDates(second), ["2026-01-09", "2026-01-11"]);
	assert.equal(dailyCursor(second).daily_months.steps?.["2026-01"], (1 << 8) | (1 << 9) | (1 << 10));
});

test("missing-only candidate retains earlier days and adds new days; old export is refused if candidate was kept", async () => {
	const first = await importMembers(dailyMembers(janDays(1, 15)), DAILY);
	const second = await importMembers(dailyMembers(janDays(8, 16), janDays(1, 16)), DAILY, { daily_summaries: dailyCursor(first) }, "20260921T081500Z");
	assert.equal(coverageOf(second, "daily_summaries").status, "partial");
	const third = await importMembers(dailyMembers(janDays(1, 9), janDays(1, 17)), DAILY, { daily_summaries: dailyCursor(second) }, "20260922T081500Z");
	assert.equal(coverageOf(third, "daily_summaries").status, "partial");
	assert.equal(dailyCursor(third).daily_months.steps?.["2026-01"], (1 << 16) - 1);
	const older = await importMembers(dailyMembers(janDays(1, 15)), DAILY, { daily_summaries: dailyCursor(third) }, "20260921T091500Z");
	assert.equal(coverageOf(older, "daily_summaries").reason, "older_export");
	assert.equal(older.records.length, 0);
	assert.equal(older.messages.some(m => m.type === "STATE"), false);
});

test("missing days alongside an unreadable value or bounded period save no cursor", async () => {
	const first = await importMembers(dailyMembers(janDays(1, 15)), DAILY);
	const saved = { daily_summaries: dailyCursor(first) };
	const invalid = jsonMember("distance-2026-01-01.json", [minute("01/01/26 12:00:00", "bad"), minute("01/08/26 12:00:00", "12")]);
	const bad = await importMembers([...dailyMembers(janDays(8, 15)), invalid], DAILY, saved);
	assert.equal(bad.messages.some(m => m.type === "STATE"), false);
	const bounded = await importMembers(dailyMembers(janDays(8, 15)), [{ name: "daily_summaries", time_range: { since: "2026-01-01" } }], saved);
	assert.equal(bounded.messages.some(m => m.type === "STATE"), false);
});

// ─── A stream that was left out ──────────────────────────────────────────

test("a doubled file that holds only left-out data does not refuse the upload; two folders always do", async () => {
	const rows = canonicalRows();
	const sleepOnly = (root?: string) =>
		jsonMember("sleep-2026-03-14.json", rows.sleep, root);
	/** One import of an export in parts, each part under its own middle number. */
	const run = async (
		streams: readonly string[],
		...parts: (readonly ZipMember[])[]
	) => {
		const dir = mkdtempSync(join(TEMP, "export-"));
		for (const [index, members] of parts.entries()) {
			writeZip(join(dir, partName(1, index + 1)), members);
		}
		process.env.FITBIT_EXPORT_DIR = dir;
		const fake = fakeContext(streams.map((name) => ({ name })));
		await collectFitbit(fake.ctx);
		return fake;
	};
	const refusals = (fake: Fake) =>
		fake.messages.flatMap((message) =>
			message.type === "SKIP_RESULT" && message.reason === "source_unreadable"
				? [message.stream]
				: [],
		);
	const secondRoot = [
		[...canonicalMembers(), sleepOnly("Copy/Takeout/Fitbit/")],
	];
	const doubled = [canonicalMembers(), [sleepOnly()]];
	const doubledScore = [
		canonicalMembers(),
		[{ name: sleepScoreMember(), data: scoreCsv() }],
	];
	const doubledProfile = [
		canonicalMembers(),
		[{ name: profileMember(), data: profileCsv() }],
	];
	const all = ["activities", "daily_summaries", "sleep"];
	const notSleep = ["activities", "daily_summaries"];

	for (const [streams, parts] of [
		[notSleep, doubled],
		[notSleep, doubledScore],
		[["activities", "sleep"], doubledProfile],
	] as const) {
		const fake = await run(streams, ...parts);
		assert.deepEqual(refusals(fake), [], streams.join());
		assert.deepEqual(
			fake.records,
			(await run(streams, canonicalMembers())).records,
		);
	}

	for (const [streams, parts] of [
		[all, doubled],
		[all, doubledScore],
		[all, doubledProfile],
		[["sleep"], doubled],
		[["daily_summaries"], doubledProfile],
	] as const) {
		assert.deepEqual(refusals(await run(streams, ...parts)), [...streams]);
	}

	// Another folder may be another person's export, whatever is asked.
	for (const streams of [
		all,
		notSleep,
		["activities", "sleep"],
		["daily_summaries", "sleep"],
		["activities"],
		["daily_summaries"],
		["sleep"],
	]) {
		assert.deepEqual(
			refusals(await run(streams, ...secondRoot)),
			streams,
			streams.join(),
		);
	}
});
