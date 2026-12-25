// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The title, first message, token count and more of a session are only in
 * Codex's own index, `state_5.sqlite`. A sync that cannot read a session there
 * must leave the stored values alone, and correct them once it can.
 */

import assert from "node:assert/strict";
import {
	appendFile,
	mkdir,
	mkdtemp,
	rename,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const ID = "019d922d-c38b-7e11-ae99-9187af386148";
const OTHER = "029d922d-c38b-7e11-ae99-9187af386149";
const COLUMNS =
	"id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, has_user_event, archived, archived_at, git_sha, git_branch, git_origin_url, cli_version, first_user_message, agent_nickname, agent_role, memory_mode, model, reasoning_effort";

const line = (type: string, payload: unknown) =>
	`${JSON.stringify({ type, timestamp: "2026-10-15T17:34:00.000Z", payload })}\n`;
const SAYS = line("response_item", {
	type: "message",
	role: "user",
	content: [{ type: "input_text", text: "hello" }],
});

const indexOf = (home: string) => join(home, "state_5.sqlite");

/** Run one statement on Codex's index. */
function change(home: string, sql: string): void {
	const db = new DatabaseSync(indexOf(home));
	db.exec(sql);
	db.close();
}
const list = (home: string) =>
	change(
		home,
		`INSERT INTO threads (id, title, first_user_message, tokens_used, archived, created_at, updated_at)
		VALUES ('${ID}', 'A title', 'hello', 900, 1, 1792085640, 1792085640)`,
	);

async function homeWithSession() {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-index-"));
	const folder = join(home, "sessions/2026/10/15");
	await mkdir(folder, { recursive: true });
	const file = join(folder, `rollout-2026-10-15T17-34-00-${ID}.jsonl`);
	await writeFile(file, line("session_meta", { id: ID, cwd: "/repo" }) + SAYS);
	change(home, `CREATE TABLE threads (${COLUMNS})`);
	return { file, home };
}

type State = Record<string, Record<string, unknown>>;

async function sync(home: string, state: State = {}) {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: { CODEX_HOME: home, PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0" },
		start: {
			type: "START",
			scope: {
				streams: [
					{ name: "sessions" },
					{ name: "messages" },
					{ name: "function_calls" },
				],
			},
			state,
		},
	});
	const of = (stream: string) =>
		messages.flatMap((m) =>
			m.type === "RECORD" && m.stream === stream ? [m.data] : [],
		);
	const next: State = { ...state };
	for (const m of messages)
		if (m.type === "STATE")
			next[m.stream] = structuredClone(m.cursor) as Record<string, unknown>;
	return {
		messages: of("messages").length,
		sessions: of("sessions").map((s) => [
			s.title,
			s.first_user_message,
			s.tokens_used,
			s.archived,
			s.message_count,
		]),
		state: next,
	};
}

/** As an earlier version saved it: the next sync reads every file again. */
function ofEarlierVersion(state: State): State {
	const old = structuredClone(state);
	for (const cursor of Object.values(Object(old.messages?.file_cursors)))
		delete Object(cursor).calls_complete;
	return old;
}

/** Each makes the session unreadable in the index and returns the way back. */
const LOST: Record<string, (home: string) => Promise<() => unknown>> = {
	"is missing": async (home) => {
		await rename(indexOf(home), join(home, "away"));
		return () => rename(join(home, "away"), indexOf(home));
	},
	"is locked": async (home) => {
		const db = new DatabaseSync(indexOf(home));
		db.exec("BEGIN EXCLUSIVE");
		return () => db.close();
	},
	"no longer lists the session": async (home) => {
		change(home, `UPDATE threads SET id = '${OTHER}'`);
		return () => change(home, `UPDATE threads SET id = '${ID}'`);
	},
};
for (const [name, lose] of Object.entries(LOST)) {
	test(`when Codex's index ${name}, the stored session details stay`, async () => {
		const { file, home } = await homeWithSession();
		list(home);
		const first = await sync(home);
		assert.deepEqual(first.sessions, [["A title", "hello", 900, true, 1]]);

		const giveBack = await lose(home);
		const updated = await sync(home, ofEarlierVersion(first.state));
		const ofSession = (run: { sessions: unknown[][] }) =>
			run.sessions.filter((s) => s[4] !== null);
		assert.deepEqual(ofSession(updated), []);

		// A session that grows still sends its messages. Its details follow when
		// the index lists it again, even with the same time of change.
		await appendFile(file, SAYS);
		const grown = await sync(home, updated.state);
		assert.deepEqual([grown.messages, ofSession(grown)], [1, []]);

		await giveBack();
		const back = await sync(home, grown.state);
		assert.deepEqual(back.sessions, [["A title", "hello", 900, true, 2]]);
		assert.deepEqual((await sync(home, back.state)).sessions, []);
	});
}

test("a session that was never in the index gets its details once it is", async () => {
	const { file, home } = await homeWithSession();
	const first = await sync(home);
	assert.deepEqual(first.sessions, [[null, null, null, null, 1]]);
	await appendFile(file, SAYS);
	const grown = await sync(home, first.state);
	assert.deepEqual(grown.sessions, [[null, null, null, null, 2]]);

	list(home);
	const listed = await sync(home, grown.state);
	assert.deepEqual(listed.sessions, [["A title", "hello", 900, true, 2]]);
});
