// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { truncateSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileUploadFetch } from "../../packages/polyfill-connectors/src/file-blob-upload.ts";
import { hostUpload, largestFileBytes } from "./backup-media.ts";

const MIB = 1024 * 1024;

async function fixture(
	t: TestContext,
	sizeBytes: number,
	handle: RequestListener,
) {
	const server = createServer(handle);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const folder = await mkdtemp(join(tmpdir(), "wa-media-"));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(folder, { recursive: true, force: true });
	});
	const filePath = join(folder, "document.pdf");
	await writeFile(filePath, "");
	truncateSync(filePath, sizeBytes);
	const url = new URL(`http://127.0.0.1:${address.port}/v1/blobs`);
	const send = hostUpload("whatsapp-web", {
		PDPP_RS_URL: url.origin,
		PDPP_BLOB_UPLOAD_TOKEN: "test-upload",
	});
	assert.ok(send);
	return {
		url,
		filePath,
		send: () =>
			send({
				id: "document",
				filePath,
				mimeType: "application/pdf",
				sizeBytes,
			}),
	};
}

test("a backup sends the file length and checks the returned digest", async (t) => {
	const size = MIB + 31;
	let length: string | undefined;
	const { send } = await fixture(t, size, (request, reply) => {
		length = request.headers["content-length"];
		const hash = createHash("sha256");
		request.on("data", (chunk) => hash.update(chunk));
		request.on("end", () => {
			reply.end(
				JSON.stringify({
					object: "blob",
					blob_id: "document",
					mime_type: "application/pdf",
					size_bytes: size,
					sha256: hash.digest("hex"),
				}),
			);
		});
	});
	const result = await send();
	assert.equal(length, String(size));
	assert.equal(
		result.sha256,
		createHash("sha256").update(Buffer.alloc(size)).digest("hex"),
	);
});

test("an older server can refuse a file before the sender finishes", {
	timeout: 5000,
}, async (t) => {
	assert.equal(largestFileBytes({}), 50 * MIB);
	const { send } = await fixture(t, 51 * MIB, (request, reply) => {
		request.once("data", () => {
			request.pause();
			reply.writeHead(413, { connection: "close" });
			reply.end(JSON.stringify({ error: { message: "file too large" } }));
		});
	});
	await assert.rejects(send(), {
		kind: "http_4xx",
		message: /413.*file too large/,
	});
});

test("a reply cut off after its headers is a transport failure", {
	timeout: 5000,
}, async (t) => {
	const { send } = await fixture(t, MIB, (request, reply) => {
		request.resume();
		request.on("end", () => {
			reply.writeHead(200, { "content-length": "100" });
			reply.write("{", () => reply.socket?.destroy());
		});
	});
	await assert.rejects(send(), { kind: "transport" });
});

for (const change of ["grows", "shrinks"]) {
	test(`a file that ${change} during upload is not stored as a partial file`, {
		timeout: 10000,
	}, async (t) => {
		const size = 16 * MIB;
		let complete = false;
		const { send, filePath } = await fixture(t, size, (request, reply) => {
			request.once("data", () => {
				truncateSync(filePath, change === "grows" ? size + 1 : MIB);
			});
			request.on("end", () => {
				complete = true;
				reply.end("{}");
			});
		});
		await assert.rejects(send(), { kind: "source_content_failed" });
		assert.equal(complete, false);
	});
}

for (const end of ["aborted", "idle", "refused"]) {
	test(`a transfer that is ${end} stops reading the source`, {
		timeout: 5000,
	}, async (t) => {
		const abort = new AbortController();
		const { url } = await fixture(t, 0, (request, reply) => {
			request.once("data", () => {
				if (end === "refused") {
					reply.writeHead(413);
					reply.end("too large");
					return;
				}
				reply.writeHead(200, { "content-length": "100" });
				reply.write("{", () => {
					if (end === "aborted") abort.abort();
				});
			});
		});
		let stop = () => {};
		const cancelled = new Promise<void>((resolve) => {
			stop = resolve;
		});
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
			},
			cancel: () => stop(),
		});
		const upload = fileUploadFetch(MIB, end === "idle" ? 100 : 60_000);
		const result = upload(url, { body, signal: abort.signal });
		if (end === "refused") assert.equal((await result).status, 413);
		else await assert.rejects(result);
		await cancelled;
	});
}
