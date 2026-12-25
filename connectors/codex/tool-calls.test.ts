// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * In October 2026 Codex began to write most commands as `custom_tool_call`, and
 * call IDs of 37 characters instead of 29. The connector did not know the first
 * and accepted only the old length, so it dropped nearly every tool call.
 */

import assert from "node:assert/strict";
import {
	appendFile,
	mkdir,
	mkdtemp,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const WITH_CALL = "019d922d-c38b-7e11-ae99-9187af386148";
const WITHOUT_CALL = "029d922d-c38b-7e11-ae99-9187af386149";
const CALL_ID = "call_0123456789abcdef0123456789ABCDEF";
const CUSTOM_ID = "call_1123456789abcdef0123456789ABCDEF";

const line = (type: string, payload: unknown) =>
	`${JSON.stringify({ type, timestamp: "2026-10-15T17:34:00.000Z", payload })}\n`;

async function collect(
	home: string,
	state?: Record<string, unknown>,
	env: Record<string, string> = {},
	streams: { name: string; time_range?: { since: string } }[] = [
		{ name: "messages" },
		{ name: "function_calls" },
	],
) {
	const { code, messages } = await runConnectorProtocolSubprocess({
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: {
			CODEX_HOME: home,
			PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0",
			...env,
		},
		start: {
			type: "START",
			scope: { streams },
			...(state ? { state: { messages: state } } : {}),
		},
	});
	assert.equal(code, 0);
	const next = messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(next);
	return {
		status: messages.find((m) => m.type === "DONE")?.status,
		records: messages.flatMap((m) =>
			m.type === "RECORD" ? [`${m.stream} ${m.data.session_id}`] : [],
		),
		calls: messages.flatMap((m) =>
			m.type === "RECORD" && m.stream === "function_calls" ? [m.data] : [],
		),
		skips: messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m] : [])),
		state: structuredClone(next.cursor) as {
			file_cursors: Record<string, Record<string, unknown>>;
			file_mtimes: Record<string, number>;
		},
	};
}

async function homeWithTwoSessions(): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const folder = join(home, "sessions/2026/10/15");
	await mkdir(folder, { recursive: true });
	const write = (id: string) => {
		const lines = [
			line("session_meta", { id, cwd: "/repo" }),
			line("response_item", {
				type: "message",
				role: "user",
				content: [{ text: "hello" }],
			}),
		];
		if (id === WITH_CALL) {
			lines.push(
				line("response_item", {
					type: "function_call",
					call_id: CALL_ID,
					name: "shell",
					arguments: "{}",
				}),
				line("response_item", {
					type: "function_call_output",
					call_id: CALL_ID,
					output: "done",
				}),
				line("response_item", {
					type: "custom_tool_call",
					call_id: CUSTOM_ID,
					name: "exec",
					input: "ls",
				}),
				line("response_item", {
					type: "custom_tool_call_output",
					call_id: CUSTOM_ID,
					output: [
						{ type: "input_text", text: "a.txt" },
						{ type: "input_image", image_url: "data:image/png;base64,AA" },
					],
				}),
			);
		}
		return writeFile(
			join(folder, `rollout-2026-10-15T12-26-06-${id}.jsonl`),
			lines.join(""),
		);
	};
	await Promise.all([WITH_CALL, WITHOUT_CALL].map(write));
	return home;
}

test("both kinds of tool call are collected with their output", async () => {
	const run = await collect(await homeWithTwoSessions());
	assert.deepEqual(run.skips, []);
	assert.deepEqual(
		run.calls.map((c) => [c.id, c.arguments, c.output_preview]),
		[
			[CALL_ID, "{}", "done"],
			[CUSTOM_ID, "ls", "a.txt\n[input_image]"],
		],
	);
});

test("calls dropped by an earlier version arrive once, without the messages", async () => {
	const home = await homeWithTwoSessions();
	const { state } = await collect(home);
	for (const cursor of Object.values(state.file_cursors))
		delete cursor.calls_complete;

	const second = await collect(home, state);
	assert.deepEqual(second.records, [
		`function_calls ${WITH_CALL}`,
		`function_calls ${WITH_CALL}`,
	]);
	assert.equal(second.state.file_cursors[WITH_CALL]?.message_count, 1);
	assert.deepEqual((await collect(home, second.state)).records, []);
});

test("a history too long for one run is finished by the next, with nothing sent twice", async () => {
	const home = await homeWithTwoSessions();
	const limit = { PDPP_CODEX_MAX_RECORDS_PER_RUN: "1" };
	const hint = { action: "retry_by_runtime", retryable: true };
	const first = await collect(home, undefined, limit);
	assert.deepEqual(
		first.skips.map((s) => [s.stream, s.reason, s.recovery_hint]),
		[
			["messages", "run_cap_deferred", hint],
			["function_calls", "run_cap_deferred", hint],
		],
	);
	for (const { continuation } of first.skips) {
		assert.deepEqual(
			[continuation?.boundary, continuation?.considered, continuation?.covered],
			["session_files", 1, 1],
		);
	}
	// A collector saves the position only of a run that succeeded, and the
	// position may name only what was sent.
	assert.equal(first.status, "succeeded");
	assert.deepEqual(Object.keys(first.state.file_cursors), [WITH_CALL]);
	assert.equal(Object.keys(first.state.file_mtimes).length, 1);
	const second = await collect(home, first.state, limit);
	assert.deepEqual(second.skips, []);
	assert.deepEqual(second.records, [`messages ${WITHOUT_CALL}`]);
});

const PARENT = "039d922d-c38b-7e11-ae99-9187af386150";
const FORK = "049d922d-c38b-7e11-ae99-9187af386151";

const call = (id: string, more: Record<string, unknown> = {}) => ({
	type: "custom_tool_call",
	call_id: id,
	name: "exec",
	input: `run ${id}`,
	...more,
});
const answer = (id: string, output = `did ${id}`) => ({
	type: "custom_tool_call_output",
	call_id: id,
	output,
});

/** A session file; the lines are numbered as Codex numbers them, from 0. */
async function session(
	home: string,
	id: string,
	meta: Record<string, unknown>,
	items: unknown[],
): Promise<string> {
	const folder = join(home, "sessions/2026/10/15");
	await mkdir(folder, { recursive: true });
	const path = join(folder, `rollout-2026-10-15T12-26-06-${id}.jsonl`);
	const lines = [
		{ type: "session_meta", payload: { id, cwd: "/repo", ...meta } },
		...items.map((payload) => ({ type: "response_item", payload })),
	].map((entry, ordinal) =>
		JSON.stringify({
			ordinal,
			timestamp: "2026-10-15T17:34:00.000Z",
			...entry,
		}),
	);
	await writeFile(path, `${lines.join("\n")}\n`);
	return path;
}

type Run = Awaited<ReturnType<typeof collect>>;
const rows = (...runs: Run[]) =>
	new Map(
		runs
			.flatMap((run) => run.calls)
			.map((c) => [c.id, `${c.session_id} ${c.name} ${c.output_preview}`]),
	);

test("a call still running at one sync gets its output at a later one", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, [
		call("call_never"),
		call("call_slow"),
	]);
	const first = await collect(home);
	assert.equal(rows(first).get("call_slow"), `${WITH_CALL} exec null`);

	// Something else is written first; the open calls are not sent again.
	await appendFile(path, line("event_msg", {}));
	const second = await collect(home, first.state);
	assert.deepEqual(second.calls, []);

	await appendFile(path, line("response_item", answer("call_slow")));
	const third = await collect(home, second.state);
	assert.deepEqual(
		third.calls.map((c) => [c.id, c.arguments, c.output_preview]),
		[["call_slow", "run call_slow", "did call_slow"]],
	);
	assert.deepEqual((await collect(home, third.state)).records, []);
});

test("a file cut off before an output leaves the stored output alone", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, [
		call("call_slow"),
		answer("call_slow"),
	]);
	const first = await collect(home);
	await session(home, WITH_CALL, {}, [call("call_slow")]);
	const cut = await collect(home, first.state);
	assert.deepEqual(cut.calls, []);

	await appendFile(path, line("response_item", answer("call_slow", "again")));
	assert.deepEqual(
		rows(await collect(home, cut.state)),
		new Map([["call_slow", `${WITH_CALL} exec again`]]),
	);
});

const MESSAGES = [{ name: "messages" }];
const LATER_START = ["messages", "function_calls"].map((name) => ({
	name,
	time_range: { since: "2026-12-01T00:00:00.000Z" },
}));
for (const [name, streams] of Object.entries({
	"asks only for messages": MESSAGES,
	"has a later start date": LATER_START,
})) {
	test(`the stored output also stays when the sync after the cut ${name}`, async () => {
		const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
		const items = [call("call_slow"), answer("call_slow")];
		const path = await session(home, WITH_CALL, {}, items);
		const first = await collect(home);
		await session(home, WITH_CALL, {}, items.slice(0, 1));
		const old = new Date("2026-10-15T18:00:00Z");
		await utimes(path, old, old);
		const between = await collect(home, first.state, {}, streams);
		const whole = await collect(home, between.state);
		assert.deepEqual([between.calls, whole.calls], [[], []]);

		await appendFile(path, line("response_item", answer("call_slow", "again")));
		assert.deepEqual(
			rows(await collect(home, whole.state)),
			new Map([["call_slow", `${WITH_CALL} exec again`]]),
		);
	});
}

test("a call that never got an output arrives when calls are asked for later", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, WITH_CALL, {}, [call("call_never")]);
	const first = await collect(home, undefined, {}, MESSAGES);
	assert.deepEqual(
		rows(await collect(home, first.state)),
		new Map([["call_never", `${WITH_CALL} exec null`]]),
	);
});

test("a call that uses the ID of an open call again is sent", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, [call("call_slow")]);
	const first = await collect(home);
	const again = call("call_slow", { input: "again" });
	await appendFile(path, line("response_item", again));
	const second = await collect(home, first.state);
	assert.deepEqual(
		second.calls.map((c) => [c.id, c.arguments]),
		[["call_slow", "again"]],
	);
	await appendFile(path, line("response_item", answer("call_slow")));
	assert.deepEqual(
		(await collect(home, second.state)).calls.map((c) => c.arguments),
		["again"],
	);
});

test("an output that an earlier version stored apart reaches its call", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, WITH_CALL, {}, [call("call_slow"), answer("call_slow")]);
	const { state } = await collect(home);
	for (const cursor of Object.values(state.file_cursors)) {
		delete cursor.calls_complete;
		cursor.all_calls_sent = true;
	}
	assert.deepEqual(
		rows(await collect(home, state)),
		new Map([["call_slow", `${WITH_CALL} exec did call_slow`]]),
	);
});

test("a forked session keeps its copy of a call apart from the original", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, PARENT, {}, [
		call("call_done"),
		answer("call_done"),
		call("call_spawn"),
		answer("call_spawn"),
	]);
	// The fork is made while `call_spawn` runs, so its copy has no output.
	const fork = await session(
		home,
		FORK,
		{ forked_from_id: PARENT, subagent_history_start_ordinal: 4 },
		[
			call("call_done"),
			answer("call_done"),
			call("call_spawn"),
			call("call_own"),
		],
	);
	const first = await collect(home);
	assert.deepEqual(
		rows(first),
		new Map([
			["call_done", `${PARENT} exec did call_done`],
			["call_spawn", `${PARENT} exec did call_spawn`],
			[`${FORK}:call_done`, `${FORK} exec did call_done`],
			[`${FORK}:call_spawn`, `${FORK} exec null`],
			["call_own", `${FORK} exec null`],
		]),
	);

	await appendFile(fork, line("response_item", answer("call_spawn")));
	await appendFile(fork, line("response_item", answer("call_own")));
	assert.deepEqual(
		rows(await collect(home, first.state)),
		new Map([
			[`${FORK}:call_spawn`, `${FORK} exec did call_spawn`],
			["call_own", `${FORK} exec did call_own`],
		]),
	);
});

test("a fork without a mark for the copied part keeps all its calls apart", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, PARENT, {}, [call("call_done"), answer("call_done")]);
	await session(home, FORK, { forked_from_id: PARENT }, [
		call("call_done"),
		answer("call_done"),
	]);
	assert.deepEqual([...rows(await collect(home)).keys()].sort(), [
		`${FORK}:call_done`,
		"call_done",
	]);
});

test("such a fork keeps the key of a call it adds later", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const fork = await session(home, FORK, { forked_from_id: PARENT }, [
		call("call_done"),
		answer("call_done"),
	]);
	const first = await collect(home);
	await appendFile(fork, line("response_item", call("call_new")));
	const second = await collect(home, first.state);
	const whole = await collect(home);
	assert.deepEqual(rows(first, second), rows(whole));
});

test("a fork that only points to its history has no copied calls", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const base = { thread_id: PARENT, end_ordinal_exclusive: 4 };
	await session(home, FORK, { forked_from_id: PARENT, history_base: base }, [
		call("call_own"),
		answer("call_own"),
	]);
	assert.deepEqual([...rows(await collect(home)).keys()], ["call_own"]);
});
