// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person updates the connector. The first sync after it starts from what the
 * version before saved: google_maps 0.1.32, commit 1a98f14c. All data is made
 * up.
 *
 * What 0.1.32 saves (connectors/google_maps/index.ts, finishPoints and
 * finishSegments): `last_timestamp` for the points and `last_start_time` for
 * the segments, the last time in any file, also of rows that a start date left
 * out. No file hashes and no start date. A file with one entry that it could
 * not use came with a notice, and then no host kept the position.
 *
 * The ids below are the ones that 0.1.32 made for these files.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectGoogleMaps } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const POINTS = "timeline_points";
const SEGMENTS = "timeline_segments";

const at = (day: number, time: string): string =>
	`2026-01-0${day}T${time}:00.000Z`;

// ─── The export files ───────────────────────────────────────────────────

const location = (day: number, accuracy: number) => ({
	timestampMs: String(Date.parse(at(day, "12:00"))),
	latitudeE7: 100_000_000 + day,
	longitudeE7: 200_000_000 + day,
	accuracy,
});
const span = (day: number) => ({
	startTime: at(day, "08:00"),
	endTime: at(day, "09:00"),
});
const visit = (day: number, probability: number) => ({
	...span(day),
	visit: {
		topCandidate: {
			placeId: "made-up-place",
			probability,
			placeLocation: { latLng: "10.0000000°, 20.0000000°" },
		},
	},
});
const semanticSegments = (probability: number) => [
	visit(1, probability),
	{
		...span(2),
		activity: {
			start: { latLng: "10.0000000°, 20.0000000°" },
			end: { latLng: "10.5000000°, 20.5000000°" },
			distanceMeters: 1200,
			topCandidate: { type: "WALKING", probability: 0.6 },
		},
	},
	{
		...span(3),
		timelinePath: [{ point: "10.1000000°, 20.1000000°", time: at(3, "08:10") }],
	},
	{ ...span(4), timelineMemory: { trip: {} } },
];
const duration = (day: number) => ({
	duration: {
		startTimestamp: at(day, "08:00"),
		endTimestamp: at(day, "09:00"),
	},
});
const timelineObjects = [
	{
		placeVisit: {
			...duration(5),
			location: {
				latitudeE7: 100_000_000,
				longitudeE7: 200_000_000,
				placeId: "made-up-place",
			},
		},
	},
	{
		activitySegment: {
			...duration(6),
			startLocation: { latitudeE7: 100_000_000, longitudeE7: 200_000_000 },
			endLocation: { latitudeE7: 105_000_000, longitudeE7: 205_000_000 },
			distance: 900,
			activityType: "CYCLING",
		},
	},
];

// ─── What 0.1.32 stored for them ────────────────────────────────────────

const row = (base: RecordData, more: RecordData): RecordData => ({
	...base,
	...more,
});
const oldPoint = (more: RecordData): RecordData =>
	row(
		{
			accuracy_meters: null,
			altitude_m: null,
			velocity_mps: null,
			activity_type: null,
			segment_id: null,
			latitude: 10,
			longitude: 20,
		},
		more,
	);
const oldSegment = (day: number, more: RecordData): RecordData =>
	row(
		{
			start_time: at(day, "08:00"),
			end_time: at(day, "09:00"),
			latitude: null,
			longitude: null,
			place_id: null,
			semantic_type: null,
			activity_type: null,
			probability: null,
			unrecognized_kind: null,
		},
		more,
	);
const RAW_IDS = [
	"1b8f151e51d7e099c1cb99f9",
	"813c48f421acaa077d8ae80b",
	"a34732b83e0f3a4f120a95ae",
];
const rawPoint = (day: number, accuracy: number): RecordData =>
	oldPoint({
		id: RAW_IDS[day - 1] ?? null,
		timestamp: at(day, "12:00"),
		latitude: (100_000_000 + day) / 1e7,
		longitude: (200_000_000 + day) / 1e7,
		accuracy_meters: accuracy,
		source_format: "legacy_records",
		source_kind: "raw_location",
	});
const VISIT_1 = "cd6fd558eee2bf2377355579";
const TRIP_2 = "e9162017ae3aea55b552565d";
const PATH_3 = "198a6ebcef3c23feb3d50a99";
const VISIT_5 = "44039c0eab9bd0108e1a79eb";
const TRIP_6 = "90f3ad189fd24d7b6eeeb048";
const semantic = { source_format: "semantic_segments" };
const objects = { source_format: "timeline_objects" };
const trip6 = { ...objects, segment_id: TRIP_6, activity_type: "CYCLING" };

const OLD_POINTS: RecordData[] = [
	rawPoint(1, 11),
	rawPoint(2, 12),
	rawPoint(3, 13),
	oldPoint({
		...semantic,
		id: "58028b97c5930506e2fb4f03",
		timestamp: at(1, "08:00"),
		segment_id: VISIT_1,
		source_kind: "visit_location",
	}),
	oldPoint({
		...semantic,
		id: "82f5cee83cc1f5d65d5df54a",
		timestamp: at(3, "08:10"),
		latitude: 10.1,
		longitude: 20.1,
		segment_id: PATH_3,
		source_kind: "timeline_path",
	}),
	oldPoint({
		...objects,
		id: "7f24c92639fa068149a46af7",
		timestamp: at(5, "08:00"),
		segment_id: VISIT_5,
		source_kind: "visit_location",
	}),
	oldPoint({
		...trip6,
		id: "6b990ede6edb2bef67500f67",
		timestamp: at(6, "08:00"),
		source_kind: "activity_start",
	}),
	oldPoint({
		...trip6,
		id: "962aa6b21d784a2867878a0b",
		timestamp: at(6, "09:00"),
		latitude: 10.5,
		longitude: 20.5,
		source_kind: "activity_end",
	}),
];
const place = { latitude: 10, longitude: 20 };
const OLD_SEGMENTS: RecordData[] = [
	oldSegment(1, {
		...semantic,
		...place,
		id: VISIT_1,
		segment_kind: "visit",
		place_id: "made-up-place",
		probability: 0.5,
	}),
	oldSegment(2, {
		...semantic,
		id: TRIP_2,
		segment_kind: "activity",
		activity_type: "WALKING",
		probability: 0.6,
	}),
	oldSegment(3, { ...semantic, id: PATH_3, segment_kind: "path" }),
	oldSegment(4, {
		...semantic,
		id: "47f7a199fa5c106b35ff213b",
		segment_kind: "unrecognized",
		unrecognized_kind: "timelineMemory",
	}),
	oldSegment(5, {
		...objects,
		...place,
		id: VISIT_5,
		segment_kind: "visit",
		place_id: "made-up-place",
	}),
	oldSegment(6, {
		...objects,
		...place,
		id: TRIP_6,
		segment_kind: "activity",
		activity_type: "CYCLING",
	}),
];
/** The ends of the trip on day 2: 0.1.32 did not read them. */
const TRIP_2_ENDS = ["d4b4f10b6b7e0f0729f3762f", "a5cfe40924ec172485e67b7b"];

/** The position of 0.1.32 for these files, as it goes over the wire. */
const OLD_POSITIONS = {
	timeline_points: { last_timestamp: at(6, "09:00") },
	timeline_segments: { last_start_time: at(6, "08:00") },
};

// ─── The syncs after the update ─────────────────────────────────────────

const timeOf = (data: RecordData): string =>
	String(data.timestamp ?? data.start_time);
const byId = (rows: readonly RecordData[]) =>
	new Map(rows.map((data) => [String(data.id), data]));

interface AppData {
	positions: Record<string, unknown>;
	rows: Record<string, Map<string, RecordData>>;
}

async function sync(host: Host, app: AppData, dir: string, since?: string) {
	const streams = [POINTS, SEGMENTS].map((name) => ({
		name,
		...(since ? { time_range: { since } } : {}),
	}));
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams,
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("google_maps"),
			collect: (ctx) => collectGoogleMaps(ctx, dir),
		},
		{ positions: app.positions, gaps: new Map<string, DetailGapStartEntry>() },
	);
	assert.equal(run.error, undefined);
	assert.equal(run.done.status, "succeeded");
	const decision = host.decide(run);
	assert.ok(decision.rows, "the host keeps the rows of this sync");
	let sent = 0;
	for (const stream of decision.replaced) app.rows[stream]?.clear();
	for (const message of run.messages) {
		if (message.type === "RECORD") {
			assert.notEqual(message.op, "delete", "this connector deletes nothing");
			sent += 1;
			app.rows[message.stream]?.set(String(message.key), message.data);
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream))
			app.positions[message.stream] = message.cursor;
	}
	return sent;
}

interface UpdateCase {
	name: string;
	positions: Record<string, unknown>;
	/** Which of the rows 0.1.32 had stored. */
	had: (data: RecordData, stream: string) => boolean;
	/** The start date after the update. */
	since?: string;
	unusableEntry?: boolean;
}

const START = at(3, "00:00");
const CASES: UpdateCase[] = [
	{
		name: "everything imported",
		positions: OLD_POSITIONS,
		had: () => true,
	},
	{
		name: "a start date, kept after the update",
		positions: OLD_POSITIONS,
		had: (data) => timeOf(data) >= START,
		since: START,
	},
	{
		// The old position is past the rows that the start date left out.
		name: "a start date, taken away with the update",
		positions: OLD_POSITIONS,
		had: (data) => timeOf(data) >= START,
	},
	{
		name: "a file with one entry without a time",
		positions: {},
		had: () => true,
		unusableEntry: true,
	},
	{
		// 0.1.32 took only rows after its position, so it left this file out.
		name: "an older file that was added last",
		positions: OLD_POSITIONS,
		had: (data) => data.source_format !== "legacy_records",
	},
	{
		name: "visits and trips chosen for the first time",
		positions: { timeline_points: OLD_POSITIONS.timeline_points },
		had: (_data, stream) => stream === POINTS,
	},
];

for (const host of HOSTS)
	for (const { name, positions, had, since, unusableEntry } of CASES)
		test(`an update, ${name}, ${host.name}`, async () => {
			const dir = await mkdtemp(join(tmpdir(), "gm-update-"));
			const save = (file: string, content: unknown) =>
				writeFile(join(dir, file), JSON.stringify(content));
			try {
				const app: AppData = {
					positions: structuredClone(positions),
					rows: {
						[POINTS]: byId(OLD_POINTS.filter((data) => had(data, POINTS))),
						[SEGMENTS]: byId(
							OLD_SEGMENTS.filter((data) => had(data, SEGMENTS)),
						),
					},
				};
				const before = structuredClone(app.rows);
				const broken = unusableEntry ? [{ latitudeE7: 1, longitudeE7: 1 }] : [];

				// The person exports again and updates: day 1 is no longer in the
				// file, day 2 has another accuracy, day 7 is new.
				await save("Records.json", {
					locations: [
						location(2, 99),
						location(3, 13),
						location(7, 17),
						...broken,
					],
				});
				await save("Timeline.json", {
					semanticSegments: semanticSegments(0.5),
				});
				await save("location-history.json", { timelineObjects });
				await sync(host, app, dir, since);

				await save("Timeline.json", {
					semanticSegments: [...semanticSegments(0.9), visit(8, 0.7)],
				});
				await sync(host, app, dir, since);
				const again = await sync(host, app, dir, since);
				// The phone keeps no position while an entry of a file is not covered,
				// before the update and after it: it stores every row again, and no
				// row is lost.
				if (!(unusableEntry && host.name === "phone"))
					assert.equal(again, 0, "nothing is sent again after the import");

				const points = app.rows[POINTS] ?? new Map<string, RecordData>();
				const segments = app.rows[SEGMENTS] ?? new Map<string, RecordData>();
				const inTime = (data: RecordData) => !since || timeOf(data) >= since;

				// Every row that 0.1.32 stored is still there, under its old id.
				for (const [stream, rows] of Object.entries(before))
					for (const id of rows.keys())
						assert.ok(app.rows[stream]?.has(id), `${stream} ${id}`);

				// Every row of the files is there with its newest value.
				const wantedPoints = OLD_POINTS.filter(
					(data) => data.id !== RAW_IDS[0] && inTime(data),
				).map((data) =>
					data.id === RAW_IDS[1] ? { ...data, accuracy_meters: 99 } : data,
				);
				for (const data of wantedPoints)
					assert.deepEqual(points.get(String(data.id)), data);
				const wantedSegments = OLD_SEGMENTS.filter(inTime).map((data) => ({
					...data,
					distance_meters:
						data.id === TRIP_2 ? 1200 : data.id === TRIP_6 ? 900 : null,
					...(data.id === VISIT_1 ? { probability: 0.9 } : {}),
					...(data.id === TRIP_2 ? place : {}),
				}));
				for (const data of wantedSegments)
					assert.deepEqual(segments.get(String(data.id)), data);

				// The new ones, once each, and no old row under a second id.
				const day1Kept = before[POINTS]?.has(String(RAW_IDS[0])) ? 1 : 0;
				const tripEnds = since ? 0 : TRIP_2_ENDS.length;
				if (!since) for (const id of TRIP_2_ENDS) assert.ok(points.has(id), id);
				const added = (rows: Map<string, RecordData>, time: string) =>
					[...rows.values()].filter((data) => timeOf(data) === time).length;
				assert.equal(added(points, at(7, "12:00")), 1);
				assert.equal(added(points, at(8, "08:00")), 1);
				assert.equal(added(segments, at(8, "08:00")), 1);
				assert.equal(
					points.size,
					wantedPoints.length + day1Kept + tripEnds + 2,
				);
				assert.equal(segments.size, wantedSegments.length + 1);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});

for (const host of HOSTS)
	test(`an update brings an iPhone export that 0.1.32 could not read, ${host.name}`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "gm-update-"));
		try {
			// It counted every entry as unusable: no row, and no position kept.
			const app: AppData = {
				positions: {},
				rows: { [POINTS]: new Map(), [SEGMENTS]: new Map() },
			};
			const write = (days: number[]) =>
				writeFile(
					join(dir, "location-history.json"),
					JSON.stringify(days.map((day) => visit(day, 0.5))),
				);
			await write([1, 2]);
			await sync(host, app, dir);
			await write([1, 2, 3]);
			await sync(host, app, dir);
			assert.equal(await sync(host, app, dir), 0);
			for (const stream of [POINTS, SEGMENTS])
				assert.deepEqual(
					[...(app.rows[stream]?.values() ?? [])].map(timeOf).sort(),
					[1, 2, 3].map((day) => at(day, "08:00")),
				);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
