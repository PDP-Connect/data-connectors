// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { isoOrNull } from "./parsers.ts";

test("Claude live drops impossible and zone-less dates but preserves valid offsets", () => {
	assert.equal(isoOrNull("2026-02-30T13:14:15Z"), null);
	assert.equal(isoOrNull("2026-02-28T13:14:15"), null);
	assert.equal(
		isoOrNull("2024-02-29T13:14:15.123456+05:30"),
		"2024-02-29T13:14:15.123456+05:30",
	);
});
