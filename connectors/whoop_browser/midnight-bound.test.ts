// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { toInstant } from "./parsers.ts";

test("WHOOP won't roll a malformed 24:00 instant into the next day", () => {
	assert.equal(toInstant("2026-01-01T24:00:00Z"), null);
	assert.equal(
		toInstant("2026-01-01T23:59:59+0000"),
		"2026-01-01T23:59:59.000Z",
	);
});
