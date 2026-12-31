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
			body = new Uint8Array(await response.arrayBuffer());
		} catch {
			return failed({ kind: "network" });
		}
		try {
			// Byte 0 is a version, byte 1 the chunk size as a power of two; each
			// chunk is a nonce, the ciphertext and its tag.
			const chunkSize = 2 ** (body[1] ?? 0);
			if (body[0] !== 0 || chunkSize <= 28) throw new Error("unknown form");
			const chunks = Math.ceil((body.length - 2) / chunkSize);
			const sizeBytes = body.length - 2 - chunks * 28;
			if (sizeBytes < 0) throw new Error("cut off");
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
