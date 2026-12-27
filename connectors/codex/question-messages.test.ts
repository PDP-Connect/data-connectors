// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Codex can ask the person a question with choices. The question and the answer
 * are only in a tool call and its output, so without `function_calls` a
 * decision of the person was missing from the conversation.
 */

import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const SESSION = "019d922d-c38b-7e11-ae99-9187af386148";
const MESSAGES = ["messages"];
const BOTH = ["messages", "function_calls"];

const entry = (type: string, payload: unknown) =>
	`${JSON.stringify({ type, timestamp: "2026-10-15T17:34:00.000Z", payload })}\n`;
const item = (payload: unknown) => entry("response_item", payload);

const COLOR = {
	id: "color",
	header: "Color",
	question: "Which color?",
	options: [
		{ label: "Blue", description: "Calm" },
		{ label: "Green", description: "Fresh" },
	],
};
const NAME = { id: "name", header: "Name", question: "Which name?" };
const ASKED = "Which color?\n- Blue: Calm\n- Green: Fresh";

const ask = (questions: object[], callId = "call_ask") =>
	item({
		type: "function_call",
		call_id: callId,
		name: "request_user_input",
		arguments: JSON.stringify({ questions }),
	});
const reply = (output: string, callId = "call_ask") =>
	item({ type: "function_call_output", call_id: callId, output });
const chose = (answers: Record<string, string[]>) =>
	JSON.stringify({
		answers: Object.fromEntries(
			Object.entries(answers).map(([id, list]) => [id, { answers: list }]),
		),
	});

async function home(...lines: string[]) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-codex-ask-"));
	const folder = join(dir, "sessions/2026/10/15");
	await mkdir(folder, { recursive: true });
	const path = join(folder, `rollout-2026-10-15T12-26-06-${SESSION}.jsonl`);
	await writeFile(
		path,
		entry("session_meta", { id: SESSION, cwd: "/repo" }) + lines.join(""),
	);
	return { dir, path };
}

async function sync(dir: string, streams = MESSAGES, state?: unknown) {
	const { code, messages } = await runConnectorProtocolSubprocess({
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: { CODEX_HOME: dir, PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0" },
		start: {
			type: "START",
			scope: {
				streams: [...streams, "sessions"].map((name) => ({ name })),
			},
			state: state ? { messages: state } : {},
		},
	});
	assert.equal(code, 0);
	const data = (stream: string) =>
		messages.flatMap((m) =>
			m.type === "RECORD" && m.stream === stream ? [m.data] : [],
		);
	const saved = messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(saved);
	return {
		calls: data("function_calls"),
		said: data("messages").map((m) => [m.id, m.role, m.type, m.content]),
		count: data("sessions")[0]?.message_count,
		state: saved.cursor,
	};
}

const question = (content = ASKED, line = 2) => [
	`${SESSION}:${line}`,
	"assistant",
	"message",
	content,
];
const answered = (content: string, line = 3) => [
	`${SESSION}:${line}`,
	"user",
	"message",
	content,
];

test("a chosen answer is part of the conversation", async () => {
	const { dir } = await home(ask([COLOR]), reply(chose({ color: ["Blue"] })));
	const run = await sync(dir);
	assert.deepEqual(run.said, [
		question(),
		answered("Which color?\nAnswer: Blue"),
	]);
	assert.equal(run.count, 2);
	assert.deepEqual(run.calls, []);
	assert.deepEqual((await sync(dir, MESSAGES, run.state)).said, []);
});

test("a typed answer to a question without choices", async () => {
	const { dir } = await home(ask([NAME]), reply(chose({ name: ["Ada"] })));
	assert.deepEqual((await sync(dir)).said, [
		question("Which name?"),
		answered("Which name?\nAnswer: Ada"),
	]);
});

test("several questions are kept apart", async () => {
	const { dir } = await home(
		ask([COLOR, NAME]),
		reply(chose({ color: ["Blue", "Green"], name: ["Ada"] })),
	);
	assert.deepEqual((await sync(dir)).said, [
		question(`${ASKED}\n\nWhich name?`),
		answered("Which color?\nAnswer: Blue, Green\n\nWhich name?\nAnswer: Ada"),
	]);
});

for (const [name, output] of Object.entries({
	"no answer yet": undefined,
	"an empty answer": chose({ color: [] }),
	"a question that could not be asked":
		"request_user_input is unavailable in Default mode",
})) {
	test(`${name} gives the question only`, async () => {
		const lines = [ask([COLOR])];
		if (output !== undefined) lines.push(reply(output));
		const run = await sync((await home(...lines)).dir);
		assert.deepEqual(run.said, [question()]);
		assert.equal(run.count, 1);
	});
}

test("choices and answers of another shape are left out", async () => {
	const odd = { toString: 1 };
	const options = [null, 3, {}, { label: odd }, { description: odd, label: "Blue" }];
	const { dir } = await home(
		`${JSON.stringify({
			payload: {
				arguments: JSON.stringify({ questions: [null, { ...COLOR, options }] }),
				call_id: "call_ask",
				name: "request_user_input",
				type: "function_call",
			},
			timestamp: "2026-07-21T00:00:02.000Z",
			type: "response_item",
		})}\n`,
		reply(JSON.stringify({ answers: { color: { answers: [odd, "Blue"] } } })),
	);
	assert.deepEqual((await sync(dir)).said, [
		question("Which color?\n- Blue"),
		answered("Which color?\nAnswer: Blue"),
	]);
});

test("a secret answer stays private", async () => {
	const { dir } = await home(
		ask([{ ...NAME, question: "Which password?", isSecret: true }]),
		reply(chose({ name: ["hunter2"] })),
	);
	assert.deepEqual((await sync(dir)).said[1], [
		`${SESSION}:3`,
		"user",
		"message",
		"Which password?\nAnswer: (kept private)",
	]);
});

for (const streams of [MESSAGES, BOTH]) {
	test(`an answer given after a sync of ${streams.join(" and ")} is paired`, async () => {
		const { dir, path } = await home(ask([COLOR]));
		const first = await sync(dir, streams);
		assert.deepEqual(first.said, [question()]);
		// Another line first: the open question must outlast this sync too.
		await appendFile(path, entry("event_msg", {}));
		const second = await sync(dir, streams, first.state);
		assert.deepEqual(second.said, []);

		await appendFile(path, reply(chose({ color: ["Green"] })));
		const third = await sync(dir, streams, second.state);
		assert.deepEqual(third.said, [answered("Which color?\nAnswer: Green", 4)]);
		assert.equal(third.count, 2);
		assert.equal(third.calls.length, streams === BOTH ? 1 : 0);
	});
}

test("the tool calls are sent as before", async () => {
	const output = chose({ color: ["Blue"] });
	const { dir } = await home(ask([COLOR]), reply(output));
	const run = await sync(dir, BOTH);
	assert.equal(run.said.length, 2);
	assert.deepEqual(
		run.calls.map((c) => [c.id, c.name, c.arguments, c.output_preview]),
		[
			[
				"call_ask",
				"request_user_input",
				JSON.stringify({ questions: [COLOR] }),
				output,
			],
		],
	);
});
