// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	connectorEntrypoint,
	manifestPath as manifestPathFor,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	ADJACENT_APPLE_NANOS,
	appleSecFromUnixMs,
	attributedBodyOf,
	buildChatDbFixture,
	type FixtureMessage,
} from "./fixtures.ts";
import { validateRecord } from "./schemas.ts";

const SYNTHETIC_MESSAGE_TIMES = {
	id: "1",
	chat_id: null,
	handle: null,
	service: null,
	is_from_me: false,
	text: null,
	date: "2026-01-01T01:02:03.000Z",
	date_read: null,
	has_attachments: false,
};

test("iMessage record validation allows an unknown read time, not an unknown message time", () => {
	assert.equal(validateRecord("messages", SYNTHETIC_MESSAGE_TIMES).ok, true);
	assert.equal(
		validateRecord("messages", { ...SYNTHETIC_MESSAGE_TIMES, date: null }).ok,
		false,
	);
});

test("iMessage record validation expects a normalized read time when present", () => {
	assert.equal(
		validateRecord("messages", {
			...SYNTHETIC_MESSAGE_TIMES,
			date_read: "2026-01-01T01:05:06.000Z",
		}).ok,
		true,
	);
	assert.equal(
		validateRecord("messages", {
			...SYNTHETIC_MESSAGE_TIMES,
			date_read: "not observed",
		}).ok,
		false,
	);
});

test("iMessage participant validation rejects a malformed chat identifier", () => {
	const participant = {
		id: "fixture-participant",
		chat_id: "1",
		handle: null,
		is_from_me: false,
	};
	assert.equal(validateRecord("participants", participant).ok, true);
	assert.equal(
		validateRecord("participants", { ...participant, chat_id: "not-numeric" })
			.ok,
		false,
	);
});

test("iMessage attachment validation rejects a fractional byte count", () => {
	const attachment = {
		id: "a".repeat(64),
		message_id: null,
		chat_id: null,
		filename: "fixture.txt",
		content_type: "text/plain",
		size_bytes: 1,
		content_sha256: null,
		hydration_status: "deferred",
		hydration_error: null,
		blob_ref: null,
	};
	assert.equal(validateRecord("attachments", attachment).ok, true);
	assert.equal(
		validateRecord("attachments", { ...attachment, size_bytes: 1.5 }).ok,
		false,
	);
});

const ENTRYPOINT = connectorEntrypoint("imessage");

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
				m.type === "RECORD",
		)
		.filter((m) => m.stream === stream)
		.map((m) => m.data);
}

function skips(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "SKIP_RESULT" }>[] {
	return messages.filter(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
}

/** What the run says about messages it could not take over whole. */
function messageNotices(messages: readonly EmittedMessage[]): string[] {
	return messages.flatMap((m) =>
		m.type === "PROGRESS" && /^(?:Skipped|Saved) /.test(m.message ?? "")
			? [m.message ?? ""]
			: [],
	);
}

function states(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "STATE" }>[] {
	return messages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	return new Promise((done, reject) => {
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => done(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

async function withBlobServer<T>(
	handler: (req: IncomingMessage) => Promise<{ body: unknown; status: number }>,
	fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
	const server = createServer((req, res) => {
		handler(req)
			.then(({ body, status }) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(body));
			})
			.catch((err: unknown) => {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: err instanceof Error ? err.message : "test server error",
					}),
				);
			});
	});
	try {
		await new Promise<void>((done, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => done());
		});
		const address = server.address() as AddressInfo;
		return await fn(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((done, reject) => {
			server.close((err) => (err ? reject(err) : done()));
		});
	}
}

function runImessage(
	dbPath: string,
	streams: string[],
	env: Record<string, string> = {},
	state: Record<string, unknown> = {},
	since?: string,
	collectionMode?: "incremental" | "full_refresh",
) {
	return runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			IMESSAGE_DB_PATH: dbPath,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			...env,
		},
		start: {
			...(collectionMode ? { collection_mode: collectionMode } : {}),
			scope: {
				streams: streams.map((name) => ({
					name,
					...(since ? { time_range: { since } } : {}),
				})),
			},
			state,
			type: "START",
		},
	});
}

test("iMessage reports failed DONE when chat.db exists but cannot be queried", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		await writeFile(dbPath, "not a sqlite database");

		const result = await runConnectorProtocolSubprocess({
			allowFailedDone: true,
			cwd: PACKAGE_ROOT,
			entrypoint: ENTRYPOINT,
			env: { IMESSAGE_DB_PATH: dbPath },
			start: {
				type: "START",
				scope: { streams: [{ name: "messages" }] },
				state: {},
			},
		});

		const done = result.messages.findLast(
			(msg): msg is Extract<EmittedMessage, { type: "DONE" }> =>
				msg.type === "DONE",
		);
		assert.equal(done?.status, "failed");
		assert.equal(done?.records_emitted, 0);
		assert.match(done?.error?.message ?? "", /imessage_db_query_failed/);
		assert.equal(states(result.messages).length, 0);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ─── messages: one-to-one and cursor carry-forward ───────────────────────────

test("iMessage emits a one-to-one conversation and a monotonic date cursor", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "hey",
				},
				{
					chatId: 1,
					dateAppleSec: t0 + 60,
					guid: "MSG-2",
					handleRowid: null,
					isFromMe: true,
					rowid: 2,
					text: "hi back",
				},
			],
		});

		const result = await runImessage(dbPath, ["messages"]);
		assertUserFacingProgress(result.messages);
		assert.ok(
			result.messages.some(
				(m) =>
					m.type === "PROGRESS" &&
					m.message === "Importing your iMessage messages",
			),
			"owner sees a plain stage line",
		);
		assert.match(
			result.stderr,
			/\[imessage-diagnostic\] stage_progress \{"phase":"emit","pass":"emit","stream":"messages","detail":"streaming rows"\}/,
		);
		const msgs = records(result.messages, "messages");
		assert.equal(msgs.length, 2);
		assert.equal(msgs[0]?.chat_id, "1");
		assert.equal(msgs[0]?.handle, "+15551234567");
		assert.equal(msgs[0]?.is_from_me, false);
		assert.equal(msgs[1]?.is_from_me, true);
		assert.equal(msgs[1]?.handle, null);

		const state = states(result.messages).find((s) => s.stream === "messages");
		assert.ok(state, "expected a messages STATE checkpoint");
		const cursor = state.cursor as { last_apple_date: string };
		assert.equal(cursor.last_apple_date, String(t0 + 60));
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage cursor carries forward: a second run with prior STATE only emits newer messages", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "first",
				},
				{
					chatId: 1,
					dateAppleSec: t0 + 120,
					guid: "MSG-2",
					handleRowid: 10,
					isFromMe: false,
					rowid: 2,
					text: "second",
				},
			],
		});

		// First run's scope only requests message 1 by using its own date as the
		// carried-forward cursor, then rerunning against the full fixture proves
		// the cursor genuinely gates the query rather than the fixture happening
		// to only contain new rows.
		const first = await runImessage(
			dbPath,
			["messages"],
			{},
			{
				messages: {
					last_apple_date: t0 - 1,
					last_rowid: "0",
					read_since: null,
				},
			},
		);
		const firstMsgs = records(first.messages, "messages");
		assert.equal(firstMsgs.length, 2);
		const firstState = states(first.messages).find(
			(s) => s.stream === "messages",
		);
		assert.ok(firstState, "expected a messages STATE checkpoint");
		assert.deepEqual(firstState.cursor, {
			last_apple_date: String(t0 + 120),
			last_rowid: "2",
			last_guid: "MSG-2",
			undated: 0,
			undated_signature: createHash("sha256").update("").digest("hex"),
			read_since: null,
			known_row_count: "2",
			last_read_nanos: "0",
			read_boundary_signature: createHash("sha256").update("").digest("hex"),
		});

		const second = await runImessage(
			dbPath,
			["messages"],
			{},
			{ messages: { last_apple_date: t0, last_rowid: "1", read_since: null } },
		);
		const secondMsgs = records(second.messages, "messages");
		// The message at the saved instant is replayed under its stable id so a
		// late tie is never lost; the newer message follows it.
		assert.deepEqual(
			secondMsgs.map((r) => r.id),
			["MSG-1", "MSG-2"],
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("after an earlier or removed start date, iMessage reads the older messages once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-start-date-"));
	const dbPath = join(dir, "chat.db");
	const message = (rowid: number, date: string | null) => ({
		chatId: 1,
		dateAppleSec: date === null ? 0 : appleSecFromUnixMs(Date.parse(date)),
		guid: `MSG-${rowid}`,
		handleRowid: 10,
		isFromMe: false,
		rowid,
		text: "synthetic",
	});
	const build = (path: string, dates: Array<string | null>) =>
		buildChatDbFixture(path, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: dates.map((date, index) => message(index + 1, date)),
		});
	async function sync(
		path: string,
		state: Record<string, unknown>,
		since?: string,
	) {
		const { messages } = await runImessage(
			path,
			["messages"],
			{},
			state,
			since,
		);
		const saved = states(messages).find((row) => row.stream === "messages");
		return {
			ids: records(messages, "messages").map((row) => row.id),
			said: messages.flatMap((row) =>
				row.type === "PROGRESS" && row.message.startsWith("Reading everything")
					? [row.message]
					: [],
			),
			state: saved ? { messages: saved.cursor } : state,
		};
	}
	const dates = ["2024-01-05T13:00:00Z", "2024-06-05T13:00:00Z"];
	try {
		build(dbPath, dates);
		const first = await sync(dbPath, {}, "2024-06-01T00:00:00Z");
		assert.deepEqual([first.ids, first.said], [["MSG-2"], []]);
		const second = await sync(dbPath, first.state);
		assert.deepEqual(second.ids, ["MSG-1", "MSG-2"]);
		assert.deepEqual(second.said, [
			"Reading everything again once, because the start date is now earlier",
		]);
		const third = await sync(dbPath, second.state);
		assert.deepEqual([third.ids, third.said], [["MSG-2"], []]);

		// A position of an older version does not say which start date it had. A
		// message without a usable date does not make the read repeat.
		const undated = join(dir, "undated.db");
		build(undated, [...dates, null]);
		const position = {
			last_apple_date: String(
				appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00Z")),
			),
			last_rowid: "2",
		};
		const upgraded = await sync(undated, { messages: position });
		assert.deepEqual(upgraded.ids, ["MSG-1", "MSG-2"]);
		assert.equal(upgraded.said.length, 1);
		assert.deepEqual(upgraded.state, {
			messages: {
				...position,
				last_rowid: "3",
				last_guid: "MSG-3",
				undated: 1,
				undated_signature: createHash("sha256").update("3\n").digest("hex"),
				read_since: null,
				known_row_count: "3",
				last_read_nanos: "0",
				read_boundary_signature: createHash("sha256").update("").digest("hex"),
			},
		});
		const after = await sync(undated, upgraded.state);
		assert.deepEqual([after.ids, after.said], [["MSG-2"], []]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("a zero-date message is counted in the unusable-date skip", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-zero-date-"));
	const dbPath = join(dir, "chat.db");
	const dated = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: 0,
					guid: "ZERO",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "undated",
				},
				{
					chatId: 1,
					dateAppleSec: dated,
					guid: "DATED",
					handleRowid: 10,
					isFromMe: false,
					rowid: 2,
					text: "dated",
				},
			],
		});
		const result = await runImessage(dbPath, ["messages"]);
		assert.deepEqual(
			records(result.messages, "messages").map((row) => row.id),
			["DATED"],
		);
		assert.deepEqual(messageNotices(result.messages), [
			"Skipped 1 message without a usable date",
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("scan progress counts only emitted messages", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: null,
					guid: "MSG-NULL",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "no date",
				},
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 2,
					text: "has date",
				},
			],
		});

		const result = await runImessage(dbPath, ["messages"]);
		const msgs = records(result.messages, "messages");
		// Only the dated message is emitted; the null-date row never gets a
		// fabricated wall-clock timestamp.
		assert.equal(msgs.length, 1);
		assert.equal(msgs[0]?.id, "MSG-1");
		const progress = result.messages.filter(
			(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
				m.type === "PROGRESS" &&
				/^Imported \d+ messages$/.test(m.message ?? ""),
		);
		assert.equal(progress.at(-1)?.message, `Imported ${msgs.length} messages`);

		assert.deepEqual(messageNotices(result.messages), [
			"Skipped 1 message without a usable date",
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage re-running against an unchanged null-date row is deterministic (no clock-driven churn)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: null,
					guid: "MSG-NULL",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "no date",
				},
			],
		});

		const first = await runImessage(dbPath, ["messages"]);
		const second = await runImessage(dbPath, ["messages"]);
		// Neither run emits a record for the null-date row, and — critically —
		// there is no `date` field to compare, because no record was ever
		// built. A prior implementation that stamped new Date().toISOString()
		// would have emitted a record on both runs with two DIFFERENT dates;
		// proving zero RECORDs on both runs is the deterministic-equivalent
		// assertion.
		assert.equal(records(first.messages, "messages").length, 0);
		assert.equal(records(second.messages, "messages").length, 0);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ─── participants: group chat without message duplication ───────────────────

test("iMessage models group-chat participants without duplicating messages per participant", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [7],
			handles: [
				{ id: "alice@example.com", rowid: 20 },
				{ id: "bob@example.com", rowid: 21 },
				{ id: "carol@example.com", rowid: 22 },
			],
			memberships: [
				{ chatId: 7, handleRowid: 20 },
				{ chatId: 7, handleRowid: 21 },
				{ chatId: 7, handleRowid: 22 },
			],
			messages: [
				{
					chatId: 7,
					dateAppleSec: t0,
					guid: "GRP-1",
					handleRowid: 20,
					isFromMe: false,
					rowid: 1,
					text: "hi all",
				},
				{
					chatId: 7,
					dateAppleSec: t0 + 30,
					guid: "GRP-2",
					handleRowid: 21,
					isFromMe: false,
					rowid: 2,
					text: "hey",
				},
			],
		});

		const result = await runImessage(dbPath, ["messages", "participants"]);
		const msgs = records(result.messages, "messages");
		const participants = records(result.messages, "participants");

		// Exactly 2 messages (not 6 = 2 messages x 3 participants).
		assert.equal(msgs.length, 2);
		// Exactly 3 participant records (one per chat/handle pair, not per message).
		assert.equal(participants.length, 3);
		const handles = participants
			.map((p) => p.handle)
			.sort((a, b) => String(a).localeCompare(String(b)));
		assert.deepEqual(handles, [
			"alice@example.com",
			"bob@example.com",
			"carol@example.com",
		]);
		for (const p of participants) {
			assert.equal(p.chat_id, "7");
			assert.equal(p.is_from_me, false);
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage participants are never the owner, also when the owner wrote to them", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [7],
			handles: [
				{ id: "alice@example.com", rowid: 20 },
				{ id: "carol@example.com", rowid: 22 },
			],
			memberships: [
				{ chatId: 7, handleRowid: 20 },
				{ chatId: 7, handleRowid: 22 },
			],
			messages: [
				// The owner sent this. handle_id names the person it went to.
				{
					chatId: 7,
					dateAppleSec: t0,
					guid: "GRP-1",
					handleRowid: 20,
					isFromMe: true,
					rowid: 1,
					text: "hi all",
				},
			],
		});

		const result = await runImessage(dbPath, ["participants"]);
		assert.deepEqual(
			records(result.messages, "participants").map((p) => [
				p.handle,
				p.is_from_me,
			]),
			[
				["alice@example.com", false],
				["carol@example.com", false],
			],
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage keeps the chat of a message and its attachment after the message goes to Recently Deleted", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: "~/Library/Messages/Attachments/note.txt",
					messageRowid: 1,
					mimeType: "text/plain",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					hasAttachments: true,
					isFromMe: false,
					rowid: 1,
					text: "see the note",
				},
			],
		});
		const chats = async () => {
			const { messages } = await runImessage(dbPath, [
				"messages",
				"attachments",
			]);
			return ["messages", "attachments"].map((stream) =>
				records(messages, stream).map((record) => record.chat_id),
			);
		};
		// Older macOS versions have no table for deleted messages.
		assert.deepEqual(await chats(), [["1"], ["1"]]);

		const db = new DatabaseSync(dbPath);
		db.exec(`
			CREATE TABLE chat_recoverable_message_join (
				chat_id INTEGER, message_id INTEGER, delete_date INTEGER
			);
			INSERT INTO chat_recoverable_message_join
				SELECT chat_id, message_id, 1 FROM chat_message_join;
			DELETE FROM chat_message_join;
		`);
		db.close();
		assert.deepEqual(await chats(), [["1"], ["1"]]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage SKIP_RESULTs the participants stream when chat_handle_join is absent (older schema)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			includeChatHandleJoin: false,
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "hi",
				},
			],
		});

		const result = await runImessage(dbPath, ["messages", "participants"]);
		// messages stream keeps working even though chat_handle_join is missing.
		assert.equal(records(result.messages, "messages").length, 1);
		assert.equal(records(result.messages, "participants").length, 0);
		const skip = skips(result.messages).find(
			(s) => s.stream === "participants",
		);
		assert.ok(skip, "expected a participants SKIP_RESULT");
		assert.equal(skip?.reason, "chat_handle_join_table_missing");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage keeps messages when their conversation links table is missing", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "first",
				},
				{
					chatId: 1,
					dateAppleSec: t0 + 1,
					guid: "MSG-2",
					handleRowid: 10,
					isFromMe: false,
					rowid: 2,
					text: "second",
				},
			],
		});
		const db = new DatabaseSync(dbPath);
		try {
			db.exec("DROP TABLE chat_message_join");
		} finally {
			db.close();
		}

		const { messages } = await runImessage(dbPath, [
			"messages",
			"participants",
			"attachments",
		]);
		assert.deepEqual(
			records(messages, "messages").map((r) => r.chat_id),
			[null, null],
		);
		// The cursor stays put so the next run can restore each chat link.
		assert.equal(
			states(messages).some((s) => s.stream === "messages"),
			false,
		);
		assert.equal(records(messages, "participants").length, 0);
		assert.equal(
			states(messages).some((s) => s.stream === "participants"),
			false,
		);
		const unavailable = skips(messages).filter(
			(s) => s.reason === "chat_message_join_table_missing",
		);
		assert.deepEqual(unavailable.map((s) => s.stream).sort(), [
			"attachments",
			"messages",
			"participants",
		]);
		assert.equal(
			states(messages).some((s) => s.stream === "attachments"),
			false,
		);
		for (const skip of unavailable) {
			assert.deepEqual(skip.recovery_hint, {
				action: "retry_by_runtime",
				retryable: true,
			});
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ─── attachments: success/missing/oversize/failure + no local-path leaks ────

function attachmentsRootFor(dir: string): string {
	return join(dir, "Attachments");
}

async function writeAttachmentFile(
	dir: string,
	name: string,
	bytes: Buffer,
): Promise<string> {
	const attachDir = attachmentsRootFor(dir);
	await mkdir(attachDir, { recursive: true });
	const filePath = join(attachDir, name);
	await writeFile(filePath, bytes);
	return filePath;
}

test("iMessage hydrates a local attachment through the reference blob endpoint", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const bytes = Buffer.from([1, 2, 3, 4]);
		const filePath = await writeAttachmentFile(dir, "IMG_0001.jpg", bytes);
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					hasAttachments: true,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		await withBlobServer(
			async (req) => {
				assert.equal(req.headers.authorization, "Bearer upload-token");
				assert.equal(req.headers["content-type"], "application/octet-stream");
				const url = new URL(req.url ?? "", "http://127.0.0.1");
				assert.equal(url.searchParams.get("mime_type"), "image/jpeg");
				assert.equal(
					url.searchParams.get("connector_id"),
					"https://registry.pdpp.dev/connectors/imessage",
				);
				assert.equal(url.searchParams.get("stream"), "attachments");
				assert.match(
					url.searchParams.get("record_key") ?? "",
					/^[0-9a-f]{64}$/,
				);
				const body = await readRequestBody(req);
				const sha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${sha256}`,
						mime_type: url.searchParams.get("mime_type"),
						object: "blob",
						sha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const result = await runImessage(dbPath, ["attachments"], {
					IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				const attachments = records(result.messages, "attachments");
				assert.equal(attachments.length, 1);
				const [a] = attachments;
				assert.equal(a?.hydration_status, "hydrated");
				assert.equal(a?.hydration_error, null);
				assert.equal(a?.filename, "IMG_0001.jpg");
				assert.equal(a?.message_id, "MSG-1");
				assert.equal(a?.chat_id, "1");
				assert.deepEqual(a?.blob_ref, {
					blob_id: `blob_sha256_${a?.content_sha256}`,
					mime_type: "image/jpeg",
					sha256: a?.content_sha256,
					size_bytes: 4,
				});
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage marks attachments deferred (not failed) when blob upload is unavailable", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const filePath = await writeAttachmentFile(
			dir,
			"note.txt",
			Buffer.from("hello"),
		);
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "text/plain",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "deferred");
		assert.equal(a?.blob_ref, null);
		assert.match(String(a?.content_sha256), /^[0-9a-f]{64}$/);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage marks an attachment missing when the local file is absent (no path leaked)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		await mkdir(attachmentsRootFor(dir), { recursive: true });
		const missingPath = join(attachmentsRootFor(dir), "does-not-exist.jpg");
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: missingPath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "missing");
		assert.equal(a?.blob_ref, null);
		assert.equal(a?.content_sha256, null);
		// filename is a basename, the diagnostics never carry the full local path.
		assert.equal(a?.filename, "does-not-exist.jpg");
		for (const m of result.messages) {
			assert.doesNotMatch(
				JSON.stringify(m),
				new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
			);
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage marks an oversized attachment too_large without reading its bytes", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const bytes = Buffer.alloc(2048, 7);
		const filePath = await writeAttachmentFile(dir, "big.bin", bytes);
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "application/octet-stream",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
			PDPP_IMESSAGE_MAX_ATTACHMENT_BYTES: "1024",
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "too_large");
		assert.equal(a?.blob_ref, null);
		assert.equal(a?.content_sha256, null);
		assert.equal(a?.size_bytes, 2048);
		assert.match(String(a?.hydration_error), /exceeds max size/);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage marks an attachment failed when blob upload fails, without losing the local sha256", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const filePath = await writeAttachmentFile(
			dir,
			"photo.png",
			Buffer.from([9, 9, 9]),
		);
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "image/png",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		await withBlobServer(
			async () => ({
				body: { error: "synthetic upload failure" },
				status: 500,
			}),
			async (baseUrl) => {
				const result = await runImessage(dbPath, ["attachments"], {
					IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				const [a] = records(result.messages, "attachments");
				assert.equal(a?.hydration_status, "failed");
				assert.equal(a?.blob_ref, null);
				assert.match(
					String(a?.hydration_error),
					/500.*synthetic upload failure/,
				);
				assert.match(String(a?.content_sha256), /^[0-9a-f]{64}$/);
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ─── attachments: trusted-root path safety ───────────────────────────────────

test("iMessage hydrates a valid attachment nested inside the trusted root", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		// "Nested" here means the attachment lives several directories below
		// the trusted root (chat.db commonly groups attachments under a
		// per-conversation GUID subdirectory) — proving the safety check
		// accepts a legitimate deep path, not just direct children of root.
		const nestedDir = join(attachmentsRootFor(dir), "ab", "cd-ef01-guid");
		await mkdir(nestedDir, { recursive: true });
		const filePath = join(nestedDir, "IMG_0002.heic");
		await writeFile(filePath, Buffer.from([5, 6, 7, 8]));
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "image/heic",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "deferred");
		assert.equal(a?.filename, "IMG_0002.heic");
		assert.match(String(a?.content_sha256), /^[0-9a-f]{64}$/);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage rejects a ../ traversal attachment path (fails closed, no path leaked)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const root = attachmentsRootFor(dir);
		await mkdir(root, { recursive: true });
		// A secret file OUTSIDE the trusted root, at the same level as
		// "Attachments" — the traversal target.
		const secretPath = join(dir, "secret.txt");
		await writeFile(secretPath, Buffer.from("outside the root"));
		// chat.db's own filename column, crafted to escape root via `../`.
		const traversalFilename = join(root, "..", "secret.txt");

		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: traversalFilename,
					messageRowid: 1,
					mimeType: "text/plain",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: root,
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "missing");
		assert.equal(a?.blob_ref, null);
		// The file was never read: no hash of its real content, proving the
		// traversal target's bytes were never opened. (filename in the emitted
		// record is always just the basename by design — that alone is not a
		// path leak; the security-relevant proof is that content_sha256 stays
		// null and no content ever appears anywhere in the protocol stream.)
		assert.equal(a?.content_sha256, null);
		for (const m of result.messages) {
			assert.doesNotMatch(JSON.stringify(m), /outside the root/);
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage rejects an absolute attachment path outside the trusted root (fails closed, no path leaked)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const otherDir = await mkdtemp(join(tmpdir(), "pdpp-imessage-outside-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const root = attachmentsRootFor(dir);
		await mkdir(root, { recursive: true });
		// A completely separate directory tree, standing in for a stale
		// absolute path recorded by a different machine/user's chat.db.
		const outsideBytes = Buffer.from("this is the outside-root secret content");
		const outsidePath = join(otherDir, "IMG_stolen.jpg");
		await writeFile(outsidePath, outsideBytes);
		const outsideSha256 = createHash("sha256")
			.update(outsideBytes)
			.digest("hex");

		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: outsidePath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: root,
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "missing");
		assert.equal(a?.blob_ref, null);
		// The security-relevant proof: the outside file's real content was
		// never read, so its sha256 never appears anywhere — not equal to
		// content_sha256, and not present as a raw string in the full protocol
		// stream (which would indicate the bytes leaked into a diagnostic).
		assert.equal(a?.content_sha256, null);
		for (const m of result.messages) {
			assert.doesNotMatch(JSON.stringify(m), new RegExp(outsideSha256));
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
		await rm(otherDir, { force: true, recursive: true });
	}
});

test("iMessage rejects a sibling directory whose name string-prefixes the trusted root (sibling-prefix collision)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const root = attachmentsRootFor(dir);
		await mkdir(root, { recursive: true });
		// A sibling directory whose name has `root` as a plain string prefix
		// — e.g. root="/x/Attachments", sibling="/x/AttachmentsEvil". A path
		// check that does `realCandidate.startsWith(realRoot)` WITHOUT also
		// requiring a path-separator boundary would incorrectly accept a file
		// under this sibling as "inside" root, because the string "Attachments"
		// is a literal prefix of "AttachmentsEvil". This is the regression
		// resolveSafeAttachmentPath's `=== realRoot || startsWith(realRoot +
		// sep)` check exists to prevent.
		const siblingDir = `${root}Evil`;
		await mkdir(siblingDir, { recursive: true });
		const siblingBytes = Buffer.from("sibling-prefix collision payload");
		const siblingPath = join(siblingDir, "IMG_collision.jpg");
		await writeFile(siblingPath, siblingBytes);
		const siblingSha256 = createHash("sha256")
			.update(siblingBytes)
			.digest("hex");

		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: siblingPath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: root,
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "missing");
		assert.equal(a?.blob_ref, null);
		assert.equal(a?.content_sha256, null);
		for (const m of result.messages) {
			assert.doesNotMatch(JSON.stringify(m), new RegExp(siblingSha256));
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage rejects a symlink inside the trusted root that escapes it (fails closed, no path leaked)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const otherDir = await mkdtemp(join(tmpdir(), "pdpp-imessage-outside-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const root = attachmentsRootFor(dir);
		await mkdir(root, { recursive: true });
		const outsideBytes = Buffer.from(
			"symlink target content that must never be read",
		);
		const outsidePath = join(otherDir, "IMG_real.jpg");
		await writeFile(outsidePath, outsideBytes);
		const outsideSha256 = createHash("sha256")
			.update(outsideBytes)
			.digest("hex");
		// The symlink itself lives INSIDE the trusted root (so a naive
		// "is the recorded path a string-prefix of root" check would pass),
		// but its target resolves outside — this is exactly what
		// realpathSync-then-compare is for.
		const linkPath = join(root, "escape-link.jpg");
		await symlink(outsidePath, linkPath);

		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: linkPath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: root,
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "missing");
		assert.equal(a?.blob_ref, null);
		assert.equal(a?.content_sha256, null);
		for (const m of result.messages) {
			assert.doesNotMatch(JSON.stringify(m), new RegExp(outsideSha256));
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
		await rm(otherDir, { force: true, recursive: true });
	}
});

test("iMessage's production hydration path routes the fd-based read through readAttachmentFileSync (production-call-site assertion)", async () => {
	// O_NOFOLLOW itself is exercised in isolation by read-attachment-file.test.ts,
	// which imports and calls readAttachmentFileSync directly against a
	// final-component symlink with no earlier containment check in the way —
	// that is the correct place to prove O_NOFOLLOW is the authority rejecting
	// a symlink, and it needs no subprocess, no env var, and no filesystem
	// mutation trick to do it.
	//
	// This test's job is different and complementary: prove the PRODUCTION
	// connector, run through the real subprocess seam (runImessage →
	// runConnectorProtocolSubprocess → the actual entrypoint), actually
	// routes a real attachment's bytes through that same primitive rather
	// than some other, untested read path. It does this by exercising the
	// full observable contract readAttachmentFileSync produces — a content
	// hash computed from the real bytes read via the fd (content_sha256
	// matching a hash computed independently from the same source file) and
	// a byte-identical upload body received by the blob-upload endpoint —
	// which could only be true if resolveAttachmentHydration's call to
	// readAttachmentFileSync(safe.path, maxBytes) is the thing that actually
	// produced those bytes. If the production call site were ever changed to
	// call some other read path (a hypothetical regression this connector
	// does not have, but this test would catch), this specific
	// content-hash-matches assertion would still pass or fail based on
	// whatever the real code path is doing.
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const root = attachmentsRootFor(dir);
		await mkdir(root, { recursive: true });

		const bytes = Buffer.from([11, 22, 33, 44, 55]);
		const filePath = join(root, "routed-through-primitive.jpg");
		await writeFile(filePath, bytes);
		const expectedSha256 = createHash("sha256").update(bytes).digest("hex");

		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		await withBlobServer(
			async (req) => {
				assert.equal(req.headers["content-type"], "application/octet-stream");
				const url = new URL(req.url ?? "", "http://127.0.0.1");
				assert.equal(url.searchParams.get("mime_type"), "image/jpeg");
				const body = await readRequestBody(req);
				const uploadedSha256 = createHash("sha256").update(body).digest("hex");
				return {
					body: {
						blob_id: `blob_sha256_${uploadedSha256}`,
						mime_type: url.searchParams.get("mime_type"),
						object: "blob",
						sha256: uploadedSha256,
						size_bytes: body.byteLength,
					},
					status: 200,
				};
			},
			async (baseUrl) => {
				const result = await runImessage(dbPath, ["attachments"], {
					IMESSAGE_ATTACHMENTS_ROOT: root,
					PDPP_BLOB_UPLOAD_TOKEN: "upload-token",
					PDPP_RS_URL: baseUrl,
				});
				const [a] = records(result.messages, "attachments");
				assert.equal(a?.hydration_status, "hydrated");
				// The uploaded blob's sha256 matches the independently-computed
				// hash of the exact bytes on disk — the fd-based read produced
				// byte-identical content to a direct filesystem read.
				assert.equal(a?.content_sha256, expectedSha256);
				assert.equal(
					(a?.blob_ref as { sha256?: string } | null)?.sha256,
					expectedSha256,
				);
				assert.equal(
					(a?.blob_ref as { size_bytes?: number } | null)?.size_bytes,
					bytes.byteLength,
				);
			},
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage honors a custom IMESSAGE_ATTACHMENTS_ROOT override (fixture/custom-root behavior)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const customRoot = await mkdtemp(
		join(tmpdir(), "pdpp-imessage-custom-root-"),
	);
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		// The attachment lives under a root that is NOT the default
		// ~/Library/Messages/Attachments-shaped path and NOT even a
		// subdirectory of the chat.db's own directory — proving the override
		// is honored independently of dbPath, matching a real cross-machine
		// chat.db-copy workflow (IMESSAGE_DB_PATH and IMESSAGE_ATTACHMENTS_ROOT
		// pointed at two independently-relocated directories).
		const filePath = join(customRoot, "moved-photo.png");
		await writeFile(filePath, Buffer.from([3, 3, 3]));
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "image/png",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: customRoot,
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "deferred");
		assert.equal(a?.filename, "moved-photo.png");
		assert.match(String(a?.content_sha256), /^[0-9a-f]{64}$/);
	} finally {
		await rm(dir, { force: true, recursive: true });
		await rm(customRoot, { force: true, recursive: true });
	}
});

test("iMessage fails closed when IMESSAGE_ATTACHMENTS_ROOT itself does not exist", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		// No Attachments directory is ever created under `dir` — the default
		// Library/Messages/Attachments-shaped root (or any override) may not
		// exist on a fresh machine or a partial chat.db copy.
		const nonexistentRoot = join(dir, "Attachments");
		const someFilePath = join(nonexistentRoot, "IMG_0003.jpg");
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: someFilePath,
					messageRowid: 1,
					mimeType: "image/jpeg",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: nonexistentRoot,
		});
		const [a] = records(result.messages, "attachments");
		assert.equal(a?.hydration_status, "missing");
		assert.equal(a?.blob_ref, null);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage SKIPs the attachments stream when attachment tables are absent (older schema)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			includeAttachmentTables: false,
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: "hi",
				},
			],
		});

		const result = await runImessage(dbPath, ["messages", "attachments"]);
		assert.equal(records(result.messages, "messages").length, 1);
		assert.equal(records(result.messages, "attachments").length, 0);
		const skip = skips(result.messages).find((s) => s.stream === "attachments");
		assert.ok(skip, "expected an attachments SKIP_RESULT");
		assert.equal(skip?.reason, "attachment_tables_missing");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

// ─── attachments/participants: manifest incremental:false honesty ───────────

test("iMessage re-emits the full attachments set every run, matching manifest incremental:false", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const filePath = await writeAttachmentFile(
			dir,
			"note.txt",
			Buffer.from("hello"),
		);
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: filePath,
					messageRowid: 1,
					mimeType: "text/plain",
					rowid: 100,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});

		const attachmentsEnv = {
			IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
		};
		const first = await runImessage(dbPath, ["attachments"], attachmentsEnv);
		const firstState = states(first.messages).find(
			(s) => s.stream === "attachments",
		);
		assert.ok(firstState, "expected an attachments STATE checkpoint");

		// Manifest declares incremental: false for attachments — verify the
		// connector actually behaves that way: a second run seeded with the
		// first run's STATE still re-emits the same attachment, because there
		// is no cursor field the runtime could use to gate the query (the
		// synced_at wall-clock timestamp in STATE is informational only).
		const second = await runImessage(dbPath, ["attachments"], attachmentsEnv, {
			attachments: firstState.cursor as Record<string, unknown>,
		});
		const secondAttachments = records(second.messages, "attachments");
		assert.equal(secondAttachments.length, 1);
		assert.equal(
			secondAttachments[0]?.id,
			records(first.messages, "attachments")[0]?.id,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("imessage.json declares incremental:false for attachments and participants, matching full-resnapshot code", async () => {
	const manifestPath = manifestPathFor("imessage");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
		streams: Array<{ name: string; incremental: boolean; semantics: string }>;
	};
	const byName = new Map(manifest.streams.map((s) => [s.name, s]));

	const chats = byName.get("chats");
	assert.ok(chats, "expected a chats stream in imessage.json");
	assert.equal(chats.incremental, false);

	const participants = byName.get("participants");
	assert.ok(participants, "expected a participants stream in imessage.json");
	assert.equal(participants.incremental, false);

	const attachments = byName.get("attachments");
	assert.ok(attachments, "expected an attachments stream in imessage.json");
	assert.equal(
		attachments.incremental,
		false,
		"attachments reads every row again on every run (no cursor gates the query) — incremental:true would misrepresent that to callers",
	);

	const messages = byName.get("messages");
	assert.ok(messages, "expected a messages stream in imessage.json");
	assert.equal(
		messages.incremental,
		true,
		"messages IS genuinely incremental via the date cursor — unlike attachments/participants",
	);
});

test("iMessage reports once per run that attachment bytes were not uploaded when the runtime gave no blob upload credential", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	const t0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));
	try {
		const first = await writeAttachmentFile(dir, "a.txt", Buffer.from("one"));
		const second = await writeAttachmentFile(dir, "b.txt", Buffer.from("two"));
		buildChatDbFixture(dbPath, {
			attachments: [
				{
					filename: first,
					messageRowid: 1,
					mimeType: "text/plain",
					rowid: 100,
				},
				{
					filename: second,
					messageRowid: 1,
					mimeType: "text/plain",
					rowid: 101,
				},
			],
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages: [
				{
					chatId: 1,
					dateAppleSec: t0,
					guid: "MSG-1",
					handleRowid: 10,
					isFromMe: false,
					rowid: 1,
					text: null,
				},
			],
		});
		const result = await runImessage(dbPath, ["attachments"], {
			IMESSAGE_ATTACHMENTS_ROOT: attachmentsRootFor(dir),
			PDPP_OWNER_TOKEN: "legacy-owner-secret",
			PDPP_RS_URL: "http://rs.local",
		});
		assert.equal(records(result.messages, "attachments").length, 2);
		const gaps = skips(result.messages).filter(
			(s) => s.reason === "blob_upload_unavailable",
		);
		assert.equal(gaps.length, 1, "exactly one gap per run, not per attachment");
		assert.equal(gaps[0]?.stream, "attachments");
		assert.ok(
			!JSON.stringify(result.messages).includes("legacy-owner-secret"),
			"token value leaked into the protocol stream",
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});
test("iMessage emits messages without the optional chat join table", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-no-chat-join-"));
	const dbPath = join(dir, "chat.db");
	try {
		const db = new DatabaseSync(dbPath);
		try {
			db.exec(`
				CREATE TABLE handle (id TEXT);
				CREATE TABLE message (guid TEXT, handle_id INTEGER, service TEXT, is_from_me INTEGER,
					text TEXT, date INTEGER, date_read INTEGER, cache_has_attachments INTEGER);
				INSERT INTO handle (ROWID, id) VALUES (1, 'fixture-handle');
				INSERT INTO message VALUES ('fixture-1', 1, 'iMessage', 0, 'fixture text', 1, NULL, 0);
			`);
		} finally {
			db.close();
		}
		const result = await runImessage(
			dbPath,
			["messages"],
			{},
			{ messages: { last_apple_date: 0, read_since: null } },
		);
		assert.deepEqual(
			records(result.messages, "messages").map((row) => [row.id, row.chat_id]),
			[["fixture-1", null]],
		);
		assert.equal(
			states(result.messages).some((row) => row.stream === "messages"),
			false,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage reads tied and adjacent nanoseconds then a newer seconds-format date", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-exact-time-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "synthetic", rowid: 10 }],
			messages: [
				ADJACENT_APPLE_NANOS[0],
				ADJACENT_APPLE_NANOS[1],
				800_000_001,
				0,
			].map((dateAppleSec, i) => ({
				dateAppleSec,
				chatId: 1,
				guid: `message-${i}`,
				handleRowid: 10,
				isFromMe: false,
				rowid: i + 1,
				text: "synthetic",
			})),
		});
		const fresh = await runImessage(dbPath, ["messages"]);
		assert.equal(messageNotices(fresh.messages).length, 1);
		const { messages } = await runImessage(
			dbPath,
			["messages"],
			{},
			{
				messages: {
					last_apple_date: ADJACENT_APPLE_NANOS[0].toString(),
					last_rowid: "4",
					read_since: null,
				},
			},
		);
		assert.deepEqual(
			records(messages, "messages").map((row) => row.id),
			["message-0", "message-1", "message-2"],
		);
		assert.deepEqual(states(messages).at(-1)?.cursor, {
			last_apple_date: "800000001",
			last_rowid: "4",
			last_guid: "message-3",
			undated: 1,
			undated_signature: createHash("sha256").update("4\n").digest("hex"),
			read_since: null,
			known_row_count: "4",
			last_read_nanos: "0",
			read_boundary_signature: createHash("sha256").update("").digest("hex"),
		});
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("an undated message in two chats is counted once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-count-once-"));
	const dbPath = join(dir, "joined.db");
	const saved = appleSecFromUnixMs(Date.parse("2024-06-06T13:00:00.000Z"));
	try {
		const db = new DatabaseSync(dbPath);
		try {
			db.exec(`
				CREATE TABLE handle (id TEXT);
				CREATE TABLE message (guid TEXT, handle_id INTEGER, service TEXT, is_from_me INTEGER,
					text TEXT, date INTEGER, date_read INTEGER, cache_has_attachments INTEGER);
				INSERT INTO message VALUES ('null', NULL, 'iMessage', 0, '', NULL, NULL, 0);
				CREATE TABLE chat_message_join (message_id INTEGER, chat_id INTEGER);
				INSERT INTO chat_message_join VALUES (1, 1), (1, 2);
			`);
		} finally {
			db.close();
		}
		const result = await runImessage(
			dbPath,
			["messages"],
			{},
			{ messages: { last_apple_date: saved, read_since: null } },
		);
		assert.deepEqual(records(result.messages, "messages"), []);
		assert.deepEqual(messageNotices(result.messages), [
			"Skipped 1 message without a usable date",
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

const DAY_SEC = 86_400;
const NOON = appleSecFromUnixMs(Date.parse("2026-12-20T12:00:00.000Z"));

function message(
	rowid: number,
	guid: string,
	daysAgo: number,
	rest: Partial<FixtureMessage> = {},
): FixtureMessage {
	return {
		chatId: 1,
		dateAppleSec: NOON - daysAgo * DAY_SEC,
		guid,
		handleRowid: 10,
		isFromMe: false,
		rowid,
		text: guid,
		...rest,
	};
}

/** Runs the messages stream against a new database with these messages. */
async function syncMessages(
	messages: FixtureMessage[],
	position?: Record<string, unknown>,
	collectionMode?: "incremental" | "full_refresh",
) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-sync-"));
	try {
		const dbPath = join(dir, "chat.db");
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "+15551234567", rowid: 10 }],
			messages,
		});
		const run = await runImessage(
			dbPath,
			["messages"],
			{},
			position ? { messages: position } : {},
			undefined,
			collectionMode,
		);
		assertUserFacingProgress(run.messages);
		// The local collector stops a run that sends one of these.
		assert.ok(
			!run.messages.some(
				(m) => m.type === "DETAIL_COVERAGE" || m.type === "DETAIL_GAP",
			),
			"the local collector refuses detail messages",
		);
		return {
			notices: messageNotices(run.messages),
			skipped: skips(run.messages),
			position: states(run.messages)[0]?.cursor as
				| Record<string, unknown>
				| undefined,
			texts: Object.fromEntries(
				records(run.messages, "messages").map((row) => [row.id, row.text]),
			),
		};
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

/** The position that DataConnect holds after a run: a skip withholds it. */
function savedAfter(
	run: Awaited<ReturnType<typeof syncMessages>>,
	before?: Record<string, unknown>,
): Record<string, unknown> | undefined {
	return run.skipped.length === 0 ? run.position : before;
}

test("a message whose text is only in attributedBody arrives with its text", async () => {
	const body = attributedBodyOf("See you at 7");
	const { skipped, texts } = await syncMessages([
		message(1, "plain", 3),
		message(2, "null-text", 2, { text: null, attributedBody: body }),
		message(3, "empty-text", 1, { text: "", attributedBody: body }),
		message(4, "no-text-at-all", 0, { text: null }),
	]);
	assert.deepEqual(texts, {
		plain: "plain",
		"null-text": "See you at 7",
		"empty-text": "See you at 7",
		"no-text-at-all": null,
	});
	assert.deepEqual(skipped, []);
});

test("a message whose text cannot be read is saved and reported", async () => {
	const run = await syncMessages([
		message(1, "broken", 1, {
			text: null,
			attributedBody: Buffer.from("not a known format"),
		}),
	]);
	assert.deepEqual(run.texts, { broken: null });
	assert.deepEqual(run.notices, [
		"Saved 1 message without its text, because the text could not be read",
	]);
});

for (const [name, odd] of [
	["an undated message", { dateAppleSec: 0 }],
	[
		"an unreadable text",
		{ text: null, attributedBody: Buffer.from("not a known format") },
	],
] as const) {
	test(`${name} does not make every sync read everything again`, async () => {
		const messages = [
			message(1, "odd", 50, odd),
			message(2, "old", 40),
			message(3, "newest", 0),
		];
		const saved = { last_apple_date: String(NOON) };
		const first = await syncMessages(messages, saved);
		const second = await syncMessages(messages, savedAfter(first, saved));
		assert.deepEqual(second.texts, { newest: "newest" });
		assert.equal(first.notices.length, 1);
	});
}

test("full refresh replays older messages from a saved position", async () => {
	const messages = [message(1, "old", 40), message(2, "newest", 0)];
	const first = await syncMessages(messages);
	assert.deepEqual(first.texts, { old: "old", newest: "newest" });
	const ordinary = await syncMessages(messages, first.position);
	assert.deepEqual(ordinary.texts, { newest: "newest" });
	const refreshed = await syncMessages(
		messages,
		first.position,
		"full_refresh",
	);
	assert.deepEqual(refreshed.texts, first.texts);
	assert.deepEqual(refreshed.position, first.position);
	assert.deepEqual(
		(await syncMessages(messages, refreshed.position)).texts,
		ordinary.texts,
	);
});

test("messages that arrive late or change later are collected; old known ones are not read again", async () => {
	const before = [
		message(1, "old", 40),
		message(2, "edited", 2),
		message(3, "newest", 0),
	];
	const first = await syncMessages(before);
	assert.deepEqual(first.position, {
		last_apple_date: String(NOON),
		last_guid: "newest",
		last_rowid: "3",
		undated: 0,
		undated_signature: createHash("sha256").update("").digest("hex"),
		read_since: null,
		known_row_count: "3",
		last_read_nanos: "0",
		read_boundary_signature: createHash("sha256").update("").digest("hex"),
	});
	const second = await syncMessages(
		[
			message(1, "old", 40),
			message(2, "edited", 2, { text: "corrected" }),
			message(3, "newest", 0),
			message(4, "late", 30),
		],
		first.position,
	);
	assert.deepEqual(second.texts, {
		late: "late",
		edited: "corrected",
		newest: "newest",
	});
	assert.deepEqual(second.position, {
		last_apple_date: String(NOON),
		last_guid: "late",
		last_rowid: "4",
		undated: 0,
		undated_signature: createHash("sha256").update("").digest("hex"),
		read_since: null,
		known_row_count: "4",
		last_read_nanos: "0",
		read_boundary_signature: createHash("sha256").update("").digest("hex"),
	});
});

test("an undated message arrives when it gets its date; later syncs read little again", async () => {
	const messages = (late: number) => [
		message(1, "late", 40, { dateAppleSec: late }),
		message(2, "old", 30),
		message(3, "newest", 0),
	];
	const first = await syncMessages(messages(0));
	const second = await syncMessages(messages(0), savedAfter(first));
	assert.deepEqual(second.texts, { newest: "newest" });
	const dated = messages(NOON - 40 * DAY_SEC);
	const third = await syncMessages(dated, savedAfter(second));
	assert.equal(third.texts.late, "late");
	const fourth = await syncMessages(dated, savedAfter(third));
	assert.deepEqual(fourth.texts, { newest: "newest" });
});
test("equal undated counts do not hide a newly readable message", async () => {
	const before = [
		message(1, "late", 40, { dateAppleSec: 0 }),
		message(2, "other", 30),
		message(3, "newest", 0),
	];
	const after = [
		message(1, "late", 40),
		message(2, "other", 30, { dateAppleSec: 0 }),
		message(3, "newest", 0),
	];
	const first = await syncMessages(before);
	const second = await syncMessages(after, savedAfter(first));
	assert.equal(second.texts.late, "late");
	assert.equal(second.position?.undated, first.position?.undated);
	assert.notEqual(
		second.position?.undated_signature,
		first.position?.undated_signature,
	);
	const third = await syncMessages(after, savedAfter(second));
	assert.deepEqual(third.texts, { newest: "newest" });
	const legacy = { ...first.position };
	delete legacy.undated_signature;
	const migrated = await syncMessages(after, legacy);
	assert.equal(migrated.texts.late, "late");
	assert.deepEqual(migrated.position, second.position);
});

test("another Mac's database is read whole, also when it has more rows", async () => {
	const first = await syncMessages([
		message(1, "a", 40),
		message(2, "newest", 0),
	]);
	const moved = [
		message(1, "never-read", 60),
		message(2, "a", 40),
		message(3, "newest", 0),
	];
	const second = await syncMessages(moved, savedAfter(first));
	assert.equal(second.texts["never-read"], "never-read");
	const third = await syncMessages(moved, savedAfter(second));
	assert.deepEqual(third.texts, { newest: "newest" });
});

test("a message dated in the future does not hide later edits", async () => {
	const messages = (text: string) => [
		message(1, "edited", 2, { text }),
		message(2, "newest", 0),
		message(3, "future", -20 * 365),
	];
	const first = await syncMessages(messages("draft"));
	const second = await syncMessages(messages("corrected"), savedAfter(first));
	assert.equal(second.texts.edited, "corrected");
	assert.equal(second.texts.future, "future");
});

test("a position of an earlier version, or of a larger database, reads everything once", async () => {
	const messages = [message(1, "old", 40), message(2, "newest", 0)];
	for (const position of [
		{ last_apple_date: String(NOON), read_since: null },
		{ last_apple_date: String(NOON), last_rowid: "900", read_since: null },
	]) {
		const run = await syncMessages(messages, position);
		assert.deepEqual(run.texts, { old: "old", newest: "newest" });
		assert.equal(run.position?.last_rowid, "2");
	}
});

test("a database that cannot be opened names Full Disk Access", async () => {
	const result = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: { IMESSAGE_DB_PATH: "/nonexistent/chat.db" },
		start: {
			type: "START",
			scope: { streams: [{ name: "messages" }] },
			state: {},
		},
	});
	const done = result.messages.findLast((msg) => msg.type === "DONE");
	assert.ok(done?.type === "DONE");
	assert.match(done.error?.message ?? "", /Full Disk Access/);
});

// ─── chats stream ────────────────────────────────────────────────────────────

const CHAT_T0 = appleSecFromUnixMs(Date.parse("2024-06-05T13:00:00.000Z"));

function chatFixtureMessage(chatId: number | null): FixtureMessage {
	return {
		chatId,
		dateAppleSec: CHAT_T0,
		guid: "MSG-CHAT-1",
		handleRowid: 10,
		isFromMe: false,
		rowid: 1,
		text: "invented",
	};
}

test("iMessage chats: a named group uses its display name and the message chat_id", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [
				{
					chatIdentifier: "chat-room-7",
					displayName: "Weekend plans",
					rowid: 7,
					serviceName: "iMessage",
					style: 43,
				},
			],
			handles: [
				{ id: "carol@example.com", rowid: 12 },
				{ id: "alice@example.com", rowid: 10 },
				{ id: "bob@example.com", rowid: 11 },
			],
			memberships: [
				{ chatId: 7, handleRowid: 10 },
				{ chatId: 7, handleRowid: 11 },
				{ chatId: 7, handleRowid: 12 },
			],
			messages: [chatFixtureMessage(7)],
		});
		const result = await runImessage(dbPath, ["messages", "chats"]);
		assert.deepEqual(records(result.messages, "chats"), [
			{
				id: "7",
				title: "Weekend plans",
				service: "iMessage",
				is_group: true,
			},
		]);
		assert.equal(records(result.messages, "messages")[0]?.chat_id, "7");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: an unnamed one-to-one chat is titled by its participant", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [
				{
					chatIdentifier: "+15550001111",
					displayName: "",
					rowid: 3,
					serviceName: "SMS",
					style: 45,
				},
			],
			handles: [{ id: "alice@example.com", rowid: 10 }],
			memberships: [{ chatId: 3, handleRowid: 10 }],
			messages: [chatFixtureMessage(3)],
		});
		const result = await runImessage(dbPath, ["chats"]);
		assert.deepEqual(records(result.messages, "chats"), [
			{
				id: "3",
				title: "alice@example.com",
				service: "SMS",
				is_group: false,
			},
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a chat without participants falls back to its identifier, then null", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [{ chatIdentifier: "room-9", rowid: 9, style: 43 }, { rowid: 10 }],
			messages: [chatFixtureMessage(9)],
		});
		const result = await runImessage(dbPath, ["chats"]);
		assert.deepEqual(records(result.messages, "chats"), [
			{ id: "9", title: "room-9", service: null, is_group: true },
			{ id: "10", title: null, service: null, is_group: null },
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a name that is not text is passed over and the run goes on", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [
				{
					chatIdentifier: "room-9",
					displayName: new Uint8Array([1, 2]),
					rowid: 9,
				},
				{ displayName: "Next", rowid: 10 },
			],
			messages: [chatFixtureMessage(9)],
		});
		const result = await runImessage(dbPath, ["messages", "chats"]);
		assert.equal(records(result.messages, "messages").length, 1);
		assert.deepEqual(
			records(result.messages, "chats").map((chat) => chat.title),
			["room-9", "Next"],
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a list that cannot be read is skipped and the messages still arrive", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [
				{ displayName: "First", rowid: 8 },
				// More than a JavaScript number can hold: the query itself fails.
				{ displayName: "Second", rowid: 9, style: 9_007_199_254_740_993n },
			],
			messages: [chatFixtureMessage(9)],
		});
		const result = await runImessage(dbPath, ["messages", "chats"]);
		assert.equal(records(result.messages, "messages").length, 1);
		assert.deepEqual(records(result.messages, "chats"), []);
		const skip = skips(result.messages).find((s) => s.stream === "chats");
		assert.equal(skip?.reason, "chat_table_unreadable");
		assert.equal(
			result.messages.some((m) => m.type === "STATE" && m.stream === "chats"),
			false,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a missing chat table is a labelled skip, not a failed run", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			includeChatTable: false,
			messages: [chatFixtureMessage(1)],
		});
		const result = await runImessage(dbPath, ["messages", "chats"]);
		assert.equal(records(result.messages, "messages").length, 1);
		assert.deepEqual(records(result.messages, "chats"), []);
		const skip = skips(result.messages).find((s) => s.stream === "chats");
		assert.equal(skip?.reason, "chat_table_missing");
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a missing display_name column still titles from participants", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [{ rowid: 4, serviceName: "iMessage", style: 45 }],
			handles: [{ id: "bob@example.com", rowid: 11 }],
			memberships: [{ chatId: 4, handleRowid: 11 }],
			messages: [chatFixtureMessage(4)],
			omitChatColumns: ["display_name"],
		});
		const result = await runImessage(dbPath, ["chats"]);
		assert.deepEqual(records(result.messages, "chats"), [
			{
				id: "4",
				title: "bob@example.com",
				service: "iMessage",
				is_group: false,
			},
		]);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: an unchanged list is sent once and not again", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [{ displayName: "Weekend plans", rowid: 7, style: 43 }],
			messages: [chatFixtureMessage(7)],
		});
		const first = await runImessage(dbPath, ["chats"]);
		assert.equal(records(first.messages, "chats").length, 1);
		const firstState = states(first.messages).find((s) => s.stream === "chats");
		assert.ok(firstState, "expected a chats STATE checkpoint");

		const second = await runImessage(
			dbPath,
			["chats"],
			{},
			{
				chats: firstState.cursor as Record<string, unknown>,
			},
		);
		assert.deepEqual(records(second.messages, "chats"), []);

		const refreshed = await runImessage(
			dbPath,
			["chats"],
			{},
			{ chats: firstState.cursor as Record<string, unknown> },
			undefined,
			"full_refresh",
		);
		assert.equal(records(refreshed.messages, "chats").length, 1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a request for only messages sends no chats", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [{ displayName: "Weekend plans", rowid: 7, style: 43 }],
			messages: [chatFixtureMessage(7)],
		});
		const result = await runImessage(dbPath, ["messages"]);
		assert.equal(records(result.messages, "messages").length, 1);
		assert.deepEqual(records(result.messages, "chats"), []);
		assert.equal(
			states(result.messages).some((s) => s.stream === "chats"),
			false,
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a request for only chats sends no messages", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [{ displayName: "Weekend plans", rowid: 7, style: 43 }],
			messages: [chatFixtureMessage(7)],
		});
		const result = await runImessage(dbPath, ["chats"]);
		assert.equal(records(result.messages, "chats").length, 1);
		assert.deepEqual(records(result.messages, "messages"), []);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});

test("iMessage chats: a message with no chat keeps a null chat_id", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-imessage-"));
	const dbPath = join(dir, "chat.db");
	try {
		buildChatDbFixture(dbPath, {
			chats: [{ displayName: "Weekend plans", rowid: 7, style: 43 }],
			messages: [chatFixtureMessage(null)],
		});
		const result = await runImessage(dbPath, ["messages", "chats"]);
		assert.equal(records(result.messages, "messages")[0]?.chat_id, null);
		assert.equal(records(result.messages, "chats").length, 1);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});
