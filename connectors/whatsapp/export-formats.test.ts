// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a chat export says, whatever phone and language wrote it, and what
 * happens to a chat that version 0.2.40 already stored when it is imported
 * again. The stored side is real: `imported-by-0.2.40.json` was written by that
 * version from the same chats.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { CHATS } from "./__fixtures__/chats.ts";
import {
	deriveChatIdentityKey,
	messageContentFingerprint,
	mintChatId,
} from "./parsers.ts";
import { makeStoredZip } from "./test-support.ts";
import { validateWhatsAppChatExportArtifact } from "./validation.ts";

type Row = Record<string, unknown>;
type Records = Record<string, Record<string, Row>>;
type State = Record<string, unknown>;

const IMPORTED_BY_0_2_40: Record<
	keyof typeof CHATS,
	{ records: Records; state: State }
> = JSON.parse(
	await readFile(
		new URL("./__fixtures__/imported-by-0.2.40.json", import.meta.url),
		"utf8",
	),
);

/** One run over `files`, applied to what is stored the way the host does. */
async function importOnto(
	stored: { records: Records; state: State },
	files: Record<string, Buffer | string>,
	{
		env = {},
		mode = "incremental",
		resources,
		streams = ["chats", "messages", "attachments"],
	}: {
		env?: Record<string, string>;
		mode?: "full_refresh" | "incremental";
		resources?: string[];
		streams?: string[];
	} = {},
) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-whatsapp-formats-"));
	try {
		await Promise.all(
			Object.entries(files).map(([name, content]) =>
				writeFile(join(dir, name), content),
			),
		);
		const { messages } = await runConnectorProtocolSubprocess({
			cwd: packageRoot,
			entrypoint: connectorEntrypoint("whatsapp"),
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				TZ: "UTC",
				WHATSAPP_EXPORT_DIR: dir,
				...env,
			},
			start: {
				type: "START",
				collection_mode: mode,
				scope: {
					streams: streams.map((name) => ({
						name,
						...(resources && { resources }),
					})),
				},
				state: stored.state,
			},
		});
		const records = structuredClone(stored.records);
		const state = structuredClone(stored.state);
		// The host does not save the position of a stream that a skip names,
		// whatever the skip says about trying again.
		const heldBack = new Set(skipsOf(messages).map((skip) => skip.stream));
		// So a connector sends one or the other. No upload access is the runtime's
		// own notice.
		for (const { reason, stream } of skipsOf(messages)) {
			assert.ok(
				reason === "blob_upload_unavailable" ||
					!messages.some((m) => m.type === "STATE" && m.stream === stream),
				`${stream}: ${reason} and a position`,
			);
		}
		for (const message of messages) {
			if (message.type === "STATE" && !heldBack.has(message.stream)) {
				state[message.stream] = message.cursor;
			}
			if (message.type !== "RECORD") continue;
			records[message.stream] ??= {};
			const rows = records[message.stream] as Record<string, Row>;
			if (message.op === "delete") delete rows[String(message.key)];
			else rows[String(message.key)] = message.data;
		}
		return { messages, records, state };
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

const importFresh = (files: Record<string, Buffer | string>) =>
	importOnto({ records: {}, state: {} }, files);

const text = (lines: readonly string[]) => lines.join("\n");

const skipsOf = (messages: readonly EmittedMessage[]) =>
	messages.filter((m) => m.type === "SKIP_RESULT");

/** Per stream: how many were found, how many were read. */
const coverageOf = (messages: readonly EmittedMessage[]) =>
	Object.fromEntries(
		messages
			.filter((m) => m.type === "DETAIL_COVERAGE")
			.map((c) => [c.stream, [c.considered, c.covered]]),
	);

function rowsOf(records: Records, stream: string): Row[] {
	return Object.values(records[stream] ?? {});
}

/** `time author: content`, in time order: the chat as a person reads it. */
function transcript(records: Records): string[] {
	return rowsOf(records, "messages")
		.map(
			(m) =>
				`${String(m.sent_at).slice(0, 16)} ${m.author ?? "(system)"}: ${m.content}`,
		)
		.sort();
}

const EXPECTED: Record<
	Exclude<keyof typeof CHATS, "dateOrderUnknown">,
	{ participants: string[]; transcript: string[] }
> = {
	dayFirst: {
		participants: ["Ana", "Ben"],
		transcript: [
			"2024-04-03T14:05 Ana: hi",
			"2024-04-13T09:00 Ben: later",
			"2024-05-05T10:00 Ana: and later",
		],
	},
	iphoneMedia: {
		participants: ["Ana", "Bob"],
		transcript: [
			"2024-01-14T15:04 Ana: look at this",
			"2024-01-14T15:05 Bob: \u200e<attached: 00000002-PHOTO.jpg>",
			"2024-01-14T15:06 Bob: \u200e<attached: 00000003-PHOTO.jpg>",
			"2024-01-14T15:07 Ana: nice",
		],
	},
	group: {
		participants: ["Ann", "Bob"],
		transcript: [
			"2024-01-14T15:04 Ann: who is in",
			"2024-01-14T15:05 Bob: me",
			"2024-01-14T15:06 Ann: good",
		],
	},
	spanish: {
		participants: ["Bob", "Ana"],
		transcript: ["2024-01-14T11:05 Ana: buenas", "2024-01-14T15:04 Bob: hola"],
	},
	systemLines: {
		participants: ["Ann"],
		transcript: [
			"2024-01-14T15:03 (system): Bob created this group",
			"2024-01-14T15:04 Ann: hello",
			"2024-01-14T15:05 (system): Bob added Carl",
			'2024-01-14T15:06 (system): Bob changed the subject to "Trip: May"',
			"2024-01-14T15:07 Ann: bye",
		],
	},
};

for (const name of Object.keys(EXPECTED) as (keyof typeof EXPECTED)[]) {
	const expected = EXPECTED[name];
	const file = { [`${name}.txt`]: text(CHATS[name]) };

	test(`${name}: a first import reads the chat as the phone wrote it`, async () => {
		const { records } = await importFresh(file);
		assert.deepEqual(transcript(records), expected.transcript);
		assert.deepEqual(
			rowsOf(records, "chats").map((c) => [c.participants, c.message_count]),
			[[expected.participants, expected.transcript.length]],
		);
	});

	test(`${name}: importing again repairs what version 0.2.40 stored, once`, async () => {
		const stored = IMPORTED_BY_0_2_40[name];
		const first = await importOnto(stored, file);
		assert.deepEqual(transcript(first.records), expected.transcript);
		assert.deepEqual(
			Object.keys(first.records.chats ?? {}),
			Object.keys(stored.records.chats ?? {}),
		);
		// Corrected in place, never a second copy. Only a record that held
		// several messages in one text goes, replaced by those messages.
		for (const [id, before] of Object.entries(stored.records.messages ?? {})) {
			assert.equal(
				id in (first.records.messages ?? {}),
				!String(before.content).includes("\n"),
				String(before.content),
			);
		}
		const second = await importOnto(first, file);
		assert.deepEqual(second.records, first.records);
		assert.equal(
			second.messages.some((m) => m.type === "RECORD" && m.op !== "delete"),
			false,
		);
	});
}

test("a colon inside quoted words ends no sender's name, wherever the quote stands", async () => {
	const line = "hat den Betreff von „Trip“ zu „Trip: May“ geändert.";
	const { records } = await importFresh({
		"chat.txt": text([
			"14/01/2024, 10:01 - Ann: hallo",
			`14/01/2024, 10:02 - Bob ${line}`,
			"14/01/2024, 10:03 - Ann: see: „this“",
			'14/01/2024, 10:04 - Cy 5": a "quoted" word',
		]),
	});
	assert.deepEqual(transcript(records), [
		"2024-01-14T10:01 Ann: hallo",
		`2024-01-14T10:02 (system): Bob ${line}`,
		"2024-01-14T10:03 Ann: see: „this“",
		'2024-01-14T10:04 Cy 5": a "quoted" word',
	]);
});

test("text stored from an earlier, shorter export is repaired by a longer one", async () => {
	// What version 0.2.40 stored when the export ended after the first photo.
	const [photoMessage] = Object.values(
		IMPORTED_BY_0_2_40.iphoneMedia.records.messages ?? {},
	).filter((m) => String(m.content).includes("PHOTO"));
	assert.ok(photoMessage);
	const content = String(photoMessage.content)
		.split("\n")
		.slice(0, 2)
		.join("\n");
	const id = `${photoMessage.chat_id}:${messageContentFingerprint(
		{
			author: String(photoMessage.author),
			content,
			sent_at: String(photoMessage.sent_at),
		},
		0,
	)}`;
	const { records } = await importOnto(
		{
			records: { messages: { [id]: { ...photoMessage, content, id } } },
			state: {},
		},
		{ "iphoneMedia.txt": text(CHATS.iphoneMedia) },
	);
	assert.deepEqual(transcript(records), EXPECTED.iphoneMedia.transcript);
});

// ─── A file that never shows its date order ─────────────────────────────────

test("a chat whose dates can be read two ways is refused in plain words, not guessed", async () => {
	const stored = IMPORTED_BY_0_2_40.dateOrderUnknown;
	const { messages, records } = await importOnto(stored, {
		"unknown.txt": text(CHATS.dateOrderUnknown),
	});
	const [skip, ...others] = skipsOf(messages);
	assert.ok(skip);
	assert.deepEqual(others, []);
	assert.equal(skip.stream, "chats");
	assert.equal(skip.reason, "date_order_unknown");
	assert.match(skip.message, /13th/);
	assert.deepEqual(skip.recovery_hint, {
		action: "manual_action_required",
		retryable: false,
	});
	// Stored records of that chat stay as they are.
	assert.deepEqual(records, stored.records);
	assert.deepEqual(coverageOf(messages), {
		attachments: [0, 0],
		chats: [1, 0],
		messages: [2, 0],
	});
});

test("without the chats stream a refused chat still does not hold back the messages", async () => {
	const files = {
		"day-first.txt": text(CHATS.dayFirst),
		"unknown.txt": text(CHATS.dateOrderUnknown),
	};
	const { messages, state } = await importOnto(
		{ records: {}, state: {} },
		files,
		{ streams: ["messages"] },
	);
	assert.deepEqual(skipsOf(messages), []);
	assert.ok(
		messages.some((m) => m.type === "PROGRESS" && /13th/.test(m.message)),
	);
	assert.deepEqual(coverageOf(messages), { messages: [5, 3] });
	assert.ok(state.messages);
});

/** Files that cannot be imported, beside chats that can. */
const NOT_IMPORTED = {
	"a chat with unclear dates": {
		"Z.txt": text(CHATS.dateOrderUnknown),
	},
	"a file that is no chat": { "notes.txt": "shopping\nmilk\n" },
	"an empty file": { "empty.txt": "" },
	"a ZIP with two chats": {
		"two.zip": makeStoredZip(
			["Dan", "Eve"].map((name) => ({
				name: `WhatsApp Chat with ${name}.txt`,
				data: `14/01/2024, 10:00 - ${name}: hi`,
			})),
		),
	},
};
const day = (d: number, minute: number, words: string) =>
	`${d}/01/2024, 10:0${minute} - ${words}`;
const FIRST_GROUP = [
	day(14, 1, "Ann: one"),
	day(14, 2, "Bob: two"),
	day(15, 3, "Ann: three"),
	day(15, 4, "Bob: four"),
];
const SECOND_GROUP = [
	day(20, 1, "Ann: other group, one"),
	day(20, 2, "Bob: other group, two"),
	day(20, 3, "Ann: other group, three"),
];

for (const [what, notImported] of Object.entries(NOT_IMPORTED)) {
	test(`${what} does not make the other chats lose their place`, async () => {
		const files = { "A.txt": text(FIRST_GROUP), ...notImported };
		const first = await importFresh(files);
		assert.equal(rowsOf(first.records, "messages").length, 4);
		const again = await importOnto(first, files);
		assert.equal(
			again.messages.some(
				(m) => m.type === "RECORD" && m.stream === "messages",
			),
			false,
		);
		// Someone new speaks: still the same chat.
		const { messages, records } = await importOnto(again, {
			...files,
			"A.txt": text([...FIRST_GROUP, day(16, 5, "Carl: five")]),
		});
		assert.equal(rowsOf(records, "messages").length, 5);
		assert.equal(rowsOf(records, "chats").length, 1);
		// What is missing stays visible.
		assert.deepEqual(
			[...new Set(skipsOf(messages).map((s) => s.stream))],
			["chats"],
		);
		const [considered, covered] = coverageOf(messages).messages ?? [];
		assert.ok(Number(considered) > Number(covered));
	});

	test(`${what} does not make a sync start over, however often it is there`, async () => {
		const files = { "A.txt": text(FIRST_GROUP), ...notImported };
		let stored = await importFresh(files);
		for (const sync of ["second", "third"]) {
			assert.ok(stored.state.messages, `the ${sync} sync has a position`);
			stored = await importOnto(stored, files);
			assert.equal(
				stored.messages.some(
					(m) => m.type === "RECORD" && m.stream === "messages",
				),
				false,
				sync,
			);
			assert.deepEqual(
				[...new Set(skipsOf(stored.messages).map((s) => s.stream))],
				["chats"],
			);
			const [considered, covered] = coverageOf(stored.messages).messages ?? [];
			assert.ok(Number(considered) > Number(covered), sync);
		}
	});

	test(`${what} is told, and the chats are recognised, when only chats are asked for`, async () => {
		const streams = ["chats"];
		const first = await importOnto(
			{ records: {}, state: {} },
			{ "A.txt": text(FIRST_GROUP), ...notImported },
			{ streams },
		);
		assert.ok(
			first.messages.some(
				(m) => m.type === "PROGRESS" && /^Skipped WhatsApp/.test(m.message),
			),
		);
		// Someone new speaks: only the saved position shows that it is that chat.
		const { records } = await importOnto(
			first,
			{
				"A.txt": text([...FIRST_GROUP, day(16, 5, "Carl: five")]),
				...notImported,
			},
			{ streams },
		);
		assert.equal(rowsOf(records, "chats").length, 1);
	});

	test(`${what} does not make two groups of the same people one`, async () => {
		const first = await importFresh({
			"M.txt": text(SECOND_GROUP),
			...notImported,
		});
		// The other group's file now comes first.
		const { records } = await importOnto(first, {
			"A.txt": text(FIRST_GROUP),
			"M.txt": text(SECOND_GROUP),
			...notImported,
		});
		assert.equal(rowsOf(records, "chats").length, 2);
		assert.equal(rowsOf(records, "messages").length, 7);
	});
}

test("lines above the first message that could be read are counted as not read", async () => {
	const { messages, records } = await importFresh({
		"chat.txt": text([
			"14.1.2024 klo 10.01 - Ann: one",
			"",
			"14.1.2024 klo 10.02 - Bob: look",
			"14/01/2024, 09:00 - Eve: pasted",
		]),
	});
	assert.equal(rowsOf(records, "messages").length, 1);
	assert.deepEqual(coverageOf(messages).messages, [3, 1]);
});

test("the upload check warns that such a chat may not be imported and what to do", () => {
	// It lets the file through: an earlier import may have shown the order.
	const validation = validateWhatsAppChatExportArtifact(
		text(CHATS.dateOrderUnknown),
	);
	assert.equal(validation.status, "valid");
	assert.equal(validation.detected_format, "whatsapp_chat_export");
	assert.match(validation.warnings.join(), /13th/);
	assert.equal(
		validateWhatsAppChatExportArtifact(
			text(CHATS.dayFirst),
		).date_range.start?.slice(0, 7),
		"2024-04",
	);
});

test("a later export of the same chat is read with the order an earlier one showed", async () => {
	const early = [
		"13/05/2024, 09:00 - Ana: first",
		"05/06/2024, 10:00 - Ana: hi",
		"05/06/2024, 10:01 - Ben: hey",
		"06/07/2024, 11:00 - Ana: still there?",
	];
	const first = await importFresh({ "chat.txt": text(early) });
	const { messages, records } = await importOnto(first, {
		"chat.txt": text([...early.slice(1), "07/07/2024, 09:00 - Ben: yes"]),
		// Another chat of the same people proves nothing about its own dates.
		"other.txt": text([
			"04/05/2024, 14:05 - Ana: one",
			"05/05/2024, 09:00 - Ben: two",
		]),
	});
	assert.deepEqual(
		skipsOf(messages).map((s) => s.message.slice(0, 40)),
		["Skipped WhatsApp export 2 of 2: its date"],
	);
	assert.deepEqual(transcript(records), [
		"2024-05-13T09:00 Ana: first",
		"2024-06-05T10:00 Ana: hi",
		"2024-06-05T10:01 Ben: hey",
		"2024-07-06T11:00 Ana: still there?",
		"2024-07-07T09:00 Ben: yes",
	]);
	assert.equal(rowsOf(records, "chats").length, 1);
});

// ─── One odd line does not decide the dates of a whole file ─────────────────

/** What a chat with ambiguous dates of its own becomes. */
const importedDays = async (lines: readonly string[]) => {
	const { messages, records } = await importFresh({ "chat.txt": text(lines) });
	return {
		days: transcript(records).map((line) => line.slice(0, 10)),
		skips: [...new Set(skipsOf(messages).map((s) => s.reason))],
	};
};

test("a pasted line in another format does not decide the date order", async () => {
	const undecided = { days: [], skips: ["date_order_unknown"] };
	const chat = ["10/5/24, 3:04 PM - Ana: hi", "10/7/24, 3:04 PM - Ben: hey"];
	for (const pasted of [
		"13/06/2024, 14:05 - Carl: x",
		"20/12/2024 18:00 - show",
		// Written like the chat's own lines, but nobody's message.
		"20/12/24, 6:00 PM - show",
	]) {
		assert.deepEqual(await importedDays([...chat, pasted]), undecided, pasted);
	}
});

test("one message that arrived late does not turn the date order around", async () => {
	assert.deepEqual(
		await importedDays([
			"05/03/2024, 10:00 - Ana: on time",
			"09/02/2024, 10:00 - Ben: sent long before it arrived",
		]),
		{ days: [], skips: ["date_order_unknown"] },
	);
});

test("dates with the year first are read that way", async () => {
	assert.deepEqual(
		await importedDays([
			"24/05/06, 10:00 - Ana: hi",
			"24/05/12, 10:00 - Ben: hey",
		]),
		{ days: ["2024-05-06", "2024-05-12"], skips: [] },
	);
});

test("dates that may start with the year or with the day are not guessed", async () => {
	const undecided = { days: [], skips: ["date_order_unknown"] };
	assert.deepEqual(
		await importedDays([
			"23/12/15, 10:00 - Ana: hi",
			"23/12/16, 10:00 - Ben: hey",
			"23/12/18, 10:00 - Ana: ho",
		]),
		undecided,
	);
	// The usual day first: the first number moves, the last does not.
	assert.deepEqual(
		await importedDays([
			"14/01/24, 10:00 - Ana: hi",
			"15/01/24, 10:00 - Ben: hey",
		]),
		{ days: ["2024-01-14", "2024-01-15"], skips: [] },
	);
});

// ─── Dated lines that a person wrote into a message ─────────────────────────

/** The one record version 0.2.40 stored for a message of Ana's. */
function storedByOldVersion(chatId: string, content: string, sent_at: string) {
	const id = `${chatId}:${messageContentFingerprint({ author: "Ana", content, sent_at }, 0)}`;
	const row = { author: "Ana", chat_id: chatId, content, id, sent_at };
	return { id, row };
}

test("dated lines inside a message stay in it, and the stored message stays", async () => {
	const plan = [
		"Our plan:",
		"20/06/2024, 18:00 - Dentist", // written like a message, but later than the next
		"21/06/2024 10:00 - Bank",
		"14/06/2024 09:02 - no comma",
		"14/6/2024, 09:03 - no zero",
		"14/06/2024, 09:04:00 - with seconds",
		"14/06/2024, 09:04 – another dash",
		"[14/06/2024, 09:04] in brackets",
		"14/06/24, 09:04 - a short year",
		"13/06/2024, 09:00 - the day before",
		"see you there",
	];
	const content = plan.join("\n");
	const sent_at = "2024-06-14T09:00:00.000Z";
	const lines = [
		`14/06/2024, 09:00 - Ana: ${content}`,
		"14/06/2024, 09:05 - Ben: ok",
	];
	const fresh = await importFresh({ "chat.txt": text(lines) });
	assert.deepEqual(
		rowsOf(fresh.records, "messages").map((m) => [m.author, m.content]),
		[
			["Ana", content],
			["Ben", "ok"],
		],
	);
	const chatId = String(rowsOf(fresh.records, "chats")[0]?.id);
	const { id, row } = storedByOldVersion(chatId, content, sent_at);
	const { messages, records } = await importOnto(
		{ records: { messages: { [id]: row } }, state: {} },
		{ "chat.txt": text(lines) },
	);
	assert.ok(records.messages?.[id]);
	assert.equal(
		messages.some((m) => m.type === "RECORD" && m.op === "delete"),
		false,
	);
	assert.equal(rowsOf(records, "messages").length, 2);
});

test("a last line without an author waits for the message after it", async () => {
	const lines = ["14/06/2024, 09:00 - Ana: hi", "14/06/2024, 09:01 - Ben left"];
	const start = await importFresh({ "chat.txt": text(lines.slice(0, 1)) });
	// Nothing shows yet that this is not a line Ana wrote.
	const first = await importOnto(start, { "chat.txt": text(lines) });
	assert.deepEqual(
		rowsOf(first.records, "messages").map((m) => m.content),
		["hi\n14/06/2024, 09:01 - Ben left"],
	);
	const second = await importOnto(first, {
		"chat.txt": text([...lines, "14/06/2024, 09:05 - Ana: pity"]),
	});
	assert.deepEqual(transcript(second.records), [
		"2024-06-14T09:00 Ana: hi",
		"2024-06-14T09:01 (system): Ben left",
		"2024-06-14T09:05 Ana: pity",
	]);
});

test("a long sentence before a colon is text, not a name that no record can hold", async () => {
	const notice = `Ben changed the description to ${"many words ".repeat(20)}: see you`;
	const lines = [
		"14/06/2024, 09:00 - Ana: hi",
		`14/06/2024, 09:01 - ${notice}`,
		"14/06/2024, 09:05 - Ana: pity",
	];
	const start = await importFresh({ "chat.txt": text(lines.slice(0, 2)) });
	const { messages, records } = await importOnto(start, {
		"chat.txt": text(lines),
	});
	assert.deepEqual(skipsOf(messages), []);
	assert.deepEqual(transcript(records), [
		"2024-06-14T09:00 Ana: hi",
		`2024-06-14T09:01 (system): ${notice}`,
		"2024-06-14T09:05 Ana: pity",
	]);
});

for (const [stored, chosen, oldStays] of [
	["neither message", [], true],
	["only the first message", [0], true],
	["only the second message", [1], true],
	["both messages", [0, 1], false],
] as const) {
	test(`a record of two messages goes only when both are stored: ${stored}`, async () => {
		const notice = "14/06/2024, 09:01 - Bob added Carl";
		const lines = [
			"14/06/2024, 09:00 - Ana: hi",
			notice,
			"14/06/2024, 09:05 - Ana: pity",
		];
		const file = { "chat.txt": text(lines) };
		const fresh = await importFresh(file);
		const ids = rowsOf(fresh.records, "messages").map((m) => String(m.id));
		const { id, row } = storedByOldVersion(
			String(rowsOf(fresh.records, "chats")[0]?.id),
			`hi\n${notice}`,
			"2024-06-14T09:00:00.000Z",
		);
		const limited = await importOnto(
			{ records: { messages: { [id]: row } }, state: {} },
			file,
			{
				resources: [id, ...chosen.map((n) => ids[n] ?? "")],
				streams: ["messages"],
			},
		);
		assert.equal(id in (limited.records.messages ?? {}), oldStays);
		// The next whole sync stores both, and then the old record goes.
		const whole = await importOnto(limited, file);
		assert.deepEqual(transcript(whole.records), transcript(fresh.records));
	});
}

// ─── An old and a new export of one chat side by side ──────────────────────

const UNTIL_CARL = [
	"14/01/2024, 10:01 - Ann: one",
	"14/01/2024, 10:02 - Bob: two",
	"14/01/2024, 10:03 - Ann: three",
	"14/01/2024, 10:04 - Bob: four",
	"14/01/2024, 10:05 - Bob added Carl",
];
const WITH_CARL = [
	...UNTIL_CARL,
	"14/01/2024, 10:06 - Ann: six",
	"14/01/2024, 10:07 - Bob: seven",
];
const WHOLE_CHAT = [
	"2024-01-14T10:01 Ann: one",
	"2024-01-14T10:02 Bob: two",
	"2024-01-14T10:03 Ann: three",
	"2024-01-14T10:04 Bob: four",
	"2024-01-14T10:05 (system): Bob added Carl",
	"2024-01-14T10:06 Ann: six",
	"2024-01-14T10:07 Bob: seven",
];

for (const [order, newer] of [
	["before", "T (1).txt"],
	["after", "T2.txt"],
] as const) {
	test(`an old and a new export side by side lose no message, the new one read ${order} the old`, async () => {
		const old = { "T.txt": text(UNTIL_CARL) };
		const both = { ...old, [newer]: text(WITH_CARL) };
		const first = await importOnto(await importFresh(old), both);
		assert.deepEqual(transcript(first.records), WHOLE_CHAT);
		const second = await importOnto(first, both);
		assert.deepEqual(second.records, first.records);
		const { records } = await importOnto(second, {
			[newer]: text(WITH_CARL),
		});
		assert.deepEqual(transcript(records), WHOLE_CHAT);
		// One chat record, about the whole chat, not about one of its files.
		assert.deepEqual(
			rowsOf(first.records, "chats").map((c) => [
				c.message_count,
				String(c.last_message_date).slice(0, 16),
			]),
			[[7, "2024-01-14T10:07"]],
		);
		assert.equal(
			second.messages.some((m) => m.type === "RECORD" && m.stream === "chats"),
			false,
		);
	});
}

test("no words are lost while one of two exports cannot be read or is gone", async () => {
	const files = { "T.txt": text(UNTIL_CARL), "T2.txt": text(WITH_CARL) };
	const both = await importFresh(files);
	const partial = await importOnto(both, { ...files, "T2.txt": "" });
	const alone = await importOnto(both, { "T.txt": files["T.txt"] });
	for (const { records } of [partial, alone]) {
		const words = transcript(records).join("\n");
		for (const line of WHOLE_CHAT) {
			assert.ok(words.includes(line.split(": ")[1] ?? ""), line);
		}
	}
	const { records } = await importOnto(partial, files);
	assert.deepEqual(transcript(records), WHOLE_CHAT);
});

test("words sent twice stay two messages beside an export that ends below the first", async () => {
	const upToTheNote = [
		...UNTIL_CARL.slice(0, 4),
		"14/01/2024, 10:05 - Ann: ok",
		"12/01/2024, 10:00 - Bank", // earlier than the message: her own words
	];
	const { records } = await importFresh({
		"T (1).txt": text([
			...upToTheNote,
			"14/01/2024, 10:05 - Ann: ok",
			"14/01/2024, 10:06 - Bob: hi",
		]),
		"T.txt": text(upToTheNote),
	});
	assert.deepEqual(transcript(records).slice(4).sort(), [
		"2024-01-14T10:05 Ann: ok",
		"2024-01-14T10:05 Ann: ok\n12/01/2024, 10:00 - Bank",
		"2024-01-14T10:06 Bob: hi",
	]);
});

// ─── The same chat stays one chat ───────────────────────────────────────────

test("a group in which a new person speaks stays one chat", async () => {
	const { records } = await importOnto(IMPORTED_BY_0_2_40.group, {
		"group.txt": text([
			...CHATS.group,
			"1/15/24, 9:00 AM - Carl: count me in too",
		]),
	});
	assert.deepEqual(transcript(records), [
		...EXPECTED.group.transcript,
		"2024-01-15T09:00 Carl: count me in too",
	]);
	assert.deepEqual(
		rowsOf(records, "chats").map((c) => c.participants),
		[["Ann", "Bob", "Carl"]],
	);
});

test("a long chat imported twice stays one chat", async () => {
	const lines = Array.from({ length: 20_000 }, (_, i) => {
		const at = new Date(Date.UTC(2024, 0, 13, 0, i));
		const [day, time] = at.toISOString().split("T") as [string, string];
		return `${day}, ${time.slice(0, 5)} - ${i % 2 ? "Ann" : "Bob"}: message ${i}`;
	});
	const first = await importFresh({ "long.txt": text(lines) });
	const second = await importOnto(first, { "long.txt": text(lines) });
	assert.equal(rowsOf(second.records, "chats").length, 1);
	assert.equal(rowsOf(second.records, "messages").length, 20_000);
});

/** `count` messages from the 13th on, one a minute. */
const chatOf = (count: number, line: (i: number) => string) =>
	Array.from({ length: count }, (_, i) => {
		const at = new Date(Date.UTC(2024, 0, 13, 0, i)).toISOString();
		return `${at.slice(0, 10)}, ${at.slice(11, 16)} - ${line(i)}`;
	});

test("two chats of the same people stay two when a few messages went to both", async () => {
	const chat = (name: string) =>
		text(
			chatOf(100, (i) => {
				const words = i % 10 ? `${name} ${i}` : `to both ${i}`;
				return `${i % 2 ? "Ben" : "Ana"}: ${words}`;
			}),
		);
	const { records } = await importFresh({
		"one.txt": chat("one"),
		"two.txt": chat("two"),
	});
	assert.equal(rowsOf(records, "chats").length, 2);
	assert.equal(rowsOf(records, "messages").length, 200);
});

test("a chat whose contact was renamed stays one chat, also with only its last part", async () => {
	const chat = (contact: string) =>
		chatOf(100, (i) => `${i % 5 < 3 ? contact : "Ana"}: message ${i}`);
	const first = await importFresh({ "chat.txt": text(chat("Ben")) });
	const { records } = await importOnto(first, {
		"chat.txt": text(chat("Benjamin").slice(60)),
	});
	assert.equal(rowsOf(records, "chats").length, 1);
});

test("a later export that shares only two messages with the chat stays that chat", async () => {
	const later = [
		...FIRST_GROUP.slice(2),
		day(16, 5, "Ann: five"),
		day(16, 6, "Bob: six"),
	];
	const first = await importFresh({ "A.txt": text(FIRST_GROUP) });
	const { records } = await importOnto(first, { "A.txt": text(later) });
	assert.equal(rowsOf(records, "chats").length, 1);
	assert.equal(rowsOf(records, "messages").length, 6);
});

for (const [what, second] of Object.entries({
	"in one minute": [
		day(15, 3, "Ann: moving to a new group"),
		day(15, 3, "Ann: see you there"),
		day(16, 1, "Bob: hello new group"),
	],
	"between messages of its own": [
		day(15, 3, "Ann: moving to a new group"),
		day(15, 4, "Bob: only in the new group"),
		day(15, 5, "Ann: see you there"),
		day(16, 1, "Bob: hello new group"),
	],
})) {
	test(`two groups of the same people that got two equal messages ${what} stay two`, async () => {
		const own = second.filter((line) => /new group$/.test(line));
		const both = second.filter((line) => /Ann: /.test(line));
		assert.ok(own.length > 0);
		const { records } = await importFresh({
			"one.txt": text([...FIRST_GROUP.slice(0, 2), ...both]),
			"two.txt": text(second),
		});
		assert.equal(rowsOf(records, "chats").length, 2);
		assert.equal(rowsOf(records, "messages").length, 4 + second.length);
	});
}

test("two groups that got the same few announcements stay two chats", async () => {
	const announcements = [
		"1/14/24, 3:04 PM - Ann: the hall is booked",
		"1/14/24, 3:05 PM - Ann: doors at 7",
		"1/14/24, 3:06 PM - Ann: bring a chair",
	];
	const own = (who: string) =>
		Array.from(
			{ length: 6 },
			(_, i) => `1/15/24, 4:0${i} PM - ${who}: own message ${i} of ${who}`,
		);
	const { records } = await importFresh({
		"one.txt": text([...announcements, ...own("Bob")]),
		"two.txt": text([...announcements, ...own("Carl")]),
	});
	assert.equal(rowsOf(records, "chats").length, 2);
	assert.equal(rowsOf(records, "messages").length, 18);
});

// ─── Media ──────────────────────────────────────────────────────────────────

test("media files are linked to their message in any language", async () => {
	const { records } = await importFresh({
		"media.zip": makeStoredZip([
			{
				name: "WhatsApp Chat with Ana.txt",
				data: Buffer.from(
					text([
						"14/01/24, 15:03 - Ana: 11.jpg (file attached)",
						"14/01/24, 15:04 - Ana: 1.jpg (file attached)\nthe caption",
						"14/01/24, 15:05 - Ana: \u200eIMG-2.jpg (archivo adjunto)",
						"[14/01/24, 15:06:00] Ana: \u200e<adjunto: 3-PHOTO.jpg>",
						"14/01/24, 15:07 - Ana: see 1.jpg (the good one)",
						"14/01/24, 15:08 - Ana: plain words",
					]),
				),
			},
			...["1.jpg", "11.jpg", "IMG-2.jpg", "3-PHOTO.jpg"].map((name) => ({
				name,
				data: Buffer.from(`bytes of ${name}`),
			})),
		]),
	});
	const messages = records.messages ?? {};
	assert.deepEqual(
		Object.fromEntries(
			rowsOf(records, "attachments").map((a) => [
				a.filename,
				String(messages[String(a.message_id)]?.sent_at).slice(11, 16),
			]),
		),
		{
			"1.jpg": "15:04",
			"11.jpg": "15:03",
			"3-PHOTO.jpg": "15:06",
			"IMG-2.jpg": "15:05",
		},
	);
	assert.deepEqual(
		Object.values(messages)
			.filter((m) => m.has_attachment)
			.map((m) => String(m.sent_at).slice(11, 16))
			.sort(),
		["15:03", "15:04", "15:05", "15:06"],
	);
});

test("an iPhone chat with a dated text file has the ZIP's name, and the text file as an attachment", async () => {
	const { records } = await importFresh({
		"WhatsApp Chat - Mom.zip": makeStoredZip([
			{ name: "notes.txt", data: "Invoice 01/05/2024 - total: 30" },
			{
				name: "_chat.txt",
				data: text([
					"[14/01/2024, 10:00:00] Mom: hello",
					"[14/01/2024, 10:01:00] Ana: \u200e<attached: notes.txt>",
				]),
			},
		]),
	});
	assert.deepEqual(
		rowsOf(records, "chats").map((c) => [c.title, c.id, c.message_count]),
		// The id is made from the people alone, so the new title keeps it.
		[["Mom", mintChatId(deriveChatIdentityKey(["Mom", "Ana"]), ""), 2]],
	);
	const [notes, ...others] = rowsOf(records, "attachments");
	assert.deepEqual(others, []);
	assert.equal(notes?.filename, "notes.txt");
	assert.equal(notes?.content_type, "text/plain");
	assert.match(
		String(records.messages?.[String(notes?.message_id)]?.content),
		/notes\.txt/,
	);
});

const PICTURE_CHAT = {
	"T.zip": makeStoredZip([
		{
			name: "WhatsApp Chat with T.txt",
			data: Buffer.from("14/01/2024, 10:02 - Bob: IMG-1.jpg (file attached)\n"),
		},
		{ name: "IMG-1.jpg", data: Buffer.from("picture") },
	]),
};

test("a stored picture keeps its file when a later import cannot upload it", async (t) => {
	let accepts = true;
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const bytes = Buffer.concat(chunks);
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			response.writeHead(accepts ? 201 : 403, {
				"Content-Type": "application/json",
			});
			response.end(
				JSON.stringify(
					accepts
						? {
								blob_id: `blob_${sha256}`,
								mime_type: "image/jpeg",
								object: "blob",
								sha256,
								size_bytes: bytes.length,
							}
						: { error: "refused" },
				),
			);
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(() => server.close());
	const { port } = server.address() as AddressInfo;
	const upload = {
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "synthetic",
			PDPP_RS_URL: `http://127.0.0.1:${port}`,
		},
	};
	const stored = await importOnto(
		{ records: {}, state: {} },
		PICTURE_CHAT,
		upload,
	);
	const [picture] = rowsOf(stored.records, "attachments");
	assert.ok(picture?.blob_ref);

	accepts = false;
	// Only a full refresh uploads a stored file again.
	const again = { ...upload, mode: "full_refresh" } as const;
	const refused = await importOnto(stored, PICTURE_CHAT, again);
	assert.deepEqual(rowsOf(refused.records, "attachments"), [picture]);
	assert.deepEqual(coverageOf(refused.messages).attachments, [1, 0]);
	const refusedAgain = await importOnto(refused, PICTURE_CHAT, again);
	assert.deepEqual(rowsOf(refusedAgain.records, "attachments"), [picture]);
	const noUpload = await importOnto(refusedAgain, PICTURE_CHAT);
	assert.deepEqual(rowsOf(noUpload.records, "attachments"), [picture]);
});

test("a text-only export still says that a file was attached", async () => {
	const { records } = await importFresh({
		"plain.txt": "1/14/24, 3:04 PM - Bob: IMG-1.jpg (file attached)",
	});
	assert.deepEqual(
		rowsOf(records, "messages").map((m) => m.has_attachment),
		[true],
	);
});
