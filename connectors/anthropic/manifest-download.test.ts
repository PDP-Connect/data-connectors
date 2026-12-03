// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readManifestDownload } from "./index.ts";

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
