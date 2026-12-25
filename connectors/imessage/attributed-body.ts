// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Newer macOS versions leave `message.text` empty and keep the text only in
// `message.attributedBody`: an NSAttributedString in Apple's "typedstream"
// archive format. Apple does not document the format. Open-source readers
// agree on the part used here: the archive starts with the string itself, as
// the type "+" (bytes), a length and that many bytes of UTF-8. The formatting
// comes after it and is not read.

const SIGNATURE = Buffer.from("streamtyped", "latin1");
// "A new type description of length 1": "+".
const BYTES_TYPE = Buffer.from([0x84, 0x01, 0x2b]);
const LENGTH_IS_INT16 = 0x81;
const LENGTH_IS_INT32 = 0x82;
const END_OF_OBJECT = 0x86;

/** The text of an `attributedBody`, or null when it cannot be read. */
export function readAttributedBody(body: Uint8Array): string | null {
	const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	const signature = bytes.indexOf(SIGNATURE);
	const type = bytes.indexOf(BYTES_TYPE);
	if (signature < 0 || signature > 2 || type < signature) return null;
	let at = type + BYTES_TYPE.length;
	try {
		let length = bytes.readUInt8(at);
		at += 1;
		if (length === LENGTH_IS_INT16) {
			length = bytes.readUInt16LE(at);
			at += 2;
		} else if (length === LENGTH_IS_INT32) {
			length = bytes.readUInt32LE(at);
			at += 4;
		}
		if (bytes.readUInt8(at + length) !== END_OF_OBJECT) return null;
		return new TextDecoder("utf-8", { fatal: true }).decode(
			bytes.subarray(at, at + length),
		);
	} catch {
		return null;
	}
}
