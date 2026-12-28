// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Stream collection for the Slack browser profile, over an abstract Web API
 * client so the whole walk can be driven by fixtures in index.test.ts.
 *
 * Directory streams (workspace, channels, users, user_groups, reminders,
 * stars) are full scans gated by a per-record fingerprint, so a steady-state
 * run emits nothing for them. With several signed-in workspaces, each stream
 * reports one coverage for the whole run, its counts summed across them.
 *
 * `messages` keeps one cursor per conversation (the newest ts read) and, per
 * workspace, the start of the last run that read that workspace
 * (`replies_checked_by_team`): a workspace that is signed out keeps its own
 * time while the others go on. A conversation
 * the run never read starts at the lookback floor. One with a stored cursor
 * starts a week before that cursor, so a late reply or reaction on a recent
 * message is seen again, however long ago the last run was: after a long
 * pause the read catches up from the cursor, reaching back no further than
 * the owner's SLACK_MAX_BACKFILL_DAYS. The web client's own `client.counts`
 * cannot stand in for any of this: its `latest` moves only when a new message
 * lands, so it says nothing about a reaction or an edit landing on the newest
 * message it already reports.
 *
 * Replies to a thread whose parent is older than where a read starts are
 * found two ways. First, `search.messages` for everything written since the
 * oldest reply any conversation still owes a look for (the start of the last
 * run that read this workspace, less the same week, or the floor on a first
 * read): its results name the
 * threads that got a reply, whatever the age of their parent, and those are
 * read directly. When search is unavailable, fails, or runs past its page cap,
 * each conversation instead scans the month below its starting line for
 * thread parents with a reply since then. That scan is bounded; when the
 * conversation has history older than the scan reached, the conversation is
 * reported as a DETAIL_GAP carrying the oldest reply time still owed, so a
 * later run with search back looks that far again instead of the miss going
 * unrecorded.
 *
 * Conversations are read a few at a time. A conversation Slack will not
 * serve this session (`not_in_channel` and the like) is skipped; one Slack
 * stopped answering is reported as a DETAIL_GAP and its cursor stays put, so
 * the next run reads it again. A pending gap for a conversation that has left
 * what the run reads (the owner left it, Slack refuses it, or the allowlist or
 * channel kinds now leave it out) is resolved, so it does not stay open for
 * good; only gaps of the workspace being read are resolved this way. A
 * session rejection, the browser leaving app.slack.com, or the page being
 * closed ends the run with a SKIP_RESULT on every requested stream and no
 * cursor moves.
 */

import type { ZodType } from "zod";
import {
	buildFullScanCoverageMessage,
	type DetailGapStartEntry,
	type EmittedMessage,
	emitDetailCoverage,
	emitDetailGap,
	type ProgressExtra,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	keepsPlaceOfStoppedRun,
	NO_RUN_LIMIT,
} from "../../packages/polyfill-connectors/src/place-of-stopped-run.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import {
	buildChannel,
	buildMessageFamily,
	buildReminder,
	buildStar,
	buildUser,
	buildUserGroup,
	buildWorkspace,
	hasUnlistedReactions,
	isThreadParent,
	slackTsSeconds,
	threadActiveSince,
} from "./parsers.ts";
import {
	authTestSchema,
	conversationsListSchema,
	historySchema,
	messagesCursorSchema,
	reactionsGetSchema,
	remindersListSchema,
	searchMessagesSchema,
	starsListSchema,
	teamInfoSchema,
	userGroupsListSchema,
	usersListSchema,
} from "./schemas.ts";
import type {
	ConversationKind,
	MessagesCursor,
	SignedInTeam,
	SlackBrowserOptions,
	SlackConversationObject,
	SlackMessageObject,
	TeamInfoAnswer,
} from "./types.ts";
import {
	CHALLENGE_REASON,
	isHostFault,
	type SlackApiClient,
	SlackApiError,
	SlackSessionLostError,
} from "./web-api.ts";

/**
 * How far below a conversation's cursor a later run reads again, for late
 * replies and reactions; also how far before the start of the last run that read
 * a workspace its replies are looked for again.
 */
export const LATE_REPLY_LOOKBACK_SECONDS = 7 * 24 * 3600;
/** How far below a read's starting line it scans for active threads when search did not name them. */
export const THREAD_LOOKBACK_SECONDS = 30 * 24 * 3600;
/** The thread scan below a read's starting line stopped with older history left unscanned. */
export const THREAD_SCAN_BOUND_REASON = "thread_scan_bound_reached";
export const MAX_PAGES_PER_CONVERSATION = 2000;
/** Search pages (100 matches each) a run reads before it stops trusting search for thread discovery. */
export const MAX_SEARCH_PAGES = 100;
/** How many conversations are read at once. */
export const DEFAULT_CONCURRENCY = 3;
const MAX_PAGES_PER_THREAD = 200;
const MAX_OTHER_LIST_PAGES = 500;
/**
 * Backstop for the channel inventory, which may page through empty pages:
 * far above any real workspace, low enough that a source that keeps handing
 * out fresh cursors cannot hold the run forever.
 */
const MAX_INVENTORY_PAGES = 5000;
/** Slack allows up to 999 per history page; fewer round trips on busy channels. */
const HISTORY_PAGE_LIMIT = "999";
/**
 * While older history is owed, so many pages of the last week are read again for
 * edits and reactions. They have no place of their own: each run takes the
 * newest ones, and the owed history keeps its full share.
 */
const REFRESH_PAGES = 5;
const LIST_PAGE_LIMIT = "200";
const USERS_PAGE_LIMIT = "500";
const SEARCH_PAGE_COUNT = "100";
const THREAD_TS_IN_PERMALINK = /[?&]thread_ts=(\d{10}\.\d{1,6})/;
/** A method answered `ok` with a body this connector's schema does not recognise. */
const UNRECOGNISED_ANSWER = "unrecognised_answer";
/** History or replies hit this connector's page cap with `has_more` still true. */
export const PAGE_CAP_REASON = "page_cap_reached";

const FINGERPRINTED = [
	"workspace",
	"channels",
	"users",
	"user_groups",
	"reminders",
	"stars",
] as const;
type FingerprintedStream = (typeof FINGERPRINTED)[number];

/** Run-clock fields that must not take part in change detection. */
const FINGERPRINT_EXCLUDE: Record<FingerprintedStream, readonly string[]> = {
	workspace: ["fetched_at"],
	channels: [],
	users: [],
	user_groups: [],
	reminders: [],
	stars: [],
};

const MESSAGE_FAMILY = [
	"messages",
	"message_attachments",
	"reactions",
	"files",
] as const;

const CONVERSATION_TYPES: Record<ConversationKind, string> = {
	public: "public_channel",
	private: "private_channel",
	im: "im",
	mpim: "mpim",
};

export interface SlackBrowserCollectContext {
	collectionMode?: "full_refresh" | "incremental";
	/** Detail gaps the runtime had pending when the run started (its first page). */
	detailGaps?: readonly DetailGapStartEntry[];
	/** See `BaseCollectContext`: this host keeps no place beside a notice. */
	dropsPlaceBesideNotice?: boolean;
	emit: (msg: EmittedMessage) => Promise<void>;
	emitRecord: (stream: string, data: RecordData) => Promise<void>;
	emittedAt: string;
	progress: (message: string, extra?: ProgressExtra) => Promise<void>;
	/** The next page of pending detail gaps; absent when the host offers none. */
	requestDetailGapPage?: (req?: {
		maxBytes?: number;
		streams?: readonly string[];
	}) => Promise<readonly DetailGapStartEntry[]>;
	requested: Map<string, StreamScope>;
	state: Record<string, unknown>;
}

export interface SlackBrowserServices {
	api: SlackApiClient;
	/** How long this run may start new reads; defaults to the shared 18 minutes. */
	budget?: Pick<RunBudget, "shouldStop">;
	/** Conversations read at once; defaults to DEFAULT_CONCURRENCY. */
	concurrency?: number;
	now: () => Date;
	/** Page caps per history walk and per thread, for tests; default to the module caps. */
	pageCaps?: { history?: number; thread?: number };
}

/**
 * How long one run reads. A person starts the syncs of Slack in the browser. If
 * they set no schedule, nothing starts the next part, so a run goes on much
 * longer than the shared 18 minutes. The server ends a run after four hours and then saves
 * no place; an hour is left for the sign-in and the work at the end.
 */
export const startSlackRunBudget = (now?: () => number): RunBudget =>
	new RunBudget({ maxWallClockMs: 3 * 3_600_000, ...(now ? { now } : {}) });

interface Run {
	api: SlackApiClient;
	/** Once it says stop, a read under way ends after its page and notes its place. */
	budget: Pick<RunBudget, "shouldStop">;
	/** One conversation is read however late it is, so every run gets further. */
	conversationStarted: boolean;
	concurrency: number;
	ctx: SlackBrowserCollectContext;
	cursors: Map<FingerprintedStream, FingerprintCursor>;
	/**
	 * Streams this run cannot prove complete (an optional stream that ended
	 * in a SKIP_RESULT, or a full scan that skipped part of its boundary):
	 * no coverage and no STATE checkpoint go out for them.
	 */
	failed: Set<string>;
	/**
	 * Each full-scan stream's enumerated size, summed across the workspaces
	 * read: one coverage per stream goes out when the run finishes.
	 */
	fullScanConsidered: Map<FingerprintedStream, number>;
	/** The messages boundary across every workspace read, reported once when the run finishes. */
	messagesCoverage: MessagesCoverage;
	/** Pending messages gaps by conversation, read once per run; null until the first workspace asks. */
	pendingGaps: Map<string, PendingGap[]> | null;
	fullRefresh: boolean;
	/** Messages whose reactions name fewer people than Slack counts, after asking for the full list. */
	reactionsShort: Set<string>;
	/** Message ids read this run, in read order, deduplicated: the parent boundary the derived detail streams account for. */
	messagesRead: string[];
	messagesSeen: Set<string>;
	messagesEmitted: number;
	/** The time window the grant allows, set once the plan is made. */
	grant: GrantWindow;
	/**
	 * Messages this run read whose files could not all be keyed (an id-less
	 * file), with the channel and ts the message lives at: the files stream's
	 * gaps, each carried as a DETAIL_GAP beside its coverage key.
	 */
	fileGaps: Map<string, { channelId: string; ts: string }>;
	/**
	 * files is its own checkpoint parent (checkpoint_window, as in the archive
	 * profile): its STATE is written only when every conversation in the
	 * window was read and every file it named carried an id.
	 */
	filesIncomplete: boolean;
	now: () => Date;
	options: SlackBrowserOptions;
	/** Pages one history walk and one thread read before stopping with a continuation. */
	pageCaps: { history: number; thread: number };
}

/** Where a conversation's history read stopped at the page cap. */
interface HistoryContinuation {
	/** Resume below this message (the oldest one reached). */
	latest: string;
	/** The floor of the walk being resumed; 0 for the whole history. */
	oldest: number;
	/** The newest message read before the cap. */
	top: string;
}

/** The grant's own time bounds, in Unix seconds: `until` is exclusive, null for none. */
interface GrantWindow {
	sinceSec: number;
	untilSec: number | null;
}

/** Whether a message ts lies inside the grant's window. */
function inGrant(grant: GrantWindow, ts: string): boolean {
	const seconds = slackTsSeconds(ts);
	return (
		seconds >= grant.sinceSec &&
		(grant.untilSec === null || seconds < grant.untilSec)
	);
}

/** A window's upper line, cut to the grant's until. */
function capLatest(
	latest: number | string | null,
	untilSec: number | null,
): number | string | null {
	if (untilSec === null) return latest;
	if (latest === null) return untilSec;
	return slackTsSeconds(String(latest)) <= untilSec ? latest : untilSec;
}

interface ThreadContinuation {
	/** Resume after this reply (the last one read, or a bound just below the first owed). */
	after: string;
	/** Exclusive upper bound of this owed interval; absent for no bound. */
	latest?: string | undefined;
}

interface MessagesPlan {
	/** The grant's own bounds: every read and every emitted message stays inside. */
	grant: GrantWindow;
	/** The oldest the owner's max backfill lets a read from a cursor start; 0 for no limit. */
	backfillFloorSec: number;
	channelLastTs: Record<string, string>;
	/**
	 * History left unread, by `<team>/<conversation>`: a read that stopped at the
	 * page cap, or the part of one that lies above a narrowed grant's until.
	 * Disjoint intervals, each owed in full.
	 */
	historyContinuations: Record<string, HistoryContinuation[]>;
	/**
	 * Thread replies still owed, by `<team>/<conversation>` and parent ts:
	 * disjoint intervals, each owed in full. An interval is the replies after
	 * `after` and, when `latest` is set, before it. A temporary scope can
	 * clip a fetch to a covered suffix, leaving the part below its start and
	 * the part above its end as separate intervals.
	 */
	threadContinuations: Record<string, Record<string, ThreadContinuation[]>>;
	/** Where a conversation's first read starts; 0 for its whole history. */
	floorSec: number;
	nextFloorSec: number;
	/**
	 * By workspace id, the start of the last run that read the workspace:
	 * replies before it were looked for then. A workspace gets its new time only
	 * after it was read; one this run does not read keeps the time it had.
	 */
	repliesCheckedByTeam: Record<string, number>;
	/** The one time versions up to 0.1.32 stored for every workspace; null when the cursor has none. */
	repliesCheckedForAllSec: number | null;
	/** The conversation cursors as stored, before any workspace of this run moved them. */
	storedLastTs: Readonly<Record<string, string>>;
	/**
	 * The oldest a read from a stored cursor may start: the requested start
	 * and the owner's max backfill. 0 when neither limits it.
	 */
	resumeClampSec: number;
	/**
	 * This run's start: the time each workspace it reads in full gets in the next
	 * cursor. A run that goes on with an earlier one leaves the times as they are.
	 */
	runSec: number;
	/**
	 * This run goes on with one that had no time left: it reads only the
	 * `unfinished` conversations, so the parts end once each was read. The next
	 * run reads them all again.
	 */
	goesOn: boolean;
	/** Whether this run is a full refresh, or goes on with one that ran out of time. */
	fullRead: boolean;
	/**
	 * Conversations a run had no time for, wholly or in part, by
	 * `<team>/<conversation>`.
	 */
	unfinished: Record<string, UnfinishedConversation>;
	/** A stored cursor exists but does not cover this run's floor. */
	widened: boolean;
}

interface UnfinishedConversation {
	/** How many runs in a row did not open it; 0 when the last one read a part. */
	missed: number;
	/** The oldest reply time (Unix seconds) it owes a look for. */
	replies_since: number;
	/**
	 * Threads search named that this pass has read to their end. Search names
	 * them all again in the next part, which goes on with the others.
	 */
	threads_read?: string[] | undefined;
}

/** Where one conversation's read starts this run, and which replies it owes a look for. */
interface ConversationWindow {
	/** The cursor's own starting line was older than the owner's max backfill allows. */
	clamped: boolean;
	/** The oldest ts the head walk reads; 0 for the whole history. */
	headOldest: number;
	/** Replies at or after this are looked for in threads below headOldest. */
	repliesSince: number;
}

interface PendingGap {
	gapId: string;
	leaseId?: string;
	/** The oldest reply time the gap still owes a look for, when it said. */
	repliesSince?: number;
	/** The workspace the gap was filed for, when it said. */
	teamId?: string;
}

interface MessagesCoverage {
	gaps: Set<string>;
	hydrated: Set<string>;
	/** How many conversations this run had no time to open. */
	notStarted: number;
	/** Conversations this run read in part when its time was up. */
	paused: Set<string>;
	required: Set<string>;
}

interface HistoryWindow {
	/** Only parents with a reply at or after this are treated as active threads. */
	activeSince: number;
	latest: number | string | null;
	oldest: number;
	/** Keep only active thread parents, and do not move the cursor. */
	threadsOnly: boolean;
}

/** Slack's answer for a thread whose parent is gone: nothing left to read. */
const THREAD_GONE_REASON = "thread_not_found";
/**
 * Slack refusals that are about one conversation and not the session: the
 * conversation is outside what this session can read. A refusal of any other
 * kind (missing_scope, not_allowed_token_type...) would hit every
 * conversation alike, so it ends the run instead of emptying the inventory.
 */
const CONVERSATION_REFUSALS: ReadonlySet<string> = new Set([
	"channel_not_found",
	"not_in_channel",
]);

interface MessagesOutcome {
	gaps: string[];
	hydrated: string[];
	/** Not opened: the run's time was up. */
	notStarted: string[];
	/** Read in part when the run's time was up, with the place noted. */
	paused: string[];
	/** Slack answered `ok: false` for the conversation: not part of what this session can read. */
	refused: string[];
}

const wants = (run: Run, stream: string): boolean =>
	run.ctx.requested.has(stream);

/** Slack ts values compared exactly (seconds and microseconds), not as floats. */
function compareSlackTs(a: string, b: string): number {
	const [aSec = "0", aMicro = ""] = a.split(".");
	const [bSec = "0", bMicro = ""] = b.split(".");
	const left = BigInt(aSec) * 1_000_000n + BigInt(aMicro.padEnd(6, "0") || "0");
	const right =
		BigInt(bSec) * 1_000_000n + BigInt(bMicro.padEnd(6, "0") || "0");
	return left < right ? -1 : left > right ? 1 : 0;
}

function continuationKey(team: SignedInTeam, conversationId: string): string {
	return `${team.id}/${conversationId}`;
}

/** The keys of the conversations of this workspace that a run had no time for. */
function unfinishedIn(
	unfinished: Record<string, UnfinishedConversation>,
	team: SignedInTeam,
): string[] {
	const ofTeam = continuationKey(team, "");
	return Object.keys(unfinished).filter((key) => key.startsWith(ofTeam));
}

function parseAnswer<T>(schema: ZodType<T>, method: string, json: unknown): T {
	const parsed = schema.safeParse(json);
	if (!parsed.success) {
		throw new SlackApiError(method, UNRECOGNISED_ANSWER, false, null);
	}
	return parsed.data;
}

function conversationLabel(conversation: SlackConversationObject): string {
	if (conversation.is_im) {
		return `direct message ${conversation.id}`;
	}
	return conversation.name === undefined
		? conversation.id
		: `#${conversation.name}`;
}

/** YYYY-MM-DD in UTC, the granularity Slack search's `after:` accepts. */
function searchDay(seconds: number): string {
	return new Date(seconds * 1000).toISOString().slice(0, 10);
}

async function emitFingerprinted(
	run: Run,
	stream: FingerprintedStream,
	record: RecordData,
): Promise<void> {
	const cursor = run.cursors.get(stream);
	if (cursor && !cursor.shouldEmit(record)) {
		return;
	}
	await run.ctx.emitRecord(stream, record);
}

/**
 * Count one workspace's full scan toward the stream's boundary proof, only
 * after its enumeration succeeded: every item the source listed was
 * considered, and each was either emitted or suppressed as unchanged. The
 * proof goes out once per stream when the run finishes, summed across the
 * workspaces read; a scan that found nothing adds zero, which is how an
 * empty stream proves coverage instead of merely lacking evidence of it.
 */
function countFullScan(
	run: Run,
	stream: FingerprintedStream,
	considered: number,
): void {
	run.fullScanConsidered.set(
		stream,
		(run.fullScanConsidered.get(stream) ?? 0) + considered,
	);
}

/**
 * Every page of a cursor-paginated list method. A `"to_end"` listing (the
 * channel inventory) follows fresh cursors until Slack stops returning one:
 * Slack filters these pages server-side, so a page can be empty and still
 * carry a new cursor. It refuses a repeated cursor, and stops at a large
 * page backstop. Other listings keep their smaller page bound.
 */
async function listAll<
	T extends {
		response_metadata?: { next_cursor?: string | undefined } | undefined;
	},
>(
	run: Run,
	teamId: string,
	method: string,
	params: Record<string, string>,
	schema: ZodType<T>,
	extent: "bounded" | "to_end" = "bounded",
): Promise<T[]> {
	const pages: T[] = [];
	const seenCursors = new Set<string>();
	let cursor = "";
	for (
		let pageNo = 0;
		pageNo < (extent === "to_end" ? MAX_INVENTORY_PAGES : MAX_OTHER_LIST_PAGES);
		pageNo += 1
	) {
		const answer = parseAnswer(
			schema,
			method,
			await run.api.call(
				teamId,
				method,
				cursor === "" ? params : { ...params, cursor },
			),
		);
		pages.push(answer);
		cursor = answer.response_metadata?.next_cursor ?? "";
		if (cursor === "") {
			return pages;
		}
		if (extent === "to_end") {
			if (seenCursors.has(cursor)) {
				throw new SlackApiError(method, PAGE_CAP_REASON, true, null);
			}
			seenCursors.add(cursor);
		}
	}
	// The page bound ran out before a terminal cursor; no partial checkpoint.
	throw new SlackApiError(method, PAGE_CAP_REASON, true, null);
}

/**
 * `items` through `worker`, `size` at a time. The first error stops new
 * work and is rethrown once the lanes that were mid-item finish.
 */
async function runPool<T>(
	items: readonly T[],
	size: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	const state: { failure: { error: unknown } | null; next: number } = {
		failure: null,
		next: 0,
	};
	const lane = async (): Promise<void> => {
		while (state.next < items.length && state.failure === null) {
			const item = items[state.next];
			state.next += 1;
			if (item === undefined) {
				return;
			}
			try {
				await worker(item);
			} catch (error) {
				state.failure ??= { error };
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.max(1, Math.min(size, items.length)) }, lane),
	);
	if (state.failure !== null) {
		throw state.failure.error;
	}
}

// ─── Directory streams ──────────────────────────────────────────────────

async function collectWorkspace(run: Run, team: SignedInTeam): Promise<void> {
	const auth = parseAnswer(
		authTestSchema,
		"auth.test",
		await run.api.call(team.id, "auth.test", {}),
	);
	let info: TeamInfoAnswer | null = null;
	try {
		info = parseAnswer(
			teamInfoSchema,
			"team.info",
			await run.api.call(team.id, "team.info", {}),
		);
	} catch (error) {
		// team.info only adds the domain and icon; auth.test already names the
		// team, so the record still emits — but the workspace scan missed part
		// of its boundary, so it reports incomplete (no coverage, no STATE).
		if (!(error instanceof SlackApiError) || isHostFault(error)) {
			throw error;
		}
		run.failed.add("workspace");
	}
	const record = buildWorkspace(auth, info);
	if (record !== null) {
		await emitFingerprinted(run, "workspace", record);
		countFullScan(run, "workspace", 1);
	} else {
		run.failed.add("workspace");
	}
}

async function collectUsers(run: Run, team: SignedInTeam): Promise<void> {
	await run.ctx.progress("Reading the workspace directory", {
		stream: "users",
	});
	const pages = await listAll(
		run,
		team.id,
		"users.list",
		{ limit: USERS_PAGE_LIMIT },
		usersListSchema,
	);
	let members = 0;
	for (const page of pages) {
		for (const member of page.members ?? []) {
			members += 1;
			await emitFingerprinted(run, "users", buildUser(member));
		}
	}
	countFullScan(run, "users", members);
}

async function listConversations(
	run: Run,
	team: SignedInTeam,
): Promise<SlackConversationObject[]> {
	await run.ctx.progress("Listing the conversations you belong to", {
		stream: "channels",
	});
	const types = run.options.channelTypes
		.map((kind) => CONVERSATION_TYPES[kind])
		.join(",");
	const pages = await listAll(
		run,
		team.id,
		"users.conversations",
		{ types, limit: LIST_PAGE_LIMIT, exclude_archived: "false" },
		conversationsListSchema,
		"to_end",
	);
	const allowed = new Set(
		run.options.channelAllowlist.map((entry) => entry.toLowerCase()),
	);
	const listed = pages.flatMap((page) => page.channels ?? []);
	const kept = listed.filter(
		(conversation) =>
			allowed.size === 0 ||
			allowed.has(conversation.id.toLowerCase()) ||
			allowed.has((conversation.name ?? "").toLowerCase()),
	);
	// A skipped channel (allowlist, or conversation kinds not asked for)
	// means this run did not enumerate the whole channels boundary: the
	// stream reports incomplete — no full-scan coverage, no STATE — rather
	// than claiming the kept subset was everything.
	if (kept.length < listed.length || run.options.channelTypes.length < 4) {
		run.failed.add("channels");
	}
	return kept;
}

async function collectChannels(
	run: Run,
	conversations: readonly SlackConversationObject[],
): Promise<void> {
	for (const conversation of conversations) {
		await emitFingerprinted(run, "channels", buildChannel(conversation));
	}
	countFullScan(run, "channels", conversations.length);
}

// ─── Messages: plan and discovery ───────────────────────────────────────

function readMessagesCursor(raw: unknown): MessagesCursor | null {
	const parsed = messagesCursorSchema.safeParse(raw);
	return parsed.success ? parsed.data : null;
}

/**
 * Where each conversation's read starts. A stored cursor is used only when
 * its own floor reaches at least as far back as this run asks for; a run
 * that asks for more history than the cursor covers walks every
 * conversation down to the new floor.
 */
function planMessages(run: Run, teams: readonly SignedInTeam[]): MessagesPlan {
	const nowSec = Math.floor(run.now().getTime() / 1000);
	const lookbackFloor =
		run.options.lookbackDays > 0
			? nowSec - run.options.lookbackDays * 86_400
			: 0;
	const since = run.ctx.requested.get("messages")?.time_range?.since;
	const parsedSince =
		// Exact, not rounded down: a message earlier in the same second as the
		// grant's start is outside the grant.
		since === undefined ? Number.NaN : Date.parse(since) / 1000;
	const sinceSec = Number.isFinite(parsedSince) ? parsedSince : 0;
	const until = run.ctx.requested.get("messages")?.time_range?.until;
	const parsedUntil =
		until === undefined ? Number.NaN : Date.parse(until) / 1000;
	const untilSec = Number.isFinite(parsedUntil) ? parsedUntil : null;
	const floorSec = Math.max(lookbackFloor, sinceSec);
	const backfillFloor =
		run.options.maxBackfillDays > 0
			? nowSec - run.options.maxBackfillDays * 86_400
			: 0;
	const cursor = readMessagesCursor(run.ctx.state.messages);
	// A full refresh that ran out of time goes on, whatever the mode of the next
	// run. Beginning again each time would never finish a long history.
	const fullRead = run.fullRefresh || cursor?.full_read === true;
	const stored = run.fullRefresh && cursor?.full_read !== true ? null : cursor;
	// A cursor whose floor already reaches past the owner's max-backfill
	// window covers this run even when the floor asks for more: the owner
	// window, not the stored floor, bounds how far back the catch-up goes.
	const covers =
		stored !== null && stored.floor_ts <= Math.max(floorSec, backfillFloor);
	const widened = stored !== null && !covers;
	const unfinished = covers ? { ...stored.unfinished } : {};
	return {
		grant: { sinceSec, untilSec },
		backfillFloorSec: backfillFloor,
		channelLastTs: covers ? { ...stored.channel_last_ts } : {},
		floorSec,
		historyContinuations: covers
			? Object.fromEntries(
					Object.entries(stored.history_continuations ?? {}).map(
						([key, value]) => [
							key,
							structuredClone(Array.isArray(value) ? value : [value]),
						],
					),
				)
			: {},
		threadContinuations: covers
			? Object.fromEntries(
					Object.entries(stored.thread_continuations ?? {}).map(
						([key, parents]) => [
							key,
							Object.fromEntries(
								Object.entries(parents).map(([parentTs, owed]) => [
									parentTs,
									mergeThreadDebts(
										typeof owed === "string"
											? [{ after: owed }]
											: structuredClone(owed),
									),
								]),
							),
						],
					),
				)
			: {},
		// A widened walk clamped by the max backfill must not claim the
		// floor it never reached.
		nextFloorSec: covers
			? Math.min(stored.floor_ts, floorSec)
			: Math.max(floorSec, widened ? backfillFloor : 0),
		repliesCheckedByTeam: covers ? { ...stored.replies_checked_by_team } : {},
		repliesCheckedForAllSec: covers
			? (stored.replies_checked_ts ?? null)
			: null,
		storedLastTs: covers ? { ...stored.channel_last_ts } : {},
		resumeClampSec: Math.max(sinceSec, backfillFloor),
		// Replies are only proven looked for up to the grant's until.
		runSec: untilSec === null ? nowSec : Math.min(nowSec, Math.floor(untilSec)),
		fullRead,
		goesOn: teams.some((team) => unfinishedIn(unfinished, team).length > 0),
		unfinished,
		widened,
	};
}

/** Whether another workspace may read the same conversation under the same id. */
const isSharedConversation = (conversation: SlackConversationObject): boolean =>
	conversation.is_shared === true ||
	conversation.is_ext_shared === true ||
	conversation.is_org_shared === true;

/**
 * Up to when this workspace's replies were looked for, in Unix seconds; null
 * when nothing of it was read before.
 *
 * A cursor without a time of its own for the workspace was written by a
 * version up to 0.1.32, or while the workspace was signed out. The time such a
 * cursor may hold for all workspaces can come from a run that did not read
 * this one. What does prove a read is the newest message stored for the
 * workspace: the run that stored it was not over before that message. When the
 * shared time is at most the re-read week later, that week covers the
 * difference and the shared time stands; otherwise the newest message counts.
 * A cursor with no shared time proves nothing about replies: each conversation
 * then looks from its own starting line.
 */
function repliesCheckedFor(
	plan: MessagesPlan,
	team: SignedInTeam,
	conversations: readonly SlackConversationObject[],
): number | null {
	const own = plan.repliesCheckedByTeam[team.id];
	if (own !== undefined) return own;
	const forAll = plan.repliesCheckedForAllSec;
	if (forAll === null) return null;
	const read: number[] = [];
	const readShared: number[] = [];
	for (const conversation of conversations) {
		const last = plan.storedLastTs[conversation.id];
		if (last !== undefined) {
			(isSharedConversation(conversation) ? readShared : read).push(
				Math.floor(slackTsSeconds(last)),
			);
		}
		// A read that stopped at the page cap is stored by workspace.
		for (const debt of plan.historyContinuations[
			continuationKey(team, conversation.id)
		] ?? []) {
			read.push(Math.floor(slackTsSeconds(debt.top)));
		}
	}
	if (read.length === 0 && readShared.length === 0) return null;
	// Another workspace may have moved a shared conversation's cursor, so with
	// nothing else to go by only the oldest of them is safe.
	const proven =
		read.length > 0
			? read.reduce((a, b) => Math.max(a, b))
			: readShared.reduce((a, b) => Math.min(a, b));
	return forAll - proven <= LATE_REPLY_LOOKBACK_SECONDS
		? forAll
		: proven;
}

/**
 * One conversation's starting line and the replies it owes a look for. A
 * first read starts at the floor. A later read starts a week before its
 * cursor however far back that is (a long pause catches up instead of
 * skipping to the floor), clamped only by the requested start and the
 * owner's max backfill. Replies are owed from a week before the workspace was
 * last read (`repliesCheckedSec`), or from the starting line when that is not
 * known, and from further back still when a pending gap says so.
 */
function conversationWindow(
	plan: MessagesPlan,
	team: SignedInTeam,
	conversationId: string,
	repliesCheckedSec: number | null,
	pendingRepliesSince: number | undefined,
): ConversationWindow {
	// A read that stopped at the page cap has read everything above its
	// resume point: new messages are looked for from its top, as from a cursor.
	// The head opens from the highest watermark fully read: the checkpoint or
	// the top of a stopped read, whichever is newer. The stopped read's own
	// floor stays with its continuation as the durable tail boundary.
	const checkpoint = plan.channelLastTs[conversationId];
	const stoppedTop = (
		plan.historyContinuations[continuationKey(team, conversationId)] ?? []
	).reduce<string | undefined>(
		(top, debt) => (top === undefined ? debt.top : newestTs(top, debt.top)),
		undefined,
	);
	const last =
		checkpoint !== undefined && stoppedTop !== undefined
			? newestTs(checkpoint, stoppedTop)
			: (checkpoint ?? stoppedTop);
	if (last === undefined) {
		// A widened walk is a catch-up from a stored cursor, so the owner's
		// max backfill bounds it; a first read is bounded by the floor only.
		const headOldest = plan.widened
			? Math.max(plan.floorSec, plan.backfillFloorSec)
			: plan.floorSec;
		return {
			clamped: plan.widened && plan.floorSec < plan.backfillFloorSec,
			headOldest,
			repliesSince: headOldest,
		};
	}
	const fromCursor = Math.max(
		0,
		Math.floor(slackTsSeconds(last)) - LATE_REPLY_LOOKBACK_SECONDS,
	);
	const headOldest = Math.max(plan.resumeClampSec, fromCursor);
	// A cursor is the newest message read, never later than the run that read
	// it, so a week before that run is never older than a week before the
	// cursor: a quiet conversation's old cursor does not drag the reply search
	// back with it.
	const checked =
		repliesCheckedSec === null
			? headOldest
			: repliesCheckedSec - LATE_REPLY_LOOKBACK_SECONDS;
	const owed =
		pendingRepliesSince === undefined
			? checked
			: Math.min(checked, pendingRepliesSince);
	return {
		// A requested start that cuts the catch-up short is the grant's own
		// boundary, not history lost: only the max backfill is reported.
		clamped: fromCursor < plan.backfillFloorSec,
		headOldest,
		repliesSince: Math.max(plan.resumeClampSec, owed),
	};
}

/**
 * Which threads got a reply since `sinceSec`, per conversation, from Slack
 * search: parents whose replies are active whatever the age of the parent
 * itself. Null when search did not cover the window (unavailable, failed, or
 * past its page cap), so each conversation scans below its starting line
 * instead.
 */
async function discoverThreads(
	run: Run,
	team: SignedInTeam,
	sinceSec: number,
): Promise<Map<string, Set<string>> | null> {
	await run.ctx.progress("Asking Slack which threads got replies", {
		stream: "messages",
	});
	const found = await searchSinceFloor(run, team, sinceSec);
	return found?.complete ? found.threadsByChannel : null;
}

interface SearchFindings {
	/** Whether every page was read, so the thread list is complete. */
	complete: boolean;
	threadsByChannel: Map<string, Set<string>>;
}

/**
 * Everything written since the floor, from Slack search: which thread
 * parents got a reply (search links a reply to its parent through the
 * permalink's `thread_ts`). Search is paged 100 at a time and rate limited
 * more tightly than history, so a run reads at most MAX_SEARCH_PAGES pages
 * and reports the list incomplete beyond that.
 */
async function searchSinceFloor(
	run: Run,
	team: SignedInTeam,
	floorSec: number,
): Promise<SearchFindings | null> {
	const findings: SearchFindings = {
		complete: false,
		threadsByChannel: new Map(),
	};
	// `after:` is exclusive of the named day; step one day back to cover the floor itself.
	const query =
		`after:${searchDay(floorSec - 86_400)}` +
		// `before:` is exclusive of the named day; step one day on to keep the until day.
		(run.grant.untilSec === null
			? ""
			: ` before:${searchDay(run.grant.untilSec + 86_400)}`);
	for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
		let json: unknown;
		try {
			json = await run.api.call(team.id, "search.messages", {
				query,
				count: SEARCH_PAGE_COUNT,
				page: String(page),
				sort: "timestamp",
			});
		} catch (error) {
			if (!(error instanceof SlackApiError) || isHostFault(error)) {
				throw error;
			}
			return page === 1 ? null : findings;
		}
		const parsed = searchMessagesSchema.safeParse(json);
		if (!parsed.success) {
			return page === 1 ? null : findings;
		}
		for (const match of parsed.data.messages?.matches ?? []) {
			const channelId = match.channel?.id;
			if (channelId === undefined) {
				continue;
			}
			const parent = THREAD_TS_IN_PERMALINK.exec(match.permalink ?? "")?.[1];
			if (parent !== undefined) {
				let threads = findings.threadsByChannel.get(channelId);
				if (threads === undefined) {
					threads = new Set();
					findings.threadsByChannel.set(channelId, threads);
				}
				threads.add(parent);
			}
		}
		const paging = parsed.data.messages?.paging;
		const reportedPage = paging?.page;
		const totalPages = paging?.pages;
		if (
			typeof reportedPage !== "number" ||
			typeof totalPages !== "number" ||
			reportedPage !== page
		) {
			// A page that does not confirm where its own list ends (no paging
			// block, or one that does not match the page just read) is no proof
			// of the end: stop and let the caller fall back to walking history.
			break;
		}
		if (page >= totalPages) {
			findings.complete = true;
			return findings;
		}
	}
	return findings;
}

// ─── Messages: the walk ─────────────────────────────────────────────────

/**
 * The message with every reaction's full list of people. Slack shortens that
 * list on a popular reaction, but not its count. When Slack refuses the full
 * list the message comes back as it was; an unanswered call is thrown, so the
 * conversation is read again.
 */
async function withAllReactions(
	run: Run,
	team: SignedInTeam,
	channelId: string,
	message: SlackMessageObject,
): Promise<SlackMessageObject> {
	try {
		const answer = parseAnswer(
			reactionsGetSchema,
			"reactions.get",
			await run.api.call(team.id, "reactions.get", {
				channel: channelId,
				full: "true",
				timestamp: message.ts,
			}),
		);
		const reactions = answer.message?.reactions;
		// An empty detail list cannot settle a history list with a positive count.
		if (reactions?.length === 0 && hasUnlistedReactions(message)) {
			return message;
		}
		return reactions === undefined ? message : { ...message, reactions };
	} catch (error) {
		if (error instanceof SlackApiError && error.refusedBySlack) {
			return message;
		}
		throw error;
	}
}

async function emitMessage(
	run: Run,
	team: SignedInTeam,
	channelId: string,
	served: SlackMessageObject,
): Promise<void> {
	// Whatever Slack served, nothing outside the grant's window is emitted.
	if (!inGrant(run.grant, served.ts)) {
		return;
	}
	if (run.messagesSeen.has(`${channelId}:${served.ts}`)) {
		return;
	}
	const message =
		wants(run, "reactions") && hasUnlistedReactions(served)
			? await withAllReactions(run, team, channelId, served)
			: served;
	// The record carries source times only: parseMessageRow's sent_at comes
	// from the message's own ts, and the connector's clock answers only when
	// Slack served a ts that cannot be parsed. The emitted_at on the record
	// envelope is the runtime's to stamp; the connector never reads it.
	const family = buildMessageFamily(
		channelId,
		message,
		run.now().toISOString(),
	);
	const messageKey = family.message.id;
	if (typeof messageKey === "string" && messageKey !== "") {
		run.messagesSeen.add(messageKey);
		run.messagesRead.push(messageKey);
		if (hasUnlistedReactions(message)) {
			run.reactionsShort.add(messageKey);
		}
		if (family.fileGaps > 0) {
			run.fileGaps.set(messageKey, { channelId, ts: message.ts });
		}
	}
	// The message record itself is the parent the detail streams hang off:
	// when only a detail stream was asked for, its message ids still need a
	// parent record to reference, so messages emit for any family stream.
	const emitMessageRecord =
		wants(run, "messages") ||
		wants(run, "message_attachments") ||
		wants(run, "reactions") ||
		wants(run, "files");
	if (emitMessageRecord) {
		await run.ctx.emitRecord("messages", family.message);
		run.messagesEmitted += 1;
	}
	const details: ReadonlyArray<[string, RecordData[]]> = [
		["message_attachments", family.attachments],
		["reactions", family.reactions],
		["files", family.files],
	];
	for (const [stream, records] of details) {
		if (!wants(run, stream)) {
			continue;
		}
		for (const record of records) {
			await run.ctx.emitRecord(stream, record);
		}
	}
}

/** A whole thread. The parent comes back as the first reply and is emitted only when asked. */
const PAGINATION_INCOMPLETE_REASON = "pagination_incomplete";

function markPageSeen(
	method: string,
	messages: readonly { ts: string }[],
	seenPages: Set<string>,
): void {
	if (messages.length === 0) return;
	const key = JSON.stringify(messages.map((message) => message.ts));
	if (seenPages.has(key)) {
		throw new SlackApiError(method, PAGINATION_INCOMPLETE_REASON, true, null);
	}
	seenPages.add(key);
}

function continuingCursor(
	method: string,
	cursor: string,
	seenCursors: Set<string>,
): string {
	if (cursor === "" || seenCursors.has(cursor)) {
		throw new SlackApiError(method, PAGINATION_INCOMPLETE_REASON, true, null);
	}
	seenCursors.add(cursor);
	return cursor;
}

async function emitThread(
	run: Run,
	team: SignedInTeam,
	channelId: string,
	parentTs: string,
	includeParent: boolean,
	afterTs?: string,
	latestTs?: string,
): Promise<string | null> {
	let cursor = "";
	let lastReplyTs = afterTs ?? null;
	const seenPages = new Set<string>();
	const seenCursors = new Set<string>();
	for (let pageNo = 0; pageNo < run.pageCaps.thread; pageNo += 1) {
		if (pageNo > 0 && lastReplyTs !== null && run.budget.shouldStop()) break;
		const params: Record<string, string> = {
			channel: channelId,
			ts: parentTs,
			limit: HISTORY_PAGE_LIMIT,
		};
		// Replies are asked for only inside the grant's window.
		if (afterTs !== undefined) {
			params.oldest = afterTs;
		} else if (run.grant.sinceSec > 0) {
			params.oldest = oldestParam(run.grant.sinceSec);
		}
		const latest =
			latestTs === undefined
				? run.grant.untilSec
				: run.grant.untilSec === null
					? Number(latestTs)
					: Math.min(run.grant.untilSec, Number(latestTs));
		if (latest !== null) {
			params.latest = String(latest);
		}
		if (cursor !== "") {
			params.cursor = cursor;
		}
		let answer: ReturnType<typeof historySchema.parse>;
		try {
			answer = parseAnswer(
				historySchema,
				"conversations.replies",
				await run.api.call(team.id, "conversations.replies", params),
			);
		} catch (error) {
			// A thread Slack no longer serves (deleted, or its parent was) is not
			// a reason to give up on the conversation around it. An answer this
			// connector cannot parse is a different fault: the thread was not
			// read, and swallowing it would truncate the thread as if its last
			// page had said so, so it is rethrown to the conversation's own
			// error handling.
			// Only Slack's own "this thread is gone" answer ends the thread
			// quietly; any other refusal (missing_scope, not_in_channel...)
			// goes to the conversation's error handling, so the thread is never
			// counted as read when it was not.
			if (
				error instanceof SlackApiError &&
				error.refusedBySlack &&
				error.reason === THREAD_GONE_REASON
			) {
				return null;
			}
			throw error;
		}
		markPageSeen("conversations.replies", answer.messages ?? [], seenPages);
		for (const reply of answer.messages ?? []) {
			if (!inGrant(run.grant, reply.ts)) {
				continue;
			}
			if (
				latestTs !== undefined &&
				reply.ts !== parentTs &&
				compareSlackTs(reply.ts, latestTs) >= 0
			) {
				continue;
			}
			if (reply.ts !== parentTs || (includeParent && pageNo === 0)) {
				await emitMessage(run, team, channelId, reply);
			}
			if (
				reply.ts !== parentTs &&
				(lastReplyTs === null || compareSlackTs(reply.ts, lastReplyTs) > 0)
			) {
				lastReplyTs = reply.ts;
			}
		}
		if (!answer.has_more) return null;
		cursor = continuingCursor(
			"conversations.replies",
			answer.response_metadata?.next_cursor ?? "",
			seenCursors,
		);
	}
	// The page cap or the time ran out with `has_more` still true: the thread was
	// not read to its end. The caller records where, so a later run resumes after
	// the last reply read, and reports the conversation as not fully read.
	if (lastReplyTs === null) {
		throw new SlackApiError(
			"conversations.replies",
			PAGE_CAP_REASON,
			true,
			null,
		);
	}
	return lastReplyTs;
}

/**
 * Slack leaves out a message exactly at `oldest`. Asking one microsecond lower
 * (the smallest ts step) keeps a message exactly at the window's start.
 */
function oldestParam(oldest: number): string {
	return (oldest - 0.000001).toFixed(6);
}

function historyParams(
	channelId: string,
	window: HistoryWindow,
	cursor: string,
	grantSinceSec: number,
): Record<string, string> {
	const params: Record<string, string> = {
		channel: channelId,
		limit: HISTORY_PAGE_LIMIT,
	};
	if (window.oldest > 0) {
		// The grant's start is inclusive, so a window that begins there asks one
		// step lower; every other start is a read-again overlap or a saved bound.
		params.oldest =
			window.oldest === grantSinceSec
				? oldestParam(window.oldest)
				: String(window.oldest);
	}
	if (window.latest !== null) {
		params.latest = String(window.latest);
	}
	if (cursor !== "") {
		params.cursor = cursor;
	}
	return params;
}

/** What one history walk read and, when the page cap or the time stopped it, where. */
interface HistoryWalk {
	/** The newest ts read outside a threads-only pass. */
	newestTs: string | null;
	/** The oldest ts reached when the walk was stopped with history left; null when the window was read to its end. */
	stoppedAt: string | null;
}

/**
 * One window of a conversation, newest page first. A walk of the conversation
 * itself that runs out of pages or time reports where it stopped (`stoppedAt`) so a
 * later run resumes there; a threads-only scan has no such memory and throws.
 * The scan is at most a month long, so only its pages are counted, not the time.
 * `threadCaps` collects threads that were not read to their end.
 */
async function walkHistory(
	run: Run,
	team: SignedInTeam,
	conversation: SlackConversationObject,
	window: HistoryWindow,
	fetchedThreads: Set<string>,
	threadCaps: Map<string, ThreadContinuation[]>,
	/** For a read of what was read before: fewer pages, and no word at the end. */
	refreshPages?: number,
): Promise<HistoryWalk> {
	const maxPages = Math.min(refreshPages ?? Infinity, run.pageCaps.history);
	let cursor = "";
	let newestTs: string | null = null;
	let oldestReached: string | null = null;
	const seenPages = new Set<string>();
	const seenCursors = new Set<string>();
	// A window that lies wholly at or above the grant's until asks Slack for nothing.
	if (
		window.latest !== null &&
		slackTsSeconds(String(window.latest)) <= window.oldest
	) {
		return { newestTs: null, stoppedAt: null };
	}
	let pageNo = 0;
	for (; pageNo < maxPages; pageNo += 1) {
		// Not before the first page: every walk that starts gets further.
		if (
			oldestReached !== null &&
			!window.threadsOnly &&
			run.budget.shouldStop()
		) {
			break;
		}
		const answer = parseAnswer(
			historySchema,
			"conversations.history",
			await run.api.call(
				team.id,
				"conversations.history",
				historyParams(conversation.id, window, cursor, run.grant.sinceSec),
			),
		);
		markPageSeen("conversations.history", answer.messages ?? [], seenPages);
		for (const message of answer.messages ?? []) {
			if (!inGrant(run.grant, message.ts)) {
				continue;
			}
			const active =
				isThreadParent(message) &&
				threadActiveSince(message, window.activeSince);
			if (window.threadsOnly && !active) {
				continue;
			}
			await emitMessage(run, team, conversation.id, message);
			if (active && !fetchedThreads.has(message.ts)) {
				fetchedThreads.add(message.ts);
				// One page can name hundreds of threads. Without time left, all of
				// this one's replies are noted as owed.
				const capped = run.budget.shouldStop()
					? message.ts
					: await emitThread(run, team, conversation.id, message.ts, false);
				if (capped !== null) {
					threadCaps.set(message.ts, [{ after: capped }]);
				}
			}
			if (
				!window.threadsOnly &&
				slackTsSeconds(message.ts) > slackTsSeconds(newestTs ?? undefined)
			) {
				newestTs = message.ts;
			}
			if (
				oldestReached === null ||
				compareSlackTs(message.ts, oldestReached) < 0
			) {
				oldestReached = message.ts;
			}
		}
		await run.ctx.progress(
			`${conversationLabel(conversation)}: ${run.messagesEmitted} messages read this run`,
			{ count: run.messagesEmitted, stream: "messages" },
		);
		if (!answer.has_more) return { newestTs, stoppedAt: null };
		cursor = continuingCursor(
			"conversations.history",
			answer.response_metadata?.next_cursor ?? "",
			seenCursors,
		);
	}
	if (refreshPages !== undefined) return { newestTs, stoppedAt: oldestReached };
	await run.ctx.progress(
		`${conversationLabel(conversation)}: stopped after ${pageNo} pages with more history left; the next run continues from there`,
		{ stream: "messages" },
	);
	// The walk stopped with `has_more` still true: the messages between
	// the last page read and the window floor were not read. A walk of the
	// conversation hands back where it stopped, so the cursor stays put and
	// the next run resumes below that message. A threads-only scan cannot
	// resume, so it goes to the conversation's gap handling and is retried.
	if (window.threadsOnly || oldestReached === null) {
		throw new SlackApiError(
			"conversations.history",
			PAGE_CAP_REASON,
			true,
			null,
		);
	}
	return { newestTs, stoppedAt: oldestReached };
}

/**
 * Whether the conversation has any message older than `beforeSec`: one
 * single-message page below the line a thread scan stopped at.
 */
async function hasHistoryBefore(
	run: Run,
	team: SignedInTeam,
	conversationId: string,
	beforeSec: number,
): Promise<boolean> {
	// Only the grant's own window counts: nothing at or after its until, and
	// nothing before its start, makes a conversation partial.
	const { sinceSec, untilSec } = run.grant;
	const latest = untilSec === null ? beforeSec : Math.min(beforeSec, untilSec);
	if (latest <= sinceSec) return false;
	const answer = parseAnswer(
		historySchema,
		"conversations.history",
		await run.api.call(team.id, "conversations.history", {
			channel: conversationId,
			latest: String(latest),
			...(sinceSec > 0 ? { oldest: oldestParam(sinceSec) } : {}),
			limit: "1",
		}),
	);
	return (answer.messages ?? []).length > 0;
}

/**
 * Read one conversation's window and the threads below it that owe a look.
 * Returns whether the thread scan below the window stopped at its bound with
 * older history left, so replies there may have been missed.
 */
async function walkConversation(
	run: Run,
	team: SignedInTeam,
	conversation: SlackConversationObject,
	plan: MessagesPlan,
	window: ConversationWindow,
	threadsByChannel: Map<string, Set<string>> | null,
): Promise<{ boundHit: boolean }> {
	const last = plan.channelLastTs[conversation.id];
	const { headOldest, repliesSince } = window;
	const key = continuationKey(team, conversation.id);
	// Narrow the fetch plan, never the durable debt below a temporary start.
	const saved = plan.historyContinuations[key] ?? [];
	const belowFloor = saved.flatMap((debt) => {
		if (debt.oldest >= plan.floorSec) return [];
		if (slackTsSeconds(debt.latest) <= plan.floorSec) return [debt];
		// Slack's latest is exclusive; the active run reads the since edge.
		return [{ ...debt, latest: String(plan.floorSec) }];
	});
	const debts = saved
		.flatMap((debt) => narrowToWindow(debt, plan.floorSec) ?? [])
		.sort((a, b) => compareSlackTs(b.latest, a.latest));
	const fetchedThreads = new Set<string>();
	const threadCaps = new Map<string, ThreadContinuation[]>();
	// Threads an earlier run stopped reading at their page cap finish first,
	// from the last reply read; the head walk then does not start them over.
	const owedThreads = plan.threadContinuations[key] ?? {};
	// Replies a temporary scope clips out of an owed interval stay owed as
	// their own intervals, below its start or above its end, without making
	// this conversation partial. Completing the covered suffix alone never
	// settles the parts outside it.
	const preservedThreadDebts: Record<string, ThreadContinuation[]> = {};
	const searchThreads = threadsByChannel?.get(conversation.id);
	const searchRead = new Set(plan.unfinished[key]?.threads_read ?? []);
	const noteSearchRead = (): void => {
		for (const parentTs of searchThreads ?? []) {
			if (
				fetchedThreads.has(parentTs) &&
				!threadCaps.has(parentTs) &&
				preservedThreadDebts[parentTs] === undefined
			) {
				searchRead.add(parentTs);
			}
		}
		if (searchRead.size > 0) {
			plan.unfinished[key] = {
				missed: plan.unfinished[key]?.missed ?? 0,
				replies_since: window.repliesSince,
				threads_read: [...searchRead],
			};
		}
	};
	const untilSec = plan.grant.untilSec;
	for (const [parentTs, debts] of Object.entries(owedThreads)) {
		fetchedThreads.add(parentTs);
		const remaining: ThreadContinuation[] = [];
		for (const debt of debts) {
			const debtLatestSec =
				debt.latest === undefined ? null : slackTsSeconds(debt.latest);
			if (debtLatestSec !== null && debtLatestSec <= plan.floorSec) {
				remaining.push(debt);
				continue;
			}
			if (untilSec !== null && slackTsSeconds(debt.after) >= untilSec) {
				remaining.push(debt);
				continue;
			}
			// The part below the current start: when the start is the grant's
			// own, a reply exactly there is read now; otherwise the fetch asks
			// strictly above the start, so a reply exactly there stays owed.
			if (slackTsSeconds(debt.after) < plan.floorSec) {
				const lowerLatest =
					plan.floorSec === plan.grant.sinceSec
						? String(plan.floorSec)
						: (plan.floorSec + 0.000001).toFixed(6);
				remaining.push({
					after: debt.after,
					latest:
						debt.latest !== undefined &&
						compareSlackTs(debt.latest, lowerLatest) < 0
							? debt.latest
							: lowerLatest,
				});
			}
			const afterTs =
				plan.floorSec > slackTsSeconds(debt.after)
					? plan.floorSec === plan.grant.sinceSec
						? oldestParam(plan.floorSec)
						: String(plan.floorSec)
					: debt.after;
			const fetchLatest =
				debt.latest !== undefined &&
				(untilSec === null || slackTsSeconds(debt.latest) <= untilSec)
					? debt.latest
					: untilSec === null
						? undefined
						: String(untilSec);
			const capped = run.budget.shouldStop()
				? afterTs
				: await emitThread(
						run,
						team,
						conversation.id,
						parentTs,
						false,
						afterTs,
						fetchLatest,
					);
			if (capped !== null) {
				threadCaps.set(parentTs, [
					...(threadCaps.get(parentTs) ?? []),
					{
						after: capped,
						...(debt.latest === undefined ? {} : { latest: debt.latest }),
					},
				]);
			} else if (
				untilSec !== null &&
				(debtLatestSec === null || debtLatestSec > untilSec)
			) {
				// The part above the grant's end was not read: it stays owed
				// for a wider grant, starting just below the end so a reply
				// exactly there is read then.
				remaining.push({
					after: (untilSec - 0.000001).toFixed(6),
					...(debt.latest === undefined ? {} : { latest: debt.latest }),
				});
			}
		}
		if (remaining.length > 0) {
			preservedThreadDebts[parentTs] = mergeThreadDebts(remaining);
		}
	}
	// While a tail is owed, only read new history at the head; repeating the
	// full overlap can exhaust every page before the tail gets a turn.
	// Keep the overlap for reply discovery and resume it after the tail settles.
	const headReadOldest =
		untilSec === null && debts.length > 0
			? debts.reduce(
					(oldest, debt) => Math.max(oldest, Number(oldestParam(slackTsSeconds(debt.top)))),
					headOldest,
				)
			: headOldest;
	const head = await walkHistory(
		run,
		team,
		conversation,
		{
			activeSince: headOldest,
			latest: capLatest(null, untilSec),
			oldest: headReadOldest,
			threadsOnly: false,
		},
		fetchedThreads,
		threadCaps,
	);
	let newest = head.newestTs;
	if (head.stoppedAt !== null) {
		// Even the head of the conversation did not fit in the page cap. What
		// was read stays read; the next run resumes below it and, because the
		// old resume point (if any) lies further down, still reaches it.
		plan.historyContinuations[key] = mergeDebts([
			{
				latest: head.stoppedAt,
				oldest: headReadOldest,
				top: newestTs(head.newestTs, undefined),
			},
			...saved,
		]);
		saveThreadCaps(plan, key, threadCaps, preservedThreadDebts);
		noteSearchRead();
		throw new SlackApiError(
			"conversations.history",
			PAGE_CAP_REASON,
			true,
			null,
		);
	}
	// Edits and reactions of the last week, which the head left out. Read only
	// after the place in the owed history is saved: a failure here must not hold
	// that history back.
	const refreshOverlap = async (): Promise<void> => {
		if (headReadOldest <= headOldest) return;
		try {
			await walkHistory(
				run,
				team,
				conversation,
				{
					// Late replies are looked for by themselves.
					activeSince: Infinity,
					latest: (headReadOldest + 0.000002).toFixed(6),
					oldest: headOldest,
					threadsOnly: false,
				},
				fetchedThreads,
				threadCaps,
				REFRESH_PAGES,
			);
		} catch (error) {
			// An answer that cannot be read ends the sync, and with it the place.
			// These messages are stored; the full overlap, read again once nothing
			// is owed, reports it.
			if (
				!(error instanceof SlackApiError) ||
				isHostFault(error) ||
				error.retryable ||
				error.refusedBySlack
			) {
				throw error;
			}
			await run.ctx.progress(
				`Could not look for edits of the last week in ${conversationLabel(conversation)}`,
				{ stream: "messages" },
			);
		}
	};
	// The head is read; the older history earlier runs left is read from where
	// they stopped, each interval down to the floor it was walking to. Whatever
	// stays unread is kept as its own interval, never folded into another.
	const owed: HistoryContinuation[] = [...belowFloor];
	let tailCapped = false;
	for (const debt of debts) {
		if (tailCapped) {
			owed.push(debt);
			continue;
		}
		const tail = await walkHistory(
			run,
			team,
			conversation,
			{
				activeSince: debt.oldest,
				latest: capLatest(debt.latest, untilSec),
				oldest: debt.oldest,
				threadsOnly: false,
			},
			fetchedThreads,
			threadCaps,
		);
		// What lies between the grant's until and the top of this interval was
		// not read: it stays owed for a wider grant, starting exactly at the
		// until (the grant's end is exclusive, so a message at it is not read
		// yet), and the cursor does not take on this interval's newest message.
		const aboveUntil =
			untilSec !== null && untilSec < slackTsSeconds(debt.latest);
		if (aboveUntil) {
			owed.push({
				...debt,
				oldest: debt.oldest >= untilSec ? debt.oldest : untilSec - 0.000001,
			});
		}
		if (tail.stoppedAt !== null) {
			owed.push({ ...debt, latest: tail.stoppedAt });
			tailCapped = true;
		} else if (!aboveUntil) {
			newest = withinGrant(plan.grant, newest, debt.top);
		}
	}
	if (tailCapped) {
		// The head finished, so its newly read top can also be carried on the
		// remaining tail. This keeps the next head bounded as arrivals continue.
		plan.historyContinuations[key] = mergeDebts(
			untilSec === null && newest !== null
				? owed.map((debt) => ({ ...debt, top: newestTs(debt.top, newest ?? undefined) }))
				: owed,
		);
		saveThreadCaps(plan, key, threadCaps, preservedThreadDebts);
		await refreshOverlap();
		noteSearchRead();
		throw new SlackApiError(
			"conversations.history",
			PAGE_CAP_REASON,
			true,
			null,
		);
	}
	if (owed.length > 0) {
		plan.historyContinuations[key] = mergeDebts(owed);
	} else {
		delete plan.historyContinuations[key];
	}
	// The dropped debts' newest message was read before they were saved.
	for (const debt of saved) {
		if (
			!debts.some(
				(kept) => kept.top === debt.top && kept.latest === debt.latest,
			)
		) {
			newest = withinGrant(plan.grant, newest, debt.top);
		}
	}
	let boundHit = false;
	// Threads search named and there was no time for: the next run asks search
	// again from the reply time noted for this conversation.
	let threadsLeft = false;
	if (threadsByChannel !== null) {
		// Threads search saw a reply in: their parents may be far below the floor.
		// One of them is read however late it is, so every part gets further.
		let started = false;
		for (const parentTs of searchThreads ?? []) {
			if (searchRead.has(parentTs) || fetchedThreads.has(parentTs)) {
				continue;
			}
			if (started && run.budget.shouldStop()) {
				threadsLeft = true;
				break;
			}
			started = true;
			fetchedThreads.add(parentTs);
			const capped = await emitThread(
				run,
				team,
				conversation.id,
				parentTs,
				true,
			);
			if (capped !== null) {
				threadCaps.set(parentTs, [{ after: capped }]);
			}
		}
	} else if (headOldest > 0) {
		// Search did not name the threads: scan the month below the starting
		// line for parents with a reply the conversation still owes a look at.
		const scanOldest = Math.max(0, headOldest - THREAD_LOOKBACK_SECONDS);
		await walkHistory(
			run,
			team,
			conversation,
			{
				activeSince: repliesSince,
				latest: capLatest(headOldest, untilSec),
				oldest: scanOldest,
				threadsOnly: true,
			},
			fetchedThreads,
			threadCaps,
		);
		// Older parents than the scan reached may have replies too; whether
		// any exist is one small read, and a conversation with older history
		// is reported instead of being taken as fully read.
		boundHit =
			scanOldest > 0 &&
			(await hasHistoryBefore(run, team, conversation.id, scanOldest));
	}
	if (
		newest !== null &&
		(last === undefined || slackTsSeconds(newest) > slackTsSeconds(last))
	) {
		plan.channelLastTs[conversation.id] = newest;
	}
	saveThreadCaps(plan, key, threadCaps, preservedThreadDebts);
	await refreshOverlap();
	noteSearchRead();
	if (threadCaps.size > 0 || threadsLeft) {
		// The messages are read and the cursor moved; the long threads finish
		// next run from where they stopped. Until then the conversation is partial.
		throw new SlackApiError(
			"conversations.replies",
			PAGE_CAP_REASON,
			true,
			null,
		);
	}
	return { boundHit };
}

/**
 * A saved history continuation cut to the current window: its floor is never
 * below the window's start, and null when nothing of it is left inside.
 */
function narrowToWindow(
	saved: HistoryContinuation | undefined,
	windowStartSec: number,
): HistoryContinuation | undefined {
	if (saved === undefined) return undefined;
	const oldest = Math.max(saved.oldest, windowStartSec);
	if (oldest >= slackTsSeconds(saved.latest)) return undefined;
	return { ...saved, oldest };
}

/**
 * Owed intervals as a disjoint, ordered list: those that overlap or touch
 * become one, so a conversation never carries two debts for the same span.
 */
function mergeDebts(
	debts: readonly HistoryContinuation[],
): HistoryContinuation[] {
	const ordered = [...debts].sort((a, b) => a.oldest - b.oldest);
	const merged: HistoryContinuation[] = [];
	for (const debt of ordered) {
		const last = merged.at(-1);
		if (last !== undefined && debt.oldest <= slackTsSeconds(last.latest)) {
			merged[merged.length - 1] = {
				latest: newestTs(last.latest, debt.latest),
				oldest: last.oldest,
				top: newestTs(last.top, debt.top),
			};
		} else {
			merged.push({ ...debt });
		}
	}
	return merged;
}

/** `newest`, or the newer of it and `carried` when `carried` lies inside the grant. */
function withinGrant(
	grant: GrantWindow,
	newest: string | null,
	carried: string,
): string | null {
	return inGrant(grant, carried) ? newestTs(newest, carried) : newest;
}

/** The newer of two ts values; either may be missing. */
function newestTs(a: string | null, b: string | undefined): string {
	if (a === null) return b ?? "0";
	if (b === undefined) return a;
	return compareSlackTs(a, b) >= 0 ? a : b;
}

/**
 * Owed thread intervals as a disjoint, ordered list: overlapping or
 * touching ones become one.
 */
function mergeThreadDebts(
	debts: readonly ThreadContinuation[],
): ThreadContinuation[] {
	const ordered = debts
		.filter(
			(debt) =>
				debt.latest === undefined || compareSlackTs(debt.after, debt.latest) < 0,
		)
		.sort((a, b) => compareSlackTs(a.after, b.after));
	const merged: ThreadContinuation[] = [];
	for (const debt of ordered) {
		const last = merged.at(-1);
		if (
			last !== undefined &&
			(last.latest === undefined || compareSlackTs(debt.after, last.latest) <= 0)
		) {
			if (last.latest !== undefined) {
				if (debt.latest === undefined) {
					delete last.latest;
				} else if (compareSlackTs(debt.latest, last.latest) > 0) {
					last.latest = debt.latest;
				}
			}
		} else {
			merged.push({ ...debt });
		}
	}
	return merged;
}

/** Remember which threads of a conversation still owe replies, and forget the ones that finished. */
function saveThreadCaps(
	plan: MessagesPlan,
	key: string,
	threadCaps: Map<string, ThreadContinuation[]>,
	preserved: Record<string, ThreadContinuation[]> = {},
): void {
	const owed: Record<string, ThreadContinuation[]> = {};
	for (const parentTs of new Set([
		...Object.keys(preserved),
		...threadCaps.keys(),
	])) {
		const debts = mergeThreadDebts([
			...(preserved[parentTs] ?? []),
			...(threadCaps.get(parentTs) ?? []),
		]);
		if (debts.length > 0) owed[parentTs] = debts;
	}
	if (Object.keys(owed).length === 0) {
		delete plan.threadContinuations[key];
		return;
	}
	plan.threadContinuations[key] = owed;
}

/** File a conversation left to retry: a DETAIL_GAP that also carries the replies it still owes a look for. */
async function emitConversationGap(
	run: Run,
	team: SignedInTeam,
	conversation: SlackConversationObject,
	window: ConversationWindow,
	outcome: MessagesOutcome,
	gap: {
		error: { class: string; httpStatus: number | null; message: string };
		reason: "rate_limited" | "retry_exhausted" | "temporary_unavailable";
	},
): Promise<void> {
	outcome.gaps.push(conversation.id);
	await emitDetailGap(run.ctx, {
		error: {
			class: gap.error.class,
			...(gap.error.httpStatus === null
				? {}
				: { httpStatus: gap.error.httpStatus }),
			message: gap.error.message,
		},
		locator: {
			kind: "slack_conversation",
			channel_id: conversation.id,
			team_id: team.id,
			thread_replies_since: window.repliesSince,
		},
		reason: gap.reason,
		recordKey: conversation.id,
		stream: "messages",
	});
}

/** Note a conversation this run had no time for, with the replies it owes a look for. */
function leaveForNextRun(
	plan: MessagesPlan,
	team: SignedInTeam,
	conversation: SlackConversationObject,
	window: ConversationWindow,
	opened: boolean,
): void {
	const key = continuationKey(team, conversation.id);
	const read = plan.unfinished[key]?.threads_read;
	plan.unfinished[key] = {
		missed: opened ? 0 : (plan.unfinished[key]?.missed ?? 0) + 1,
		replies_since: window.repliesSince,
		...(read === undefined ? {} : { threads_read: read }),
	};
}

/**
 * The conversations this run reads, in order. A run that goes on with an earlier
 * one reads only what that one left: those that waited longest first, then those
 * it left in the middle. So a history longer than one run never keeps the same
 * conversations waiting, and comes to an end.
 */
function toReadNow(
	conversations: readonly SlackConversationObject[],
	plan: MessagesPlan,
	team: SignedInTeam,
): SlackConversationObject[] {
	const missed = ({ id }: SlackConversationObject): number =>
		plan.unfinished[continuationKey(team, id)]?.missed ?? -1;
	return conversations
		.filter(({ id }) => !plan.goesOn || missed({ id }) >= 0)
		.sort((a, b) => missed(b) - missed(a));
}

/** The workspaces, the one with the conversation that waited longest first. */
function teamsInReadingOrder(
	teams: readonly SignedInTeam[],
	{ unfinished }: MessagesPlan,
): SignedInTeam[] {
	const missed = (team: SignedInTeam): number =>
		Math.max(
			-1,
			...unfinishedIn(unfinished, team).map(
				(key) => unfinished[key]?.missed ?? -1,
			),
		);
	return [...teams].sort((a, b) => missed(b) - missed(a));
}

/** Read one conversation, filing the outcome; only faults that end the run escape. */
async function readConversation(
	run: Run,
	team: SignedInTeam,
	conversation: SlackConversationObject,
	plan: MessagesPlan,
	window: ConversationWindow,
	threadsByChannel: Map<string, Set<string>> | null,
	outcome: MessagesOutcome,
): Promise<void> {
	await run.ctx.progress(`Reading ${conversationLabel(conversation)}`, {
		count: run.messagesEmitted,
		stream: "messages",
	});
	try {
		const { boundHit } = await walkConversation(
			run,
			team,
			conversation,
			plan,
			window,
			threadsByChannel,
		);
		delete plan.unfinished[continuationKey(team, conversation.id)];
		if (!boundHit) {
			outcome.hydrated.push(conversation.id);
			return;
		}
		// The window itself was read, so its cursor moved; the threads below
		// the scan were not all looked at. The gap carries the oldest reply
		// still owed, so a later run with search back looks that far again.
		await emitConversationGap(run, team, conversation, window, outcome, {
			error: {
				class: "collection_bound",
				httpStatus: null,
				message: THREAD_SCAN_BOUND_REASON,
			},
			reason: "temporary_unavailable",
		});
	} catch (error) {
		if (!(error instanceof SlackApiError) || isHostFault(error)) {
			throw error;
		}
		if (error.reason === PAGE_CAP_REASON && run.budget.shouldStop()) {
			// Not a fault: everything read is stored and its place is noted.
			leaveForNextRun(plan, team, conversation, window, true);
			outcome.paused.push(conversation.id);
			return;
		}
		delete plan.unfinished[continuationKey(team, conversation.id)];
		if (!error.retryable) {
			// Slack will keep answering the same way; a gap would never close.
			if (error.refusedBySlack && CONVERSATION_REFUSALS.has(error.reason)) {
				outcome.refused.push(conversation.id);
				return;
			}
			// An answer this connector cannot parse is a permanent fault on data
			// the owner owns: Slack will answer the same unparseable shape on
			// every run, so a DETAIL_GAP here would be re-attempted forever
			// while every run stayed partial. Throwing ends the run closed with
			// the source_unreadable skip the runtime surfaces, instead of an
			// eternally retryable temporary_unavailable gap.
			throw error;
		}
		await emitConversationGap(run, team, conversation, window, outcome, {
			error: {
				class: "upstream_pressure",
				httpStatus: error.httpStatus,
				message: error.reason,
			},
			reason:
				error.reason === "ratelimited"
					? "rate_limited"
					: error.reason === PAGE_CAP_REASON ||
							error.reason === PAGINATION_INCOMPLETE_REASON
						? "temporary_unavailable"
						: "retry_exhausted",
		});
	}
}

/**
 * The pending `messages` gaps the runtime served for prior runs, keyed by the
 * conversation the gap hangs off. The run's first page is `detailGaps`; the
 * rest, if any, come from `requestDetailGapPage` until a page answers with
 * nothing this run has not already seen. Empty when the host offered no gap
 * service, so there is nothing to recover. Read once per run: every
 * workspace settles its own conversations' gaps from the same map.
 */
async function pendingDetailGaps(
	ctx: SlackBrowserCollectContext,
): Promise<Map<string, PendingGap[]>> {
	const messages = new Map<string, PendingGap[]>();
	const seen = new Set<string>();
	const entry = (gap: DetailGapStartEntry): PendingGap => {
		const teamId = gap.detail_locator?.team_id;
		const repliesSince = gap.detail_locator?.thread_replies_since;
		return {
			gapId: gap.gap_id,
			...(gap.lease_id === undefined ? {} : { leaseId: gap.lease_id }),
			...(typeof teamId === "string" && teamId !== "" ? { teamId } : {}),
			...(typeof repliesSince === "number" && Number.isFinite(repliesSince)
				? { repliesSince }
				: {}),
		};
	};
	const add = (gap: DetailGapStartEntry): void => {
		// The runtime answers with the gaps still pending, so recovered ones
		// drop out and one re-emitted this run comes back, already seen.
		if (seen.has(gap.gap_id)) {
			return;
		}
		seen.add(gap.gap_id);
		const key = String(gap.record_key);
		if (key === "") {
			return;
		}
		if (gap.stream !== "messages") {
			return;
		}
		const list = messages.get(key);
		if (list === undefined) {
			messages.set(key, [entry(gap)]);
		} else {
			list.push(entry(gap));
		}
	};
	const first = ctx.detailGaps ?? [];
	for (const gap of first) {
		add(gap);
	}
	// Later pages exist only past a first page START carried. With none, there
	// is nothing to page, and a host that does not page gaps would leave the
	// request unanswered and the run waiting forever.
	if (first.length === 0 || typeof ctx.requestDetailGapPage !== "function") {
		return messages;
	}
	for (;;) {
		const page = await ctx.requestDetailGapPage({ streams: ["messages"] });
		const unseen = page.filter((gap) => !seen.has(gap.gap_id));
		if (unseen.length === 0) {
			return messages;
		}
		for (const gap of unseen) {
			add(gap);
		}
	}
}

/** A pending gap filed for this workspace, or one that does not say which. */
const gapIsFor = (gap: PendingGap, team: SignedInTeam): boolean =>
	gap.teamId === undefined || gap.teamId === team.id;

/**
 * Close the pending gaps of conversations this workspace settled: read to
 * their end, refused to this session, or gone from the workspace's complete
 * conversation list (the owner left, or the allowlist or channel kinds now
 * leave them out). A gone conversation will never be read again, so its gap
 * would otherwise stay open for good. Only gaps filed for this workspace are
 * closed as gone: in a run over several workspaces, another workspace's
 * conversations are absent from this list without having gone anywhere.
 */
async function settlePendingGaps(
	run: Run,
	team: SignedInTeam,
	listed: ReadonlySet<string>,
	outcome: MessagesOutcome,
): Promise<void> {
	const pending = run.pendingGaps;
	if (pending === null) {
		return;
	}
	const settled = new Set([...outcome.hydrated, ...outcome.refused]);
	for (const [id, gaps] of [...pending]) {
		const closing = gaps.filter((gap) =>
			settled.has(id)
				? gapIsFor(gap, team)
				: !listed.has(id) && gap.teamId === team.id,
		);
		if (closing.length === 0) {
			continue;
		}
		for (const gap of closing) {
			await run.ctx.emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: gap.gapId,
				...(gap.leaseId === undefined ? {} : { lease_id: gap.leaseId }),
				record_key: id,
				stream: "messages",
			});
		}
		const left = gaps.filter((gap) => !closing.includes(gap));
		if (left.length === 0) {
			pending.delete(id);
		} else {
			pending.set(id, left);
		}
	}
}

function oldestOf(a?: number, b?: number): number | undefined {
	return a === undefined || b === undefined ? (a ?? b) : Math.min(a, b);
}

/** The oldest reply time a conversation's pending gaps for this workspace still owe. */
function pendingRepliesSince(
	run: Run,
	team: SignedInTeam,
	conversationId: string,
): number | undefined {
	let oldest: number | undefined;
	for (const gap of run.pendingGaps?.get(conversationId) ?? []) {
		if (gapIsFor(gap, team) && gap.repliesSince !== undefined) {
			oldest =
				oldest === undefined
					? gap.repliesSince
					: Math.min(oldest, gap.repliesSince);
		}
	}
	return oldest;
}

async function collectMessages(
	run: Run,
	team: SignedInTeam,
	conversations: readonly SlackConversationObject[],
	plan: MessagesPlan,
): Promise<void> {
	// This workspace's messages, for its files report: another workspace's
	// messages, already in the run's list, stay out.
	const readFrom = run.messagesRead.length;
	run.pendingGaps ??= await pendingDetailGaps(run.ctx);
	// A conversation that is no longer listed would be waited for in vain.
	const listed = new Set(conversations.map(({ id }) => id));
	for (const key of unfinishedIn(plan.unfinished, team)) {
		if (!listed.has(key.slice(continuationKey(team, "").length))) {
			delete plan.unfinished[key];
		}
	}
	const toRead = toReadNow(conversations, plan, team);
	const windows = new Map<string, ConversationWindow>();
	const repliesCheckedSec = repliesCheckedFor(plan, team, conversations);
	for (const conversation of toRead) {
		windows.set(
			conversation.id,
			conversationWindow(
				plan,
				team,
				conversation.id,
				repliesCheckedSec,
				oldestOf(
					pendingRepliesSince(run, team, conversation.id),
					plan.unfinished[continuationKey(team, conversation.id)]?.replies_since,
				),
			),
		);
	}
	// Search reaches back to the oldest reply any conversation still owes a
	// look for. A conversation read from its very beginning finds every thread
	// on the way and owes none.
	const owed = [...windows.values()]
		.filter((window) => window.headOldest > 0)
		.map((window) => window.repliesSince);
	const threadsByChannel =
		owed.length === 0
			? null
			: await discoverThreads(run, team, Math.min(...owed));
	const clamped = [...windows.values()].filter((w) => w.clamped).length;
	if (clamped > 0) {
		await run.ctx.progress(
			`${clamped} conversations were last read longer ago than SLACK_MAX_BACKFILL_DAYS allows; they are read from ${run.options.maxBackfillDays} days back`,
			{ stream: "messages" },
		);
	}
	const outcome: MessagesOutcome = {
		gaps: [],
		hydrated: [],
		notStarted: [],
		paused: [],
		refused: [],
	};
	// While there is time, each of them is read from its own starting line:
	// the floor for a first read, a week before its stored cursor for a later one.
	// There is no
	// quiet skip: the web client's counts move only when a message lands, so
	// they cannot vouch for a reaction or an edit landing on the newest
	// message they already report, and skipping on them would drop exactly
	// those changes for good.
	await run.ctx.progress(
		`Reading ${toRead.length} of ${conversations.length} conversations`,
		{ stream: "messages" },
	);
	await runPool(toRead, run.concurrency, (conversation) => {
		const window = windows.get(conversation.id);
		if (window === undefined) {
			return Promise.resolve();
		}
		if (run.conversationStarted && run.budget.shouldStop()) {
			leaveForNextRun(plan, team, conversation, window, false);
			outcome.notStarted.push(conversation.id);
			return Promise.resolve();
		}
		run.conversationStarted = true;
		return readConversation(
			run,
			team,
			conversation,
			plan,
			window,
			threadsByChannel,
			outcome,
		);
	});
	// Only now, with every conversation read, or noted with the replies it still
	// owes, does the workspace's time move. A run that goes on with an earlier one
	// read only what that one left, so it keeps the time the first part gave.
	const checkedSec = plan.goesOn ? repliesCheckedSec : plan.runSec;
	if (checkedSec !== null) plan.repliesCheckedByTeam[team.id] = checkedSec;
	// A conversation read to its end closes the gaps prior runs filed for it,
	// and so does one that is refused or no longer listed: each pending gap
	// resolves with its own id, so the runtime's ledger does not keep owing a
	// conversation that now reads clean or that the run will never read again.
	await settlePendingGaps(
		run,
		team,
		listed,
		outcome,
	);
	await run.ctx.progress(
		`Messages: ${run.messagesEmitted} read from ${outcome.hydrated.length} conversations; ${outcome.refused.length} not readable, ${outcome.gaps.length} to retry next run${outcome.paused.length + outcome.notStarted.length > 0 ? `; no time left for ${outcome.notStarted.length}, ${outcome.paused.length} read in part` : ""}`,
		{ count: run.messagesEmitted, stream: "messages" },
	);
	// A conversation Slack refuses to this session (not_in_channel and the
	// like) is outside the inventory the owner can read: it is counted in
	// the progress above and left out of the required keys, so one refused
	// conversation cannot hold the messages checkpoint back on every run. The
	// coverage does not name it: the server ends a sync whose optional skip is
	// not also a required key. Any other lasting failure — an answer this
	// connector cannot parse among them — is never left out like that: it is a
	// fault on data the owner owns, and a permanent one (Slack answers the same
	// shape every run), so it ends the run closed with source_unreadable instead
	// of filing an eternally retried gap. The boundary is reported once for the
	// whole run when it finishes, every workspace's keys together.
	// A conversation there was no time for is not a required key either: the run
	// says that more is to come, and the next one goes on with it.
	const notRequired = new Set([
		...outcome.refused,
		...outcome.paused,
		...outcome.notStarted,
	]);
	const coverage = run.messagesCoverage;
	for (const id of outcome.paused) coverage.paused.add(id);
	coverage.notStarted += outcome.notStarted.length;
	for (const conversation of toRead) {
		if (!notRequired.has(conversation.id)) {
			coverage.required.add(conversation.id);
		}
	}
	for (const id of outcome.gaps) {
		coverage.gaps.add(id);
	}
	for (const id of outcome.hydrated) {
		coverage.hydrated.add(id);
	}
	// files is its own checkpoint parent: a conversation left to retry means
	// the window's files are not all read, so the files STATE is withheld this
	// run. A file Slack served with no id can never become a record (it has
	// nothing to be keyed by) and Slack serves it the same way on every run:
	// it is reported here and does not hold the checkpoint back. It is not a
	// DETAIL_GAP either: no retry can close it, and files has no parent
	// stream to hang a gap off.
	const teamMessages = run.messagesRead.slice(readFrom);
	const idlessFiles = teamMessages.filter((id) => run.fileGaps.has(id)).length;
	// Accumulated across teams: a later team that reads clean must not clear
	// an earlier team's conversations left to retry.
	run.filesIncomplete ||=
		outcome.gaps.length + outcome.paused.length + outcome.notStarted.length > 0;
	if (wants(run, "files") && (outcome.gaps.length > 0 || idlessFiles > 0)) {
		await run.ctx.progress(
			`Files: ${outcome.gaps.length} conversations to retry${run.filesIncomplete ? " (not checkpointed this run)" : ""}; ${idlessFiles} messages named a file Slack served with no id`,
			{ stream: "files" },
		);
	}
}

/** Whether conversations are left only because this run's time was up. */
function ranOutOfTime(run: Run): boolean {
	const { notStarted, paused } = run.messagesCoverage;
	return notStarted + paused.size > 0;
}

/**
 * The run's coverage, once per stream, after every workspace was read: each
 * full scan's size summed across workspaces, and the messages boundary with
 * the derived streams that hang off the messages read.
 */
async function emitRunCoverage(
	run: Run,
	plan: MessagesPlan | null,
): Promise<void> {
	for (const stream of FINGERPRINTED) {
		const considered = run.fullScanConsidered.get(stream);
		if (considered === undefined || run.failed.has(stream)) {
			continue;
		}
		await run.ctx.emit(buildFullScanCoverageMessage(stream, considered));
	}
	if (plan === null) {
		return;
	}
	// A conversation shared between two workspaces (Slack Connect) is one key:
	// left to retry if either read left it, hydrated only if none did.
	const { gaps, hydrated, notStarted, required } = run.messagesCoverage;
	const hydratedKeys = [...hydrated].filter((id) => !gaps.has(id));
	const paused = [...run.messagesCoverage.paused].filter(
		(id) => !required.has(id),
	).length;
	const considered = required.size + paused;
	const stream = MESSAGE_FAMILY.find((name) => wants(run, name));
	if ((stream === "messages" || stream === "files") && ranOutOfTime(run)) {
		await run.ctx.emit(
			moreToCome({
				stream,
				boundary: "conversations",
				reason: "conversations_deferred",
				message: `This sync had no time left for ${notStarted} of your conversations, and ${paused} are read in part; the next one goes on with them`,
				positionSaved: true,
				read: considered,
			}),
		);
	}
	await emitDetailCoverage(run.ctx, {
		considered,
		covered: hydratedKeys.length + paused,
		gapKeys: [...gaps],
		hydratedKeys,
		requiredKeys: [...required],
		stateStream: "messages",
		stream: "messages",
	});
	// message_attachments and reactions hang off each message read: their
	// parent boundary is the messages this run read, and their details ride
	// on the message object, so no message can be read without them. Only
	// people behind a reaction can be missing: that message is not covered.
	for (const stream of ["message_attachments", "reactions"] as const) {
		if (!wants(run, stream)) {
			continue;
		}
		const considered = run.messagesRead.length;
		const covered =
			considered - (stream === "reactions" ? run.reactionsShort.size : 0);
		// Without its own notice a stream looks complete while messages are
		// still to come. Only what was read in full counts as read.
		if (ranOutOfTime(run)) {
			await run.ctx.emit(
				moreToCome({
					stream,
					boundary: "messages",
					reason: "messages_deferred",
					message: `The messages still to come bring their ${stream === "reactions" ? "reactions" : "attachments"} with them`,
					positionSaved: true,
					read: covered,
				}),
			);
		}
		await emitDetailCoverage(run.ctx, {
			considered,
			covered,
			hydratedKeys: run.messagesRead,
			requiredKeys: run.messagesRead,
			stateStream: "messages",
			stream,
		});
	}
}

// ─── Optional directory streams ─────────────────────────────────────────

async function readUserGroups(
	run: Run,
	team: SignedInTeam,
): Promise<RecordData[]> {
	const answer = parseAnswer(
		userGroupsListSchema,
		"usergroups.list",
		await run.api.call(team.id, "usergroups.list", {
			include_users: "true",
			include_count: "true",
			include_disabled: "true",
		}),
	);
	return (answer.usergroups ?? []).map(buildUserGroup);
}

async function readReminders(
	run: Run,
	team: SignedInTeam,
): Promise<RecordData[]> {
	const answer = parseAnswer(
		remindersListSchema,
		"reminders.list",
		await run.api.call(team.id, "reminders.list", {}),
	);
	return (answer.reminders ?? []).map(buildReminder);
}

async function readStars(run: Run, team: SignedInTeam): Promise<RecordData[]> {
	const pages = await listAll(
		run,
		team.id,
		"stars.list",
		{ count: "100" },
		starsListSchema,
	);
	return pages.flatMap((page) => (page.items ?? []).map(buildStar));
}

/**
 * An optional stream Slack refuses for good (`missing_scope`, a method the
 * workspace no longer serves) is skipped with a reason; the rest of the run
 * continues. A retryable failure — a rate limit, a 5xx, a page cap — is not
 * one: it ends the run so the runtime retries it whole, the same way a
 * required stream's failure does. A session rejection still ends the run.
 */
async function collectOptional(
	run: Run,
	team: SignedInTeam,
	stream: FingerprintedStream,
	read: () => Promise<RecordData[]>,
): Promise<void> {
	if (!wants(run, stream) || run.failed.has(stream)) {
		return;
	}
	await run.ctx.progress(`Reading ${stream.replace("_", " ")}`, { stream });
	let records: RecordData[];
	try {
		records = await read();
	} catch (error) {
		if (
			!(error instanceof SlackApiError) ||
			isHostFault(error) ||
			error.retryable
		) {
			throw error;
		}
		run.failed.add(stream);
		await run.ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "optional_stream_failed",
			message: `Slack did not serve ${error.method} for ${team.name || team.id}: ${error.reason}`,
			diagnostics: { method: error.method, reason: error.reason },
		});
		return;
	}
	for (const record of records) {
		await emitFingerprinted(run, stream, record);
	}
	countFullScan(run, stream, records.length);
}

// ─── Run ────────────────────────────────────────────────────────────────

async function collectTeam(
	run: Run,
	team: SignedInTeam,
	plan: MessagesPlan | null,
): Promise<void> {
	await run.ctx.progress(
		`Reading workspace ${team.name || team.domain || team.id}`,
		{ stream: "workspace" },
	);
	if (wants(run, "workspace")) {
		await collectWorkspace(run, team);
	}
	if (wants(run, "users")) {
		await collectUsers(run, team);
	}
	// Channels are the parent every message references: when the message
	// family is requested, the conversations it reads are listed and their
	// channel records emit too, whatever the requested set says, so no
	// message lands without its parent channel in the same run.
	const conversations =
		wants(run, "channels") || plan !== null
			? await listConversations(run, team)
			: [];
	if (wants(run, "channels") || plan !== null) {
		await collectChannels(run, conversations);
	}
	if (plan !== null) {
		await collectMessages(run, team, conversations, plan);
	}
	await collectOptional(run, team, "user_groups", () =>
		readUserGroups(run, team),
	);
	await collectOptional(run, team, "reminders", () => readReminders(run, team));
	await collectOptional(run, team, "stars", () => readStars(run, team));
}

interface Abort {
	/**
	 * Which lasting way the run ended. The SKIP_RESULT reason is spelled out
	 * as a literal per branch at the emission site, so every emitted reason
	 * code stays a finite, statically visible set.
	 */
	kind: "challenge" | "session" | "interrupted" | "unrecognised";
	message: string;
}

/** The SKIP_RESULT every requested stream gets when the run cannot go on; anything unexpected is rethrown. */
function classifyAbort(error: unknown): Abort {
	if (error instanceof SlackSessionLostError) {
		return {
			kind: "session",
			message:
				"Slack rejected the browser session while reading. Sign in again and run the connector once more.",
		};
	}
	if (error instanceof SlackApiError) {
		if (isHostFault(error)) {
			return {
				kind: "interrupted",
				message: `The browser page the connector was reading from went away (${error.reason}), so reading stopped. Keep the connector's browser window open until the run finishes.`,
			};
		}
		if (error.reason === CHALLENGE_REASON) {
			// An edge challenge (Cloudflare and the like) answered where JSON
			// was expected. The session is fine and nothing is on fire: the
			// owner passes the check in the browser, and the next run reads
			// again from where this one stopped.
			return {
				kind: "challenge",
				message: `Slack (or its edge) is checking this browser with a challenge page (HTTP ${error.httpStatus ?? "unknown status"}). Pass the check in the connector's browser window, then run the connector again.`,
			};
		}
		if (error.retryable) {
			return {
				kind: "interrupted",
				message: `Slack stopped answering ${error.method} (${error.reason}). The next run reads again from where this one stopped.`,
			};
		}
		return {
			kind: "unrecognised",
			message: `Slack answered ${error.method} with ${error.reason}, which this connector does not understand.`,
		};
	}
	throw error;
}

async function finish(
	run: Run,
	plan: MessagesPlan | null,
	abort: Abort | null,
): Promise<void> {
	if (abort !== null) {
		for (const stream of run.ctx.requested.keys()) {
			if (run.failed.has(stream)) {
				continue;
			}
			await run.ctx.emit({
				type: "SKIP_RESULT",
				stream,
				reason:
					abort.kind === "challenge"
						? "source_auth_or_challenge"
						: abort.kind === "session"
							? "sign_in_required"
							: abort.kind === "interrupted"
								? "collection_interrupted"
								: "source_unreadable",
				message: abort.message,
			});
		}
		return;
	}
	await emitRunCoverage(run, plan);
	for (const stream of FINGERPRINTED) {
		const cursor = run.cursors.get(stream);
		if (cursor === undefined || run.failed.has(stream)) {
			continue;
		}
		// Every fingerprinted stream is a full scan: an id the source no longer
		// returns must not keep its fingerprint, or a later re-add would be missed.
		cursor.dropUnseenIds();
		await run.ctx.emit({
			type: "STATE",
			stream,
			// The connector's own clock, not the run envelope's: the record's
			// emitted_at is the runtime's to stamp, and nothing here reads it.
			cursor: {
				synced_at: run.now().toISOString(),
				fingerprints: cursor.toState(),
			},
		});
	}
	// The messages checkpoint follows the walk, not the requested list: a run
	// that read messages only to hang files (or reactions) off them still
	// moved the per-conversation cursors, and the next run reads from there.
	if (plan !== null) {
		await run.ctx.emit({
			type: "STATE",
			stream: "messages",
			cursor: {
				channel_last_ts: plan.channelLastTs,
				floor_ts: plan.nextFloorSec,
				format: 1,
				replies_checked_by_team: plan.repliesCheckedByTeam,
				...(plan.fullRead && ranOutOfTime(run) ? { full_read: true } : {}),
				...(Object.keys(plan.unfinished).length > 0
					? { unfinished: plan.unfinished }
					: {}),
				...(Object.keys(plan.historyContinuations).length > 0
					? {
							history_continuations: Object.fromEntries(
								Object.entries(plan.historyContinuations).map(
									([key, debts]) => [
										key,
										debts.length === 1 ? debts[0] : debts,
									],
								),
							),
						}
					: {}),
				...(Object.keys(plan.threadContinuations).length > 0
					? {
							thread_continuations: Object.fromEntries(
								Object.entries(plan.threadContinuations).map(
									([key, parents]) => [
										key,
										Object.fromEntries(
											Object.entries(parents).map(([parentTs, debts]) => {
												const only = debts.length === 1 ? debts[0] : undefined;
												return [
													parentTs,
													only !== undefined && only.latest === undefined
														? only.after
														: debts,
												];
											}),
										),
									],
								),
							),
						}
					: {}),
			},
		});
		if (wants(run, "files") && !run.filesIncomplete) {
			await run.ctx.emit({
				type: "STATE",
				stream: "files",
				cursor: {
					synced_at: run.now().toISOString(),
					floor_ts: plan.nextFloorSec,
				},
			});
		}
	}
}

export async function collectSlackBrowser(
	ctx: SlackBrowserCollectContext,
	services: SlackBrowserServices,
	teams: readonly SignedInTeam[],
	options: SlackBrowserOptions,
): Promise<void> {
	const run: Run = {
		grant: { sinceSec: 0, untilSec: null },
		api: services.api,
		budget: keepsPlaceOfStoppedRun(ctx)
			? (services.budget ?? startSlackRunBudget())
			: NO_RUN_LIMIT,
		conversationStarted: false,
		concurrency: services.concurrency ?? DEFAULT_CONCURRENCY,
		ctx,
		cursors: new Map(),
		failed: new Set(),
		fullScanConsidered: new Map(),
		messagesCoverage: {
			gaps: new Set(),
			hydrated: new Set(),
			notStarted: 0,
			paused: new Set(),
			required: new Set(),
		},
		pendingGaps: null,
		fullRefresh: ctx.collectionMode === "full_refresh",
		reactionsShort: new Set(),
		messagesRead: [],
		messagesSeen: new Set<string>(),
		messagesEmitted: 0,
		fileGaps: new Map(),
		filesIncomplete: false,
		now: services.now,
		options,
		pageCaps: {
			history: services.pageCaps?.history ?? MAX_PAGES_PER_CONVERSATION,
			thread: services.pageCaps?.thread ?? MAX_PAGES_PER_THREAD,
		},
	};
	for (const stream of FINGERPRINTED) {
		if (wants(run, stream)) {
			run.cursors.set(
				stream,
				openFingerprintCursor(run.fullRefresh ? undefined : ctx.state[stream], {
					excludeFromFingerprint: FINGERPRINT_EXCLUDE[stream],
				}),
			);
		}
	}
	const plan = MESSAGE_FAMILY.some((stream) => wants(run, stream))
		? planMessages(run, teams)
		: null;
	if (plan !== null) run.grant = plan.grant;
	let abort: Abort | null = null;
	try {
		for (const team of plan === null ? teams : teamsInReadingOrder(teams, plan)) {
			await collectTeam(run, team, plan);
		}
	} catch (error) {
		abort = classifyAbort(error);
	}
	await finish(run, plan, abort);
}
