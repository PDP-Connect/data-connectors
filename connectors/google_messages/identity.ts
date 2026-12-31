// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which record each conversation of the phone is. A group's members come and go
 * and the phone's id for it changes, so an id once given is saved with the row
 * number of the conversation, and holds while the phone is the same one.
 */

import { conversationId, conversationKey } from "./records.ts";
import type { SourceConversation } from "./types.ts";

/** The saved state of the `conversations` stream. */
export interface SavedRows {
	readonly v: 1;
	readonly phone: string;
	/** Conversation id by the phone's row number. */
	readonly rows: Readonly<Record<string, string>>;
}

/** The rows saved for this phone; none for another one. */
export function knownRows(
	saved: unknown,
	phoneId: string,
): Record<string, string> {
	const { v, phone, rows } = (saved ?? {}) as Partial<SavedRows>;
	return v === 1 && phone === phoneId ? { ...rows } : {};
}

const byAge = (a: SourceConversation, b: SourceConversation) =>
	Number(a.rowId) - Number(b.rowId) || (a.rowId < b.rowId ? -1 : 1);

/** A one-to-one with an address: only that makes two rows one conversation. */
const isMergeable = (one: SourceConversation) =>
	!one.isGroup && conversationKey(one) !== "alone:self";

/**
 * The saved rows with every listed conversation in them. One-to-ones with one
 * address are one conversation. Two groups never are, also with the same
 * people, nor two without an address: an RCS group adds its own id, or each
 * gets a number. The rows are saved with `conversations`, which is a required
 * stream.
 */
export function assignIds(
	conversations: readonly SourceConversation[],
	known: Readonly<Record<string, string>>,
): Record<string, string> {
	const rows: Record<string, string> = { ...known };
	const fresh = conversations.filter((one) => !(one.rowId in rows));
	for (const one of fresh.filter(isMergeable))
		rows[one.rowId] = conversationId(conversationKey(one));

	const isRcs = (one: SourceConversation) => one.transport === "rcs";
	const numbered = fresh
		.filter((one) => !isMergeable(one))
		.sort((a, b) => Number(isRcs(a)) - Number(isRcs(b)) || byAge(a, b));
	const alike = new Map<string, number>();
	for (const one of numbered) {
		const key = conversationKey(one);
		alike.set(key, (alike.get(key) ?? 0) + 1);
	}
	const taken = new Set(Object.values(rows));
	for (const one of numbered) {
		const plain = conversationKey(one);
		const contested =
			(alike.get(plain) ?? 0) > 1 || taken.has(conversationId(plain));
		const key =
			contested && isRcs(one) && one.groupId
				? `${plain}|${one.groupId}`
				: plain;
		let id = conversationId(key);
		for (let next = 2; taken.has(id); next++)
			id = conversationId(`${key}|${next}`);
		rows[one.rowId] = id;
		taken.add(id);
	}
	return rows;
}
