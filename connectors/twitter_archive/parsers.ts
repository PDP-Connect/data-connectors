// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Twitter archive connector. Kept free of Node I/O
// so they can be unit-tested in isolation (see parsers.test.ts). The
// archive-file reader and record-emission loop live in index.ts.

import type {
	DMConversation,
	DMOut,
	DMShape,
	NoteTweetShape,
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

/** The text X archived for a post, which writes `&`, `<` and `>` as codes. */
export function archivedText(t: TweetShape | null): string | null {
	return t?.full_text ?? t?.text ?? null;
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
		text:
			archivedText(t)
				?.replaceAll("&lt;", "<")
				.replaceAll("&gt;", ">")
				.replaceAll("&amp;", "&") ?? null,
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

// ─── Long posts ────────────────────────────────────────────────────────

// The end of a cut post: an ellipsis, then any links X added after it.
const CUT_POST_RE = /^([\s\S]*\S)\s*…(?:\s+https?:\/\/\S+)*\s*$/;
// X cuts at 280 characters and counts some, such as Chinese ones, as two. A
// shorter text that ends in an ellipsis was written that way.
const MIN_CUT_LENGTH = 100;
const REPLY_NAMES_RE = /^(?:@\w+ )+/;
const SHORT_LINK_RE = /https?:\/\/t\.co\/[A-Za-z0-9]+/g;

/** Replace each short link by its target; the two files shorten separately. */
function expandLinks(
	text: string,
	links: readonly (readonly [unknown, unknown])[],
): string {
	const targets = new Map(links);
	return text.replace(SHORT_LINK_RE, (link) => {
		const target = targets.get(link);
		return typeof target === "string" ? target : link;
	});
}

interface LongText {
	/** The full text as archived. */
	readonly text: string;
	/** The same text with its links expanded, for comparison. */
	readonly comparable: string;
	readonly tweetIds: Set<string>;
}

/**
 * Finds the post each long text belongs to. The archive cuts a long post in
 * `tweets.js` and keeps its full text in `note-tweet.js` with no shared id, so
 * a pair counts only when both were made in the same second, the cut text
 * opens the full one, and neither fits anything else.
 */
export class LongTextMatcher {
	readonly #bySecond = new Map<string, LongText[]>();
	readonly #matches = new Map<string, { names: string; long: LongText }[]>();

	addNote(raw: unknown): void {
		const note = unwrapObject<NoteTweetShape>(raw, "noteTweet");
		const second = toIsoOrNull(note?.createdAt)?.slice(0, 19);
		const text = note?.core?.text;
		if (!second || typeof text !== "string" || !text) {
			return;
		}
		const urls = Array.isArray(note.core?.urls) ? note.core.urls : [];
		const sameSecond = this.#bySecond.get(second) ?? [];
		if (sameSecond.some((long) => long.text === text)) {
			return;
		}
		sameSecond.push({
			text,
			comparable: expandLinks(
				text,
				urls.map((url) => [url?.shortUrl, url?.expandedUrl]),
			),
			tweetIds: new Set(),
		});
		this.#bySecond.set(second, sameSecond);
	}

	addTweet(tweet: TweetShape | null): void {
		const record = buildTweetRecord(tweet);
		const cut = CUT_POST_RE.exec(record?.text ?? "")?.[1];
		if (!record?.id || !cut || cut.startsWith("RT @")) {
			return;
		}
		// The full text of a reply leaves out the names it answers.
		const names = record.in_reply_to_status_id
			? (REPLY_NAMES_RE.exec(cut)?.[0] ?? "")
			: "";
		const body = cut.slice(names.length);
		if (body.length < MIN_CUT_LENGTH) {
			return;
		}
		const urls = (
			Array.isArray(tweet?.entities?.urls) ? tweet.entities.urls : []
		) as ({ expanded_url?: unknown; url?: unknown } | null)[];
		const opening = expandLinks(
			body,
			urls.map((url) => [url?.url, url?.expanded_url]),
		);
		const second = record.created_at.slice(0, 19);
		const fits = (this.#bySecond.get(second) ?? []).filter(
			(long) =>
				long.comparable.length > opening.length &&
				long.comparable.startsWith(opening),
		);
		for (const long of fits) {
			long.tweetIds.add(record.id);
		}
		this.#matches.set(
			record.id,
			fits.map((long) => ({ names, long })),
		);
	}

	/** Full text by post id, for the certain pairs only. */
	fullTexts(): Map<string, string> {
		const texts = new Map<string, string>();
		for (const [id, [match, ...others]] of this.#matches) {
			if (match && others.length === 0 && match.long.tweetIds.size === 1) {
				texts.set(id, match.names + match.long.text);
			}
		}
		return texts;
	}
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
