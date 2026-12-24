// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Reddit connector. Kept free of Playwright / Node
// I/O so they can be unit-tested in isolation. The fetch loop, browser
// lifecycle, and cursoring live in index.ts.

import type {
	CommentRecord,
	CommentStatsRecord,
	RedditChild,
	RedditChildData,
	RedditListing,
	SavedRecord,
	SubmittedRecord,
	SubmittedStatsRecord,
	VoteRecord,
	VoteStatsRecord,
} from "./types.ts";

// ─── Constants ──────────────────────────────────────────────────────────

/** Reddit's old web JSON caps per-page at 100 for listings. */
export const PAGE_LIMIT = 100;

/** Loop guard. Reddit itself ends a listing at about 1,000 items (10 pages),
 *  so a walk that reaches 100 pages is not getting anywhere. */
export const MAX_PAGES = 100;

/** Bound on emitted text-field length. Reddit permits up to 40k chars in
 *  selftext and 10k in comments; truncating at 10k keeps records
 *  query-friendly without losing the overwhelming majority of content. */
export const TEXT_MAX_CHARS = 10_000;

// ─── Error classification (non-I/O, pure) ───────────────────────────────

/** Narrow HTTP status to a connector-level error class. `null` means
 *  "status ok, treat response as data". Throwing is the caller's
 *  responsibility. */
export function classifyListingStatus(
	status: number,
): "auth_failed" | "rate_limited" | "http_error" | null {
	if (status === 401 || status === 403) {
		return "auth_failed";
	}
	if (status === 429) {
		return "rate_limited";
	}
	if (status !== 200) {
		return "http_error";
	}
	return null;
}

// ─── Field helpers ──────────────────────────────────────────────────────

export const isoFromUnix = (
	u: number | string | undefined | null,
): string | null => {
	if (u === undefined || u === null || u === "") {
		return null;
	}
	const n = Number(u);
	if (!Number.isFinite(n) || n <= 0) {
		return null;
	}
	const date = new Date(n * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

export const absolutePermalink = (
	permalink: string | null | undefined,
): string | null => (permalink ? `https://reddit.com${permalink}` : null);

/** Extract hostname from a URL, for link-post domain enrichment.
 *  Returns null for non-URL inputs and for self-posts (which Reddit
 *  gives a `self.<sub>` pseudo-domain that isn't useful downstream). */
export function domainOf(rawUrl: string | null | undefined): string | null {
	if (!rawUrl) {
		return null;
	}
	try {
		const host = new URL(rawUrl).hostname.toLowerCase();
		if (
			host.startsWith("self.") ||
			host === "reddit.com" ||
			host.endsWith(".reddit.com")
		) {
			return null;
		}
		return host || null;
	} catch {
		return null;
	}
}

/** Truncate free-form text before emit; preserves null semantics. */
export function truncateText(text: string | null | undefined): string | null {
	if (text === null || text === undefined) {
		return null;
	}
	return typeof text === "string" ? text.slice(0, TEXT_MAX_CHARS) : null;
}

/** UTF-16 code-unit length — matches what `slice()` above produces and
 *  what downstream JSON consumers see. For English-heavy Reddit text
 *  this is effectively character count; for emoji-heavy text it slightly
 *  over-counts, which is fine for a record-size signal. */
export function textLen(text: string | null | undefined): number | null {
	if (text === null || text === undefined) {
		return null;
	}
	return typeof text === "string" ? text.length : null;
}

/** A comment is top-level when its parent is the post itself — i.e.
 *  `parent_id` starts with `t3_`. Top-level vs reply is a useful
 *  semantic signal for analysis (participation depth, reply patterns). */
export function isTopLevelComment(
	parentId: string | null | undefined,
): boolean | null {
	if (!parentId) {
		return null;
	}
	return parentId.startsWith("t3_");
}

// ─── Record builders ────────────────────────────────────────────────────

export function submittedRecord(
	d: RedditChildData,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_fetchedAt: string,
): SubmittedRecord {
	const selftext = truncateText(d.selftext ?? null);
	return {
		id: d.name ?? "",
		subreddit: d.subreddit ?? null,
		title: d.title ?? null,
		permalink: absolutePermalink(d.permalink),
		url: d.url ?? null,
		domain: domainOf(d.url),
		selftext,
		selftext_len: textLen(d.selftext ?? null),
		is_self: d.is_self ?? null,
		over_18: d.over_18 ?? null,
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

export function commentRecord(
	d: RedditChildData,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_fetchedAt: string,
): CommentRecord {
	const body = truncateText(d.body ?? null);
	return {
		id: d.name ?? "",
		subreddit: d.subreddit ?? null,
		body,
		body_len: textLen(d.body ?? null),
		link_id: d.link_id ?? null,
		parent_id: d.parent_id ?? null,
		is_top_level: isTopLevelComment(d.parent_id ?? null),
		permalink: absolutePermalink(d.permalink),
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

export function savedRecord(
	c: RedditChild,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_fetchedAt: string,
): SavedRecord {
	const d = c.data;
	const body = truncateText(d.body ?? d.selftext ?? null);
	return {
		id: d.name ?? "",
		kind: c.kind,
		is_post: c.kind === "t3",
		subreddit: d.subreddit ?? null,
		title: d.title ?? d.link_title ?? null,
		body,
		body_len: textLen(d.body ?? d.selftext ?? null),
		permalink: absolutePermalink(d.permalink),
		url: d.url ?? null,
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

/** Shared builder for vote-like streams (upvoted, downvoted, hidden).
 *  Reddit returns posts (t3) and comments (t1) interleaved, and
 *  we preserve the kind + is_post discriminator so downstream queries
 *  can filter by content type. */
export function voteRecord(
	c: RedditChild,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_fetchedAt: string,
): VoteRecord {
	const d = c.data;
	const body = truncateText(d.body ?? d.selftext ?? null);
	return {
		id: d.name ?? "",
		kind: c.kind,
		is_post: c.kind === "t3",
		subreddit: d.subreddit ?? null,
		title: d.title ?? d.link_title ?? null,
		body,
		body_len: textLen(d.body ?? d.selftext ?? null),
		url: d.url ?? null,
		permalink: absolutePermalink(d.permalink),
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

// ─── Current-stats builders ─────────────────────────────────────────────
//
// One record per parent entity, keyed by the same fullname, carrying only the
// source's volatile counters. No clock of ours goes in (spec §5.2): when the
// counters were read is the envelope's `emitted_at`.

export function submittedStatsRecord(d: RedditChildData): SubmittedStatsRecord {
	return {
		id: d.name ?? "",
		score: d.score ?? null,
		num_comments: d.num_comments ?? null,
		upvote_ratio: d.upvote_ratio ?? null,
		gilded: d.gilded ?? null,
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

export function commentStatsRecord(d: RedditChildData): CommentStatsRecord {
	return {
		id: d.name ?? "",
		score: d.score ?? null,
		gilded: d.gilded ?? null,
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

/** Shared by the upvoted/downvoted/hidden stats streams. */
export function voteStatsRecord(c: RedditChild): VoteStatsRecord {
	const d = c.data;
	return {
		id: d.name ?? "",
		score: d.score ?? null,
		num_comments: d.num_comments ?? null,
		created_utc: isoFromUnix(d.created_utc) ?? "",
	};
}

// ─── Pagination helpers ─────────────────────────────────────────────────

/**
 * How a listing endpoint orders its children. This is a per-stream property
 * of Reddit, not a global one, and getting it wrong silently truncates
 * history — see `appendNewChildren`.
 *
 *   "created"  — ordered by the item's own `created_utc`, newest first.
 *                True for `submitted` and `comments`: the listing is the
 *                user's authorship timeline, so creation order IS listing
 *                order and an early stop at the cursor is sound.
 *
 *   "action"   — ordered by when the OWNER acted on the item (upvoted,
 *                saved, downvoted, hid), newest action first. True for
 *                `upvoted`/`saved`/`downvoted`/`hidden`. The item's
 *                `created_utc` is unrelated to its position: upvoting a
 *                2015 post today puts a 2015 `created_utc` at rank 1.
 */
export type RedditListingOrder = "action" | "created";

/**
 * Append children newer than the cursor into `out`, returning true to signal
 * "stop paging".
 *
 * The stop rule depends on {@link RedditListingOrder}:
 *
 * For `created`-ordered listings the first child at or below the cursor
 * proves every later child is older too (the listing is sorted by the very
 * field being compared), so stopping there is correct when a caller supplies
 * a cursor. Reddit collection currently passes null to revisit every listed
 * observation.
 *
 * For `action`-ordered listings that inference is invalid, and acting on it
 * loses data. `created_utc` is NOT the sort key, so a single old item near
 * the top says nothing about what follows it. Stopping at the first such item
 * halts the walk as soon as the owner acts on something old: upvoting a 2015
 * post today puts it at rank 1, so a stop there skips later rows whose items
 * are newer than the cursor. These streams therefore always walk the full
 * listing and rely on the caller deduping by fullname (`t3_`/`t1_` ids are
 * stable), which is cheap because the walk is bounded by Reddit's own
 * end-of-listing.
 */
export function appendNewChildren(
	children: readonly RedditChild[],
	sinceEpochUtc: number | null,
	out: RedditChild[],
	order: RedditListingOrder = "created",
): boolean {
	for (const c of children) {
		const created = Number(c?.data?.created_utc ?? 0);
		if (order === "created" && sinceEpochUtc && created <= sinceEpochUtc) {
			return true;
		}
		out.push(c);
	}
	return false;
}

/**
 * Drop children already present by Reddit fullname (`t3_…`/`t1_…`), keeping
 * first-seen order. Fullnames are stable per item, so this is a safe identity
 * for the full-walk `action`-ordered streams, where the same item can appear
 * across runs and must not be double-counted. Children without a usable
 * fullname are kept rather than collapsed — dropping them would silently lose
 * data on a shape Reddit has not been observed to emit, and downstream
 * validation is the right place to judge them.
 */
export function dedupeByFullname(
	children: readonly RedditChild[],
): RedditChild[] {
	const seen = new Set<string>();
	const out: RedditChild[] = [];
	for (const c of children) {
		const name = typeof c?.data?.name === "string" ? c.data.name : "";
		if (!name) {
			out.push(c);
			continue;
		}
		if (seen.has(name)) {
			continue;
		}
		seen.add(name);
		out.push(c);
	}
	return out;
}

/** Build the `?after=…&limit=100` path segment given an endpoint and
 *  the current pagination cursor. */
export function pagePath(
	endpoint: string,
	after: string | null,
	limit = PAGE_LIMIT,
): string {
	const qs = `limit=${String(limit)}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
	return `${endpoint}?${qs}`;
}

/** Extract the `after` cursor from a listing response, normalizing
 *  empty string → null. */
export function nextAfter(
	listing: RedditListing | null | undefined,
): string | null {
	const after = listing?.data?.after;
	return after ? after : null;
}
