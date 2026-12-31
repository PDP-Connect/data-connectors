// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Downloads one original in the page and decrypts it there.
 * `installPageDownload` is serialized and run in the page, so it uses nothing
 * from any module; it needs the page kit.
 */

import type { PageFailure } from "./page-client.ts";
import type { PageKit } from "./page-kit.ts";
import type { PageWire } from "./wire.ts";

export type FetchFile = (
	wire: PageWire,
	token: string,
	arg: {
		key: string;
		maxBytes: number;
		mediaId: string;
		timeoutMs: number;
	},
) => Promise<
	/** `bytes` is null for a file larger than `maxBytes`. */
	| { ok: true; bytes: Uint8Array | null; sizeBytes: number }
	| { ok: false; failure: PageFailure }
>;

export function installPageDownload(): void {
	const { fromBase64, protobuf, toBase64 } = (
		globalThis as unknown as Record<symbol, PageKit>
	)[Symbol.for("pdpp.google_messages.kit")] as PageKit;
	const failed = (failure: PageFailure) => ({ ok: false as const, failure });
	const http = (status: number) => failed({ kind: "http", status });

	// Byte 0 is a version, byte 1 the chunk size as a power of two; each chunk
	// is a nonce, the ciphertext and its tag.
	const chunkSizeOf = (byte: number | undefined) => 2 ** (byte ?? 0);
	const chunksIn = (length: number, chunkSize: number) =>
		Math.ceil((length - 2) / chunkSize);

	/**
	 * The body, or the size of the file when the announced length already shows
	 * it larger than `maxBytes`; then the rest is not read.
	 */
	const readBody = async (
		response: Response,
		maxBytes: number,
	): Promise<Uint8Array | number> => {
		const length = Number(response.headers.get("content-length"));
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const head: number[] = [];
		const pieces: Uint8Array[] = [];
		let read = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			pieces.push(value);
			read += value.length;
			if (head.length === 2) continue;
			head.push(...value.subarray(0, 2 - head.length));
			const chunkSize = chunkSizeOf(head[1]);
			if (head.length < 2 || chunkSize <= 28 || !(length > 0)) continue;
			const size = length - 2 - chunksIn(length, chunkSize) * 28;
			if (size > maxBytes) {
				await reader.cancel();
				return size;
			}
		}
		const body = new Uint8Array(read);
		let at = 0;
		for (const piece of pieces) {
			body.set(piece, at);
			at += piece.length;
		}
		return body;
	};

	const fetchFile: FetchFile = async (
		wire,
		token,
		{ key, maxBytes, mediaId, timeoutMs },
	) => {
		let body: Uint8Array;
		try {
			const meta = wire.download;
			const metadata = protobuf([
				[
					meta.media,
					[
						[meta.mediaId, mediaId],
						[meta.mediaVersion, 1],
					],
				],
				[
					meta.auth,
					[
						[meta.authId, crypto.randomUUID()],
						[meta.authApp, wire.app],
						[meta.authToken, fromBase64(token)],
						[
							meta.authClient,
							meta.client.map(([field, value]) => [field, value]),
						],
					],
				],
			]);
			const response = await fetch(wire.upload, {
				credentials: "omit",
				headers: { "x-goog-download-metadata": toBase64(metadata) },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) return http(response.status);
			const read = await readBody(response, maxBytes);
			if (typeof read === "number") {
				return { ok: true, bytes: null, sizeBytes: read };
			}
			body = read;
		} catch {
			return failed({ kind: "network" });
		}
		try {
			const chunkSize = chunkSizeOf(body[1]);
			if (body[0] !== 0 || chunkSize <= 28) throw new Error("unknown form");
			const chunks = chunksIn(body.length, chunkSize);
			const sizeBytes = body.length - 2 - chunks * 28;
			if (sizeBytes < 0 || chunks === 0) throw new Error("cut off");
			if (sizeBytes > maxBytes) {
				return { ok: true, bytes: null, sizeBytes };
			}
			const fileKey = await crypto.subtle.importKey(
				"raw",
				fromBase64(key),
				"AES-GCM",
				false,
				["decrypt"],
			);
			const bytes = new Uint8Array(sizeBytes);
			let written = 0;
			for (let index = 0; index < chunks; index++) {
				const from = 2 + index * chunkSize;
				const chunk = body.slice(from, from + chunkSize);
				const extra = new Uint8Array(5);
				extra[0] = index === chunks - 1 ? 1 : 0;
				new DataView(extra.buffer).setUint32(1, index);
				const plain = await crypto.subtle.decrypt(
					{
						name: "AES-GCM",
						additionalData: extra,
						iv: chunk.slice(0, 12),
					},
					fileKey,
					chunk.slice(12),
				);
				bytes.set(new Uint8Array(plain), written);
				written += plain.byteLength;
			}
			return { ok: true, bytes, sizeBytes };
		} catch {
			return failed({ kind: "bad_answer" });
		}
	};

	Object.assign(globalThis, {
		[Symbol.for("pdpp.google_messages.download")]: fetchFile,
	});
}
