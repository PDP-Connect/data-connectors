// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The part of the protobuf wire format this connector needs, with no schema
 * compiler: a message is read as its numbered fields, and a caller names the
 * numbers it understands. Unknown fields are kept out of the way, so a field
 * Google adds never breaks a read.
 *
 * https://protobuf.dev/programming-guides/encoding/
 */

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;
const FIXED32 = 5;

/** The bytes are not one well-formed protobuf message. */
export class WireError extends Error {}

type FieldValue = bigint | Uint8Array;

/** One decoded message: every value of every field, in the order sent. */
export class Message {
	readonly #fields: ReadonlyMap<number, readonly FieldValue[]>;

	private constructor(fields: ReadonlyMap<number, readonly FieldValue[]>) {
		this.#fields = fields;
	}

	static readonly empty = new Message(new Map());

	static decode(bytes: Uint8Array): Message {
		const fields = new Map<number, FieldValue[]>();
		const reader = new Reader(bytes);
		while (!reader.done) {
			const tag = reader.varint();
			const number = Number(tag >> 3n);
			if (number === 0) throw new WireError("field number 0");
			const value = reader.value(Number(tag & 7n));
			const values = fields.get(number);
			if (values) values.push(value);
			else fields.set(number, [value]);
		}
		return new Message(fields);
	}

	/** The last value sent wins, as the format defines for a single field. */
	#last(field: number): FieldValue | undefined {
		return this.#fields.get(field)?.at(-1);
	}

	has(field: number): boolean {
		return this.#fields.has(field);
	}

	bytes(field: number): Uint8Array | null {
		const value = this.#last(field);
		return value instanceof Uint8Array ? value : null;
	}

	/** Null for an absent or empty string: the format cannot tell them apart. */
	text(field: number): string | null {
		const value = this.bytes(field);
		return value === null || value.length === 0
			? null
			: new TextDecoder().decode(value);
	}

	texts(field: number): string[] {
		return this.repeated(field).map((value) => new TextDecoder().decode(value));
	}

	/** Zero when absent, the format's default. */
	int(field: number): number {
		const value = this.#last(field);
		return typeof value === "bigint" ? Number(BigInt.asIntN(64, value)) : 0;
	}

	flag(field: number): boolean {
		return this.int(field) !== 0;
	}

	/** An absent message reads as an empty one, so reads can be chained. */
	message(field: number): Message {
		const value = this.bytes(field);
		return value === null ? Message.empty : Message.decode(value);
	}

	messages(field: number): Message[] {
		return this.repeated(field).map((value) => Message.decode(value));
	}

	/** Every length-delimited value of a field, so each can be decoded apart. */
	repeated(field: number): Uint8Array[] {
		return (this.#fields.get(field) ?? []).filter(
			(value) => value instanceof Uint8Array,
		);
	}
}

class Reader {
	readonly #bytes: Uint8Array;
	#at = 0;

	constructor(bytes: Uint8Array) {
		this.#bytes = bytes;
	}

	get done(): boolean {
		return this.#at >= this.#bytes.length;
	}

	varint(): bigint {
		let value = 0n;
		for (let shift = 0n; shift < 70n; shift += 7n) {
			const byte = this.#bytes[this.#at++];
			if (byte === undefined) throw new WireError("the message ends early");
			value |= BigInt(byte & 0x7f) << shift;
			if (byte < 0x80) return value;
		}
		throw new WireError("a number is too long");
	}

	value(wireType: number): FieldValue {
		switch (wireType) {
			case VARINT:
				return this.varint();
			case FIXED64:
				return this.#fixed(8);
			case FIXED32:
				return this.#fixed(4);
			case BYTES:
				return this.#take(Number(this.varint()));
			default:
				throw new WireError(`wire type ${wireType}`);
		}
	}

	#fixed(length: number): bigint {
		return this.#take(length).reduceRight(
			(value, byte) => (value << 8n) | BigInt(byte),
			0n,
		);
	}

	#take(length: number): Uint8Array {
		const end = this.#at + length;
		if (end > this.#bytes.length) throw new WireError("the message ends early");
		const taken = this.#bytes.subarray(this.#at, end);
		this.#at = end;
		return taken;
	}
}

/** What a request holds: field numbers to values; undefined is left out. */
export type Outgoing = {
	readonly [field: number]:
		| OutgoingValue
		| readonly OutgoingValue[]
		| undefined;
};

type OutgoingValue = string | number | Uint8Array | Outgoing;

export function encode(message: Outgoing): Uint8Array {
	const out: number[] = [];
	for (const [key, value] of Object.entries(message)) {
		if (value === undefined) continue;
		for (const each of isList(value) ? value : [value]) {
			writeField(out, Number(key), each);
		}
	}
	return Uint8Array.from(out);
}

function isList(
	value: OutgoingValue | readonly OutgoingValue[],
): value is readonly OutgoingValue[] {
	return Array.isArray(value);
}

function writeField(out: number[], field: number, value: OutgoingValue): void {
	if (typeof value === "number") {
		writeVarint(out, field * 8 + VARINT);
		writeVarint(out, value);
		return;
	}
	let bytes: Uint8Array;
	if (typeof value === "string") bytes = new TextEncoder().encode(value);
	else bytes = value instanceof Uint8Array ? value : encode(value);
	writeVarint(out, field * 8 + BYTES);
	writeVarint(out, bytes.length);
	for (const byte of bytes) out.push(byte);
}

/** Division, not a shift: a time in microseconds is wider than 32 bits. */
function writeVarint(out: number[], value: number): void {
	let rest = value;
	while (rest >= 0x80) {
		out.push((rest % 0x80) + 0x80);
		rest = Math.floor(rest / 0x80);
	}
	out.push(rest);
}
