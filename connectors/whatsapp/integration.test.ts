// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { makeStoredZip } from "./test-support.ts";

const WHATSAPP_ENTRYPOINT = connectorEntrypoint("whatsapp");

const VALID_EXPORT = `[6/15/24, 9:15:22 AM] Alice: Hello
[6/15/24, 9:16:00 AM] Bob: <attached: IMG-20240605-WA0001.jpg>`;

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(message): message is Extract<EmittedMessage, { type: "RECORD" }> =>
				message.type === "RECORD",
		)
		.filter((message) => message.stream === stream)
		.map((message) => message.data);
}

function progressMessages(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "PROGRESS" }>[] {
	return messages.filter(
		(message): message is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			message.type === "PROGRESS",
	);
}

function detailCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>[] {
	return messages.filter(
		(
			message,
		): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE",
	);
}

async function writeMediaZip(importRoot: string): Promise<void> {
	const stagedDir = join(importRoot, "artifact_123");
	await mkdir(stagedDir, { recursive: true });
	const zip = makeStoredZip([
		{ name: "WhatsApp Chat - Alice.txt", data: VALID_EXPORT },
		{ name: "IMG-20240605-WA0001.jpg", data: Buffer.from([1, 2, 3, 4]) },
	]);
	await writeFile(join(stagedDir, "Alice export.zip"), zip);
}

async function runWhatsAppImport(
	importRoot: string,
	env: Record<string, string> = {},
): Promise<{
	attachment: Record<string, unknown>;
	messages: EmittedMessage[];
}> {
	const result = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: WHATSAPP_ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			TZ: "America/Chicago",
			WHATSAPP_EXPORT_DIR: importRoot,
			...env,
		},
		start: {
			scope: {
				streams: [
					{ name: "chats" },
					{ name: "messages" },
					{ name: "attachments" },
				],
			},
			type: "START",
		},
	});
	const attachmentRecords = records(result.messages, "attachments");
	assert.equal(attachmentRecords.length, 1);
	return { attachment: attachmentRecords[0] ?? {}, messages: result.messages };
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

test("WhatsApp connector imports zip media as deferred attachment records when blob upload is unavailable", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-media-"));
	try {
		await writeMediaZip(importRoot);
		const { attachment, messages } = await runWhatsAppImport(importRoot);

		assert.deepEqual(attachment.blob_ref, null);
		assert.equal(attachment.filename, "IMG-20240605-WA0001.jpg");
		assert.equal(attachment.content_type, "image/jpeg");
		assert.equal(attachment.size_bytes, 4);
		assert.equal(attachment.hydration_status, "deferred");
		assert.match(String(attachment.content_sha256), /^[0-9a-f]{64}$/);
		assert.match(String(attachment.message_id), /^[0-9a-f]{16}:[0-9a-f]{16}$/);

		assert.equal(records(messages, "chats").length, 1);
		assert.equal(records(messages, "messages").length, 2);
		const done = messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
			assert.equal(done.records_emitted, 4);
		}
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector emits privacy-safe structured progress for manual imports", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-progress-"));
	try {
		await writeMediaZip(importRoot);
		const { messages } = await runWhatsAppImport(importRoot);
		const progress = progressMessages(messages);

		assert.ok(progress.length >= 5);
		assert.ok(
			progress.some(
				(message) =>
					message.message === "Found 1 WhatsApp export file(s) to inspect.",
			),
		);
		assert.ok(
			progress.some(
				(message) =>
					message.stream === "messages" &&
					message.count === 2 &&
					message.total === 2 &&
					message.message.includes("Processed 2 of 2 WhatsApp messages"),
			),
		);
		assert.ok(
			progress.some(
				(message) =>
					message.stream === "attachments" &&
					message.count === 1 &&
					message.total === 1 &&
					message.message.includes("Processed 1 of 1 WhatsApp media file"),
			),
		);

		const progressText = progress.map((message) => message.message).join("\n");
		assert.doesNotMatch(
			progressText,
			/Alice export|WhatsApp Chat - Alice|IMG-20240605-WA0001\.jpg/,
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector declares chat and message coverage from the parsed export inventory", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-whatsapp-chat-coverage-"),
	);
	try {
		await writeMediaZip(importRoot);
		const { messages } = await runWhatsAppImport(importRoot);
		const coverage = detailCoverage(messages);

		// One export file parsed into one chat, so the discovery walk considered
		// one chat and accounted for it.
		const chats = coverage.find((message) => message.stream === "chats");
		assert.ok(chats, "expected chats DETAIL_COVERAGE");
		assert.equal(chats.state_stream, "chats");
		assert.equal(chats.considered, 1);
		assert.equal(chats.covered, 1);
		assert.deepEqual(chats.required_keys, []);
		assert.deepEqual(chats.hydrated_keys, []);

		// VALID_EXPORT carries two parsed lines; the denominator is the parsed
		// count, not the emitted count.
		const parsed = coverage.find((message) => message.stream === "messages");
		assert.ok(parsed, "expected messages DETAIL_COVERAGE");
		assert.equal(parsed.state_stream, "messages");
		assert.equal(parsed.considered, 2);
		assert.equal(parsed.covered, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp rejected exports stay in the chat denominator but out of coverage", async () => {
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-whatsapp-rejected-chat-coverage-"),
	);
	try {
		await writeFile(join(importRoot, "a-valid.txt"), VALID_EXPORT);
		await writeFile(
			join(importRoot, "b-rejected.txt"),
			"not a WhatsApp export",
		);
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: WHATSAPP_ENTRYPOINT,
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				TZ: "America/Chicago",
				WHATSAPP_EXPORT_DIR: importRoot,
			},
			start: {
				scope: { streams: [{ name: "chats" }] },
				type: "START",
			},
		});

		const coverage = detailCoverage(result.messages).find(
			(message) => message.stream === "chats",
		);
		assert.ok(coverage, "expected chats DETAIL_COVERAGE");
		assert.equal(
			coverage.considered,
			2,
			"both enumerated exports belong in the denominator",
		);
		assert.equal(
			coverage.covered,
			1,
			"the rejected export must not count as covered",
		);
		assert.ok(
			result.messages.some(
				(message) =>
					message.type === "PROGRESS" &&
					/^Skipped WhatsApp export/.test(message.message),
			),
			"the rejected export must remain visible",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector declares attachment coverage from parsed media inventory", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-coverage-"));
	try {
		await writeMediaZip(importRoot);
		const { messages } = await runWhatsAppImport(importRoot);
		const coverage = detailCoverage(messages).find(
			(message) => message.stream === "attachments",
		);

		assert.ok(coverage, "expected attachments DETAIL_COVERAGE");
		assert.equal(coverage.state_stream, "attachments");
		assert.equal(coverage.considered, 1);
		assert.equal(coverage.covered, 1);
		assert.deepEqual(coverage.required_keys, []);
		assert.deepEqual(coverage.hydrated_keys, []);

		const coverageIdx = messages.findIndex(
			(message) =>
				message.type === "DETAIL_COVERAGE" && message.stream === "attachments",
		);
		const firstStateIdx = messages.findIndex(
			(message) => message.type === "STATE",
		);
		assert.ok(
			firstStateIdx > coverageIdx,
			"DETAIL_COVERAGE must emit before attachment STATE",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector names a rejected export on chats and counts it on every stream", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-skip-"));
	try {
		await writeFile(
			join(importRoot, "not-a-chat.txt"),
			"not a WhatsApp export",
		);
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: WHATSAPP_ENTRYPOINT,
			env: {
				PDPP_OWNER_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				WHATSAPP_EXPORT_DIR: importRoot,
			},
			start: {
				scope: {
					streams: [
						{ name: "chats" },
						{ name: "messages" },
						{ name: "attachments" },
					],
				},
				type: "START",
			},
		});
		const skips = result.messages.filter(
			(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				message.type === "SKIP_RESULT",
		);
		assert.deepEqual(
			skips.map((skip) => skip.stream),
			["chats"],
		);
		for (const stream of ["chats", "messages"]) {
			const coverage = detailCoverage(result.messages).find(
				(message) => message.stream === stream,
			);
			assert.deepEqual([coverage?.considered, coverage?.covered], [1, 0]);
		}
		assert.equal(skips[0]?.reason, "unsupported_export");
		assert.doesNotMatch(skips[0]?.message ?? "", /not-a-chat/);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp keeps prior fingerprints when one of two exports is rejected", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-prune-"));
	const fixtureA = "[6/15/24, 9:15:22 AM] Fixture A: First ordinary message";
	const fixtureB = "[6/15/24, 9:15:22 AM] Fixture B: Second ordinary message";
	const run = (state: Record<string, unknown> = {}) =>
		runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: WHATSAPP_ENTRYPOINT,
			env: {
				PDPP_OWNER_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				TZ: "America/Chicago",
				WHATSAPP_EXPORT_DIR: importRoot,
			},
			start: {
				scope: { streams: [{ name: "chats" }, { name: "messages" }] },
				state,
				type: "START",
			},
		});
	const saved = (
		messages: readonly EmittedMessage[],
		prior: Record<string, unknown> = {},
	) => {
		const state = { ...prior };
		// The host does not save the position of a stream that a skip names.
		const heldBack = new Set(
			messages.map((event) => event.type === "SKIP_RESULT" && event.stream),
		);
		for (const event of messages) {
			if (event.type === "STATE" && !heldBack.has(event.stream)) {
				state[event.stream] = event.cursor;
			}
		}
		return state;
	};
	try {
		const secondExport = join(importRoot, "fixture-b.txt");
		await writeFile(join(importRoot, "fixture-a.txt"), fixtureA);
		await writeFile(secondExport, fixtureB);
		const first = await run();
		assert.equal(records(first.messages, "chats").length, 2);
		assert.equal(records(first.messages, "messages").length, 2);
		const before = saved(first.messages);
		const beforeMessages = before.messages as {
			fingerprints: Record<string, string>;
		};
		assert.equal(Object.keys(beforeMessages.fingerprints).length, 2);

		await writeFile(secondExport, "not a WhatsApp export");
		const partial = await run(before);
		const after = saved(partial.messages, before);
		assert.deepEqual(
			(after.messages as typeof beforeMessages).fingerprints,
			beforeMessages.fingerprints,
			"the messages of both prior exports remain checkpointed",
		);
		assert.deepEqual(after.chats, before.chats);
		const partialCoverage = detailCoverage(partial.messages).find(
			(message) => message.stream === "messages",
		);
		assert.deepEqual(
			[partialCoverage?.considered, partialCoverage?.covered],
			[2, 1],
		);
		assert.deepEqual(
			partial.messages.flatMap((event) => {
				if (
					event.type !== "SKIP_RESULT" ||
					event.reason !== "unsupported_export"
				) {
					return [];
				}
				const hint = event.recovery_hint;
				return [
					[event.stream, typeof hint === "object" ? hint.retryable : undefined],
				];
			}),
			[["chats", true]],
		);

		await writeFile(secondExport, fixtureB);
		const recovered = await run(saved(partial.messages, before));
		assert.equal(records(recovered.messages, "chats").length, 0);
		assert.equal(records(recovered.messages, "messages").length, 0);
		assert.equal(
			recovered.messages.some((event) => event.type === "SKIP_RESULT"),
			false,
		);
		assert.equal(
			recovered.messages.some(
				(event) => event.type === "STATE" && event.stream === "messages",
			),
			true,
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector reports an unsupported import when only messages are requested", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-skip-"));
	try {
		await writeFile(
			join(importRoot, "not-a-chat.txt"),
			"not a WhatsApp export",
		);
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: WHATSAPP_ENTRYPOINT,
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				WHATSAPP_EXPORT_DIR: importRoot,
			},
			start: {
				scope: { streams: [{ name: "messages" }] },
				type: "START",
			},
		});
		const skips = result.messages.filter(
			(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				message.type === "SKIP_RESULT",
		);
		// A skip here would hold back the saved position of every other chat.
		assert.deepEqual(skips, []);
		const notice = result.messages.find(
			(message) =>
				message.type === "PROGRESS" && message.message.startsWith("Skipped"),
		);
		assert.ok(notice?.type === "PROGRESS");
		assert.match(notice.message, /not a supported chat export/);
		assert.doesNotMatch(notice.message, /not-a-chat/);
		const [coverage] = detailCoverage(result.messages);
		assert.deepEqual([coverage?.considered, coverage?.covered], [1, 0]);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector's collect() rejects an export past the message-count cap as a SKIP_RESULT, not a crash (H1)", async () => {
	// Real subprocess run (not a direct import) proves the collection path,
	// not just validation: an export that would OOM the whole process during
	// accumulation instead produces a normal SKIP_RESULT and a succeeded DONE
	// -- the subprocess exits cleanly, it never aborts.
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-msg-cap-"));
	try {
		const lines = [
			"[6/15/24, 9:15:22 AM] Alice: one",
			"[6/15/24, 9:16:00 AM] Alice: two",
			"[6/15/24, 9:17:00 AM] Alice: three",
			"[6/15/24, 9:18:00 AM] Alice: four",
		].join("\n");
		await writeFile(join(importRoot, "WhatsApp Chat - Alice.txt"), lines);
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: WHATSAPP_ENTRYPOINT,
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				WHATSAPP_EXPORT_DIR: importRoot,
				WHATSAPP_MAX_MESSAGE_COUNT: "3",
			},
			start: {
				scope: { streams: [{ name: "chats" }, { name: "messages" }] },
				type: "START",
			},
		});
		const skips = result.messages.filter(
			(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				message.type === "SKIP_RESULT",
		);
		assert.deepEqual(
			skips.map((skip) => skip.stream),
			["chats"],
		);
		assert.equal(skips[0]?.reason, "import_exceeds_bounded_read_policy");
		const done = result.messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "succeeded");
		}
		const chatRecords = result.messages.filter(
			(message): message is Extract<EmittedMessage, { type: "RECORD" }> =>
				message.type === "RECORD" && message.stream === "chats",
		);
		assert.equal(
			chatRecords.length,
			0,
			"the over-cap export must not produce a chat record",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector hydrates zip media through the reference blob endpoint", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-media-"));
	try {
		await writeMediaZip(importRoot);
		await withBlobServer(
			async (req) => {
				assert.equal(req.headers.authorization, "Bearer upload-token");
				assert.equal(req.headers["content-type"], "application/octet-stream");
				assert.equal(req.url?.startsWith("/v1/blobs?"), true);
				const url = new URL(req.url ?? "", "http://127.0.0.1");
				assert.equal(
					url.searchParams.get("connector_id"),
					"https://registry.pdpp.dev/connectors/whatsapp",
				);
				assert.equal(url.searchParams.get("mime_type"), "image/jpeg");
				assert.equal(
					url.searchParams.get("connector_instance_id"),
					"cin_whatsapp_media",
				);
				assert.equal(url.searchParams.get("stream"), "attachments");
				assert.match(
					url.searchParams.get("record_key") ?? "",
					/^[0-9a-f]{16}:attachment:[0-9a-f]{16}$/,
				);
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
				const { attachment } = await runWhatsAppImport(importRoot, {
					PDPP_CONNECTOR_INSTANCE_ID: "cin_whatsapp_media",
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(attachment.hydration_status, "hydrated");
				assert.equal(attachment.hydration_error, null);
				assert.deepEqual(attachment.blob_ref, {
					blob_id: `blob_sha256_${attachment.content_sha256}`,
					mime_type: "image/jpeg",
					sha256: attachment.content_sha256,
					size_bytes: 4,
				});
			},
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector marks media hydration failed when blob upload fails", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-media-"));
	try {
		await writeMediaZip(importRoot);
		await withBlobServer(
			async () => ({
				body: { error: "synthetic upload failure" },
				status: 500,
			}),
			async (baseUrl) => {
				const { attachment } = await runWhatsAppImport(importRoot, {
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				assert.equal(attachment.hydration_status, "failed");
				assert.deepEqual(attachment.blob_ref, null);
				assert.match(
					String(attachment.hydration_error),
					/500.*synthetic upload failure/,
				);
			},
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp reports once per run that attachment bytes were not uploaded when the runtime gave no blob upload credential", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-media-"));
	try {
		const stagedDir = join(importRoot, "artifact_123");
		await mkdir(stagedDir, { recursive: true });
		await writeFile(
			join(stagedDir, "Alice export.zip"),
			makeStoredZip([
				{ name: "WhatsApp Chat - Alice.txt", data: VALID_EXPORT },
				{ name: "IMG-20240605-WA0001.jpg", data: Buffer.from([1, 2, 3, 4]) },
				{ name: "IMG-20240605-WA0002.jpg", data: Buffer.from([5, 6, 7, 8]) },
			]),
		);
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: WHATSAPP_ENTRYPOINT,
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_OWNER_TOKEN: "legacy-owner-secret",
				PDPP_RS_URL: "http://rs.local",
				RS_URL: "",
				TZ: "America/Chicago",
				WHATSAPP_EXPORT_DIR: importRoot,
			},
			start: {
				scope: { streams: [{ name: "chats" }, { name: "attachments" }] },
				type: "START",
			},
		});
		assert.equal(records(result.messages, "attachments").length, 2);
		const gaps = result.messages.filter(
			(m) => m.type === "SKIP_RESULT" && m.reason === "blob_upload_unavailable",
		);
		assert.equal(gaps.length, 1, "exactly one gap per run, not per attachment");
		assert.equal(
			gaps[0]?.type === "SKIP_RESULT" ? gaps[0].stream : null,
			"attachments",
		);
		assert.ok(
			!JSON.stringify(result.messages).includes("legacy-owner-secret"),
			"token value leaked into the protocol stream",
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp keeps distinct saturated-alias transcripts separate and stable on re-import", async () => {
	const { deriveChatIdentityKey } = await import("./parsers.ts");
	const importRoot = await mkdtemp(
		join(tmpdir(), "pdpp-whatsapp-alias-overflow-"),
	);
	try {
		const makeExport = (topic: string) =>
			Array.from(
				{ length: 60 },
				(_, index) =>
					`[6/15/24, 9:15:22 AM] ${index % 2 === 0 ? "Alice" : "Bob"}: ${topic} message ${index}`,
			).join("\n");
		await Promise.all([
			writeFile(join(importRoot, "a.txt"), makeExport("first")),
			writeFile(join(importRoot, "b.txt"), makeExport("second")),
		]);

		const key = deriveChatIdentityKey(["Alice", "Bob"]);
		const aliases = Array.from({ length: 20 }, (_, index) => ({
			chat_id: `persisted-chat-${index}`,
			fingerprint_sample: [
				createHash("sha256")
					.update(`fixture-${index}`)
					.digest("hex")
					.slice(0, 16),
			],
		}));
		const run = () =>
			runConnectorProtocolSubprocess({
				cwd: PACKAGE_ROOT,
				entrypoint: WHATSAPP_ENTRYPOINT,
				env: {
					PDPP_BLOB_UPLOAD_TOKEN: "",
					PDPP_RS_URL: "",
					RS_URL: "",
					TZ: "America/Chicago",
					WHATSAPP_EXPORT_DIR: importRoot,
				},
				start: {
					scope: { streams: [{ name: "chats" }] },
					state: { chats: { chat_identity: { aliases: { [key]: aliases } } } },
					type: "START",
				},
			});
		const first = await run();
		const ids = records(first.messages, "chats")
			.map((row) => row.id)
			.toSorted();
		assert.equal(ids.length, 2);
		assert.equal(new Set(ids).size, 2);
		const state = first.messages.findLast(
			(message) => message.type === "STATE" && message.stream === "chats",
		);
		assert.ok(state?.type === "STATE");
		const cursor = state.cursor as {
			chat_identity: { aliases: Record<string, unknown> };
		};
		assert.deepEqual(cursor.chat_identity.aliases[key], aliases);

		const second = await run();
		assert.deepEqual(
			records(second.messages, "chats")
				.map((row) => row.id)
				.toSorted(),
			ids,
		);
	} finally {
		await rm(importRoot, { recursive: true, force: true });
	}
});

const importAll = (importRoot: string) =>
	runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: WHATSAPP_ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			WHATSAPP_EXPORT_DIR: importRoot,
		},
		start: {
			scope: { streams: [{ name: "chats" }, { name: "messages" }] },
			type: "START",
		},
	});

test("a zip with two chat exports is skipped, not imported first-wins, and the files after it are imported", async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-zip-layout-"));
	try {
		const chatOf = (name: string) => ({
			name: `WhatsApp Chat - ${name}.txt`,
			data: VALID_EXPORT.replaceAll("Alice", name),
		});
		await writeFile(
			join(importRoot, "a-bad.zip"),
			makeStoredZip([chatOf("Casey"), chatOf("Drew")]),
		);
		await writeFile(
			join(importRoot, "b-good.zip"),
			makeStoredZip([chatOf("Alice")]),
		);
		const { messages } = await importAll(importRoot);
		assert.deepEqual(
			records(messages, "chats").map((chat) => chat.title),
			["Alice"],
		);
		assert.equal(records(messages, "messages").length, 2);
		const skips = messages.filter((m) => m.type === "SKIP_RESULT");
		assert.deepEqual(
			skips.map((skip) => [skip.stream, skip.reason]),
			[["chats", "several_chats_in_export"]],
		);
		assert.match(skips[0]?.message ?? "", /1 of 2.*one chat per ZIP/i);
		const [chats] = detailCoverage(messages);
		assert.deepEqual([chats?.considered, chats?.covered], [2, 1]);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("a file that may not be opened does not stop the files after it", {
	skip: process.getuid?.() === 0 && "root may open every file",
}, async () => {
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-locked-"));
	try {
		await writeFile(join(importRoot, "a-locked.txt"), VALID_EXPORT, {
			mode: 0o000,
		});
		await writeFile(join(importRoot, "b-good.txt"), VALID_EXPORT);
		const { messages } = await importAll(importRoot);
		assert.equal(records(messages, "chats").length, 1);
		assert.equal(records(messages, "messages").length, 2);
		const skips = messages.filter((m) => m.type === "SKIP_RESULT");
		assert.deepEqual(
			skips.map((skip) => skip.stream),
			["chats"],
		);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("WhatsApp connector finds an export nested far below the import root", async () => {
	// On the base, discovery stopped at depth 3 (and 10,000 entries), so
	// this export six folders down was never found and nothing said so.
	const importRoot = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-deep-"));
	try {
		const deepDir = join(importRoot, "a", "b", "c", "d", "e", "f");
		await mkdir(deepDir, { recursive: true });
		const zip = makeStoredZip([
			{ name: "WhatsApp Chat - Alice.txt", data: VALID_EXPORT },
			{ name: "IMG-20240605-WA0001.jpg", data: Buffer.from([1, 2, 3, 4]) },
		]);
		await writeFile(join(deepDir, "Alice export.zip"), zip);
		const { messages } = await runWhatsAppImport(importRoot);
		assert.equal(records(messages, "chats").length, 1);
		assert.equal(records(messages, "messages").length, 2);
	} finally {
		await rm(importRoot, { force: true, recursive: true });
	}
});

test("explicit full refresh replays unchanged complete exported text records", async () => {
	const importRoot=await mkdtemp(join(tmpdir(),"pdpp-whatsapp-full-refresh-"));
	const run=(state:Record<string,unknown>={},collectionMode?:"full_refresh")=>runConnectorProtocolSubprocess({
		cwd:PACKAGE_ROOT,entrypoint:WHATSAPP_ENTRYPOINT,
		env:{PDPP_OWNER_TOKEN:"",PDPP_RS_URL:"",RS_URL:"",TZ:"America/Chicago",WHATSAPP_EXPORT_DIR:importRoot},
		start:{type:"START",scope:{streams:[{name:"chats"},{name:"messages"}]},state,...(collectionMode?{collection_mode:collectionMode}:{})}
	});
	try{
		await writeFile(join(importRoot,"Fixture chat.txt"),"[6/15/24, 9:15:22 AM] Fictional A: First message\n[6/15/24, 9:16:00 AM] Fictional B: Second message");
		const first=await run();
		assert.equal(records(first.messages,"chats").length,1);
		assert.equal(records(first.messages,"messages").length,2);
		const state=Object.fromEntries(first.messages.flatMap(m=>m.type==="STATE"?[[m.stream,m.cursor]]:[]));
		const normal=await run(state);
		assert.deepEqual(records(normal.messages,"chats"),[]);
		assert.deepEqual(records(normal.messages,"messages"),[]);
		const full=await run(state,"full_refresh");
		for(const stream of ["chats","messages"]) assert.deepEqual(records(full.messages,stream),records(first.messages,stream));
	}finally{await rm(importRoot,{recursive:true,force:true});}
});
