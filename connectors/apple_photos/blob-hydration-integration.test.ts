// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end blob hydration coverage for the `photos` stream through the
 * real connector protocol subprocess: hydrated success, oversized/too-large,
 * upload failure, and content-hash dedup across two "export copies" of the
 * same photo. Mirrors google_takeout's photos-integration.test.ts pattern —
 * both connectors share src/local-media-blob-hydration.ts, so this test
 * proves apple_photos wires the SAME hydration contract, not a reimplementation.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	truncate,
	writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	hostStore,
	storesAtEachStop,
} from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

import { buildPhotoRecord } from "./parsers.ts";

const ENTRYPOINT = connectorEntrypoint("apple_photos");

// Bounded fixture bytes: small deterministic buffers, never real photo data.
const TINY_JPEG_A = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
				m.type === "RECORD",
		)
		.filter((m) => m.stream === stream)
		.map((m) => m.data);
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	return new Promise((done, reject) => {
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => done(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

async function withBlobServer<T>(
	handler: (req: IncomingMessage) => Promise<{ body: unknown; status: number }>,
	fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
	const server = createServer((req, res) => {
		handler(req)
			.then(({ body, status }) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(body));
			})
			.catch((err: unknown) => {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: err instanceof Error ? err.message : "test server error",
					}),
				);
			});
	});
	try {
		await new Promise<void>((done, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => done());
		});
		const address = server.address() as AddressInfo;
		return await fn(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((done, reject) => {
			server.close((err) => (err ? reject(err) : done()));
		});
	}
}

async function runApplePhotos(
	exportDir: string,
	env: Record<string, string> = {},
	state: Record<string, unknown> = {},
	stream: {
		resources?: string[];
		time_range?: { since?: string; until?: string };
	} = {},
): Promise<{ messages: EmittedMessage[]; photos: Record<string, unknown>[] }> {
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			APPLE_PHOTOS_EXPORT_DIR: exportDir,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			...env,
		},
		start: {
			scope: { streams: [{ name: "photos", ...stream }] },
			state,
			type: "START",
			protocol_capabilities: ["CONDITIONAL_RECORDS"],
		},
	});
	return {
		messages: result.messages,
		photos: records(result.messages, "photos"),
	};
}

test("photos stream hydrates bytes through the reference blob endpoint", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-hydrate-"));
	try {
		await writeFile(join(dir, "IMG_1111.jpg"), TINY_JPEG_A);
		let uploadedFor: string | null = null;

		await withBlobServer(
			async (req) => {
				assert.equal(req.headers.authorization, "Bearer upload-token");
				assert.equal(req.headers["content-type"], "application/octet-stream");
				const url = new URL(req.url ?? "", "http://127.0.0.1");
				assert.equal(url.searchParams.get("mime_type"), "image/jpeg");
				uploadedFor = url.searchParams.get("record_key");
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: url.searchParams.get("mime_type"),
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const { photos } = await runApplePhotos(dir, {
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(photos.length, 1);
				// The server serves a file only through the record it belongs to.
				assert.equal(uploadedFor, photos[0]?.id);
				assert.equal(photos[0]?.hydration_status, "hydrated");
				assert.equal(photos[0]?.hydration_error, null);
				assert.deepEqual(photos[0]?.blob_ref, {
					blob_id: `blob_sha256_${photos[0]?.content_sha256}`,
					mime_type: "image/jpeg",
					sha256: photos[0]?.content_sha256,
					size_bytes: TINY_JPEG_A.byteLength,
				});
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("photos stream marks hydration failed (not fabricated deletion) and requests a retry when a blob upload fails transiently", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-hydrate-fail-"));
	try {
		await writeFile(join(dir, "IMG_2222.jpg"), TINY_JPEG_A);

		await withBlobServer(
			async () => ({
				body: { error: "synthetic upload failure" },
				status: 500,
			}),
			async (baseUrl) => {
				const { messages, photos } = await runApplePhotos(dir, {
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(
					photos.length,
					1,
					"the record is still emitted even though hydration failed",
				);
				const contentSha256 = createHash("sha256")
					.update(TINY_JPEG_A)
					.digest("hex");
				assert.equal(photos[0]?.content_sha256, contentSha256);
				assert.equal(
					photos[0]?.id,
					createHash("sha256")
						.update(`photo|${contentSha256}`)
						.digest("hex")
						.slice(0, 24),
				);
				assert.equal(photos[0]?.hydration_status, "failed");
				assert.deepEqual(photos[0]?.blob_ref, null);
				const retry = messages.find(
					(message) =>
						message.type === "SKIP_RESULT" &&
						message.reason === "photo_blob_upload_incomplete",
				);
				assert.ok(retry && retry.type === "SKIP_RESULT");
				assert.deepEqual(retry.recovery_hint, {
					action: "retry_by_runtime",
					retryable: true,
				});
				assert.equal(
					messages.some(
						(message) =>
							message.type === "STATE" && message.stream === "photos",
					),
					false,
					"retryable hydration must not acknowledge the photos checkpoint",
				);
				assert.ok(
					messages.some(
						(message) =>
							message.type === "PROGRESS" &&
							message.stream === "photos" &&
							message.message.includes("1 photo still needs upload"),
					),
				);
				assert.match(String(photos[0]?.hydration_error), /500/);
				assert.doesNotMatch(String(photos[0]?.hydration_error), /IMG_2222/);
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("hydrated media keeps the blob descriptor's exact byte count", () => {
	const sha256 = "b".repeat(64);
	const blobRef = {
		blob_id: `blob_sha256_${sha256}`,
		mime_type: "image/jpeg",
		sha256,
		size_bytes: 8,
	};
	const record = buildPhotoRecord(
		{ path: "unused", sizeBytes: 12, mtimeIso: "2025-01-02T03:00:00.000Z" },
		"fixture.jpg",
		{
			blobRef,
			contentSha256: sha256,
			hydrationError: null,
			hydrationStatus: "hydrated",
			sizeBytes: 12,
		},
	);
	assert.equal(record.size_bytes, 8);
	assert.deepEqual(record.blob_ref, blobRef);
});

test("a hydrated movie keeps its QuickTime type without inventing capture metadata", () => {
	const sha256 = "c".repeat(64);
	const blobRef = {
		blob_id: `blob_sha256_${sha256}`,
		mime_type: "video/quicktime",
		sha256,
		size_bytes: 10,
	};
	const record = buildPhotoRecord(
		{ path: "unused", sizeBytes: 10, mtimeIso: "2025-01-02T03:00:00.000Z" },
		"fixture.MOV",
		{
			blobRef,
			contentSha256: sha256,
			hydrationError: null,
			hydrationStatus: "hydrated",
			sizeBytes: 10,
		},
	);
	assert.equal(record.content_type, "video/quicktime");
	assert.equal(record.file_modified_at, "2025-01-02T03:00:00.000Z");
	assert.deepEqual(
		[
			record.taken_at,
			record.latitude,
			record.longitude,
			record.camera_make,
			record.camera_model,
		],
		[null, null, null, null, null],
	);
});

test("photos stream keeps an original above the old local threshold instead of skipping it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-oversized-"));
	try {
		await writeFile(join(dir, "big.jpg"), TINY_JPEG_A);

		const { photos } = await runApplePhotos(dir, {
			PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES: "1",
		});

		assert.equal(photos.length, 1);
		assert.equal(photos[0]?.hydration_status, "unavailable");
		assert.equal(photos[0]?.blob_ref, null);
		assert.equal(
			photos[0]?.content_sha256,
			createHash("sha256").update(TINY_JPEG_A).digest("hex"),
		);
		assert.equal(photos[0]?.size_bytes, TINY_JPEG_A.byteLength);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

/** A synthetic loopback upload, never a real photo service. */
function runHydratedApplePhotos(
	dir: string,
	state: Record<string, unknown> = {},
	stream: {
		resources?: string[];
		time_range?: { since?: string; until?: string };
	} = {},
) {
	return withBlobServer(blobOkHandler, (baseUrl) =>
		runApplePhotos(
			dir,
			{ PDPP_BLOB_UPLOAD_TOKEN: "fixture-upload", PDPP_RS_URL: baseUrl },
			state,
			stream,
		),
	);
}

function photosCursor(messages: readonly EmittedMessage[]) {
	const saved = messages.find(
		(m) => m.type === "STATE" && m.stream === "photos",
	);
	return saved?.type === "STATE"
		? (saved.cursor as Record<string, unknown>)
		: undefined;
}

test("a file over the old size limit replaces the record that an earlier import made of it", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-former-"));
	try {
		const clip = join(dir, "IMG_1111.mov");
		const size = 26 * 1024 * 1024;
		await writeFile(clip, "");
		await truncate(clip, size);
		await writeFile(join(dir, "IMG_2222.jpg"), TINY_JPEG_A);

		const { messages } = await runHydratedApplePhotos(dir);

		const sent = messages.flatMap((m) => (m.type === "RECORD" ? [m] : []));
		assert.equal(sent.filter((m) => m.op !== "delete").length, 2);
		assert.deepEqual(
			sent.filter((m) => m.op === "delete").map((m) => m.key),
			[
				createHash("sha256")
					.update(JSON.stringify(["photo-path", clip, size]))
					.digest("hex")
					.slice(0, 24),
			],
		);
		assert.equal(photosCursor(messages)?.replacing, undefined);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("the earlier record stays when the hydrated one taking its place is not selected", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-unselected-"));
	try {
		const clip = join(dir, "IMG_1111.mov");
		const size = 26 * 1024 * 1024;
		await writeFile(clip, "");
		await truncate(clip, size);
		const formerId = createHash("sha256")
			.update(JSON.stringify(["photo-path", clip, size]))
			.digest("hex")
			.slice(0, 24);

		const { photos, messages } = await runHydratedApplePhotos(
			dir,
			{},
			{ resources: [formerId] },
		);
		assert.deepEqual(photos, []);
		const cursor = photosCursor(messages);
		assert.ok(cursor);
		assert.ok(Object.hasOwn(cursor.replacing as object, formerId));
		assert.doesNotMatch(
			JSON.stringify(cursor),
			/IMG_1111|pdpp-apple-photos-unselected/,
		);
		const next = await runHydratedApplePhotos(dir, { photos: cursor });
		assert.deepEqual(
			next.messages.flatMap((m) =>
				m.type === "RECORD" && m.op === "delete" ? [m.key] : [],
			),
			[formerId],
		);
		assert.equal(photosCursor(next.messages)?.replacing, undefined);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a file without uploaded original bytes does not release its old record", async () => {
	const dir = await mkdtemp(
		join(tmpdir(), "pdpp-apple-photos-deferred-former-"),
	);
	try {
		const clip = join(dir, "IMG_1111.mov");
		const size = 26 * 1024 * 1024;
		await writeFile(clip, "");
		await truncate(clip, size);
		const formerId = createHash("sha256")
			.update(JSON.stringify(["photo-path", clip, size]))
			.digest("hex")
			.slice(0, 24);
		const first = await runApplePhotos(dir);
		const sent = first.messages.flatMap((m) =>
			m.type === "RECORD" ? [m] : [],
		);
		assert.equal(sent.length, 1);
		assert.notEqual(sent[0]?.op, "delete");
		assert.equal(sent[0]?.data.hydration_status, "unavailable");
		const cursor = photosCursor(first.messages);
		assert.ok(cursor);
		assert.ok(Object.hasOwn(cursor.replacing as object, formerId));
		const before = new Map<string, Record<string, unknown>>([
			[formerId, { id: formerId }],
		]);
		for (const at of storesAtEachStop(first.messages, before))
			assert.ok(at.has(formerId));
		const next = await runHydratedApplePhotos(dir, { photos: cursor });
		assert.deepEqual(
			[...hostStore(next.messages, hostStore(first.messages, before)).keys()],
			[String(sent[0]?.data.id)],
		);
		assert.equal(photosCursor(next.messages)?.replacing, undefined);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a date limit does not delete an old photo before its replacement can be emitted", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-dated-former-"));
	try {
		const clip = join(dir, "IMG_1111.mov");
		const size = 26 * 1024 * 1024;
		await writeFile(clip, "");
		await truncate(clip, size);
		const until = (await stat(clip)).mtime.toISOString();
		const first = await runHydratedApplePhotos(
			dir,
			{},
			{ time_range: { until } },
		);
		assert.equal(
			first.messages.some((m) => m.type === "RECORD" && m.op === "delete"),
			false,
		);
		// The runtime holds bounded progress when it filters a record at until;
		// whether that cursor is emitted or not, the unrestricted scan retries.
		const cursor = photosCursor(first.messages);
		const next = await runHydratedApplePhotos(
			dir,
			cursor ? { photos: cursor } : {},
		);
		assert.equal(
			next.messages.filter((m) => m.type === "RECORD" && m.op === "delete")
				.length,
			1,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a sync that stops anywhere while it replaces an earlier record keeps the video, and the next one leaves it once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-stopped-"));
	try {
		const clip = join(dir, "IMG_1111.mov");
		const size = 26 * 1024 * 1024;
		await writeFile(clip, "");
		await truncate(clip, size);
		const formerId = createHash("sha256")
			.update(JSON.stringify(["photo-path", clip, size]))
			.digest("hex")
			.slice(0, 24);

		const { messages } = await runHydratedApplePhotos(dir);
		const sent = messages.flatMap((m) => (m.type === "RECORD" ? [m] : []));
		assert.equal(sent.length, 2);
		const replacement = sent.find((m) => m.op !== "delete");
		assert.ok(replacement);
		const next = await runHydratedApplePhotos(dir);
		const before = new Map<string, Record<string, unknown>>([
			[formerId, { id: formerId }],
		]);
		for (const at of storesAtEachStop(messages, before)) {
			assert.ok(at.has(formerId) || at.has(String(replacement.key)));
			assert.deepEqual(
				[...hostStore(next.messages, at).keys()],
				[String(replacement.key)],
			);
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

for (const status of [403, 415]) {
	test(`photos stream preserves a permanently rejected upload (${status}) without acknowledging STATE`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-rejected-"));
		try {
			await writeFile(join(dir, "IMG_rejected.jpg"), TINY_JPEG_A);
			await withBlobServer(
				async () => ({ body: { error: "fixture rejection" }, status }),
				async (baseUrl) => {
					const { messages, photos } = await runApplePhotos(dir, {
						PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
						PDPP_RS_URL: baseUrl,
					});
					const digest = createHash("sha256").update(TINY_JPEG_A).digest("hex");
					assert.equal(photos.length, 1);
					assert.equal(photos[0]?.content_sha256, digest);
					assert.equal(
						photos[0]?.id,
						createHash("sha256")
							.update(`photo|${digest}`)
							.digest("hex")
							.slice(0, 24),
					);
					assert.equal(photos[0]?.hydration_status, "failed");
					assert.equal(photos[0]?.blob_ref, null);
					assert.match(
						String(photos[0]?.hydration_error),
						new RegExp(String(status)),
					);
					assertPhotoGap(messages, "photo_blob_upload_needs_attention", {
						action: "manual_action_required",
						retryable: false,
					});
					assertPhotoCoverage(
						messages,
						"1 photo needs attention before upload",
					);
				},
			);
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
	});
}

test("a photo that cannot be read has one record, under the same id, once it can be read", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("requires POSIX file mode enforcement on the fixture");
		return;
	}
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-unreadable-"));
	try {
		const unreadableName = "IMG_unreadable.jpg";
		const unreadable = join(dir, unreadableName);
		await writeFile(
			unreadable,
			Buffer.concat([TINY_JPEG_A, Buffer.from("B")]),
			{
				mode: 0o600,
			},
		);
		await writeFile(join(dir, "IMG_readable.jpg"), TINY_JPEG_A);
		await chmod(unreadable, 0);
		await assert.rejects(readFile(unreadable), { code: "EACCES" });
		await withBlobServer(
			async (req) => {
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: "image/jpeg",
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const env = {
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				};
				const { messages, photos } = await runApplePhotos(dir, env);
				assert.deepEqual(
					photos.map((photo) => [photo.filename, photo.hydration_status]),
					[["IMG_readable.jpg", "hydrated"]],
				);
				await chmod(unreadable, 0o600);
				const later = await runApplePhotos(dir, env);
				assert.deepEqual(
					new Set([...photos, ...later.photos].map((photo) => photo.id)).size,
					2,
					"one stored record for each photo",
				);
				assertPhotoGap(messages, "photo_file_read_incomplete", {
					action: "retry_by_runtime",
					retryable: true,
				});
				assertPhotoCoverage(messages, "1 photo couldn't be read");
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("photos stream keeps readable siblings when one file cannot be statted, and retries without acknowledging STATE", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("requires POSIX directory mode enforcement on the fixture");
		return;
	}
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-unstatable-"));
	const locked = join(dir, "locked");
	try {
		// A directory with read but no search permission lists its entries yet
		// fails stat() on each of them: a file-local error, not a systemic one.
		await mkdir(locked);
		await writeFile(join(locked, "IMG_locked.jpg"), TINY_JPEG_A);
		await writeFile(join(dir, "IMG_readable.jpg"), TINY_JPEG_A);
		// With no permission at all, the directory cannot even be opened.
		for (const mode of [0o400, 0]) {
			await chmod(locked, mode);
			await assert.rejects(stat(join(locked, "IMG_locked.jpg")), {
				code: "EACCES",
			});
			const { messages, photos } = await runApplePhotos(dir);
			assert.equal(photos.length, 1);
			assert.equal(photos[0]?.filename, "IMG_readable.jpg");
			// No upload credential here, so a separate upload gap is also reported.
			const gaps = messages.filter(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "photo_file_read_incomplete",
			);
			assert.equal(gaps.length, 1);
			assert.ok(gaps[0]?.type === "SKIP_RESULT");
			assert.deepEqual(gaps[0].recovery_hint, {
				action: "retry_by_runtime",
				retryable: true,
			});
			assert.ok(
				!messages.some(
					(message) => message.type === "STATE" && message.stream === "photos",
				),
			);
			assertPhotoCoverage(messages, "1 photo couldn't be read");
		}
	} finally {
		await chmod(locked, 0o700).catch(() => undefined);
		await rm(dir, { force: true, recursive: true });
	}
});

function assertPhotoGap(
	messages: readonly EmittedMessage[],
	reason: string,
	hint: { action: string; retryable: boolean },
): void {
	const gaps = messages.filter(
		(message) => message.type === "SKIP_RESULT" && message.stream === "photos",
	);
	assert.equal(gaps.length, 1);
	const gap = gaps[0];
	assert.ok(gap?.type === "SKIP_RESULT");
	assert.equal(gap.reason, reason);
	assert.deepEqual(gap.recovery_hint, hint);
	// What is stored can be saved, but the place itself does not move.
	assert.equal(photosCursor(messages)?.last_modified, undefined);
}

function assertPhotoCoverage(
	messages: readonly EmittedMessage[],
	text: string,
): void {
	assert.ok(
		messages.some(
			(message) =>
				message.type === "PROGRESS" &&
				message.stream === "photos" &&
				message.message.includes(text),
		),
	);
}

test("photos stream dedupes identical-content files discovered under different names/subdirectories to one record", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-dedup-"));
	try {
		// Simulates the same photo present in two different Photos.app album
		// exports — same bytes, different filename and directory.
		await mkdir(join(dir, "album-1"), { recursive: true });
		await mkdir(join(dir, "album-2-copy"), { recursive: true });
		await writeFile(join(dir, "album-1", "IMG_3333.jpg"), TINY_JPEG_A);
		await writeFile(
			join(dir, "album-2-copy", "IMG_3333_copy.jpg"),
			TINY_JPEG_A,
		);

		const { photos } = await runApplePhotos(dir);

		// Both files were discovered and hydrated, but since content_sha256 is
		// identical, buildPhotoRecord derives the same `id` for both — the
		// record itself (a mutable_state stream keyed by id) collapses to one
		// logical photo rather than two duplicate entries.
		const ids = new Set(photos.map((p) => p.id));
		assert.equal(
			photos.length,
			2,
			"both files are discovered/hydrated independently",
		);
		assert.equal(
			ids.size,
			1,
			"identical content collapses to a single record id (dedup by content hash)",
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("photos stream reports once per run that bytes were not uploaded when the runtime gave no blob upload credential", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-nogap-"));
	try {
		await writeFile(join(dir, "IMG_1111.jpg"), TINY_JPEG_A);
		await writeFile(join(dir, "IMG_2222.jpg"), Buffer.from([0xff, 0xd8, 0x01]));
		const { messages, photos } = await runApplePhotos(dir, {
			PDPP_OWNER_TOKEN: "legacy-owner-secret",
			PDPP_RS_URL: "http://rs.local",
		});
		assert.equal(photos.length, 2);
		for (const photo of photos) {
			assert.equal(photo.hydration_status, "unavailable");
		}
		const gaps = messages.filter(
			(m) => m.type === "SKIP_RESULT" && m.reason === "blob_upload_unavailable",
		);
		assert.equal(gaps.length, 1, "exactly one gap per run, not per photo");
		assert.ok(
			!JSON.stringify(messages).includes("legacy-owner-secret"),
			"token value leaked into the protocol stream",
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

function blobOkHandler(req: IncomingMessage) {
	return readRequestBody(req).then((body) => {
		const sha256 = createHash("sha256").update(body).digest("hex");
		const url = new URL(req.url ?? "", "http://127.0.0.1");
		return {
			body: {
				blob_id: `blob_sha256_${sha256}`,
				mime_type: url.searchParams.get("mime_type"),
				object: "blob",
				sha256,
				size_bytes: body.byteLength,
			},
			status: 200,
		};
	});
}

test("photos at threshold-1, threshold and threshold+1 all finish uploading", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-threshold-"));
	try {
		await writeFile(join(dir, "below.jpg"), Buffer.alloc(7, 0x61));
		await writeFile(join(dir, "at.jpg"), Buffer.alloc(8, 0x62));
		await writeFile(join(dir, "above.jpg"), Buffer.alloc(9, 0x63));
		await withBlobServer(blobOkHandler, async (baseUrl) => {
			const { photos } = await runApplePhotos(dir, {
				PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES: "8",
				PDPP_BLOB_UPLOAD_TOKEN: "test-token",
				PDPP_RS_URL: baseUrl,
			});
			assert.equal(photos.length, 3);
			assert.deepEqual(photos.map((photo) => photo.hydration_status).sort(), [
				"hydrated",
				"hydrated",
				"hydrated",
			]);
			assert.deepEqual(
				photos
					.map((photo) => photo.size_bytes)
					.sort((a, b) => Number(a) - Number(b)),
				[7, 8, 9],
			);
			assert.equal(new Set(photos.map((photo) => photo.id)).size, 3);
		});
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a large photo and a large video both finish uploading", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-mixed-"));
	try {
		await writeFile(join(dir, "big.jpg"), Buffer.alloc(64, 0x64));
		await writeFile(join(dir, "big.mov"), Buffer.alloc(64, 0x65));
		const mimeTypes: (string | null)[] = [];
		await withBlobServer(
			async (req) => {
				mimeTypes.push(
					new URL(req.url ?? "", "http://127.0.0.1").searchParams.get(
						"mime_type",
					),
				);
				return blobOkHandler(req);
			},
			async (baseUrl) => {
				const { photos } = await runApplePhotos(dir, {
					PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES: "8",
					PDPP_BLOB_UPLOAD_TOKEN: "test-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(photos.length, 2);
				assert.ok(
					photos.every((photo) => photo.hydration_status === "hydrated"),
				);
				assert.deepEqual(mimeTypes.sort(), ["image/jpeg", "video/quicktime"]);
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a remote size refusal is its own named gap and is saved for the next run", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-refused-"));
	try {
		const bytes = Buffer.alloc(64, 0x66);
		await writeFile(join(dir, "big.jpg"), bytes);
		await withBlobServer(
			async () => ({ body: { error: "too large" }, status: 413 }),
			async (baseUrl) => {
				const { messages, photos } = await runApplePhotos(dir, {
					PDPP_APPLE_PHOTOS_MAX_PHOTO_BYTES: "8",
					PDPP_BLOB_UPLOAD_TOKEN: "test-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(photos.length, 1);
				const sha256 = createHash("sha256").update(bytes).digest("hex");
				assert.equal(photos[0]?.content_sha256, sha256);
				assert.equal(photos[0]?.hydration_status, "failed");
				assert.equal(photos[0]?.blob_ref, null);
				const gaps = messages.filter(
					(message) => message.type === "SKIP_RESULT",
				);
				assert.equal(gaps.length, 1);
				assert.ok(gaps[0]?.type === "SKIP_RESULT");
				assert.equal(gaps[0].reason, "photo_blob_upload_too_large");
				assert.deepEqual(gaps[0].diagnostics, {
					record_ids: [photos[0]?.id],
					size_refused_count: 1,
				});
				assert.deepEqual(gaps[0].recovery_hint, {
					action: "retry_by_runtime",
					retryable: true,
				});
				const state = messages.find(
					(message) => message.type === "STATE" && message.stream === "photos",
				);
				assert.ok(state?.type === "STATE");
				assert.deepEqual(
					(state.cursor as Record<string, unknown>).pending_photo_ids,
					[photos[0]?.id],
				);
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a size-refused original recovers on the next run as one stable record", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-recovery-"));
	try {
		await writeFile(join(dir, "big.jpg"), Buffer.alloc(64, 0x67));
		let cursor: Record<string, unknown> | undefined;
		let refusedId: unknown;
		await withBlobServer(
			async () => ({ body: { error: "too large" }, status: 413 }),
			async (baseUrl) => {
				const { messages, photos } = await runApplePhotos(dir, {
					PDPP_BLOB_UPLOAD_TOKEN: "test-token",
					PDPP_RS_URL: baseUrl,
				});
				refusedId = photos[0]?.id;
				const state = messages.find(
					(message) => message.type === "STATE" && message.stream === "photos",
				);
				assert.ok(state?.type === "STATE");
				cursor = state.cursor as Record<string, unknown>;
				assert.deepEqual(cursor.pending_photo_ids, [refusedId]);
			},
		);
		await withBlobServer(blobOkHandler, async (baseUrl) => {
			const { messages, photos } = await runApplePhotos(
				dir,
				{ PDPP_BLOB_UPLOAD_TOKEN: "test-token", PDPP_RS_URL: baseUrl },
				{ photos: cursor },
			);
			assert.equal(photos.length, 1);
			assert.equal(photos[0]?.id, refusedId);
			assert.equal(photos[0]?.hydration_status, "hydrated");
			const state = messages.find(
				(message) => message.type === "STATE" && message.stream === "photos",
			);
			assert.ok(state?.type === "STATE");
			assert.equal(
				(state.cursor as Record<string, unknown>).pending_photo_ids,
				undefined,
			);
		});
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a size refusal does not release the checkpoint while another upload failed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-refused-mixed-"));
	try {
		await writeFile(join(dir, "a-big.jpg"), Buffer.alloc(64, 0x61));
		await writeFile(join(dir, "b-flaky.jpg"), Buffer.alloc(64, 0x62));
		let calls = 0;
		await withBlobServer(
			async () => {
				calls += 1;
				return calls === 1
					? { body: { error: "too large" }, status: 413 }
					: { body: { error: "busy" }, status: 500 };
			},
			async (baseUrl) => {
				const { messages } = await runApplePhotos(dir, {
					PDPP_BLOB_UPLOAD_TOKEN: "test-token",
					PDPP_RS_URL: baseUrl,
				});
				const reasons = messages
					.filter((message) => message.type === "SKIP_RESULT")
					.map((message) => (message as { reason?: string }).reason);
				assert.ok(reasons.includes("photo_blob_upload_too_large"));
				assert.ok(reasons.includes("photo_blob_upload_incomplete"));
				assert.ok(
					!messages.some(
						(message) =>
							message.type === "STATE" && message.stream === "photos",
					),
					"the failed upload holds the checkpoint",
				);
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

for (const [when, uploads] of [
	["while its key is computed", 0],
	["just before its upload", 1],
] as const)
	test(`a photo that changes ${when} is not saved under its old key`, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-mutated-"));
		t.after(() => rm(root, { force: true, recursive: true }));
		const dir = join(root, "export");
		await mkdir(dir);
		const source = join(dir, "photo.jpg");
		await writeFile(source, TINY_JPEG_A);
		const changed = Buffer.from(TINY_JPEG_A);
		changed.writeUInt8(changed.readUInt8(5) ^ 1, 5);
		const hook = join(root, "change.mjs");
		await writeFile(
			hook,
			`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const original = fs.createReadStream; let opened = 0;
const change = () => fs.writeFileSync(${JSON.stringify(source)}, Buffer.from(${JSON.stringify([...changed])}));
fs.createReadStream = function(path, ...args) {
  if (path !== ${JSON.stringify(source)}) return original.call(this, path, ...args);
  opened += 1;
  if (${uploads} === 1 && opened === 2) change();
  const stream = original.call(this, path, ...args);
  if (${uploads} === 0 && opened === 1) stream.once('end', change);
  return stream;
}; syncBuiltinESMExports();`,
		);
		let uploaded = 0;
		await withBlobServer(
			async (req) => {
				uploaded++;
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
						mime_type: "image/jpeg",
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const { photos, messages } = await runApplePhotos(dir, {
					PDPP_RS_URL: baseUrl,
					PDPP_BLOB_UPLOAD_TOKEN: "fixture-token",
					NODE_OPTIONS: `--import=${hook}`,
				});
				assert.deepEqual(
					await readFile(source),
					changed,
					"the fixture actually changed the file after first read",
				);
				assert.equal(uploaded, uploads);
				assert.deepEqual(photos, []);
				assert.ok(
					messages.some(
						(m) =>
							m.type === "SKIP_RESULT" &&
							m.stream === "photos" &&
							m.reason === "photo_file_read_incomplete",
					),
				);
				assert.ok(
					!messages.some((m) => m.type === "STATE" && m.stream === "photos"),
				);
			},
		);
	});
