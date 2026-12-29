#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Slack Connector (v0.6.0) — subprocess-wraps slackdump + reads its SQLite output.
 *
 * v0.3 added a `canvases` stream (derived from FILE MODE='quip' rows joined
 * with each channel's canvas metadata). v0.6 adds direct Slack Web API
 * calls (see `slack-api.ts`) for four streams slackdump's archive mode
 * cannot produce:
 *
 *   - stars: `stars.list` — slackdump defines CHUNK type 8 STARRED_ITEMS but
 *     archive mode never emits chunks of that type.
 *   - user_groups: `usergroups.list` — not called in archive mode.
 *   - reminders: `reminders.list` — not called in archive mode.
 *   - dm_read_states: `conversations.info` — archived channel DATA blobs
 *     strip `last_read`/`unread_count_display`.
 *
 * All four are reachable with the SAME session credential (`SLACK_TOKEN`
 * xoxc token + `SLACK_COOKIE` `d` cookie) already captured for slackdump —
 * "slackdump's CLI doesn't call this" was never a source-availability
 * claim. See openspec/changes/complete-slack-bundled-connector-coverage
 * for the evidence trail.
 *

 * Slackdump is AGPL-3.0; we spawn it as a subprocess (arms-length) rather
 * than importing it as a Go library. PDPP's codebase is not covered by the
 * copyleft under FSF's own "mere aggregation" interpretation.
 *
 * Install: `go install github.com/rusq/slackdump/v4/cmd/slackdump@latest` or
 * download from https://github.com/rusq/slackdump/releases. Put on PATH or
 * set SLACKDUMP_BIN.
 *
 * Credentials (from env or INTERACTION kind=credentials):
 *   SLACK_WORKSPACE  subdomain (e.g. "myteam" from myteam.slack.com)
 *   SLACK_TOKEN      xoxc-... (from the browser app's JS bootstrap data)
 *   SLACK_COOKIE     d cookie value
 *
 * Options (read via src/connector-options.js; env today, manifest-declared
 * once connector-configuration-open-question.md resolves):
 *   SLACK_LOOKBACK_DAYS       (int, default 7)
 *   SLACK_CHANNEL_ALLOWLIST   (csv of channel IDs — maps to slackdump positional args)
 *   SLACK_CHANNEL_TYPES       (csv: public,private,im,mpim — default all four)
 *   SLACK_MEMBER_ONLY         (bool, default true — -member-only flag)
 *                             Set false to archive EVERY channel the workspace
 *                             lists, including public channels this account has
 *                             left and channels Slack has archived. The flag
 *                             filters on `is_member` alone; archived is a
 *                             separate axis slackdump never filters on.
 *   SLACK_SKIP_FILES          (bool, default true)
 *
 * PDPP scope mapping:
 *   scope.streams[].time_range.from → slackdump -time-from
 *   scope.streams[].time_range.to   → slackdump -time-to
 *   scope.streams[].resources       → slackdump positional channel IDs
 *   state.archive_dir                → slackdump resume target (incremental)
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainModule, resourceSet } from "@pdpp/connector-protocol";
import {
	describeConnectorArtifactRoot,
	resolveConnectorArtifactDir,
} from "../../packages/polyfill-connectors/src/connector-artifact-root.ts";
import {
	type ConnectorDiagnosticFields,
	connectorDiagnostic,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { readOptions } from "../../packages/polyfill-connectors/src/connector-options.ts";
import {
	buildDetailCoverageMessage,
	buildDetailGap,
	buildFullScanCoverageMessage,
	type CollectContext,
	createConnectorFailure,
	type DetailGapMessage,
	type DetailGapStartEntry,
	type EmittedMessage,
	nowIso,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	planRead,
	type ReadSince,
} from "../../packages/polyfill-connectors/src/start-date.ts";
import {
	archiveHasOtherSignIn,
	archiveHoldsOtherAccountMessages,
	channelsOwedInFull,
	dropRepeatedArchiveRows,
	newestMessageChunk,
	slackAccountKey,
} from "./archive-upkeep.ts";
import {
	buildCanvasRecord,
	buildChannelCanvasIndex,
	buildChannelMembershipRecord,
	buildChannelRecord,
	buildChannelStatsRecord,
	buildDmReadStateRecord,
	buildFileRecord,
	buildMessageAttachmentRecords,
	buildMessageRecord,
	buildReactionRecords,
	buildReminderRecord,
	buildStarRecord,
	buildUserGroupRecord,
	buildUserRecord,
	buildWorkspaceRecord,
	countUnlistedReactions,
	extractMessageTimeRange,
	parseBlob,
	parseMessageRow,
	selectCommittedMaxTs,
	toSlackTime,
	tsToIso,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import {
	fetchAllReminders,
	fetchAllStars,
	fetchAllUserGroups,
	fetchDmReadStates,
	fetchMessageReactions,
	fetchSlackAccount,
	SLACK_API_RETRYABLE_FAILURE_RE,
	SlackApiAuthError,
} from "./slack-api.ts";
import type {
	CanvasRow,
	ChannelRow,
	ChannelUserRow,
	FileRow,
	MessageRow,
	MessagesState,
	SlackdumpRunResult,
	SlackReaction,
	UserRow,
	WorkspaceRow,
} from "./types.ts";

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error;
}

function resolveSlackdumpBin(): string {
	return process.env.SLACKDUMP_BIN || "slackdump";
}

export function formatSlackdumpMissingError(bin: string): string {
	return [
		`slackdump binary not found: ${bin}`,
		"Install slackdump and either put it on PATH or set SLACKDUMP_BIN to its absolute path.",
		"Docker: the stock reference image does not bundle AGPL-3.0 slackdump; build a derived image that installs it or mount the binary into the container and set SLACKDUMP_BIN to that in-container path.",
	].join(" ");
}

/**
 * Slack's archive normalizer marks a deletion-shaped message with the exact
 * boolean `is_tombstone` field. Do not infer deletion from omission, text,
 * timestamps, or any other subtype: a false positive would delete the
 * owner's retained message. The stream guard also prevents this message
 * marker from affecting derived Slack streams.
 */
export function isSlackMessageTombstone(
	stream: string,
	data: RecordData,
): boolean {
	return stream === "messages" && data.is_tombstone === true;
}

// safeAll: typed SQL wrapper. Rows returned as unknown[] → caller casts.
function safeAll<T>(db: DatabaseSync, sql: string): T[] | null {
	try {
		return db.prepare(sql).all() as T[];
	} catch {
		return null;
	}
}

const OPTIONAL_STREAM_FAILED_REASON = "optional_stream_failed";
const MAX_MISSING_CHANNEL_IDS_IN_DIAGNOSTIC = 100;
const SLACK_TS_PATTERN = /^(\d+)\.(\d{6})$/;
const ISO_FRACTION_PATTERN = /\.(\d{1,6})/;

function normalizeStringRecord(value: unknown): Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return {};
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof k === "string" && k && typeof v === "string" && v) {
			out[k] = v;
		}
	}
	return out;
}

function normalizeNumberRecord(value: unknown): Record<string, number> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return {};
	}
	return Object.fromEntries(
		Object.entries(value).filter(
			(entry): entry is [string, number] => typeof entry[1] === "number",
		),
	);
}

function normalizeStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return [
		...new Set(
			value.filter((v): v is string => typeof v === "string" && v.length > 0),
		),
	].sort();
}

function readPriorObservedChannelIds(
	messagesState: MessagesState | undefined,
): string[] {
	return [
		...new Set([
			...normalizeStringArray(messagesState?.observed_channel_ids),
			...Object.keys(normalizeStringRecord(messagesState?.channel_last_ts)),
		]),
	].sort();
}

function currentArchiveChannelIds(db: DatabaseSync): string[] {
	const channels = safeAll<{ id: string }>(
		db,
		`
    SELECT DISTINCT ID AS id
    FROM CHANNEL
    WHERE ID IS NOT NULL AND ID != ''
  `,
	);
	if (channels === null) {
		return [];
	}
	const channelIds = channels.map((r) => r.id);
	const messageChannels = safeAll<{ id: string }>(
		db,
		`
    SELECT DISTINCT CHANNEL_ID AS id
    FROM MESSAGE
    WHERE CHANNEL_ID IS NOT NULL AND CHANNEL_ID != ''
  `,
	);
	if (messageChannels === null) {
		return [];
	}
	return [
		...new Set([...channelIds, ...messageChannels.map((r) => r.id)]),
	].sort();
}

function missingPreviouslyObservedChannelIds(
	priorObservedChannelIds: readonly string[],
	currentChannelIds: readonly string[],
): string[] {
	const current = new Set(currentChannelIds);
	return priorObservedChannelIds.filter((id) => !current.has(id)).sort();
}

/**
 * Channel ids slackdump proved it finished paginating.
 *
 * `CHUNK.FINAL` is slackdump's OWN end-of-pagination marker for a chunk
 * (see its schema: "FINAL SMALLINT NOT NULL DEFAULT FALSE" alongside
 * `NUM_REC`), and `TYPE_ID = 0` is the MESSAGES chunk type per the
 * archive's `TYPES` table. A channel with a final messages chunk is one
 * slackdump walked to the end; a channel with only non-final message
 * chunks was cut short mid-walk.
 *
 * This is the provider-side completeness anchor for Slack messages. It is
 * measured from the archive tool's own bookkeeping, not from anything this
 * connector emitted, and it is the only per-channel completeness fact
 * slackdump exposes — there is no per-channel message count and no
 * `has_more` flag anywhere in the archive schema.
 *
 * Returns an empty set on an archive too old to carry `CHUNK` (the
 * `safeAll` fallback). The caller treats an empty result as "cannot
 * prove", never as "nothing is complete".
 */
function archiveFinalizedChannelIds(db: DatabaseSync): Set<string> {
	const rows = safeAll<{ id: string }>(
		db,
		`
    SELECT DISTINCT CHANNEL_ID AS id
    FROM CHUNK
    WHERE TYPE_ID = 0 AND FINAL = 1 AND CHANNEL_ID IS NOT NULL AND CHANNEL_ID != ''
  `,
	);
	if (rows === null) {
		return new Set();
	}
	return new Set(rows.map((r) => r.id));
}

/**
 * Every channel id in the archive's own CHANNEL inventory — what Slack told
 * slackdump this account can see, independent of how much of each channel
 * was actually archived.
 *
 * This is the denominator side of the message-coverage set comparison:
 * inventory minus finalized is the set of channels whose history is NOT
 * proven complete. On this owner's workspace that difference is large (973
 * channels in PDPP's inventory against 552 with a finalized message chunk
 * across all archives), and before this evidence existed it was entirely
 * invisible.
 */
function archiveInventoryChannelIds(db: DatabaseSync): Set<string> {
	const rows = safeAll<{ id: string }>(
		db,
		`
    SELECT DISTINCT ID AS id
    FROM CHANNEL
    WHERE ID IS NOT NULL AND ID != ''
  `,
	);
	if (rows === null) {
		return new Set();
	}
	return new Set(rows.map((r) => r.id));
}

/**
 * Channels present in the archive's inventory whose message history
 * slackdump never proved it finished walking.
 *
 * Deliberately a SET difference over channel ids, not a count comparison.
 * A count cannot distinguish "we are short N channels" from "we hold N
 * extra" from "N are duplicated", and — critically for a preservation
 * product — a channel we hold history for that Slack has since archived or
 * deleted must NOT read as loss. This asks only the one-directional
 * question: which channels does the SOURCE list that we cannot prove we
 * finished? Channels we hold but Slack no longer lists never appear here.
 */
export function unprovenChannelIds(
	inventory: ReadonlySet<string>,
	finalized: ReadonlySet<string>,
): string[] {
	return [...inventory]
		.filter((id) => !finalized.has(id))
		.sort((a, b) => a.localeCompare(b));
}

/** Per-channel membership facts needed to classify an unproven channel. */
export interface ChannelReachability {
	isArchived: boolean;
	isMember: boolean;
}

/**
 * Does `-member-only` cause slackdump to skip this channel?
 *
 * Mirrors slackdump's own filter exactly. In v4.4.2
 * (`internal/chunk/control/processors.go`):
 *
 *     if c.memberOnly && !structures.IsMember(&ch) { continue }
 *
 * and `structures.IsMember` (`internal/structures/conversation.go`):
 *
 *     if ChannelType(*ch) != CPublic || (ch.ID != "" && ch.ID[0] != 'C') {
 *         return true    // member of any non-public channel by assumption
 *     }
 *     return ch.IsMember
 *
 * Two facts follow, and both were previously stated backwards in this file:
 *
 *   1. The filter reads ONLY `is_member`. `is_archived` is never consulted,
 *      here or anywhere else in slackdump. Archiving a channel does not
 *      remove the account's membership, so an archived channel the account
 *      belongs to IS walked under `-member-only` — verified on this owner's
 *      own Aug-17 archive, where all 15 archived channels were members and
 *      all 15 finished with 16,173 messages collected.
 *   2. Only `C`-prefixed public channels can ever be skipped. DMs, MPIMs and
 *      private channels are unconditionally in scope.
 *
 * So `-member-only` excludes exactly: public channels the account has left or
 * never joined. That is the real axis, and it is orthogonal to archived.
 */
export function memberOnlySkipsChannel(
	id: string,
	facts: ChannelReachability,
): boolean {
	return id.startsWith("C") && !facts.isMember;
}

/**
 * Split unproven channels by whether this run could ever have walked them.
 *
 * `outOfScope` — the run's own configuration guaranteed slackdump would never
 * request this channel's history, so a re-run changes nothing. Under
 * `-member-only` that is precisely the public channels the account is not a
 * member of (see `memberOnlySkipsChannel`). With member-only OFF, nothing is
 * out of scope: slackdump requests every channel Slack enumerates, archived
 * included.
 *
 * `inScope` — slackdump was allowed to walk it and still did not finish. This
 * is the only genuinely unexplained bucket, and the only one a re-archive can
 * close.
 *
 * Being ARCHIVED is deliberately NOT a reason to call a channel out of scope.
 * Slack's `conversations.list` includes archived channels by default
 * (`exclude_archived` defaults to false and slackdump never sets it), so an
 * archived channel that went unwalked is a real gap that must be reported as
 * one. Treating archived as "explained" is what buried this owner's 95
 * archived channels behind a message telling him they were absent by design.
 *
 * A channel missing from `reachability` is treated as IN scope: absent
 * evidence must never silently downgrade a gap into "explained".
 */
export function partitionUnprovenChannels(
	unproven: readonly string[],
	reachability: ReadonlyMap<string, ChannelReachability>,
	memberOnly: boolean,
): { inScope: string[]; outOfScope: string[] } {
	const inScope: string[] = [];
	const outOfScope: string[] = [];
	for (const id of unproven) {
		const facts = reachability.get(id);
		if (memberOnly && facts && memberOnlySkipsChannel(id, facts)) {
			outOfScope.push(id);
		} else {
			inScope.push(id);
		}
	}
	return { inScope, outOfScope };
}

/**
 * Membership/archived facts for every channel in the archive inventory, read
 * from the newest CHUNK per channel (same latest-row join
 * `currentDmMpimChannelIds` uses, so a stale early chunk cannot win).
 */
function archiveChannelReachability(
	db: DatabaseSync,
): Map<string, ChannelReachability> {
	const rows = safeAll<ChannelRow>(
		db,
		`
    SELECT c.ID AS id, c.DATA AS data
    FROM CHANNEL c
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM CHANNEL GROUP BY ID) m
      ON m.ID = c.ID AND m.mx = c.CHUNK_ID
  `,
	);
	if (rows === null) {
		return new Map();
	}
	const out = new Map<string, ChannelReachability>();
	for (const r of rows) {
		const d = parseBlob(r.data);
		out.set(r.id, {
			isArchived: d.is_archived === true,
			isMember: d.is_member === true,
		});
	}
	return out;
}

// None of the reports below is a SKIP_RESULT. The server drops a stream's
// position when a skip names it, and these conditions can last for months: every
// sync would read the whole archive again and repeat the daily thread sweep. The
// position stays true without them: the archive and `observed_channel_ids` show
// at each sync which channels are still owed. Channels a later sync can still
// collect count as considered and not covered.

function channelCount(ids: readonly string[], kind = "channel"): string {
	return `${String(ids.length)} ${kind}${ids.length === 1 ? "" : "s"}`;
}

function logUncollectedChannels(state: string, ids: readonly string[]): void {
	slackDiagnostic("uncollected_channels", {
		channel_ids: ids.slice(0, MAX_MISSING_CHANNEL_IDS_IN_DIAGNOSTIC).join(","),
		count: ids.length,
		state,
	});
}

interface UncollectedChannels {
	/** Left out by the member-only setting. */
	outOfScope: string[];
	/** Started, not finished. */
	partial: string[];
	/** Never downloaded, or Slack lists it and slackdump could not open it. */
	untouched: string[];
}

/**
 * The channels of `inventory` that slackdump never proved it finished walking
 * in this archive. Without this, a channel the archive never visited looks the
 * same as a channel with no messages.
 *
 * Finds nothing when the archive has no message chunk at all: an archive that
 * cannot report finality cannot prove anything is missing.
 */
function findUncollectedChannels(
	db: DatabaseSync,
	inventory: ReadonlySet<string>,
	memberOnly: boolean,
): UncollectedChannels {
	const started = startedChannelIds(db);
	if (started.size === 0) {
		return { outOfScope: [], partial: [], untouched: [] };
	}
	const { inScope, outOfScope } = partitionUnprovenChannels(
		unprovenChannelIds(inventory, archiveFinalizedChannelIds(db)),
		archiveChannelReachability(db),
		memberOnly,
	);
	return {
		outOfScope,
		partial: inScope.filter((id) => started.has(id)),
		untouched: inScope.filter((id) => !started.has(id)),
	};
}

/**
 * Report every channel this sync could not collect in full, over the main
 * archive and the separate ones, and return those a later sync can still
 * collect. `listed` is what Slack lists for this account now, when asked.
 */
function reportUncollectedChannels(deps: {
	db: DatabaseSync;
	listed: readonly string[] | null;
	memberOnly: boolean;
	missingChannelIds: readonly string[];
	progress: CollectContext["progress"];
	scopedArchives: readonly SelectedScopedArchive[];
	unreadableArchives: Set<string>;
}): string[] {
	const { db, memberOnly, missingChannelIds, progress } = deps;
	const listed = new Set(deps.listed);
	const elsewhere = new Set([
		...missingChannelIds,
		...deps.scopedArchives.flatMap((archive) => archive.channelIds),
	]);
	const found = [
		findUncollectedChannels(
			db,
			new Set(
				[...archiveInventoryChannelIds(db), ...listed].filter(
					(id) => !elsewhere.has(id),
				),
			),
			memberOnly,
		),
	];
	for (const { channelIds, paths } of deps.scopedArchives) {
		let scopedDb: DatabaseSync | undefined;
		try {
			scopedDb = new DatabaseSync(paths.sqlitePath, { readOnly: true });
			found.push(findUncollectedChannels(scopedDb, new Set(channelIds), memberOnly));
		} catch {
			deps.unreadableArchives.add(paths.archivePath);
		} finally {
			scopedDb?.close();
		}
	}
	// Without a list (not asked for, or Slack sent an empty one) every channel
	// counts as one a later sync can still collect.
	const open = (id: string): boolean => listed.size === 0 || listed.has(id);
	const untouched = found.flatMap((archive) => archive.untouched);
	const partial = found.flatMap((archive) => archive.partial);
	const outOfScope = found.flatMap((archive) => archive.outOfScope);
	const incomplete = [...missingChannelIds, ...untouched, ...partial];
	const closed = incomplete.filter((id) => !open(id));
	const say = (
		state: string,
		ids: readonly string[],
		message: string,
	): void => {
		if (ids.length > 0) {
			logUncollectedChannels(state, ids);
			progress(message, { stream: "messages" });
		}
	};
	const missing = missingChannelIds.filter(open);
	say(
		"missing",
		missing,
		`Could not find ${channelCount(missing)} seen in earlier syncs, so newer messages there are missing`,
	);
	const notStarted = untouched.filter(open);
	say(
		"never_requested",
		notStarted,
		`${channelCount(notStarted)} ${notStarted.length === 1 ? "has" : "have"} not been downloaded yet. The next sync tries again`,
	);
	const unfinished = partial.filter(open);
	say(
		"not_finalized",
		unfinished,
		`${channelCount(unfinished)} ${unfinished.length === 1 ? "is" : "are"} only partly downloaded. The next sync tries again`,
	);
	say(
		"no_longer_listed",
		closed,
		`Slack no longer lists ${channelCount(closed)} for this account. Messages already saved stay; the rest cannot be downloaded`,
	);
	say(
		"out_of_member_scope",
		outOfScope,
		`Left out ${channelCount(outOfScope, "public channel")} you are not a member of. Set the Slack option MEMBER_ONLY to false to collect every channel`,
	);
	return [...missing, ...notStarted, ...unfinished];
}

/** The channels whose messages this sync holds to the end. */
function collectedChannelIds(
	db: DatabaseSync,
	scopedArchives: readonly SelectedScopedArchive[],
	unreadableArchives: Set<string>,
): Set<string> {
	const collected = archiveFinalizedChannelIds(db);
	for (const { channelIds, paths } of scopedArchives) {
		if (unreadableArchives.has(paths.archivePath)) continue;
		let scopedDb: DatabaseSync | undefined;
		try {
			scopedDb = new DatabaseSync(paths.sqlitePath, { readOnly: true });
			const finalized = archiveFinalizedChannelIds(scopedDb);
			for (const id of channelIds) {
				if (finalized.has(id)) collected.add(id);
			}
		} catch {
			unreadableArchives.add(paths.archivePath);
		} finally {
			scopedDb?.close();
		}
	}
	return collected;
}

/**
 * Keep one stored gap for each channel still to be collected, so the source
 * page names what is missing after the run's progress messages are gone.
 *
 * A gap already open is not emitted again: the server counts each repeat as a
 * failed attempt, and after a few it sets the item aside for good, also when
 * the channel is collected later. Left alone it stays open at no cost, because
 * every sync asks Slack for these channels anyway.
 */
async function settleChannelGaps(deps: {
	collected: ReadonlySet<string>;
	detailGaps: readonly DetailGapStartEntry[];
	emit: CollectContext["emit"];
	requested: CollectContext["requested"];
	uncollected: readonly string[];
}): Promise<void> {
	const { collected, emit, requested } = deps;
	const open = deps.detailGaps.filter(
		(gap) =>
			requested.has(gap.stream) &&
			SLACK_CONVERSATION_ID_RE.test(String(gap.record_key ?? "")),
	);
	const openIds = new Set(open.map((gap) => String(gap.record_key)));
	// Counted as channels where possible: how many messages are missing is unknown.
	const stream = ["channels", "messages"].find((name) => requested.has(name));
	if (stream) {
		for (const id of deps.uncollected) {
			if (!openIds.has(id)) {
				await emit(
					buildDetailGap({
						stream,
						recordKey: id,
						reason: "temporary_unavailable",
						locator: { channel_id: id, kind: "slack.channel" },
						error: {
							class: "channel_not_collected",
							message: "The channel's messages are not downloaded in full",
						},
					}),
				);
			}
		}
	}
	for (const gap of open) {
		const id = String(gap.record_key);
		if (collected.has(id)) {
			await emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: gap.gap_id,
				record_key: id,
				stream: gap.stream,
			});
		}
	}
}

function selectCommittedChannelLastTs(
	priorChannelLastTs: Record<string, string>,
	runChannelMaxTs: Record<string, string>,
): Record<string, string> {
	const out: Record<string, string> = { ...priorChannelLastTs };
	for (const [channelId, ts] of Object.entries(runChannelMaxTs)) {
		if (!out[channelId] || ts > out[channelId]) {
			out[channelId] = ts;
		}
	}
	return out;
}

/**
 * Emits a `messages` record only when its channel is inside the run's
 * resource scope, and REPORTS whether it did.
 *
 * The boolean is the whole point. This guard drops rows, and the durable
 * per-channel cursor must never advance past a row this guard dropped: the
 * next run asks the archive for `TS > cursor`, so a dropped row that moved
 * the cursor is unreachable forever. Returning `void` here made that
 * silent — the caller had no way to distinguish "emitted" from "swallowed"
 * and so recorded a watermark for both. See `emitMessagesPass`, which
 * threads this outcome into `channelMaxTs`.
 */
async function emitMessageRecordScopedByChannel(deps: {
	channelIds: ReadonlySet<string>;
	emitRecord: CollectContext["emitRecord"];
	record: RecordData;
}): Promise<boolean> {
	if (
		deps.record.id == null ||
		typeof deps.record.channel_id !== "string" ||
		!deps.channelIds.has(deps.record.channel_id)
	) {
		return false;
	}
	await deps.emitRecord("messages", deps.record, { skipResourceFilter: true });
	return true;
}

interface SlackdumpProgressSnapshot {
	archiveBytes: number;
	archiveMtimeMs: number;
}

function existingFileSize(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

function existingFileMtimeMs(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

// Filesystem-only: this is read on every poll tick WHILE slackdump is still
// running and writing the SAME file, so it must never open a SQLite
// connection against the archive. A prior version did — even a single
// read-only SELECT — and that reader's SHARED lock can collide with
// slackdump's own COMMIT and force ITS write to fail with "database is
// locked" (confirmed directly: a batched-insert writer against a
// rollback-journal-mode archive hit SQLITE_BUSY on COMMIT in ~50% of trials
// with a concurrent read-only poller, no matter how minimal the read). We
// don't control slackdump's journal mode, so no read-side tuning
// (busy_timeout, single-statement reads) can make a real SQL read provably
// non-blocking. `immutable=1`/`nolock=1` URI modes skip locking but can then
// return stale or torn state — false progress data — which is worse than no
// data. Stat-ing the file is the only observation that can never contend
// with the writer.
export function readSlackdumpProgressSnapshot(
	sqlitePath: string,
): SlackdumpProgressSnapshot | null {
	const paths = [sqlitePath, `${sqlitePath}-wal`, `${sqlitePath}-shm`];
	const archiveBytes = paths.reduce(
		(sum, path) => sum + existingFileSize(path),
		0,
	);
	if (archiveBytes === 0) {
		return null;
	}
	// mtime, not just size, because SQLite WAL mode can checkpoint (fold the
	// WAL back into the main file and reuse its allocation) on every commit,
	// keeping combined main+WAL+SHM byte size flat across real, committed
	// writes (confirmed directly: two committed inserts, combined size
	// unchanged both times, mtime advanced both times). Byte size alone would
	// silently miss that progress and let the stall watchdog time out a
	// healthy long-running dump.
	const archiveMtimeMs = Math.max(...paths.map(existingFileMtimeMs));
	return { archiveBytes, archiveMtimeMs };
}

export function slackdumpProgressChanged(
	previous: SlackdumpProgressSnapshot | null,
	current: SlackdumpProgressSnapshot | null,
): boolean {
	if (!current) {
		return false;
	}
	if (!previous) {
		return true;
	}
	return (
		current.archiveBytes !== previous.archiveBytes ||
		current.archiveMtimeMs !== previous.archiveMtimeMs
	);
}

/** Technical detail for the run log; PROGRESS carries only owner text. */
function slackDiagnostic(
	event: string,
	fields?: ConnectorDiagnosticFields,
): void {
	connectorDiagnostic("slack", event, fields);
}

function formatSlackdumpProgress(snapshot: SlackdumpProgressSnapshot): string {
	const megabytes = Math.floor(snapshot.archiveBytes / (1024 * 1024));
	return megabytes < 1
		? "Downloading Slack history (under 1 MB so far)"
		: `Downloading Slack history (${String(megabytes)} MB so far)`;
}

function redactSlackdumpOutput(output: string, env: NodeJS.ProcessEnv): string {
	let redacted = output;
	for (const secret of [env.SLACK_TOKEN, env.SLACK_COOKIE]) {
		if (secret) {
			redacted = redacted.replaceAll(secret, "[REDACTED]");
		}
	}
	// Keep diagnostics safe even if a child prints only a token-shaped value or
	// wraps the known credential before the exact replacement above can match.
	return redacted.replace(/xox[a-z]-[^\s"'`]+/giu, "[REDACTED]");
}

// `SLACKDUMP_TIMEOUT_MS` is a STALL budget, not a total-runtime cap: it bounds
// how long slackdump may go without any observable progress, and every observed
// advance rearms it. A first archive of a long-lived workspace legitimately runs
// for many hours (10+ years of DMs and history, paced by Slack rate limits), so
// a total-runtime cap kills healthy syncs — which is exactly what happened in
// UAT, where a 90-minute cap terminated runs that were steadily downloading
// (13k-17k records emitted, 80k+ messages banked in the archive) and left every
// stream uncommitted. Mirrors the gmail attachment stall guard: bound silence,
// never bound useful work.
//
// Progress is observed from the archive itself (`readSlackdumpProgressSnapshot`
// over the same `sqlitePath` the progress reporter uses), so detection needs no
// cooperation from the child's stdout. Absent a `sqlitePath` there is nothing to
// observe, so the budget degrades to a plain total-runtime deadline — the prior
// behavior, and the only safe reading when progress is unobservable.
//
// `SLACKDUMP_MAX_RUNTIME_MS` remains available as a separate absolute ceiling
// for operators who want one; it is unset (unbounded) by default so a
// progressing dump is never killed for merely taking a long time.
export function runSlackdump(
	args: string[],
	{
		env,
		maxRuntimeMs = Number(process.env.SLACKDUMP_MAX_RUNTIME_MS) ||
			Number.POSITIVE_INFINITY,
		progress,
		progressIntervalMs = Number(process.env.SLACKDUMP_PROGRESS_INTERVAL_MS) ||
			60_000,
		progressLabel = args[0] ?? "run",
		sqlitePath,
		timeoutMs = Number(process.env.SLACKDUMP_TIMEOUT_MS) || 24 * 60 * 60 * 1000,
	}: {
		env: NodeJS.ProcessEnv;
		maxRuntimeMs?: number;
		progress?: CollectContext["progress"];
		progressIntervalMs?: number;
		progressLabel?: string;
		sqlitePath?: string;
		timeoutMs?: number;
	},
): Promise<SlackdumpRunResult> {
	return new Promise((resolve, reject) => {
		const bin = resolveSlackdumpBin();
		const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let lastProgressSnapshot: SlackdumpProgressSnapshot | null = sqlitePath
			? readSlackdumpProgressSnapshot(sqlitePath)
			: null;
		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		// Stall detection polls the archive on its own cadence, independent of the
		// `progress` callback: a slow or absent reporter must never decide whether
		// the run is still alive. The poll must be quick enough to rearm the budget
		// several times over before it expires, so a short budget tightens the poll
		// — but it never runs SLOWER than the configured reporting interval, or
		// reports would be throttled by a mechanism that exists to watch for
		// silence.
		const stallPollMs = Number.isFinite(timeoutMs)
			? Math.max(1, Math.min(progressIntervalMs, timeoutMs / 4))
			: progressIntervalMs;
		let lastAdvanceAt = Date.now();
		// Snapshot dedicated to stall detection. Kept separate from
		// `lastProgressSnapshot` so that suppressing a *report* (no `progress`
		// callback, or a report that throws) can never suppress a stall rearm.
		let lastStallSnapshot = lastProgressSnapshot;

		const observeProgress = (): void => {
			if (!sqlitePath) {
				return;
			}
			const snapshot = readSlackdumpProgressSnapshot(sqlitePath);
			if (slackdumpProgressChanged(lastStallSnapshot, snapshot)) {
				lastStallSnapshot = snapshot;
				lastAdvanceAt = Date.now();
			}
			if (
				!(progress && slackdumpProgressChanged(lastProgressSnapshot, snapshot))
			) {
				return;
			}
			lastProgressSnapshot = snapshot;
			if (!snapshot) {
				return;
			}
			slackDiagnostic("slackdump_archive_progress", {
				label: progressLabel,
				archive_bytes: snapshot.archiveBytes,
			});
			progress(formatSlackdumpProgress(snapshot), {
				stream: "messages",
			}).catch(() => undefined);
		};

		const progressTimer =
			sqlitePath && Number.isFinite(stallPollMs) && stallPollMs > 0
				? setInterval(observeProgress, stallPollMs)
				: null;
		progressTimer?.unref?.();

		const startedAt = Date.now();
		// Without an observable archive there is no progress signal, so the budget
		// can only be a total-runtime deadline (prior behavior).
		const stallDetectable = progressTimer !== null;
		const deadlineTimer = setInterval(
			() => {
				const now = Date.now();
				if (now - startedAt >= maxRuntimeMs) {
					finishTimedOut("slackdump_max_runtime");
					return;
				}
				const idleSince = stallDetectable ? lastAdvanceAt : startedAt;
				if (now - idleSince >= timeoutMs) {
					finishTimedOut("slackdump_timeout");
				}
			},
			Math.max(
				1,
				Math.min(
					stallPollMs,
					Number.isFinite(timeoutMs) ? timeoutMs : stallPollMs,
				),
			),
		);
		deadlineTimer.unref?.();

		const clearTimers = (): void => {
			clearInterval(deadlineTimer);
			if (progressTimer) {
				clearInterval(progressTimer);
			}
		};

		function finishTimedOut(reason: string): void {
			clearTimers();
			child.kill();
			// Keep "timeout" in the message so SLACK_RETRYABLE_FAILURE_RE classifies
			// both shapes retryable — a stalled or over-long dump resumes against the
			// durable archive rather than restarting from zero.
			reject(new Error(reason));
		}

		child.on("exit", (code) => {
			// A short successful dump can write its final WAL frame between the
			// last interval tick and process exit. Observe once more before tearing
			// down the poller so that final durable work is visible to both the
			// stall watchdog and the owner-facing progress stream.
			observeProgress();
			clearTimers();
			if (code === 0) {
				resolve({ stdout, stderr });
			} else {
				const detail = redactSlackdumpOutput(`${stderr}\n${stdout}`, env).slice(
					0,
					400,
				);
				reject(
					new Error(`slackdump_exit_${code}${detail ? `: ${detail}` : ""}`),
				);
			}
		});
		child.on("error", (e) => {
			clearTimers();
			if (isErrnoException(e) && e.code === "ENOENT") {
				reject(new Error(formatSlackdumpMissingError(bin)));
				return;
			}
			reject(e);
		});
	});
}

/**
 * Save this connection's sign-in for slackdump, in a folder of its own that
 * the caller removes. slackdump acts as whichever sign-in it finds saved, and
 * by default keeps them in one folder per computer user: a renewed sign-in was
 * then ignored, and another connection's sign-in could be used instead.
 */
async function signInSlackdump({
	cookie,
	env,
	token,
}: {
	cookie: string;
	env: NodeJS.ProcessEnv & { CACHE_DIR: string };
	token: string;
}): Promise<void> {
	await rm(env.CACHE_DIR, { force: true, recursive: true });
	await mkdir(env.CACHE_DIR, { mode: 0o700, recursive: true });
	await runSlackdump(
		["workspace", "new", "-token", token, "-cookie", cookie, "-no-encryption"],
		{
			env,
			timeoutMs: 30_000,
		},
	);
}

const SLACKDUMP_SIGN_IN_FAILURE_RE =
	/slackdump_exit_4\b|\b(?:invalid_auth|not_authed|token_revoked|token_expired|account_inactive)\b/;

function isSlackSignInFailure(error: unknown): boolean {
	return (
		error instanceof SlackApiAuthError ||
		(error instanceof Error && SLACKDUMP_SIGN_IN_FAILURE_RE.test(error.message))
	);
}

function slackSignInFailure(cause: unknown): Error {
	return createConnectorFailure(
		"slack_sign_in_rejected",
		"Slack no longer accepts the saved sign-in. Sign in to Slack in your browser and enter the new token and cookie.",
		{
			cause,
			recoveryHint: { action: "refresh_credentials", retryable: false },
			retryable: false,
		},
	);
}

/** Which Slack account the given sign-in belongs to. */
async function resolveAccountKey(
	token: string,
	cookie: string,
): Promise<string> {
	try {
		return slackAccountKey(await fetchSlackAccount(token, cookie));
	} catch (error) {
		throw isSlackSignInFailure(error) ? slackSignInFailure(error) : error;
	}
}

// ─── Option parsing / credentials ──────────────────────────────────────

interface SlackCredentials {
	cookie: string;
	token: string;
	workspace: string;
}

interface SlackOpts {
	CHANNEL_ALLOWLIST: string[];
	CHANNEL_TYPES: string[];
	LOOKBACK_DAYS: number;
	MEMBER_ONLY: boolean;
	RECLAIM_UPLOADS: boolean;
	SKIP_FILES: boolean;
}

// `slackdump_max_runtime` is listed explicitly because it is the one timeout
// shape whose name contains no "timeout" substring. It is retryable for the
// same reason a stall is: the archive is durable, so the next attempt resumes
// against banked work instead of restarting a multi-hour dump from zero.
export const SLACK_RETRYABLE_FAILURE_RE =
	/ECONN|ETIMEDOUT|timeout|slackdump_max_runtime|slackdump_exit_6|slack_rate_limited/i;

const SLACKDUMP_CLIENT_TOKEN_PREFIX = "xoxc-";
const SLACKDUMP_D_COOKIE_PREFIX = "xoxd-";
const SLACK_WORKSPACE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
// Slackdump's value path preserves URL-safe percent escapes and QueryEscapes
// raw unsafe cookie characters. Keep provider values opaque here: only enforce
// the documented xoxc/xoxd prefixes, transport-safe control characters, and a
// bounded input size.
const SLACKDUMP_CREDENTIAL_MAX_LENGTH = 4096;
const INVALID_PERCENT_ESCAPE_RE = /%(?![0-9a-f]{2})/iu;

function hasControlCharacter(value: string): boolean {
	for (const character of value) {
		const codePoint = character.codePointAt(0) ?? 0;
		if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
			return true;
		}
	}
	return false;
}

function normalizeSlackOpaqueValue(
	raw: string,
	prefix: string | null,
	invalidCode: string,
): string {
	const value = raw.trim();
	if (
		!value ||
		(prefix !== null && !value.startsWith(prefix)) ||
		value.length > SLACKDUMP_CREDENTIAL_MAX_LENGTH ||
		hasControlCharacter(value)
	) {
		throw new Error(invalidCode);
	}
	return value;
}

export function normalizeSlackWorkspace(raw: string): string {
	const workspace = raw.trim().toLowerCase();
	if (!SLACK_WORKSPACE_RE.test(workspace)) {
		throw new Error("slack_workspace_invalid");
	}
	return workspace;
}

export function normalizeSlackToken(raw: string): string {
	return normalizeSlackOpaqueValue(
		raw,
		SLACKDUMP_CLIENT_TOKEN_PREFIX,
		"slack_token_invalid",
	);
}

export function normalizeSlackCookie(raw: string): string {
	let cookie = raw.trim();
	if (cookie.startsWith("d=")) {
		cookie = cookie.slice(2).trim();
	}
	const normalized = normalizeSlackOpaqueValue(
		cookie,
		SLACKDUMP_D_COOKIE_PREFIX,
		"slack_cookie_invalid",
	);
	if (INVALID_PERCENT_ESCAPE_RE.test(normalized)) {
		throw new Error("slack_cookie_invalid");
	}
	return normalized;
}

export function extractSlackCredentials(
	credentials: Record<string, string>,
): SlackCredentials {
	const rawWorkspace =
		typeof credentials.SLACK_WORKSPACE === "string"
			? credentials.SLACK_WORKSPACE
			: "";
	const rawToken =
		typeof credentials.SLACK_TOKEN === "string" ? credentials.SLACK_TOKEN : "";
	const rawCookie =
		typeof credentials.SLACK_COOKIE === "string"
			? credentials.SLACK_COOKIE
			: "";
	if (!(rawWorkspace.trim() && rawToken.trim() && rawCookie.trim())) {
		throw new Error("slack_credentials_missing");
	}
	return {
		workspace: normalizeSlackWorkspace(rawWorkspace),
		token: normalizeSlackToken(rawToken),
		cookie: normalizeSlackCookie(rawCookie),
	};
}

function readSlackOptions(): SlackOpts {
	const parsed = readOptions(
		// readOptions reads from START.connector_options today; scope+state here
		// is preserved for the forward-compatible migration path documented on
		// the function.
		null,
		{
			envPrefix: "SLACK_",
			fields: {
				LOOKBACK_DAYS: { parse: "int", default: 7 },
				CHANNEL_ALLOWLIST: { parse: "csv", default: [] },
				CHANNEL_TYPES: {
					parse: "csv",
					default: ["public", "private", "im", "mpim"],
				},
				MEMBER_ONLY: { parse: "bool", default: true },
				SKIP_FILES: { parse: "bool", default: true },
				RECLAIM_UPLOADS: { parse: "bool", default: false },
			},
		},
	) as Record<string, unknown>;
	return {
		LOOKBACK_DAYS: parsed.LOOKBACK_DAYS as number,
		CHANNEL_ALLOWLIST: parsed.CHANNEL_ALLOWLIST as string[],
		CHANNEL_TYPES: parsed.CHANNEL_TYPES as string[],
		MEMBER_ONLY: parsed.MEMBER_ONLY as boolean,
		SKIP_FILES: parsed.SKIP_FILES as boolean,
		RECLAIM_UPLOADS: parsed.RECLAIM_UPLOADS as boolean,
	};
}

/**
 * Build a slackdump child env, pruning SLACK_WORKSPACE / SLACK_TOKEN /
 * SLACK_COOKIE from the parent env (they were extracted from `credentials`).
 * IMPORTANT: we do NOT pass SLACK_WORKSPACE to slackdump — slackdump names
 * its cached workspaces by auto-detection (usually "default"), and setting
 * SLACK_WORKSPACE to the subdomain makes slackdump look for a cached
 * workspace with that literal name and fail.
 */
function buildChildEnv(token: string, cookie: string): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = {
		SLACK_TOKEN: token,
		SLACK_COOKIE: cookie,
	};
	for (const [k, v] of Object.entries(process.env)) {
		if (
			k !== "SLACK_WORKSPACE" &&
			k !== "SLACK_TOKEN" &&
			k !== "SLACK_COOKIE"
		) {
			childEnv[k] = v;
		}
	}
	return childEnv;
}

// ─── Slackdump invocation ──────────────────────────────────────────────

interface ArchivePaths {
	archivePath: string;
	dumpDir: string;
	/** One-line disclosure of where the archive root came from; logged once per run. */
	rootDisclosure: string;
	sqlitePath: string;
}

// The archive is the connector's most expensive durable artifact: slackdump
// resumes against it, so losing it forces a full multi-GB re-dump. It used to
// live at `homedir()/.pdpp/slackdump`, which the documented single-volume
// deployment does NOT persist — every container replacement restarted the sync
// from zero. It now sits under the shared deployment-owned artifact root
// (src/connector-artifact-root.ts), which lands inside /var/lib/pdpp on Core.
function resolveArchivePaths(
	workspace: string,
	accountKey?: string,
): ArchivePaths {
	const resolved = resolveConnectorArtifactDir(
		"slack",
		accountKey === undefined ? [workspace] : [workspace, accountKey],
	);
	const archivePath = join(resolved.root, "archive");
	// default DB name under the archive dir
	const sqlitePath = join(archivePath, "slackdump.sqlite");
	return {
		dumpDir: resolved.root,
		archivePath,
		sqlitePath,
		rootDisclosure: describeConnectorArtifactRoot(resolved),
	};
}

// slackdump downloads file-attachment bytes into `<archive>/__uploads/` (only
// when files are enabled — SLACK_SKIP_FILES defaults true, so steady-state runs
// don't grow it). The connector never reads these bytes: file/attachment
// streams emit metadata only, and PDPP has no blob copy. See the reclaim
// escape hatch below.
function resolveUploadsDir(archivePath: string): string {
	return join(archivePath, "__uploads");
}

// Sum a directory's byte size with a bounded recursive walk. Best-effort:
// unreadable entries are skipped (returns what it could measure). Used only for
// observability and reclaim reporting, never on a hot path.
function directorySizeBytes(dir: string): number {
	let total = 0;
	let stack: string[] = [dir];
	while (stack.length > 0) {
		const current = stack.pop() as string;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
			} else {
				total += existingFileSize(full);
			}
		}
	}
	stack = [];
	return total;
}

// One-way reclaim of the `__uploads/` residue for a workspace archive. Only
// called from the connector's onDurableCommit hook, i.e. AFTER the runtime
// acknowledged durable ingest of this run's records. It removes ONLY the
// `__uploads/` directory — never `slackdump.sqlite` or its -wal/-shm sidecars,
// which are slackdump's resume state. Returns the reclaimed byte count.
//
// CAVEAT (documented, intentional): PDPP holds no copy of these bytes, and
// slackdump will NOT re-download them (its resume file-dedup is DB-only, keyed
// on the still-present FILE row), so this is unrecoverable. It is opt-in
// (SLACK_RECLAIM_UPLOADS=1) precisely because it is lossy.
export async function reclaimUploads(archivePath: string): Promise<number> {
	const uploadsDir = resolveUploadsDir(archivePath);
	if (!existsSync(uploadsDir)) {
		return 0;
	}
	const reclaimedBytes = directorySizeBytes(uploadsDir);
	await rm(uploadsDir, { recursive: true, force: true });
	return reclaimedBytes;
}

function resolveScopedArchivePaths(
	base: ArchivePaths,
	positionalChannels: readonly string[],
): ArchivePaths {
	if (positionalChannels.length === 0) {
		return base;
	}
	const normalized = [...new Set(positionalChannels)].sort();
	const digest = createHash("sha256")
		.update(JSON.stringify(normalized))
		.digest("hex")
		.slice(0, 12);
	const archivePath = join(base.dumpDir, "archive-scoped", digest);
	return {
		dumpDir: base.dumpDir,
		archivePath,
		sqlitePath: join(archivePath, "slackdump.sqlite"),
		rootDisclosure: base.rootDisclosure,
	};
}

/**
 * The archive folder this account may use. The workspace folder is shared by
 * every connection to that workspace name; when anything in it was downloaded
 * by another account, this account gets a folder of its own inside it. The
 * other account's files are neither read nor changed.
 */
function resolveAccountArchivePaths(
	workspace: string,
	accountKey: string | undefined,
): ArchivePaths {
	const shared = resolveArchivePaths(workspace);
	if (accountKey === undefined) {
		return shared;
	}
	const own = resolveArchivePaths(workspace, accountKey);
	return existsSync(own.dumpDir) ||
		[shared, ...listExistingScopedArchivePaths(shared)].some((paths) =>
			archiveHasOtherSignIn(paths.sqlitePath, accountKey),
		)
		? own
		: shared;
}

/**
 * Whether the saved position was reached with another sign-in (`startOver`),
 * and whether that sign-in also saved messages here (`savedMessages`).
 */
function otherSignInBefore(
	messagesState: MessagesState | undefined,
	accountKey: string | undefined,
): { savedMessages: boolean; startOver: boolean } {
	if (messagesState === undefined || accountKey === undefined) {
		return { savedMessages: false, startOver: false };
	}
	if (messagesState.account !== undefined) {
		const startOver = messagesState.account !== accountKey;
		return { savedMessages: startOver && !!messagesState.last_ts, startOver };
	}
	if (messagesState.archive_dir === undefined) {
		return { savedMessages: false, startOver: false };
	}
	const sqlitePath = join(messagesState.archive_dir, "slackdump.sqlite");
	return {
		savedMessages: archiveHoldsOtherAccountMessages(sqlitePath, accountKey),
		startOver: archiveHasOtherSignIn(sqlitePath, accountKey),
	};
}

// "May": Slack can give the same person new ids, for example when a workspace
// moves to Enterprise Grid. Their earlier messages are then their own.
const OTHER_ACCOUNT_DATA_NOTICE =
	"This connection may also hold messages from another Slack account, " +
	"because an earlier sync used a different sign-in. " +
	"If you only ever connected your own account here, keep everything: nothing is wrong. " +
	"Only if you know that another account was connected and you want its messages gone, " +
	"delete this Slack connection together with its saved data and connect Slack again";

interface SelectedScopedArchive {
	channelIds: readonly string[];
	paths: ArchivePaths;
}

function listExistingScopedArchivePaths(base: ArchivePaths): ArchivePaths[] {
	const scopedRoot = join(base.dumpDir, "archive-scoped");
	if (!existsSync(scopedRoot)) {
		return [];
	}
	return readdirSync(scopedRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => {
			const archivePath = join(scopedRoot, entry.name);
			return {
				archivePath,
				dumpDir: base.dumpDir,
				sqlitePath: join(archivePath, "slackdump.sqlite"),
				rootDisclosure: base.rootDisclosure,
			};
		})
		.filter((paths) => existsSync(paths.sqlitePath))
		.sort((a, b) => a.archivePath.localeCompare(b.archivePath));
}

function readArchiveChannelIds(sqlitePath: string): string[] {
	if (!existsSync(sqlitePath)) {
		return [];
	}
	const db = new DatabaseSync(sqlitePath, { readOnly: true });
	try {
		return currentArchiveChannelIds(db);
	} finally {
		db.close();
	}
}

/** When slackdump last downloaded messages of each channel into this archive. */
function channelDownloadTimes(sqlitePath: string): Map<string, number> {
	const db = new DatabaseSync(sqlitePath, { readOnly: true });
	try {
		const rows = safeAll<{ at: number; id: string }>(
			db,
			"SELECT CHANNEL_ID AS id, MAX(UNIX_TS) AS at FROM CHUNK WHERE TYPE_ID = 0 GROUP BY CHANNEL_ID",
		);
		return new Map((rows ?? []).map((row) => [row.id, Number(row.at)]));
	} finally {
		db.close();
	}
}

/**
 * The separate archive to read each of `channelIds` from. Several can hold the
 * same channel, and an older one would bring back old text. So the archive
 * already being read wins, then the one that downloaded the channel last, then
 * the one with more of these channels.
 */
function selectScopedArchivesForChannels(
	base: ArchivePaths,
	channelIds: readonly string[],
	readChunkIds: Readonly<Record<string, number>>,
): SelectedScopedArchive[] {
	const wanted = new Set(channelIds);
	if (wanted.size === 0) {
		return [];
	}
	const candidates = listExistingScopedArchivePaths(base)
		.map((paths) => ({
			channelIds: readArchiveChannelIds(paths.sqlitePath).filter((id) =>
				wanted.has(id),
			),
			downloadedAt: channelDownloadTimes(paths.sqlitePath),
			paths,
			wasRead: readChunkIds[paths.archivePath] !== undefined,
		}))
		.filter((candidate) => candidate.channelIds.length > 0);
	const chosen = new Map<string, SelectedScopedArchive>();
	for (const id of [...wanted].sort()) {
		const best = candidates
			.filter((candidate) => candidate.channelIds.includes(id))
			.sort(
				(a, b) =>
					Number(b.wasRead) - Number(a.wasRead) ||
					(b.downloadedAt.get(id) ?? 0) - (a.downloadedAt.get(id) ?? 0) ||
					b.channelIds.length - a.channelIds.length ||
					a.paths.archivePath.localeCompare(b.paths.archivePath),
			)[0];
		if (best) {
			const { paths } = best;
			const ids = chosen.get(paths.archivePath)?.channelIds ?? [];
			chosen.set(paths.archivePath, { channelIds: [...ids, id], paths });
		}
	}
	return [...chosen.values()];
}

function unionStrings(...values: ReadonlyArray<readonly string[]>): string[] {
	return [...new Set(values.flat())].sort();
}

function mergeMessagesPassResults(
	left: MessagesPassResult,
	right: MessagesPassResult,
): MessagesPassResult {
	return {
		allRowsSettled: left.allRowsSettled && right.allRowsSettled,
		channelMaxTs: selectCommittedChannelLastTs(
			left.channelMaxTs,
			right.channelMaxTs,
		),
		iteratedChannelMaxTs: selectCommittedChannelLastTs(
			left.iteratedChannelMaxTs,
			right.iteratedChannelMaxTs,
		),
		maxMessageTs: selectMaxSlackTs(left.maxMessageTs, right.maxMessageTs),
		considered: left.considered + right.considered,
		covered: left.covered + right.covered,
		messageAttachmentCoverage: {
			considered:
				left.messageAttachmentCoverage.considered +
				right.messageAttachmentCoverage.considered,
			covered:
				left.messageAttachmentCoverage.covered +
				right.messageAttachmentCoverage.covered,
		},
		reactionCoverage: {
			considered:
				left.reactionCoverage.considered + right.reactionCoverage.considered,
			covered: left.reactionCoverage.covered + right.reactionCoverage.covered,
		},
	};
}

interface ArchiveRuntimeDeps {
	childEnv: NodeJS.ProcessEnv;
	cookie: string;
	opts: SlackOpts;
	progress: CollectContext["progress"];
	timeFrom: string | null;
	timeTo: string | null;
	token: string;
}

interface MessageSourceCacheReconciliation {
	currentChannelIds: string[];
	missingChannelIds: string[];
	// Every scoped-archive path this run created or read via
	// repairMissingScopedArchive, INCLUDING a successful repair that recovered
	// no matching channel (and so is absent from `scopedArchives`). Reclaim
	// must cover this set too — the archive's __uploads/ residue exists
	// regardless of whether the repair helped this run's message pass.
	reclaimedRepairArchivePaths: string[];
	// Updated `scoped_archive_resumed_at` map (archive path -> ISO timestamp of
	// the last actual, SUCCESSFULLY COMPLETED `resume` invocation) to commit
	// into STATE. Only an archive whose resume this run actually finished
	// without error advances its timestamp; throttled-and-skipped archives
	// keep their existing (possibly absent) timestamp UNCHANGED, and a failed
	// attempt keeps its existing timestamp UNCHANGED too — a failure is owed
	// work, not completed work, and must never be recorded as if it were.
	scopedArchiveResumedAt: Record<string, string>;
	scopedArchives: SelectedScopedArchive[];
}

// For the scoped archives of channels missing from the main one:
// `resume -lookback pNd` cannot discover a message older than `now - N days`
// no matter how often it runs — the window is fixed by the flag, not by
// invocation frequency. So re-invoking it more often than once per lookback
// period cannot recover any data a less-frequent invocation would miss; the
// deferred backlog inside the window is caught in a single call once the
// throttle elapses. This is what makes throttling lossless rather than a
// heuristic guess: it is a direct consequence of slackdump's own documented
// `-lookback` semantics, not a wall-clock timeout on the connector's own
// patience.
function archiveDueForResume(
	lastResumedAtIso: string | undefined,
	lookbackDays: number,
	nowIsoValue: string,
): boolean {
	if (!lastResumedAtIso) {
		return true;
	}
	const last = Date.parse(lastResumedAtIso);
	const now = Date.parse(nowIsoValue);
	if (!(Number.isFinite(last) && Number.isFinite(now))) {
		return true;
	}
	const elapsedMs = now - last;
	const lookbackMs = lookbackDays * 24 * 60 * 60 * 1000;
	return elapsedMs >= lookbackMs;
}

// A failed resume must surface as durable, governor-paced recovery evidence
// — not as a connector-local suppression window meant only for genuinely
// completed work. `record_key` is the archive path itself: stable across
// runs (so repeated failures upsert the SAME durable gap row, per the
// runtime's `(stream, record_key)` conflict key, rather than spamming one
// per run) and unique per scoped archive (the unit the resume subprocess
// actually operates on). `reason: "temporary_unavailable"` mirrors Gmail's
// attachment-hydration gap: the failure bucket mixes transient
// network/subprocess errors with no exhaustion signal, so retrying next
// eligible run is the honest, non-destructive default — it does NOT arm the
// cross-run source-pressure cooldown (only `rate_limited`/`upstream_pressure`
// do), so an unrelated recoverable stream's pacing is never affected by a
// stuck scoped archive.
function buildScopedArchiveResumeGap(
	archivePath: string,
	message: string,
): DetailGapMessage {
	return buildDetailGap({
		stream: "messages",
		recordKey: archivePath,
		reason: "temporary_unavailable",
		locator: {
			kind: "slack.scoped_archive_resume",
			archive_path: archivePath,
		},
		error: { class: "scoped_archive_resume_failed", message },
	});
}

// Emitted once a previously-gapped archive resumes successfully, so the
// governor's durable gap row is closed rather than left `pending` forever
// after the underlying problem has actually cleared. Matches by the same
// `(stream, record_key)` identity the gap was opened with; `ctx.detailGaps`
// (this connector instance's currently-pending gaps, supplied on START) is
// the read side of that identity — no separate connector-local bookkeeping
// needed.
function findPendingScopedArchiveResumeGap(
	detailGaps: readonly DetailGapStartEntry[],
	archivePath: string,
): DetailGapStartEntry | undefined {
	return detailGaps.find(
		(gap) =>
			gap.stream === "messages" &&
			gap.status === "pending" &&
			String(gap.record_key ?? "") === archivePath,
	);
}

// Distinct facts, never conflated: a throttled unit was never attempted; a
// failed unit was attempted but did NOT durably complete; only "resumed"
// means the subprocess actually finished without error. Only "resumed" may
// ever advance `scoped_archive_resumed_at` — a failed attempt is real work
// that did not pay off and must stay owed, not silently treated as done for
// a full lookback window (that conflation was the live-REVISE defect this
// type exists to make structurally impossible).
type RefreshScopedArchiveOutcome =
	| { kind: "failed"; message: string }
	| { kind: "resumed" }
	| { kind: "throttled" };

interface RefreshScopedArchiveResult {
	outcome: RefreshScopedArchiveOutcome;
}

async function refreshScopedArchive(
	archive: SelectedScopedArchive,
	deps: ArchiveRuntimeDeps,
	options: { dueForResume: boolean },
): Promise<RefreshScopedArchiveResult> {
	const { childEnv, cookie, opts, progress, timeFrom, timeTo, token } = deps;
	if (!options.dueForResume) {
		slackDiagnostic("scoped_archive_not_due_for_resume", {
			archive_path: archive.paths.archivePath,
			lookback_days: opts.LOOKBACK_DAYS,
		});
		progress("Some channels were updated recently; using the saved copy", {
			stream: "messages",
		});
		return { outcome: { kind: "throttled" } };
	}
	const useResume = existsSync(archive.paths.archivePath);
	try {
		await ensureArchiveOnDisk({
			archivePath: archive.paths.archivePath,
			childEnv,
			cookie,
			deep: true,
			opts,
			positionalChannels: [...archive.channelIds],
			progress,
			resumeTarget: useResume ? archive.paths.archivePath : null,
			sqlitePath: archive.paths.sqlitePath,
			timeFrom,
			timeTo,
			token,
			useResume,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		slackDiagnostic("scoped_archive_refresh_failed", {
			channel_count: archive.channelIds.length,
			error: message,
		});
		progress(
			`Could not refresh ${String(archive.channelIds.length)} ${archive.channelIds.length === 1 ? "channel" : "channels"}; will retry next run`,
			{
				stream: "messages",
			},
		);
		// Do NOT stamp scoped_archive_resumed_at on this path: the attempt did
		// not durably complete, so this archive is still owed a resume. Retry
		// pacing for the failure itself belongs to the existing DETAIL_GAP /
		// recovery-governor path (see the caller), not a connector-local
		// suppression window meant only for genuinely-completed work.
		return { outcome: { kind: "failed", message } };
	}
	return { outcome: { kind: "resumed" } };
}

interface ScopedArchiveRepairResult {
	// The repair-target archive path — always known (resolveScopedArchivePaths
	// is a pure digest of missingChannelIds), independent of whether the
	// attempt succeeded. This is the SAME `record_key`/reclaim identity a
	// refresh-path archive uses: repeated failed repair attempts for the same
	// missing-channel set upsert one durable gap row, not one per run, exactly
	// like an existing-archive refresh failure.
	archivePath: string;
	// The refresh path's own outcome vocabulary — "resumed" here means
	// "ensureArchiveOnDisk completed for this repair attempt," never a
	// conflation with a successful CHANNEL recovery (see `selected`, which is
	// the separate, repair-specific fact). Unifies the failed/resumed
	// distinction (and its typed-gap/timestamp handling) across both the
	// existing-archive-refresh and new-repair-attempt call sites through the
	// same `applyScopedArchiveRefreshOutcome` helper — one invariant, one
	// enforcement point, not two independently-maintained copies.
	outcome: RefreshScopedArchiveOutcome;
	// Non-null only when the repair recovered at least one of the requested
	// missing channel IDs — the shape the message-family merge pass needs.
	// Independent of `outcome`: a "resumed" repair can still recover zero
	// channels (see the empty-repair-archive test), which is why reclaim
	// coverage (task 7.1) reads `archivePath`, not `selected`.
	selected: SelectedScopedArchive | null;
}

async function repairMissingScopedArchive(
	baseArchivePaths: ArchivePaths,
	missingChannelIds: readonly string[],
	deps: ArchiveRuntimeDeps,
): Promise<ScopedArchiveRepairResult> {
	const { childEnv, cookie, opts, progress, timeFrom, timeTo, token } = deps;
	const repairPaths = resolveScopedArchivePaths(
		baseArchivePaths,
		missingChannelIds,
	);
	const useResume = existsSync(repairPaths.archivePath);
	try {
		await ensureArchiveOnDisk({
			archivePath: repairPaths.archivePath,
			childEnv,
			cookie,
			deep: true,
			opts,
			positionalChannels: [...missingChannelIds],
			progress,
			resumeTarget: useResume ? repairPaths.archivePath : null,
			sqlitePath: repairPaths.sqlitePath,
			timeFrom,
			timeTo,
			token,
			useResume,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		slackDiagnostic("scoped_archive_auto_reconcile_failed", {
			channel_count: missingChannelIds.length,
			error: message,
		});
		progress(
			`Could not refresh ${String(missingChannelIds.length)} ${missingChannelIds.length === 1 ? "channel" : "channels"}; will retry next run`,
			{
				stream: "messages",
			},
		);
		// ensureArchiveOnDisk threw: nothing durable was created/read this run
		// (or a pre-existing archive from a prior run is left as-is, already
		// covered by its own prior reclaim registration). `selected: null` keeps
		// this failed attempt out of the message-pass merge and the caller's
		// `scoped_archive_resumed_at` advance; `outcome: "failed"` is what
		// routes this into the SAME typed-gap path a refresh failure uses.
		return {
			archivePath: repairPaths.archivePath,
			outcome: { kind: "failed", message },
			selected: null,
		};
	}

	const repairedChannelIds = readArchiveChannelIds(
		repairPaths.sqlitePath,
	).filter((id) => missingChannelIds.includes(id));
	return {
		archivePath: repairPaths.archivePath,
		outcome: { kind: "resumed" },
		selected:
			repairedChannelIds.length > 0
				? { channelIds: repairedChannelIds, paths: repairPaths }
				: null,
	};
}

/**
 * Apply one scoped archive's refresh outcome: advance (or deliberately do
 * NOT advance) `scoped_archive_resumed_at`, and emit the matching typed
 * protocol evidence — DETAIL_GAP_RECOVERED closing out a prior failure on
 * success, or a fresh DETAIL_GAP on failure. Returns the human-readable
 * outcome label for the per-unit progress line. Extracted out of
 * `reconcileMessageSourceCache`'s loop so each outcome branch reads as one
 * flat case, not a nested conditional.
 */
async function applyScopedArchiveRefreshOutcome(
	outcome: RefreshScopedArchiveOutcome,
	ctx: {
		archivePath: string;
		detailGaps: readonly DetailGapStartEntry[];
		emit: CollectContext["emit"];
		nowIso: string;
		scopedArchiveResumedAt: Record<string, string>;
	},
): Promise<string> {
	const {
		archivePath,
		detailGaps,
		emit,
		nowIso: nowIsoValue,
		scopedArchiveResumedAt,
	} = ctx;
	if (outcome.kind === "throttled") {
		return "throttled, not owed";
	}
	if (outcome.kind === "failed") {
		// The attempt did not durably complete — this is owed work, not
		// completed work. Never stamp scoped_archive_resumed_at here (that
		// would silently suppress retries for a full lookback window despite
		// nothing having actually succeeded). Instead, surface a typed,
		// durable, governor-paced recovery fact: the SAME (stream, record_key)
		// identity upserts on repeat failures rather than spamming a new row
		// per run, and the runtime's own recovery/quarantine machinery — not
		// connector-local suppression — owns how and when this gets retried.
		await emit(buildScopedArchiveResumeGap(archivePath, outcome.message));
		return "failed, gap recorded";
	}
	// outcome.kind === "resumed": only a genuinely completed resume may
	// advance the throttle timestamp — this is the exact fact a failure must
	// NOT produce.
	scopedArchiveResumedAt[archivePath] = nowIsoValue;
	// Close out any durable gap this archive previously opened: the problem
	// has cleared, so the governor's pending row must not sit open forever
	// after a later success.
	const pendingGap = findPendingScopedArchiveResumeGap(detailGaps, archivePath);
	if (pendingGap) {
		await emit({
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: pendingGap.gap_id,
			record_key: archivePath,
			stream: "messages",
		});
	}
	return "resumed";
}

async function reconcileMessageSourceCache(deps: {
	archiveRuntime: ArchiveRuntimeDeps;
	baseArchivePaths: ArchivePaths;
	baseChannelIds: readonly string[];
	detailGaps: readonly DetailGapStartEntry[];
	emit: CollectContext["emit"];
	isUnscopedMessageBoundary: boolean;
	messageFamilyRequested: boolean;
	nowIso: string;
	priorObservedChannelIds: readonly string[];
	priorScopedArchiveResumedAt: Record<string, string>;
	readChunkIds: Readonly<Record<string, number>>;
}): Promise<MessageSourceCacheReconciliation> {
	const {
		archiveRuntime,
		baseArchivePaths,
		baseChannelIds,
		detailGaps,
		emit,
		isUnscopedMessageBoundary,
		messageFamilyRequested,
		nowIso: nowIsoValue,
		priorObservedChannelIds,
		priorScopedArchiveResumedAt,
		readChunkIds,
	} = deps;
	if (!(messageFamilyRequested && isUnscopedMessageBoundary)) {
		return {
			currentChannelIds: [...baseChannelIds],
			missingChannelIds: [],
			scopedArchives: [],
			reclaimedRepairArchivePaths: [],
			scopedArchiveResumedAt: priorScopedArchiveResumedAt,
		};
	}

	// Source-cache auto-reconciliation: if an unscoped run proves that a
	// previously observed channel is absent from the main workspace archive,
	// refresh an isolated scoped archive for the missing partition and include
	// that archive in this run's message pass. Existing scoped archives count as
	// part of the source cache, so the normal hourly run can heal cache topology
	// without asking the owner to reconnect credentials.
	//
	// Finite by construction, not by a wall-clock cap: `baseMissingChannelIds`
	// and `selectScopedArchivesForChannels`'s result are both computed ONCE,
	// up front, from this run's already-fixed `priorObservedChannelIds` (a
	// committed STATE array) and `baseChannelIds` (this run's own archive scan)
	// — a plain array difference, not a query that can grow mid-run. The loop
	// below iterates that fixed list exactly once per entry (no re-selection,
	// no re-scan), and the optional single repair attempt after it runs at most
	// once more. The repair-unit count is therefore known before any subprocess
	// runs, and each unit's own Slack-API-side scope is bounded by
	// `SLACK_LOOKBACK_DAYS` (passed to slackdump as `-lookback p<N>d`) — the
	// actual finite bound on backlog a single `resume` call can touch. Reported
	// as progress before/after each unit so this bound is a legible number in
	// run evidence, not just elapsed time.
	const baseMissingChannelIds = missingPreviouslyObservedChannelIds(
		priorObservedChannelIds,
		baseChannelIds,
	);
	const scopedArchives = selectScopedArchivesForChannels(
		baseArchivePaths,
		baseMissingChannelIds,
		readChunkIds,
	);
	// Channels selectScopedArchivesForChannels could NOT cover from an existing
	// scoped archive: exactly the set that determines (before any subprocess
	// runs) whether the single repair attempt below will fire. Computed the
	// same way selectScopedArchivesForChannels computes its own `remaining`, so
	// this count is exact, not a heuristic.
	const uncoveredAfterSelection = baseMissingChannelIds.filter(
		(id) => !scopedArchives.some((archive) => archive.channelIds.includes(id)),
	);
	const willAttemptRepair = uncoveredAfterSelection.length > 0;
	const repairUnitCount = scopedArchives.length + (willAttemptRepair ? 1 : 0);
	const lookbackDays = archiveRuntime.opts.LOOKBACK_DAYS;
	const lookbackWindow = `p${lookbackDays}d`;
	const dueForResumeCount = scopedArchives.filter((archive) =>
		archiveDueForResume(
			priorScopedArchiveResumedAt[archive.paths.archivePath],
			lookbackDays,
			nowIsoValue,
		),
	).length;
	slackDiagnostic("scoped_archive_reconcile_selected", {
		repair_unit_count: repairUnitCount,
		existing_scoped_archives: scopedArchives.length,
		due_for_resume: dueForResumeCount,
		throttled: scopedArchives.length - dueForResumeCount,
		new_repair_attempts: willAttemptRepair ? 1 : 0,
		uncovered_channels: uncoveredAfterSelection.length,
		lookback_window: lookbackWindow,
	});
	archiveRuntime.progress(
		repairUnitCount > 0
			? `Catching up on ${String(repairUnitCount)} channel group(s) that were missed earlier`
			: "Checking for channels that were missed earlier",
		{ stream: "messages" },
	);
	let completedRepairUnits = 0;
	const scopedArchiveResumedAt = { ...priorScopedArchiveResumedAt };
	for (const archive of scopedArchives) {
		const dueForResume = archiveDueForResume(
			scopedArchiveResumedAt[archive.paths.archivePath],
			lookbackDays,
			nowIsoValue,
		);
		const result = await refreshScopedArchive(archive, archiveRuntime, {
			dueForResume,
		});
		const outcomeLabel = await applyScopedArchiveRefreshOutcome(
			result.outcome,
			{
				archivePath: archive.paths.archivePath,
				detailGaps,
				emit,
				nowIso: nowIsoValue,
				scopedArchiveResumedAt,
			},
		);
		completedRepairUnits += 1;
		slackDiagnostic("scoped_archive_reconcile_unit_completed", {
			completed: completedRepairUnits,
			repair_unit_count: repairUnitCount,
			outcome: outcomeLabel,
		});
		archiveRuntime.progress(
			`Caught up on ${String(completedRepairUnits)} of ${String(repairUnitCount)} channel groups`,
			{ stream: "messages" },
		);
	}

	let scopedChannelIds = unionStrings(
		...scopedArchives.map((archive) => archive.channelIds),
	);
	let currentChannelIds = unionStrings(baseChannelIds, scopedChannelIds);
	let missingChannelIds = missingPreviouslyObservedChannelIds(
		priorObservedChannelIds,
		currentChannelIds,
	);
	const reclaimedRepairArchivePaths: string[] = [];

	if (missingChannelIds.length > 0) {
		const repair = await repairMissingScopedArchive(
			baseArchivePaths,
			missingChannelIds,
			archiveRuntime,
		);
		// Same outcome type, same enforcement point as the existing-archive
		// refresh loop above: one invariant (only "resumed" advances the
		// timestamp; only "failed" emits a DETAIL_GAP; a later "resumed" closes
		// out any pending gap via DETAIL_GAP_RECOVERED), not two independently
		// maintained copies that could drift out of sync with each other.
		const outcomeLabel = await applyScopedArchiveRefreshOutcome(
			repair.outcome,
			{
				archivePath: repair.archivePath,
				detailGaps,
				emit,
				nowIso: nowIsoValue,
				scopedArchiveResumedAt,
			},
		);
		completedRepairUnits += 1;
		slackDiagnostic("scoped_archive_reconcile_unit_completed", {
			completed: completedRepairUnits,
			repair_unit_count: repairUnitCount,
			outcome: outcomeLabel,
		});
		archiveRuntime.progress(
			`Caught up on ${String(completedRepairUnits)} of ${String(repairUnitCount)} channel groups`,
			{ stream: "messages" },
		);
		// A successful repair (outcome "resumed" — ensureArchiveOnDisk did not
		// throw) created/read durable bytes at repair.archivePath regardless of
		// whether a matching channel was recovered — that archive's __uploads/
		// must still be reclaimable. A FAILED attempt must NOT be reclaimed:
		// ensureArchiveOnDisk can leave partial files on disk before throwing,
		// and there is no durable-commit receipt for a failed attempt (task 7.1's
		// "failed-before-durable runs delete nothing" invariant — preserved here
		// by gating on the outcome, not on `archivePath` truthiness, since
		// `archivePath` is now always non-null regardless of success/failure).
		if (repair.outcome.kind === "resumed") {
			reclaimedRepairArchivePaths.push(repair.archivePath);
		}
		if (repair.selected) {
			scopedArchives.push(repair.selected);
			scopedChannelIds = unionStrings(
				scopedChannelIds,
				repair.selected.channelIds,
			);
			currentChannelIds = unionStrings(baseChannelIds, scopedChannelIds);
			missingChannelIds = missingPreviouslyObservedChannelIds(
				priorObservedChannelIds,
				currentChannelIds,
			);
		}
	}

	slackDiagnostic("scoped_archive_reconcile_finished", {
		completed: completedRepairUnits,
		repair_unit_count: repairUnitCount,
		remaining: 0,
	});
	archiveRuntime.progress("Finished catching up on missed channels", {
		stream: "messages",
	});

	return {
		currentChannelIds,
		missingChannelIds,
		scopedArchives,
		reclaimedRepairArchivePaths,
		scopedArchiveResumedAt,
	};
}

function messageFamilyRequestedOnly(
	requested: CollectContext["requested"],
): CollectContext["requested"] {
	return new Map(
		[...requested].filter(([stream]) =>
			["message_attachments", "messages", "reactions"].includes(stream),
		),
	) as CollectContext["requested"];
}

/**
 * How far an archive was read before. Zero (read everything once more) for an
 * archive never read this way, and for one rebuilt since, whose chunk ids
 * started again.
 */
function priorReadChunkId(
	readChunkIds: Record<string, number>,
	archivePath: string,
	newestChunkId: number,
): number {
	const prior = readChunkIds[archivePath] ?? 0;
	return prior > newestChunkId ? 0 : prior;
}

async function mergeScopedMessageArchivePasses(deps: {
	credentials: SlackCredentials;
	emit: CollectContext["emit"];
	messageResult: MessagesPassResult;
	/** Advanced for each archive read to its end. */
	readChunkIds: Record<string, number>;
	requested: CollectContext["requested"];
	scopedArchives: readonly SelectedScopedArchive[];
	state: CollectContext["state"];
	streamDeps: StreamDeps;
	unreadableArchives: Set<string>;
}): Promise<MessagesPassResult> {
	let merged = deps.messageResult;
	// Message-family only: this pass merges scoped-archive resume results for
	// messages/reactions/message_attachments. stars/user_groups/reminders/
	// dm_read_states are never in this filtered `requested` set, so
	// `deps.credentials`/`deps.emit` are threaded for type consistency but
	// unused here.
	const requested = messageFamilyRequestedOnly(deps.streamDeps.requested);
	const sinceTs = parseSinceTs(deps.requested, "messages");
	for (const archive of deps.scopedArchives) {
		const { archivePath } = archive.paths;
		if (deps.unreadableArchives.has(archivePath)) continue;
		let scopedDb: DatabaseSync;
		let newestChunkId: number;
		try {
			scopedDb = new DatabaseSync(archive.paths.sqlitePath, { readOnly: true });
		} catch {
			deps.unreadableArchives.add(archivePath);
			continue;
		}
		try {
			try {
				newestChunkId = newestMessageChunk(scopedDb);
			} catch {
				deps.unreadableArchives.add(archivePath);
				continue;
			}
			// Do not settle earlier reaction debts if this archive read fails.
			const owedReactions = deps.streamDeps.owedReactions
				? new Set(deps.streamDeps.owedReactions) : undefined;
			const result = await runRequestedStreams(
				{ ...deps.streamDeps, db: scopedDb, requested, ...(owedReactions ? { owedReactions } : {}) },
				deps.state,
				deps.credentials,
				deps.emit,
				{
					afterChunkId: priorReadChunkId(
						deps.readChunkIds,
						archivePath,
						newestChunkId,
					),
					allowLegacyMessageCursorFallback: false,
					ignoreMessageChannelCursors: false,
					// It can also hold older copies of channels the main archive has.
					onlyChannelIds: archive.channelIds,
					sinceTs: sinceTs ?? null,
				},
			);
			if (result.allRowsSettled) {
				deps.readChunkIds[archivePath] = newestChunkId;
			}
			if (owedReactions && deps.streamDeps.owedReactions) {
				deps.streamDeps.owedReactions.clear();
				for (const key of owedReactions) deps.streamDeps.owedReactions.add(key);
			}
			merged = mergeMessagesPassResults(merged, result);
		} catch (error) {
			if (!(error instanceof SlackMessageArchiveReadError)) throw error;
			deps.unreadableArchives.add(archivePath);
		} finally {
			scopedDb.close();
		}
	}
	return merged;
}

/**
 * Channel ids slackdump opened at least one messages chunk for.
 *
 * "Unproven" spans two very different states: a channel slackdump STARTED and
 * did not finish, and one it NEVER TOUCHED. `resume` alone walks only channels
 * already in the archive, so an untouched one stays absent unless it is asked
 * for by id (see `channelsOwedInFull`).
 */
function startedChannelIds(db: DatabaseSync): Set<string> {
	const rows = safeAll<{ id: string }>(
		db,
		"SELECT DISTINCT CHANNEL_ID AS id FROM CHUNK WHERE TYPE_ID = 0 AND CHANNEL_ID != ''",
	);
	return new Set((rows ?? []).map((r) => r.id));
}

/**
 * Whether this archive still owes a full `archive` enumeration.
 *
 * `resume` is the right tool for an archive whose enumeration finished: it
 * carries every channel forward cheaply within its lookback. It is the WRONG
 * tool for an archive whose enumeration never finished, because the channels
 * that enumeration never reached are not in the archive for `resume` to walk.
 * Choosing resume purely on `existsSync(archivePath)` — which is what this
 * connector did — makes that state permanent: the directory exists, so every
 * subsequent run resumes, so the missing channels are never requested, so the
 * directory keeps existing in exactly the same incomplete shape.
 *
 * The archive records the fact needed to tell the two apart. slackdump writes
 * a SESSION row per invocation with its own `FINISHED` flag and `MODE`. An
 * archive whose `MODE = 'archive'` session never set `FINISHED = 1` is one
 * whose enumeration was cut short, and it stays owed until an `archive` pass
 * actually completes.
 *
 * Reads as "not owed" when the archive carries no SESSION bookkeeping at all.
 * An archive that cannot report its own session state cannot prove it was
 * interrupted either, and forcing a multi-GB re-archive off absent evidence is
 * the same defect in the other direction.
 */
/**
 * `archiveEnumerationIncomplete` for an archive on disk, by path.
 *
 * Opens read-only and always closes. A path that does not exist, or a file
 * too damaged to open, reports `false` — same absent-evidence rule as the
 * in-DB check: never force a multi-GB re-archive off a failure to read.
 */
export function archivePathEnumerationIncomplete(sqlitePath: string): boolean {
	if (!existsSync(sqlitePath)) {
		return false;
	}
	let db: DatabaseSync;
	try {
		db = new DatabaseSync(sqlitePath, { readOnly: true });
	} catch {
		return false;
	}
	try {
		return archiveEnumerationIncomplete(db);
	} finally {
		db.close();
	}
}

function archiveEnumerationIncomplete(db: DatabaseSync): boolean {
	const rows = safeAll<{ finished: number }>(
		db,
		`
    SELECT MAX(FINISHED) AS finished
    FROM SESSION
    WHERE MODE = 'archive'
  `,
	);
	if (rows === null) {
		return false;
	}
	const finished = rows[0]?.finished;
	if (finished === undefined || finished === null) {
		return false;
	}
	return Number(finished) !== 1;
}

/**
 * Whether the archive at `sqlitePath` still owes a full enumeration, saying so
 * in the run log when it does.
 *
 * The disclosure matters as much as the decision. This run is about to spend a
 * full `archive` pass instead of a cheap `resume`, and the owner's run log is
 * the only place that choice — and the reason for it — is visible.
 */
function reportOwedEnumeration(
	sqlitePath: string,
	archivePath: string,
	progress: CollectContext["progress"],
): boolean {
	if (!archivePathEnumerationIncomplete(sqlitePath)) {
		return false;
	}
	slackDiagnostic("archive_enumeration_incomplete", {
		archive_path: archivePath,
		action: "full_archive_over_existing_directory",
		reason:
			"no completed archive session; channel enumeration was cut short so resume would never request the unreached channels",
	});
	progress(
		"The last download did not finish listing channels; running a full download",
		{ stream: "messages" },
	);
	return true;
}

/**
 * Incremental via slackdump resume, full via archive.
 *
 * Resume `archivePath` when it is on disk, also after a crashed or timed-out
 * run: slackdump picks up from the last chunk of each channel it holds. The
 * `archive_dir` in STATE is never resumed: this run reads `archivePath`, so
 * updating any other archive would leave it stale or absent.
 *
 * `forceFullArchive` overrides this: an archive whose enumeration never
 * completed (see `archiveEnumerationIncomplete`) must re-run `archive`, not
 * resume, or the channels enumeration never reached stay unreachable forever.
 * slackdump's `archive` is itself resumable against the same directory, so
 * this finishes the interrupted enumeration rather than discarding the 4.8 GB
 * already on disk.
 */
export function pickResumeTarget(
	archivePath: string,
	{ forceFullArchive }: { forceFullArchive: boolean },
): string | null {
	return !forceFullArchive && existsSync(archivePath) ? archivePath : null;
}

interface ArchiveArgsInput {
	apiConfigPath: string;
	archivePath: string;
	opts: SlackOpts;
	positionalChannels: string[];
	timeFrom: string | null;
	timeTo: string | null;
}

function buildArchiveArgs(input: ArchiveArgsInput): string[] {
	const {
		apiConfigPath,
		archivePath,
		opts,
		positionalChannels,
		timeFrom,
		timeTo,
	} = input;
	const args = [
		"archive",
		"-y",
		"-no-encryption",
		"-api-config",
		apiConfigPath,
		"-o",
		archivePath,
	];
	const tf = toSlackTime(timeFrom);
	const tt = toSlackTime(timeTo);
	if (tf) {
		args.push("-time-from", tf);
	}
	if (tt) {
		args.push("-time-to", tt);
	}
	if (opts.MEMBER_ONLY) {
		args.push("-member-only");
	}
	if (opts.SKIP_FILES) {
		args.push("-files=false");
	}
	// NOTE: CHANNEL_TYPES maps to `list channels -chan-types`; archive has
	// no equivalent flag. We filter post-fetch via channel.is_im/is_mpim/etc.
	args.push(...positionalChannels);
	return args;
}

interface RunArchiveDeps {
	apiConfigPath: string;
	archivePath: string;
	childEnv: NodeJS.ProcessEnv;
	/** The daily, wider form of a resume. See `buildResumeArgs`. */
	deep: boolean;
	opts: SlackOpts;
	positionalChannels: string[];
	progress: CollectContext["progress"];
	resumeTarget: string | null;
	sqlitePath: string;
	timeFrom: string | null;
	timeTo: string | null;
	useResume: boolean;
}

const SLACK_CONVERSATION_ID_RE = /^[CDG][A-Z0-9]+$/;

/** Every conversation Slack lists for this account now (one request per 100). */
async function listSlackChannels(
	env: NodeJS.ProcessEnv,
	apiConfigPath: string,
	memberOnly: boolean,
): Promise<string[]> {
	const { stdout } = await runSlackdump(
		[
			"list",
			"channels",
			"-no-encryption",
			"-api-config",
			apiConfigPath,
			"-b",
			"-no-json",
			...(memberOnly ? ["-member-only"] : []),
		],
		{ env, timeoutMs: 60 * 60 * 1000 },
	);
	return stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => SLACK_CONVERSATION_ID_RE.test(line));
}

// Under a day, so that a daily sync starting a little early still does it.
const DEEP_CHECK_INTERVAL_DAYS = 20 / 24;
const REGULAR_LOOKBACK_DAYS = 1;

/**
 * What to ask Slack for, in requests Slack rate limits:
 *
 * - `resume` re-reads each known channel from its newest message back by
 *   `-lookback`, with the threads started in that window. One day on every
 *   sync, LOOKBACK_DAYS once a day, for edits and deletions.
 * - `-threads` also re-reads every thread already in the archive: at least one
 *   request each, about 50 a minute, so hours on a large workspace. Once a day
 *   and only for threads with a reply in the last 30 days.
 * - `fullHistoryIds` follow the archive path: channels asked for from their
 *   first message. `-refresh` would find them too, but it ignores
 *   `-member-only` and downloads every public channel of the workspace.
 */
function buildResumeArgs(input: {
	apiConfigPath: string;
	deep: boolean;
	fullHistoryIds: readonly string[];
	opts: SlackOpts;
	resumeTarget: string;
}): string[] {
	const { deep, opts } = input;
	// `resume` does not accept `-y` (unlike `archive`): passing it aborts with
	// "flag provided but not defined". `-lookback` uses ISO 8601 duration
	// syntax (e.g. "p1w", "p30d"), not Go's `72h`.
	const lookbackDays = deep
		? opts.LOOKBACK_DAYS
		: Math.min(REGULAR_LOOKBACK_DAYS, opts.LOOKBACK_DAYS);
	return [
		"resume",
		"-no-encryption",
		"-api-config",
		input.apiConfigPath,
		"-lookback",
		`p${String(lookbackDays)}d`,
		...(deep ? ["-threads", "-skip-stale-threads", "p30d"] : []),
		...(opts.SKIP_FILES ? ["-files=false"] : []),
		input.resumeTarget,
		...input.fullHistoryIds,
	];
}

/** Resolves the conversations asked for; `null` when Slack was not asked for a list. */
async function runArchiveOrResume(
	deps: RunArchiveDeps,
): Promise<readonly string[] | null> {
	const {
		childEnv,
		apiConfigPath,
		archivePath,
		opts,
		progress,
		resumeTarget,
		useResume,
	} = deps;
	slackDiagnostic(
		useResume ? "slackdump_resume_start" : "slackdump_archive_start",
		useResume ? { resume_target: resumeTarget } : { archive_path: archivePath },
	);
	progress(
		useResume
			? "Updating your Slack archive"
			: "Downloading your Slack history",
	);
	if (useResume && resumeTarget) {
		const candidates =
			deps.positionalChannels.length > 0
				? deps.positionalChannels
				: await listSlackChannels(childEnv, apiConfigPath, opts.MEMBER_ONLY);
		// Every account has at least one, so an empty list is a failed listing.
		if (candidates.length === 0) {
			slackDiagnostic("channel_list_empty", { member_only: opts.MEMBER_ONLY });
			progress(
				"Slack returned an empty list of your channels, so this sync could not look for new channels or direct messages. The channels it already had are updated. The next sync tries again",
				{ stream: "messages" },
			);
		}
		const resumedSqlitePath = join(resumeTarget, "slackdump.sqlite");
		const fullHistoryIds = channelsOwedInFull(resumedSqlitePath, candidates, {
			includeEmpty: deps.deep,
		});
		slackDiagnostic("slackdump_resume_plan", {
			deep: deps.deep,
			full_history_channels: fullHistoryIds.length,
			listed_channels: candidates.length,
		});
		await runSlackdump(
			buildResumeArgs({
				apiConfigPath,
				deep: deps.deep,
				fullHistoryIds,
				opts,
				resumeTarget,
			}),
			{
				env: childEnv,
				progress,
				progressLabel: "resume",
				sqlitePath: deps.sqlitePath,
			},
		);
		if (deps.deep) {
			slackDiagnostic("archive_repeated_rows_dropped", {
				rows: dropRepeatedArchiveRows(resumedSqlitePath),
			});
		}
		return candidates;
	}
	const args = buildArchiveArgs({
		apiConfigPath,
		archivePath,
		opts,
		positionalChannels: deps.positionalChannels,
		timeFrom: deps.timeFrom,
		timeTo: deps.timeTo,
	});
	await runSlackdump(args, {
		env: childEnv,
		progress,
		progressLabel: "archive",
		sqlitePath: deps.sqlitePath,
	});
	return deps.positionalChannels.length > 0 ? deps.positionalChannels : null;
}

// ─── Cross-stream messages pass (sqlite-free, testable) ───────────────

/**
 * Emits one record, optionally reporting whether it was accepted.
 *
 * Resolving `false` means the record was deliberately dropped downstream
 * and never reached the runtime. Resolving anything else — including no
 * value at all, which is what every non-filtering caller does — means it
 * landed.
 *
 * The reported outcome exists so that dropping a record is VISIBLE to the
 * cursor logic. While the drop was silent, the messages pass advanced the
 * durable watermark past rows it had not emitted, and the next run — which
 * queries `TS > cursor` — could never fetch them again.
 *
 * Written as a union of two Promise types rather than `Promise<boolean |
 * void>`: it keeps `void` in return position (where it is not the
 * confusing-union that Biome's noConfusingVoidType rejects) while letting
 * the many existing `Promise<void>` callbacks satisfy it unchanged.
 */
type EmitRecordFn = (
	stream: string,
	data: RecordData,
) => Promise<boolean> | Promise<void>;

type FetchReactionsFn = (
	channelId: string,
	ts: string,
) => Promise<SlackReaction[] | null>;

/**
 * Subset of the per-stream dependency bag that the unified messages pass
 * actually needs. The sqlite-bound helpers in this file extend this with a
 * `db: DatabaseSync` field; tests can satisfy this narrower interface
 * without opening a DB. Mirrors the gmail/chase/usaa EmitDeps shape.
 */
export interface MessagesPassDeps {
	/**
	 * Only a record this reports as accepted may advance the emitting
	 * channel's durable cursor. See `EmitRecordFn`.
	 */
	emitRecord: EmitRecordFn;
	emittedAt: string;
	/** All reactions of one message; see `fetchMessageReactions`. */
	fetchReactions?: FetchReactionsFn;
	/**
	 * Messages (`messageKey`) whose full reaction list is still to be asked
	 * for. The pass adds those it could not get and removes those it settled;
	 * what is left goes into STATE and is read again on the next sync.
	 */
	owedReactions?: Set<string>;
	progress: CollectContext["progress"];
	requested: CollectContext["requested"];
}

/** Stable name of one message, as kept in `owed_reactions`. */
function messageKey(channelId: string, ts: string): string {
	return `${channelId}/${ts}`;
}

export interface MessagesPassResult {
	/** True when every message of this pass was accepted. */
	allRowsSettled: boolean;
	/**
	 * The DURABLE per-channel cursor contribution: the max Slack ts among
	 * rows this pass actually EMITTED and had accepted, per channel. A row
	 * that was iterated but dropped (out of channel scope, or `messages` not
	 * requested) contributes nothing here, because the next run refetches
	 * strictly above this value — advancing it past an unemitted row makes
	 * that row permanently unreachable.
	 *
	 * Distinct from `iteratedChannelMaxTs`, which is progress reporting only.
	 */
	channelMaxTs: Record<string, string>;
	considered: number;
	/**
	 * Rows this pass actually accounted for: enumerated AND successfully
	 * shaped into a record. Measured per-row from the parse outcome, never
	 * aliased to `considered` — a row whose timestamp could not be parsed is
	 * counted in `considered` but not here, so it reads an honest `partial`
	 * instead of the tautological `complete` the prior `covered: considered`
	 * produced.
	 */
	covered: number;
	/**
	 * The max Slack ts per channel among rows this pass WALKED, emitted or
	 * not. Observational: safe for progress/diagnostics, never durable.
	 * Kept separate from `channelMaxTs` so neither can be mistaken for the
	 * other at a call site.
	 */
	iteratedChannelMaxTs: Record<string, string>;
	/**
	 * Durable global cursor contribution: max Slack ts among EMITTED rows.
	 * Same rule as `channelMaxTs` — it is written to `messages.last_ts`, which
	 * the next run uses as a floor, so an unemitted row must not raise it.
	 */
	maxMessageTs: string | null;
	/** Child records derived from every message row the pass enumerated. */
	messageAttachmentCoverage: MessageDetailCoverage;
	/** Child records derived from every message row the pass enumerated. */
	reactionCoverage: MessageDetailCoverage;
}

interface MessageDetailCoverage {
	considered: number;
	covered: number;
}

function selectMaxSlackTs(
	current: string | null,
	candidate: string | null,
): string | null {
	if (!candidate) {
		return current;
	}
	if (!current || candidate > current) {
		return candidate;
	}
	return current;
}

function recordChannelMaxTs(
	channelMaxTs: Record<string, string>,
	channelId: string,
	ts: string | null,
): void {
	if (!ts) {
		return;
	}
	const current = channelMaxTs[channelId];
	if (!current || ts > current) {
		channelMaxTs[channelId] = ts;
	}
}

/**
 * Emit one child stream without borrowing the parent message's denominator.
 * A rejected child remains considered but not covered, so its coverage report
 * can describe a real detail shortfall.
 */
async function emitMessageDetails(
	deps: MessagesPassDeps,
	stream: "reactions" | "message_attachments",
	requested: boolean,
	records: Iterable<RecordData>,
	coverage: MessageDetailCoverage,
): Promise<void> {
	if (!requested) {
		return;
	}
	for (const record of records) {
		coverage.considered += 1;
		if ((await deps.emitRecord(stream, record)) !== false) {
			coverage.covered += 1;
		}
	}
}

/**
 * Single-pass co-traversal of pre-loaded MESSAGE rows, emitting into
 * messages, reactions, and message_attachments streams as requested.
 *
 * Cursor rule (the load-bearing invariant): the DURABLE watermarks
 * (`maxMessageTs`, `channelMaxTs`) advance only for rows this pass actually
 * emitted AND had accepted. Rows that were merely walked feed
 * `iteratedChannelMaxTs`, which is observational only.
 *
 * Why the split exists: the archive query the next run issues is
 * `TS > cursor`. A row that raises the cursor without being emitted is
 * therefore never fetched again — silent, permanent loss. This pass walks
 * rows for channels outside the run's scope (a scoped run reads the whole
 * base archive), so "walked" and "emitted" genuinely differ, and conflating
 * them lost data rather than merely mis-reporting it.
 *
 * Contract pinned by integration.test.ts:
 *   - Per row, the `messages` record emits BEFORE its reactions and
 *     attachments (parent-before-children within the row).
 *   - Scope gating is per-stream: disabling one of the three does not
 *     suppress the other two — they share the pass but not the guard.
 *   - When all three are disabled, the loop still runs (rows are iterated)
 *     but emits nothing, and the DURABLE watermarks stay put — an
 *     unemitted row must not be checkpointed as collected. Only
 *     `iteratedChannelMaxTs` moves. The caller guards entry on
 *     `requested.has("messages" | "reactions" | "message_attachments")`,
 *     so an all-disabled call is a no-op in practice either way.
 *   - A message with no reactions / no attachments still emits its
 *     messages record; enrichment is additive, not gating.
 *   - This function does not dedupe — dedup happens in `iterateMessageRows`
 *     at the sqlite layer via `MAX(CHUNK_ID) GROUP BY (CHANNEL_ID, TS)`.
 *     Passing the same row twice emits twice on purpose.
 *   - `deps.emittedAt` is the pinned emit-time; `parseMessageRow` uses
 *     nowIso() only as a fallback when the row's TS is unparseable,
 *     which threads into the record's `sent_at` (distinct from
 *     `emitted_at`, which the runtime stamps on the RECORD envelope).
 *   - Rows are already filtered by collection_scope.since at the SQL layer
 *     (buildMessageRowsQuery), so this function only emits in-scope rows.
 */
export async function emitMessagesPass(
	deps: MessagesPassDeps,
	rows: Iterable<MessageRow>,
	priorTs: string | null,
): Promise<MessagesPassResult> {
	if (priorTs) {
		// Row count is intentionally omitted: rows is now a streamed iterator
		// (see iterateMessageRows) so the total is unknown without materializing
		// the whole MESSAGE table, which is exactly the heap pressure this pass
		// avoids. The "incremental"/priorTs signal callers wire to the UI is
		// unchanged.
		slackDiagnostic("incremental_message_filter", { prior_ts: priorTs });
		deps.progress("Reading messages since the last run", {
			stream: "messages",
		});
	}

	const wantMessages = deps.requested.has("messages");
	const wantReactions = deps.requested.has("reactions");
	const wantMsgAttachments = deps.requested.has("message_attachments");

	const channelMaxTs: Record<string, string> = {};
	const iteratedChannelMaxTs: Record<string, string> = {};
	let maxMessageTs: string | null = null;
	let considered = 0;
	let covered = 0;
	const messageAttachmentCoverage: MessageDetailCoverage = {
		considered: 0,
		covered: 0,
	};
	const reactionCoverage: MessageDetailCoverage = {
		considered: 0,
		covered: 0,
	};
	let allRowsSettled = wantMessages;
	let fetchReactions: FetchReactionsFn | undefined = deps.fetchReactions;
	for (const r of rows) {
		considered += 1;
		// A row whose Slack `ts` will not parse gets a fabricated `sent_at`
		// (parseMessageRow's `?? sentAtFallback`). It is still emitted — the
		// body is real — but it is NOT objectively accounted for, so it must
		// not raise the coverage numerator. Measured here, at the enumeration
		// site, from the row's own parse outcome.
		if (tsToIso(r.TS) !== null) {
			covered += 1;
		}
		const parsed = parseMessageRow(r, nowIso());
		const { ts } = parsed;
		// Observational max: every row we walked, emitted or not. Slack ts is a
		// fixed-shape "seconds.micros" string; string compare matches numeric
		// order because both halves are zero-padded by Slack.
		recordChannelMaxTs(iteratedChannelMaxTs, r.CHANNEL_ID, ts);
		if (wantMessages) {
			// The durable cursor advances HERE and only here — after the emit
			// resolved and reported acceptance. A `void`-returning emitRecord
			// (every non-scoping caller) counts as accepted.
			const accepted =
				(await deps.emitRecord("messages", buildMessageRecord(parsed))) !==
				false;
			if (accepted) {
				maxMessageTs = selectMaxSlackTs(maxMessageTs, ts);
				recordChannelMaxTs(channelMaxTs, r.CHANNEL_ID, ts);
			} else {
				allRowsSettled = false;
			}
		}
		// Slack shortens the list of people on a popular reaction, but not its
		// count. Ask for the full list; whoever is still missing counts as
		// considered and not covered.
		if (
			wantReactions &&
			fetchReactions &&
			countUnlistedReactions(parsed.blob.reactions) > 0
		) {
			try {
				const reactions = await fetchReactions(r.CHANNEL_ID, r.TS);
				if (reactions) {
					parsed.blob = { ...parsed.blob, reactions };
				}
			} catch (error) {
				slackDiagnostic("full_reactions_unavailable", {
					error: error instanceof Error ? error.message : String(error),
				});
				fetchReactions = undefined;
			}
		}
		if (wantReactions) {
			const unlisted = countUnlistedReactions(parsed.blob.reactions);
			reactionCoverage.considered += unlisted;
			const key = messageKey(r.CHANNEL_ID, r.TS);
			if (unlisted > 0 && deps.fetchReactions && !fetchReactions) {
				deps.owedReactions?.add(key);
			} else {
				deps.owedReactions?.delete(key);
			}
		}
		await emitMessageDetails(
			deps,
			"reactions",
			wantReactions,
			buildReactionRecords(parsed),
			reactionCoverage,
		);
		await emitMessageDetails(
			deps,
			"message_attachments",
			wantMsgAttachments,
			buildMessageAttachmentRecords(parsed),
			messageAttachmentCoverage,
		);
	}
	return {
		allRowsSettled,
		channelMaxTs,
		covered,
		iteratedChannelMaxTs,
		maxMessageTs,
		considered,
		messageAttachmentCoverage,
		reactionCoverage,
	};
}

// ─── Per-stream helpers ────────────────────────────────────────────────

/**
 * Shared deps bag for every per-stream helper. Mirrors gmail/usaa EmitDeps —
 * bundle the few things every stream needs so helper signatures stay 2 args.
 *
 * `fingerprintCursors` carry the per-record semantic fingerprints across
 * runs for the workspace/users/files streams via the shared
 * `openFingerprintCursor` primitive. Without them, slackdump's
 * archive-rebuild churn produces a fresh RECORD per (record, run) pair
 * even when source state hasn't moved. One cursor per fingerprinted
 * stream; cursors for streams not requested this run carry forward
 * untouched (their `dropUnseenIds` is never called).
 */
export interface StreamDeps {
	db: DatabaseSync;
	/**
	 * Protocol-message side-channel (non-RECORD). Used today only to declare a
	 * list stream's enumerated `considered` denominator via a self-coverage
	 * DETAIL_COVERAGE (see `declareListConsidered`). Narrowed to the single
	 * message kind this connector emits through it so a future RECORD emit can't
	 * accidentally route here instead of `emitRecord`.
	 */
	emit: (
		msg: Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>,
	) => Promise<void>;
	/**
	 * Reports whether the record landed — today a `messages` record outside
	 * the run's channel scope is dropped and reports `false`.
	 * `emitMessagesPass` needs that to keep the durable cursor off unemitted
	 * rows. See `EmitRecordFn`.
	 */
	emitRecord: EmitRecordFn;
	emittedAt: string;
	/** Streams whose source enumeration failed; failed streams must not prove
	 * coverage, prune fingerprints, or checkpoint STATE in this run. */
	failedStreams: Set<string>;
	/** All reactions of one message; see `fetchMessageReactions`. */
	fetchReactions?: FetchReactionsFn;
	owedReactions?: Set<string>;
	fingerprintCursors: Map<string, FingerprintCursor>;
	progress: CollectContext["progress"];
	requested: CollectContext["requested"];
}

/**
 * Declare a list stream's enumerated `considered` denominator for the
 * per-stream Collection Report (OpenSpec
 * `define-connector-progress-evidence-contract`, task 4.2). Mirrors the GitHub
 * list-stream mechanism (task 4.1): a stream with no detail-hydration phase
 * emits a DETAIL_COVERAGE for itself (`state_stream === stream`) with EMPTY
 * `required_keys`/`hydrated_keys` and an explicit `considered` count. Empty key
 * arrays mean the runtime's pre-commit coverage gate has nothing to mark
 * missing (the committed STATE still commits); the only signal carried is the
 * denominator the terminal collection-fact block reads.
 *
 * Honesty contract (identical to GitHub's): `considered` is the number of items
 * the run actually enumerated from the source within its boundary — measured at
 * the enumeration site, NEVER the count it chose to emit. When the run emitted
 * every enumerated item the stream reads `complete`; when a weighed item was not
 * emitted (e.g. a record dropped by shape validation) `collected < considered`
 * reads an honest `partial`.
 *
 * A fingerprint-suppressed full-sync stream re-enumerates its whole boundary
 * every run and suppresses the records it determined to be unchanged, so
 * `collected` is a churn-reduced subset, not a coverage count. Such a stream
 * still has an objective coverage numerator — the items it accounted for: emitted
 * plus suppressed-because-unchanged — and declares it as the optional `covered`
 * count (task 4.4). When `covered` is supplied the projection compares
 * `considered` against `covered` instead of `collected`, so a steady-state run
 * reads `complete` rather than a false `partial`; a row weighed but dropped is in
 * neither `collected` nor `covered`, so a real shortfall still reads `partial`.
 * A stream that cannot know its full inventory for the run — incrementally
 * windowed past an unknowable boundary, or derived per-parent — MUST NOT call
 * this; it leaves `considered` unknown rather than fabricating a denominator.
 */
async function declareListConsidered(
	deps: StreamDeps,
	stream: string,
	considered: number,
	covered?: number,
): Promise<void> {
	if (!Number.isInteger(considered) || considered < 0) {
		return;
	}
	await deps.emit(
		buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered,
			...(typeof covered === "number" &&
			Number.isInteger(covered) &&
			covered >= 0
				? { covered }
				: {}),
		}),
	);
}

function markEnumerationFailed(deps: StreamDeps, stream: string): void {
	deps.failedStreams.add(stream);
}

async function emitEnumerationFailureGap(
	deps: StreamDeps,
	emit: CollectContext["emit"],
	stream: string,
): Promise<void> {
	if (!deps.failedStreams.has(stream)) {
		return;
	}
	await emit(
		buildDetailGap({
			stream,
			recordKey: "enumeration",
			reason: "temporary_unavailable",
			locator: { kind: "slack.sqlite_enumeration", stream },
			error: { class: "sqlite_enumeration_failed" },
		}),
	);
}

/**
 * Declares the messages self-coverage ONCE, using the fully-merged
 * `considered` total (the base archive plus every scoped archive
 * `mergeScopedMessageArchivePasses` folded in). A no-op when the message
 * family wasn't requested this run. Called unconditionally, once per run,
 * from `collect()` — never from inside `runRequestedStreams`, which runs once
 * per scoped archive during a fold, and the runtime rejects a repeated
 * (state_stream, stream) DETAIL_COVERAGE pair.
 *
 * The two derived streams use the manifest's `parent_streams` protocol: every
 * child record this pass derives carries its own considered/covered accounting
 * under the messages checkpoint. These are child counts, never the parent
 * messages denominator.
 */
async function declareMergedMessageCoverage(
	deps: StreamDeps,
	result: MessagesPassResult,
	uncollectedChannels: number,
	archiveReadIncomplete = false,
): Promise<void> {
	if (
		!(
			deps.requested.has("messages") ||
			deps.requested.has("reactions") ||
			deps.requested.has("message_attachments")
		)
	) {
		return;
	}
	await deps.emit(
		buildDetailCoverageMessage({
			stream: "messages",
			stateStream: "messages",
			requiredKeys: [],
			hydratedKeys: [],
			// How many messages those channels hold is unknown: at least one each.
			considered: result.considered + uncollectedChannels,
			covered: result.covered,
		}),
	);
	// How many children an unread archive holds is unknown: at least one, so the
	// count stays short. Without any count the host would take no new place for the
	// messages, and every sync would read all of them again.
	const unread = archiveReadIncomplete ? 1 : 0;
	if (deps.requested.has("reactions")) {
		await deps.emit(
			buildDetailCoverageMessage({
				stream: "reactions",
				stateStream: "messages",
				requiredKeys: [],
				hydratedKeys: [],
				considered: result.reactionCoverage.considered + unread,
				covered: result.reactionCoverage.covered,
			}),
		);
	}
	if (deps.requested.has("message_attachments")) {
		await deps.emit(
			buildDetailCoverageMessage({
				stream: "message_attachments",
				stateStream: "messages",
				requiredKeys: [],
				hydratedKeys: [],
				considered: result.messageAttachmentCoverage.considered + unread,
				covered: result.messageAttachmentCoverage.covered,
			}),
		);
	}
}

/**
 * Streams that use the per-record fingerprint cursor. Workspace + users +
 * files were re-emitting on every slackdump pass even when source state
 * hadn't moved — see record-version-churn-data-quality-report.md
 * (31k+ versions/key on workspace, 250 versions/key on users, bimodal on
 * files). Channels, canvases, messages, reactions and message_attachments
 * are intentionally NOT on this list:
 *   - channels: low cardinality, low version count today; out of scope
 *     for this batch.
 *   - canvases: tied to channel index; low cardinality.
 *   - messages/reactions/message_attachments: already incremental via
 *     last_ts cursor.
 *
 * `channel_memberships` WAS deferred here on the assumption that its churn
 * was not load-bearing. Live retained-history later contradicted that: its
 * record body is `{id, channel_id, user_id, fetched_at}`, so the per-run
 * `fetched_at` forced a brand-new version of every membership on every run,
 * and it grew into the single largest churn stream by absolute history
 * volume (tens of thousands of `record_changes` rows for a membership set
 * that barely moves). It is the exact `fetched_at`-volatility class already
 * fixed for `workspace`, so it now joins the fingerprinted set with the same
 * `fetched_at` exclusion. A membership only re-emits when it actually
 * appears or disappears.
 */
export const FINGERPRINTED_STREAMS = [
	"workspace",
	"users",
	"files",
	"channel_memberships",
	"channels",
] as const;
type FingerprintedStream = (typeof FINGERPRINTED_STREAMS)[number];

/**
 * Per-stream emitted-record fields that participate in the emitted shape
 * but must NOT participate in change detection — typically run-clock
 * fields like `fetched_at` whose value is "when this run happened",
 * not "when the source row changed". Without exclusion, the fingerprint
 * would never match across runs even when the source has not moved.
 *
 *   workspace: fetched_at advances on every run by design.
 *   users / files: no run-clock fields, fingerprint covers the whole record.
 *   channel_memberships: fetched_at is the run clock; the only other fields
 *     (id, channel_id, user_id) are the membership identity itself, so
 *     excluding fetched_at means the fingerprint moves only when a
 *     membership is added or removed.
 */
export const FINGERPRINT_EXCLUDE: Record<
	FingerprintedStream,
	readonly string[]
> = {
	workspace: ["fetched_at"],
	users: [],
	files: [],
	channel_memberships: ["fetched_at"],
	channels: [],
};

/**
 * Per-stream fingerprint gate. Computes the record's fingerprint against
 * the prior cursor (with `FINGERPRINT_EXCLUDE[stream]` removed from the
 * input) and emits only when the fingerprint moved or there is no prior.
 * Records whose fingerprint matches the prior one do NOT emit — that
 * suppression is the load-bearing line for the workspace/users/files
 * churn fix.
 *
 * A record without an id is not handed on: the server cannot store it without
 * its key. The caller must not count it as covered.
 */
export async function emitWithFingerprint(
	deps: StreamDeps,
	stream: FingerprintedStream,
	record: RecordData,
): Promise<FingerprintOutcome> {
	if (!isRecordKey(record.id)) {
		return "cannot_be_stored";
	}
	const cursor = deps.fingerprintCursors.get(stream);
	// Programmer error if there is no cursor: the collect() bootstrap opens one
	// for every fingerprinted stream regardless of whether it was requested.
	// Send the record rather than throw.
	if (cursor && !cursor.shouldEmit(record)) {
		return "unchanged";
	}
	await deps.emitRecord(stream, record);
	return "sent";
}

/** What became of one row. "sent" and "unchanged" are covered, "cannot_be_stored" is not. */
export type FingerprintOutcome = "sent" | "unchanged" | "cannot_be_stored";

const isRecordKey = (id: unknown): boolean =>
	id !== null && id !== undefined && String(id).length > 0;

/** Tells the person how many items of a list have no id, and nothing else about them. */
async function reportWithoutId(
	deps: StreamDeps,
	stream: FingerprintedStream,
	count: number,
): Promise<void> {
	if (count === 0) {
		return;
	}
	const [one, many] = ITEM_NOUNS[stream];
	await deps.progress(
		count === 1
			? `1 ${one} has no id and could not be saved`
			: `${String(count)} ${many} have no id and could not be saved`,
		{ stream },
	);
}

const ITEM_NOUNS: Record<FingerprintedStream, readonly [string, string]> = {
	workspace: ["workspace", "workspaces"],
	users: ["person", "people"],
	files: ["file", "files"],
	channel_memberships: ["channel membership", "channel memberships"],
	channels: ["channel", "channels"],
};

/**
 * Run a fingerprinted full-sync stream over `rows`, building one record per row
 * and routing it through {@link emitWithFingerprint}. Returns the objective
 * coverage counts the Collection Report needs: `considered` is the enumerated row
 * count (the full source boundary the run weighed) and `covered` is the number of
 * rows the run accounted for — emitted plus suppressed-because-unchanged. A row
 * without an id raises `considered` without raising `covered`, so the shortfall
 * reads an honest `partial` rather than being assumed complete.
 */
async function runFingerprintedFullSync<Row>(
	deps: StreamDeps,
	stream: FingerprintedStream,
	rows: readonly Row[],
	buildRecord: (row: Row) => RecordData,
): Promise<{ considered: number; covered: number }> {
	let covered = 0;
	for (const r of rows) {
		const outcome = await emitWithFingerprint(deps, stream, buildRecord(r));
		if (outcome !== "cannot_be_stored") {
			covered += 1;
		}
	}
	await reportWithoutId(deps, stream, rows.length - covered);
	return { considered: rows.length, covered };
}

async function runWorkspaceStream(deps: StreamDeps): Promise<void> {
	const rows = safeAll<WorkspaceRow>(
		deps.db,
		"SELECT ID, TEAM, TEAM_ID, USERNAME, USER_ID, URL, ENTERPRISE_ID, DATA FROM WORKSPACE",
	);
	if (rows === null) {
		markEnumerationFailed(deps, "workspace");
		return;
	}
	const { considered, covered } = await runFingerprintedFullSync(
		deps,
		"workspace",
		rows,
		(r) => buildWorkspaceRecord(r, deps.emittedAt),
	);
	await declareListConsidered(deps, "workspace", considered, covered);
}

export async function runChannelsStream(deps: StreamDeps): Promise<void> {
	// Dedupe across chunks; keep the latest (max CHUNK_ID) snapshot per ID.
	let rowIterator: Iterator<Record<string, unknown>>;
	try {
		const rawRows = deps.db
			.prepare(
				`
    SELECT c.ID AS id, c.NAME AS name, c.DATA AS data
    FROM CHANNEL c
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM CHANNEL GROUP BY ID) m
      ON m.ID = c.ID AND m.mx = c.CHUNK_ID
  `,
			)
			.iterate() as IterableIterator<Record<string, unknown>>;
		rowIterator = rawRows[Symbol.iterator]();
	} catch {
		// A failed archive enumeration is not an empty archive. Leave coverage
		// unmeasured so the shared projection exposes the exact run failure.
		return;
	}
	const observedOn = deps.emittedAt.slice(0, 10);
	const wantsChannels = deps.requested.has("channels");
	let channelsConsidered = 0;
	let channelsCovered = 0;
	while (true) {
		let nextRow: IteratorResult<Record<string, unknown>>;
		try {
			nextRow = rowIterator.next();
		} catch {
			// A mid-scan read failure cannot prove that the inventory was complete.
			return;
		}
		if (nextRow.done) {
			break;
		}
		channelsConsidered += 1;
		const raw = nextRow.value;
		const r: ChannelRow = {
			id: raw.id as string,
			name: (raw.name as string | null) ?? null,
			data: (raw.data as Uint8Array | string | null) ?? null,
		};
		if (wantsChannels) {
			// Entity record: fingerprinted so unchanged structural fields don't re-emit.
			// Both count toward the `covered` numerator; a channel without an id does not.
			const entityRec = buildChannelRecord(r);
			const outcome = await emitWithFingerprint(deps, "channels", entityRec);
			if (outcome !== "cannot_be_stored") {
				channelsCovered += 1;
			}
		}
		// Stats record: append-keyed observation (one per channel per day).
		if (deps.requested.has("channel_stats")) {
			await deps.emitRecord(
				"channel_stats",
				buildChannelStatsRecord(r, observedOn),
			);
		}
	}
	// `channels` is a fingerprint-suppressed full-sync stream: it re-enumerates the
	// whole channel inventory every run and suppresses unchanged rows. Declaring
	// the enumerated row count with `covered = channelsCovered` lets a
	// steady-state run read `complete` instead of a false `partial`. `channel_stats`
	// is append-keyed (one observation per channel per day), not an inventory, so it
	// declares no denominator. The denominators are measured at the query site,
	// never aliased to the emitted count.
	if (wantsChannels) {
		await reportWithoutId(
			deps,
			"channels",
			channelsConsidered - channelsCovered,
		);
		await declareListConsidered(
			deps,
			"channels",
			channelsConsidered,
			channelsCovered,
		);
	}
	if (deps.requested.has("channel_stats")) {
		await deps.emit(
			buildFullScanCoverageMessage("channel_stats", channelsConsidered),
		);
	}
}

async function runChannelMembershipsStream(deps: StreamDeps): Promise<void> {
	const rows = safeAll<ChannelUserRow>(
		deps.db,
		`
    SELECT DISTINCT CHANNEL_ID, USER_ID FROM CHANNEL_USER
  `,
	);
	if (rows === null) {
		markEnumerationFailed(deps, "channel_memberships");
		return;
	}
	const { considered, covered } = await runFingerprintedFullSync(
		deps,
		"channel_memberships",
		rows,
		(r) => buildChannelMembershipRecord(r, deps.emittedAt),
	);
	await declareListConsidered(deps, "channel_memberships", considered, covered);
}

export async function runUsersStream(deps: StreamDeps): Promise<void> {
	const rows = safeAll<UserRow>(
		deps.db,
		`
    SELECT u.ID AS id, u.USERNAME AS username, u.DATA AS data
    FROM S_USER u
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM S_USER GROUP BY ID) m
      ON m.ID = u.ID AND m.mx = u.CHUNK_ID
  `,
	);
	if (rows === null) {
		markEnumerationFailed(deps, "users");
		return;
	}
	const { considered, covered } = await runFingerprintedFullSync(
		deps,
		"users",
		rows,
		buildUserRecord,
	);
	await declareListConsidered(deps, "users", considered, covered);
}

/**
 * Stream message rows from slackdump's sqlite, deduping by (CHANNEL_ID, TS)
 * on latest CHUNK_ID and optionally filtering incrementally on ts>priorTs.
 *
 * The MESSAGE table is the only slackdump table that grows unbounded with
 * workspace history (10+ year workspaces, DMs + channel history). Iterating
 * row-by-row (`.iterate()`) keeps process memory bounded by a single row
 * rather than the whole materialized result set; this mirrors the codex
 * collector's `queryThreadsRows` shape. The bounded lookup tables
 * (S_USER, FILE, CHANNEL, WORKSPACE) keep `.all()` via `safeAll`: their
 * cardinality is members/files/channels, not message volume.
 */
interface MessageCursorThresholds {
	/**
	 * Newest archive chunk already read. Rows from later chunks are returned
	 * whatever their `TS`: that is how an edit, a deletion or a late reply to a
	 * message below the cursor arrives. Absent: only `TS` decides.
	 */
	afterChunkId?: number;
	channelLastTs: Record<string, string>;
	legacyLastTs: string | null;
	/** Read only these channels. Absent: every channel of the archive. */
	onlyChannelIds?: readonly string[];
	/** Messages (`messageKey`) returned again whatever their `TS` and chunk. */
	owedMessageKeys?: readonly string[];
	sinceTs: string | null;
}

/**
 * Parses Slack ts format ("seconds.microseconds") into numeric components.
 * Returns [epochSeconds, microseconds] as integers, or throws if format invalid.
 * Handles variable-width epochs (pre-2001: 9 digits, current: 10 digits).
 */
function parseSlackTs(ts: string): [number, number] {
	const match = ts.match(SLACK_TS_PATTERN);
	if (!(match?.[1] && match[2])) {
		throw new Error(
			`Invalid Slack ts format: ${ts} (expected "seconds.microseconds")`,
		);
	}
	const epochSeconds = Number.parseInt(match[1], 10);
	const microseconds = Number.parseInt(match[2], 10);
	if (!(Number.isFinite(epochSeconds) && Number.isFinite(microseconds))) {
		throw new Error(`Invalid Slack ts components: ${ts}`);
	}
	return [epochSeconds, microseconds];
}

// For a thread Slack no longer has, slackdump writes a row with only the
// channel and timestamps. It says nothing about the message, so an older real
// row must win over it.
const HAS_CONTENT_SQL = `(
        COALESCE(m.TXT, '') != '' OR COALESCE(m.NUM_FILES, 0) > 0 OR
        CASE WHEN json_valid(CAST(m.DATA AS TEXT)) THEN
          COALESCE(
            NULLIF(json_extract(CAST(m.DATA AS TEXT), '$.type'), ''),
            NULLIF(json_extract(CAST(m.DATA AS TEXT), '$.user'), ''),
            NULLIF(json_extract(CAST(m.DATA AS TEXT), '$.bot_id'), ''),
            NULLIF(json_extract(CAST(m.DATA AS TEXT), '$.subtype'), '')
          ) IS NOT NULL
        ELSE 1 END
      )`;

export function buildMessageRowsQuery(thresholds: MessageCursorThresholds): {
	params: (number | string)[];
	sql: string;
} {
	const channelThresholds = Object.entries(thresholds.channelLastTs)
		.filter(([channelId, ts]) => channelId.length > 0 && ts.length > 0)
		.sort(([a], [b]) => a.localeCompare(b));
	const params: (number | string)[] = [];
	const thresholdCte =
		channelThresholds.length > 0
			? `thresholds(channel_id, last_ts) AS (
      VALUES ${channelThresholds
				.map(([channelId, ts]) => {
					params.push(channelId, ts);
					return "(?, ?)";
				})
				.join(", ")}
    )`
			: "";
	// The cursor predicate is pushed INTO the `latest` dedup CTE (not applied in
	// an outer WHERE after the aggregation). The archive's MESSAGE table grows
	// unbounded and has no (CHANNEL_ID, TS) index, so a `GROUP BY CHANNEL_ID, TS`
	// over the whole table is a full scan + sort on every run — the dominant
	// cost that made steady-state runs grow with archive size while only ~200
	// rows were new. Filtering by TS before the GROUP BY restricts the
	// aggregation to rows newer than the committed cursor.
	//
	// This is emit-identical to filtering after aggregation: any (CHANNEL_ID, TS)
	// we emit has TS > threshold, so every chunk sharing that (CHANNEL_ID, TS)
	// also has TS > threshold and survives the filter — the MAX(CHUNK_ID) pick is
	// unchanged. Pairs at/below the threshold are dropped by both shapes. The
	// no-cursor first run has no predicate and keeps the full aggregation.
	//
	// collection_scope.since is a declared boundary (ISO 8601 instant, converted
	// to Slack ts format via parseIsoInstantToSlackTs). Unlike cursor predicates
	// (which are monotonically advancing commitments), a since boundary is a
	// declarative claim "only collect from this point onward." If supplied, it is
	// composed with cursor predicates via AND: a row must pass both to be included.
	//
	// Slack's ts format is "seconds.microseconds" where seconds is Unix epoch
	// (variable-width: 9 digits pre-2001, 10 digits 2001-2286, 11+ digits later).
	// To compare timestamps correctly across variable-width epochs, we use numeric
	// comparison: extract CAST(SUBSTR(m.TS, 1, INSTR(m.TS, '.') - 1) AS INTEGER)
	// for seconds, then compare numerically. If seconds match, compare microseconds
	// (the 6-digit suffix). This is exact and handles all epoch widths correctly.
	const dedupJoin =
		channelThresholds.length > 0
			? "LEFT JOIN thresholds t ON t.channel_id = m.CHANNEL_ID"
			: "";
	let dedupWhere = "";
	if (channelThresholds.length > 0) {
		// A channel with NO row in `thresholds` has never had a cursor
		// committed for it, so nothing about it has been walked. It therefore
		// starts from zero (fetch its full history), NOT from the global
		// `legacyLastTs` floor — which is why `legacyLastTs` is deliberately
		// NOT consulted on this branch even when it is set.
		//
		// The prior shape was `m.TS > COALESCE(t.last_ts, ?)`, which handed an
		// unwalked channel an unrelated global floor derived from OTHER
		// channels' progress. Every message in that channel older than the
		// floor was then permanently unreachable: the query never returns it,
		// so it is never emitted, so no cursor is ever written for it, so the
		// next run applies the same floor again. The cursor committed past data
		// it had never processed — the exact failure this connector's cursor
		// rule forbids. It suppressed no rows on this owner's archive only
		// because every channel present there already had a cursor row; that
		// made it latent, not safe.
		//
		// Cost of starting at zero is bounded and one-time: the channel is
		// walked in full once, after which it has its own row here and rejoins
		// the incremental path. Correctness is not traded for that.
		//
		// `legacyLastTs` still applies on the branch below, where there is no
		// per-channel map at all: that is a pre-migration cursor covering the
		// whole workspace uniformly, so it floors every channel legitimately.
		//
		// Parenthesized as one clause. SQL binds AND tighter than OR, so a bare
		// `a IS NULL OR ts > a` composed with `AND <since>` would parse as
		// `a IS NULL OR (ts > a AND <since>)` — letting an unwalked channel
		// escape the since boundary entirely.
		dedupWhere = "t.last_ts IS NULL OR m.TS > t.last_ts";
	} else if (thresholds.legacyLastTs) {
		dedupWhere = "m.TS > ?";
		params.push(thresholds.legacyLastTs);
	}
	if (dedupWhere && thresholds.afterChunkId !== undefined) {
		dedupWhere = `${dedupWhere} OR m.CHUNK_ID > ?`;
		params.push(thresholds.afterChunkId);
	}
	if (dedupWhere && thresholds.owedMessageKeys?.length) {
		dedupWhere = `${dedupWhere} OR m.CHANNEL_ID || '/' || m.TS IN (SELECT value FROM json_each(?))`;
		params.push(JSON.stringify(thresholds.owedMessageKeys));
	}
	dedupWhere = dedupWhere
		? `WHERE ${HAS_CONTENT_SQL} AND (${dedupWhere})`
		: `WHERE ${HAS_CONTENT_SQL}`;
	if (thresholds.onlyChannelIds !== undefined) {
		dedupWhere = `${dedupWhere} AND m.CHANNEL_ID IN (${thresholds.onlyChannelIds.map(() => "?").join(", ")})`;
		params.push(...thresholds.onlyChannelIds);
	}
	// Compose since boundary (if supplied) with cursor predicates via AND.
	// sinceTs is the production output of parseIsoInstantToSlackTs, which
	// guarantees "seconds.microseconds" format with 6-digit fractional seconds.
	// Parse it into numeric components for exact comparison.
	if (thresholds.sinceTs !== null) {
		const [sinceSecs, sinceMicros] = parseSlackTs(thresholds.sinceTs);
		// Numeric comparison: m.TS >= sinceTs means either:
		//   (epochSecs > sinceSecs) OR (epochSecs == sinceSecs AND microsecs >= sinceMicros)
		const sincePredicate = `(
        CAST(SUBSTR(m.TS, 1, INSTR(m.TS, '.') - 1) AS INTEGER) > ? OR
        (CAST(SUBSTR(m.TS, 1, INSTR(m.TS, '.') - 1) AS INTEGER) = ? AND
         CAST(SUBSTR(m.TS, INSTR(m.TS, '.') + 1) AS INTEGER) >= ?)
      )`;
		params.push(String(sinceSecs), String(sinceSecs), String(sinceMicros));
		dedupWhere = `${dedupWhere} AND ${sincePredicate}`;
	}

	return {
		params,
		sql: `
    WITH ${thresholdCte ? `${thresholdCte},` : ""}
    latest AS (
      SELECT m.CHANNEL_ID, m.TS, MAX(m.CHUNK_ID) AS mx
      FROM MESSAGE m
      ${dedupJoin}
      ${dedupWhere}
      GROUP BY m.CHANNEL_ID, m.TS
    )
    SELECT m.CHANNEL_ID, m.TS, m.THREAD_TS, m.IS_PARENT, m.TXT, m.NUM_FILES, m.DATA
    FROM MESSAGE m
    JOIN latest ON latest.CHANNEL_ID = m.CHANNEL_ID AND latest.TS = m.TS AND latest.mx = m.CHUNK_ID
  `,
	};
}

class SlackMessageArchiveReadError extends Error {}

function* iterateMessageRows(
	db: DatabaseSync,
	thresholds: MessageCursorThresholds,
): Iterable<MessageRow> {
	const { sql, params } = buildMessageRowsQuery(thresholds);
	// Slackdump can store the same (CHANNEL_ID, TS) message across multiple
	// CHUNK_IDs (e.g. from channel enumeration + subsequent thread fetch).
	// Pick the latest chunk's row per (CHANNEL_ID, TS) to avoid duplicate
	// RECORDs on the wire.
	try {
		const stmt = db.prepare(sql);
		for (const raw of stmt.iterate(...params)) {
			yield {
				CHANNEL_ID: raw.CHANNEL_ID as string,
				TS: raw.TS as string,
				THREAD_TS: (raw.THREAD_TS as string | null) ?? null,
				IS_PARENT: (raw.IS_PARENT as number | null) ?? null,
				TXT: (raw.TXT as string | null) ?? null,
				NUM_FILES: (raw.NUM_FILES as number | null) ?? null,
				DATA: raw.DATA as Uint8Array | string | null,
			};
		}
	} catch {
		throw new SlackMessageArchiveReadError("Could not read the message archive");
	}
}

/**
 * Single-pass co-traversal of the MESSAGE table emitting into messages,
 * reactions, and message_attachments streams as requested. Advances
 * maxMessageTs across every row for the post-loop STATE checkpoint.
 *
 * What it can see is what slackdump re-read: a first reply to a message older
 * than the look back, or a new reply to a thread quiet for over 30 days, is
 * not requested (see `buildResumeArgs`).
 *
 * The loop body (pure over MessageRow[]) is exported as
 * `emitMessagesPass` from this file so integration.test.ts can drive
 * it without opening sqlite.
 */
function runMessagesUnifiedPass(
	deps: StreamDeps,
	thresholds: MessageCursorThresholds,
): Promise<MessagesPassResult> {
	// Slack message TS strings collate lexically the same way they order
	// chronologically (fixed-width integer-dot-decimal), so string > works.
	// iterateMessageRows is a lazy generator: emitMessagesPass pulls one row
	// at a time, so the unbounded MESSAGE table never lands in heap at once.
	// The since boundary (if supplied) is baked into the SQL WHERE clause by
	// buildMessageRowsQuery, so rows are already filtered to the declared
	// collection_scope.since boundary.
	const rows = iterateMessageRows(deps.db, thresholds);
	return emitMessagesPass(deps, rows, thresholds.legacyLastTs);
}

/**
 * Parses an ISO 8601 instant to Slack ts format ("seconds.microseconds").
 * Exported for testing.
 *
 * Slack ts is stored as "seconds.microseconds" where seconds is Unix epoch
 * and microseconds are 6 decimal digits (from archive records). ISO instants
 * can have milliseconds (3 places), microseconds (6 places), or no fraction —
 * all are normalized to 6 digits: "2026-08-09T22:26:25.500Z" → epoch.500000,
 * or "2026-08-09T22:26:25Z" → epoch.000000.
 *
 * Throws Error if the instant is malformed (invalid date syntax, non-finite
 * epoch, or negative timestamp). Absent input (empty/null) is NOT an error;
 * return null to signal no bound, allowing the caller to distinguish between
 * "no since declared" (null → unbounded collection) and "since declared but
 * broken" (throws → configuration error).
 *
 * Comparison: Slack ts comparison is lexical on the formatted string. Numeric
 * comparison of (epochSeconds, fractionalPart as a string) is equivalent, since
 * both preserve chronological order for timestamps in the same second. We use
 * numeric logic to avoid assuming the archive format is fixed-width (though we
 * produce fixed-width output consistently).
 */
export function parseIsoInstantToSlackTs(instant: string): string {
	const epochMs = Date.parse(instant);
	if (Number.isNaN(epochMs)) {
		throw new Error(`Invalid ISO 8601 instant: ${instant}`);
	}
	const epochSeconds = Math.floor(epochMs / 1000);
	if (!Number.isFinite(epochSeconds)) {
		throw new Error(`Invalid epoch seconds (non-finite): ${epochSeconds}`);
	}
	if (epochSeconds < 0) {
		throw new Error(
			`Timestamp is before Unix epoch (negative): ${epochSeconds}`,
		);
	}
	// Extract fractional seconds (milliseconds or microseconds) from the ISO instant.
	// ISO format examples:
	//   "2026-08-09T22:26:25.500Z" (3 decimal places, milliseconds)
	//   "2026-08-09T22:26:25.123456Z" (6 decimal places, microseconds)
	//   "2026-08-09T22:26:25Z" (no decimal, no fraction)
	// Regex captures up to 6 fractional digits; pad with trailing zeros to 6.
	const fracMatch = instant.match(ISO_FRACTION_PATTERN);
	const fractionalPart = fracMatch?.[1]
		? fracMatch[1].padEnd(6, "0")
		: "000000";
	return `${epochSeconds}.${fractionalPart}`;
}

/**
 * Converts an ISO 8601 instant from collection_scope.since to Slack ts format.
 * Returns null if since is absent (undefined/null); throws a typed error if
 * since is present but malformed (configuration error).
 *
 * Absent is ONLY: null, undefined, or field not present. Present whitespace-only
 * or any other non-ISO string is a configuration error and throws.
 *
 * This enforces the distinction: absent → unbounded collection (null), present
 * invalid → fail closed (throw), preventing silent scope widening.
 *
 * Used by mergeScopedMessageArchivePasses to enforce the declared collection
 * scope boundary when reading from persistent archive.
 */
function parseSinceTs(
	requested: CollectContext["requested"],
	stream: string,
): string | null {
	const since = requested.get(stream)?.time_range?.since;
	if (since === null || since === undefined) {
		return null; // Absent bound: unbounded collection.
	}
	if (typeof since !== "string") {
		throw new Error(
			`Expected string for collection_scope.since, got ${typeof since}: ${String(since)}`,
		);
	}
	// Present since: throw on any validation error (not silent null).
	return parseIsoInstantToSlackTs(since);
}

export function messageProgressLabel(
	channelCursorCount: number,
	priorTs: string | null,
): string {
	if (channelCursorCount > 0) {
		return `Reading new messages from ${String(channelCursorCount)} ${channelCursorCount === 1 ? "channel" : "channels"}`;
	}
	if (priorTs) {
		return "Reading new messages since the last run";
	}
	return "Reading all messages from Slack";
}

export async function runFilesStream(deps: StreamDeps): Promise<void> {
	// Exclude quip/canvas files from the generic `files` stream — they are
	// first-class records in the `canvases` stream (v0.3). Other file modes
	// (hosted, snippet, external, tombstone) still flow here.
	const rows = safeAll<FileRow>(
		deps.db,
		`
    SELECT f.ID AS id, f.FILENAME AS filename, f.URL AS url, f.MODE AS mode, f.DATA AS data
    FROM FILE f
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM FILE GROUP BY ID) m
      ON m.ID = f.ID AND m.mx = f.CHUNK_ID
    WHERE f.MODE != 'quip'
  `,
	);
	if (rows === null) {
		markEnumerationFailed(deps, "files");
		return;
	}
	const { considered, covered } = await runFingerprintedFullSync(
		deps,
		"files",
		rows,
		buildFileRecord,
	);
	await declareListConsidered(deps, "files", considered, covered);
}

export async function runCanvasesStream(deps: StreamDeps): Promise<void> {
	// Canvases are stored as FILE rows with MODE='quip' (mimetype
	// application/vnd.slack-docs). A single canvas can appear multiple times
	// across CHUNK_IDs (channel share + thread shares); dedupe on file ID by
	// picking the latest chunk. We also look up the owning channel's
	// properties.canvas blob to surface is_empty / quip_thread_id, which sit
	// on the channel record rather than the file record.
	//
	// The archive does NOT include canvas BODY content — only metadata and
	// an authenticated files.slack.com URL. `content_markdown` is therefore
	// always null here; if/when slackdump or an API-layer fallback fetches
	// the body, this field is where it belongs.
	const canvasRows = safeAll<CanvasRow>(
		deps.db,
		`
    SELECT f.ID AS id, f.FILENAME AS filename, f.URL AS url, f.CHANNEL_ID AS channel_id,
           f.MESSAGE_ID AS message_id, f.DATA AS data
    FROM FILE f
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM FILE GROUP BY ID) m
      ON m.ID = f.ID AND m.mx = f.CHUNK_ID
    WHERE f.MODE = 'quip'
  `,
	);
	if (canvasRows === null) {
		markEnumerationFailed(deps, "canvases");
		return;
	}
	const chanRows = safeAll<ChannelRow>(
		deps.db,
		`
    SELECT c.ID AS id, c.DATA AS data
    FROM CHANNEL c
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM CHANNEL GROUP BY ID) m
      ON m.ID = c.ID AND m.mx = c.CHUNK_ID
  `,
	);
	if (chanRows === null) {
		markEnumerationFailed(deps, "canvases");
		return;
	}
	const channelCanvasIndex = buildChannelCanvasIndex(chanRows);
	for (const r of canvasRows) {
		await deps.emitRecord("canvases", buildCanvasRecord(r, channelCanvasIndex));
	}
	// `canvases` is the one Slack stream where `considered` is objectively
	// honest: it full-syncs every run (NOT fingerprint-suppressed, unlike
	// workspace/users/files/channels/channel_memberships), and every enumerated
	// `canvasRows` row is emitted unconditionally — so `collected` equals the
	// enumerated quip-file inventory, never a churn-reduced subset. Declaring
	// `canvasRows.length` (the deduped MODE='quip' count read at the query site)
	// as `considered` lets the report read a real `complete` when every canvas
	// emitted, and an honest `partial` if a canvas was weighed but dropped (e.g.
	// by record-shape validation). The denominator is measured here, never
	// aliased to the emitted count.
	await deps.emit(buildFullScanCoverageMessage("canvases", canvasRows.length));
}

/**
 * `stars`, `user_groups`, `reminders`, `dm_read_states` are not producible
 * from the slackdump archive (see `slack-api.ts` header). They collect via
 * direct Slack Web API calls using the same session credential the
 * connector already captured for slackdump.
 */
export async function runStarsStream(
	deps: StreamDeps,
	token: string,
	cookie: string,
): Promise<void> {
	const items = await fetchAllStars(token, cookie);
	for (const item of items) {
		await deps.emitRecord("stars", buildStarRecord(item));
	}
	await deps.emit(buildFullScanCoverageMessage("stars", items.length));
}

export async function runUserGroupsStream(
	deps: StreamDeps,
	token: string,
	cookie: string,
): Promise<void> {
	const groups = await fetchAllUserGroups(token, cookie);
	for (const g of groups) {
		await deps.emitRecord("user_groups", buildUserGroupRecord(g));
	}
	await deps.emit(buildFullScanCoverageMessage("user_groups", groups.length));
}

export async function runRemindersStream(
	deps: StreamDeps,
	token: string,
	cookie: string,
): Promise<void> {
	const reminders = await fetchAllReminders(token, cookie);
	for (const r of reminders) {
		await deps.emitRecord("reminders", buildReminderRecord(r));
	}
	await deps.emit(buildFullScanCoverageMessage("reminders", reminders.length));
}

/**
 * DM/MPIM channel IDs from this run's slackdump archive. Read directly
 * (not reused from `runChannelsStream`'s pass) so `dm_read_states` does not
 * depend on `channels` also being requested this run.
 */
function currentDmMpimChannelIds(db: DatabaseSync): string[] | null {
	const rows = safeAll<ChannelRow>(
		db,
		`
    SELECT c.ID AS id, c.DATA AS data
    FROM CHANNEL c
    JOIN (SELECT ID, MAX(CHUNK_ID) AS mx FROM CHANNEL GROUP BY ID) m
      ON m.ID = c.ID AND m.mx = c.CHUNK_ID
  `,
	);
	if (rows === null) {
		return null;
	}
	const ids: string[] = [];
	for (const r of rows) {
		const d = parseBlob(r.data);
		if (d.is_im || d.is_mpim) {
			ids.push(r.id);
		}
	}
	return ids.sort((a, b) => a.localeCompare(b));
}

/**
 * Scoped to `is_im`/`is_mpim` channel IDs — NOT the full channel inventory.
 * `conversations.info` is a per-channel call (Tier 3), and read-state is
 * specifically a DM/MPIM concept; sweeping every public/private channel
 * would multiply calls with no stream-relevant payoff. See design.md
 * Decision 3.
 */
export async function runDmReadStatesStream(
	deps: StreamDeps,
	token: string,
	cookie: string,
): Promise<void> {
	const dmChannelIds = currentDmMpimChannelIds(deps.db);
	if (dmChannelIds === null) {
		markEnumerationFailed(deps, "dm_read_states");
		return;
	}
	const states = await fetchDmReadStates(token, cookie, dmChannelIds);
	const leftOut = dmChannelIds.length - states.length;
	if (leftOut > 0) {
		deps.progress(
			`Slack gave no read state for ${String(leftOut)} of ${String(dmChannelIds.length)} conversations, because it no longer shows them to this account`,
			{ stream: "dm_read_states" },
		);
	}
	for (const state of states) {
		await deps.emitRecord(
			"dm_read_states",
			buildDmReadStateRecord(state, deps.emittedAt),
		);
	}
	await deps.emit(
		buildFullScanCoverageMessage("dm_read_states", states.length),
	);
}

export interface StateEmitDeps {
	archivePath: string;
	account: string | undefined;
	channelLastTs: Record<string, string>;
	committedMaxTs: string | null;
	deepCheckedAt: Record<string, string>;
	emit: CollectContext["emit"];
	failedStreams: ReadonlySet<string>;
	fingerprintCursors: Map<string, FingerprintCursor>;
	observedChannelIds: readonly string[];
	otherAccountData: boolean;
	owedReactions: ReadonlySet<string>;
	readChunkIds: Record<string, number>;
	readSince: ReadSince;
	readWith?: MessagesState["read_with"];
	requested: CollectContext["requested"];
	scopedArchiveResumedAt: Record<string, string>;
}

/**
 * Per-stream STATE checkpoints. Per Collection Profile spec, STATE is emitted
 * per stream with a cursor object opaque to the runtime but interpreted by
 * this connector on the next run.
 *
 * - messages: `last_ts` is the max Slack ts seen this run. `archive_dir`
 *   moves onto the messages cursor so `-resume` continues to work; it's
 *   workspace-global but messages is the canonical stream for slackdump
 *   state on the PDPP side.
 * - workspace / users / files / channel_memberships: persist the per-record
 *   fingerprint map alongside the freshness marker so the next run can skip
 *   emitting records whose semantic shape hasn't moved (see
 *   emitWithFingerprint). A legacy cursor (no `fingerprints` key) is
 *   tolerated on the read side; the first post-deploy run rebuilds the map.
 * - other mutable_state streams (channels, canvases):
 *   low cardinality, we full-sync each run; the cursor is just a freshness
 *   marker for visibility.
 */
export function emitStateCheckpoints(deps: StateEmitDeps): void {
	if (!deps.failedStreams.has("messages")) {
		deps.emit({
			type: "STATE",
			stream: "messages",
			cursor: {
				last_ts: deps.committedMaxTs,
				channel_last_ts: deps.channelLastTs,
				observed_channel_ids: [...deps.observedChannelIds].sort(),
				archive_dir: deps.archivePath,
				...(deps.account === undefined ? {} : { account: deps.account }),
				...(deps.otherAccountData ? { other_account_data: true } : {}),
				...(deps.owedReactions.size > 0
					? { owed_reactions: [...deps.owedReactions].sort() }
					: {}),
				deep_checked_at: deps.deepCheckedAt,
				read_chunk_ids: deps.readChunkIds,
				...(deps.readWith === undefined ? {} : { read_with: deps.readWith }),
				...deps.readSince,
				scoped_archive_resumed_at: deps.scopedArchiveResumedAt,
				fetched_at: nowIso(),
			},
		});
	}
	for (const stream of [
		"channels",
		"channel_stats",
		"channel_memberships",
		"users",
		"files",
		"canvases",
		"workspace",
		"stars",
		"user_groups",
		"reminders",
		"dm_read_states",
	]) {
		if (deps.requested.has(stream) && !deps.failedStreams.has(stream)) {
			const cursor: Record<string, unknown> = { synced_at: nowIso() };
			const fingerprintCursor = deps.fingerprintCursors.get(stream);
			if (fingerprintCursor && fingerprintCursor.size() > 0) {
				cursor.fingerprints = fingerprintCursor.toState();
			}
			deps.emit({
				type: "STATE",
				stream,
				cursor,
			});
		}
	}
}

/** Prune only fingerprints from streams that completed their full source
 * enumeration. A failed read leaves the prior map intact for the retry. */
export function pruneRequestedFingerprintCursors(
	requested: CollectContext["requested"],
	failedStreams: ReadonlySet<string>,
	fingerprintCursors: Map<string, FingerprintCursor>,
): void {
	for (const stream of FINGERPRINTED_STREAMS) {
		if (requested.has(stream) && !failedStreams.has(stream)) {
			fingerprintCursors.get(stream)?.dropUnseenIds();
		}
	}
}

interface EnsureArchiveDeps {
	archivePath: string;
	childEnv: NodeJS.ProcessEnv;
	cookie: string;
	deep: boolean;
	opts: SlackOpts;
	positionalChannels: string[];
	progress: CollectContext["progress"];
	resumeTarget: string | null;
	sqlitePath: string;
	timeFrom: string | null;
	timeTo: string | null;
	token: string;
	useResume: boolean;
}

/**
 * Drive slackdump (or skip it on PDPP_SLACK_SKIP_SLACKDUMP=1) and assert the
 * sqlite archive is present afterwards. Any slackdump failure is wrapped in
 * "slackdump failed: …" for the caller.
 *
 * Escape hatch: when the on-disk archive is valid but slackdump keeps failing
 * (e.g. Slack 500 errors on a specific channel, exit 6 loops), set
 * PDPP_SLACK_SKIP_SLACKDUMP=1 to ingest whatever's already on disk without
 * touching the network. This salvages a partial archive into PDPP records
 * instead of leaving the data stranded.
 *
 * Resolves the conversations asked for; `null` when Slack was not asked for a
 * list.
 */
async function ensureArchiveOnDisk(
	deps: EnsureArchiveDeps,
): Promise<readonly string[] | null> {
	const { archivePath, sqlitePath, progress, token, cookie } = deps;
	let listed: readonly string[] | null = null;
	const skipSlackdump = process.env.PDPP_SLACK_SKIP_SLACKDUMP === "1";
	const childEnv = {
		...deps.childEnv,
		CACHE_DIR: `${archivePath}-session`,
	};
	try {
		if (skipSlackdump) {
			slackDiagnostic("slackdump_refresh_skipped", {
				env: "PDPP_SLACK_SKIP_SLACKDUMP=1",
				archive_path: archivePath,
			});
			progress("Using previously downloaded Slack data");
			if (!existsSync(sqlitePath)) {
				throw new Error(
					`PDPP_SLACK_SKIP_SLACKDUMP=1 but no archive found at ${sqlitePath}`,
				);
			}
		} else {
			slackDiagnostic("slackdump_sign_in", {
				slackdump_bin: process.env.SLACKDUMP_BIN || "<unset>",
			});
			progress("Signing in to Slack");
			await signInSlackdump({ token, cookie, env: childEnv });
			// WHY we ship an API-limits config: slackdump's defaults set tier_3 /
			// tier_4 retries to 3, which exhausts quickly on bot-heavy channels
			// (thousands of threads × even a low rate of 500 Internal Server Errors
			// from Slack = process aborts with exit 6). Bumping those retries to 20
			// aligns them with tier_2 (rate-limit retries), letting the same
			// exponential-backoff policy ride out server-side hiccups. See
			// config/slackdump-api-config.toml.
			const apiConfigPath = new URL(
				"../../config/slackdump-api-config.toml",
				import.meta.url,
			).pathname;
			listed = await runArchiveOrResume({
				apiConfigPath,
				archivePath,
				childEnv,
				deep: deps.deep,
				opts: deps.opts,
				positionalChannels: deps.positionalChannels,
				progress,
				resumeTarget: deps.resumeTarget,
				sqlitePath: deps.sqlitePath,
				timeFrom: deps.timeFrom,
				timeTo: deps.timeTo,
				useResume: deps.useResume,
			});
		}
	} catch (e) {
		if (isSlackSignInFailure(e)) {
			throw slackSignInFailure(e);
		}
		const m = e instanceof Error ? e.message : String(e);
		throw new Error(`slackdump failed: ${m}`, { cause: e });
	} finally {
		await rm(childEnv.CACHE_DIR, { force: true, recursive: true });
	}
	if (!existsSync(sqlitePath)) {
		throw new Error(`slackdump output not found at ${sqlitePath}`);
	}
	return listed;
}

/**
 * `stars`, `user_groups`, `reminders`, `dm_read_states` are declared
 * `required: false` in the manifest (they are supplementary streams a
 * direct Slack Web API call collects on top of the slackdump archive, not
 * part of the connector's core value). A thrown error from one of these
 * four must not propagate to `collect()`'s caller — `connector-runtime.ts`
 * has exactly one top-level catch (`run().catch(...)`), and anything that
 * reaches it fails the ENTIRE run, including the required streams that
 * already succeeded and committed earlier in this same pass. Catching here
 * and reporting a SKIP_RESULT keeps that failure stream-scoped: the run
 * still completes and the gap is visible in the Collection Report instead
 * of taking down messages/channels/files/etc. with it.
 *
 * Requiredness is a manifest-only concept — `StreamScope`/START never
 * threads a `required` bit into the connector subprocess (only
 * `reference-implementation/`'s post-run health rollup reads the
 * manifest's `required` field) — so this wrapper is intentionally
 * connector-local rather than a `connector-runtime.ts` primitive.
 */
export async function runOptionalStream(
	emit: CollectContext["emit"],
	stream: string,
	run: () => Promise<void>,
): Promise<void> {
	try {
		await run();
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		// `action: "retry_by_runtime"` is a claim that retrying can help: true for
		// a transient failure, false for a durable auth rejection (retrying the
		// same call with the same rejected session repeats the same outcome
		// forever). `mapSkipCoverageCondition` (reference-implementation/server/
		// connector-coverage-policy.ts) checks `action` before any reason text,
		// so an unconditional "retry_by_runtime" here would misclassify a
		// persistent slack_auth_failed as a self-healing retryable_gap.
		//
		// Classified by `instanceof SlackApiAuthError`, not by matching `message`
		// text — a typed marker can't silently drift out of sync with the throw
		// site the way a regex copy-pasted across files can.
		const isAuthFailure = e instanceof SlackApiAuthError;
		await emit({
			type: "SKIP_RESULT",
			stream,
			reason: OPTIONAL_STREAM_FAILED_REASON,
			message: `Slack: ${stream} failed and was skipped (optional stream): ${message}`,
			recovery_hint: isAuthFailure
				? { action: "refresh_credentials", retryable: false }
				: {
						action: "retry_by_runtime",
						retryable: SLACK_API_RETRYABLE_FAILURE_RE.test(message),
					},
			...(isAuthFailure && e.slackApiErrorCode
				? { diagnostics: { slack_api_error_code: e.slackApiErrorCode } }
				: {}),
		});
	}
}

const MESSAGE_DETAIL_STREAMS = ["reactions", "message_attachments"] as const;

/** The channels this run reads a detail stream for; null for all of them. */
function detailChannels(
	requested: CollectContext["requested"],
	stream: string,
): string[] | null {
	const messages = [
		...(resourceSet(requested.get("messages")) ?? []),
		...readSlackOptions().CHANNEL_ALLOWLIST,
	];
	const own = resourceSet(requested.get(stream));
	if (own === null) return messages.length > 0 ? messages.sort() : null;
	return [...own]
		.filter((id) => messages.length === 0 || messages.includes(id))
		.sort();
}

/**
 * The requested detail streams that were not read for the messages up to the
 * saved position: a person chose them later, or for more channels.
 */
function detailStreamsOwed(
	requested: CollectContext["requested"],
	position: MessagesState | undefined,
): string[] {
	return MESSAGE_DETAIL_STREAMS.filter((stream) => {
		if (!requested.has(stream)) return false;
		const read = position?.read_with?.[stream];
		if (read === undefined) return true;
		const wanted = detailChannels(requested, stream);
		return (
			read !== null &&
			(wanted === null || wanted.some((id) => !read.includes(id)))
		);
	});
}

/**
 * The `read_with` to save after a run. With `messages` the position moves, so a
 * detail stream that this run did not read is no longer covered. Without
 * `messages` the position stays, and what was covered stays covered.
 */
export function readWithAfter(
	requested: CollectContext["requested"],
	position: MessagesState | undefined,
	everyArchiveRead: boolean,
): Record<string, string[] | null> {
	const saved = position?.read_with ?? {};
	const owed = detailStreamsOwed(requested, position);
	const next = requested.has("messages") ? {} : { ...saved };
	for (const stream of MESSAGE_DETAIL_STREAMS) {
		if (!requested.has(stream)) continue;
		const wanted = detailChannels(requested, stream);
		if (!owed.includes(stream)) {
			// Channels outside this run kept their position, and their details,
			// unless the messages went on in more channels than the details.
			const narrower = resourceSet(requested.get(stream)) !== null;
			next[stream] =
				requested.has("messages") && narrower
					? wanted
					: (saved[stream] ?? null);
		} else if (everyArchiveRead) {
			next[stream] = wanted;
		}
	}
	return next;
}

/**
 * One pass for messages, reactions and message_attachments. A detail stream
 * that is owed is read from the start of the archive, once and on its own, so
 * the messages are not sent again. The archive holds the details of every
 * message; Slack is asked only for reaction lists it shortened.
 */
async function runMessageFamily(
	deps: StreamDeps,
	thresholds: MessageCursorThresholds,
	position: MessagesState | undefined,
): Promise<MessagesPassResult> {
	const readsFromTheStart =
		Object.keys(thresholds.channelLastTs).length === 0 &&
		!thresholds.legacyLastTs;
	const owed = readsFromTheStart
		? []
		: detailStreamsOwed(deps.requested, position);
	if (owed.length === 0) return runMessagesUnifiedPass(deps, thresholds);
	deps.progress(
		"Reading the reactions and attachments of all saved messages once",
		{ stream: owed[0] as string },
	);
	const only = (keep: (stream: string) => boolean) =>
		new Map([...deps.requested].filter(([stream]) => keep(stream)));
	const details = await runMessagesUnifiedPass(
		{ ...deps, requested: only((stream) => owed.includes(stream)) },
		{
			channelLastTs: {},
			legacyLastTs: null,
			...(thresholds.onlyChannelIds === undefined
				? {}
				: { onlyChannelIds: thresholds.onlyChannelIds }),
			sinceTs: thresholds.sinceTs,
		},
	);
	const rest = only((stream) => !owed.includes(stream));
	if (messageFamilyRequestedOnly(rest).size === 0) return details;
	const result = await runMessagesUnifiedPass(
		{ ...deps, requested: rest },
		thresholds,
	);
	return {
		...result,
		...(owed.includes("reactions")
			? { reactionCoverage: details.reactionCoverage }
			: {}),
		...(owed.includes("message_attachments")
			? { messageAttachmentCoverage: details.messageAttachmentCoverage }
			: {}),
	};
}

/**
 * Run every requested record stream against the open sqlite DB in emit
 * order. Returns the max message TS for the post-loop STATE checkpoint.
 */
export async function runRequestedStreams(
	deps: StreamDeps,
	state: CollectContext["state"],
	credentials: SlackCredentials,
	emit: CollectContext["emit"],
	options: {
		afterChunkId?: number;
		allowLegacyMessageCursorFallback?: boolean;
		ignoreMessageChannelCursors?: boolean;
		onlyChannelIds?: readonly string[];
		sinceTs?: string | null;
	} = {},
): Promise<MessagesPassResult> {
	if (deps.requested.has("workspace")) {
		deps.progress("Slack: emitting workspace record", { stream: "workspace" });
		await runWorkspaceStream(deps);
		await emitEnumerationFailureGap(deps, emit, "workspace");
	}
	if (deps.requested.has("channels") || deps.requested.has("channel_stats")) {
		deps.progress("Slack: emitting channels", { stream: "channels" });
		await runChannelsStream(deps);
	}
	if (deps.requested.has("channel_memberships")) {
		deps.progress("Slack: emitting channel memberships", {
			stream: "channel_memberships",
		});
		await runChannelMembershipsStream(deps);
		await emitEnumerationFailureGap(deps, emit, "channel_memberships");
	}
	if (deps.requested.has("users")) {
		deps.progress("Slack: emitting users", { stream: "users" });
		await runUsersStream(deps);
		await emitEnumerationFailureGap(deps, emit, "users");
	}
	// Messages, reactions, message_attachments share one pass for efficiency.
	let result: MessagesPassResult = {
		allRowsSettled: false,
		channelMaxTs: {},
		covered: 0,
		iteratedChannelMaxTs: {},
		maxMessageTs: null,
		considered: 0,
		messageAttachmentCoverage: { considered: 0, covered: 0 },
		reactionCoverage: { considered: 0, covered: 0 },
	};
	if (
		deps.requested.has("messages") ||
		deps.requested.has("reactions") ||
		deps.requested.has("message_attachments")
	) {
		const messagesState = state.messages as MessagesState | undefined;
		const priorTs =
			options.allowLegacyMessageCursorFallback === false
				? null
				: (messagesState?.last_ts ?? null);
		const channelLastTs = options.ignoreMessageChannelCursors
			? {}
			: normalizeStringRecord(messagesState?.channel_last_ts);
		slackDiagnostic("message_pass_start", {
			channel_cursor_count: Object.keys(channelLastTs).length,
			prior_ts: priorTs,
		});
		deps.progress(
			messageProgressLabel(Object.keys(channelLastTs).length, priorTs),
			{ stream: "messages" },
		);
		const thresholds: MessageCursorThresholds = {
			...(options.afterChunkId === undefined
				? {}
				: { afterChunkId: options.afterChunkId }),
			channelLastTs,
			legacyLastTs: priorTs,
			...(options.onlyChannelIds === undefined
				? {}
				: { onlyChannelIds: options.onlyChannelIds }),
			owedMessageKeys: deps.requested.has("reactions")
				? [...(deps.owedReactions ?? [])]
				: [],
			sinceTs: options.sinceTs ?? null,
		};
		result = await runMessageFamily(deps, thresholds, messagesState);
		// The messages/reactions/message_attachments DETAIL_COVERAGE is NOT
		// emitted here: a scoped-archive fold calls this function once per
		// archive (mergeScopedMessageArchivePasses), and the runtime rejects a
		// repeated (state_stream, stream) DETAIL_COVERAGE pair. The caller emits
		// coverage once, after every archive this run touches has been folded
		// into a single merged `considered` total.
	}
	if (deps.requested.has("files")) {
		deps.progress("Slack: emitting files", { stream: "files" });
		await runFilesStream(deps);
		await emitEnumerationFailureGap(deps, emit, "files");
	}
	if (deps.requested.has("canvases")) {
		deps.progress("Slack: emitting canvases", { stream: "canvases" });
		await runCanvasesStream(deps);
		await emitEnumerationFailureGap(deps, emit, "canvases");
	}
	if (deps.requested.has("stars")) {
		deps.progress("Slack: emitting stars", { stream: "stars" });
		await runOptionalStream(emit, "stars", () =>
			runStarsStream(deps, credentials.token, credentials.cookie),
		);
	}
	if (deps.requested.has("user_groups")) {
		deps.progress("Slack: emitting user groups", { stream: "user_groups" });
		await runOptionalStream(emit, "user_groups", () =>
			runUserGroupsStream(deps, credentials.token, credentials.cookie),
		);
	}
	if (deps.requested.has("reminders")) {
		deps.progress("Slack: emitting reminders", { stream: "reminders" });
		await runOptionalStream(emit, "reminders", () =>
			runRemindersStream(deps, credentials.token, credentials.cookie),
		);
	}
	if (deps.requested.has("dm_read_states")) {
		deps.progress("Slack: emitting DM read states", {
			stream: "dm_read_states",
		});
		await runOptionalStream(emit, "dm_read_states", () =>
			runDmReadStatesStream(deps, credentials.token, credentials.cookie),
		);
		await emitEnumerationFailureGap(deps, emit, "dm_read_states");
	}
	return result;
}

// ─── Phase timing observability ────────────────────────────────────────

// Time an awaited phase and report its duration as a diagnostic line. This splits
// the run into measurable phases (slackdump subprocess, archive open, read+
// emit) so the "run time scales with new data, not archive size" claim is a
// number in run evidence, not an assumption — the diagnosis the archive-cost
// investigation needed. `now()` uses Date.now via an injected clock so tests
// stay deterministic.
async function timedPhase<T>(phase: string, run: () => Promise<T>): Promise<T> {
	const started = Date.now();
	try {
		return await run();
	} finally {
		slackDiagnostic("phase_timing", {
			phase,
			elapsed_ms: Date.now() - started,
		});
	}
}

// End-of-run archive size snapshot: the sqlite (+ sidecars) byte size and the
// `__uploads/` residue presence/size. Makes the steady-state disk bound
// observable and shows whether reclaim would free anything.
function reportArchiveSizeSnapshot(
	sqlitePath: string,
	archivePath: string,
): void {
	const sqliteBytes =
		existingFileSize(sqlitePath) +
		existingFileSize(`${sqlitePath}-wal`) +
		existingFileSize(`${sqlitePath}-shm`);
	const uploadsDir = resolveUploadsDir(archivePath);
	const uploadsBytes = existsSync(uploadsDir)
		? directorySizeBytes(uploadsDir)
		: 0;
	// uploads are attachment bytes the connector does not ingest.
	slackDiagnostic("archive_size", {
		sqlite_bytes: sqliteBytes,
		uploads_bytes: uploadsBytes,
	});
}

// ─── Entry ─────────────────────────────────────────────────────────────

// Guarded so `import "./index.ts"` in tests doesn't spin up the runtime
// and block the Node event loop on stdin. Only fires when this module
// IS the process entry point (i.e. `tsx connectors/slack/index.ts`).
if (isMainModule(import.meta.url)) {
	// Set by collect() when SLACK_RECLAIM_UPLOADS=1, consumed by onDurableCommit
	// AFTER the runtime acknowledges durable ingest. Carrying it via a closure
	// keeps the reclaim commit-gated (post-ack) without threading run state
	// through the runtime protocol. Lists every archive this run actually read
	// (the base/scoped archive plus any reconciled scoped archives) so reclaim
	// is not silently confined to one path while other archives' __uploads/
	// residue survives untouched.
	let reclaimPlan: readonly string[] | null = null;

	runConnector({
		name: "slack",
		retryablePattern: SLACK_RETRYABLE_FAILURE_RE,
		validateRecord,
		isTombstone: isSlackMessageTombstone,
		auth: {
			kind: "env",
			required: ["SLACK_WORKSPACE", "SLACK_TOKEN", "SLACK_COOKIE"],
		},
		// Runs only on a successful run, after durable ingest ack, before exit.
		// MUST NOT call `progress`/`emit` — the runtime has already consumed this
		// run's DONE and torn down its message loop; any further stdout JSONL
		// (including PROGRESS) fails the ALREADY-SUCCEEDED run as
		// connector_protocol_violation ("Connector emitted PROGRESS after DONE").
		// Report via the stderr-only `log` the runtime hands in instead.
		async onDurableCommit(log): Promise<void> {
			if (!reclaimPlan || reclaimPlan.length === 0) {
				return;
			}
			for (const archivePath of reclaimPlan) {
				const reclaimedBytes = await reclaimUploads(archivePath);
				log(
					`Slack reclaim: removed __uploads/ at ${archivePath} after durable commit, reclaimed ${reclaimedBytes}B ` +
						"(one-way: no copy is kept; slackdump will not re-download these files)",
				);
			}
		},
		async collect(ctx: CollectContext): Promise<void> {
			const { requested, credentials, emit, progress } = ctx;

			const { workspace, token, cookie } = extractSlackCredentials(credentials);
			const opts = readSlackOptions();

			// Resource filters (pre-fetch: pass as positional args; post-fetch: enforce too)
			const resFilters = new Map<string, ReadonlySet<string> | null>();
			for (const [n, r] of requested) {
				resFilters.set(n, resourceSet(r));
			}

			const childEnv = buildChildEnv(token, cookie);
			const msgResFilter = resFilters.get("messages");
			const positionalChannels: string[] = [
				...(msgResFilter ? [...msgResFilter] : []),
				...opts.CHANNEL_ALLOWLIST,
			];
			const messageFamilyRequested =
				requested.has("messages") ||
				requested.has("reactions") ||
				requested.has("message_attachments");
			const isUnscopedMessageBoundary = positionalChannels.length === 0;
			const messagesScope = requested.get("messages");
			const savedMessagesState = ctx.state.messages as
				| MessagesState
				| undefined;
			const account =
				process.env.PDPP_SLACK_SKIP_SLACKDUMP === "1"
					? savedMessagesState?.account
					: await resolveAccountKey(token, cookie);
			// A position reached with another account's messages says nothing
			// about this account's: start over.
			const { savedMessages, startOver } = otherSignInBefore(
				savedMessagesState,
				account,
			);
			const state = startOver ? {} : ctx.state;
			const otherAccountData =
				savedMessages || savedMessagesState?.other_account_data === true;
			if (otherAccountData) {
				progress(OTHER_ACCOUNT_DATA_NOTICE, { stream: "messages" });
			}
			const baseArchivePaths = resolveAccountArchivePaths(workspace, account);
			const { dumpDir } = baseArchivePaths;
			// State the archive root before any work: on the local-development
			// fallback this is the run log's only warning that the archive is not
			// on a deployment-managed volume.
			slackDiagnostic("artifact_root", {
				disclosure: baseArchivePaths.rootDisclosure,
			});
			const { archivePath, sqlitePath } = resolveScopedArchivePaths(
				baseArchivePaths,
				positionalChannels,
			);
			await mkdir(dumpDir, { recursive: true });

			// An archive whose `archive` enumeration never finished still owes one.
			// Resuming it can only ever re-walk the channels enumeration already
			// reached, so the ones it never reached would stay missing forever.
			const enumerationIncomplete = reportOwedEnumeration(
				sqlitePath,
				archivePath,
				progress,
			);
			const resumeTarget = pickResumeTarget(archivePath, {
				forceFullArchive: enumerationIncomplete,
			});
			const useResume = Boolean(resumeTarget);
			const messagesState = state.messages as MessagesState | undefined;
			const deepCheckedAt = normalizeStringRecord(
				messagesState?.deep_checked_at,
			);
			// The archive holds every message whatever the start date, so reading
			// again asks Slack for nothing more. Without `messages` in this run its
			// position stays as it is.
			const messagesPlan = messagesScope
				? planRead(messagesState, messagesScope.time_range?.since)
				: undefined;
			if (messagesPlan?.readAgain) {
				progress(messagesPlan.readAgain, { stream: "messages" });
			}
			const readPosition = messagesPlan ? messagesPlan.prior : messagesState;
			const readState = { ...state, messages: readPosition };
			const readChunkIds = normalizeNumberRecord(readPosition?.read_chunk_ids);
			// Map time_range from messages stream scope into -time-from / -time-to.
			const { timeFrom, timeTo } = extractMessageTimeRange(
				messagesScope?.time_range as
					| { from?: string | null; to?: string | null }
					| undefined,
			);

			const deep = archiveDueForResume(
				deepCheckedAt[archivePath],
				DEEP_CHECK_INTERVAL_DAYS,
				ctx.emittedAt,
			);
			const listed = await timedPhase("slackdump-subprocess", () =>
				ensureArchiveOnDisk({
					archivePath,
					childEnv,
					cookie,
					deep,
					opts,
					positionalChannels,
					progress,
					resumeTarget,
					sqlitePath,
					timeFrom,
					timeTo,
					token,
					useResume,
				}),
			);
			// Reaches durable STATE only if the entire run commits, so a failed
			// check stays owed.
			if (deep && process.env.PDPP_SLACK_SKIP_SLACKDUMP !== "1") {
				deepCheckedAt[archivePath] = ctx.emittedAt;
			}

			const db = await timedPhase("archive-open", () =>
				Promise.resolve(new DatabaseSync(sqlitePath, { readOnly: true })),
			);
			// One per-record fingerprint cursor per fingerprinted stream. The
			// primitive seeds itself from the prior cursor so a record we skip
			// this run carries its fingerprint forward into the next STATE
			// write — without that, a single skipped record would drop from
			// STATE on the next write and re-emit on the run after.
			const fingerprintCursors = new Map<string, FingerprintCursor>();
			for (const stream of FINGERPRINTED_STREAMS) {
				fingerprintCursors.set(
					stream,
					openFingerprintCursor(state[stream], {
						collectionMode: ctx.collectionMode,
						excludeFromFingerprint: FINGERPRINT_EXCLUDE[stream],
					}),
				);
			}
			const deps: StreamDeps = {
				db,
				// Narrow the ctx.emit union to the single message kind StreamDeps.emit
				// accepts (DETAIL_COVERAGE). runConnector's emit accepts the full
				// EmittedMessage union, so this is a contravariant widening at the call
				// boundary, not a coercion of message shape.
				emit: (msg) => emit(msg),
				emitRecord: (stream, data) =>
					stream === "messages" && msgResFilter
						? emitMessageRecordScopedByChannel({
								channelIds: msgResFilter,
								emitRecord: ctx.emitRecord,
								record: data,
							})
						: ctx.emitRecord(stream, data),
				emittedAt: ctx.emittedAt,
				failedStreams: new Set(),
				fetchReactions: (channelId, ts) =>
					fetchMessageReactions(token, cookie, channelId, ts),
				fingerprintCursors,
				owedReactions: new Set(messagesState?.owed_reactions),
				progress,
				requested,
			};
			const priorChannelLastTs = normalizeStringRecord(
				readPosition?.channel_last_ts,
			);
			const priorObservedChannelIds =
				readPriorObservedChannelIds(messagesState);
			const priorScopedArchiveResumedAt = normalizeStringRecord(
				messagesState?.scoped_archive_resumed_at,
			);
			const baseChannelIds = currentArchiveChannelIds(db);
			// Each missing-channel partition drives its own slackdump `resume`
			// subprocess (real Slack API backlog catch-up per channel, gated by
			// Slack's own rate limits) — cost that was previously invisible: it
			// runs between the `slackdump-subprocess` and `read-and-emit` phases
			// but was not itself timed, so it silently inflated total run wall-
			// clock outside every reported phase. Each scoped archive is further
			// throttled to at most one actual resume per SLACK_LOOKBACK_DAYS (see
			// archiveDueForResume) so a permanently-missing-but-actively-
			// growing channel's archive doesn't get a full resync every run.
			const reconciledSourceCache = await timedPhase(
				"scoped-archive-reconcile",
				() =>
					reconcileMessageSourceCache({
						archiveRuntime: {
							childEnv,
							cookie,
							opts,
							progress,
							timeFrom,
							timeTo,
							token,
						},
						baseArchivePaths,
						baseChannelIds,
						detailGaps: ctx.detailGaps,
						emit,
						isUnscopedMessageBoundary,
						messageFamilyRequested,
						nowIso: ctx.emittedAt,
						priorObservedChannelIds,
						priorScopedArchiveResumedAt,
						readChunkIds,
					}),
			);

			// Compares the archives with Slack's list and with slackdump's own
			// end-of-pagination marker, so it also finds a channel no sync has ever
			// observed.
			const unreadableArchives = new Set<string>();
			let uncollected = messageFamilyRequested
				? reportUncollectedChannels({
						db,
						listed,
						memberOnly: opts.MEMBER_ONLY,
						missingChannelIds: reconciledSourceCache.missingChannelIds,
						progress,
						scopedArchives: reconciledSourceCache.scopedArchives,
						unreadableArchives,
					})
				: [];

			// Register the opt-in __uploads reclaim once every archive this run
			// actually read is known: the base/scoped archive, every scoped archive
			// reconcileMessageSourceCache refreshed or repaired AND folded into the
			// message pass, plus any repair attempt that successfully created/read
			// an archive but recovered no matching channel (reclaimedRepairArchivePaths
			// — deduped against scopedArchives since a successful, channel-matching
			// repair appears in both). Without the last set, a successful-but-empty
			// repair's __uploads/ residue would be silently excluded forever even
			// though this run genuinely created/read that archive. The actual
			// deletion happens in onDurableCommit (post durable-ingest ack), never
			// here — so nothing is deleted ahead of a commit receipt.
			reclaimPlan = opts.RECLAIM_UPLOADS
				? [
						...new Set([
							archivePath,
							...reconciledSourceCache.scopedArchives.map(
								(archive) => archive.paths.archivePath,
							),
							...reconciledSourceCache.reclaimedRepairArchivePaths,
						]),
					]
				: null;

			// Everything from here through mergeScopedMessageArchivePasses below
			// reads the already-downloaded local sqlite archive(s) and posts to this
			// run's own ingest endpoint — no further slackdump subprocess. The only
			// Slack requests left are for shortened reaction lists and the small
			// optional streams. `maxRunWallClockMs`
			// (run-executor.ts) is sized for the external walk that already
			// finished above; this marker tells the scheduler watchdog to stop
			// applying it for the remainder of the attempt, so a large local
			// archive being read into the store is not truncated as if it were
			// still rate-limited by Slack. See run_1787407222861: slackdump had
			// archived 1,066,135 messages to disk and only this local read-and-emit
			// pass was in flight when the external-walk ceiling killed the run.
			progress(
				"Finished downloading messages from Slack; processing them now",
				{
					phase_boundary: "local_only_phase_started",
				},
			);
			const newestChunkId = messageFamilyRequested ? newestMessageChunk(db) : 0;
			let messageResult = await timedPhase("read-and-emit", () =>
				runRequestedStreams(
					deps,
					readState,
					{ workspace, token, cookie },
					emit,
					{
						afterChunkId: priorReadChunkId(
							readChunkIds,
							archivePath,
							newestChunkId,
						),
						allowLegacyMessageCursorFallback: isUnscopedMessageBoundary,
						// The channel positions were reached in another archive. They say
						// nothing about this one until it has been read once itself.
						ignoreMessageChannelCursors:
							Boolean(msgResFilter?.size) &&
							readChunkIds[archivePath] === undefined,
						sinceTs: parseSinceTs(requested, "messages"),
					},
				),
			);
			if (messageResult.allRowsSettled) {
				readChunkIds[archivePath] = newestChunkId;
			}
			if (
				messageFamilyRequested &&
				isUnscopedMessageBoundary &&
				reconciledSourceCache.scopedArchives.length > 0
			) {
				messageResult = await mergeScopedMessageArchivePasses({
					credentials: { workspace, token, cookie },
					emit,
					messageResult,
					readChunkIds,
					requested,
					scopedArchives: reconciledSourceCache.scopedArchives,
					state: readState,
					streamDeps: deps,
					unreadableArchives,
				});
			}

			const collected = messageFamilyRequested
				? collectedChannelIds(db, reconciledSourceCache.scopedArchives, unreadableArchives)
				: new Set<string>();
			const unreadableChannels = unionStrings(...reconciledSourceCache.scopedArchives
				.filter((archive) => unreadableArchives.has(archive.paths.archivePath))
				.map((archive) => archive.channelIds));
			if (unreadableChannels.length > 0) {
				progress(`Could not read archived messages for ${channelCount(unreadableChannels)}. Messages already saved stay; a later sync tries again.`, { stream: "messages" });
				uncollected = unionStrings(uncollected, unreadableChannels);
				for (const id of unreadableChannels) collected.delete(id);
			}
			if (reclaimPlan) reclaimPlan = reclaimPlan.filter((path) => !unreadableArchives.has(path));
			await declareMergedMessageCoverage(
				deps,
				messageResult,
				uncollected.length + (listed?.length === 0 ? 1 : 0),
				unreadableChannels.length > 0,
			);
			// After the messages: an unread archive must not resolve its gap.
			if (messageFamilyRequested) {
				await settleChannelGaps({
					collected,
					detailGaps: ctx.detailGaps,
					emit,
					requested,
					uncollected,
				});
			}

			// Drop fingerprint entries for IDs that disappeared from the source
			// since the prior run on streams we actually requested. Streams the
			// caller did not exercise keep their full carry-forward — an
			// unrequested stream's cursor must not be silently wiped.
			pruneRequestedFingerprintCursors(
				requested,
				deps.failedStreams,
				fingerprintCursors,
			);

			const priorMaxTs = readPosition?.last_ts || null;
			const committedMaxTs = selectCommittedMaxTs(
				priorMaxTs,
				messageResult.maxMessageTs,
			);
			const committedChannelLastTs = selectCommittedChannelLastTs(
				priorChannelLastTs,
				messageResult.channelMaxTs,
			);
			const observedChannelIds =
				messageFamilyRequested && isUnscopedMessageBoundary
					? [
							...new Set([
								...reconciledSourceCache.currentChannelIds,
								...reconciledSourceCache.missingChannelIds,
							]),
						].sort()
					: priorObservedChannelIds;
			const stateArchivePath = isUnscopedMessageBoundary
				? archivePath
				: (messagesState?.archive_dir ?? archivePath);
			emitStateCheckpoints({
				account,
				archivePath: stateArchivePath,
				channelLastTs: committedChannelLastTs,
				committedMaxTs,
				deepCheckedAt,
				emit,
				failedStreams: deps.failedStreams,
				fingerprintCursors,
				observedChannelIds,
				otherAccountData,
				owedReactions: deps.owedReactions ?? new Set(),
				readChunkIds,
				readSince:
					messagesPlan?.finished ??
					(messagesState?.read_since === undefined
						? {}
						: { read_since: messagesState.read_since }),
				readWith: readWithAfter(
					requested,
					readPosition,
					unreadableArchives.size === 0,
				),
				requested,
				scopedArchiveResumedAt: reconciledSourceCache.scopedArchiveResumedAt,
			});

			// End-of-run size snapshot: makes the steady-state disk bound and any
			// reclaimable residue visible in run evidence.
			db.close();
			reportArchiveSizeSnapshot(sqlitePath, archivePath);
		},
	});
}
