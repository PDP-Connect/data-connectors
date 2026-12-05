// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMessageRow, tsToIso } from "./parsers.ts";

test("Slack timestamps require a full decimal token", () => {
	for (const invalid of [
		"1714000000.000100junk",
		"1714000000.1.2",
		"1e9",
		"1714000000\n",
	]) {
		assert.equal(tsToIso(invalid), null, JSON.stringify(invalid));
	}
	assert.equal(tsToIso("1714000000.000100"), "2024-04-24T23:06:40.000Z");
	assert.equal(tsToIso("1714000000"), "2024-04-24T23:06:40.000Z");
});

test("a malformed Slack row timestamp keeps the supplied sent-at fallback", () => {
	const fallback = "2026-04-22T00:00:00.000Z";
	const row = parseMessageRow(
		{
			CHANNEL_ID: "C1",
			TS: "1714000000.000100junk",
			THREAD_TS: "",
			IS_PARENT: 1,
			TXT: "fixture",
			NUM_FILES: 0,
			DATA: "{}",
		},
		fallback,
	);
	assert.equal(row.sentAt, fallback);
});
