// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { constants, zstdCompressSync } from "node:zlib";
import {
	LocalJsonlSourceReadError,
	LocalJsonlUnstableSourceError,
	scanLocalJsonl,
} from "./local-jsonl-cursor.ts";
import {
	openLocalJsonl,
	plainJsonlBytes,
	selectJsonlFiles,
	statStoredJsonl,
} from "./local-jsonl-file.ts";

const PAST = new Date("2026-07-21T12:00:00.000Z");

async function newPath(t: TestContext): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pdpp-jsonl-file-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return join(root, "events.jsonl");
}

async function putCompressed(path: string, text: string): Promise<void> {
	await writeFile(`${path}.zst`, zstdCompressSync(text));
	await utimes(`${path}.zst`, PAST, PAST);
	await rm(path, { force: true });
}

const numbered = (from: number, to: number): string =>
	Array.from({ length: to - from }, (_, i) => from + i)
		.map((n) => `${JSON.stringify({ n, text: "x".repeat(n % 90) })}\n`)
		.join("");

async function scan(
	path: string,
	prior?: Awaited<ReturnType<typeof scanLocalJsonl>>["cursor"],
	beforeLine?: () => Promise<void>,
) {
	let text = "";
	const result = await scanLocalJsonl({
		onLine: async (line) => {
			if (text === "") await beforeLine?.();
			text += `${line.toString("utf8")}\n`;
		},
		path,
		prior,
	});
	return { ...result, text };
}

test("each log of a folder is listed once, by its plain name", async (t) => {
	const root = join(await newPath(t), "..", "folder");
	await mkdir(join(root, "folder.jsonl"), { recursive: true });
	for (const name of [
		"both.jsonl",
		"both.jsonl.zst",
		"compressed.jsonl.zst",
		"folder.jsonl.zst",
		"link.jsonl.zst",
		"notes.txt.zst",
		"plain.jsonl",
	])
		await writeFile(join(root, name), "");
	await symlink("plain.jsonl", join(root, "link.jsonl"));
	assert.deepEqual(
		selectJsonlFiles(await readdir(root, { withFileTypes: true })).sort(),
		["both.jsonl", "compressed.jsonl", "plain.jsonl"],
	);
});

test("reads at any position give the plain bytes", async (t) => {
	const path = await newPath(t);
	const plain = Buffer.from(numbered(0, 5_000));
	await putCompressed(path, plain.toString());
	const file = await openLocalJsonl(path);
	const buffer = Buffer.alloc(100_000);
	for (const [position, length] of [
		[0, 10],
		[10, 100_000],
		[5, 10],
		[200_000, 50],
		[plain.length - 5, 50],
		[0, 64],
	] as const) {
		const { bytesRead } = await file.read(buffer, 0, length, position);
		const expected = plain.subarray(position, position + length);
		assert.ok(buffer.subarray(0, bytesRead).equals(expected), `${position}`);
	}
	assert.equal((await file.stat()).size, plain.length);
	await file.close();
});

test("a position goes on when the form of the log changes", async (t) => {
	const path = await newPath(t);
	const start = numbered(0, 3_000);
	await writeFile(path, start);
	await utimes(path, PAST, PAST);
	const plain = await scan(path);
	assert.equal(plain.cursor.observed_compressed_bytes, undefined);

	await putCompressed(path, start);
	const compressed = await scan(path, plain.cursor);
	assert.equal(compressed.decision.kind, "fast_skip");
	const { size } = await stat(`${path}.zst`);
	assert.deepEqual(compressed.cursor, {
		...plain.cursor,
		observed_compressed_bytes: size,
	});
	assert.equal((await statStoredJsonl(path)).size, size);
	assert.equal(await plainJsonlBytes(path, undefined), start.length);
	assert.equal(await plainJsonlBytes(path, compressed.cursor), start.length);

	await putCompressed(path, start + numbered(3_000, 3_010));
	const longer = await scan(path, compressed.cursor);
	assert.equal(longer.text, numbered(3_000, 3_010));

	await writeFile(path, start + numbered(3_000, 3_020));
	const restored = await scan(path, longer.cursor);
	assert.equal(restored.text, numbered(3_010, 3_020));
	assert.equal(restored.cursor.observed_compressed_bytes, undefined);

	await putCompressed(path, numbered(1, 3_000));
	assert.deepEqual((await scan(path, restored.cursor)).decision, {
		kind: "rebuild",
		reason: "shrunk_before_offset",
	});
});

test("a log that changes its form or content while it is read keeps its position", async (t) => {
	const path = await newPath(t);
	await writeFile(path, numbered(0, 10));
	await assert.rejects(
		scan(path, undefined, () => putCompressed(path, numbered(0, 10))),
		LocalJsonlSourceReadError,
	);
	await assert.rejects(
		scan(path, undefined, async () => {
			await putCompressed(`${path}.new`, numbered(0, 20));
			await rename(`${path}.new.zst`, `${path}.zst`);
		}),
		LocalJsonlUnstableSourceError,
	);
	assert.equal((await scan(path)).text, numbered(0, 20));
});

test("a missing log is reported by its plain name, and a cut-off one as an error", async (t) => {
	const path = await newPath(t);
	await assert.rejects(openLocalJsonl(path), { code: "ENOENT", path });
	await assert.rejects(statStoredJsonl(path), { code: "ENOENT", path });
	await putCompressed(path, numbered(0, 5_000));
	const whole = await readFile(`${path}.zst`);
	await writeFile(`${path}.zst`, whole.subarray(0, whole.length / 2));
	await assert.rejects(scan(path), LocalJsonlSourceReadError);
});

test("a log whose bytes do not match the checksum behind them is an error", async (t) => {
	const path = await newPath(t);
	const bytes = zstdCompressSync(numbered(0, 5_000), {
		params: { [constants.ZSTD_c_checksumFlag]: 1 },
	});
	await writeFile(`${path}.zst`, bytes);
	assert.equal((await scan(path)).text, numbered(0, 5_000));
	bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
	await writeFile(`${path}.zst`, bytes);
	await assert.rejects(scan(path), LocalJsonlSourceReadError);
});
