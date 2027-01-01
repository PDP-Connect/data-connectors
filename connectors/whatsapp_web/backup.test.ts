// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The encrypted backup, opened and read. Every key, chat and message is invented. */

import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import vm from "node:vm";
import { deflateSync } from "node:zlib";
import {
	makeEmitRecord,
	withholdsBoundedProgress,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { ReferenceBlobUploadFailure } from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { BackupImport, findBackup } from "./backup-import.ts";
import { type BackupMark, type MediaMark, messageKey } from "./backup-mark.ts";
import {
	findMediaFolder,
	isMediaTaken,
	sendMedia,
	takenUnder,
	type Upload,
} from "./backup-media.ts";
import { type BackupError, openBackup } from "./backup-open.ts";
import {
	BackupReader,
	BackupShapeError,
	type PersonForm,
	pageId,
} from "./backup-read.ts";
import {
	collectWith,
	readChatMessages,
	type WhatsAppWebStores,
} from "./index.ts";
import { buildGroup, buildMessage, TextTally } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const KEY = "0123456789abcdef".repeat(4);
let dir = "";
before(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "pdpp-wa-backup-test-"));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

/** Encrypts like the phone does. */
function encrypt(content: Buffer, key = KEY, marker = true): Buffer {
	const inner = createHmac("sha256", Buffer.alloc(32))
		.update(Buffer.from(key, "hex"))
		.digest();
	const derived = createHmac("sha256", inner)
		.update("backup encryption\u0001")
		.digest();
	const nonce = Buffer.alloc(16, 7);
	const header = Buffer.concat([
		Buffer.from([0x08, 0x01, 0x1a, 0x12, 0x0a, 0x10]),
		nonce,
		Buffer.from("synthetic header"),
	]);
	const cipher = createCipheriv("aes-256-gcm", derived, nonce);
	const body = Buffer.concat([cipher.update(content), cipher.final()]);
	return Buffer.concat([
		Buffer.from(marker ? [header.length, 1] : [header.length]),
		header,
		body,
		cipher.getAuthTag(),
		Buffer.alloc(16),
	]);
}

const save = async (name: string, content: Buffer) => {
	const file = path.join(dir, name);
	await writeFile(file, content);
	return file;
};

const problemOf = async (file: string, key = KEY) => {
	try {
		await (await openBackup(file, key)).close();
	} catch (error) {
		assert.ok(!String((error as Error).message).includes(key));
		return (error as BackupError).problem;
	}
	return null;
};

const DDL = `
CREATE TABLE jid (_id INTEGER PRIMARY KEY, user TEXT, server TEXT, raw_string TEXT);
CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL);
CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER UNIQUE, subject TEXT, created_timestamp INTEGER, archived INTEGER, sort_timestamp INTEGER);
CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, from_me INTEGER, key_id TEXT, sender_jid_row_id INTEGER, timestamp INTEGER, message_type INTEGER, text_data TEXT, starred INTEGER, origin INTEGER);
CREATE TABLE message_media (message_row_id INTEGER PRIMARY KEY, file_path TEXT, mime_type TEXT, file_length INTEGER, media_name TEXT, media_duration INTEGER, media_caption TEXT);
CREATE TABLE message_quoted (message_row_id INTEGER PRIMARY KEY, key_id TEXT);
CREATE TABLE message_view_once_media (message_row_id INTEGER PRIMARY KEY, state INTEGER);
CREATE TABLE message_vcard (_id INTEGER PRIMARY KEY, message_row_id INTEGER, vcard TEXT);
CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY, group_jid_row_id INTEGER, user_jid_row_id INTEGER, rank INTEGER);
INSERT INTO jid VALUES (1,'1555','s.whatsapp.net','1555@s.whatsapp.net'),(2,'900','lid','900@lid'),(3,'120','g.us','120@g.us'),(4,'1666','s.whatsapp.net','1666@s.whatsapp.net'),(5,'status','broadcast','status@broadcast'),(6,'901','lid','901.0:3@lid');
INSERT INTO jid_map VALUES (2,1);
INSERT INTO chat VALUES (1,2,NULL,NULL,0,1700000005000),(2,3,'Synthetic group',1600000000000,1,1700000009000),(3,5,NULL,NULL,0,0),(4,99,NULL,NULL,0,0);
INSERT INTO message VALUES
 (1,1,0,'AAA',NULL,1700000001999,0,'hello',0,0),
 (2,1,1,'BBB',NULL,1700000002000,1,NULL,1,0),
 (3,1,0,'CCC',NULL,1700000003000,2,NULL,0,1),
 (4,1,0,'SYS',NULL,1700000004000,7,NULL,0,0),
 (5,2,0,'DDD',1,1700000005000,0,'in the group',0,0),
 (6,2,1,'EEE',NULL,1700000006000,9,NULL,0,0),
 (7,2,0,'FFF',NULL,1700000007000,0,'nobody',0,0),
 (8,2,0,'GGG',6,1700000008000,4,NULL,0,0),
 (9,2,0,'HHH',4,1700000009000,777,'?',0,0),
 (10,1,0,'III',NULL,1700000010000,42,NULL,0,0);
INSERT INTO message_media VALUES (2,'Media/WhatsApp Images/IMG-1.jpg','image/jpeg',1234,NULL,NULL,'a caption'),(3,'Media/WhatsApp Voice Notes/PTT-1.opus','audio/ogg; codecs=opus',55,NULL,9,NULL),(6,'Media/WhatsApp Documents/x.pdf','application/pdf',77,'x.pdf',NULL,NULL),(10,'Media/once.jpg','image/jpeg',5,NULL,NULL,NULL);
INSERT INTO message_quoted VALUES (5,'EEE');
INSERT INTO message_view_once_media VALUES (10,0);
INSERT INTO message_vcard VALUES (1,8,'BEGIN:VCARD\nVERSION:3.0\nFN:Synthetic Person\nEND:VCARD');
INSERT INTO group_participant_user VALUES (1,3,1,2),(2,3,4,0);
`;

function database(name: string, ddl = DDL): string {
	const file = path.join(dir, name);
	const db = new DatabaseSync(file);
	db.exec(ddl);
	db.close();
	return file;
}

test("messages in a chat without an id, or in none, are counted one by one", () => {
	const r = readAll(
		database(
			"orphans.db",
			`${DDL} INSERT INTO message VALUES
			(20,4,0,'J1',NULL,1700000001000,0,'x',0,0),(21,4,0,'J2',NULL,1700000001000,0,'x',0,0),
			(22,4,0,'J3',NULL,1700000001000,7,NULL,0,0),(23,50,0,'J4',NULL,1700000001000,0,'x',0,0),
			(24,3,0,'J5',NULL,1700000001000,0,'a status',0,0),(25,-1,0,'-1',NULL,0,-1,NULL,0,0);`,
		),
		"phone",
	);
	assert.equal(r.unreadable, 3);
});

function readAll(file: string, form: PersonForm) {
	const reader = new BackupReader(file, form);
	try {
		const { chats, unreadable } = reader.chats();
		const left = { system: 0, unreadable: 0 };
		const messages = chats.flatMap((chat) => [...reader.messages(chat, left)]);
		const media = chats.flatMap((chat) => [...reader.media(chat)]);
		const tally = new TextTally();
		const records = messages.map((row) => {
			const { record } = buildMessage(row, tally, row.remote, {
				kind: row.remote.endsWith("@g.us") ? "group" : "user",
			});
			assert.equal(validateRecord("messages", record).ok, true);
			return record;
		});
		return {
			chats,
			unreadable,
			left,
			media,
			records,
			groups: reader.groups(chats),
		};
	} finally {
		reader.close();
	}
}

test("a backup opens with its 64 digits, however they are typed, and leaves nothing behind", async () => {
	const plain = readFileSync(database("plain.db"));
	const file = await save("ok.crypt15", encrypt(deflateSync(plain)));
	const spaced = (KEY.toUpperCase().match(/.{4}/gu) ?? []).join(" \n");
	const opened = await openBackup(file, spaced);
	if (process.platform !== "win32")
		assert.equal(statSync(opened.database).mode & 0o077, 0, "private");
	assert.ok(readFileSync(opened.database).equals(plain));
	await opened.close();
	assert.equal(existsSync(path.dirname(opened.database)), false);
});

test("a backup that cannot be used says why", async () => {
	const good = encrypt(deflateSync(readFileSync(database("p2.db"))));
	const file = await save("good.crypt15", good);
	assert.equal(await problemOf(file, "12 digits"), "key_format");
	assert.equal(await problemOf(file, "f".repeat(64)), "wrong_key");
	const cut = Buffer.concat([good.subarray(0, 400), good.subarray(-32)]);
	assert.equal(await problemOf(await save("cut", cut)), "damaged");
	const changed = Buffer.from(good);
	changed.writeUInt8(changed.readUInt8(good.length - 60) ^ 1, good.length - 60);
	assert.equal(await problemOf(await save("changed", changed)), "damaged");
	assert.equal(
		await problemOf(await save("text", Buffer.from("hello".repeat(90)))),
		"not_a_backup",
	);
	assert.equal(
		await problemOf(await save("empty", Buffer.alloc(0))),
		"not_a_backup",
	);
	for (const [name, content] of [
		["zip", Buffer.from("PK\u0003\u0004 synthetic archive")],
		["other", deflateSync(Buffer.from("not a database at all"))],
	] as const)
		assert.equal(
			await problemOf(await save(name, encrypt(content, KEY, false))),
			"not_messages",
		);
});

test("messages carry the browser's ids, kinds, times and authors", () => {
	const r = readAll(database("read.db"), "phone");
	assert.deepEqual(
		r.records.map((m) => [m.id, m.type, m.author, m.text]),
		[
			["false_1555@c.us_AAA", "chat", "1555@c.us", "hello"],
			["true_1555@c.us_BBB", "image", null, "a caption"],
			["false_1555@c.us_CCC", "ptt", "1555@c.us", null],
			["false_1555@c.us_III", "image", "1555@c.us", null],
			["false_120@g.us_DDD_1555@c.us", "chat", "1555@c.us", "in the group"],
			["true_120@g.us_EEE", "document", null, null],
			["false_120@g.us_GGG_901@lid", "vcard", "901@lid", "Synthetic Person"],
			["false_120@g.us_HHH_1666@c.us", "unknown", "1666@c.us", "?"],
		],
	);
	assert.equal(r.records[0]?.sent_at, "2023-11-14T22:13:21.000Z");
	assert.equal(r.records[1]?.starred, true);
	assert.equal(r.records[2]?.media_duration, 9);
	assert.equal(r.records[4]?.quoted_id, "EEE");
	assert.equal(r.records[5]?.media_filename, "x.pdf");
	assert.deepEqual(r.left, { system: 1, unreadable: 1 });
	assert.equal(r.unreadable, 0, "a chat without an id holds no messages here");
	assert.deepEqual(
		r.chats.map((c) => [c.chat.id, c.otherId]),
		[
			["1555@c.us", "900@lid"],
			["120@g.us", null],
		],
	);
});

test("a file is named only for media that may be read again", () => {
	const r = readAll(database("files.db"), "phone");
	assert.deepEqual(
		r.media.map((m) => m.filePath),
		[
			"Media/WhatsApp Images/IMG-1.jpg",
			"Media/WhatsApp Voice Notes/PTT-1.opus",
			"Media/WhatsApp Documents/x.pdf",
		],
		"a view-once picture is left alone",
	);
});

test("the other id of a person is used when the browser uses that one", () => {
	const r = readAll(database("internal.db"), "internal");
	assert.equal(r.records[0]?.id, "false_900@lid_AAA");
	assert.equal(r.records[4]?.id, "false_120@g.us_DDD_900@lid");
	assert.equal(r.records[7]?.author, "1666@c.us", "no other id is known");
});

test("groups keep their people and admins", () => {
	const [group] = readAll(database("groups.db"), "phone").groups;
	assert.ok(group);
	const { record } = buildGroup(group, new TextTally());
	assert.equal(validateRecord("groups", record).ok, true);
	assert.deepEqual(record.participants, [
		{ id: "1555@c.us", is_admin: true, is_super_admin: true },
		{ id: "1666@c.us", is_admin: false, is_super_admin: false },
	]);
	assert.equal(record.created_at, "2020-09-13T12:26:40.000Z");
});

test("a database with only the three needed tables is read; one without them is refused", () => {
	const small = database(
		"small.db",
		`CREATE TABLE jid (_id INTEGER PRIMARY KEY, raw_string TEXT);
		CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER);
		CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, key_id TEXT, timestamp INTEGER, message_type INTEGER, text_data TEXT);
		INSERT INTO jid VALUES (1,'1555@s.whatsapp.net'); INSERT INTO chat VALUES (1,1);
		INSERT INTO message VALUES (1,1,'AAA',1700000001000,0,'hi');`,
	);
	assert.equal(readAll(small, "phone").records[0]?.text, "hi");
	const none = database("none.db", "CREATE TABLE other (a INTEGER);");
	assert.throws(() => new BackupReader(none, "phone"), BackupShapeError);
});

test("ids are written as the browser writes them", () => {
	assert.equal(pageId("1555@s.whatsapp.net"), "1555@c.us");
	assert.equal(pageId("1555.0:12@s.whatsapp.net"), "1555@c.us");
	assert.equal(pageId("1555:12@lid"), "1555@lid");
	assert.equal(pageId("120-15@g.us"), "120-15@g.us");
	assert.equal(pageId("broken"), null);
	assert.equal(pageId(null), null);
});

// ─── the browser and the backup in one source ────────────────────────────

const LID_CHAT = "900@lid";
const REMAINS = "COMPLETE_BUT_MORE_MESSAGES_REMAIN_ON_PRIMARY";

/** A browser that holds the chat with one person, from `oldest` (seconds) on. */
function browser(oldest: number) {
	let asked = 0;
	const stores: WhatsAppWebStores = {
		syncState: async () => ({ mode: "MAIN", resume_complete: true }),
		listChats: async () => [
			{
				id: LID_CHAT,
				server: "lid",
				title: "Synthetic",
				t: oldest,
				history_state: REMAINS,
			},
		],
		readChatMessages: async (chatId) => ({
			chat_id: chatId,
			status: 200,
			me_id: "777@lid",
			memory: [
				{
					id: `false_${chatId}_CCC`,
					from_me: false,
					remote: chatId,
					type: "ptt",
					caption: "from the browser",
					t: oldest,
				},
				{
					id: `true_${chatId}_NEW`,
					from_me: true,
					remote: chatId,
					type: "chat",
					body: "new",
					t: oldest + 100,
				},
				{
					id: `true_${chatId}_BBB`,
					from_me: true,
					remote: chatId,
					type: "image",
					caption: "from the browser",
					t: oldest,
				},
			],
			messages: [],
			complete: true,
			more: false,
			token: null,
			stop: "short_page",
		}),
		releaseChatWalk: async () => null,
		listContacts: async () => [],
		listGroups: async () => [],
		sendHistorySyncOnDemand: async () => {
			asked += 1;
			return { sent: false, reason: "history_sync_on_demand_disabled" };
		},
	};
	return { stores, asked: () => asked };
}

async function sync(
	stores: WhatsAppWebStores,
	backup: BackupImport | null,
	state: Record<string, unknown> = {},
	requested = ["chats", "messages", "groups"],
	limits: Record<string, unknown> = {},
	mayFail = false,
	upload?: Upload,
	isSelected?: (file: Record<string, unknown>) => boolean,
	replacesLists = false,
	backupProblem?: "refused" | "unread",
) {
	let failed: string | null = null;
	const progress: string[] = [];
	const harness = makeRecordingEmit(validateRecord);
	await collectWith(
		{
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			requested: new Map(requested.map((name) => [name, { ...limits, name }])),
			progress: async (message) => {
				progress.push(message);
			},
			backup,
			...(backupProblem ? { backupProblem } : {}),
			replacesLists,
			...(upload ? { upload } : {}),
			...(isSelected
				? {
						isRecordSelected: (stream: string, data: Record<string, unknown>) =>
							stream !== "attachments" || isSelected(data),
					}
				: {}),
			state,
		},
		stores,
		new TextTally(),
		{ settleAttempts: 1, settleMs: 0, historyAttempts: 1, historyMs: 0 },
	).catch((error: unknown) => {
		if (!mayFail) throw error;
		failed = String((error as Error).message);
	});
	await backup?.close();
	const of = (type: string) =>
		harness.protocolMessages.filter(
			(m) => (m as { type?: string }).type === type,
		) as Array<Record<string, unknown>>;
	return {
		records: (stream: string) =>
			harness.emitted.filter((e) => e.stream === stream).map((e) => e.data),
		progress,
		failed: failed as string | null,
		gaps: of("DETAIL_GAP"),
		coverage: of("DETAIL_COVERAGE")[0],
		skips: of("SKIP_RESULT"),
		coverageOf: (stream: string) =>
			of("DETAIL_COVERAGE").find((m) => m.stream === stream),
		place: of("STATE").find((m) => m.stream === "attachments")?.cursor as
			| MediaMark
			| undefined,
		cursor: of("STATE").find((m) => m.stream === "chats")?.cursor as {
			backup?: BackupMark;
		},
	};
}

async function givenBackup(name: string, more = "") {
	const folder = await mkdtemp(path.join(dir, `${name}-`));
	const plain = readFileSync(database(`${name}.db`, DDL + more));
	await writeFile(
		path.join(folder, "msgstore.db.crypt15"),
		encrypt(deflateSync(plain)),
	);
	const file = findBackup(folder);
	assert.ok(file);
	return file;
}

test("the backup adds the past once, and the browser's copy of a message stays", async () => {
	const file = await givenBackup("join");
	const first = browser(1_700_000_003);
	const r = await sync(first.stores, await BackupImport.open(file, KEY, null));
	const messages = r.records("messages");
	const ids = messages.map((m) => String(m.id));
	assert.equal(
		new Set(ids.map(messageKey)).size,
		ids.length,
		"no message twice",
	);
	assert.deepEqual(
		messages.filter((m) => m.chat_id === LID_CHAT).map((m) => m.id),
		["CCC", "NEW", "BBB", "AAA", "III"].map(
			(key) => `${["NEW", "BBB"].includes(key)}_${LID_CHAT}_${key}`,
		),
	);
	assert.equal(
		messages.find((m) => String(m.id).endsWith("_CCC"))?.text,
		"from the browser",
	);
	assert.equal(
		messages.find((m) => String(m.id).endsWith("_BBB"))?.author,
		"777@lid",
		"the owner is named as the browser names them",
	);
	assert.deepEqual(
		r.records("chats").map((c) => c.id),
		[LID_CHAT, "120@g.us"],
	);
	assert.deepEqual(
		r.records("groups").map((g) => g.id),
		["120@g.us"],
	);
	assert.deepEqual(r.gaps, [], "nothing is missing any more");
	assert.equal(first.asked(), 0, "the phone is not asked for what is here");
	assert.deepEqual(r.coverage?.required_keys, [LID_CHAT, "120@g.us"]);

	// The same file again: nothing is read twice and the past stays covered.
	assert.equal(
		await BackupImport.open(file, KEY, r.cursor.backup ?? null),
		null,
	);
	const later = browser(1_700_000_003);
	const next = await sync(later.stores, null, { chats: r.cursor });
	assert.equal(next.records("messages").length, 3);
	assert.deepEqual(next.gaps, []);
	assert.equal(later.asked(), 0);
	assert.deepEqual(next.cursor.backup, r.cursor.backup);
});

test("a group the backup knows no members of is not saved as an empty one", async () => {
	const file = await givenBackup(
		"left-group",
		"DELETE FROM group_participant_user;",
	);
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await BackupImport.open(file, KEY, null),
	);
	assert.ok(r.records("chats").some((c) => c.id === "120@g.us"));
	assert.ok(r.records("messages").some((m) => m.chat_id === "120@g.us"));
	assert.ok(!r.records("groups").some((g) => g.id === "120@g.us"));
});

test("the notice about groups with no member list leaves out one that the backup supplies", async () => {
	for (const [sql, expected] of [
		["", 0],
		["DELETE FROM group_participant_user;", 1],
	] as const) {
		const file = await givenBackup(`supplied-${expected}`, sql);
		const stores = browserOf({ [LID_CHAT]: { keys: MINE } });
		const r = await sync(
			{
				...stores,
				listGroups: async () => [
					{ id: "120@g.us", subject: "Synthetic group", participants: null },
				],
			},
			await BackupImport.open(file, KEY, null),
			{},
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
		);
		assert.equal(r.skips.filter((m) => m.stream === "groups").length, expected);
	}
});

test("a hole between the backup's end and the browser's start is asked for and named", async () => {
	const file = await givenBackup("hole");
	const w = browser(1_800_000_000);
	const r = await sync(w.stores, await BackupImport.open(file, KEY, null));
	assert.equal(w.asked(), 1);
	assert.equal(r.gaps.length, 1);
	assert.ok(r.records("messages").length > 2, "what the backup has is stored");
});

test("the page script writes one id for a message, whichever id it holds for the author", async () => {
	const wid = (id: string) => ({ _serialized: id, server: id.split("@")[1] });
	const model = (fromMe: boolean, key: string, participant: string) => ({
		id: {
			_serialized: `${String(fromMe)}_120@g.us_${key}_${participant}`,
			fromMe,
			remote: wid("120@g.us"),
			id: key,
			participant: wid(participant),
		},
		type: "chat",
		t: 1,
	});
	const models = [
		model(false, "A", "1555@c.us"),
		model(false, "B", "900@lid"),
		model(false, "C", "1666@c.us"),
		model(true, "D", "777@lid"),
	];
	const context = vm.createContext({
		window: {
			require: (name: string) => {
				if (name === "WAWebCollections")
					return {
						Chat: {
							get: () => ({
								id: wid("120@g.us"),
								t: 1,
								msgs: { getModelsArray: () => models },
							}),
						},
					};
				if (name === "WAWebDBMessageFindLocal")
					return { msgFindBefore: async () => ({ status: 200, messages: [] }) };
				if (name === "WAWebLidMigrationUtils")
					return {
						toUserLid: (x: { _serialized: string }) =>
							x._serialized === "1555@c.us" ? wid("900@lid") : undefined,
					};
				throw new Error(`no module ${name}`);
			},
		},
	});
	const walk = (await readChatMessages(
		{
			evaluate: async (script: string) => vm.runInContext(script, context),
		} as Parameters<typeof readChatMessages>[0],
		"120@g.us",
	)) as { memory: Array<{ id: string; author: string }> };
	assert.deepEqual(
		walk.memory.map((m) => [m.id, m.author]),
		[
			["false_120@g.us_A_900@lid", "900@lid"],
			["false_120@g.us_B_900@lid", "900@lid"],
			["false_120@g.us_C_1666@c.us", "1666@c.us"],
			["true_120@g.us_D", "777@lid"],
		],
	);
});

/** A message somebody sent, and one of the owner's own: the proof whose backup it is. */
const MINE: Array<[string, boolean]> = [
	["CCC", false],
	["BBB", true],
];
type Walked = Awaited<ReturnType<WhatsAppWebStores["readChatMessages"]>>;

/** A browser with these chats, each holding these messages: [key, from me]. */
function browserOf(
	chats: Record<string, { title?: string; keys: Array<[string, boolean]> }>,
): WhatsAppWebStores {
	const { stores } = browser(1_700_000_003);
	return {
		...stores,
		listChats: async () =>
			Object.entries(chats).map(([id, { title }]) => ({
				id,
				server: id.split("@")[1],
				title: title ?? "Synthetic",
				t: 1_700_000_003,
			})),
		readChatMessages: async (chatId): Promise<Walked> => ({
			chat_id: chatId,
			status: 200,
			me_id: "777@lid",
			memory: (chats[chatId]?.keys ?? []).map(([key, fromMe]) => ({
				id: `${String(fromMe)}_${chatId}_${key}`,
				from_me: fromMe,
				remote: chatId,
				type: "chat",
				body: "from the browser",
				t: 1_700_000_003,
			})),
			messages: [],
			complete: true,
			more: false,
			token: null,
			stop: "short_page",
		}),
	};
}

const keysOf = (records: Array<Record<string, unknown>>) =>
	records.map((m) => String(m.id).split("_").slice(0, 3).join("_"));
const UNSAFE = "\u0001\u0002 not text \u0000";
const sqlText = (text: string) =>
	`CAST(x'${Buffer.from(text).toString("hex")}' AS TEXT)`;
const NEVER_MAPPED =
	"DELETE FROM jid_map; UPDATE chat SET jid_row_id = 1 WHERE _id = 1;";

test("a chat only the backup has keeps its messages when its title cannot be stored", async () => {
	const file = await givenBackup(
		"title",
		`UPDATE chat SET subject = ${sqlText(UNSAFE)} WHERE _id = 2;`,
	);
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await BackupImport.open(file, KEY, null),
	);
	const group = r.records("chats").find((c) => c.id === "120@g.us");
	assert.ok(group);
	assert.equal(group.title, null);
	assert.equal(
		r.records("messages").filter((m) => m.chat_id === "120@g.us").length,
		4,
	);
});

test("a person the backup knows by another id is found by a shared message", async () => {
	const file = await givenBackup("unmapped", NEVER_MAPPED);
	const r = await sync(
		browserOf({
			[LID_CHAT]: {
				keys: [
					["AAA", false],
					["CCC", false],
					["BBB", true],
				],
			},
		}),
		await BackupImport.open(file, KEY, null),
	);
	const ids = r.records("messages").map((m) => String(m.id));
	assert.equal(new Set(ids.map(messageKey)).size, ids.length);
	assert.deepEqual(
		r.records("chats").map((c) => c.id),
		[LID_CHAT, "120@g.us"],
	);
	assert.ok(ids.includes(`true_${LID_CHAT}_BBB`));
	assert.ok(r.cursor.backup?.to[LID_CHAT]);
});

test("a person the browser lists under both ids gets no message twice", async () => {
	const file = await givenBackup("both");
	const r = await sync(
		browserOf({
			"1555@c.us": { keys: [["AAA", false]] },
			[LID_CHAT]: { keys: MINE },
		}),
		await BackupImport.open(file, KEY, null),
	);
	const ids = r.records("messages").map((m) => String(m.id));
	assert.equal(new Set(ids.map(messageKey)).size, ids.length);
	assert.equal(ids.length, 8);
});

test("an own message also found with another person is left out and counted", async () => {
	const file = await givenBackup(
		"doubt",
		`${NEVER_MAPPED} DELETE FROM message WHERE _id IN (1,3,10);`,
	);
	const r = await sync(
		browserOf({
			"120@g.us": { keys: [["DDD", false]] },
			[LID_CHAT]: { keys: [["BBB", true]] },
		}),
		await BackupImport.open(file, KEY, null, false),
		{},
		["chats", "messages"],
	);
	assert.equal(
		keysOf(r.records("messages")).filter((id) => id.endsWith("_BBB")).length,
		1,
	);
	// The doubtful one and the group message without an author.
	assert.match(r.progress.at(-1) ?? "", /; 2 could not be added$/u);
});

/** What another account's backup may have in common with this one. */
const FOREIGN: Array<[string, string, Parameters<typeof browserOf>[0]]> = [
	["nothing", "", { "555@lid": { keys: [["ZZZ", false]] } }],
	["a chat, but no message", "", { [LID_CHAT]: { keys: [["ZZZ", false]] } }],
	[
		"what WhatsApp writes to everybody",
		"UPDATE jid SET raw_string = '0@s.whatsapp.net' WHERE _id = 2;",
		{ "0@c.us": { keys: [["AAA", false]] } },
	],
	[
		"a group's messages",
		"",
		{
			"120@g.us": {
				keys: [
					["DDD", false],
					["HHH", false],
				],
			},
		},
	],
];
for (const [index, [common, sql, chats]] of FOREIGN.entries())
	test(`a backup that shares only ${common} is left alone`, async () => {
		const file = await givenBackup(`foreign${index}`, sql);
		const r = await sync(
			browserOf(chats),
			await BackupImport.open(file, KEY, null, false),
			{},
			["chats", "messages"],
		);
		assert.equal(r.records("chats").length, 1);
		assert.equal(
			r.records("messages").length,
			Object.values(chats)[0]?.keys.length,
		);
		assert.equal(r.cursor.backup, undefined);
		assert.match(r.progress.join("\n"), /may belong to another account/u);
	});

test("an own message in a group proves whose backup it is", async () => {
	const file = await givenBackup("own-in-group");
	const r = await sync(
		browserOf({ "120@g.us": { keys: [["EEE", true]] } }),
		await BackupImport.open(file, KEY, null, false),
		{},
		["chats", "messages"],
	);
	assert.ok(r.cursor.backup);
	assert.ok(r.records("messages").length > 1);
});

test("the backup is not marked as taken while the browser withheld a chat it holds", async () => {
	const file = await givenBackup("withheld");
	const r = await sync(
		browserOf({
			[LID_CHAT]: { title: UNSAFE, keys: [["CCC", false]] },
			"120@g.us": { keys: [["DDD", false]] },
		}),
		await BackupImport.open(file, KEY, null, false),
		{},
		["chats", "messages"],
		{},
		true,
	);
	assert.match(r.failed ?? "", /1 chats could not be imported/u);
	assert.equal(r.cursor?.backup, undefined);
	assert.ok(r.records("messages").every((m) => m.chat_id === "120@g.us"));
});

test("a backup taken without groups is read again when groups are asked for", async () => {
	const file = await givenBackup("later-groups");
	const world = browserOf({ [LID_CHAT]: { keys: MINE } });
	const r = await sync(
		world,
		await BackupImport.open(file, KEY, null, false),
		{},
		["chats", "messages"],
	);
	const mark = r.cursor.backup ?? null;
	assert.ok(mark);
	assert.equal(await BackupImport.open(file, KEY, mark, false), null);
	const again = await BackupImport.open(file, KEY, mark, true);
	assert.ok(again);
	await again.close();
});

test("a limited run says that it leaves the backup unread", async () => {
	const file = await givenBackup("limited");
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await BackupImport.open(file, KEY, null),
		{},
		["chats", "messages"],
		{ resources: [LID_CHAT] },
	);
	assert.equal(r.records("messages").length, MINE.length);
	assert.match(r.progress.join("\n"), /only read when all chats/u);
});

test("an opened backup leaves no readable copy for a killed run to leave behind", async () => {
	const file = await givenBackup("killed", "PRAGMA journal_mode = WAL;");
	const copies = async () =>
		(await readdir(tmpdir())).filter((n) => /^pdpp-whatsapp-/u.test(n));
	const before = await copies();
	const old = await mkdtemp(path.join(tmpdir(), "pdpp-whatsapp-"));
	await utimes(old, 1_600_000_000, 1_600_000_000);
	const opened = await BackupImport.open(file, KEY, null);
	assert.ok(opened);
	try {
		assert.equal(existsSync(old), false, "an old leftover is deleted");
		const again = await mkdtemp(path.join(tmpdir(), "pdpp-whatsapp-"));
		await utimes(again, 1_600_000_000, 1_600_000_000);
		assert.equal(await BackupImport.open(file, KEY, opened.mark, true), null);
		assert.equal(existsSync(again), false, "also when nothing is opened");
		if (process.platform !== "win32") assert.deepEqual(await copies(), before);
		opened.matchChats(new Set());
		assert.ok(opened.chats().length > 0);
	} finally {
		await opened.close();
	}
});

// ─── photos, videos and files ────────────────────────────────────────────

const ALL = ["chats", "messages", "groups", "attachments"];
const IMAGE = "Media/WhatsApp Images/IMG-1.jpg";
const VOICE = "Media/WhatsApp Voice Notes/PTT-1.opus";
const DOCUMENT = "Media/WhatsApp Documents/x.pdf";

/** The phone's folder: the backup, and these files below Media. */
async function phoneFolder(name: string, files: string[], sql = "") {
	const backup = await givenBackup(name, sql);
	const folder = path.dirname(backup);
	await mkdir(path.join(folder, "Media"), { recursive: true });
	const put = async (file: string) => {
		await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
		await writeFile(path.join(folder, file), `invented ${file}`);
	};
	for (const file of files) await put(file);
	return { backup, folder, put };
}

/** A host that keeps what it is given, and refuses what `refuse` names. */
function store(refuse: (id: string) => boolean = () => false) {
	const kept: Array<[string, string, string]> = [];
	const upload: Upload = async ({ id, filePath, mimeType }) => {
		if (refuse(id)) throw new ReferenceBlobUploadFailure("http_5xx", "refused");
		const content = readFileSync(filePath);
		kept.push([id, content.toString(), mimeType]);
		const sha256 = createHash("sha256").update(content).digest("hex");
		return {
			blob_id: `blob-${sha256.slice(0, 8)}`,
			mime_type: mimeType,
			sha256,
			size_bytes: content.length,
		};
	};
	return { kept, upload };
}

const withPlace = (r: { cursor: unknown; place: unknown }) => ({
	chats: r.cursor,
	attachments: r.place,
});
/** Opens the backup as a run that asks for files does. */
const openWithMedia = (
	file: string,
	mark: BackupMark | null = null,
	media: MediaMark | null = null,
) =>
	BackupImport.open(file, KEY, mark, true, (fingerprint) =>
		isMediaTaken(file, fingerprint, { name: "attachments" }, media),
	);

test("files of the backup are stored once, each with its message", async () => {
	const phone = await phoneFolder("media", [IMAGE, VOICE, DOCUMENT]);
	const host = store();
	const { stores } = browser(1_700_000_003);
	const run = async (state: Record<string, unknown>, given = true) =>
		sync(
			stores,
			given
				? await openWithMedia(
						phone.backup,
						(state.chats as { backup?: BackupMark })?.backup ?? null,
						(state.attachments as MediaMark) ?? null,
					)
				: null,
			state,
			ALL,
			{},
			false,
			host.upload,
		);
	const first = await run({});
	const files = first.records("attachments");
	assert.deepEqual(
		files.map((f) => [f.id, f.message_id, f.filename, f.content_type]),
		[
			["true_120@g.us_EEE", "true_120@g.us_EEE", "x.pdf", "application/pdf"],
			// The browser has this message too, and its copy is the one stored.
			[
				`false_${LID_CHAT}_CCC`,
				`false_${LID_CHAT}_CCC`,
				"PTT-1.opus",
				"audio/ogg",
			],
			[
				`true_${LID_CHAT}_BBB`,
				`true_${LID_CHAT}_BBB`,
				"IMG-1.jpg",
				"image/jpeg",
			],
		],
	);
	const ids = new Set(first.records("messages").map((m) => m.id));
	assert.ok(files.every((f) => ids.has(f.message_id as string)));
	assert.ok(files.every((f) => f.hydration_status === "hydrated"));
	assert.deepEqual(
		host.kept.map(([, content]) => content),
		[DOCUMENT, VOICE, IMAGE].map((file) => `invented ${file}`),
	);
	assert.equal(first.coverageOf("attachments")?.covered, 3);
	assert.match(first.progress.join("\n"), /Adding 3 photos, videos and files/u);

	// The same backup again: nothing is opened; without one nothing is missing.
	assert.equal(
		await openWithMedia(phone.backup, first.cursor.backup, first.place),
		null,
	);
	const later = await run(withPlace(first));
	assert.deepEqual(later.records("attachments"), []);
	assert.deepEqual(later.skips, []);
	assert.equal(later.coverageOf("attachments")?.considered, 0);
	assert.equal(later.place, undefined, "the place stays as it is");
});

test("files asked for later come without sending the messages again", async () => {
	const phone = await phoneFolder("media-later", [IMAGE, VOICE, DOCUMENT]);
	const world = browserOf({ [LID_CHAT]: { keys: MINE } });
	const first = await sync(
		world,
		await BackupImport.open(phone.backup, KEY, null),
	);
	assert.ok(first.records("messages").length > 1);
	const r = await sync(
		world,
		await openWithMedia(phone.backup, first.cursor.backup),
		{ chats: first.cursor },
		ALL,
		{},
		false,
		store().upload,
	);
	assert.equal(
		r.records("messages").length,
		MINE.length,
		"only the browser's own",
	);
	assert.equal(r.records("chats").length, 1);
	assert.equal(r.records("attachments").length, 3);
	assert.deepEqual(r.cursor.backup, first.cursor.backup);
});

test("without a backup or its Media folder the files wait, and nothing else does", async () => {
	const world = browserOf({ [LID_CHAT]: { keys: MINE } });
	const none = await sync(world, null, {}, ALL);
	assert.deepEqual(
		none.skips.map((s) => [s.stream, s.reason]),
		[["attachments", "backup_deferred"]],
	);
	assert.ok(none.cursor);
	const bare = await givenBackup("bare");
	const r = await sync(world, await openWithMedia(bare), {}, ALL);
	assert.deepEqual(
		r.skips.map((s) => s.reason),
		["media_folder_deferred"],
	);
	assert.ok(r.records("messages").length > 1);
	// With the folder there, the same backup is opened for its files.
	await mkdir(path.join(path.dirname(bare), "Media"));
	const again = await openWithMedia(bare, r.cursor.backup, r.place);
	assert.equal(again?.messagesTaken, true);
	await again?.close();
});

test("a file is only read from inside the given folder", async () => {
	const phone = await phoneFolder(
		"escape",
		[],
		`UPDATE message_media SET file_path = 'Media/../../outside.txt' WHERE message_row_id = 2;
		UPDATE message_media SET file_path = '${path.join(dir, "outside.txt")}' WHERE message_row_id = 3;
		UPDATE message_media SET file_path = 'Media/link.txt' WHERE message_row_id = 6;`,
	);
	await writeFile(path.join(dir, "outside.txt"), "not theirs to read");
	await symlink(
		path.join(dir, "outside.txt"),
		path.join(phone.folder, "Media", "link.txt"),
	);
	const host = store();
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await openWithMedia(phone.backup),
		{},
		ALL,
		{},
		false,
		host.upload,
	);
	assert.deepEqual(host.kept, []);
	assert.deepEqual(
		r.records("attachments").map((f) => f.hydration_status),
		["missing", "missing", "missing"],
	);
});

test("the same file chosen again, now with its Media folder, brings the files and no message again", async () => {
	const backup = await givenBackup("media-second");
	const world = browserOf({ [LID_CHAT]: { keys: MINE } });
	const first = await sync(world, await openWithMedia(backup), {}, ALL);
	assert.ok(first.records("messages").length > MINE.length);
	assert.equal(first.place, undefined, "no place is saved for the files");
	// The second import stands in a folder of its own, with a copy of the file.
	const phone = await phoneFolder("media-second-copy", [
		IMAGE,
		VOICE,
		DOCUMENT,
	]);
	await writeFile(phone.backup, readFileSync(backup));
	const second = await sync(
		world,
		await openWithMedia(phone.backup, first.cursor.backup),
		{ chats: first.cursor },
		ALL,
		{},
		false,
		store().upload,
	);
	assert.equal(second.records("messages").length, MINE.length);
	const sent = new Set(first.records("messages").map((m) => m.id));
	const files = second.records("attachments");
	assert.equal(files.length, 3);
	assert.ok(files.every((f) => sent.has(f.message_id as string)));
	assert.ok(files.every((f) => f.hydration_status === "hydrated"));
	assert.equal(
		await openWithMedia(phone.backup, second.cursor.backup, second.place),
		null,
	);
});

test("a fuller Media folder beside the same file brings what was missing", async () => {
	const phone = await phoneFolder("media-fuller", [IMAGE]);
	const world = browserOf({ [LID_CHAT]: { keys: MINE } });
	const host = store();
	const run = async (file: string, state: Record<string, unknown>) =>
		sync(
			world,
			await openWithMedia(
				file,
				(state.chats as { backup?: BackupMark })?.backup ?? null,
				(state.attachments as MediaMark) ?? null,
			),
			state,
			ALL,
			{},
			false,
			host.upload,
		);
	const names = (r: Awaited<ReturnType<typeof run>>) =>
		r.records("attachments").map((f) => `${f.hydration_status} ${f.filename}`);
	const isDone = async (file: string, r: Awaited<ReturnType<typeof run>>) =>
		(await openWithMedia(file, first.cursor.backup, r.place)) === null;
	const first = await run(phone.backup, {});
	assert.deepEqual(names(first), [
		"missing x.pdf",
		"missing PTT-1.opus",
		"hydrated IMG-1.jpg",
	]);
	assert.equal(await isDone(phone.backup, first), true);

	// The next import has a folder of its own, with one file more.
	const next = await phoneFolder("media-fuller-next", [IMAGE, VOICE]);
	await writeFile(next.backup, readFileSync(phone.backup));
	const second = await run(next.backup, withPlace(first));
	assert.deepEqual(names(second), ["hydrated PTT-1.opus"]);
	assert.equal(second.records("messages").length, MINE.length);
	assert.equal(await isDone(next.backup, second), true);

	// A file put into the same folder later counts as well.
	await next.put(DOCUMENT);
	const third = await run(next.backup, {
		chats: first.cursor,
		attachments: second.place,
	});
	assert.deepEqual(names(third), ["hydrated x.pdf"]);
	assert.equal(host.kept.length, 3, "each file is sent once");
	assert.equal(await isDone(next.backup, third), true);

	// The file alone, or the first folder again, sends nothing.
	const alone = await givenBackup("media-fuller-alone");
	await writeFile(alone, readFileSync(phone.backup));
	assert.equal(await isDone(alone, third), true);
	const back = await run(phone.backup, {
		chats: first.cursor,
		attachments: third.place,
	});
	assert.deepEqual(names(back), []);
	assert.equal(back.records("messages").length, MINE.length);
	// A place from before folders were noted is looked through once more.
	const old = { ...third, place: { ...third.place, folder: undefined } };
	assert.equal(
		await isDone(next.backup, old as unknown as typeof third),
		false,
	);
});

test("a stopped or refused file comes with a later run, a missing one with a later backup", async () => {
	const phone = await phoneFolder("owed", [IMAGE, DOCUMENT]);
	const folder = await findMediaFolder(phone.backup);
	assert.ok(folder);
	const pass = async (
		prior: MediaMark | null,
		upload: Upload,
		more: Partial<Parameters<typeof sendMedia>[0]> = {},
	) => {
		const backup = await openWithMedia(phone.backup);
		assert.ok(backup);
		backup.matchChats(new Set());
		const sent: string[] = [];
		const progress: string[] = [];
		try {
			const outcome = await sendMedia({
				backup,
				folder,
				prior,
				taken: "all",
				upload,
				emitRecord: async (f) => {
					sent.push(`${String(f.hydration_status)} ${String(f.filename)}`);
				},
				progress: async (message) => {
					progress.push(message);
				},
				now: () => 0,
				...more,
			});
			return { ...outcome, sent, progress };
		} finally {
			await backup.close();
		}
	};
	// The clock runs out after the first file; the newest comes first.
	let clock = 0;
	const stopped = await pass(null, store().upload, {
		timeLimitMs: 2_500,
		now: () => {
			clock += 1_000;
			return clock;
		},
	});
	assert.equal(stopped.timeIsUp, true);
	assert.equal(stopped.mark.taken, null, "the backup is opened again");
	assert.deepEqual(stopped.sent, ["hydrated x.pdf"]);

	const refused = await pass(
		stopped.mark,
		store((id) => id.endsWith("_BBB")).upload,
	);
	assert.deepEqual(refused.sent, ["missing PTT-1.opus", "failed IMG-1.jpg"]);
	assert.equal(refused.mark.taken, null);

	// A server that is away takes nothing back that is stored or named.
	const away = await pass(refused.mark, store(() => true).upload);
	assert.deepEqual(away.sent, []);
	assert.equal(away.mark.stored, refused.mark.stored);

	const taken = await pass(refused.mark, store().upload);
	assert.deepEqual(taken.sent, ["hydrated IMG-1.jpg"]);
	assert.equal(taken.mark.taken, "all");

	// The phone got an older file after newer ones were stored.
	await phone.put(VOICE);
	const found = await pass(taken.mark, store().upload);
	assert.deepEqual(found.sent, ["hydrated PTT-1.opus"]);
	assert.equal(found.mark.named, "");
	assert.deepEqual((await pass(found.mark, store().upload)).sent, []);

	// Too large for the server: named with its size, and not asked for again
	// until the server takes more.
	const large = await pass(null, store().upload, { largest: 10 });
	assert.deepEqual(
		large.sent.map((f) => f.split(" ")[0]),
		["too_large", "too_large", "too_large"],
	);
	assert.equal(large.mark.taken, "all");
	assert.match(large.progress.at(-1) ?? "", /3 are larger than/u);
	assert.deepEqual((await pass(large.mark, store().upload)).sent.length, 3);
	assert.notEqual(
		takenUnder("one", undefined, 10),
		takenUnder("one", undefined, 20),
	);
});

test("files a limited sync leaves out are not sent, and come when the limit is gone", async () => {
	const phone = await phoneFolder("limited-files", [IMAGE, VOICE, DOCUMENT]);
	const host = store();
	const run = async (state: Record<string, unknown>, only?: string) =>
		sync(
			browserOf({ [LID_CHAT]: { keys: MINE } }),
			await openWithMedia(phone.backup, null, state.attachments as MediaMark),
			state,
			ALL,
			{},
			false,
			host.upload,
			only ? (file) => file.id === only : undefined,
		);
	const narrow = await run({}, "true_120@g.us_EEE");
	assert.deepEqual(
		host.kept.map(([id]) => id),
		["true_120@g.us_EEE"],
	);
	const wide = await run({ attachments: narrow.place });
	assert.equal(wide.records("attachments").length, 2);
	assert.equal(host.kept.length, 3);
});

test("a file does not point to a message or chat that is not stored", async () => {
	const phone = await phoneFolder(
		"unstored",
		[IMAGE, VOICE, DOCUMENT],
		`UPDATE message_media SET media_caption = ${sqlText(UNSAFE)} WHERE message_row_id = 6;`,
	);
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await openWithMedia(phone.backup),
		{},
		ALL,
		{},
		false,
		store().upload,
	);
	const ids = new Set(r.records("messages").map((m) => m.id));
	const files = r.records("attachments");
	assert.equal(files.length, 3);
	assert.equal(files.filter((f) => f.message_id === null).length, 1);
	assert.ok(
		files.every(
			(f) => f.message_id === null || ids.has(f.message_id as string),
		),
	);
});

test("a backup that was given and not used is not called complete", async () => {
	const phone = await phoneFolder("alone", [IMAGE]);
	const world = browserOf({ [LID_CHAT]: { keys: MINE } });
	for (const prior of [
		{},
		{ attachments: { taken: "x", stored: "", named: "", refused: "" } },
	]) {
		const r = await sync(world, await openWithMedia(phone.backup), prior, [
			"attachments",
		]);
		assert.equal(r.coverageOf("attachments"), undefined);
		assert.deepEqual(
			r.skips.map((s) => [s.reason, /was not used/u.test(String(s.message))]),
			[["backup_deferred", true]],
		);
	}
});

test("files the server refuses for good hold up no others and are not sent for ever", async () => {
	const more = Array.from(
		{ length: 9 },
		(_, i) =>
			`INSERT INTO message VALUES (${100 + i},1,0,'P${i}',NULL,${1_700_000_020_000 + i * 1_000},1,NULL,0,0); INSERT INTO message_media VALUES (${100 + i},'${IMAGE}','image/jpeg',1,NULL,NULL,NULL);`,
	).join("\n");
	const phone = await phoneFolder("for-good", [IMAGE, DOCUMENT], more);
	const folder = await findMediaFolder(phone.backup);
	assert.ok(folder);
	const pass = async (
		prior: MediaMark | null,
		kind: "http_4xx" | "http_5xx",
		refuses: (id: string) => boolean,
	) => {
		const backup = await openWithMedia(phone.backup);
		assert.ok(backup);
		backup.matchChats(new Set());
		const asked: string[] = [];
		const host = store();
		try {
			const { mark } = await sendMedia({
				backup,
				folder,
				prior,
				taken: "all",
				upload: async (file) => {
					asked.push(file.id.split("_").at(-1) ?? "");
					if (refuses(file.id))
						throw new ReferenceBlobUploadFailure(kind, "refused");
					return host.upload(file);
				},
				emitRecord: async () => undefined,
				progress: async () => undefined,
			});
			return { mark, asked };
		} finally {
			await backup.close();
		}
	};
	const newest = (id: string) => /_P[2-8]$/u.test(id);
	const one = await pass(null, "http_4xx", newest);
	assert.deepEqual(one.asked, ["P8", "P7", "P6", "P5", "P4"]);
	assert.equal(one.mark.taken, null);
	const two = await pass(one.mark, "http_4xx", newest);
	assert.deepEqual(two.asked.slice(0, 5), ["P3", "P2", "P1", "P0", "EEE"]);
	assert.equal(two.mark.taken, null, "two were refused for the first time");
	const three = await pass(two.mark, "http_4xx", newest);
	assert.equal(three.asked.length, 7);
	assert.equal(three.mark.taken, "all", "nothing is opened or sent again");

	// A server that was away: the longest-waiting file has the next turn.
	const away = await pass(three.mark, "http_5xx", () => true);
	assert.equal(away.asked.length, 5);
	assert.equal(away.mark.taken, null);
	const back = await pass(away.mark, "http_5xx", () => false);
	assert.deepEqual(
		back.asked.slice(0, 2),
		three.asked.filter((id) => !away.asked.includes(id)),
	);
	assert.equal(back.asked.length, 7);
	assert.equal(back.mark.refused, "");
	assert.equal(back.mark.taken, "all");
});

test("an end date leaves later files out without asking the runtime about them", async () => {
	const phone = await phoneFolder("until", [IMAGE, VOICE, DOCUMENT]);
	const host = store();
	const until = new Date(1_700_000_005_000).toISOString();
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await openWithMedia(phone.backup),
		{},
		ALL,
		{ time_range: { until } },
		false,
		host.upload,
		(data) => {
			assert.ok(String(data.sent_at) < until, "the place would be lost");
			return true;
		},
	);
	assert.equal(host.kept.length, 2);
	assert.ok(r.place?.taken);
});

test("with an end date the runtime saves the place of the files, and no other", async () => {
	const phone = await phoneFolder("until-runtime", [IMAGE, VOICE, DOCUMENT]);
	const host = store();
	const time_range = { until: new Date(1_700_000_005_000).toISOString() };
	const run = async (limited: string[], state: Record<string, unknown>) => {
		const requested = new Map(
			ALL.map((name) => [
				name,
				{ name, ...(limited.includes(name) ? { time_range } : {}) },
			]),
		);
		const out: Array<Record<string, unknown>> = [];
		const gate = makeEmitRecord({
			requested,
			emit: async (message) => {
				out.push(message as unknown as Record<string, unknown>);
			},
			emittedAt: "2026-01-01T00:00:00.000Z",
			validateRecord,
			isTombstone: undefined,
			timeRangeFieldFor: (stream) =>
				stream === "groups"
					? null
					: {
							field: stream === "chats" ? "last_activity_at" : "sent_at",
							format: "date-time",
						},
		});
		const scope = requested.get("attachments") as { name: string };
		const backup = await BackupImport.open(
			phone.backup,
			KEY,
			null,
			true,
			(fingerprint) =>
				isMediaTaken(
					phone.backup,
					fingerprint,
					scope,
					(state.attachments as MediaMark | undefined) ?? null,
				),
		);
		try {
			await collectWith(
				{
					emit: async (message) => {
						if (!withholdsBoundedProgress(message, gate.withheldAtOrAfterUntil))
							out.push(message as unknown as Record<string, unknown>);
					},
					emitRecord: gate.emit,
					isRecordSelected: gate.isSelected,
					requested,
					backup,
					upload: host.upload,
					state,
				},
				browserOf({ [LID_CHAT]: { keys: MINE } }),
				new TextTally(),
				{ settleAttempts: 1, settleMs: 0, historyAttempts: 1, historyMs: 0 },
			);
		} finally {
			await backup?.close();
		}
		const places = out.filter((m) => m.type === "STATE");
		return {
			messages: out.filter(
				(m) => m.type === "RECORD" && m.stream === "messages",
			),
			saved: places.map((m) => m.stream),
			state: Object.fromEntries(places.map((m) => [m.stream, m.cursor])),
		};
	};
	for (const limited of [
		["messages"],
		["chats", "messages"],
		["chats", "messages", "attachments"],
	]) {
		host.kept.length = 0;
		const first = await run(limited, {});
		assert.ok(host.kept.length > 0);
		assert.ok(
			first.messages.every(
				(m) =>
					String((m.data as { sent_at: string }).sent_at) < time_range.until,
			),
		);
		assert.deepEqual(first.saved, ["attachments"], limited.join());
		host.kept.length = 0;
		await run(limited, first.state);
		assert.deepEqual(host.kept, [], limited.join());
	}
	const all = await run([], {});
	assert.ok(all.saved.includes("chats"));
});

test("a host that takes no files now is not asked for every one", async () => {
	const more = Array.from(
		{ length: 9 },
		(_, i) =>
			`INSERT INTO message VALUES (${100 + i},1,0,'P${i}',NULL,${1_700_000_020_000 + i * 1_000},1,NULL,0,0); INSERT INTO message_media VALUES (${100 + i},'${IMAGE}','image/jpeg',1,NULL,NULL,NULL);`,
	).join("\n");
	const phone = await phoneFolder("refusing", [IMAGE], more);
	let asked = 0;
	const r = await sync(
		browserOf({ [LID_CHAT]: { keys: MINE } }),
		await openWithMedia(phone.backup),
		{},
		ALL,
		{},
		false,
		store(() => {
			asked += 1;
			return true;
		}).upload,
	);
	assert.equal(asked, 5);
	assert.deepEqual(r.skips, []);
	assert.equal(r.coverageOf("attachments"), undefined, "not called complete");
	assert.match(r.progress.at(-1) ?? "", /5 could not be stored/u);
	assert.equal(r.place?.taken, null);
});

test("a backup its key does not open is named once, on the stream that waits for it", async () => {
	const world = () => browserOf({ [LID_CHAT]: { keys: MINE } });
	const run = (streams: string[], problem: "refused" | "unread") =>
		sync(
			world(),
			null,
			{},
			streams,
			{},
			false,
			undefined,
			undefined,
			false,
			problem,
		);
	const named = (r: Awaited<ReturnType<typeof run>>) =>
		r.skips.map((s) => [s.stream, s.reason]);
	const all = await run(ALL, "refused");
	assert.deepEqual(named(all), [["attachments", "file_details_invalid"]]);
	assert.ok(all.cursor, "the browser's place is saved");
	assert.equal(all.records("messages").length, MINE.length);
	// Named on messages or chats, it would hold back the browser's saved place.
	assert.deepEqual(named(await run(["chats", "messages"], "refused")), []);
	// A file the disk could not give says nothing about the key.
	assert.deepEqual(named(await run(ALL, "unread")), [
		["attachments", "backup_deferred"],
	]);
});

test("a chosen backup file is found under a copy's or a dated name, unless two could be meant", async () => {
	const folder = await mkdtemp(path.join(dir, "names-"));
	const put = async (name: string) => {
		await writeFile(path.join(folder, name), "x");
		return path.join(folder, name);
	};
	assert.equal(findBackup(folder), null);
	assert.equal(findBackup(path.join(folder, "absent")), null);
	await put("Media.zip");
	const copy = await put("msgstore.db (1).crypt15");
	assert.equal(findBackup(folder), copy);
	await put("msgstore-2030-01-02.1.db.crypt15");
	assert.equal(findBackup(folder), null);
	const exact = await put("msgstore.db.crypt15");
	assert.equal(findBackup(folder), exact);
});

test("the import page's words, its file and its folder point at what the sync reads", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	);
	const { manual_or_upload: upload, credential_capture: capture } =
		manifest.setup;
	const variable = "WHATSAPP_BACKUP_DIR";
	assert.equal(upload.import_dir_env_var, variable);
	assert.deepEqual(upload.accepted_file_extensions, [".crypt15"]);
	assert.ok(
		upload.acquisition_methods.every(
			(step: Record<string, unknown>) => step.label && step.detail,
		),
	);
	// An import page shows the primary steps before the file, the first secondary
	// one as the folder part, the second as the way over a computer, and the
	// rest as help. It numbers the steps itself.
	const labels = (posture: string) =>
		upload.acquisition_methods
			.filter((step: { posture: string }) => step.posture === posture)
			.map((step: { label: string }) => step.label);
	assert.deepEqual(labels("primary"), ["Make a backup"]);
	assert.deepEqual(labels("secondary"), [
		"Add your photos and videos",
		"Use a computer instead",
	]);
	// A new backup replaces the old one, which may be the only copy of old chats.
	// Turning it on, a new key and another lock each make one, so the warning
	// comes first in each of them.
	const key = capture.fields.find(
		(field: { name: string }) => field.name === "backup_key",
	);
	assert.match(
		key.help_text,
		/^First check that WhatsApp on this phone shows your old chats\. If some are missing, don’t go on\. .* Turn it on\./s,
	);
	for (const label of [
		"I lost the 64-digit key",
		"My backup has a password or a passkey",
	])
		assert.match(
			upload.acquisition_methods.find(
				(step: { label: string }) => step.label === label,
			).detail,
			/Do that only if this phone shows all your old chats\./,
		);
	assert.doesNotMatch(
		JSON.stringify(manifest.setup),
		/off and on|turn it off/i,
	);
	// The one text field that a chosen file fills in; a saved path stays valid.
	assert.deepEqual(
		capture.fields
			.filter((field: { type: string }) => field.type === "text")
			.map((field: { env: string[] }) => field.env),
		[[variable]],
	);
	assert.equal(capture.required, false);
	// It stays a browser source: a `filesystem` binding would say otherwise.
	assert.deepEqual(Object.keys(manifest.runtime_requirements.bindings), [
		"network",
		"browser",
	]);
	assert.ok(manifest.reason_display_messages.file_details_invalid);
});
