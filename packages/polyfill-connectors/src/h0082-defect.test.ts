// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	checkSharedHelpers,
	checkVersion,
} from "../scripts/conformance-readiness.ts";

test("reports an unreadable base without treating a missing connector as unknown", () => {
	const manifest = { version: "0.1.0" };
	assert.equal(checkVersion(manifest, undefined)?.verdict, "UNKNOWN");
	assert.equal(checkVersion(manifest, null)?.verdict, "PASS");
	assert.equal(checkVersion(manifest, "0.0.9"), null);
});

test("a thrown rate-limit message requires retry configuration", () => {
	const source =
		'runConnector({ collect() { throw new Error("rate-limit reached"); } });';
	assert.notEqual(checkSharedHelpers(source, {}).verdict, "PASS");
	assert.equal(
		checkSharedHelpers(
			source.replace("collect()", "retryablePattern: /rate-limit/, collect()"),
			{},
		).verdict,
		"PASS",
	);
});
