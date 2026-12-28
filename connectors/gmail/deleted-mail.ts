// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { resourceSet } from "@pdpp/connector-protocol";
import type { FetchMessageObject, ImapFlow, ListResponse } from "imapflow";
import {
	bigintToNumber,
	decodeBodystructureForAttachments,
} from "./parsers.ts";
import { LEDGER_STREAMS, type LedgerStream } from "./progress-ledger.ts";
import { GMAIL_MESSAGE_ID_RE } from "./schemas.ts";
import type { StreamRequest } from "./types.ts";

/**
 * Mail that a person deletes, or that is marked as spam, leaves All Mail and
 * gets a new, higher UID in Trash or Spam. Its appearance there is the only
 * evidence of a deletion this connector uses. A message that is merely absent
 * from All Mail is never removed: an unfinished or refused list looks the same.
 * So mail that left Trash before a sync read it stays as it was.
 */
const FOLDERS = [
	{ key: "trash", use: "\\Trash", name: "Trash" },
	{ key: "spam", use: "\\Junk", name: "Spam" },
] as const;
type FolderKey = (typeof FOLDERS)[number]["key"];

/** Most messages one run reads from each folder. The next run goes on. */
const PAGE_MESSAGES = 5000;
const FETCH_BATCH = 500;
const THREAD_BATCH = 50;

/** The next UID to read for each stream; a stream not asked for keeps its own. */
interface FolderPosition {
	uidvalidity: number;
	next: Partial<Record<LedgerStream, number>>;
	/**
	 * Set for a stream that asked for named records only: which ones. Its place
	 * passed mail that it did not remove, so it holds for the same names only.
	 */
	names?: Partial<Record<LedgerStream, string>>;
}
export type DeletedMailPositions = Partial<Record<FolderKey, FolderPosition>>;

type EmitDelete = (
	stream: string,
	data: Record<string, unknown>,
) => Promise<boolean | void>;
type Usable = Partial<Pick<ImapFlow, "usable">>;
type ThreadMember = Pick<
	FetchMessageObject,
	"uid" | "threadId" | "internalDate"
>;

const isUid = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 1;

export function readDeletedMailPositions(
	state: Record<string, unknown>,
): DeletedMailPositions {
	const raw = (state.messages as { deleted_mail?: unknown } | undefined)
		?.deleted_mail as
		| Partial<Record<FolderKey, Partial<FolderPosition> | null>>
		| null
		| undefined;
	const out: DeletedMailPositions = {};
	for (const { key } of FOLDERS) {
		const saved = raw?.[key];
		if (!saved || !isUid(saved.uidvalidity)) continue;
		const next: FolderPosition["next"] = {};
		for (const stream of LEDGER_STREAMS) {
			const uid = saved.next?.[stream];
			if (isUid(uid)) next[stream] = uid;
		}
		const names: NonNullable<FolderPosition["names"]> = {};
		for (const stream of LEDGER_STREAMS) {
			const of = saved.names?.[stream];
			if (typeof of === "string") names[stream] = of;
		}
		out[key] = {
			uidvalidity: saved.uidvalidity,
			next,
			...(Object.keys(names).length > 0 ? { names } : {}),
		};
	}
	return out;
}

/** The named records each requested stream is limited to, as a short mark. */
function namesByStream(
	requested: ReadonlyMap<string, StreamRequest>,
): NonNullable<FolderPosition["names"]> {
	const out: NonNullable<FolderPosition["names"]> = {};
	for (const stream of LEDGER_STREAMS) {
		const request = requested.get(stream);
		const names = request ? resourceSet(request) : null;
		if (names === null) continue;
		out[stream] = createHash("sha256")
			.update(JSON.stringify([...names].sort()))
			.digest("hex")
			.slice(0, 16);
	}
	return out;
}

/**
 * Trash and Spam as Gmail itself marks them. imapflow also guesses by name when
 * the server marks none, and a label named "Trash" holds mail that is not deleted.
 */
export function deletedMailFolders(mailboxes: readonly ListResponse[]) {
	return FOLDERS.flatMap((folder) => {
		const found = mailboxes.find(
			(m) => m.specialUse === folder.use && m.specialUseSource === "extension",
		);
		return found ? [{ ...folder, path: found.path }] : [];
	});
}

/** What one run learned from Trash and Spam. */
export class DeletedMail {
	/** Messages whose stored attachments this run removed. */
	readonly withoutAttachments = new Set<string>();
	/** Conversations that lost a message; All Mail says what is left of them. */
	readonly threads = new Set<string>();
	private readonly before: DeletedMailPositions;
	private readonly after: DeletedMailPositions;

	private readonly names: NonNullable<FolderPosition["names"]>;
	private readonly requested: ReadonlyMap<string, StreamRequest>;

	constructor(
		positions: DeletedMailPositions,
		requested: ReadonlyMap<string, StreamRequest>,
	) {
		this.requested = requested;
		this.names = namesByStream(requested);
		this.before = structuredClone(positions);
		for (const { key } of FOLDERS) {
			const prior = this.before[key];
			for (const stream of LEDGER_STREAMS) {
				const of = prior?.names?.[stream];
				if (prior && of && requested.has(stream) && of !== this.names[stream])
					delete prior.next[stream];
			}
		}
		this.after = structuredClone(this.before);
	}

	/** The `next` UIDs of one folder, or none when its numbering changed. */
	priorNext(key: FolderKey, uidvalidity: number): FolderPosition["next"] {
		const prior = this.before[key];
		return prior?.uidvalidity === uidvalidity ? prior.next : {};
	}

	advance(
		key: FolderKey,
		uidvalidity: number,
		streams: readonly LedgerStream[],
		uid: number,
	): void {
		const next = { ...this.priorNext(key, uidvalidity) };
		for (const stream of streams)
			next[stream] = Math.max(next[stream] ?? 1, uid);
		const names = { ...this.names };
		for (const stream of LEDGER_STREAMS) {
			const of = this.before[key]?.names?.[stream];
			if (of && next[stream] !== undefined && !this.requested.has(stream))
				names[stream] = of;
		}
		this.after[key] = {
			uidvalidity,
			next,
			...(Object.keys(names).length > 0 ? { names } : {}),
		};
	}

	/** `threadsDone` is false when a conversation still has to be looked at. */
	positions(threadsDone: boolean): DeletedMailPositions {
		const out = structuredClone(this.after);
		if (threadsDone) return out;
		for (const { key } of FOLDERS) {
			const folder = out[key];
			if (!folder) continue;
			const prior = this.priorNext(key, folder.uidvalidity).threads;
			if (prior === undefined) delete folder.next.threads;
			else folder.next.threads = prior;
		}
		return out;
	}
}

async function fetchRows(
	client: Pick<ImapFlow, "fetch">,
	uids: readonly number[],
	complete: (row: FetchMessageObject) => boolean,
): Promise<FetchMessageObject[]> {
	const rows = new Map<number, FetchMessageObject>();
	const read = async (wanted: readonly number[]) => {
		const query = {
			uid: true,
			emailId: true,
			threadId: true,
			bodyStructure: true,
		};
		for await (const row of client.fetch(wanted.join(","), query, {
			uid: true,
		})) {
			rows.set(row.uid, row);
		}
	};
	await read(uids);
	// The server can leave an item out of one answer; ask for those rows once more.
	const again = uids.filter((uid) => {
		const row = rows.get(uid);
		return !row || !complete(row);
	});
	if (again.length > 0) await read(again);
	return [...rows.values()];
}

/**
 * Read the mail that arrived in Trash and Spam since the last run and remove its
 * messages, bodies and attachments. A folder that is hidden or refuses to be read
 * removes nothing and keeps its position.
 */
export async function readDeletedMail(
	client: Pick<ImapFlow, "fetch" | "getMailboxLock" | "mailbox" | "search"> &
		Usable,
	mailboxes: readonly ListResponse[],
	deps: {
		emitDelete: EmitDelete;
		progress: (message: string) => Promise<void>;
		requested: ReadonlyMap<string, StreamRequest>;
		state: Record<string, unknown>;
	},
): Promise<DeletedMail> {
	const found = new DeletedMail(
		readDeletedMailPositions(deps.state),
		deps.requested,
	);
	const streams = LEDGER_STREAMS.filter((stream) => deps.requested.has(stream));
	if (streams.length === 0) return found;
	const attachments = deps.requested.has("attachments");
	const complete = (row: FetchMessageObject): boolean =>
		GMAIL_MESSAGE_ID_RE.test(String(row.emailId ?? "")) &&
		(!deps.requested.has("threads") || Boolean(row.threadId)) &&
		(!attachments || Boolean(row.bodyStructure));

	for (const { key, name, path } of deletedMailFolders(mailboxes)) {
		// Only reads are caught. A write that throws ends the run before its state.
		const read = async <T>(from: () => Promise<T>): Promise<T | null> => {
			try {
				return await from();
			} catch (error) {
				if (client.usable === false) throw error;
				await deps.progress(
					`Gmail did not let this sync read all of ${name}. The next sync tries again.`,
				);
				return null;
			}
		};
		const lock = await read(() =>
			client.getMailboxLock(path, { readOnly: true }),
		);
		if (!lock) continue;
		try {
			const opened = await read(async () => {
				const box = client.mailbox;
				const uidvalidity = box ? bigintToNumber(box.uidValidity) : null;
				if (
					!box ||
					box.path !== path ||
					uidvalidity === null ||
					!isUid(box.uidNext)
				) {
					throw new Error("gmail_deleted_mail_folder_not_open");
				}
				const next = found.priorNext(key, uidvalidity);
				const from = Math.min(...streams.map((stream) => next[stream] ?? 1));
				const end = box.uidNext;
				if (from >= end) return { end, next, uids: [], uidvalidity };
				const uids = await client.search(
					{ uid: `${from}:${end - 1}` },
					{ uid: true },
				);
				if (!Array.isArray(uids))
					throw new Error("gmail_deleted_mail_search_failed");
				return {
					end,
					next,
					uids: uids
						.filter((uid) => uid >= from && uid < end)
						.sort((a, b) => a - b),
					uidvalidity,
				};
			});
			if (!opened) continue;
			const { end, next, uids, uidvalidity } = opened;
			if (uids.length === 0) {
				found.advance(key, uidvalidity, streams, end);
				continue;
			}
			await deps.progress(`Removing mail that is now in ${name}`);
			const page = uids.slice(0, PAGE_MESSAGES);
			let unread = 0;
			for (let i = 0; i < page.length; i += FETCH_BATCH) {
				const batch = page.slice(i, i + FETCH_BATCH);
				const rows = await read(() => fetchRows(client, batch, complete));
				if (!rows) break;
				for (const row of rows) {
					if (!complete(row)) unread += 1;
					const id = String(row.emailId ?? "");
					const isNew = (stream: LedgerStream) =>
						deps.requested.has(stream) && row.uid >= (next[stream] ?? 1);
					if (isNew("threads") && row.threadId)
						found.threads.add(String(row.threadId));
					if (!GMAIL_MESSAGE_ID_RE.test(id)) continue;
					if (isNew("attachments") && row.bodyStructure) {
						// Both numberings: a row stored under an old part number can still be there.
						const keys = new Set(
							[false, true].flatMap((old) =>
								decodeBodystructureForAttachments(
									row.bodyStructure,
									id,
									"",
									old,
								).map((part) => part.id),
							),
						);
						for (const part of keys)
							await deps.emitDelete("attachments", { id: part });
						found.withoutAttachments.add(id);
					}
					if (isNew("message_bodies"))
						await deps.emitDelete("message_bodies", { id });
					if (isNew("messages")) await deps.emitDelete("messages", { id });
				}
				const last = i + FETCH_BATCH >= uids.length;
				found.advance(
					key,
					uidvalidity,
					streams,
					last ? end : batch.at(-1)! + 1,
				);
			}
			if (unread > 0) {
				await deps.progress(
					`Gmail gave no complete answer for ${unread} ${unread === 1 ? "message" : "messages"} in ${name}. Some of that mail may stay in your data.`,
				);
			}
		} finally {
			lock.release();
		}
	}
	return found;
}

/**
 * Ask All Mail, which must be open, what is left of `threads`. `gone` has the
 * conversations that All Mail says are empty, `remaining` one message of each
 * other one. An unanswered question puts a conversation in neither and clears `done`.
 */
export async function remainingThreads(
	client: Pick<ImapFlow, "fetch" | "search"> & Usable,
	threads: readonly string[],
	inRange: (member: ThreadMember) => boolean,
): Promise<{ done: boolean; gone: string[]; remaining: ThreadMember[] }> {
	const out = {
		done: true,
		gone: [] as string[],
		remaining: [] as ThreadMember[],
	};
	const search = async (ids: readonly string[]): Promise<number[]> => {
		const uids = await client.search(
			ids.length === 1
				? { threadId: ids[0]! }
				: { or: ids.map((threadId) => ({ threadId })) },
			{ uid: true },
		);
		// imapflow answers `false` when the server refuses a search.
		if (!Array.isArray(uids)) throw new Error("gmail_thread_search_failed");
		return uids;
	};
	for (let i = 0; i < threads.length; i += THREAD_BATCH) {
		const batch = threads.slice(i, i + THREAD_BATCH);
		try {
			const uids = await search(batch);
			const members = new Map<string, ThreadMember[]>();
			for (let j = 0; j < uids.length; j += FETCH_BATCH) {
				const range = uids.slice(j, j + FETCH_BATCH).join(",");
				for await (const row of client.fetch(
					range,
					{ uid: true, threadId: true, internalDate: true },
					{ uid: true },
				)) {
					if (!row.threadId) continue;
					const id = String(row.threadId);
					members.set(id, [...(members.get(id) ?? []), row]);
				}
			}
			const gone: string[] = [];
			const remaining: ThreadMember[] = [];
			// An answer can leave out a message or the name of its conversation. So
			// ask again for the conversations that are missing from it, together, and
			// each one alone if there is still mail in any of them.
			const missing = batch.filter((id) => !members.has(id));
			const left = missing.length > 0 ? await search(missing) : [];
			for (const id of batch) {
				const known = members.get(id);
				if (known) {
					// A conversation whose other mail is all outside the range keeps its row.
					const member = known.find(inRange);
					if (member) remaining.push(member);
					continue;
				}
				const own =
					left.length === 0 || missing.length === 1 ? left : await search([id]);
				if (own.length === 0) gone.push(id);
				else remaining.push({ uid: own[0]!, threadId: id });
			}
			out.gone.push(...gone);
			out.remaining.push(...remaining);
		} catch (error) {
			if (client.usable === false) throw error;
			out.done = false;
		}
	}
	return out;
}
