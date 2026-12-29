// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What one sync asks slackdump for, whose sign-in it uses, and which rows of
// the refreshed archive reach the output. A fake slackdump records its
// arguments and applies the test's SQL to a real archive schema. Synthetic
// data only.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { resolveConnectorArtifactDir } from "../../packages/polyfill-connectors/src/connector-artifact-root.ts";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type {
	DetailGapStartEntry,
	EmittedMessage,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { SLACK_API_STUB_ENV } from "./test-support.ts";

const WORKSPACE = "example";
const TOKEN = `xoxc-1-2-3-${"a".repeat(64)}`;
const NOW_S = Math.floor(Date.now() / 1000);
const DAY_S = 86_400;
const HOUR_MS = 3_600_000;

/** Slack `ts` for a moment `daysAgo` days before the test started. */
const ts = (daysAgo: number, micros = "000100"): string =>
	`${String(NOW_S - Math.round(daysAgo * DAY_S))}.${micros}`;

// The slackdump v4.4.2 tables the connector and its upkeep read.
const SCHEMA = `
  CREATE TABLE SESSION (ID INTEGER PRIMARY KEY, FINISHED SMALLINT, MODE TEXT);
  CREATE TABLE CHUNK (
    ID INTEGER PRIMARY KEY, SESSION_ID INTEGER, TYPE_ID SMALLINT NOT NULL,
    NUM_REC INTEGER, FINAL SMALLINT NOT NULL DEFAULT 0, CHANNEL_ID TEXT, THREAD_ONLY BOOLEAN,
    UNIX_TS INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE WORKSPACE (ID INTEGER PRIMARY KEY, CHUNK_ID INTEGER, TEAM TEXT, TEAM_ID TEXT, USER_ID TEXT, URL TEXT, DATA BLOB);
  CREATE TABLE CHANNEL (ID TEXT, CHUNK_ID INTEGER, NAME TEXT, DATA BLOB, PRIMARY KEY (ID, CHUNK_ID));
  CREATE TABLE CHANNEL_USER (CHANNEL_ID TEXT, USER_ID TEXT, CHUNK_ID INTEGER, PRIMARY KEY (CHANNEL_ID, USER_ID, CHUNK_ID));
  CREATE TABLE S_USER (ID TEXT, CHUNK_ID INTEGER, USERNAME TEXT, DATA BLOB, PRIMARY KEY (ID, CHUNK_ID));
  CREATE TABLE FILE (ID TEXT, CHUNK_ID INTEGER, CHANNEL_ID TEXT, MESSAGE_ID INTEGER, THREAD_ID INTEGER, MODE TEXT, DATA BLOB, PRIMARY KEY (ID, CHUNK_ID));
  CREATE TABLE MESSAGE (
    ID INTEGER, CHUNK_ID INTEGER, CHANNEL_ID TEXT, TS TEXT, THREAD_TS TEXT,
    IS_PARENT SMALLINT DEFAULT 0, NUM_FILES INTEGER DEFAULT 0, TXT TEXT, DATA BLOB,
    PRIMARY KEY (ID, CHUNK_ID)
  );
  INSERT INTO SESSION VALUES (1, 1, 'archive');
`;

const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

function workspaceSql(team: string, user: string): string {
	return `INSERT INTO WORKSPACE (CHUNK_ID, TEAM, TEAM_ID, USER_ID, URL, DATA) VALUES (1, 'x', '${team}', '${user}', 'https://example.slack.com/', '{}');`;
}

function chunkSql(id: number, channel: string, type: 0 | 1 = 0): string {
	return `INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID, THREAD_ONLY) VALUES (${String(id)}, 1, ${String(type)}, 0, 1, '${channel}', 0);`;
}

function channelSql(id: string, chunk: number): string {
	return `INSERT INTO CHANNEL VALUES ('${id}', ${String(chunk)}, '${id}', '{"is_channel":true,"is_member":true}');`;
}

function messageSql(
	channel: string,
	at: string,
	chunk: number,
	data: Record<string, unknown>,
): string {
	const text = typeof data.text === "string" ? data.text : "";
	return `INSERT INTO MESSAGE (ID, CHUNK_ID, CHANNEL_ID, TS, THREAD_TS, TXT, DATA) VALUES (${at.replace(".", "")}, ${String(chunk)}, '${channel}', '${at}', ${typeof data.thread_ts === "string" ? quote(data.thread_ts) : "NULL"}, ${quote(text)}, ${quote(JSON.stringify({ ts: at, ...data }))});`;
}

const said = (text: string, extra: Record<string, unknown> = {}) => ({
	text,
	type: "message",
	user: "U1",
	...extra,
});

interface Call {
	args: string[];
	cacheDir: string | null;
	signedInWith: string | null;
}

interface Harness {
	artifactRoot: string;
	baseArchive: string;
	calls: () => Promise<Call[]>;
	query: <T>(archive: string, sql: string) => T[];
	run: (options?: {
		allowFailedDone?: boolean;
		detailGaps?: DetailGapStartEntry[];
		env?: Record<string, string>;
		listed?: string[];
		resources?: string[];
		refreshSql?: string;
		/** Start date of `messages`. */
		since?: string;
		state?: Record<string, unknown>;
		streams?: string[];
	}) => Promise<{ messages: EmittedMessage[]; stderr: string }>;
	seed: (archive: string, sql: string) => Promise<void>;
	workspaceDir: string;
}

const FAKE_SLACKDUMP = `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const args = process.argv.slice(2);
const cacheDir = process.env.CACHE_DIR ?? null;
const saved = join(cacheDir ?? process.env.TEST_SHARED_CACHE, "session");
if (args[0] === "workspace" && args[1] === "new") {
  mkdirSync(join(saved, ".."), { recursive: true });
  writeFileSync(saved, args[args.indexOf("-token") + 1]);
}
const signedInWith = existsSync(saved) ? readFileSync(saved, "utf8") : null;
appendFileSync(process.env.TEST_CALL_LOG, JSON.stringify({ args: args.map((a) => a.startsWith("xox") ? "<secret>" : a), cacheDir, signedInWith }) + "\\n");
if (args[0] === "workspace" && args[1] === "list") {
  console.log("=> default (file: provider.bin)\\n\\nCurrent workspace is marked with ' => '.");
}
if (args[0] === "list") console.log(process.env.TEST_LISTED.split(",").join("\\n"));
if (args[0] === "resume" || args[0] === "archive") {
  if (process.env.TEST_SLACKDUMP_EXIT) {
    console.error(process.env.TEST_SLACKDUMP_ERROR);
    process.exit(Number(process.env.TEST_SLACKDUMP_EXIT));
  }
  const dir = args[0] === "archive"
    ? args[args.indexOf("-o") + 1]
    : args.find((a) => a.startsWith("/") && !a.endsWith(".toml"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "slackdump.sqlite");
  const fresh = !existsSync(file);
  const db = new DatabaseSync(file);
  if (fresh) db.exec(process.env.TEST_SCHEMA);
  db.exec(process.env.TEST_REFRESH_SQL);
  db.close();
}
`;

async function withHarness(body: (h: Harness) => Promise<void>): Promise<void> {
	const artifactRoot = await mkdtemp(join(tmpdir(), "slack-refresh-"));
	try {
		const bin = join(artifactRoot, "fake-slackdump.mjs");
		const callLog = join(artifactRoot, "calls.jsonl");
		await writeFile(bin, FAKE_SLACKDUMP);
		await chmod(bin, 0o755);
		const workspaceDir = resolveConnectorArtifactDir("slack", [WORKSPACE], {
			PDPP_CONNECTOR_ARTIFACT_ROOT: artifactRoot,
		}).root;
		await body({
			artifactRoot,
			baseArchive: join(workspaceDir, "archive"),
			calls: async () =>
				existsSync(callLog)
					? (await readFile(callLog, "utf8"))
							.trim()
							.split("\n")
							.map((line) => JSON.parse(line) as Call)
					: [],
			query: <T>(archive: string, sql: string): T[] => {
				const db = new DatabaseSync(join(archive, "slackdump.sqlite"), {
					readOnly: true,
				});
				try {
					return db.prepare(sql).all() as T[];
				} finally {
					db.close();
				}
			},
			run: async (options = {}) => {
				await rm(callLog, { force: true });
				return runConnectorProtocolSubprocess({
					allowFailedDone: options.allowFailedDone ?? false,
					cwd: PACKAGE_ROOT,
					entrypoint: connectorEntrypoint("slack"),
					env: {
						...SLACK_API_STUB_ENV,
						PDPP_CONNECTOR_ARTIFACT_ROOT: artifactRoot,
						SLACK_COOKIE: "xoxd-fake",
						SLACK_TOKEN: TOKEN,
						SLACK_WORKSPACE: WORKSPACE,
						SLACKDUMP_BIN: bin,
						TEST_CALL_LOG: callLog,
						TEST_LISTED: (options.listed ?? ["C1"]).join(","),
						TEST_REFRESH_SQL: options.refreshSql ?? "",
						TEST_SCHEMA: SCHEMA,
						TEST_SHARED_CACHE: join(artifactRoot, "shared-cache"),
						...options.env,
					},
					start: {
						scope: {
							streams: (options.streams ?? ["messages"]).map((name) => ({
								name,
								...(options.resources ? { resources: options.resources } : {}),
								...(options.since && name === "messages"
									? { time_range: { since: options.since } }
									: {}),
							})),
						},
						...(options.detailGaps ? { detail_gaps: options.detailGaps } : {}),
						state: options.state ?? {},
						type: "START",
					},
				});
			},
			seed: async (archive, sql) => {
				await mkdir(archive, { recursive: true });
				const db = new DatabaseSync(join(archive, "slackdump.sqlite"));
				try {
					db.exec(SCHEMA + sql);
				} finally {
					db.close();
				}
			},
			workspaceDir,
		});
	} finally {
		await rm(artifactRoot, { force: true, recursive: true });
	}
}

function records(
	messages: EmittedMessage[],
	stream: string,
): { data: Record<string, unknown>; op?: string }[] {
	return messages.filter(
		(m) => m.type === "RECORD" && m.stream === stream,
	) as unknown as { data: Record<string, unknown>; op?: string }[];
}

const texts = (messages: EmittedMessage[]): unknown[] =>
	records(messages, "messages")
		.map((record) => record.data.text)
		.sort();

/** What the server saves: a skip that names a stream drops its position. */
function nextState(messages: EmittedMessage[]): Record<string, unknown> {
	const skipped = new Set(
		messages.map((m) => (m.type === "SKIP_RESULT" ? m.stream : null)),
	);
	const out: Record<string, unknown> = {};
	for (const m of messages) {
		if (m.type === "STATE" && !skipped.has(m.stream)) {
			out[m.stream] = m.cursor;
		}
	}
	return out;
}

const progressTexts = (messages: EmittedMessage[]): string =>
	messages
		.map((m) => (m.type === "PROGRESS" ? m.message : ""))
		.filter(Boolean)
		.join("\n");

function resumeCall(calls: Call[]): string[] {
	const call = calls.find(({ args }) => args[0] === "resume");
	assert.ok(call, "slackdump resume was called");
	return call.args;
}

const messageCoverage = (messages: EmittedMessage[]): unknown[] => {
	const found = messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	) as { considered?: number; covered?: number } | undefined;
	return [found?.considered, found?.covered];
};

/** The stored gaps a run opens or closes, as `type stream key`. */
const gapMessages = (messages: EmittedMessage[]): string[] =>
	messages.flatMap((m) =>
		m.type === "DETAIL_GAP" || m.type === "DETAIL_GAP_RECOVERED"
			? [`${m.type} ${m.stream} ${String(m.record_key)}`]
			: [],
	);

/** What the server hands back on START for a gap a run opened. */
const pendingGap = (key: string): DetailGapStartEntry => ({
	gap_id: `gap-${key}`,
	record_key: key,
	status: "pending",
	stream: "messages",
});

/** Channel ids a resume call asks for in full: everything after the archive. */
const askedInFull = (args: string[], archive: string): string[] =>
	args.slice(args.indexOf(archive) + 1);

/** Any wording of the notice that another account's messages are here. */
const OTHER_ACCOUNT = /(another|different) Slack account/i;

/** One more slackdump session, signed in as `team`/`user`, in chunk `id`. */
const sessionSql = (id: number, team: string, user: string): string =>
	`INSERT INTO SESSION VALUES (${String(id)}, 1, 'resume');
	INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID, THREAD_ONLY) VALUES (${String(id)}, ${String(id)}, 5, 1, 1, '', 0);
	INSERT INTO WORKSPACE (CHUNK_ID, TEAM, TEAM_ID, USER_ID, URL, DATA) VALUES (${String(id)}, 'x', '${team}', '${user}', '', '{}');`;

const OWN = workspaceSql("T1", "U1");
const C1 = chunkSql(1, "C1") + channelSql("C1", 1);

test("a channel or direct message opened after the first sync is requested in full", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(20), 1, said("old channel")),
		);
		const { messages } = await h.run({
			listed: ["C1", "D2", "C3"],
			refreshSql:
				chunkSql(5, "D2") +
				channelSql("D2", 5) +
				messageSql("D2", ts(400), 5, said("first direct message")) +
				chunkSql(6, "C3") +
				channelSql("C3", 6),
			state: {
				messages: {
					archive_dir: h.baseArchive,
					channel_last_ts: { C1: ts(20) },
					last_ts: ts(20),
				},
			},
		});
		const calls = await h.calls();
		assert.deepEqual(askedInFull(resumeCall(calls), h.baseArchive), [
			"D2",
			"C3",
		]);
		const list = calls.find(({ args }) => args[0] === "list");
		assert.ok(list?.args.includes("-member-only"));
		assert.ok(!resumeCall(calls).includes("-refresh"));
		assert.ok(texts(messages).includes("first direct message"));
	});
});

test("a channel that was cut off part-way is requested in full again", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			`${OWN + C1 + messageSql("C1", ts(3), 1, said("a"))}
			INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID, THREAD_ONLY) VALUES (2, 1, 0, 100, 0, 'C2', 0);` +
				messageSql("C2", ts(3), 2, said("b")),
		);
		await h.run({ listed: ["C1", "C2"] });
		assert.deepEqual(askedInFull(resumeCall(await h.calls()), h.baseArchive), [
			"C2",
		]);
	});
});

test("every sync asks Slack; the thread sweep and the long look back run once a day", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", ts(3), 1, said("a")) +
				chunkSql(2, "C9") +
				channelSql("C9", 2),
		);
		const first = await h.run({ listed: ["C1", "C9"] });
		const daily = resumeCall(await h.calls());
		assert.equal(daily[daily.indexOf("-lookback") + 1], "p7d");
		assert.ok(daily.includes("-threads"));
		assert.equal(daily[daily.indexOf("-skip-stale-threads") + 1], "p30d");
		assert.ok(daily.includes("-files=false"));
		assert.deepEqual(
			askedInFull(daily, h.baseArchive),
			["C9"],
			"a channel that was empty is asked for once a day",
		);

		const state = nextState(first.messages);
		await h.run({ listed: ["C1", "C9"], state });
		const regular = resumeCall(await h.calls());
		assert.equal(regular[regular.indexOf("-lookback") + 1], "p1d");
		assert.ok(!regular.includes("-threads"));
		assert.deepEqual(askedInFull(regular, h.baseArchive), []);

		const cursor = state.messages as Record<string, unknown>;
		await h.run({
			listed: ["C1", "C9"],
			state: {
				...state,
				messages: {
					...cursor,
					deep_checked_at: {
						[h.baseArchive]: new Date(Date.now() - 23.9 * HOUR_MS).toISOString(),
					},
				},
			},
		});
		assert.ok(resumeCall(await h.calls()).includes("-threads"));
	});
});

test("an edit, a late reply and a deleted thread parent reach messages already synced", async () => {
	await withHarness(async (h) => {
		const edited = ts(0.4);
		const parent = ts(20);
		const gone = ts(0.5);
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", edited, 1, said("before the edit")) +
				messageSql("C1", gone, 1, said("deleted later")) +
				messageSql("C1", parent, 1, said("thread start")) +
				messageSql("C1", ts(0.1), 1, said("newest")),
		);
		const first = await h.run();
		assert.equal(records(first.messages, "messages").length, 4);
		const second = await h.run({
			refreshSql:
				chunkSql(10, "C1") +
				messageSql(
					"C1",
					edited,
					10,
					said("after the edit", { edited: { ts: ts(0.05), user: "U1" } }),
				) +
				messageSql("C1", gone, 10, {
					subtype: "tombstone",
					text: "This message was deleted.",
					type: "message",
					user: "USLACKBOT",
				}) +
				chunkSql(11, "C1", 1) +
				messageSql(
					"C1",
					ts(0.2),
					11,
					said("late reply", { thread_ts: parent }),
				),
			state: nextState(first.messages),
		});
		assert.deepEqual(
			texts(second.messages).filter((text) => text !== undefined),
			["after the edit", "late reply"],
		);
		assert.deepEqual(
			records(second.messages, "messages")
				.filter((record) => record.op === "delete")
				.map((record) => record.data.id),
			[`C1:${gone}`],
		);
		const third = await h.run({ state: nextState(second.messages) });
		assert.deepEqual(texts(third.messages), [], "nothing is read twice");
	});
});

test("an archive synced by an earlier version is read once more in full, then only its changes", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", ts(9), 1, said("before")) +
				messageSql("C1", ts(1), 1, said("newest")) +
				chunkSql(2, "C1") +
				messageSql("C1", ts(9), 2, said("edited long ago")),
		);
		const first = await h.run({
			state: {
				messages: {
					archive_dir: h.baseArchive,
					channel_last_ts: { C1: ts(1) },
					last_ts: ts(1),
				},
			},
		});
		assert.deepEqual(texts(first.messages), ["edited long ago", "newest"]);
		const second = await h.run({ state: nextState(first.messages) });
		assert.deepEqual(texts(second.messages), []);
	});
});

test("slackdump's placeholder for a thread Slack no longer has never blanks the stored message", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(3), 1, said("thread start")),
		);
		const { messages } = await h.run({
			refreshSql:
				chunkSql(7, "C1", 1) +
				messageSql("C1", ts(3), 7, {
					channel: "C1",
					replace_original: false,
					thread_ts: ts(3),
				}),
		});
		assert.deepEqual(texts(messages), ["thread start"]);
	});
});

test("the daily check drops identical older copies and keeps every version that differs", async () => {
	await withHarness(async (h) => {
		const same = ts(3);
		const changed = ts(2);
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				chunkSql(2, "C1") +
				chunkSql(3, "C1", 1) +
				channelSql("C1", 2) +
				[1, 2, 3].map((c) => messageSql("C1", same, c, said("same"))).join("") +
				messageSql("C1", changed, 1, said("v1")) +
				messageSql("C1", changed, 2, said("v2")) +
				`INSERT INTO CHANNEL_USER VALUES ('C1','U1',1), ('C1','U1',2), ('C1','U2',1);`,
		);
		await h.run();
		const kept = (sql: string) =>
			h
				.query<{ k: string }>(h.baseArchive, sql)
				.map(({ k }) => k)
				.sort();
		assert.deepEqual(
			kept("SELECT TXT || CHUNK_ID AS k FROM MESSAGE"),
			["same2", "same3", "v11", "v22"],
			"one copy per kind of chunk; both versions of the edited message",
		);
		assert.deepEqual(
			kept("SELECT USER_ID || CHUNK_ID AS k FROM CHANNEL_USER"),
			["U12", "U21"],
		);
		assert.deepEqual(kept("SELECT ID || CHUNK_ID AS k FROM CHANNEL"), ["C12"]);
	});
});

test("slackdump always works with the sign-in this sync was given, in a private folder", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(3), 1, said("a")),
		);
		await mkdir(join(h.artifactRoot, "shared-cache"));
		await writeFile(
			join(h.artifactRoot, "shared-cache", "session"),
			"another connection's sign-in",
		);
		await h.run();
		const calls = await h.calls();
		const resume = calls.find(({ args }) => args[0] === "resume");
		assert.equal(resume?.signedInWith, TOKEN);
		assert.ok(resume?.cacheDir?.startsWith(h.workspaceDir));
		assert.equal(
			existsSync(resume.cacheDir ?? ""),
			false,
			"removed after the run",
		);
	});
});

test("a folder holding another Slack account's download is left alone and never read", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			workspaceSql("T9", "U9") +
				C1 +
				messageSql("C1", ts(3), 1, said("other company")),
		);
		const refreshSql =
			OWN + chunkSql(1, "C5") + messageSql("C5", ts(2), 1, said("my own"));
		const first = await h.run({ listed: ["C5"], refreshSql });
		assert.deepEqual(texts(first.messages), ["my own"]);
		assert.doesNotMatch(progressTexts(first.messages), OTHER_ACCOUNT);
		const archive = (await h.calls()).find(({ args }) => args[0] === "archive");
		const ownDir = dirname(
			archive?.args[(archive?.args.indexOf("-o") ?? 0) + 1] ?? "",
		);
		assert.equal(dirname(ownDir), h.workspaceDir);
		assert.deepEqual(
			h.query(h.baseArchive, "SELECT TXT FROM MESSAGE").length,
			1,
		);

		const second = await h.run({
			listed: ["C5"],
			state: nextState(first.messages),
		});
		assert.equal(
			askedInFull(resumeCall(await h.calls()), join(ownDir, "archive")).length,
			0,
		);
		assert.deepEqual(texts(second.messages), []);
		assert.deepEqual(await readdir(ownDir), ["archive"]);
	});
});

test("a connection that already saved another account's messages starts over and says what to do", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			workspaceSql("T9", "U9") +
				C1 +
				messageSql("C1", ts(3), 1, said("other company")),
		);
		const first = await h.run({
			listed: ["C1"],
			refreshSql:
				OWN + chunkSql(1, "C1") + messageSql("C1", ts(9), 1, said("my own")),
			state: {
				messages: {
					archive_dir: h.baseArchive,
					channel_last_ts: { C1: ts(3) },
					last_ts: ts(3),
				},
			},
		});
		assert.deepEqual(
			texts(first.messages),
			["my own"],
			"the other account's position does not hide this account's messages",
		);
		const notice =
			/may also hold messages from another Slack account.*Only if you know that another account.*delete this Slack connection/i;
		assert.match(progressTexts(first.messages), notice);

		const second = await h.run({
			listed: ["C1"],
			state: nextState(first.messages),
		});
		assert.match(
			progressTexts(second.messages),
			notice,
			"the notice stays until the mixed data is gone",
		);
		assert.deepEqual(texts(second.messages), [], "nothing is read twice");
	});
});

test("only another sign-in that saved messages raises the mixed-account notice", async () => {
	const own = OWN + C1 + messageSql("C1", ts(3), 1, said("my own"));
	const position = {
		channel_last_ts: { C1: ts(3) },
		last_ts: ts(3),
	};
	for (const { expected, name, sql, state } of [
		{
			expected: false,
			name: "another person signed in, but no message was downloaded",
			sql: own + sessionSql(2, "T9", "U9"),
			state: position,
		},
		{
			expected: false,
			name: "a sign-in row without ids",
			sql: own + sessionSql(2, "", ""),
			state: position,
		},
		{
			expected: true,
			name: "another account's messages, then the own account again",
			sql:
				own +
				sessionSql(2, "T9", "U9") +
				"INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID, THREAD_ONLY) VALUES (3, 2, 0, 1, 1, 'C1', 0);" +
				messageSql("C1", ts(2), 3, said("other company")) +
				sessionSql(4, "T1", "U1"),
			state: position,
		},
		{
			expected: false,
			name: "a position of another account that never saved a message",
			sql: own,
			state: { account: "T9-U9", last_ts: null },
		},
		{
			expected: true,
			name: "a position another account reached with messages",
			sql: own,
			state: { ...position, account: "T9-U9" },
		},
	]) {
		await withHarness(async (h) => {
			await h.seed(h.baseArchive, sql);
			const { messages } = await h.run({
				listed: ["C1"],
				state: { messages: { archive_dir: h.baseArchive, ...state } },
			});
			assert.equal(OTHER_ACCOUNT.test(progressTexts(messages)), expected, name);
		});
	}
});

test("one failed reaction look-up owes that message only, and the next sync asks again", async () => {
	await withHarness(async (h) => {
		const popular = ts(3);
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", ts(4), 1, said("plain")) +
				messageSql(
					"C1",
					popular,
					1,
					said("popular", {
						reactions: [{ count: 2, name: "wave", users: ["U1"] }],
					}),
				),
		);
		const streams = ["messages", "reactions"];
		const failing = {
			TEST_SLACK_REACTIONS: '{"ok":false,"error":"internal_error"}',
		};
		const first = await h.run({ env: failing, streams });
		assert.deepEqual(texts(first.messages), ["plain", "popular"]);

		const second = await h.run({
			env: failing,
			state: nextState(first.messages),
			streams,
		});
		assert.deepEqual(
			texts(second.messages),
			["popular"],
			"only the owed message is read again",
		);

		// Without the reactions stream the debt is kept, not forgotten.
		const third = await h.run({ state: nextState(second.messages) });
		assert.deepEqual(texts(third.messages), []);

		const fourth = await h.run({
			env: {
				TEST_SLACK_REACTIONS: JSON.stringify({
					message: {
						reactions: [{ count: 2, name: "wave", users: ["U1", "U2"] }],
					},
					ok: true,
				}),
			},
			state: nextState(third.messages),
			streams,
		});
		assert.deepEqual(
			records(fourth.messages, "reactions").map((r) => r.data.user_id),
			["U1", "U2"],
		);

		const fifth = await h.run({ state: nextState(fourth.messages), streams });
		assert.deepEqual(texts(fifth.messages), [], "nothing is owed any more");
	});
});

test("an empty channel list from Slack is said and lowers the coverage", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(3), 1, said("a")),
		);
		const empty = await h.run({ listed: [] });
		assert.match(progressTexts(empty.messages), /empty list of your channels/);
		assert.deepEqual(messageCoverage(empty.messages), [2, 1]);

		const listed = await h.run({ state: nextState(empty.messages) });
		assert.doesNotMatch(progressTexts(listed.messages), /empty list/);
		assert.deepEqual(messageCoverage(listed.messages), [0, 0]);
	});
});

test("a sign-in Slack rejects asks for a new sign-in", async () => {
	for (const env of [
		{ TEST_SLACK_AUTH_ERROR: "invalid_auth" },
		{ TEST_SLACK_AUTH_ERROR: "token_expired" },
		{
			TEST_SLACKDUMP_ERROR: "error getting workspace info: invalid_auth",
			TEST_SLACKDUMP_EXIT: "5",
		},
	]) {
		await withHarness(async (h) => {
			const { messages } = await h.run({ allowFailedDone: true, env });
			const done = messages.findLast((m) => m.type === "DONE") as {
				error?: { recovery_hint?: unknown; retryable?: boolean };
			};
			assert.deepEqual(done.error?.recovery_hint, {
				action: "refresh_credentials",
				retryable: false,
			});
			assert.equal(done.error?.retryable, false);
		});
	}
});

test("channels that could not be collected are reported without losing the position", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			`${OWN + C1 + messageSql("C1", ts(3), 1, said("a"))}
			INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID, THREAD_ONLY) VALUES (2, 1, 0, 100, 0, 'C2', 0);` +
				channelSql("C2", 2) +
				channelSql("C3", 2) +
				`INSERT INTO CHANNEL VALUES ('C4', 2, 'C4', '{"is_channel":true,"is_member":false}');`,
		);
		const env = { PDPP_SLACK_SKIP_SLACKDUMP: "1" };
		const first = await h.run({
			env,
			state: { messages: { observed_channel_ids: ["C1", "C9"] } },
		});
		assert.deepEqual(texts(first.messages), ["a"]);
		const said1 = progressTexts(first.messages);
		assert.match(said1, /1 channel seen in earlier syncs/);
		assert.match(said1, /1 channel has not been downloaded yet/);
		assert.match(said1, /1 channel is only partly downloaded/);
		assert.match(said1, /1 public channel you are not a member of/);
		assert.deepEqual(
			messageCoverage(first.messages),
			[4, 1],
			"C2, C3 and C9 count as missing; C4 is left out by a setting",
		);

		const second = await h.run({ env, state: nextState(first.messages) });
		assert.deepEqual(texts(second.messages), [], "nothing is read twice");
	});
});

test("a separate archive for a missed channel does not bring back old messages of other channels", async () => {
	await withHarness(async (h) => {
		const edited = ts(5);
		const deleted = ts(4);
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", edited, 1, said("new text")) +
				messageSql("C1", deleted, 1, {
					hidden: true,
					subtype: "tombstone",
					text: "This message was deleted.",
					type: "message",
					user: "USLACKBOT",
				}),
		);
		await h.seed(
			join(h.workspaceDir, "archive-scoped", "missed"),
			OWN +
				C1 +
				messageSql("C1", edited, 1, said("old text")) +
				messageSql("C1", deleted, 1, said("before the deletion")) +
				chunkSql(2, "C2") +
				channelSql("C2", 2) +
				messageSql("C2", ts(3), 2, said("missed channel")),
		);
		const { messages } = await h.run({
			env: { PDPP_SLACK_SKIP_SLACKDUMP: "1" },
			state: { messages: { observed_channel_ids: ["C1", "C2"] } },
		});
		const sent = texts(messages);
		assert.ok(sent.includes("missed channel"));
		assert.ok(sent.includes("new text"));
		assert.ok(!sent.includes("old text"));
		assert.ok(!sent.includes("before the deletion"));
	});
});

test("the saved position never sends the update to an archive this sync does not read", async () => {
	await withHarness(async (h) => {
		const own = messageSql("C1", ts(3), 1, said("my own"));
		await h.seed(h.baseArchive, OWN + C1 + own);
		// Another sign-in used this folder once, so this account gets its own.
		await h.seed(
			join(h.workspaceDir, "archive-scoped", "other"),
			workspaceSql("T9", "U9") + C1,
		);
		const { messages } = await h.run({
			refreshSql: OWN + C1 + own,
			state: {
				messages: {
					archive_dir: h.baseArchive,
					channel_last_ts: { C1: ts(3) },
					last_ts: ts(3),
				},
			},
		});
		const position = nextState(messages).messages as { archive_dir: string };
		const read = position.archive_dir;
		assert.notEqual(read, h.baseArchive);
		const updated = (await h.calls()).find(({ args }) =>
			["archive", "resume"].includes(String(args[0])),
		);
		assert.ok(updated?.args.includes(read));
	});
});

test("a missed channel in two separate archives is read from the one downloaded last", async () => {
	await withHarness(async (h) => {
		const edited = ts(5);
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(6), 1, said("main")),
		);
		const missed = (text: string, at: number): string =>
			OWN +
			chunkSql(1, "C2") +
			channelSql("C2", 1) +
			messageSql("C2", edited, 1, said(text)) +
			`UPDATE CHUNK SET UNIX_TS = ${String(at)};`;
		const older = join(h.workspaceDir, "archive-scoped", "a-older");
		await h.seed(
			older,
			`${missed("old text", NOW_S - 9000)}
			INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID) VALUES (90, 1, 1, 0, 1, 'C2');` +
				chunkSql(91, "C3") +
				channelSql("C3", 91),
		);
		await h.seed(
			join(h.workspaceDir, "archive-scoped", "b-newer"),
			missed("new text", NOW_S - 60),
		);
		const env = { PDPP_SLACK_SKIP_SLACKDUMP: "1" };
		const first = await h.run({
			env,
			state: { messages: { observed_channel_ids: ["C1", "C2", "C3"] } },
		});
		assert.deepEqual(texts(first.messages), ["main", "new text"]);
		const second = await h.run({ env, state: nextState(first.messages) });
		assert.deepEqual(texts(second.messages), [], "nothing is read twice");
	});
});

test("a sync of chosen channels sends each message once", async () => {
	await withHarness(async (h) => {
		const options = { listed: ["C1"], resources: ["C1"] };
		const first = await h.run({
			...options,
			refreshSql: OWN + C1 + messageSql("C1", ts(3), 1, said("a")),
			// Reached in the main archive; says nothing about this one.
			state: { messages: { channel_last_ts: { C1: ts(1) }, last_ts: ts(1) } },
		});
		assert.deepEqual(texts(first.messages), ["a"]);
		const second = await h.run({
			...options,
			refreshSql: chunkSql(2, "C1") + messageSql("C1", ts(2), 2, said("b")),
			state: nextState(first.messages),
		});
		assert.deepEqual(texts(second.messages), ["b"]);
	});
});

test("a listed channel slackdump could not download is said, counted and kept as one stored gap", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(3), 1, said("a")),
		);
		const listed = ["C1", "C2"];
		const first = await h.run({ listed });
		assert.match(
			progressTexts(first.messages),
			/1 channel has not been downloaded yet/,
		);
		assert.deepEqual(messageCoverage(first.messages), [2, 1]);
		assert.deepEqual(gapMessages(first.messages), ["DETAIL_GAP messages C2"]);

		// The server sets a gap aside for good after a few repeats.
		const second = await h.run({
			detailGaps: [pendingGap("C2")],
			listed,
			state: nextState(first.messages),
		});
		assert.deepEqual(gapMessages(second.messages), []);
		assert.deepEqual(messageCoverage(second.messages), [1, 0]);

		const third = await h.run({
			detailGaps: [pendingGap("C2")],
			listed,
			refreshSql:
				chunkSql(5, "C2") +
				channelSql("C2", 5) +
				messageSql("C2", ts(9), 5, said("here at last")),
			state: nextState(second.messages),
		});
		assert.deepEqual(texts(third.messages), ["here at last"]);
		assert.deepEqual(gapMessages(third.messages), [
			"DETAIL_GAP_RECOVERED messages C2",
		]);
		const types = third.messages.map((m) => m.type);
		assert.ok(
			types.lastIndexOf("RECORD") < types.indexOf("DETAIL_GAP_RECOVERED"),
			"closed after the channel's messages",
		);
	});
});

test("missing channels are stored as channels when the channel list is synced too", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(3), 1, said("a")),
		);
		const { messages } = await h.run({
			listed: ["C1", "C2"],
			streams: ["channels", "messages"],
		});
		assert.deepEqual(gapMessages(messages), ["DETAIL_GAP channels C2"]);
	});
});

test("a separate archive that stopped part-way counts as unfinished", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN + C1 + messageSql("C1", ts(6), 1, said("main")),
		);
		await h.seed(
			join(h.workspaceDir, "archive-scoped", "missed"),
			OWN +
				chunkSql(1, "C2") +
				"UPDATE CHUNK SET FINAL = 0;" +
				channelSql("C2", 1) +
				messageSql("C2", ts(5), 1, said("half")),
		);
		const { messages } = await h.run({
			env: { PDPP_SLACK_SKIP_SLACKDUMP: "1" },
			state: { messages: { observed_channel_ids: ["C1", "C2"] } },
		});
		assert.match(
			progressTexts(messages),
			/1 channel is only partly downloaded/,
		);
		assert.deepEqual(messageCoverage(messages), [3, 2]);
		assert.deepEqual(gapMessages(messages), ["DETAIL_GAP messages C2"]);
	});
});

test("an unfinished channel Slack no longer lists is said without promising another try", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			`${OWN + C1 + messageSql("C1", ts(3), 1, said("a"))}
			INSERT INTO CHUNK (ID, SESSION_ID, TYPE_ID, NUM_REC, FINAL, CHANNEL_ID) VALUES (2, 1, 0, 100, 0, 'C2');` +
				channelSql("C2", 2),
		);
		const { messages } = await h.run({ listed: ["C1"] });
		const spoken = progressTexts(messages);
		assert.match(spoken, /no longer lists 1 channel/);
		assert.doesNotMatch(spoken, /The next sync tries again/);
		assert.deepEqual(messageCoverage(messages), [1, 1]);
		assert.deepEqual(gapMessages(messages), []);
	});
});

test("reading everything again does not bring back a deleted or edited message", async () => {
	await withHarness(async (h) => {
		const edited = ts(5);
		const deleted = ts(4);
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", edited, 1, said("before the edit")) +
				messageSql("C1", deleted, 1, said("before the deletion")) +
				chunkSql(3, "C1") +
				messageSql("C1", edited, 3, said("after the edit")) +
				messageSql("C1", deleted, 3, {
					hidden: true,
					subtype: "tombstone",
					text: "This message was deleted.",
					type: "message",
					user: "USLACKBOT",
				}),
		);
		await h.seed(
			join(h.workspaceDir, "archive-scoped", "missed"),
			OWN +
				C1 +
				messageSql("C1", edited, 1, said("before the edit")) +
				messageSql("C1", deleted, 1, said("before the deletion")) +
				chunkSql(2, "C2") +
				channelSql("C2", 2) +
				messageSql("C2", ts(3), 2, said("missed channel")),
		);
		const env = { PDPP_SLACK_SKIP_SLACKDUMP: "1" };
		const first = await h.run({
			env,
			state: { messages: { observed_channel_ids: ["C1", "C2"] } },
		});
		const state = nextState(first.messages);
		const settled = await h.run({ env, state });
		assert.deepEqual(texts(settled.messages), []);

		// The position of an older version does not say which start date it had.
		const { read_since: _none, ...older } = state.messages as Record<
			string,
			unknown
		>;
		const again = await h.run({ env, state: { messages: older } });
		assert.match(progressTexts(again.messages), /Reading everything again/);
		const sent = texts(again.messages);
		assert.ok(sent.includes("missed channel"));
		assert.ok(sent.includes("after the edit"));
		assert.ok(!sent.includes("before the edit"));
		assert.ok(!sent.includes("before the deletion"));
	});
});

test("after an earlier or removed start date, the older messages arrive, once", async () => {
	await withHarness(async (h) => {
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", ts(20), 1, said("old")) +
				messageSql("C1", ts(2), 1, said("new")),
		);
		const isoDaysAgo = (days: number): string =>
			new Date((NOW_S - days * DAY_S) * 1000).toISOString();
		const first = await h.run({ since: isoDaysAgo(10) });
		assert.deepEqual(texts(first.messages), ["new"]);

		const later = await h.run({
			since: isoDaysAgo(1),
			state: nextState(first.messages),
		});
		assert.deepEqual(texts(later.messages), []);

		const reactionsOnly = await h.run({
			state: nextState(later.messages),
			streams: ["reactions"],
		});
		const removed = await h.run({ state: nextState(reactionsOnly.messages) });
		assert.deepEqual(texts(removed.messages), ["new", "old"]);

		const next = await h.run({ state: nextState(removed.messages) });
		assert.deepEqual(texts(next.messages), []);
	});
});

test("reactions chosen after the messages arrive once for every message, also after a break", async () => {
	await withHarness(async (h) => {
		const liked = (text: string) =>
			said(text, { reactions: [{ name: "tada", count: 1, users: ["U1"] }] });
		await h.seed(
			h.baseArchive,
			OWN +
				C1 +
				messageSql("C1", ts(9), 1, liked("first")) +
				messageSql("C1", ts(8), 1, liked("second")) +
				chunkSql(2, "C2") +
				channelSql("C2", 2) +
				messageSql("C2", ts(7), 2, liked("other channel")),
		);
		const env = { PDPP_SLACK_SKIP_SLACKDUMP: "1" };
		const reactions = (messages: EmittedMessage[]) =>
			messages.filter((m) => m.type === "RECORD" && m.stream === "reactions")
				.length;
		const both = ["messages", "reactions"];

		const first = await h.run({ env });
		assert.equal(reactions(first.messages), 0);
		const chosen = await h.run({
			env,
			state: nextState(first.messages),
			streams: both,
		});
		assert.equal(reactions(chosen.messages), 3);
		assert.deepEqual(texts(chosen.messages), []);
		const quiet = await h.run({
			env,
			state: nextState(chosen.messages),
			streams: both,
		});
		assert.equal(reactions(quiet.messages), 0);

		// Taken off for one sync, in which a message with a reaction arrives.
		const archive = new DatabaseSync(join(h.baseArchive, "slackdump.sqlite"));
		archive.exec(
			chunkSql(3, "C1") + messageSql("C1", ts(1), 3, liked("meanwhile")),
		);
		archive.close();
		const without = await h.run({ env, state: nextState(quiet.messages) });
		assert.deepEqual(texts(without.messages), ["meanwhile"]);
		const back = await h.run({
			env,
			state: nextState(without.messages),
			streams: both,
		});
		assert.equal(reactions(back.messages), 4);
		assert.deepEqual(texts(back.messages), []);

		// Only the reactions: the position of the messages stays where it is.
		const alone = await h.run({
			env,
			state: nextState(without.messages),
			streams: ["reactions"],
		});
		assert.equal(reactions(alone.messages), 4);
		const aloneAgain = await h.run({
			env,
			state: nextState(alone.messages),
			streams: ["reactions"],
		});
		assert.equal(reactions(aloneAgain.messages), 0);

		// An older version did not save what it had read with the messages.
		const { read_with: _none, ...older } = nextState(back.messages)
			.messages as Record<string, unknown>;
		const updated = await h.run({
			env,
			state: { messages: older },
			streams: both,
		});
		assert.equal(reactions(updated.messages), 4);
		assert.deepEqual(texts(updated.messages), []);
	});
});
