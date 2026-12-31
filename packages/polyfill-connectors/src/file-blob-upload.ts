// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Writable } from "node:stream";
import { arrayBuffer } from "node:stream/consumers";

/** Keep the last chunk until EOF. Otherwise a growing file can publish its old prefix. */
export async function* fileOfSize(path: string, size: number) {
	let remaining = size;
	let last: Buffer | undefined;
	for await (const chunk of createReadStream(path)) {
		remaining -= chunk.length;
		if (remaining < 0) {
			throw new Error("File grew during upload");
		}
		if (remaining === 0) {
			last = chunk;
		} else {
			yield chunk;
		}
	}
	if (remaining !== 0) {
		throw new Error("File shrank during upload");
	}
	if (last) {
		yield last;
	}
}

/**
 * The reference uploader supplies a streaming POST. A large file can still be
 * moving when fetch stops waiting for response headers. Limit idle time instead.
 */
export function fileUploadFetch(
	size: number,
	idleMs = 5 * 60_000,
): typeof fetch {
	return (url, init) =>
		new Promise<Response>((resolve, reject) => {
			if (!(url instanceof URL && init?.body instanceof ReadableStream)) {
				throw new TypeError("Expected an upload URL and byte stream");
			}
			const request = url.protocol === "https:" ? httpsRequest : httpRequest;
			const headers = new Headers(init.headers);
			headers.set("content-length", String(size));
			const outgoing = request(url, {
				headers: Object.fromEntries(headers),
				method: "POST",
				signal: init.signal ?? undefined,
			});
			outgoing.setTimeout(idleMs, () =>
				outgoing.destroy(new Error("Upload stopped making progress")),
			);
			let answering = false;
			const fail = (error: unknown) => {
				if (!answering) {
					outgoing.destroy();
					reject(error);
				}
			};
			outgoing.on("error", fail);
			outgoing.once("response", (reply) => {
				// A refusal can arrive during a write. Preserve the server's answer
				// even if the socket closes before the request body finishes.
				answering = true;
				const status = reply.statusCode ?? 502;
				const empty = status === 204 || status === 205 || status === 304;
				// Only the small JSON reply is collected. A truncated reply is a
				// transport error, distinct from a complete but invalid JSON answer.
				arrayBuffer(reply)
					.then((bytes) => {
						resolve(new Response(empty ? null : bytes, { status }));
					})
					.catch(reject)
					.finally(() => outgoing.destroy());
			});
			outgoing.flushHeaders();
			init.body.pipeTo(Writable.toWeb(outgoing)).catch(fail);
		});
}
