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

/** What the version before saved: no file says that it was compared. */
function forgetComparison(state: State): State {
	const copy = JSON.parse(JSON.stringify(state)) as Record<
		string,
		{ file_cursors?: Record<string, Row> }
	>;
	for (const place of Object.values(copy))
		for (const cursor of Object.values(place.file_cursors ?? {})) {
			delete cursor.main_checked;
			delete cursor.main_checked_bytes;
		}
	return copy;
}

test("a message in both files stays with the main transcript, once", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	const sent = await world.sync();
	assertWithMain(world);
	assert.equal(new Set(sent).size, sent.length, "nothing is sent twice");
	assert.deepEqual(await world.sync(), []);
});

test("the sub-agent is read first, the main transcript comes later", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.sub, text(SUB));
	await world.sync();
	assertWithSub(world);
	await writeFile(world.main, text(MAIN));
	const sent = await world.sync();
	assertWithMain(world);
	assert.equal(new Set(sent).size, sent.length, "nothing is sent twice");
	assert.deepEqual(await world.sync(), []);
});

test("only the sub-agent has grown", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SHARED.slice(0, 1)));
	await world.sync();
	await appendFile(world.sub, text(SUB.slice(1)));
	const sent = await world.sync();
	assertWithMain(world);
	assert.deepEqual(sent.sort(), [`messages/${uuid(11)}`, "sessions/agent-a"]);
});

test("only the main transcript has grown", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text([said(4)]));
	await writeFile(world.sub, text(SUB));
	await world.sync();
	await appendFile(world.main, text(SHARED));
	const sent = await world.sync();
	assertWithMain(world);
	assert.equal(new Set(sent).size, sent.length, "nothing is sent twice");
	await appendFile(world.main, text([said(5)]));
	assert.deepEqual(
		(await world.sync()).sort(),
		[`messages/${uuid(5)}`, `sessions/${SESSION}`].sort(),
	);
	assertWithMain(world, 4);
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

test("a main transcript that cannot be read now takes the message back later", async (t) => {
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
	assertWithMain(world);
	assert.deepEqual(
		sent.filter((key) => !key.startsWith("sessions/")).sort(),
		[...SHARED_KEYS].sort(),
	);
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

test("a place of the version before sends only what changed hands, once", async (t) => {
	const world = await makeWorld(t);
	const second = join(world.agents, "agent-b.jsonl");
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	await writeFile(second, text([...SHARED, said(21)]));
	await writeFile(join(world.agents, "agent-c.jsonl"), text([said(31)]));
	await world.sync();
	world.state = forgetComparison(world.state);
	const messages = (
		world.state.messages as { file_cursors: Record<string, Row> }
	).file_cursors;
	assert.equal(Object.keys(messages).length, 4);
	const sent = (await world.sync()).filter(
		(key) => !key.startsWith("sessions/"),
	);
	assert.deepEqual(sent.sort(), [...SHARED_KEYS].sort());
	assertWithMain(world);
	assert.deepEqual(await world.sync(), []);
});

test("messages alone, then attachments too", async (t) => {
	const world = await makeWorld(t);
	await writeFile(world.main, text(MAIN));
	await writeFile(world.sub, text(SUB));
	await world.sync({ streams: ["sessions", "messages"] });
	await world.sync();
	assertWithMain(world);
});
