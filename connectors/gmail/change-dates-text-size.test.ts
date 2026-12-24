// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What an owner sees after a sync, for mail that used to break it or lose
// something: an unparseable Date header, text around a picture, a file close to
// the size limit, a conversation read elsewhere, a deleted label. Each test
// drives the production passes over an in-memory mailbox and asserts only what
// leaves the connector.

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	FetchMessageObject,
	ImapFlow,
	ListResponse,
	MessageStructureObject,
} from "imapflow";
import {
	emitLabelsStream,
	makeAttachmentHydrator,
	makeEmitDelete,
	makeEmitRecord,
	runAllMailPasses,
} from "./index.ts";
import type {
	AttachmentRecord,
	EmittedMessage,
	StreamRequest,
} from "./types.ts";

const NOW = "2026-10-21T00:00:00.000Z";
const ALL_MAIL = { path: "[Gmail]/All Mail" } as ListResponse;
// imapflow hands an unparseable ENVELOPE date over as the raw header text.
const BROKEN_DATE = "Fri, 12 Sep 2008 14:14:33 Romance Standard Time";

type Loose = Record<string, unknown>;
type Row = FetchMessageObject & { modseq: bigint; parts: Loose };

const plain = (part: string, over: Loose = {}) =>
	({
		type: "text/plain",
		part,
		encoding: "7bit",
		parameters: { charset: "utf-8" },
		size: 10,
		...over,
	}) as unknown as MessageStructureObject;
const html = (part: string) => plain(part, { type: "text/html" });
const file = (part: string, type: string, filename: string) =>
	plain(part, {
		type,
		disposition: "attachment",
		dispositionParameters: { filename },
	});
const multipart = (
	subtype: string,
	childNodes: MessageStructureObject[],
	over: Loose = {},
) =>
	({
		type: `multipart/${subtype}`,
		childNodes,
		...over,
	}) as unknown as MessageStructureObject;

function message(
	uid: number,
	over: Partial<Row> = {},
	parts: Loose = { "1": "hello" },
): Row {
	return {
		seq: uid,
		uid,
		emailId: `e${uid}`,
		threadId: `a${uid}`,
		flags: new Set<string>(),
		labels: new Set(["\\Inbox"]),
		internalDate: new Date(NOW),
		size: 100,
		headers: Buffer.from(""),
		envelope: {
			subject: `Message ${uid}`,
			from: [{ address: "a@example.com" }],
		},
		bodyStructure: plain("1"),
		modseq: 1n,
		parts,
		...over,
	} as Row;
}

/** An All Mail mailbox that answers UID ranges, CHANGEDSINCE and X-GM-THRID. */
function mailbox(rows: Row[]) {
	const box = {
		path: ALL_MAIL.path,
		delimiter: "/",
		exists: rows.length,
		flags: new Set<string>(),
		uidNext: 1,
		uidValidity: 123n,
		highestModseq: 1n,
	};
	const refresh = () => {
		box.uidNext = Math.max(...rows.map((r) => r.uid)) + 1;
		box.highestModseq = rows.reduce(
			(max, r) => (r.modseq > max ? r.modseq : max),
			1n,
		);
	};
	const inRange = (range: string, uid: number) =>
		range.split(",").some((part) => {
			const [a, b] = part.split(":");
			if (b === undefined) return Number(a) === uid;
			return uid >= Number(a) && (b === "*" || uid <= Number(b));
		});
	const control = { failThreadSearch: false };
	const client = {
		mailbox: box,
		usable: true,
		close() {},
		async search(query: { threadId?: string; or?: { threadId: string }[] }) {
			const wanted = query.or?.map((q) => q.threadId) ?? [query.threadId];
			if (control.failThreadSearch) throw new Error("search refused");
			return rows
				.filter((r) => wanted.includes(String(r.threadId)))
				.map((r) => r.uid);
		},
		async fetchOne(
			uid: string,
			query: { bodyParts: { key: string; maxLength?: number }[] },
		) {
			const row = rows.find((r) => r.uid === Number(uid));
			if (!row) return false;
			const bodyParts = new Map<string, Buffer | null>();
			for (const { key, maxLength } of query.bodyParts) {
				const text = row.parts[key];
				bodyParts.set(
					key,
					typeof text === "string"
						? Buffer.from(text).subarray(0, maxLength)
						: null,
				);
			}
			return { ...row, bodyParts };
		},
		async *fetch(
			range: string,
			_query: unknown,
			options?: { changedSince?: bigint },
		) {
			const since = options?.changedSince;
			for (const row of [...rows].sort((a, b) => a.uid - b.uid)) {
				if (!inRange(range, row.uid)) continue;
				if (since !== undefined && row.modseq <= since) continue;
				yield row;
			}
		},
	} as unknown as Parameters<typeof runAllMailPasses>[0];
	refresh();
	return { client, control, refresh };
}

interface RunResult {
	protocol: EmittedMessage[];
	state: Loose;
}

async function capture(work: () => Promise<void>): Promise<EmittedMessage[]> {
	const protocol: EmittedMessage[] = [];
	const originalWrite = process.stdout.write;
	process.stdout.write = ((data: string) => {
		try {
			protocol.push(JSON.parse(data) as EmittedMessage);
		} catch {
			/* not protocol */
		}
		return true;
	}) as typeof process.stdout.write;
	try {
		await work();
	} finally {
		process.stdout.write = originalWrite;
	}
	return protocol;
}

async function sync(
	m: ReturnType<typeof mailbox>,
	state: Loose,
	names: string[],
): Promise<RunResult> {
	m.refresh();
	const requested = new Map<string, StreamRequest>(
		names.map((name) => [name, { name }]),
	);
	const protocol = await capture(() =>
		runAllMailPasses(m.client, ALL_MAIL, state, {
			emittedAt: NOW,
			requested,
			emitRecord: makeEmitRecord(new Map(), NOW, () => {}),
		}),
	);
	const next = { ...state };
	for (const event of protocol) {
		if (event.type === "STATE") next[event.stream] = event.cursor;
	}
	return { protocol, state: next };
}

const records = (protocol: EmittedMessage[], stream: string) =>
	(protocol as unknown as Loose[])
		.filter((e) => e.type === "RECORD" && e.stream === stream)
		.map((e) => e as { key: string; op?: string; data: Loose });
const debtOf = (r: RunResult) =>
	(r.state.messages as { progress: { debt: Loose[] } }).progress.debt;

async function bodyOf(row: Row) {
	const r = await sync(mailbox([row]), {}, ["messages", "message_bodies"]);
	assert.deepEqual(debtOf(r), []);
	const [body] = records(r.protocol, "message_bodies");
	const [envelope] = records(r.protocol, "messages");
	return { ...body?.data, snippet: envelope?.data.snippet } as Loose;
}

// ─── A broken Date header ───────────────────────────────────────────────

test("a message with an unparseable Date header is stored without that date", async () => {
	const row = message(1, {
		envelope: {
			subject: "Old mail",
			date: BROKEN_DATE as unknown as Date,
		},
	});
	const r = await sync(mailbox([row]), {}, ["messages", "message_bodies"]);
	const [stored] = records(r.protocol, "messages");
	assert.equal(stored?.data.subject, "Old mail");
	assert.equal(stored?.data.date, null);
	assert.equal(stored?.data.received_at, NOW);
	assert.equal(records(r.protocol, "message_bodies").length, 1);
	assert.deepEqual(debtOf(r), []);
});

test("a changed message with an unparseable Date header does not end the sync", async () => {
	const row = message(1);
	const m = mailbox([row, message(2)]);
	const first = await sync(m, {}, ["messages"]);
	row.envelope = { subject: "Old mail", date: BROKEN_DATE as unknown as Date };
	row.modseq = 5n;
	const second = await sync(m, first.state, ["messages"]);
	assert.deepEqual(
		records(second.protocol, "messages").map((x) => [x.key, x.data.date]),
		[["e1", null]],
	);
	const third = await sync(m, second.state, ["messages"]);
	assert.deepEqual(records(third.protocol, "messages"), []);
});

test("a Date header outside years 0 to 9999 is stored as no date", async () => {
	const row = message(1, {
		envelope: { subject: "Far future", date: new Date("+020080-01-01") },
	});
	const r = await sync(mailbox([row]), {}, ["messages"]);
	assert.equal(records(r.protocol, "messages")[0]?.data.date, null);
});

// ─── Message text ───────────────────────────────────────────────────────

test("text after a picture is part of the message text", async () => {
	const body = await bodyOf(
		message(
			1,
			{
				bodyStructure: multipart("mixed", [
					plain("1"),
					plain("2", {
						type: "image/jpeg",
						disposition: "inline",
						dispositionParameters: { filename: "p.jpg" },
					}),
					plain("3"),
				]),
			},
			{ "1": "Before the picture.", "3": "After the picture." },
		),
	);
	assert.equal(body.body_text, "Before the picture.\nAfter the picture.");
	assert.equal(body.body_source, "text_plain");
	assert.equal(body.snippet, "Before the picture. After the picture.");
});

test("an attached log file does not become the message text or the snippet", async () => {
	const body = await bodyOf(
		message(
			1,
			{
				bodyStructure: multipart("mixed", [
					html("1"),
					file("2", "text/plain", "server.log"),
				]),
			},
			{ "1": "<p>See the log.</p>", "2": "ERROR 500" },
		),
	);
	assert.equal(body.body_text, "See the log.");
	assert.equal(body.body_html, "<p>See the log.</p>");
	assert.equal(body.body_source, "html_stripped");
	assert.equal(body.snippet, null);
});

test("HTML around an attachment is kept whole when the plain version is one part", async () => {
	const body = await bodyOf(
		message(
			1,
			{
				bodyStructure: multipart("alternative", [
					plain("1"),
					multipart("mixed", [
						html("2.1"),
						file("2.2", "application/pdf", "a.pdf"),
						html("2.3"),
					]),
				]),
			},
			{ "1": "Top and bottom", "2.1": "<p>Top</p>", "2.3": "<p>bottom</p>" },
		),
	);
	assert.equal(body.body_text, "Top and bottom");
	assert.equal(body.body_html, "<p>Top</p>\n<p>bottom</p>");
});

test("HTML that has no plain version is added to the message text", async () => {
	const body = await bodyOf(
		message(
			1,
			{ bodyStructure: multipart("mixed", [plain("1"), html("2")]) },
			{ "1": "Plain start", "2": "<p>HTML end</p>" },
		),
	);
	assert.equal(body.body_text, "Plain start\nHTML end");
	assert.equal(body.body_html, "<p>HTML end</p>");
	assert.equal(body.body_source, "text_plain");
});

test("a blank plain part does not hide the HTML text", async () => {
	const body = await bodyOf(
		message(
			1,
			{ bodyStructure: multipart("alternative", [plain("1"), html("2")]) },
			{ "1": " \r\n", "2": "<p>Real text</p>" },
		),
	);
	assert.equal(body.body_text, "Real text");
	assert.equal(body.body_source, "html_stripped");
});

test("each text part is decoded with its own encoding", async () => {
	const body = await bodyOf(
		message(
			1,
			{
				bodyStructure: multipart("mixed", [
					plain("1", { encoding: "base64" }),
					plain("2", { encoding: "quoted-printable" }),
				]),
			},
			{ "1": Buffer.from("één").toString("base64"), "2": "caf=C3=A9" },
		),
	);
	assert.equal(body.body_text, "één\ncafé");
});

test("a message that holds only a forwarded message keeps the forwarded text", async () => {
	const forwarded = (childNodes: MessageStructureObject[]) =>
		multipart("mixed", [
			{
				type: "message/rfc822",
				part: "1",
				childNodes,
			} as unknown as MessageStructureObject,
		]);
	// The parts of a forwarded multipart count on from the forwarded message.
	const nested = await bodyOf(
		message(
			1,
			{
				bodyStructure: forwarded([
					multipart("alternative", [plain("1.1"), html("1.2")], { part: "1" }),
				]),
			},
			{ "1.1": "Forwarded", "1.2": "<p>Forwarded</p>" },
		),
	);
	assert.equal(nested.body_text, "Forwarded");
	// A forwarded message with a single part has it at ".1".
	const single = await bodyOf(
		message(
			1,
			{ bodyStructure: forwarded([plain("1")]) },
			{ "1.1": "Forwarded" },
		),
	);
	assert.equal(single.body_text, "Forwarded");
});

test("a forwarded message does not add to the text of the message that carries it", async () => {
	const body = await bodyOf(
		message(
			1,
			{
				bodyStructure: multipart("mixed", [
					plain("1"),
					{
						type: "message/rfc822",
						part: "2",
						childNodes: [plain("2")],
					} as unknown as MessageStructureObject,
				]),
			},
			{ "1": "See below", "2.1": "Forwarded" },
		),
	);
	assert.equal(body.body_text, "See below");
});

test("a label change keeps the snippet that the first sync stored", async () => {
	const row = message(
		1,
		{
			bodyStructure: multipart("mixed", [
				plain("1"),
				file("2", "image/jpeg", "p.jpg"),
				plain("3"),
			]),
		},
		{ "1": "Before", "3": "After" },
	);
	const m = mailbox([row]);
	const first = await sync(m, {}, ["messages", "message_bodies"]);
	row.labels = new Set(["work"]);
	row.modseq = 5n;
	const second = await sync(m, first.state, ["messages", "message_bodies"]);
	assert.equal(
		records(first.protocol, "messages")[0]?.data.snippet,
		"Before After",
	);
	assert.equal(
		records(second.protocol, "messages")[0]?.data.snippet,
		"Before After",
	);
});

// ─── Attachment size ────────────────────────────────────────────────────

const MIB = 1024 * 1024;
/** Bytes on the wire for base64 with 76-character lines. */
const base64Size = (bytes: number) => {
	const chars = Math.ceil(bytes / 3) * 4;
	return chars + Math.ceil(chars / 76) * 2;
};

async function hydrate(over: Partial<AttachmentRecord>, bytes = 9) {
	let uploaded = 0;
	const hydrator = makeAttachmentHydrator({
		connectorId: "gmail",
		fetchAttachment: async () => ({
			content: (async function* () {
				yield Buffer.alloc(bytes);
			})(),
			expectedSize: over.size_bytes ?? null,
			mimeType: "video/mp4",
		}),
		maxBytes: 25 * MIB,
		uploadBlob: async ({ content }) => {
			for await (const chunk of content) uploaded += chunk.length;
			return {
				blob_id: "blob",
				mime_type: "video/mp4",
				sha256: "0".repeat(64),
				size_bytes: uploaded,
			} as never;
		},
	});
	const attachment = {
		id: "e1:2",
		message_id: "e1",
		filename: "clip.mp4",
		content_type: "video/mp4",
		encoding: "base64",
		...over,
	} as AttachmentRecord;
	const { failure, record } = await hydrator(message(1), attachment);
	return { failure, status: record.hydration_status, uploaded };
}

test("a 20 MB file whose base64 form is over the limit is saved", async () => {
	const size = 20 * 1_000_000;
	const r = await hydrate({ size_bytes: base64Size(size) }, size);
	assert.deepEqual(r, { failure: null, status: "hydrated", uploaded: size });
});

test("a file of exactly the limit is saved in every encoding", async () => {
	const size = 25 * MIB;
	for (const [encoding, wire] of [
		["base64", base64Size(size)],
		["BASE64", base64Size(size)],
		["quoted-printable", size * 3 + Math.ceil(size / 25) * 3],
		["binary", size],
	] as const) {
		const r = await hydrate({ encoding, size_bytes: wire });
		assert.equal(r.status, "hydrated", encoding);
	}
});

test("a file that cannot fit the limit is refused without a download", async () => {
	const r = await hydrate({ size_bytes: base64Size(30 * MIB) });
	assert.equal(r.status, "too_large");
	assert.equal(r.uploaded, 0);
});

test("a file that turns out larger than the limit is still refused", async () => {
	const r = await hydrate({ size_bytes: base64Size(25 * MIB) }, 25 * MIB + 1);
	assert.equal(r.status, "too_large");
});

// ─── Conversations ──────────────────────────────────────────────────────

test("a conversation read and archived in Gmail is updated at the next sync", async () => {
	const row = message(1, { threadId: "a1" });
	const other = message(2, { threadId: "a1", flags: new Set(["\\Seen"]) });
	const m = mailbox([row, other, message(3)]);
	const first = await sync(m, {}, ["messages", "threads"]);
	assert.equal(
		records(first.protocol, "threads").find((t) => t.key === "a1")?.data
			.unread_count,
		1,
	);
	row.flags = new Set(["\\Seen"]);
	row.labels = new Set<string>();
	other.labels = new Set<string>();
	row.modseq = 5n;
	other.modseq = 5n;
	const second = await sync(m, first.state, ["messages", "threads"]);
	assert.deepEqual(
		records(second.protocol, "threads").map((t) => [
			t.key,
			t.data.unread_count,
			t.data.labels,
			t.data.message_count,
		]),
		[["a1", 0, [], 2]],
	);
	const third = await sync(m, second.state, ["messages", "threads"]);
	assert.deepEqual(records(third.protocol, "threads"), []);
});

test("a conversation is updated when only conversations are collected", async () => {
	const row = message(1);
	const m = mailbox([row]);
	const first = await sync(m, {}, ["threads"]);
	row.flags = new Set(["\\Seen"]);
	row.modseq = 5n;
	const second = await sync(m, first.state, ["threads"]);
	assert.deepEqual(
		records(second.protocol, "threads").map((t) => t.data.unread_count),
		[0],
	);
	assert.deepEqual(records(second.protocol, "messages"), []);
});

test("a changed conversation that could not be read is updated by a later sync", async () => {
	const row = message(1);
	const m = mailbox([row]);
	const first = await sync(m, {}, ["messages", "threads"]);
	row.flags = new Set(["\\Seen"]);
	row.modseq = 5n;
	m.control.failThreadSearch = true;
	const failed = await sync(m, first.state, ["messages", "threads"]);
	assert.deepEqual(records(failed.protocol, "threads"), []);
	assert.deepEqual(
		debtOf(failed).map((d) => [d.uid, d.streams]),
		[[1, ["threads"]]],
	);
	m.control.failThreadSearch = false;
	const repaired = await sync(m, failed.state, ["messages", "threads"]);
	assert.deepEqual(
		records(repaired.protocol, "threads").map((t) => t.data.unread_count),
		[0],
	);
});

// ─── Labels ─────────────────────────────────────────────────────────────

async function syncLabels(
	names: string[],
	state: Loose,
	resources: Set<string> | null = null,
) {
	const client = {
		async list() {
			return names.map((path) => ({ path }));
		},
	} as unknown as ImapFlow;
	const filters = new Map([["labels", resources]]);
	const protocol = await capture(() =>
		emitLabelsStream(
			client,
			makeEmitRecord(filters, NOW, () => {}),
			makeEmitDelete(filters, NOW, () => {}),
			state,
		),
	);
	const cursor = (protocol as unknown as Loose[]).find(
		(e) => e.type === "STATE",
	)?.cursor;
	return { protocol, state: { labels: cursor } as Loose };
}

test("a label deleted in Gmail is deleted from the copy, once", async () => {
	const first = await syncLabels(["INBOX", "Old", "Work"], {});
	const second = await syncLabels(["INBOX", "Work"], first.state);
	assert.deepEqual(
		records(second.protocol, "labels").map((x) => [x.key, x.op, x.data]),
		[["Old", "delete", { name: "Old" }]],
	);
	const third = await syncLabels(["INBOX", "Work"], second.state);
	assert.deepEqual(records(third.protocol, "labels"), []);
	const again = await syncLabels(["INBOX", "Old", "Work"], third.state);
	assert.deepEqual(
		records(again.protocol, "labels").map((x) => [x.key, x.op]),
		[["Old", undefined]],
	);
});

test("an empty label list deletes nothing", async () => {
	const first = await syncLabels(["INBOX", "Work"], {});
	const empty = await syncLabels([], first.state);
	assert.deepEqual(records(empty.protocol, "labels"), []);
	const back = await syncLabels(["INBOX", "Work"], empty.state);
	assert.deepEqual(records(back.protocol, "labels"), []);
});

test("a label outside the requested ones is not deleted", async () => {
	const first = await syncLabels(["INBOX", "Old"], {}, new Set(["INBOX"]));
	const second = await syncLabels(["INBOX"], first.state, new Set(["INBOX"]));
	assert.deepEqual(records(second.protocol, "labels"), []);
});
