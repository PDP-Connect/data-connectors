// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { ExportFileError, NoListError, readJsonList } from "./json-list.ts";

async function folder(t: TestContext): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "json-list-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	return root;
}

async function readAll(path: string, key?: string): Promise<unknown[]> {
	const entries: unknown[] = [];
	for await (const entry of readJsonList(path, key, () => {})) {
		entries.push(entry);
	}
	return entries;
}

test("text reads the same wherever the parts of the file begin", async (t) => {
	const path = join(await folder(t), "list.json");
	const odd = String.raw`"🎬é日\ud83c\udfac\n\\\"\u00e9 \ud83c", -1.25e-3, null`;
	for (let shift = 0; shift < 60; shift += 1) {
		const text = `["${"x".repeat(65_536 - shift)}",${odd}]`;
		await writeFile(path, text);
		assert.deepEqual(await readAll(path), JSON.parse(text), `shift ${shift}`);
	}
});

test("only the list in its own place counts", async (t) => {
	const path = join(await folder(t), "list.json");
	const read = async (text: string, key?: string) => {
		await writeFile(path, text);
		return await readAll(path, key);
	};
	assert.deepEqual(
		await read('{"a":"locations","b":[1],"locations":[2]}', "locations"),
		[2],
	);
	for (const text of [
		'{"a":{"locations":[1]}}',
		'{"a":"locations","b":[1]}',
		'["locations",[1]]',
		'{"locations":null}',
	]) {
		await assert.rejects(read(text, "locations"), NoListError, text);
	}
	for (const text of [
		"",
		" \n",
		"[1",
		"[1]]",
		"[1,]",
		"[1] 2",
		"<html></html>",
	]) {
		await assert.rejects(read(text), ExportFileError, text);
	}
	await assert.rejects(
		readAll(join(dirname(path), "absent.json")),
		(error) => error instanceof ExportFileError && !error.damaged,
	);
});

test("damage after complete entries says that entries were read, not that the whole file imported", async (t) => {
	const path = join(await folder(t), "list.json");
	await writeFile(path, "[1,2,");
	const values: unknown[] = [];
	await assert.rejects(
		async () => {
			for await (const value of readJsonList(path, undefined, () => {}))
				values.push(value);
		},
		(error) =>
			error instanceof ExportFileError && error.damaged && error.partly,
	);
	assert.deepEqual(values, [1, 2]);
	await writeFile(path, "[");
	await assert.rejects(
		readAll(path),
		(error) =>
			error instanceof ExportFileError && error.damaged && !error.partly,
	);
});

test("a disk that fails says whether something was read before", async (t) => {
	let text = "";
	t.mock.method(fs, "createReadStream", () =>
		Readable.from(
			(function* () {
				yield text;
				throw new Error("EIO");
			})(),
		),
	);
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	for (const [start, given, words] of [
		["[1,2,", [1, 2], /only what comes before that place was imported/],
		["[", [], /nothing from it was imported/],
	] as const) {
		text = start;
		const entries: unknown[] = [];
		await assert.rejects(
			async () => {
				for await (const entry of readJsonList("x", undefined, () => {}))
					entries.push(entry);
			},
			(error) =>
				error instanceof ExportFileError &&
				!error.damaged &&
				words.test(error.message),
		);
		assert.deepEqual(entries, given);
	}
});
