// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseIcsWithStatus } from "./parsers.ts";

test("parseIcsWithStatus keeps readable events without certifying a truncated calendar", () => {
	const truncated = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//PDPP//Synthetic calendar//EN",
		"BEGIN:VEVENT",
		"UID:fixture-event",
		"DTSTART:20261201T090000Z",
		"SUMMARY:Example event",
		"END:VEVENT",
	].join("\r\n");
	const complete = `${truncated}\r\nEND:VCALENDAR\r\n`;
	const partial = parseIcsWithStatus(truncated, "Fixture");
	const healthy = parseIcsWithStatus(complete, "Fixture");
	assert.equal(healthy.incomplete, false);
	assert.equal(healthy.events.length, 1);
	assert.deepEqual(partial.events, healthy.events);
	assert.equal(partial.incomplete, true);

	const secondTruncated = truncated.replace("fixture-event", "second-fixture");
	const concatenated = parseIcsWithStatus(complete + secondTruncated, "Fixture");
	assert.deepEqual(
		concatenated.events.map((event) => event.uid),
		["fixture-event", "second-fixture"],
	);
	assert.equal(concatenated.incomplete, true);
});
