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
	callsState?: Record<string, unknown>,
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
			state: {
				...(state ? { messages: state } : {}),
				...(callsState ? { function_calls: callsState } : {}),
			},
		},
	});
	assert.equal(code, 0);
	// Positions are saved under `messages`, or else under `function_calls`.
	const positions = streams.some((s) => s.name === "messages")
		? "messages"
		: "function_calls";
	const next = messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === positions,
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
		messages: messages.flatMap((m) =>
			m.type === "RECORD" && m.stream === "messages" ? [m.data] : [],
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

/** A call that may be stored with an output is sent under a key of its own. */
const UNANSWERED = new Map([
	["call_slow:unanswered", `${WITH_CALL} exec null`],
]);

test("a file cut off before an output leaves the stored output alone", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, [
		call("call_slow"),
		answer("call_slow"),
	]);
	const first = await collect(home);
	await session(home, WITH_CALL, {}, [call("call_slow")]);
	const cut = await collect(home, first.state);
	assert.deepEqual(rows(cut), UNANSWERED);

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
		assert.deepEqual([between.calls, rows(whole)], [[], UNANSWERED]);

		await appendFile(path, line("response_item", answer("call_slow", "again")));
		assert.deepEqual(
			rows(await collect(home, whole.state)),
			new Map([["call_slow", `${WITH_CALL} exec again`]]),
		);
	});
}

test("the stored output also stays when 0.3.31 saw the cut", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const items = [call("call_slow"), answer("call_slow")];
	await session(home, WITH_CALL, {}, items);
	const first = await collect(home);
	await session(home, WITH_CALL, {}, items.slice(0, 1));
	const { state } = await collect(home, first.state, {}, MESSAGES);
	const cursor = state.file_cursors[WITH_CALL];
	assert.ok(cursor);
	delete cursor.rewritten;
	cursor.old_keys = "kept";
	assert.deepEqual(rows(await collect(home, state)), UNANSWERED);
});

test("the stored output also stays when a cut file grows back to the call", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const items = [call("call_slow"), answer("call_slow")];
	await session(home, WITH_CALL, {}, items);
	const first = await collect(home);
	await session(home, WITH_CALL, {}, []);
	const cut = await collect(home, first.state);
	await session(home, WITH_CALL, {}, items.slice(0, 1));
	assert.deepEqual(rows(await collect(home, cut.state)), UNANSWERED);
});

test("an open call arrives after the position in its file was forgotten", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, []);
	const { state } = await collect(home);
	// Up to 0.3.31 a sync with a later start date kept only the time of the file.
	state.file_cursors = {};
	await appendFile(path, line("response_item", call("call_slow")));
	const resumed = await collect(home, state);
	assert.deepEqual(rows(resumed), UNANSWERED);

	await appendFile(path, line("event_msg", {}));
	const grown = await collect(home, resumed.state);
	assert.deepEqual(grown.calls, []);
	await appendFile(path, line("response_item", answer("call_slow")));
	assert.deepEqual(
		rows(await collect(home, grown.state)),
		new Map([["call_slow", `${WITH_CALL} exec did call_slow`]]),
	);
});

test("an open call arrives when calls are asked for after its file was copied", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, [call("call_slow")]);
	const first = await collect(home, undefined, {}, MESSAGES);
	const copied = new Date("2026-12-20T00:00:00Z");
	await utimes(path, copied, copied);
	assert.deepEqual(rows(await collect(home, first.state)), UNANSWERED);
});

test("calls arrive from an unchanged file whose position was forgotten", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const items = [call("call_done"), answer("call_done")];
	await session(home, WITH_CALL, {}, items);
	const { state } = await collect(home, undefined, {}, MESSAGES);
	state.file_cursors = {};
	const second = await collect(home, state);
	assert.deepEqual(
		rows(second),
		new Map([["call_done", `${WITH_CALL} exec did call_done`]]),
	);
	assert.deepEqual((await collect(home, second.state)).records, []);
});

const CALLS = [{ name: "function_calls" }];
test("messages arrive when only tool calls were asked for before", async () => {
	const home = await homeWithTwoSessions();
	const calls = await collect(home, undefined, {}, CALLS);
	const both = await collect(home, undefined, {}, undefined, calls.state);
	assert.deepEqual(
		both.records.filter((r) => r.startsWith("messages")).sort(),
		[`messages ${WITH_CALL}`, `messages ${WITHOUT_CALL}`],
	);
	const next = await collect(home, both.state, {}, undefined, calls.state);
	assert.deepEqual(next.records, []);
});

test("a sync for tool calls alone goes on from the last one like it", async () => {
	const home = await homeWithTwoSessions();
	const { state } = await collect(home, undefined, {}, MESSAGES);
	const calls = await collect(home, state, {}, CALLS);
	assert.equal(calls.calls.length, 2);
	const again = await collect(home, state, {}, CALLS, calls.state);
	assert.deepEqual(again.records, []);
});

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

test("a fork that does not tell which calls are its own keeps all apart", async () => {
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

test("a fork that only the copied header of the original tells is one too", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const copied = [call("call_done"), answer("call_done")];
	await session(home, PARENT, {}, copied);
	const fork = await session(home, FORK, {}, []);
	await appendFile(
		fork,
		[
			line("session_meta", { id: PARENT, cwd: "/repo" }),
			...copied.map((item) => line("response_item", item)),
		].join(""),
	);
	const first = await collect(home);
	assert.deepEqual(
		rows(first),
		new Map([
			["call_done", `${PARENT} exec did call_done`],
			[`${FORK}:call_done`, `${FORK} exec did call_done`],
		]),
	);

	await appendFile(fork, line("response_item", call("call_new")));
	const second = await collect(home, first.state);
	assert.deepEqual(rows(first, second), rows(await collect(home)));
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

/** An ID that begins with its time, as Codex gives sessions and turns. */
const idAt = (time: string, end: number) => {
	const ms = Date.parse(time).toString(16).padStart(12, "0");
	return `${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-${String(end).padStart(12, "0")}`;
};
const ORIGINAL = idAt("2026-10-15T10:00:00Z", 1);
const COPY = idAt("2026-10-15T12:00:00Z", 2);
const COPY_OF_COPY = idAt("2026-10-15T14:00:00Z", 3);
const callIn = (turn: string, id: string) =>
	call(id, { internal_chat_message_metadata_passthrough: { turn_id: turn } });
const EARLY_TURN = idAt("2026-10-15T11:59:59.900Z", 11);
const OWN_TURN = idAt("2026-10-15T12:00:00.100Z", 12);
const LAST_TURN = idAt("2026-10-15T14:00:09Z", 13);
/** A turn ID without a time; Codex has a few of these. */
const TIMELESS_TURN = "0b8f2a52-6f0c-4b0e-9d57-3f1f5e0c7a11";

const COPIED = [callIn(EARLY_TURN, "call_early"), answer("call_early")];
/** Asks the same as the first session did, but is another call. */
const OWN = [
	{ ...callIn(OWN_TURN, "call_own"), input: "run call_early" },
	answer("call_own", "did call_early"),
];
const FORKED = { forked_from_id: ORIGINAL };
const EARLY_ROWS = [["call_early", `${ORIGINAL} exec did call_early`]] as const;
const COPY_ROWS = [
	[`${COPY}:call_early`, `${COPY} exec did call_early`],
	["call_own", `${COPY} exec did call_early`],
] as const;

test("a copied session without a stated start keeps the old keys of its own calls", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, ORIGINAL, {}, COPIED);
	await session(home, COPY, FORKED, [...COPIED, ...OWN]);
	const first = await collect(home);
	assert.equal(first.calls.length, 3);
	assert.deepEqual(rows(first), new Map([...EARLY_ROWS, ...COPY_ROWS]));

	// 0.3.31 and older stored the same calls under `call_own` and `call_early`.
	const old = structuredClone(first.state);
	for (const cursor of Object.values(old.file_cursors)) {
		delete cursor.calls_complete;
		delete cursor.messages_complete;
		delete cursor.forked_from_id;
	}
	assert.deepEqual(rows(await collect(home, old)), rows(first));
});

test("such a copied session gets the same keys when it is read in parts", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const [early, earlyAnswer] = COPIED;
	const [own, ownAnswer] = OWN;
	const copy = await session(home, COPY, FORKED, [early]);
	const first = await collect(home);
	await appendFile(copy, line("response_item", earlyAnswer));
	await appendFile(copy, line("response_item", own));
	const second = await collect(home, first.state);
	await appendFile(copy, line("response_item", ownAnswer));
	const third = await collect(home, second.state);
	assert.deepEqual(rows(first, second, third), new Map(COPY_ROWS));
	assert.deepEqual(rows(await collect(home)), new Map(COPY_ROWS));
});

test("the keys of a copied session do not depend on the original's file", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, COPY, FORKED, [...COPIED, ...OWN]);
	const alone = await collect(home);
	assert.deepEqual(rows(alone), new Map(COPY_ROWS));

	await session(home, ORIGINAL, {}, COPIED);
	const back = await collect(home, alone.state);
	assert.deepEqual(rows(back), new Map(EARLY_ROWS));
});

test("a call that 0.3.34 stored twice gets no third row", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const items = [...COPIED, ...OWN, callIn(OWN_TURN, "call_open")];
	const copy = await session(home, COPY, FORKED, items);
	const { state } = await collect(home);
	const cursor = state.file_cursors[COPY];
	assert.ok(cursor);
	const open = cursor.open_calls as Record<string, { id: string }>;
	assert.ok(open.call_open);
	open.call_open.id = `${COPY}:call_open`;
	const unchanged = await collect(home, state);
	assert.deepEqual(unchanged.records, []);

	// An open call keeps the key it was sent with; a new one gets the plain key.
	await appendFile(copy, line("response_item", answer("call_open")));
	const added = callIn(OWN_TURN, "call_added");
	await appendFile(copy, line("response_item", added));
	assert.deepEqual(
		rows(await collect(home, unchanged.state)),
		new Map([
			[`${COPY}:call_open`, `${COPY} exec did call_open`],
			["call_added", `${COPY} exec null`],
		]),
	);
});

test("a copy of a copy keeps all that it copied apart", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const last = callIn(LAST_TURN, "call_last");
	await session(home, COPY_OF_COPY, { forked_from_id: COPY }, [
		...COPIED,
		...OWN,
		last,
	]);
	assert.deepEqual(
		[...rows(await collect(home)).keys()],
		[`${COPY_OF_COPY}:call_early`, `${COPY_OF_COPY}:call_own`, "call_last"],
	);
});

test("a stated start decides alone what is copied", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const stated = { ...FORKED, subagent_history_start_ordinal: 3 };
	await session(home, COPY, stated, [
		callIn(OWN_TURN, "call_before"),
		answer("call_before"),
		callIn(EARLY_TURN, "call_after"),
	]);
	assert.deepEqual(
		[...rows(await collect(home)).keys()],
		[`${COPY}:call_before`, "call_after"],
	);
});

/** A copy without a stated start, and when each of its calls was written. */
async function copyWritten(home: string, ...calls: [string, unknown][]) {
	const copy = await session(home, COPY, FORKED, []);
	const lines = calls.map(([timestamp, payload]) =>
		JSON.stringify({ type: "response_item", timestamp, payload }),
	);
	await appendFile(copy, `${lines.join("\n")}\n`);
}

test("a copied call stays apart when the clock was set back before the copy", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	// By its ID the copied turn began after the copy was made.
	const copied = callIn(idAt("2026-10-15T13:00:00Z", 14), "call_early");
	await session(home, ORIGINAL, {}, [copied]);
	await copyWritten(home, ["2026-10-15T12:00:01.000Z", copied]);
	assert.deepEqual(
		rows(await collect(home)),
		new Map([
			["call_early", `${ORIGINAL} exec null`],
			[`${COPY}:call_early`, `${COPY} exec null`],
		]),
	);
});

// Such a call can be the copy's own, which then is stored twice after an update
// from an old version. But nothing proves it, and a late copied line looks alike.
test("a call whose turn tells no time counts as copied, however late it was written", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const timeless = (id: string) => callIn(TIMELESS_TURN, id);
	await session(home, ORIGINAL, {}, [timeless("call_late")]);
	await copyWritten(
		home,
		["2026-10-15T10:30:00.000Z", timeless("call_kept_time")],
		["2026-10-15T12:00:20.000Z", call("call_no_turn")],
		["2026-10-15T12:02:00.000Z", timeless("call_late")],
		["damaged", callIn(OWN_TURN, "call_no_time")],
	);
	const keys = [...rows(await collect(home))].map(
		([key, row]) => [String(key), row] as const,
	);
	assert.deepEqual(
		keys.filter(([, row]) => row.startsWith(ORIGINAL)).map(([key]) => key),
		["call_late"],
	);
	assert.ok(
		keys.every(
			([key, row]) => row.startsWith(ORIGINAL) || key.startsWith(`${COPY}:`),
		),
	);
	assert.ok(keys.some(([key]) => key === `${COPY}:call_late`));
});

const QUERY = { type: "search", query: "weather", queries: ["weather"] };
const SHELL = { type: "exec", command: ["ls", "-a"], timeout_ms: null };
const TOOLS = [{ type: "function", name: "calendar" }];
/** Searches and shell calls, as Codex writes them: without a name. */
const SEARCHES = [
	{ type: "web_search_call", status: "completed", action: QUERY },
	{
		type: "local_shell_call",
		call_id: "call_shell",
		status: "completed",
		action: SHELL,
	},
	{ type: "function_call_output", call_id: "call_shell", output: "a.txt" },
	{
		type: "tool_search_call",
		call_id: "call_tools",
		execution: "client",
		arguments: { query: "calendar" },
	},
	{
		type: "tool_search_output",
		call_id: "call_tools",
		status: "completed",
		execution: "client",
		tools: TOOLS,
	},
];
const SEARCH_ROWS = [
	["call_mine", "call_mine", "exec", "run call_mine", "did call_mine"],
	[`${WITH_CALL}:4`, null, "web_search", JSON.stringify(QUERY), null],
	["call_shell", "call_shell", "local_shell", JSON.stringify(SHELL), "a.txt"],
	[
		"call_tools",
		"call_tools",
		"tool_search",
		'{"query":"calendar"}',
		JSON.stringify(TOOLS),
	],
];
const callRows = (run: Run) =>
	run.calls.map((c) => [
		c.id,
		c.call_id,
		c.name,
		c.arguments,
		c.output_preview,
	]);
const homeWithSearches = async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	await session(home, WITH_CALL, {}, [
		call("call_mine"),
		answer("call_mine"),
		...SEARCHES,
	]);
	return home;
};

test("searches and shell calls are tool calls too, and no other key changes", async () => {
	const home = await homeWithSearches();
	const run = await collect(home);
	assert.deepEqual(run.skips, []);
	assert.deepEqual(callRows(run), SEARCH_ROWS);
	assert.equal(run.state.file_cursors[WITH_CALL]?.function_call_count, 4);
});

test("a shell call gets its output at a later sync, and a web search is sent once", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const path = await session(home, WITH_CALL, {}, SEARCHES.slice(0, 2));
	const first = await collect(home);
	assert.deepEqual(callRows(first), [
		[`${WITH_CALL}:2`, null, "web_search", JSON.stringify(QUERY), null],
		["call_shell", "call_shell", "local_shell", JSON.stringify(SHELL), null],
	]);
	await appendFile(path, line("response_item", SEARCHES[2]));
	const second = await collect(home, first.state);
	assert.deepEqual(callRows(second), [SEARCH_ROWS[2]]);
});

/** The position that 0.3.32 saves for the same files. */
function savedBy0332(state: Run["state"]): Run["state"] {
	for (const cursor of Object.values(state.file_cursors)) {
		cursor.calls_complete = true;
		delete cursor.messages_complete;
	}
	return state;
}

test("a file that 0.3.32 has read is read once more for searches and shell calls", async () => {
	const home = await homeWithSearches();
	const { state } = await collect(home);
	const second = await collect(home, savedBy0332(state));
	assert.deepEqual(callRows(second), SEARCH_ROWS);
	assert.deepEqual((await collect(home, second.state)).records, []);
});

test("a message with a colour code that 0.3.32 stored empty arrives, and no other", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-calls-"));
	const says = (text: string) => ({
		type: "message",
		role: "user",
		content: [{ type: "input_text", text }],
	});
	await session(home, WITH_CALL, {}, [
		says("plain"),
		says("why \u001b[31mred\u001b[0m?"),
		says("plain too"),
	]);
	const first = await collect(home, undefined, {}, MESSAGES);
	assert.deepEqual(first.skips, []);
	assert.equal(first.records.length, 3);
	const second = await collect(home, savedBy0332(first.state), {}, MESSAGES);
	assert.deepEqual(
		second.messages.map((m) => [m.id, m.content]),
		[[`${WITH_CALL}:3`, "why [31mred[0m?"]],
	);
	assert.deepEqual(
		(await collect(home, second.state, {}, MESSAGES)).records,
		[],
	);
});
