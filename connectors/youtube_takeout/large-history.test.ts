// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The watch history is read one entry at a time. What an import gives must be
 * what reading the whole file at once gave: `whole` below is that way.
 */

import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type TestContext, test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import type { WatchHistoryEntry } from "../../packages/polyfill-connectors/src/youtube-watch-history.ts";
import { buildWatchHistoryRecordFromEntry } from "./parsers.ts";

const STREAM = "watch_history";
const DAMAGED =
	"SKIP_RESULT export_file_damaged This file is damaged or incomplete. Download the export again.";

async function folder(t: TestContext): Promise<{ file: string; root: string }> {
	const root = await mkdtemp(join(tmpdir(), "youtube-large-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	await mkdir(join(root, "history"));
	return { file: join(root, "history", "watch-history.json"), root };
}

async function runImport(
	root: string,
	{ env = {}, state = {} }: { env?: NodeJS.ProcessEnv; state?: object } = {},
): Promise<EmittedMessage[]> {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: connectorEntrypoint("youtube_takeout"),
		env: { YOUTUBE_TAKEOUT_DIR: root, ...env },
		start: {
			scope: { streams: [{ name: STREAM }] },
			state: { [STREAM]: state },
			type: "START",
		},
		timeoutMs: 60_000,
	});
	return messages;
}

/** What the app gets, in order: a record as its data, the rest as a line. */
function told(messages: readonly EmittedMessage[]): unknown[] {
	return messages.flatMap((m): unknown[] => {
		if (m.type === "RECORD") return [m.data];
		if (m.type === "STATE") return [{ place: m.cursor }];
		if (m.type === "SKIP_RESULT") {
			return [`SKIP_RESULT ${m.reason} ${m.message}`];
		}
		return m.type === "PROGRESS" ? [m.message] : [];
	});
}

const counted = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** What an import of the list gives when it is parsed as one text. */
function whole(text: string, place?: string): unknown[] {
	const list: WatchHistoryEntry[] = JSON.parse(text);
	const isAd = (e: WatchHistoryEntry) =>
		Array.isArray(e.details) &&
		e.details.some((detail) => detail?.name === "From Google Ads");
	const ads = list.filter(isAd).length;
	const records = list.flatMap(
		(entry) => buildWatchHistoryRecordFromEntry(entry) ?? [],
	);
	const unread = list.length - ads - records.length;
	const latest = [
		...(place ? [place] : []),
		...records.map((r) => r.watched_at),
	]
		.sort()
		.at(-1);
	return [
		`Reading ${counted(list.length, "YouTube watch history entry", "YouTube watch history entries")}`,
		...(ads
			? [
					`Left out ${counted(ads, "ad", "ads")} that the watch history lists as watched`,
				]
			: []),
		...records,
		{ place: latest ? { last_timestamp: latest } : {} },
		...(unread
			? [
					`SKIP_RESULT records_unreadable Skipped ${unread} of ${counted(list.length - ads, "entry", "entries")} in your export that couldn't be read.`,
				]
			: []),
		`Finished YouTube Takeout: ${counted(records.length, "item", "items")} saved`,
	];
}

const minute = (n: number) =>
	new Date(Date.UTC(2020, 0, 1) + n * 60_000).toISOString();

/** Text of about 200 KB: every known shape of an entry, a repeat, and odd text. */
function exportText(): string {
	const odd = 'Zoë "quoted" \\ back/slash\n\t 日本語 👩‍👩‍👧 \u2028 ';
	const entries = Array.from({ length: 700 }, (_, n) => ({
		header: "YouTube",
		title: `Watched ${odd}${n}`,
		...(n % 4
			? {
					titleUrl:
						n % 7
							? `https://www.youtube.com/watch?v=made-up-${n}`
							: `https://www.youtube.com/shorts/made-up-${n}`,
				}
			: {}),
		...(n % 3
			? { subtitles: [{ name: odd, url: `https://example.test/${n}` }] }
			: n % 2
				? { subtitles: [] }
				: {}),
		...(n % 9 ? { time: minute(700 - n) } : {}),
		...(n % 10 === 1 ? { details: [{ name: "From Google Ads" }] } : {}),
	}));
	return JSON.stringify([...entries, ...entries.slice(1, 4)], null, 1);
}

test("an import gives the records, notices and place, in the order, that the whole file gives", async (t) => {
	const { file, root } = await folder(t);
	const video = { time: minute(1), title: "Watched a made-up video" };
	const ad = { ...video, details: [{ name: "From Google Ads" }] };
	const shapes = [
		exportText(),
		"[]\n",
		JSON.stringify([video]),
		JSON.stringify([ad]),
		JSON.stringify([{ title: "Watched a removed video" }]),
		JSON.stringify([video, ad, video, {}, { ...video, time: minute(0) }]),
	];
	for (const text of shapes) {
		await writeFile(file, text);
		for (const place of [undefined, minute(5000)]) {
			const messages = await runImport(root, {
				state: place ? { last_timestamp: place } : {},
			});
			assert.deepEqual(told(messages), whole(text, place));
			assert.equal(messages.at(-1)?.type, "DONE");
		}
	}
});

test("a cut-off file gives what is readable, is reported, and saves no place", async (t) => {
	const { file, root } = await folder(t);
	const text = exportText();
	await writeFile(file, text.slice(0, Math.floor(text.length * 0.7)));
	const messages = await runImport(root);
	const all = whole(text).filter(
		(line) => typeof line === "object" && line !== null && "id" in line,
	);
	const got = messages.flatMap((m) => (m.type === "RECORD" ? [m.data] : []));
	assert.ok(got.length > 300, String(got.length));
	assert.deepEqual(got, all.slice(0, got.length));
	assert.ok(told(messages).includes(DAMAGED));
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
	assert.equal(messages.at(-1)?.type, "DONE");
});

test("a file without the list is reported as missing", async (t) => {
	const { file, root } = await folder(t);
	for (const text of [
		undefined,
		"{}",
		"null",
		`{"a":[{"time":"${minute(1)}","title":"Watched a made-up video"}]}`,
	]) {
		if (text !== undefined) await writeFile(file, text);
		assert.deepEqual(told(await runImport(root)), [
			`SKIP_RESULT file_not_found_in_export Watch history was not found at the expected path (${file}).`,
			"Finished YouTube Takeout: 0 items saved",
		]);
	}
});

test("a damaged file with nothing readable is only reported as damaged", async (t) => {
	const { file, root } = await folder(t);
	for (const text of ["", "[{", "<html></html>"]) {
		await writeFile(file, text);
		assert.deepEqual(told(await runImport(root)), [
			DAMAGED,
			"Finished YouTube Takeout: 0 items saved",
		]);
	}
});

test("a watch history larger than the memory of the import is read to its end", async (t) => {
	const { file, root } = await folder(t);
	// An unknown field with a large value, so that a few entries make 150 MB.
	const filler = "x".repeat(500_000);
	await pipeline(
		Readable.from(
			(function* () {
				for (let n = 0; n < 300; n += 1) {
					const entry = {
						filler,
						time: minute(n),
						title: `Watched made-up video ${n}`,
					};
					yield `${n ? "," : "["}${JSON.stringify(entry)}`;
				}
				yield "]";
			})(),
		),
		createWriteStream(file),
	);
	assert.ok((await stat(file)).size > 150e6);
	const messages = await runImport(root, {
		env: { NODE_OPTIONS: "--max-old-space-size=128" },
	});
	assert.equal(messages.filter((m) => m.type === "RECORD").length, 300);
	assert.deepEqual(
		messages.flatMap((m) => (m.type === "STATE" ? [m.cursor] : [])),
		[{ last_timestamp: minute(299) }],
	);
});

test("a disk that fails late: what was read arrives, and the words say so", async (t) => {
	const { file, root } = await folder(t);
	await writeFile(file, exportText());
	const failLate = `import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import { Readable } from "node:stream";
		const whole = fs.readFileSync(${JSON.stringify(file)}, "utf8");
		fs.createReadStream = () => Readable.from((function* () {
			yield whole.slice(0, 100_000);
			throw new Error("EIO");
		})());
		syncBuiltinESMExports();`;
	const messages = await runImport(root, {
		env: {
			NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(failLate)}`,
		},
	});
	assert.ok(messages.filter((m) => m.type === "RECORD").length > 100);
	assert.ok(
		told(messages).includes(
			"SKIP_RESULT export_file_unreadable This file could not be read to its end, so only what comes before that place was imported. Import it again.",
		),
	);
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
});
