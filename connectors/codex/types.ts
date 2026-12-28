// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Shared types for the Codex connector. Kept out of index.ts so the pure
// parsers in parsers.ts can import them without pulling in the runtime
// entry point.

import type { ArtifactCaptureStatus } from "../../packages/polyfill-connectors/src/artifact-capture.ts";
import type {
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";

/**
 * Per-thread fingerprint carried across runs. `updated_at` is the
 * state_5.sqlite#threads.updated_at epoch the connector last emitted
 * for this session. `message_count` and `function_call_count` are the
 * rollout-derived counts at that emit, used as the fallback when a
 * subsequent run's rollout file is unchanged (so the connector doesn't
 * overwrite a real count with null).
 *
 * `retained_sha256` is the session's body reference: the digest of bytes the
 * device holds for this session, recorded here rather than only on the rollout
 * file cursor. A file cursor is scan state whose ordinary lifecycle includes
 * dropping out when the source file is deleted, so it cannot be the sole
 * authority for a reference that is supposed to outlive the source. This map
 * is per-session, is seeded from the prior run and is never pruned, so the
 * reference survives the source's retirement. Absent on legacy cursors and on
 * sessions whose body was never captured.
 */
export interface ThreadFingerprint {
	function_call_count: number | null;
	message_count: number | null;
	retained_sha256?: string | null;
	updated_at: number | null;
}

/**
 * Per-rollout-file append-safe source cursor. Replaces the whole-file mtime
 * gate for rollout JSONL files so a long-lived append-only file is tailed from
 * its last committed byte boundary instead of fully reparsed on every append.
 *
 * `offset_bytes` always ends on a line terminator — the byte position after the
 * last parsed or explicitly gapped complete line. `line_count`, `session_id`, the two counts, and the
 * ts-range are the parser state at that boundary, carried forward so a suffix
 * parse continues the same record-key sequence and produces prior+delta
 * cumulative counts. `head_sha256` over the first `guard_bytes` of the file is
 * the integrity guard: a rollout file is append-only, so a changed prefix means
 * the file was truncated/replaced and the offset is no longer trustworthy.
 */
export interface RolloutFileCursor {
	/** A run without sessions read this file, so its session row is still owed. */
	sessions_unread?: true;
	/** This file's tool calls were read whole by 0.3.33 or newer. 0.3.32 saved
	 *  `true` here and dropped searches and shell calls. Earlier versions dropped
	 *  more, saved a late output apart from its call, and let a forked session take
	 *  the place of the original's calls. */
	calls_complete?: 2;
	/** This file's messages were read whole by 0.3.33 or newer. Earlier versions
	 *  stored a message with a control character empty. */
	messages_complete?: true;
	/** Start dates under which the two child streams were last read. */
	read_since?: string | null;
	calls_read_since?: string | null;
	/** Calls without an output so far: the ID of the call's record and where in
	 *  the file the call is, by `call_id`. */
	open_calls?: Record<string, OpenCall>;
	/** Up to 0.3.28 all files of a session used the keys `<session>:<line>`, so
	 *  up to this line such a row can hold a message of another file. This file's
	 *  messages up to here were sent again under its own ID. */
	shared_lines?: number;
	/** This file once changed in another way than by growing, or its position was
	 *  lost. A call may then be stored with an output that the file lacks, so one
	 *  without an output gets a key of its own. */
	rewritten?: true;
	/** Read by 0.3.29 to 0.3.31 only, should one of them run again: it deletes
	 *  old rows of a session unless a file was rewritten ("kept") or all later
	 *  files have keys of their own ("moved"). */
	old_keys?: "kept" | "moved";
	/** The session this one was copied from, also if only the copied header of
	 *  the original tells it. */
	forked_from_id?: string;
	/** sha256 of the last bytes before `offset_bytes`: a file can be cut and grow
	 *  past its old size between two syncs. */
	tail_sha256?: string | undefined;
	/** Physical newline count, separate from the historical record-key counter. */
	source_line_count?: number;
	/**
	 * sha256 of the rollout file's complete bytes as of `size_bytes`, present
	 * only once those bytes are durably held in the artifact spool.
	 *
	 * This is the persisted half of the capture obligation, and it is a separate
	 * fact from the byte offset beside it: `offset_bytes` says "these lines were
	 * parsed into records", while this says "these bytes are recoverable". A
	 * cursor written before capture existed, or by a run with no spool, has no
	 * value here — which is exactly what a later capture-enabled run reads as
	 * "body state unknown" and backfills once.
	 */
	captured_sha256?: string;
	/** On-disk size of the `.jsonl.zst` this cursor was last checked against.
	 *  Every other size and offset here counts uncompressed bytes. */
	compressed_bytes?: number | undefined;
	jsonl_gaps?: RolloutJsonlGap[];
	first_ts: string | null;
	function_call_count: number;
	guard_bytes: number;
	head_sha256: string;
	last_ts: string | null;
	line_count: number;
	message_count: number;
	mtime_ms: number;
	offset_bytes: number;
	session_id: string | null;
	size_bytes: number;
}

/** One question of a `request_user_input` call. */
export interface AskedQuestion {
	id: string;
	isSecret: boolean;
	options: { description: string; label: string }[];
	question: string;
}

export interface OpenCall {
	id: string;
	offset: number;
}

export interface RolloutJsonlGap {
	path: string;
	line_number: number;
	byte_offset: number;
	reason:
		| "malformed_jsonl_line"
		| "non_object_jsonl_record"
		| "truncated_jsonl_tail";
}

export interface RolloutSourceGap {
	path: string;
	reason: "rollout_source_read_error";
	error_code: string | null;
}

interface RolloutStreamState {
	source_gaps?: Record<string, RolloutSourceGap>;
	file_cursors?: Record<string, RolloutFileCursor>;
	file_mtimes?: Record<string, number>;
}

export interface StartMessage {
	collection_mode?: "full_refresh" | "incremental";
	scope?: { streams?: readonly StreamScope[] };
	state?: {
		messages?: RolloutStreamState;
		function_calls?: RolloutStreamState;
		sessions?: RolloutStreamState & {
			source_mtime_ms?: number;
			thread_fingerprints?: Record<string, ThreadFingerprint>;
		};
		file_mtimes?: Record<string, number>;
	};
	type: string;
}

export interface RolloutObject {
	ordinal?: number;
	payload?: RolloutPayload;
	timestamp?: string;
	type?: string;
}

export interface RolloutPayload {
	/** What a shell call or a web search was asked to do. */
	action?: object | null;
	/** JSON as text; in a tool search the JSON itself. */
	arguments?: string | object | null;
	call_id?: string;
	cli_version?: string;
	// Each content part carries a `type` discriminator on disk
	// (e.g. "input_text" for user/developer turns, "output_text" for
	// assistant turns). extractMessageText only reads `text`, but the type is
	// declared so the real rollout shape — including developer `input_text`
	// parts whose `text` is an empty string — is represented accurately.
	content?: Array<{ type?: string; text?: string }>;
	cwd?: string;
	/** The session this one was forked from. */
	forked_from_id?: string;
	git?: {
		commit_hash?: string;
		branch?: string;
		repository_url?: string;
	};
	/** Set when the file points to the earlier history instead of copying it. */
	history_base?: object | null;
	id?: string;
	/** What a custom tool call was given, as free text. */
	input?: string;
	/** In a tool call, the turn that made it. A copied call keeps its turn. */
	internal_chat_message_metadata_passthrough?: { turn_id?: string } | null;
	model_provider?: string;
	name?: string;
	originator?: string;
	output?: string | object;
	role?: string;
	/** In a fork, the `ordinal` of the first line that is not a copy. */
	subagent_history_start_ordinal?: number | null;
	timestamp?: string;
	/** What a tool search found. */
	tools?: object[];
	type?: string;
}

export interface ThreadRow {
	agent_nickname: string | null;
	agent_role: string | null;
	approval_mode: string | null;
	archived: number | boolean | null;
	archived_at: number | null;
	cli_version: string | null;
	created_at: number | null;
	cwd: string | null;
	first_user_message: string | null;
	git_branch: string | null;
	git_origin_url: string | null;
	git_sha: string | null;
	has_user_event: number | null;
	id: string;
	memory_mode: string | null;
	model: string | null;
	model_provider: string | null;
	reasoning_effort: string | null;
	rollout_path: string | null;
	sandbox_policy: string | null;
	source: string | null;
	title: string | null;
	tokens_used: number | null;
	updated_at: number | null;
}

export interface RolloutAggregate {
	/**
	 * Outcome of capturing this session's rollout file, so an uncaptured body is
	 * VISIBLE on the session record rather than indistinguishable from a session
	 * that never had one. Absent when this run did not reach the capture path.
	 */
	artifactCapture?: ArtifactCaptureStatus;
	/** sha256 of the complete rollout bytes, set only once they are held. */
	artifactSha256?: string | null;
	firstTs: string | null;
	functionCallCount: number;
	lastTs: string | null;
	messageCount: number;
	meta: RolloutPayload;
	rolloutPath: string;
}

export interface PendingCall extends RecordData {
	arguments: string | null;
	call_id: string;
	id: string;
	name: string | null;
	output_binary_reason?: string | null;
	output_preview: string | null;
	session_id: string;
	timestamp: string | null;
}

export interface ParsedFrontmatter {
	body: string;
	meta: Record<string, string>;
}
