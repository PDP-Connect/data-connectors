// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Streaming reader for Twitter/X archive `.js` files. The archive ships a
// JavaScript assignment — `window.YTD.tweets.part0 = [ ... ];` — not plain
// JSON, and a heavy archive can be hundreds of MB. Reading the whole file
// and JSON.parsing it (the previous shape) held both the raw string and the
// parsed array in process heap at once.
//
// This module streams the file off disk, strips the assignment prefix up to
// the array opener, and feeds the remainder into a vetted, dependency-free
// streaming JSON parser (`@streamparser/json`). With `paths: ['$.*']` and
// `keepStack: false` the parser emits each top-level array element and then
// nulls it out of the containing array, so the per-element payload never
// accumulates — process memory is bounded by the parser window plus the
// current element, not by source byte size. This mirrors the apple_health
// streaming-XML reference shape.

import { createReadStream, existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { JSONParser } from "@streamparser/json";

// 64 KB read buffer balances memory against syscalls on large archives,
// matching the apple_health streaming reader.
const READ_BUFFER_SIZE = 65_536;

// The assignment opener is `window.YTD.<name>.partN = ` followed by the array
// literal. We strip everything up to (but not including) the first `[`, which
// is the array opener — the LHS member expression never contains a `[` in any
// Twitter Data Download we have seen. Bracket-notation LHS (`window["YTD"]`)
// is not a shape Twitter emits; such a file would parse as malformed and skip.
const ARRAY_OPEN = "[";

/**
 * Strip the leading `window.YTD... = ` assignment prefix from a buffered head,
 * returning the text from the array opener onward, or null when no array
 * opener has been seen yet (caller should keep buffering).
 */
export function stripAssignmentPrefix(head: string): string | null {
	const idx = head.indexOf(ARRAY_OPEN);
	if (idx === -1) {
		return null;
	}
	return head.slice(idx);
}

/**
 * Stream the top-level array elements of a Twitter archive `.js` file without
 * materializing the whole archive. Yields each entry (still wrapped, e.g.
 * `{ tweet: {...} }`) for the caller's pure record builders to unwrap.
 *
 * Returns immediately (yielding nothing) when the file is absent — callers
 * distinguish "absent" from "present but empty" via {@link archiveExists}.
 *
 * Throws when the file is present but is not a well-formed
 * `window.YTD... = [ ... ]` archive, preserving the previous parser's
 * "malformed archive → treated as no records" behavior at the call site.
 */
export function streamJsArchive(path: string): AsyncGenerator<unknown> {
	return streamAssignedJson(path, ARRAY_OPEN, "$.*");
}

/** Stream the values at `jsonPath` of a file that assigns JSON to a global. */
async function* streamAssignedJson(
	path: string,
	open: "[" | "{",
	jsonPath: string,
): AsyncGenerator<unknown> {
	if (!existsSync(path)) {
		return;
	}

	const parser = new JSONParser({ paths: [jsonPath], keepStack: false });
	const pending: unknown[] = [];
	parser.onValue = ({ value }): void => {
		pending.push(value);
	};

	const stream = createReadStream(path, {
		encoding: "utf8",
		highWaterMark: READ_BUFFER_SIZE,
	});

	let prefixHasText = false;
	let started = false;

	for await (const chunk of stream as AsyncIterable<string | Buffer>) {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");

		let toFeed: string | null;
		if (started) {
			toFeed = text;
		} else {
			const opener = text.indexOf(open);
			const prefix = opener < 0 ? text : text.slice(0, opener);
			// Discard every prefix chunk as it arrives; retain no prefix text.
			prefixHasText ||= prefix.trim().length > 0;
			if (opener < 0) continue;
			toFeed = text.slice(opener);
			started = true;
		}

		feedParser(parser, toFeed);
		yield* drain(pending);

		if (parser.isEnded) {
			// The top-level array has closed; anything left in the file is the
			// assignment terminator (`;`, whitespace). Stop reading.
			stream.destroy();
			break;
		}
	}

	yield* drain(pending);

	if (parser.isEnded) {
		return;
	}
	if (!started) {
		// The whole file was consumed without ever seeing an array opener. Either
		// it is empty/whitespace or it is not a `window.YTD... = [ ... ]` archive.
		// Whitespace-only is treated as malformed too: a real archive always
		// assigns an array. This mirrors the previous parser returning null for a
		// non-array body, which the call site reports as a missing archive.
		if (prefixHasText) {
			throw new Error(
				"twitter_archive: file is not a window.YTD assignment archive",
			);
		}
		throw new Error("twitter_archive: archive file is empty");
	}
	// We saw an array opener but the stream ended before the array closed:
	// truncated or malformed body. Flushing surfaces the tokenizer error.
	parser.end();
	throw new Error("twitter_archive: archive array did not close");
}

/**
 * Feed a chunk into the streaming parser. Once the top-level array has closed
 * the parser is in its ENDED state and any trailing assignment terminator
 * (`;`, whitespace) makes `write` throw; that throw is benign and swallowed.
 * A throw while the parser is NOT ended is a real malformed-archive error and
 * is re-thrown.
 */
function feedParser(parser: JSONParser, text: string): void {
	try {
		parser.write(text);
	} catch (err) {
		if (!parser.isEnded) {
			throw err;
		}
	}
}

/** Yield and clear everything the parser has emitted so far. */
function* drain(pending: unknown[]): Generator<unknown> {
	for (const value of pending) {
		yield value;
	}
	pending.length = 0;
}

/** The part number in `<name>.js` (0) or `<name>-part<N>.js`, else null. */
function partNumber(file: string, name: string): number | null {
	if (file === `${name}.js`) {
		return 0;
	}
	const part = file.startsWith(`${name}-part`)
		? /^\d+(?=\.js$)/.exec(file.slice(`${name}-part`.length))
		: null;
	return part ? Number(part[0]) : null;
}

/**
 * The files that hold one kind of data. A large archive splits it into
 * `<name>.js`, `<name>-part1.js`, `<name>-part2.js`, …
 */
export function archiveFiles(importDir: string, name: string): string[] {
	const dataDir = join(importDir, "data");
	if (!existsSync(dataDir)) {
		return [];
	}
	const parts: { file: string; part: number }[] = [];
	for (const file of readdirSync(dataDir)) {
		const part = partNumber(file, name);
		if (part !== null) {
			parts.push({ file, part });
		}
	}
	return parts
		.sort((a, b) => a.part - b.part)
		.map(({ file }) => join(dataDir, file));
}

interface ListedArchivePart {
	fileName: string;
	hasEntries: boolean;
	count: number | undefined;
}

/** The file list and top-level entry counts declared by the archive itself. */
export async function listedArchiveParts(importDir: string): Promise<ListedArchivePart[]> {
	const parts: ListedArchivePart[] = [];
	try {
		for await (const entry of streamAssignedJson(
			join(importDir, "data", "manifest.js"),
			"{",
			"$.dataTypes.*.files.*",
		)) {
			const file = entry as { count?: unknown; fileName?: unknown } | null;
			if (typeof file?.fileName === "string") {
				const count = typeof file.count === "number" ||
					(typeof file.count === "string" && /^\d+$/.test(file.count))
					? Number(file.count) : Number.NaN;
				parts.push({
					fileName: basename(file.fileName),
					hasEntries: Number(file.count) !== 0,
					count: Number.isSafeInteger(count) && count >= 0 ? count : undefined,
				});
			}
		}
	} catch {
		return [];
	}
	return parts;
}

/**
 * The files that an archive should have for these kinds of data but that are
 * not there: those it lists, and the first gap in the part numbers.
 */
export async function missingArchiveFiles(
	importDir: string,
	names: readonly string[],
	parts?: readonly ListedArchivePart[],
): Promise<string[]> {
	const listed = (parts ?? await listedArchiveParts(importDir))
		.filter(part => part.hasEntries).map(part => part.fileName);
	return names.flatMap((name) => {
		const present = new Set(
			archiveFiles(importDir, name).map((path) => basename(path)),
		);
		const missing = new Set(
			listed.filter(
				(file) => partNumber(file, name) !== null && !present.has(file),
			),
		);
		const gap = [...present].findIndex(
			(file, index) => partNumber(file, name) !== index,
		);
		if (gap >= 0) {
			missing.add(gap === 0 ? `${name}.js` : `${name}-part${gap}.js`);
		}
		return [...missing];
	});
}

/**
 * When X made the archive, as its own manifest says. Undefined when that is
 * missing or no full UTC time: the file's own date says nothing about it.
 */
export async function archiveGenerationTime(
	importDir: string,
): Promise<string | undefined> {
	try {
		for await (const value of streamAssignedJson(
			join(importDir, "data", "manifest.js"),
			"{",
			"$.archiveInfo.generationDate",
		)) {
			const time =
				typeof value === "string" && value.endsWith("Z")
					? Date.parse(value)
					: Number.NaN;
			return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
		}
	} catch {
		// The archive check reports a manifest that cannot be read.
	}
	return undefined;
}

/** Every entry of several archive files, in file order. */
export async function* streamArchiveFiles(
	paths: readonly string[],
): AsyncGenerator<unknown> {
	for (const path of paths) {
		yield* streamJsArchive(path);
	}
}
