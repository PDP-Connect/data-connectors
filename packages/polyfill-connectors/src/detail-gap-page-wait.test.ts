// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The wait for a page of detail gaps ends in every case, and leaves no
// listener behind.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { awaitDetailGapPage } from "./connector-runtime.ts";

const ID = "dgp_1";

function host({ destroyed = false, readableEnded = false } = {}) {
	const rl = new EventEmitter();
	const stdin = Object.assign(new EventEmitter(), {
		destroyed,
		readableEnded,
	});
	return {
		rl,
		stdin,
		left: () =>
			rl.listenerCount("line") +
			rl.listenerCount("close") +
			stdin.listenerCount("end") +
			stdin.listenerCount("error"),
	};
}

const answer = (request_id = ID) =>
	JSON.stringify({
		type: "DETAIL_GAPS_PAGE_RESPONSE",
		reference_only: true,
		request_id,
		detail_gaps: [],
	});

/** A wait that never ends must fail its test, not hang the file. */
const within = <T>(wait: Promise<T>): Promise<T> => {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		wait,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("the wait never ended")), 200);
		}),
	]).finally(() => clearTimeout(timer));
};

const sent = async (): Promise<void> => undefined;

test("a normal answer ends the wait", async () => {
	const { rl, stdin, left } = host();
	const wait = awaitDetailGapPage(rl, stdin, ID, sent);
	rl.emit("line", answer("dgp_other"));
	assert.equal(left(), 4, "another request's answer is not this one's");
	rl.emit("line", answer());
	assert.deepEqual(await within(wait), []);
	assert.equal(left(), 0);
});

for (const [from, event] of [
	["rl", "close"],
	["stdin", "end"],
] as const) {
	test(`${from} ${event} before the answer ends the wait`, async () => {
		const streams = host();
		const wait = awaitDetailGapPage(streams.rl, streams.stdin, ID, sent);
		streams[from].emit(event);
		await assert.rejects(within(wait), /ended before a response/);
		assert.equal(streams.left(), 0);
	});
}

for (const how of ["readableEnded", "destroyed"] as const) {
	test(`a host that left before the request (${how}) ends the wait at once`, async () => {
		const { rl, stdin, left } = host({ [how]: true });
		let requests = 0;
		const wait = awaitDetailGapPage(rl, stdin, ID, async () => {
			requests += 1;
		});
		await assert.rejects(within(wait), /ended before a response/);
		assert.equal(requests, 0);
		assert.equal(left(), 0);
	});
}

test("closing after the answer changes nothing", async () => {
	const { rl, stdin, left } = host();
	const wait = awaitDetailGapPage(rl, stdin, ID, sent);
	rl.emit("line", answer());
	rl.emit("close");
	stdin.emit("end");
	assert.deepEqual(await within(wait), []);
	assert.equal(left(), 0);
});

test("an input error ends the wait", async () => {
	const { rl, stdin, left } = host();
	const wait = awaitDetailGapPage(rl, stdin, ID, sent);
	assert.equal(stdin.listenerCount("error"), 1);
	stdin.emit("error", new Error("broken"));
	await assert.rejects(within(wait), /stdin error: broken/);
	assert.equal(left(), 0);
});

test("a request that can't be sent ends the wait", async () => {
	const { rl, stdin, left } = host();
	const wait = awaitDetailGapPage(rl, stdin, ID, () =>
		Promise.reject(new Error("pipe closed")),
	);
	await assert.rejects(within(wait), /could not be sent: pipe closed/);
	assert.equal(left(), 0);
});

test("an answer of the wrong shape ends the wait", async () => {
	const { rl, stdin, left } = host();
	const wait = awaitDetailGapPage(rl, stdin, ID, sent);
	rl.emit(
		"line",
		JSON.stringify({ type: "DETAIL_GAPS_PAGE_RESPONSE", request_id: ID }),
	);
	await assert.rejects(within(wait), /Invalid DETAIL_GAPS_PAGE_RESPONSE/);
	assert.equal(left(), 0);
});
