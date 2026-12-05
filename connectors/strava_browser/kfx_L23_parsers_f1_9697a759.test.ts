// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { normalizeStartTime } from "./parsers.ts";

test("rejects calendar rollover in zoned activity dates", () => {
	assert.equal(normalizeStartTime("2023-02-30T06:30:00Z"), null);
	assert.equal(normalizeStartTime("2024-04-31T12:00:00-05:00"), null);
	assert.equal(normalizeStartTime("1900-02-29T02:30:00+0530"), null);
});

test("accepts leap day and legitimate offset crossing to a different UTC day", () => {
	assert.equal(
		normalizeStartTime("2000-02-29T00:30:00+0200"),
		"2000-02-28T22:30:00Z",
	);
	assert.equal(
		normalizeStartTime("2024-02-29T23:45:00-03:00"),
		"2024-03-01T02:45:00Z",
	);
});
