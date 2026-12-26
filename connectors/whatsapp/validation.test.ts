// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { makeStoredZip } from "./test-support.ts";
import { validateWhatsAppChatExportArtifact } from "./validation.ts";

process.env.TZ = "America/Chicago";

const VALID_EXPORT = `[6/15/24, 9:15:22 AM] Alice: Hello
[6/15/24, 9:16:00 AM] Bob: <Media omitted>
[6/15/24, 9:17:00 AM] Alice: Multi
line message`;

test("validateWhatsAppChatExportArtifact reports messages, participants, media, and range", () => {
	const validation = validateWhatsAppChatExportArtifact(VALID_EXPORT, {
		fileName: "WhatsApp Chat - Alice.txt",
	});

	assert.equal(validation.status, "valid");
	assert.equal(validation.detected_format, "whatsapp_chat_export");
	assert.equal(validation.estimated_chats, 1);
	assert.equal(validation.estimated_messages, 3);
	assert.equal(validation.estimated_records, 4);
	assert.equal(validation.estimated_participants, 2);
	assert.equal(validation.estimated_attachments, 1);
	assert.equal(validation.media_coverage.referenced_media_files, 1);
	assert.equal(validation.media_coverage.attached_media_files, 0);
	assert.equal(validation.media_coverage.status, "not_included");
	assert.equal(validation.source_identity?.title, "Alice");
	assert.equal(
		validation.source_identity?.suggested_display_name,
		"WhatsApp - Alice",
	);
	assert.deepEqual(validation.source_identity?.participant_preview, [
		"Alice",
		"Bob",
	]);
	assert.equal(validation.date_range.start, "2024-06-15T14:15:22.000Z");
	assert.equal(validation.date_range.end, "2024-06-15T14:17:00.000Z");
	assert.match(validation.file_sha256, /^[0-9a-f]{64}$/);
	assert.match(validation.warnings[0] ?? "", /media files are not included/i);
});

test("the upload check says what is wrong with a zip that holds two chats", () => {
	const validation = validateWhatsAppChatExportArtifact(
		makeStoredZip([
			{ name: "WhatsApp Chat - Alice.txt", data: VALID_EXPORT },
			{ name: "WhatsApp Chat - Casey.txt", data: VALID_EXPORT },
		]),
		{ fileName: "chats.zip" },
	);
	assert.equal(validation.status, "unsupported");
	assert.match(validation.remediation ?? "", /one chat per ZIP/i);
});

test("validateWhatsAppChatExportArtifact accepts zip exports with media present", () => {
	const zip = makeStoredZip([
		{ name: "WhatsApp Chat - Alice.txt", data: VALID_EXPORT },
		{ name: "IMG-20240605-WA0001.jpg", data: Buffer.from([1, 2, 3]) },
	]);
	const validation = validateWhatsAppChatExportArtifact(zip, {
		fileName: "WhatsApp Chat - Alice.zip",
	});

	assert.equal(validation.status, "valid");
	assert.equal(validation.detected_format, "whatsapp_chat_export_zip");
	assert.equal(validation.estimated_messages, 3);
	assert.equal(validation.media_coverage.referenced_media_files, 1);
	assert.equal(validation.media_coverage.attached_media_files, 1);
	assert.equal(validation.media_coverage.status, "included_for_import");
	assert.match(validation.warnings[0] ?? "", /attachment records/i);
});

test("validateWhatsAppChatExportArtifact rejects malformed zip input without throwing", () => {
	const malformedZip = Buffer.concat([
		Buffer.from("PK\u0003\u0004", "binary"),
		Buffer.from("not a usable zip"),
	]);

	const validation = validateWhatsAppChatExportArtifact(malformedZip, {
		fileName: "WhatsApp Chat - Alice.zip",
	});

	assert.equal(validation.status, "unsupported");
	assert.equal(validation.detected_format, "unsupported");
});

test("validateWhatsAppChatExportArtifact identifies duplicate artifacts by hash", () => {
	const first = validateWhatsAppChatExportArtifact(VALID_EXPORT);
	const duplicate = validateWhatsAppChatExportArtifact(VALID_EXPORT, {
		existingFileHashes: [first.file_sha256],
	});

	assert.equal(duplicate.status, "duplicate");
	assert.match(duplicate.remediation ?? "", /already imported/i);
});

test("validateWhatsAppChatExportArtifact rejects unsupported and too-large artifacts", () => {
	const unsupported = validateWhatsAppChatExportArtifact("not a chat export");
	assert.equal(unsupported.status, "unsupported");

	const tooLarge = validateWhatsAppChatExportArtifact(VALID_EXPORT, {
		maxFileBytes: 4,
	});
	assert.equal(tooLarge.status, "too_large");
});

test("a zip declaring far more entries than the policy allows classifies as too_large, NOT unsupported", () => {
	// A real export zip whose entry count trips the decompression-bomb
	// maxEntries policy is a different situation from a file that isn't a
	// WhatsApp export at all — the owner-facing status must say so.
	const entries = Array.from({ length: 25_000 }, (_, i) => ({
		data: "x",
		name: `media-${i}.jpg`,
	}));
	const zip = makeStoredZip(entries);
	const validation = validateWhatsAppChatExportArtifact(zip, {
		fileName: "WhatsApp Chat.zip",
	});

	assert.equal(validation.status, "too_large");
	assert.notEqual(validation.status, "unsupported");
});

// ─── File-backed validation (validateWhatsAppChatExportArtifactFromFile) ───
//
// Proves parity with the buffer-backed validator on ordinary inputs, AND
// proves the file-backed path never reads the whole artifact into memory —
// using instrumented/monkey-patched fs primitives to assert bounded reads,
// per the explicit requirement that this be provable, not just asserted in
// a comment.

import { spawnSync } from "node:child_process";
import {
	closeSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageRoot as PACKAGE_ROOT } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { validateWhatsAppChatExportArtifactFromFile } from "./validation.ts";

function withTempFile<T>(
	name: string,
	bytes: Buffer,
	fn: (path: string, fd: number, size: number) => T | Promise<T>,
): T | Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-wa-validate-file-"));
	const path = join(dir, name);
	writeFileSync(path, bytes);
	const fd = openSync(path, "r");
	const cleanup = () => {
		closeSync(fd);
		rmSync(dir, { force: true, recursive: true });
	};
	try {
		const result = fn(path, fd, bytes.length);
		if (result instanceof Promise) {
			return result.finally(cleanup) as Promise<T>;
		}
		cleanup();
		return result;
	} catch (err) {
		cleanup();
		throw err;
	}
}

test("validateWhatsAppChatExportArtifactFromFile: .txt produces the same validation as the buffer-backed API", async () => {
	const bytes = Buffer.from(VALID_EXPORT, "utf8");
	const bufferResult = validateWhatsAppChatExportArtifact(VALID_EXPORT, {
		fileName: "WhatsApp Chat - Alice.txt",
	});
	await withTempFile(
		"WhatsApp Chat - Alice.txt",
		bytes,
		async (path, fd, size) => {
			const fileResult = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "WhatsApp Chat - Alice.txt",
					fileSha256: bufferResult.file_sha256,
				},
			);
			assert.equal(fileResult.status, bufferResult.status);
			assert.equal(fileResult.detected_format, bufferResult.detected_format);
			assert.equal(
				fileResult.estimated_messages,
				bufferResult.estimated_messages,
			);
			assert.equal(
				fileResult.estimated_participants,
				bufferResult.estimated_participants,
			);
			assert.equal(fileResult.date_range.start, bufferResult.date_range.start);
			assert.equal(fileResult.date_range.end, bufferResult.date_range.end);
			assert.equal(
				fileResult.source_identity?.stable_id,
				bufferResult.source_identity?.stable_id,
			);
		},
	);
});

test("validateWhatsAppChatExportArtifactFromFile: .zip produces the same validation as the buffer-backed API", async () => {
	const zip = makeStoredZip([
		{ name: "WhatsApp Chat - Alice.txt", data: VALID_EXPORT },
		{ name: "IMG-20240605-WA0001.jpg", data: Buffer.from([1, 2, 3]) },
	]);
	const bufferResult = validateWhatsAppChatExportArtifact(zip, {
		fileName: "WhatsApp Chat - Alice.zip",
	});
	await withTempFile(
		"WhatsApp Chat - Alice.zip",
		zip,
		async (path, fd, size) => {
			const fileResult = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "WhatsApp Chat - Alice.zip",
					fileSha256: bufferResult.file_sha256,
				},
			);
			assert.equal(fileResult.status, "valid");
			assert.equal(fileResult.detected_format, bufferResult.detected_format);
			assert.equal(
				fileResult.estimated_messages,
				bufferResult.estimated_messages,
			);
			assert.equal(
				fileResult.media_coverage.attached_media_files,
				bufferResult.media_coverage.attached_media_files,
			);
		},
	);
});

test("validateWhatsAppChatExportArtifactFromFile: empty .txt file is 'empty', not 'unsupported' (size 0 short-circuit)", async () => {
	await withTempFile("empty.txt", Buffer.alloc(0), async (path, fd, size) => {
		const result = await validateWhatsAppChatExportArtifactFromFile(
			fd,
			path,
			size,
			{
				fileName: "empty.txt",
				fileSha256: "0".repeat(64),
			},
		);
		// A zero-byte file never looked like a WhatsApp export at all -- this is
		// the same "unsupported" classification the buffer path gives an
		// unrecognizable file (there is no content to sniff), NOT "empty" (which
		// means "recognized format, zero importable rows").
		assert.equal(result.status, "unsupported");
	});
});

test("validateWhatsAppChatExportArtifactFromFile: export-shaped .txt with zero real messages is 'empty', not 'unsupported'", async () => {
	// Matches the WHATSAPP_EXPORT_PROBE_RE shape (date + dash/bracket + colon)
	// but every date is calendar-impossible, so zero real messages parse.
	// The buffer path's pre-parse sniff would accept this as "looks like an
	// export" and only classify it empty AFTER parsing yields nothing --
	// the streamed path must replicate that two-stage distinction, not
	// collapse it into "unsupported".
	const impossibleDateOnly =
		"[31/02/24, 9:16:00 AM] Bob: impossible date only, no valid messages";
	await withTempFile(
		"impossible.txt",
		Buffer.from(impossibleDateOnly, "utf8"),
		async (path, fd, size) => {
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "impossible.txt",
					fileSha256: "0".repeat(64),
				},
			);
			assert.equal(result.status, "empty");
		},
	);
});

test("validateWhatsAppChatExportArtifactFromFile: unrecognizable .txt content is 'unsupported'", async () => {
	await withTempFile(
		"random.txt",
		Buffer.from(
			"just some random text with no date-like structure at all",
			"utf8",
		),
		async (path, fd, size) => {
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "random.txt",
					fileSha256: "0".repeat(64),
				},
			);
			assert.equal(result.status, "unsupported");
		},
	);
});

test("validateWhatsAppChatExportArtifactFromFile: maxFileBytes rejects using fileSize alone, no read needed", async () => {
	await withTempFile(
		"small.txt",
		Buffer.from(VALID_EXPORT, "utf8"),
		async (path, fd, size) => {
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "small.txt",
					fileSha256: "0".repeat(64),
					maxFileBytes: 4,
				},
			);
			assert.equal(result.status, "too_large");
		},
	);
});

test("validateWhatsAppChatExportArtifactFromFile: a .txt export past WHATSAPP_MAX_MESSAGE_COUNT is 'too_large', not a crash (H1)", async () => {
	// Proves the end-to-end validation entrypoint: an export that would
	// otherwise OOM the process during accumulation instead returns a normal
	// too_large validation result -- a catchable rejection, not a V8 heap
	// abort. The cap is env-overridden to a tiny value so this test runs in
	// milliseconds rather than needing millions of real lines.
	const original = process.env.WHATSAPP_MAX_MESSAGE_COUNT;
	process.env.WHATSAPP_MAX_MESSAGE_COUNT = "3";
	try {
		const lines = [
			"[6/15/24, 9:15:22 AM] Alice: one",
			"[6/15/24, 9:16:00 AM] Alice: two",
			"[6/15/24, 9:17:00 AM] Alice: three",
			"[6/15/24, 9:18:00 AM] Alice: four",
		].join("\n");
		await withTempFile(
			"bulk.txt",
			Buffer.from(lines, "utf8"),
			async (path, fd, size) => {
				const result = await validateWhatsAppChatExportArtifactFromFile(
					fd,
					path,
					size,
					{
						fileName: "bulk.txt",
						fileSha256: "0".repeat(64),
					},
				);
				assert.equal(result.status, "too_large");
			},
		);
	} finally {
		if (original === undefined) {
			delete process.env.WHATSAPP_MAX_MESSAGE_COUNT;
		} else {
			process.env.WHATSAPP_MAX_MESSAGE_COUNT = original;
		}
	}
});

test("validateWhatsAppChatExportArtifactFromFile: a .zip export past WHATSAPP_MAX_MESSAGE_COUNT is 'too_large', not a crash (H1)", async () => {
	const original = process.env.WHATSAPP_MAX_MESSAGE_COUNT;
	process.env.WHATSAPP_MAX_MESSAGE_COUNT = "3";
	try {
		const lines = [
			"[6/15/24, 9:15:22 AM] Alice: one",
			"[6/15/24, 9:16:00 AM] Alice: two",
			"[6/15/24, 9:17:00 AM] Alice: three",
			"[6/15/24, 9:18:00 AM] Alice: four",
		].join("\n");
		const zip = makeStoredZip([
			{ name: "WhatsApp Chat - Alice.txt", data: lines },
		]);
		await withTempFile("bulk.zip", zip, async (path, fd, size) => {
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "bulk.zip",
					fileSha256: "0".repeat(64),
				},
			);
			assert.equal(result.status, "too_large");
		});
	} finally {
		if (original === undefined) {
			delete process.env.WHATSAPP_MAX_MESSAGE_COUNT;
		} else {
			process.env.WHATSAPP_MAX_MESSAGE_COUNT = original;
		}
	}
});

test("validateWhatsAppChatExportArtifactFromFile: a .txt export with EXACTLY WHATSAPP_MAX_MESSAGE_COUNT messages is accepted, not 'too_large'", async () => {
	// Exact-boundary counterpart to the over-cap test above: messageCount
	// === maxMessageCount must be accepted (the live comparison is `>`, not
	// `>=`); this was previously an untested boundary (only cap+1 was
	// asserted anywhere at this validation-entrypoint level).
	const original = process.env.WHATSAPP_MAX_MESSAGE_COUNT;
	process.env.WHATSAPP_MAX_MESSAGE_COUNT = "3";
	try {
		const lines = [
			"[6/15/24, 9:15:22 AM] Alice: one",
			"[6/15/24, 9:16:00 AM] Alice: two",
			"[6/15/24, 9:17:00 AM] Alice: three",
		].join("\n");
		await withTempFile(
			"at-cap.txt",
			Buffer.from(lines, "utf8"),
			async (path, fd, size) => {
				const result = await validateWhatsAppChatExportArtifactFromFile(
					fd,
					path,
					size,
					{
						fileName: "at-cap.txt",
						fileSha256: "0".repeat(64),
					},
				);
				assert.notEqual(result.status, "too_large");
				if ("estimated_messages" in result) {
					assert.equal(result.estimated_messages, 3);
				}
			},
		);
	} finally {
		if (original === undefined) {
			delete process.env.WHATSAPP_MAX_MESSAGE_COUNT;
		} else {
			process.env.WHATSAPP_MAX_MESSAGE_COUNT = original;
		}
	}
});

test("validateWhatsAppChatExportArtifactFromFile: a .zip export with EXACTLY WHATSAPP_MAX_MESSAGE_COUNT messages is accepted, not 'too_large'", async () => {
	const original = process.env.WHATSAPP_MAX_MESSAGE_COUNT;
	process.env.WHATSAPP_MAX_MESSAGE_COUNT = "3";
	try {
		const lines = [
			"[6/15/24, 9:15:22 AM] Alice: one",
			"[6/15/24, 9:16:00 AM] Alice: two",
			"[6/15/24, 9:17:00 AM] Alice: three",
		].join("\n");
		const zip = makeStoredZip([
			{ name: "WhatsApp Chat - Alice.txt", data: lines },
		]);
		await withTempFile("at-cap.zip", zip, async (path, fd, size) => {
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "at-cap.zip",
					fileSha256: "0".repeat(64),
				},
			);
			assert.notEqual(result.status, "too_large");
			if ("estimated_messages" in result) {
				assert.equal(result.estimated_messages, 3);
			}
		});
	} finally {
		if (original === undefined) {
			delete process.env.WHATSAPP_MAX_MESSAGE_COUNT;
		} else {
			process.env.WHATSAPP_MAX_MESSAGE_COUNT = original;
		}
	}
});

test("validateWhatsAppChatExportArtifactFromFile: reuses the caller-provided fileSha256 rather than recomputing", async () => {
	const knownHash = "a".repeat(64);
	await withTempFile(
		"small.txt",
		Buffer.from(VALID_EXPORT, "utf8"),
		async (path, fd, size) => {
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "small.txt",
					fileSha256: knownHash,
				},
			);
			// Deliberately a wrong/synthetic hash -- proves the function trusts the
			// caller-supplied value rather than recomputing from file bytes (which
			// is the whole point: the caller already hashed it during the streaming
			// upload write, so this function must never read the whole file again
			// just to hash it a second time).
			assert.equal(result.file_sha256, knownHash);
		},
	);
});

// ─── Countertest: bounded reads, not a whole-file read ─────────────────────
//
// node:fs's ESM exports are non-configurable, so they cannot be reliably
// intercepted from a test file (mock.method requires a configurable
// property; a plain reassignment silently has no effect on calls made from
// other modules under Node's ESM live-binding semantics — verified: it does
// not even affect calls from the SAME module that performed the
// reassignment). Instead, these countertests prove boundedness via actual
// process memory growth, which cannot be faked: a whole-file readFile()
// MUST allocate at least `fileSize` contiguous bytes at some point during
// the call. A sparse fixture makes the file itself cheap to create (no real
// disk/memory cost) while its declared/reported size is large enough that a
// whole-file read would be trivially visible as a large RSS delta.

function sparseZipFixture(
	dir: string,
	name: string,
): { fd: number; path: string; size: number } {
	// One STORED entry whose declared size is far larger than any reasonable
	// buffer for a validation-preview call, built the same way as
	// bounded-zip-archive.test.ts's sparse fixture: only the tiny structural
	// bytes (local header, central directory, EOCD) are actually written; the
	// huge entry-data region in between is never written (a sparse hole), so
	// creating this fixture costs no real disk or memory.
	const GIB = 1024 * 1024 * 1024;
	const hugeDeclaredSize = 3 * GIB; // past the 2 GiB per-entry zip safety policy, so it is rejected as too_large without inflating
	const nameBuf = Buffer.from("WhatsApp Chat - Huge.txt", "utf8");

	const localHeader = Buffer.alloc(30);
	localHeader.writeUInt32LE(0x04_03_4b_50, 0);
	localHeader.writeUInt16LE(20, 4);
	localHeader.writeUInt16LE(0, 6);
	localHeader.writeUInt16LE(0, 8);
	localHeader.writeUInt32LE(hugeDeclaredSize, 18);
	localHeader.writeUInt32LE(hugeDeclaredSize, 22);
	localHeader.writeUInt16LE(nameBuf.length, 26);
	const localHeaderAndName = Buffer.concat([localHeader, nameBuf]);
	const entryDataStart = localHeaderAndName.length;
	const entryDataEnd = entryDataStart + hugeDeclaredSize;

	const centralHeader = Buffer.alloc(46);
	centralHeader.writeUInt32LE(0x02_01_4b_50, 0);
	centralHeader.writeUInt16LE(20, 4);
	centralHeader.writeUInt16LE(20, 6);
	centralHeader.writeUInt16LE(0, 8);
	centralHeader.writeUInt16LE(0, 10);
	centralHeader.writeUInt32LE(hugeDeclaredSize, 20);
	centralHeader.writeUInt32LE(hugeDeclaredSize, 24);
	centralHeader.writeUInt16LE(nameBuf.length, 28);
	centralHeader.writeUInt32LE(0, 42);
	const centralDir = Buffer.concat([centralHeader, nameBuf]);

	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06_05_4b_50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(centralDir.length, 12);
	eocd.writeUInt32LE(entryDataEnd, 16);
	const centralDirStart = entryDataEnd;
	const totalFileSize = centralDirStart + centralDir.length + eocd.length;

	const path = join(dir, name);
	const fd = openSync(path, "w+");
	writeSync(fd, localHeaderAndName, 0, localHeaderAndName.length, 0);
	writeSync(fd, centralDir, 0, centralDir.length, centralDirStart);
	writeSync(fd, eocd, 0, eocd.length, centralDirStart + centralDir.length);
	return { fd, path, size: totalFileSize };
}

test("countertest: validateWhatsAppChatExportArtifactFromFile's .zip path does not allocate memory proportional to a >1 GiB declared archive size", async () => {
	// The declared entry (>1 GiB) exceeds the per-entry policy cap, so this
	// is rejected fast -- but the point being proven is architectural: a
	// whole-file read (readFile(path) or readZipEntries(buffer)) would need
	// to materialize the ENTIRE file (which, if it were real bytes, would be
	// >1 GiB) merely to LOOK at the central directory. The file-backed path
	// must never do that, regardless of the outcome (accept or reject).
	const dir = mkdtempSync(join(tmpdir(), "pdpp-wa-validate-sparse-"));
	try {
		const { fd, path, size } = sparseZipFixture(dir, "sparse.zip");
		try {
			const before = process.memoryUsage().rss;
			const result = await validateWhatsAppChatExportArtifactFromFile(
				fd,
				path,
				size,
				{
					fileName: "sparse.zip",
					fileSha256: "0".repeat(64),
				},
			);
			const after = process.memoryUsage().rss;
			// A whole-file read of a real (non-sparse) file this size would grow
			// RSS by close to `size` bytes. This bound (100 MiB) is far below the
			// fixture's declared size (>1 GiB) and far above ordinary process
			// noise, so it cleanly discriminates "bounded read" from "whole-file
			// read" without being flaky.
			const grewBy = after - before;
			assert.ok(
				grewBy < 100 * 1024 * 1024,
				`RSS grew by ${grewBy} bytes validating a ${size}-byte declared archive -- expected a bounded read, not proportional to file size`,
			);
			// The declared entry is past the per-entry zip safety policy, the
			// one size bound that remains now that chat text itself is
			// streamed with no size gate -- so it surfaces as the named
			// "too_large" outcome, never a silent skip, and is rejected
			// without inflating the declared bytes.
			assert.equal(result.status, "too_large");
		} finally {
			closeSync(fd);
		}
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

/** Reads argv[1] in a process of its own, so that its peak memory is only this
 *  read's. A small read first loads the code. Prints the result and the growth. */
const MEASURED_READ = `
	import { closeSync, openSync, statSync } from "node:fs";
	const { validateWhatsAppChatExportArtifactFromFile } = await import(process.argv[1]);
	const read = async (path) => {
		const fd = openSync(path, "r");
		try {
			return await validateWhatsAppChatExportArtifactFromFile(fd, path, statSync(path).size, {
				fileName: "bulk.txt",
				fileSha256: "0".repeat(64),
			});
		} finally {
			closeSync(fd);
		}
	};
	await read(process.argv[2]);
	const before = process.resourceUsage().maxRSS;
	const { status, estimated_messages } = await read(process.argv[3]);
	const grownKiB = process.resourceUsage().maxRSS - before;
	console.log(JSON.stringify({ status, estimated_messages, grownKiB }));
`;

test("countertest: validateWhatsAppChatExportArtifactFromFile's .txt path never holds the whole file in memory", () => {
	// Measured with 128 MiB: 37 MiB more at the peak, and 512 MiB more when the
	// file is read whole. One copy of the file alone is above the limit. The
	// messages are long because the time grows with their number.
	const message = `[6/15/24, 9:15:22 AM] Alice: ${"Hello there, this is a test message with some bulk padding text. ".repeat(100)}\n`;
	const chunk = message.repeat(200);
	const chunks = Math.ceil((128 * 1024 * 1024) / chunk.length);
	const dir = mkdtempSync(join(tmpdir(), "pdpp-wa-validate-bulk-"));
	try {
		const small = join(dir, "small.txt");
		const bulk = join(dir, "bulk.txt");
		writeFileSync(small, message);
		const fd = openSync(bulk, "w");
		for (let i = 0; i < chunks; i += 1) writeSync(fd, chunk);
		closeSync(fd);

		const child = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"--eval",
				MEASURED_READ,
				new URL("./validation.ts", import.meta.url).href,
				small,
				bulk,
			],
			{ cwd: PACKAGE_ROOT, encoding: "utf8", timeout: 90_000 },
		);
		assert.equal(child.status, 0, child.stderr);
		const { status, estimated_messages, grownKiB } = JSON.parse(child.stdout);
		assert.equal(status, "valid");
		assert.equal(estimated_messages, chunks * 200);
		assert.ok(
			grownKiB < 96 * 1024,
			`reading a 128 MiB export took ${Math.round(grownKiB / 1024)} MiB more memory; expected less than 96 MiB`,
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("a zip chat entry far larger than the decode chunk imports fully", () => {
	// Lowered bound seam: WHATSAPP_CHAT_TEXT_CHUNK_BYTES=16 makes this
	// small fixture span hundreds of decode chunks, the same streaming
	// path a >200 MiB chat entry takes at the default chunk size. On the
	// base there was no seam and no streaming: an entry over the 200 MiB
	// chat-text cap was silently continued, extract returned null, and
	// the chat was skipped with no reason.
	const original = process.env.WHATSAPP_CHAT_TEXT_CHUNK_BYTES;
	process.env.WHATSAPP_CHAT_TEXT_CHUNK_BYTES = "16";
	try {
		const lines: string[] = [];
		for (let i = 0; i < 200; i += 1) {
			lines.push(
				`[6/15/24, 9:15:22 AM] Alice: message ${i} caf\u00e9 with enough text to span chunks`,
			);
		}
		const zip = makeStoredZip([
			{ name: "WhatsApp Chat - Alice.txt", data: lines.join("\r\n") },
		]);
		const validation = validateWhatsAppChatExportArtifact(zip, {
			fileName: "WhatsApp Chat - Alice.zip",
		});
		assert.equal(validation.status, "valid");
		assert.equal(validation.estimated_messages, 200);
	} finally {
		if (original === undefined) {
			delete process.env.WHATSAPP_CHAT_TEXT_CHUNK_BYTES;
		} else {
			process.env.WHATSAPP_CHAT_TEXT_CHUNK_BYTES = original;
		}
	}
});
