// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A second Takeout archive, imported with the state the first import saved,
 * must yield every entry it holds. A Takeout archive is a full snapshot, so
 * the second one can add entries that are not newer than the saved cursor:
 * one that shares the cursor's timestamp, and one that Google received late
 * from another device. Runs the real connector subprocess over the protocol.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const STREAMS = [
	"location_history",
	"youtube_watch_history",
	"search_history",
] as const;

interface TakeoutExport {
	locations: Array<{
		latitudeE7: number;
		longitudeE7: number;
		timestamp: string;
	}>;
	searches: Array<{ header: string; time: string; title: string }>;
	watches: Array<{ time: string; title: string; titleUrl: string }>;
}

const FIRST_EXPORT: TakeoutExport = {
	locations: [
		{
			timestamp: "2024-06-04T12:30:41.000Z",
			latitudeE7: 377793000,
			longitudeE7: -1224192000,
		},
		{
			timestamp: "2024-06-05T13:45:22.000Z",
			latitudeE7: 407128000,
			longitudeE7: -740060000,
		},
	],
	watches: [
		{
			time: "2024-06-05T20:10:00.123Z",
			title: "Watched How to make sourdough",
			titleUrl: "https://www.youtube.com/watch?v=sour0000001",
		},
		{
			time: "2024-06-04T07:42:19.551Z",
			title: "Watched Trail running basics",
			titleUrl: "https://www.youtube.com/watch?v=trail000002",
		},
	],
	searches: [
		{
			header: "Search",
			time: "2024-06-05T21:00:00.917Z",
			title: "Searched for best hiking boots",
		},
		{
			header: "Search",
			time: "2024-06-04T09:11:03.402Z",
			title: "Searched for sourdough hydration ratio",
		},
	],
};

// What the second archive adds, per stream: an entry at the first archive's
// newest timestamp, an older entry, and a newer entry.
const ADDED: TakeoutExport = {
	locations: [
		{
			timestamp: "2024-06-05T13:45:22.000Z",
			latitudeE7: 407306000,
			longitudeE7: -739352000,
		},
		{
			timestamp: "2024-06-04T18:02:10.000Z",
			latitudeE7: 340522000,
			longitudeE7: -1182437000,
		},
		{
			timestamp: "2024-06-09T09:00:00.000Z",
			latitudeE7: 515074000,
			longitudeE7: -1278000,
		},
	],
	watches: [
		{
			time: "2024-06-05T20:10:00.123Z",
			title: "Watched Lofi beats radio",
			titleUrl: "https://www.youtube.com/watch?v=lofi0000004",
		},
		{
			time: "2024-06-04T21:30:00.250Z",
			title: "Watched Documentary: deep sea vents",
			titleUrl: "https://www.youtube.com/watch?v=deep0000005",
		},
		{
			time: "2024-06-09T10:00:00.400Z",
			title: "Watched Bike chain maintenance",
			titleUrl: "https://www.youtube.com/watch?v=bike0000006",
		},
	],
	searches: [
		{
			header: "Search",
			time: "2024-06-05T21:00:00.917Z",
			title: "Searched for boot waterproofing wax",
		},
		{
			header: "Search",
			time: "2024-06-04T15:45:12.660Z",
			title: "Searched for flight status UA 512",
		},
		{
			header: "Search",
			time: "2024-06-09T08:30:00.005Z",
			title: "Searched for train times london",
		},
	],
};

async function writeExport(root: string, data: TakeoutExport): Promise<void> {
	const files: Array<[string[], unknown]> = [
		[
			["Location History (Timeline)", "Records.json"],
			{ locations: data.locations },
		],
		[
			["YouTube and YouTube Music", "history", "watch-history.json"],
			data.watches,
		],
		[["My Activity", "Search", "MyActivity.json"], data.searches],
	];
	await Promise.all(
		files.map(async ([segments, value]) => {
			await mkdir(join(root, ...segments.slice(0, -1)), { recursive: true });
			await writeFile(join(root, ...segments), JSON.stringify(value));
		}),
	);
}

async function runImport(
	root: string,
	state: Record<string, unknown>,
): Promise<EmittedMessage[]> {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: connectorEntrypoint("google_takeout"),
		env: { GOOGLE_TAKEOUT_DIR: root },
		start: {
			scope: { streams: STREAMS.map((name) => ({ name })) },
			state,
			type: "START",
		},
	});
	return messages;
}

function finalState(
	messages: readonly EmittedMessage[],
): Record<string, unknown> {
	const state: Record<string, unknown> = {};
	for (const message of messages) {
		if (message.type === "STATE") {
			state[message.stream] = message.cursor;
		}
	}
	return state;
}

/** One sortable label per emitted record of a stream. */
function emitted(
	messages: readonly EmittedMessage[],
	stream: string,
	describe: (data: Record<string, unknown>) => string,
): string[] {
	return messages
		.filter(
			(message): message is Extract<EmittedMessage, { type: "RECORD" }> =>
				message.type === "RECORD" && message.stream === stream,
		)
		.map((message) => describe(message.data))
		.sort();
}

function ids(messages: readonly EmittedMessage[]): Set<string> {
	const out = new Set<string>();
	for (const message of messages) {
		if (message.type === "RECORD") {
			out.add(`${message.stream}/${String(message.data.id)}`);
		}
	}
	return out;
}

test("a location point at epoch zero is emitted, not dropped", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-location-epoch-"));
	try {
		const folder = join(root, "Location History (Timeline)");
		await mkdir(folder, { recursive: true });
		const recordsPath = join(folder, "Records.json");
		const locations: unknown[] = [
			{ timestampMs: "0", latitudeE7: 100, longitudeE7: 100 },
			{ timestamp: "2026-01-02T00:00:00Z", latitudeE7: 200, longitudeE7: 200 },
		];
		await writeFile(recordsPath, JSON.stringify({ locations }));
		const clean = await runImport(root, {});
		const timestamps = ["1970-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
		const timestamp = (row: Record<string, unknown>) => String(row.timestamp);
		assert.deepEqual(emitted(clean, "location_history", timestamp), timestamps);
		assert.ok(
			!clean.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.stream === "location_history",
			),
		);

		locations.push({ timestamp: "not a date" });
		await writeFile(recordsPath, JSON.stringify({ locations }));
		const mixed = await runImport(root, {});
		assert.deepEqual(emitted(mixed, "location_history", timestamp), timestamps);
		const skip = mixed.findIndex(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.stream === "location_history" &&
				message.reason === "location_records_malformed" &&
				/1 unreadable/.test(message.message ?? ""),
		);
		const state = mixed.findIndex(
			(message) =>
				message.type === "STATE" && message.stream === "location_history",
		);
		assert.ok(skip >= 0 && skip < state);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("a later Takeout archive yields entries at or before the saved cursor", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-reimport-"));
	try {
		await writeExport(root, FIRST_EXPORT);
		const first = await runImport(root, {});
		const state = finalState(first);
		assert.deepEqual(state, {
			location_history: { last_timestamp: "2024-06-05T13:45:22.000Z" },
			search_history: { last_timestamp: "2024-06-05T21:00:00.917Z" },
			youtube_watch_history: { last_timestamp: "2024-06-05T20:10:00.123Z" },
		});

		const secondExport: TakeoutExport = {
			locations: [...FIRST_EXPORT.locations, ...ADDED.locations],
			searches: [...FIRST_EXPORT.searches, ...ADDED.searches],
			watches: [...FIRST_EXPORT.watches, ...ADDED.watches],
		};
		await writeExport(root, secondExport);
		const second = await runImport(root, state);

		assert.deepEqual(
			emitted(
				second,
				"location_history",
				(d) => `${String(d.timestamp)} ${String(d.latitude)}`,
			),
			secondExport.locations
				.map((l) => `${l.timestamp} ${l.latitudeE7 / 1e7}`)
				.sort(),
		);
		assert.deepEqual(
			emitted(
				second,
				"youtube_watch_history",
				(d) => `${String(d.watched_at)} ${String(d.video_title)}`,
			),
			secondExport.watches.map((w) => `${w.time} ${w.title}`).sort(),
		);
		assert.deepEqual(
			emitted(
				second,
				"search_history",
				(d) => `${String(d.timestamp)} ${String(d.query)}`,
			),
			secondExport.searches
				.map((s) => `${s.time} ${s.title.replace("Searched for ", "")}`)
				.sort(),
		);

		// An entry present in both archives keeps its id, so the second import
		// replaces it by primary key instead of duplicating it.
		const secondIds = ids(second);
		for (const id of ids(first)) {
			assert.ok(secondIds.has(id), `${id} changed between imports`);
		}
		assert.equal(secondIds.size, 15);

		assert.deepEqual(finalState(second), {
			location_history: { last_timestamp: "2024-06-09T09:00:00.000Z" },
			search_history: { last_timestamp: "2024-06-09T08:30:00.005Z" },
			youtube_watch_history: { last_timestamp: "2024-06-09T10:00:00.400Z" },
		});
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("the same history is imported from the parent or the Takeout folder itself", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-history-parent-"));
	try {
		const takeout = join(root, "Takeout");
		await writeExport(takeout, FIRST_EXPORT);
		const child = await runImport(takeout, {});
		const parent = await runImport(root, {});
		assert.equal(ids(child).size, 6);
		assert.deepEqual(ids(parent), ids(child));
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

for (const [name, bad] of [
	["cut off", '{"locations":['],
	["without its list", '{"other":[]}'],
] as const) {
	test(`a second location file that is ${name} does not hide readable points or certify the scan`, async (t) => {
		const root = await mkdtemp(
			join(tmpdir(), "takeout-location-damaged-part-"),
		);
		t.after(() => rm(root, { force: true, recursive: true }));
		const a = join(root, "Location History");
		const b = join(root, "Takeout", "Location History");
		await mkdir(a, { recursive: true });
		await mkdir(b, { recursive: true });
		await writeFile(
			join(a, "Records.json"),
			JSON.stringify({
				locations: [
					{
						timestamp: "2026-01-02T00:00:00Z",
						latitudeE7: 100,
						longitudeE7: 100,
					},
				],
			}),
		);
		await writeFile(join(b, "Records.json"), bad);
		const messages = await runImport(root, {});
		assert.deepEqual(
			emitted(messages, "location_history", (row) => String(row.timestamp)),
			["2026-01-02T00:00:00.000Z"],
		);
		assert.ok(
			messages.some(
				(m) =>
					m.type === "SKIP_RESULT" &&
					m.stream === "location_history" &&
					m.reason === "history_files_unreadable",
			),
		);
		assert.ok(
			!messages.some(
				(m) => m.type === "STATE" && m.stream === "location_history",
			),
		);
	});
}

for (const [label, malformed] of [
	["cut off", "["],
	["empty", ""],
	["wrong shape", "{}"],
] as const) {
	test(`damaged history sibling (${label}) retains the readable watch and search entries`, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "takeout-history-bad-sibling-"));
		t.after(() => rm(root, { force: true, recursive: true }));
		await writeExport(root, FIRST_EXPORT);
		await Promise.all(
			[
				["YouTube and YouTube Music", "history", "watch-history.json"],
				["My Activity", "Search", "MyActivity.json"],
			].map(async (segments) => {
				const file = join(root, "Takeout", ...segments);
				await mkdir(dirname(file), { recursive: true });
				await writeFile(file, malformed);
			}),
		);
		const messages = await runImport(root, {});
		for (const stream of ["youtube_watch_history", "search_history"] as const) {
			assert.equal(
				messages.filter((m) => m.type === "RECORD" && m.stream === stream)
					.length,
				2,
			);
			assert.ok(
				messages.some(
					(m) =>
						m.type === "SKIP_RESULT" &&
						m.stream === stream &&
						m.reason === "history_files_unreadable",
				),
			);
			assert.ok(
				!messages.some((m) => m.type === "STATE" && m.stream === stream),
			);
		}
	});
}

test("seeded archive lifetimes recover a damaged part and late history", async (t) => {
	for (const seed of [12, 27, 81]) {
		const root = await mkdtemp(join(tmpdir(), "takeout-seeded-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const older = seed % 2 === 0 ? "2024-06-03T00:00:00Z" : FIRST_EXPORT.searches[0]!.time;
		const added = { header: "Search", time: older, title: `Searched for invented ${seed}` };
		await writeExport(root, FIRST_EXPORT);
		const first = await runImport(root, {});
		const original = ids(first);
		const next = { ...FIRST_EXPORT, searches: [...FIRST_EXPORT.searches, added] };
		await writeExport(root, next);
		const path = join(root, "My Activity", "Search", "MyActivity.json");
		await writeFile(path, "[{");
		const partial = await runImport(root, finalState(first));
		assert.ok(partial.some(m => m.type === "SKIP_RESULT" && m.stream === "search_history"), `seed ${seed}`);
		assert.ok(!partial.some(m => m.type === "STATE" && m.stream === "search_history"), `seed ${seed}`);
		await writeFile(path, JSON.stringify(next.searches));
		const restored = await runImport(root, { ...finalState(first), ...finalState(partial) });
		assert.deepEqual(emitted(restored, "search_history", row => String(row.query)),
			next.searches.map(s => s.title.replace("Searched for ", "")).sort(), `seed ${seed}`);
		assert.equal(ids(restored).size, original.size + 1, `seed ${seed}`);
		for (const id of original) assert.ok(ids(restored).has(id), `seed ${seed}: retained key ${id}`);
	}
});
