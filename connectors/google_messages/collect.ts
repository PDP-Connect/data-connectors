// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One sync, against the `Phone`: the conversations of all three folders, from
 * them the participants and the account, then the messages, then their files.
 */

import type { RecordData } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	buildDetailCoverageMessage,
	type CollectContext,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { ReferenceBlobUploadFn } from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import { collectAttachments } from "./attachments.ts";
import { assignIds, knownRows, type SavedRows } from "./identity.ts";
import {
	accountProfileRecord,
	conversationRecord,
	DRAFT_STATUS,
	isStillChanging,
	messageRecord,
	participantRecord,
	participantsById,
} from "./records.ts";
import { validateRecord } from "./schemas.ts";
import {
	newestFirst,
	Pages,
	type Read,
	type Thread,
	threadsOf,
} from "./threads.ts";
import {
	type Folder,
	type Phone,
	PhoneFailure,
	type SourceConversation,
} from "./types.ts";
import {
	type Budget,
	type Conversation,
	covers,
	emitListCoverage,
	type Position,
	positionOf,
	REREAD_MS,
	reportPhoneFailure,
	walkConversations,
} from "./walk.ts";

export const STREAMS = [
	"account_profile",
	"participants",
	"conversations",
	"messages",
	"attachments",
] as const;

const FOLDERS: readonly Folder[] = ["inbox", "archive", "spam_and_blocked"];

export type GoogleMessagesContext = Pick<
	CollectContext,
	"emit" | "emitRecord" | "requested"
> &
	Partial<
		Pick<
			CollectContext,
			"collectionMode" | "isRecordSelected" | "progress" | "state"
		>
	>;

export interface CollectDependencies {
	readonly phone: Phone;
	readonly budget?: Budget;
	readonly now?: () => number;
	/** Null when the host gave no way to store files. */
	readonly upload: ReferenceBlobUploadFn | null;
	/** The largest file that the server takes. */
	readonly maxFileBytes: number;
}

interface MessagePosition extends Position {
	/** Whether a page so far held a file. */
	files: boolean;
	/** The phone itself said that there is nothing older, with no end date. */
	fromStart: boolean;
	/**
	 * What each reply of the week that is read again was sent with, by record id:
	 * so it is sent whole also when its target is not on the pages read.
	 */
	replies: Record<string, string | null>;
}

function messagePosition(
	saved: Record<string, unknown> | undefined,
): MessagePosition {
	return {
		...positionOf(saved),
		files: saved?.files === true,
		fromStart: saved?.fromStart === true,
		replies: { ...(saved?.replies as MessagePosition["replies"] | undefined) },
	};
}

/** Without the replies below the week that is read again. */
function recentReplies({
	newest,
	replies,
}: MessagePosition): MessagePosition["replies"] {
	return Object.fromEntries(
		Object.entries(replies).filter(
			// A message id holds its time: `m_<ms>_<hash>`.
			([id]) =>
				newest === null || Number(id.split("_")[1]) >= newest - REREAD_MS,
		),
	);
}

export async function collect(
	ctx: GoogleMessagesContext,
	dependencies: CollectDependencies,
): Promise<void> {
	if (!STREAMS.some((stream) => ctx.requested.has(stream))) return;
	await ctx.progress?.("Reading your conversations");
	const listed: SourceConversation[] = [];
	let unreadable = 0;
	try {
		for (const folder of FOLDERS) {
			const answer = await dependencies.phone.listConversations(folder);
			listed.push(...answer.conversations);
			unreadable += answer.unreadable;
		}
	} catch (error) {
		if (!(error instanceof PhoneFailure) || error.reason === "sign_in_required")
			throw error;
		await reportPhoneFailure(ctx, STREAMS, error);
		return;
	}
	const { phoneId } = dependencies.phone;
	const rows = assignIds(listed, knownRows(ctx.state?.conversations, phoneId));
	const threads = threadsOf(listed, rows);
	let stored = 0;
	const emitRecord: GoogleMessagesContext["emitRecord"] = async (
		stream,
		record,
	) => {
		stored += 1;
		await ctx.emitRecord(stream, record);
	};
	const isAnythingRead = () => stored > 0;
	const people = participantsById(newestFirst(listed));
	connectorDiagnostic("google_messages", "conversations", {
		listed: listed.length,
		stored: threads.length,
		unreadable,
	});

	const emitList = async (
		stream: string,
		records: readonly RecordData[],
		missed: number,
	) => {
		if (!ctx.requested.has(stream)) return;
		for (const record of records) await emitRecord(stream, record);
		await emitListCoverage(
			ctx,
			buildDetailCoverageMessage({
				stream,
				stateStream: stream,
				requiredKeys: [],
				hydratedKeys: [],
				considered: records.length,
				covered: records.length,
			}),
			missed,
		);
	};
	await emitList(
		"conversations",
		threads.map((one) =>
			conversationRecord(one.id, one.conversation, one.participants.values()),
		),
		unreadable,
	);
	if (ctx.requested.has("conversations")) {
		const cursor: SavedRows = { v: 1, phone: phoneId, rows };
		await ctx.emit({ type: "STATE", stream: "conversations", cursor });
	}
	await emitList(
		"participants",
		[...people.values()].map(participantRecord),
		unreadable,
	);
	if (ctx.requested.has("account_profile"))
		await emitRecord("account_profile", accountProfileRecord(people.values()));

	const pages = new Pages(dependencies.phone);
	const budget = dependencies.budget ?? startRunWallClockBudget();
	const now = dependencies.now ?? Date.now;
	/** What the messages walk now knows about each conversation. */
	const known = new Map<string, MessagePosition>();
	const context = { ...ctx, emitRecord, state: ctx.state ?? {} };
	if (ctx.requested.has("messages")) {
		await ctx.progress?.("Reading your messages");
		await collectMessages(context, {
			pages,
			threads,
			budget,
			now,
			known,
			isAnythingRead,
			unlisted: unreadable,
		});
	}
	if (ctx.requested.has("attachments")) {
		await ctx.progress?.("Adding your photos, videos and files");
		const saved = context.state.messages as
			| Record<string, Record<string, unknown>>
			| undefined;
		// A date on the messages may have left a file unseen.
		const isWholeRead = !ctx.requested.get("messages")?.time_range;
		await collectAttachments({
			ctx: context,
			phone: dependencies.phone,
			pages,
			threads,
			budget,
			now,
			isAnythingRead,
			unlisted: unreadable,
			upload: dependencies.upload,
			maxBytes: dependencies.maxFileBytes,
			isEmpty: (thread) => {
				const at = known.get(thread.id) ?? messagePosition(saved?.[thread.id]);
				return (
					isWholeRead &&
					at.complete &&
					at.fromStart &&
					!at.files &&
					at.fingerprint === thread.fingerprint
				);
			},
		});
	}
	if (pages.collisions.size > 0)
		connectorDiagnostic("google_messages", "messages_with_one_id", {
			count: pages.collisions.size,
		});
}

/** The replies of a conversation wait until the message they answer is seen. */
interface Replies {
	/** Record ids by the phone's row number. */
	readonly ids: Map<string, string>;
	/** Waiting replies of earlier pages, and of the last page. */
	held: Read[];
	fresh: Read[];
}

async function collectMessages(
	ctx: GoogleMessagesContext & { state: Record<string, unknown> },
	walk: {
		readonly pages: Pages;
		readonly threads: readonly Thread[];
		readonly budget: Budget;
		readonly now: () => number;
		readonly known: Map<string, MessagePosition>;
		readonly isAnythingRead: () => boolean;
		readonly unlisted: number;
	},
): Promise<void> {
	const { pages, threads, budget, now, known, isAnythingRead, unlisted } = walk;
	const replies = new Map<string, Replies>();
	const repliesOf = (thread: Thread): Replies => {
		const found = replies.get(thread.id) ?? {
			ids: new Map(),
			held: [],
			fresh: [],
		};
		replies.set(thread.id, found);
		return found;
	};
	const take = async (
		conversation: Conversation<MessagePosition>,
		{ id, source }: Read,
	) => {
		const { ids } = repliesOf(conversation.thread);
		const { replies: sent } = conversation.at;
		const target = source.replyToRowId;
		let replyTo: string | null = null;
		if (target !== null) {
			replyTo = ids.get(target) ?? sent[id] ?? null;
			sent[id] = replyTo;
		}
		await conversation.take(
			messageRecord(id, replyTo, source, {
				conversationId: conversation.thread.id,
				participants: conversation.thread.participants,
			}),
		);
	};
	/**
	 * The walk of this conversation ends here. Of the replies whose target is
	 * further down, those below the saved place stay back, and the place is saved
	 * above them, so that the next sync reads them again. One above it cannot be
	 * held back: that would not move the place.
	 */
	const keptBack = (
		{ at, saved }: Conversation<MessagePosition>,
		waiting: readonly Read[],
	): ReadonlySet<Read> => {
		const bound = saved.oldest ?? (at.newest ?? 0) + 1;
		const back = new Set(
			at.complete
				? []
				: waiting.filter(({ source }) => source.sentMs + 1 < bound),
		);
		if (back.size > 0)
			at.oldest = Math.max(...[...back].map(({ source }) => source.sentMs)) + 1;
		return back;
	};
	await walkConversations<MessagePosition>({
		ctx,
		stream: "messages",
		names: { one: "message", many: "messages" },
		moreWords: "More messages come with the next sync.",
		validate: validateRecord,
		budget,
		now,
		threads,
		isAnythingRead,
		unlisted,
		position: messagePosition,
		isWaiting: ({ thread }) => {
			const { held, fresh } = repliesOf(thread);
			return held.length > 0 || fresh.length > 0;
		},
		read: (thread, beforeMs) => pages.read(thread, beforeMs),
		handle: async (conversation, page) => {
			const { at, thread } = conversation;
			const state = repliesOf(thread);
			for (const { id, source } of page.messages) {
				state.ids.set(source.rowId, id);
				at.files ||= source.files.length > 0;
			}
			if (page.next === null && !ctx.requested.get("messages")?.time_range)
				at.fromStart = true;
			const waiting = [...state.held, ...state.fresh];
			state.held = [];
			state.fresh = [];
			const place = async (read: Read, wait: Read[]) => {
				const { id, source } = read;
				if (source.status === DRAFT_STATUS) return;
				if (isStillChanging(source, now())) {
					conversation.holdBefore(source.sentMs);
					return;
				}
				const target = source.replyToRowId;
				const sent = at.replies[id];
				// A reply sent without its target, by a walk that was cut short, is
				// looked for again.
				if (target !== null && !state.ids.has(target) && !sent) {
					// Stored by an earlier sync, below the week: it stays as it is.
					if (sent === undefined && covers(conversation.saved, source.sentMs))
						return;
					// The target is older: it may be on a page to come.
					if (page.next !== null) {
						wait.push(read);
						return;
					}
				}
				await take(conversation, read);
			};
			for (const read of waiting) await place(read, state.held);
			for (const read of page.messages) await place(read, state.fresh);
			conversation.unreadable(page.unreadable);
			conversation.endPage();
			return "done";
		},
		finish: async (conversation) => {
			const { at } = conversation;
			const state = repliesOf(conversation.thread);
			const waiting = [...state.held, ...state.fresh];
			const back = keptBack(conversation, waiting);
			// A read from the top that was cut left `newest` where it was, so what is
			// above it comes again without any change of the place.
			for (const read of waiting)
				if (
					!back.has(read) &&
					(at.newest === null || read.source.sentMs <= at.newest)
				)
					await take(conversation, read);
			state.held = [];
			state.fresh = [];
			at.replies = recentReplies(conversation.position());
			known.set(conversation.thread.id, conversation.position());
		},
	});
}
