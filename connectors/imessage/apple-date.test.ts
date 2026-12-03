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
	const start = source.indexOf("function appleDateToIso(");
	const end = source.indexOf("\n// Returns true", start);
	assert(start >= 0 && end > start);
	const declarations = source
		.split("\n")
		.filter((line) =>
			/^const (APPLE_EPOCH_SEC|APPLE_NANOS_THRESHOLD|APPLE_NANOS_DIVISOR|MS_PER_SEC) =/.test(
				line,
			),
		)
		.join("\n");
	const js = stripTypeScriptTypes(
		declarations +
			"\n" +
			source.slice(start, end) +
			"\nexport { appleDateToIso };",
	);
	return import("data:text/javascript," + encodeURIComponent(js));
}
const { appleDateToIso } =
	"appleDateToIso" in connector ? connector : await baselineFunctions();

test("Apple dates outside the representable range remain null", () => {
	for (const input of [1e22, -1e22, 0, null, undefined, NaN, Infinity]) {
		assert.equal(appleDateToIso(input), null);
	}
	assert.equal(appleDateToIso(1), "2001-01-01T00:00:01.000Z");
	assert.equal(appleDateToIso(60e9), "2001-01-01T00:01:00.000Z");
	const limitSeconds = 8_640_000_000_000 - 978_307_200;
	assert.equal(typeof appleDateToIso((limitSeconds - 1) * 1e9), "string");
	assert.equal(appleDateToIso((limitSeconds + 1) * 1e9), null);
});
