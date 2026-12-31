// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one place that knows the numbers of the protocol: which protobuf field
 * holds what, which position of a request array, which action code. It turns
 * decoded answers into the plain types of types.ts and builds what is asked.
 */

import { encode, Message, WireError } from "./protobuf.ts";
import type {
	Folder,
	MessagePage,
	SourceConversation,
	SourceFile,
	SourceMessage,
	SourceParticipant,
	SourceReaction,
} from "./types.ts";

export const ACTION = {
	listConversations: 1,
	listMessages: 2,
	sessionStart: 16,
	original: 36,
} as const;

/**
 * What the page needs to speak the protocol. The page does the encryption, so
 * it also builds the envelopes; page functions cannot import, so the numbers
 * are handed to them as data.
 */
export const PAGE_WIRE = {
	/** The public key the web app itself sends. */
	apiKey: "AIzaSyCA4RsOZUFrm9whhtGosPlJLmVPnfSHKz8",
	app: "GDitto",
	sessionAction: ACTION.sessionStart,
	config: [null, null, 2026, 12, 18, null, 4, null, 6],
	rpc: "https://instantmessaging-pa.clients6.google.com/$rpc/google.internal.communications.instantmessaging.v1",
	upload: "https://instantmessaging-pa.googleapis.com/upload",
	/** The envelope of a sent message: a sparse array. */
	send: {
		length: 23,
		id: 0,
		kind: 1,
		kindValue: 19,
		body: 11,
		type: 22,
		typeNormal: 2,
		typeFirstList: 16,
		ttlMicros: 86_400_000_000,
	},
	/** The protobuf inside `send.body`. */
	out: { id: 1, action: 2, payload: 5, session: 6 },
	/** What the listening stream delivers. */
	incoming: { data: 1, id: 0, body: 11, requestId: 1, payload: 8 },
	/** Field 2 of the stored device id. */
	deviceId: { field: 2 },
	signIn: { idType: 3, device: [2, 0, 0] },
	download: {
		media: 1,
		mediaId: 1,
		mediaVersion: 2,
		auth: 2,
		authId: 1,
		authApp: 3,
		authToken: 6,
		authClient: 7,
		client: [
			[3, 2026],
			[4, 12],
			[5, 18],
			[7, 4],
			[9, 6],
		],
	},
} as const;

export type PageWire = typeof PAGE_WIRE;

/**
 * The page sizes. The phone gives at most 100 messages. It takes about 0.11 s
 * for each conversation of a page: 50 stay well under a request's time limit.
 */
const CONVERSATION_PAGE = 50;
const MESSAGE_PAGE = 100;

const FOLDER_CODE: Record<Folder, number> = {
	inbox: 1,
	archive: 2,
	spam_and_blocked: 5,
};

export function listConversationsPayload(
	folder: Folder,
	cursor: Uint8Array | null,
): Uint8Array {
	return encode({
		2: CONVERSATION_PAGE,
		4: FOLDER_CODE[folder],
		5: cursor ?? undefined,
	});
}

/** A cursor of only a time: the phone's row numbers are not needed. */
export function listMessagesPayload(
	conversationRowId: string,
	beforeMs: number | null,
): Uint8Array {
	return encode({
		2: conversationRowId,
		3: MESSAGE_PAGE,
		// Milliseconds here; a message's time is in microseconds. A wrong unit
		// is answered with the newest page, without a word.
		5: beforeMs === null ? undefined : { 2: beforeMs },
	});
}

export function originalPayload(
	messageRowId: string,
	partRowId: string | null,
): Uint8Array {
	return encode({ 1: messageRowId, 2: partRowId ?? undefined });
}

export interface ConversationsAnswer {
	readonly conversations: readonly SourceConversation[];
	/** To be sent back for the next page; null at the end. */
	readonly cursor: Uint8Array | null;
	readonly unreadable: number;
}

export function decodeConversations(
	bytes: Uint8Array,
	folder: Folder,
): ConversationsAnswer {
	const answer = Message.decode(bytes);
	const { items, unreadable } = readEach(answer.repeated(2), (entry) =>
		conversation(entry, folder),
	);
	return { conversations: items, cursor: answer.bytes(5), unreadable };
}

/**
 * One page, asked for the messages before `askedMs`. A cursor holds only a time,
 * so messages of one millisecond could be lost at the edge of a page: they are
 * left for the next page, unless the page holds nothing else.
 */
export function decodeMessages(
	bytes: Uint8Array,
	askedMs: number | null,
): MessagePage {
	const answer = Message.decode(bytes);
	const { items, unreadable } = readEach(answer.repeated(2), message);
	const edge = answer.has(5) ? answer.message(5).int(2) : null;
	if (edge !== null && edge <= 0)
		throw new WireError("a cursor without a time");
	const isWhole = edge === null || items.every((one) => one.sentMs === edge);
	const beforeMs = edge === null || isWhole ? edge : edge + 1;
	// A page that does not go back in time would be asked for without end.
	if (
		askedMs !== null &&
		((beforeMs !== null && beforeMs >= askedMs) ||
			items.some((one) => one.sentMs >= askedMs))
	)
		throw new WireError("a page that does not go back in time");
	return {
		beforeMs,
		messages: isWhole ? items : items.filter((one) => one.sentMs !== edge),
		unreadable,
	};
}

export type OriginalAnswer =
	| {
			readonly kind: "ready";
			readonly mediaId: string;
			readonly key: Uint8Array;
			readonly sizeBytes: number | null;
	  }
	/** The part is there, but the phone has not handed the file over yet. */
	| { readonly kind: "not_ready"; readonly sizeBytes: number | null }
	/** The answer holds no such message or file. */
	| { readonly kind: "gone" };

export function decodeOriginal(
	bytes: Uint8Array,
	partRowId: string | null,
): OriginalAnswer {
	const parts = Message.decode(bytes).message(1).messages(10);
	const part = parts.find(
		(each) => each.has(3) && (partRowId === null || each.text(1) === partRowId),
	);
	if (!part) return { kind: "gone" };
	const media = part.message(3);
	const sizeBytes = positive(media.int(5));
	const mediaId = media.text(2);
	const key = media.bytes(11);
	return mediaId === null || key === null || key.length === 0
		? { kind: "not_ready", sizeBytes }
		: { kind: "ready", mediaId, key, sizeBytes };
}

/** One bad entry is counted and left out; the rest of the page stands. */
function readEach<T>(
	entries: readonly Uint8Array[],
	read: (entry: Message) => T,
): { items: T[]; unreadable: number } {
	const items: T[] = [];
	let unreadable = 0;
	for (const entry of entries) {
		try {
			items.push(read(Message.decode(entry)));
		} catch (error) {
			if (!(error instanceof WireError)) throw error;
			unreadable++;
		}
	}
	return { items, unreadable };
}

function conversation(entry: Message, folder: Folder): SourceConversation {
	const ids = entry.message(31);
	const isGroup = entry.flag(10);
	const type = entry.int(22);
	return {
		folder,
		groupId: groupId(ids.bytes(2)),
		isGroup,
		lastMessageMs: microsToMs(entry.int(5)),
		latestMessageRowId: entry.text(17),
		name: entry.text(2),
		otherAddress: isGroup ? null : ids.text(3),
		participants: entry
			.messages(20)
			.map(participant)
			.filter((each) => each !== null),
		pinned: entry.flag(26),
		rowId: required(ids.text(1), "a conversation without an id"),
		transport: type === 1 ? "sms" : type === 2 ? "rcs" : null,
		unread: entry.int(6) === 1,
	};
}

/** With dashes or as 32 digits without them. */
const UUID =
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/i;

function groupId(blob: Uint8Array | null): string | null {
	if (blob === null) return null;
	const [uuid] = UUID.exec(new TextDecoder().decode(blob)) ?? [];
	return uuid ? uuid.replaceAll("-", "").toLowerCase() : null;
}

/** Null for a participant without an address: nothing could name it. */
function participant(entry: Message): SourceParticipant | null {
	const ids = entry.message(1);
	const address = ids.text(2);
	if (address === null) return null;
	return {
		address,
		formatted: entry.text(15),
		isMe: entry.flag(6),
		name: entry.text(3) ?? entry.text(2),
		rowId: ids.text(3) ?? "",
	};
}

/**
 * The card of a business message is no file: its words are in the text, and the
 * phone never hands it over.
 */
const CARD_TYPE = "application/vnd.gsma.botmessage.";

function message(entry: Message): SourceMessage {
	const parts = entry.messages(10);
	const texts = parts
		.map((part) => part.message(2).text(1))
		.filter((text) => text !== null);
	const link = entry.message(13);
	const url = link.text(1);
	const status = entry.message(4);
	return {
		files: parts
			.filter((part) => part.has(3))
			.map(file)
			.filter((one) => !one.contentType?.startsWith(CARD_TYPE)),
		link:
			url === null
				? null
				: { description: link.text(4), title: link.text(3), url },
		reactions: entry
			.messages(19)
			.map(reaction)
			.filter((each) => each !== null),
		replyToRowId: entry.message(21).text(1),
		rowId: required(entry.message(24).text(1), "a message without an id"),
		sender: entry.has(25) ? participant(entry.message(25)) : null,
		senderRowId: entry.text(9),
		sentMs: required(microsToMs(entry.int(5)), "a message without a time"),
		status: status.int(2),
		statusText: status.text(5),
		subject: entry.text(14),
		text: texts.length === 0 ? null : texts.join("\n"),
		transport: entry.int(11),
	};
}

function file(part: Message): SourceFile {
	const media = part.message(3);
	const size = media.message(6);
	return {
		contentType: media.text(14),
		filename: media.text(4),
		height: positive(size.int(2)),
		partRowId: part.text(1),
		sizeBytes: positive(media.int(5)),
		width: positive(size.int(1)),
	};
}

function reaction(entry: Message): SourceReaction | null {
	const emoji = entry.message(1).text(1);
	return emoji === null ? null : { emoji, participantRowIds: entry.texts(2) };
}

/** The last millisecond a `Date` holds. */
const LAST_DATE_MS = 8_640_000_000_000_000;

function microsToMs(micros: number): number | null {
	const ms = Math.floor(micros / 1000);
	if (ms > LAST_DATE_MS) throw new WireError("a time no date can hold");
	return micros > 0 ? ms : null;
}

function positive(value: number): number | null {
	return value > 0 ? value : null;
}

function required<T>(value: T | null, problem: string): T {
	if (value === null) throw new WireError(problem);
	return value;
}
