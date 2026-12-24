// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A saved position passes records the runtime drops because they are before
 * the start date. An earlier start date, or none, must still bring them.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const OLD = "019d922d-c38b-4e11-ae99-9187af386148";
const NEW = "029d922d-c38b-4e11-ae99-9187af386149";
const DEC_5 = "2026-12-05T00:00:00Z";
const DEC_8 = "2026-12-08T00:00:00Z";

const says = (session: string, day: string) =>
	`${JSON.stringify({
		type: "user",
		uuid: `${session.slice(0, 34)}${day}`,
		parentUuid: null,
		sessionId: session,
		isSidechain: false,
		cwd: "/repo",
		timestamp: `2026-12-${day}T10:00:00.000Z`,
		message: { role: "user", content: `said on ${day}` },
	})}\n`;

/** One session goes on across 5 December, the other begins after it. */
async function withHome(
	run: (home: string, file: (session: string) => string) => Promise<void>,
): Promise<void> {
	const home = await mkdtemp(join(tmpdir(), "claude-start-date-"));
	const file = (session: string) =>
		join(home, "projects", "-repo", `${session}.jsonl`);
	try {
		await mkdir(dirname(file(OLD)), { recursive: true });
		await writeFile(file(OLD), says(OLD, "01") + says(OLD, "10"));
		await writeFile(file(NEW), says(NEW, "11"));
		await run(home, file);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

async function sync(
	home: string,
	since?: string | Record<string, string>,
	state?: Record<string, unknown>,
	streams = ["sessions", "messages"],
) {
	const out = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/claude_code/index.ts",
		env: {
			CLAUDE_CODE_HOME: home,
			CLAUDE_CODE_PROJECTS_DIR: join(home, "projects"),
		},
		start: {
			type: "START",
			scope: {
				streams: streams.map((name) => {
					const from = typeof since === "string" ? since : since?.[name];
					return { name, ...(from ? { time_range: { since: from } } : {}) };
				}),
			},
			...(state ? { state } : {}),
		},
	});
	assert.equal(out.code, 0);
	const next: Record<string, unknown> = { ...state };
	const sent: string[] = [];
	for (const message of out.messages) {
		if (message.type === "STATE") next[message.stream] = message.cursor;
		if (message.type !== "RECORD") continue;
		const { started_at, timestamp } = message.data;
		sent.push(
			`${message.stream} ${String(started_at ?? timestamp).slice(8, 10)}`,
		);
	}
	return { sent: sent.sort(), state: next };
}

const ALL_MESSAGES = ["messages 01", "messages 10", "messages 11"];

test("removing the start date brings what it left out, once", async () => {
	await withHome(async (home) => {
		const narrow = await sync(home, DEC_5);
		assert.deepEqual(narrow.sent, [
			"messages 10",
			"messages 11",
			"sessions 11",
		]);
		const wide = await sync(home, undefined, narrow.state);
		// The session of 11 December was already sent and has not changed.
		assert.deepEqual(wide.sent, [...ALL_MESSAGES, "sessions 01"]);
		assert.deepEqual((await sync(home, undefined, wide.state)).sent, []);
	});
});

test("an earlier start date brings what it adds", async () => {
	await withHome(async (home) => {
		const narrow = await sync(home, DEC_8);
		const wider = await sync(home, "2026-12-01T00:00:00Z", narrow.state);
		assert.deepEqual(wider.sent, [...ALL_MESSAGES, "sessions 01"]);
	});
});

test("the same or a later start date sends nothing again", async () => {
	await withHome(async (home) => {
		const first = await sync(home, DEC_5);
		const same = await sync(home, DEC_5, first.state);
		assert.deepEqual(same.sent, []);
		assert.deepEqual((await sync(home, DEC_8, same.state)).sent, []);
	});
});

test("messages alone follow the same rule", async () => {
	await withHome(async (home) => {
		const narrow = await sync(home, DEC_5, undefined, ["messages"]);
		const wide = await sync(home, undefined, narrow.state, ["messages"]);
		assert.deepEqual(wide.sent, ALL_MESSAGES);
	});
});

test("a file that cannot be read when the start date is removed is read later", async () => {
	await withHome(async (home, file) => {
		const narrow = await sync(home, DEC_5);
		await rm(file(OLD));
		const without = await sync(home, undefined, narrow.state);
		await writeFile(file(OLD), says(OLD, "01") + says(OLD, "10"));
		const back = await sync(home, undefined, without.state);
		assert.deepEqual(back.sent, ["messages 01", "messages 10", "sessions 01"]);
	});
});

test("each kind of record has its own start date", async () => {
	await withHome(async (home) => {
		const narrow = await sync(home, {
			sessions: DEC_5,
			messages: "2026-12-11T00:00:00Z",
		});
		assert.deepEqual(narrow.sent, ["messages 11", "sessions 11"]);
		const wider = await sync(
			home,
			{ sessions: DEC_5, messages: DEC_8 },
			narrow.state,
		);
		assert.deepEqual(wider.sent, ["messages 10", "messages 11"]);
	});
});

/** Saves a tool result of 1 December next to the older session. */
async function addToolResult(file: string): Promise<void> {
	const result = join(file.replace(/\.jsonl$/, ""), "tool-results", "a.txt");
	await mkdir(dirname(result), { recursive: true });
	await writeFile(result, "result");
	const saved = new Date("2026-12-01T10:00:00Z");
	await utimes(result, saved, saved);
}

test("a saved tool result arrives after a sync that did not ask for it", async () => {
	await withHome(async (home, file) => {
		await addToolResult(file(OLD));
		const all = ["sessions", "messages", "attachments"];
		const narrow = await sync(home, DEC_5, undefined, all);
		assert.ok(!narrow.sent.includes("attachments 01"));
		const between = await sync(home, undefined, narrow.state, ["sessions"]);
		const wide = await sync(home, undefined, between.state, [
			"sessions",
			"attachments",
		]);
		assert.deepEqual(wide.sent, ["attachments 01"]);
		const again = await sync(home, undefined, wide.state, [
			"sessions",
			"attachments",
		]);
		assert.deepEqual(again.sent, []);
	});
});

for (const first of [["sessions"], ["messages"], ["sessions", "messages"]]) {
	test(`a saved tool result arrives when attachments are added to ${first.join(" and ")}`, async () => {
		await withHome(async (home, file) => {
			await addToolResult(file(OLD));
			const before = await sync(home, undefined, undefined, first);
			const after = await sync(home, undefined, before.state, [
				...first,
				"attachments",
			]);
			assert.ok(after.sent.includes("attachments 01"));
		});
	});
}
