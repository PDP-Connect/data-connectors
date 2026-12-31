// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * From what the phone answers to what is stored: ids and records, pure.
 *
 * The phone numbers everything itself and numbers anew on a new phone. So no
 * record carries such a number: ids come from addresses and times.
 */

import { safeTextPreview } from "@pdpp/connector-protocol/safe-text-preview";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { contentTypeForFileName } from "../../packages/polyfill-connectors/src/local-media-blob-hydration.ts";
import type {
	SourceConversation,
	SourceFile,
	SourceMessage,
	SourceParticipant,
} from "./types.ts";

export const TEXT_MAX_UNITS = 2_000_000;
export const SHORT_TEXT_MAX_UNITS = 10_000;

// Through a module whose hashing also works on the phone host.
const digest = (text: string, length: number): string =>
	recordFingerprint({ text }).slice(0, length);

/** Text that cannot be stored becomes null. */
export function text(
	value: string | null,
	max = TEXT_MAX_UNITS,
): string | null {
	if (value === null || value === "") return value;
	const result = safeTextPreview(value, max);
	return result.kind === "text" && !result.truncated ? value : null;
}
const short = (value: string | null) => text(value, SHORT_TEXT_MAX_UNITS);

export const iso = (ms: number): string => new Date(ms).toISOString();

const sortedUnique = (values: Iterable<string>): string[] =>
	[...new Set(values)].sort();

export const conversationId = (key: string): string => `c_${digest(key, 24)}`;

/**
 * What a conversation's id is made of when it is first met. A group's own id
 * can change on the same phone, so it is not part of it.
 */
export function conversationKey({
	isGroup,
	otherAddress,
	participants,
}: SourceConversation): string {
	if (!isGroup && otherAddress) return `address:${otherAddress}`;
	const others = sortedUnique(
		participants.filter((one) => !one.isMe).map((one) => one.address),
	);
	return `${isGroup ? "members" : "alone"}:${others.join(",") || "self"}`;
}

/**
 * `sender` is the sender's address, or "me". The conversation is part of it: one
 * send to several people has one time and one sender in each of theirs.
 */
export const messageId = (
	sentMs: number,
	conversation: string,
	sender: string,
): string => `m_${sentMs}_${digest(`${conversation}\n${sender}`, 12)}`;

/**
 * Status codes below 100 were written by the person, 100 to 118 received, and
 * 200 and above are notes in the conversation.
 */
export const isFromMe = (status: number): boolean => status < 100;
export const isNote = (status: number): boolean => status >= 200;
export const DRAFT_STATUS = 3;

const ON_THE_WAY: ReadonlySet<number> = new Set([
	4, 5, 6, 7, 10, 14, 15, 16, 20, 102, 103, 104, 105, 115,
]);
const ON_THE_WAY_MS = 24 * 60 * 60_000;

/**
 * An outgoing message on the way, or a file still coming: its time can still
 * change. After a day it is taken as it is.
 */
export const isStillChanging = (message: SourceMessage, now: number): boolean =>
	ON_THE_WAY.has(message.status) && now - message.sentMs < ON_THE_WAY_MS;

export const STATUS_NAMES = [
	"cannot_decrypt",
	"deleted",
	"delivered",
	"draft",
	"expired",
	"failed",
	"file_not_downloaded",
	"other",
	"read",
	"received",
	"sending",
	"sent",
] as const;
type StatusName = (typeof STATUS_NAMES)[number];

const between = (status: number, from: number, to: number) =>
	status >= from && status <= to;

export function statusName(status: number): StatusName {
	if (status === 1) return "sent";
	if (status === 2) return "delivered";
	if (status === 11) return "read";
	if (status === DRAFT_STATUS) return "draft";
	if (status === 23 || status === 117) return "deleted";
	if (between(status, 4, 7) || [10, 14, 15, 16, 20].includes(status))
		return "sending";
	if (
		[8, 9, 12, 13, 21, 22].includes(status) ||
		between(status, 17, 19) ||
		between(status, 24, 27)
	)
		return "failed";
	if ([100, 108, 109].includes(status)) return "received";
	if (
		between(status, 101, 106) ||
		between(status, 110, 112) ||
		status === 115 ||
		status === 118
	)
		return "file_not_downloaded";
	if (status === 107) return "expired";
	if (status === 113 || status === 114) return "cannot_decrypt";
	return "other";
}

export const EVENT_NAMES = [
	"conversation_created",
	"joined",
	"left",
	"missed_video_call",
	"other",
	"removed",
	"renamed",
	"transport_changed",
	"you_left",
] as const;
type EventName = (typeof EVENT_NAMES)[number];

export function eventName(status: number): EventName {
	if (status === 200) return "joined";
	if (status === 201) return "left";
	if (status === 202) return "you_left";
	if (between(status, 203, 207) || status === 213)
		return "conversation_created";
	if (
		[208, 209, 252].includes(status) ||
		between(status, 214, 216) ||
		status === 219 ||
		between(status, 233, 238)
	)
		return "transport_changed";
	if ([211, 217, 218].includes(status)) return "renamed";
	if ([220, 221, 230, 231].includes(status)) return "removed";
	if (status === 244) return "missed_video_call";
	return "other";
}

export const transportName = (code: number): "mms" | "other" | "rcs" | "sms" =>
	code === 1
		? "sms"
		: code === 2 || code === 3
			? "mms"
			: code === 4
				? "rcs"
				: "other";

const SHORT_CODE = /^\d{5,6}$/;
const PHONE = /^\+?[\d ()./-]{7,}$/;

function participantKind(address: string) {
	if (SHORT_CODE.test(address)) return "short_code";
	if (PHONE.test(address)) return "phone";
	if (address.includes("@")) return "business";
	return "other";
}

/** One person per address, from all conversations, the newest first. */
export function participantsById(
	conversations: readonly SourceConversation[],
): Map<string, SourceParticipant> {
	const byAddress = new Map<string, SourceParticipant>();
	for (const conversation of conversations)
		for (const next of conversation.participants) {
			if (!next.address) continue;
			const known = byAddress.get(next.address);
			byAddress.set(
				next.address,
				known
					? {
							...known,
							name: known.name ?? next.name,
							formatted: known.formatted ?? next.formatted,
							isMe: known.isMe || next.isMe,
						}
					: next,
			);
		}
	return byAddress;
}

export const participantRecord = (one: SourceParticipant): RecordData => ({
	id: one.address,
	name: short(one.name),
	address: one.address,
	formatted: short(one.formatted),
	kind: participantKind(one.address),
	is_me: one.isMe,
});

export function accountProfileRecord(
	people: Iterable<SourceParticipant>,
): RecordData {
	const me = [...people].filter((one) => one.isMe);
	return {
		id: "account_profile",
		phone_numbers: me.map((one) => one.address).sort(),
		name: short(me.find((one) => one.name)?.name ?? null),
	};
}

export function conversationRecord(
	id: string,
	conversation: SourceConversation,
	/** Of all the phone's conversations with this id. */
	participants: Iterable<SourceParticipant>,
): RecordData {
	return {
		id,
		name: short(conversation.name),
		kind: conversation.isGroup ? "group" : "one_to_one",
		transport: conversation.transport,
		participant_ids: sortedUnique(
			[...participants].map((one) => one.address).filter(Boolean),
		),
		last_message_at:
			conversation.lastMessageMs === null
				? null
				: iso(conversation.lastMessageMs),
		folder: conversation.folder,
		unread: conversation.unread,
		pinned: conversation.pinned,
	};
}

/** The sender, from the message itself or the conversation's list. */
export function senderOf(
	message: SourceMessage,
	participants: ReadonlyMap<string, SourceParticipant>,
): SourceParticipant | null {
	return (
		message.sender ??
		(message.senderRowId === null
			? null
			: (participants.get(message.senderRowId) ?? null))
	);
}

/** What the id's hash is made of. */
export function senderKey(
	message: SourceMessage,
	sender: SourceParticipant | null,
	otherAddress: string | null,
): string {
	if (isFromMe(message.status) || sender?.isMe) return "me";
	return sender?.address || otherAddress || "unknown";
}

export interface MessageContext {
	readonly conversationId: string;
	/** By the phone's row number. */
	readonly participants: ReadonlyMap<string, SourceParticipant>;
}

export function messageRecord(
	id: string,
	replyToId: string | null,
	message: SourceMessage,
	{ conversationId: conversation, participants }: MessageContext,
): RecordData {
	const note = isNote(message.status);
	const sender = senderOf(message, participants);
	return {
		id,
		conversation_id: conversation,
		kind: note ? "event" : "message",
		event: note ? eventName(message.status) : null,
		from_me: isFromMe(message.status),
		sender_id: sender?.address || null,
		sender_name: short(sender?.name ?? null),
		sent_at: iso(message.sentMs),
		// A note's words are the phone's own, in its status text.
		text: text(message.text ?? (note ? message.statusText : null)),
		subject: short(message.subject),
		transport: transportName(message.transport),
		status: note ? null : statusName(message.status),
		reply_to_id: replyToId,
		reactions: message.reactions.flatMap((reaction) => {
			const emoji = short(reaction.emoji);
			return emoji
				? [
						{
							emoji,
							sender_ids: sortedUnique(
								reaction.participantRowIds.flatMap(
									(row) => participants.get(row)?.address || [],
								),
							),
						},
					]
				: [];
		}),
		link_url: short(message.link?.url ?? null),
		link_title: short(message.link?.title ?? null),
		link_description: short(message.link?.description ?? null),
		attachment_count: message.files.length,
		attachment_types: message.files.map(contentTypeOf),
	};
}

const MIME = /^[\w.+-]+\/[\w.+-]+$/u;

export function contentTypeOf({ contentType, filename }: SourceFile): string {
	const given = contentType?.split(";")[0]?.trim() ?? "";
	return MIME.test(given)
		? given.slice(0, 200)
		: contentTypeForFileName(filename ?? "");
}

export const attachmentId = (message: string, index: number): string =>
	`${message}_${index + 1}`;

export type HydrationStatus = "failed" | "hydrated" | "missing" | "too_large";

export interface StoredBlob {
	readonly blob_id: string;
	readonly mime_type: string;
	readonly sha256: string;
	readonly size_bytes: number;
}

export function attachmentRecord(
	file: {
		readonly id: string;
		readonly messageId: string;
		readonly conversationId: string;
		readonly sentMs: number;
		readonly source: SourceFile;
	},
	status: HydrationStatus,
	{
		blob = null,
		error = null,
		sizeBytes = null,
	}: {
		blob?: StoredBlob | null;
		error?: string | null;
		sizeBytes?: number | null;
	} = {},
): RecordData {
	const { source } = file;
	return {
		id: file.id,
		message_id: file.messageId,
		conversation_id: file.conversationId,
		filename: short(source.filename)?.slice(0, 1024) || null,
		content_type: contentTypeOf(source),
		size_bytes: blob?.size_bytes ?? sizeBytes ?? source.sizeBytes,
		width: source.width,
		height: source.height,
		sent_at: iso(file.sentMs),
		content_sha256: blob?.sha256 ?? null,
		hydration_status: status,
		hydration_error: error,
		blob_ref: blob === null ? null : { ...blob },
	};
}
