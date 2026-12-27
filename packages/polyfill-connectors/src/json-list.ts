// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Reads the list in a history file one entry at a time. A history of many
// years is a file of hundreds of megabytes up to some gigabytes: more than
// one text can hold, and more than an import may keep in memory.

import { createReadStream } from "node:fs";
import { JSONParser, TokenType } from "@streamparser/json";

/** An export file that is there but can't be read to its end: cut off, or refused by the disk. */
export class ExportFileError extends Error {
	readonly damaged: boolean;
	readonly partly: boolean;

	/** `partly`: some of the file was read before it failed. */
	constructor(damaged: boolean, partly = false) {
		super(
			damaged
				? "This file is damaged or incomplete. Download the export again."
				: partly
					? "This file could not be read to its end, so only what comes before that place was imported. Import it again."
					: "This file is in the export but could not be read, so nothing from it was imported.",
		);
		this.damaged = damaged;
		this.partly = partly;
	}
}

/** The file is good JSON, but the list isn't where it should be. */
export class NoListError extends Error {}

/**
 * Whether the file has the list: the whole document, or what `key` of the
 * document's object holds. An empty list gives no entry, so the entries
 * alone don't tell.
 */
class ListFinder {
	found = false;
	private depth = 0;
	private field: unknown;
	private readonly key: string | undefined;
	private previous: TokenType | undefined;

	constructor(key: string | undefined) {
		this.key = key;
	}

	onToken(token: TokenType, value: unknown): void {
		if (token === TokenType.LEFT_BRACKET) {
			this.found ||=
				this.key === undefined
					? this.depth === 0
					: this.depth === 1 &&
						this.previous === TokenType.COLON &&
						this.field === this.key;
		}
		if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) {
			this.depth += 1;
		} else if (
			token === TokenType.RIGHT_BRACE ||
			token === TokenType.RIGHT_BRACKET
		) {
			this.depth -= 1;
		} else if (token === TokenType.STRING && this.depth === 1) {
			this.field = value;
		}
		this.previous = token;
	}
}

/**
 * Every entry of the list, in file order; `onRead` hears how many bytes of
 * the file are read. A file that is cut off or damaged gives the entries
 * before that place and then throws ExportFileError; a file without the list
 * throws NoListError.
 */
export async function* readJsonList(
	path: string,
	key: string | undefined,
	onRead: (bytes: number) => void,
): AsyncGenerator<unknown, void> {
	const parser = new JSONParser({
		keepStack: false,
		paths: [key === undefined ? "$.*" : `$.${key}.*`],
	});
	const list = new ListFinder(key);
	parser.onToken = ({ token, value }) => list.onToken(token, value);
	let entries: unknown[] = [];
	parser.onValue = ({ parent, value }) => {
		// The path also matches the fields of an object.
		if (Array.isArray(parent)) entries.push(value);
	};
	let damaged = false;
	let gaveEntries = false;
	// As text, so that a byte that is no character reads as it always did.
	const file = createReadStream(path, { encoding: "utf8" });
	try {
		for await (const text of file as AsyncIterable<string>) {
			onRead(file.bytesRead);
			try {
				parser.write(text);
			} catch {
				damaged = true;
			}
			gaveEntries ||= entries.length > 0;
			yield* entries;
			entries = [];
			if (damaged) break;
		}
	} catch {
		throw new ExportFileError(false, gaveEntries);
	}
	if (damaged || !parser.isEnded) throw new ExportFileError(true, gaveEntries);
	if (!list.found) throw new NoListError();
}
