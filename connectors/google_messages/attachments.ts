// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The photos, videos and files of the messages: a walk of its own over the same
 * pages, with its own place. For each file the phone is asked to upload the
 * original. It is held whole in the page while it is decrypted, then stored in
 * pieces. After the server's limit was raised, the pages read before are looked
 * at once more, for the files that the old limit left out.
 */

import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	ReferenceBlobUploadFailure,
	type ReferenceBlobUploadFn,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	attachmentId,
	attachmentRecord,
	contentTypeOf,
	DRAFT_STATUS,
	isStillChanging,
} from "./records.ts";
import { validateRecord } from "./schemas.ts";
import type { Page, Pages, Thread } from "./threads.ts";
import { type Original, type Phone, PhoneFailure } from "./types.ts";
import {
	type Budget,
	type Conversation,
	covers,
	FAILURES_IN_A_ROW,
	FileStoreRefusal,
	type Position,
	positionOf,
	REREAD_MS,
	walkConversations,
} from "./walk.ts";

/** Read by an earlier sync, and too old to be read again. */
function wasRead(
	{ newest, oldest, complete }: Position,
	sentMs: number,
): boolean {
	return (
		newest !== null &&
		sentMs < newest - REREAD_MS &&
		(complete || (oldest !== null && sentMs >= oldest))
	);
}

/** So many files are asked for ahead of their fetch. */
const ASKED_AHEAD = 8;

/** A server that did not take so many files in a row may take none now. */
const REFUSALS_IN_A_ROW = 5;

/** So many syncs ask for a file that the phone does not hand over. */
const NOT_READY_TRIES = 3;

/** Bound the largest single file held in page memory. */
const MAX_PAGE_FILE_BYTES = 512 * 1024 * 1024;

/** The limit of a place that does not name one: what version 1.0.1 used. */
const UNNAMED_LIMIT_BYTES = 50 * 1024 * 1024;

/**
 * `tries`: syncs in a row without the file from the phone; absent is one.
 * `isStored`: a record of it is stored that nothing but the file may replace.
 */
type Entry = readonly [
	id: string,
	sentMs: number,
	tries?: number,
	isStored?: boolean,
];

interface FilePosition extends Position {
	/** Files that are not to be asked for again. */
	done: Entry[];
	/** Files that failed. */
	retry: Entry[];
	/** The start date this place was read with, in milliseconds. */
	since: number | null;
	/** While a full read is under way: what the place before it had read. */
	stored: Read | null;
	/**
	 * Files up to this size were asked for, in all that was read. A file that a
	 * lower limit left out takes it below its own size, so it is owed again.
	 */
	limit: number;
	raise: Raise | null;
}

/** A second look for the files above `limit` and not above `to`. */
interface Raise {
	to: number;
	/** The next page of it begins here. */
	before: number;
	/** It ends here: below, nothing was read with `limit`. Null: at the end. */
	readonly floor: number | null;
	/** Files it leaves alone: fetched by it, or asked for by the failed list. */
	readonly seen: string[];
}

const hasRead = ({ newest, done }: Pick<FilePosition, "newest" | "done">) =>
	newest !== null || done.length > 0;

/** The second look that a place owes under this limit. */
function raiseOf(
	place: Pick<
		FilePosition,
		"complete" | "done" | "limit" | "newest" | "oldest" | "retry"
	>,
	maxBytes: number,
): Raise | null {
	if (maxBytes <= place.limit || !hasRead(place)) return null;
	// A walk that was cut short has fetched beyond its saved times.
	const times = place.done.map(([, sentMs]) => sentMs);
	const lowest = [...times, ...(place.oldest === null ? [] : [place.oldest])];
	return {
		to: maxBytes,
		before: Math.max(place.newest ?? 0, ...times) + 1,
		floor: place.complete || lowest.length === 0 ? null : Math.min(...lowest),
		seen: place.retry.map(([id]) => id),
	};
}

/** A lower limit alone is not noted, only a file that it left out. */
function limitOf(
	saved: Record<string, unknown> | undefined,
	maxBytes: number,
): number {
	if (!saved) return maxBytes;
	const place = { ...positionOf(saved), done: entries(saved.done) };
	if (!hasRead(place)) return maxBytes;
	return typeof saved.limit === "number" ? saved.limit : UNNAMED_LIMIT_BYTES;
}

/** A place as far as it says which files were sent. */
type Read = Position & { since: number | null };

const entries = (value: unknown): Entry[] =>
	Array.isArray(value)
		? value.filter(
				(one): one is Entry =>
					Array.isArray(one) &&
					typeof one[0] === "string" &&
					typeof one[1] === "number",
			)
		: [];

const readOf = (value: unknown): Read | null => {
	if (!value) return null;
	const saved = value as Record<string, unknown>;
	return {
		...positionOf(saved),
		since: typeof saved.since === "number" ? saved.since : null,
	};
};

function filePosition(
	saved: Record<string, unknown> | undefined,
	last: Record<string, unknown> | undefined,
	maxBytes: number,
): FilePosition {
	if (saved) {
		const place = {
			...positionOf(saved),
			since: readOf(saved)?.since ?? null,
			done: entries(saved.done),
			retry: entries(saved.retry),
			stored: readOf(saved.stored),
			limit: limitOf(saved, maxBytes),
		};
		const under = saved.raise as Raise | null | undefined;
		const raise = under
			? { ...under, seen: [...under.seen] }
			: raiseOf(place, maxBytes);
		// Lowered part way: it goes on for what the server still takes.
		if (raise && maxBytes > place.limit)
			raise.to = Math.min(raise.to, maxBytes);
		return { ...place, raise };
	}
	// A full read begins. What failed is not forgotten, and what the last place
	// had read is stored.
	return {
		...positionOf(undefined),
		since: null,
		done: [],
		retry: entries(last?.retry),
		stored: readOf(last?.complete === true ? last : (last?.stored ?? last)),
		limit: Math.max(maxBytes, limitOf(last, maxBytes)),
		raise: null,
	};
}

/** Whether a record of the file of this time was sent by that place. */
const wasSent = (place: Read, sentMs: number): boolean =>
	covers(place, sentMs) && (place.since === null || sentMs >= place.since);

/**
 * A done file is remembered while it may be read again: in the last week, and
 * below what was passed, when the time was up part way through a page.
 */
function pruned({ newest, oldest, complete, done }: FilePosition): Entry[] {
	return done.filter(
		([, sentMs]) =>
			newest === null ||
			sentMs >= newest - REREAD_MS ||
			(!complete && oldest !== null && sentMs < oldest),
	);
}

export interface FilesContext {
	readonly ctx: Pick<
		CollectContext,
		| "collectionMode"
		| "emit"
		| "emitRecord"
		| "isRecordSelected"
		| "requested"
		| "state"
	>;
	readonly phone: Pick<Phone, "fetchOriginal" | "prepareOriginals">;
	readonly pages: Pages;
	readonly threads: readonly Thread[];
	readonly budget: Budget;
	readonly now: () => number;
	/** Null when the host gave no way to store files. */
	readonly upload: ReferenceBlobUploadFn | null;
	readonly maxBytes: number;
	readonly isAnythingRead: () => boolean;
	readonly unlisted: number;
	/** True: the conversation is known to hold no file. */
	readonly isEmpty: (thread: Thread) => boolean;
}

export async function collectAttachments(files: FilesContext): Promise<void> {
	const { ctx, pages, upload } = files;
	const stream = "attachments";
	if (upload === null) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "file_store_unavailable",
			message:
				"This server has no place to store files, so your photos, videos and files are not here yet.",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		return;
	}
	const counts = { hydrated: 0, failed: 0, missing: 0, too_large: 0 };
	const maxBytes = Math.min(files.maxBytes, MAX_PAGE_FILE_BYTES);
	const sender = makeSender(files, upload, maxBytes, counts);
	const range = ctx.requested.get(stream)?.time_range;
	const since = range?.since === undefined ? null : Date.parse(range.since);
	await walkConversations<FilePosition>({
		ctx,
		stream,
		names: { one: "file", many: "files" },
		moreWords: "More photos, videos and files come with the next sync.",
		validate: validateRecord,
		budget: files.budget,
		now: files.now,
		threads: files.threads,
		isAnythingRead: files.isAnythingRead,
		unlisted: files.unlisted,
		position: (saved, last) => filePosition(saved, last, maxBytes),
		isEmpty: files.isEmpty,
		read: async (thread, beforeMs) =>
			pages.filePage(thread, beforeMs) ?? (await pages.read(thread, beforeMs)),
		retries: ({ at }) => [...new Set(at.retry.map(([, sentMs]) => sentMs))],
		handle: async (conversation, page, only) => {
			const answer = await sender(conversation, page, only);
			conversation.endPage();
			return answer;
		},
		secondLook: {
			next: ({ at, thread }) => {
				if (at.raise && files.isEmpty(thread)) {
					at.limit = at.raise.to;
					at.raise = null;
				}
				// A lower limit leaves it waiting.
				return at.raise && maxBytes > at.limit ? at.raise.before : null;
			},
			handle: async (conversation, page) => {
				const { at, saved } = conversation;
				const { raise } = at;
				if (!raise) return "done";
				const answer = await sender(conversation, page, null, raise);
				conversation.endPage();
				if (answer === "cut") return answer;
				conversation.lookedAgain = true;
				const isBelowSince =
					since !== null && page.next !== null && page.next < since;
				// So a later sync without the date reads all again.
				if (isBelowSince) conversation.leftOut = true;
				if (
					page.next === null ||
					isBelowSince ||
					(raise.floor !== null && page.next <= raise.floor)
				) {
					at.limit = raise.to;
					// Raised once more while this one was under way.
					at.raise = raiseOf({ ...saved, limit: at.limit }, maxBytes);
				} else raise.before = page.next;
				return answer;
			},
		},
		finish: async ({ at }) => {
			at.done = pruned(at);
			if (at.complete) at.stored = null;
		},
	});
	connectorDiagnostic("google_messages", "files", counts);
}

function makeSender(
	files: FilesContext,
	upload: ReferenceBlobUploadFn,
	maxBytes: number,
	counts: Record<"failed" | "hydrated" | "missing" | "too_large", number>,
) {
	const { ctx, phone, budget } = files;
	const range = ctx.requested.get("attachments")?.time_range;
	const until = range?.until;
	const since = range?.since === undefined ? null : Date.parse(range.since);
	let asked = 0;
	/** Files in a row that the phone did not answer. */
	let silent = 0;
	/** Files in a row that the server did not take. */
	let refused = 0;

	/** Throws only what ends the conversation. */
	async function fetch(
		conversation: Conversation<FilePosition>,
		file: Parameters<typeof attachmentRecord>[0],
		messageRowId: string,
	) {
		let original: Original;
		try {
			original = await phone.fetchOriginal(
				messageRowId,
				file.source.partRowId,
				maxBytes,
			);
			silent = 0;
			if (original.kind === "missing") {
				return attachmentRecord(file, "missing");
			}
			// Not final: a later sync asks again.
			if (original.kind === "not_ready") {
				return attachmentRecord(file, "failed", { error: "not_ready" });
			}
			if (original.kind === "too_large") {
				return attachmentRecord(file, "too_large", {
					sizeBytes: original.sizeBytes,
				});
			}
			const blob = await upload({
				connectorId: "google-messages",
				content: original.pieces,
				mimeType: contentTypeOf(file.source),
				recordKey: file.id,
				stream: "attachments",
			});
			refused = 0;
			return attachmentRecord(file, "hydrated", { blob });
		} catch (error) {
			const cause =
				error instanceof ReferenceBlobUploadFailure ? error.cause : error;
			if (!(cause instanceof PhoneFailure)) {
				if (!(error instanceof ReferenceBlobUploadFailure)) throw error;
				// A file that the phone gave wrong says nothing about the server.
				if (error.kind !== "source_content_failed") refused += 1;
				return attachmentRecord(file, "failed", {
					error: `upload_${error.kind}`,
				});
			}
			if (
				cause.reason === "sign_in_required" ||
				cause.reason === "rate_limited"
			)
				throw cause;
			silent = cause.reason === "phone_not_answering" ? silent + 1 : 0;
			if (silent >= FAILURES_IN_A_ROW) {
				conversation.stopped = true;
				throw cause;
			}
			return attachmentRecord(file, "failed", { error: cause.reason });
		}
	}

	interface Wanted {
		readonly file: Parameters<typeof attachmentRecord>[0];
		readonly messageRowId: string;
	}

	/** The files of a page to fetch. One that is left out is stored as such. */
	async function wantedOf(
		conversation: Conversation<FilePosition>,
		page: Page,
		only: number | null,
	): Promise<Wanted[]> {
		const { at, thread } = conversation;
		const done = new Set(at.done.map(([id]) => id));
		const wanted: Wanted[] = [];
		for (const { id: messageId, source } of page.messages) {
			if (only !== null && source.sentMs !== only) continue;
			if (source.status === DRAFT_STATUS) continue;
			if (isStillChanging(source, files.now())) {
				conversation.holdBefore(source.sentMs);
				continue;
			}
			for (const [index, part] of source.files.entries()) {
				const id = attachmentId(messageId, index);
				// What failed is read by its own time, after all else, and only that.
				const isRetry = at.retry.some(([known]) => known === id);
				if (done.has(id) || isRetry !== (only !== null)) continue;
				// A page reaches below what is read again: those files were seen.
				if (!isRetry && wasRead(conversation.saved, source.sentMs)) continue;
				const file = {
					id,
					messageId,
					conversationId: thread.id,
					sentMs: source.sentMs,
					source: part,
				};
				const example = attachmentRecord(file, "missing");
				// A host may give no isRecordSelected, and nothing at or past the
				// end date is to be fetched: so until is asked first.
				if (
					(until !== undefined &&
						isOutsideTimeRange({ until }, example.sent_at, "date-time")) ||
					ctx.isRecordSelected?.("attachments", example) === false
				)
					await conversation.take(example);
				else wanted.push({ file, messageRowId: source.rowId });
			}
		}
		return wanted;
	}

	/** Of a page looked at again: only the files that the old limit left out. */
	function leftOutBySize(
		conversation: Conversation<FilePosition>,
		page: Page,
		raise: Raise,
	): Wanted[] {
		const { at, thread } = conversation;
		const seen = new Set(raise.seen);
		return page.messages.flatMap(({ id: messageId, source }) => {
			const { sentMs, status } = source;
			if (
				sentMs < (raise.floor ?? 0) ||
				status === DRAFT_STATUS ||
				isStillChanging(source, files.now())
			)
				return [];
			return source.files.flatMap((part, index) => {
				const id = attachmentId(messageId, index);
				const size = part.sizeBytes;
				if (seen.has(id) || size === null) return [];
				if (size <= at.limit || size > raise.to) return [];
				const file = {
					id,
					messageId,
					conversationId: thread.id,
					sentMs,
					source: part,
				};
				const example = attachmentRecord(file, "missing");
				if (
					(range && isOutsideTimeRange(range, example.sent_at, "date-time")) ||
					ctx.isRecordSelected?.("attachments", example) === false
				) {
					conversation.leftOut = true;
					return [];
				}
				return [{ file, messageRowId: source.rowId }];
			});
		});
	}

	/** What failed and is no longer on the phone is not asked for again. */
	function dropGone(at: FilePosition, page: Page, sentMs: number): void {
		const there = new Set(
			page.messages.flatMap(({ id, source }) =>
				source.files.map((_, index) => attachmentId(id, index)),
			),
		);
		at.retry = at.retry.filter(([id, ms]) => ms !== sentMs || there.has(id));
	}

	return async (
		conversation: Conversation<FilePosition>,
		page: Page,
		only: number | null,
		raise: Raise | null = null,
	): Promise<"cut" | "done"> => {
		const { at } = conversation;
		// Kept from the first read on: a later start date removes nothing.
		if (conversation.saved.newest === null) at.since = since;
		const wanted = raise
			? leftOutBySize(conversation, page, raise)
			: await wantedOf(conversation, page, only);
		if (only !== null && page.unreadable === 0) dropGone(at, page, only);
		for (const [index, { file, messageRowId }] of wanted.entries()) {
			if (asked > 0 && budget.shouldStop()) return "cut";
			if (index % ASKED_AHEAD === 0)
				await phone.prepareOriginals(
					wanted.slice(index, index + ASKED_AHEAD).map((one) => ({
						messageRowId: one.messageRowId,
						partRowId: one.file.source.partRowId,
					})),
				);
			asked += 1;
			let record = await fetch(conversation, file, messageRowId);
			const { id, sentMs } = file;
			// One that fails again goes to the end, so others are tried first.
			const before = at.retry.findIndex(([known]) => known === id);
			const [earlier] = before === -1 ? [] : at.retry.splice(before, 1);
			// Count no-size unreadable files like not ready; sized files may recover.
			const retryError = record.hydration_error;
			const tries =
				retryError === "not_ready" ||
				(retryError === "source_unreadable" && file.source.sizeBytes === null)
					? (earlier ? (earlier[2] ?? 1) : 0) + 1
					: 0;
			if (tries >= NOT_READY_TRIES)
				record = attachmentRecord(file, "missing", {
					error: String(retryError),
				});
			const status = record.hydration_status as keyof typeof counts;
			counts[status] += 1;
			// Stored by an earlier place, or by this one before a second look: only
			// the file itself may replace that.
			const isStored = earlier
				? earlier[3] === true
				: (raise !== null && (at.since === null || sentMs >= at.since)) ||
					(at.stored !== null && wasSent(at.stored, sentMs));
			const size = file.source.sizeBytes;
			if (
				size !== null &&
				size > maxBytes &&
				size <= Math.max(at.limit, at.raise?.to ?? 0)
			) {
				// A second look under way began below this file: it starts again.
				at.limit = Math.min(at.limit, size - 1);
				at.raise = null;
			}
			if (raise) {
				raise.seen.push(id);
				conversation.lookedAgain = true;
				// What fails now is asked again by the list of what failed.
				at.done = at.done.filter(([known]) => known !== id);
			}
			if (isStored && status !== "hydrated") conversation.known(id);
			else await conversation.take(record);
			if (status !== "failed") at.done.push([id, sentMs]);
			else
				at.retry.push(
					isStored ? [id, sentMs, tries, true] : [id, sentMs, tries],
				);
			if (refused >= REFUSALS_IN_A_ROW) {
				conversation.stopped = true;
				throw new FileStoreRefusal();
			}
		}
		return "done";
	};
}
