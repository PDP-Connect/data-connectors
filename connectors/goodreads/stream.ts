// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a run says about one stream: its records, its deletions, its coverage,
 * the state the next run starts from, and why it stopped if it did.
 */

import { resourceSet } from "@pdpp/connector-protocol";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	buildFullScanCoverageMessage,
	createConnectorFailure,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	endedEarly,
	type OwedItems,
	owedItems,
} from "../../packages/polyfill-connectors/src/keep-the-place.ts";
import {
	moreToCome,
	placeMoved,
} from "../../packages/polyfill-connectors/src/more-to-come.ts";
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

/** Matches no real fingerprint, so a full refresh sends the record again. */
const SEND_AGAIN = "send-again";

/**
 * One requested stream.
 *
 * State is `{ user_id, fingerprints, resume }`. `fingerprints` holds one hash
 * per saved record: an unchanged record is not sent again, and an id that a
 * complete read no longer finds is deleted. `resume` is present only while a
 * long read is unfinished, and says where the next run continues.
 *
 * `user_id` is the account all of this was read from. Another account's books
 * say nothing about what is gone from this one, so state from another account,
 * or from an unnamed one, is not used: nothing is deleted, every record is
 * sent, and the read starts at the beginning.
 *
 * A run narrowed by a time range or by resources sends what it reads and
 * leaves the fingerprints alone: the runtime drops the records outside the
 * selection, so they must not look saved, and their absence is no deletion.
 */
export class StreamWriter {
	/** Records sent because they were new or changed. */
	emitted = 0;
	/** Where an unfinished read of this same selection stopped, if it did. */
	readonly resume: unknown;
	readonly stream: string;
	private readonly ctx: GoodreadsCollectContext;
	private readonly fields?: readonly string[];
	private readonly fingerprints: Map<string, string>;
	private readonly hadResume: boolean;
	private readonly narrowed: boolean;
	/** Whether this read, with the runs it continues, sends unchanged records too. */
	private refresh: boolean;
	/** Records of this read, with the runs it continues, that cannot be stored. */
	private owed: OwedItems = owedItems([]);
	private readonly selection: string;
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
		this.narrowed = Boolean(scope?.time_range) || resourceSet(scope) !== null;
		this.selection = recordFingerprint({ ...scope });
		this.tracked = ctx.collectionMode !== undefined && !this.narrowed;

		const before = objectOrEmpty(ctx.state?.[stream]);
		this.userId = userId ?? before.user_id;
		const saved = this.userId === before.user_id ? before : {};
		this.refresh = this.tracked && ctx.collectionMode === "full_refresh";
		this.fingerprints = new Map(
			Object.entries(objectOrEmpty(saved.fingerprints)).map(([id, hash]) => [
				id,
				this.refresh ? SEND_AGAIN : String(hash),
			]),
		);
		const resume = objectOrEmpty(saved.resume);
		this.hadResume = saved.resume !== undefined;
		// A full refresh sends every record again, so it continues only a
		// refresh, never a read that left unchanged records out.
		if (
			resume.selection === this.selection &&
			(!this.refresh || resume.refresh === true)
		) {
			this.resume = resume.at;
			this.refresh ||= resume.refresh === true;
			this.owed = owedItems(resume.owed);
		}
	}

	/**
	 * Send one record unless it is saved already. A record that its schema
	 * rejects is not sent: the runtime would answer with a plain skip, which
	 * costs the place of the whole list. It is noted as owed, and the next read
	 * of the whole list, which starts when this one is finished, tries it again.
	 */
	async write<T extends { id: string }>(record: T): Promise<void> {
		const data = this.project(record);
		if (!validateRecord(this.stream, data).ok) {
			this.owed.note(record.id);
			return;
		}
		this.owed.settle(record.id);
		if (this.tracked) {
			const fingerprint = recordFingerprint(data);
			if (this.fingerprints.get(record.id) === fingerprint) return;
			this.fingerprints.set(record.id, fingerprint);
		}
		this.emitted += 1;
		await this.ctx.emitRecord(this.stream, data);
	}

	/** Delete the saved records Goodreads no longer has. */
	async deleteSaved(isGone: (id: string) => boolean): Promise<void> {
		if (!this.tracked) return;
		for (const id of [...this.fingerprints.keys()].filter(isGone)) {
			this.fingerprints.delete(id);
			await this.ctx.emitRecord(this.stream, { deleted: true, id });
		}
	}

	/**
	 * The whole stream was read but for the items in `notRead`, by key, with
	 * what to tell the person. Reports those, takes back the report of each
	 * item that an earlier run could not read and this one did, and finishes.
	 */
	async finishWithout(
		considered: number,
		notRead: ReadonlyMap<string, string>,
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
		}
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
		await this.finish(considered, notRead.size);
	}

	/**
	 * The whole stream was read: `considered` records, sent or unchanged, and
	 * `notRead` items that were reported as not read.
	 *
	 * A host may replace all it has with a stream sent whole. PageShim has no
	 * saved account to compare with, so what it has may be another account's:
	 * there the counts are reported without that claim.
	 */
	async finish(considered: number, notRead = 0): Promise<void> {
		if (await this.refusesPlace()) return;
		if (!this.narrowed) {
			await this.ctx.emit(
				this.owed.size + notRead === 0 && this.ctx.collectionMode !== undefined
					? buildFullScanCoverageMessage(this.stream, considered)
					: buildDetailCoverageMessage({
							considered: considered + notRead,
							covered: considered - this.owed.size,
							hydratedKeys: [],
							requiredKeys: [],
							stateStream: this.stream,
							stream: this.stream,
						}),
			);
		}
		if (this.tracked || this.hadResume) await this.saveState();
	}

	/**
	 * End this run's part of a long read; the next run continues at `at`.
	 * `pagesRead` is how many pages of the long read this run got through.
	 */
	async pause(at: unknown, pagesRead: number): Promise<void> {
		if (await this.refusesPlace()) return;
		await this.saveState(at);
		await this.ctx.emit(
			moreToCome({
				stream: this.stream,
				reason: "goodreads_read_deferred",
				message:
					"This run ended before everything was read. The next run continues where it stopped.",
				boundary: "pages",
				positionSaved: true,
				read: pagesRead,
			}),
		);
	}

	/** Say which records cannot be stored. True: too many, so the place stays. */
	private async refusesPlace(): Promise<boolean> {
		const { size, tooMany } = this.owed;
		if (size === 0) return false;
		const message = `${size} of your Goodreads ${this.stream} had data in an unexpected form and ${size === 1 ? "was" : "were"} not copied. A later sync tries again.`;
		if (tooMany) {
			const reason = "source_unreadable";
			await emitSkip(this.ctx, this.stream, reason, message, recoveryFor(reason));
		} else {
			await this.ctx.emit({ type: "PROGRESS", stream: this.stream, message });
		}
		return tooMany;
	}

	/**
	 * Report that the stream could not be finished. Records already sent stay
	 * sent. The next run continues at `at`, or starts over without it. `cause`
	 * is the stop that led to this one, when another read's failure did.
	 *
	 * When the place moved it is saved, and the person reads why this run ended.
	 * Else they get the notice, and nothing is saved: DataConnect drops what is
	 * sent beside it.
	 */
	async stop(stop: Stop, at?: unknown, cause: Stop = stop): Promise<void> {
		if (await this.refusesPlace()) return;
		if (placeMoved(this.resume, at)) {
			await this.saveState(at);
			await endedEarly(this.ctx, {
				stream: this.stream,
				message: stop.message,
				read: this.emitted,
				phoneReason:
					this.ctx.collectionMode === undefined
						? "goodreads_read_deferred"
						: undefined,
			});
			return;
		}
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

	/** Stop before this run read anything: a saved position stays good. */
	stopBeforeReading(stop: Stop): Promise<void> {
		return this.stop(stop, this.resume);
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

	private async saveState(at?: unknown): Promise<void> {
		await this.ctx.emit({
			type: "STATE",
			stream: this.stream,
			cursor: {
				user_id: this.userId,
				...(this.fingerprints.size > 0 || this.tracked
					? { fingerprints: Object.fromEntries(this.fingerprints) }
					: {}),
				...(at === undefined
					? {}
					: {
							resume: {
								at,
								refresh: this.refresh,
								...(this.owed.size > 0 ? { owed: this.owed.toState() } : {}),
								selection: this.selection,
							},
						}),
			},
		});
	}
}
