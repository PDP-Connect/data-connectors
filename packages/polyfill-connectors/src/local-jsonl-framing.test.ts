// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalJsonlFramer } from "./local-jsonl-framing.ts";

test("framing work grows linearly with the length of a line", () => {
	const chunk = Buffer.alloc(128, 0x78);
	function measure(count: number) {
		const framer = new LocalJsonlFramer();
		const lines: Buffer[] = [];
		const originalIndexOf = Buffer.prototype.indexOf;
		const originalConcat = Buffer.concat;
		let searched = 0;
		let joined = 0;
		// Count the bytes in the search and copy ranges, not elapsed time.
		Buffer.prototype.indexOf = function (
			this: Buffer,
			value: string | number | Uint8Array,
			offset = 0,
			encoding?: BufferEncoding,
		) {
			const found = originalIndexOf.call(this, value, offset, encoding);
			if (value === 0x0a) {
				searched += found < 0 ? this.length - offset : found - offset + 1;
			}
			return found;
		};
		Buffer.concat = (list, totalLength) => {
			joined += list.reduce((sum, part) => sum + part.length, 0);
			return originalConcat(list, totalLength);
		};
		try {
			for (let i = 0; i < count; i++) {
				lines.push(...framer.push(chunk));
			}
			lines.push(...framer.push(Buffer.from("\n")));
		} finally {
			Buffer.prototype.indexOf = originalIndexOf;
			Buffer.concat = originalConcat;
		}
		assert.equal(lines.length, 1);
		assert.deepEqual(
			lines[0],
			Buffer.from("x".repeat(count * chunk.length) + "\n"),
		);
		assert.equal(framer.incomplete(), undefined);
		return { searched, joined };
	}
	const small = measure(128);
	const large = measure(256);
	assert.ok(
		large.searched <= small.searched * 2.5,
		`doubling search work: ${small.searched} -> ${large.searched}`,
	);
	assert.ok(
		large.joined <= small.joined * 2.5,
		`doubling join work: ${small.joined} -> ${large.joined}`,
	);
	assert.equal(large.searched, 256 * chunk.length + 1);
	assert.equal(large.joined, 256 * chunk.length + 1);
});

test("LF at either side of a 64 KiB piece boundary", () => {
	const pieceBytes = 64 * 1024;
	const framer = new LocalJsonlFramer();
	const a = Buffer.alloc(pieceBytes, 0x61);
	a[a.length - 1] = 0x0a;
	const b = Buffer.alloc(pieceBytes, 0x62);
	assert.deepEqual([...framer.push(a)], [a]);
	assert.deepEqual([...framer.push(b)], []);
	assert.deepEqual(
		[...framer.push(Buffer.from("\n\n"))],
		[Buffer.from("b".repeat(pieceBytes) + "\n"), Buffer.from("\n")],
	);
	assert.equal(framer.incomplete(), undefined);
});

test("many lines in one piece and the unfinished line's exact bytes", () => {
	const framer = new LocalJsonlFramer();
	const expected = Array.from({ length: 4096 }, (_, n) =>
		Buffer.from(`line-${n}\n`),
	);
	const tail = Buffer.from("unfinished-é\r");
	const piece = Buffer.concat([...expected, tail.subarray(0, tail.length - 2)]);
	assert.deepEqual([...framer.push(piece)], expected);
	assert.deepEqual([...framer.push(tail.subarray(tail.length - 2))], []);
	assert.deepEqual(framer.incomplete(), tail);
});
