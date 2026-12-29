// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The real connector on an invented Codex folder, with sessions left out and switched on. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const at = (minute: number) =>
	new Date(Date.UTC(2026, 0, 2, 12, minute)).toISOString();
const line = (type: string, minute: number, payload: unknown) =>
	JSON.stringify({ type, timestamp: at(minute), payload }) + "\n";
const turn = (name: string, minute: number) =>
	line("response_item", minute, {
		type: "message",
		role: "user",
		content: [{ type: "input_text", text: name }],
	}) +
	line("response_item", minute, {
		type: "function_call",
		name: "shell",
		call_id: `call-${name}`,
		arguments: "{}",
	}) +
	line("response_item", minute, {
		type: "function_call_output",
		call_id: `call-${name}`,
		output: "ok",
	});
const idOf = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

interface Row {
	stream: string;
	data: Record<string, unknown>;
}

/** A Codex folder without a thread index, synced with any choice of streams. */
function codex() {
	const root = mkdtempSync(join(tmpdir(), "invented-codex-"));
	const dir = join(root, "sessions", "2026", "01", "02");
	mkdirSync(dir, { recursive: true });
	let clock = 3;
	const write = (n: number, text: string) => {
		const file = join(dir, `rollout-2026-01-02T0${n}-00-00-${idOf(n)}.jsonl`);
		appendFileSync(file, text);
		utimesSync(file, new Date(at(++clock)), new Date(at(clock)));
	};
	const start = (n: number) =>
		write(
			n,
			line("session_meta", 0, {
				id: idOf(n),
				timestamp: at(0),
				cwd: "/invented",
			}) + turn(`one-${n}`, 1),
		);
	const more = (n: number, name: string) => write(n, turn(name, 2));
	/** Codex's own index, with these sessions listed; they need no file. */
	const list = (...numbers: number[]) => {
		const db = new DatabaseSync(join(root, "state_5.sqlite"));
		db.exec(
			"CREATE TABLE threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, tokens_used, has_user_event, archived, archived_at, git_sha, git_branch, git_origin_url, cli_version, first_user_message, agent_nickname, agent_role, memory_mode, model, reasoning_effort)",
		);
		for (const n of numbers)
			db.exec(
				`INSERT INTO threads (id, title, archived, created_at, updated_at) VALUES ('${idOf(n)}', 'listed', 0, 1767355200, 1767355200)`,
			);
		db.close();
	};
	/** What the server keeps: the place of a stream that was asked for. */
	const state: Record<string, unknown> = {};
	const sync = async (
		streams: string[],
		mode?: string,
		chosen?: string[] | Record<string, string[]>,
		recordLimit = "",
	) => {
		const child = spawn(
			process.execPath,
			[
				"--import",
				"tsx",
				fileURLToPath(new URL("./index.ts", import.meta.url)),
			],
			{
				env: {
					PATH: process.env.PATH,
					HOME: root,
					CODEX_HOME: root,
					PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0",
					PDPP_CODEX_MAX_RECORDS_PER_RUN: recordLimit,
				},
				stdio: ["pipe", "pipe", "ignore"],
			},
		);
		let out = "";
		child.stdout
			.setEncoding("utf8")
			.on("data", (chunk: string) => (out += chunk));
		child.stdin.end(
			JSON.stringify({
				type: "START",
				run_id: "invented",
				state,
				collection_mode: mode,
				scope: {
					streams: streams.map((name) => ({
						name,
						resources: Array.isArray(chosen) ? chosen : chosen?.[name],
					})),
				},
			}) + "\n",
		);
		await new Promise((resolve) => child.on("close", resolve));
		const rows: Row[] = [];
		let status = "";
		for (const text of out.split("\n").filter(Boolean)) {
			const message = JSON.parse(text) as {
				type: string;
				stream: string;
				op?: string;
				status?: string;
				data: Record<string, unknown>;
				cursor: unknown;
			};
			if (message.type === "RECORD") {
				assert.notEqual(message.op, "delete");
				rows.push(message);
			}
			if (message.type === "STATE" && streams.includes(message.stream))
				state[message.stream] = message.cursor;
			if (message.type === "DONE") status = String(message.status);
		}
		assert.equal(status, "succeeded");
		const of = (stream: string) => rows.filter((r) => r.stream === stream);
		return {
			ids: rows.map((r) => String(r.data.id)),
			messages: of("messages").length,
			calls: of("function_calls").length,
			/** Session id to its message and call counts. */
			sessions: Object.fromEntries(
				of("sessions").map((r) => [
					String(r.data.id),
					[r.data.message_count, r.data.function_call_count],
				]),
			),
		};
	};
	/** As a version before the mark saved it. */
	const forgetMarks = () => {
		for (const place of Object.values(state))
			for (const cursor of Object.values(
				(place as { file_cursors?: Record<string, { sessions_unread?: true }> })
					.file_cursors ?? {},
			))
				delete cursor.sessions_unread;
	};
	return {
		start,
		more,
		list,
		sync,
		forgetMarks,
		remove: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("sessions switched on later arrive for unchanged files, and nothing is sent again", async () => {
	for (const lists of [
		["messages", "function_calls"],
		["messages"],
		["function_calls"],
	]) {
		const home = codex();
		try {
			home.start(1);
			home.start(2);
			await home.sync(lists);
			const on = await home.sync([...lists, "sessions"]);
			assert.deepEqual(
				on.sessions,
				{ [idOf(1)]: [1, 1], [idOf(2)]: [1, 1] },
				lists.join(),
			);
			assert.equal(on.messages, 0, lists.join());
			// Places kept under calls alone say nothing about messages or their reading.
			if (lists.includes("messages")) assert.equal(on.calls, 0, lists.join());
			assert.deepEqual(
				(await home.sync([...lists, "sessions"])).sessions,
				{},
				lists.join(),
			);
		} finally {
			home.remove();
		}
	}
});

test("places saved by an earlier version owe their sessions too", async () => {
	const home = codex();
	try {
		home.start(1);
		await home.sync(["messages"]);
		home.forgetMarks();
		const on = await home.sync(["sessions", "messages"]);
		assert.deepEqual(on.sessions, { [idOf(1)]: [1, 1] });
		assert.equal(on.messages, 0);
		assert.deepEqual((await home.sync(["sessions", "messages"])).sessions, {});
	} finally {
		home.remove();
	}
});

test("after sessions were off, they are switched on with what changed meanwhile", async () => {
	const home = codex();
	try {
		home.start(1);
		home.start(2);
		const all = ["sessions", "messages", "function_calls"];
		await home.sync(all);
		home.more(1, "while-off");
		home.start(3);
		await home.sync(["messages", "function_calls"]);
		const on = await home.sync(all);
		assert.deepEqual(on.sessions, { [idOf(1)]: [2, 2], [idOf(3)]: [1, 1] });
		assert.deepEqual([on.messages, on.calls], [0, 0]);
		assert.deepEqual((await home.sync(all)).sessions, {});
	} finally {
		home.remove();
	}
});

test("sessions alone, switched on: each is sent once, not at every sync", async () => {
	const home = codex();
	try {
		home.start(1);
		home.start(2);
		await home.sync(["messages", "function_calls"]);
		const both = { [idOf(1)]: [1, 1], [idOf(2)]: [1, 1] };
		assert.deepEqual((await home.sync(["sessions"])).sessions, both);
		assert.deepEqual((await home.sync(["sessions"])).sessions, {});
		assert.deepEqual((await home.sync(["sessions"])).sessions, {});
		home.more(1, "grown");
		assert.deepEqual((await home.sync(["sessions"])).sessions, {
			[idOf(1)]: [2, 2],
		});
		const back = await home.sync(["messages", "function_calls"]);
		assert.deepEqual([back.messages, back.calls], [1, 1]);
	} finally {
		home.remove();
	}
});

test("sessions alone, after they were off, settles again", async () => {
	const home = codex();
	try {
		home.start(1);
		await home.sync(["sessions", "messages"]);
		home.start(2);
		await home.sync(["messages"]);
		assert.deepEqual((await home.sync(["sessions"])).sessions, {
			[idOf(2)]: [1, 1],
		});
		assert.deepEqual((await home.sync(["sessions"])).sessions, {});
		assert.deepEqual((await home.sync(["sessions"])).sessions, {});
		// Off once more: what was read meanwhile is owed again.
		home.start(3);
		await home.sync(["messages"]);
		const again = await home.sync(["sessions"]);
		assert.deepEqual(again.sessions[idOf(3)], [1, 1]);
		assert.deepEqual((await home.sync(["sessions"])).sessions, {});
	} finally {
		home.remove();
	}
});

test("sessions alone from the very first sync arrive", async () => {
	const home = codex();
	try {
		home.start(1);
		assert.deepEqual((await home.sync(["sessions"])).sessions, {
			[idOf(1)]: [1, 1],
		});
		// No place is saved for the files, so they are read every time, and the
		// unchanged session is not sent again.
		assert.deepEqual((await home.sync(["sessions"])).sessions, {});
	} finally {
		home.remove();
	}
});

const alone = ["sessions"];
const quiet = async (
	run: ReturnType<typeof codex>["sync"],
	streams = alone,
) => [
	(await run(streams)).sessions,
	(await run(streams)).sessions,
	(await run(streams)).sessions,
];

test("sessions alone send a session once, however often its file is read", async () => {
	const { start, more, sync, remove } = codex();
	try {
		start(1);
		start(2);
		assert.deepEqual((await sync(alone)).sessions, {
			[idOf(1)]: [1, 1],
			[idOf(2)]: [1, 1],
		});
		assert.deepEqual(await quiet(sync), [{}, {}, {}], "from the very first");
		more(1, "grown");
		assert.deepEqual((await sync(alone)).sessions, { [idOf(1)]: [2, 2] });
		assert.deepEqual(await quiet(sync), [{}, {}, {}], "after it grew");
		await sync(["messages"]);
		more(2, "while-off");
		await sync(["messages"]);
		assert.deepEqual((await sync(alone)).sessions, { [idOf(2)]: [2, 2] });
		assert.deepEqual(await quiet(sync), [{}, {}, {}], "off and on again");
	} finally {
		remove();
	}
});

test("a full refresh sends every session, unchanged ones too", async () => {
	const { start, sync, remove } = codex();
	try {
		start(1);
		start(2);
		await sync(["sessions", "messages"]);
		const all = { [idOf(1)]: [1, 1], [idOf(2)]: [1, 1] };
		assert.deepEqual((await sync(alone, "full_refresh")).sessions, all);
		assert.deepEqual(await quiet(sync), [{}, {}, {}]);
	} finally {
		remove();
	}
});

test("listed sessions: sent once, and all of them again on a full refresh", async () => {
	const { start, more, list, sync, remove } = codex();
	try {
		start(1);
		list(1, 3);
		const all = Object.keys((await sync(alone)).sessions);
		assert.deepEqual(all, [idOf(1), idOf(3)]);
		assert.deepEqual(await quiet(sync), [{}, {}, {}]);
		more(1, "grown");
		assert.deepEqual((await sync(alone)).sessions, { [idOf(1)]: [2, 2] });
		assert.deepEqual(await quiet(sync), [{}, {}, {}]);
		const again = (await sync(alone, "full_refresh")).sessions;
		assert.deepEqual(Object.keys(again), [idOf(1), idOf(3)]);
		assert.deepEqual(again[idOf(1)], [2, 2]);
	} finally {
		remove();
	}
});

for (const streams of [
	["messages"],
	["function_calls"],
	["sessions", "messages", "function_calls"],
])
	test(`a sync of a few chosen records in between hides nothing: ${streams.join(", ")}`, async () => {
		const c = codex();
		c.start(1);
		const whole = codex();
		whole.start(1);
		const first = await c.sync(streams);
		c.more(1, "two");
		whole.more(1, "two");
		const chosen = await c.sync(streams, undefined, first.ids.slice(-1));
		c.more(1, "three");
		whole.more(1, "three");
		const last = await c.sync(streams);
		const all = await whole.sync(streams);
		assert.deepEqual(
			[...new Set([...first.ids, ...chosen.ids, ...last.ids])].sort(),
			all.ids.sort(),
		);
		assert.deepEqual(last.sessions, all.sessions);
	});

test("chosen sessions leave the others for the next sync of all", async () => {
	for (const before of [[], ["messages"]]) {
		const c = codex();
		c.start(1);
		c.start(2);
		if (before.length > 0) await c.sync(before);
		const chosen = await c.sync(["sessions", "messages"], undefined, {
			sessions: [idOf(1)],
		});
		assert.deepEqual(Object.keys(chosen.sessions), [idOf(1)]);
		const all = await c.sync(["sessions", "messages"]);
		assert.ok(Object.keys(all.sessions).includes(idOf(2)));
	}
});

test("a sync goes on after the limit of one sync while calls are only chosen", async () => {
	const c = codex();
	for (const n of [1, 2, 3]) c.start(n);
	let messages = 0;
	for (let i = 0; i < 3; i++)
		messages += (
			await c.sync(
				["messages", "function_calls"],
				undefined,
				{
					function_calls: ["none"],
				},
				"1",
			)
		).messages;
	assert.equal(messages, 3);
});
