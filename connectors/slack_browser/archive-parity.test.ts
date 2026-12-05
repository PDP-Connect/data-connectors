// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// archive-records.ts and the record schemas in schemas.ts are copies of the
// archive profile's (connectors/slack). Both profiles must produce and accept
// the same records for the same Slack object, so these tests hold the copies
// to the originals. Importing the archive profile here is fine: tests are not
// artifact inputs.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { z } from "zod";
import * as archive from "../slack/parsers.ts";
import * as archiveSchemas from "../slack/schemas.ts";
import * as copy from "./archive-records.ts";
import { SCHEMAS } from "./schemas.ts";
import { fixture } from "./test-support.ts";

type Obj = Record<string, unknown>;

const HISTORY_FIXTURES = [
	"conversations.history-C0123456789-p1",
	"conversations.history-C0123456789-p2",
	"conversations.history-C0123456789-threads",
	"conversations.history-C0987654321-p1",
	"conversations.history-C0555555555-p1",
	"conversations.history-C0777777777-p1",
	"conversations.history-D0123456789-p1",
	"conversations.replies-C0123456789-1788000000.000600",
	"conversations.replies-C0123456789-1790400000.000100",
];

function list(name: string, key: string): Obj[] {
	const value = (fixture(name) as Obj)[key];
	return Array.isArray(value) ? (value as Obj[]) : [];
}

const messages = HISTORY_FIXTURES.flatMap((name) => list(name, "messages"));
const users = list("users.list", "members");
const conversations = list("users.conversations", "channels");
const files = messages.flatMap((m) =>
	Array.isArray(m.files) ? (m.files as Obj[]) : [],
);
const team = (fixture("team.info") as Obj).team as Obj;

// Shapes the fixtures do not cover: no blob, an unreadable blob, zero times.
const EDGE_BLOBS: Array<string | null> = [
	null,
	"{not json",
	JSON.stringify({ created: 0, ts: "0", reactions: [{ name: "x" }] }),
];

test("fixtures cover every builder the copy carries", () => {
	assert.ok(messages.length > 5);
	assert.ok(users.length > 0);
	assert.ok(conversations.length > 0);
	assert.ok(files.length > 0);
	assert.ok(team);
});

test("message builders match the archive profile's", () => {
	const rows = [
		...messages.map((m) => ({
			CHANNEL_ID: "C0123456789",
			DATA: JSON.stringify(m),
			IS_PARENT: m.reply_count ? 1 : 0,
			NUM_FILES: Array.isArray(m.files) ? m.files.length : null,
			THREAD_TS: (m.thread_ts as string | undefined) ?? null,
			TS: String(m.ts),
			TXT: (m.text as string | undefined) ?? null,
		})),
		...EDGE_BLOBS.map((DATA) => ({
			CHANNEL_ID: "C0123456789",
			DATA,
			IS_PARENT: null,
			NUM_FILES: null,
			THREAD_TS: null,
			TS: "not-a-ts",
			TXT: null,
		})),
	];
	for (const row of rows) {
		const a = archive.parseMessageRow(row, "2026-01-01T00:00:00.000Z");
		const b = copy.parseMessageRow(row, "2026-01-01T00:00:00.000Z");
		assert.deepEqual(b, a);
		assert.deepEqual(copy.buildMessageRecord(b), archive.buildMessageRecord(a));
		assert.deepEqual(
			copy.buildReactionRecords(b),
			archive.buildReactionRecords(a),
		);
		assert.deepEqual(
			copy.buildMessageAttachmentRecords(b),
			archive.buildMessageAttachmentRecords(a),
		);
	}
});

test("channel, user, file and workspace builders match the archive profile's", () => {
	const blobs = (objects: Obj[]) => [
		...objects.map((o) => JSON.stringify(o)),
		...EDGE_BLOBS,
	];
	for (const data of blobs(conversations)) {
		const row = { data, id: "C0123456789", name: null };
		assert.deepEqual(
			copy.buildChannelRecord(row),
			archive.buildChannelRecord(row),
		);
	}
	for (const data of blobs(users)) {
		const row = { data, id: "U0123456789", username: "someone" };
		assert.deepEqual(copy.buildUserRecord(row), archive.buildUserRecord(row));
	}
	for (const data of blobs(files)) {
		const row = {
			data,
			filename: null,
			id: "F0123456789",
			mode: null,
			url: "https://files.example/x",
		};
		assert.deepEqual(copy.buildFileRecord(row), archive.buildFileRecord(row));
	}
	for (const data of blobs([team])) {
		const row = {
			DATA: data,
			ENTERPRISE_ID: null,
			ID: 0,
			TEAM: null,
			TEAM_ID: null,
			URL: null,
			USER_ID: null,
			USERNAME: null,
		};
		assert.deepEqual(
			copy.buildWorkspaceRecord(row, ""),
			archive.buildWorkspaceRecord(row, ""),
		);
	}
	for (const sec of [undefined, null, 0, -1, Number.NaN, 1_790_553_600]) {
		assert.equal(copy.epochToIso(sec), archive.epochToIso(sec));
	}
});

// Every value a field is probed with: the schemas must agree on each.
const PROBES: unknown[] = [
	null,
	undefined,
	"",
	"x",
	"C0123456789",
	"c0123456789",
	"1790450000.000200",
	"2026-09-26T19:13:20.000Z",
	"2026-09-26",
	"a\u0000b",
	"x".repeat(301),
	0,
	-1,
	1.5,
	1_790_553_600,
	true,
	false,
	[],
	["U0123456789"],
	[1],
	{},
];

test("record schemas describe the same records as the archive profile's", () => {
	for (const [stream, schema] of Object.entries(SCHEMAS)) {
		const original = archiveSchemas.SCHEMAS[stream];
		assert.ok(original, stream);
		assert.deepEqual(
			z.toJSONSchema(schema, { unrepresentable: "any" }),
			z.toJSONSchema(original, { unrepresentable: "any" }),
			stream,
		);
	}
});

// Behaviour tests only reach what the fixtures exercise, so also hold each
// copied declaration to the archive profile's text.
test("each declaration in archive-records.ts is the archive profile's, verbatim", async () => {
	const read = (path: string) =>
		readFile(new URL(path, import.meta.url), "utf8");
	const [copied, parsers, types] = await Promise.all([
		read("./archive-records.ts"),
		read("../slack/parsers.ts"),
		read("../slack/types.ts"),
	]);
	const declarations = copied
		.split(/\n(?=(?:\/\*\*[\s\S]*?\*\/\n)?(?:export )?(?:function|interface|const) )/u)
		.slice(1)
		// Drop this file's own section rulers.
		.map((chunk) => chunk.replace(/\n\/\/ ─── [^\n]*\n*$/u, "").trimEnd());
	assert.ok(declarations.length >= 20, String(declarations.length));
	const missing = declarations
		.filter((text) => !(parsers.includes(text) || types.includes(text)))
		.map((text) => text.split("\n").find((line) => !line.startsWith(" *")));
	assert.deepEqual(missing, []);
});

test("record schemas accept and reject what the archive profile's do", () => {
	const archiveSchemaFor = archiveSchemas.SCHEMAS;
	assert.deepEqual(
		Object.keys(SCHEMAS).filter((stream) => !(stream in archiveSchemaFor)),
		[],
	);
	for (const [stream, schema] of Object.entries(SCHEMAS)) {
		const original = archiveSchemaFor[stream] as z.ZodObject;
		const shape = (schema as z.ZodObject).shape;
		assert.deepEqual(Object.keys(shape), Object.keys(original.shape), stream);
		// Start from a record the archive schema accepts, then move one field.
		const base = Object.fromEntries(
			Object.keys(shape).map((field) => {
				const accepted = PROBES.find(
					(value) =>
						original.shape[field]?.safeParse(value).success === true,
				);
				return [field, accepted];
			}),
		);
		for (const field of Object.keys(shape)) {
			for (const value of PROBES) {
				const record = { ...base, [field]: value };
				assert.equal(
					schema.safeParse(record).success,
					original.safeParse(record).success,
					`${stream}.${field} = ${JSON.stringify(value)}`,
				);
			}
		}
	}
});
