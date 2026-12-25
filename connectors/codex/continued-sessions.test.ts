// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When a person goes back to an earlier turn, Codex continues the session in a
 * second file. Up to 0.3.28 both files used the session's line numbers as
 * message keys, so their messages replaced each other.
 */

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const A = "019d922d-c38b-7e11-ae99-9187af386148";
const B = "029d922d-c38b-7e11-ae99-9187af386149";
const FIRST = `sessions/2026/10/15/rollout-2026-10-15T17-34-00-${A}.jsonl`;
const LATER = `sessions/2026/10/15/rollout-2026-10-15T18-00-00-${A}_${B}.jsonl`;

const line = (type: string, payload: unknown) =>
	`${JSON.stringify({ type, timestamp: "2026-10-15T17:34:00.000Z", payload })}\n`;
const says = (text: string) =>
	line("response_item", {
		type: "message",
		role: "user",
		content: [{ type: "input_text", text }],
	});
const META = line("session_meta", { id: A, cwd: "/repo" });
const NO_MESSAGE = line("event_msg", {});

interface State {
	file_cursors: Record<string, Record<string, unknown>>;
	file_mtimes: Record<string, number>;
}

async function put(home: string, file: string, text: string): Promise<void> {
	await mkdir(dirname(join(home, file)), { recursive: true });
	await writeFile(join(home, file), text);
}

/** The first file has a message on line 2 only, the later one on 2, 3 and 4. */
async function splitSession(): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	await put(home, FIRST, META + says("first") + NO_MESSAGE + NO_MESSAGE);
	await put(home, LATER, META + says("a") + says("b") + says("c"));
	return home;
}

async function collect(
	home: string,
	state?: State,
	env: Record<string, string> = {},
) {
	const { code, messages } = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: {
			CODEX_HOME: home,
			PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0",
			...env,
		},
		start: {
			type: "START",
			scope: { streams: [{ name: "sessions" }, { name: "messages" }] },
			...(state ? { state: { messages: state } } : {}),
		},
	});
	assert.equal(code, 0);
	const next = messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(next);
	const records = messages.flatMap((m) => (m.type === "RECORD" ? [m] : []));
	const ofMessages = records.filter((r) => r.stream === "messages");
	const done = messages.find((m) => m.type === "DONE");
	assert.equal(done?.type === "DONE" && done.records_emitted, records.length);
	return {
		counts: records.flatMap((r) =>
			r.stream === "sessions" ? [r.data.message_count] : [],
		),
		deleted: ofMessages.flatMap((r) => (r.op === "delete" ? [r.key] : [])),
		sent: ofMessages.flatMap((r) =>
			r.op === "delete" ? [] : [`${r.data.id} ${r.data.content}`],
		),
		// Deletions must come after everything they rely on.
		deletedLast: ofMessages
			.slice(ofMessages.findIndex((r) => r.op === "delete"))
			.every((r) => r.op === "delete"),
		skips: messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m] : [])),
		state: structuredClone(next.cursor) as State,
	};
}

/** The position 0.3.28 saved: it named a later file by its path. */
async function positionOfOldVersion(home: string): Promise<State> {
	const { state } = await collect(home);
	const { [B]: later, ...cursors } = state.file_cursors;
	assert.ok(later);
	delete later.old_keys;
	return {
		...state,
		file_cursors: { ...cursors, [join(home, LATER)]: later },
	};
}

test("a new sync keeps the messages of both files", async () => {
	const home = await splitSession();
	const first = await collect(home);
	assert.deepEqual(
		first.sent.sort(),
		[`${A}:${B}:2 a`, `${A}:${B}:3 b`, `${A}:${B}:4 c`, `${A}:2 first`].sort(),
	);
	assert.deepEqual([first.deleted, first.counts], [[], [4]]);

	await put(home, LATER, META + says("a") + says("b") + says("c") + says("d"));
	const second = await collect(home, first.state);
	assert.deepEqual(second.sent, [`${A}:${B}:5 d`]);
	assert.deepEqual([second.deleted, second.counts], [[], [5]]);

	const archived = `archived_sessions/${LATER.split("/").at(-1)}`;
	await mkdir(join(home, "archived_sessions"));
	await rename(join(home, LATER), join(home, archived));
	assert.deepEqual((await collect(home, second.state)).sent, []);
});

test("a later file with a damaged first line still belongs to its session", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	await put(home, LATER, `{invalid}\n${says("later")}`);
	assert.deepEqual((await collect(home)).sent, [`${A}:${B}:2 later`]);
});

test("messages an earlier version overwrote come back, and none is doubled", async () => {
	const home = await splitSession();
	const repair = await collect(home, await positionOfOldVersion(home));
	// What an app held: the later file's messages, under the first file's keys.
	const held = new Map([
		[`${A}:2`, "a"],
		[`${A}:3`, "b"],
		[`${A}:4`, "c"],
	]);
	for (const sent of repair.sent) {
		const [id = "", text = ""] = sent.split(" ");
		held.set(id, text);
	}
	for (const id of repair.deleted) held.delete(String(id));
	assert.deepEqual(
		[...held].sort(),
		[
			[`${A}:2`, "first"],
			[`${A}:${B}:2`, "a"],
			[`${A}:${B}:3`, "b"],
			[`${A}:${B}:4`, "c"],
		].sort(),
	);
	assert.equal(repair.deletedLast, true);
	assert.deepEqual(repair.counts, [4]);
	const next = await collect(home, repair.state);
	assert.deepEqual([next.sent, next.deleted], [[], []]);
});

for (const missing of [FIRST, LATER]) {
	test(`nothing is deleted without ${missing}`, async () => {
		const home = await splitSession();
		const old = await positionOfOldVersion(home);
		const third = LATER.replace(B, B.replace("029", "039"));
		await put(home, third, META + says("x") + says("y"));
		const { state } = await collect(home, old);
		await rm(join(home, missing));
		for (const cursor of Object.values(state.file_cursors))
			delete cursor.old_keys;
		const run = await collect(home, state);
		assert.deepEqual([run.sent, run.deleted], [[], []]);
	});
}

test("nothing is deleted when the files name another session inside", async () => {
	const home = await splitSession();
	await Promise.all(
		[FIRST, LATER].map(async (file) => {
			const text = await readFile(join(home, file), "utf8");
			await put(home, file, text.replaceAll(A, A.replace("019", "059")));
		}),
	);
	const run = await collect(home, await positionOfOldVersion(home));
	assert.deepEqual(run.deleted, []);
});

test("nothing is deleted without a saved position", async () => {
	// Nobody can tell then whether another file of the session was stored.
	const home = await splitSession();
	await collect(home);
	const run = await collect(home);
	assert.deepEqual([run.sent.length, run.deleted], [4, []]);
});

test("nothing is deleted, then or later, once a file was rewritten", async () => {
	const home = await splitSession();
	const old = await positionOfOldVersion(home);
	await put(home, FIRST, META + says("rewritten"));
	const run = await collect(home, old);
	assert.deepEqual([run.sent, run.deleted], [[`${A}:2 rewritten`], []]);
	const next = await collect(home, run.state);
	assert.deepEqual([next.sent, next.deleted], [[], []]);
});

test("the move waits for the next run when this one has sent enough", async () => {
	const home = await splitSession();
	const old = await positionOfOldVersion(home);
	const other = "049d922d-c38b-7e11-ae99-9187af386149";
	await put(home, FIRST.replace(A, other), META.replace(A, other) + says("z"));
	const limited = await collect(home, old, {
		PDPP_CODEX_MAX_RECORDS_PER_RUN: "1",
	});
	assert.deepEqual([limited.sent, limited.deleted], [[`${other}:2 z`], []]);
	assert.ok(limited.skips.some((s) => s.reason === "run_cap_deferred"));
	const next = await collect(home, limited.state);
	assert.deepEqual(next.deleted.sort(), [`${A}:3`, `${A}:4`]);
});
