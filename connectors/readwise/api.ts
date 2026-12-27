// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Readwise Highlight EXPORT API: types, record builders and the page fetch.
 * Kept free of runConnector so tests can import it.
 * Docs: https://readwise.io/api_deets
 */

import { RetryExhaustedError } from "@pdpp/connector-protocol/http-retry";
import { z } from "zod";
import {
	ConnectorRateLimitedError,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { encodeText, TEXT_ENCODING } from "./text.ts";

export const EXPORT_URL = "https://readwise.io/api/v2/export/";
// Unparsed export text fed to the streaming parser at a time. This bounds
// buffering, not page size: one book may exceed it, a whole page may not
// be rejected for exceeding it.
const DEFAULT_MAX_UNPARSED_CHARS = 64 * 1024;
// How long Readwise may stay silent, before the answer or between two pieces
// of it. It does not bound the whole read, so a slow line can finish a page.
const DEFAULT_SILENCE_MS = 30_000;
const id = z.number().int().positive().safe();
const maybeText = z.string().nullish();
const tag = z.object({ id: id.optional(), name: z.string().optional() });
const highlight = z.object({
	id,
	book_id: id.optional(),
	color: maybeText,
	created_at: maybeText,
	end_location: z.number().nullish(),
	highlighted_at: maybeText,
	is_deleted: z.boolean().optional(),
	is_discard: z.boolean().optional(),
	is_favorite: z.boolean().optional(),
	location: z.number().nullish(),
	location_type: maybeText,
	note: maybeText,
	readwise_url: maybeText,
	tags: z.array(tag).optional(),
	text: maybeText,
	updated_at: maybeText,
	url: maybeText,
});
const book = z.object({
	user_book_id: id,
	asin: maybeText,
	author: maybeText,
	book_tags: z.array(tag).optional(),
	category: maybeText,
	cover_image_url: maybeText,
	document_note: maybeText,
	highlights: z.array(highlight),
	is_deleted: z.boolean().optional(),
	readable_title: maybeText,
	readwise_url: maybeText,
	source: maybeText,
	source_url: maybeText,
	summary: maybeText,
	title: maybeText,
	unique_url: maybeText,
});
const nextPageCursor = z
	.union([z.string().min(1), z.number().int().nonnegative().safe()])
	.nullable()
	.transform((value) => (value === null ? null : String(value)));

type ReadwiseHighlight = z.infer<typeof highlight>;
export type ReadwiseBook = z.infer<typeof book>;
type ReadwiseTag = z.infer<typeof tag>;

const emptyToNull = (value: string | null | undefined): string | null =>
	value === undefined || value === null || value === "" ? null : value;

const encodedOrNull = (value: string | null | undefined): string | null => {
	const text = emptyToNull(value);
	return text === null ? null : encodeText(text);
};

const tagNames = (tags: ReadwiseTag[] | undefined): string[] =>
	(tags ?? [])
		.map((tag) => tag.name)
		.filter((name): name is string => typeof name === "string" && name !== "")
		.map(encodeText);

export function bookRecord(book: ReadwiseBook): RecordData {
	return {
		text_encoding: TEXT_ENCODING,
		id: String(book.user_book_id),
		title:
			encodedOrNull(book.readable_title) ?? encodedOrNull(book.title) ?? "",
		author: encodedOrNull(book.author),
		category: encodedOrNull(book.category),
		source: encodedOrNull(book.source),
		cover_image_url: emptyToNull(book.cover_image_url),
		source_url: emptyToNull(book.source_url) ?? emptyToNull(book.unique_url),
		readwise_url: emptyToNull(book.readwise_url),
		document_note: encodedOrNull(book.document_note),
		summary: encodedOrNull(book.summary),
		asin: encodedOrNull(book.asin),
		tags: tagNames(book.book_tags),
		is_deleted: book.is_deleted === true,
	};
}

export function highlightRecord(
	highlight: ReadwiseHighlight,
	book: ReadwiseBook,
): RecordData {
	return {
		text_encoding: TEXT_ENCODING,
		id: String(highlight.id),
		book_id: String(highlight.book_id ?? book.user_book_id),
		// Denormalized so one scope is enough to search and display a highlight.
		book_title:
			encodedOrNull(book.readable_title) ?? encodedOrNull(book.title) ?? "",
		book_author: encodedOrNull(book.author),
		book_category: encodedOrNull(book.category),
		text: encodeText(highlight.text ?? ""),
		note: encodedOrNull(highlight.note),
		color: encodedOrNull(highlight.color),
		location:
			typeof highlight.location === "number" ? highlight.location : null,
		location_type: encodedOrNull(highlight.location_type),
		url: emptyToNull(highlight.url),
		readwise_url: emptyToNull(highlight.readwise_url),
		tags: tagNames(highlight.tags),
		is_favorite: highlight.is_favorite === true,
		is_discard: highlight.is_discard === true,
		is_deleted: book.is_deleted === true || highlight.is_deleted === true,
		highlighted_at: emptyToNull(highlight.highlighted_at),
		created_at: emptyToNull(highlight.created_at),
		updated_at: emptyToNull(highlight.updated_at),
	};
}

function exportPageUrl(
	cursor: string | null,
	updatedAfter: string | null,
	bookIds: readonly string[] | null,
): string {
	const url = new URL(EXPORT_URL);
	if (cursor) {
		url.searchParams.set("pageCursor", cursor);
	}
	if (updatedAfter) {
		url.searchParams.set("updatedAfter", updatedAfter);
	}
	if (bookIds) {
		url.searchParams.set("ids", bookIds.join(","));
	}
	url.searchParams.set("includeDeleted", "true");
	return url.toString();
}

export type ExportPage = {
	nextPageCursor: string | null;
	results: ReadwiseBook[];
};

type OnBook = (book: ReadwiseBook) => Promise<void>;

const invalidExport = (): Error => new Error("readwise_invalid_export");

// End index (exclusive) of the JSON string starting at text[0], or null
// when more input could complete it.
function scanString(text: string): number | null {
	let escaped = false;
	for (let i = 1; i < text.length; i += 1) {
		const ch = text.charAt(i);
		if (escaped) {
			escaped = false;
		} else if (ch === "\\") {
			escaped = true;
		} else if (ch === '"') {
			return i + 1;
		} else if (ch.charCodeAt(0) < 0x20) {
			throw invalidExport();
		}
	}
	return null;
}

// End index of the JSON value starting at text[0], or null when more input
// could complete it. Structural only; callers JSON.parse the slice, which
// validates numbers, literals and escapes.
function scanValue(text: string, final: boolean): number | null {
	const first = text.charAt(0);
	if (first === '"') return scanString(text);
	if (first === "{" || first === "[") {
		const closers: string[] = [];
		let inString = false;
		let escaped = false;
		for (let i = 0; i < text.length; i += 1) {
			const ch = text.charAt(i);
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inString = false;
				else if (ch.charCodeAt(0) < 0x20) throw invalidExport();
			} else if (ch === '"') {
				inString = true;
			} else if (ch === "{" || ch === "[") {
				closers.push(ch === "{" ? "}" : "]");
			} else if (ch === "}" || ch === "]") {
				if (closers.pop() !== ch) throw invalidExport();
				if (closers.length === 0) return i + 1;
			}
		}
		return null;
	}
	for (let i = 0; i < text.length; i += 1) {
		const ch = text.charAt(i);
		if (ch === "," || ch === "}" || ch === "]" || ch <= " ") {
			if (i === 0) throw invalidExport();
			return i;
		}
	}
	return final ? text.length : null;
}

type ParserState =
	| "start"
	| "keyOrEnd"
	| "key"
	| "colon"
	| "value"
	| "bookOrEnd"
	| "book"
	| "bookSep"
	| "afterValue"
	| "done";

/**
 * Incremental parser for one export page. Books are validated and handed
 * to onBook as each one closes in the stream, so a page of any size is
 * imported without holding the whole response; only the current book and
 * a bounded slice of unparsed text are buffered. nextPageCursor and
 * results may appear in either order. Anything malformed or truncated
 * throws readwise_invalid_export and no page is returned, so the caller
 * cannot advance past a page that did not fully arrive.
 */
class ExportPageParser {
	readonly results: ReadwiseBook[] = [];
	cursor: string | null = null;
	private buffer = "";
	private state: ParserState = "start";
	private key = "";
	private seenResults = false;
	private seenCursor = false;
	private scanGate = 0;

	private readonly onBook: OnBook | undefined;

	constructor(onBook?: OnBook) {
		this.onBook = onBook;
	}

	async feed(text: string): Promise<void> {
		this.buffer += text;
		while (await this.step(false)) {
			// Consume as much as the buffered text allows.
		}
	}

	async finish(): Promise<void> {
		while (await this.step(true)) {
			// Drain the final buffered text.
		}
		if (this.state !== "done" || !this.seenResults || !this.seenCursor) {
			throw invalidExport();
		}
	}

	// One consuming step; false means more input is needed (or done).
	private async step(final: boolean): Promise<boolean> {
		this.buffer = this.buffer.replace(/^\s+/, "");
		if (this.buffer === "") {
			if (final && this.state !== "done") throw invalidExport();
			return false;
		}
		const first = this.buffer.charAt(0);
		switch (this.state) {
			case "start":
				if (first !== "{") throw invalidExport();
				this.buffer = this.buffer.slice(1);
				this.state = "keyOrEnd";
				return true;
			case "keyOrEnd":
				if (first === "}") {
					this.buffer = this.buffer.slice(1);
					this.state = "done";
					return true;
				}
				return this.readKey();
			case "key":
				return this.readKey();
			case "colon":
				if (first !== ":") throw invalidExport();
				this.buffer = this.buffer.slice(1);
				this.state = "value";
				return true;
			case "value":
				return this.readValue(final);
			case "bookOrEnd":
				if (first === "]") {
					this.buffer = this.buffer.slice(1);
					this.state = "afterValue";
					return true;
				}
				return this.readBook(final);
			case "book":
				return this.readBook(final);
			case "bookSep":
				if (first === ",") {
					this.buffer = this.buffer.slice(1);
					this.state = "book";
					return true;
				}
				if (first === "]") {
					this.buffer = this.buffer.slice(1);
					this.state = "afterValue";
					return true;
				}
				throw invalidExport();
			case "afterValue":
				if (first === ",") {
					this.buffer = this.buffer.slice(1);
					this.state = "key";
					return true;
				}
				if (first === "}") {
					this.buffer = this.buffer.slice(1);
					this.state = "done";
					return true;
				}
				throw invalidExport();
			case "done":
				throw invalidExport();
		}
	}

	private readKey(): boolean {
		if (this.buffer.charAt(0) !== '"') throw invalidExport();
		const end = scanString(this.buffer);
		if (end === null) return false;
		try {
			this.key = JSON.parse(this.buffer.slice(0, end)) as string;
		} catch {
			throw invalidExport();
		}
		this.buffer = this.buffer.slice(end);
		this.state = "colon";
		return true;
	}

	private readValue(final: boolean): boolean {
		if (this.key === "results") {
			if (this.seenResults || this.buffer.charAt(0) !== "[") {
				throw invalidExport();
			}
			this.seenResults = true;
			this.buffer = this.buffer.slice(1);
			this.state = "bookOrEnd";
			return true;
		}
		const end = scanValue(this.buffer, final);
		if (end === null) return false;
		const raw = this.buffer.slice(0, end);
		try {
			if (this.key === "nextPageCursor") {
				if (this.seenCursor) throw invalidExport();
				this.seenCursor = true;
				this.cursor = nextPageCursor.parse(JSON.parse(raw));
			} else {
				JSON.parse(raw);
			}
		} catch {
			throw invalidExport();
		}
		this.buffer = this.buffer.slice(end);
		this.state = "afterValue";
		return true;
	}

	private async readBook(final: boolean): Promise<boolean> {
		// An unfinished book is rescanned only after its buffered text has
		// doubled, so a very large book costs linear, not quadratic, scanning.
		if (!final && this.buffer.length < this.scanGate) return false;
		const end = scanValue(this.buffer, final);
		if (end === null) {
			this.scanGate = this.buffer.length * 2;
			return false;
		}
		this.scanGate = 0;
		const raw = this.buffer.slice(0, end);
		let parsed: ReadwiseBook;
		try {
			parsed = book.parse(JSON.parse(raw));
		} catch {
			throw invalidExport();
		}
		this.buffer = this.buffer.slice(end);
		this.state = "bookSep";
		if (this.onBook) {
			await this.onBook(parsed);
		} else {
			this.results.push(parsed);
		}
		return true;
	}
}

/** Aborts one request when nothing has arrived for `limitMs` since `wait()`. */
function silenceLimit(limitMs: number) {
	const controller = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	return {
		signal: controller.signal,
		wait: () => {
			clearTimeout(timer);
			timer = setTimeout(
				() =>
					controller.abort(
						new DOMException(
							"The operation was aborted due to timeout",
							"TimeoutError",
						),
					),
				limitMs,
			);
		},
		stop: () => clearTimeout(timer),
	};
}

async function readPage(
	response: Response,
	silence: ReturnType<typeof silenceLimit>,
	maxUnparsedChars: number,
	onBook?: OnBook,
): Promise<ExportPage> {
	if (!response.body) throw invalidExport();
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const parser = new ExportPageParser(onBook);
	try {
		while (true) {
			silence.wait();
			const chunk = await reader.read();
			// Handing books on is this side's time, not Readwise's silence.
			silence.stop();
			if (chunk.done) break;
			const text = decoder.decode(chunk.value, { stream: true });
			for (let i = 0; i < text.length; i += maxUnparsedChars) {
				await parser.feed(text.slice(i, i + maxUnparsedChars));
			}
		}
		const tail = decoder.decode();
		if (tail !== "") await parser.feed(tail);
		await parser.finish();
	} catch (error) {
		silence.stop();
		await reader.cancel().catch(() => {});
		throw error;
	}
	return { nextPageCursor: parser.cursor, results: parser.results };
}

export function createExportReader(
	fetchImpl: typeof fetch = fetch,
	retrySleep?: (ms: number) => Promise<void>,
	options?: { maxUnparsedChars?: number; silenceMs?: number },
) {
	const maxUnparsedChars =
		options?.maxUnparsedChars ?? DEFAULT_MAX_UNPARSED_CHARS;
	if (!Number.isSafeInteger(maxUnparsedChars) || maxUnparsedChars < 1) {
		throw new RangeError("maxUnparsedChars must be a positive integer");
	}
	const silenceMs = options?.silenceMs ?? DEFAULT_SILENCE_MS;
	const governor = createConnectorHttpGovernor({
		name: "readwise",
		// Highlight EXPORT uses the base quota of 240 requests/minute per token.
		profile: { pacingMinIntervalMs: 250 },
		...(retrySleep ? { retrySleep, pacingInitialIntervalMs: 0 } : {}),
	});

	return async (
		token: string,
		cursor: string | null,
		updatedAfter: string | null,
		onBook?: OnBook,
		/** Only these books, each with all its highlights. */
		bookIds: readonly string[] | null = null,
	) => {
		try {
			const { value } = await governor.request(
				async () => {
					const silence = silenceLimit(silenceMs);
					silence.wait();
					try {
						const response = await fetchImpl(
							exportPageUrl(cursor, updatedAfter, bookIds),
							{
								headers: {
									Authorization: `Token ${token}`,
									Accept: "application/json",
								},
								redirect: "error",
								signal: silence.signal,
							},
						);
						if (!response.ok) await response.body?.cancel();
						return { response, silence };
					} finally {
						silence.stop();
					}
				},
				({ response, silence }) => ({
					status: response.status,
					headers: {
						"retry-after": response.headers.get("Retry-After") ?? undefined,
					},
					value: { response, silence },
				}),
			);
			const { response, silence } = value;
			if (response.status === 401 || response.status === 403) {
				throw new Error("readwise_auth_failed");
			}
			if (!response.ok) throw new Error(`readwise_http_${response.status}`);
			return await readPage(response, silence, maxUnparsedChars, onBook);
		} catch (error) {
			if (error instanceof ConnectorRateLimitedError) throw error;
			if (error instanceof RetryExhaustedError) {
				throw new Error("readwise_export_retryable");
			}
			throw error;
		}
	};
}
