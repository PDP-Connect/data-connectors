// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Run: node --test conformance/v3/check-result.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { worse } from "./check-result.mjs";

const row = (id, verdict) => ({ role: "source-declaration", id, verdict });
const passing = ["source-declaration 4.6-3", "source-declaration 5.4-1"];

test("a run in which the recorded rules pass is not worse, and a new pass is fine", () => {
	assert.deepEqual(worse([row("4.6-3", "pass"), row("5.4-1", "pass"), row("5.8-1", "pass"), row("5.3-10", "not-run")], passing), []);
});

test("a failure is worse, whether or not the rule passed before", () => {
	assert.deepEqual(worse([row("4.6-3", "fail"), row("5.4-1", "pass"), row("5.8-1", "fail")], passing), [
		{ key: "source-declaration 4.6-3", now: "fail" },
		{ key: "source-declaration 5.8-1", now: "fail" },
	]);
});

test("a recorded rule without a pass is worse, also when the suite no longer has it", () => {
	assert.deepEqual(worse([row("4.6-3", "not-run")], passing), [
		{ key: "source-declaration 4.6-3", now: "not-run" },
		{ key: "source-declaration 5.4-1", now: "no longer in the suite" },
	]);
});
