// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Read a zstd file, and never take a part of it for the whole.
 *
 * Node up to 24.18 ends the stream of a cut-off file without an error, so a
 * reader would take the missing end for the end of the file. The blocks of a
 * frame name their own sizes, so walking them shows whether the last frame is
 * complete without unpacking anything. Some of these versions also stop after
 * the first of several frames, so each frame is unpacked on its own.
 */

import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream";
import * as zlib from "node:zlib";

/** This Node.js has no zstd; it was added in 22.15. */
export const ZSTD_UNAVAILABLE = "ERR_ZSTD_UNAVAILABLE";
/** The file ends inside a frame, or is not a zstd file. */
export const ZSTD_INCOMPLETE = "ERR_ZSTD_INCOMPLETE";

const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC = 0x184d2a50;
const SKIPPABLE_MASK = 0xfffffff0;
/** Magic number, descriptor, window, dictionary ID and content size. */
const MAX_FRAME_HEADER_BYTES = 4 + 1 + 1 + 4 + 8;
const BLOCK_HEADER_BYTES = 3;
const CHECKSUM_BYTES = 4;
const RLE_BLOCK = 1;
const RESERVED_BLOCK = 3;
const WINDOW_BYTES = 4 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

function zstdError(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

function incomplete(): Error {
	return zstdError(ZSTD_INCOMPLETE, "The zstd file is cut off or damaged");
}

/** Small reads at rising positions, answered from one buffered window. */
function headerReader(handle: FileHandle, fileBytes: number) {
	let window = Buffer.alloc(0);
	let windowStart = 0;
	return async (position: number, length: number): Promise<Buffer> => {
		const end = Math.min(position + length, fileBytes);
		if (position < windowStart || end > windowStart + window.length) {
			const wanted = Math.min(WINDOW_BYTES, fileBytes - position);
			const buffer = Buffer.allocUnsafe(Math.max(0, wanted));
			const { bytesRead } = await handle.read(
				buffer,
				0,
				buffer.length,
				position,
			);
			window = buffer.subarray(0, bytesRead);
			windowStart = position;
		}
		return window.subarray(position - windowStart, end - windowStart);
	};
}

interface FrameHeader {
	bytes: number;
	checksum: boolean;
	contentBytes: number | undefined;
}

function parseFrameHeader(header: Buffer): FrameHeader {
	const descriptor = header[4];
	if (descriptor === undefined) throw incomplete();
	const singleSegment = (descriptor & 0x20) !== 0;
	const dictionaryBytes = [0, 1, 2, 4][descriptor & 0x03] as number;
	const sizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6] as number;
	const sizeAt = 5 + (singleSegment ? 0 : 1) + dictionaryBytes;
	const bytes = sizeAt + sizeBytes;
	if (header.length < bytes) throw incomplete();
	let contentBytes: number | undefined;
	if (sizeBytes === 1) contentBytes = header.readUInt8(sizeAt);
	else if (sizeBytes === 2) contentBytes = header.readUInt16LE(sizeAt) + 256;
	else if (sizeBytes === 4) contentBytes = header.readUInt32LE(sizeAt);
	else if (sizeBytes === 8)
		contentBytes = Number(header.readBigUInt64LE(sizeAt));
	return { bytes, checksum: (descriptor & 0x04) !== 0, contentBytes };
}

interface Frame {
	end: number;
	/** Undefined when the frame does not state it. */
	plainBytes: number | undefined;
	start: number;
}

/**
 * Prove that every frame of the file is complete; throws ZSTD_INCOMPLETE
 * otherwise. Gives the frames with content, and the size of the plain content
 * when all of them state theirs.
 */
export async function inspectZstdFile(
	handle: FileHandle,
	fileBytes: number,
): Promise<{ frames: Frame[]; plainBytes: number | undefined }> {
	const read = headerReader(handle, fileBytes);
	const frames: Frame[] = [];
	let position = 0;
	do {
		const header = await read(position, MAX_FRAME_HEADER_BYTES);
		if (header.length < 8) throw incomplete();
		const magic = header.readUInt32LE(0);
		if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
			position += 8 + header.readUInt32LE(4);
		} else {
			if (magic !== FRAME_MAGIC) throw incomplete();
			const start = position;
			const frame = parseFrameHeader(header);
			position += frame.bytes;
			let last = false;
			while (!last) {
				const block = await read(position, BLOCK_HEADER_BYTES);
				if (block.length < BLOCK_HEADER_BYTES) throw incomplete();
				const value = block.readUIntLE(0, BLOCK_HEADER_BYTES);
				const type = (value >> 1) & 0x03;
				if (type === RESERVED_BLOCK) throw incomplete();
				last = (value & 1) === 1;
				position += BLOCK_HEADER_BYTES + (type === RLE_BLOCK ? 1 : value >> 3);
			}
			if (frame.checksum) position += CHECKSUM_BYTES;
			frames.push({ end: position, plainBytes: frame.contentBytes, start });
		}
		if (position > fileBytes) throw incomplete();
	} while (position < fileBytes);
	const plainBytes = frames.reduce<number | undefined>(
		(sum, frame) =>
			sum === undefined || frame.plainBytes === undefined
				? undefined
				: sum + frame.plainBytes,
		0,
	);
	return { frames, plainBytes };
}

/** The caller closes the handle. */
async function* readBytes(
	handle: FileHandle,
	start: number,
	end: number,
): AsyncGenerator<Buffer> {
	for (let position = start; position < end; ) {
		const buffer = Buffer.allocUnsafe(
			Math.min(READ_CHUNK_BYTES, end - position),
		);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
		if (bytesRead === 0) throw incomplete();
		yield buffer.subarray(0, bytesRead);
		position += bytesRead;
	}
}

/**
 * Bytes `start`..`end` (inclusive) of the plain content of an open zstd file.
 * Throws before the first byte when the file is not complete.
 */
export async function* readZstdPlain(
	handle: FileHandle,
	start = 0,
	end = Number.POSITIVE_INFINITY,
): AsyncGenerator<Buffer> {
	if (typeof zlib.createZstdDecompress !== "function") {
		throw zstdError(
			ZSTD_UNAVAILABLE,
			"This Node.js version cannot read zstd files",
		);
	}
	const { size } = await handle.stat();
	const { frames } = await inspectZstdFile(handle, size);
	let position = 0;
	for (const frame of frames) {
		const frameAt = position;
		const plain = pipeline(
			readBytes(handle, frame.start, frame.end),
			zlib.createZstdDecompress(),
			() => {
				// The error also reaches the loop below, which reports it.
			},
		);
		for await (const chunk of plain as AsyncIterable<Buffer>) {
			const from = Math.max(0, start - position);
			const to = Math.min(chunk.length, end + 1 - position);
			if (to > from) yield chunk.subarray(from, to);
			position += chunk.length;
			if (position > end) return;
		}
		const given = position - frameAt;
		if (frame.plainBytes !== undefined && given !== frame.plainBytes)
			throw incomplete();
	}
}
