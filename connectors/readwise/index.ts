#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isMainModule } from "@pdpp/connector-protocol";
import {
	buildDetailCoverageMessage,
	type CollectContext,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	bookRecord,
	createExportReader,
	highlightRecord,
	type ReadwiseBook,
} from "./api.ts";
import { validateRecord } from "./schemas.ts";

const STREAMS = ["books", "highlights"] as const;
const CURSOR_SKEW_MS = 5 * 60 * 1000;
// updatedAfter is strict. Re-read the saved boundary second, even when a
// second update at that time becomes visible only after the previous export.
const CURSOR_BOUNDARY_REPLAY_MS = 1000;

/** Books asked for by id in one request, so that its address stays short. */
const BOOKS_PER_REQUEST = 100;

type ReadPage = ReturnType<typeof createExportReader>;
type ReadwiseContext = Pick<
	CollectContext,
	| "state"
	| "requested"
	| "credentials"
	| "collectionMode"
	| "emit"
	| "emitRecord"
	| "isRecordSelected"
	| "progress"
	| "emittedAt"
>;

function checkpointTime(value: unknown): number {
	if (
		value &&
		typeof value === "object" &&
		"updated_after" in value &&
		typeof value.updated_after === "string"
	) {
		return Date.parse(value.updated_after);
	}
	return Number.NaN;
}

/** Eight characters for what each highlight repeats of its book. */
async function bookMark(book: ReadwiseBook): Promise<string> {
	const { title, author, category } = bookRecord(book);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify([title, author, category])),
	);
	return Buffer.from(digest).toString("hex").slice(0, 8);
}

function savedBookMarks(value: unknown): Map<string, string> {
	const marks = (value as { books?: unknown } | null | undefined)?.books;
	return new Map(
		Object.entries(
			typeof marks === "object" && marks !== null ? marks : {},
		).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

/** Collect the selected streams through the end of the Readwise export window. */
export async function collectReadwise(
	ctx: ReadwiseContext,
	readPage: ReadPage = createExportReader(),
): Promise<void> {
	const streams = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (streams.length === 0) return;
	const token = ctx.credentials.READWISE_ACCESS_TOKEN;
	if (!token) throw new Error("readwise_auth_failed");

	const runStartedAt = Date.parse(ctx.emittedAt);
	// Each stream advances independently. A newly selected stream needs the
	// full export, and a resumed run starts at the oldest selected checkpoint.
	const earliest = Math.min(
		...streams.map((stream) => checkpointTime(ctx.state[stream])),
	);
	const updatedAfter =
		ctx.collectionMode === "full_refresh" || !Number.isFinite(earliest)
			? null
			: new Date(
					Math.max(earliest - CURSOR_BOUNDARY_REPLAY_MS, -8.64e15),
				).toISOString();
	// A renamed book comes with its changed highlights only. The others repeat
	// its old title, so they are then read again.
	const bookMarks = savedBookMarks(ctx.state.highlights);
	const renamedBooks = new Set<string>();
	const sentHighlights = new Set<string>();
	const counts = {
		books: { considered: 0, covered: 0 },
		highlights: { considered: 0, covered: 0 },
	};
	const emitSelected = async (
		stream: (typeof STREAMS)[number],
		data: RecordData,
	) => {
		if (ctx.isRecordSelected?.(stream, data) === false) return;
		const count = counts[stream];
		count.considered += 1;
		// The runtime emits tombstones directly, without calling beforeEmit.
		let accepted = data.is_deleted === true;
		await ctx.emitRecord(stream, data, {
			beforeEmit: async () => {
				accepted = true;
			},
		});
		if (accepted) count.covered += 1;
	};

	// Books emit as each one parses out of the page stream; the checkpoint
	// below is still written only after every page has fully arrived, so a
	// page that fails part-way never advances the saved cursor and its
	// records are simply re-emitted, under the same ids, on the next run.
	const emitBook = async (book: ReadwiseBook): Promise<void> => {
		if (ctx.requested.has("books")) {
			await emitSelected("books", bookRecord(book));
		}
		if (ctx.requested.has("highlights")) {
			const bookId = String(book.user_book_id);
			const mark = await bookMark(book);
			if (
				updatedAfter !== null &&
				!book.is_deleted &&
				bookMarks.get(bookId) !== mark
			)
				renamedBooks.add(bookId);
			bookMarks.set(bookId, mark);
			for (const highlight of book.highlights ?? []) {
				if (updatedAfter !== null) sentHighlights.add(String(highlight.id));
				await emitSelected("highlights", highlightRecord(highlight, book));
			}
		}
	};
	const emitOtherHighlights = async (book: ReadwiseBook): Promise<void> => {
		for (const highlight of book.highlights ?? []) {
			if (sentHighlights.has(String(highlight.id))) continue;
			await emitSelected("highlights", highlightRecord(highlight, book));
		}
	};
	const readExport = async (
		after: string | null,
		onBook: typeof emitBook,
		bookIds?: readonly string[],
	): Promise<void> => {
		const seen = new Set<string>();
		let cursor: string | null = null;
		do {
			const page = await readPage(token, cursor, after, onBook, bookIds);
			for (const book of page.results) {
				await onBook(book);
			}
			await ctx.progress(
				`Collected ${counts.books.covered} books and ${counts.highlights.covered} highlights`,
			);
			cursor = page.nextPageCursor;
			if (cursor !== null && seen.has(cursor))
				throw new Error("readwise_pagination_cycle");
			if (cursor !== null) seen.add(cursor);
		} while (cursor !== null);
	};
	await readExport(updatedAfter, emitBook);
	const renamed = [...renamedBooks];
	for (let from = 0; from < renamed.length; from += BOOKS_PER_REQUEST) {
		await readExport(
			null,
			emitOtherHighlights,
			renamed.slice(from, from + BOOKS_PER_REQUEST),
		);
	}

	const updated_after = new Date(runStartedAt - CURSOR_SKEW_MS).toISOString();
	for (const stream of streams) {
		const { considered, covered } = counts[stream];
		await ctx.emit(
			buildDetailCoverageMessage({
				stream,
				stateStream: stream,
				requiredKeys: [],
				hydratedKeys: [],
				considered,
				covered,
			}),
		);
		if (covered === considered) {
			await ctx.emit({
				type: "STATE",
				stream,
				cursor: {
					updated_after,
					...(stream === "highlights" && bookMarks.size > 0
						? { books: Object.fromEntries(bookMarks) }
						: {}),
				},
			});
		}
	}
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "readwise",
		validateRecord,
		retryablePattern:
			/ECONN|ETIMEDOUT|timeout|readwise_(?:rate_limited|export_retryable)/i,
		auth: { kind: "env", required: ["READWISE_ACCESS_TOKEN"] },
		isTombstone: (_stream, data) => data.is_deleted === true,
		collect: collectReadwise,
	});
}
