// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * GroupMe attachments-stream tests (production seam).
 *
 * Covers the two defects behind the live UAT blob-404 storm on
 * `POST /v1/blobs?stream=attachments&record_key=attachment:image`:
 *
 * 1. Manifest gap (fixed in manifests/groupme.json): the connector uploaded
 *    with `stream: "attachments"` but the manifest never declared that
 *    stream, so the RS `hasManifestStream` check 404'd every upload. Covered
 *    by reference-implementation/test/rs-blobs-upload-groupme-attachments-manifest.test.ts.
 * 2. record_key collision (fixed here): every image attachment in a run
 *    shared the constant record_key `attachment:image` (same for
 *    `attachment:file`), so distinct attachments were indistinguishable to
 *    the RS blob store's record_key-scoped binding. attachmentRecordId
 *    derives a unique key per (message, position, URL).
 *
 * Also covers: attachmentContentType no longer sends the bogus MIME type
 * `image/file` for file attachments, and normalizeOneAttachment emits a
 * first-class `attachments` record (matching gmail/whatsapp/imessage/
 * claude_code convention) whenever the stream is requested.
 */

import assert, { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "vitest";
import {
	attachmentContentType,
	attachmentRecordId,
	normalizeAttachmentContentType,
	normalizeAttachments,
	normalizeOneAttachment,
	resolveUploadMimeType,
} from "./index.ts";

it("uses declared image metadata even when no URL is present", () => {
	strictEqual(
		attachmentContentType({ type: "image", url: null }),
		"image/jpeg",
	);
});

it("uses an observed document MIME type over the generic file guess", () => {
	strictEqual(
		resolveUploadMimeType("application/pdf", "application/octet-stream"),
		"application/pdf",
	);
});

describe("GroupMe attachments stream (production seam)", () => {
	describe("attachmentRecordId (record_key uniqueness)", () => {
		it("derives distinct record keys for two different attachments in the same message", () => {
			const first = attachmentRecordId(
				"msg.1",
				0,
				"https://i.groupme.com/a.jpg",
			);
			const second = attachmentRecordId(
				"msg.1",
				1,
				"https://i.groupme.com/b.jpg",
			);
			assert.notStrictEqual(
				first,
				second,
				"distinct attachments must not collapse onto one record_key",
			);
		});

		it("derives distinct record keys for the same-position attachment across different messages", () => {
			const messageOne = attachmentRecordId(
				"msg.1",
				0,
				"https://i.groupme.com/a.jpg",
			);
			const messageTwo = attachmentRecordId(
				"msg.2",
				0,
				"https://i.groupme.com/a.jpg",
			);
			assert.notStrictEqual(
				messageOne,
				messageTwo,
				"record_key must be scoped to the owning message",
			);
		});

		it("is stable (reproducible) for the same message/index/url across runs", () => {
			const a = attachmentRecordId("msg.1", 0, "https://i.groupme.com/a.jpg");
			const b = attachmentRecordId("msg.1", 0, "https://i.groupme.com/a.jpg");
			strictEqual(
				a,
				b,
				"re-collecting the same message must derive the same record_key (dedup-safe)",
			);
		});

		it("never reproduces the pre-fix constant-per-type record_key shape", () => {
			const id = attachmentRecordId("msg.1", 0, "https://i.groupme.com/a.jpg");
			assert.notStrictEqual(
				id,
				"attachment:image",
				"must not regress to the old type-only record_key",
			);
		});
	});

	describe("attachmentContentType (MIME type correctness)", () => {
		it("uses image/jpeg for image attachments", () => {
			strictEqual(
				attachmentContentType({
					type: "image",
					url: "https://i.groupme.com/a.jpg",
				}),
				"image/jpeg",
			);
		});

		it("does NOT send the bogus 'image/file' MIME type for file attachments", () => {
			const mimeType = attachmentContentType({
				type: "file",
				url: "https://i.groupme.com/a.pdf",
			});
			assert.notStrictEqual(mimeType, "image/file");
			strictEqual(mimeType, "application/octet-stream");
		});
	});

	describe("resolveUploadMimeType (prefer observed Content-Type over the guess)", () => {
		it("prefers a real observed PNG content-type over the image/jpeg guess", () => {
			strictEqual(
				resolveUploadMimeType("image/png", "image/jpeg"),
				"image/png",
			);
		});

		it("prefers a real observed GIF content-type over the image/jpeg guess", () => {
			strictEqual(
				resolveUploadMimeType("image/gif", "image/jpeg"),
				"image/gif",
			);
		});

		it("falls back to the guess when the provider omitted Content-Type", () => {
			strictEqual(resolveUploadMimeType(null, "image/jpeg"), "image/jpeg");
		});

		it("falls back to the guess when the observed header failed normalization (malformed/invalid)", () => {
			strictEqual(
				resolveUploadMimeType(null, "application/octet-stream"),
				"application/octet-stream",
			);
		});
	});

	describe("normalizeOneAttachment / normalizeAttachments (attachments stream emission)", () => {
		it("emits an 'attachments' record for an image attachment when the stream is requested", async () => {
			const emitted: unknown[] = [];
			const uploader = async () => ({
				blob_id: "blob_1",
				mime_type: "image/jpeg",
				sha256: "sha1",
				size_bytes: 10,
			});

			const result = await normalizeOneAttachment(
				{ type: "image", url: "https://i.groupme.com/a.jpg", name: null },
				0,
				"msg.1",
				"group_messages",
				uploader,
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);

			strictEqual(result.blob_id, "blob_1");
			strictEqual(emitted.length, 1);
			const record = emitted[0] as Record<string, unknown>;
			strictEqual(record.message_id, "msg.1");
			strictEqual(record.message_stream, "group_messages");
			strictEqual(record.type, "image");
			strictEqual(record.hydration_status, "hydrated");
			deepStrictEqual(record.blob_ref, {
				blob_id: "blob_1",
				mime_type: "image/jpeg",
				sha256: "sha1",
				size_bytes: 10,
			});
		});

		it("does not emit an attachments record when the stream is not requested (emitAttachmentRecord undefined)", async () => {
			const uploader = async () => ({
				blob_id: "blob_1",
				mime_type: "image/jpeg",
				sha256: "sha1",
				size_bytes: 10,
			});
			const result = await normalizeOneAttachment(
				{ type: "image", url: "https://i.groupme.com/a.jpg", name: null },
				0,
				"msg.1",
				"group_messages",
				uploader,
				undefined,
			);
			strictEqual(
				result.blob_id,
				"blob_1",
				"inline blob_id embedding is preserved regardless of stream request",
			);
		});

		it("records hydration_status=failed with a preserved error when the uploader throws", async () => {
			const emitted: unknown[] = [];
			const uploader = () =>
				Promise.reject(
					new Error(
						"blob upload failed (404): Stream 'attachments' not found for connector groupme",
					),
				);

			await normalizeOneAttachment(
				{ type: "image", url: "https://i.groupme.com/a.jpg", name: null },
				0,
				"msg.1",
				"group_messages",
				uploader,
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);

			const record = emitted[0] as Record<string, unknown>;
			strictEqual(record.hydration_status, "failed");
			strictEqual(record.blob_ref, null);
			strictEqual("blob_id" in record, false);
			assert.match(
				String(record.hydration_error),
				/Stream 'attachments' not found/,
			);
		});

		it("records provider-unavailable media without claiming blob bytes", async () => {
			const emitted: unknown[] = [];
			await normalizeOneAttachment(
				{ type: "image", url: "https://i.groupme.com/gone.jpg", name: null },
				0,
				"msg.1",
				"group_messages",
				() =>
					Promise.resolve({
						kind: "unavailable",
						reason: "provider_object_unavailable",
					}),
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);

			const record = emitted[0] as Record<string, unknown>;
			strictEqual(record.hydration_status, "unavailable");
			strictEqual(record.blob_ref, null);
			strictEqual(record.hydration_error, "provider_object_unavailable");
		});

		it("preserves the legacy null uploader result as deferred hydration", async () => {
			const emitted: unknown[] = [];
			await normalizeOneAttachment(
				{
					type: "image",
					url: "https://i.groupme.com/deferred.jpg",
					name: null,
				},
				0,
				"msg.1",
				"group_messages",
				() => Promise.resolve(null),
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);

			const record = emitted[0] as Record<string, unknown>;
			strictEqual(record.hydration_status, "deferred");
			strictEqual(record.blob_ref, null);
			strictEqual(record.hydration_error, null);
		});

		it("does not emit an attachments record for location/emoji attachments (no blob to hydrate)", async () => {
			const emitted: unknown[] = [];
			await normalizeOneAttachment(
				{ type: "emoji", url: "https://i.groupme.com/emoji.png", name: null },
				0,
				"msg.1",
				"group_messages",
				undefined,
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);
			strictEqual(emitted.length, 0);
		});

		it("keeps the id of a file sent without a link and records it as not collected", async () => {
			const emitted: Record<string, unknown>[] = [];
			const normalized = await normalizeOneAttachment(
				{ type: "file", file_id: "abc-123" },
				0,
				"msg.1",
				"group_messages",
				() => Promise.reject(new Error("nothing to download")),
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);
			deepStrictEqual(normalized, {
				type: "file",
				url: null,
				name: null,
				file_id: "abc-123",
			});
			deepStrictEqual(emitted, [
				{
					id: attachmentRecordId("msg.1", 0, null),
					message_id: "msg.1",
					message_stream: "group_messages",
					type: "file",
					content_type: "application/octet-stream",
					size_bytes: null,
					content_sha256: null,
					hydration_status: "unavailable",
					hydration_error: "attachment_link_missing",
					blob_ref: null,
				},
			]);
		});

		it("keeps which message a reply answers", async () => {
			const [reply, emoji] = await normalizeAttachments(
				[
					{ type: "reply", reply_id: "msg.0", base_reply_id: "msg.00" },
					{ type: "emoji" },
				],
				"msg.1",
				"group_messages",
				undefined,
				() => Promise.reject(new Error("a reply is not a file")),
			);
			deepStrictEqual(reply, {
				type: "reply",
				url: null,
				name: null,
				reply_id: "msg.0",
				base_reply_id: "msg.00",
			});
			deepStrictEqual(emoji, { type: "emoji", url: null, name: null });
		});

		it("uses the emitted attachment id as the upload record key", async () => {
			const url = "https://i.groupme.com/a.jpg";
			const emitted: Record<string, unknown>[] = [];
			const calls: Array<[string, string, string]> = [];
			await normalizeOneAttachment(
				{ type: "image", url, name: null },
				0,
				"msg.1",
				"group_messages",
				async (uploadUrl, contentType, recordKey) => {
					calls.push([uploadUrl, contentType, recordKey]);
					return {
						blob_id: "blob_1",
						mime_type: "image/jpeg",
						sha256: "sha1",
						size_bytes: 10,
					};
				},
				async (data) => {
					emitted.push(data);
				},
			);
			deepStrictEqual(calls, [
				[url, "image/jpeg", attachmentRecordId("msg.1", 0, url)],
			]);
			strictEqual(emitted.length, 1);
			strictEqual(calls[0]?.[2], emitted[0]?.id);
		});

		it("uses file MIME fallback and picture references, without uploading locations", async () => {
			const fileUrl = "https://i.groupme.com/report.pdf";
			const pictureUrl = "https://i.groupme.com/pic.jpg";
			const calls: Array<[string, string, string]> = [];
			const emitted: Record<string, unknown>[] = [];
			const upload = async (
				url: string,
				contentType: string,
				recordKey: string,
			) => {
				calls.push([url, contentType, recordKey]);
				return {
					blob_id: "blob_1",
					mime_type: contentType,
					sha256: "sha1",
					size_bytes: 10,
				};
			};
			await normalizeAttachments(
				[
					{ type: "file", url: fileUrl, name: null },
					{ type: "image", url: null, picture_url: pictureUrl, name: null },
					{
						type: "location",
						url: null,
						lat: "37.7749",
						lng: "-122.4194",
						name: null,
					},
				],
				"msg.1",
				"group_messages",
				upload,
				async (data) => {
					emitted.push(data);
				},
			);
			deepStrictEqual(calls, [
				[
					fileUrl,
					"application/octet-stream",
					attachmentRecordId("msg.1", 0, fileUrl),
				],
				[pictureUrl, "image/jpeg", attachmentRecordId("msg.1", 1, pictureUrl)],
			]);
			deepStrictEqual(
				emitted.map((row) => row.type),
				["file", "image"],
			);
			deepStrictEqual(
				emitted.map((row) => row.id),
				calls.map(([, , key]) => key),
			);
		});

		it("emits one distinct attachments record per attachment in a multi-attachment message", async () => {
			const emitted: unknown[] = [];
			const keys: string[] = [];
			const uploader = async (url: string, _mime: string, key: string) => {
				keys.push(key);
				return {
					blob_id: `blob_${url.split("/").pop()}`,
					mime_type: "image/jpeg",
					sha256: "sha",
					size_bytes: 1,
				};
			};

			await normalizeAttachments(
				[
					{ type: "image", url: "https://i.groupme.com/a.jpg", name: null },
					{ type: "image", url: "https://i.groupme.com/b.jpg", name: null },
				],
				"msg.1",
				"group_messages",
				uploader,
				(data) => {
					emitted.push(data);
					return Promise.resolve();
				},
			);

			strictEqual(emitted.length, 2);
			const ids = emitted.map((r) => (r as Record<string, unknown>).id);
			deepStrictEqual(keys, [
				attachmentRecordId("msg.1", 0, "https://i.groupme.com/a.jpg"),
				attachmentRecordId("msg.1", 1, "https://i.groupme.com/b.jpg"),
			]);
			deepStrictEqual(keys, ids);
			strictEqual(
				new Set(ids).size,
				2,
				"each attachment must get a distinct record id",
			);
		});
	});
});

it("the attachment key distinguishes both the URL and the position independently", () => {
	const url = "https://i.groupme.com/fixture-a.jpg";
	const original = attachmentRecordId("fixture-message", 0, url);
	assert.notStrictEqual(
		original,
		attachmentRecordId("fixture-message", 1, url),
	);
	assert.notStrictEqual(
		original,
		attachmentRecordId(
			"fixture-message",
			0,
			"https://i.groupme.com/fixture-b.jpg",
		),
	);
});

it("a normalized provider MIME type is preferred while an unknown one falls back", () => {
	const fallback = "application/octet-stream";
	const observed = normalizeAttachmentContentType(
		" Application/PDF ; charset=UTF-8",
	);
	strictEqual(resolveUploadMimeType(observed, fallback), "application/pdf");
	const unknown = normalizeAttachmentContentType("application/x-fixture");
	strictEqual(unknown, null);
	strictEqual(resolveUploadMimeType(unknown, fallback), fallback);
});
