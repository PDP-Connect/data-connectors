// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * In October 2026 Codex began to write most commands as `custom_tool_call`, and
 * call IDs of 37 characters instead of 29. The connector did not know the first
 * and accepted only the old length, so it dropped nearly every tool call.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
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
			scope: { streams: [{ name: "messages" }, { name: "function_calls" }] },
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
		delete cursor.all_calls_sent;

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
