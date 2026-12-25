// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

export type LocalConnector = "claude_code" | "codex";
export const LOCAL_REQUIRED_STREAMS = {
	claude_code: [
		"sessions",
		"messages",
		"attachments",
		"memory_notes",
		"skills",
		"slash_commands",
		"usage",
	],
	codex: [
		"sessions",
		"messages",
		"function_calls",
		"rules",
		"prompts",
		"skills",
	],
} as const;
const SESSION = "11111111-1111-4111-8111-111111111111";
const CALL = "call_AAAAAAAAAAAAAAAAAAAAAAAA";

async function put(home: string, path: string, text: string) {
	const full = join(home, path);
	await mkdir(dirname(full), { recursive: true });
	await writeFile(full, text);
	return full;
}

/** A synthetic home only; no inherited HOME, credentials or personal transcripts.
 * These entrypoints are the production stdin/stdout Collection Profile, not a
 * fabricated receipt. Static expectations live in the tests, outside this driver.
 */
export async function withLocalFiles<T>(
	connector: LocalConnector,
	body: (fixture: {
		home: string;
		transcript: string;
		run: (
			state?: Record<string, unknown>,
			streams?: readonly string[],
			quietMs?: string,
		) => Promise<EmittedMessage[]>;
	}) => Promise<T>,
	empty = false,
): Promise<T> {
	const home = await mkdtemp(join(tmpdir(), `pdpp-coverage-${connector}-`));
	await Promise.all(
		["skills", "commands"].map((dir) => mkdir(join(home, dir))),
	);
	try {
		const run = async (
			state: Record<string, unknown> = {},
			streams: readonly string[] = LOCAL_REQUIRED_STREAMS[connector],
			quietMs = "0",
		) => {
			const result = await runConnectorProtocolSubprocess({
				entrypoint: connectorEntrypoint(connector),
				cwd: join(import.meta.dirname, "../.."),
				env:
					connector === "claude_code"
						? {
								HOME: home,
								CLAUDE_CODE_HOME: home,
								CLAUDE_CODE_PROJECTS_DIR: join(home, "projects"),
							}
						: {
								HOME: home,
								CODEX_HOME: home,
								CODEX_SESSIONS_DIR: join(home, "sessions"),
								CODEX_STATE_DB: join(home, "state_5.sqlite"),
								CODEX_RULES_DIR: join(home, "rules"),
								CODEX_PROMPTS_DIR: join(home, "prompts"),
								CODEX_SKILLS_DIR: join(home, "skills"),
								PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: quietMs,
							},
				start: {
					type: "START",
					scope: { streams: streams.map((name) => ({ name })) },
					state,
				},
			});
			if (result.code !== 0)
				throw new Error(
					`local ${connector} fixture failed: ${result.stderr}\n${JSON.stringify(result.messages)}`,
				);
			return result.messages;
		};
		let transcript: string;
		if (connector === "claude_code") {
			await mkdir(join(home, "projects/-tmp-coverage"), { recursive: true });
			transcript = join(home, `projects/-tmp-coverage/${SESSION}.jsonl`);
			if (!empty) {
				await put(
					home,
					`projects/-tmp-coverage/${SESSION}.jsonl`,
					`${[
						{
							type: "user",
							uuid: "00000000-0000-4000-8000-000000000001",
							sessionId: SESSION,
							isSidechain: false,
							timestamp: "2026-11-01T00:00:00.000Z",
							message: { role: "user", content: "hello" },
						},
						{
							type: "assistant",
							uuid: "00000000-0000-4000-8000-000000000002",
							sessionId: SESSION,
							isSidechain: false,
							timestamp: "2026-11-01T00:00:01.000Z",
							message: {
								role: "assistant",
								content: [
									{ type: "text", text: "hello" },
									{
										type: "tool_use",
										id: CALL,
										name: "read_file",
										input: { path: "demo.md" },
									},
								],
							},
						},
					]
						.map((row) => JSON.stringify(row))
						.join("\n")}\n`,
				);
				await put(
					home,
					"projects/-tmp-coverage/memory/note.md",
					"# Local memory\nSynthetic note.\n",
				);
				await put(
					home,
					"skills/demo/SKILL.md",
					"---\nname: demo\ndescription: Synthetic skill\n---\nRead a file.\n",
				);
				await put(
					home,
					"commands/demo.md",
					"---\ndescription: Synthetic command\n---\nRead a file.\n",
				);
				await put(
					home,
					"stats-cache.json",
					JSON.stringify({
						version: 1,
						totalSessions: 1,
						totalMessages: 2,
						modelUsage: {},
						dailyActivity: [],
						dailyModelTokens: [],
					}),
				);
			}
		} else {
			await mkdir(join(home, "sessions/2026/11/01"), { recursive: true });
			transcript = join(
				home,
				`sessions/2026/11/01/rollout-2026-11-01T00-00-00-${SESSION}.jsonl`,
			);
			const db = new DatabaseSync(join(home, "state_5.sqlite"));
			try {
				db.exec(`CREATE TABLE threads (
     id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
     source TEXT, model_provider TEXT, cwd TEXT, title TEXT, sandbox_policy TEXT,
     approval_mode TEXT, tokens_used INTEGER, has_user_event INTEGER, archived INTEGER,
     archived_at INTEGER, git_sha TEXT, git_branch TEXT, git_origin_url TEXT,
     cli_version TEXT, first_user_message TEXT, agent_nickname TEXT, agent_role TEXT,
     memory_mode TEXT, model TEXT, reasoning_effort TEXT
    )`);
				if (!empty)
					db.prepare(
						"INSERT INTO threads(id,rollout_path,created_at,updated_at,cwd,title,archived) VALUES(?,?,?,?,?,?,0)",
					).run(
						SESSION,
						transcript,
						1793491200,
						1793491201,
						"/tmp/coverage",
						"Synthetic session",
					);
			} finally {
				db.close();
			}
			if (!empty) {
				await writeFile(
					transcript,
					`${[
						{
							type: "session_meta",
							timestamp: "2026-11-01T00:00:00.000Z",
							payload: {
								id: SESSION,
								timestamp: "2026-11-01T00:00:00.000Z",
								cwd: "/tmp/coverage",
								originator: "codex-tui",
							},
						},
						{
							type: "response_item",
							timestamp: "2026-11-01T00:00:01.000Z",
							payload: {
								type: "message",
								role: "user",
								content: [{ text: "hello" }],
							},
						},
						{
							type: "response_item",
							timestamp: "2026-11-01T00:00:02.000Z",
							payload: {
								type: "function_call",
								call_id: CALL,
								name: "read_file",
								arguments: '{"path":"demo.md"}',
							},
						},
					]
						.map((row) => JSON.stringify(row))
						.join("\n")}\n`,
				);
				await put(home, "rules/demo.rules", "Always read the file.\n");
				await put(
					home,
					"prompts/demo.md",
					"---\ndescription: Synthetic prompt\n---\nRead a file.\n",
				);
				await put(
					home,
					"skills/demo/SKILL.md",
					"---\nname: demo\ndescription: Synthetic skill\n---\nRead a file.\n",
				);
			}
		}
		return await body({ home, transcript, run });
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

export async function driveLocalFiles(connector: LocalConnector) {
	return await withLocalFiles(connector, async ({ run }) => ({
		exercised: true as const,
		messages: await run(),
	}));
}
