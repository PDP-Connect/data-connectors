// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a run says about one stream: its records, its deletions, its coverage,
 * the state the next run starts from, and why it stopped if it did.
 */

import { resourceSet } from "@pdpp/connector-protocol";
import {
	type BrowserCollectContext,
	createConnectorFailure,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type Done,
	openPlace,
	type PlacePart,
	type Why,
} from "../../packages/polyfill-connectors/src/keep-the-place.ts";
import { placeMoved } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import type { FetchOutcome, FetchPage, GoodreadsHttp } from "./fetcher.ts";
import { validateRecord } from "./schemas.ts";

export const BOOKS = "books";
export const SHELVES = "shelves";
export const PROFILE = "account_profile";
export const SUMMARY = "usage_summary";
export const HIGHLIGHTS = "highlights";

/**
 * The part of the collect context this connector uses. Structural, so the
 * desktop runtime and the PageShim runtime both satisfy it.
 */
export interface GoodreadsCollectContext {
	/**
	 * Set by the desktop runtime on every run. PageShim leaves it out: it
	 * accepts no deletion records and keeps no state of a finished read, so
	 * there every record is sent every time and nothing is ever removed.
	 */
	collectionMode?: BrowserCollectContext["collectionMode"];
	/** Items that earlier runs reported as not read. A phone stores none. */
	detailGaps?: BrowserCollectContext["detailGaps"];
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	itemNotRead?: BrowserCollectContext["itemNotRead"];
	page: FetchPage;
	progress?: BrowserCollectContext["progress"];
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
	requested: BrowserCollectContext["requested"];
	state?: Record<string, unknown>;
}

/** What every part of a run needs once the signed-in account is known. */
export interface GoodreadsRun {
	budget: Pick<RunBudget, "shouldStop">;
	ctx: GoodreadsCollectContext;
	/** Goodreads ended this sync: nothing more is asked of it. */
	ended: SyncEnd | null;
	get: (path: string, label: string) => Promise<FetchOutcome>;
	http: GoodreadsHttp;
	userId: string;
}

/**
 * Why a stream stopped. Spelled out here, and not taken from `FetchOutcome`,
 * so the repository can check that the manifest explains each one.
 */
type StopReason =
	| "bot_challenge"
	| "collection_interrupted"
	| "listing_incomplete"
	| "rate_limited"
	| "shelf_list_incomplete"
	| "sign_in_required"
	| "source_unreadable";

export interface Stop {
	message: string;
	reason: StopReason;
}

/** A stop with which Goodreads ended the whole sync, and not only one page. */
export interface SyncEnd extends Stop {
	reason: "bot_challenge" | "rate_limited" | "sign_in_required";
}

export const endsSync = <T extends Stop>(stop: T): stop is T & SyncEnd =>
	stop.reason === "bot_challenge" ||
	stop.reason === "rate_limited" ||
	stop.reason === "sign_in_required";

/** A stop because Goodreads answered with something this connector cannot read. */
export const siteChanged = (message: string): Stop => ({
	message: `${message} Goodreads may have changed its site.`,
	reason: "source_unreadable",
});

/** A stop because the account changed while it was being read. */
export const readAgain = (message: string): Stop => ({
	message: `${message} Something may have changed while it was being read. Run collection again.`,
	reason: "collection_interrupted",
});

interface Recovery {
	action:
		| "manual_action_required"
		| "retry_by_runtime"
		| "retry_on_connector_upgrade";
	retryable: boolean;
}

/**
 * Who acts after a stop. `retryable` says whether a later run can succeed
 * without a connector change. The branches return literals so the repository's
 * static hint check can read them.
 */
function recoveryFor(reason: StopReason): Recovery {
	switch (reason) {
		case "bot_challenge":
			return { action: "manual_action_required", retryable: true };
		case "source_unreadable":
			return { action: "retry_on_connector_upgrade", retryable: false };
		default:
			return { action: "retry_by_runtime", retryable: true };
	}
}

/** Report a stop to the person and to the runtime. */
async function emitSkip(
	ctx: GoodreadsCollectContext,
	stream: string,
	reason: StopReason,
	message: string,
	recovery: Recovery,
): Promise<void> {
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		message,
		recovery_hint: recovery,
	});
}

export const isRetryable = (stop: Stop): boolean =>
	recoveryFor(stop.reason).retryable;

/**
 * The keys kept whatever consent selects: each stream's required keys, and
 * for books the consent time field, which the runtime reads after projection.
 */
const KEPT_KEYS: Record<string, readonly string[]> = {
	[BOOKS]: ["id", "book_id", "added_at"],
	[HIGHLIGHTS]: ["id", "book_id"],
	[PROFILE]: ["id"],
	[SHELVES]: ["id", "name", "exclusive"],
	[SUMMARY]: ["id"],
};

const objectOrEmpty = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

/** What the person calls the records of each stream. */
const NAMES: Record<string, { one: string; many: string }> = {
	[BOOKS]: { one: "Goodreads book", many: "Goodreads books" },
	[HIGHLIGHTS]: {
		one: "Goodreads highlight or notes page",
		many: "Goodreads highlights or notes pages",
	},
	[PROFILE]: { one: "Goodreads profile", many: "Goodreads profiles" },
	[SHELVES]: { one: "Goodreads shelf", many: "Goodreads shelves" },
	[SUMMARY]: { one: "Goodreads summary", many: "Goodreads summaries" },
};

/** Nothing to go on from: the next run begins at the start of the list. */
export const START_OVER = null;

/**
 * One requested stream.
 *
 * State is `{ user_id, fingerprints, resume, place }`. `fingerprints` holds one
 * hash per saved record: an unchanged record is not sent again, and an id that a
 * complete read no longer finds is deleted. `resume` is present only while a
 * long read is unfinished, and says where the next run continues. `place` is
 * what keep-the-place.ts notes: under which limits the read ran, and what could
 * not be read.
 *
 * `user_id` is the account all of this was read from. Another account's books
 * say nothing about what is gone from this one, so state from another account,
 * or from an unnamed one, is not used: nothing is deleted, every record is
 * sent, and the read starts at the beginning.
 *
 * Every run reads the list from its start, or goes on with an unfinished read,
 * also under other limits. A run narrowed by a time range or by resources sends
 * what it reads and leaves the fingerprints alone: what it does not see is no
 * deletion.
 */
export class StreamWriter {
	/** Records sent because they were new or changed. */
	emitted = 0;
	/** Where an unfinished read stopped, if it did. */
	resume: unknown;
	readonly stream: string;
	private readonly ctx: GoodreadsCollectContext;
	private readonly fields?: readonly string[];
	private readonly fingerprints: Map<string, string>;
	/** The chosen fields, for a read that is only good for the same ones. */
	private readonly fieldsKey: string;
	private readonly narrowed: boolean;
	private readonly part: PlacePart;
	private readonly place: ReturnType<typeof openPlace>;
	private readonly savedResume: unknown;
	private readonly tracked: boolean;
	private readonly userId: unknown;

	/** Without `userId` the account is not known, and saved state is kept. */
	constructor(ctx: GoodreadsCollectContext, stream: string, userId?: string) {
		this.ctx = ctx;
		this.stream = stream;
		const scope = ctx.requested.get(stream);
		const fields: unknown = scope?.fields;
		if (Array.isArray(fields) && fields.length > 0) {
			this.fields = fields.map(String);
		}
		this.fieldsKey = recordFingerprint({ fields: this.fields ?? null });
		this.narrowed = Boolean(scope?.time_range) || resourceSet(scope) !== null;
		this.tracked = ctx.collectionMode !== undefined && !this.narrowed;

		const before = objectOrEmpty(ctx.state?.[stream]);
		this.userId = userId ?? before.user_id;
		const isSame = this.userId === before.user_id;
		this.place = openPlace(isSame ? ctx : { ...ctx, state: {} }, {
			deferredReason: "goodreads_read_deferred",
			names: NAMES[stream] ?? { one: stream, many: stream },
			stream,
			...(stream === BOOKS
				? { timeField: { field: "added_at", format: "date-time" } }
				: {}),
			unreadable: (message) => {
				const reason = "source_unreadable";
				return emitSkip(ctx, stream, reason, message, recoveryFor(reason));
			},
			validate: validateRecord,
		});
		this.part = this.place.part();
		const at = this.part.at ?? {};
		this.fingerprints = new Map(
			Object.entries(objectOrEmpty(at.fingerprints)).map(([id, hash]) => [
				id,
				String(hash),
			]),
		);
		const resume = objectOrEmpty(at.resume);
		this.savedResume = resume.at;
		// What was sent with other fields must be sent again.
		this.resume =
			this.part.needsFullRead || resume.fields !== this.fieldsKey
				? undefined
				: resume.at;
	}

	/** The unfinished read is of no use, so this run reads from the start. */
	startOver(): void {
		this.resume = undefined;
	}

	/**
	 * Send one record unless it is saved already. A record that its schema
	 * rejects is not sent: the runtime would answer with a plain skip, which
	 * costs the place of the whole list. The next read of the whole list, which
	 * starts when this one is finished, tries it again.
	 */
	async write<T extends { id: string }>(record: T): Promise<void> {
		const taken = await this.part.take(this.project(record), (data) => {
			if (!this.tracked) return true;
			const fingerprint = recordFingerprint(data);
			if (this.fingerprints.get(record.id) === fingerprint) return false;
			this.fingerprints.set(record.id, fingerprint);
			return true;
		});
		if (taken === "sent") this.emitted += 1;
	}

	/** A record that an earlier run of this read sent, and that is the same. */
	known(id: string): void {
		this.part.pass(id, "known");
	}

	/** Goodreads listed so many records since the last call. */
	page(listed: number): void {
		this.part.page(listed);
	}

	/** Delete the saved records Goodreads no longer has. */
	deleteSaved(isGone: (id: string) => boolean): void {
		if (!this.tracked) return;
		const gone = [...this.fingerprints.keys()].filter(isGone);
		for (const id of gone) {
			this.fingerprints.delete(id);
			this.part.remove({ deleted: true, id });
		}
		this.part.page(gone.length);
	}

	/**
	 * The whole stream was read but for the items in `notRead`, by key, with
	 * what to tell the person. Reports those, takes back the report of each
	 * item that an earlier run could not read and this one did, and finishes.
	 */
	async finishWithout(
		notRead: ReadonlyMap<string, string>,
		showsWhatIsGone: boolean,
	): Promise<void> {
		for (const [recordKey, message] of notRead) {
			if (!this.ctx.itemNotRead) {
				throw createConnectorFailure(
					"goodreads_item_failure_unreported",
					`${this.stream}: ${message}`,
				);
			}
			await this.ctx.itemNotRead({
				stream: this.stream,
				recordKey,
				// The reason that every server stores; the next full read tries again.
				reason: "temporary_unavailable",
				message,
				locator: { kind: "goodreads.notes_page", book_id: recordKey },
				otherwise: {
					reason: "highlights_book_unreadable",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				},
			});
			this.part.pass(recordKey, "unreadable");
		}
		this.part.page(notRead.size);
		// A narrowed run may have left records of the item out.
		for (const gap of this.narrowed ? [] : (this.ctx.detailGaps ?? [])) {
			const key = String(gap.record_key);
			if (gap.stream !== this.stream || notRead.has(key)) continue;
			await this.ctx.emit({
				type: "DETAIL_GAP_RECOVERED",
				stream: this.stream,
				record_key: key,
				gap_id: gap.gap_id,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
				reference_only: true,
			});
		}
		await this.finish(showsWhatIsGone);
	}

	/**
	 * The whole stream was read. A host may replace all it has with a stream that
	 * one run read whole. PageShim has no saved account to compare with, so what
	 * it has may be another account's: there that is not claimed. Nor is it when
	 * the list does not show what is gone.
	 */
	async finish(showsWhatIsGone = true): Promise<void> {
		await this.close(START_OVER, {
			end: "whole",
			moved: this.emitted > 0,
			wholeList: this.tracked && this.isFresh && showsWhatIsGone,
		});
	}

	/** End this run's part of a long read; the next run continues at `at`. */
	async pause(at: unknown): Promise<void> {
		const message =
			"This run ended before everything was read. The next run continues where it stopped.";
		await this.close(at, {
			end: "limit",
			moved: placeMoved(this.savedResume, at),
			why: {
				message,
				notice: () =>
					this.ctx.emit({
						type: "SKIP_RESULT",
						stream: this.stream,
						reason: "goodreads_read_deferred",
						message,
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					}),
			},
		});
	}

	/**
	 * Report that the stream could not be finished. Records already sent stay
	 * sent. The next run continues at `at`, or where this one began without it.
	 * `cause` is the stop that led to this one, when another read's failure did.
	 *
	 * When the place moved it is saved, and the person reads why this run ended.
	 * Else they get the notice, and nothing is saved: DataConnect drops what is
	 * sent beside it.
	 */
	async stop(
		stop: Stop,
		at: unknown = this.savedResume,
		cause: Stop = stop,
	): Promise<void> {
		await this.close(at, {
			end: endsSync(cause) ? "stopped" : "refused",
			moved: placeMoved(this.savedResume, at),
			why: { message: stop.message, notice: () => this.fail(stop, cause) },
		});
	}

	/** Stop before this run read anything: a saved position stays good. */
	stopBeforeReading(stop: Stop): Promise<void> {
		return this.stop(stop);
	}

	private get isFresh(): boolean {
		return this.resume === undefined;
	}

	private async close(
		at: unknown,
		end: Pick<Done, "moved" | "wholeList"> &
			({ end: "whole" } | { end: "limit" | "refused" | "stopped"; why: Why }),
	): Promise<void> {
		this.part.done({
			...end,
			at: {
				user_id: this.userId,
				...(this.tracked || this.fingerprints.size > 0
					? { fingerprints: Object.fromEntries(this.fingerprints) }
					: {}),
				...(at === undefined || at === START_OVER
					? {}
					: { resume: { at, fields: this.fieldsKey } }),
			},
			fresh: this.isFresh,
		});
		await this.place.close();
	}

	/** The list was not read, and the place did not move. */
	private async fail(stop: Stop, cause: Stop): Promise<void> {
		if (!this.ctx.reportStreamFailure) {
			// Without the hook the run would end as succeeded, minus a stream.
			throw createConnectorFailure(
				"goodreads_stream_failure_unreported",
				`${this.stream}: ${stop.message}`,
			);
		}
		const recovery = recoveryFor(cause.reason);
		await emitSkip(this.ctx, this.stream, stop.reason, stop.message, recovery);
		await this.ctx.reportStreamFailure(this.stream, stop.message, {
			recoveryHint: recovery,
			retryable: recovery.retryable,
		});
	}

	/** Only the fields consent selected, so a dropped one leaves no trace. */
	private project(record: { id: string }): Record<string, unknown> {
		if (!this.fields) return { ...record };
		const keep = new Set([
			...(KEPT_KEYS[this.stream] ?? ["id"]),
			...this.fields,
		]);
		return Object.fromEntries(
			Object.entries(record).filter(([key]) => keep.has(key)),
		);
	}
}
