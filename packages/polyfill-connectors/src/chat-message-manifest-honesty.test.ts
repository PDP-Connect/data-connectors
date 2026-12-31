// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { manifestFileNames, manifestPath } from "./connector-paths.ts";

interface Field {
	type?: string | string[];
	format?: string;
	x_pdpp_role?: string | undefined;
}

interface Stream {
	name: string;
	primary_key?: string[];
	cursor_field?: string;
	schema?: { properties?: Record<string, Field> };
	relationships?:
		| {
				name: string;
				stream: string;
				foreign_key: string;
				cardinality: string;
		  }[]
		| undefined;
	query?: { range_filters?: Record<string, string[]> };
}

interface Manifest {
	streams: Stream[];
}

type Gap = "parent" | "cursor" | "range" | "actor" | "primary-title";
interface Exception {
	gaps: Gap[];
	reason: string;
}

const TEXT_FIELDS = ["body", "body_text", "content", "message", "text"];
const PARENT_FIELDS = [
	"conversation_id",
	"chat_id",
	"channel_id",
	"thread_id",
	"session_id",
	"group_id",
];
const RANGE_OPERATORS = ["gte", "gt", "lte", "lt"];

// These look like messages by field names alone but are not chat messages.
const NON_CHAT: Record<string, string> = {
	"discord_browser/messages":
		"the person's own posts found by search, without the other side",
	"slack/message_attachments": "attachment card text, not a message",
	"slack_browser/message_attachments": "attachment card text, not a message",
	"x_browser/posts": "public posts and reply threads, not private chat",
	"x_browser/likes": "saved public posts, not private chat",
	"x_browser/bookmarks": "saved public posts, not private chat",
};

// Exact existing gaps, not whole-connector exemptions. A fixed gap must be
// removed here; a second missing property must be justified independently.
const KNOWN_GAPS: Record<string, Exception> = {
	"anthropic/messages": {
		gaps: ["cursor", "range"],
		reason: "full export snapshot; no incremental cursor declared",
	},
	"anthropic_live/messages": {
		gaps: ["cursor", "range"],
		reason: "conversation detail snapshot; no incremental cursor declared",
	},
	"character_ai/messages": {
		gaps: ["cursor", "range"],
		reason: "chat detail snapshot; no incremental cursor declared",
	},
	"perplexity/messages": {
		gaps: ["cursor", "range"],
		reason: "thread detail snapshot; no incremental cursor declared",
	},
	"twitter_archive/direct_messages": {
		gaps: ["parent", "actor"],
		reason:
			"the export names neither the conversation nor the sender, only ids",
	},
};

function isString(field: Field | undefined): boolean {
	const types = Array.isArray(field?.type) ? field.type : [field?.type];
	return (
		types.includes("string") &&
		types.every((t) => t === "string" || t === "null")
	);
}

function isChatCandidate(stream: Stream): boolean {
	const fields = stream.schema?.properties ?? {};
	return (
		TEXT_FIELDS.some((field) => field in fields) &&
		PARENT_FIELDS.some((field) => field in fields)
	);
}

// An id is not a name. A reader takes the name from the title of the record
// that a has_one with this id as its foreign key points at.
function hasSenderName(stream: Stream, streams: Stream[]): boolean {
	const [actor] = Object.entries(stream.schema?.properties ?? {}).find(
		([, field]) => field.x_pdpp_role === "actor",
	) ?? [""];
	const person = stream.relationships?.find(
		(relation) =>
			relation.cardinality === "has_one" && relation.foreign_key === actor,
	);
	if (!person) return !actor.endsWith("_id");
	return Object.values(
		streams.find((candidate) => candidate.name === person.stream)?.schema
			?.properties ?? {},
	).some((field) => field.x_pdpp_role === "primary-title");
}

function chatGaps(stream: Stream, streams: Stream[]): Gap[] {
	const fields = stream.schema?.properties ?? {};
	const gaps: Gap[] = [];
	const hasParent = stream.relationships?.some((relation) => {
		if (
			relation.cardinality !== "has_one" ||
			!PARENT_FIELDS.includes(relation.foreign_key) ||
			!isString(fields[relation.foreign_key])
		)
			return false;
		const target = streams.find(
			(candidate) => candidate.name === relation.stream,
		);
		const [key, ...more] = target?.primary_key ?? [];
		if (!target || target === stream || !key || more.length > 0) return false;
		return isString(target.schema?.properties?.[key]);
	});
	if (!hasParent) gaps.push("parent");
	const cursor = stream.cursor_field;
	if (
		!cursor ||
		!isString(fields[cursor]) ||
		fields[cursor]?.format !== "date-time"
	) {
		gaps.push("cursor");
	}
	if (
		!cursor ||
		!RANGE_OPERATORS.every((op) =>
			stream.query?.range_filters?.[cursor]?.includes(op),
		)
	) {
		gaps.push("range");
	}
	for (const role of ["actor", "primary-title"] as const) {
		const declared = Object.values(fields).filter(
			(field) => field.x_pdpp_role === role,
		);
		if (declared.length !== 1 || !isString(declared[0])) gaps.push(role);
	}
	if (!gaps.includes("actor") && !hasSenderName(stream, streams))
		gaps.push("actor");
	return gaps;
}

function assertExactGaps(
	observed: Record<string, Gap[]>,
	expected: Record<string, Exception>,
): void {
	assert.deepEqual(
		observed,
		Object.fromEntries(
			Object.entries(expected).map(([id, entry]) => [id, entry.gaps]),
		),
		"chat manifest gaps changed: fix a new gap or remove a stale exception",
	);
}

test("shipped chat message streams declare parent, cursor, ranges and presentation roles or name exact gaps", () => {
	const observed: Record<string, Gap[]> = {};
	const excluded: string[] = [];
	let checked = 0;
	for (const file of manifestFileNames()) {
		const key = file.slice(0, -".json".length);
		const { streams } = JSON.parse(
			readFileSync(manifestPath(key), "utf8"),
		) as Manifest;
		for (const stream of streams) {
			if (!isChatCandidate(stream)) continue;
			const id = `${key}/${stream.name}`;
			if (Object.hasOwn(NON_CHAT, id)) {
				excluded.push(id);
				continue;
			}
			checked += 1;
			const gaps = chatGaps(stream, streams);
			if (gaps.length) observed[id] = gaps;
		}
	}
	assert.ok(checked > 0, "chat stream scan must not be vacuous");
	assert.deepEqual(
		excluded.sort(),
		Object.keys(NON_CHAT).sort(),
		"stale non-chat exclusion",
	);
	for (const entry of Object.values(KNOWN_GAPS))
		assert.ok(entry.reason.length > 0);
	assertExactGaps(observed, KNOWN_GAPS);
});

test("an exception does not excuse a fixed gap or an unrelated new gap", () => {
	const expected: Record<string, Exception> = {
		"synthetic/messages": { gaps: ["actor"], reason: "synthetic fixture" },
	};
	assert.throws(() => assertExactGaps({}, expected), /stale exception/);
	assert.throws(
		() =>
			assertExactGaps({ "synthetic/messages": ["actor", "parent"] }, expected),
		/new gap/,
	);
	assert.doesNotThrow(() =>
		assertExactGaps({ "synthetic/messages": ["actor"] }, expected),
	);
});

test("a sender id counts only when it leads to a record with a title", () => {
	const message: Stream = {
		name: "messages",
		cursor_field: "sent_at",
		schema: {
			properties: {
				channel_id: { type: "string" },
				user_id: { type: "string", x_pdpp_role: "actor" },
				sent_at: { type: "string", format: "date-time" },
				text: { type: "string", x_pdpp_role: "primary-title" },
			},
		},
		relationships: [
			{
				name: "channel",
				stream: "channels",
				foreign_key: "channel_id",
				cardinality: "has_one",
			},
			{
				name: "author",
				stream: "users",
				foreign_key: "user_id",
				cardinality: "has_one",
			},
		],
		query: { range_filters: { sent_at: RANGE_OPERATORS } },
	};
	const named = (name: string, role?: string): Stream => ({
		name,
		primary_key: ["id"],
		schema: {
			properties: {
				id: { type: "string" },
				name: { type: "string", x_pdpp_role: role },
			},
		},
	});
	const channels = named("channels", "primary-title");
	assert.deepEqual(
		chatGaps(message, [message, channels, named("users", "primary-title")]),
		[],
	);
	assert.deepEqual(chatGaps(message, [message, channels, named("users")]), [
		"actor",
	]);
	assert.deepEqual(
		chatGaps(
			{ ...message, relationships: message.relationships?.slice(0, 1) },
			[message, channels],
		),
		["actor"],
	);
});

test("WhatsApp's sender id, which no field name gives away, leads to the contact", () => {
	const { streams } = JSON.parse(
		readFileSync(manifestPath("whatsapp_web"), "utf8"),
	) as Manifest;
	const messages = streams.find((stream) => stream.name === "messages");
	assert.equal(messages?.schema?.properties?.author?.x_pdpp_role, "actor");
	assert.ok(
		messages?.relationships?.some(
			(relation) =>
				relation.cardinality === "has_one" &&
				relation.foreign_key === "author" &&
				relation.stream === "contacts",
		),
	);
});
