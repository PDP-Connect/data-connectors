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
	/** What the tool gave, on the line of its result. */
	toolUseResult?: unknown;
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

export interface ClaudeChildFileCursorV1 extends LocalJsonlPhysicalCursorV1 {
	/**
	 * Byte offset of the first committed line whose attachment body could not
	 * be captured although capture was enabled. The next run re-derives
	 * attachments, and only attachments, from here. Absent: nothing is owed.
	 */
	attachments_owed_from_bytes?: number;
	/** With `messages` in `unemitted_streams`: only the lines from here on are
	 *  owed. The lines before were sent, and to send one again could move a
	 *  message that stands in two files to the other conversation. */
	messages_owed_from_bytes?: number;
	jsonl_gaps?: ClaudeJsonlGap[];
	current_session_id: string | null;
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
	/**
	 * Byte offset of the first committed line whose message was left out because
	 * it holds no words and no attachments were requested (see `isWordless`). The
	 * first run that requests both sends these messages from here on.
	 */
	wordless_owed_from_bytes?: number;
	/** Kept only while a file still owes messages that have to be sent again. */
	answer_cards?: ClaudeAnswerCards;
}

/**
 * A card is a line whose saved message changes because it now has the words of a
 * question to the person, or of their answer (see `isAnswerCard`), or because it
 * was stored empty (see `wasStoredEmpty`).
 */
export interface ClaudeAnswerCards {
	/** The cards of all committed lines. Absent: nobody has looked for them yet. */
	ids?: string[];
	/** The cards before this byte were sent without those words. 0: none was. */
	owed_to_bytes: number;
	/** Questions and answers have their words: only messages stored empty are owed. */
	answers_sent?: true;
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
	/**
	 * Files without a position in `file_cursors`, mostly those of tool results.
	 * Up to 0.3.57 it also repeated the change time of every position.
	 */
	file_mtimes: Record<string, number>;
	/**
	 * 2 once messages were emitted with `prose` (a stored 1 is the old format);
	 * 3 once every file cursor states which streams it covers;
	 * 4 once messages typed while Claude works were sent;
	 * 5 once a file can owe those alone (`typed_messages_owed`);
	 * 6 once a file can owe its question cards alone (`answer_cards`);
	 * 7 once these include the messages that were stored empty.
	 */
	local_jsonl_cursor_version: 1 | 2 | 3 | 4 | 5 | 6 | 7;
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
	 * 3 once a given name stayed with its own session;
	 * 4 once an automatic title did; 5 once every summary was sent.
	 */
	local_jsonl_cursor_version: 1 | 2 | 3 | 4 | 5;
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
