// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Text with a control character that may not be stored, such as the ESC of a
 *  terminal colour code, keeps its words. */

import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	extractProse,
	isWordless,
	mayHaveBeenStoredEmpty,
	wasStoredEmpty,
} from "./parsers.ts";

const roots: string[] = [];
after(() =>
	Promise.all(roots.map((root) => rm(root, { force: true, recursive: true }))),
);

const ESC = "\u001b";
const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const text = (words: string) => [{ text: words, type: "text" }];
const line = (n: number, rest: Record<string, unknown>, sessionId = SESSION) =>
	`${JSON.stringify({
		isSidechain: false,
		sessionId,
		timestamp: "2026-07-21T00:00:00.000Z",
		type: "user",
		uuid: uuid(n),
		...rest,
	})}\n`;
const typed = (content: unknown) => ({ message: { content } });
const result = (content: string) => ({
	content,
	tool_use_id: "c1",
	type: "tool_result",
});
const questions = [{ question: "Which colour?" }];

/** Lines whose message 0.3.64 stored empty, and the words they have now. */
const EMPTIED: [number, Record<string, unknown>, string, string | null][] = [
	[
		1,
		typed(`please look at ${ESC}[31mthis error${ESC}[0m`),
		"please look at [31mthis error[0m",
		"please look at [31mthis error[0m",
	],
	[
		2,
		{ type: "assistant", ...typed(text("a\u0000b\tc\nd")) },
		"ab\tc\nd",
		"ab\tc\nd",
	],
	[
		3,
		{
			attachment: { prompt: `stop\u0007 now`, type: "queued_command" },
			type: "attachment",
		},
		"stop now",
		"stop now",
	],
	[
		4,
		{
			...typed([result("for Claude")]),
			toolUseResult: { answers: { "Which colour?": "re\bd" }, questions },
		},
		"Which colour?\nAnswer: red",
		"Which colour?\nAnswer: red",
	],
	[
		5,
		typed(`<local-command-stdout>${ESC}[2mdone</local-command-stdout>`),
		"<local-command-stdout>[2mdone</local-command-stdout>",
		null,
	],
	[6, typed("cut\u007f here\u009b"), "cut here", "cut here"],
];
const WHOLE = [
	line(11, typed("plain words")),
	line(12, {
		...typed([result("for Claude")]),
		toolUseResult: { answers: { "Which colour?": "Blue" }, questions },
	}),
	// Windows paths look like an escape to the cheap test, and hold none.
	line(13, typed("C:\\bin\\foo\\u001b")),
];
/** A tool call and its result say nothing, whatever the result holds. */
const TOOLS = [
	line(21, {
		type: "assistant",
		...typed([{ id: "c1", input: {}, name: "Bash", type: "tool_use" }]),
	}),
	line(22, typed([result(`${ESC}[31mred${ESC}[0m`)])),
	line(23, typed(text(`${ESC}\u0007 `))),
	line(24, typed([result("done"), ...text(ESC)])),
];
const TRANSCRIPT = [
	...EMPTIED.map(([n, rest]) => line(n, rest)),
	...WHOLE,
	...TOOLS,
].join("");

async function makeHome(files: Record<string, string>) {
	const root = await mkdtemp(join(tmpdir(), "pdpp-claude-control-"));
	roots.push(root);
	const put = async (path: string, body: string) => {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), body);
	};
	await mkdir(join(root, "projects"), { recursive: true });
	for (const [path, body] of Object.entries(files)) await put(path, body);
	let state: Record<string, unknown> = {};
	return {
		add: (path: string, more: string) => appendFile(join(root, path), more),
		/** What 0.3.64 left: the same places, and no word about emptied messages. */
		forgetFormat(answersOwedTo?: number) {
			const saved = structuredClone(state);
			for (const stream of ["messages", "attachments"]) {
				const place = saved[stream] as
					| {
							file_cursors: Record<string, Record<string, unknown>>;
							local_jsonl_cursor_version: number;
					  }
					| undefined;
				if (!place) continue;
				place.local_jsonl_cursor_version = 6;
				if (answersOwedTo === undefined) continue;
				for (const file of Object.values(place.file_cursors))
					file.answer_cards = { owed_to_bytes: answersOwedTo };
			}
			state = saved;
		},
		put,
		async run(streams: string[], env: Record<string, string> = {}) {
			const { code, messages, stderr } = await runConnectorProtocolSubprocess({
				cwd: join(import.meta.dirname, "../.."),
				entrypoint: connectorEntrypoint("claude_code"),
				env: {
					CLAUDE_CODE_HOME: root,
					CLAUDE_CODE_PROJECTS_DIR: join(root, "projects"),
					...env,
				},
				start: {
					scope: { streams: streams.map((name) => ({ name })) },
					state,
					type: "START",
				},
			});
			assert.equal(code, 0, stderr);
			const records: { data: Record<string, unknown>; stream: string }[] = [];
			for (const m of messages) {
				if (m.type === "STATE") state = { ...state, [m.stream]: m.cursor };
				if (m.type === "RECORD")
					records.push({
						data: m.data as Record<string, unknown>,
						stream: m.stream,
					});
			}
			return {
				ids: (stream = "messages") =>
					records
						.filter((r) => r.stream === stream)
						.map((r) => String(r.data.id))
						.sort(),
				records,
				skips: messages.filter((m) => m.type === "SKIP_RESULT"),
			};
		},
		state: () => state,
	};
}
const MAIN = `projects/-tmp-first/${SESSION}.jsonl`;
const COPY = `projects/-tmp-first/${OTHER}.jsonl`;
const EMPTIED_IDS = EMPTIED.map(([n]) => uuid(n));
const OFF = ["sessions", "messages"];
const ON = [...OFF, "attachments"];

test("a message keeps its words without the characters that may not be stored", async () => {
	for (const [n, rest] of EMPTIED) {
		const raw = Buffer.from(line(n, rest));
		assert.ok(mayHaveBeenStoredEmpty(raw), String(n));
	}
	const home = await makeHome({ [MAIN]: TRANSCRIPT });
	const { records } = await home.run(ON);
	const messages = new Map(
		records.filter((r) => r.stream === "messages").map((r) => [r.data.id, r]),
	);
	for (const [n, , content, prose] of EMPTIED) {
		assert.equal(messages.get(uuid(n))?.data.content, content);
		assert.equal(messages.get(uuid(n))?.data.prose, prose);
	}
	// The body of a tool result stays what it was: marked, and not changed.
	const body = records.find(
		(r) => r.stream === "attachments" && r.data.parent_uuid === uuid(22),
	);
	assert.equal(body?.data.content_preview, null);
	assert.match(String(body?.data.content_binary_reason), /U\+001B/);
});

test("control characters alone are no words", () => {
	const only = { type: "user", ...typed(text(`${ESC}\u0007 `)) };
	assert.equal(isWordless(only), true);
	assert.equal(wasStoredEmpty(only), false);
	assert.equal(extractProse({ type: "user", ...typed(ESC) }), null);
	const tool = { type: "user", ...typed([result(`${ESC}[31mred`)]) };
	assert.equal(isWordless(tool), true);
	assert.equal(wasStoredEmpty(tool), false);
	const both = { type: "user", ...typed([result("done"), ...text(ESC)]) };
	assert.equal(isWordless(both), true);
	assert.equal(wasStoredEmpty(both), false);
});

for (const streams of [OFF, ON])
	test(`messages that 0.3.64 stored empty come once more, and nothing else (${streams.join(", ")})`, async () => {
		const home = await makeHome({ [MAIN]: TRANSCRIPT });
		const first = await home.run(streams);
		assert.equal(first.ids().includes(uuid(22)), streams === ON);
		home.forgetFormat();
		await home.add(MAIN, line(31, typed("new words")));
		const next = await home.run(streams);
		assert.deepEqual(next.ids(), [...EMPTIED_IDS, uuid(31)]);
		assert.deepEqual(next.ids("attachments"), []);
		const whole = (r: typeof next) =>
			r.records.filter(
				({ data, stream }) =>
					stream === "messages" && EMPTIED_IDS.includes(String(data.id)),
			);
		assert.deepEqual(whole(next), whole(first));
		assert.deepEqual((await home.run(streams)).records, []);
		assert.ok(!JSON.stringify(home.state()).includes("answer_cards"));
	});

test("a repair of answers that was under way goes on from its own place", async () => {
	const answer = (n: number) =>
		line(n, {
			...typed([result("for Claude")]),
			toolUseResult: { answers: { "Which colour?": "Blue" }, questions },
		});
	const home = await makeHome({
		[MAIN]: answer(51) + answer(52) + line(53, typed(`${ESC}[1mbold`)),
	});
	await home.run(OFF);
	// 0.3.64 still owed the first answer, and had sent the second whole.
	home.forgetFormat(Buffer.byteLength(answer(51)));
	assert.deepEqual((await home.run(OFF)).ids(), [uuid(51), uuid(53)]);
	assert.deepEqual((await home.run(OFF)).records, []);
});

test("an emptied message that stands in two conversations is not moved", async () => {
	const words = typed(`${ESC}[1mbold`);
	const home = await makeHome({
		[COPY]: line(1, words, OTHER) + line(2, words, OTHER),
		[MAIN]: line(1, words),
	});
	await home.run(ON);
	home.forgetFormat();
	assert.deepEqual((await home.run(ON)).ids(), [uuid(2)]);
	assert.deepEqual((await home.run(ON)).records, []);
});

test("with a limit per sync, each emptied message still comes exactly once", async () => {
	const home = await makeHome({
		[COPY]: line(41, typed(`${ESC}[1mbold`), OTHER),
		[MAIN]: TRANSCRIPT,
	});
	await home.run(ON);
	home.forgetFormat();
	const sent: string[] = [];
	for (let sync = 0; sync < 7; sync += 1) {
		const part = await home.run(ON, {
			PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: "1",
		});
		sent.push(...part.ids());
	}
	assert.deepEqual(sent.sort(), [...EMPTIED_IDS, uuid(41)]);
	assert.ok(!JSON.stringify(home.state()).includes("answer_cards"));
});

test("a skill, a command and a note with a colour code are stored, once", async () => {
	const body = `Use ${ESC}[31mred${ESC}[0m\n`;
	const files = {
		"commands/go.md": body,
		"projects/-tmp-first/memory/rule.md": body,
		"skills/paint/SKILL.md": `---\nname: paint\n---\n${body}`,
	};
	const home = await makeHome(files);
	const streams = ["skills", "slash_commands", "memory_notes"];
	const { records, skips } = await home.run(streams);
	assert.deepEqual(records.map((r) => r.stream).sort(), [...streams].sort());
	for (const { data } of records)
		assert.match(String(data.content), /^Use \[31mred\[0m/);
	assert.deepEqual(skips, []);
	assert.deepEqual((await home.run(streams)).records, []);
});
