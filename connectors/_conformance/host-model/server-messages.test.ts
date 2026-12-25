// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { HOSTS, server } from "./hosts.ts";
import { checkProgress } from "./server-messages.ts";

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
const NOTICE = { type: "SKIP_RESULT", stream: "notes", reason: "x" };

/** What a host decides about one message, in a form that no type has checked. */
const send = (host: (typeof HOSTS)[number], message: object) =>
	host.decide({
		messages: [message as EmittedMessage],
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

test("a progress line has a text, and no count below zero", () => {
	assert.doesNotThrow(() => checkProgress({ message: "Reading", count: 0 }));
	assert.throws(() => checkProgress({ message: " " }), /PROGRESS.message/);
	assert.throws(
		() => checkProgress({ message: "Reading", total: -1 }),
		/PROGRESS.total/,
	);
});
