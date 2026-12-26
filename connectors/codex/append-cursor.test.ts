// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end tests for the Codex append-safe rollout cursor.
 *
 * Unlike integration.test.ts (which drives the I/O-free per-line dispatchers
 * against synthetic in-memory data), these tests spawn the real connector as a
 * subprocess against real rollout files on disk, then round-trip the emitted
 * `messages` STATE cursor back into a second run — exactly what the local
 * collector does. They prove the physical-source contract the whole-file mtime
 * gate could not satisfy:
 *
 *   1. A first run full-parses a file and writes a rich per-file cursor
 *      (committed offset, line count, prefix integrity guard, counts).
 *   2. An unchanged file emits zero rollout records on the next run.
 *   3. Appending to a long-lived rollout file under an OLD date directory emits
 *      ONLY the appended records, with non-colliding keys — never the 1+ GB
 *      prefix that the live root-cause re-emitted on every append.
 *   4. A truncated/replaced file full-reparses rather than tailing a stale
 *      offset or silently skipping.
 *   5. Session message_count / function_call_count stay correct (prior + delta)
 *      after an append-only delta parse.
 *   6. A legacy `file_mtimes`-only cursor reparses once, then writes a rich
 *      cursor that lets the next append tail.
 *
 * The quiet-period defer is disabled via PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS=0
 * because fixture files are written milliseconds before the scan.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFile,
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { CodexArtifactLedger } from "./artifact-ledger.ts";
import { scanRollouts } from "./index.ts";
import { epochToIso } from "./parsers.ts";
import type {
	RolloutFileCursor,
	RolloutJsonlGap,
	RolloutSourceGap,
} from "./types.ts";

test("unrepresentable Codex thread epochs are treated as missing timestamps", () => {
	assert.equal(epochToIso(Number.MAX_SAFE_INTEGER), null);
	assert.equal(epochToIso(Number.MAX_VALUE), null);
	assert.equal(epochToIso(0), null);
	assert.equal(epochToIso(1_700_000_000.125), "2023-11-14T22:13:20.125Z");
});

const QUIET_OFF = { PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0" } as const;
const SESSION_ID = "019d922d-c38b-7e11-ae99-9187af386148";
// An old date directory: the exact long-lived-session shape from the live
// root cause (a session started in April, still appended to in June).
const OLD_DATE_DIR = join("2026", "04", "15");

interface StateCursor {
	source_gaps?: Record<string, RolloutSourceGap>;
	file_cursors?: Record<string, RolloutFileCursorShape>;
	file_mtimes?: Record<string, number>;
}

interface RolloutFileCursorShape {
	jsonl_gaps?: RolloutJsonlGap[];
	read_since?: string | null;
	function_call_count: number;
	guard_bytes: number;
	head_sha256: string;
	line_count: number;
	message_count: number;
	mtime_ms: number;
	offset_bytes: number;
	session_id: string | null;
	size_bytes: number;
}

function sessionMetaLine(id = SESSION_ID): string {
	return JSON.stringify({
		type: "session_meta",
		timestamp: "2026-04-15T17:33:32.000Z",
		payload: {
			id,
			timestamp: "2026-04-15T17:33:32.000Z",
			cwd: "/repo",
			originator: "codex-tui",
		},
	});
}

function messageLine(
	text: string,
	role = "user",
	ts = "2026-04-15T17:34:00.000Z",
): string {
	return JSON.stringify({
		type: "response_item",
		timestamp: ts,
		payload: { type: "message", role, content: [{ text }] },
	});
}

const CALL_A = "call_AAAAAAAAAAAAAAAAAAAAAAAA";
const CALL_B = "call_BBBBBBBBBBBBBBBBBBBBBBBB";

function functionCallLine(
	callId: string,
	name: string,
	args: string,
	ts = "2026-04-15T17:34:01.000Z",
): string {
	return JSON.stringify({
		type: "response_item",
		timestamp: ts,
		payload: { type: "function_call", call_id: callId, name, arguments: args },
	});
}

/** Join JSONL lines with a trailing newline so the file ends on a terminator
 *  (the committed-offset boundary). */
function jsonl(lines: readonly string[]): string {
	return `${lines.join("\n")}\n`;
}

async function writeRollout(
	codexHome: string,
	dateDir: string,
	fileName: string,
	body: string,
): Promise<string> {
	const dir = join(codexHome, "sessions", dateDir);
	await mkdir(dir, { recursive: true });
	const path = join(dir, fileName);
	await writeFile(path, body);
	return path;
}

test("Codex cursor only keeps capture proof for committed bytes", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-capture-prefix-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	const committed = jsonl([sessionMetaLine()]);
	const tail = '{"type":';
	const file = `rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`;
	const check = async (body: string, markerExpected: boolean) => {
		await writeRollout(codexHome, OLD_DATE_DIR, file, body);
		const newFileCursors: Record<string, RolloutFileCursor> = {};
		const digest = createHash("sha256").update(body).digest("hex");
		let captures = 0;
		// Fake storage only; the real scanner parses the fixture and commits its cursor.
		await scanRollouts({
			activeQuietMs: 0,
			captureLedger: new CodexArtifactLedger({ enabled: true }),
			captureFile: async ({ path }) => {
				captures++;
				assert.equal(await readFile(path, "utf8"), body);
				return { status: "captured", sha256: digest };
			},
			emitRecord: () => {},
			fileCursors: {},
			fileMtimes: {},
			newFileCursors,
			newMtimes: {},
			requested: new Map([["messages", { name: "messages" }]]),
			roots: [{ baseDir: join(codexHome, "sessions"), label: "sessions" }],
			rolloutAggregates: new Map(),
			scanStartedAtMs: Date.now(),
			seenCursorKeysThisScan: new Set(),
			sourceGaps: {},
		});
		assert.equal(captures, markerExpected ? 1 : 0);
		assert.equal(Object.values(newFileCursors).length, 1);
		const cursor = Object.values(newFileCursors)[0];
		assert.ok(cursor);
		assert.equal(cursor.offset_bytes, Buffer.byteLength(committed));
		assert.equal(cursor.size_bytes, Buffer.byteLength(committed));
		assert.equal(cursor.captured_sha256, markerExpected ? digest : undefined);
	};
	await check(committed, true);
	await check(committed + tail, false);
});

async function runCodex(input: {
	codexHome: string;
	streams: readonly string[];
	state?: Record<string, unknown>;
	quietMs?: string;
	sourceRoots?: string[];
	since?: string;
}): Promise<{
	exitCode: number | null;
	messages: EmittedMessage[];
	stderr: string;
}> {
	const result = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: {
			CODEX_HOME: input.codexHome,
			PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS:
				input.quietMs ?? QUIET_OFF.PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS,
		},
		start: {
			scope: {
				streams: input.streams.map((name) => ({
					name,
					...(input.sourceRoots ? { source_roots: input.sourceRoots } : {}),
					...(input.since ? { time_range: { since: input.since } } : {}),
				})),
			},
			...(input.state ? { state: input.state } : {}),
			type: "START",
		},
	});
	return {
		exitCode: result.code,
		messages: result.messages,
		stderr: result.stderr,
	};
}

function recordsFor(
	messages: EmittedMessage[],
	stream: string,
): Extract<EmittedMessage, { type: "RECORD" }>[] {
	return messages.filter(
		(msg): msg is Extract<EmittedMessage, { type: "RECORD" }> =>
			msg.type === "RECORD" && msg.stream === stream,
	);
}

function gapsFor(
	messages: EmittedMessage[],
	reason: string,
): Extract<EmittedMessage, { type: "SKIP_RESULT" }>[] {
	return messages.filter(
		(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			message.type === "SKIP_RESULT" && message.reason === reason,
	);
}

/** The rollout STATE cursor is emitted under `messages` (or `function_calls`
 *  when only that is requested). Return its cursor object as the next run's
 *  `state.messages`. */
function rolloutStateCursor(
	messages: EmittedMessage[],
	stream = "messages",
): StateCursor {
	const state = messages.findLast(
		(msg): msg is Extract<EmittedMessage, { type: "STATE" }> =>
			msg.type === "STATE" && msg.stream === stream,
	);
	assert.ok(state, `expected a ${stream} STATE cursor`);
	return state.cursor as StateCursor;
}

test("artifact ledger counts spooled bodies without counting a deferred capture", () => {
	const ledger = new CodexArtifactLedger({ enabled: true });
	const digest = "a".repeat(64);
	ledger.record("invented-a", "captured", digest);
	ledger.record("invented-b", "captured", null);
	assert.equal(ledger.pendingUpload, 1);
});

test("artifact backfill remembers distinct session update keys once", () => {
	const ledger = new CodexArtifactLedger({ enabled: true });
	ledger.noteBackfilled("invented-a");
	ledger.noteBackfilled("invented-a");
	ledger.noteBackfilled("invented-b");
	assert.deepEqual([...ledger.backfilled], ["invented-a", "invented-b"]);
});

test("first run full-parses a rollout file and writes a rich per-file cursor", async () => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-first-"));
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`,
		jsonl([
			sessionMetaLine(),
			messageLine("first"),
			messageLine("second", "assistant"),
		]),
	);

	const run = await runCodex({ codexHome, streams: ["messages"] });
	assert.equal(run.exitCode, 0);
	assert.equal(
		recordsFor(run.messages, "messages").length,
		2,
		"both messages parsed on first run",
	);

	// Cursor is keyed by the session UUID (parsed from the filename), not the
	// path — stable across a relocation between roots (see
	// ARCHIVAL-CONTRACT.md and the "rescan after relocation" tests below).
	const cursor = rolloutStateCursor(run.messages).file_cursors?.[SESSION_ID];
	assert.ok(cursor, "a rich per-file cursor is written for the parsed file");
	assert.equal(cursor.session_id, SESSION_ID);
	assert.equal(
		cursor.message_count,
		2,
		"cursor records cumulative message count",
	);
	assert.ok(
		cursor.offset_bytes > 0,
		"committed offset advanced to end of file",
	);
	assert.ok(
		cursor.head_sha256.length === 64,
		"prefix integrity guard is a sha-256 hex",
	);
	assert.ok(
		cursor.line_count >= 3,
		"line_count covers the meta + two message lines",
	);
});

test("an earlier message start date rereads the file once with the same record keys", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-date-widen-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`,
		jsonl([
			sessionMetaLine(),
			messageLine("earlier", "user", "2026-04-15T17:34:00.000Z"),
			messageLine("later", "assistant", "2026-04-20T17:34:00.000Z"),
		]),
	);
	const since = "2026-04-18T00:00:00.000Z";
	const input = { codexHome, streams: ["messages"] };
	const first = await runCodex({ ...input, since });
	assert.equal(first.exitCode, 0);
	const firstRows = recordsFor(first.messages, "messages");
	const later = firstRows.find((row) => row.data.content === "later");
	const state = { messages: rolloutStateCursor(first.messages) };
	const forward = await runCodex({ ...input, since: "2026-04-19T00:00:00.000Z", state });
	assert.equal(forward.exitCode, 0);
	assert.deepEqual(recordsFor(forward.messages, "messages"), []);
	const wide = await runCodex({ ...input, state: {
		messages: rolloutStateCursor(forward.messages),
	} });
	assert.equal(wide.exitCode, 0);
	const wideRows = recordsFor(wide.messages, "messages");
	assert.deepEqual(wideRows.map((row) => row.data.content), ["earlier", "later"]);
	assert.equal(wideRows[1]?.data.id, later?.data.id);
	assert.equal(state.messages.file_cursors?.[SESSION_ID]?.read_since, since);
	assert.equal(rolloutStateCursor(forward.messages).file_cursors?.[SESSION_ID]?.read_since, since);
	assert.equal(rolloutStateCursor(wide.messages).file_cursors?.[SESSION_ID]?.read_since, null);
	const legacy = structuredClone(rolloutStateCursor(wide.messages));
	const legacyFile = legacy.file_cursors?.[SESSION_ID];
	assert.ok(legacyFile);
	delete legacyFile.read_since;
	const upgraded = await runCodex({ ...input, state: { messages: legacy } });
	assert.equal(upgraded.exitCode, 0);
	assert.deepEqual(recordsFor(upgraded.messages, "messages").map((row) => row.data.id),
		wideRows.map((row) => row.data.id));
	const steady = await runCodex({ ...input, state: {
		messages: rolloutStateCursor(upgraded.messages),
	} });
	assert.equal(steady.exitCode, 0);
	assert.deepEqual(recordsFor(steady.messages, "messages"), []);
});

test("unchanged rollout file emits no rollout records on the next run", async () => {
	const codexHome = await mkdtemp(
		join(tmpdir(), "pdpp-codex-append-unchanged-"),
	);
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`,
		jsonl([
			sessionMetaLine(),
			messageLine("only"),
			functionCallLine(CALL_A, "shell", "ls"),
		]),
	);

	const run1 = await runCodex({
		codexHome,
		streams: ["messages", "function_calls"],
	});
	assert.equal(run1.exitCode, 0);
	assert.ok(recordsFor(run1.messages, "messages").length >= 1, "run 1 emits");

	const priorCursor = rolloutStateCursor(run1.messages);
	const run2 = await runCodex({
		codexHome,
		streams: ["messages", "function_calls"],
		state: { messages: priorCursor },
	});
	assert.equal(run2.exitCode, 0);
	assert.equal(
		recordsFor(run2.messages, "messages").length,
		0,
		"unchanged file → no message records",
	);
	assert.equal(
		recordsFor(run2.messages, "function_calls").length,
		0,
		"unchanged file → no function_call records",
	);
});

test("appending to a long-lived rollout file emits ONLY the appended records with non-colliding keys", async () => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-tail-"));
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		fileName,
		jsonl([
			sessionMetaLine(),
			messageLine("april message 1"),
			messageLine("april message 2", "assistant"),
		]),
	);

	const run1 = await runCodex({ codexHome, streams: ["messages"] });
	assert.equal(run1.exitCode, 0);
	const run1Msgs = recordsFor(run1.messages, "messages");
	assert.equal(run1Msgs.length, 2, "run 1 emits the two original messages");
	const run1Ids = new Set(run1Msgs.map((r) => String(r.data.id)));
	const priorCursor = rolloutStateCursor(run1.messages);

	// June: the SAME old-dated file is appended to.
	await appendFile(
		path,
		jsonl([messageLine("june message 3", "user", "2026-06-03T20:30:04.000Z")]),
	);

	const run2 = await runCodex({
		codexHome,
		streams: ["messages"],
		state: { messages: priorCursor },
	});
	assert.equal(run2.exitCode, 0);
	const run2Msgs = recordsFor(run2.messages, "messages");
	assert.equal(
		run2Msgs.length,
		1,
		"run 2 emits ONLY the single appended message, not the whole file",
	);
	assert.equal(
		run2Msgs[0]?.data.content,
		"june message 3",
		"the appended message is the one emitted",
	);

	// The appended record's key must NOT collide with a previously-emitted key —
	// proof the parser line counter continued from the prior boundary.
	const appendedId = String(run2Msgs[0]?.data.id);
	assert.equal(
		run1Ids.has(appendedId),
		false,
		"appended record key continues the line sequence (no collision)",
	);
	assert.match(
		appendedId,
		new RegExp(`^${SESSION_ID}:\\d+$`),
		"appended id keeps the session:line shape",
	);

	// The advanced cursor reflects the new boundary + cumulative count.
	const nextCursor = rolloutStateCursor(run2.messages).file_cursors?.[
		SESSION_ID
	];
	assert.ok(nextCursor, "cursor advances after the tail");
	assert.equal(
		nextCursor.message_count,
		3,
		"cumulative message count is prior + delta",
	);
});

test("session message_count / function_call_count stay correct (prior + delta) after an append-only parse", async () => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-counts-"));
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		fileName,
		jsonl([
			sessionMetaLine(),
			messageLine("m1"),
			messageLine("m2", "assistant"),
			functionCallLine(CALL_A, "shell", "ls"),
		]),
	);

	// Sessions stream derives counts from the rollout aggregate. No state_5.sqlite
	// here, so the session lands as a rollout-only record carrying the counts.
	const run1 = await runCodex({
		codexHome,
		streams: ["messages", "function_calls", "sessions"],
	});
	assert.equal(run1.exitCode, 0);
	const session1 = recordsFor(run1.messages, "sessions").find(
		(r) => r.data.id === SESSION_ID,
	);
	assert.ok(session1, "run 1 emits the session");
	assert.equal(session1.data.message_count, 2, "run 1 message_count");
	assert.equal(
		session1.data.function_call_count,
		1,
		"run 1 function_call_count",
	);

	const priorCursor = rolloutStateCursor(run1.messages);
	// Append one new message and one new function call.
	await appendFile(
		path,
		jsonl([
			messageLine("m3 appended", "user", "2026-06-03T20:30:04.000Z"),
			functionCallLine(CALL_B, "shell", "pwd", "2026-06-03T20:30:05.000Z"),
		]),
	);

	const run2 = await runCodex({
		codexHome,
		streams: ["messages", "function_calls", "sessions"],
		state: { messages: priorCursor },
	});
	assert.equal(run2.exitCode, 0);
	// Only the appended message + call are emitted as records…
	assert.equal(
		recordsFor(run2.messages, "messages").length,
		1,
		"only the appended message record",
	);
	assert.equal(
		recordsFor(run2.messages, "function_calls").length,
		1,
		"only the appended function_call record",
	);
	// …but the session count is the FULL prior+delta total, not the suffix-only count.
	const session2 = recordsFor(run2.messages, "sessions").find(
		(r) => r.data.id === SESSION_ID,
	);
	assert.ok(session2, "run 2 re-emits the session (its rollout was parsed)");
	assert.equal(
		session2.data.message_count,
		3,
		"message_count = prior 2 + delta 1",
	);
	assert.equal(
		session2.data.function_call_count,
		2,
		"function_call_count = prior 1 + delta 1",
	);
});

test("a session keeps its folder and version after an append", async () => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-meta-"));
	const filePath = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`,
		jsonl([sessionMetaLine(), messageLine("one")]),
	);
	const streams = ["sessions", "messages"];
	const details = (messages: EmittedMessage[]) =>
		recordsFor(messages, "sessions").map(({ data }) => [
			data.cwd,
			data.cli_version,
			data.started_at,
		]);
	const run1 = await runCodex({ codexHome, streams });
	await appendFile(filePath, jsonl([messageLine("two")]));
	const run2 = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(run1.messages) },
	});
	assert.equal(details(run1.messages).length, 1);
	assert.ok(details(run1.messages)[0]?.[0]);
	assert.deepEqual(details(run2.messages), details(run1.messages));
});

test("truncated rollout file falls back to a full reparse rather than tailing a stale offset", async () => {
	const codexHome = await mkdtemp(
		join(tmpdir(), "pdpp-codex-append-truncate-"),
	);
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		fileName,
		jsonl([
			sessionMetaLine(),
			messageLine("m1"),
			messageLine("m2", "assistant"),
			messageLine("m3", "user"),
		]),
	);

	const run1 = await runCodex({ codexHome, streams: ["messages"] });
	assert.equal(run1.exitCode, 0);
	assert.equal(
		recordsFor(run1.messages, "messages").length,
		3,
		"run 1 emits all three",
	);
	const priorCursor = rolloutStateCursor(run1.messages);

	// Replace the file with a SHORTER one (rotation/replacement). The new file is
	// smaller than the cursor size, so the connector must full-reparse from 0.
	await truncate(path, 0);
	await writeFile(
		path,
		jsonl([sessionMetaLine(), messageLine("replaced single message")]),
	);

	const run2 = await runCodex({
		codexHome,
		streams: ["messages"],
		state: { messages: priorCursor },
	});
	assert.equal(run2.exitCode, 0);
	const run2Msgs = recordsFor(run2.messages, "messages");
	assert.equal(
		run2Msgs.length,
		1,
		"replaced file is fully reparsed, not skipped or tailed",
	);
	assert.equal(
		run2Msgs[0]?.data.content,
		"replaced single message",
		"the new content is emitted",
	);
});

test("replaced-prefix rollout file (same size, changed head) full-reparses via the integrity guard", async () => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-prefix-"));
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	// Use a DIFFERENT session id in the replacement so a tail-from-offset would
	// mis-attribute. Build a same-byte-length replacement to defeat the size
	// check and force the integrity guard to be the thing that catches it.
	const original = jsonl([
		sessionMetaLine(),
		messageLine("AAAAAAAAAA"),
		messageLine("BBBBBBBBBB", "assistant"),
	]);
	const path = await writeRollout(codexHome, OLD_DATE_DIR, fileName, original);

	const run1 = await runCodex({ codexHome, streams: ["messages"] });
	assert.equal(run1.exitCode, 0);
	const priorCursor = rolloutStateCursor(run1.messages);
	const priorSize = priorCursor.file_cursors?.[SESSION_ID]?.size_bytes;
	assert.ok(priorSize, "first run wrote a cursor");

	// Rewrite with the SAME byte length but a changed prefix (different first
	// message text of equal length). Append one extra line so size GROWS — this
	// routes through the grow path where the integrity guard is consulted.
	const replaced = jsonl([
		sessionMetaLine(),
		messageLine("ZZZZZZZZZZ"),
		messageLine("BBBBBBBBBB", "assistant"),
		messageLine("CCCCCCCCCC", "user"),
	]);
	await writeFile(path, replaced);

	const run2 = await runCodex({
		codexHome,
		streams: ["messages"],
		state: { messages: priorCursor },
	});
	assert.equal(run2.exitCode, 0);
	const contents = recordsFor(run2.messages, "messages").map(
		(r) => r.data.content,
	);
	// A correct full-reparse emits ALL current messages (including the changed
	// prefix line "ZZZZZZZZZZ"); a buggy tail would have emitted only "CCCCCCCCCC".
	assert.ok(
		contents.includes("ZZZZZZZZZZ"),
		"changed prefix line is re-emitted (full reparse, not a tail)",
	);
	assert.equal(contents.length, 3, "all three current messages re-parsed");
});

test("session fingerprint recovery skips malformed siblings and keeps recorded zero", async () => {
	const { readPriorThreadFingerprints } = await import("./index.ts");
	const result = readPriorThreadFingerprints({
		state: {
			sessions: {
				thread_fingerprints: {
					malformed: [],
					healthy: { updated_at: 8, message_count: 0, function_call_count: 2 },
				},
			},
		},
	});
	assert.deepEqual(
		[...result],
		[["healthy", { updated_at: 8, message_count: 0, function_call_count: 2 }]],
	);
});

test("wrong-type session fingerprint fields stay unknown without losing good fields", async () => {
	const { readPriorThreadFingerprints } = await import("./index.ts");
	const result = readPriorThreadFingerprints({
		state: {
			sessions: {
				thread_fingerprints: {
					partial: {
						updated_at: "8",
						message_count: 3,
						function_call_count: false,
						retained_sha256: "",
					},
				},
			},
		},
	});
	assert.deepEqual(result.get("partial"), {
		updated_at: null,
		message_count: 3,
		function_call_count: null,
	});
});

test("legacy file_mtimes-only cursor reparses once, then writes a rich cursor that enables tailing", async () => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-legacy-"));
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		fileName,
		jsonl([
			sessionMetaLine(),
			messageLine("legacy m1"),
			messageLine("legacy m2", "assistant"),
		]),
	);

	// Seed ONLY a legacy file_mtimes cursor with a stale mtime (so the file looks
	// changed under the legacy gate) and NO file_cursors — modeling a collector
	// upgraded from the old cursor shape.
	const legacyState = { messages: { file_mtimes: { [path]: 1 } } };
	const run1 = await runCodex({
		codexHome,
		streams: ["messages"],
		state: legacyState,
	});
	assert.equal(run1.exitCode, 0);
	assert.equal(
		recordsFor(run1.messages, "messages").length,
		2,
		"legacy upgrade reparses the file once",
	);

	// The upgrade run wrote a rich cursor; a subsequent append must now tail.
	const upgradedCursor = rolloutStateCursor(run1.messages);
	assert.ok(
		upgradedCursor.file_cursors?.[SESSION_ID],
		"rich cursor written on the upgrade run",
	);

	await appendFile(
		path,
		jsonl([
			messageLine("legacy m3 appended", "user", "2026-06-03T20:30:04.000Z"),
		]),
	);
	const run2 = await runCodex({
		codexHome,
		streams: ["messages"],
		state: { messages: upgradedCursor },
	});
	assert.equal(run2.exitCode, 0);
	const run2Msgs = recordsFor(run2.messages, "messages");
	assert.equal(
		run2Msgs.length,
		1,
		"after upgrade, the append tails — only the new line",
	);
	assert.equal(run2Msgs[0]?.data.content, "legacy m3 appended");
});

test("a deferred (active-write) new file is NOT skipped next run — it parses once it goes quiet", async () => {
	// Regression guard: the active-rollout quiet-period defer must leave a brand
	// new file (no prior cursor) reparseable next run. A naive defer that stamps
	// the file's mtime into the cursor state would let the legacy fast path
	// (`!cursor && file_mtimes[path] === mtime`) silently skip it forever —
	// dropping the entire file's records. The defer must be a pure no-op on the
	// file's collected state.
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-defer-"));
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		fileName,
		jsonl([
			sessionMetaLine(),
			messageLine("written but still active"),
			messageLine("second", "assistant"),
		]),
	);

	// Run 1 with a huge quiet window: the just-written file is INSIDE the quiet
	// window, so it is deferred and emits nothing.
	const run1 = await runCodex({
		codexHome,
		streams: ["messages"],
		quietMs: "3600000",
	});
	assert.equal(run1.exitCode, 0);
	assert.equal(
		recordsFor(run1.messages, "messages").length,
		0,
		"active file is deferred on run 1",
	);
	const deferredState = rolloutStateCursor(run1.messages);
	// The deferred file must NOT have been promoted to a rich cursor…
	assert.ok(
		!deferredState.file_cursors?.[
			Object.keys(deferredState.file_cursors ?? {})[0] ?? ""
		],
		"no rich cursor for a deferred new file",
	);

	// Run 2 with the quiet window off (file is now treated as quiet), threading
	// run 1's STATE. The file must be parsed in FULL — not skipped by a stale
	// mtime stamp left behind by the defer.
	const run2 = await runCodex({
		codexHome,
		streams: ["messages"],
		quietMs: "0",
		state: { messages: deferredState },
	});
	assert.equal(run2.exitCode, 0);
	const run2Msgs = recordsFor(run2.messages, "messages");
	assert.equal(
		run2Msgs.length,
		2,
		"deferred file parses fully on the next quiet run — no silent skip",
	);
});

test("a rollout is eligible at the exact quiet-window cutoff", async () => {
	const { shouldDeferActiveRolloutFile } = await import("./index.ts");
	assert.equal(
		shouldDeferActiveRolloutFile({ nowMs: 1000, quietMs: 100, mtimeMs: 901 }),
		true,
	);
	assert.equal(
		shouldDeferActiveRolloutFile({ nowMs: 1000, quietMs: 100, mtimeMs: 900 }),
		false,
	);
});

test("a changed body reference re-emits a session with an unchanged timestamp", async () => {
	const { shouldReemitThreadSession } = await import("./index.ts");
	const thread = { id: "synthetic-thread", updated_at: 8 } as Parameters<
		typeof shouldReemitThreadSession
	>[0];
	const prior = { updated_at: 8, message_count: 0, function_call_count: 0 };
	assert.equal(shouldReemitThreadSession(thread, undefined, prior), false);
	assert.equal(shouldReemitThreadSession(thread, undefined, prior, true), true);
});

test("cursor records size_bytes == committed offset, NOT the larger raw stat size (active-append safety)", async () => {
	// The hazard: the file is larger on disk than the bytes the parse committed
	// (a partial trailing line, or growth during the parse). The cursor MUST
	// record `size_bytes = offset_bytes = committedOffset`, never the raw stat
	// size — otherwise the next run could see `sizeBytes === cursor.size_bytes`
	// for a file with an uncommitted tail and SKIP it, losing data. We force the
	// two to differ by ending the file mid-line (raw size > committed offset).
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-inv-"));
	const completePrefix = jsonl([sessionMetaLine(), messageLine("committed")]);
	const partialTail = messageLine("uncommitted partial"); // no trailing newline
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`,
		completePrefix + partialTail,
	);
	const rawSize = Buffer.byteLength(completePrefix + partialTail);
	const committed = Buffer.byteLength(completePrefix);

	const run = await runCodex({ codexHome, streams: ["messages"] });
	assert.equal(run.exitCode, 0);
	const cursor = rolloutStateCursor(run.messages).file_cursors?.[SESSION_ID];
	assert.ok(cursor, "cursor written");
	assert.ok(
		rawSize > committed,
		"fixture genuinely has an uncommitted tail (raw size > committed)",
	);
	assert.equal(
		cursor.offset_bytes,
		committed,
		"committed offset stops at the last complete line",
	);
	assert.equal(
		cursor.size_bytes,
		committed,
		"size_bytes is the committed offset, NOT the larger raw stat size",
	);
	assert.notEqual(
		cursor.size_bytes,
		rawSize,
		"size_bytes must not record the uncommitted raw size",
	);
});

test("a trailing partial line (no final newline) is NOT committed and is parsed once completed", async () => {
	// Models an in-flight append landing exactly during the scan: the file ends
	// mid-line. The connector must commit only the complete prefix (so the partial
	// line is never emitted half-formed) and pick up the line once the writer
	// finishes it — without re-emitting the already-committed prefix.
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-append-partial-"));
	const fileName = `rollout-2026-04-15T12-26-06-${SESSION_ID}.jsonl`;
	const completePrefix = jsonl([
		sessionMetaLine(),
		messageLine("committed line"),
	]);
	// Append a partial (newline-less) next line — an in-flight write.
	const partial = messageLine("half-written line"); // no trailing "\n"
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		fileName,
		completePrefix + partial,
	);

	const run1 = await runCodex({ codexHome, streams: ["messages"] });
	assert.equal(run1.exitCode, 0);
	const run1Msgs = recordsFor(run1.messages, "messages").map(
		(r) => r.data.content,
	);
	assert.deepEqual(
		run1Msgs,
		["committed line"],
		"only the newline-terminated line is committed; the partial is held back",
	);
	const cursor1 = rolloutStateCursor(run1.messages).file_cursors?.[SESSION_ID];
	assert.ok(cursor1, "cursor written");
	assert.equal(
		cursor1.offset_bytes,
		Buffer.byteLength(completePrefix),
		"committed offset stops at the last complete line",
	);

	// The writer finishes the line (adds the terminator). Next run tails ONLY the
	// now-complete line — not the already-committed prefix.
	await appendFile(path, "\n");
	const run2 = await runCodex({
		codexHome,
		streams: ["messages"],
		state: { messages: rolloutStateCursor(run1.messages) },
	});
	assert.equal(run2.exitCode, 0);
	const run2Msgs = recordsFor(run2.messages, "messages").map(
		(r) => r.data.content,
	);
	assert.deepEqual(
		run2Msgs,
		["half-written line"],
		"the completed line is emitted once; the prefix is not re-emitted",
	);
});

test("malformed early rollout loses only its bad line and preserves later-file order and replay keys", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-malformed-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	const laterId = "019d922d-c38b-7e11-ae99-9187af386149";
	const prefix = jsonl([sessionMetaLine(), "", messageLine("before 🌍")]);
	const badPath = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		`${prefix}{bad json}\n${messageLine("after")}\n`,
	);
	await writeRollout(
		codexHome,
		join("2026", "04", "16"),
		`rollout-2026-04-16T00-00-00-${laterId}.jsonl`,
		jsonl([sessionMetaLine(laterId), messageLine("later file")]),
	);
	const streams = ["messages"];
	const first = await runCodex({ codexHome, streams });
	assert.equal(first.exitCode, 0);
	const messages = recordsFor(first.messages, "messages");
	assert.deepEqual(
		messages.map((record) => record.data.id),
		[`${SESSION_ID}:2`, `${SESSION_ID}:4`, `${laterId}:2`],
	);
	const gaps = gapsFor(first.messages, "malformed_jsonl_line");
	assert.equal(gaps.length, 1);
	assert.deepEqual(gaps[0]?.diagnostics, {
		path: badPath,
		line_number: 4,
		byte_offset: Buffer.byteLength(prefix),
		reason: "malformed_jsonl_line",
	});
	const state = rolloutStateCursor(first.messages);
	assert.deepEqual(state.file_cursors?.[SESSION_ID]?.jsonl_gaps, [
		gaps[0]?.diagnostics,
	]);

	await appendFile(badPath, "\n");
	const deferred = await runCodex({
		codexHome,
		streams,
		quietMs: "86400000",
		state: { messages: state },
	});
	assert.deepEqual(
		gapsFor(deferred.messages, "malformed_jsonl_line").map(
			(gap) => gap.diagnostics,
		),
		[gaps[0]?.diagnostics],
	);
	const next = await runCodex({
		codexHome,
		streams,
		state: { messages: state },
	});
	assert.equal(recordsFor(next.messages, "messages").length, 0);
	assert.equal(gapsFor(next.messages, "malformed_jsonl_line").length, 1);
	await appendFile(badPath, `${messageLine("appended")}\n`);
	const appended = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(next.messages) },
	});
	assert.deepEqual(
		recordsFor(appended.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:5`],
	);
	const replay = await runCodex({ codexHome, streams });
	assert.deepEqual(
		recordsFor(replay.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:2`, `${SESSION_ID}:4`, `${SESSION_ID}:5`, `${laterId}:2`],
	);
});

test("unterminated rollout tail is declared, does not block later files, and is recovered once completed", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-tail-gap-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	const laterId = "019d922d-c38b-7e11-ae99-9187af386149";
	const prefix = jsonl([sessionMetaLine(), messageLine("before")]);
	const tail = messageLine("completed later");
	const split = Math.floor(tail.length / 2);
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		prefix + tail.slice(0, split),
	);
	await writeRollout(
		codexHome,
		join("2026", "04", "16"),
		`rollout-2026-04-16T00-00-00-${laterId}.jsonl`,
		jsonl([sessionMetaLine(laterId), messageLine("later file")]),
	);
	const streams = ["messages"];
	const first = await runCodex({ codexHome, streams });
	assert.deepEqual(
		recordsFor(first.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:2`, `${laterId}:2`],
	);
	const expectedGap = {
		path,
		line_number: 3,
		byte_offset: Buffer.byteLength(prefix),
		reason: "truncated_jsonl_tail",
	};
	const cursor = rolloutStateCursor(first.messages);
	assert.deepEqual(cursor.file_cursors?.[SESSION_ID]?.jsonl_gaps, [
		expectedGap,
	]);
	assert.equal(
		cursor.file_cursors?.[SESSION_ID]?.offset_bytes,
		Buffer.byteLength(prefix),
	);
	const second = await runCodex({
		codexHome,
		streams,
		state: { messages: cursor },
	});
	assert.equal(recordsFor(second.messages, "messages").length, 0);
	assert.deepEqual(
		gapsFor(second.messages, "truncated_jsonl_tail").map(
			(gap) => gap.diagnostics,
		),
		[expectedGap],
	);
	await appendFile(path, `${tail.slice(split)}\n`);
	const completed = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(second.messages) },
	});
	assert.deepEqual(
		recordsFor(completed.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:3`],
	);
	assert.deepEqual(
		rolloutStateCursor(completed.messages).file_cursors?.[SESSION_ID]
			?.jsonl_gaps,
		[],
	);
	assert.equal(gapsFor(completed.messages, "truncated_jsonl_tail").length, 0);
});

test("malformed initial metadata uses filename identity for later messages and calls", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-meta-gap-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		jsonl([
			"{damaged metadata}",
			messageLine("retained"),
			functionCallLine(CALL_A, "shell", "{}"),
		]),
	);
	const run = await runCodex({
		codexHome,
		streams: ["messages", "function_calls"],
	});
	assert.deepEqual(
		recordsFor(run.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:2`],
	);
	assert.equal(recordsFor(run.messages, "function_calls").length, 1);
	assert.equal(
		recordsFor(run.messages, "function_calls")[0]?.data.session_id,
		SESSION_ID,
	);
});

test("non-object JSONL records declare gaps and reserve stable keys through repair", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-non-object-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	const prefix = jsonl([sessionMetaLine(), messageLine("before")]);
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		`${prefix}null\n${messageLine("after")}\nfalse\n0\n""\n42\n"text"\n[]\n`,
	);
	const streams = ["messages"];
	const first = await runCodex({ codexHome, streams });
	assert.deepEqual(
		recordsFor(first.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:2`, `${SESSION_ID}:4`],
	);
	assert.equal(gapsFor(first.messages, "non_object_jsonl_record").length, 7);
	assert.deepEqual(
		gapsFor(first.messages, "non_object_jsonl_record")[0]?.diagnostics,
		{
			path,
			line_number: 3,
			byte_offset: Buffer.byteLength(prefix),
			reason: "non_object_jsonl_record",
		},
	);
	const state = rolloutStateCursor(first.messages);
	assert.equal(state.file_cursors?.[SESSION_ID]?.jsonl_gaps?.length, 7);
	await writeFile(
		path,
		`${prefix}${messageLine("repaired")}\n${messageLine("after")}\n`,
	);
	const repaired = await runCodex({
		codexHome,
		streams,
		state: { messages: state },
	});
	assert.deepEqual(
		recordsFor(repaired.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:2`, `${SESSION_ID}:3`, `${SESSION_ID}:4`],
	);
	const replay = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(repaired.messages) },
	});
	assert.equal(recordsFor(replay.messages, "messages").length, 0);
});

test("unreadable rollout reports a durable file gap and retries while later files continue", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-read-gap-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	const laterId = "019d922d-c38b-7e11-ae99-9187af386149";
	const path = join(
		codexHome,
		"sessions",
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
	);
	await mkdir(path, { recursive: true });
	await writeRollout(
		codexHome,
		join("2026", "04", "16"),
		`rollout-2026-04-16T00-00-00-${laterId}.jsonl`,
		jsonl([sessionMetaLine(laterId), messageLine("later")]),
	);
	const streams = ["messages"];
	const first = await runCodex({ codexHome, streams });
	assert.deepEqual(
		recordsFor(first.messages, "messages").map((record) => record.data.id),
		[`${laterId}:2`],
	);
	const gaps = gapsFor(first.messages, "rollout_source_read_error");
	assert.equal(gaps.length, 1);
	const state = rolloutStateCursor(first.messages);
	assert.equal(state.file_cursors?.[SESSION_ID], undefined);
	assert.deepEqual(state.source_gaps?.[path], gaps[0]?.diagnostics);
	await rm(path, { recursive: true });
	await writeFile(path, jsonl([sessionMetaLine(), messageLine("recovered")]));
	const recovered = await runCodex({
		codexHome,
		streams,
		state: { messages: state },
	});
	assert.deepEqual(
		recordsFor(recovered.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:2`],
	);
	assert.deepEqual(rolloutStateCursor(recovered.messages).source_gaps, {});
});

test("permission-denied rollout retains its cursor and gap through retries and quiet deferral", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-permission-gap-"));
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		jsonl([sessionMetaLine(), messageLine("before")]),
	);
	t.after(async () => {
		await chmod(path, 0o600);
		await rm(codexHome, { recursive: true, force: true });
	});
	const streams = ["messages"];
	const first = await runCodex({ codexHome, streams });
	const initial = rolloutStateCursor(first.messages);
	await appendFile(path, `${messageLine("appended")}\n`);
	await chmod(path, 0o000);
	const laterId = "019d922d-c38b-7e11-ae99-9187af386149";
	await writeRollout(
		codexHome,
		join("2026", "04", "16"),
		`rollout-2026-04-16T00-00-00-${laterId}.jsonl`,
		jsonl([sessionMetaLine(laterId), messageLine("later")]),
	);
	const denied = await runCodex({
		codexHome,
		streams,
		state: { messages: initial },
	});
	assert.deepEqual(
		recordsFor(denied.messages, "messages").map((record) => record.data.id),
		[`${laterId}:2`],
	);
	const deniedState = rolloutStateCursor(denied.messages);
	assert.deepEqual(
		deniedState.file_cursors?.[SESSION_ID],
		initial.file_cursors?.[SESSION_ID],
	);
	assert.equal(deniedState.file_mtimes?.[path], undefined);
	assert.deepEqual(
		gapsFor(denied.messages, "rollout_source_read_error")[0]?.diagnostics,
		{ path, reason: "rollout_source_read_error", error_code: "EACCES" },
	);
	const retry = await runCodex({
		codexHome,
		streams,
		state: { messages: deniedState },
	});
	assert.equal(gapsFor(retry.messages, "rollout_source_read_error").length, 1);
	await chmod(path, 0o600);
	const deferred = await runCodex({
		codexHome,
		streams,
		quietMs: "86400000",
		state: { messages: rolloutStateCursor(retry.messages) },
	});
	assert.equal(
		gapsFor(deferred.messages, "rollout_source_read_error").length,
		1,
	);
	const recovered = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(deferred.messages) },
	});
	assert.deepEqual(
		recordsFor(recovered.messages, "messages").map((record) => record.data.id),
		[`${SESSION_ID}:3`],
	);
	assert.deepEqual(rolloutStateCursor(recovered.messages).source_gaps, {});
});

test("rollout scanner propagates emission failures even when they have filesystem-like codes", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-transport-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		jsonl([sessionMetaLine(), messageLine("before")]),
	);
	const transportError = Object.assign(new Error("transport failed"), {
		code: "EIO",
	});
	await assert.rejects(
		scanRollouts({
			activeQuietMs: 0,
			emitRecord: () => {
				throw transportError;
			},
			fileCursors: {},
			fileMtimes: {},
			newFileCursors: {},
			newMtimes: {},
			requested: new Map([["messages", { name: "messages" }]]),
			roots: [{ baseDir: join(codexHome, "sessions"), label: "sessions" }],
			rolloutAggregates: new Map(),
			scanStartedAtMs: Date.now(),
			seenCursorKeysThisScan: new Set(),
			sourceGaps: {},
		}),
		(error: unknown) => error === transportError,
	);
});

test("directory denial retains Codex line gaps through unchanged recovery until repair", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-directory-gap-"));
	const dayDir = join(codexHome, "sessions", OLD_DATE_DIR);
	const rootDir = join(codexHome, "sessions");
	const hiddenRoot = join(codexHome, "hidden-sessions");
	t.after(async () => {
		await rename(hiddenRoot, rootDir).catch(() => undefined);
		await chmod(rootDir, 0o700);
		await chmod(dayDir, 0o700);
		await rm(codexHome, { recursive: true, force: true });
	});
	const prefix = jsonl([sessionMetaLine(), messageLine("before")]);
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		`rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`,
		`${prefix}{bad}\n${messageLine("after")}\n`,
	);
	const streams = ["messages"];
	const baseline = await runCodex({ codexHome, streams });
	const baselineState = rolloutStateCursor(baseline.messages);
	const saved = baselineState.file_cursors?.[SESSION_ID];
	assert.ok(saved);
	assert.equal(saved?.jsonl_gaps?.length, 1);
	// Production predecessors used absolute-path keys; repair must replace that
	// evidence instead of leaving a permanently gapped alias beside the UUID.
	baselineState.file_cursors = { [path]: saved };
	await chmod(dayDir, 0o000);
	const laterId = "019d922d-c38b-7e11-ae99-9187af386149";
	await writeRollout(
		codexHome,
		join("2026", "04", "16"),
		`rollout-2026-04-16T00-00-00-${laterId}.jsonl`,
		jsonl([sessionMetaLine(laterId), messageLine("later")]),
	);
	const denied = await runCodex({
		codexHome,
		streams,
		state: { messages: baselineState },
	});
	assert.deepEqual(
		rolloutStateCursor(denied.messages).file_cursors?.[SESSION_ID],
		saved,
	);
	assert.equal(gapsFor(denied.messages, "malformed_jsonl_line").length, 1);
	assert.deepEqual(
		gapsFor(denied.messages, "malformed_jsonl_line")[0]?.diagnostics,
		saved?.jsonl_gaps?.[0],
	);

	assert.equal(gapsFor(denied.messages, "rollout_source_read_error").length, 1);
	assert.deepEqual(
		recordsFor(denied.messages, "messages").map((record) => record.data.id),
		[`${laterId}:2`],
	);
	const deniedAgain = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(denied.messages) },
	});
	assert.equal(gapsFor(deniedAgain.messages, "malformed_jsonl_line").length, 1);
	await chmod(dayDir, 0o700);
	const restored = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(deniedAgain.messages) },
	});
	assert.deepEqual(
		rolloutStateCursor(restored.messages).file_cursors?.[SESSION_ID],
		saved,
	);
	assert.equal(gapsFor(restored.messages, "malformed_jsonl_line").length, 1);
	assert.deepEqual(
		gapsFor(restored.messages, "malformed_jsonl_line")[0]?.diagnostics,
		saved?.jsonl_gaps?.[0],
	);

	assert.equal(
		gapsFor(restored.messages, "rollout_source_read_error").length,
		0,
	);
	const unchanged = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(restored.messages) },
	});
	assert.equal(gapsFor(unchanged.messages, "malformed_jsonl_line").length, 1);

	await rename(rootDir, hiddenRoot);
	const missing = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(unchanged.messages) },
	});
	assert.deepEqual(
		rolloutStateCursor(missing.messages).file_cursors?.[SESSION_ID],
		saved,
	);
	assert.equal(gapsFor(missing.messages, "malformed_jsonl_line").length, 1);
	assert.equal(
		rolloutStateCursor(missing.messages).file_cursors?.[laterId],
		undefined,
		"ungapped deleted cursors still prune",
	);
	await rename(hiddenRoot, rootDir);
	await chmod(rootDir, 0o000);
	const rootDenied = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(missing.messages) },
	});
	assert.deepEqual(
		rolloutStateCursor(rootDenied.messages).file_cursors?.[SESSION_ID],
		saved,
	);
	assert.equal(gapsFor(rootDenied.messages, "malformed_jsonl_line").length, 1);
	assert.equal(
		gapsFor(rootDenied.messages, "rollout_source_read_error").length,
		1,
	);
	await chmod(rootDir, 0o700);
	await appendFile(path, "\n");
	await chmod(path, 0o000);
	const fileDenied = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(rootDenied.messages) },
	});
	assert.deepEqual(
		rolloutStateCursor(fileDenied.messages).file_cursors?.[SESSION_ID],
		saved,
	);
	assert.equal(gapsFor(fileDenied.messages, "malformed_jsonl_line").length, 1);
	assert.equal(
		gapsFor(fileDenied.messages, "rollout_source_read_error").length,
		1,
	);
	await chmod(path, 0o600);
	await writeFile(
		path,
		`${prefix}${messageLine("repaired")}\n${messageLine("after")}\n`,
	);
	const repaired = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(fileDenied.messages) },
	});
	assert.deepEqual(
		rolloutStateCursor(repaired.messages).file_cursors?.[SESSION_ID]
			?.jsonl_gaps,
		[],
	);
	assert.equal(gapsFor(repaired.messages, "malformed_jsonl_line").length, 0);
	assert.equal(
		rolloutStateCursor(repaired.messages).file_cursors?.[path],
		undefined,
	);
});

test("Codex skips external and dangling rollout links and retains prior gaps", async (t) => {
	const codexHome = await mkdtemp(join(tmpdir(), "pdpp-codex-links-"));
	t.after(() => rm(codexHome, { recursive: true, force: true }));
	const file = `rollout-2026-04-15T00-00-00-${SESSION_ID}.jsonl`;
	const path = await writeRollout(
		codexHome,
		OLD_DATE_DIR,
		file,
		jsonl([sessionMetaLine(), "{bad}", messageLine("prior")]),
	);
	const streams = ["messages"];
	const baseline = await runCodex({ codexHome, streams });
	const saved = rolloutStateCursor(baseline.messages).file_cursors?.[
		SESSION_ID
	];
	const external = join(codexHome, "external.jsonl");
	await writeFile(
		external,
		jsonl([sessionMetaLine(), messageLine("EXTERNAL_SENTINEL")]),
	);
	await rm(path);
	await symlink(external, path);
	const dangling = join(
		codexHome,
		"sessions",
		OLD_DATE_DIR,
		"rollout-dangling.jsonl",
	);
	await symlink("missing.jsonl", dangling);
	const externalDay = join(codexHome, "external-day");
	await mkdir(externalDay);
	await writeFile(
		join(externalDay, file),
		jsonl([sessionMetaLine(), messageLine("DIRECTORY_SENTINEL")]),
	);
	const linkedDay = join(codexHome, "sessions", "2026", "04", "16");
	await symlink(externalDay, linkedDay);
	const healthyId = "019d922d-c38b-7e11-ae99-9187af386149";
	await writeRollout(
		codexHome,
		join("2026", "04", "17"),
		`rollout-${healthyId}.jsonl`,
		jsonl([sessionMetaLine(healthyId), messageLine("healthy")]),
	);
	const first = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(baseline.messages) },
	});
	assert.deepEqual(
		recordsFor(first.messages, "messages").map((record) => record.data.id),
		[`${healthyId}:2`],
	);
	const check = (messages: EmittedMessage[]) => {
		const links = gapsFor(messages, "symlink_skipped");
		assert.equal(links.length, 3);
		assert.deepEqual(
			links
				.map((gap) => gap.diagnostics)
				.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
			[
				{ path, target_path: external },
				{
					path: dangling,
					target_path: join(
						codexHome,
						"sessions",
						OLD_DATE_DIR,
						"missing.jsonl",
					),
				},
				{ path: linkedDay, target_path: externalDay },
			].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
		);
		assert.deepEqual(
			rolloutStateCursor(messages).file_cursors?.[SESSION_ID],
			saved,
		);
		assert.equal(gapsFor(messages, "malformed_jsonl_line").length, 1);
	};
	check(first.messages);
	const repeated = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(first.messages) },
	});
	check(repeated.messages);
	assert.equal(recordsFor(repeated.messages, "messages").length, 0);
	const scoped = await runCodex({
		codexHome,
		streams,
		sourceRoots: [join(codexHome, "sessions", "2026", "04", "17")],
	});
	assert.equal(gapsFor(scoped.messages, "symlink_skipped").length, 0);
	assert.deepEqual(
		recordsFor(scoped.messages, "messages").map((record) => record.data.id),
		[`${healthyId}:2`],
	);
	const root = join(codexHome, "sessions");
	await rename(root, join(codexHome, "saved-sessions"));
	await symlink(join(codexHome, "saved-sessions"), root);
	const rootLinked = await runCodex({
		codexHome,
		streams,
		state: { messages: rolloutStateCursor(repeated.messages) },
	});
	assert.equal(recordsFor(rootLinked.messages, "messages").length, 0);
	assert.deepEqual(
		gapsFor(rootLinked.messages, "symlink_skipped").map(
			(gap) => gap.diagnostics,
		),
		[{ path: root, target_path: join(codexHome, "saved-sessions") }],
	);
	assert.deepEqual(
		rolloutStateCursor(rootLinked.messages).file_cursors,
		rolloutStateCursor(repeated.messages).file_cursors,
	);
	assert.equal(gapsFor(rootLinked.messages, "malformed_jsonl_line").length, 1);
	await rm(root);
	await symlink(external, root);
	const fileRoot = await runCodex({ codexHome, streams });
	assert.equal(gapsFor(fileRoot.messages, "symlink_skipped").length, 1);
	assert.equal(recordsFor(fileRoot.messages, "messages").length, 0);
	await rm(root);
	await symlink("missing-root", root);
	const danglingRoot = await runCodex({ codexHome, streams });
	assert.deepEqual(
		gapsFor(danglingRoot.messages, "symlink_skipped").map(
			(gap) => gap.diagnostics,
		),
		[{ path: root, target_path: join(codexHome, "missing-root") }],
	);
	assert.equal(recordsFor(danglingRoot.messages, "messages").length, 0);
});
