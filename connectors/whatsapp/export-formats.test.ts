// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a chat export says, whatever phone and language wrote it, and what
 * happens to a chat that version 0.2.40 already stored when it is imported
 * again. The stored side is real: `imported-by-0.2.40.json` was written by that
 * version from the same chats.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { messageContentFingerprint } from "./parsers.ts";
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
			env: { TZ: "UTC", WHATSAPP_EXPORT_DIR: dir },
			start: {
				type: "START",
				scope: {
					streams: [
						{ name: "chats" },
						{ name: "messages" },
						{ name: "attachments" },
					],
				},
				state: stored.state,
			},
		});
		const records = structuredClone(stored.records);
		const state = structuredClone(stored.state);
		for (const message of messages) {
			if (message.type === "STATE") state[message.stream] = message.cursor;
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

const skipsOf = (messages: readonly EmittedMessage[]) =>
	messages.filter((m) => m.type === "SKIP_RESULT");

test("a chat whose dates can be read two ways is refused in plain words, not guessed", async () => {
	const stored = IMPORTED_BY_0_2_40.dateOrderUnknown;
	const { messages, records } = await importOnto(stored, {
		"unknown.txt": text(CHATS.dateOrderUnknown),
	});
	const skips = skipsOf(messages);
	assert.deepEqual(skips.map((s) => s.stream).sort(), [
		"attachments",
		"chats",
		"messages",
	]);
	for (const skip of skips) {
		assert.equal(skip.reason, "date_order_unknown");
		assert.match(skip.message, /13th/);
		assert.deepEqual(skip.recovery_hint, {
			action: "manual_action_required",
			retryable: false,
		});
	}
	// Stored records of that chat stay as they are.
	assert.deepEqual(records, stored.records);
	const coverage = messages.filter((m) => m.type === "DETAIL_COVERAGE");
	assert.deepEqual(
		Object.fromEntries(
			coverage.map((c) => [c.stream, [c.considered, c.covered]]),
		),
		{ attachments: [0, 0], chats: [1, 0], messages: [2, 0] },
	);
});

test("a refused chat does not cost the other chats of the run their saved state", async () => {
	const files = {
		"day-first.txt": text(CHATS.dayFirst),
		"unknown.txt": text(CHATS.dateOrderUnknown),
	};
	const first = await importFresh(files);
	assert.deepEqual(transcript(first.records), EXPECTED.dayFirst.transcript);
	const second = await importOnto(first, files);
	assert.equal(
		second.messages.some((m) => m.type === "RECORD"),
		false,
	);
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
		Array(3).fill("Skipped WhatsApp export 2 of 2: its date"),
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

test("a text-only export still says that a file was attached", async () => {
	const { records } = await importFresh({
		"plain.txt": "1/14/24, 3:04 PM - Bob: IMG-1.jpg (file attached)",
	});
	assert.deepEqual(
		rowsOf(records, "messages").map((m) => m.has_attachment),
		[true],
	);
});
