// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Messages that hold only tool calls, their results or thinking, with and
 *  without the attachments they lead to. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { makeLocalJsonlTelemetry, scanChildSource } from "./index.ts";

const dirs: string[] = [];
after(() =>
	Promise.all(dirs.map((d) => rm(d, { force: true, recursive: true }))),
);

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-claude-wordless-"));
	dirs.push(dir);
	return dir;
}

const SESSION = "11111111-1111-4111-8111-111111111111";
const line = (uuid: string, rest: Record<string, unknown>) =>
	`${JSON.stringify({
		isSidechain: false,
		sessionId: SESSION,
		timestamp: "2026-07-21T00:00:00.000Z",
		type: "user",
		uuid,
		...rest,
	})}\n`;
const blocks = (...content: unknown[]) => ({ message: { content } });
const call = {
	id: "c1",
	input: { command: "ls" },
	name: "Bash",
	type: "tool_use",
};
const result = { content: "a.txt", tool_use_id: "c1", type: "tool_result" };
const thinking = { signature: "s", thinking: "", type: "thinking" };
const picture = { source: { data: "", type: "base64" }, type: "image" };
const questions = [{ options: [{ label: "Blue" }], question: "Which name?" }];

const CALL = { type: "assistant", ...blocks(call) };
const SUMMARY = {
	isCompactSummary: true,
	message: { content: "Earlier work" },
};

const WORDLESS: Record<string, Record<string, unknown>> = {
	call: CALL,
	"call of a server tool": {
		type: "assistant",
		...blocks({ id: "c2", name: "web_search", type: "server_tool_use" }),
	},
	"calls and thinking": { type: "assistant", ...blocks(thinking, call, call) },
	"empty list": blocks(),
	"empty text": { type: "assistant", ...blocks({ text: " \n", type: "text" }) },
	"hidden thinking": {
		type: "assistant",
		...blocks({ data: "x", type: "redacted_thinking" }),
	},
	"no content": {},
	result: { ...blocks(result), toolUseResult: { stdout: "a.txt" } },
	"result with a picture": blocks({ ...result, content: [picture] }),
	thinking: { type: "assistant", ...blocks(thinking) },
};
const SAID: Record<string, Record<string, unknown>> = {
	answer: {
		...blocks(result),
		toolUseResult: { answers: { "Which name?": "Blue" }, questions },
	},
	"command echo": {
		message: { content: "<command-name>/clear</command-name>" },
	},
	"meta notice": {
		isMeta: true,
		...blocks({ text: "A notice", type: "text" }),
	},
	"pasted picture only": { imagePasteIds: [1], ...blocks(picture) },
	"picture only": blocks(picture),
	question: {
		type: "assistant",
		...blocks({ ...call, input: { questions }, name: "AskUserQuestion" }),
	},
	refusal: blocks({
		...result,
		content:
			"The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\nuse the other file",
		is_error: true,
	}),
	summary: SUMMARY,
	"text beside a call": {
		type: "assistant",
		...blocks({ text: "Look:", type: "text" }, call),
	},
	"text beside a result": blocks(result, { text: "and this", type: "text" }),
	"text that looks like a mark": { message: { content: "[tool_result]" } },
	"typed while Claude works": {
		attachment: { prompt: "stop", type: "queued_command" },
		type: "attachment",
	},
	"unknown kind": { type: "assistant", ...blocks({ type: "new_kind" }) },
};
const ALL = { ...WORDLESS, ...SAID };
/** The runtime takes only messages whose ID is a UUID. */
const uuidOf = (name: string) =>
	`00000000-0000-4000-8000-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
const EVERY_KIND = Object.entries(ALL)
	.map(([name, rest]) => line(name, rest))
	.join("");

type Child = Parameters<typeof scanChildSource>[0];
type Scope = Array<"attachments" | "messages">;
const OFF: Scope = ["messages"];
const ON: Scope = ["messages", "attachments"];

/** One transcript that is read run by run, each going on from the last. */
async function makeTranscript(text = "") {
	const path = join(await tempDir(), `${SESSION}.jsonl`);
	await writeFile(path, text);
	let cursor: Child["cursor"];
	return {
		add: (more: string) => appendFile(path, more),
		cursor: () => cursor,
		replace: (all: string) => writeFile(path, all),
		async run(streams: Scope, resources?: string[]) {
			const sent: Array<{ data: Record<string, unknown>; stream: string }> = [];
			const outcome = await scanChildSource({
				cursor,
				emitRecord: async (stream, data) => {
					sent.push({ data: data as Record<string, unknown>, stream });
				},
				emitRecords: true,
				requested: new Map(
					streams.map((name) => [
						name,
						{ name, ...(resources ? { resources } : {}) },
					]),
				) as Child["requested"],
				source: { forcedSessionId: null, path, projectDir: dirname(path) },
				telemetry: makeLocalJsonlTelemetry(),
			});
			({ cursor } = JSON.parse(JSON.stringify(outcome)) as typeof outcome);
			const of = (stream: string) => sent.filter((r) => r.stream === stream);
			return {
				attachments: of("attachments").map((r) => String(r.data.parent_uuid)),
				messages: of("messages")
					.map((r) => String(r.data.id))
					.sort(),
			};
		},
	};
}
const names = (kinds: Record<string, unknown>) => Object.keys(kinds).sort();

test("without attachments, only messages in which somebody says something are sent", async () => {
	const file = await makeTranscript(EVERY_KIND);
	assert.deepEqual((await file.run(OFF)).messages, names(SAID));
	assert.deepEqual((await file.run(OFF)).messages, []);
});

test("with attachments, every message is sent as before", async () => {
	const file = await makeTranscript(EVERY_KIND);
	assert.deepEqual((await file.run(ON)).messages, names(ALL));
	assert.equal(file.cursor()?.wordless_owed_from_bytes, undefined);
});

test("a message chosen by its ID is sent without attachments too", async () => {
	const file = await makeTranscript(EVERY_KIND);
	// The run itself drops the records that were not chosen.
	assert.ok((await file.run(OFF, ["call"])).messages.includes("call"));
});

test("attachments turned on later bring the messages that were left out, once", async () => {
	const file = await makeTranscript(EVERY_KIND);
	await file.run(OFF);
	const on = await file.run(ON);
	assert.deepEqual(on.messages, names(WORDLESS));
	assert.ok(on.attachments.includes("call"));
	assert.deepEqual(await file.run(ON), { attachments: [], messages: [] });
	assert.equal(file.cursor()?.wordless_owed_from_bytes, undefined);
});

test("messages sent before attachments were turned off are not sent again", async () => {
	const file = await makeTranscript(line("old call", CALL));
	await file.run(ON);
	await file.add(line("new call", CALL) + line("words", SUMMARY));
	assert.deepEqual((await file.run(OFF)).messages, ["words"]);
	await file.add(line("last call", CALL));
	assert.deepEqual((await file.run(ON)).messages, ["last call", "new call"]);
	assert.deepEqual((await file.run(ON)).messages, []);
});

test("a run of attachments alone, or of chosen records, leaves the messages owed", async () => {
	const file = await makeTranscript(EVERY_KIND);
	await file.run(OFF);
	assert.deepEqual((await file.run(["attachments"])).messages, []);
	await file.run(ON, ["call"]);
	assert.deepEqual((await file.run(ON)).messages, names(WORDLESS));
});

test("a transcript written anew is read again without its wordless messages", async () => {
	const file = await makeTranscript(line("old call", CALL));
	await file.run(OFF);
	await file.replace(line("words", SUMMARY) + line("call", CALL));
	assert.deepEqual((await file.run(OFF)).messages, ["words"]);
	assert.deepEqual((await file.run(ON)).messages, ["call"]);
});

test("300 random histories send all words at once and every other message once, with attachments", async () => {
	let seed = 7;
	const pick = (n: number) => {
		seed = (seed * 48_271) % 2_147_483_647;
		return seed % n;
	};
	for (let history = 0; history < 300; history += 1) {
		const file = await makeTranscript();
		const added = new Map<string, boolean>();
		const seen: string[] = [];
		for (let step = 0; step < 6; step += 1) {
			for (let i = pick(4); i > 0; i -= 1) {
				const kind = names(ALL)[pick(names(ALL).length)] ?? "call";
				const id = `${step}-${i}`;
				added.set(id, kind in SAID);
				await file.add(line(id, ALL[kind] ?? CALL));
			}
			const scope = [OFF, ON, ["attachments"] as Scope][pick(3)] ?? ON;
			const { messages } = await file.run(scope);
			if (scope === OFF) assert.ok(messages.every((id) => added.get(id)));
			seen.push(...messages);
			if (scope !== OFF && scope !== ON) continue;
			for (const [id, hasWords] of added)
				if (hasWords || scope === ON) assert.ok(seen.includes(id), id);
		}
		seen.push(...(await file.run(ON)).messages);
		assert.deepEqual(seen.sort(), [...added.keys()].sort());
	}
});

// `place-0.3.59.json` holds a transcript with every kind above and the place
// that version 0.3.59 saved after it had read messages without attachments.
// 0.3.59 did not store the words of question cards, so these are sent once more.
const CARDS = ["answer", "question", "refusal"].map(uuidOf).sort();
async function runFromPublishedPlace(streams: string[]) {
	const fixture = JSON.parse(
		await readFile(
			join(import.meta.dirname, "fixtures", "place-0.3.59.json"),
			"utf8",
		),
	) as { mtime: number; path: string; state: unknown; text: string };
	const root = await tempDir();
	const path = join(root, fixture.path);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, fixture.text);
	await utimes(path, fixture.mtime, fixture.mtime);
	let state = JSON.parse(
		JSON.stringify(fixture.state).split("<ROOT>").join(root),
	) as Record<string, unknown>;
	return {
		add: (more: string) => appendFile(path, more),
		async run() {
			const { code, messages, stderr } = await runConnectorProtocolSubprocess({
				cwd: join(import.meta.dirname, "../.."),
				entrypoint: connectorEntrypoint("claude_code"),
				env: {
					CLAUDE_CODE_HOME: root,
					CLAUDE_CODE_PROJECTS_DIR: join(root, "projects"),
				},
				start: {
					scope: { streams: streams.map((name) => ({ name })) },
					state,
					type: "START",
				},
			});
			assert.equal(code, 0, stderr);
			const sent: Record<string, string[]> = {};
			const counts: unknown[] = [];
			for (const m of messages) {
				if (m.type === "STATE") state = { ...state, [m.stream]: m.cursor };
				if (m.type !== "RECORD") continue;
				sent[m.stream] = [...(sent[m.stream] ?? []), String(m.data.id)];
				if (m.stream === "sessions") counts.push(m.data.message_count);
			}
			return { counts, sent };
		},
	};
}

test("from a place that 0.3.59 saved, nothing else is sent again and only new words come", async () => {
	const file = await runFromPublishedPlace(["sessions", "messages"]);
	assert.deepEqual((await file.run()).sent.messages?.sort(), CARDS);
	await file.add(
		line(uuidOf("new call"), CALL) + line(uuidOf("new words"), SUMMARY),
	);
	const { counts, sent } = await file.run();
	assert.deepEqual(sent.messages, [uuidOf("new words")]);
	// The session still counts every message of its transcript.
	assert.deepEqual(counts, [names(ALL).length + 2]);
	assert.deepEqual((await file.run()).sent, {});
});

test("from a place that 0.3.59 saved, attachments turned on send no other message again", async () => {
	const file = await runFromPublishedPlace(["messages", "attachments"]);
	const { sent } = await file.run();
	assert.ok((sent.attachments ?? []).length > 0);
	assert.deepEqual(sent.messages?.sort(), CARDS);
});
