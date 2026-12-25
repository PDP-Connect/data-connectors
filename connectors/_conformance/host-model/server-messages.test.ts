// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { HOSTS, server } from "./hosts.ts";
import { ServerMessages } from "./server-messages.ts";

const COUNTS = {
	type: "DETAIL_COVERAGE",
	reference_only: true,
	stream: "notes",
	state_stream: "notes",
	required_keys: ["a"],
	hydrated_keys: ["a"],
};
const PART = {
	boundary: "days",
	considered: 3,
	covered: 2,
	owner: "runtime",
	remaining: true,
	slice_start: 0,
	slice_end: 2,
};
const GAP = {
	type: "DETAIL_GAP",
	stream: "notes",
	record_key: "a",
	status: "pending",
	reason: "temporary_unavailable",
	retryable: true,
	detail_locator: {},
};
const SUMS = {
	type: "STREAM_EVIDENCE",
	reference_only: true,
	stream: "marks",
	considered: 1,
	outcomes: { emitted: 1, unchanged: 0, gapped: 0, unaccounted: 0 },
};
const NOTICE = { type: "SKIP_RESULT", stream: "notes", reason: "x" };

/** What a host decides about one message, in a form that no type has checked. */
const send = (host: (typeof HOSTS)[number], ...messages: object[]) =>
	host.decide({
		messages: messages as EmittedMessage[],
		done: { status: "succeeded", threw: false },
		fullRefresh: false,
		knownGaps: [],
		manifest: [
			{ name: "notes" },
			{ name: "files", parent_streams: ["notes"] },
			{ name: "marks", state_stream: "notes" },
		],
		requested: new Map(
			["notes", "files", "marks"].map((name) => [name, { name }]),
		),
		withheldAtOrAfterUntil: new Set(),
	});

const GOOD: Record<string, object> = {
	"a place": { type: "STATE", stream: "notes", cursor: { at: 1 } },
	"a coverage report": COUNTS,
	"one of a second list": { ...COUNTS, stream: "files" },
	"a notice": {
		...NOTICE,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
	},
	"a notice with the part that was read": { ...NOTICE, continuation: PART },
	"a notice with a time range and items": {
		...NOTICE,
		resource_ids: ["a"],
		time_range: { since: "2026-01-01", until: null },
	},
	"a notice for all lists": { type: "SKIP_RESULT", reason: "x" },
};
const BAD: Record<string, object> = {
	"a place that is not an object": {
		type: "STATE",
		stream: "notes",
		cursor: "1",
	},
	"a place of a list that was not asked for": {
		type: "STATE",
		stream: "other",
		cursor: {},
	},
	"a report without reference_only": { ...COUNTS, reference_only: undefined },
	"a report without keys": { ...COUNTS, required_keys: undefined },
	"a key twice": { ...COUNTS, required_keys: ["a", "a"] },
	"a key that is not required": { ...COUNTS, hydrated_keys: ["b"] },
	"a key in two sets": { ...COUNTS, gap_keys: ["a"] },
	"a report for a list that only follows another": {
		...COUNTS,
		stream: "marks",
	},
	"a report under a wrong parent": {
		...COUNTS,
		stream: "files",
		state_stream: "files",
	},
	"an unknown action": { ...NOTICE, recovery_hint: { action: "again" } },
	"an empty reason": { ...NOTICE, reason: "" },
	"a notice with an empty item": { ...NOTICE, resources: [""] },
	"a notice with a time range that is no object": {
		...NOTICE,
		time_range: "2026",
	},
	"a gap of an unknown kind": { ...GAP, reason: "odd" },
	"a gap without its state": { ...GAP, status: undefined },
	"a gap whose place is no object": { ...GAP, detail_locator: "here" },
	"a filled gap without reference_only": {
		type: "DETAIL_GAP_RECOVERED",
		stream: "notes",
		gap_id: "1",
	},
	"a tried gap without its lease": {
		type: "DETAIL_GAP_ATTEMPTED",
		reference_only: true,
		stream: "notes",
		gap_id: "1",
	},
	"sums for a list that has its own place": { ...SUMS, stream: "notes" },
	"sums that do not add up": { ...SUMS, considered: 5 },
	"a line about a list that was not asked for": {
		type: "PROGRESS",
		stream: "other",
		message: "x",
	},
	"a part that is not a count": {
		...NOTICE,
		continuation: { ...PART, covered: -1 },
	},
};

for (const [name, message] of Object.entries(GOOD))
	test(`every host takes ${name}`, () => {
		for (const host of HOSTS) {
			// The phone has no notice for all lists: it needs the name of one.
			if (host.name === "phone" && !("stream" in message)) continue;
			assert.doesNotThrow(() => send(host, message));
		}
	});

for (const [name, message] of Object.entries(BAD))
	test(`the server refuses ${name}`, () => {
		assert.throws(() => send(server, message), /The server refuses the sync/);
	});

test("the server refuses a second report or sums for the same list", () => {
	for (const message of [COUNTS, SUMS]) {
		assert.doesNotThrow(() => send(server, message));
		assert.throws(() => send(server, message, message), /duplicate/);
	}
	assert.doesNotThrow(() =>
		send(server, COUNTS, { ...COUNTS, stream: "files" }),
	);
});

test("every message about a list that was not asked for ends the sync", () => {
	const row = { stream: "notes", key: "a", data: { id: "a" }, emitted_at: "" };
	for (const [name, message] of Object.entries({
		...GOOD,
		"a row": { ...row, type: "RECORD" },
		"a file": { ...row, type: "BLOB" },
	})) {
		const about = message as EmittedMessage & { stream?: string };
		if (!about.stream) continue;
		const manifest = [
			{ name: "notes" },
			{ name: "files", parent_streams: ["notes"] },
			{ name: "marks", state_stream: "notes" },
		];
		const all = manifest.map((list) => list.name);
		const others = all.filter((list) => list !== about.stream);
		assert.doesNotThrow(() => new ServerMessages(manifest, all).check(about));
		assert.throws(
			() => new ServerMessages(manifest, others).check(about),
			/The server refuses the sync/,
			name,
		);
	}
});

test("a progress line has a text, and no count below zero", () => {
	const line = (fields: object) => () =>
		new ServerMessages([], []).check({
			type: "PROGRESS",
			...fields,
		} as EmittedMessage);
	assert.doesNotThrow(line({ message: "Reading", count: 0 }));
	assert.throws(line({ message: " " }), /PROGRESS.message/);
	assert.throws(line({ message: "Reading", total: -1 }), /PROGRESS.total/);
});
