// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { manifestPath } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

test("claude_code connector fails instead of succeeding when requested local sources are missing", async () => {
	const claudeHome = await mkdtemp(join(tmpdir(), "pdpp-claude-missing-"));
	const result = await runConnectorProcess({
		// Set every requested source explicitly so a sibling test that mutates
		// the parent process environment cannot make this preflight non-hermetic.
		env: {
			CLAUDE_CODE_HOME: claudeHome,
			CLAUDE_CODE_PROJECTS_DIR: join(claudeHome, "projects"),
		},
		start: {
			scope: {
				streams: [
					{ name: "sessions" },
					{ name: "skills" },
					{ name: "slash_commands" },
				],
			},
			type: "START",
		},
	});

	assert.notEqual(result.exitCode, 0);
	const done = result.messages.findLast(
		(msg): msg is Extract<EmittedMessage, { type: "DONE" }> =>
			msg.type === "DONE",
	);
	assert.equal(done?.status, "failed");
	assert.match(
		done?.error?.message ?? "",
		/requested Claude Code local source path\(s\) are missing or unreadable/,
	);
	assert.match(done?.error?.message ?? "", /CLAUDE_CODE_PROJECTS_DIR=/);
	assert.doesNotMatch(done?.error?.message ?? "", /skills|commands/);
});

test("claude_code syncs a home where nobody has made a skill or command yet", async () => {
	const claudeHome = await mkdtemp(join(tmpdir(), "pdpp-claude-new-"));
	const project = join(claudeHome, "projects", "-tmp-demo");
	await mkdir(project, { recursive: true });
	await writeFile(
		join(project, "s1.jsonl"),
		`${JSON.stringify({
			type: "user",
			uuid: "00000000-0000-4000-8000-000000000001",
			isSidechain: false,
			sessionId: "s1",
			timestamp: "2026-01-02T03:04:05.000Z",
			message: { role: "user", content: "hello" },
		})}\n`,
	);
	const run = (state?: Record<string, unknown>) =>
		runConnectorProcess({
			env: {
				CLAUDE_CODE_HOME: claudeHome,
				CLAUDE_CODE_PROJECTS_DIR: join(claudeHome, "projects"),
			},
			start: {
				scope: {
					streams: ["sessions", "messages", "skills", "slash_commands"].map(
						(name) => ({ name }),
					),
				},
				...(state ? { state } : {}),
				type: "START",
			},
		});
	const records = (messages: EmittedMessage[]) =>
		messages.flatMap((msg) => (msg.type === "RECORD" ? [msg.stream] : []));

	const first = await run();
	assert.equal(first.exitCode, 0, first.stderr);
	assert.deepEqual(records(first.messages).sort(), ["messages", "sessions"]);
	assert(!first.messages.some((msg) => msg.type === "SKIP_RESULT"));

	// The first skill, made after that sync, must still arrive.
	const state = Object.fromEntries(
		first.messages.flatMap((msg) =>
			msg.type === "STATE" ? [[msg.stream, msg.cursor]] : [],
		),
	);
	await mkdir(join(claudeHome, "skills", "demo"), { recursive: true });
	await writeFile(
		join(claudeHome, "skills", "demo", "SKILL.md"),
		"---\nname: Demo\n---\nbody",
	);
	const second = await run(state);
	assert.equal(second.exitCode, 0, second.stderr);
	assert.deepEqual(records(second.messages), ["skills"]);
});

for (const [problem, prepare] of [
	[
		"the Claude home is missing",
		(home: string) => rm(home, { recursive: true }),
	],
	["it is a file", (home: string) => writeFile(join(home, "commands"), "")],
	[
		"it is a broken link",
		(home: string) => symlink(join(home, "gone"), join(home, "commands")),
	],
] as const) {
	test(`claude_code names the slash-command folder when ${problem}`, async () => {
		const claudeHome = await mkdtemp(join(tmpdir(), "pdpp-claude-commands-"));
		await prepare(claudeHome);
		const result = await runConnectorProcess({
			env: { CLAUDE_CODE_HOME: claudeHome },
			start: {
				scope: { streams: [{ name: "slash_commands" }] },
				type: "START",
			},
		});

		const done = result.messages.findLast(
			(msg): msg is Extract<EmittedMessage, { type: "DONE" }> =>
				msg.type === "DONE",
		);
		assert.equal(done?.status, "failed");
		assert.match(
			done?.error?.message ?? "",
			/CLAUDE_CODE_HOME commands directory=/,
		);
	});
}

test("claude_code inventory streams emit safe metadata, one STATE per stream, and exclude auth payloads", async () => {
	const claudeHome = await mkdtemp(join(tmpdir(), "pdpp-claude-inventory-"));
	await mkdir(join(claudeHome, "file-history"), { recursive: true });
	await mkdir(join(claudeHome, "cache"), { recursive: true });
	await writeFile(
		join(claudeHome, "file-history", "snapshot.json"),
		'{"path":"/tmp/example"}',
	);
	await writeFile(join(claudeHome, "cache", "raw-cache.json"), "cache payload");
	await writeFile(join(claudeHome, "auth.json"), '{"token":"secret-token"}');

	const start = {
		scope: {
			streams: [{ name: "file_history" }, { name: "cache_inventory" }],
		},
		type: "START" as const,
	};
	const result = await runConnectorProcess({
		env: { CLAUDE_CODE_HOME: claudeHome },
		start,
	});

	assert.equal(result.exitCode, 0);
	const records = result.messages.filter(
		(msg): msg is Extract<EmittedMessage, { type: "RECORD" }> =>
			msg.type === "RECORD",
	);
	assert(
		records.some(
			(record) =>
				record.stream === "file_history" &&
				record.data.relative_path === "file-history",
		),
	);
	assert(
		records.some(
			(record) =>
				record.stream === "file_history" &&
				record.data.relative_path === "file-history/snapshot.json",
		),
	);
	assert(
		records.some(
			(record) =>
				record.stream === "cache_inventory" &&
				record.data.relative_path === "cache",
		),
	);
	assert(
		!records.some((record) => JSON.stringify(record).includes("secret-token")),
	);
	assert(!records.some((record) => record.data.relative_path === "auth.json"));

	const states = result.messages.filter(
		(msg): msg is Extract<EmittedMessage, { type: "STATE" }> =>
			msg.type === "STATE",
	);
	// Every inventory stream writes at most one STATE per collection pass.
	assert.equal(
		new Set(states.map((entry) => entry.stream)).size,
		states.length,
		"each inventory stream writes at most one STATE per collection pass",
	);
	const firstFileHistoryState = states.find(
		(entry) => entry.stream === "file_history",
	);
	assert.equal(firstFileHistoryState !== undefined, true);
	const fileHistoryCursor = (
		firstFileHistoryState as Extract<EmittedMessage, { type: "STATE" }>
	).cursor as {
		fingerprints?: Record<string, string>;
	};
	assert.equal(
		Object.keys(fileHistoryCursor.fingerprints ?? {}).length,
		2,
		"the file-history root and entry share one cursor",
	);

	const state = Object.fromEntries(
		states.map((message) => [message.stream, message.cursor]),
	);
	const second = await runConnectorProcess({
		env: { CLAUDE_CODE_HOME: claudeHome },
		start: { ...start, state },
	});
	assert.equal(second.exitCode, 0);
	assert.equal(
		second.messages.filter(
			(message) =>
				message.type === "RECORD" && message.stream === "file_history",
		).length,
		0,
		"unchanged file_history emits no records on the second run",
	);
	assert.equal(
		second.messages.filter(
			(message) =>
				message.type === "STATE" && message.stream === "file_history",
		).length,
		1,
		"file_history still writes exactly one carry-forward STATE",
	);
});

test("claude_code context_mode is diagnostics-only, not a requestable stream", async () => {
	const claudeHome = await mkdtemp(join(tmpdir(), "pdpp-claude-private-"));
	await mkdir(join(claudeHome, "context-mode"), { recursive: true });
	await writeFile(
		join(claudeHome, "context-mode", "local.json"),
		'{"private":"do-not-emit"}',
	);

	const rejected = await runConnectorProcess({
		env: { CLAUDE_CODE_HOME: claudeHome },
		start: {
			scope: {
				streams: [{ name: "context_mode" }],
			},
			type: "START",
		},
	});
	assert.notEqual(rejected.exitCode, 0);
	const done = rejected.messages.findLast(
		(message): message is Extract<EmittedMessage, { type: "DONE" }> =>
			message.type === "DONE",
	);
	assert.equal(done?.status, "failed");
	assert.match(
		done?.error?.message ?? "",
		/unknown requested stream: context_mode/,
	);

	const result = await runConnectorProcess({
		env: { CLAUDE_CODE_HOME: claudeHome },
		start: {
			scope: {
				streams: [{ name: "cache_inventory" }],
			},
			type: "START",
		},
	});

	assert.equal(result.exitCode, 0);
	const records = result.messages.filter(
		(msg): msg is Extract<EmittedMessage, { type: "RECORD" }> =>
			msg.type === "RECORD",
	);
	assert(!records.some((record) => record.stream === "context_mode"));
	assert(
		!records.some((record) => JSON.stringify(record).includes("do-not-emit")),
	);
	const progress = result.messages.filter(
		(msg): msg is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			msg.type === "PROGRESS",
	);
	assert(
		progress.some(
			(msg) =>
				msg.message ===
				"Checked 10 places Claude Code keeps data (1 found, 9 missing)",
		),
	);
	const inventoryLine = result.stderr
		.split("\n")
		.find((line) =>
			line.startsWith("[claude_code-diagnostic] local_inventory "),
		);
	assert(inventoryLine, "inventory counters belong in a diagnostic line");
	assert(inventoryLine.includes('"local_inventory_stores":10'));
	assert(inventoryLine.includes('"status_inventory_only":1'));
	assert(inventoryLine.includes('"status_missing":9'));
	assert(inventoryLine.includes("context_mode:inventory_only"));
	// Other connector-specific PROGRESS lines are converted in a separate change.
	assertUserFacingProgress(
		progress.filter((msg) => msg.message.startsWith("Checked ")),
	);
	assert(
		!progress.some((msg) => msg.message.includes("do-not-emit")),
		"diagnostics must not include context-mode payload text",
	);
	assert(
		!result.messages.some(
			(msg) =>
				msg.type === "STATE" &&
				(msg as Extract<EmittedMessage, { type: "STATE" }>).stream ===
					"context_mode",
		),
	);
});

test("claude_code markdown-backed streams skip unchanged files from state", async () => {
	const claudeHome = await mkdtemp(
		join(tmpdir(), "pdpp-claude-markdown-state-"),
	);
	const projectsDir = join(claudeHome, "projects");
	await mkdir(join(claudeHome, "skills", "demo-skill"), { recursive: true });
	await mkdir(join(claudeHome, "commands"), { recursive: true });
	await mkdir(join(projectsDir, "-tmp-demo", "memory"), { recursive: true });
	await writeFile(
		join(claudeHome, "skills", "demo-skill", "SKILL.md"),
		"---\nname: Demo Skill\n---\nbody",
	);
	await writeFile(
		join(claudeHome, "commands", "demo.md"),
		"---\nname: Demo Command\n---\nbody",
	);
	await writeFile(
		join(projectsDir, "-tmp-demo", "memory", "note.md"),
		"---\ntitle: Demo Note\n---\nbody",
	);

	const start = {
		scope: {
			streams: [
				{ name: "skills" },
				{ name: "slash_commands" },
				{ name: "memory_notes" },
			],
		},
		type: "START",
	};
	const env = {
		CLAUDE_CODE_HOME: claudeHome,
		CLAUDE_CODE_PROJECTS_DIR: projectsDir,
	};
	const first = await runConnectorProcess({ env, start });
	assert.equal(first.exitCode, 0);
	const firstRecords = first.messages.filter(
		(msg): msg is Extract<EmittedMessage, { type: "RECORD" }> =>
			msg.type === "RECORD",
	);
	assert.deepEqual(
		firstRecords
			.map((record) => record.stream)
			.sort((a, b) => a.localeCompare(b)),
		["memory_notes", "skills", "slash_commands"],
	);

	const state = Object.fromEntries(
		first.messages
			.filter(
				(msg): msg is Extract<EmittedMessage, { type: "STATE" }> =>
					msg.type === "STATE",
			)
			.map((msg) => [msg.stream, msg.cursor]),
	);
	assert.equal(
		Object.keys(
			(state.skills as { file_mtimes?: Record<string, number> }).file_mtimes ??
				{},
		).length,
		1,
	);
	assert.equal(
		Object.keys(
			(state.slash_commands as { file_mtimes?: Record<string, number> })
				.file_mtimes ?? {},
		).length,
		1,
	);
	assert.equal(
		Object.keys(
			(state.memory_notes as { file_mtimes?: Record<string, number> })
				.file_mtimes ?? {},
		).length,
		1,
	);

	const second = await runConnectorProcess({ env, start: { ...start, state } });
	assert.equal(second.exitCode, 0);
	const secondRecords = second.messages.filter((msg) => msg.type === "RECORD");
	assert.equal(
		secondRecords.length,
		0,
		"unchanged markdown-backed streams should not re-emit records",
	);
});

test("claude_code manifest does not expose context_mode as a consentable stream", async () => {
	const manifestFile = manifestPath("claude_code");
	const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as {
		streams: Array<{ name: string }>;
	};

	assert(!manifest.streams.some((stream) => stream.name === "context_mode"));
});

async function runConnectorProcess(input: {
	env: NodeJS.ProcessEnv;
	start: unknown;
}): Promise<{
	exitCode: number | null;
	messages: EmittedMessage[];
	stderr: string;
}> {
	const result = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/claude_code/index.ts",
		env: input.env,
		start: input.start as {
			scope: {
				streams: Array<{
					name: string;
					resources?: string[];
					time_range?: { since?: string; until?: string };
				}>;
			};
			state?: Record<string, unknown>;
			type: "START";
		},
	});
	return {
		exitCode: result.code,
		messages: result.messages,
		stderr: result.stderr,
	};
}
