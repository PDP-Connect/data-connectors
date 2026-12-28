// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What an owner sees after a sync, for mail that used to break it or lose
// something: an unparseable Date header, text around a picture, a file close to
// the size limit, a conversation read elsewhere, a deleted label, a start date,
// a control character, a forwarded file. Each test drives the production passes
// over an in-memory mailbox and asserts only what leaves the connector, as a
// server that applies its admission rules would take it (see `sync`).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type {
	FetchMessageObject,
	ImapFlow,
	ListResponse,
	MessageStructureObject,
} from "imapflow";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	emitLabelsStream,
	makeAttachmentHydrator,
	makeEmitDelete,
	makeEmitRecord,
	runAllMailPasses,
} from "./index.ts";
import { decodeBodystructureForAttachments } from "./parsers.ts";
import { MAX_RETRY_DEBT } from "./progress-ledger.ts";
import type {
	AttachmentRecord,
	EmittedMessage,
	StartMessage,
	StreamRequest,
} from "./types.ts";

const NOW = "2026-10-21T00:00:00.000Z";
const ALL_MAIL = { path: "[Gmail]/All Mail" } as ListResponse;
// imapflow hands an unparseable ENVELOPE date over as the raw header text.
const BROKEN_DATE = "Fri, 12 Sep 2008 14:14:33 Romance Standard Time";

type DetailGapStartEntry = NonNullable<StartMessage["detail_gaps"]>[number];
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

/** The hour at which the mail server's day starts, in UTC. */
const SERVER_DAY_STARTS_UTC = 8;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** The day an IMAP "DD-Mon-YYYY" search term names, as days since 1970. */
const searchDay = (term: string) => {
	const [d, mon, y] = term.split("-");
	return Date.UTC(Number(y), MONTHS.indexOf(String(mon)), Number(d)) / 864e5;
};
const serverDay = (row: Row) =>
	Math.floor(
		(new Date(row.internalDate as Date).getTime() -
			SERVER_DAY_STARTS_UTC * 36e5) /
			864e5,
	);

/**
 * An All Mail mailbox that answers UID ranges, CHANGEDSINCE, X-GM-THRID, UID
 * and SINCE/BEFORE by the server's own day.
 */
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
	const control = {
		/** Throw on a conversation search that names this thread, or on any. */
		failThreadSearch: false as boolean | string,
		downloads: [] as string[],
		threadSearches: [] as number[],
	};
	const client = {
		mailbox: box,
		usable: true,
		close() {},
		async search(query: {
			threadId?: string;
			or?: { threadId: string }[];
			emailId?: string;
			uid?: string;
			since?: string;
			before?: string;
		}) {
			const { emailId, uid, since, before } = query;
			const wanted =
				query.or?.map((q) => q.threadId) ??
				(query.threadId === undefined ? null : [query.threadId]);
			if (wanted) {
				control.threadSearches.push(wanted.length);
				const fails = control.failThreadSearch;
				if (fails === true || wanted.includes(String(fails))) {
					throw new Error("search refused");
				}
			}
			return rows
				.filter(
					(r) =>
						(!wanted || wanted.includes(String(r.threadId))) &&
						(!emailId || r.emailId === emailId) &&
						(!uid || inRange(uid, r.uid)) &&
						(!since || serverDay(r) >= searchDay(since)) &&
						(!before || serverDay(r) < searchDay(before)),
				)
				.map((r) => r.uid);
		},
		async download(_uid: string, part: string) {
			control.downloads.push(part);
			return {
				meta: {},
				content: (async function* () {
					yield Buffer.from("bytes");
				})(),
			};
		},
		async fetchOne(
			uid: string,
			query: { bodyParts?: { key: string; maxLength?: number }[] },
		) {
			const row = rows.find((r) => r.uid === Number(uid));
			if (!row) return false;
			const bodyParts = new Map<string, Buffer | null>();
			for (const { key, maxLength } of query.bodyParts ?? []) {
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

const TIME_FIELD = new Map<string, string | undefined>(
	(
		JSON.parse(
			readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
		) as { streams: { name: string; consent_time_field?: string }[] }
	).streams.map((s) => [s.name, s.consent_time_field]),
);

/**
 * One sync as the server takes it. A start date goes to every stream with a
 * date field, and a record outside it ends the run: nothing is saved. A skip
 * without a continuation keeps that stream's saved position where it was.
 */
async function sync(
	m: ReturnType<typeof mailbox>,
	state: Loose,
	names: string[],
	since?: string,
	detailGaps?: DetailGapStartEntry[],
): Promise<RunResult> {
	m.refresh();
	const requested = new Map<string, StreamRequest>(
		names.map((name) => [
			name,
			{ name, ...(since ? { time_range: { since } } : {}) },
		]),
	);
	const protocol = await capture(() =>
		runAllMailPasses(m.client, ALL_MAIL, state, {
			emittedAt: NOW,
			requested,
			detailGaps,
			emitRecord: makeEmitRecord(new Map(), NOW, () => {}),
			emitDelete: makeEmitDelete(new Map(), NOW, () => {}),
			conditionalRecords: true,
		}),
	);
	const held = new Set<string>();
	for (const event of protocol as unknown as Loose[]) {
		const stream = String(event.stream);
		if (event.type === "SKIP_RESULT" && !event.continuation) held.add(stream);
		const field = TIME_FIELD.get(stream);
		if (event.type !== "RECORD" || !since || !field) continue;
		const value = (event.data as Loose)[field];
		assert.equal(
			isOutsideTimeRange({ since }, value as string),
			false,
			`the server refuses ${stream} ${event.key}: ${field} ${value}`,
		);
	}
	const next = { ...state };
	for (const event of protocol) {
		if (event.type === "STATE" && !held.has(event.stream)) {
			next[event.stream] = event.cursor;
		}
	}
	return { protocol, state: next };
}

const records = (protocol: EmittedMessage[], stream: string) =>
	(protocol as unknown as Loose[])
		.filter((e) => e.type === "RECORD" && e.stream === stream)
		.map((e) => e as { key: string; op?: string; data: Loose });
const progressOf = (r: RunResult) =>
	(
		r.state.messages as {
			progress: { debt: Loose[]; tooLarge?: Loose[] };
		}
	).progress;
const debtOf = (r: RunResult) => progressOf(r).debt;
const tooLargeOf = (r: RunResult) => progressOf(r).tooLarge ?? [];

const BLOB_FETCH = (async (_url: unknown, init?: RequestInit) => {
	const bytes = Buffer.from(
		await new Response(init?.body as BodyInit).arrayBuffer(),
	);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	return new Response(
		JSON.stringify({
			object: "blob",
			blob_id: `blob-${sha256.slice(0, 12)}`,
			mime_type: "application/pdf",
			sha256,
			size_bytes: bytes.byteLength,
		}),
		{ status: 201, headers: { "content-type": "application/json" } },
	);
}) as typeof fetch;

/** Run `work` with a file store that accepts every upload. */
async function withBlobStore<T>(work: () => Promise<T>): Promise<T> {
	const originalFetch = globalThis.fetch;
	const prior = {
		PDPP_RS_URL: process.env.PDPP_RS_URL,
		PDPP_BLOB_UPLOAD_TOKEN: process.env.PDPP_BLOB_UPLOAD_TOKEN,
	};
	process.env.PDPP_RS_URL = "http://rs.test";
	process.env.PDPP_BLOB_UPLOAD_TOKEN = "test-token";
	globalThis.fetch = BLOB_FETCH;
	try {
		return await work();
	} finally {
		globalThis.fetch = originalFetch;
		for (const [name, value] of Object.entries(prior)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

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

test("one unreadable conversation does not fail the others that changed", async () => {
	const rows = Array.from({ length: 120 }, (_, i) => message(i + 1));
	// Two changed messages of one conversation owe one retry, not two.
	const twin = message(121, { threadId: "a7" });
	const m = mailbox([...rows, twin]);
	const first = await sync(m, {}, ["messages", "threads"]);
	for (const row of [...rows, twin]) {
		row.flags = new Set(["\\Seen"]);
		row.modseq = 5n;
	}
	m.control.failThreadSearch = "a7";
	m.control.threadSearches = [];
	const second = await sync(m, first.state, ["messages", "threads"]);
	assert.deepEqual(m.control.threadSearches, [50, 50, 20]);
	assert.equal(records(second.protocol, "threads").length, 70);
	assert.equal(debtOf(second).length, 50);
	m.control.failThreadSearch = false;
	let r = second;
	const repaired = new Set<string>();
	for (let i = 0; i < 2; i += 1) {
		r = await sync(m, r.state, ["messages", "threads"]);
		for (const t of records(r.protocol, "threads")) repaired.add(t.key);
	}
	assert.equal(repaired.size, 50);
	assert.deepEqual(debtOf(r), []);
});

// ─── Start date ─────────────────────────────────────────────────────────

const START = "2026-10-01T00:00:00.000Z";
const at = (iso: string) => new Date(iso);
const from = (address: string, subject = "Trip") => ({
	subject,
	from: [{ address }],
});

test("with a start date, an old conversation with a new e-mail is stored without its old e-mails", async () => {
	const m = mailbox([
		message(1, {
			threadId: "a1",
			internalDate: at("2026-01-05T10:00:00Z"),
			envelope: from("old@example.com", "Old subject"),
		}),
		message(2, {
			threadId: "a2",
			internalDate: at("2026-02-05T10:00:00Z"),
		}),
		message(3, {
			threadId: "a1",
			internalDate: at("2026-10-05T10:00:00Z"),
			envelope: from("new@example.com"),
		}),
	]);
	const names = ["messages", "threads"];
	const first = await sync(m, {}, names, START);
	assert.deepEqual(
		records(first.protocol, "threads").map((t) => t.data),
		[
			{
				id: "a1",
				subject: "Trip",
				participant_emails: ["new@example.com"],
				message_count: 1,
				first_message_date: "2026-10-05T10:00:00.000Z",
				last_message_date: "2026-10-05T10:00:00.000Z",
				labels: ["\\Inbox"],
				unread_count: 1,
				flagged_count: 0,
				has_attachments: false,
			},
		],
	);
	assert.deepEqual(
		records(first.protocol, "messages").map((x) => x.key),
		["e3"],
	);
	const second = await sync(m, first.state, names, START);
	assert.deepEqual(records(second.protocol, "threads"), []);
	assert.deepEqual(debtOf(second), []);
});

test("with a start date, a changed old e-mail sends nothing and a reply brings its conversation in", async () => {
	const old = message(1, { internalDate: at("2026-01-05T10:00:00Z") });
	const rows = [old, message(2)];
	const m = mailbox(rows);
	const names = ["messages", "threads"];
	const first = await sync(m, {}, names, START);
	old.flags = new Set(["\\Seen"]);
	old.modseq = 5n;
	const changed = await sync(m, first.state, names, START);
	assert.deepEqual(records(changed.protocol, "threads"), []);
	assert.deepEqual(debtOf(changed), []);
	rows.push(message(3, { threadId: "a1" }));
	const reply = await sync(m, changed.state, names, START);
	assert.deepEqual(
		records(reply.protocol, "threads").map((t) => [
			t.key,
			t.data.message_count,
		]),
		[["a1", 1]],
	);
});

test("an earlier start date adds the older e-mails to the conversation", async () => {
	const m = mailbox([
		message(1, { threadId: "a1", internalDate: at("2026-01-05T10:00:00Z") }),
		message(2, { threadId: "a1" }),
	]);
	const names = ["messages", "threads"];
	const first = await sync(m, {}, names, START);
	const wider = await sync(m, first.state, names, "2026-01-01T00:00:00.000Z");
	assert.deepEqual(
		records(wider.protocol, "threads").map((t) => t.data.message_count),
		[2],
	);
	const settled = await sync(m, wider.state, names, "2026-01-01T00:00:00.000Z");
	assert.deepEqual(records(settled.protocol, "threads"), []);
});

test("an e-mail from the first hours after the start date is stored", async () => {
	// 03:00 UTC on 1 October is still 30 September on the mail server.
	const m = mailbox([
		message(1, { internalDate: at("2026-09-30T23:59:59Z") }),
		message(2, { internalDate: at("2026-10-01T03:00:00Z") }),
	]);
	const r = await sync(m, {}, ["messages", "threads"], START);
	assert.deepEqual(
		records(r.protocol, "messages").map((x) => x.key),
		["e2"],
	);
});

// ─── Characters the record format refuses ───────────────────────────────

test("control characters in a message's fields do not stop the sync", async () => {
	const address = { name: "An\u0092n", address: "a\u0007@example.com" };
	const m = mailbox([
		message(1, {
			envelope: {
				subject: "a\u0092b\u0007",
				from: [address],
				to: [address],
				messageId: "<m\u0085@example.com>",
				inReplyTo: "<r\u0085@example.com>",
			},
			headers: Buffer.from("References: <x\u0081@example.com>\r\n"),
			labels: new Set(["La\u0090bel"]),
		}),
	]);
	const names = ["messages", "message_bodies", "threads"];
	const r = await sync(m, {}, names);
	assert.deepEqual(
		r.protocol.filter((e) => e.type === "SKIP_RESULT"),
		[],
	);
	const [stored] = records(r.protocol, "messages");
	const clean = { name: "Ann", email: "a@example.com" };
	assert.deepEqual(
		{
			subject: stored?.data.subject,
			from: [stored?.data.from_name, stored?.data.from_email],
			to: stored?.data.to,
			ids: [stored?.data.message_id, stored?.data.in_reply_to],
			references: stored?.data.references,
			labels: stored?.data.labels,
		},
		{
			subject: "ab",
			from: [clean.name, clean.email],
			to: [clean],
			ids: ["<m@example.com>", "<r@example.com>"],
			references: ["<x@example.com>"],
			labels: ["Label"],
		},
	);
	const [thread] = records(r.protocol, "threads");
	assert.equal(thread?.data.subject, "ab");
	assert.deepEqual(thread?.data.participant_emails, ["a@example.com"]);
	const again = await sync(m, r.state, names);
	assert.deepEqual(records(again.protocol, "messages"), []);
	assert.deepEqual(records(again.protocol, "threads"), []);
});

test("a control character in a file name does not stop the sync", async () => {
	const [part] = decodeBodystructureForAttachments(
		multipart("mixed", [
			plain("1"),
			{
				...file("2", "application/pdf", "in\u0092voice.pdf"),
				id: "<c\u0007@example.com>",
			},
		]),
		"e1",
		NOW,
	);
	assert.ok(part);
	const protocol = await capture(async () => {
		await makeEmitRecord(new Map(), NOW, () => {})("attachments", {
			...part,
			hydration_status: "hydrated",
		});
	});
	assert.deepEqual(
		records(protocol, "attachments").map((x) => [
			x.key,
			x.data.filename,
			x.data.content_id,
		]),
		[["e1:2", "invoice.pdf", "<c@example.com>"]],
	);
});

test("half an emoji leaves the connector as a replacement character", async () => {
	const m = mailbox([
		message(1, { envelope: { subject: "Hi \ud83d", from: [] } }),
	]);
	const r = await sync(m, {}, ["messages", "threads"]);
	assert.equal(records(r.protocol, "messages")[0]?.data.subject, "Hi \ufffd");
	assert.equal(records(r.protocol, "threads")[0]?.data.subject, "Hi \ufffd");
	assert.equal(debtOf(r).length, 0);
});

// ─── Files inside a forwarded e-mail ────────────────────────────────────

/** Text, then a forwarded e-mail that holds its own text and a PDF. */
const withForwardedFile = (uid: number) =>
	message(uid, {
		bodyStructure: multipart("mixed", [
			plain("1"),
			{
				type: "message/rfc822",
				part: "2",
				childNodes: [
					multipart(
						"mixed",
						[
							multipart("alternative", [plain("2.1.1"), html("2.1.2")]),
							file("2.2", "application/pdf", "ticket.pdf"),
							file("2.3", "application/pdf", "map.pdf"),
						],
						{ part: "2" },
					),
				],
			} as unknown as MessageStructureObject,
		]),
	});

test("files inside a forwarded e-mail are read from their own parts", async () => {
	const m = mailbox([withForwardedFile(1)]);
	const r = await withBlobStore(() => sync(m, {}, ["attachments"]));
	assert.deepEqual(m.control.downloads, ["2.2", "2.3"]);
	const rows = records(r.protocol, "attachments");
	assert.deepEqual(
		rows.filter((x) => !x.op).map((x) => [x.key, x.data.filename]),
		[
			["e1:2.2", "ticket.pdf"],
			["e1:2.3", "map.pdf"],
		],
	);
	// Rows stored under the wrong part number go when the e-mail is read again.
	assert.deepEqual(
		rows.filter((x) => x.op === "delete").map((x) => x.key),
		["e1:2.1.2", "e1:2.1.3"],
	);
});

test("a sync that stops anywhere while it renumbers files loses none, and the next one finishes", async () => {
	const { protocol } = await withBlobStore(() =>
		sync(mailbox([withForwardedFile(1)]), {}, ["attachments"]),
	);
	const sent = records(protocol, "attachments");
	const apply = (stored: Map<string, unknown>, upTo: number) => {
		for (const row of sent.slice(0, upTo)) {
			if (row.op === "delete") stored.delete(row.key);
			else stored.set(row.key, row.data.filename);
		}
	};
	for (let stop = 0; stop <= sent.length; stop += 1) {
		const stored = new Map<string, unknown>([
			["e1:2.1.2", "ticket.pdf"],
			["e1:2.1.3", "map.pdf"],
		]);
		apply(stored, stop);
		assert.deepEqual(
			[...new Set(stored.values())].sort(),
			["map.pdf", "ticket.pdf"],
			`stopped after ${stop}`,
		);
		// A stopped sync saves no position, so the next one sends all again.
		apply(stored, sent.length);
		assert.deepEqual([...stored.keys()].sort(), ["e1:2.2", "e1:2.3"]);
	}
});

test("a file that cannot be read now keeps its row under the wrong part number", async () => {
	const m = mailbox([withForwardedFile(1)]);
	// Without a file store no file is read.
	const r = await sync(m, {}, ["attachments"]);
	assert.deepEqual(records(r.protocol, "attachments"), []);
});

test("a forwarded e-mail that is a file only has its file at part 1", () => {
	const forwarded = (part: string, inner: MessageStructureObject) =>
		({
			type: "message/rfc822",
			part,
			childNodes: [inner],
		}) as unknown as MessageStructureObject;
	const parts = (structure: MessageStructureObject) =>
		decodeBodystructureForAttachments(structure, "e1", NOW).map(
			(a) => a.part_index,
		);
	const pdf = file("2", "application/pdf", "a.pdf");
	assert.deepEqual(
		parts(multipart("mixed", [plain("1"), forwarded("2", pdf)])),
		["2.1"],
	);
	assert.deepEqual(parts(forwarded("1", pdf)), ["1.1"]);
	assert.deepEqual(
		parts(
			multipart("mixed", [
				plain("1"),
				forwarded("2", forwarded("2", multipart("mixed", [plain("1"), pdf]))),
			]),
		),
		["2.1.2"],
	);
});

test("a waiting retry under a wrong part number gets the right file", async () => {
	const gap = {
		gap_id: "g1",
		lease_id: "l1",
		stream: "attachments",
		status: "pending",
		record_key: "e1:2.1.3",
		detail_locator: {
			kind: "gmail.attachment_detail",
			attachment_id: "e1:2.1.3",
			message_id: "e1",
			part_index: "2.1.3",
		},
	} as unknown as DetailGapStartEntry;
	const m = mailbox([withForwardedFile(1)]);
	const read = await withBlobStore(() => sync(m, {}, ["attachments"]));
	m.control.downloads = [];
	const r = await withBlobStore(() =>
		sync(m, read.state, ["attachments"], undefined, [gap]),
	);
	assert.deepEqual(m.control.downloads, ["2.3"]);
	// The right row first, then the one under the wrong part number goes.
	assert.deepEqual(
		records(r.protocol, "attachments").map((x) => [x.key, x.op]),
		[
			["e1:2.3", undefined],
			["e1:2.1.3", "delete"],
		],
	);
	assert.deepEqual(
		(r.protocol as unknown as Loose[])
			.filter((e) => e.type === "DETAIL_GAP_RECOVERED")
			.map((e) => [e.gap_id, e.record_key]),
		[["g1", "e1:2.1.3"]],
	);
});

// ─── Many large files ───────────────────────────────────────────────────

test("a page of very large files is read over several syncs", async () => {
	const rows = Array.from({ length: 120 }, (_, i) => {
		const pdf = file("2", "application/pdf", `f${i}.pdf`);
		pdf.size = 24_000_000;
		return message(i + 1, {
			bodyStructure: multipart("mixed", [plain("1"), pdf]),
		});
	});
	const m = mailbox(rows);
	const names = ["messages", "attachments"];
	const first = await withBlobStore(() => sync(m, {}, names));
	assert.equal(records(first.protocol, "messages").length, 120);
	const read = m.control.downloads.length;
	assert.ok(read > 0 && read * 24_000_000 <= 1_250_000_000, `${read} files`);
	const second = await withBlobStore(() => sync(m, first.state, names));
	assert.equal(records(second.protocol, "messages").length, 0);
	assert.ok(m.control.downloads.length > read, "the next sync goes on");
});

test("files over the size limit wait in their own list until the limit is raised", async () => {
	const prior = process.env.PDPP_GMAIL_MAX_ATTACHMENT_BYTES;
	process.env.PDPP_GMAIL_MAX_ATTACHMENT_BYTES = "10";
	try {
		const rows = Array.from({ length: 230 }, (_, i) =>
			message(i + 1, {
				bodyStructure: multipart("mixed", [
					plain("1"),
					{ ...file("2", "application/pdf", `f${i}.pdf`), size: 40 },
				]),
			}),
		);
		const m = mailbox(rows);
		const go = (state: Loose) =>
			withBlobStore(() => sync(m, state, ["attachments"]));
		let r = await go({});
		assert.deepEqual(debtOf(r), []);
		assert.equal(tooLargeOf(r).length, 230);
		r = await go(r.state);
		assert.deepEqual(m.control.downloads, [], "nothing is tried again");
		assert.equal(tooLargeOf(r).length, 230);
		// A file whose e-mail is deleted no longer counts as missing.
		rows.shift();
		r = await go(r.state);
		assert.equal(tooLargeOf(r).length, 229);
		process.env.PDPP_GMAIL_MAX_ATTACHMENT_BYTES = "100";
		const saved: string[] = [];
		for (let i = 0; i < 10; i += 1) {
			r = await go(r.state);
			for (const x of records(r.protocol, "attachments")) saved.push(x.key);
		}
		assert.equal(new Set(saved).size, 229);
		assert.equal(saved.length, 229);
		assert.deepEqual([debtOf(r), tooLargeOf(r)], [[], []]);
	} finally {
		if (prior === undefined) delete process.env.PDPP_GMAIL_MAX_ATTACHMENT_BYTES;
		else process.env.PDPP_GMAIL_MAX_ATTACHMENT_BYTES = prior;
	}
});

// ─── Labels ─────────────────────────────────────────────────────────────

async function syncLabels(
	names: string[],
	state: Loose,
	resources: Set<string> | null = null,
	address = "first@example.com",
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
			address,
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

const labelsOf = (sync: Awaited<ReturnType<typeof syncLabels>>) =>
	records(sync.protocol, "labels").map((x) => [x.key, x.op]);
const linesOf = (sync: Awaited<ReturnType<typeof syncLabels>>) =>
	(sync.protocol as unknown as Loose[])
		.filter((e) => e.type === "PROGRESS")
		.map((e) => String(e.message));

test("signing in to another Gmail account deletes no label of the first one", async () => {
	const other = "second@example.com";
	const first = await syncLabels(["INBOX", "Old", "Work"], {});
	const second = await syncLabels(["INBOX", "Work"], first.state, null, other);
	assert.deepEqual(labelsOf(second), []);
	assert.match(linesOf(second).join(), /another Gmail account/);
	assert.doesNotMatch(JSON.stringify(second.state), /example/);
	// "Work" is one record for both accounts, so it stays when one deletes it.
	const both = await syncLabels(["INBOX", "New"], second.state, null, other);
	assert.deepEqual(labelsOf(both), [["New", undefined]]);
	const own = await syncLabels(["INBOX"], both.state, null, other);
	assert.deepEqual(labelsOf(own), [["New", "delete"]]);
	// Back in the first account: nothing that the second one read is deleted.
	const back = await syncLabels(["INBOX"], own.state);
	assert.deepEqual(labelsOf(back), []);
	// An empty list between two accounts proves nothing and changes no mark.
	const empty = await syncLabels([], first.state, null, other);
	assert.deepEqual(labelsOf(await syncLabels(["INBOX"], empty.state, null, other)), []);
});

test("labels saved before the account was noted stay, and the next deletion counts", async () => {
	const { state } = await syncLabels(["INBOX", "Old", "Work"], {});
	const { account: _, ...released } = state.labels as Loose;
	const updated = await syncLabels(["INBOX", "Work"], { labels: released });
	assert.deepEqual(labelsOf(updated), []);
	assert.match(linesOf(updated).join(), /1 label/);
	const next = await syncLabels(["inbox", "INBOX"], updated.state);
	assert.deepEqual(labelsOf(next), [["inbox", undefined], ["Work", "delete"]]);
});

test("changing the account together with the update deletes no label of the old one", async () => {
	const other = "second@example.com";
	const { state } = await syncLabels(["INBOX", "Old"], {});
	const { account: _, ...released } = state.labels as Loose;
	const first = await syncLabels(["INBOX", "New"], { labels: released }, null, other);
	assert.deepEqual(labelsOf(first), [["New", undefined]]);
	const second = await syncLabels(["INBOX", "New"], first.state, null, other);
	assert.deepEqual(labelsOf(second), []);
	const third = await syncLabels(["INBOX"], second.state, null, other);
	assert.deepEqual(labelsOf(third), [["New", "delete"]]);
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

test("a label whose deletion was not asked for is deleted when it is", async () => {
	const first = await syncLabels(["INBOX", "Old"], {});
	const scoped = await syncLabels(["INBOX"], first.state, new Set(["INBOX"]));
	assert.deepEqual(records(scoped.protocol, "labels"), []);
	const full = await syncLabels(["INBOX"], scoped.state);
	assert.deepEqual(
		records(full.protocol, "labels").map((x) => [x.key, x.op]),
		[["Old", "delete"]],
	);
});

// Whole-record replacement, just as a server storing records by stream and
// id would do. These invented journeys request only messages and threads,
// with no start date or account/permission changes.
function applyOrdinaryThreadRecords(
	stored: Map<string, Loose>,
	result: RunResult,
) {
	for (const stream of ["messages", "threads"]) {
		for (const row of records(result.protocol, stream)) {
			assert.notEqual(
				row.op,
				"delete",
				"ordinary arrivals do not remove records",
			);
			stored.set(`${stream}:${row.key}`, row.data);
		}
	}
}

function expectOrdinaryThreadStore(
	stored: Map<string, Loose>,
	rows: readonly Row[],
	unread: number,
) {
	const actualMessages = [...stored.entries()]
		.filter(([key]) => key.startsWith("messages:"))
		.map(([key, data]) => [key, data.snippet, data.is_seen, data.thread_id])
		.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
	const expectedMessages = rows
		.map((row) => [
			`messages:${row.emailId}`,
			row.parts["1"],
			row.flags?.has("\\Seen") ?? false,
			row.threadId,
		])
		.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
	assert.deepEqual(actualMessages, expectedMessages);
	assert.deepEqual(
		[...stored.entries()]
			.filter(([key]) => key.startsWith("threads:"))
			.map(([key, data]) => [key, data.message_count, data.unread_count]),
		[["threads:a1", rows.length, unread]],
		"the single copied conversation must describe all its stored messages",
	);
	assert.equal(stored.size, rows.length + 1);
}

test("a fetched new reply joins its stored conversation even when the same-run thread search is briefly stale", async () => {
	const rows = [
		message(
			1,
			{ threadId: "a1", flags: new Set(["\\Seen"]) },
			{ "1": "First message" },
		),
	];
	const m = mailbox(rows);
	const saved = new Map<string, Loose>();
	const first = await sync(m, {}, ["messages", "threads"]);
	applyOrdinaryThreadRecords(saved, first);
	expectOrdinaryThreadStore(saved, rows, 0);

	// The forward FETCH sees the new member before the thread SEARCH does.
	// The implementation's seed union retains that already-known member.
	rows.push(message(2, { threadId: "a1", modseq: 5n }, { "1": "New reply" }));
	const search = m.client.search.bind(m.client);
	m.client.search = (async (...args: Parameters<typeof search>) => {
		const threadSearches = m.control.threadSearches.length;
		const result = await search(...args);
		return m.control.threadSearches.length > threadSearches &&
			Array.isArray(result)
			? result.filter((uid) => uid !== 2)
			: result;
	}) as typeof search;
	(m.client.mailbox as { exists: number }).exists = rows.length;
	const second = await sync(m, first.state, ["messages", "threads"]);
	applyOrdinaryThreadRecords(saved, second);
	m.client.search = search;

	const third = await sync(m, second.state, ["messages", "threads"]);
	applyOrdinaryThreadRecords(saved, third);
	expectOrdinaryThreadStore(saved, rows, 1);
});

test("a conversation growing across a member FETCH batch boundary keeps every message after another sync", async () => {
	const rows = Array.from({ length: 499 }, (_, i) =>
		message(
			i + 1,
			{
				threadId: "a1",
				flags: new Set(["\\Seen"]),
			},
			{ "1": `Message ${i + 1}` },
		),
	);
	const m = mailbox(rows);
	const saved = new Map<string, Loose>();
	const first = await sync(m, {}, ["messages", "threads"]);
	applyOrdinaryThreadRecords(saved, first);
	expectOrdinaryThreadStore(saved, rows, 0);

	rows.push(
		message(
			500,
			{ threadId: "a1", modseq: 5n },
			{ "1": "Unread boundary reply" },
		),
		message(
			501,
			{ threadId: "a1", flags: new Set(["\\Seen"]), modseq: 5n },
			{ "1": "Another reply" },
		),
	);
	(m.client.mailbox as { exists: number }).exists = rows.length;
	const second = await sync(m, first.state, ["messages", "threads"]);
	applyOrdinaryThreadRecords(saved, second);
	const third = await sync(m, second.state, ["messages", "threads"]);
	applyOrdinaryThreadRecords(saved, third);
	expectOrdinaryThreadStore(saved, rows, 1);
});

// ─── A kind left out, and turned on again ───────────────────────────────

const EVERY_KIND = ["messages", "threads", "message_bodies", "attachments"];
const without = (kind: string) => EVERY_KIND.filter((name) => name !== kind);
const savedPlace = (r: RunResult) =>
	(r.state.messages as { all_mail: Loose }).all_mail;
const unreadOf = (protocol: EmittedMessage[]) =>
	records(protocol, "messages").map((x) => [x.key, x.data.is_seen]);
const keys = (protocol: EmittedMessage[], stream: string) =>
	records(protocol, stream).map((x) => x.key);
/** Gmail counts every change of a label or of read and unread. */
const read = (row: Row, modseq: bigint) => {
	row.flags = new Set(["\\Seen"]);
	row.modseq = modseq;
};

/** Three messages, the first with a file, synced once with every kind. */
async function copied() {
	const rows = [
		message(
			1,
			{
				bodyStructure: multipart("mixed", [
					plain("1"),
					file("2", "application/pdf", "a.pdf"),
				]),
			},
			{ "1": "hello" },
		),
		message(2),
		message(3),
	];
	const m = mailbox(rows);
	const first = await withBlobStore(() => sync(m, {}, EVERY_KIND));
	const run = (state: Loose, names: string[]) =>
		withBlobStore(() => sync(m, state, names));
	return { rows: rows as [Row, Row, Row], m, first, run };
}

test("changes made while messages were off arrive, and only messages are read again", async () => {
	const { rows, m, first, run } = await copied();
	const counter = savedPlace(first).highest_modseq;
	read(rows[0], 2n);
	const offOnce = await run(first.state, without("messages"));
	assert.equal(savedPlace(offOnce).messages_modseq, counter);
	read(rows[1], 3n);
	const offTwice = await run(offOnce.state, without("messages"));
	assert.equal(savedPlace(offTwice).messages_modseq, counter, "not moved on");

	const searches = m.control.threadSearches.length;
	const downloads = m.control.downloads.length;
	const on = await run(offTwice.state, EVERY_KIND);
	assert.deepEqual(unreadOf(on.protocol), [["e1", true], ["e2", true]]);
	assert.equal(savedPlace(on).messages_modseq, undefined);
	for (const stream of ["threads", "message_bodies", "attachments"])
		assert.deepEqual(keys(on.protocol, stream), [], stream);
	assert.equal(m.control.threadSearches.length, searches, "no thread read");
	assert.equal(m.control.downloads.length, downloads, "no file read");
	const quiet = await run(on.state, EVERY_KIND);
	assert.deepEqual(unreadOf(quiet.protocol), []);
});

test("messages off and on several times, from a place without the kept counter", async () => {
	const { rows, first, run } = await copied();
	// A place as the earlier version saved it has no kept counter.
	assert.equal(savedPlace(first).messages_modseq, undefined);
	read(rows[0], 2n);
	const off = await run(first.state, without("messages"));
	const on = await run(off.state, EVERY_KIND);
	assert.deepEqual(unreadOf(on.protocol), [["e1", true]]);
	read(rows[1], 3n);
	const offAgain = await run(on.state, without("messages"));
	const onAgain = await run(offAgain.state, EVERY_KIND);
	assert.deepEqual(unreadOf(onAgain.protocol), [["e2", true]]);
	assert.equal(savedPlace(onAgain).messages_modseq, undefined);
});

test("a catch-up cut off in the middle is done in full by the next sync", async () => {
	const { rows, m, first, run } = await copied();
	read(rows[0], 2n);
	read(rows[1], 3n);
	const off = await run(first.state, without("messages"));
	const fetch = m.client.fetch.bind(m.client);
	m.client.fetch = async function* (...args: Parameters<typeof fetch>) {
		for await (const row of fetch(...args)) {
			yield row;
			if ((args[2] as Loose | undefined)?.changedSince !== undefined)
				throw new Error("connection lost");
		}
	} as typeof m.client.fetch;
	await assert.rejects(run(off.state, EVERY_KIND), /connection lost/);
	m.client.fetch = fetch;
	const next = await run(off.state, EVERY_KIND);
	assert.deepEqual(unreadOf(next.protocol), [["e1", true], ["e2", true]]);
});

test("the kept counter stays while a change cannot be taken", async () => {
	const { rows, first, run } = await copied();
	// The retry list is full of work for a kind that is not asked for.
	rows.push(message(MAX_RETRY_DEBT + 10));
	const filled = await run(first.state, EVERY_KIND);
	read(rows[0], 2n);
	const off = await run(filled.state, without("messages"));
	const kept = savedPlace(off).messages_modseq;
	assert.notEqual(kept, undefined);
	progressOf(off).debt = Array.from({ length: MAX_RETRY_DEBT }, (_, i) => ({
		uid: i + 5,
		streams: ["attachments"],
		attempts: 1,
		failure: "synthetic",
	}));
	const date = rows[0].internalDate;
	rows[0].internalDate = undefined as unknown as Date;
	const held = await run(off.state, ["messages"]);
	assert.equal(savedPlace(held).messages_modseq, kept);
	rows[0].internalDate = date;
	progressOf(held).debt = [];
	const next = await run(held.state, ["messages"]);
	assert.deepEqual(unreadOf(next.protocol), [["e1", true]]);
	assert.equal(savedPlace(next).messages_modseq, undefined);
});

test("a mailbox renumbered while messages were off is read once", async () => {
	const { m, first, run } = await copied();
	const off = await run(first.state, without("messages"));
	assert.notEqual(savedPlace(off).messages_modseq, undefined);
	(m.client.mailbox as unknown as { uidValidity: bigint }).uidValidity = 124n;
	const renumbered = await run(off.state, without("messages"));
	assert.equal(savedPlace(renumbered).messages_modseq, undefined);
	const on = await run(renumbered.state, EVERY_KIND);
	assert.deepEqual(keys(on.protocol, "messages"), ["e1", "e2", "e3"]);
	const quiet = await run(on.state, EVERY_KIND);
	assert.deepEqual(keys(quiet.protocol, "messages"), []);
});

test("no counter is kept for a kind that was never copied", async () => {
	const m = mailbox([message(1)]);
	const first = await sync(m, {}, ["threads"]);
	const second = await sync(m, first.state, ["threads"]);
	assert.equal(savedPlace(second).messages_modseq, undefined);
});

test("bodies whose place the server did not save are read again while messages are off", async () => {
	const { rows, first, run } = await copied();
	rows.push(message(4));
	const dropped = await run(first.state, ["message_bodies"]);
	assert.deepEqual(keys(dropped.protocol, "message_bodies"), ["e4"]);
	const again = await run(first.state, ["message_bodies"]);
	assert.deepEqual(keys(again.protocol, "message_bodies"), ["e4"]);
});

test("changes made while conversations were off arrive", async () => {
	const { rows, first, run } = await copied();
	read(rows[0], 2n);
	const off = await run(first.state, without("threads"));
	read(rows[1], 3n);
	const offTwice = await run(off.state, without("threads"));
	const on = await run(offTwice.state, EVERY_KIND);
	assert.deepEqual(
		records(on.protocol, "threads").map((x) => [x.key, x.data.unread_count]),
		[["a1", 0], ["a2", 0]],
	);
	assert.deepEqual(unreadOf(on.protocol), [], "messages are not sent again");
	assert.equal(savedPlace(on).threads_modseq, undefined);
});

const unreadCounts = (protocol: EmittedMessage[]) =>
	records(protocol, "threads").map((x) => [x.key, x.data.unread_count]);
/** A place from before the conversations place had a counter of its own. */
const asBefore = (state: Loose): Loose => {
	const { threads_modseq, uidvalidity, ...threads } = state.threads as Loose;
	return { ...state, threads };
};

for (const [name, saved] of [
	["saved now", (state: Loose) => state],
	["saved before", asBefore],
] as const) {
	test(`refused conversation rows are caught up again, place ${name}`, async () => {
		const { rows, first, run } = await copied();
		read(rows[0], 2n);
		const off = await run(saved(first.state), without("threads"));
		const on = await run(off.state, EVERY_KIND);
		// The server refused the rows: it keeps the old conversations place.
		const next = await run(
			{ ...on.state, threads: off.state.threads },
			EVERY_KIND,
		);
		assert.deepEqual(unreadCounts(next.protocol), [["a1", 0]]);
		const quiet = await run(next.state, EVERY_KIND);
		assert.deepEqual(unreadCounts(quiet.protocol), []);
		assert.equal(savedPlace(quiet).threads_modseq, undefined);
	});
}

test("a refused messages place does not read the conversations again", async () => {
	const { rows, first, run } = await copied();
	read(rows[0], 2n);
	const lost = await run(first.state, EVERY_KIND);
	const next = await run(
		{ ...lost.state, messages: first.state.messages },
		EVERY_KIND,
	);
	assert.deepEqual(unreadOf(next.protocol), [["e1", true]]);
	assert.deepEqual(unreadCounts(next.protocol), []);
});

test("one sync without a counter from Gmail keeps the kept number", async () => {
	const { rows, m, first, run } = await copied();
	read(rows[0], 2n);
	const off = await run(first.state, without("messages"));
	const refresh = m.refresh;
	m.refresh = () => {
		refresh();
		delete (m.client.mailbox as unknown as Loose).highestModseq;
	};
	const none = await run(off.state, without("messages"));
	m.refresh = refresh;
	const on = await run(none.state, EVERY_KIND);
	const later = await run(on.state, EVERY_KIND);
	assert.deepEqual(
		[...unreadOf(on.protocol), ...unreadOf(later.protocol)],
		[["e1", true]],
	);
});

/** A sync the server takes only in part: a refused kind keeps no row and no
 *  place. Rows go to `stored` as the server would hold them. */
async function syncInto(
	stored: Map<string, Loose>,
	m: ReturnType<typeof mailbox>,
	state: Loose,
	names: string[],
	refused: readonly string[],
): Promise<Loose> {
	const r = await sync(m, state, names);
	const saved = { ...r.state };
	for (const stream of ["messages", "threads"]) {
		if (refused.includes(stream)) {
			if (stream in state) saved[stream] = state[stream];
			else delete saved[stream];
			continue;
		}
		for (const row of records(r.protocol, stream))
			stored.set(`${stream}:${row.key}`, row.data);
	}
	return saved;
}

test("300 journeys with kinds off, unread conversations and refused rows end with the mailbox's state", async () => {
	const wrong: number[] = [];
	for (let seed = 1; seed <= 300; seed++) {
		let random = seed;
		const next = (n: number) => {
			random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
			return (random >>> 16) % n;
		};
		const rows = [message(1), message(2), message(3)];
		const m = mailbox(rows);
		const stored = new Map<string, Loose>();
		const both = ["messages", "threads"];
		let state = await syncInto(stored, m, {}, both, []);
		let counter = 1n;
		for (let step = 0; step < 6; step++) {
			const row = rows[next(rows.length)] as Row;
			row.flags = new Set(row.flags?.has("\\Seen") ? [] : ["\\Seen"]);
			row.modseq = ++counter;
			const off = both[next(5)];
			const names = both.filter((name) => name !== off);
			const refused = [
				[],
				[],
				["messages"],
				["threads"],
				["messages", "threads"],
			][next(5)] as string[];
			m.control.failThreadSearch = next(4) === 0;
			state = await syncInto(stored, m, state, names, refused);
		}
		m.control.failThreadSearch = false;
		for (let quiet = 0; quiet < 2; quiet++)
			state = await syncInto(stored, m, state, both, []);
		const right = rows.every((row) => {
			const seen = row.flags?.has("\\Seen") ?? false;
			return (
				stored.get(`messages:${row.emailId}`)?.is_seen === seen &&
				stored.get(`threads:${row.threadId}`)?.unread_count === (seen ? 0 : 1)
			);
		});
		if (!right) wrong.push(seed);
	}
	assert.equal(wrong.length, 0, `wrong journeys: ${wrong.length} of 300`);
});

test("a conversation that cannot be read holds its counter until it can", async () => {
	const { rows, m, first, run } = await copied();
	read(rows[0], 2n);
	m.control.failThreadSearch = "a1";
	const counter = savedPlace(first).highest_modseq;
	let last = await run(first.state, EVERY_KIND);
	for (let i = 0; i < 3; i++) last = await run(last.state, EVERY_KIND);
	assert.equal((last.state.threads as Loose).threads_modseq, counter);
	m.control.failThreadSearch = false;
	const healed = await run(last.state, EVERY_KIND);
	assert.deepEqual(unreadCounts(healed.protocol), [["a1", 0]]);
	const quiet = await run(healed.state, EVERY_KIND);
	assert.equal(
		(quiet.state.threads as Loose).threads_modseq,
		savedPlace(quiet).highest_modseq,
	);
});

test("a renumbered mailbox does not get the old mailbox's number while a conversation is owed", async () => {
	const { rows, m, first, run } = await copied();
	read(rows[0], 1005n);
	const before = await run(first.state, EVERY_KIND);
	assert.equal(Number((before.state.threads as Loose).threads_modseq), 1005);
	(m.client.mailbox as unknown as { uidValidity: bigint }).uidValidity = 124n;
	rows.forEach((row, i) => {
		row.modseq = BigInt(10 + i);
	});
	m.control.failThreadSearch = "a1";
	const renumbered = await run(before.state, EVERY_KIND);
	assert.equal(Number((renumbered.state.threads as Loose).threads_modseq), 12);
});
