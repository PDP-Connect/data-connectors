// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end tests for the Strava export connector, driven through the real
 * connector protocol as a subprocess.
 *
 * The tests cover activity records, import failures, and cursor behavior.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import {
	runConnectorProtocolSubprocess,
	savedPosition,
} from "../../packages/polyfill-connectors/src/test-harness.ts";

const ENTRYPOINT = connectorEntrypoint("strava");

/** Header in export order, including both repeated columns. */
const HEADER =
	"Activity ID,Activity Date,Activity Name,Activity Type,Activity Description," +
	"Elapsed Time,Distance,Max Heart Rate,Relative Effort,Activity Gear,Filename," +
	"Athlete Weight,Bike Weight,Elapsed Time,Moving Time,Distance," +
	"Average Heart Rate,Elevation Gain,Calories";

/** display Elapsed=48:10, display Distance=5.04 mi; canonical 2890 s, 8111.2 m. */
const ROW_RUN =
	'11385479490,"May 20, 2024, 1:05:32 PM","Parkrun with Dad",Run,"felt great",' +
	'48:10,5.04,178,62,"Brooks Ghost 15",activities/1.fit.gz,' +
	"72.5,,2890,2710,8111.2,152.3,64.2,612";

const ROW_RIDE =
	'11385479491,"2024-06-01T06:00:00Z","Commute",Ride,,' +
	"35:00,9.3,,,,activities/2.fit.gz,,9.1,2100,2000,14967.0,,31.0,";

function makeStoredZip(
	entries: readonly { name: string; data: Buffer; madeAt?: string }[],
): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = Buffer.from(entry.name, "utf8");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04_03_4b_50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt32LE(entry.data.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		localParts.push(local, name, entry.data);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02_01_4b_50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		if (entry.madeAt) {
			const [y = 0, m = 0, d = 0, hour = 0, min = 0] = entry.madeAt
				.split(/\D/)
				.map(Number);
			central.writeUInt16LE((hour << 11) | (min << 5), 12);
			central.writeUInt16LE(((y - 1980) << 9) | (m << 5) | d, 14);
		}
		central.writeUInt32LE(entry.data.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		centralParts.push(central, name);
		offset += local.length + name.length + entry.data.length;
	}
	const central = Buffer.concat(centralParts);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06_05_4b_50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...localParts, central, end]);
}

async function withImportDir(
	files: Record<string, string | Buffer>,
	body: (dir: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "strava-export-"));
	try {
		await Promise.all(
			Object.entries(files).map(([name, content]) =>
				writeFile(join(dir, name), content, "utf8"),
			),
		);
		await body(dir);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

async function run(
	dir: string,
	state?: Record<string, unknown>,
	timeRange?: { since?: string; until?: string },
	allowFailedDone = false,
) {
	return await runConnectorProtocolSubprocess({
		allowFailedDone,
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			STRAVA_EXPORT_DIR: dir,
			TZ: "UTC",
		},
		start: {
			scope: {
				streams: [
					{
						name: "activities",
						...(timeRange ? { time_range: timeRange } : {}),
					},
				],
			},
			...(state ? { state } : {}),
			type: "START",
		},
	});
}

async function runFullRefresh(dir: string, state?: Record<string, unknown>) {
	return await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			STRAVA_EXPORT_DIR: dir,
			TZ: "UTC",
		},
		start: {
			collection_mode: "full_refresh",
			scope: {
				streams: [{ name: "activities" }],
			},
			...(state ? { state } : {}),
			type: "START",
		},
	});
}

function recordsOf(result: { messages?: unknown[] }, stream: string) {
	const messages = (result.messages ?? []) as Array<Record<string, unknown>>;
	return messages
		.filter((m) => m.type === "RECORD" && m.stream === stream)
		.map((m) => m.data as Record<string, unknown>);
}

function messagesOf(result: { messages?: unknown[] }, type: string) {
	const messages = (result.messages ?? []) as Array<Record<string, unknown>>;
	return messages.filter((m) => m.type === type);
}

test("a normal export emits activities in canonical units", async () => {
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${ROW_RIDE}\n` },
		async (dir) => {
			const result = await run(dir);
			const activities = recordsOf(result, "activities");
			assert.equal(activities.length, 2);

			const run1 = activities.find((a) => a.id === "11385479490");
			assert.ok(run1);
			// The whole duplicate-header argument, end to end: 8111.2 metres, not 5.04.
			assert.equal(run1.distance_m, 8111.2);
			assert.equal(run1.elapsed_time_s, 2890);
			assert.equal(run1.moving_time_s, 2710);
			assert.equal(run1.calories_kcal, 612);
			assert.equal(run1.gear, "Brooks Ghost 15");
			assert.equal(run1.activity_type, "Run");
			// Strava's own rendering states no zone, so the basis must say so.
			assert.equal(run1.start_time, "2024-05-20T13:05:32");
			assert.equal(run1.start_date, "2024-05-20");
			assert.equal(run1.start_time_basis, "unknown");
			// The ISO row keeps the offset branch covered end to end.
			const ride0 = activities.find((a) => a.id === "11385479491");
			assert.equal(ride0?.start_time_basis, "utc");
			assert.equal(run1.freshness, "snapshot");
			assert.ok("exported_at" in run1);

			// Excluded at the schema, so excluded from the wire.
			for (const forbidden of [
				"name",
				"description",
				"athlete_weight",
				"start_latlng",
				"map_polyline",
			]) {
				assert.ok(!(forbidden in run1), `${forbidden} must not reach a reader`);
			}

			// Absence is not zero: the ride had no heart-rate strap and no calories.
			const ride = activities.find((a) => a.id === "11385479491");
			assert.ok(ride);
			assert.equal(ride.average_heartrate, null);
			assert.equal(ride.calories_kcal, null);
		},
	);
});

test("a thin export reports unavailable metrics and its covered window", async () => {
	const header =
		"Activity ID,Activity Date,Activity Type,Distance,Elapsed Time";
	const row = "11385479490,2024-05-20T13:05:32Z,Run,8111.2,2890";
	await withImportDir(
		{ "activities.csv": `${header}\n${row}\n` },
		async (dir) => {
			const result = await run(dir);
			const activity = recordsOf(result, "activities")[0];
			assert.ok(activity);
			assert.equal(activity.calories_kcal, null);
			assert.equal(activity.gear, null);

			// The subprocess writes diagnostics to stderr; read the coverage line there.
			const coverageLine = result.stderr
				.split("\n")
				.find((line) => line.startsWith("[strava-diagnostic] coverage "));
			assert.ok(
				coverageLine,
				"successful imports log a redacted coverage summary",
			);
			const coverage = JSON.parse(
				coverageLine.slice("[strava-diagnostic] coverage ".length),
			) as Record<string, string>;
			assert.equal(coverage.status, "partial");
			assert.match(coverage.fields_unavailable ?? "", /^calories_kcal,gear,/);
			assert.equal(coverage.window_requested_from, "none");
			assert.equal(coverage.window_requested_to, "none");
			assert.equal(coverage.window_covered_from, "2024-05-20T13:05:32Z");
			assert.equal(coverage.window_covered_to, "2024-05-20T13:05:32Z");
			assert.doesNotMatch(coverageLine, /Parkrun|11385479490/);

			const progress = messagesOf(result, "PROGRESS");
			assertUserFacingProgress(progress);
			assert.deepEqual(
				progress.map((message) => message.message),
				[
					"Reading your Strava activities",
					"Finished Strava activities: 1 saved; some details were not in your export",
				],
			);
		},
	);
});

test("a ZIP export streams activities.csv through the same collection path", async () => {
	const zip = makeStoredZip([
		{ name: "activities.csv", data: Buffer.from(`${HEADER}\n${ROW_RUN}\n`) },
		{ name: "profile.csv", data: Buffer.from("private data") },
	]);
	await withImportDir({ "strava-export.zip": zip }, async (dir) => {
		const result = await run(dir);
		assert.equal(recordsOf(result, "activities").length, 1);
		assert.equal(recordsOf(result, "activities")[0]?.id, "11385479490");
	});
});

// 00:30 on 2 June at +02:00 is 22:30 UTC on 1 June: the local day is the 2nd.
const ROW_LOCAL =
	'11385479492,"2024-06-02T00:30:00+02:00","Night run",Run,,' +
	"35:00,9.3,,,,activities/3.fit.gz,,9.1,2100,2000,14967.0,,31.0,";

test("a scoped import compares full-date bounds with the local start day", async () => {
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_LOCAL}\n` },
		async (dir) => {
			const kept = await run(dir, undefined, {
				since: "2024-06-02",
				until: "2024-06-03",
			});
			const activities = recordsOf(kept, "activities");
			assert.deepEqual(
				activities.map((a) => [a.id, a.start_date_local]),
				[["11385479492", "2024-06-02"]],
			);
			assert.equal(messagesOf(kept, "SKIP_RESULT").length, 0);

			const before = await run(dir, undefined, { until: "2024-06-02" });
			assert.equal(recordsOf(before, "activities").length, 0);
			assert.equal(messagesOf(before, "SKIP_RESULT").length, 0);
		},
	);
});

test("a scoped import reports rows with no local day instead of completing", async () => {
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${ROW_RIDE}\n${ROW_LOCAL}\n` },
		async (dir) => {
			const result = await run(dir, undefined, { since: "2024-01-01" }, true);
			assert.deepEqual(
				recordsOf(result, "activities").map((a) => a.id),
				["11385479492"],
			);
			const skips = messagesOf(result, "SKIP_RESULT");
			assert.deepEqual(
				skips.map((m) => [m.reason, m.message]),
				[
					[
						"stream_collection_failed",
						"2 activities in your Strava export do not say your local date, so they cannot be matched to your date range and were not saved. Choose all dates and import again.",
					],
				],
			);
			const done = messagesOf(result, "DONE")[0];
			assert.equal(done?.status, "failed");
			const progress = messagesOf(result, "PROGRESS");
			assertUserFacingProgress(progress);
			assert.equal(
				progress.at(-1)?.message,
				"Finished Strava activities: 1 saved; 2 activities have no local date to match the requested period",
			);
		},
	);
});

test("an instant bound on the local start day reports scope_not_supported", async () => {
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_LOCAL}\n` },
		async (dir) => {
			const result = await run(dir, undefined, {
				since: "2024-06-01T00:00:00Z",
			});
			assert.equal(recordsOf(result, "activities").length, 0);
			assert.deepEqual(
				messagesOf(result, "SKIP_RESULT").map((m) => m.reason),
				["scope_not_supported"],
			);
		},
	);
});

test("an export with no activities emits no records or skips", async () => {
	await withImportDir({ "activities.csv": `${HEADER}\n` }, async (dir) => {
		const result = await run(dir);
		assert.equal(recordsOf(result, "activities").length, 0);
		assert.equal(messagesOf(result, "SKIP_RESULT").length, 0);
	});
});

test("unreadable rows are their own outcome, distinct from empty and from truncated", async () => {
	const broken = "not-an-id,,,,,,,,,,,,,,,,,,";
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${broken}\n` },
		async (dir) => {
			const result = await run(dir);
			assert.equal(recordsOf(result, "activities").length, 1);

			const skips = messagesOf(result, "SKIP_RESULT");
			assert.equal(skips.length, 1);
			assert.equal(skips[0]?.reason, "records_unreadable");

			const progress = messagesOf(result, "PROGRESS");
			assertUserFacingProgress(progress);
			const summary = String(progress.at(-1)?.message ?? "");
			assert.match(summary, /1 row could not be read/);
			assert.doesNotMatch(summary, /not in your export|cut short/);
		},
	);
});

test("a second run resumes from the cursor rather than re-reading everything", async () => {
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${ROW_RIDE}\n` },
		async (dir) => {
			const first = await run(dir);
			assert.equal(recordsOf(first, "activities").length, 2);

			const state = messagesOf(first, "STATE").at(-1) as
				| { cursor?: Record<string, unknown> }
				| undefined;
			assert.equal(state?.cursor?.last_start_time, "2024-06-01T06:00:00Z");

			// Same archive, second import: everything before the cursor collapses.
			// An activity at the cursor's own instant is read again by id, since a
			// later export may add a different activity with the same start time.
			const second = await run(dir, {
				activities: state?.cursor as Record<string, unknown>,
			});
			assert.equal(recordsOf(second, "activities").length, 0);
		},
	);
});

/** What a first import of `csv` saves for the next one. */
async function savedState(csv: string): Promise<Record<string, unknown>> {
	let cursor: Record<string, unknown> = {};
	await withImportDir({ "activities.csv": csv }, async (dir) => {
		const state = messagesOf(await run(dir), "STATE").at(-1) as
			| { cursor?: Record<string, unknown> }
			| undefined;
		assert.ok(state?.cursor);
		cursor = state.cursor;
	});
	return cursor;
}

test("incremental import keeps offset siblings and newly added same-instant activities", async () => {
	const boundary = ROW_RIDE.replace("11385479491", "11385479492").replace(
		"2024-06-01T06:00:00Z",
		"2024-06-01T03:00:00+0200",
	);
	const later = ROW_RIDE.replace("11385479491", "11385479493").replace(
		"2024-06-01T06:00:00Z",
		"2024-06-01T02:00:00Z",
	);
	const saved = await savedState(`${HEADER}\n${ROW_RUN}\n`);
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${boundary}\n${later}\n` },
		async (dir) => {
			const result = await run(dir, {
				activities: {
					...saved,
					last_start_time: "2024-06-01T06:00:00+05:00",
				},
			});
			const rows = recordsOf(result, "activities");
			assert.equal(rows.length, 2);
			assert.ok(rows.some((r) => r.start_time === "2024-06-01T02:00:00Z"));
			assert.ok(
				rows.some((r) =>
					String(r.start_time).startsWith("2024-06-01T03:00:00"),
				),
			);
			const state = messagesOf(result, "STATE").at(-1) as {
				cursor?: Record<string, unknown>;
			};
			assert.equal(state.cursor?.last_start_time, "2024-06-01T02:00:00Z");
		},
	);
});

test("an offset-bearing record produces a canonical checkpoint, preserving its source offset", async () => {
	const offset = ROW_RIDE.replace(
		"2024-06-01T06:00:00Z",
		"2024-06-01T06:00:00+05:00",
	);
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${offset}\n` },
		async (dir) => {
			const result = await run(dir);
			assert.equal(
				recordsOf(result, "activities")[0]?.start_time,
				"2024-06-01T06:00:00+05:00",
			);
			const state = messagesOf(result, "STATE").at(-1) as {
				cursor?: Record<string, unknown>;
			};
			assert.equal(state.cursor?.last_start_time, "2024-06-01T01:00:00Z");
		},
	);
});

test("a repaired older activity is imported after an unreadable row holds the cursor", async () => {
	const broken = "not-an-id,,,,,,,,,,,,,,,,,,";
	const previous = { last_start_time: "2024-05-01T00:00:00Z" };
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${broken}\n${ROW_RIDE}\n` },
		async (dir) => {
			const first = await run(dir, { activities: previous });
			assert.equal(recordsOf(first, "activities").length, 1);
			const skip = messagesOf(first, "SKIP_RESULT")[0];
			assert.equal(skip?.reason, "records_unreadable");
			assert.deepEqual(skip?.recovery_hint, {
				action: "manual_action_required",
				retryable: false,
			});
			const resume = savedPosition(
				first.messages,
				"activities",
				previous,
			) as typeof previous;
			assert.equal(resume.last_start_time, previous.last_start_time);
			await withImportDir(
				{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${ROW_RIDE}\n` },
				async (repaired) => {
					const retried = await run(repaired, { activities: resume });
					assert.equal(recordsOf(retried, "activities").length, 1);
					assert.equal(messagesOf(retried, "SKIP_RESULT").length, 0);
				},
			);
		},
	);
});

test("a truncated file DOES hold its cursor, because a remainder exists beyond it", async () => {
	// An unterminated quoted field: the reader cannot know what followed it.
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n11385479492,"unterminated\n` },
		async (dir) => {
			const result = await run(dir);
			const state = messagesOf(result, "STATE").at(-1) as
				| { cursor?: Record<string, unknown> }
				| undefined;
			assert.equal(state?.cursor?.last_start_time, null);
			const summary = String(
				messagesOf(result, "PROGRESS").at(-1)?.message ?? "",
			);
			assert.match(summary, /the export file was cut short/);
		},
	);
});

test("a full refresh reads every activity again, changed or not", async () => {
	const saved = await savedState(`${HEADER}\n${ROW_RUN}\n`);
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${ROW_RIDE}\n` },
		async (dir) => {
			const state = { activities: saved };
			// Incremental: only the activity that is not saved yet.
			assert.equal(recordsOf(await run(dir, state), "activities").length, 1);
			// Full refresh: the owner is asking for the archive re-read whole.
			const refreshed = await runFullRefresh(dir, state);
			assert.equal(recordsOf(refreshed, "activities").length, 2);
		},
	);
});

test("a file that is not a Strava export says so rather than failing obscurely", async () => {
	await withImportDir(
		{ "activities.csv": "Title,Date\nSomething,2024-01-01\n" },
		async (dir) => {
			const skips = messagesOf(await run(dir), "SKIP_RESULT");
			assert.equal(skips[0]?.reason, "strava_export_columns_unexpected");
		},
	);
});

test("an empty import directory asks for the archive instead of reporting success", async () => {
	await withImportDir({}, async (dir) => {
		const result = await run(dir);
		assert.equal(recordsOf(result, "activities").length, 0);
		const skips = messagesOf(result, "SKIP_RESULT");
		assert.equal(skips[0]?.reason, "strava_export_not_recognised");
	});
});

test("a replacement export imports an older unique activity and replaying it imports nothing new", async () => {
	const saved = await savedState(`${HEADER}\n${ROW_RIDE}\n`);
	await withImportDir(
		{ "activities.csv": `${HEADER}\n${ROW_RUN}\n${ROW_RIDE}\n` },
		async (dir) => {
			const first = await run(dir, { activities: saved });
			assert.deepEqual(
				recordsOf(first, "activities").map((r) => String(r.id)),
				["11385479490"],
			);
			const state = messagesOf(first, "STATE").at(-1) as
				| { cursor?: Record<string, unknown> }
				| undefined;
			const replay = await run(dir, { activities: state?.cursor });
			assert.equal(recordsOf(replay, "activities").length, 0);
		},
	);
});

const typesOf = (result: Awaited<ReturnType<typeof run>>) =>
	recordsOf(result, "activities").map((row) => [row.id, row.activity_type]);
const keptOf = (result: Awaited<ReturnType<typeof run>>) => {
	assertUserFacingProgress(messagesOf(result, "PROGRESS"));
	return messagesOf(result, "PROGRESS")
		.map((m) => String(m.message))
		.filter((text) => text.startsWith("Kept "));
};
/** The position the app keeps after an import, for the next one. */
const stateOf = (
	result: Awaited<ReturnType<typeof run>>,
	before?: Record<string, unknown>,
) =>
	savedPosition(result.messages, "activities", before) as Record<
		string,
		unknown
	>;

/** Import each file after the other into the same connection, each from its own folder. */
async function imports(
	files: ReadonlyArray<string | { csv: string; madeAt: string }>,
	state?: Record<string, unknown>,
) {
	const results: Array<Awaited<ReturnType<typeof run>>> = [];
	let cursor = state;
	for (const file of files) {
		const content: Record<string, string | Buffer> =
			typeof file === "string"
				? { "activities.csv": file }
				: {
						"export.zip": makeStoredZip([
							{
								data: Buffer.from(file.csv, "utf8"),
								madeAt: file.madeAt,
								name: "activities.csv",
							},
						]),
					};
		await withImportDir(content, async (dir) => {
			const result = await run(
				dir,
				cursor ? { activities: cursor } : undefined,
			);
			results.push(result);
			cursor = stateOf(result, cursor);
		});
	}
	return results as [
		(typeof results)[0],
		(typeof results)[0],
		(typeof results)[0],
	];
}
const csvOf = (...rows: string[]) => `${[HEADER, ...rows].join("\n")}\n`;
const HIKE = ROW_RUN.replace(",Run,", ",Hike,");
const WALK = ROW_RUN.replace(",Run,", ",Walk,");
const ROW_SWIM =
	'11385479495,"2024-07-01T06:00:00Z","Lake",Swim,,' +
	"30:00,1.0,,,,activities/3.fit.gz,,,1800,1800,1600.0,,,300";

test("a newer export corrects an older activity and leaves the others alone", async () => {
	// With a later activity, and by the date in the ZIP when there is none.
	const [, byActivity] = await imports([
		csvOf(ROW_RUN, ROW_RIDE),
		csvOf(HIKE, ROW_RIDE, ROW_SWIM),
	]);
	assert.deepEqual(typesOf(byActivity), [
		["11385479490", "Hike"],
		["11385479495", "Swim"],
	]);
	const [, byDate, older] = await imports([
		{ csv: csvOf(ROW_RUN, ROW_RIDE), madeAt: "2024-06-10T10:00" },
		{ csv: csvOf(HIKE, ROW_RIDE), madeAt: "2024-06-10T10:01" },
		{ csv: csvOf(WALK, ROW_RIDE), madeAt: "2024-06-09T10:00" },
	]);
	assert.deepEqual(typesOf(byDate), [["11385479490", "Hike"]]);
	assert.deepEqual(typesOf(older), []);
	assert.deepEqual(keptOf(older), [
		"Kept 1 saved Strava activity as before: this export is older than the last one you imported.",
	]);
});

test("an older export adds the activities it alone has and overwrites none", async () => {
	const extra = ROW_RUN.replace("11385479490", "11385479400");
	const [, older, again] = await imports([
		csvOf(HIKE, ROW_RIDE, ROW_SWIM),
		csvOf(extra, ROW_RUN, ROW_RIDE),
		csvOf(HIKE, ROW_RIDE, ROW_SWIM),
	]);
	assert.deepEqual(typesOf(older), [["11385479400", "Run"]]);
	assert.equal(keptOf(older).length, 1);
	assert.deepEqual(typesOf(again), []);
	assert.deepEqual(keptOf(again), []);
});

test("an older export overwrites nothing after a newer one with a row that cannot be read", async () => {
	const noId = ROW_RUN.replace("11385479490", "");
	const [newer, older, corrected] = await imports([
		csvOf(HIKE, noId, ROW_RIDE, ROW_SWIM),
		csvOf(ROW_RUN, ROW_RIDE),
		csvOf(
			HIKE,
			ROW_RUN.replace("11385479490", "11385479480"),
			ROW_RIDE,
			ROW_SWIM,
		),
	]);
	assert.equal(
		messagesOf(newer, "SKIP_RESULT")[0]?.reason,
		"records_unreadable",
	);
	assert.deepEqual(typesOf(older), []);
	assert.equal(keptOf(older).length, 1);
	// A corrected export brings the activity that could not be read.
	assert.deepEqual(typesOf(corrected), [["11385479480", "Run"]]);
});

test("a full refresh from an older export overwrites nothing either", async () => {
	const [first] = await imports([csvOf(HIKE, ROW_RIDE, ROW_SWIM)]);
	await withImportDir(
		{ "activities.csv": csvOf(ROW_RUN, ROW_RIDE) },
		async (dir) => {
			const refreshed = await runFullRefresh(dir, {
				activities: stateOf(first),
			});
			assert.deepEqual(typesOf(refreshed), [["11385479491", "Ride"]]);
		},
	);
});

test("an export that does not show whether it is newer keeps what is saved and says how to go on", async () => {
	// Neither has a date inside, or the date is older than the newest activity and so not real.
	for (const make of [
		(csv: string) => csv,
		(csv: string) => ({ csv, madeAt: "2009-01-01T00:00" }),
	]) {
		const [, undecided] = await imports([
			make(csvOf(HIKE, ROW_RIDE)),
			make(csvOf(ROW_RUN, ROW_RIDE)),
		]);
		assert.deepEqual(typesOf(undecided), []);
		assert.deepEqual(keptOf(undecided), [
			"Kept 1 saved Strava activity as before: this file does not show whether it is newer than the last export you imported. Import the ZIP Strava emailed you, or an export made after your next activity.",
		]);
	}
});

test("a position saved before exports were told apart: its own file corrects, an older one does not", async () => {
	const before = { last_start_time: "2024-06-01T06:00:00Z" };
	const [same] = await imports([csvOf(HIKE, ROW_RIDE)], before);
	assert.deepEqual(typesOf(same), [
		["11385479490", "Hike"],
		["11385479491", "Ride"],
	]);
	const [older] = await imports([csvOf(ROW_RUN)], before);
	assert.deepEqual(typesOf(older), []);
	assert.equal(keptOf(older).length, 1);
});

test("after the update, an older export overwrites nothing on any later import, until a newer one comes", async () => {
	const before = { last_start_time: "2024-06-01T06:00:00Z" };
	const old = csvOf(ROW_RUN);
	const runs = await imports([old, old, csvOf(HIKE, ROW_RIDE), old], before);
	assert.deepEqual(runs.map(typesOf), [
		[],
		[],
		[
			["11385479490", "Hike"],
			["11385479491", "Ride"],
		],
		[],
	]);
	// An activity the newer export cannot give may still be saved from before the update.
	const [, lost] = await imports(
		[csvOf(HIKE.replace(/^\d+/, ""), ROW_RIDE), old],
		before,
	);
	assert.deepEqual(typesOf(lost), []);
});

test("a complete current import retires only the uncertain legacy date", async () => {
	const before = { last_start_time: "2024-06-01T06:00:00Z" };
	const extra = ROW_RUN.replace("11385479490", "11385479400");
	const old = csvOf(ROW_RUN, extra);
	const [first, current, later] = await imports(
		[old, csvOf(HIKE, ROW_RIDE, ROW_SWIM), old],
		before,
	);
	assert.deepEqual(typesOf(first), []);
	assert.match(keptOf(first).join(" "), /not known whether they were saved/);
	assert.ok(stateOf(first, before).saved_through);
	assert.equal(stateOf(current).saved_through, undefined);
	assert.deepEqual(typesOf(later), [["11385479400", "Run"]]);
	await withImportDir({ "activities.csv": old }, async (dir) => {
		const refreshed = await runFullRefresh(dir, { activities: stateOf(later) });
		assert.deepEqual(typesOf(refreshed), [["11385479400", "Run"]]);
	});
});

test("bounded and interrupted current exports retain the legacy date", async () => {
	const before = { last_start_time: "2024-06-01T06:00:00Z" };
	const current = csvOf(HIKE, ROW_RIDE, ROW_SWIM);
	await withImportDir({ "activities.csv": current }, async (dir) => {
		const scoped = await run(
			dir,
			{ activities: before },
			{ since: "2024-07-01" },
			true,
		);
		// This import stored nothing, so the old position stays as it was.
		const kept = stateOf(scoped, before);
		assert.ok(kept.saved_through ?? kept.last_start_time);
	});
	const cut = current.slice(0, -6);
	const [partial] = await imports([cut], before);
	assert.ok(stateOf(partial, before).saved_through);
});

test("an export without a column does not empty the values saved from it", async () => {
	const thin = (row: string) => row.slice(0, row.lastIndexOf(","));
	const thinCsv = csvOf(ROW_RUN, ROW_RIDE, ROW_SWIM)
		.trimEnd()
		.split("\n")
		.map(thin)
		.join("\n");
	const [, second, third] = await imports([
		csvOf(ROW_RUN, ROW_RIDE),
		thinCsv,
		csvOf(HIKE, ROW_RIDE, ROW_SWIM.replace("07-01", "07-02")),
	]);
	assert.deepEqual(typesOf(second), [["11385479495", "Swim"]]);
	assert.deepEqual(keptOf(second), [
		"Kept 1 saved Strava activity as before: this export has no calories.",
	]);
	// A later export with the column corrects them again.
	assert.deepEqual(typesOf(third), [
		["11385479490", "Hike"],
		["11385479495", "Swim"],
	]);
	// A position from before the columns were noted may hold any of them.
	const [legacy] = await imports([thinCsv], {
		last_start_time: "2024-06-01T06:00:00Z",
	});
	assert.deepEqual(typesOf(legacy), [["11385479495", "Swim"]]);
});

test("a file cut inside its last row does not save that row and says it was cut", async () => {
	const cut = `${HEADER}\n${ROW_RIDE}\n${ROW_RUN.slice(0, ROW_RUN.indexOf("64.2") + 1)}`;
	const [first, whole] = await imports([cut, csvOf(ROW_RIDE, ROW_RUN)]);
	assert.deepEqual(typesOf(first), [["11385479491", "Ride"]]);
	assert.match(
		String(messagesOf(first, "SKIP_RESULT")[0]?.message),
		/ended mid-row/,
	);
	assert.deepEqual(
		recordsOf(whole, "activities").map((row) => row.total_elevation_gain_m),
		[64.2],
	);
});
