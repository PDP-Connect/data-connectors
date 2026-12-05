// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	answerText,
	conversationRecord,
	entryCitations,
	entryMessages,
	listItemTime,
	normalizeInstant,
	parseListedThread,
	parseThreadDetailPage,
	parseThreadListPage,
	readAnswer,
	readContent,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

function fixture(name: string): string {
	return readFileSync(
		new URL(`./__fixtures__/${name}`, import.meta.url),
		"utf8",
	);
}

test("a library list page parses with its end marker, ignoring total_threads", () => {
	const parsed = parseThreadListPage(fixture("thread-list-page-more.json"));
	assert.equal(parsed.ok, true);
	if (!parsed.ok) return;
	assert.equal(parsed.page.items.length, 2);
	assert.equal(parsed.page.hasNextPage, true);

	const final = parseThreadListPage(fixture("thread-list-page-final.json"));
	assert.equal(final.ok, true);
	if (!final.ok) return;
	assert.equal(final.page.hasNextPage, false);
	// Both fixtures carry `total_threads: 99` on every item although the
	// library holds four threads: the live site's number is unrelated to the
	// item count, so the page must not surface it at all.
	assert.equal("totalThreads" in final.page, false);
});

test("an empty list page is a complete list, not a failure", () => {
	const parsed = parseThreadListPage("[]");
	assert.deepEqual(parsed, {
		ok: true,
		page: { items: [], hasNextPage: false },
	});
});

test("a list body that is not a JSON array fails loudly", () => {
	assert.equal(parseThreadListPage("<html>").ok, false);
	assert.equal(parseThreadListPage('{"models":[]}').ok, false);
	assert.equal(parseThreadListPage('{"total_threads":1}').ok, false);
	const noMarker = parseThreadListPage('[{"context_uuid": "abc"}]');
	assert.equal(noMarker.ok, false);
	if (noMarker.ok) return;
	assert.match(noMarker.message, /has_next_page/);
});

test("a thread item becomes a listed thread, and never carries the token", () => {
	const page = parseThreadListPage(fixture("thread-list-page-more.json"));
	assert.equal(page.ok, true);
	if (!page.ok) return;
	const first = page.page.items[0];
	const listed = parseListedThread(first);
	assert.notEqual(listed, null);
	if (!listed) return;
	assert.equal(listed.id, "cccccccc-cccc-4ccc-8ccc-ccccccccccc1");
	assert.equal(listed.slug, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1");
	assert.equal(listed.title, "Synthetic thread one");
	assert.equal(listed.mode, "web");
	assert.equal(listed.model, "sonar-pro");
	assert.equal(listed.updateTime, "2026-10-02T09:15:00.999999Z");
	assert.equal(listed.entryCount, 1);
	assert.equal(listed.access, 1);
	const record = conversationRecord(listed, "2026-10-02T09:15:00.000000Z");
	assert.equal(record.create_time, "2026-10-02T09:15:00.000000Z");
	assert.equal(record.update_time, "2026-10-02T09:15:00.999999Z");
	assert.ok(
		!("read_write_token" in record),
		"the capability token must never be emitted",
	);
	assert.equal(validateRecord("conversations", { ...record }).ok, true);

	// The second item's zoneless microsecond clock reads as UTC: the
	// entries of the same threads carry `+00:00`, so the server clock is UTC.
	const second = parseListedThread(page.page.items[1]);
	assert.equal(second?.updateTime, "2026-10-01T16:30:00.000000Z");
});

test("a thread item without an id is unreadable, and one without a slug still lists", () => {
	assert.equal(parseListedThread(null), null);
	assert.equal(parseListedThread("cccccccc-cccc-4ccc-8ccc-ccccccccccc1"), null);
	assert.equal(parseListedThread({ title: "no id" }), null);
	const slugless = parseListedThread({
		context_uuid: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
		title: "Synthetic thread four",
	});
	assert.notEqual(slugless, null);
	assert.equal(slugless?.slug, null);
	const spaced = parseListedThread({
		context_uuid: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
		slug: "not a slug",
	});
	assert.equal(spaced?.slug, null);
});

test("timestamps normalise to UTC with microseconds, including the list's zoneless clock", () => {
	assert.equal(
		normalizeInstant("2026-10-02T09:15:00Z"),
		"2026-10-02T09:15:00.000000Z",
	);
	assert.equal(
		normalizeInstant("2026-10-02T09:15:00.500Z"),
		"2026-10-02T09:15:00.500000Z",
	);
	assert.equal(
		normalizeInstant("2026-10-02T11:15:00+02:00"),
		"2026-10-02T09:15:00.000000Z",
	);
	assert.equal(
		normalizeInstant("2026-10-02T04:15:00-0500"),
		"2026-10-02T09:15:00.000000Z",
	);
	// The list's real format: microseconds and NO zone. The entries of the
	// same threads carry `+00:00`, so the server clock is UTC and the
	// zoneless value is read as UTC.
	assert.equal(
		normalizeInstant("2026-10-02T09:15:00.999999"),
		"2026-10-02T09:15:00.999999Z",
	);
	// Entry timestamps: microseconds plus an offset.
	assert.equal(
		normalizeInstant("2026-10-02T09:15:00.123456+00:00"),
		"2026-10-02T09:15:00.123456Z",
	);
	assert.equal(
		normalizeInstant("2026-10-02T09:15:04.999999+05:30"),
		"2026-10-02T03:45:04.999999Z",
	);
	// Two updates inside one second stay distinct and sort by time.
	const early = normalizeInstant("2026-10-02T09:15:00.100000");
	const late = normalizeInstant("2026-10-02T09:15:00.900000");
	assert.ok(early !== null && late !== null && early < late);
	// Everything that is not an ISO date-time is still refused.
	assert.equal(normalizeInstant("Mon, 10/2/2026"), null);
	assert.equal(normalizeInstant("2026-10-02 09:15:00"), null);
	assert.equal(normalizeInstant("2026-10-02"), null);
	assert.equal(normalizeInstant(1789885800), null);
	assert.equal(normalizeInstant(null), null);
});

test("timestamps reject calendar and clock rollover before applying offsets", () => {
	for (const value of [
		"2026-02-30T10:00:00Z",
		"2026-01-01T24:00:00Z",
		"2023-02-29T00:00:00Z",
		"2026-04-31T08:00:00+02:00",
		"2026-13-01T00:00:00Z",
		"2026-01-00T00:00:00Z",
		"2026-01-01T00:60:00Z",
		"2026-01-01T00:00:60Z",
	]) {
		assert.equal(normalizeInstant(value), null, value);
	}
	assert.equal(
		normalizeInstant("2024-02-29T23:59:59.123456Z"),
		"2024-02-29T23:59:59.123456Z",
	);
	assert.equal(
		normalizeInstant("2026-01-01T00:30:00+01:00"),
		"2025-12-31T23:30:00.000000Z",
	);
	// Numeric Date constructors remap years 0-99; calendar validation must not.
	assert.equal(
		normalizeInstant("0004-02-29T00:00:00Z"),
		"0004-02-29T00:00:00.000000Z",
	);
});

test("a listed thread with a rolled calendar date has no readable update time", () => {
	const item = {
		context_uuid: "cccccccc-cccc-4ccc-8ccc-ccccccccccc4",
		slug: "synthetic-calendar-thread",
		last_query_datetime: "2026-02-30T10:00:00Z",
	};
	const listed = parseListedThread(item);
	assert.ok(listed);
	assert.equal(listed.updateTime, null);
	assert.deepEqual(
		listed,
		parseListedThread({ ...item, last_query_datetime: "yesterday" }),
	);
	assert.equal(listItemTime(item), null);
});

test("the whole-answer block wins; section blocks are never concatenated with it", () => {
	const detail = parseThreadDetailPage(fixture("thread-detail.json"));
	assert.equal(detail.ok, true);
	if (!detail.ok) return;
	const entry = detail.page.entries[0];
	assert.equal(
		answerText(entry as Record<string, unknown>),
		"A **synthetic fixture** is invented data shaped like the real thing.",
	);
});

test("with no whole-answer block, sections join in their numbered order", () => {
	const detail = parseThreadDetailPage(fixture("thread-detail-sections.json"));
	assert.equal(detail.ok, true);
	if (!detail.ok) return;
	const entry = detail.page.entries[0] as Record<string, unknown>;
	assert.equal(
		answerText(entry),
		"Section zero.\n\nSection one.\n\nSection two.",
	);
	assert.equal(answerText({ blocks: [] }), null);
	assert.equal(answerText({}), null);
});

test("only usable web results become citations, and only from the web_results block", () => {
	const detail = parseThreadDetailPage(fixture("thread-detail-sections.json"));
	assert.equal(detail.ok, true);
	if (!detail.ok) return;
	const entry = detail.page.entries[0] as Record<string, unknown>;
	assert.deepEqual(entryCitations(entry), [
		{ title: "Synthetic source three", url: "https://example.net/synthetic-3" },
	]);
	assert.deepEqual(entryCitations({}), []);
});

test("one entry splits into a question and an answer message", () => {
	const detail = parseThreadDetailPage(fixture("thread-detail.json"));
	assert.equal(detail.ok, true);
	if (!detail.ok) return;
	const parsed = entryMessages(
		detail.page.entries[0],
		"cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
	);
	assert.equal(parsed.kind, "ok");
	if (parsed.kind !== "ok") return;
	assert.equal(parsed.firstCreateTime, "2026-10-02T09:15:00.123456Z");
	assert.equal(parsed.user.id, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1:user");
	assert.equal(parsed.user.role, "user");
	assert.equal(parsed.user.content, "What is a synthetic fixture?");
	assert.equal(parsed.user.create_time, "2026-10-02T09:15:00.123456Z");
	assert.equal(parsed.user.model, null);
	assert.deepEqual(parsed.user.citations, []);
	assert.equal(
		parsed.assistant.id,
		"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1:assistant",
	);
	assert.equal(parsed.assistant.role, "assistant");
	assert.equal(
		parsed.assistant.content,
		"A **synthetic fixture** is invented data shaped like the real thing.",
	);
	// The answer carries the entry's update time: when the answer finished.
	assert.equal(parsed.assistant.create_time, "2026-10-02T09:15:04.654321Z");
	assert.equal(parsed.assistant.model, "sonar-pro");
	assert.deepEqual(parsed.assistant.citations, [
		{ title: "Synthetic source one", url: "https://example.com/synthetic-1" },
		{ title: "Synthetic source two", url: "https://example.org/synthetic-2" },
	]);
	assert.ok(validateRecord("messages", { ...parsed.user }).ok);
	assert.ok(validateRecord("messages", { ...parsed.assistant }).ok);
	// The capability token never reaches a record.
	assert.ok(!("read_write_token" in parsed.assistant));
});

test("an entry without a usable uuid cannot be keyed", () => {
	assert.equal(entryMessages(null, "c1").kind, "unreadable");
	assert.equal(entryMessages({ query_str: "x" }, "c1").kind, "unreadable");
	assert.equal(entryMessages({ uuid: "" }, "c1").kind, "unreadable");
});

test("an entry without a readable creation time is unreadable, never emitted with a null time", () => {
	const entry = {
		uuid: "e4",
		status: "COMPLETED",
		query_str: "when?",
		entry_updated_datetime: "2026-10-01T09:00:00.000000+00:00",
		blocks: [{ intended_usage: "ask_text", markdown_block: { answer: "now" } }],
	};
	const missing = entryMessages(entry, "c1");
	assert.equal(missing.kind, "unreadable");
	const garbled = entryMessages(
		{ ...entry, entry_created_datetime: "yesterday" },
		"c1",
	);
	assert.equal(garbled.kind, "unreadable");
});

test("a list row's time is read even when the row cannot be keyed", () => {
	assert.equal(
		listItemTime({ last_query_datetime: "2026-10-01T09:00:00.123456" }),
		"2026-10-01T09:00:00.123456Z",
	);
	assert.equal(listItemTime({ uuid: "x" }), null);
	assert.equal(listItemTime(null), null);
	assert.equal(listItemTime([]), null);
});

test("an answer still being written is incomplete, not a record", () => {
	const read = entryMessages(
		{ uuid: "e1", status: "IN_PROGRESS", query_str: "q?", blocks: [] },
		"c1",
	);
	assert.deepEqual(read, { kind: "incomplete", id: "e1" });
});

test("an unreadable answer is never stored as null or as a partial join", () => {
	const unsafe = entryMessages(
		{
			uuid: "e1",
			status: "COMPLETED",
			query_str: "q?",
			blocks: [
				{
					intended_usage: "ask_text",
					markdown_block: { answer: 42 },
				},
				{
					intended_usage: "ask_text_0_markdown",
					markdown_block: { answer: "a safe piece" },
				},
			],
		},
		"c1",
	);
	assert.equal(unsafe.kind, "unreadable");
	const missing = entryMessages(
		{ uuid: "e2", status: "COMPLETED", query_str: "q?", blocks: [] },
		"c1",
	);
	assert.equal(missing.kind, "unreadable");
	assert.equal(readContent(42).ok, false);
	assert.deepEqual(readContent(""), { ok: true, text: null });
});

test("C0 and C1 control characters are stripped from question and answer bodies, not fatal", () => {
	assert.deepEqual(readContent("bad\u0000te\u0085xt\u007f"), {
		ok: true,
		text: "badtext",
	});
	// Tab, newline and carriage return are text, not control noise.
	assert.deepEqual(readContent("a\tb\nc\r\n"), {
		ok: true,
		text: "a\tb\nc\r\n",
	});
	const read = entryMessages(
		{
			uuid: "e3",
			status: "COMPLETED",
			entry_created_datetime: "2026-10-01T09:00:00.000000+00:00",
			query_str: "why\u0001?",
			blocks: [
				{
					intended_usage: "ask_text",
					markdown_block: { answer: "be\u009bcause" },
				},
			],
		},
		"c1",
	);
	assert.equal(read.kind, "ok");
	if (read.kind === "ok") {
		assert.equal(read.user.content, "why?");
		assert.equal(read.assistant.content, "because");
	}
});

test("answer sections with a hole are unreadable, never joined into a partial answer", () => {
	const sectioned = (indices: readonly number[]) => ({
		blocks: indices.map((index) => ({
			intended_usage: `ask_text_${String(index)}_markdown`,
			markdown_block: { answer: `Synthetic part ${String(index)}.` },
		})),
	});
	assert.deepEqual(readAnswer(sectioned([0, 2])), {
		ok: false,
		reason: "answer_sections_not_contiguous",
	});
	assert.deepEqual(readAnswer(sectioned([1, 2])), {
		ok: false,
		reason: "answer_sections_not_contiguous",
	});
	assert.deepEqual(readAnswer(sectioned([1, 0])), {
		ok: true,
		text: "Synthetic part 0.\n\nSynthetic part 1.",
	});
});

test("an explicitly empty canonical answer takes precedence over sections", () => {
	assert.deepEqual(
		readAnswer({
			blocks: [
				{
					intended_usage: "ask_text_0_markdown",
					markdown_block: { answer: "Synthetic section." },
				},
				{ intended_usage: "ask_text", markdown_block: { answer: "" } },
			],
		}),
		{ ok: true, text: null },
	);
});

test("a repeated section index does not replace the first observation", () => {
	assert.deepEqual(
		readAnswer({
			blocks: [
				{
					intended_usage: "ask_text_0_markdown",
					markdown_block: { answer: "" },
				},
				{
					intended_usage: "ask_text_0_markdown",
					markdown_block: { answer: { not: "text" } },
				},
			],
		}),
		{ ok: true, text: null },
	);
});

test("an empty detail page with an explicit continuation is not terminal", () => {
	assert.deepEqual(
		parseThreadDetailPage(JSON.stringify({ entries: [], has_next_page: true })),
		{
			ok: true,
			page: { entries: [], hasNextPage: true },
		},
	);
});

test("normalizeInstant keeps UTC rollover within four-digit years", () => {
	assert.equal(normalizeInstant("9999-12-31T23:30:00.123456-01:00"), null);
	assert.equal(normalizeInstant("0000-01-01T00:30:00.123456+01:00"), null);
	assert.equal(
		normalizeInstant("2026-10-02T00:30:00.123456+01:00"),
		"2026-10-01T23:30:00.123456Z",
	);
	assert.equal(
		normalizeInstant("2026-10-02T23:30:00.654321-01:00"),
		"2026-10-03T00:30:00.654321Z",
	);
});
