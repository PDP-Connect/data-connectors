// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	buildCanvasRecord,
	buildChannelCanvasIndex,
	buildChannelMembershipRecord,
	buildChannelRecord,
	buildChannelStatsRecord,
	buildDmReadStateRecord,
	buildFileRecord,
	buildMessageAttachmentRecords,
	buildMessageRecord,
	buildReactionRecords,
	buildReminderRecord,
	buildStarRecord,
	buildUserGroupRecord,
	buildUserRecord,
	buildWorkspaceRecord,
	epochToIso,
	extractMessageTimeRange,
	parseBlob,
	parseMessageRow,
	selectCommittedMaxTs,
	toSlackTime,
	tsToIso,
} from "./parsers.ts";
import {
	canvasesSchema,
	channelsSchema,
	dmReadStatesSchema,
	filesSchema,
	messagesSchema,
	remindersSchema,
	starsSchema,
	userGroupsSchema,
} from "./schemas.ts";
import type { CanvasRow, ChannelRow, MessageRow } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dirname, "__fixtures__");

function readFixture(rel: string): string {
	return readFileSync(join(FIXTURE_DIR, rel), "utf8");
}

// ─── Blob / time helpers ──────────────────────────────────────────────

test("parseBlob: returns empty object for null / empty / garbage", () => {
	assert.deepEqual(parseBlob(null), {});
	assert.deepEqual(parseBlob(undefined), {});
	assert.deepEqual(parseBlob(""), {});
	assert.deepEqual(parseBlob("{not json"), {});
	for (const payload of ["null", "[]", "true", "17", '"text"']) {
		assert.deepEqual(parseBlob(payload), {});
	}
});

test("parseBlob: decodes Uint8Array payload", () => {
	const bytes = new TextEncoder().encode('{"user":"U1","team":"T2"}');
	assert.deepEqual(parseBlob(bytes), { user: "U1", team: "T2" });
});

test("parseBlob: string payload parses identically", () => {
	assert.deepEqual(parseBlob('{"x":1}'), { x: 1 });
});

test("tsToIso: Slack ts 'seconds.micros' → ISO, null for missing", () => {
	assert.equal(
		tsToIso("1700000000.000000"),
		new Date(1_700_000_000 * 1000).toISOString(),
	);
	assert.equal(tsToIso(null), null);
	assert.equal(tsToIso(undefined), null);
});

test("tsToIso: zero/unparseable ts is absence, never 1970 and never a throw", () => {
	assert.equal(tsToIso("0.000000"), null);
	assert.equal(tsToIso("0"), null);
	assert.equal(tsToIso("not-a-ts"), null);
	assert.equal(tsToIso("-1.000000"), null);
});

test("time helpers: out-of-range dates are null and the inclusive maximum is valid", () => {
	assert.equal(tsToIso("99999999999999999.000000"), null);
	assert.equal(epochToIso(1e18), null);
	assert.equal(tsToIso("8640000000000"), "+275760-09-13T00:00:00.000Z");
	assert.equal(epochToIso(8.64e12), "+275760-09-13T00:00:00.000Z");
	assert.equal(tsToIso("8640000000001"), null);
	assert.equal(epochToIso(8.64e12 + 1), null);
});

test("parseMessageRow: out-of-range ts uses the sent_at fallback without throwing", () => {
	const row: MessageRow = {
		CHANNEL_ID: "Csynthetic",
		TS: "99999999999999999.000000",
		THREAD_TS: null,
		IS_PARENT: 0,
		TXT: "synthetic",
		NUM_FILES: null,
		DATA: "{}",
	};
	const fallback = "2026-04-22T00:00:00.000Z";
	assert.doesNotThrow(() => parseMessageRow(row, fallback));
	const parsed = parseMessageRow(row, fallback);
	assert.equal(parsed.sentAt, fallback);
	assert.equal(buildMessageRecord(parsed).sent_at, fallback);
});

test("buildMessageRecord: null reaction entries do not abort reaction counts", () => {
	const row: MessageRow = {
		CHANNEL_ID: "Csynthetic",
		TS: "1714000000.000100",
		THREAD_TS: null,
		IS_PARENT: 0,
		TXT: "synthetic",
		NUM_FILES: null,
		DATA: JSON.stringify({ reactions: [null, { name: "eyes", count: 2 }] }),
	};
	const parsed = parseMessageRow(row, "2026-04-22T00:00:00.000Z");
	assert.doesNotThrow(() => buildMessageRecord(parsed));
	assert.equal(buildMessageRecord(parsed).reaction_count, 2);
});

test("epochToIso: only finite seconds produce an ISO string", () => {
	assert.equal(
		epochToIso(1_700_000_000),
		new Date(1_700_000_000 * 1000).toISOString(),
	);
	assert.equal(epochToIso(null), null);
	assert.equal(epochToIso(Number.NaN), null);
});

test("epochToIso: zero seconds is Slack's 'unset', not 1970", () => {
	assert.equal(epochToIso(0), null);
	assert.equal(epochToIso(-1), null);
});

test("toSlackTime: strips fractional seconds + trailing Z", () => {
	assert.equal(toSlackTime("2024-01-02T03:04:05.123Z"), "2024-01-02T03:04:05");
	assert.equal(toSlackTime("2024-01-02T03:04:05Z"), "2024-01-02T03:04:05");
	assert.equal(toSlackTime(null), null);
});

// ─── Record builders ───────────────────────────────────────────────────

test("buildWorkspaceRecord: prefers row TEAM_ID, then blob, then stringified ID", () => {
	const rec = buildWorkspaceRecord(
		{
			ID: 7,
			TEAM: "Eng",
			TEAM_ID: null,
			USERNAME: "alice",
			USER_ID: "U1",
			URL: "https://eng.slack.com/",
			ENTERPRISE_ID: null,
			DATA: '{"team_id":"Tblob","bot_id":"B1","domain":"eng","icon":{"image_230":"i230.png"}}',
		},
		"2026-04-22T10:00:00.000Z",
	);
	assert.equal(rec.id, "Tblob");
	assert.equal(rec.domain, "eng");
	assert.equal(rec.icon_url, "i230.png");
	assert.equal(rec.authenticated_bot_id, "B1");
});

test("buildChannelRecord: flattens topic/purpose + canvas/restriction flags from fixture (no num_members)", () => {
	const data = readFixture("channel-with-canvas.json");
	const row: ChannelRow = { id: "C100", name: "engineering", data };
	const rec = buildChannelRecord(row);
	assert.equal(rec.id, "C100");
	assert.equal(rec.name, "engineering");
	assert.equal(rec.is_general, true);
	assert.equal(rec.topic, "deploys on green");
	assert.equal(rec.topic_creator, "U123");
	// num_members must NOT appear on the entity record (moved to channel_stats).
	assert.equal("num_members" in rec, false);
	assert.equal(rec.has_canvas, true);
	assert.equal(rec.canvas_file_id, "Fcanvas1");
	assert.equal(rec.posting_restricted, true);
	assert.equal(rec.threads_restricted, false);
	assert.deepEqual(rec.shared_team_ids, ["T456"]);
});

test("buildChannelRecord: channel blob with no created epoch (e.g. legacy DM shim) → created_at null, still passes schema validation", () => {
	const row: ChannelRow = { id: "D1", name: null, data: '{"is_im":true}' };
	const rec = buildChannelRecord(row);
	assert.equal(rec.created, null);
	assert.equal(rec.created_at, null);
	assert.equal(channelsSchema.safeParse(rec).success, true);
});

// ─── buildChannelStatsRecord ──────────────────────────────────────────────

test("buildChannelStatsRecord: key is {channel_id}:{observed_on}", () => {
	const data = readFixture("channel-with-canvas.json");
	const row: ChannelRow = { id: "C100", name: "engineering", data };
	const rec = buildChannelStatsRecord(row, "2026-06-03");
	assert.equal(rec.id, "C100:2026-06-03");
	assert.equal(rec.channel_id, "C100");
	assert.equal(rec.observed_on, "2026-06-03");
});

test("buildChannelStatsRecord: carries num_members from blob", () => {
	const data = readFixture("channel-with-canvas.json");
	const row: ChannelRow = { id: "C100", name: "engineering", data };
	const rec = buildChannelStatsRecord(row, "2026-06-03");
	assert.equal(rec.num_members, 42);
});

test("buildChannelStatsRecord: same-day key is stable (idempotent)", () => {
	const data = readFixture("channel-with-canvas.json");
	const row: ChannelRow = { id: "C100", name: "engineering", data };
	const r1 = buildChannelStatsRecord(row, "2026-06-03");
	const r2 = buildChannelStatsRecord(row, "2026-06-03");
	assert.equal(r1.id, r2.id);
});

test("buildChannelStatsRecord: different-day key is distinct", () => {
	const data = readFixture("channel-with-canvas.json");
	const row: ChannelRow = { id: "C100", name: "engineering", data };
	const r1 = buildChannelStatsRecord(row, "2026-06-03");
	const r2 = buildChannelStatsRecord(row, "2026-06-04");
	assert.notEqual(r1.id, r2.id);
});

test("buildChannelStatsRecord: null blob → num_members null", () => {
	const row: ChannelRow = { id: "C200", name: "empty", data: null };
	const rec = buildChannelStatsRecord(row, "2026-06-03");
	assert.equal(rec.num_members, null);
});

test("buildChannelMembershipRecord: composite id is channel:user", () => {
	const rec = buildChannelMembershipRecord(
		{ CHANNEL_ID: "C1", USER_ID: "U1" },
		"2026-04-22T10:00:00.000Z",
	);
	assert.equal(rec.id, "C1:U1");
	assert.equal(rec.channel_id, "C1");
	assert.equal(rec.user_id, "U1");
});

test("buildUserRecord: flattens profile + role flags from fixture", () => {
	const data = readFixture("user-profile.json");
	const rec = buildUserRecord({ id: "U1", username: "alice", data });
	assert.equal(rec.id, "U1");
	assert.equal(rec.name, "alice");
	assert.equal(rec.real_name, "Alice Example");
	assert.equal(rec.email, "alice@example.com");
	assert.equal(rec.image_192_url, "https://cdn/192.png");
	assert.equal(rec.is_admin, true);
	assert.equal(rec.is_bot, false);
	assert.equal(rec.enterprise_id, "E789");
	assert.equal(rec.tz_offset, -18_000);
});

// ─── Message record + reactions + attachments ──────────────────────────

function messageRowFromFixture(): MessageRow {
	return {
		CHANNEL_ID: "C1",
		TS: "1714000000.000100",
		THREAD_TS: "1713999999.000000",
		IS_PARENT: 1,
		TXT: "hello world",
		NUM_FILES: 1,
		DATA: readFixture("message-with-reactions.json"),
	};
}

test("parseMessageRow: populates sentAt from ts, falls back on missing ts", () => {
	const parsed = parseMessageRow(
		messageRowFromFixture(),
		"2026-04-22T00:00:00.000Z",
	);
	assert.equal(parsed.channelId, "C1");
	assert.equal(parsed.messageId, "C1:1714000000.000100");
	assert.ok(parsed.sentAt.startsWith("2024-"));
	assert.equal(parsed.attachments.length, 2);

	const noTs = { ...messageRowFromFixture(), TS: "" };
	const parsedNoTs = parseMessageRow(noTs, "2026-04-22T00:00:00.000Z");
	assert.equal(parsedNoTs.sentAt, "2026-04-22T00:00:00.000Z");
});

test("buildMessageRecord: pulls counts + thread + reactions from blob", () => {
	const parsed = parseMessageRow(
		messageRowFromFixture(),
		"2026-04-22T00:00:00.000Z",
	);
	const rec = buildMessageRecord(parsed);
	assert.equal(rec.id, "C1:1714000000.000100");
	assert.equal(rec.channel_id, "C1");
	assert.equal(rec.user_id, "U123");
	assert.equal(rec.client_msg_id, "abc-def");
	assert.equal(rec.thread_ts, "1713999999.000000");
	assert.equal(rec.is_thread_parent, true);
	assert.equal(rec.reply_count, 2);
	assert.deepEqual(rec.reply_user_ids, ["U789", "UAAA"]);
	assert.equal(rec.text, "hello world");
	assert.equal(rec.has_files, true);
	assert.equal(rec.has_attachments, true);
	assert.equal(rec.attachment_count, 2);
	assert.equal(rec.has_blocks, true);
	// two emoji reactions: tada (count=2) + eyes (users=[U3] ⇒ 1) = 3
	assert.equal(rec.reaction_count, 3);
	assert.equal(rec.is_pinned, true);
	assert.deepEqual(rec.pinned_to, ["C1"]);
	assert.equal(rec.metadata_event_type, "app_posted");
	assert.equal(rec.edited_ts, "1713999991.000000");
});

function displayTextRecord(blob: unknown, text: string | null = null) {
	const row = {
		...messageRowFromFixture(),
		TXT: text,
		DATA: JSON.stringify(blob),
	};
	return buildMessageRecord(parseMessageRow(row, "2026-04-22T00:00:00.000Z"));
}

test("message display text reads Slack rich-text blocks, context and mentions in order", () => {
	const { bot } = JSON.parse(readFixture("message-display-text.json"));
	const record = displayTextRecord(bot);
	assert.equal(record.text, "");
	assert.equal(
		record.display_text,
		[
			"Deploy ready",
			"Ask <@U123> in <#C123> and open the checklist :rocket:",
			"Run tests",
			"Publish report",
			"Quality checked",
			"Review open",
			"Updated at noon",
		].join("\n"),
	);
	assert.ok(messagesSchema.safeParse(record).success);
});

test("message display text reads attachment prose, de-duplicates it and drops URL-only noise", () => {
	const { unfurl } = JSON.parse(readFixture("message-display-text.json"));
	assert.equal(
		displayTextRecord(unfurl).display_text,
		"Shared article\nA useful guide\nIt explains deployments.\nOnly readable fallback",
	);
	assert.equal(
		displayTextRecord({
			attachments: [{ fallback: "<https://example.invalid/media>" }],
		}).display_text,
		null,
	);
});

test("message display text is null when its words already appear in text", () => {
	const { duplicate } = JSON.parse(readFixture("message-display-text.json"));
	assert.equal(displayTextRecord(duplicate).display_text, null);
	assert.equal(displayTextRecord({}, "A normal message").display_text, null);
	assert.equal(
		displayTextRecord(
			{
				blocks: [
					{
						type: "section",
						text: { type: "plain_text", text: "Extra detail" },
					},
				],
			},
			"A normal message",
		).display_text,
		"Extra detail",
	);
});

test("message display text ignores top-level Slack formatting when comparing the words", () => {
	const blocks = [
		{ type: "header", text: { type: "plain_text", text: "Release ready" } },
	];
	assert.equal(
		displayTextRecord({ blocks }, "*Release ready*").display_text,
		null,
	);
});

test("message display text preserves bare rich links, is safe and truncates at a whole word", () => {
	const record = displayTextRecord({
		blocks: [
			{
				type: "rich_text",
				elements: [
					{
						type: "rich_text_section",
						elements: [
							{ type: "link", url: "https://example.invalid/detail" },
							{ type: "text", text: `\u0000 ${"whole ".repeat(900)}` },
						],
					},
				],
			},
		],
	});
	assert.equal(typeof record.display_text, "string");
	const display = String(record.display_text);
	assert.ok(display.startsWith("https://example.invalid/detail whole"));
	assert.ok(display.length <= 4000);
	assert.match(display, / whole$/);
	assert.ok(messagesSchema.safeParse(record).success);
});

test("message display text reads the blocks and fields of an attachment, markdown and tables", () => {
	const cell = (text: string) => ({ type: "raw_text", text });
	const record = displayTextRecord({
		attachments: [
			{
				fallback: "[no preview available]",
				blocks: [
					{ type: "section", text: { type: "mrkdwn", text: "Build failed" } },
				],
			},
			{
				fallback: "Unused fallback",
				fields: [{ title: "Severity", value: "High", short: true }],
			},
			{ fallback: "[no preview available]" },
		],
		blocks: [
			{ type: "markdown", text: "Weekly summary\nAll checks ran" },
			{
				type: "table",
				rows: [
					[cell("Job"), cell("Result")],
					[
						cell("Lint"),
						{
							type: "rich_text",
							elements: [
								{
									type: "rich_text_section",
									elements: [{ type: "text", text: "passed" }],
								},
							],
						},
					],
				],
			},
		],
	});
	assert.equal(
		record.display_text,
		[
			"Weekly summary",
			"All checks ran",
			"Job | Result",
			"Lint | passed",
			"Build failed",
			"Severity",
			"High",
		].join("\n"),
	);
	assert.ok(messagesSchema.safeParse(record).success);
});

function messageRecordWithReactions(reactions: unknown) {
	const row: MessageRow = {
		CHANNEL_ID: "C-invented",
		TS: "1714000000.000100",
		THREAD_TS: null,
		IS_PARENT: 0,
		TXT: "synthetic reaction test",
		NUM_FILES: null,
		DATA: JSON.stringify({ reactions }),
	};
	return buildMessageRecord(parseMessageRow(row, "2026-04-22T00:00:00.000Z"));
}

test("buildMessageRecord: null reactions do not discard the message", () => {
	const rec = messageRecordWithReactions([
		null,
		{ count: 2 },
		{ users: ["invented-a", "invented-b"] },
	]);
	assert.equal(rec.id, "C-invented:1714000000.000100");
	assert.equal(rec.text, "synthetic reaction test");
	assert.equal(rec.reaction_count, 4);
});

test("buildMessageRecord: ignores non-object reaction entries", () => {
	const rec = messageRecordWithReactions([
		false,
		true,
		7,
		"invented-reaction",
		{ count: 2 },
		{ users: ["invented-a", "invented-b"] },
	]);
	assert.equal(rec.reaction_count, 4);
});

test("buildMessageRecord: empty or non-array reactions count as zero", () => {
	for (const reactions of [undefined, null, [], {}, "invented", 7, false]) {
		assert.equal(messageRecordWithReactions(reactions).reaction_count, 0);
	}
});

test("buildMessageRecord: preserves counts, zero and users fallback", () => {
	const rec = messageRecordWithReactions([
		{ count: 3, users: ["invented-a"] },
		{ count: 0, users: ["invented-b", "invented-c"] },
		{ users: ["invented-d", "invented-e"] },
		{},
	]);
	assert.equal(rec.reaction_count, 5);
	assert.equal(messageRecordWithReactions([{ count: 0 }]).reaction_count, 0);
});

test("buildReactionRecords: expands (emoji, user) into per-user rows", () => {
	const parsed = parseMessageRow(
		messageRowFromFixture(),
		"2026-04-22T00:00:00.000Z",
	);
	const recs = buildReactionRecords(parsed);
	assert.equal(recs.length, 3);
	assert.equal(recs[0]?.id, "C1:1714000000.000100:tada:U1");
	assert.equal(recs[2]?.emoji, "eyes");
	assert.equal(recs[2]?.user_id, "U3");
});

test("buildReactionRecords: no reactions key → empty list", () => {
	const row: MessageRow = {
		CHANNEL_ID: "C1",
		TS: "1714000000.000100",
		THREAD_TS: null,
		IS_PARENT: 0,
		TXT: "hey",
		NUM_FILES: null,
		DATA: '{"user":"U1"}',
	};
	const parsed = parseMessageRow(row, "2026-04-22T00:00:00.000Z");
	assert.deepEqual(buildReactionRecords(parsed), []);
});

test("buildMessageAttachmentRecords: one per attachment, id ordered by index", () => {
	const parsed = parseMessageRow(
		messageRowFromFixture(),
		"2026-04-22T00:00:00.000Z",
	);
	const recs = buildMessageAttachmentRecords(parsed);
	assert.equal(recs.length, 2);
	assert.equal(recs[0]?.id, "C1:1714000000.000100:att:0");
	assert.equal(recs[0]?.fallback, "fb1");
	assert.equal(recs[0]?.service_name, "SN");
	assert.equal(recs[0]?.from_url, "https://ex/1");
	assert.equal(recs[1]?.id, "C1:1714000000.000100:att:1");
	assert.equal(recs[1]?.fallback, "fb2");
	assert.equal(recs[1]?.title, "t2");
});

// ─── File + canvas + channel-canvas index ──────────────────────────────

test("literal-null message and file blobs use archive columns", () => {
	const row = { ...messageRowFromFixture(), DATA: "null" };
	const message = () =>
		buildMessageRecord(parseMessageRow(row, "2026-04-22T00:00:00.000Z"));
	const file = () =>
		buildFileRecord({
			id: "F1",
			filename: "a.pdf",
			url: "https://files.slack.com/a.pdf",
			mode: "hosted",
			data: "null",
		});
	assert.doesNotThrow(message);
	assert.doesNotThrow(file);
	assert.equal(message().id, "C1:1714000000.000100");
	assert.equal(message().sent_at, tsToIso(row.TS));
	assert.equal(message().user_id, null);
	assert.equal(message().metadata_event_type, null);
	assert.equal(file().id, "F1");
	assert.equal(file().name, "a.pdf");
	assert.equal(file().mimetype, null);
	assert.equal(file().created_at, null);
});

test("buildFileRecord: flattens core file metadata", () => {
	const rec = buildFileRecord({
		id: "F1",
		filename: "a.pdf",
		url: "https://files.slack.com/a.pdf",
		mode: "hosted",
		data: '{"mimetype":"application/pdf","size":1234,"created":1700000000,"user":"U1","is_public":true}',
	});
	assert.equal(rec.id, "F1");
	assert.equal(rec.mimetype, "application/pdf");
	assert.equal(rec.size, 1234);
	assert.equal(rec.uploader_id, "U1");
	assert.equal(rec.is_public, true);
	assert.equal(rec.mode, "hosted");
	assert.equal(rec.url_private, "https://files.slack.com/a.pdf");
});

test("buildFileRecord: tombstoned file (mode=tombstone, no created epoch) → created_at null, still passes schema validation", () => {
	const rec = buildFileRecord({
		id: "F2",
		filename: null,
		url: null,
		mode: "tombstone",
		data: '{"mode":"tombstone"}',
	});
	assert.equal(rec.id, "F2");
	assert.equal(rec.mode, "tombstone");
	assert.equal(rec.created, null);
	assert.equal(rec.created_at, null);
	assert.equal(filesSchema.safeParse(rec).success, true);
});

test("buildChannelCanvasIndex: indexed by canvas file_id, skips channels without canvas", () => {
	const rows: ChannelRow[] = [
		{ id: "C1", name: "has", data: readFixture("channel-with-canvas.json") },
		{ id: "C2", name: "no-canvas", data: '{"is_channel":true}' },
	];
	const idx = buildChannelCanvasIndex(rows);
	assert.equal(idx.size, 1);
	const meta = idx.get("Fcanvas1");
	assert.equal(meta?.channel_id, "C1");
	assert.equal(meta?.is_empty, false);
	assert.equal(meta?.quip_thread_id, "Qthread123");
});

test("buildCanvasRecord: overlays channel-canvas-index metadata onto file row", () => {
	const chanRows: ChannelRow[] = [
		{ id: "C1", name: "eng", data: readFixture("channel-with-canvas.json") },
	];
	const idx = buildChannelCanvasIndex(chanRows);
	const canvas: CanvasRow = {
		id: "Fcanvas1",
		filename: "spec.canvas",
		url: "https://files.slack.com/Fcanvas1",
		mode: "quip",
		data: '{"title":"Spec","mimetype":"application/vnd.slack-docs","size":9876,"created":1700000000,"user":"U99"}',
		channel_id: null,
		message_id: 42,
	};
	const rec = buildCanvasRecord(canvas, idx);
	assert.equal(rec.id, "Fcanvas1");
	assert.equal(rec.channel_id, "C1");
	assert.equal(rec.message_id, "42");
	assert.equal(rec.title, "Spec");
	assert.equal(rec.is_empty, false);
	assert.equal(rec.quip_thread_id, "Qthread123");
	assert.equal(rec.content_markdown, null);
});

test("buildCanvasRecord: canvas blob with no created/updated epoch → created_at and updated_at null, still passes schema validation", () => {
	const canvas: CanvasRow = {
		id: "F2",
		filename: null,
		url: null,
		mode: "quip",
		data: "{}",
		channel_id: null,
		message_id: null,
	};
	const rec = buildCanvasRecord(canvas, new Map());
	assert.equal(rec.created_at, null);
	assert.equal(rec.updated_at, null);
	assert.equal(canvasesSchema.safeParse(rec).success, true);
});

// ─── Cursor + time-range helpers ──────────────────────────────────────

test("selectCommittedMaxTs: table-driven", () => {
	const cases: Array<{
		prior: string | null;
		run: string | null;
		want: string | null;
	}> = [
		{ prior: null, run: null, want: null },
		{ prior: null, run: "1714000000.000100", want: "1714000000.000100" },
		{ prior: "1700000000.000000", run: null, want: "1700000000.000000" },
		{
			prior: "1700000000.000000",
			run: "1714000000.000100",
			want: "1714000000.000100",
		},
		{
			prior: "1714000000.000100",
			run: "1700000000.000000",
			want: "1714000000.000100",
		},
	];
	for (const c of cases) {
		assert.equal(
			selectCommittedMaxTs(c.prior, c.run),
			c.want,
			`prior=${c.prior} run=${c.run}`,
		);
	}
});

test("extractMessageTimeRange: missing scope → both null; present → passthrough", () => {
	assert.deepEqual(extractMessageTimeRange(undefined), {
		timeFrom: null,
		timeTo: null,
	});
	assert.deepEqual(extractMessageTimeRange({}), {
		timeFrom: null,
		timeTo: null,
	});
	assert.deepEqual(
		extractMessageTimeRange({
			from: "2024-01-01T00:00:00",
			to: "2024-12-31T23:59:59",
		}),
		{
			timeFrom: "2024-01-01T00:00:00",
			timeTo: "2024-12-31T23:59:59",
		},
	);
});

// ─── Direct Slack Web API record builders ──────────────────────────────

test("buildStarRecord: message star builds a stable composite id and passes schema validation", () => {
	const rec = buildStarRecord({
		type: "message",
		channel: "C01",
		message: { ts: "1714032849.123456", user: "U01" },
		date_create: 1_714_032_900,
	});
	assert.equal(rec.id, "message:C01:1714032849.123456");
	assert.equal(rec.item_type, "message");
	assert.equal(rec.channel_id, "C01");
	assert.equal(rec.message_ts, "1714032849.123456");
	assert.equal(rec.target_id, "1714032849.123456");
	assert.equal(rec.user_id, "U01");
	assert.equal(rec.starred_at, epochToIso(1_714_032_900));
	assert.doesNotThrow(() => starsSchema.parse(rec));
});

test("buildStarRecord: file star uses the file id as target_id", () => {
	const rec = buildStarRecord({
		type: "file",
		channel: "C01",
		file: { id: "F01" },
		date_create: 1_700_000_000,
	});
	assert.equal(rec.file_id, "F01");
	assert.equal(rec.target_id, "F01");
	assert.doesNotThrow(() => starsSchema.parse(rec));
});

test("buildStarRecord: same input produces the same id across runs (idempotent)", () => {
	const item = {
		type: "message",
		channel: "C01",
		message: { ts: "1.1", user: "U01" },
		date_create: 1,
	};
	assert.equal(buildStarRecord(item).id, buildStarRecord(item).id);
});

test("buildUserGroupRecord: active group maps deleted=false and passes schema validation", () => {
	const rec = buildUserGroupRecord({
		id: "S01",
		handle: "eng",
		name: "Engineering",
		description: "Engineering team",
		users: ["U01", "U02"],
		prefs: { channels: ["C01"] },
		date_create: 1_700_000_000,
		date_update: 1_710_000_000,
		date_delete: 0,
	});
	assert.equal(rec.id, "S01");
	assert.deepEqual(rec.member_ids, ["U01", "U02"]);
	assert.deepEqual(rec.channel_ids, ["C01"]);
	assert.equal(rec.deleted, false);
	assert.doesNotThrow(() => userGroupsSchema.parse(rec));
});

test("buildUserGroupRecord: date_delete > 0 maps deleted=true", () => {
	const rec = buildUserGroupRecord({ id: "S02", date_delete: 1_710_000_001 });
	assert.equal(rec.deleted, true);
	assert.doesNotThrow(() => userGroupsSchema.parse(rec));
});

test("buildUserGroupRecord: missing optional fields fall back to null and still validate", () => {
	const rec = buildUserGroupRecord({ id: "S03" });
	assert.equal(rec.member_ids, null);
	assert.equal(rec.channel_ids, null);
	assert.equal(rec.deleted, null);
	assert.doesNotThrow(() => userGroupsSchema.parse(rec));
});

test("buildReminderRecord: incomplete reminder has null completed_at, passes schema validation", () => {
	const rec = buildReminderRecord({
		id: "Rm01",
		creator: "U01",
		user: "U01",
		text: "ping bob",
		time: 1_714_032_900,
	});
	assert.equal(rec.scheduled_at, epochToIso(1_714_032_900));
	assert.equal(rec.complete_ts, null);
	assert.equal(rec.completed_at, null);
	assert.doesNotThrow(() => remindersSchema.parse(rec));
});

test("buildReminderRecord: complete_ts=0 is treated as not completed (falsy)", () => {
	const rec = buildReminderRecord({ id: "Rm02", complete_ts: 0 });
	assert.equal(rec.completed_at, null);
	assert.doesNotThrow(() => remindersSchema.parse(rec));
});

test("buildReminderRecord: completed reminder derives completed_at from complete_ts", () => {
	const rec = buildReminderRecord({ id: "Rm03", complete_ts: 1_710_000_500 });
	assert.equal(rec.completed_at, epochToIso(1_710_000_500));
	assert.doesNotThrow(() => remindersSchema.parse(rec));
});

test("buildDmReadStateRecord: converts Slack ts last_read to ISO and passes schema validation", () => {
	const rec = buildDmReadStateRecord(
		{
			channelId: "D01",
			lastRead: "1714032849.123456",
			unreadCount: 2,
			unreadCountDisplay: 1,
		},
		"2026-07-10T00:00:00.000Z",
	);
	assert.equal(rec.id, "D01");
	assert.equal(rec.channel_id, "D01");
	assert.equal(rec.last_read, tsToIso("1714032849.123456"));
	assert.equal(rec.last_read_at, rec.last_read);
	assert.equal(rec.unread_count, 2);
	assert.doesNotThrow(() => dmReadStatesSchema.parse(rec));
});

test("buildDmReadStateRecord: null last_read (never-read DM) stays null, still validates", () => {
	const rec = buildDmReadStateRecord(
		{ channelId: "D02", lastRead: null, unreadCount: 0, unreadCountDisplay: 0 },
		"2026-07-10T00:00:00.000Z",
	);
	assert.equal(rec.last_read, null);
	assert.doesNotThrow(() => dmReadStatesSchema.parse(rec));
});
