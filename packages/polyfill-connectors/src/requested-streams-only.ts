// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a host sees of a message about a list that the sync did not ask for.
 *
 * The server ends the whole sync when a message names such a list, and so does
 * the phone. A connector reads it all the same when an asked list hangs on it:
 * the chats, for the messages. Then a chat that could not be read must still be
 * told under the messages. Else the sync looks complete and the place moves on.
 */

import { noteReportFault } from "./report-faults.ts";
import { isCollectionSkip } from "./stream-coverage.ts";

type Message = { readonly type: string };
type Fields = Record<string, unknown>;

/** These only say something to a person: without the name they are still true. */
const SPEAKS: ReadonlySet<string> = new Set([
	"PROGRESS",
	"INTERACTION",
	"ASSISTANCE",
]);
/** These are the rows, the place or a stored item of the list they name. */
const ONLY_ITS_OWN: ReadonlySet<string> = new Set([
	"RECORD",
	"BLOB",
	"STATE",
	"STREAM_EVIDENCE",
	"DETAIL_GAP_ATTEMPTED",
	"DETAIL_GAP_RECOVERED",
]);

const isCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const sizeOf = (keys: unknown): number =>
	Array.isArray(keys) ? keys.length : 0;

/** What a report counted. Without counts its keys speak. */
function countsOf(report: Fields): { considered: number; covered: number } {
	return {
		considered: isCount(report.considered)
			? report.considered
			: sizeOf(report.required_keys),
		covered: isCount(report.covered)
			? report.covered
			: sizeOf(report.hydrated_keys),
	};
}

export class RequestedStreamsOnly {
	private readonly requested: ReadonlySet<string>;
	private readonly parents: Readonly<Record<string, readonly string[]>>;
	private readonly reported = new Set<string>();
	private readonly told = new Set<string>();
	/** Asked lists of which something was not read. */
	private readonly short = new Set<string>();
	/** See `heldPlaces`. */
	private readonly places = new Map<string, Message>();

	private readonly isServer: boolean;

	/**
	 * `parents`: the lists that each list hangs on, as the manifest says.
	 * `isServer`: false for the collector on the person's computer. It does not
	 * end at the place of a list that was not asked for, and it saves a place
	 * beside a notice. So there every place goes out as sent.
	 */
	constructor(
		requested: Iterable<string>,
		parents: Readonly<Record<string, readonly string[]>> = {},
		isServer = true,
	) {
		this.requested = new Set(requested);
		this.parents = parents;
		this.isServer = isServer;
	}

	/**
	 * The asked lists that a fault of `stream` touches. Where the manifest does
	 * not say it, that is every asked list: the connector had a reason to read it.
	 * So such a fault always shows, and the sync cannot look finished.
	 *
	 * None only when `stream` hangs on an asked list: the sync asked for the
	 * chats, and what was read below them is not missed.
	 */
	touchedBy(stream: string): string[] {
		if (this.requested.has(stream)) return [stream];
		const asked = [...this.requested];
		const under = asked.filter((one) => this.hangsOn(one, stream));
		if (under.length > 0) return under;
		return asked.some((one) => this.hangsOn(stream, one)) ? [] : asked;
	}

	/** The messages that go out for this one: mostly itself, unchanged. */
	shown<T extends Message>(sent: T): T[] {
		const message = sent as unknown as Fields;
		const { stream, type } = message;
		if (type === "DONE") return [...this.heldPlaces<T>(), sent];
		if (typeof stream !== "string") return [sent];
		if (type === "DETAIL_COVERAGE")
			return this.report(sent, message, stream) as unknown as T[];
		if (this.requested.has(stream)) {
			if (
				type === "SKIP_RESULT" &&
				isCollectionSkip({ ...message, type }) &&
				!message.continuation &&
				!String(message.reason).endsWith("_deferred")
			)
				this.short.add(stream);
			const waits = this.isServer && this.hangsOnUnasked(stream);
			if (type !== "STATE" || !waits) return [sent];
			this.places.set(stream, sent);
			return [];
		}
		const { stream: _unasked, ...rest } = message;
		// A connector may name any list in a line for the person.
		if (SPEAKS.has(sent.type)) return [rest as unknown as T];
		const isNotice = type === "SKIP_RESULT" || type === "DETAIL_GAP";
		if (!(isNotice || ONLY_ITS_OWN.has(sent.type))) return [sent];
		if (type === "STATE" && !this.isServer) return [sent];
		noteReportFault(`${sent.type} about ${stream}, not asked for`);
		return (isNotice ? this.notice(message, stream) : []) as unknown as T[];
	}

	/** Also through a list between them. */
	private hangsOnUnasked(stream: string): boolean {
		return Object.values(this.parents)
			.flat()
			.some((one) => !this.requested.has(one) && this.hangsOn(stream, one));
	}

	/**
	 * The places of asked lists that hang on one that was not asked for. The
	 * server holds the place of the parent when the list is short, and here there
	 * is none. So such a place waits for the end of the sync, and goes out only
	 * when nothing was missing.
	 */
	heldPlaces<T extends Message>(): T[] {
		const places = [...this.places]
			.filter(([stream]) => !this.short.has(stream))
			.map(([, place]) => place);
		this.places.clear();
		return places as T[];
	}

	/** Says that items are missing, and keeps the place, so that they come again. */
	private shortNotice(stream: string, message: string): object {
		this.short.add(stream);
		return {
			type: "SKIP_RESULT",
			stream,
			reason: "some_items_not_read",
			message,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		};
	}

	private report(sent: Message, message: Fields, stream: string): object[] {
		const parent = message.state_stream;
		const { considered, covered } = countsOf(message);
		const isShort = covered < considered || sizeOf(message.gap_keys) > 0;
		// Each gap was sent as a message of its own, and comes again by itself.
		const isLost = considered - covered > sizeOf(message.gap_keys);
		const missing = Math.max(considered - covered, sizeOf(message.gap_keys));
		const line = `${missing} of ${considered} could not be read. A later sync tries again.`;
		if (!this.requested.has(stream)) {
			noteReportFault(`DETAIL_COVERAGE about ${stream}, not asked for`);
			// Nobody asked for these items, but what hangs on them is missing too.
			const touched = this.touchedBy(stream);
			if (isLost && touched.every((one) => this.hangsOn(one, stream)))
				return touched.map((one) => this.shortNotice(one, line));
			return isShort && touched.length > 0
				? [{ type: "PROGRESS", message: line }]
				: [];
		}
		const isParentAsked =
			typeof parent !== "string" || this.requested.has(parent);
		if (!isParentAsked)
			noteReportFault(`DETAIL_COVERAGE of ${stream} under ${parent}`);
		// The server takes the counts of such a list only under its parent.
		if (!isParentAsked && this.parents[stream]) {
			if (isLost) return [this.shortNotice(stream, line)];
			return isShort ? [{ type: "PROGRESS", stream, message: line }] : [];
		}
		const report = isParentAsked
			? sent
			: {
					type: "DETAIL_COVERAGE",
					reference_only: true,
					stream,
					state_stream: stream,
					required_keys: [],
					hydrated_keys: [],
					considered,
					covered: Math.min(covered, considered),
				};
		const key = JSON.stringify([isParentAsked ? parent : stream, stream]);
		if (!this.reported.has(key)) {
			this.reported.add(key);
			return [report];
		}
		// The server takes one report for each list and place, and has it already.
		noteReportFault(`DETAIL_COVERAGE of ${stream} twice`);
		return isShort ? [this.shortNotice(stream, line)] : [];
	}

	/** The same notice for each asked list that the fault touches. */
	private notice(message: Fields, unasked: string): object[] {
		const { continuation: _limit, stream: _unasked, ...skip } = message;
		if (message.type === "DETAIL_GAP" && message.retryable === false)
			return [
				{
					type: "PROGRESS",
					message: "One item cannot be read, now or later, so it is left out.",
				},
			];
		const { last_error: error, reason } = message;
		const why = (error as { message?: unknown } | null | undefined)?.message;
		const notice =
			message.type === "SKIP_RESULT"
				? skip
				: {
						type: "SKIP_RESULT",
						reason,
						message:
							typeof why === "string" && why.trim()
								? why
								: "One item could not be read. The next sync tries again.",
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					};
		// Each gap is one item. One notice says that some are missing.
		if (message.type === "DETAIL_GAP") {
			const key = `${unasked} ${String(reason)}`;
			if (this.told.has(key)) return [];
			this.told.add(key);
		}
		const touched = this.touchedBy(unasked);
		for (const stream of touched) this.short.add(stream);
		return touched.map((stream) => ({
			...notice,
			stream,
			// The phone moves the place on beside a reason with this ending. But the
			// place of the list that stopped is not saved, so nothing may move.
			...(typeof reason === "string" && reason.endsWith("_deferred")
				? { reason: "list_not_read_to_its_end" }
				: {}),
		}));
	}

	private hangsOn(
		list: string,
		parent: string,
		seen: ReadonlySet<string> = new Set(),
	): boolean {
		if (seen.has(list)) return false;
		const next = new Set([...seen, list]);
		return (this.parents[list] ?? []).some(
			(one) => one === parent || this.hangsOn(one, parent, next),
		);
	}
}
