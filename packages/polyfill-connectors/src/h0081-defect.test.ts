// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { declaredNoHttpExemption } from "../scripts/conformance-readiness.ts";

test("an empty conformance block does not borrow the following comment as a reason", () => {
	assert.equal(
		declaredNoHttpExemption(
			"/* @conformance-no-http */ // Copyright\nexport {};",
		),
		undefined,
	);
});
test("a block reason ends where that comment ends", () => {
	assert.equal(
		declaredNoHttpExemption(
			"/* @conformance-no-http Reads from disk. */ // Copyright\nexport {};",
		),
		"Reads from disk.",
	);
});
test("line comments retain their stated text", () => {
	assert.equal(
		declaredNoHttpExemption(
			"// @conformance-no-http Reads from disk.\nexport {};",
		),
		"Reads from disk.",
	);
});
