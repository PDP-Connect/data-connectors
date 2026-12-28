// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A sync of a few chosen records sends only those. Whatever it left out must
 * still come with the next sync of everything.
 */

import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const session = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const message = (n: number, m: number) => `${session(n).slice(0, 34)}${n}${m}`;
const says = (n: number, m: number) =>
	`${JSON.stringify({
		type: "user",
		uuid: message(n, m),
		parentUuid: null,
		sessionId: session(n),
		isSidechain: false,
		cwd: "/repo",
		timestamp: `2026-12-0${m}T10:00:00.000Z`,
		message: { role: "user", content: `invented ${n}.${m}` },
	})}\n`;

async function withClaude(
	run: (claude: {
		/** The session a message is stored under. */
		ownerOf: (id: string) => string | undefined;
		add: (n: number, m: number, line?: string) => Promise<void>;
		sync: (
			chosen?: Record<string, string[]>,
			streams?: string[],
			env?: Record<string, string>,
		) => Promise<string[]>;
	}) => Promise<void>,
): Promise<void> {
	const home = await mkdtemp(join(tmpdir(), "claude-chosen-"));
	const folder = join(home, "projects", "-repo");
	const state: Record<string, unknown> = {};
	const owner = new Map<string, string>();
	try {
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, `${session(1)}.jsonl`), says(1, 1));
		await writeFile(join(folder, `${session(2)}.jsonl`), says(2, 1));
		await run({
			ownerOf: (id) => owner.get(id),
			add: (n, m, line = says(n, m)) =>
				appendFile(join(folder, `${session(n)}.jsonl`), line),
			sync: async (chosen = {}, streams = ["sessions", "messages"], env) => {
				const out = await runConnectorProtocolSubprocess({
					cwd: join(import.meta.dirname, "../.."),
					entrypoint: "connectors/claude_code/index.ts",
					env: {
						CLAUDE_CODE_HOME: home,
						CLAUDE_CODE_PROJECTS_DIR: join(home, "projects"),
						...env,
					},
					start: {
						type: "START",
						scope: {
							streams: streams.map((name) => ({
								name,
								...(chosen[name] ? { resources: chosen[name] } : {}),
							})),
						},
						state: { ...state },
					},
				});
				assert.equal(out.code, 0);
				const sent: string[] = [];
				for (const m of out.messages) {
					if (m.type === "STATE") state[m.stream] = m.cursor;
					if (m.type === "RECORD" && m.stream === "messages")
						owner.set(String(m.data.id), String(m.data.session_id));
					if (m.type === "RECORD")
						sent.push(`${m.stream} ${String(m.data.id).slice(-2)}`);
				}
				return sent.sort();
			},
		});
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

test("a few chosen messages first, then everything", async () => {
	await withClaude(async ({ sync }) => {
		assert.deepEqual(await sync({ messages: [message(1, 1)] }), [
			"messages 11",
			"sessions 01",
			"sessions 02",
		]);
		assert.deepEqual(await sync(), ["messages 11", "messages 21"]);
		assert.deepEqual(await sync(), []);
	});
});

test("a few chosen records between two syncs of everything hide nothing", async () => {
	await withClaude(async ({ add, sync }) => {
		await sync();
		await add(1, 2);
		await add(2, 2);
		assert.deepEqual(
			await sync({ sessions: [session(1)], messages: [message(1, 2)] }),
			["messages 12", "sessions 01"],
		);
		await add(1, 3);
		assert.deepEqual(await sync(), [
			"messages 12",
			"messages 13",
			"messages 22",
			"sessions 01",
			"sessions 02",
		]);
	});
});

for (const limit of ["BYTES", "RECORDS"])
	test(`a sync of chosen records goes on after the limit of one sync: ${limit}`, async () => {
		const env = { [`PDPP_CLAUDE_CODE_RUN_LIMIT_${limit}`]: "1" };
		await withClaude(async ({ sync }) => {
			const chosen = { messages: [message(2, 1)] };
			const sent = [
				...(await sync(chosen, ["messages"], env)),
				...(await sync(chosen, ["messages"], env)),
			];
			assert.deepEqual(sent, ["messages 21"]);
		});
		// The kind that is asked for whole goes on too.
		await withClaude(async ({ sync }) => {
			const kinds = ["messages", "attachments"];
			const chosen = { attachments: ["none"] };
			const sent = [
				...(await sync(chosen, kinds, env)),
				...(await sync(chosen, kinds, env)),
			];
			assert.deepEqual(sent, ["messages 11", "messages 21"]);
			assert.deepEqual(await sync(chosen, kinds, env), []);
		});
	});

test("chosen sessions leave the others for the next sync of all", async () => {
	await withClaude(async ({ sync }) => {
		assert.deepEqual(await sync({ sessions: [session(1)] }), [
			"messages 11",
			"messages 21",
			"sessions 01",
		]);
		assert.deepEqual(await sync(), ["sessions 01", "sessions 02"]);
	});
});

test("a message that two sessions hold stays where it was after chosen records", async () => {
	await withClaude(async ({ add, ownerOf, sync }) => {
		// Session 2 went on from session 1 and holds its first message too.
		await add(2, 1, says(1, 1).replaceAll(session(1), session(2)));
		await sync();
		const before = ownerOf(message(1, 1));
		assert.equal(before, session(2));
		await add(1, 2);
		await sync({ messages: ["none"] });
		assert.deepEqual(await sync(), ["messages 12"]);
		assert.equal(ownerOf(message(1, 1)), before);
	});
});
