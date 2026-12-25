// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * All usage totals are one record, made from one file that Claude Code rewrites
 * and that grows every day. A sync that cannot read the file must say so and
 * leave the stored totals alone.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const days = (count: number) =>
	Array.from({ length: count }, (_, day) => ({
		date: new Date(Date.UTC(2025, 0, 1 + day)).toISOString().slice(0, 10),
		messageCount: day,
		sessionCount: 1,
		toolCallCount: 2,
	}));
const stats = (count: number) =>
	JSON.stringify({
		version: 1,
		totalSessions: count,
		totalMessages: 2 * count,
		dailyActivity: days(count),
		dailyModelTokens: [],
		modelUsage: {},
	});

async function newHome(): Promise<{ home: string; file: string }> {
	const home = await mkdtemp(join(tmpdir(), "pdpp-claude-code-usage-"));
	await mkdir(join(home, "projects"));
	return { home, file: join(home, "stats-cache.json") };
}

async function sync(home: string, state: Record<string, unknown> = {}) {
	const { messages } = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/claude_code/index.ts",
		env: {
			CLAUDE_CODE_HOME: home,
			CLAUDE_CODE_PROJECTS_DIR: join(home, "projects"),
			HOME: home,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
		},
		start: { type: "START", scope: { streams: [{ name: "usage" }] }, state },
	});
	const saved = messages.flatMap((m) =>
		m.type === "STATE" && m.stream === "usage" ? [m.cursor] : [],
	);
	return {
		covered: messages.flatMap((m) =>
			m.type === "DETAIL_COVERAGE" && m.stream === "usage" ? [m.covered] : [],
		),
		done: messages.find((m) => m.type === "DONE")?.status,
		sent: messages.flatMap((m) =>
			m.type === "RECORD" && m.stream === "usage" ? [m.data] : [],
		),
		skips: messages.flatMap((m) =>
			m.type === "SKIP_RESULT" && m.stream === "usage" ? [m.reason] : [],
		),
		// A run without a new position leaves the old one in place.
		state: saved.length > 0 ? { usage: saved.at(-1) } : state,
	};
}

test("a usage file of several years arrives whole, and again when it grows", async () => {
	const { home, file } = await newHome();
	await writeFile(file, stats(2000));
	const first = await sync(home);
	assert.equal(first.sent[0]?.total_sessions, 2000);
	assert.equal(Object(first.sent[0]?.daily_activity).length, 2000);
	assert.deepEqual([first.skips, first.covered], [[], [1]]);

	await writeFile(file, stats(2001));
	const second = await sync(home, first.state);
	assert.deepEqual(
		second.sent.map((r) => r.total_sessions),
		[2001],
	);
	assert.deepEqual((await sync(home, second.state)).sent, []);
});

test("a missing usage file leaves the stored totals alone", async () => {
	const { home, file } = await newHome();
	await writeFile(file, stats(3));
	const first = await sync(home);
	assert.equal(first.sent.length, 1);

	await rm(file);
	const missing = await sync(home, first.state);
	assert.deepEqual(
		[missing.sent, missing.skips, missing.covered, missing.done],
		[[], [], [0], "succeeded"],
	);

	await writeFile(file, stats(4));
	const back = await sync(home, missing.state);
	assert.deepEqual(
		back.sent.map((r) => r.total_sessions),
		[4],
	);
});

const UNREADABLE: Record<string, (file: string) => Promise<unknown>> = {
	"is not a file": (file) => mkdir(file),
	"is only half written": (file) => writeFile(file, stats(3).slice(0, 50)),
	"holds something else": (file) => writeFile(file, "null"),
	"holds no totals": (file) => writeFile(file, '{"version":1}'),
	"holds only one of its parts": (file) =>
		writeFile(file, '{"totalSessions":900}'),
};
for (const [name, spoil] of Object.entries(UNREADABLE)) {
	test(`a usage file that ${name} is reported, and read once it is right`, async () => {
		const { home, file } = await newHome();
		await writeFile(file, stats(3));
		const first = await sync(home);

		await rm(file);
		await spoil(file);
		const bad = await sync(home, first.state);
		assert.deepEqual(
			[bad.sent, bad.skips, bad.covered],
			[[], ["source_unreadable"], []],
		);

		await rm(file, { recursive: true });
		await writeFile(file, stats(4));
		assert.deepEqual(
			(await sync(home, bad.state)).sent.map((r) => r.total_sessions),
			[4],
		);
	});
}

test("totals that an earlier version emptied come back with the next readable file", async () => {
	const { home, file } = await newHome();
	await writeFile(file, stats(3));
	// The position 0.3.45 saved after it had sent the empty record: the mark of
	// an empty text.
	const state = { usage: { file_mtimes: { [file]: 4005573543169985 } } };
	assert.deepEqual(
		(await sync(home, state)).sent.map((r) => r.total_sessions),
		[3],
	);
});
