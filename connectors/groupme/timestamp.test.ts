// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import * as connector from "./index.ts";

// The pre-fix functions were private. Exercise that exact source in the red
// phase rather than failing because a new export is missing.
async function baselineFunctions() {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const start = source.indexOf("function convertTimestamp(");
	const end = source.indexOf("\ninterface NormalizedAttachment", start);
	assert(start >= 0 && end > start);
	const declarations = "";
	const js = stripTypeScriptTypes(
		declarations +
			"\n" +
			source.slice(start, end) +
			"\nexport { convertTimestamp, convertOptionalTimestamp };",
	);
	return import("data:text/javascript," + encodeURIComponent(js));
}
const { convertTimestamp, convertOptionalTimestamp } =
	"convertTimestamp" in connector ? connector : await baselineFunctions();

test("GroupMe timestamps reject unrepresentable values without a RangeError", () => {
	for (const raw of [
		8.64e12 + 1,
		1e15,
		0,
		-1,
		NaN,
		Infinity,
		null,
		undefined,
	]) {
		assert.throws(() => convertTimestamp(raw, "fixture"), {
			name: "Error",
			message: "groupme_missing_timestamp: fixture",
		});
		assert.equal(convertOptionalTimestamp(raw), null);
	}
	assert.equal(convertTimestamp(8.64e12), "+275760-09-13T00:00:00.000Z");
	assert.equal(
		convertOptionalTimestamp(1_700_000_000),
		"2023-11-14T22:13:20.000Z",
	);
});
