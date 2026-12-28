// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Shared types for the Claude Code connector. Kept out of index.ts so the
// pure parsers in parsers.ts can import them without pulling in the
// runtime entry point.

import type { LocalJsonlPhysicalCursorV1 } from "../../packages/polyfill-connectors/src/local-jsonl-cursor.ts";

export interface JsonlObject {
	agentId?: string | null;
	aiTitle?: string | null;
	attachment?: {
		/** `queued_command` lines: how the prompt entered the queue. */
		commandMode?: string | null;
		hookName?: string | null;
		imagePasteIds?: unknown;
		isMeta?: boolean | null;
		origin?: { kind?: string | null } | null;
		/** `queued_command` lines: text, or a list of content blocks. */
		prompt?: unknown;
		type?: string | null;
		toolUseID?: string | null;
		content?: unknown;
		toolUseResult?: unknown;
	};
	customTitle?: string | null;
	cwd?: string;
	entrypoint?: string;
	gitBranch?: string;
	imagePasteIds?: unknown;
	isCompactSummary?: boolean | null;
	isMeta?: boolean | null;
	isSidechain?: boolean | null;
	message?: unknown;
	parentUuid?: string | null;
	sessionId?: string;
	timestamp?: string;
	type?: string;
	userType?: string;
	uuid?: string;
	version?: string;
}

export interface ContentPart {
	content?: unknown;
	id?: string;
	input?: unknown;
	name?: string;
	text?: string;
	tool_use_id?: string;
	type?: string;
}

export interface SessionAccumulator {
	cwd: string | null;
	entrypoint: string | null;
	git_branch: string | null;
	id: string;
	/** 'session' for a top-level <sessionId>.jsonl file, 'subagent' for a file
	 *  under <parentSessionId>/subagents/**. Mirrors legacy listTranscripts'
	 *  kind derivation (connectors/anthropic/claude-code-local.js). */
	kind: "session" | "subagent";
	last_event_at: string | null;
	message_count: number;
	/** Enclosing session id for a subagent record; null for a top-level session.
	 *  Mirrors legacy listTranscripts' parentSessionId. */
	parent_session_id: string | null;
	project_path: string;
	started_at: string | null;
	title: string | null;
	user_type: string | null;
	version: string | null;
}

/** Parser continuation at a physical JSONL cursor boundary. */
export interface JsonlObservations {
	cwd: string | null;
	entrypoint: string | null;
	firstTimestamp: string | null;
	gitBranch: string | null;
	lastTimestamp: string | null;
	messageCount: number;
	sessionId: string | null;
	/** File-basename-derived subagent session id (e.g. "agent-abc") when this
	 *  file is a <parentSessionId>/subagents/**\/*.jsonl transcript; null for a
	 *  top-level <sessionId>.jsonl file. Distinct from `agentId`/`agent_id`,
	 *  which is a per-message field read from the JSONL content and does not
	 *  equal the file basename (verified: real files carry agentId as the
	 *  basename's hex suffix without the "agent-" prefix). */
	subagentSessionId: string | null;
	title: string | null;
	userType: string | null;
	version: string | null;
}

export interface ClaudeJsonlGap {
	path: string;
	line_number: number;
	byte_offset: number;
	reason:
		| "malformed_jsonl_line"
		| "non_object_jsonl_record"
		| "truncated_jsonl_tail";
}

/** Byte offsets of whole lines: from the first one up to the end of the last. */
export type ClaudeLineRange = [start: number, end: number];

/** Lines whose messages keep the plain key in another conversation. */
export interface ClaudeCopies {
	/** The conversation with the plain key: `<session>` or `<session>/<agent>`. */
	of: string;
	ranges: ClaudeLineRange[];
}

/** What tells, without reading the file, whether another one can share lines. */
export interface ClaudeTranscriptMark {
	/** Every line before this offset was compared with the other transcripts. */
	at: number;
	/**
	 * Short hashes of the ids of the first and the last message, and of the line
	 * with the earliest time, which in a copy is often the first copied one.
	 */
	earliest: number | null;
	first: number | null;
	last: number | null;
	/** Time of the first line that has one. It says which transcript is first. */
	start: string | null;
	/** Earliest time of any line. */
	since: string | null;
	/** Latest time of any line. */
	until: string | null;
}

/** Lines to send once more for these streams, because a key changed. */
export interface ClaudeOwedLines {
	ranges: ClaudeLineRange[];
	streams: ClaudeChildStream[];
}

export interface ClaudeChildFileCursorV1 extends LocalJsonlPhysicalCursorV1 {
	/**
	 * Byte offset of the first committed line whose attachment body could not
	 * be captured although capture was enabled. The next run re-derives
	 * attachments, and only attachments, from here. Absent: nothing is owed.
	 */
	attachments_owed_from_bytes?: number;
	/** Copied lines; absent when there are none. See `copies.ts`. */
	copies?: ClaudeCopies[];
	jsonl_gaps?: ClaudeJsonlGap[];
	current_session_id: string | null;
	/** Absent up to 0.3.58: the file was never compared with the others. */
	mark?: ClaudeTranscriptMark;
	owed_lines?: ClaudeOwedLines;
	/**
	 * Child streams with no records for the lines before
	 * `committed_offset_bytes`, because a run advanced the offset without
	 * requesting them. The first run that requests one replays the committed
	 * lines for that stream alone. Written in every cursor from messages cursor
	 * version 3 on, as an empty list when nothing is owed. Absent (version 2
	 * and earlier): coverage is unknown, so both streams are owed.
	 */
	unemitted_streams?: ClaudeChildStream[];
	/**
	 * Every message of the committed lines was sent, except those typed while
	 * Claude works. The next run that requests messages sends these alone.
	 */
	typed_messages_owed?: true;
}

/** The streams whose records come from the lines one child cursor walks. */
export type ClaudeChildStream = "messages" | "attachments";

export interface ClaudeSessionFileCursorV1 extends LocalJsonlPhysicalCursorV1 {
	session_ids?: string[];
	jsonl_gaps?: ClaudeJsonlGap[];
	observation: JsonlObservations;
}

export interface ClaudeSourceGap {
	path: string;
	reason: "source_read_error";
	error_code: string;
}

export interface ClaudeMessagesCursorV1 {
	source_gaps?: Record<string, ClaudeSourceGap>;
	fetched_at: string;
	file_cursors: Record<string, ClaudeChildFileCursorV1>;
	/** Marks of transcripts that are gone, for copies that appear later. */
	gone_marks?: Record<string, ClaudeTranscriptMark>;
	/**
	 * Files without a position in `file_cursors`, mostly those of tool results.
	 * Up to 0.3.57 it also repeated the change time of every position.
	 */
	file_mtimes: Record<string, number>;
	/**
	 * 2 once messages were emitted with `prose` (a stored 1 is the old format);
	 * 3 once every file cursor states which streams it covers;
	 * 4 once messages typed while Claude works were sent;
	 * 5 once a file can owe those alone (`typed_messages_owed`).
	 */
	local_jsonl_cursor_version: 1 | 2 | 3 | 4 | 5;
	/** Start date the runtime applied, per stream, to what these positions passed. */
	read_since?: { attachments?: string; messages?: string };
}

export interface ClaudeSessionsCursorV1 {
	source_gaps?: Record<string, ClaudeSourceGap>;
	/** True while `stale_session_ids` is not empty, for versions without it. */
	session_rebuild_required?: boolean;
	/** Sessions whose saved summary must be made again from all their files. */
	stale_session_ids?: string[];
	fetched_at: string;
	file_cursors: Record<string, ClaudeSessionFileCursorV1>;
	/** Known transcripts without a position. Up to 0.3.57 it held every file. */
	file_mtimes: Record<string, number>;
	/**
	 * 2 once given names, and messages typed while Claude works, were read;
	 * 3 once a given name stayed with its own session.
	 */
	local_jsonl_cursor_version: 1 | 2 | 3 | 4;
	/** Start date the runtime applied to the sessions sent so far. */
	read_since?: string;
	session_aggregates: Record<string, SessionAccumulator>;
}

export interface ClaudeCodeState {
	file_mtimes?: Record<string, number>;
	memory_notes?: { file_mtimes?: Record<string, number> };
	attachments?: Partial<ClaudeMessagesCursorV1>;
	messages?: Partial<ClaudeMessagesCursorV1>;
	sessions?: Partial<ClaudeSessionsCursorV1>;
	skills?: { file_mtimes?: Record<string, number> };
	slash_commands?: { file_mtimes?: Record<string, number> };
	usage?: { file_mtimes?: Record<string, number> };
	// Inventory streams (backup_inventory, cache_inventory, config_inventory,
	// file_history) persist a per-stream fingerprint cursor so an unchanged
	// store does not re-version on every run when only mtime/size ticks.
	[stream: string]:
		| { fingerprints?: Record<string, string>; fetched_at?: string }
		| unknown;
}

export interface ParsedFrontmatter {
	body: string;
	frontmatter: Record<string, string>;
}
