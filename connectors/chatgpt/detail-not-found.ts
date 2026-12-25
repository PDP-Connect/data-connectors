// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Listed conversations whose detail answered 404 or 410 in the messages pass,
// kept in the `messages` cursor as `detail_not_found`.
//
// A 404 does not fail the run, but it does not prove the conversation is gone:
// ChatGPT also answers 404 for a listed conversation transiently, or when the
// session is in another account or workspace context. Before this table the
// connector treated 404 and 410 alike (isDeletedConversationStatus), and it
// still does. The messages watermark advances past the conversation, so the
// cursor keeps a retry obligation for it and every later run fetches it again,
// whatever the watermark. The obligation ends only when a run reads the detail
// cleanly: its messages are emitted and the entry dropped. Nothing else ends
// it. A conversation that stays deleted but listed costs one detail fetch per
// run and keeps the run partial.
//
// Bounds: the cursor keeps NOT_FOUND_TRACKED_MAX owed conversations and a run
// asks for NOT_FOUND_RETRIES_PER_RUN of them, in turn. Above the first limit
// the ones at the front are dropped and the run says how many. It does not
// fail: a failed run saves nothing, so every later one would fail the same way.
//
// Pure bookkeeping; `index.ts` wires it to the detail lane and the cursor.

import type { ConversationListItem } from "./types.ts";

/** Owed conversations the cursor holds. */
export const NOT_FOUND_TRACKED_MAX = 500;

/** Owed conversations one run asks for again, those that waited longest first. */
export const NOT_FOUND_RETRIES_PER_RUN = 50;

/**
 * A run that requested the detail of at least this many first-sight
 * conversations (ones the cursor did not already owe), each counted once, and
 * got 404/410 for every one is an account or session failure, not an account
 * whose conversations were all deleted. With fewer, a few new chats that were
 * really deleted would fail every sync until another chat is added; they are
 * owed instead, so nothing is lost if the session was at fault. Retries of owed
 * conversations do not count: they stay owed either way.
 */
export const NOT_FOUND_GUARD_MIN_DETAILS = 50;

/**
 * The longest conversation id the cursor keeps. ChatGPT ids are 36-character
 * UUIDs; the bound keeps one entry small whatever the source sends.
 */
export const NOT_FOUND_ID_MAX_LENGTH = 64;

const OWED_ID = new RegExp(`^[A-Za-z0-9_:.-]{1,${NOT_FOUND_ID_MAX_LENGTH}}$`);

/**
 * What the cursor keeps: the owed conversation ids, next to retry first. A detail is
 * fetched by id alone and every emitted record key derives from the id and the
 * detail, so nothing else is stored: no title or other conversation content.
 */
export type NotFoundTable = string[];

/**
 * The stored obligations, as ids. Reads this shape and the earlier
 * `{ <id>: { n, first_seen, item } }` object, whose ids stay owed and whose
 * counters and list item (title included) are dropped. Anything else is empty.
 */
export function readNotFoundTable(value: unknown): Set<string> {
	const stored = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null
			? Object.keys(value)
			: [];
	return new Set(
		stored.filter(
			(id): id is string => typeof id === "string" && OWED_ID.test(id),
		),
	);
}

/** One run's view of the obligations: what it inherited and what it saw. */
export class DetailNotFoundTracker {
	readonly prior: ReadonlySet<string>;
	/** Ids whose detail answered 404/410 this run. */
	private readonly answered = new Set<string>();
	/** Ids whose detail this run read to a settled outcome (hydrated or unrepresentable). */
	private readonly read = new Set<string>();
	/** First-sight conversations (not owed before this run) whose detail this run requested. */
	private readonly fresh = new Set<string>();

	constructor(stored: unknown) {
		this.prior = readNotFoundTable(stored);
	}

	/** A messages-pass detail answered `status` for a conversation. */
	recordDetail(id: string, status: number): void {
		const notFound = status === 404 || status === 410;
		if (!this.prior.has(id)) {
			this.fresh.add(id);
		}
		if (notFound) {
			this.answered.add(id);
		}
	}

	/** The run read this conversation's detail to a settled outcome. */
	recordRead(id: string): void {
		this.read.add(id);
	}

	/** This run already asked for this id's detail and it answered 404/410. */
	answeredNotFound(id: string): boolean {
		return this.answered.has(id) && !this.read.has(id);
	}

	/**
	 * The owed conversations this run asks for: the next ones in turn that it
	 * has not asked for yet. `skip` removes ids the forward pass already lists.
	 */
	owed(skip: ReadonlySet<string>): ConversationListItem[] {
		return [...this.prior]
			.filter(
				(id) => !skip.has(id) && !this.answered.has(id) && !this.read.has(id),
			)
			.slice(0, NOT_FOUND_RETRIES_PER_RUN)
			.map((id) => ({ id }));
	}

	/**
	 * The table the next run inherits: every obligation this run did not read
	 * cleanly, with those it asked for at the back. `dropped` is how many the
	 * cursor cannot keep. Throws, before any messages STATE, when the run looks
	 * like a session failure.
	 */
	finish(): { table: NotFoundTable; dropped: number } {
		// Each conversation counts once, however many times this run asked for it.
		if (
			this.fresh.size >= NOT_FOUND_GUARD_MIN_DETAILS &&
			[...this.fresh].every((id) => this.answeredNotFound(id))
		) {
			throw new Error(
				`every conversation detail this run requested (${this.fresh.size}, not counting retries of earlier 404s) answered http 404 or 410; the session cannot read this account's conversations`,
			);
		}
		const waiting = [...this.prior].filter((id) => !this.answered.has(id));
		const owed = [...waiting, ...this.answered].filter(
			(id) => !this.read.has(id),
		);
		const table = owed
			.filter((id) => OWED_ID.test(id))
			.slice(-NOT_FOUND_TRACKED_MAX);
		return { table, dropped: owed.length - table.length };
	}
}
