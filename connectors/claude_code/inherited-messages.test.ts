// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A sub-agent's file can begin with messages of the main transcript. */

import assert from "node:assert/strict";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { mainTranscripts, makeLocalJsonlTelemetry } from "./index.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const STREAMS = ["sessions", "messages", "attachments"];
const uuid = (n: number): string =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Line = Record<string, unknown>;
const said = (n: number, extra: Line = {}): Line => ({
	isSidechain: false,
	message: { content: `invented ${n}`, role: "user" },
	sessionId: SESSION,
	timestamp: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
	type: "user",
	uuid: uuid(n),
	...extra,
});
const ranTool = (n: number): Line =>
	said(n, {
		message: {
			content: [{ id: `t${n}`, input: { n }, name: "Read", type: "tool_use" }],
			role: "assistant",
		},
		type: "assistant",
	});
const attached = (n: number): Line =>
	said(n, {
		attachment: { content: `file ${n}`, type: "file" },
		message: undefined,
		type: "attachment",
	});
const text = (lines: Line[]): string =>
	lines.map((line) => `${JSON.stringify(line)}\n`).join("");

/** The three lines that both files hold: a message, a tool call, an attachment. */
const SHARED = [said(1), ranTool(2), attached(3)];
const MAIN = [...SHARED, said(4)];
const SUB = [...SHARED, said(11, { isSidechain: true })];

/** The sessions and the messages are two passes over the files. */
const PASSES = 2;

type State = Record<string, unknown>;
type Row = Record<string, unknown>;

/** A made-up home and a server that keeps the last record of each id. */
async function makeWorld(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "pdpp-inherited-"));
	t.after(() => rm(home, { force: true, recursive: true }));
	const projects = join(home, "projects");
	const main = join(projects, "-tmp-invented", `${SESSION}.jsonl`);
	const agents = join(projects, "-tmp-invented", SESSION, "subagents");
	const sub = join(agents, "agent-a.jsonl");
	await mkdir(agents, { recursive: true });
	const rows = new Map<string, Row>();
	const world = {
		agents,
		main,
		rows,
		/** Bytes of lines that the last sync read, for both of its passes. */
		bytesRead: 0,
		state: {} as State,
		sub,
		/** `stopAfter`: only so many records arrive, and no place is saved. */
		async sync(
			options: {
				env?: Record<string, string>;
				stopAfter?: number;
				streams?: string[];
			} = {},
		): Promise<string[]> {
			const result = await runConnectorProtocolSubprocess({
				allowFailedDone: true,
				cwd: join(import.meta.dirname, "../.."),
				entrypoint: connectorEntrypoint("claude_code"),
				env: {
					CLAUDE_CODE_HOME: home,
					CLAUDE_CODE_PROJECTS_DIR: projects,
					...options.env,
				},
				start: {
					scope: {
						streams: (options.streams ?? STREAMS).map((name) => ({ name })),
					},
					state: world.state,
					type: "START",
				},
			});
			assert.equal(result.code, 0, result.stderr);
			world.bytesRead = Number(
				/"tail_bytes_parsed":(\d+)/.exec(result.stderr)?.[1] ?? Number.NaN,
			);
			const sent = result.messages
				.filter(
					(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
						m.type === "RECORD" && STREAMS.includes(m.stream),
				)
				.slice(0, options.stopAfter);
			for (const m of sent) rows.set(`${m.stream}/${String(m.key)}`, m.data);
			if (options.stopAfter === undefined) {
				const done = result.messages.at(-1);
				assert.ok(done?.type === "DONE" && done.status === "succeeded");
				for (const m of result.messages)
					if (m.type === "STATE")
						world.state = { ...world.state, [m.stream]: m.cursor };
			}
			return sent.map((m) => `${m.stream}/${String(m.key)}`);
		},
	};
	return world;
}
type World = Awaited<ReturnType<typeof makeWorld>>;

const SHARED_KEYS = [
	`messages/${uuid(1)}`,
	`messages/${uuid(2)}`,
	`attachments/${uuid(2)}:tool_use:0`,
	`attachments/${uuid(3)}`,
];

function assertWithMain({ rows }: World, mainCount = 3, subCount = 1): void {
	for (const key of SHARED_KEYS) {
		const row = rows.get(key);
		assert.equal(row?.session_id, SESSION, key);
		if (key.startsWith("messages/"))
			assert.equal(row?.subagent_session_id, null, key);
	}
	const own = rows.get(`messages/${uuid(11)}`);
	assert.equal(own?.subagent_session_id, "agent-a");
	assert.equal(rows.get(`sessions/${SESSION}`)?.message_count, mainCount);
	assert.equal(rows.get("sessions/agent-a")?.message_count, subCount);
}

function assertWithSub({ rows }: World): void {
	for (const key of SHARED_KEYS.slice(0, 2))
		assert.equal(rows.get(key)?.subagent_session_id, "agent-a", key);
	for (const key of SHARED_KEYS) assert.ok(rows.has(key), key);
	assert.equal(rows.get("sessions/agent-a")?.message_count, 3);
}

test("a message in both files stays with the main transcript, once", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	const sent = await world.sync();
	assertWithMain(world);
	assert.equal(new Set(sent).size, sent.length, "nothing is sent twice");
	assert.equal(
		world.bytesRead,
		PASSES * Buffer.byteLength(text([...MAIN, ...SUB])),
		"no file is read twice",
	);
	assert.deepEqual(await world.sync(), []);
});

test("a sync stopped after any record ends the same", async (t) => {
	const whole = await makeWorld(t);
	await writeFile(whole.main, text(MAIN));
	await writeFile(whole.sub, text(SUB));
	const count = (await whole.sync()).length;
	await Promise.all(
		Array.from({ length: count }, async (_, stopAfter) => {
			const world = await makeWorld(t);
			await writeFile(world.main, text(MAIN));
			await writeFile(world.sub, text(SUB));
			await world.sync({ stopAfter });
			await world.sync();
			assertWithMain(world);
			assert.equal(world.rows.size, whole.rows.size);
		}),
	);
});

test("a sync that stops at its limit goes on with the same outcome", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	const env = { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: "1" };
	await world.sync({ env });
	assert.ok(!world.rows.has(`messages/${uuid(11)}`), "the limit is reached");
	await world.sync({ env });
	await world.sync({ env });
	await world.sync({ env });
	assertWithMain(world);
	assert.deepEqual(await world.sync({ env }), []);
});

for (const compressed of ["main", "sub"] as const) {
	test(`the file of the ${compressed} is compressed`, async (t) => {
		const world = await makeWorld(t);
		await writeFile(world.main, text(MAIN));
		await writeFile(world.sub, text(SUB));
		const path = world[compressed];
		const compress = async (): Promise<void> => {
			await writeFile(`${path}.zst`, zstdCompressSync(await readFile(path)));
			await rm(path);
		};
		const later = await makeWorld(t);
		await compress();
		await world.sync();
		assertWithMain(world);
		await writeFile(later.main, text(MAIN));
		await writeFile(later.sub, text(SUB));
		await later.sync();
		await writeFile(
			`${later[compressed]}.zst`,
			zstdCompressSync(await readFile(later[compressed])),
		);
		await rm(later[compressed]);
		assert.deepEqual(await later.sync(), []);
	});
}

test("a main transcript that is missing leaves the message with the sub-agent", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.sub, text(SUB));
	await world.sync();
	assertWithSub(world);
	assert.deepEqual(await world.sync(), []);
});

test("an id in the content of a main line, or on a line that is no record, takes nothing", async (t) => {
	const world = await makeWorld(t);
	await writeFile(
		world.main,
		text([
			said(4, { toolUseResult: { uuid: uuid(1) } }),
			{ sessionId: SESSION, type: "system", uuid: uuid(2) },
		]) + JSON.stringify(said(3)),
	);
	await writeFile(world.sub, text(SUB));
	await world.sync();
	assertWithSub(world);
});

test("messages alone, then attachments too", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	await world.sync({ streams: ["sessions", "messages"] });
	await world.sync();
	assertWithMain(world);
});

for (const early of ["attachments", "messages"])
	test(`${early} alone, then both, sends each shared item once, with the main transcript`, async (t) => {
		const world = await makeWorld(t);
		await writeFile(world.main, text(MAIN));
		await writeFile(world.sub, text(SUB));
		await world.sync({ streams: ["sessions", early] });
		// New lines keep the place moving while the other list is owed.
		await appendFile(world.sub, text([said(12, { isSidechain: true })]));
		const sent = await world.sync();
		assert.equal(new Set(sent).size, sent.length);
		assertWithMain(world, 3, 2);
		assert.deepEqual(await world.sync(), []);
	});

test("a shared message typed while Claude works, sent late, stays with the main transcript", async (t) => {
	const world = await makeWorld(t);
	const typed = attached(5);
	typed.attachment = { prompt: "stop", type: "queued_command" };
	await writeFile(world.main, text([...MAIN, typed]));
	await writeFile(world.sub, text([...SHARED, typed, said(11, { isSidechain: true })]));
	await world.sync();
	// As 0.3.46 saved it, which did not send that message.
	const saved = world.state.messages as { local_jsonl_cursor_version: number };
	saved.local_jsonl_cursor_version = 3;
	const key = `messages/${uuid(5)}`;
	world.rows.delete(key);
	assert.deepEqual(await world.sync(), [key]);
	assert.equal(world.rows.get(key)?.subagent_session_id, null);
	assert.deepEqual(await world.sync(), []);
});

test("a grown main transcript and a grown sub-agent: only the added lines are read", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	await world.sync();
	const added = [text([said(5)]), text([said(12, { isSidechain: true })])];
	await appendFile(world.main, added[0] ?? "");
	await appendFile(world.sub, added[1] ?? "");
	const sent = await world.sync();
	assert.equal(world.bytesRead, PASSES * Buffer.byteLength(added.join("")));
	assert.deepEqual(
		sent.sort(),
		[
			`messages/${uuid(5)}`,
			`messages/${uuid(12)}`,
			`sessions/${SESSION}`,
			"sessions/agent-a",
		].sort(),
	);
	assertWithMain(world, 4, 2);
});

test("a new sub-agent of a main transcript read before: that one is read again, once", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await world.sync();
	await writeFile(world.sub, text(SUB));
	const sent = await world.sync();
	assert.deepEqual(sent.sort(), [`messages/${uuid(11)}`, "sessions/agent-a"]);
	assertWithMain(world);
	assert.equal(
		world.bytesRead,
		PASSES * Buffer.byteLength(text([...MAIN, ...SUB])),
	);
	assert.deepEqual(await world.sync(), []);
	assert.equal(world.bytesRead, 0);
});

test("a place of the version before: no old file is read, and nothing is sent", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	await world.sync();
	// That version saved the same place, and counted the shared lines twice.
	const saved = world.state.sessions as {
		session_aggregates: Record<string, Row>;
	};
	const before = saved.session_aggregates["agent-a"];
	assert.equal(before?.message_count, 1);
	Object.assign(before ?? {}, { message_count: 3 });
	assert.deepEqual(await world.sync(), []);
	assert.equal(world.bytesRead, 0);
	await appendFile(world.sub, text([said(12, { isSidechain: true })]));
	const sent = await world.sync();
	assert.deepEqual(sent.sort(), [`messages/${uuid(12)}`, "sessions/agent-a"]);
	assert.equal(world.rows.get("sessions/agent-a")?.message_count, 4);
});

test("a main transcript that cannot be read now leaves its messages with the sub-agent", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await world.sync();
	await writeFile(world.sub, text(SUB));
	const kept = await readFile(world.main);
	await rm(world.main);
	await writeFile(`${world.main}.zst`, "not a compressed file");
	await world.sync();
	assertWithSub(world);
	await rm(`${world.main}.zst`);
	await writeFile(world.main, kept);
	const sent = await world.sync();
	assert.deepEqual(
		sent.filter((key) => !key.startsWith("sessions/")),
		[],
		"what is stored stays",
	);
	assertWithSub(world);
});

for (const readBefore of [true, false]) {
	test(`a main line that is not sent, because no session is known yet, stays with the sub-agent (main read before: ${readBefore})`, async (t) => {
		const world = await makeWorld(t);
		const early = said(1, { sessionId: undefined });
		await writeFile(world.main, text([early, said(4)]));
		if (readBefore) await world.sync();
		await writeFile(world.sub, text([early, said(11)]));
		await world.sync();
		const messages = [...world.rows.keys()].filter((key) =>
			key.startsWith("messages/"),
		);
		assert.deepEqual(
			messages.sort(),
			[1, 4, 11].map((n) => `messages/${uuid(n)}`),
		);
		assert.equal(world.rows.get("sessions/agent-a")?.message_count, 2);
	});
}

test("a main transcript whose read fails partway holds nothing back, even if it can be read again", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	const main = {
		forcedSessionId: null,
		path: world.main,
		projectDir: "-tmp-invented",
	};
	const sub = {
		forcedSessionId: SESSION,
		mainPath: world.main,
		path: world.sub,
		projectDir: "-tmp-invented",
	};
	const withMain = mainTranscripts([main, sub], makeLocalJsonlTelemetry());
	const failed = withMain(main, true, async (isElsewhere) => {
		assert.equal(isElsewhere?.(uuid(1)), false);
		throw new Error("invented read error");
	});
	await assert.rejects(failed, /invented read error/);
	const isElsewhere = await withMain(sub, true, async (check) => check);
	assert.notEqual(isElsewhere?.(uuid(1)), true);
	// Without that failure the same file does hold its messages back.
	const unread = mainTranscripts([main, sub], makeLocalJsonlTelemetry());
	const check = await unread(sub, true, async (found) => found);
	assert.equal(check?.(uuid(1)), true);
});

test("a sub-agent that was read and then rewritten: its summary counts what is sent under it", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	await world.sync();
	await writeFile(
		world.sub,
		text([...SHARED, said(12, { isSidechain: true })]),
	);
	await world.sync();
	assert.equal(
		world.rows.get(`messages/${uuid(1)}`)?.subagent_session_id,
		"agent-a",
	);
	assert.equal(world.rows.get("sessions/agent-a")?.message_count, 3);
});
