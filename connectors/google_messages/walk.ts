// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The walk of one list over the pages of all conversations, with its saved
 * place. `messages` and `attachments` each have one.
 *
 * Each conversation saves how far it was read, as times: the newest and oldest
 * millisecond, and whether the phone said that there is no more. The order:
 * conversations with an added message, from the top until a week below the
 * newest; then the history of unfinished ones; then what failed in an earlier
 * sync; then, as far as the time lasts, from the top again every conversation
 * whose newest message is younger than a week, for read receipts, reactions,
 * edits and late downloads. An older one that has no new message is not read.
 * A read from the top goes on a few pages while the list waits for something.
 * Last, as far as the time lasts, the pages a list still owes a second look.
 */

import type {
	DetailCoverageMessage,
	RecordData,
	StreamScope,
} from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	buildDetailCoverageMessage,
	type CollectContext,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	openPlace,
	type PlaceContext,
	type PlacePart,
} from "../../packages/polyfill-connectors/src/keep-the-place.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { parseIsoInstant } from "../../packages/polyfill-connectors/src/time-range.ts";
import type { Page, Thread } from "./threads.ts";
import { PhoneFailure, type PhoneFailureReason } from "./types.ts";

/** How far back, and for how long, what can still change is read again. */
export const REREAD_MS = 7 * 24 * 60 * 60_000;
/** So many conversations in a row without an answer end the sync. */
export const FAILURES_IN_A_ROW = 3;
/** So many pages below the week, for what a read from the top waits for. */
const READ_ON_PAGES = 5;

export type Budget = Pick<RunBudget, "shouldStop">;

export interface Position {
	fingerprint: string | null;
	newest: number | null;
	/** Where the history goes on: everything from here up was read. */
	oldest: number | null;
	complete: boolean;
}

export function positionOf(
	saved: Record<string, unknown> | undefined,
): Position {
	const { fingerprint, newest, oldest, complete } = saved ?? {};
	return {
		fingerprint: typeof fingerprint === "string" ? fingerprint : null,
		newest: typeof newest === "number" ? newest : null,
		oldest: typeof oldest === "number" ? oldest : null,
		complete: complete === true,
	};
}

/** Whether a sync with this place has read the message of this time. */
export const covers = (
	{ newest, oldest, complete }: Position,
	sentMs: number,
): boolean =>
	newest !== null &&
	sentMs <= newest &&
	(complete || (oldest !== null && sentMs >= oldest));

/** Why the walk of a conversation ended early. */
export type StopReason = PhoneFailureReason | "file_store_refused";

/** The server does not take files now. */
export class FileStoreRefusal extends Error {}

export const FAILURE_WORDS: Record<StopReason, string> = {
	file_store_refused:
		"The server did not take the last files. The next sync tries again.",
	phone_not_answering: "Your phone does not answer: is it on and online?",
	rate_limited:
		"Google Messages asked to slow down. The next sync goes on from here.",
	sign_in_required: "The sign-in to Google Messages has ended.",
	source_unavailable:
		"Google Messages could not be reached. The next sync tries again.",
	source_unreadable:
		"Google Messages answered in a form this connector does not know.",
};

/** Spelled out, so each reason the connector sends can be found. */
const FAILURE_REASONS: Record<StopReason, StopReason> = {
	file_store_refused: "file_store_refused",
	phone_not_answering: "phone_not_answering",
	rate_limited: "rate_limited",
	sign_in_required: "sign_in_required",
	source_unavailable: "source_unavailable",
	source_unreadable: "source_unreadable",
};

/** The reason of a pause at this connector's own limit, by list. */
const DEFERRED_REASONS: Record<
	"attachments" | "messages",
	`${string}_deferred`
> = {
	attachments: "attachments_deferred",
	messages: "messages_deferred",
};

const retried = { action: "retry_by_runtime", retryable: true } as const;

/** Nothing was read: every asked list says why and keeps its place. */
export async function reportPhoneFailure(
	ctx: Pick<CollectContext, "emit" | "requested">,
	streams: readonly string[],
	{ reason }: PhoneFailure,
): Promise<void> {
	for (const stream of streams.filter((one) => ctx.requested.has(one)))
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: FAILURE_REASONS[reason],
			message: FAILURE_WORDS[reason],
			recovery_hint: retried,
		});
}

const UNLISTED_WORDS =
	"Some conversations could not be read. The next sync tries again.";

/**
 * Sends a list's coverage. Conversations that could not be listed make the list
 * short of them. The phone host drops the saved place of a list with a short
 * count, so there a skip that keeps the place says it.
 */
export async function emitListCoverage(
	ctx: Pick<CollectContext, "emit"> & {
		readonly collectionMode?: CollectContext["collectionMode"] | undefined;
	},
	coverage: DetailCoverageMessage,
	unlisted: number,
): Promise<void> {
	if (unlisted === 0) return ctx.emit(coverage);
	if (ctx.collectionMode !== undefined)
		return ctx.emit({
			...coverage,
			considered: (coverage.considered ?? 0) + unlisted,
		});
	await ctx.emit(coverage);
	await ctx.emit({
		type: "SKIP_RESULT",
		stream: coverage.stream,
		reason: "unlisted_conversations_deferred",
		message: UNLISTED_WORDS,
		recovery_hint: retried,
	});
}

/** One conversation in one walk. */
export class Conversation<P extends Position> {
	readonly thread: Thread;
	readonly part: PlacePart;
	readonly at: P;
	/** As the last sync saved it. */
	readonly saved: P;
	/** Something was stored that had not been. */
	added = false;
	/** A second look at old pages got further. */
	lookedAgain = false;
	/** The newest is held before this: a message that can still change. */
	private held: number | null = null;
	/** Entries handled since the last `page` of the place. */
	private handled = 0;
	leftOut = false;
	/** The time was up part way through it. */
	cut = false;
	failure: StopReason | null = null;
	stopped = false;
	/** Unreadable entries of this sync so far. */
	private broken = 0;

	constructor(thread: Thread, part: PlacePart, at: P) {
		this.thread = thread;
		this.part = part;
		this.at = at;
		this.saved = { ...at };
	}

	async take(
		record: RecordData,
		isNew?: (record: RecordData) => boolean,
	): Promise<void> {
		this.handled += 1;
		if ((await this.part.take(record, isNew)) === "sent") this.added = true;
	}

	/** An entry of which nothing is sent, and which stays as it is stored. */
	known(id: string): void {
		this.handled += 1;
		this.part.pass(id, "known");
	}

	/**
	 * Entries without an id of their own. They are numbered in the order met, and
	 * not by where their page ends, so one broken message counts once and not
	 * once a sync.
	 */
	unreadable(count: number): void {
		for (let index = 0; index < count; index++) {
			this.handled += 1;
			this.part.pass(
				`unreadable:${this.thread.id}:${this.broken++}`,
				"unreadable",
			);
		}
	}

	holdBefore(sentMs: number): void {
		this.held = Math.min(this.held ?? sentMs, sentMs);
	}

	endPage(): void {
		if (this.handled > 0) this.part.page(this.handled);
		this.handled = 0;
	}

	get moved(): boolean {
		const { newest, oldest, complete } = this.saved;
		return (
			this.added ||
			this.lookedAgain ||
			this.at.newest !== newest ||
			this.at.oldest !== oldest ||
			this.at.complete !== complete
		);
	}

	/** What is saved: never past a message that can still change. */
	position(): P {
		if (this.held === null || this.at.newest === null) return this.at;
		return {
			...this.at,
			newest: Math.min(this.at.newest, this.held - 1),
			fingerprint: null,
		};
	}
}

export interface WalkOptions<P extends Position> {
	readonly ctx: PlaceContext & { readonly state?: Record<string, unknown> };
	readonly stream: "attachments" | "messages";
	readonly names: { readonly one: string; readonly many: string };
	readonly validate: (
		stream: string,
		record: RecordData,
	) => { readonly ok: boolean };
	readonly budget: Budget;
	readonly now: () => number;
	readonly threads: readonly Thread[];
	/** Conversations that could not be read out of the list: in no thread. */
	readonly unlisted: number;
	/**
	 * The saved fields, or those of a conversation not read yet. `last` is what
	 * was saved, also when a full read begins and `saved` is left aside.
	 */
	readonly position: (
		saved: Record<string, unknown> | undefined,
		last: Record<string, unknown> | undefined,
	) => P;
	/** Something read waits for what may be further down. */
	readonly isWaiting?: (conversation: Conversation<P>) => boolean;
	readonly read: (thread: Thread, beforeMs: number | null) => Promise<Page>;
	/**
	 * "cut": the time was up part way, so the page is not passed. `only` is set
	 * when the page is read again for what failed at that time.
	 */
	readonly handle: (
		conversation: Conversation<P>,
		page: Page,
		only: number | null,
	) => Promise<"cut" | "done">;
	/** After the last page of a conversation, also a conversation cut short. */
	readonly finish?: (conversation: Conversation<P>) => Promise<void>;
	/** What one more sync brings: "More messages come with the next sync." */
	readonly moreWords: string;
	/** Old pages to look at once more, after all else. */
	readonly secondLook?: {
		/** Where the next of them begins, or null when none is owed. */
		readonly next: (conversation: Conversation<P>) => number | null;
		/** As `handle`; a page that is done moves `next` on. */
		readonly handle: (
			conversation: Conversation<P>,
			page: Page,
		) => Promise<"cut" | "done">;
	};
	/** Times to read again for something that failed in an earlier sync. */
	readonly retries?: (conversation: Conversation<P>) => readonly number[];
	/** Whether the sync has a record already, so that a failure keeps something. */
	readonly isAnythingRead: () => boolean;
	/** True: there is nothing of this stream in the conversation. */
	readonly isEmpty?: (thread: Thread) => boolean;
}

/** A date of the scope, in milliseconds. */
function bound(value: string | undefined): number | null {
	const instant = parseIsoInstant(value);
	return instant
		? instant.second + Number(instant.fraction.slice(0, 3).padEnd(3, "0"))
		: null;
}

class Walk<P extends Position> {
	private readonly options: WalkOptions<P>;
	private readonly since: number | null;
	private readonly until: number | null;
	private requests = 0;
	private inARow = 0;
	/** The time is up and something is left to read. */
	cut = false;
	/** The phone or Google stopped answering. */
	stopped = false;

	constructor(options: WalkOptions<P>, scope: StreamScope | undefined) {
		this.options = options;
		this.since = bound(scope?.time_range?.since);
		this.until = bound(scope?.time_range?.until);
	}

	get isOver(): boolean {
		return this.cut || this.stopped;
	}

	/** Each walk asks at least once, so that a sync always gets somewhere. */
	isTimeUp(): boolean {
		return this.requests > 0 && this.options.budget.shouldStop();
	}

	private async page(
		conversation: Conversation<P>,
		beforeMs: number | null,
	): Promise<Page | null> {
		if (this.isTimeUp()) {
			this.cut = true;
			return null;
		}
		return this.handled(conversation, beforeMs, null);
	}

	/** One page of the second look. */
	async lookAgain(
		conversation: Conversation<P>,
		beforeMs: number,
	): Promise<void> {
		const { secondLook } = this.options;
		if (!secondLook) return;
		if (this.isTimeUp()) this.cut = true;
		else
			await this.handled(conversation, beforeMs, null, (one, page) =>
				secondLook.handle(one, page),
			);
	}

	private async handled(
		conversation: Conversation<P>,
		beforeMs: number | null,
		only: number | null,
		handle: (
			conversation: Conversation<P>,
			page: Page,
		) => Promise<"cut" | "done"> = (one, page) =>
			this.options.handle(one, page, only),
	): Promise<Page | null> {
		this.requests += 1;
		const page = await this.options.read(conversation.thread, beforeMs);
		this.inARow = 0;
		if ((await handle(conversation, page)) === "cut") {
			this.cut = true;
			conversation.cut = true;
			return null;
		}
		return page;
	}

	/** The page of a time at which something failed before. */
	async again(conversation: Conversation<P>, sentMs: number): Promise<void> {
		if (this.isTimeUp()) this.cut = true;
		else await this.handled(conversation, sentMs + 1, sentMs);
	}

	/** Below the start date nothing more is read. */
	private reachesSince(next: number | null): boolean {
		return this.since !== null && next !== null && next < this.since;
	}

	/** The first page, or all that is new. */
	async top(conversation: Conversation<P>): Promise<void> {
		const { at, thread } = conversation;
		if (this.until !== null) conversation.leftOut = true;
		if (at.newest === null) {
			const page = await this.page(conversation, this.until);
			if (page) this.older(conversation, page);
			return;
		}
		const floor = at.newest - REREAD_MS;
		let before = this.until;
		let newest = at.newest;
		let readOn = 0;
		do {
			const page = await this.page(conversation, before);
			if (!page) return;
			newest = Math.max(newest, page.newestMs ?? newest);
			before = page.next;
		} while (
			before !== null &&
			!this.reachesSince(before) &&
			(before >= floor ||
				(this.options.isWaiting?.(conversation) === true &&
					readOn++ < READ_ON_PAGES))
		);
		at.newest = newest;
		at.fingerprint = thread.fingerprint;
		if (this.reachesSince(before)) conversation.leftOut = true;
		if (before === null || this.reachesSince(before)) at.complete = true;
		else if (!at.complete) at.oldest = Math.min(at.oldest ?? before, before);
	}

	private older(conversation: Conversation<P>, page: Page): void {
		const { at, thread } = conversation;
		if (at.newest === null) {
			at.newest = page.newestMs;
			at.fingerprint = thread.fingerprint;
		}
		if (page.next !== null) at.oldest = page.next;
		at.complete = page.next === null || this.reachesSince(page.next);
		if (this.reachesSince(page.next)) conversation.leftOut = true;
	}

	/** The next older page. */
	async history(conversation: Conversation<P>): Promise<void> {
		const page = await this.page(conversation, conversation.at.oldest);
		if (page) this.older(conversation, page);
	}

	/** Runs one step; a failure ends the conversation, three end the walk. */
	async attempt(
		conversation: Conversation<P>,
		step: () => Promise<void>,
	): Promise<void> {
		try {
			await step();
		} catch (error) {
			let reason: StopReason;
			if (error instanceof PhoneFailure) reason = error.reason;
			else if (error instanceof FileStoreRefusal) reason = "file_store_refused";
			else throw error;
			// An ended sign-in with nothing read is an auth failure; after that it
			// ends the walk, and what was read stays.
			const signedOut = reason === "sign_in_required";
			if (signedOut && !this.options.isAnythingRead()) throw error;
			conversation.failure = reason;
			// What cannot be decoded was still answered: others may be read.
			this.inARow = reason === "source_unreadable" ? 0 : this.inARow + 1;
			connectorDiagnostic("google_messages", "conversation_failed", {
				stream: this.options.stream,
				reason,
			});
			if (
				this.inARow >= FAILURES_IN_A_ROW ||
				reason === "rate_limited" ||
				signedOut ||
				conversation.stopped
			) {
				conversation.stopped = true;
				this.stopped = true;
			}
		}
	}
}

async function close<P extends Position>(
	options: WalkOptions<P>,
	walk: Walk<P>,
	opened: readonly Conversation<P>[],
): Promise<void> {
	const { ctx, stream, moreWords } = options;
	const isUnfinished = (one: Conversation<P>) => !one.at.complete && one.moved;
	const limited = new Set(
		opened.filter(
			(one) => !one.failure && (isUnfinished(one) || (one.cut && one.moved)),
		),
	);
	const owing = opened.filter(
		(one) => !one.failure && (options.secondLook?.next(one) ?? null) !== null,
	);
	// Something was not even begun, or a second look is not at its end: one that
	// got somewhere says so, or else one that owes.
	if ((walk.cut || owing.length > 0) && limited.size === 0 && !walk.stopped) {
		const last =
			opened.filter((one) => !one.failure && one.moved).at(-1) ?? owing[0];
		if (last) limited.add(last);
	}
	for (const one of opened) {
		await options.finish?.(one);
		one.endPage();
		const result = {
			at: one.position(),
			fresh: one.part.needsFullRead,
			leftOut: one.leftOut,
			moved: one.moved,
		};
		const { failure } = one;
		if (failure) {
			const message = FAILURE_WORDS[failure];
			one.part.done({
				...result,
				end: one.stopped ? "stopped" : "refused",
				why: {
					message,
					notice: () =>
						ctx.emit({
							type: "SKIP_RESULT",
							stream,
							reason: FAILURE_REASONS[failure],
							message,
							recovery_hint: retried,
						}),
				},
			});
		} else if (limited.has(one))
			one.part.done({
				...result,
				end: "limit",
				why: {
					message: moreWords,
					notice: () =>
						ctx.emit({
							type: "SKIP_RESULT",
							stream,
							reason: DEFERRED_REASONS[stream],
							message: moreWords,
							recovery_hint: retried,
						}),
				},
			});
		else one.part.done({ ...result, end: "whole" });
	}
}

export async function walkConversations<P extends Position>(
	options: WalkOptions<P>,
): Promise<void> {
	const { ctx, stream, threads, unlisted } = options;
	// No conversations: nothing to read, and no place to keep.
	if (threads.length === 0) {
		await emitListCoverage(
			ctx,
			buildDetailCoverageMessage({
				stream,
				stateStream: stream,
				requiredKeys: [],
				hydratedKeys: [],
				considered: 0,
				covered: 0,
			}),
			unlisted,
		);
		return;
	}
	// The place knows the conversations listed; the coverage counts all.
	const emit: PlaceContext["emit"] = (message) =>
		message.type === "DETAIL_COVERAGE"
			? emitListCoverage(ctx, message, unlisted)
			: ctx.emit(message);
	const place = openPlace(
		{ ...ctx, emit },
		{
			stream,
			names: options.names,
			deferredReason: DEFERRED_REASONS[stream],
			timeField: { field: "sent_at", format: "date-time" },
			validate: options.validate,
			unreadable: (message) =>
				ctx.emit({
					type: "SKIP_RESULT",
					stream,
					reason: "source_unreadable",
					message,
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				}),
		},
	);
	const saved: Record<string, { fingerprint?: unknown }> =
		(ctx.state?.[stream] as Record<string, object> | undefined) ?? {};
	const isChanged = (thread: Thread) =>
		saved[thread.id]?.fingerprint !== thread.fingerprint;
	// `sort` keeps the newest first among equals.
	const ordered = [...threads].sort(
		(a, b) => Number(isChanged(b)) - Number(isChanged(a)),
	);
	const walk = new Walk(options, ctx.requested.get(stream));
	const opened: Conversation<P>[] = [];
	const failedBefore: [Conversation<P>, readonly number[]][] = [];
	const recent: Conversation<P>[] = [];
	for (const thread of ordered) {
		if (walk.isTimeUp()) walk.cut = true;
		if (walk.isOver) break;
		const part = place.part(thread.id);
		const conversation = new Conversation(
			thread,
			part,
			options.position(part.needsFullRead ? undefined : part.at, part.at),
		);
		opened.push(conversation);
		failedBefore.push([conversation, options.retries?.(conversation) ?? []]);
		const { at } = conversation;
		if (options.isEmpty?.(thread)) {
			at.newest = thread.conversation.lastMessageMs;
			at.fingerprint = thread.fingerprint;
			at.complete = true;
			continue;
		}
		if (
			at.fingerprint !== thread.fingerprint ||
			(at.newest === null && !at.complete)
		)
			await walk.attempt(conversation, () => walk.top(conversation));
		else if (
			at.newest !== null &&
			options.now() - (thread.conversation.lastMessageMs ?? 0) < REREAD_MS
		)
			recent.push(conversation);
	}
	for (const conversation of opened) {
		while (
			!(walk.isOver || conversation.failure) &&
			!conversation.at.complete &&
			// A conversation whose first page failed to move waits for the next sync.
			conversation.at.oldest !== null
		)
			await walk.attempt(conversation, () => walk.history(conversation));
	}
	for (const [conversation, times] of failedBefore)
		for (const sentMs of times) {
			if (walk.isOver || conversation.failure) break;
			await walk.attempt(conversation, () => walk.again(conversation, sentMs));
		}
	for (const conversation of recent) {
		// All is read already: a time that is up here leaves nothing owed.
		if (walk.isOver || walk.isTimeUp()) break;
		if (!conversation.failure)
			await walk.attempt(conversation, () => walk.top(conversation));
	}
	for (const conversation of opened) {
		const next = () => options.secondLook?.next(conversation) ?? null;
		for (let from = next(); from !== null; from = next()) {
			if (walk.isOver || conversation.failure) break;
			await walk.attempt(conversation, () =>
				walk.lookAgain(conversation, from),
			);
		}
	}
	await close(options, walk, opened);
	await place.close();
}
