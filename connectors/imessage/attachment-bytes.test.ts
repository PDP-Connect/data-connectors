// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A photo that was copied once stays copied, also when its file leaves this
// Mac or an upload fails, and is not copied again while nothing about it
// changed. All data is invented.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	appleSecFromUnixMs,
	buildChatDbFixture,
	type FixtureMessage,
} from "./fixtures.ts";

const ENTRYPOINT = connectorEntrypoint("imessage");
const NOON = appleSecFromUnixMs(Date.parse("2026-12-20T12:00:00.000Z"));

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

function runImessage(
	dbPath: string,
	streams: string[],
	env: Record<string, string> = {},
	state: Record<string, unknown> = {},
	collectionMode: "incremental" | "full_refresh" = "incremental",
	resources?: string[],
) {
	return runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			IMESSAGE_DB_PATH: dbPath,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			...env,
		},
		start: {
			collection_mode: collectionMode,
			scope: { streams: streams.map((name) => ({ name, ...(resources ? { resources } : {}) })) },
			state,
			type: "START",
		},
	});
}

function message(
	rowid: number,
	guid: string,
	rest: Partial<FixtureMessage> = {},
): FixtureMessage {
	return {
		chatId: 1,
		dateAppleSec: NOON ,
		guid,
		handleRowid: 10,
		isFromMe: false,
		rowid,
		text: guid,
		...rest,
	};
}

async function withBlobServer<T>(
	fn: (baseUrl: string) => Promise<T>,
	status = 200,
): Promise<T> {
	const server = createServer((req: IncomingMessage, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			const sha256 = createHash("sha256").update(body).digest("hex");
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					blob_id: `blob_sha256_${sha256}`,
					mime_type: "image/jpeg",
					object: "blob",
					sha256,
					size_bytes: body.byteLength,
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

interface Photos {
	/** The saved position of the attachments; a test can change it. */
	readonly position: () => Record<string, unknown>;
	readonly query: (sql: string) => void;
	readonly remove: (name: string) => Promise<void>;
	readonly write: (name: string, bytes: number[]) => Promise<void>;
	readonly sync: (options?: {
		collectionMode?: "incremental" | "full_refresh";
		only?: string;
		status?: number;
		upload?: boolean;
	}) => Promise<Record<string, unknown>[]>;
}

/** A Mac with two photos; `sync` carries the saved position forward. */
async function withPhotos(run: (photos: Photos) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-bytes-"));
	const dbPath = join(dir, "chat.db");
	const root = join(dir, "Attachments");
	let state: Record<string, unknown> = {};
	try {
		await mkdir(root, { recursive: true });
		buildChatDbFixture(dbPath, {
			attachments: ["one", "two"].map((name, index) => ({
				filename: join(root, `${name}.jpg`),
				messageRowid: 1,
				mimeType: "image/jpeg",
				rowid: 100 + index,
			})),
			chatIds: [1],
			handles: [{ id: "invented-handle", rowid: 10 }],
			messages: [message(1, "with-photos", { hasAttachments: true })],
		});
		await run({
			position: () => state.attachments as Record<string, unknown>,
			query: (sql) => {
				const db = new DatabaseSync(dbPath);
				db.exec(sql);
				db.close();
			},
			remove: (name) => rm(join(root, `${name}.jpg`)),
			write: (name, bytes) =>
				writeFile(join(root, `${name}.jpg`), Buffer.from(bytes)),
			sync: ({ collectionMode, only, status, upload = true } = {}) =>
				withBlobServer(async (baseUrl) => {
					const result = await runImessage(
						dbPath,
						["attachments"],
						{
							IMESSAGE_ATTACHMENTS_ROOT: root,
							...(upload
								? { PDPP_BLOB_UPLOAD_TOKEN: "upload-token", PDPP_RS_URL: baseUrl }
								: {}),
						},
						state,
						collectionMode,
						only === undefined ? undefined : [only],
					);
					const position = result.messages.find(
						(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
							m.type === "STATE",
					);
					assert.ok(position, "the attachments have a position");
					state = { attachments: position.cursor };
					return records(result.messages, "attachments");
				}, status),
		});
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

const seen = (rows: Record<string, unknown>[]) =>
	rows.map((row) => [row.filename, row.hydration_status]);
const BOTH = [
	["one.jpg", "hydrated"],
	["two.jpg", "hydrated"],
];

test("a photo keeps its bytes when its file leaves this Mac, for as long as it is away", async () => {
	await withPhotos(async ({ remove, sync, write }) => {
		await write("one", [1, 2, 3, 4]);
		// The second photo was never on this Mac; its record still arrives.
		assert.deepEqual(seen(await sync()), [
			["one.jpg", "hydrated"],
			["two.jpg", "missing"],
		]);
		await remove("one");
		assert.deepEqual(seen(await sync()), [["two.jpg", "missing"]]);
		assert.deepEqual(seen(await sync()), [["two.jpg", "missing"]]);
		// Both files come back: the newest bytes arrive.
		await write("one", [5, 6]);
		await write("two", [7]);
		const back = await sync();
		assert.deepEqual(seen(back), [
			["one.jpg", "hydrated"],
			["two.jpg", "hydrated"],
		]);
		assert.equal(back[0]?.size_bytes, 2);
	});
});

test("a failed or unavailable upload does not replace a photo that was copied", async () => {
	await withPhotos(async ({ sync, write }) => {
		await write("one", [1]);
		await write("two", [2]);
		assert.equal((await sync()).length, 2);
		await write("one", [3]);
		await write("two", [4]);
		assert.deepEqual(seen(await sync({ status: 400 })), []);
		assert.deepEqual(seen(await sync({ upload: false })), []);
		assert.deepEqual(seen(await sync()), BOTH);
		assert.deepEqual(await sync(), []);
	});
});

test("a host that keeps only what a sync sends gets every attachment", async () => {
	await withPhotos(async ({ remove, sync, write }) => {
		await write("one", [1]);
		await sync();
		await remove("one");
		assert.deepEqual(seen(await sync({ collectionMode: "full_refresh" })), [
			["one.jpg", "missing"],
			["two.jpg", "missing"],
		]);
	});
});

test("a photo that was not chosen does not count as copied", async () => {
	await withPhotos(async ({ position, remove, sync, write }) => {
		await write("one", [1]);
		assert.deepEqual(seen(await sync({ only: "another-attachment" })), []);
		assert.deepEqual(position().fingerprints, {});
		await remove("one");
		// It was never sent, so its record still arrives.
		assert.deepEqual(seen(await sync()), [
			["one.jpg", "missing"],
			["two.jpg", "missing"],
		]);
	});
});

test("a photo that was copied is not copied again, except by a full refresh", async () => {
	await withPhotos(async ({ sync, write }) => {
		await write("one", [1]);
		await write("two", [2]);
		assert.deepEqual(seen(await sync()), BOTH);
		assert.deepEqual(await sync(), []);
		assert.deepEqual(await sync({ upload: false }), []);
		// This app replaces the whole list then, so every photo has to arrive.
		assert.deepEqual(seen(await sync({ collectionMode: "full_refresh" })), BOTH);
		assert.deepEqual(await sync(), []);
		await write("two", [3]);
		assert.deepEqual(seen(await sync()), [["two.jpg", "hydrated"]]);
		assert.deepEqual(await sync(), []);
	});
});

test("a photo whose message changed is sent again, with its file", async () => {
	await withPhotos(async ({ query, sync, write }) => {
		await write("one", [1]);
		await write("two", [2]);
		await sync();
		query("UPDATE message SET guid = 'another-guid'");
		const again = await sync();
		assert.deepEqual(seen(again), BOTH);
		assert.deepEqual(
			again.map((row) => row.message_id),
			["another-guid", "another-guid"],
		);
		assert.ok(again.every((row) => row.blob_ref));
		assert.deepEqual(await sync(), []);
	});
});

test("a position from an older version copies once more, and then nothing", async () => {
	await withPhotos(async ({ position, sync, write }) => {
		await write("one", [1]);
		await write("two", [2]);
		await sync();
		const { with_bytes: before } = position();
		assert.match(String(before), /^[\w-]{16}$/);
		delete position().fingerprints;
		assert.deepEqual(seen(await sync()), BOTH);
		assert.equal(position().with_bytes, before);
		assert.deepEqual(await sync(), []);
	});
});

test("a photo of two messages is copied once, and does not keep the one that was deleted", async () => {
	await withPhotos(async ({ query, sync, write }) => {
		await write("one", [1]);
		query(
			"INSERT INTO message (ROWID, guid, handle_id, is_from_me, date) SELECT 2, 'forwarded', handle_id, is_from_me, date FROM message",
		);
		query("INSERT INTO message_attachment_join SELECT 2, 100");
		const messagesOf = (rows: Record<string, unknown>[]) =>
			rows
				.filter((row) => row.filename === "one.jpg")
				.map((row) => row.message_id);
		const both = messagesOf(await sync());
		assert.deepEqual([...both].sort(), ["forwarded", "with-photos"]);
		assert.deepEqual(messagesOf(await sync()), []);
		// The record that is stored names the message that was sent last.
		query(`DELETE FROM message WHERE guid = '${both[1]}'`);
		const later = [...messagesOf(await sync()), ...messagesOf(await sync())];
		assert.deepEqual(later, [both[0]]);
		assert.deepEqual(messagesOf(await sync()), []);
	});
});
