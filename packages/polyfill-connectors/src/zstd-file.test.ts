// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { constants, createZstdCompress, zstdCompressSync } from "node:zlib";
import {
	inspectZstdFile,
	readZstdPlain,
	ZSTD_INCOMPLETE,
} from "./zstd-file.ts";

const PLAIN = Buffer.from(randomBytes(300_000).toString("hex"));
const FRAME = zstdCompressSync(PLAIN);
const CHECKED = zstdCompressSync(PLAIN, {
	params: { [constants.ZSTD_c_checksumFlag]: 1 },
});
/** A frame that decoders skip: magic number, length, content. */
const SKIPPABLE = Buffer.from("502a4d1803000000616263", "hex");

/** A writer that does not know the size in advance leaves it out. */
async function streamed(plain: Buffer): Promise<Buffer> {
	const compressor = createZstdCompress();
	compressor.write(plain.subarray(0, 10));
	compressor.end(plain.subarray(10));
	return buffer(compressor);
}

async function withFile<T>(
	t: TestContext,
	bytes: Buffer,
	action: (handle: Awaited<ReturnType<typeof open>>) => Promise<T>,
): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), "pdpp-zstd-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "file.zst");
	await writeFile(path, bytes);
	const handle = await open(path, "r");
	try {
		return await action(handle);
	} finally {
		await handle.close();
	}
}

const plainOf = (t: TestContext, bytes: Buffer, start?: number, end?: number) =>
	withFile(t, bytes, (handle) => buffer(readZstdPlain(handle, start, end)));

test("whole files are read, with any kind of frame", async (t) => {
	const twice = Buffer.concat([PLAIN, PLAIN]);
	for (const [bytes, plain, plainBytes] of [
		[FRAME, PLAIN, PLAIN.length],
		[CHECKED, PLAIN, PLAIN.length],
		[Buffer.concat([FRAME, SKIPPABLE, CHECKED]), twice, twice.length],
		[await streamed(PLAIN), PLAIN, undefined],
		[Buffer.concat([await streamed(PLAIN), FRAME]), twice, undefined],
		[zstdCompressSync(Buffer.alloc(0)), Buffer.alloc(0), 0],
		// Equal bytes are stored as one byte and a count.
		[zstdCompressSync(Buffer.alloc(500_000)), Buffer.alloc(500_000), 500_000],
	] as const) {
		assert.ok((await plainOf(t, bytes)).equals(plain));
		const inspected = await withFile(t, bytes, (handle) =>
			inspectZstdFile(handle, bytes.length),
		);
		assert.equal(inspected.plainBytes, plainBytes);
	}
});

test("a range gives its bytes, both ends included", async (t) => {
	const frames = Buffer.concat([FRAME, FRAME]);
	const across = await plainOf(t, frames, PLAIN.length - 5, PLAIN.length + 4);
	assert.ok(
		across.equals(Buffer.concat([PLAIN.subarray(-5), PLAIN.subarray(0, 5)])),
	);
	for (const [start, end] of [
		[0, 0],
		[5, 70_000],
		[131_071, 131_072],
		[599_990, 700_000],
		[700_000, 700_001],
	] as const) {
		const range = await plainOf(t, FRAME, start, end);
		assert.ok(range.equals(PLAIN.subarray(start, end + 1)), `${start}-${end}`);
	}
});

test("a file cut off anywhere gives an error and no bytes", async (t) => {
	const whole = await streamed(PLAIN);
	const cuts = [0, 3, 6, 9, 1_000, 200_000, whole.length - 4, whole.length - 1];
	for (const bytes of [
		...cuts.map((at) => whole.subarray(0, at)),
		...[1, 4, 5].map((less) => CHECKED.subarray(0, CHECKED.length - less)),
		Buffer.concat([FRAME, SKIPPABLE.subarray(0, 9)]),
		Buffer.concat([FRAME, FRAME.subarray(0, 150_000)]),
		Buffer.from("this is not a compressed file"),
	]) {
		await withFile(t, bytes, (handle) =>
			assert.rejects(readZstdPlain(handle).next(), { code: ZSTD_INCOMPLETE }),
		);
	}
});
