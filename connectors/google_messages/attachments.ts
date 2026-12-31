// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The photos, videos and files of the messages: a walk of its own over the same
 * pages, with its own place. For each file the phone is asked to upload the
 * original, which is downloaded, decrypted and stored as it streams.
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
	FAILURES_IN_A_ROW,
	type Position,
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

/** So many failed files of one conversation are tried again. */
const RETRIES_KEPT = 200;

type Entry = readonly [id: string, sentMs: number];

interface FilePosition extends Position {
	/** Files that are not to be asked for again. */
	done: Entry[];
	/** Files that failed. */
	retry: Entry[];
}

const entries = (value: unknown): Entry[] =>
	Array.isArray(value)
		? value.filter(
				(one): one is Entry =>
					Array.isArray(one) &&
					typeof one[0] === "string" &&
					typeof one[1] === "number",
			)
		: [];

function filePosition(
	saved: Record<string, unknown> | undefined,
): FilePosition {
	const { fingerprint, newest, oldest, complete, done, retry } = saved ?? {};
	return {
		fingerprint: typeof fingerprint === "string" ? fingerprint : null,
		newest: typeof newest === "number" ? newest : null,
		oldest: typeof oldest === "number" ? oldest : null,
		complete: complete === true,
		done: entries(done),
		retry: entries(retry),
	};
}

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
				"This server gave the sync no way to store files, so photos, videos and files are not here yet.",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		return;
	}
	const counts = { hydrated: 0, failed: 0, missing: 0, too_large: 0 };
	const sender = makeSender(files, upload, counts);
	await walkConversations<FilePosition>({
		ctx,
		stream,
		names: { one: "file", many: "files" },
		moreWords: "More photos, videos and files come with the next sync.",
		validate: validateRecord,
		budget: files.budget,
		threads: files.threads,
		isAnythingRead: files.isAnythingRead,
		position: filePosition,
		isEmpty: files.isEmpty,
		read: async (thread, beforeMs) =>
			pages.cached(thread, beforeMs) ?? (await pages.read(thread, beforeMs)),
		retries: ({ at }) => [...new Set(at.retry.map(([, sentMs]) => sentMs))],
		handle: async (conversation, page, only) => {
			const answer = await sender(conversation, page, only);
			conversation.endPage();
			return answer;
		},
		finish: async ({ at }) => {
			at.done = pruned(at);
		},
	});
	connectorDiagnostic("google_messages", "files", counts);
}

function makeSender(
	files: FilesContext,
	upload: ReferenceBlobUploadFn,
	counts: Record<"failed" | "hydrated" | "missing" | "too_large", number>,
) {
	const { ctx, phone, budget, maxBytes } = files;
	const until = ctx.requested.get("attachments")?.time_range?.until;
	let asked = 0;
	/** Files in a row that the phone did not answer. */
	let silent = 0;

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
			if (original.kind === "missing") {
				silent = 0;
				return attachmentRecord(file, "missing");
			}
			// Not final: a later sync asks again.
			if (original.kind === "not_ready") {
				silent = 0;
				return attachmentRecord(file, "failed", { error: "not_ready" });
			}
			if (original.kind === "too_large") {
				silent = 0;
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
			silent = 0;
			return attachmentRecord(file, "hydrated", { blob });
		} catch (error) {
			const cause =
				error instanceof ReferenceBlobUploadFailure ? error.cause : error;
			if (!(cause instanceof PhoneFailure)) {
				if (!(error instanceof ReferenceBlobUploadFailure)) throw error;
				return attachmentRecord(file, "failed", {
					error: `upload_${error.kind}`,
				});
			}
			if (
				cause.reason === "sign_in_required" ||
				cause.reason === "rate_limited"
			)
				throw cause;
			if (cause.reason === "phone_not_answering") silent += 1;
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
				const isRetry = at.retry.some(([known]) => known === id);
				if (done.has(id) || (only !== null && !isRetry)) continue;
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

	return async (
		conversation: Conversation<FilePosition>,
		page: Page,
		only: number | null,
	): Promise<"cut" | "done"> => {
		const { at } = conversation;
		const wanted = await wantedOf(conversation, page, only);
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
			const record = await fetch(conversation, file, messageRowId);
			await conversation.take(record);
			const status = record.hydration_status as keyof typeof counts;
			counts[status] += 1;
			const { id, sentMs } = file;
			at.retry = at.retry.filter(([known]) => known !== id);
			if (status === "failed")
				at.retry = [...at.retry, [id, sentMs] as const].slice(-RETRIES_KEPT);
			else at.done = [...at.done, [id, sentMs] as const];
		}
		return "done";
	};
}
