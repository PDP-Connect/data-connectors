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
	collectAnthropic,
	EXPORT_LINK_SPENT,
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

// This boundary case stays a real 64 MiB JSON text: the sparse helper
// pads with NUL bytes, which JSON.parse rejects, and whitespace padding
// to exactly MAX_MANIFEST_BYTES would need real bytes written anyway.
test("readManifestDownload: exactly MAX_MANIFEST_BYTES of JSON parses", () => {
	const { text, count } = manifestText(MAX_MANIFEST_BYTES);
	withTempFile(text, (path) => {
		const manifest = readManifestDownload(path);
		assert.ok(manifest);
		assert.equal(manifest.data_files.length, count);
	});
});

test("readManifestDownload: PK in a MAX_MANIFEST_BYTES + 1 sparse file is still a ZIP", () => {
	withSparseFile(MAX_MANIFEST_BYTES + 1, "PK", (path) => {
		assert.equal(readManifestDownload(path), null);
	});
});

interface EmittedForTest {
	cursor?: { pending_export?: { nonce?: string } };
	reason?: string;
	stream?: string;
	type: string;
}

/**
 * Stated decision: an oversize manifest keeps pending_export (no STATE),
 * so the next run resumes the same export, its one-shot download link is
 * spent, and that run drops the reference and requests a fresh export
 * instead of retrying the oversize manifest forever.
 */
test("oversize manifest keeps pending_export; next run hits link_spent and requests a fresh export", async () => {
	const pending = {
		organization_id: "org-1",
		nonce: "nonce-1",
		requested_at: "2026-08-13T00:00:00.000Z",
	};
	const state = { conversations: { pending_export: pending } };
	let exportRequests = 0;
	const downloads: Array<{ saveAs: (path: string) => Promise<void> }> = [
		{
			// Run 1: the resumed export downloads an oversize manifest.
			saveAs: (path) => {
				const fd = openSync(path, "w");
				try {
					writeSync(fd, "{");
					ftruncateSync(fd, MAX_MANIFEST_BYTES + 1);
				} finally {
					closeSync(fd);
				}
				return Promise.resolve();
			},
		},
		{
			// Run 2: the one-shot link was already used by run 1.
			saveAs: () =>
				Promise.reject(
					Object.assign(new Error("export link already used"), {
						code: EXPORT_LINK_SPENT,
					}),
				),
		},
		{
			// The fresh export requested in run 2 downloads the same
			// oversize manifest shape and is skipped the same way.
			saveAs: (path) => {
				const fd = openSync(path, "w");
				try {
					writeSync(fd, "{");
					ftruncateSync(fd, MAX_MANIFEST_BYTES + 1);
				} finally {
					closeSync(fd);
				}
				return Promise.resolve();
			},
		},
	];
	type DownloadHandler = (download: (typeof downloads)[number]) => void;
	const handlers = new Set<DownloadHandler>();
	const page = {
		evaluate: (fn: unknown) => {
			const source = String(fn);
			if (source.includes("export_data")) {
				exportRequests += 1;
				return Promise.resolve({
					ok: true,
					status: 200,
					format: "old",
					nonce: "nonce-2",
				});
			}
			if (source.includes("api/organizations")) {
				return Promise.resolve({
					ok: true,
					json: [{ uuid: "org-1", capabilities: ["chat"] }],
				});
			}
			return Promise.resolve({ name: null, plan: null });
		},
		goto: (url: string) => {
			if (url.includes("/export/")) {
				const download = downloads.shift();
				assert.ok(download, "unexpected export download attempt");
				queueMicrotask(() => {
					for (const handler of handlers) {
						handler(download);
					}
				});
			}
			return Promise.resolve(undefined);
		},
		off: (_event: string, handler: DownloadHandler) => {
			handlers.delete(handler);
		},
		on: (_event: string, handler: DownloadHandler) => {
			handlers.add(handler);
		},
	};
	const run = async (): Promise<EmittedForTest[]> => {
		const messages: EmittedForTest[] = [];
		await collectAnthropic({
			detailGaps: [],
			emit: (message: EmittedForTest) => {
				messages.push(message);
				return Promise.resolve();
			},
			emitRecord: () => Promise.resolve(),
			isRecordSelected: () => true,
			page,
			progress: () => Promise.resolve(),
			requested: new Map([["conversations", {}]]),
			state,
			testOverrides: { initialDelayMs: 0 },
		} as never);
		return messages;
	};

	const first = await run();
	assert.ok(
		first.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === ANTHROPIC_MANIFEST_TOO_LARGE_CODE,
		),
		"oversize manifest is skipped with the distinct code",
	);
	assert.equal(
		first.some((message) => message.type === "STATE"),
		false,
		"no STATE is emitted, so pending_export is kept for the next run",
	);
	assert.equal(exportRequests, 0, "run 1 resumes, it does not request");

	const second = await run();
	assert.equal(
		exportRequests,
		1,
		"link_spent in run 2 requests exactly one fresh export",
	);
	assert.ok(
		second.some(
			(message) =>
				message.type === "STATE" &&
				message.cursor?.pending_export?.nonce === "nonce-2",
		),
		"the fresh export is checkpointed as the new pending_export",
	);
	assert.equal(downloads.length, 0, "all scripted downloads were consumed");
});
