// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	closeSync,
	ftruncateSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	ANTHROPIC_MANIFEST_TOO_LARGE_CODE,
	MAX_MANIFEST_BYTES,
	ManifestTooLargeError,
	readManifestDownload,
} from "./index.ts";

function withTempFile(
	content: string | Buffer,
	fn: (path: string) => void,
): void {
	const dir = mkdtempSync(join(tmpdir(), "manifest-download-"));
	try {
		const path = join(dir, "download.bin");
		writeFileSync(path, content);
		fn(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Create a sparse file of `size` bytes starting with `prefix`, so the
 * 64 MiB boundary cases do not write 64 MiB of synthetic content. */
function withSparseFile(
	size: number,
	prefix: string,
	fn: (path: string) => void,
): void {
	const dir = mkdtempSync(join(tmpdir(), "manifest-download-"));
	try {
		const path = join(dir, "download.bin");
		const fd = openSync(path, "w");
		try {
			writeSync(fd, prefix);
			ftruncateSync(fd, size);
		} finally {
			closeSync(fd);
		}
		fn(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function manifestText(targetBytes: number): { text: string; count: number } {
	const entries: Array<{ filename: string }> = [{ filename: "a.json" }];
	const base = JSON.stringify({
		data_files: [...entries, { filename: "" }],
	});
	entries.push({ filename: "p".repeat(targetBytes - base.length) });
	const text = JSON.stringify({ data_files: entries });
	assert.equal(Buffer.byteLength(text), targetBytes);
	return { text, count: entries.length };
}

test("readManifestDownload reads a manifest larger than 1 MiB", () => {
	for (const target of [1024 * 1024 + 1, 3 * 1024 * 1024]) {
		const { text, count } = manifestText(target);
		withTempFile(text, (path) => {
			const manifest = readManifestDownload(path);
			assert.ok(manifest);
			assert.equal(manifest.data_files.length, count);
		});
	}
});

test("readManifestDownload controls: small manifest, empty, ZIP, wrong shape, non-JSON", () => {
	withTempFile(
		JSON.stringify({ data_files: [{ filename: "a.json" }] }),
		(path) => {
			assert.equal(readManifestDownload(path)?.data_files.length, 1);
		},
	);
	withTempFile("", (path) => {
		assert.equal(readManifestDownload(path), null);
	});
	const zip = Buffer.alloc(2 * 1024 * 1024);
	zip[0] = 0x50;
	zip[1] = 0x4b;
	withTempFile(zip, (path) => {
		assert.equal(readManifestDownload(path), null);
	});
	withTempFile(JSON.stringify({ nope: [] }), (path) => {
		assert.equal(readManifestDownload(path), null);
	});
	withTempFile("not json at all", (path) => {
		assert.equal(readManifestDownload(path), null);
	});
});

test("readManifestDownload: oversize non-ZIP throws distinct code", () => {
	withSparseFile(MAX_MANIFEST_BYTES + 1, "{", (path) => {
		assert.throws(
			() => readManifestDownload(path),
			(err: unknown) => {
				assert.ok(err instanceof ManifestTooLargeError);
				assert.equal(err.code, ANTHROPIC_MANIFEST_TOO_LARGE_CODE);
				assert.equal(err.code, "anthropic_manifest_too_large");
				return true;
			},
		);
	});
});

test("readManifestDownload: exactly MAX_MANIFEST_BYTES of JSON parses", () => {
	const { text, count } = manifestText(MAX_MANIFEST_BYTES);
	withTempFile(text, (path) => {
		const manifest = readManifestDownload(path);
		assert.ok(manifest);
		assert.equal(manifest.data_files.length, count);
	});
});

test("readManifestDownload: PK over 1 MiB is still a ZIP", () => {
	withSparseFile(MAX_MANIFEST_BYTES + 1, "PK", (path) => {
		assert.equal(readManifestDownload(path), null);
	});
});
