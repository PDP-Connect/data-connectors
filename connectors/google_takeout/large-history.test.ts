// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The history files are read one entry at a time. What an import gives must
 * be what reading the whole file at once gave: `whole` below is that way.
 */

import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type TestContext, test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	buildLocationRecord,
	buildSearchRecord,
	buildWatchHistoryRecord,
	locationTimestampMs,
} from "./parsers.ts";
import type {
	LocationPoint,
	SearchHistoryEntry,
	WatchHistoryEntry,
} from "./types.ts";

const FILES = {
	location_history: ["Location History", "Records.json"],
	search_history: ["My Activity", "Search", "MyActivity.json"],
	youtube_watch_history: [
		"YouTube and YouTube Music",
		"history",
		"watch-history.json",
	],
} as const;
type Stream = keyof typeof FILES;
const STREAMS = Object.keys(FILES) as Stream[];

async function folder(t: TestContext): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "takeout-large-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	return root;
}

async function write(root: string, stream: Stream, text: string) {
	const path = join(root, ...FILES[stream]);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
	return path;
}

async function runImport(
	root: string,
	streams: readonly Stream[] = STREAMS,
	{ env = {}, state = {} }: { env?: NodeJS.ProcessEnv; state?: object } = {},
): Promise<EmittedMessage[]> {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: connectorEntrypoint("google_takeout"),
		env: { GOOGLE_TAKEOUT_DIR: root, ...env },
		start: {
			scope: { streams: streams.map((name) => ({ name })) },
			state: state as Record<string, unknown>,
			type: "START",
		},
		timeoutMs: 60_000,
	});
	return messages;
}

function records(messages: readonly EmittedMessage[], stream: Stream) {
	return messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === stream ? [m.data] : [],
	);
}

function places(messages: readonly EmittedMessage[]) {
	return Object.fromEntries(
		messages.flatMap((m) => (m.type === "STATE" ? [[m.stream, m.cursor]] : [])),
	);
}

function skips(messages: readonly EmittedMessage[]) {
	return messages.flatMap((m) =>
		m.type === "SKIP_RESULT" ? [`${m.stream} ${m.reason}`] : [],
	);
}

/** The records of a file that is parsed as one text. */
function whole(stream: Stream, text: string): object[] {
	const json = JSON.parse(text);
	const found: (object | null)[] =
		stream === "location_history"
			? (json.locations as LocationPoint[]).map((loc) => {
					const ms = loc && locationTimestampMs(loc);
					return typeof ms === "number"
						? buildLocationRecord(loc, new Date(ms).toISOString())
						: null;
				})
			: stream === "search_history"
				? (json as SearchHistoryEntry[]).map(buildSearchRecord)
				: (json as WatchHistoryEntry[]).map(buildWatchHistoryRecord);
	return found.filter((record) => record !== null);
}

const minute = (n: number) =>
	new Date(Date.UTC(2020, 0, 1) + n * 60_000).toISOString();

/** Text of about 200 KB for each stream: every known shape of an entry, and odd text. */
function exportTexts(): Record<Stream, string> {
	const odd = 'Zoë "quoted" \\ back/slash\n\t 日本語 👩‍👩‍👧 \u2028 ';
	const numbers = Array.from({ length: 700 }, (_, n) => n);
	const locations = numbers.map((n) =>
		n % 50 === 7
			? { latitudeE7: 1 }
			: n % 50 === 8
				? null
				: {
						...(n % 2
							? { timestamp: minute(n) }
							: { timestampMs: String(Date.UTC(2020, 0, 1) + n * 60_000) }),
						latitudeE7: 400_000_000 + n,
						longitudeE7: n % 3 ? -740_000_000 - n : 4_294_967_295 - n,
						...(n % 5 ? { accuracy: n, altitude: -1.5e1, velocity: 0 } : {}),
						activity: [{ activity: [{ type: "STILL" }], timestampMs: "1" }],
						note: odd,
					},
	);
	const watches = numbers.map((n) => ({
		header: "YouTube",
		title: `Watched ${odd}${n}`,
		...(n % 4 ? { titleUrl: `https://www.youtube.com/watch?v=${n}` } : {}),
		...(n % 3
			? { subtitles: [{ name: odd, url: `https://example.test/${n}` }] }
			: { subtitles: [] }),
		...(n % 9 ? { time: minute(n) } : {}),
		...(n % 10 === 1 ? { details: [{ name: "From Google Ads" }] } : {}),
	}));
	const searches = numbers.map((n) => ({
		header: "Search",
		title: n % 4 ? `Searched for ${odd}${n}` : `Gesucht nach: ${n}`,
		...(n % 8
			? { titleUrl: `https://www.google.com/search?q=words+${n}` }
			: {}),
		...(n % 9 ? { time: minute(n) } : {}),
	}));
	// Every character outside ASCII as an escape, as some exports write it.
	const escaped = (text: string) =>
		text.replace(
			/[\u0080-\uffff]/g,
			(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);
	return {
		location_history: JSON.stringify(
			{
				settings: { locations: [{ timestamp: minute(9999) }] },
				locations,
				after: [["locations"], { locations: [] }],
			},
			null,
			2,
		),
		search_history: JSON.stringify(searches),
		youtube_watch_history: escaped(JSON.stringify(watches, null, 1)),
	};
}

test("an import gives the records, in the order, that the whole files hold, and then the place", async (t) => {
	const root = await folder(t);
	const texts = exportTexts();
	await Promise.all(STREAMS.map((s) => write(root, s, texts[s])));
	const messages = await runImport(root);
	for (const stream of STREAMS) {
		const expected = whole(stream, texts[stream]);
		assert.ok(expected.length > 500);
		assert.deepEqual(records(messages, stream), expected);
		const kinds = messages.flatMap((m) =>
			"stream" in m && m.stream === stream && /RECORD|STATE/.test(m.type)
				? [m.type]
				: [],
		);
		// A stop in the middle leaves no place that skips the rest.
		assert.equal(kinds.indexOf("STATE"), kinds.length - 1);
	}
	assert.deepEqual(places(messages), {
		location_history: { last_timestamp: minute(699) },
		search_history: { last_timestamp: minute(699) },
		youtube_watch_history: { last_timestamp: minute(699) },
	});

	// The place of a newer export stays when an older one is imported after it.
	const later = { last_timestamp: minute(5000) };
	const again = await runImport(root, STREAMS, {
		state: Object.fromEntries(STREAMS.map((s) => [s, later])),
	});
	assert.equal(
		records(again, "search_history").length,
		records(messages, "search_history").length,
	);
	assert.deepEqual(
		places(again),
		Object.fromEntries(STREAMS.map((s) => [s, later])),
	);
});

test("a cut-off file gives what is readable, is reported, and saves no place", async (t) => {
	const root = await folder(t);
	const texts = exportTexts();
	await Promise.all(
		STREAMS.map((s) =>
			write(root, s, texts[s].slice(0, Math.floor(texts[s].length * 0.7))),
		),
	);
	const messages = await runImport(root);
	for (const stream of STREAMS) {
		const got = records(messages, stream);
		assert.ok(got.length > 300, `${stream}: ${got.length}`);
		assert.deepEqual(got, whole(stream, texts[stream]).slice(0, got.length));
	}
	assert.deepEqual(
		skips(messages).sort(),
		STREAMS.map((s) => `${s} export_file_damaged`),
	);
	for (const message of messages)
		if (
			message.type === "SKIP_RESULT" &&
			message.reason === "export_file_damaged"
		)
			assert.match(
				message.message ?? "",
				/entries were read before the damage/,
			);

	assert.deepEqual(places(messages), {});
	assert.equal(messages.at(-1)?.type, "DONE");
});

test("a cut-off file beside a good one: both give what they hold, and no place is saved", async (t) => {
	const root = await folder(t);
	const texts = exportTexts();
	await Promise.all(
		STREAMS.flatMap((s) => [
			write(root, s, texts[s].slice(0, Math.floor(texts[s].length / 2))),
			write(join(root, "Takeout"), s, texts[s]),
		]),
	);
	const messages = await runImport(root);
	for (const stream of STREAMS) {
		const expected = whole(stream, texts[stream]);
		const got = records(messages, stream);
		assert.ok(got.length > expected.length + 200);
		assert.deepEqual(got.slice(-expected.length), expected);
	}
	assert.deepEqual(
		skips(messages).sort(),
		STREAMS.map((s) => `${s} history_files_unreadable`),
	);
	for (const message of messages)
		if (
			message.type === "SKIP_RESULT" &&
			message.reason === "history_files_unreadable"
		)
			assert.match(message.message ?? "", /Some entries were read/);

	assert.deepEqual(places(messages), {});
});

test("an empty list is a finished import; another shape is reported", async (t) => {
	const empty = await folder(t);
	await Promise.all(
		STREAMS.map((s) =>
			write(empty, s, s === "location_history" ? '{"locations":[]}' : "[]\n"),
		),
	);
	const none = await runImport(empty);
	assert.deepEqual(skips(none), []);
	assert.deepEqual(Object.keys(places(none)).sort(), STREAMS);

	const wrong = await folder(t);
	await Promise.all(
		STREAMS.map((s) =>
			write(
				wrong,
				s,
				s === "location_history"
					? '{"locations":{"a":{"timestamp":"2020-01-01T00:00:00Z"}}}'
					: '{"a":{"time":"2020-01-01T00:00:00Z","title":"Searched for x"}}',
			),
		),
	);
	const messages = await runImport(wrong);
	assert.equal(messages.filter((m) => m.type === "RECORD").length, 0);
	assert.deepEqual(skips(messages).sort(), [
		"location_history location_records_malformed",
		"search_history history_files_unreadable",
		"youtube_watch_history history_files_unreadable",
	]);
	assert.deepEqual(places(messages), {});
});

test("a history file larger than the memory of the import is read to its end", async (t) => {
	const root = await folder(t);
	const path = await write(root, "location_history", "");
	// An unknown field with a large value, so that a few entries make 150 MB.
	const filler = "x".repeat(500_000);
	await pipeline(
		Readable.from(
			(function* () {
				yield '{"locations":[';
				for (let n = 0; n < 300; n += 1) {
					const entry = {
						filler,
						latitudeE7: n,
						longitudeE7: n,
						timestamp: minute(n),
					};
					yield `${n ? "," : ""}${JSON.stringify(entry)}`;
				}
				yield "]}";
			})(),
		),
		createWriteStream(path),
	);
	assert.ok((await stat(path)).size > 150e6);
	const messages = await runImport(root, ["location_history"], {
		env: { NODE_OPTIONS: "--max-old-space-size=128" },
	});
	assert.equal(records(messages, "location_history").length, 300);
	assert.deepEqual(places(messages), {
		location_history: { last_timestamp: minute(299) },
	});
});

test("a size that isn't known only leaves out the percentage", async (t) => {
	const root = await folder(t);
	const entries = Array.from({ length: 10_000 }, (_, n) => ({
		latitudeE7: n,
		longitudeE7: n,
		timestamp: minute(n),
	}));
	await write(root, "location_history", JSON.stringify({ locations: entries }));
	const steps = async (env: NodeJS.ProcessEnv) => {
		const messages = await runImport(root, ["location_history"], { env });
		assert.equal(records(messages, "location_history").length, entries.length);
		return messages.flatMap((m) =>
			m.type === "PROGRESS" && /^Imported/.test(m.message) ? [m.message] : [],
		);
	};
	assert.match((await steps({})).join(), /\(\d+% of the export read\)$/);
	const refuse = `import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const { statSync } = fs;
		fs.statSync = (path, ...rest) => {
			if (String(path).endsWith("Records.json")) throw new Error("EIO");
			return statSync(path, ...rest);
		};
		syncBuiltinESMExports();`;
	const [words = ""] = await steps({
		NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(refuse)}`,
	});
	assert.match(words, /^Imported 10000 [^%]*$/);
});
