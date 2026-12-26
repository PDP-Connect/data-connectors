// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { readAttributedBody } from "./attributed-body.ts";
import { attributedBodyOf } from "./fixtures.ts";

test("the text of an attributed body is read, short, long and with emoji", () => {
	for (const text of [
		"",
		"See you at 7",
		"\u{1F44D} caf\u00e9 \ufffc",
		"x".repeat(127),
		"x".repeat(128),
		"long message ".repeat(400),
	])
		assert.equal(readAttributedBody(attributedBodyOf(text)), text);
});

test("a body that is cut off or is another format has no text", () => {
	const body = attributedBodyOf("See you at 7");
	assert.equal(readAttributedBody(body.subarray(0, body.length - 12)), null);
	assert.equal(readAttributedBody(Buffer.from("bplist00")), null);
	assert.equal(readAttributedBody(Buffer.alloc(0)), null);
	const broken = Buffer.from(body);
	broken[broken.indexOf("See you")] = 0xff;
	assert.equal(readAttributedBody(broken), null);
});
