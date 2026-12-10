// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Twitter archive connector. Kept free of Node I/O
// so they can be unit-tested in isolation (see parsers.test.ts). The
// archive-file reader and record-emission loop live in index.ts.

import type {
	DMConversation,
	DMOut,
	DMShape,
	TweetOut,
	TweetShape,
} from "./types.ts";

// ─── Low-level helpers ─────────────────────────────────────────────────
//
// Archive `.js` files assign an array literal to a `window.YTD.*` global. The
// assignment prefix is stripped and the array streamed element-by-element by
// the bounded reader in archive-stream.ts; these helpers stay pure (no I/O)
// so they can be unit-tested in isolation.

export function toIsoOrNull(raw: string | undefined): string | null {
	if (!raw) {
		return null;
	}
	const d = new Date(raw);
	if (Number.isNaN(d.getTime())) {
		return null;
	}
	return d.toISOString();
}

export function toIntOrNull(raw: string | number | undefined): number | null {
	if (raw === null || raw === undefined || raw === "") {
		return null;
	}
	const n = Number.parseInt(String(raw), 10);
	return Number.isFinite(n) ? n : null;
}

// ─── Tweet unwrapping + record building ────────────────────────────────

/**
 * Archive tweet entries come in two shapes: either `{ tweet: {...} }`
 * (the modern layout) or the flat tweet itself (older exports). Unwrap
 * to a single TweetShape so downstream code stays one-branch.
 */
export function unwrapTweetEntry(raw: unknown): TweetShape | null {
	return unwrapObject<TweetShape>(raw, "tweet");
}

function unwrapObject<T>(raw: unknown, key: string): T | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const row = raw as Record<string, unknown>;
	const value = Object.hasOwn(row, key) ? row[key] : row;
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as T)
		: null;
}

/**
 * Build a single `tweets`-stream record from an unwrapped TweetShape.
 * Returns null when the row or its creation timestamp is unreadable.
 */
export function buildTweetRecord(t: TweetShape | null): TweetOut | null {
	const createdAt = toIsoOrNull(t?.created_at);
	if (!t || !createdAt) {
		return null;
	}
	return {
		id: t.id_str || t.id || null,
		text: t.full_text ?? t.text ?? null,
		created_at: createdAt,
		favorite_count: toIntOrNull(t.favorite_count),
		retweet_count: toIntOrNull(t.retweet_count),
		in_reply_to_status_id: t.in_reply_to_status_id_str ?? null,
		in_reply_to_screen_name: t.in_reply_to_screen_name ?? null,
		lang: t.lang ?? null,
		media_count: Array.isArray(t.extended_entities?.media)
			? t.extended_entities.media.length
			: Array.isArray(t.entities?.media)
				? t.entities.media.length
				: 0,
		url_count: Array.isArray(t.entities?.urls) ? t.entities.urls.length : 0,
	};
}

// ─── DM unwrapping + record building ───────────────────────────────────

/** Unwrap a DM conversation entry from the `{ dmConversation: {...} }` wrapper. */
export function unwrapDmConversation(raw: unknown): DMConversation | null {
	return unwrapObject<DMConversation>(raw, "dmConversation");
}

/** Unwrap a single DM message from the `{ messageCreate: {...} }` wrapper. */
export function unwrapDmMessage(raw: unknown): DMShape | null {
	return unwrapObject<DMShape>(raw, "messageCreate");
}

/**
 * Build a single `direct_messages`-stream record. A missing key or unreadable
 * timestamp leaves the row unreadable; the caller must not checkpoint past it.
 */
export function buildDmRecord(
	dm: DMShape | null,
	conversationId: string | null,
): DMOut | null {
	if (
		!dm ||
		typeof dm.id !== "string" ||
		dm.id.length === 0 ||
		typeof dm.createdAt !== "string"
	) {
		return null;
	}
	const createdAt = toIsoOrNull(dm.createdAt);
	if (!createdAt) {
		return null;
	}
	return {
		id: dm.id,
		conversation_id: conversationId,
		sender_id: dm.senderId ?? null,
		recipient_id: dm.recipientId ?? null,
		created_at: createdAt,
		text: dm.text ?? null,
	};
}

// ─── Cursor helpers ────────────────────────────────────────────────────

export function isBeforeCursor(
	createdAt: string,
	since: string | undefined,
): boolean {
	return Boolean(since && createdAt < since);
}

export function advanceCursor(prev: string | undefined, next: string): string {
	if (!prev || next > prev) {
		return next;
	}
	return prev;
}
