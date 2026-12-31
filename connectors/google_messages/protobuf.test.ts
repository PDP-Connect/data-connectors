// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { encode, Message, WireError } from "./protobuf.ts";

test("writes numbers, text, bytes, nested and repeated fields", () => {
	const bytes = encode({
		1: 150,
		2: "é",
		3: { 1: 1_700_000_000_000_000 },
		4: [Uint8Array.of(1), Uint8Array.of(2)],
		5: undefined,
	});
	const read = Message.decode(bytes);
	assert.equal(read.int(1), 150);
	assert.equal(read.text(2), "é");
	assert.equal(read.message(3).int(1), 1_700_000_000_000_000);
	assert.deepEqual(
		read.repeated(4).map((value) => [...value]),
		[[1], [2]],
	);
	assert.equal(read.has(5), false);
	assert.deepEqual([...encode({ 1: 150 })], [0x08, 0x96, 0x01]);
});

test("reads an absent field as the format's default", () => {
	const read = Message.decode(new Uint8Array());
	assert.equal(read.int(1), 0);
	assert.equal(read.flag(1), false);
	assert.equal(read.text(1), null);
	assert.equal(read.bytes(1), null);
	assert.equal(read.message(1).int(2), 0);
	assert.deepEqual(read.texts(1), []);
});

test("skips fixed-width fields, keeps the last value and reads negatives", () => {
	const read = Message.decode(
		Uint8Array.from([
			0x08, 1, 0x08, 2, 0x15, 1, 0, 0, 0, 0x19, 1, 0, 0, 0, 0, 0, 0, 0, 0x20,
			0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1,
		]),
	);
	assert.equal(read.int(1), 2);
	assert.equal(read.int(2), 1);
	assert.equal(read.int(3), 1);
	assert.equal(read.int(4), -1);
});

test("refuses bytes that are not one whole message", () => {
	for (const bytes of [
		[0x0a, 5, 1],
		[0x08],
		[0x00, 1],
		[0x0b],
		[0x08, ...new Array(11).fill(0x80)],
	]) {
		assert.throws(() => Message.decode(Uint8Array.from(bytes)), WireError);
	}
});
