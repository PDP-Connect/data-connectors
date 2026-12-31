// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The made-up phone of fake-messages-web.ts: what it holds, and how it writes
 * it. The field numbers are written out here on purpose, apart from wire.ts,
 * so that the two are checked against each other.
 */

import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
} from "node:crypto";
import { encode, type Message, type Outgoing } from "./protobuf.ts";

export interface FakeParticipant {
	address: string;
	firstName?: string;
	formatted?: string;
	fullName?: string;
	isMe?: boolean;
	rowId: string;
}

export interface FakeFile {
	/** 1 by default. */
	asksBeforeReady?: number;
	bytes: Uint8Array | null;
	contentType?: string;
	filename?: string;
	height?: number;
	partRowId: string;
	/** What the listing says; the length of `bytes` by default. */
	sizeBytes?: number;
	width?: number;
}

export interface FakeMessage {
	/** Sent as bytes that are no message. */
	broken?: boolean;
	files?: FakeFile[];
	link?: { description?: string; title?: string; url: string };
	reactions?: { emoji: string; participantRowIds: string[] }[];
	replyToRowId?: string;
	rowId: string;
	senderRowId?: string;
	/** 100 (received) by default. */
	status?: number;
	statusText?: string;
	subject?: string;
	text?: string;
	timeMs: number;
	/** 1 SMS by default. */
	transport?: number;
}

export interface FakeConversation {
	broken?: boolean;
	folder?: "archive" | "inbox" | "spam_and_blocked";
	groupId?: string;
	isGroup?: boolean;
	messages: FakeMessage[];
	name?: string;
	/** The first other participant's address by default. */
	otherAddress?: string;
	participants: FakeParticipant[];
	pinned?: boolean;
	rowId: string;
	/** 1 SMS/MMS by default, 2 RCS. */
	type?: number;
	unread?: boolean;
}

export type FakeAction =
	| "list_conversations"
	| "list_messages"
	| "original"
	| "session_start";

export interface FakeRequest {
	action: FakeAction;
	beforeMs?: number;
	conversationRowId?: string;
	firstList?: boolean;
	folder?: FakeConversation["folder"];
	messageRowId?: string;
	partRowId?: string;
}

export type Fault =
	| "401"
	| "429"
	| "500"
	| "forged"
	| "late"
	| "stream_end"
	| "timeout";

const FOLDERS: Record<number, FakeConversation["folder"]> = {
	1: "inbox",
	2: "archive",
	5: "spam_and_blocked",
};
export function describe(action: number, asked: Message): FakeRequest {
	if (action === 1) {
		return {
			action: "list_conversations",
			...optional("folder", FOLDERS[asked.int(4)]),
		};
	}
	if (action === 2) {
		const beforeMs = asked.message(5).int(2);
		return {
			action: "list_messages",
			...optional("conversationRowId", asked.text(2) ?? undefined),
			// The cursor's time is in milliseconds, unlike a message's.
			...optional("beforeMs", beforeMs || undefined),
		};
	}
	if (action === 36) {
		return {
			action: "original",
			...optional("messageRowId", asked.text(1) ?? undefined),
			...optional("partRowId", asked.text(2) ?? undefined),
		};
	}
	return { action: "session_start" };
}

function optional<K extends string, V>(
	key: K,
	value: V | undefined,
): { [key in K]?: V } {
	return value === undefined ? {} : ({ [key]: value } as { [key in K]: V });
}

const BROKEN = Uint8Array.of(0xff);

function participantFields(each: FakeParticipant): Outgoing {
	return {
		1: { 1: 2, 2: each.address, 3: each.rowId },
		2: each.firstName,
		3: each.fullName,
		6: each.isMe ? 1 : undefined,
		15: each.formatted,
	};
}

export function conversationBytes(conversation: FakeConversation): Uint8Array {
	if (conversation.broken) return BROKEN;
	const newest = [...conversation.messages].sort(
		(a, b) => b.timeMs - a.timeMs,
	)[0];
	const other =
		conversation.otherAddress ??
		conversation.participants.find((each) => !each.isMe)?.address;
	return encode({
		2: conversation.name,
		5: newest ? newest.timeMs * 1000 : undefined,
		6: conversation.unread ? 1 : undefined,
		10: conversation.isGroup ? 1 : undefined,
		17: newest?.rowId,
		20: conversation.participants.map(participantFields),
		22: conversation.type ?? 1,
		26: conversation.pinned ? 1 : undefined,
		31: {
			1: conversation.rowId,
			2: conversation.groupId ? `\n$${conversation.groupId}` : undefined,
			3: conversation.isGroup ? undefined : other,
		},
	});
}

export function partOf(
	file: FakeFile,
	ready?: { mediaId: string; key: Uint8Array },
): Outgoing {
	return {
		1: file.partRowId,
		3: {
			2: ready?.mediaId,
			4: file.filename,
			5: file.sizeBytes ?? file.bytes?.length,
			6:
				file.width === undefined
					? undefined
					: { 1: file.width, 2: file.height },
			11: ready?.key,
			14: file.contentType,
		},
	};
}

export function messageBytes(
	message: FakeMessage,
	participants: readonly FakeParticipant[],
): Uint8Array {
	if (message.broken) return BROKEN;
	const sender = participants.find(
		(each) => each.rowId === message.senderRowId,
	);
	return encode({
		4: { 2: message.status ?? 100, 5: message.statusText },
		5: message.timeMs * 1000,
		9: message.senderRowId,
		10: [
			...(message.text === undefined
				? []
				: [{ 1: "text", 2: { 1: message.text } }]),
			...(message.files ?? []).map((file) => partOf(file)),
		],
		11: message.transport ?? 1,
		13: message.link && {
			1: message.link.url,
			3: message.link.title,
			4: message.link.description,
		},
		14: message.subject,
		19: (message.reactions ?? []).map((each) => ({
			1: { 1: each.emoji },
			2: each.participantRowIds,
		})),
		21: message.replyToRowId ? { 1: message.replyToRowId } : undefined,
		24: { 1: message.rowId },
		25: sender && participantFields(sender),
	});
}

export function seal(
	plain: Uint8Array,
	encKey: Uint8Array,
	hmacKey: Uint8Array,
): Uint8Array {
	const iv = randomBytes(16);
	const cipher = createCipheriv("aes-256-ctr", encKey, iv);
	const signed = Buffer.concat([cipher.update(plain), cipher.final(), iv]);
	return Buffer.concat([
		signed,
		createHmac("sha256", hmacKey).update(signed).digest(),
	]);
}

export function unseal(
	sealed: Uint8Array,
	encKey: Uint8Array,
	hmacKey: Uint8Array,
): Uint8Array {
	const signed = sealed.subarray(0, -32);
	const mac = createHmac("sha256", hmacKey).update(signed).digest();
	if (!mac.equals(sealed.subarray(-32))) throw new Error("wrong signature");
	const cipher = createDecipheriv("aes-256-ctr", encKey, signed.subarray(-16));
	return Buffer.concat([
		cipher.update(signed.subarray(0, -16)),
		cipher.final(),
	]);
}

/** An original, encrypted in chunks of 1 KiB. */
export function encryptFile(
	bytes: Uint8Array,
	key: Uint8Array,
): Buffer<ArrayBuffer> {
	const room = 1024 - 28;
	const chunks = [Buffer.from([0, 10])];
	const count = Math.ceil(bytes.length / room);
	for (let index = 0; index < count; index++) {
		const nonce = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		const extra = Buffer.alloc(5);
		extra[0] = index === count - 1 ? 1 : 0;
		extra.writeUInt32BE(index, 1);
		cipher.setAAD(extra);
		const plain = bytes.subarray(index * room, (index + 1) * room);
		chunks.push(
			nonce,
			cipher.update(plain),
			cipher.final(),
			cipher.getAuthTag(),
		);
	}
	return Buffer.concat(chunks);
}

/** As much of IndexedDB as the page code uses: one store of `{ value }` rows. */
export function fakeIndexedDb(
	rows: (database: string) => Record<string, unknown>,
) {
	const request = <T>(result: () => T) => {
		const pending: { onsuccess?: () => void; result?: T } = {};
		queueMicrotask(() => {
			pending.result = result();
			pending.onsuccess?.();
		});
		return pending;
	};
	return {
		databases: () =>
			Promise.resolve([
				{ name: "androidmessagescommon.storage.IndexedDbStorage" },
				{
					name: `${"0123456789abcdef".repeat(2)}_androidmessagescommon.storage.IndexedDbStorage`,
				},
			]),
		open: (name: string) =>
			request(() => ({
				close: () => undefined,
				objectStoreNames: {
					contains: (store: string) => store === "objectstore",
				},
				transaction: () => ({
					objectStore: () => ({
						get: (key: string) =>
							request(() => {
								const value = rows(name)[key];
								return value === undefined ? undefined : { value };
							}),
					}),
				}),
			})),
	};
}
