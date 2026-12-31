// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A made-up phone in memory, for tests of what is above `Phone`. It numbers its
 * rows itself and, like a real one, numbers them all anew after `renumber()`.
 */

import type { ReferenceBlobUploadFn } from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import {
	type Folder,
	type MessagePage,
	type Original,
	type Phone,
	PhoneFailure,
	type PhoneFailureReason,
	type SourceConversation,
	type SourceMessage,
	type SourceParticipant,
} from "./types.ts";

export const ME = "+15555550100";

export interface MemoryMessage {
	/** Stays the same when the phone numbers its rows anew. */
	key: string;
	ms: number;
	text: string | null;
	/** The sender's address; `ME` for the person. */
	from: string;
	status?: number;
	replyTo?: string;
	reaction?: string;
	/** `null`: the phone no longer has the file. */
	files?: (string | null)[];
	/** Explicit source-reported sizes, including unknown (null). */
	fileSizes?: (number | null)[];
}

export interface MemoryChat {
	/** The other side of a one-to-one, or the group's id. */
	address?: string;
	/** More people in the list of a one-to-one. */
	also?: string[];
	group?: { id: string; members: string[] };
	folder?: Folder;
	transport?: "rcs" | "sms";
	messages: MemoryMessage[];
}

export interface Request {
	readonly kind: "conversations" | "messages" | "original" | "prepare";
	readonly chat?: number;
	readonly beforeMs?: number | null;
	readonly message?: string;
}

export class MemoryPhone implements Phone {
	chats: MemoryChat[];
	pageSize = 3;
	requests: Request[] = [];
	unreadable = 0;
	/** The time of an entry that cannot be read, on the page that reaches it. */
	brokenAt: number | null = null;
	/** Conversations of the inbox that cannot be read out of the list. */
	unlisted = 0;
	/** Messages whose files the phone does not hand over. */
	readonly notReady = new Set<string>();
	private epoch = 0;
	private readonly faults: {
		reason: PhoneFailureReason;
		times: number;
		when: (request: Request) => boolean;
	}[] = [];

	constructor(chats: MemoryChat[]) {
		this.chats = chats;
	}

	renumber(): void {
		this.epoch += 1;
	}

	fail(
		reason: PhoneFailureReason,
		times: number,
		when: (request: Request) => boolean = () => true,
	): void {
		this.faults.push({ reason, times, when });
	}

	heal(): void {
		this.faults.length = 0;
	}

	private ask(request: Request): void {
		this.requests.push(request);
		const fault = this.faults.find((one) => one.times > 0 && one.when(request));
		if (!fault) return;
		fault.times -= 1;
		throw new PhoneFailure(fault.reason, "made-up failure");
	}

	/** A phone with new row numbers is another phone. */
	get phoneId(): string {
		return `phone-${this.epoch}`;
	}

	private row(kind: string, key: string | number): string {
		return `${this.epoch}-${kind}-${key}`;
	}

	private person(address: string): SourceParticipant {
		return {
			address,
			formatted: null,
			isMe: address === ME,
			name: address === ME ? "Sample Person" : `Contact ${address.slice(-3)}`,
			rowId: this.row("p", address),
		};
	}

	private conversation(chat: MemoryChat, index: number): SourceConversation {
		const members = chat.group?.members ?? [
			chat.address ?? ME,
			...(chat.also ?? []),
		];
		const latest = [...chat.messages].sort((a, b) => b.ms - a.ms)[0];
		return {
			folder: chat.folder ?? "inbox",
			groupId: chat.group?.id || null,
			isGroup: chat.group !== undefined,
			lastMessageMs: latest?.ms ?? null,
			latestMessageRowId: latest ? this.row("m", latest.key) : null,
			name: chat.group ? "Sample group" : null,
			otherAddress: chat.group ? null : (chat.address ?? null),
			participants: [...new Set([ME, ...members])].map((one) =>
				this.person(one),
			),
			pinned: false,
			rowId: this.row("c", index),
			transport: chat.transport ?? "sms",
			unread: false,
		};
	}

	private message(message: MemoryMessage): SourceMessage {
		return {
			files: (message.files ?? []).map((bytes, index) => ({
				contentType: "image/jpeg",
				filename: `${message.key}-${index}.jpg`,
				height: 10,
				partRowId: this.row("part", `${message.key}:${index}`),
				sizeBytes:
					message.fileSizes?.length && index < message.fileSizes.length
						? (message.fileSizes[index] ?? null)
						: (bytes?.length ?? 4),
				width: 10,
			})),
			link: null,
			reactions: message.reaction
				? [
						{
							emoji: message.reaction,
							participantRowIds: [this.row("p", ME)],
						},
					]
				: [],
			replyToRowId: message.replyTo ? this.row("m", message.replyTo) : null,
			rowId: this.row("m", message.key),
			sender: this.person(message.from),
			senderRowId: this.row("p", message.from),
			sentMs: message.ms,
			status: message.status ?? (message.from === ME ? 2 : 100),
			statusText: null,
			subject: null,
			text: message.text,
			transport: 1,
		};
	}

	async listConversations(folder: Folder) {
		this.ask({ kind: "conversations" });
		return {
			conversations: this.chats
				.map((chat, index) => this.conversation(chat, index))
				.filter((one) => one.folder === folder),
			unreadable: folder === "inbox" ? this.unlisted : 0,
		};
	}

	async listMessages(
		conversationRowId: string,
		beforeMs: number | null,
	): Promise<MessagePage> {
		const [epoch, , index] = conversationRowId.split("-");
		if (Number(epoch) !== this.epoch) throw new Error("an old row number");
		const chat = this.chats[Number(index)];
		if (!chat) throw new Error("no such conversation");
		this.ask({ kind: "messages", chat: Number(index), beforeMs });
		// Another phone gives messages of one millisecond in another order.
		const held =
			this.epoch % 2 ? [...chat.messages].reverse() : [...chat.messages];
		const older = held
			.filter((one) => beforeMs === null || one.ms < beforeMs)
			.sort((a, b) => b.ms - a.ms);
		let page = older.slice(0, this.pageSize);
		let next: number | null = null;
		// Messages of one millisecond are never split over two pages.
		const edge = page.at(-1)?.ms;
		if (older.length > page.length && edge !== undefined) {
			if (page.every((one) => one.ms === edge)) next = edge;
			else {
				page = page.filter((one) => one.ms > edge);
				next = edge + 1;
			}
		}
		return {
			beforeMs: next,
			messages: page.map((one) => this.message(one)),
			unreadable:
				this.unreadable +
				Number(
					this.brokenAt !== null &&
						(beforeMs === null || this.brokenAt < beforeMs) &&
						(next === null || this.brokenAt >= next),
				),
		};
	}

	async prepareOriginals(
		files: readonly { messageRowId: string; partRowId: string | null }[],
	): Promise<void> {
		for (const { messageRowId } of files)
			this.requests.push({
				kind: "prepare",
				message: messageRowId.split("-").slice(2).join("-"),
			});
	}

	async fetchOriginal(
		messageRowId: string,
		partRowId: string | null,
		maxBytes: number,
	): Promise<Original> {
		const key = messageRowId.split("-").slice(2).join("-");
		const part = Number(partRowId?.split(":").at(-1) ?? 0);
		this.ask({ kind: "original", message: key });
		const bytes = this.chats
			.flatMap((chat) => chat.messages)
			.find((one) => one.key === key)?.files?.[part];
		if (this.notReady.has(key)) return { kind: "not_ready" };
		if (bytes === null || bytes === undefined) return { kind: "missing" };
		if (bytes.length > maxBytes)
			return { kind: "too_large", sizeBytes: bytes.length };
		const data = new TextEncoder().encode(bytes);
		return {
			kind: "found",
			sizeBytes: data.byteLength,
			pieces: (async function* () {
				yield data;
			})(),
		};
	}

	async close(): Promise<void> {}
}

/** A file store in memory. */
export function memoryStore() {
	const files = new Map<string, string>();
	const upload: ReferenceBlobUploadFn = async ({
		content,
		mimeType,
		recordKey,
	}) => {
		let text = "";
		for await (const piece of content as AsyncIterable<Uint8Array>)
			text += new TextDecoder().decode(piece);
		files.set(recordKey, text);
		return {
			blob_id: `blob-${recordKey}`,
			mime_type: mimeType,
			sha256: "a".repeat(64),
			size_bytes: text.length,
		};
	};
	return { files, upload };
}
