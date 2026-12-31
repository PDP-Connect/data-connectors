// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The conversations as this connector reads them, and their pages: one thread
 * per stored conversation, one page even when the phone holds it twice, and one
 * record id per message.
 */

import { contentTypeOf, messageId, senderKey, senderOf } from "./records.ts";
import type {
	Phone,
	SourceConversation,
	SourceMessage,
	SourceParticipant,
} from "./types.ts";

export interface Thread {
	readonly id: string;
	/** The newest of the phone's conversations with this id. */
	readonly conversation: SourceConversation;
	readonly rowIds: readonly string[];
	/** By the phone's row number. */
	readonly participants: ReadonlyMap<string, SourceParticipant>;
	/** Changes when a message is added. */
	readonly fingerprint: string;
}

export const newestFirst = (
	conversations: readonly SourceConversation[],
): SourceConversation[] =>
	[...conversations].sort(
		(a, b) => (b.lastMessageMs ?? 0) - (a.lastMessageMs ?? 0),
	);

/** Newest first. Two conversations of the phone with one id are one. */
export function threadsOf(
	conversations: readonly SourceConversation[],
	/** Conversation id by row number, for all that are listed. */
	ids: Readonly<Record<string, string>>,
): Thread[] {
	const byId = new Map<string, SourceConversation[]>();
	for (const conversation of newestFirst(conversations)) {
		const id = ids[conversation.rowId];
		if (id === undefined) continue;
		byId.set(id, [...(byId.get(id) ?? []), conversation]);
	}
	return [...byId].flatMap(([id, same]) => {
		const [conversation] = same;
		if (!conversation) return [];
		return [
			{
				id,
				conversation,
				rowIds: same.map((one) => one.rowId),
				// The last entry of a row wins, so the newest comes last.
				participants: new Map(
					[...same]
						.reverse()
						.flatMap((one) =>
							one.participants.map((person) => [person.rowId, person] as const),
						),
				),
				fingerprint: same
					.map((one) => `${one.lastMessageMs}:${one.latestMessageRowId}`)
					.sort()
					.join(","),
			},
		];
	});
}

export interface Read {
	readonly id: string;
	readonly source: SourceMessage;
}

export interface Page {
	/** See `MessagePage.beforeMs`. */
	readonly next: number | null;
	/** The time of the newest message, with a file or not. */
	readonly newestMs: number | null;
	readonly messages: readonly Read[];
	readonly unreadable: number;
}

/** A page with only the messages that have a file. */
export type FilePage = Page;

export class Pages {
	/** Kept of each page read, so that the files need no second read. */
	private readonly filePages = new Map<string, FilePage>();
	private readonly phone: Pick<Phone, "listMessages">;
	/** Messages that share an id with another one. */
	readonly collisions = new Set<string>();

	constructor(phone: Pick<Phone, "listMessages">) {
		this.phone = phone;
	}

	/** Of a page that was read in this sync. */
	filePage(thread: Thread, beforeMs: number | null): FilePage | undefined {
		return this.filePages.get(`${thread.id}:${beforeMs}`);
	}

	async read(thread: Thread, beforeMs: number | null): Promise<Page> {
		const answers: Awaited<ReturnType<Phone["listMessages"]>>[] = [];
		for (const rowId of thread.rowIds)
			answers.push(await this.phone.listMessages(rowId, beforeMs));
		// With two of the phone's conversations, keep only what both have reached:
		// the rest comes with the next page.
		const ends = answers.flatMap((one) => one.beforeMs ?? []);
		const next = ends.length > 0 ? Math.max(...ends) : null;
		const messages = answers
			.flatMap((one) => one.messages)
			.filter((one) => next === null || one.sentMs >= next)
			.sort((a, b) => b.sentMs - a.sentMs);
		const page = {
			next,
			newestMs: messages[0]?.sentMs ?? null,
			messages: this.identify(thread, messages),
			unreadable: answers.reduce((sum, one) => sum + one.unreadable, 0),
		};
		this.filePages.set(`${thread.id}:${beforeMs}`, {
			...page,
			messages: page.messages.filter((one) => one.source.files.length > 0),
		});
		return page;
	}

	/**
	 * A page holds all messages of each millisecond it has, so those that share
	 * an id are numbered by what they say: the same on every read and phone.
	 */
	private identify(thread: Thread, messages: readonly SourceMessage[]): Read[] {
		const based = messages.map((source) => ({
			source,
			id: messageId(
				source.sentMs,
				thread.id,
				senderKey(
					source,
					senderOf(source, thread.participants),
					thread.conversation.otherAddress,
				),
			),
		}));
		const seen = new Map<string, number>();
		for (const read of [...based].sort((a, b) =>
			byContent(a.source, b.source),
		)) {
			const nth = (seen.get(read.id) ?? 0) + 1;
			seen.set(read.id, nth);
			if (nth === 1) continue;
			read.id = `${read.id}_${nth}`;
			this.collisions.add(read.id);
		}
		return based;
	}
}

const plain = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const fileNames = (one: SourceMessage) =>
	one.files.map((file) => file.filename ?? "").join("\n");

const fileTypes = (one: SourceMessage) =>
	one.files.map(contentTypeOf).join("\n");

/** Only by what cannot change later: text, subject, the files' names and types. */
const byContent = (a: SourceMessage, b: SourceMessage) =>
	plain(a.text ?? "", b.text ?? "") ||
	plain(a.subject ?? "", b.subject ?? "") ||
	plain(fileNames(a), fileNames(b)) ||
	plain(fileTypes(a), fileTypes(b));
