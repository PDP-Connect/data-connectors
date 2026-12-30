// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	appendFile,
	chmod,
	mkdir,
	mkdtemp,
	open,
	readFile,
	rename,
	rm,
	symlink,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { runCollectorConnector } from "@pdpp/collector-runtime";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { resolveExecutionRoot } from "../../packages/polyfill-connectors/src/execution-root.ts";
import { scanLocalJsonl } from "../../packages/polyfill-connectors/src/local-jsonl-cursor.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { makeLocalJsonlTelemetry, scanChildSource } from "./index.ts";

const tempDirs: string[] = [];
const ENTRYPOINT = connectorEntrypoint("claude_code");

after(async () => {
	await Promise.all(
		tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
	);
});

async function createTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const IDS: Record<string, string> = {
	"other-1": "00000000-0000-4000-8000-000000000008",
	"other-2": "00000000-0000-4000-8000-000000000009",
	partial: "00000000-0000-4000-8000-000000000005",
	"sub-1": "00000000-0000-4000-8000-000000000002",
	"sub-later": "00000000-0000-4000-8000-000000000007",
	"sub-new": "00000000-0000-4000-8000-000000000006",
	"top-1": "00000000-0000-4000-8000-000000000001",
	"top-2": "00000000-0000-4000-8000-000000000003",
	"top-3": "00000000-0000-4000-8000-000000000004",
	"top-4": "00000000-0000-4000-8000-000000000010",
};

function transcriptLine(
	id: string,
	timestamp: string,
	extra: Record<string, unknown> = {},
): string {
	return JSON.stringify({
		message: { content: "x" },
		isSidechain: false,
		sessionId: SESSION_ID,
		timestamp: timestamp.replace("Z", ".000Z"),
		type: "user",
		uuid: IDS[id] ?? id,
		...extra,
	});
}

async function makeSource(): Promise<{
	claudeHome: string;
	projects: string;
	top: string;
	subagent: string;
}> {
	const claudeHome = await createTempDir("pdpp-claude-incremental-");
	const projects = join(claudeHome, "projects");
	const project = join(projects, "-tmp-incremental");
	const top = join(project, `${SESSION_ID}.jsonl`);
	const subagent = join(project, SESSION_ID, "subagents", "worker.jsonl");
	await mkdir(join(project, SESSION_ID, "subagents"), { recursive: true });
	await writeFile(
		top,
		`${transcriptLine("top-1", "2026-07-21T00:00:00Z", { padding: "x".repeat(70_000) })}\n`,
	);
	await writeFile(
		subagent,
		`${transcriptLine("sub-1", "2026-07-21T00:01:00Z", { sessionId: "wrong-sidechain" })}\n`,
	);
	return { claudeHome, projects, subagent, top };
}

async function makeAttachmentSource(): Promise<{
	claudeHome: string;
	projects: string;
	subagent: string;
	toolResult: string;
	top: string;
}> {
	const source = await makeSource();
	const toolResults = join(
		source.projects,
		"-tmp-incremental",
		SESSION_ID,
		"tool-results",
	);
	await mkdir(toolResults, { recursive: true });
	const toolResult = join(toolResults, "result-1.txt");
	await writeFile(toolResult, "tool result body\n");
	return { ...source, toolResult };
}

async function run(input: {
	claudeHome: string;
	projects: string;
	state?: Record<string, unknown>;
	streams?: string[];
	since?: string;
	resources?: string[];
	env?: Record<string, string>;
}) {
	const result = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: ENTRYPOINT,
		env: {
			CLAUDE_CODE_HOME: input.claudeHome,
			CLAUDE_CODE_PROJECTS_DIR: input.projects,
			...input.env,
		},
		start: {
			scope: {
				streams: (input.streams ?? ["sessions", "messages"]).map((name) => ({
					name,
					...(input.since ? { time_range: { since: input.since } } : {}),
					...(input.resources ? { resources: input.resources } : {}),
				})),
			},
			...(input.state ? { state: input.state } : {}),
			type: "START",
		},
	});
	assert.equal(result.code, 0, result.stderr);
	const states = Object.fromEntries(
		result.messages
			.filter(
				(message): message is Extract<EmittedMessage, { type: "STATE" }> =>
					message.type === "STATE",
			)
			.map((message) => [message.stream, message.cursor]),
	);
	const records = result.messages.filter(
		(message): message is Extract<EmittedMessage, { type: "RECORD" }> =>
			message.type === "RECORD",
	);
	return {
		code: result.code,
		messages: result.messages,
		records,
		stderr: result.stderr,
		states,
	};
}

async function scanLines(
	path: string,
	prior?: Awaited<ReturnType<typeof scanLocalJsonl>>["cursor"],
) {
	const lines: string[] = [];
	const result = await scanLocalJsonl({
		path,
		prior,
		onLine: (line) => {
			lines.push(line.toString("utf8"));
			return Promise.resolve();
		},
	});
	return { lines, result };
}

test("M1: unchanged rich cursor fast-skips without a transcript replay", async () => {
	const source = await makeSource();
	const first = await run(source);
	const second = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	assert.equal(second.records.length, 0);
});

test("a date-only limit is described without claiming selected folders", async () => {
	const source = await makeSource();
	const result = await run({ ...source, since: "2000-01-01T00:00:00.000Z" });
	const texts = result.messages.flatMap((message) =>
		message.type === "PROGRESS" ? [message.message] : [],
	);
	assert.ok(
		texts.includes(
			"Limiting the Claude Code scan to your selected date range or folders",
		),
		String(texts),
	);
	assertUserFacingProgress(result.messages);
});

test("M2: an mtime-only touch verifies the prefix and emits no transcript record", async () => {
	const source = await makeSource();
	const first = await run(source);
	await utimes(
		source.top,
		new Date(Date.now() + 20_000),
		new Date(Date.now() + 20_000),
	);
	const touched = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	assert.equal(touched.records.length, 0);
});

test("M3: a complete append emits only the suffix", async () => {
	const source = await makeSource();
	const first = await run(source);
	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const appended = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	assert.deepEqual(
		appended.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id),
		[IDS["top-2"]],
	);
});

test("M4: a committed-prefix mutation beyond 64 KiB rebuilds", async () => {
	const root = await createTempDir("pdpp-m4-");
	const path = join(root, "events.jsonl");
	await writeFile(
		path,
		`${JSON.stringify({ id: "one", padding: "x".repeat(70_000) })}\n`,
	);
	const first = await scanLines(path);
	const bytes = await readFile(path, "utf8");
	await writeFile(path, `${bytes.slice(0, 66_000)}y${bytes.slice(66_001)}`);
	assert.equal(
		(await scanLines(path, first.result.cursor)).result.decision.kind,
		"rebuild",
	);
});

test("M5: a same-size committed-prefix rewrite rebuilds", async () => {
	const root = await createTempDir("pdpp-m5-");
	const path = join(root, "events.jsonl");
	await writeFile(path, '{"id":"one"}\n');
	const first = await scanLines(path);
	await writeFile(path, '{"id":"two"}\n');
	assert.equal(
		(await scanLines(path, first.result.cursor)).result.decision.kind,
		"rebuild",
	);
});

test("M6: replacement with a matching prefix tails only the replacement suffix", async () => {
	const root = await createTempDir("pdpp-m6-");
	const path = join(root, "events.jsonl");
	await writeFile(path, '{"id":"one"}\n');
	const first = await scanLines(path);
	const replacement = `${path}.replacement`;
	await writeFile(replacement, '{"id":"one"}\n{"id":"two"}\n');
	await rename(replacement, path);
	assert.deepEqual((await scanLines(path, first.result.cursor)).lines, [
		'{"id":"two"}',
	]);
});

test("M7: truncation rebuilds from the current source", async () => {
	const root = await createTempDir("pdpp-m7-");
	const path = join(root, "events.jsonl");
	await writeFile(path, '{"id":"one"}\n');
	const first = await scanLines(path);
	await truncate(path, 0);
	await writeFile(path, '{"id":"new"}\n');
	assert.deepEqual((await scanLines(path, first.result.cursor)).lines, [
		'{"id":"new"}',
	]);
});

test("M8: an unterminated line is not committed until its LF arrives", async () => {
	const root = await createTempDir("pdpp-m8-");
	const path = join(root, "events.jsonl");
	await writeFile(path, '{"id":"partial');
	const first = await scanLines(path);
	assert.equal(first.result.cursor.committed_offset_bytes, 0);
	await writeFile(path, '{"id":"partial"}\n');
	assert.deepEqual((await scanLines(path, first.result.cursor)).lines, [
		'{"id":"partial"}',
	]);
});

test("malformed middle line preserves later records and durable gap on rerun", async () => {
	const source = await makeSource();
	const prefix = `${transcriptLine("top-1", "2026-07-21T00:00:00Z")}\n`;
	await writeFile(
		source.top,
		`${prefix}not-json\nnull\nfalse\n0\n""\n${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const laterSession = "22222222-2222-4222-8222-222222222222";
	await writeFile(
		join(source.projects, "-tmp-incremental", `${laterSession}.jsonl`),
		`${transcriptLine("top-3", "2026-07-21T00:03:00Z", { sessionId: laterSession })}\n`,
	);
	const first = await run(source);
	assert.deepEqual(
		first.records
			.filter((r) => r.stream === "sessions")
			.map((r) => r.data.id)
			.sort(),
		[SESSION_ID, laterSession, "worker"].sort(),
	);
	assert.deepEqual(
		first.records
			.filter((r) => r.stream === "messages")
			.map((r) => r.data.id)
			.sort(),
		[IDS["top-1"], IDS["top-2"], IDS["top-3"], IDS["sub-1"]].sort(),
	);
	const gaps = first.messages.filter(
		(m) => m.type === "SKIP_RESULT" && m.stream === "messages",
	);
	assert.equal(gaps.length, 5);
	assert.ok(gaps[0]?.type === "SKIP_RESULT");
	assert.deepEqual(gaps[0].diagnostics, {
		path: source.top,
		line_number: 2,
		byte_offset: Buffer.byteLength(prefix),
		reason: "malformed_jsonl_line",
	});
	const second = await run({ ...source, state: first.states });
	assert.equal(second.records.length, 0);
	assert.equal(
		second.messages.filter(
			(m) => m.type === "SKIP_RESULT" && m.stream === "messages",
		).length,
		5,
	);
});

test("M9: malformed LF-terminated JSON reports a durable gap and advances its accounted boundary", async () => {
	const source = await makeSource();
	const first = await run(source);
	const original = await readFile(source.top, "utf8");
	await writeFile(source.top, `${original}not-json\n`);
	const malformed = await run({ ...source, state: first.states });
	assert.equal(malformed.records.length, 0);
	assert.equal(
		malformed.messages.filter((message) => message.type === "SKIP_RESULT")
			.length,
		2,
	);
	for (const stream of ["messages", "sessions"]) {
		const cursor = malformed.states[stream] as {
			file_cursors: Record<
				string,
				{ committed_offset_bytes: number; jsonl_gaps: unknown[] }
			>;
		};
		const fileCursor = cursor.file_cursors[source.top];
		assert.ok(fileCursor);
		assert.equal(
			fileCursor.committed_offset_bytes,
			Buffer.byteLength(`${original}not-json\n`),
		);
		assert.equal(fileCursor.jsonl_gaps.length, 1);
	}
});

test("M10: a tail without sessionId inherits saved parser continuation", async () => {
	const source = await makeSource();
	const first = await run(source);
	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}${transcriptLine("top-2", "2026-07-21T00:02:00Z", { sessionId: undefined })}\n`,
	);
	const appended = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	assert.equal(
		appended.records.find((record) => record.stream === "messages")?.data
			.session_id,
		SESSION_ID,
	);
});

test("M11: one changed contributor retains its unchanged contributor in the aggregate", async () => {
	const source = await makeSource();
	const first = await run(source);
	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const appended = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	assert.equal(
		appended.records.find(
			(record) => record.stream === "sessions" && record.data.id === SESSION_ID,
		)?.data.message_count,
		2,
		"the top-level session's own accumulator only counts its own two lines; the subagent's line lives on its own session record",
	);
});

test("M12: rewriting one of two contributors rebuilds the aggregate to the clean full fold", async () => {
	const source = await makeSource();
	const first = await run(source);
	const rewritten = (await readFile(source.top, "utf8")).replace(
		"x".repeat(70_000),
		"y".repeat(70_000),
	);
	await writeFile(source.top, rewritten);
	const incremental = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	const full = await run({ ...source, streams: ["sessions"] });
	assert.deepEqual(
		(
			incremental.states.sessions as {
				session_aggregates: Record<string, unknown>;
			}
		).session_aggregates,
		(full.states.sessions as { session_aggregates: Record<string, unknown> })
			.session_aggregates,
	);
});

test("M13: a new contributor for an existing session folds into the existing aggregate", async () => {
	const source = await makeSource();
	const first = await run(source);
	const later = join(
		source.projects,
		"-tmp-incremental",
		SESSION_ID,
		"subagents",
		"later.jsonl",
	);
	await writeFile(
		later,
		`${transcriptLine("sub-later", "2026-07-21T00:05:00Z")}\n`,
	);
	const changed = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	assert.equal(
		changed.records.find(
			(record) => record.stream === "sessions" && record.data.id === "later",
		)?.data.message_count,
		1,
		"a new subagent file is its own session, keyed by its own basename",
	);
	assert.equal(
		changed.records.find(
			(record) => record.stream === "sessions" && record.data.id === "later",
		)?.data.parent_session_id,
		SESSION_ID,
	);
});

test("M15: concurrent rewrite plus growth rejects the scan and a retry rebuilds", async () => {
	const root = await createTempDir("pdpp-m15-");
	const path = join(root, "events.jsonl");
	await writeFile(path, '{"id":"one"}\n');
	await assert.rejects(
		scanLocalJsonl({
			path,
			prior: undefined,
			onLine: async () => {
				await writeFile(path, '{"id":"rewritten"}\n{"id":"grown"}\n');
			},
		}),
		/committed prefix changed/,
	);
	assert.deepEqual((await scanLines(path)).lines, [
		'{"id":"rewritten"}',
		'{"id":"grown"}',
	]);
});

test("M17: matching legacy mtimes establish rich state without transcript replay", async () => {
	const source = await makeSource();
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	const subMtime = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	const migrated = await run({
		...source,
		state: {
			messages: {
				file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
			},
			sessions: {
				file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
			},
		},
	});
	assert.deepEqual(recordIds(migrated.records, "messages"), []);
	assert.equal(
		(migrated.states.messages as { local_jsonl_cursor_version: number })
			.local_jsonl_cursor_version,
		7,
	);
});

test("M17 live legacy shape: 11,378 mtime entries baseline matching sources while replaying only 58 changed contributors", async () => {
	// Payload-free reproduction of the preserved 11:43 checkpoint: both
	// stream maps have 11,378 mtime entries, no v1/file_cursors, and a small
	// changed subset. The 10,000 stable rows make an accidental all-source
	// migration replay conspicuous without carrying any real transcript data.
	const source = await makeSource();
	const stableRows = Array.from({ length: 10_000 }, (_value, index) =>
		transcriptLine(
			`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
			"2026-07-21T00:00:00Z",
		),
	);
	await writeFile(source.top, `${stableRows.join("\n")}\n`);
	const subagentsDir = join(
		source.projects,
		"-tmp-incremental",
		SESSION_ID,
		"subagents",
	);
	const changedSources = await Promise.all(
		Array.from({ length: 58 }, async (_value, index) => {
			const path = join(
				subagentsDir,
				`forensic-changed-${String(index).padStart(2, "0")}.jsonl`,
			);
			await writeFile(
				path,
				`${transcriptLine(`00000000-0000-4000-8000-${String(20_000 + index).padStart(12, "0")}`, "2026-07-21T00:01:00Z")}\n`,
			);
			return path;
		}),
	);
	const sourcePaths = [source.top, source.subagent, ...changedSources];
	const legacyMtimes: Record<string, number> = Object.fromEntries(
		Array.from({ length: 11_378 - sourcePaths.length }, (_value, index) => [
			`/forensic-only/${index}.jsonl`,
			0,
		]),
	);
	legacyMtimes[source.top] = (
		await (await import("node:fs/promises")).stat(source.top)
	).mtimeMs;
	legacyMtimes[source.subagent] = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	for (const path of changedSources) {
		legacyMtimes[path] = 0;
	}
	assert.equal(
		Object.keys(legacyMtimes).length,
		11_378,
		"fixture preserves the forensic legacy map count",
	);

	const migrated = await run({
		...source,
		state: {
			messages: { file_mtimes: legacyMtimes },
			sessions: { file_mtimes: structuredClone(legacyMtimes) },
		},
	});
	assert.equal(
		migrated.records.filter((record) => record.stream === "messages").length,
		58,
		"only mtime-mismatched sources replay; 10,001 matching rows establish cursors without records",
	);
	assert.equal(
		migrated.records.filter((record) => record.stream === "sessions").length,
		60,
		"a change time does not say that a summary was sent, so each is sent once",
	);
	for (const stream of ["messages", "sessions"] as const) {
		const cursor = migrated.states[stream] as {
			file_cursors: Record<string, { committed_offset_bytes: number }>;
			file_mtimes: Record<string, number>;
			local_jsonl_cursor_version: number;
		};
		assert.equal(
			cursor.local_jsonl_cursor_version,
			stream === "messages" ? 7 : 5,
			`${stream} writes its current cursor version`,
		);
		assert.equal(
			Object.keys(cursor.file_cursors).length,
			60,
			`${stream} cursorizes every current source`,
		);
		assert.equal(
			Object.keys(cursor.file_mtimes).length,
			0,
			`${stream} prunes absent legacy paths and repeats no position`,
		);
		assert.equal(
			cursor.file_cursors[source.top]?.committed_offset_bytes,
			(await (await import("node:fs/promises")).stat(source.top)).size,
		);
	}
	const noOp = await run({
		...source,
		state: {
			messages: migrated.states.messages,
			sessions: migrated.states.sessions,
		},
	});
	assert.equal(
		noOp.records.length,
		0,
		"the v1 checkpoint makes the next run a no-op",
	);
});

test("M18/B: stale messages evidence replays even when sessions evidence is current", async () => {
	const source = await makeSource();
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	const subMtime = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	const replayed = await run({
		...source,
		state: {
			messages: { file_mtimes: { [source.top]: 0, [source.subagent]: 0 } },
			sessions: {
				file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
			},
		},
	});
	assert.equal(
		replayed.records.filter((record) => record.stream === "messages").length,
		2,
	);
});

test("M17/A: sessions-only legacy evidence never baselines messages", async () => {
	const source = await makeSource();
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	const subMtime = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	const migrated = await run({
		...source,
		state: {
			sessions: {
				file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
			},
		},
	});
	assert.equal(
		migrated.records.filter((record) => record.stream === "messages").length,
		2,
		"a missing messages state replays its current sources",
	);
});

test("M17/C: messages-only legacy evidence never baselines sessions", async () => {
	const source = await makeSource();
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	const subMtime = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	const migrated = await run({
		...source,
		state: {
			messages: {
				file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
			},
		},
	});
	assert.equal(
		migrated.records.filter((record) => record.stream === "sessions").length,
		2,
		"a missing sessions state emits its complete current aggregate: the top-level session plus the subagent's own session",
	);
});

test("M16: restarting from the pre-STATE cursor replays a stable logical key", async () => {
	const source = await makeSource();
	const first = await run(source);
	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const prior = {
		messages: first.states.messages,
		sessions: first.states.sessions,
	};
	const interruptedAttempt = await run({ ...source, state: prior });
	const restart = await run({ ...source, state: prior });
	assert.deepEqual(
		restart.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.key),
		interruptedAttempt.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.key),
	);
});

test("rich state contains neither transcript content nor child-key ledgers", async () => {
	const source = await makeSource();
	const result = await run(source);
	const state = JSON.stringify({
		messages: result.states.messages,
		sessions: result.states.sessions,
	});
	assert.equal(state.includes("top-1"), false);
	assert.equal(state.includes("sub-1"), false);
	assert.equal(state.includes("x".repeat(70_000)), false);
	assert.equal(state.includes("hmac"), false);
});

test("M21: device-token changes do not alter rich cursor behavior", async () => {
	const source = await makeSource();
	const first = await run(source);
	const saved = process.env.PDPP_LOCAL_DEVICE_TOKEN;
	process.env.PDPP_LOCAL_DEVICE_TOKEN = "rotated-test-token";
	try {
		const second = await run({
			...source,
			state: {
				messages: first.states.messages,
				sessions: first.states.sessions,
			},
		});
		assert.equal(second.records.length, 0);
	} finally {
		if (saved === undefined) {
			delete process.env.PDPP_LOCAL_DEVICE_TOKEN;
		} else {
			process.env.PDPP_LOCAL_DEVICE_TOKEN = saved;
		}
	}
});

test("M22: sessions backfill independently without advancing the child cursor", async () => {
	const source = await makeSource();
	const first = await run(source);
	const sessionOnly = await run({
		...source,
		state: { messages: first.states.messages },
		streams: ["sessions"],
	});
	assert.ok(sessionOnly.states.sessions);
	assert.equal(sessionOnly.states.messages, undefined);
});

test("M23: fixed-seed append, rewrite, truncate, and rotation fold equals a clean full scan", async () => {
	const source = await makeSource();
	const first = await run(source);
	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const append = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	await truncate(source.subagent, 0);
	await writeFile(
		source.subagent,
		`${transcriptLine("sub-new", "2026-07-21T00:03:00Z")}\n`,
	);
	const truncated = await run({
		...source,
		state: {
			messages: append.states.messages,
			sessions: append.states.sessions,
		},
	});
	const replacement = `${source.subagent}.replacement`;
	await writeFile(
		replacement,
		`${await readFile(source.subagent, "utf8")}${transcriptLine("sub-later", "2026-07-21T00:04:00Z")}\n`,
	);
	await rename(replacement, source.subagent);
	const incremental = await run({
		...source,
		state: {
			messages: truncated.states.messages,
			sessions: truncated.states.sessions,
		},
	});
	const full = await run({ ...source, streams: ["sessions"] });
	assert.deepEqual(
		(
			incremental.states.sessions as {
				session_aggregates: Record<string, unknown>;
			}
		).session_aggregates,
		(full.states.sessions as { session_aggregates: Record<string, unknown> })
			.session_aggregates,
	);
});

test("incremental touch and append preserve parent-first session aggregation", async () => {
	const source = await makeSource();
	const first = await run(source);
	assert.equal(
		first.records.filter((record) => record.stream === "messages").length,
		2,
	);
	const state = {
		messages: first.states.messages,
		sessions: first.states.sessions,
	};

	const touchedAt = new Date(Date.now() + 20_000);
	await utimes(source.top, touchedAt, touchedAt);
	const touched = await run({ ...source, state });
	assert.equal(
		touched.records.length,
		0,
		"M1/M2: a touch emits no transcript records",
	);

	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}${transcriptLine("top-2", "2026-07-21T00:02:00Z", { sessionId: undefined })}\n`,
	);
	const appended = await run({
		...source,
		state: {
			messages: touched.states.messages,
			sessions: touched.states.sessions,
		},
	});
	const messages = appended.records.filter(
		(record) => record.stream === "messages",
	);
	assert.deepEqual(
		messages.map((record) => record.data.id),
		[IDS["top-2"]],
		"M3: only the appended child key emits",
	);
	assert.equal(
		messages[0]?.data.session_id,
		SESSION_ID,
		"M10: tail inherits the prior session id",
	);
	const session = appended.records.find(
		(record) => record.stream === "sessions" && record.data.id === SESSION_ID,
	);
	assert.equal(
		session?.data.message_count,
		2,
		"M11/M13: the top-level session's own aggregate keeps only its own top-level tail; the subagent's line lives on its own session",
	);
	assert.equal(session?.data.last_event_at, "2026-07-21T00:02:00.000Z");

	const sessionOnly = await run({
		...source,
		state: { messages: appended.states.messages },
		streams: ["sessions"],
	});
	assert.equal(
		sessionOnly.records.filter((record) => record.stream === "sessions").length,
		2,
		"M22: sessions backfill independently — the top-level session plus the subagent's own session",
	);
	assert.ok(sessionOnly.states.sessions);
});

test("source mutations, partial tails, and malformed terminated lines retain physical cursor safety", async () => {
	const source = await makeSource();
	const first = await run(source);
	const state = {
		messages: first.states.messages,
		sessions: first.states.sessions,
	};
	const original = await readFile(source.top, "utf8");
	await writeFile(
		source.top,
		`${original.replace("x", "y")}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const rewritten = await run({ ...source, state });
	assert.equal(
		rewritten.records.filter((record) => record.stream === "messages").length,
		2,
		"M4/M5: changed prefix rebuilds current file",
	);
	assert.equal(
		rewritten.records.find(
			(record) => record.stream === "sessions" && record.data.id === SESSION_ID,
		)?.data.message_count,
		2,
		"M12: rebuilt aggregate is complete for the top-level session's own two lines",
	);

	await writeFile(
		source.top,
		`${await readFile(source.top, "utf8")}{"message":{"content":"x"},"sessionId":"${SESSION_ID}","type":"user","uuid":"${IDS.partial}`,
	);
	const partial = await run({
		...source,
		state: {
			messages: rewritten.states.messages,
			sessions: rewritten.states.sessions,
		},
	});
	assert.equal(
		partial.records.length,
		0,
		"M8: unterminated JSONL does not emit",
	);

	// Completing the pending tail emits it even when the next line is malformed.
	const beforeMalformed = await readFile(source.top, "utf8");
	await writeFile(
		source.top,
		`${beforeMalformed}","isSidechain":false}\nnot-json\n`,
	);
	const malformedTail = await run({
		...source,
		state: {
			messages: partial.states.messages,
			sessions: partial.states.sessions,
		},
	});
	assert.equal(malformedTail.code, 0);
	assert.deepEqual(
		malformedTail.records
			.filter((r) => r.stream === "messages")
			.map((r) => r.data.id),
		[IDS.partial],
	);
	assert.ok(malformedTail.states.messages);

	// M8/M9 recovery: with the malformed line repaired at the source, the
	// previously-completed tail and the following line both emit exactly once.
	await writeFile(
		source.top,
		`${beforeMalformed}","isSidechain":false}\n${transcriptLine("top-3", "2026-07-21T00:03:00Z")}\n`,
	);
	const completed = await run({
		...source,
		state: {
			messages: partial.states.messages,
			sessions: partial.states.sessions,
		},
	});
	assert.deepEqual(
		completed.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id),
		[IDS.partial, IDS["top-3"]],
		"M8/M9: once the source is repaired, completed and following lines advance once",
	);

	await truncate(source.subagent, 0);
	await writeFile(
		source.subagent,
		`${transcriptLine("sub-new", "2026-07-21T00:04:00Z")}\n`,
	);
	const truncated = await run({
		...source,
		state: {
			messages: completed.states.messages,
			sessions: completed.states.sessions,
		},
	});
	assert.ok(
		truncated.records.some(
			(record) =>
				record.stream === "messages" && record.data.id === IDS["sub-new"],
		),
		"M7: truncation rebuilds",
	);
	const replacement = `${source.subagent}.replacement`;
	await writeFile(
		replacement,
		`${await readFile(source.subagent, "utf8")}${transcriptLine("sub-later", "2026-07-21T00:05:00Z")}\n`,
	);
	await rename(replacement, source.subagent);
	const rotated = await run({
		...source,
		state: {
			messages: truncated.states.messages,
			sessions: truncated.states.sessions,
		},
	});
	assert.deepEqual(
		rotated.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id),
		[IDS["sub-later"]],
		"M6: identical prefix replacement tails safely",
	);
});

test("legacy baseline migration writes bounded private rich state", async () => {
	const source = await makeSource();
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	const subMtime = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	const legacyState = {
		messages: {
			file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
		},
		sessions: {
			file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
		},
	};
	const migrated = await run({ ...source, state: legacyState });
	assert.deepEqual(
		recordIds(migrated.records, "messages"),
		[],
		"M17: matching legacy mtimes baseline without replay",
	);
	const childCursor = migrated.states.messages as {
		file_cursors?: Record<string, unknown>;
		local_jsonl_cursor_version?: number;
	};
	const sessionCursor = migrated.states.sessions as {
		file_cursors?: Record<string, unknown>;
		session_aggregates?: Record<string, unknown>;
	};
	assert.equal(childCursor.local_jsonl_cursor_version, 7);
	assert.equal(Object.keys(childCursor.file_cursors ?? {}).length, 2);
	assert.equal(
		Object.keys(sessionCursor.session_aggregates ?? {}).length,
		2,
		"the top-level session plus the subagent's own session",
	);
	const serialized = JSON.stringify(migrated.states.messages);
	assert.ok(
		!(serialized.includes("top-1") || serialized.includes("sub-1")),
		"M20: child state has no record keys or fingerprints",
	);
});

test("M20: ten thousand child rows retain constant per-file cursor state", async () => {
	const source = await makeSource();
	const rows = Array.from({ length: 10_000 }, (_, index) =>
		transcriptLine(
			`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
			"2026-07-21T00:00:00Z",
		),
	);
	await writeFile(source.top, `${rows.join("\n")}\n`);
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	const subMtime = (
		await (await import("node:fs/promises")).stat(source.subagent)
	).mtimeMs;
	const state = {
		messages: {
			file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
		},
		sessions: {
			file_mtimes: { [source.top]: topMtime, [source.subagent]: subMtime },
		},
	};
	const migrated = await run({ ...source, state });
	const child = migrated.states.messages as {
		file_cursors?: Record<string, unknown>;
	};
	assert.equal(Object.keys(child.file_cursors ?? {}).length, 2);
	assert.ok(
		JSON.stringify(child).length < 2000,
		"child STATE is O(files), not O(child records)",
	);
});

test("M19: corrupt rich session cursor rebuilds every contributor instead of doubling its aggregate", async () => {
	const source = await makeSource();
	const first = await run(source);
	const sessions = structuredClone(first.states.sessions) as {
		file_cursors: Record<string, { committed_prefix_sha256: string }>;
	};
	const topCursor = sessions.file_cursors[source.top];
	assert.ok(topCursor);
	topCursor.committed_prefix_sha256 = "not-a-sha256";
	const repaired = await run({
		...source,
		state: { messages: first.states.messages, sessions },
	});
	assert.equal(
		repaired.records.filter((record) => record.stream === "sessions").length,
		0,
		"same fold is not re-emitted",
	);
	assert.equal(
		(
			repaired.states.sessions as {
				session_aggregates: Record<string, { message_count: number }>;
			}
		).session_aggregates[SESSION_ID]?.message_count,
		1,
		"the top-level session's own accumulator only counts its own line; the subagent's line lives on its own session",
	);
});

test("partial rich session cursor state rebuilds all current contributors", async () => {
	const source = await makeSource();
	const first = await run(source);
	const sessions = structuredClone(first.states.sessions) as {
		file_cursors: Record<string, unknown>;
	};
	delete sessions.file_cursors[source.subagent];
	const repaired = await run({
		...source,
		state: { messages: first.states.messages, sessions },
	});
	assert.equal(
		(
			repaired.states.sessions as {
				session_aggregates: Record<string, { message_count: number }>;
			}
		).session_aggregates[SESSION_ID]?.message_count,
		1,
		"the top-level session's own accumulator only counts its own line; the subagent's line lives on its own session",
	);
});

test("aggregate-only local JSONL telemetry contains counts but no source identifiers", async () => {
	const source = await makeSource();
	const result = await run(source);
	const progress = result.messages.filter(
		(message) => message.type === "PROGRESS",
	);
	assert.ok(
		progress.some((message) =>
			/^Checked \d+ conversation files; \d+ had new activity$/.test(
				message.message,
			),
		),
	);
	assertUserFacingProgress(progress);
	const line = result.stderr
		.split("\n")
		.find((l) =>
			l.startsWith("[claude_code-diagnostic] local_jsonl_telemetry "),
		);
	assert.ok(line, "counters belong in a diagnostic line");
	for (const key of [
		"fast_skip_files",
		"verified_noop_files",
		"append_files",
		"rebuild_files",
		"session_rebuild_all",
		"prefix_bytes_hashed",
		"tail_bytes_parsed",
		"transcript_records_emitted",
		"cursor_state_bytes",
	]) {
		assert.match(line, new RegExp(`"${key}":\\d+`));
	}
	assert.equal(line.includes(source.top), false);
	assert.equal(line.includes(source.subagent), false);
});

test("M14: removed sources are pruned from rich and dual-written mtime state", async () => {
	const source = await makeSource();
	const first = await run(source);
	await (await import("node:fs/promises")).rm(source.subagent);
	const second = await run({
		...source,
		state: { messages: first.states.messages, sessions: first.states.sessions },
	});
	for (const stream of ["messages", "sessions"] as const) {
		const cursor = second.states[stream] as {
			file_cursors: Record<string, unknown>;
			file_mtimes: Record<string, number>;
		};
		assert.equal(cursor.file_cursors[source.subagent], undefined);
		assert.equal(cursor.file_mtimes[source.subagent], undefined);
		assert.equal(Object.keys(cursor.file_cursors).length, 1);
		assert.deepEqual(cursor.file_mtimes, {});
	}
	assert.equal(
		second.records.find(
			(record) => record.stream === "sessions" && record.data.id === SESSION_ID,
		),
		undefined,
		"the top-level session's own aggregate is unchanged by removing the subagent file, so it does not re-emit",
	);
	assert.equal(
		(
			second.states.sessions as {
				session_aggregates: Record<string, { message_count: number }>;
			}
		).session_aggregates[SESSION_ID]?.message_count,
		1,
		"pruning the removed subagent contributor must not corrupt the surviving top-level aggregate",
	);
});

test("tool-result mtime state skips unchanged attachments and prunes deleted paths in both ownership modes", async () => {
	for (const streams of [
		["sessions", "messages", "attachments"],
		["messages", "attachments"],
	]) {
		const source = await makeAttachmentSource();
		const first = await run({ ...source, streams });
		const state = {
			messages: first.states.messages,
			sessions: first.states.sessions,
		};
		const messages = first.states.messages as SavedMessages;
		assert.deepEqual(
			Object.keys(messages.file_mtimes),
			[source.toolResult],
			"messages retains the current tool-result mtime alone",
		);
		if (first.states.sessions)
			assert.deepEqual(
				(first.states.sessions as SavedMessages).file_mtimes,
				{},
			);
		const second = await run({ ...source, state, streams });
		assert.equal(
			second.records.filter((record) => record.stream === "attachments").length,
			0,
			`${streams.join("+")} unchanged attachment is skipped`,
		);
		await rm(source.toolResult);
		const third = await run({
			...source,
			state: {
				messages: second.states.messages,
				sessions: second.states.sessions,
			},
			streams,
		});
		for (const stream of streams.includes("sessions")
			? ["sessions", "messages"]
			: ["messages"]) {
			const cursor = third.states[stream] as {
				file_mtimes: Record<string, number>;
			};
			assert.equal(
				cursor.file_mtimes[source.toolResult],
				undefined,
				`${stream} prunes deleted tool-result path`,
			);
		}
	}
});

test("M24: Claude mtime touch queues no transcript records while advancing its durable checkpoint", async () => {
	const source = await makeSource();
	const topMtime = (await (await import("node:fs/promises")).stat(source.top))
		.mtimeMs;
	// Start the real runner at a pre-v1 checkpoint with one unchanged and one
	// changed contributor. The first pass must stage rich STATE through the
	// normal checkpoint barrier, not merely return it from the connector.
	let persistedState: Record<string, unknown> = {
		messages: { file_mtimes: { [source.top]: topMtime, [source.subagent]: 0 } },
		sessions: { file_mtimes: { [source.top]: topMtime, [source.subagent]: 0 } },
	};
	let statePuts = 0;
	const ingested: Array<{ records?: Array<{ stream?: string }> }> = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		const body =
			chunks.length === 0
				? null
				: (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
						string,
						unknown
					>);
		if (request.url?.endsWith("/state")) {
			if (request.method === "GET") {
				response.end(JSON.stringify({ state: persistedState }));
			} else {
				persistedState = {
					...persistedState,
					...(body?.state as Record<string, unknown>),
				};
				statePuts += 1;
				response.end(JSON.stringify({ state: persistedState }));
			}
			return;
		}
		if (request.url?.includes("/ingest-batches")) {
			ingested.push(body as { records?: Array<{ stream?: string }> });
			response.end(
				JSON.stringify({
					status: "accepted",
					accepted_record_count: body?.records
						? (body.records as unknown[]).length
						: 0,
				}),
			);
			return;
		}
		response.end(JSON.stringify({ status: "accepted" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const queuePath = join(source.claudeHome, "runner-outbox.sqlite");
	const config = {
		baseUrl: `http://127.0.0.1:${address.port}`,
		batchSize: 10,
		connector: {
			args: [ENTRYPOINT],
			command: "tsx",
			connector_id: "claude_code",
			env: {
				CLAUDE_CODE_HOME: source.claudeHome,
				CLAUDE_CODE_PROJECTS_DIR: source.projects,
			},
			protocol_capabilities: [],
			runtime_requirements: { bindings: {} },
			streams: ["sessions", "messages"],
		},
		deviceId: "device-test",
		deviceToken: "test-token",
		executionRoot: resolveExecutionRoot({
			args: [ENTRYPOINT],
		}),
		queuePath,
		sourceInstanceId: "claude-mtime-touch",
	} as const;
	try {
		const first = await runCollectorConnector(config);
		assert.ok(first.recordsQueued > 0);
		assert.equal(
			ingested
				.flatMap((batch) => batch.records ?? [])
				.filter((record) => record.stream === "messages").length,
			1,
			"legacy migration queues only the genuinely changed transcript contributor",
		);
		assert.equal(
			(persistedState.messages as { local_jsonl_cursor_version?: number })
				.local_jsonl_cursor_version,
			7,
			"first migration commits the current child cursor",
		);
		assert.equal(
			(persistedState.sessions as { local_jsonl_cursor_version?: number })
				.local_jsonl_cursor_version,
			5,
			"first migration commits the current session cursor",
		);
		assert.ok(
			statePuts >= 1,
			"first migration crosses the durable checkpoint barrier",
		);
		ingested.length = 0;
		const noOp = await runCollectorConnector(config);
		assert.equal(
			noOp.recordsQueued,
			0,
			"the checkpointed migration is a no-op on the next run",
		);
		assert.equal(ingested.length, 0, "the no-op queues no record batches");
		const beforeTouch = structuredClone(persistedState);
		await utimes(
			source.top,
			new Date(Date.now() + 30_000),
			new Date(Date.now() + 30_000),
		);
		ingested.length = 0;
		const touched = await runCollectorConnector(config);
		assert.equal(touched.recordsQueued, 0);
		assert.equal(
			ingested
				.flatMap((batch) => batch.records ?? [])
				.filter((record) => record.stream === "messages").length,
			0,
			"touch-only Claude pass creates no transcript record_batch entries",
		);
		assert.ok(
			statePuts >= 2,
			"touch-only pass commits its refreshed cursor checkpoint",
		);
		assert.notDeepEqual(persistedState, beforeTouch);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("unterminated tail is disclosed until completed, without blocking other files", async () => {
	const source = await makeSource();
	const prefix = await readFile(source.top, "utf8");
	const suffix = transcriptLine("top-2", "2026-07-21T00:02:00Z");
	await writeFile(source.top, prefix + suffix.slice(0, -1));
	const first = await run(source);
	assert.equal(first.records.filter((r) => r.stream === "messages").length, 2);
	const gap = first.messages.find(
		(m) => m.type === "SKIP_RESULT" && m.stream === "messages",
	);
	assert.ok(gap?.type === "SKIP_RESULT");
	assert.equal(gap.reason, "truncated_jsonl_tail");
	const noop = await run({ ...source, state: first.states });
	assert.equal(noop.messages.filter((m) => m.type === "SKIP_RESULT").length, 2);
	await writeFile(source.top, `${prefix + suffix}\n`);
	const completed = await run({ ...source, state: noop.states });
	assert.deepEqual(
		completed.records
			.filter((r) => r.stream === "messages")
			.map((r) => r.data.id),
		[IDS["top-2"]],
	);
	assert.equal(
		completed.messages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
	);
});

test("null mid-file declares a gap and keeps UUID keys stable after source repair and replay", async () => {
	const source = await makeSource();
	const prefix = `${transcriptLine("top-1", "2026-07-21T00:00:00Z")}\n`;
	const suffix = `${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`;
	await writeFile(source.top, `${prefix}null\n${suffix}`);
	const first = await run(source);
	const gap = first.messages.find(
		(message) =>
			message.type === "SKIP_RESULT" && message.stream === "messages",
	);
	assert.ok(gap?.type === "SKIP_RESULT");
	assert.deepEqual(gap.diagnostics, {
		path: source.top,
		line_number: 2,
		byte_offset: Buffer.byteLength(prefix),
		reason: "non_object_jsonl_record",
	});
	const firstKeys = first.records
		.filter((record) => record.stream === "messages")
		.map((record) => record.data.id);
	assert.deepEqual(firstKeys, [IDS["top-1"], IDS["top-2"], IDS["sub-1"]]);
	const unchanged = await run({ ...source, state: first.states });
	assert.equal(unchanged.records.length, 0);
	assert.ok(
		unchanged.messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "non_object_jsonl_record",
		),
	);
	await writeFile(
		source.top,
		`${prefix}${transcriptLine("top-3", "2026-07-21T00:01:00Z")}\n${suffix}`,
	);
	const repaired = await run({ ...source, state: unchanged.states });
	assert.deepEqual(
		repaired.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id),
		[IDS["top-1"], IDS["top-3"], IDS["top-2"]],
	);
	assert.equal(
		repaired.messages.filter((message) => message.type === "SKIP_RESULT")
			.length,
		0,
	);
	const replay = await run(source);
	const replayKeys = replay.records
		.filter((record) => record.stream === "messages")
		.map((record) => record.data.id);
	assert.deepEqual(replayKeys, [
		IDS["top-1"],
		IDS["top-3"],
		IDS["top-2"],
		IDS["sub-1"],
	]);
	assert.equal(new Set([...firstKeys, ...replayKeys]).size, 4);
	const settled = await run({ ...source, state: repaired.states });
	assert.equal(settled.records.length, 0);
});

test("truthy JSON primitives and arrays each declare a non-object gap", async () => {
	const source = await makeSource();
	const invalidLines = [true, 1, "value", [], [{ type: "user" }]].map((value) =>
		JSON.stringify(value),
	);
	await writeFile(
		source.top,
		invalidLines.join("\n") +
			"\n" +
			transcriptLine("top-2", "2026-07-21T00:02:00Z") +
			"\n",
	);
	const result = await run(source);
	const gaps = result.messages.filter(
		(message) =>
			message.type === "SKIP_RESULT" && message.stream === "messages",
	);
	assert.equal(gaps.length, invalidLines.length);
	assert.ok(
		gaps.every(
			(gap) =>
				gap.type === "SKIP_RESULT" && gap.reason === "non_object_jsonl_record",
		),
	);
	assert.deepEqual(
		result.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id),
		[IDS["top-2"], IDS["sub-1"]],
	);
});

for (const transcriptStreams of [["sessions", "messages"], ["messages"]]) {
	test(`permission-denied earlier transcript preserves retry and later records (${transcriptStreams.join(" + ")})`, {
		skip: process.getuid?.() === 0,
	}, async (t) => {
		const source = await makeSource();
		t.after(async () => {
			await chmod(source.top, 0o600);
			await rm(source.claudeHome, { recursive: true, force: true });
		});
		const streams = [...transcriptStreams];
		const initial = await run({ ...source, streams });
		const original = await readFile(source.top, "utf8");
		await writeFile(
			source.top,
			`${original}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
		);
		await chmod(source.top, 0o000);
		const laterSession = "22222222-2222-4222-8222-222222222222";
		await writeFile(
			join(source.projects, "-tmp-incremental", `${laterSession}.jsonl`),
			`${transcriptLine("top-3", "2026-07-21T00:03:00Z", { sessionId: laterSession })}\n`,
		);
		const freshDenied = await run({ ...source, streams });
		assert.deepEqual(
			freshDenied.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id)
				.sort(),
			[IDS["sub-1"], IDS["top-3"]].sort(),
		);
		const denied = await run({ ...source, streams, state: initial.states });
		assert.deepEqual(
			denied.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[IDS["top-3"]],
		);
		if (transcriptStreams.includes("sessions")) {
			assert.ok(
				denied.records.some(
					(r) => r.stream === "sessions" && r.data.id === laterSession,
				),
			);
		}
		const expectedGap = {
			path: source.top,
			reason: "source_read_error",
			error_code: "EACCES",
		};
		for (const stream of transcriptStreams) {
			const gaps = denied.messages.filter(
				(m) => m.type === "SKIP_RESULT" && m.stream === stream,
			);
			assert.equal(
				gaps.length,
				1,
				"the sessions and children passes must report one file gap per stream",
			);
			assert.ok(gaps[0]?.type === "SKIP_RESULT");
			assert.deepEqual(gaps[0].diagnostics, expectedGap);
			const before = initial.states[stream] as {
				file_cursors: Record<string, unknown>;
			};
			const after = denied.states[stream] as {
				file_cursors: Record<string, unknown>;
				file_mtimes?: Record<string, number>;
				source_gaps: Record<string, unknown>;
			};
			assert.deepEqual(
				after.file_cursors[source.top],
				before.file_cursors[source.top],
			);
			assert.equal(after.file_mtimes?.[source.top], undefined);
			assert.deepEqual(after.source_gaps[source.top], expectedGap);
		}
		const healthyAppendId = "00000000-0000-4000-8000-000000000008";
		const healthyPath = join(
			source.projects,
			"-tmp-incremental",
			`${laterSession}.jsonl`,
		);
		await writeFile(
			healthyPath,
			`${await readFile(healthyPath, "utf8")}${transcriptLine(healthyAppendId, "2026-07-21T00:04:00Z", { sessionId: laterSession })}\n`,
		);
		const retried = await run({ ...source, streams, state: denied.states });
		assert.deepEqual(
			retried.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[healthyAppendId],
		);
		if (transcriptStreams.includes("sessions")) {
			assert.equal(
				retried.records.find(
					(r) => r.stream === "sessions" && r.data.id === laterSession,
				)?.data.message_count,
				2,
				"an unrelated denied transcript must not freeze a healthy existing session summary",
			);
		}
		for (const stream of transcriptStreams) {
			assert.equal(
				retried.messages.filter(
					(m) => m.type === "SKIP_RESULT" && m.stream === stream,
				).length,
				1,
			);
		}
		if (transcriptStreams.includes("sessions")) {
			for (const result of [denied, retried]) {
				const cursor = result.states.sessions as {
					session_aggregates: Record<string, { message_count: number }>;
				};
				assert.equal(
					cursor.session_aggregates[SESSION_ID]?.message_count,
					1,
					"the top-level session's own accumulator only counts its own top-1 line",
				);
			}
		}
		await chmod(source.top, 0o600);
		const recovered = await run({ ...source, streams, state: retried.states });
		assert.deepEqual(
			recovered.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[IDS["top-2"]],
		);
		if (transcriptStreams.includes("sessions")) {
			assert.equal(
				recovered.records.find(
					(r) => r.stream === "sessions" && r.data.id === SESSION_ID,
				)?.data.message_count,
				2,
				"the top-level session's own accumulator counts top-1 plus the recovered top-2 line",
			);
		}
		assert.equal(
			recovered.messages.filter((m) => m.type === "SKIP_RESULT").length,
			0,
		);
		for (const stream of transcriptStreams) {
			assert.deepEqual(
				(recovered.states[stream] as { source_gaps: unknown }).source_gaps,
				{},
			);
		}
		if (transcriptStreams.includes("sessions")) {
			const sessionsOnly = await run({
				...source,
				streams: ["sessions"],
				state: {
					sessions: recovered.states.sessions,
					messages: denied.states.messages,
				},
			});
			assert.equal(
				sessionsOnly.messages.filter((m) => m.type === "SKIP_RESULT").length,
				0,
			);
		}
		const noop = await run({ ...source, streams, state: recovered.states });
		assert.equal(noop.records.filter((r) => r.stream === "messages").length, 0);
		const freshRecovered = await run({
			...source,
			streams,
			state: freshDenied.states,
		});
		assert.deepEqual(
			freshRecovered.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[IDS["top-1"], IDS["top-2"], healthyAppendId],
		);
		if (transcriptStreams.includes("sessions")) {
			assert.equal(
				freshRecovered.records.find(
					(r) => r.stream === "sessions" && r.data.id === SESSION_ID,
				)?.data.message_count,
				2,
				"the top-level session's own accumulator counts top-1 plus top-2",
			);
		}
		const replay = await run({ ...source, streams });
		assert.deepEqual(
			replay.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id)
				.sort(),
			[
				IDS["top-1"],
				IDS["top-2"],
				IDS["sub-1"],
				IDS["top-3"],
				healthyAppendId,
			].sort(),
		);
	});
}

for (const transcriptStreams of [["sessions", "messages"], ["messages"]]) {
	test(`permission-denied project directory retains hidden transcripts and retries (${transcriptStreams.join(" + ")})`, {
		skip: process.getuid?.() === 0,
	}, async (t) => {
		const source = await makeSource();
		const blockedProject = join(source.projects, "-tmp-incremental");
		t.after(async () => {
			await chmod(blockedProject, 0o700);
			await rm(source.claudeHome, { recursive: true, force: true });
		});
		const healthyProject = join(source.projects, "-tmp-incremental-extra");
		const healthySession = "22222222-2222-4222-8222-222222222222";
		const healthyPath = join(healthyProject, `${healthySession}.jsonl`);
		await mkdir(healthyProject);
		const healthyInitial = `${transcriptLine("top-3", "2026-07-21T00:03:00Z", { sessionId: healthySession })}\n`;
		await writeFile(healthyPath, healthyInitial);
		const streams = [...transcriptStreams];
		const initial = await run({ ...source, streams });
		const original = await readFile(source.top, "utf8");
		await writeFile(
			source.top,
			`${original}${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
		);
		const healthyAppendId = "00000000-0000-4000-8000-000000000008";
		await writeFile(
			healthyPath,
			`${healthyInitial}${transcriptLine(healthyAppendId, "2026-07-21T00:04:00Z", { sessionId: healthySession })}\n`,
		);
		await chmod(blockedProject, 0o000);
		const freshDenied = await run({ ...source, streams });
		assert.deepEqual(
			freshDenied.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[IDS["top-3"], healthyAppendId],
		);
		for (const stream of transcriptStreams) {
			assert.equal(
				freshDenied.messages.filter(
					(m) => m.type === "SKIP_RESULT" && m.stream === stream,
				).length,
				1,
			);
		}
		const denied = await run({ ...source, streams, state: initial.states });
		const expectedGap = {
			path: blockedProject,
			reason: "source_directory_read_error",
			error_code: "EACCES",
		};
		for (const stream of transcriptStreams) {
			const gaps = denied.messages.filter(
				(m) => m.type === "SKIP_RESULT" && m.stream === stream,
			);
			assert.equal(
				gaps.length,
				1,
				"each requested transcript stream must declare one directory gap across discovery passes",
			);
			assert.ok(gaps[0]?.type === "SKIP_RESULT");
			assert.deepEqual(gaps[0].diagnostics, expectedGap);
			assert.ok(
				denied.messages.indexOf(gaps[0]) <
					denied.messages.findIndex(
						(m) => m.type === "STATE" && m.stream === stream,
					),
				"directory gap must precede its stream checkpoint",
			);
			const before = initial.states[stream] as {
				file_cursors: Record<string, unknown>;
				session_aggregates?: Record<string, unknown>;
			};
			const after = denied.states[stream] as {
				file_cursors: Record<string, unknown>;
				session_aggregates?: Record<string, unknown>;
				source_gaps: Record<string, unknown>;
			};
			assert.deepEqual(
				after.file_cursors[source.top],
				before.file_cursors[source.top],
			);
			assert.deepEqual(
				after.file_cursors[source.subagent],
				before.file_cursors[source.subagent],
			);
			assert.equal(after.file_cursors[blockedProject], undefined);
			assert.deepEqual(
				after.source_gaps,
				{},
				"directory failures are reprobed, not persisted as file retry gaps",
			);
			if (stream === "sessions")
				assert.deepEqual(
					after.session_aggregates?.[SESSION_ID],
					before.session_aggregates?.[SESSION_ID],
				);
		}
		assert.deepEqual(
			denied.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[healthyAppendId],
		);
		if (transcriptStreams.includes("sessions"))
			assert.equal(
				denied.records.find(
					(r) => r.stream === "sessions" && r.data.id === healthySession,
				)?.data.message_count,
				2,
			);
		const retried = await run({ ...source, streams, state: denied.states });
		assert.equal(
			retried.records.filter((r) => r.stream === "messages").length,
			0,
		);
		for (const stream of transcriptStreams) {
			const gaps = retried.messages.filter(
				(m) => m.type === "SKIP_RESULT" && m.stream === stream,
			);
			assert.equal(gaps.length, 1);
			assert.ok(gaps[0]?.type === "SKIP_RESULT");
			assert.deepEqual(gaps[0].diagnostics, expectedGap);
			const cursor = retried.states[stream] as {
				file_cursors: Record<string, unknown>;
				session_aggregates?: Record<string, unknown>;
			};
			const before = initial.states[stream] as {
				file_cursors: Record<string, unknown>;
				session_aggregates?: Record<string, unknown>;
			};
			assert.deepEqual(
				cursor.file_cursors[source.top],
				before.file_cursors[source.top],
			);
			assert.deepEqual(
				cursor.file_cursors[source.subagent],
				before.file_cursors[source.subagent],
			);
			if (stream === "sessions")
				assert.deepEqual(
					cursor.session_aggregates?.[SESSION_ID],
					before.session_aggregates?.[SESSION_ID],
				);
		}
		await chmod(blockedProject, 0o700);
		const recovered = await run({ ...source, streams, state: retried.states });
		assert.deepEqual(
			recovered.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id),
			[IDS["top-2"]],
			"recovery resumes hidden files without replaying their committed prefixes",
		);
		assert.equal(
			recovered.messages.filter((m) => m.type === "SKIP_RESULT").length,
			0,
		);
		if (transcriptStreams.includes("sessions"))
			assert.equal(
				recovered.records.find(
					(r) => r.stream === "sessions" && r.data.id === SESSION_ID,
				)?.data.message_count,
				2,
				"the top-level session's own accumulator counts top-1 plus the recovered top-2 line",
			);
		const noop = await run({ ...source, streams, state: recovered.states });
		assert.equal(noop.records.filter((r) => r.stream === "messages").length, 0);
		const freshRecovered = await run({
			...source,
			streams,
			state: freshDenied.states,
		});
		assert.deepEqual(
			freshRecovered.records
				.filter((r) => r.stream === "messages")
				.map((r) => r.data.id)
				.sort(),
			[IDS["top-1"], IDS["top-2"], IDS["sub-1"]].sort(),
		);
		assert.equal(
			freshRecovered.messages.filter((m) => m.type === "SKIP_RESULT").length,
			0,
		);
	});
}

for (const transcriptStreams of [["sessions", "messages"], ["messages"]]) {
	test(`nested directory denial preserves saved line gaps and healthy siblings (${transcriptStreams.join(" + ")})`, {
		skip: process.getuid?.() === 0,
	}, async (t) => {
		const source = await makeSource();
		const subagents = join(
			source.projects,
			"-tmp-incremental",
			SESSION_ID,
			"subagents",
		);
		const deniedDir = join(subagents, "a-denied");
		const siblingDir = join(subagents, "z-healthy");
		await mkdir(deniedDir);
		await mkdir(siblingDir);
		const hiddenPath = join(deniedDir, "worker.jsonl");
		await rename(source.subagent, hiddenPath);
		t.after(async () => {
			await chmod(source.projects, 0o700);
			await chmod(deniedDir, 0o700).catch(() => {});
			await rm(source.claudeHome, { recursive: true, force: true });
		});
		const prefix = await readFile(hiddenPath, "utf8");
		const suffix = `${transcriptLine("sub-new", "2026-07-21T00:02:00Z")}\n`;
		await writeFile(hiddenPath, `${prefix}not-json\n${suffix}`);
		const siblingPath = join(siblingDir, "worker.jsonl");
		const sibling = `${transcriptLine("sub-later", "2026-07-21T00:03:00Z")}\n`;
		await writeFile(siblingPath, sibling);
		const healthyProject = join(source.projects, "-tmp-z-healthy");
		await mkdir(healthyProject);
		const healthySession = "22222222-2222-4222-8222-222222222222";
		const healthyPath = join(healthyProject, `${healthySession}.jsonl`);
		const healthy = `${transcriptLine("top-3", "2026-07-21T00:03:00Z", { sessionId: healthySession })}\n`;
		await writeFile(healthyPath, healthy);
		const streams = [...transcriptStreams];
		const initial = await run({ ...source, streams });
		const lineGap = {
			path: hiddenPath,
			reason: "malformed_jsonl_line",
			line_number: 2,
			byte_offset: Buffer.byteLength(prefix),
		};
		const cursorFor = (
			result: Awaited<ReturnType<typeof run>>,
			stream: string,
		) =>
			(result.states[stream] as { file_cursors: Record<string, unknown> })
				.file_cursors[hiddenPath];
		const messageIds = (result: Awaited<ReturnType<typeof run>>) =>
			result.records
				.filter((record) => record.stream === "messages")
				.map((record) => record.data.id);
		const gapsFor = (result: Awaited<ReturnType<typeof run>>, stream: string) =>
			result.messages.filter(
				(
					message,
				): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
					message.type === "SKIP_RESULT" && message.stream === stream,
			);
		const assertLineGap = (result: Awaited<ReturnType<typeof run>>) => {
			for (const stream of transcriptStreams) {
				const gaps = gapsFor(result, stream).filter(
					(gap) => gap.reason === "malformed_jsonl_line",
				);
				assert.equal(gaps.length, 1);
				assert.deepEqual(gaps[0]?.diagnostics, lineGap);
			}
		};
		assertLineGap(initial);
		const healthyAppend = "00000000-0000-4000-8000-000000000008";
		const siblingAppend = "00000000-0000-4000-8000-000000000009";
		await writeFile(
			siblingPath,
			`${sibling + transcriptLine(siblingAppend, "2026-07-21T00:04:00Z")}\n`,
		);
		await writeFile(
			healthyPath,
			`${healthy + transcriptLine(healthyAppend, "2026-07-21T00:04:00Z", { sessionId: healthySession })}\n`,
		);
		await chmod(deniedDir, 0o000);
		const denied = await run({ ...source, streams, state: initial.states });
		assert.deepEqual(messageIds(denied), [siblingAppend, healthyAppend]);
		assertLineGap(denied);
		for (const stream of transcriptStreams) {
			assert.deepEqual(cursorFor(denied, stream), cursorFor(initial, stream));
			const directoryGaps = gapsFor(denied, stream).filter(
				(gap) => gap.reason === "source_directory_read_error",
			);
			assert.equal(directoryGaps.length, 1);
			assert.deepEqual(directoryGaps[0]?.diagnostics, {
				path: deniedDir,
				reason: "source_directory_read_error",
				error_code: "EACCES",
			});
		}
		const repeatedDenied = await run({
			...source,
			streams,
			state: denied.states,
		});
		assert.deepEqual(messageIds(repeatedDenied), []);
		assertLineGap(repeatedDenied);
		await chmod(deniedDir, 0o700);
		const restored = await run({
			...source,
			streams,
			state: repeatedDenied.states,
		});
		assert.deepEqual(messageIds(restored), []);
		assertLineGap(restored);
		assert.ok(
			!restored.messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "source_directory_read_error",
			),
		);
		const unchanged = await run({ ...source, streams, state: restored.states });
		assert.deepEqual(messageIds(unchanged), []);
		assertLineGap(unchanged);
		const absentDir = join(source.claudeHome, "temporarily-absent");
		await rename(deniedDir, absentDir);
		const absent = await run({ ...source, streams, state: unchanged.states });
		assert.deepEqual(messageIds(absent), []);
		assertLineGap(absent);
		for (const stream of transcriptStreams)
			assert.deepEqual(cursorFor(absent, stream), cursorFor(unchanged, stream));
		await rename(absentDir, deniedDir);
		await chmod(source.projects, 0o000);
		const rootDenied = await run({ ...source, streams, state: absent.states });
		assert.deepEqual(messageIds(rootDenied), []);
		assertLineGap(rootDenied);
		assert.ok(
			rootDenied.messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "source_directory_read_error" &&
					(message.diagnostics as Record<string, unknown> | undefined)?.path ===
						source.projects,
			),
		);
		await chmod(source.projects, 0o700);
		await chmod(hiddenPath, 0o000);
		const fileDenied = await run({ ...source, streams, state: absent.states });
		assertLineGap(fileDenied);
		assert.ok(
			fileDenied.messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "source_read_error",
			),
		);
		await chmod(hiddenPath, 0o600);
		await writeFile(
			hiddenPath,
			`${prefix}${transcriptLine("partial", "2026-07-21T00:01:30Z")}\n${suffix}`,
		);
		const repaired = await run({
			...source,
			streams,
			state: fileDenied.states,
		});
		assert.deepEqual(messageIds(repaired), [
			IDS["sub-1"],
			IDS.partial,
			IDS["sub-new"],
		]);
		assert.ok(
			!repaired.messages.some((message) => message.type === "SKIP_RESULT"),
		);
		const settled = await run({ ...source, streams, state: repaired.states });
		assert.deepEqual(messageIds(settled), []);
		assert.ok(
			!settled.messages.some((message) => message.type === "SKIP_RESULT"),
		);
	});
}

test("transcript symlinks report targets without following outside sources and retain prior gaps", async (t) => {
	const source = await makeSource();
	const external = await createTempDir("pdpp-claude-link-target-");
	t.after(async () => {
		await rm(source.claudeHome, { recursive: true, force: true });
		await rm(external, { recursive: true, force: true });
	});
	const outsideId = "00000000-0000-4000-8000-000000000099";
	const outsidePath = join(external, "outside.jsonl");
	await writeFile(
		outsidePath,
		`${transcriptLine(outsideId, "2026-07-21T00:09:00Z")}\n`,
	);
	await writeFile(
		source.subagent,
		`${await readFile(source.subagent, "utf8")}not-json\n`,
	);
	const streams = ["sessions", "messages"];
	const initial = await run({ ...source, streams });
	await rename(source.top, join(source.claudeHome, "saved-top.jsonl"));
	await rename(
		source.subagent,
		join(source.claudeHome, "saved-subagent.jsonl"),
	);
	await symlink(outsidePath, source.top);
	await symlink(
		relative(dirname(source.subagent), outsidePath),
		source.subagent,
	);
	const linkedProject = join(source.projects, "-tmp-linked-project");
	await symlink(external, linkedProject);
	const healthyProject = join(source.projects, "-tmp-z-healthy");
	await mkdir(healthyProject);
	const healthySession = "22222222-2222-4222-8222-222222222222";
	await writeFile(
		join(healthyProject, `${healthySession}.jsonl`),
		`${transcriptLine("top-3", "2026-07-21T00:03:00Z", { sessionId: healthySession })}\n`,
	);
	const linked = await run({ ...source, streams, state: initial.states });
	assert.deepEqual(
		linked.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id),
		[IDS["top-3"]],
	);
	const assertLinks = (
		result: Awaited<ReturnType<typeof run>>,
		expected: [string, string][],
	) => {
		const gaps = result.messages.filter(
			(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				message.type === "SKIP_RESULT" &&
				message.stream === "messages" &&
				message.reason === "symlink_skipped",
		);
		assert.equal(gaps.length, expected.length);
		for (const [path, target_path] of expected)
			assert.ok(
				gaps.some(
					(gap) =>
						JSON.stringify(gap.diagnostics) ===
						JSON.stringify({ path, target_path }),
				),
			);
		assert.ok(
			result.messages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "malformed_jsonl_line",
			),
		);
		for (const stream of ["sessions", "messages"]) {
			const current = result.states[stream] as {
				file_cursors: Record<string, unknown>;
			};
			const prior = initial.states[stream] as {
				file_cursors: Record<string, unknown>;
			};
			assert.deepEqual(
				current.file_cursors[source.top],
				prior.file_cursors[source.top],
			);
			assert.deepEqual(
				current.file_cursors[source.subagent],
				prior.file_cursors[source.subagent],
			);
		}
	};
	assertLinks(linked, [
		[source.top, outsidePath],
		[source.subagent, outsidePath],
		[linkedProject, external],
	]);
	const unchanged = await run({ ...source, streams, state: linked.states });
	assert.deepEqual(
		unchanged.records.filter((record) => record.stream === "messages"),
		[],
	);
	assertLinks(unchanged, [
		[source.top, outsidePath],
		[source.subagent, outsidePath],
		[linkedProject, external],
	]);
	const subagents = dirname(source.subagent);
	await rename(subagents, join(source.claudeHome, "saved-subagents"));
	await symlink(external, subagents);
	const rootLinked = await run({ ...source, streams, state: unchanged.states });
	assert.deepEqual(
		rootLinked.records.filter((record) => record.stream === "messages"),
		[],
	);
	assertLinks(rootLinked, [
		[source.top, outsidePath],
		[subagents, external],
		[linkedProject, external],
	]);
	const scopedStreams = [
		{ name: "messages", source_roots: ["/tmp/z-healthy"] },
	];
	const scoped = await runConnectorProtocolSubprocess({
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: ENTRYPOINT,
		env: {
			CLAUDE_CODE_HOME: source.claudeHome,
			CLAUDE_CODE_PROJECTS_DIR: source.projects,
		},
		start: {
			type: "START",
			scope: {
				streams: scopedStreams,
			},
		},
	});
	assert.equal(scoped.code, 0, scoped.stderr);
	assert.deepEqual(
		scoped.messages.filter((message) => message.type === "SKIP_RESULT"),
		[],
	);
	assert.deepEqual(
		scoped.messages
			.filter(
				(message) => message.type === "RECORD" && message.stream === "messages",
			)
			.map((message) => (message.type === "RECORD" ? message.data.id : null)),
		[IDS["top-3"]],
	);
});

test("dangling transcript and session-directory symlinks report gaps on every run", async (t) => {
	const source = await makeSource();
	const external = await createTempDir("pdpp-claude-dangling-target-");
	t.after(async () => {
		await rm(source.claudeHome, { recursive: true, force: true });
		await rm(external, { recursive: true, force: true });
	});
	const project = dirname(source.top);
	const danglingTranscript = join(
		project,
		"22222222-2222-4222-8222-222222222222.jsonl",
	);
	const danglingSession = join(project, "33333333-3333-4333-8333-333333333333");
	const missingTranscript = join(external, "missing.jsonl");
	const missingSession = join(external, "missing-session");
	await symlink(missingTranscript, danglingTranscript);
	await symlink(relative(project, missingSession), danglingSession);
	const streams = ["sessions", "messages"];
	const assertGaps = (result: Awaited<ReturnType<typeof run>>) => {
		for (const stream of ["sessions", "messages"]) {
			const gaps = result.messages.filter(
				(
					message,
				): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
					message.type === "SKIP_RESULT" && message.stream === stream,
			);
			assert.equal(gaps.length, 2);
			for (const [path, target_path] of [
				[danglingTranscript, missingTranscript],
				[danglingSession, missingSession],
			]) {
				const gap = gaps.find(
					(message) =>
						(message.diagnostics as Record<string, unknown> | undefined)
							?.path === path,
				);
				assert.ok(gap);
				assert.equal(gap.reason, "symlink_skipped");
				assert.deepEqual(gap.diagnostics, { path, target_path });
			}
		}
	};
	const initial = await run({ ...source, streams });
	assert.deepEqual(
		initial.records
			.filter((record) => record.stream === "messages")
			.map((record) => record.data.id)
			.sort(),
		[IDS["top-1"], IDS["sub-1"]].sort(),
	);
	assertGaps(initial);
	const rerun = await run({ ...source, streams, state: initial.states });
	assert.deepEqual(
		rerun.records.filter((record) => record.stream === "messages"),
		[],
	);
	assertGaps(rerun);
});

test("messages cursor v1 (before prose) forces one full re-read that emits prose for old lines", async () => {
	const source = await makeSource();
	const first = await run(source);
	const fresh = first.records.filter((r) => r.stream === "messages");
	assert.equal(fresh.length, 2);

	// Same state, steady: nothing is re-read.
	const steady = await run({ ...source, state: first.states });
	assert.equal(steady.records.filter((r) => r.stream === "messages").length, 0);

	// A cursor written before `prose` existed: v1 with the same byte offsets.
	const oldState = {
		...first.states,
		messages: {
			...(first.states.messages as Record<string, unknown>),
			local_jsonl_cursor_version: 1,
		},
	};
	const rerun = await run({ ...source, state: oldState });
	const replayed = rerun.records.filter((r) => r.stream === "messages");
	assert.equal(replayed.length, 2, "every old line is re-emitted once");
	for (const record of replayed) {
		assert.equal(record.data.prose, "x");
	}
	assert.equal(
		(rerun.states.messages as { local_jsonl_cursor_version: number })
			.local_jsonl_cursor_version,
		7,
	);

	// After the re-read the new cursor is steady again.
	const after = await run({ ...source, state: rerun.states });
	assert.equal(after.records.filter((r) => r.stream === "messages").length, 0);
});

test("an attachments-only run keeps a stored v1 messages cursor so a later messages run still re-reads", async () => {
	const source = await makeSource();
	const first = await run(source);
	const oldState = {
		...first.states,
		messages: {
			...(first.states.messages as Record<string, unknown>),
			local_jsonl_cursor_version: 1,
		},
	};
	const attachmentsOnly = await run({
		...source,
		state: oldState,
		streams: ["attachments"],
	});
	assert.equal(
		(attachmentsOnly.states.attachments as { local_jsonl_cursor_version: number })
			.local_jsonl_cursor_version,
		1,
		"messages were not re-emitted, so the cursor stays v1",
	);
	const later = await run({
		...source,
		state: { ...oldState, attachments: attachmentsOnly.states.attachments },
	});
	const replayed = later.records.filter((r) => r.stream === "messages");
	assert.equal(replayed.length, 2);
	for (const record of replayed) {
		assert.equal(record.data.prose, "x");
	}
});

test("attachments-only runs from a v1 messages cursor stay incremental", async () => {
	const source = await makeAttachmentSource();
	await writeFile(
		source.top,
		`${transcriptLine("top-1", "2026-07-21T00:00:00Z", {
			message: {
				content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
			},
		})}\n`,
	);
	const first = await run({ ...source, streams: ["attachments"] });
	assert.ok(
		first.records.some((r) => r.stream === "attachments"),
		"the fixture produces attachment records",
	);
	const v1 = {
		messages: {
			...(first.states.attachments as Record<string, unknown>),
			local_jsonl_cursor_version: 1,
		},
	};
	const second = await run({ ...source, state: v1, streams: ["attachments"] });
	const third = await run({
		...source,
		state: { attachments: second.states.attachments },
		streams: ["attachments"],
	});
	assert.equal(
		(third.states.attachments as { local_jsonl_cursor_version: number })
			.local_jsonl_cursor_version,
		1,
	);
	assert.equal(
		third.records.length,
		0,
		"the second attachments-only run from v1 emits nothing new",
	);
});

async function appendText(path: string, text: string): Promise<void> {
	await writeFile(path, `${await readFile(path, "utf8")}${text}`);
}

function recordIds(
	records: Awaited<ReturnType<typeof run>>["records"],
	stream: string,
): string[] {
	return records
		.filter((r) => r.stream === stream)
		.map((r) => String(r.data.id))
		.sort();
}

test("messages turned on after an attachments-only run get every earlier message", async () => {
	const source = await makeSource();
	const attachmentsOnly = await run({ ...source, streams: ["attachments"] });
	assert.equal(recordIds(attachmentsOnly.records, "messages").length, 0);

	const both = await run({
		...source,
		state: attachmentsOnly.states,
		streams: ["messages", "attachments"],
	});
	assert.deepEqual(
		recordIds(both.records, "messages"),
		[IDS["sub-1"], IDS["top-1"]].sort(),
		"both lines the attachments-only run advanced past are emitted",
	);

	// Both streams are now covered: the next run reads nothing.
	const steady = await run({
		...source,
		state: both.states,
		streams: ["messages", "attachments"],
	});
	assert.equal(steady.records.length, 0);
});

test("messages stay owed across repeated attachments-only runs", async () => {
	const source = await makeSource();
	const first = await run({ ...source, streams: ["attachments"] });
	const second = await run({
		...source,
		state: first.states,
		streams: ["attachments"],
	});
	await appendText(
		source.top,
		`${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const third = await run({
		...source,
		state: second.states,
		streams: ["attachments"],
	});
	const later = await run({
		...source,
		state: third.states,
		streams: ["messages", "attachments"],
	});
	assert.deepEqual(
		recordIds(later.records, "messages"),
		[IDS["sub-1"], IDS["top-1"], IDS["top-2"]].sort(),
	);
});

test("both streams requested twice read only the new lines the second time", async () => {
	const source = await makeSource();
	const streams = ["messages", "attachments"];
	const first = await run({ ...source, streams });
	assert.deepEqual(
		recordIds(first.records, "messages"),
		[IDS["sub-1"], IDS["top-1"]].sort(),
	);
	await appendText(
		source.top,
		`${transcriptLine("top-2", "2026-07-21T00:02:00Z")}\n`,
	);
	const second = await run({ ...source, state: first.states, streams });
	assert.deepEqual(recordIds(second.records, "messages"), [IDS["top-2"]]);
	const third = await run({ ...source, state: second.states, streams });
	assert.equal(third.records.length, 0);
});

test("a cursor that covers both streams says so explicitly and triggers no re-read", async () => {
	const source = await makeSource();
	const first = await run({ ...source, streams: ["messages", "attachments"] });
	for (const cursor of childCursors(first.states))
		assert.deepEqual(cursor.unemitted_streams, []);
	const again = await run({
		...source,
		state: first.states,
		streams: ["messages", "attachments"],
	});
	assert.equal(again.records.length, 0);
});

test("attachments turned on after a messages-only run get every earlier attachment", async () => {
	const source = await makeSource();
	await writeFile(
		source.top,
		`${transcriptLine("top-1", "2026-07-21T00:00:00Z", {
			message: {
				content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: {} }],
			},
		})}\n`,
	);
	const messagesOnly = await run({ ...source, streams: ["messages"] });
	assert.equal(recordIds(messagesOnly.records, "attachments").length, 0);
	const both = await run({
		...source,
		state: messagesOnly.states,
		streams: ["messages", "attachments"],
	});
	assert.equal(
		recordIds(both.records, "attachments").length,
		1,
		"the tool_use block the messages-only run advanced past is emitted",
	);
	assert.equal(
		recordIds(both.records, "messages").length,
		1,
		"and so is the message it belongs to, which has no words and was left out",
	);
});

// ── Legacy child cursors and replay ordering ────────────────────────────
//
// `fixtures/legacy-cursors-v2.json` holds cursors serialized by the connector
// as it shipped before coverage was recorded (version 2, no `unemitted_streams`):
// one from an attachments-only run and one from a messages-only run over the
// same three-line transcript. They were produced by running that earlier
// connector, not by this code.

const LEGACY_FIXTURE = join(
	import.meta.dirname,
	"fixtures",
	"legacy-cursors-v2.json",
);
const LEGACY_MTIME_SECONDS = 1_700_000_000;
const LEGACY_MESSAGE_IDS = [
	"00000000-0000-4000-8000-000000000001",
	"00000000-0000-4000-8000-000000000003",
];
const LEGACY_ATTACHMENT_IDS = ["00000000-0000-4000-8000-000000000002"];

async function materializeLegacy(direction: "attachments" | "messages") {
	const fixture = JSON.parse(await readFile(LEGACY_FIXTURE, "utf8")) as {
		files: Record<string, string>;
	} & Record<string, unknown>;
	const root = await createTempDir("pdpp-claude-legacy-");
	let top = "";
	for (const [relativePath, text] of Object.entries(fixture.files)) {
		top = join(root, relativePath);
		await mkdir(dirname(top), { recursive: true });
		await writeFile(top, text);
		await utimes(top, LEGACY_MTIME_SECONDS, LEGACY_MTIME_SECONDS);
	}
	const state = JSON.parse(
		JSON.stringify(fixture[direction]).split("<ROOT>").join(root),
	) as Record<string, unknown>;
	return { claudeHome: root, projects: join(root, "projects"), state, top };
}

function childCursors(states: Record<string, unknown>) {
	return Object.values(
		(
			(states.messages ?? states.attachments) as {
				file_cursors: Record<string, { unemitted_streams?: string[] }>;
			}
		).file_cursors,
	);
}

function stateVersion(states: Record<string, unknown>): number {
	return ((states.messages ?? states.attachments) as { local_jsonl_cursor_version: number })
		.local_jsonl_cursor_version;
}

test("a cursor stored by an attachments-only run gives messages turned on later every earlier message", async () => {
	const legacy = await materializeLegacy("attachments");
	const both = await run({
		...legacy,
		streams: ["messages", "attachments"],
	});
	for (const id of LEGACY_MESSAGE_IDS)
		assert.ok(
			recordIds(both.records, "messages").includes(id),
			`message ${id} was never emitted by the attachments-only run`,
		);
	const steady = await run({
		...legacy,
		state: both.states,
		streams: ["messages", "attachments"],
	});
	assert.equal(steady.records.length, 0, "the debt is paid once");
	assert.equal(stateVersion(both.states), 7);
	for (const cursor of childCursors(both.states))
		assert.deepEqual(
			cursor.unemitted_streams,
			[],
			"coverage is written explicitly, including when nothing is owed",
		);
});

test("a cursor stored by a messages-only run gives attachments turned on later every earlier attachment", async () => {
	const legacy = await materializeLegacy("messages");
	const both = await run({
		...legacy,
		streams: ["messages", "attachments"],
	});
	for (const id of LEGACY_ATTACHMENT_IDS)
		assert.ok(
			recordIds(both.records, "attachments").includes(id),
			`attachment ${id} was never emitted by the messages-only run`,
		);
	const steady = await run({
		...legacy,
		state: both.states,
		streams: ["messages", "attachments"],
	});
	assert.equal(steady.records.length, 0, "the debt is paid once");
	for (const cursor of childCursors(both.states))
		assert.deepEqual(cursor.unemitted_streams, []);
});

test("an old cursor keeps the stream it cannot vouch for owed when only the other stream runs", async () => {
	const legacy = await materializeLegacy("attachments");
	const attachmentsAgain = await run({ ...legacy, streams: ["attachments"] });
	assert.equal(stateVersion(attachmentsAgain.states), 7);
	for (const cursor of childCursors(attachmentsAgain.states))
		assert.deepEqual(cursor.unemitted_streams, ["messages"]);
	const steady = await run({
		...legacy,
		state: attachmentsAgain.states,
		streams: ["attachments"],
	});
	assert.equal(steady.records.length, 0, "attachments are replayed only once");
	const both = await run({
		...legacy,
		state: steady.states,
		streams: ["messages", "attachments"],
	});
	assert.deepEqual(recordIds(both.records, "messages"), [
		...LEGACY_MESSAGE_IDS,
	]);
	assert.equal(recordIds(both.records, "attachments").length, 0);
});

for (const [label, replacement] of [
	[
		"longer than before",
		[1, 2, 3, 4].map((n) =>
			transcriptLine(
				`aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`,
				`2026-07-22T00:0${n}:00Z`,
				{ padding: "y".repeat(400) },
			),
		),
	],
	[
		"shorter than the old committed offset",
		[
			transcriptLine(
				"bbbbbbbb-bbbb-4bbb-8bbb-000000000001",
				"2026-07-22T00:00:00Z",
			),
		],
	],
] as const) {
	test(`a transcript replaced while messages are turned on is rebuilt once (${label})`, async () => {
		const legacy = await materializeLegacy("attachments");
		// Also state that messages are owed, the way a run that recorded
		// coverage would, so the order of replay and identity checks matters.
		for (const cursor of childCursors(legacy.state))
			cursor.unemitted_streams = ["messages"];
		await writeFile(legacy.top, `${replacement.join("\n")}\n`);
		const both = await run({
			...legacy,
			streams: ["messages", "attachments"],
		});
		const ids = both.records
			.filter((r) => r.stream === "messages")
			.map((r) => String(r.data.id));
		assert.equal(ids.length, replacement.length);
		assert.equal(
			new Set(ids).size,
			ids.length,
			"every replacement message is emitted exactly once",
		);
		for (const id of LEGACY_MESSAGE_IDS)
			assert.equal(ids.includes(id), false, "nothing from the old file");
	});
}

async function countReadBytesAtOrAfter(
	boundary: number,
	action: () => Promise<void>,
): Promise<number> {
	const probe = await open(LEGACY_FIXTURE, "r");
	const proto = Object.getPrototypeOf(probe) as {
		read: (...args: unknown[]) => Promise<{ bytesRead: number }>;
	};
	await probe.close();
	const original = proto.read;
	let bytes = 0;
	proto.read = async function (this: unknown, ...args: unknown[]) {
		const result = await original.apply(this, args);
		const position = args[3];
		if (typeof position === "number" && position >= boundary)
			bytes += result.bytesRead;
		return result;
	};
	try {
		await action();
	} finally {
		proto.read = original;
	}
	return bytes;
}

async function legacyChildInput(
	requested: string[],
	owed: Array<"messages" | "attachments">,
) {
	const legacy = await materializeLegacy("attachments");
	const cursor = Object.values(
		(legacy.state.messages as { file_cursors: Record<string, object> })
			.file_cursors,
	)[0] as { committed_offset_bytes: number };
	const records: Array<{ stream: string; id: string }> = [];
	return {
		legacy,
		oldOffset: cursor.committed_offset_bytes,
		input: {
			cursor: { ...cursor, unemitted_streams: owed } as never,
			emitRecord: (stream: string, data: Record<string, unknown>) => {
				records.push({ id: String(data.id), stream });
				return Promise.resolve();
			},
			emitRecords: true,
			requested: new Map(
				requested.map((name) => [name, { name }] as const),
			) as never,
			source: {
				forcedSessionId: null,
				path: legacy.top,
				projectDir: dirname(legacy.top),
			},
			telemetry: makeLocalJsonlTelemetry(),
		},
		records,
	};
}

test("replaying owed history reads nothing past the old committed offset", async () => {
	// The scan that follows a replay verifies and parses the appended suffix
	// itself. The replay must add no read of those bytes: the same suffix costs
	// the same bytes whether or not history is owed.
	const bytesBeyondOldOffset = async (owed: Array<"messages">) => {
		const { input, legacy, oldOffset } = await legacyChildInput(
			["messages", "attachments"],
			owed,
		);
		const suffix = Array.from({ length: 2_000 }, (_, i) =>
			transcriptLine(
				`cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, "0")}`,
				"2026-07-23T00:00:00Z",
				{ padding: "z".repeat(150) },
			),
		).join("\n");
		await appendText(legacy.top, `${suffix}\n`);
		assert.ok(Buffer.byteLength(suffix) > 300_000);
		return await countReadBytesAtOrAfter(oldOffset, async () => {
			await scanChildSource(input);
		});
	};
	const withDebt = await bytesBeyondOldOffset(["messages"]);
	const withoutDebt = await bytesBeyondOldOffset([]);
	assert.ok(withoutDebt > 0);
	assert.equal(withDebt, withoutDebt);
});

test("a replay that cannot finish keeps the owed streams owed", async () => {
	const first = await legacyChildInput(["messages"], ["messages"]);
	let calls = 0;
	await assert.rejects(
		scanChildSource({
			...first.input,
			emitRecord: () => {
				calls += 1;
				return Promise.reject(new Error("transport closed"));
			},
		}),
		/transport closed/,
	);
	assert.equal(calls, 1, "the failure stopped the replay");

	// The source changed under the replay: the replay must refuse to settle.
	const raced = await legacyChildInput(["messages"], ["messages"]);
	await assert.rejects(
		scanChildSource({
			...raced.input,
			emitRecord: async () => {
				const text = await readFile(raced.legacy.top, "utf8");
				await writeFile(raced.legacy.top, text.replace("hello", "jello"));
			},
		}),
	);

	// Retrying with the same prior cursor still owes, and then pays, the debt.
	const retry = await legacyChildInput(["messages"], ["messages"]);
	const result = await scanChildSource(retry.input);
	assert.deepEqual(retry.records.map((r) => r.id).sort(), [
		...LEGACY_MESSAGE_IDS,
	]);
	assert.deepEqual(result.cursor.unemitted_streams, []);
});

// ── Messages typed while Claude works, names and workflow journals ──────

const JOURNAL_LINE = JSON.stringify({ type: "started", key: "step-1" });

/** One session with a queued message, a rename and a workflow journal. */
async function makeRenamedSource() {
	const source = await makeSource();
	const titleLine = (type: string, field: string, title: string) =>
		JSON.stringify({ type, [field]: title, sessionId: SESSION_ID });
	await writeFile(
		source.top,
		`${[
			transcriptLine("top-1", "2026-07-21T00:00:00Z"),
			titleLine("ai-title", "aiTitle", "Automatic title"),
			transcriptLine("top-2", "2026-07-21T00:00:30Z", {
				type: "attachment",
				message: undefined,
				attachment: {
					type: "queued_command",
					prompt: "stop",
					commandMode: "prompt",
				},
			}),
			titleLine("custom-title", "customTitle", "First name"),
			titleLine("custom-title", "customTitle", "My name"),
			titleLine("custom-title", "customTitle", ""),
			titleLine("ai-title", "aiTitle", "Later automatic title"),
		].join("\n")}\n`,
	);
	const journal = join(
		dirname(source.subagent),
		"workflows",
		"wf_1",
		"journal.jsonl",
	);
	await mkdir(dirname(journal), { recursive: true });
	await writeFile(journal, `${JOURNAL_LINE}\nnot json\n${JOURNAL_LINE}\n`);
	return { ...source, journal, titleLine };
}

function sessionRow(
	records: Awaited<ReturnType<typeof run>>["records"],
	id: string,
) {
	const rows = records.filter(
		(record) => record.stream === "sessions" && record.data.id === id,
	);
	assert.ok(rows.length <= 1, `session ${id} is sent once`);
	return rows[0]?.data;
}

test("a session has its queued message and given name, and a workflow journal is no session", async () => {
	const source = await makeRenamedSource();
	const first = await run(source);
	assert.deepEqual(
		recordIds(first.records, "messages").sort(),
		[IDS["top-1"], IDS["top-2"], IDS["sub-1"]].sort(),
	);
	const row = sessionRow(first.records, SESSION_ID);
	assert.equal(row?.title, "My name");
	assert.equal(row?.message_count, 2);
	assert.equal(sessionRow(first.records, "journal"), undefined);

	// Renamed again after the first sync, then an automatic title.
	await appendText(
		source.top,
		`${source.titleLine("custom-title", "customTitle", "My second name")}\n${source.titleLine("ai-title", "aiTitle", "Last automatic title")}\n`,
	);
	const second = await run({ ...source, state: first.states });
	assert.equal(sessionRow(second.records, SESSION_ID)?.title, "My second name");
	assert.equal(recordIds(second.records, "messages").length, 0);
});

test("files that 0.3.46 has read are read once more for queued messages and names", async () => {
	const source = await makeRenamedSource();
	const current = await run(source);
	const messages = structuredClone(current.states.messages) as {
		file_cursors: Record<string, Record<string, unknown>>;
		local_jsonl_cursor_version: number;
	};
	const sessions = structuredClone(current.states.sessions) as {
		file_cursors: Record<
			string,
			{ observation: Record<string, unknown> } & Record<string, unknown>
		>;
		local_jsonl_cursor_version: number;
		session_aggregates: Record<string, Record<string, unknown>>;
	};
	// What 0.3.46 saves for the same files: the automatic title, one message,
	// the journal as a session, and the journal's unreadable line.
	messages.local_jsonl_cursor_version = 3;
	sessions.local_jsonl_cursor_version = 1;
	const topCursor = sessions.file_cursors[source.top];
	const childCursor = messages.file_cursors[source.top];
	const aggregate = sessions.session_aggregates[SESSION_ID];
	assert.ok(topCursor && childCursor && aggregate);
	topCursor.observation.title = "Automatic title";
	topCursor.observation.messageCount = 1;
	aggregate.title = "Automatic title";
	aggregate.message_count = 1;
	const journalGaps = {
		jsonl_gaps: [
			{
				path: source.journal,
				line_number: 2,
				byte_offset: JOURNAL_LINE.length + 1,
				reason: "malformed_jsonl_line",
			},
		],
	};
	messages.file_cursors[source.journal] = { ...childCursor, ...journalGaps };
	sessions.file_cursors[source.journal] = { ...topCursor, ...journalGaps };
	sessions.session_aggregates.journal = { ...aggregate, id: "journal" };
	const oldState = { messages, sessions };

	const after = await run({ ...source, state: oldState });
	assert.deepEqual(
		recordIds(after.records, "messages"),
		[IDS["top-2"]],
		"only the message that 0.3.46 left out is sent",
	);
	const row = sessionRow(after.records, SESSION_ID);
	assert.equal(row?.title, "My name");
	assert.equal(row?.message_count, 2);
	assert.equal(sessionRow(after.records, "journal"), undefined);
	assert.ok(
		!JSON.stringify(after.messages).includes("malformed_jsonl_line"),
		"an unreadable line of a journal is no longer reported as missing",
	);
	const steady = await run({ ...source, state: after.states });
	assert.equal(steady.records.length, 0, "the files are read again only once");

	// A sync without messages in between does not lose the queued message.
	const attachmentsOnly = await run({
		...source,
		state: oldState,
		streams: ["attachments"],
	});
	const later = await run({
		...source,
		state: { ...oldState, attachments: attachmentsOnly.states.attachments },
	});
	assert.deepEqual(recordIds(later.records, "messages"), [IDS["top-2"]]);
});

// ── The same message in two sessions ────────────────────────────────────

const COPY_SESSION = "33333333-3333-4333-8333-333333333333";
const THIRD_SESSION = "44444444-4444-4444-8444-444444444444";

/**
 * A session and its copy: the copy's file repeats a message and a typed message
 * under the same ids and its own session, then goes on. The first file also
 * holds a given name and then one line of a third session, which has a file and
 * a title of its own.
 */
async function makeCopiedSource() {
	const source = await makeSource();
	const typed = {
		type: "attachment",
		message: undefined,
		attachment: { type: "queued_command", prompt: "stop" },
	};
	const lines = (sessionId: string) => [
		transcriptLine("top-1", "2026-07-21T00:00:00Z", { sessionId }),
		transcriptLine("top-2", "2026-07-21T00:00:30Z", { sessionId, ...typed }),
	];
	const file = (sessionId: string) =>
		join(dirname(source.top), `${sessionId}.jsonl`);
	const title = (
		type: string,
		field: string,
		value: string,
		sessionId: string,
	) => JSON.stringify({ type, [field]: value, sessionId });
	const [copy, third] = [file(COPY_SESSION), file(THIRD_SESSION)];
	await writeFile(
		source.top,
		`${[
			...lines(SESSION_ID),
			title("custom-title", "customTitle", "Name of the first", SESSION_ID),
			transcriptLine("other-1", "2026-07-21T00:03:00Z", {
				sessionId: THIRD_SESSION,
			}),
		].join("\n")}\n`,
	);
	await writeFile(
		copy,
		`${[
			...lines(COPY_SESSION),
			transcriptLine("top-3", "2026-07-21T00:02:00Z", {
				sessionId: COPY_SESSION,
			}),
		].join("\n")}\n`,
	);
	await writeFile(
		third,
		`${[
			transcriptLine("other-2", "2026-07-21T00:04:00Z", {
				sessionId: THIRD_SESSION,
			}),
			title("ai-title", "aiTitle", "Title of the third", THIRD_SESSION),
		].join("\n")}\n`,
	);
	return { ...source, copy, third };
}

interface SavedMessages {
	file_cursors: Record<string, Record<string, unknown>>;
	file_mtimes: Record<string, number>;
	local_jsonl_cursor_version: number;
}

/** Up to 0.3.57, `file_mtimes` of both lists repeated every known file. */
function repeatTimes(states: Record<string, SavedMessages>): void {
	const others = states.messages?.file_mtimes;
	for (const saved of [states.messages, states.sessions]) {
		if (!saved) continue;
		saved.file_mtimes = { ...others };
		for (const [path, cursor] of Object.entries(saved.file_cursors))
			saved.file_mtimes[path] = Number(cursor.observed_mtime_ms);
	}
}

/** The positions an older version saves after it read the same files. */
function savedBy(
	version: "0.3.46" | "0.3.47" | "0.3.58" | "0.3.61",
	states: Record<string, unknown>,
) {
	const saved = structuredClone(states) as {
		messages: SavedMessages;
		sessions: SavedMessages & {
			session_aggregates: Record<string, Record<string, unknown>>;
		};
	};
	if (version === "0.3.58" || version === "0.3.61") {
		saved.messages.local_jsonl_cursor_version = 5;
		return saved;
	}
	repeatTimes({ messages: saved.messages, sessions: saved.sessions });
	const old = version === "0.3.46";
	saved.messages.local_jsonl_cursor_version = old ? 3 : 4;
	saved.sessions.local_jsonl_cursor_version = old ? 1 : 2;
	return saved;
}

/** What a server keeps: the same key replaces. Here, each message's session. */
function store(
	records: Awaited<ReturnType<typeof run>>["records"],
	stored = new Map<string, unknown>(),
): Map<string, unknown> {
	for (const record of records)
		if (record.stream === "messages")
			stored.set(String(record.data.id), record.data.session_id);
	return stored;
}

test("a message whose copied session has no file any more stays in that session", async () => {
	const source = await makeCopiedSource();
	const first = await run(source);
	const stored = store(first.records);
	assert.equal(stored.get(IDS["top-1"] ?? ""), COPY_SESSION);
	// 0.3.46 did not send the typed message.
	stored.delete(IDS["top-2"] ?? "");
	await rm(source.copy);

	const after = await run({
		...source,
		state: savedBy("0.3.46", first.states),
	});
	assert.deepEqual(recordIds(after.records, "messages"), [IDS["top-2"]]);
	store(after.records, stored);
	assert.equal(stored.get(IDS["top-1"] ?? ""), COPY_SESSION);
	assert.equal(stored.get(IDS["top-2"] ?? ""), SESSION_ID);
	const steady = await run({ ...source, state: after.states });
	assert.equal(steady.records.length, 0, "a second sync sends nothing");
});

test("a typed message in two files stays in its session when that file goes", async () => {
	const source = await makeCopiedSource();
	const first = await run(source);
	const after = await run({
		...source,
		state: savedBy("0.3.46", first.states),
	});
	assert.deepEqual(recordIds(after.records, "messages"), [
		IDS["top-2"],
		IDS["top-2"],
	]);
	assert.equal(store(after.records).get(IDS["top-2"] ?? ""), COPY_SESSION);
	await rm(source.copy);
	const later = await run({ ...source, state: after.states });
	assert.equal(recordIds(later.records, "messages").length, 0);
});

test("a replay that stops halfway goes on later and sends each typed message once", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const source = await makeCopiedSource();
	t.after(() => chmod(source.top, 0o600));
	const first = await run(source);
	await chmod(source.top, 0o000);
	const halfway = await run({
		...source,
		state: savedBy("0.3.46", first.states),
	});
	const typedOf = (result: typeof halfway) =>
		result.records
			.filter((record) => record.stream === "messages")
			.map((record) => [record.data.id, record.data.session_id]);
	assert.deepEqual(typedOf(halfway), [[IDS["top-2"], COPY_SESSION]]);

	// Still unreadable, and a sync without messages: the debt stays.
	const again = await run({ ...source, state: halfway.states });
	assert.deepEqual(typedOf(again), []);
	await chmod(source.top, 0o600);
	const attachmentsOnly = await run({
		...source,
		state: again.states,
		streams: ["attachments"],
	});
	const finished = await run({
		...source,
		state: { ...again.states, attachments: attachmentsOnly.states.attachments },
	});
	assert.deepEqual(typedOf(finished), [[IDS["top-2"], SESSION_ID]]);
	const steady = await run({ ...source, state: finished.states });
	assert.equal(steady.records.length, 0);
	assert.ok(!JSON.stringify(steady.states).includes("typed_messages_owed"));
});

test("after a sync of attachments alone, new lines of a copied session move no message", async () => {
	const source = await makeCopiedSource();
	const first = await run(source);
	const stored = store(first.records);
	const before = new Map(stored);
	await appendFile(
		source.top,
		`${transcriptLine("top-4", "2026-07-21T00:05:00Z", { sessionId: SESSION_ID })}\n`,
	);
	const only = await run({ ...source, state: first.states, streams: ["attachments"] });
	const next = await run({
		...source,
		state: { ...first.states, attachments: only.states.attachments },
	});
	assert.deepEqual(recordIds(next.records, "messages"), [IDS["top-4"]]);
	store(next.records, stored);
	for (const [id, session] of before) assert.equal(stored.get(id), session);
});

test("a file that 0.3.47 could not read owes only its typed message", async () => {
	const source = await makeCopiedSource();
	const first = await run(source);
	await rm(source.copy);
	const state = savedBy("0.3.47", first.states);
	const cursor = state.messages.file_cursors[source.top];
	assert.ok(cursor);
	cursor.unemitted_streams = ["messages"];
	delete state.messages.file_mtimes[source.top];
	const after = await run({ ...source, state });
	assert.deepEqual(recordIds(after.records, "messages"), [IDS["top-2"]]);
	const steady = await run({ ...source, state: after.states });
	assert.equal(steady.records.length, 0);
});

test("messages that an attachments-only sync of 0.3.47 never sent are all sent", async () => {
	const source = await makeCopiedSource();
	const only = await run({ ...source, streams: ["attachments"] });
	const messages = structuredClone(only.states.attachments) as SavedMessages;
	repeatTimes({ messages });
	messages.local_jsonl_cursor_version = 4;
	const after = await run({ ...source, state: { messages } });
	assert.deepEqual(
		[...store(after.records).keys()].sort(),
		["top-1", "top-2", "top-3", "other-1", "other-2", "sub-1"]
			.map((id) => IDS[id])
			.sort(),
	);
});

test("a history that 0.3.46 stored and 0.3.47 read again keeps its messages and gets its name back", async () => {
	const source = await makeCopiedSource();
	const first = await run(source);
	const stored = store(first.records);
	assert.equal(
		sessionRow(first.records, THIRD_SESSION)?.title,
		"Title of the third",
	);
	assert.equal(
		sessionRow(first.records, SESSION_ID)?.title,
		"Name of the first",
	);

	// 0.3.47 sends every message again and gives the third session the name of
	// the first one.
	const replay = savedBy("0.3.47", first.states);
	for (const cursor of Object.values(replay.messages.file_cursors))
		cursor.unemitted_streams = ["messages"];
	const by0347 = await run({ ...source, state: replay });
	assert.ok(recordIds(by0347.records, "messages").length > stored.size);
	const before = new Map(store(by0347.records, stored));
	const state = savedBy("0.3.47", by0347.states);
	const third = state.sessions.session_aggregates[THIRD_SESSION];
	assert.ok(third);
	third.title = "Name of the first";

	await rm(source.copy);
	const after = await run({ ...source, state });
	assert.equal(recordIds(after.records, "messages").length, 0);
	assert.deepEqual(store(after.records, stored), before);
	assert.equal(
		sessionRow(after.records, THIRD_SESSION)?.title,
		"Title of the third",
	);
	const steady = await run({ ...source, state: after.states });
	assert.equal(steady.records.length, 0);
});

test("a place that 0.3.57 saved is read without a repeat, and saved without its copies", async () => {
	const source = {
		...(await makeAttachmentSource()),
		streams: ["sessions", "messages", "attachments"],
	};
	const first = await run(source);
	const old = structuredClone(first.states) as Record<string, SavedMessages>;
	repeatTimes(old);
	assert.equal(Object.keys(old.messages?.file_mtimes ?? {}).length, 3);
	assert.equal(Object.keys(old.sessions?.file_mtimes ?? {}).length, 3);

	const next = await run({ ...source, state: old });
	assert.deepEqual(next.records, []);
	// The change time and inode of a file that was only just written are saved by
	// a later sync, so they depend on how fast this test runs.
	const placeOf = (state: unknown): unknown =>
		JSON.parse(
			JSON.stringify(state, (name, value) =>
				["fetched_at", "observed_ctime_ms", "observed_ino"].includes(name)
					? undefined
					: value,
			),
		);
	for (const stream of ["messages", "sessions"])
		assert.deepEqual(
			placeOf(next.states[stream]),
			placeOf(first.states[stream]),
			stream,
		);

	// A sync of sessions alone does not make the tool result look new.
	const only = await run({
		...source,
		state: next.states,
		streams: ["sessions"],
	});
	const all = await run({
		...source,
		state: { ...next.states, ...only.states },
	});
	assert.deepEqual(all.records, []);
});

test("a summary that an older version marked as sent, but never sent, comes with the next sync", async () => {
	const source = await makeSource();
	const first = await run(source);
	const all = recordIds(first.records, "sessions");
	assert.equal(all.length, 2, "the session and its sub-agent");
	const state = structuredClone(first.states) as Record<string, SavedMessages>;
	assert.ok(state.sessions);
	state.sessions.local_jsonl_cursor_version = 4;
	const next = await run({ ...source, state });
	assert.deepEqual(recordIds(next.records, "sessions"), all);
	assert.deepEqual(recordIds(next.records, "messages"), []);
	const steady = await run({ ...source, state: next.states });
	assert.deepEqual(steady.records, []);
});

test("a left-out project folder sends nothing, keeps its places, and goes on from them when it is taken in again", async () => {
	const other = "55555555-5555-4555-8555-555555555555";
	const made = await makeAttachmentSource();
	const left = join(made.projects, "-tmp-left-out");
	const path = join(left, `${other}.jsonl`);
	await mkdir(left, { recursive: true });
	await writeFile(
		path,
		`${transcriptLine("top-2", "2026-07-21T00:02:00Z", { sessionId: other })}\nnot json\n`,
	);
	const source = {
		...made,
		streams: ["sessions", "messages", "attachments", "memory_notes"],
	};
	const first = await run(source);
	assert.ok(sessionRow(first.records, other));

	const grow = (id: string, minute: number) =>
		appendFile(
			path,
			`${transcriptLine(id, `2026-07-21T00:0${minute}:00Z`, { sessionId: other })}\n`,
		);
	await grow("top-3", 3);
	// An older place: every summary is due once, but not one of this folder.
	const older = structuredClone(first.states) as Record<string, SavedMessages>;
	assert.ok(older.sessions);
	older.sessions.local_jsonl_cursor_version = 4;
	for (const env of [
		{ CLAUDE_CODE_PROJECT_EXCLUDE: "left-out" },
		{ CLAUDE_CODE_PROJECT_INCLUDE: "incremental" },
	]) {
		let state: Record<string, unknown> = older;
		for (let sync = 0; sync < 2; sync += 1) {
			const without = await run({ ...source, env, state });
			assert.ok(
				!JSON.stringify(without.messages.filter((m) => m.type !== "STATE"))
					.includes("left-out"),
				"nothing names the folder",
			);
			assert.equal(sessionRow(without.records, other), undefined);
			assert.deepEqual(recordIds(without.records, "messages"), []);
			assert.deepEqual(
				(without.states.messages as SavedMessages).file_cursors[path],
				(first.states.messages as SavedMessages).file_cursors[path],
			);
			assert.ok(
				!JSON.stringify(without.states.sessions).includes("left-out"),
				"no total holds its lines",
			);
			state = without.states;
		}
		// An option that is set but empty leaves nothing out.
		const again = await run({
			...source,
			env: { CLAUDE_CODE_PROJECT_EXCLUDE: "", CLAUDE_CODE_PROJECT_INCLUDE: "" },
			state,
		});
		assert.deepEqual(recordIds(again.records, "messages"), [IDS["top-3"]]);
		assert.equal(sessionRow(again.records, other)?.message_count, 2);
		assert.deepEqual((await run({ ...source, state: again.states })).records, []);
	}
});

test("a summary that was due while its folder was left out comes when it is taken in again", async () => {
	const source = await makeSource();
	const first = await run(source);
	const state = structuredClone(first.states) as Record<string, SavedMessages>;
	assert.ok(state.sessions);
	state.sessions.local_jsonl_cursor_version = 4;
	const env = {
		CLAUDE_CODE_PROJECT_EXCLUDE: "incremental",
		CLAUDE_CODE_PROJECTS_DIR: `${source.projects}/`,
	};
	const without = await run({ ...source, env, state });
	assert.deepEqual(without.records, []);
	const still = await run({ ...source, env, state: without.states });
	assert.deepEqual(still.records, []);
	const again = await run({ ...source, state: still.states });
	assert.deepEqual(
		recordIds(again.records, "sessions"),
		recordIds(first.records, "sessions"),
	);
	assert.deepEqual(recordIds(again.records, "messages"), []);
	assert.deepEqual((await run({ ...source, state: again.states })).records, []);
});

test("a session's summary holds only lines of the folders that are read", async () => {
	const other = "55555555-5555-4555-8555-555555555555";
	const line = (id: string, minute: number) =>
		`${transcriptLine(id, `2026-07-21T00:0${minute}:00Z`, { sessionId: other })}\n`;
	const env = { CLAUDE_CODE_PROJECT_EXCLUDE: "left-out" };
	const make = async () => {
		const source = await makeAttachmentSource();
		const left = join(source.projects, "-tmp-left-out", `${other}.jsonl`);
		const read = join(source.projects, "-tmp-read", `${other}.jsonl`);
		await mkdir(dirname(left), { recursive: true });
		await mkdir(dirname(read), { recursive: true });
		await writeFile(left, `${line("top-1", 1)}not json\n${line("top-2", 2)}`);
		return { left, read, source };
	};
	const assertSummary = (
		result: Awaited<ReturnType<typeof run>>,
		count: number,
		folder = "-tmp-read",
	) => {
		const row = sessionRow(result.records, other);
		assert.equal(row?.message_count, count);
		assert.equal(row?.project_path, folder);
	};

	// The file moves out of the left-out folder.
	const moved = await make();
	const before = await run(moved.source);
	await rename(moved.left, moved.read);
	await appendFile(moved.read, line("top-3", 3));
	const after = await run({ ...moved.source, env, state: before.states });
	assertSummary(after, 3);
	await appendFile(moved.read, line("top-4", 4));
	assertSummary(await run({ ...moved.source, state: after.states }), 4);

	// The session has a file in each kind of folder.
	const mixed = await make();
	await writeFile(mixed.read, line("top-3", 3));
	const both = await run(mixed.source);
	const one = await run({ ...mixed.source, env, state: both.states });
	assertSummary(one, 1);
	await writeFile(mixed.read, line("top-4", 4) + line("top-3", 5));
	const rewritten = await run({ ...mixed.source, env, state: one.states });
	assertSummary(rewritten, 2);
	const again = await run({ ...mixed.source, state: rewritten.states });
	const full = await run(mixed.source);
	assert.deepEqual(
		sessionRow(again.records, other),
		sessionRow(full.records, other),
	);
	assert.deepEqual(recordIds(again.records, "messages"), []);
});

test("a summary that the run limit leaves for later does not name the left-out folder, and still comes", async () => {
	const ids = ["5", "6", "7"].map(
		(digit) => `${digit.repeat(8)}-5555-4555-8555-555555555555`,
	);
	const source = await makeAttachmentSource();
	for (const [index, folder] of ["-tmp-left-out", "-tmp-read"].entries()) {
		await mkdir(join(source.projects, folder), { recursive: true });
		for (const [n, id] of ids.entries())
			await writeFile(
				join(source.projects, folder, `${id}.jsonl`),
				`${transcriptLine(
					`00000000-0000-4000-8000-0000000003${index}${n}`,
					"2026-07-21T00:01:00Z",
					{ sessionId: id },
				)}\n`,
			);
	}
	const first = await run(source);
	const older = structuredClone(first.states) as Record<string, SavedMessages>;
	assert.ok(older.sessions);
	older.sessions.local_jsonl_cursor_version = 4;
	const limit = { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: "1" };
	const leaveOut = { ...limit, CLAUDE_CODE_PROJECT_EXCLUDE: "left-out" };
	// Left out all the time, or taken in again while summaries wait.
	for (const syncsLeftOut of [8, 1]) {
		let state: Record<string, unknown> = older;
		const last = new Map<string, unknown>();
		for (let sync = 0; sync < 8; sync += 1) {
			const isLeftOut = sync < syncsLeftOut;
			const part = await run({
				...source,
				env: isLeftOut ? leaveOut : limit,
				state,
			});
			if (isLeftOut)
				assert.ok(
					!JSON.stringify(
						part.messages.filter((m) => m.type !== "STATE"),
					).includes("left-out"),
				);
			for (const id of ids) {
				const row = sessionRow(part.records, id);
				if (row) last.set(id, row.message_count);
			}
			state = part.states;
		}
		const count = syncsLeftOut === 8 ? 1 : 2;
		assert.deepEqual(
			ids.map((id) => last.get(id)),
			[count, count, count],
		);
	}
});

test("a summary that waits is not sent in part while one of its folders cannot be read", async () => {
	const id = "88888888-5555-4555-8555-555555555555";
	const others = ["5", "6", "7"].map(
		(digit) => `${digit.repeat(8)}-5555-4555-8555-555555555555`,
	);
	const source = await makeAttachmentSource();
	const line = (n: string) =>
		`${transcriptLine(`00000000-0000-4000-8000-0000000004${n}`, "2026-07-21T00:01:00Z", { sessionId: id })}\n`;
	const fileIn = (folder: string, session: string) =>
		join(source.projects, folder, `${session}.jsonl`);
	for (const [index, folder] of [
		"-tmp-left-out",
		"-tmp-read",
		"-tmp-third",
	].entries()) {
		await mkdir(join(source.projects, folder), { recursive: true });
		await writeFile(fileIn(folder, id), line(`0${index}`));
		for (const [n, other] of others.entries())
			await writeFile(
				fileIn(folder, other),
				`${transcriptLine(`00000000-0000-4000-8000-0000000005${index}${n}`, "2026-07-21T00:01:00Z", { sessionId: other })}\n`,
			);
	}
	const limit = { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: "1" };
	const first = await run(source);
	const waiting = await run({
		...source,
		env: { ...limit, CLAUDE_CODE_PROJECT_EXCLUDE: "left-out" },
		state: first.states,
	});
	assert.equal(sessionRow(waiting.records, id), undefined);
	const third = join(source.projects, "-tmp-third");
	await chmod(third, 0o000);
	await appendFile(fileIn("-tmp-read", id), line("03"));
	const partly = await run({ ...source, state: waiting.states });
	assert.equal(sessionRow(partly.records, id), undefined);
	await chmod(third, 0o700);
	const whole = await run({ ...source, state: partly.states });
	assert.equal(sessionRow(whole.records, id)?.message_count, 4);
});

test("a question to the person and their answer are in the messages, with or without attachments", async () => {
	const CARD_IDS = {
		"ask-1": "00000000-0000-4000-8000-000000000200",
		chosen: "00000000-0000-4000-8000-000000000201",
		typed: "00000000-0000-4000-8000-000000000202",
		"no-answer": "00000000-0000-4000-8000-000000000203",
		"refused-why": "00000000-0000-4000-8000-000000000204",
		refused: "00000000-0000-4000-8000-000000000205",
		"tool-text": "00000000-0000-4000-8000-000000000206",
	};
	const questions = [
		{
			header: "Name",
			multiSelect: false,
			options: [
				{ description: "Short", label: "Blue" },
				{ label: "Green", preview: "long preview" },
			],
			question: "Which name?",
		},
	];
	const ask = (id: string, minute: number) =>
		transcriptLine(id, `2026-07-21T01:0${minute}:00Z`, {
			message: {
				content: [
					{
						id: `call-${minute}`,
						input: { questions },
						name: "AskUserQuestion",
						type: "tool_use",
					},
				],
			},
			type: "assistant",
		});
	const result = (
		id: string,
		minute: number,
		toolUseResult: unknown,
		block: Record<string, unknown> = {},
	) =>
		transcriptLine(id, `2026-07-21T01:0${minute}:30Z`, {
			message: {
				content: [
					{
						content: "for Claude",
						tool_use_id: `call-${minute}`,
						type: "tool_result",
						...block,
					},
				],
			},
			toolUseResult,
		});
	const refused =
		"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
	const note =
		"\n\nNote: The user's next message may contain a correction or preference. Pay close attention — if they explain what went wrong, consider saving that to memory.";
	const source = await makeAttachmentSource();
	await appendFile(
		source.top,
		`${[
			ask(CARD_IDS["ask-1"], 1),
			result(CARD_IDS.chosen, 1, { answers: { "Which name?": "Blue" }, questions }),
			result(CARD_IDS.typed, 2, {
				annotations: { "Which name?": { notes: "but darker" } },
				answers: { "Which name?": "my own words" },
				questions,
			}),
			result(CARD_IDS["no-answer"], 3, { afkTimeoutMs: 60_000, answers: {}, questions }),
			result(CARD_IDS.refused, 4, "User rejected tool use", {
				content: `${refused}${note}`,
				is_error: true,
			}),
			result(CARD_IDS["refused-why"], 5, "User rejected tool use", {
				content: `${refused} To tell you how to proceed, the user said:\nuse the other file${note}`,
				is_error: true,
			}),
			result(CARD_IDS["tool-text"], 6, { stdout: "x" }, { content: "the user said: x" }),
		].join("\n")}\n`,
	);
	const expected = {
		"ask-1": "Which name?\n- Blue: Short\n- Green",
		chosen: "Which name?\nAnswer: Blue",
		"no-answer": null,
		refused: null,
		"refused-why": "use the other file",
		"tool-text": null,
		typed: "Which name?\nAnswer: my own words\nNote: but darker",
	};
	for (const streams of [
		["messages"],
		["sessions", "messages", "attachments"],
	]) {
		const { records } = await run({ ...source, streams });
		for (const [name, text] of Object.entries(expected)) {
			const id = CARD_IDS[name as keyof typeof CARD_IDS];
			const rows = records.filter(
				(record) => record.stream === "messages" && record.data.id === id,
			);
			const isLeftOut = text === null && !streams.includes("attachments");
			assert.equal(rows.length, isLeftOut ? 0 : 1, name);
			if (isLeftOut) continue;
			assert.equal(rows[0]?.data.content, text ?? "[tool_result]", name);
			assert.equal(rows[0]?.data.prose, text, name);
		}
		// The tool blocks themselves stay whole.
		const attachments = records.filter(
			(record) => record.stream === "attachments",
		);
		assert.equal(attachments.length > 0, streams.includes("attachments"));
	}
});

// ── Cards that an earlier version sent without the person's words ───────

const cardId = (n: number) =>
	`00000000-0000-4000-8000-0000000006${String(n).padStart(2, "0")}`;

/** The person's answer to a question. */
const card = (n: number, sessionId = SESSION_ID) =>
	`${transcriptLine(cardId(n), "2026-07-21T01:00:00Z", {
		message: {
			content: [
				{ content: "for Claude", tool_use_id: `call-${n}`, type: "tool_result" },
			],
		},
		sessionId,
		toolUseResult: {
			answers: { "Which name?": `Name ${n}` },
			questions: [{ question: "Which name?" }],
		},
	})}\n`;

/**
 * Two project folders. In the first, the typed message of a session, a card in
 * its main transcript, one in its sub-agent and one in another session.
 */
async function makeCardSource() {
	const source = await makeAttachmentSource();
	const typed = {
		type: "attachment",
		message: undefined,
		attachment: { type: "queued_command", prompt: "stop" },
	};
	await appendFile(
		source.top,
		`${transcriptLine("top-2", "2026-07-21T00:00:30Z", typed)}\n${card(1)}`,
	);
	await appendFile(source.subagent, card(2));
	const beside = join(dirname(source.top), `${COPY_SESSION}.jsonl`);
	await writeFile(beside, card(3, COPY_SESSION));
	const folder = join(source.projects, "-tmp-second");
	await mkdir(folder);
	const second = join(folder, `${THIRD_SESSION}.jsonl`);
	await writeFile(second, card(4, THIRD_SESSION));
	return { ...source, beside, second, streams: ["sessions", "messages", "attachments"] };
}

type Ran = Awaited<ReturnType<typeof run>>;
const sentMessages = (result: Ran) => recordIds(result.records, "messages").sort();
const cards = (...ns: number[]) => ns.map(cardId);
const places = (states: Record<string, unknown>) =>
	Object.entries((states.messages as SavedMessages).file_cursors).map(
		([path, cursor]) => [path, cursor.committed_offset_bytes],
	);
const assertSettled = async (
	source: Parameters<typeof run>[0],
	states: Record<string, unknown>,
) => {
	assert.ok(!JSON.stringify(states).includes("answer_cards"));
	assert.deepEqual((await run({ ...source, state: states })).records, []);
};

for (const version of ["0.3.46", "0.3.58", "0.3.61"] as const)
	test(`after a sync by ${version}, only the cards are sent again, once and in their place`, async () => {
		const source = await makeCardSource();
		const first = await run(source);
		const after = await run({ ...source, state: savedBy(version, first.states) });
		assert.deepEqual(sentMessages(after), [
			...(version === "0.3.46" ? [IDS["top-2"]] : []),
			...cards(1, 2, 3, 4),
		]);
		assert.deepEqual(recordIds(after.records, "attachments"), []);
		const same = (result: Ran) =>
			result.records
				.filter(({ data }) => cards(1, 2, 3, 4).includes(String(data.id)))
				.filter(({ stream }) => stream === "messages")
				.map(({ data }) => data);
		assert.deepEqual(same(after), same(first));
		assert.match(String(same(after)[0]?.prose), /Answer: Name \d/);
		assert.deepEqual(places(after.states), places(first.states));
		await assertSettled(source, after.states);
	});

test("a card that stands in two files stays where it is", async () => {
	for (const where of ["beside", "second", "subagent"] as const) {
		const source = await makeCardSource();
		await appendFile(source[where], card(1, THIRD_SESSION));
		const first = await run(source);
		const after = await run({ ...source, state: savedBy("0.3.58", first.states) });
		assert.deepEqual(sentMessages(after), cards(2, 3, 4), where);
		await assertSettled(source, after.states);
	}
});

test("the limit stops the search for cards, new messages come first, and no card is sent before every file was looked through", async () => {
	const source = await makeCardSource();
	const first = await run(source);
	let state: Record<string, unknown> = savedBy("0.3.58", first.states);
	const limited = { ...source, env: { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: "1" } };
	const sent: string[][] = [];
	const waits: boolean[] = [];
	for (let sync = 0; sync < 10; sync += 1) {
		if (sync === 1)
			await appendFile(
				source.beside,
				`${transcriptLine("top-3", "2026-07-21T02:00:00Z", { sessionId: COPY_SESSION })}\n`,
			);
		// A copy made while the search goes on: read by this version, not owed.
		if (sync === 2) {
			const copy = join(dirname(source.second), "copy.jsonl");
			await writeFile(copy, card(4, SESSION_ID));
		}
		const part = await run({ ...limited, state });
		sent.push(sentMessages(part).map(String));
		waits.push(
			part.messages.some(
				(m) => m.type === "PROGRESS" && /older Claude Code messages .* next syncs/.test(m.message),
			),
		);
		// One app keeps the older place after this, and would begin again.
		if (sync !== 1 && sync !== 2)
			assert.ok(!part.messages.some(({ type }) => type === "SKIP_RESULT"), `${sync}`);
		state = part.states;
	}
	// Four files to look through, two syncs with new lines, three cards to send.
	assert.deepEqual(sent, [
		[],
		[IDS["top-3"]],
		cards(4),
		[],
		[],
		[],
		cards(1),
		cards(3),
		cards(2),
		[],
	].map((ids) => ids.map(String)));
	assert.deepEqual(waits.lastIndexOf(true), 7);
	await assertSettled(source, state);
});

test("an unreadable file holds back the cards of its own folder only", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const source = await makeCardSource();
	t.after(() => chmod(source.beside, 0o600));
	const first = await run(source);
	await chmod(source.beside, 0o000);
	const part = await run({ ...source, state: savedBy("0.3.58", first.states) });
	assert.deepEqual(sentMessages(part), cards(4));
	const again = await run({ ...source, state: part.states });
	assert.deepEqual(again.records, []);
	await chmod(source.beside, 0o600);
	// A new file that cannot be read yet: nobody knows what stands in it.
	const copy = join(dirname(source.top), "copy.jsonl");
	await writeFile(copy, card(1, THIRD_SESSION));
	await chmod(copy, 0o000);
	const unknown = await run({ ...source, state: again.states });
	assert.deepEqual(sentMessages(unknown), []);
	await chmod(copy, 0o600);
	const rest = await run({ ...source, state: unknown.states });
	// Card 1 comes with the new file, and from nowhere else.
	assert.deepEqual(sentMessages(rest), cards(1, 2, 3));
	assert.equal(store(rest.records).get(cardId(1)), THIRD_SESSION);
	await assertSettled(source, rest.states);
});

test("a card with a copy in another folder is not moved when that folder can be looked through later", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const source = await makeCardSource();
	await appendFile(source.second, card(1, THIRD_SESSION));
	const closed = join(dirname(source.second), "closed.jsonl");
	t.after(() => chmod(closed, 0o600));
	await writeFile(closed, card(5, COPY_SESSION));
	const first = await run(source);
	const old = savedBy("0.3.58", first.states);

	await chmod(closed, 0o000);
	const part = await run({ ...source, state: old });
	assert.deepEqual(sentMessages(part), cards(2, 3));
	await chmod(closed, 0o600);
	const rest = await run({ ...source, state: part.states });
	assert.deepEqual(sentMessages(rest), cards(4, 5));
	await assertSettled(source, rest.states);

	// Nobody looks into a left-out folder, so card 1 comes, but only once.
	const leftOut = await run({
		...source,
		env: { CLAUDE_CODE_PROJECT_EXCLUDE: "-tmp-second" },
		state: old,
	});
	assert.deepEqual(sentMessages(leftOut), cards(1, 2, 3));
	const back = await run({ ...source, state: leftOut.states });
	assert.deepEqual(sentMessages(back), cards(4, 5));
	await assertSettled(source, back.states);
});

test("a file that cannot be opened uses up none of the limit", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const source = await makeCardSource();
	t.after(() => chmod(source.beside, 0o600));
	const first = await run(source);
	await chmod(source.beside, 0o000);
	let state: Record<string, unknown> = savedBy("0.3.58", first.states);
	const sent: unknown[] = [];
	for (let sync = 0; sync < 6; sync += 1) {
		const part = await run({
			...source,
			env: { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: "1" },
			state,
		});
		sent.push(...sentMessages(part));
		state = part.states;
	}
	assert.deepEqual(sent, cards(4));
});

test("a deleted file does not hold the cards back, and a left-out folder keeps its own for later", async () => {
	const source = await makeCardSource();
	// The place of a deleted file stays while it has a damaged line.
	await appendFile(source.beside, "{damaged\n");
	const first = await run(source);
	await rm(source.beside);
	const leftOut = { CLAUDE_CODE_PROJECT_EXCLUDE: "-tmp-second" };
	const part = await run({
		...source,
		env: leftOut,
		state: savedBy("0.3.58", first.states),
	});
	assert.deepEqual(sentMessages(part), cards(1, 2));
	const again = await run({ ...source, env: leftOut, state: part.states });
	assert.deepEqual(sentMessages(again), []);
	const rest = await run({ ...source, state: again.states });
	assert.deepEqual(sentMessages(rest), cards(4));
	await assertSettled(source, rest.states);
});

test("cards of a file that grew, was cut short or was rewritten in between are sent once", async () => {
	const source = await makeCardSource();
	const first = await run(source);
	await appendFile(source.top, card(5));
	await writeFile(source.subagent, card(2));
	await writeFile(source.beside, card(6, COPY_SESSION));
	const after = await run({ ...source, state: savedBy("0.3.58", first.states) });
	assert.deepEqual(sentMessages(after), cards(1, 2, 4, 5, 6));
	await assertSettled(source, after.states);
});

test("a sync without all messages leaves the cards for later", async () => {
	const source = await makeCardSource();
	const first = await run(source);
	const old = savedBy("0.3.58", first.states);
	for (const only of [
		{ streams: ["sessions"] },
		{ streams: ["sessions", "attachments"] },
		{ since: "2026-07-01T00:00:00Z" },
		{ resources: cards(1) },
	]) {
		const part = await run({ ...source, ...only, state: old });
		assert.deepEqual(sentMessages(part), [], JSON.stringify(only));
		const rest = await run({ ...source, state: { ...old, ...part.states } });
		const owed = sentMessages(rest).filter((id) => cards(1, 2, 3, 4).includes(String(id)));
		assert.deepEqual(owed, cards(1, 2, 3, 4), JSON.stringify(only));
	}
});

test("a file that owes all its messages owes no cards besides", async () => {
	const source = await makeCardSource();
	const only = await run({ ...source, streams: ["attachments"] });
	const state = { messages: structuredClone(only.states.attachments) as SavedMessages };
	state.messages.local_jsonl_cursor_version = 5;
	const after = await run({ ...source, state });
	const sent = sentMessages(after);
	assert.equal(new Set(sent).size, sent.length);
	for (const id of cards(1, 2, 3, 4)) assert.ok(sent.includes(id));
	await assertSettled(source, after.states);
});

test("an attachments-only sync saves its place under its own name, and a later sync of both goes on from it", async () => {
	const source = await makeAttachmentSource();
	const only = { ...source, streams: ["attachments"] };
	const first = await run(only);
	assert.ok(first.records.some(({ stream }) => stream === "attachments"));
	// A host keeps the place of a list only when it was asked for.
	assert.deepEqual(Object.keys(first.states), ["attachments"]);
	const second = await run({ ...only, state: first.states });
	assert.deepEqual(second.records, []);

	const both = { ...source, streams: ["messages", "attachments"] };
	const third = await run({ ...both, state: second.states });
	assert.ok(third.records.some(({ stream }) => stream === "messages"));
	assert.deepEqual(Object.keys(third.states), ["messages"]);
	const last = await run({ ...both, state: { ...second.states, ...third.states } });
	assert.deepEqual(last.records, []);
});

test("an automatic title stays with its own session of a file", async () => {
	const source = await makeSource();
	const other = "44444444-4444-4444-8444-444444444444";
	await writeFile(
		source.top,
		`${[
			transcriptLine("top-1", "2026-07-21T00:00:00Z"),
			JSON.stringify({ type: "ai-title", aiTitle: "First title", sessionId: SESSION_ID }),
			transcriptLine("other-1", "2026-07-21T00:01:00Z", { sessionId: other }),
		].join("\n")}\n`,
	);
	const { records, states } = await run(source);
	assert.equal(sessionRow(records, SESSION_ID)?.title, "First title");
	assert.equal(sessionRow(records, other)?.title, null);

	// An older version saved the title for both. The files did not change.
	const old = structuredClone(states) as {
		sessions: {
			fingerprints?: Record<string, string>;
			local_jsonl_cursor_version: number;
			session_aggregates: Record<string, Record<string, unknown>>;
		};
	};
	old.sessions.local_jsonl_cursor_version = 3;
	const wrong = old.sessions.session_aggregates[other];
	assert.ok(wrong);
	wrong.title = "First title";
	if (old.sessions.fingerprints) old.sessions.fingerprints[other] = "older";
	const after = await run({ ...source, state: old });
	assert.equal(sessionRow(after.records, other)?.title, null);
	assert.equal(recordIds(after.records, "messages").length, 0);
	const steady = await run({ ...source, state: after.states });
	assert.deepEqual(steady.records, []);
});
