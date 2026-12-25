// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A JSONL log that is stored plain (`X.jsonl`) or compressed (`X.jsonl.zst`).
 *
 * Both are the same log and go by the plain path, so its saved position and its
 * record keys do not change when it is compressed or unpacked. Which one is
 * there is decided when the file is opened, not when its folder was listed. The
 * plain one wins, because that is the one a program appends to. Every offset
 * and size counts plain bytes.
 */

import type { Dirent } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { inspectZstdFile, readZstdPlain } from "./zstd-file.ts";

const JSONL_SUFFIX = ".jsonl";
const ZSTD_SUFFIX = ".zst";

export interface JsonlFileStat {
	ctimeMs: number;
	dev: number;
	ino: number;
	mtimeMs: number;
	/** Plain bytes. -1 when a compressed file is no longer the one opened. */
	size: number;
}

export interface LocalJsonlFile {
	close(): Promise<void>;
	/** Size on disk of the compressed file; undefined for a plain one. */
	readonly compressedBytes: number | undefined;
	read(
		buffer: Buffer,
		offset: number,
		length: number,
		position: number,
	): Promise<{ bytesRead: number }>;
	/** The open file. */
	stat(): Promise<JsonlFileStat>;
	/** The file that is now at the path this one was opened at. */
	statPath(): Promise<JsonlFileStat>;
}

/** The plain name of a log, or undefined when the name is not a log's. */
export function plainJsonlName(name: string): string | undefined {
	if (name.endsWith(JSONL_SUFFIX)) return name;
	return name.endsWith(`${JSONL_SUFFIX}${ZSTD_SUFFIX}`)
		? name.slice(0, -ZSTD_SUFFIX.length)
		: undefined;
}

/**
 * The logs among one folder's entries, by plain name, each once. A compressed
 * file beside anything with the plain name, a link too, is not a log of its own.
 */
export function selectJsonlFiles(entries: readonly Dirent[]): string[] {
	const present = new Set(entries.map((entry) => entry.name));
	return entries.flatMap((entry) => {
		const name = entry.isFile() ? plainJsonlName(entry.name) : undefined;
		return name !== undefined && (name === entry.name || !present.has(name))
			? [name]
			: [];
	});
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Try the plain path, then the compressed one. A missing log names the plain. */
async function plainElseCompressed<T>(
	path: string,
	action: (path: string, compressed: boolean) => Promise<T>,
): Promise<T> {
	try {
		return await action(path, false);
	} catch (missing) {
		if (!isMissing(missing)) throw missing;
		try {
			return await action(`${path}${ZSTD_SUFFIX}`, true);
		} catch (error) {
			throw isMissing(error) ? missing : error;
		}
	}
}

/** What is stored for a log now; `size` is its size on disk. */
export async function statStoredJsonl(
	path: string,
): Promise<JsonlFileStat & { compressed: boolean }> {
	return plainElseCompressed(path, async (stored, compressed) => {
		const { ctimeMs, dev, ino, mtimeMs, size } = await stat(stored);
		return { compressed, ctimeMs, dev, ino, mtimeMs, size };
	});
}

/** Answers reads at rising positions from one pass over the unpacked content. */
class CompressedJsonlFile implements LocalJsonlFile {
	readonly compressedBytes: number;
	readonly #handle: FileHandle;
	readonly #path: string;
	readonly #plainBytes: number;
	#chunks: AsyncGenerator<Buffer> | undefined;
	#rest: Buffer = Buffer.alloc(0);
	#position = 0;

	constructor(
		handle: FileHandle,
		path: string,
		compressedBytes: number,
		plainBytes: number,
	) {
		this.#handle = handle;
		this.#path = path;
		this.compressedBytes = compressedBytes;
		this.#plainBytes = plainBytes;
	}

	async #stopReading(): Promise<void> {
		const chunks = this.#chunks;
		this.#chunks = undefined;
		this.#rest = Buffer.alloc(0);
		await chunks?.return(undefined);
	}

	async read(
		buffer: Buffer,
		offset: number,
		length: number,
		position: number,
	): Promise<{ bytesRead: number }> {
		if (!this.#chunks || position < this.#position) {
			await this.#stopReading();
			this.#chunks = readZstdPlain(this.#handle, position);
			this.#position = position;
		}
		let bytesRead = 0;
		while (bytesRead < length) {
			if (this.#rest.length === 0) {
				const next = await this.#chunks.next();
				if (next.done) break;
				this.#rest = next.value;
			}
			const skipped = Math.min(position - this.#position, this.#rest.length);
			if (skipped > 0) {
				this.#rest = this.#rest.subarray(skipped);
				this.#position += skipped;
				continue;
			}
			const copied = this.#rest.copy(
				buffer,
				offset + bytesRead,
				0,
				length - bytesRead,
			);
			this.#rest = this.#rest.subarray(copied);
			this.#position += copied;
			position += copied;
			bytesRead += copied;
		}
		// The checksum is compared at the end, after the last byte was given.
		if (this.#position === this.#plainBytes) await this.#chunks.next();
		return { bytesRead };
	}

	#plainStat(file: JsonlFileStat): JsonlFileStat {
		const { ctimeMs, dev, ino, mtimeMs } = file;
		const size = file.size === this.compressedBytes ? this.#plainBytes : -1;
		return { ctimeMs, dev, ino, mtimeMs, size };
	}

	async stat(): Promise<JsonlFileStat> {
		return this.#plainStat(await this.#handle.stat());
	}

	async statPath(): Promise<JsonlFileStat> {
		return this.#plainStat(await stat(this.#path));
	}

	async close(): Promise<void> {
		try {
			await this.#stopReading();
		} finally {
			await this.#handle.close();
		}
	}
}

async function plainSizeOf(handle: FileHandle, size: number): Promise<number> {
	const { plainBytes } = await inspectZstdFile(handle, size);
	if (plainBytes !== undefined) return plainBytes;
	let counted = 0;
	for await (const chunk of readZstdPlain(handle)) counted += chunk.length;
	return counted;
}

/** Throws when a compressed log is cut off; see `zstd-file.ts`. */
export async function openLocalJsonl(path: string): Promise<LocalJsonlFile> {
	return plainElseCompressed(path, async (stored, compressed) => {
		const handle = await open(stored, "r");
		if (!compressed) {
			return {
				close: () => handle.close(),
				compressedBytes: undefined,
				read: (buffer, offset, length, position) =>
					handle.read(buffer, offset, length, position),
				stat: () => handle.stat(),
				statPath: () => stat(stored),
			};
		}
		try {
			const { size } = await handle.stat();
			return new CompressedJsonlFile(
				handle,
				stored,
				size,
				await plainSizeOf(handle, size),
			);
		} catch (error) {
			await handle.close();
			throw error;
		}
	});
}

/**
 * Plain bytes of a log. The ones in a saved position are used while it names
 * the compressed file that is there, so that file is not opened.
 */
export async function plainJsonlBytes(
	path: string,
	saved:
		| { observed_compressed_bytes?: number; observed_size_bytes: number }
		| undefined,
): Promise<number> {
	const stored = await statStoredJsonl(path);
	if (!stored.compressed) return stored.size;
	if (saved?.observed_compressed_bytes === stored.size)
		return saved.observed_size_bytes;
	const file = await openLocalJsonl(path);
	try {
		return (await file.stat()).size;
	} finally {
		await file.close();
	}
}
