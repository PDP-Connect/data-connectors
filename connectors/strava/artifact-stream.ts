// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createReadStream, mkdtempSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	hasZipLocalFileSignature,
	streamZipEntryToFile,
	ZipPolicyViolationError,
} from "../../packages/polyfill-connectors/src/bounded-zip-archive.ts";

export const ACTIVITIES_CSV = "activities.csv";

/**
 * A Strava archive may contain many per-activity files, but the connector only
 * reads this one member. Metadata and actual inflated bytes stay bounded by
 * the shared ZIP policy before this module hands the CSV to the row parser.
 */
export const ZIP_POLICY = {
	maxEntries: 200_000,
	maxEntryUncompressedBytes: 256 * 1024 * 1024,
	maxTotalUncompressedBytes: 256 * 1024 * 1024,
} as const;

export interface ActivitiesCsvSource {
	readonly close: () => void;
	/** When the ZIP says the file was written, without a time zone; null for a bare CSV. */
	readonly madeAt: string | null;
	/** The CSV's text from its start. Each call reads it again. */
	readonly read: () => AsyncIterable<string>;
}

export type ActivitiesCsvSourceResult =
	| { readonly ok: true; readonly source: ActivitiesCsvSource }
	| {
			readonly ok: false;
			readonly message: string;
			readonly status?: "too_large";
	  };

function closeStream(stream: ReturnType<typeof createReadStream>): void {
	if (stream.readableEnded || stream.destroyed) {
		return;
	}
	stream.destroy();
}

function rereadable(
	madeAt: string | null,
	open: () => ReturnType<typeof createReadStream>,
): ActivitiesCsvSource {
	let stream: ReturnType<typeof createReadStream> | null = null;
	const close = () => {
		if (stream) closeStream(stream);
	};
	return {
		close,
		madeAt,
		read: () => {
			close();
			stream = open();
			return stream;
		},
	};
}

/** Larger ZIP directories than this, about 700,000 files, are not searched for a date. */
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;

/**
 * The date a ZIP's directory gives `activities.csv`, which Strava writes anew for every export.
 * The shared reader, which has already accepted the archive, does not report dates. Null when the
 * archive does not say.
 */
function entryMadeAt(fd: number, fileSize: number): string | null {
	const readAt = (from: number, length: number): Buffer => {
		const bytes = Buffer.alloc(length);
		return bytes.subarray(0, readSync(fd, bytes, 0, length, from));
	};
	const tailLength = Math.min(fileSize, 22 + 0xff_ff);
	const tail = readAt(fileSize - tailLength, tailLength);
	const end = tail.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
	if (end < 0 || end + 22 > tail.length) return null;
	const size = tail.readUInt32LE(end + 12);
	if (size > MAX_DIRECTORY_BYTES) return null;
	const directory = readAt(tail.readUInt32LE(end + 16), size);
	for (let i = 0; i + 46 <= directory.length; ) {
		if (directory.readUInt32LE(i) !== 0x02_01_4b_50) return null;
		const nameEnd = i + 46 + directory.readUInt16LE(i + 28);
		const name = directory.toString("utf8", i + 46, nameEnd);
		if (name === ACTIVITIES_CSV || name.endsWith(`/${ACTIVITIES_CSV}`)) {
			return dosDate(
				directory.readUInt16LE(i + 14),
				directory.readUInt16LE(i + 12),
			);
		}
		i =
			nameEnd + directory.readUInt16LE(i + 30) + directory.readUInt16LE(i + 32);
	}
	return null;
}

/** MS-DOS date and time (APPNOTE 4.4.6) as ISO text without a zone; null when it is no date. */
function dosDate(date: number, time: number): string | null {
	const pad = (n: number) => String(n).padStart(2, "0");
	const text = `${String(1980 + (date >> 9))}-${pad((date >> 5) & 15)}-${pad(date & 31)}T${pad(time >> 11)}:${pad((time >> 5) & 63)}:${pad((time & 31) * 2)}`;
	return Number.isNaN(Date.parse(`${text}Z`)) ? null : text;
}

/**
 * Create a UTF-8 CSV stream from an already-open artifact descriptor. The
 * descriptor remains caller-owned and is never closed here.
 *
 * Bare CSVs are read directly from `fd`. ZIPs are checked through the bounded
 * archive reader and only `activities.csv` is extracted to a scratch file;
 * the extracted file is then streamed and removed by `source.close()`.
 */
export async function streamActivitiesCsvFromFile(
	fd: number,
	fileName: string,
	fileSize: number,
): Promise<ActivitiesCsvSourceResult> {
	if (fileSize === 0) {
		return { ok: false, message: "The uploaded file is empty." };
	}

	if (!fileName.toLowerCase().endsWith(".zip")) {
		const head = Buffer.alloc(Math.min(4, fileSize));
		try {
			const bytesRead = readSync(fd, head, 0, head.length, 0);
			if (hasZipLocalFileSignature(head.subarray(0, bytesRead))) {
				return {
					ok: false,
					message:
						"That file is a ZIP archive with a .csv name. Upload it with its original .zip name.",
				};
			}
		} catch {
			return { ok: false, message: "The uploaded file could not be read." };
		}

		return {
			ok: true,
			source: rereadable(null, () =>
				createReadStream("", {
					autoClose: false,
					encoding: "utf8",
					fd,
					start: 0,
				}),
			),
		};
	}

	const scratchDir = mkdtempSync(join(tmpdir(), "pdpp-strava-csv-"));
	const scratchPath = join(scratchDir, ACTIVITIES_CSV);
	let extracted = false;
	try {
		const result = await streamZipEntryToFile(
			fd,
			fileSize,
			ACTIVITIES_CSV,
			scratchPath,
			ZIP_POLICY,
		);
		if (!result.found) {
			return {
				ok: false,
				message: `The archive does not contain ${ACTIVITIES_CSV}. Upload the ZIP Strava emailed you, or the ${ACTIVITIES_CSV} from inside it.`,
			};
		}
		const source = rereadable(entryMadeAt(fd, fileSize), () =>
			createReadStream(scratchPath, { encoding: "utf8" }),
		);
		extracted = true;
		return {
			ok: true,
			source: {
				...source,
				close: () => {
					source.close();
					rmSync(scratchDir, { force: true, recursive: true });
				},
			},
		};
	} catch (error) {
		if (error instanceof ZipPolicyViolationError) {
			return {
				ok: false,
				message: `The archive exceeds the safe read policy: ${error.message}`,
				status: "too_large",
			};
		}
		return {
			ok: false,
			message: `The uploaded file could not be read: ${error instanceof Error ? error.message : String(error)}`,
		};
	} finally {
		if (!extracted) {
			rmSync(scratchDir, { force: true, recursive: true });
		}
	}
}
