// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type BoundedReadableResponse,
	describeBoundedReadRejection,
	readBoundedText,
} from "./bounded-response-read.ts";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(new TextEncoder().encode(chunk));
			}
			controller.close();
		},
	});
}

function responseWith(
	headers: Record<string, string>,
	chunks: string[],
): BoundedReadableResponse {
	return {
		headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
		body: streamOf(chunks),
	};
}

test("readBoundedText: normal payload under the cap reads through unchanged", async () => {
	const res = responseWith({ "content-length": "5" }, ["hello"]);
	const outcome = await readBoundedText(res, 1024);
	assert.deepEqual(outcome, { kind: "ok", text: "hello" });
});

test("readBoundedText: normal payload with no Content-Length header still reads through under the cap", async () => {
	const res = responseWith({}, ["hello", " world"]);
	const outcome = await readBoundedText(res, 1024);
	assert.deepEqual(outcome, { kind: "ok", text: "hello world" });
});

test("readBoundedText: declared Content-Length exceeding the cap is rejected BEFORE the body is read", async () => {
	// `stream.locked` flips to true only once `getReader()` is called on it.
	// Checking it after the call proves the fast Content-Length rejection
	// returned before the code ever touched the body stream — a real
	// ReadableStream, no cast needed.
	const body = streamOf(["x"]);
	const res: BoundedReadableResponse = {
		headers: {
			get: (name: string) =>
				name.toLowerCase() === "content-length" ? "999999999" : null,
		},
		body,
	};
	const outcome = await readBoundedText(res, 10);
	assert.equal(outcome.kind, "content_length_exceeded");
	assert.equal(
		body.locked,
		false,
		"getReader() must not be called once Content-Length alone exceeds the cap",
	);
	if (outcome.kind === "content_length_exceeded") {
		assert.equal(outcome.declaredBytes, 999_999_999);
		assert.equal(outcome.maxBytes, 10);
	}
});

test("readBoundedText: missing Content-Length with an oversized stream is caught by the streaming cap", async () => {
	// No Content-Length header at all — the only guard that can catch this
	// is the streaming byte-count cap enforced while consuming the body.
	const res = responseWith({}, ["a".repeat(20)]);
	const outcome = await readBoundedText(res, 10);
	assert.equal(outcome.kind, "content_length_missing_stream_exceeded");
	if (outcome.kind === "content_length_missing_stream_exceeded") {
		assert.equal(outcome.maxBytes, 10);
	}
});

test("readBoundedText: a lying (understated) Content-Length with an oversized stream is caught by the streaming cap", async () => {
	// Content-Length claims 5 bytes (under the cap, so the upfront check
	// passes) but the actual stream delivers far more — the streaming guard
	// is authoritative regardless of what the header declared.
	const res = responseWith({ "content-length": "5" }, ["a".repeat(50)]);
	const outcome = await readBoundedText(res, 10);
	assert.equal(outcome.kind, "content_length_understated_stream_exceeded");
	if (outcome.kind === "content_length_understated_stream_exceeded") {
		assert.equal(outcome.declaredBytes, 5);
		assert.equal(outcome.maxBytes, 10);
	}
});

test("readBoundedText: a malformed Content-Length header is treated as absent, not trusted", async () => {
	const res = responseWith({ "content-length": "not-a-number" }, ["hello"]);
	const outcome = await readBoundedText(res, 1024);
	assert.deepEqual(outcome, { kind: "ok", text: "hello" });
});

test("readBoundedText: a negative Content-Length header is treated as absent, not trusted", async () => {
	const res = responseWith({ "content-length": "-5" }, ["hello"]);
	const outcome = await readBoundedText(res, 1024);
	assert.deepEqual(outcome, { kind: "ok", text: "hello" });
});

test("readBoundedText: exactly at the cap is accepted (boundary is inclusive)", async () => {
	const res = responseWith({}, ["a".repeat(10)]);
	const outcome = await readBoundedText(res, 10);
	assert.equal(outcome.kind, "ok");
	if (outcome.kind === "ok") {
		assert.equal(outcome.text.length, 10);
	}
});

test("readBoundedText: one byte over the cap is rejected", async () => {
	const res = responseWith({}, ["a".repeat(11)]);
	const outcome = await readBoundedText(res, 10);
	assert.notEqual(outcome.kind, "ok");
});

test("readBoundedText: a UTF-8 character split between chunks is decoded once", async () => {
	const bytes = new TextEncoder().encode("xéy");
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.subarray(0, 2));
			controller.enqueue(bytes.subarray(2));
			controller.close();
		},
	});
	assert.deepEqual(
		await readBoundedText({ headers: new Headers(), body }, bytes.length),
		{
			kind: "ok",
			text: "xéy",
		},
	);
	assert.equal(body.locked, false);
});

test("readBoundedText: a broken source does not return partial text or retain the reader lock", async () => {
	const failure = new Error("synthetic stream interruption");
	let started = false;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (started) {
				controller.error(failure);
				return;
			}
			started = true;
			controller.enqueue(new TextEncoder().encode("prefix"));
		},
	});
	await assert.rejects(
		readBoundedText({ headers: new Headers(), body }, 20),
		(error) => error === failure,
	);
	assert.equal(body.locked, false);
});

test("readBoundedText: null body reads as empty text", async () => {
	const res: BoundedReadableResponse = {
		headers: { get: () => null },
		body: null,
	};
	const outcome = await readBoundedText(res, 1024);
	assert.deepEqual(outcome, { kind: "ok", text: "" });
});

test("readBoundedText: rejects across multiple chunks, not just a single oversized chunk", async () => {
	const res = responseWith({}, ["a".repeat(6), "b".repeat(6)]);
	const outcome = await readBoundedText(res, 10);
	assert.notEqual(outcome.kind, "ok");
});

test("bounded-read error copy identifies a stream limit without a declared length", () => {
	assert.equal(
		describeBoundedReadRejection({
			kind: "content_length_missing_stream_exceeded",
			maxBytes: 20,
		}),
		"response body exceeded cap 20 with no Content-Length header",
	);
});

test("bounded-read error copy distinguishes declared length from the actual stream limit", () => {
	assert.equal(
		describeBoundedReadRejection({
			kind: "content_length_understated_stream_exceeded",
			declaredBytes: 12,
			maxBytes: 20,
		}),
		"response body exceeded cap 20 (declared Content-Length 12 understated the real size)",
	);
});

test("describeBoundedReadRejection: produces a size-only message with no body content", () => {
	const msg = describeBoundedReadRejection({
		kind: "content_length_exceeded",
		declaredBytes: 999,
		maxBytes: 100,
	});
	assert.match(msg, /999/);
	assert.match(msg, /100/);
});

test("readBoundedText: a read error after a chunk rejects and releases the reader lock", async () => {
	const failure = new Error("invented stream read failure");
	let reads = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (reads++ === 0) {
				controller.enqueue(new TextEncoder().encode("partial"));
			} else {
				controller.error(failure);
			}
		},
	});

	await assert.rejects(
		readBoundedText({ headers: { get: () => null }, body }, 1024),
		(error: unknown) => error === failure,
	);
	assert.equal(reads, 2);
	assert.equal(body.locked, false);
});

test("readBoundedText: an already locked body fails without disturbing its existing reader", async () => {
	const body = streamOf(["invented"]);
	const existing = body.getReader();
	try {
		await assert.rejects(
			readBoundedText({ headers: { get: () => null }, body }, 1024),
			TypeError,
		);
		assert.equal(body.locked, true);
		const next = await existing.read();
		assert.deepEqual(next, {
			done: false,
			value: new TextEncoder().encode("invented"),
		});
	} finally {
		existing.releaseLock();
	}
});
