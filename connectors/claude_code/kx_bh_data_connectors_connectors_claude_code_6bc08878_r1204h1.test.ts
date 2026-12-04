// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { parseFrontmatter } from "./parsers.ts";

test("Claude Code keeps the rest of a literal description after a whitespace-only line", () => {
	const parsed = parseFrontmatter(
		[
			"---",
			"description: |",
			"  first paragraph",
			"  ",
			"  second paragraph",
			"name: ordinary",
			"---",
			"body",
		].join("\n"),
	);
	assert.equal(
		parsed.frontmatter.description,
		"first paragraph\n\nsecond paragraph",
	);
	assert.equal(parsed.frontmatter.name, "ordinary");
	assert.equal(parsed.body, "body");
});
