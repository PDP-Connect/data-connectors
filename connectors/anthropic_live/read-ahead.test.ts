// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Two conversation reads run at once until Claude answers with a rate limit or
// a failure; then the run reads one at a time. Records, positions and their
// order stay those of one read at a time. The provider is synthetic.

import assert from "node:assert/strict";
import test from "node:test";
import { collectAnthropicLive } from "./index.ts";
import {
	type Conv,
	conv,
	type HarnessOptions,
	harness,
	stampMessage,
	uuid,
} from "./test-support.ts";

const CHAT = ["conversations", "messages"];

function convsOf(n: number): Conv[] {
	return Array.from({ length: n }, (_, i) => {
		const c = conv(i + 1, 0);
		c.updated_at = new Date(Date.UTC(2026, 0, 15, 9, 0, i)).toISOString();
		stampMessage(c, 1, c.updated_at);
		return c;
	});
}

/**
 * A Claude whose detail reads take `ms(n)`. `status(n, attempt)` can refuse
 * one. Records how many reads were in flight when each one started.
 */
function claude(
	convs: Conv[],
	ms: (n: number) => number,
	status: (n: number, attempt: number) => number = () => 200,
	options: HarnessOptions = {},
) {
	const starts: Array<{ n: number; inFlight: number }> = [];
	let inFlight = 0;
	const h = harness(convs, {
		streams: CHAT,
		...options,
		route: (url) => {
			if (url.searchParams.get("tree") !== "True") return undefined;
			const n = convs.findIndex((c) => url.pathname.endsWith(c.uuid)) + 1;
			inFlight += 1;
			starts.push({ n, inFlight });
			setTimeout(() => {
				inFlight -= 1;
			}, ms(n));
			const code = status(n, starts.filter((s) => s.n === n).length);
			const { org: _org, ...body } = convs[n - 1] as Conv;
			return { status: code, delayMs: ms(n), ...(code === 200 && { body }) };
		},
	});
	return { h, starts };
}

const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
/** Each conversation's position is sent after all of its records. */
function assertInOrder(h: ReturnType<typeof harness>, n: number): void {
	assert.deepEqual(h.ids("conversations"), upTo(n).map(uuid));
	assert.deepEqual(
		h.ids("messages"),
		upTo(n).flatMap((i) => [uuid(i * 1000 + 1), uuid(i * 1000 + 2)]),
	);
	assert.deepEqual(
		h
			.states("messages")
			.slice(0, n)
			.map((s) => (s.read_through as { id: string }).id),
		upTo(n).map(uuid),
	);
}

test("two conversations are read at once, never three, and go out in list order", async () => {
	// Every odd read is slow, so the later of the two always answers first.
	const { h, starts } = claude(convsOf(9), (n) => (n % 2 ? 40 : 10));
	await collectAnthropicLive(h.ctx);
	assert.deepEqual(
		starts.map((s) => s.n),
		upTo(9),
	);
	assert.equal(Math.max(...starts.map((s) => s.inFlight)), 2);
	assertInOrder(h, 9);
	assert.deepEqual(h.failures, []);
});

for (const code of [429, 503]) {
	test(`one http ${code} while two are read: it is read again alone and the rest one at a time`, async () => {
		const { h, starts } = claude(
			convsOf(8),
			() => 20,
			(n, attempt) => (n === 4 && attempt === 1 ? code : 200),
		);
		await collectAnthropicLive(h.ctx);
		assertInOrder(h, 8);
		assert.deepEqual(h.failures, []);
		const again = starts.findLastIndex((s) => s.n === 4);
		assert.equal(starts.filter((s) => s.n === 4).length, 2);
		assert.deepEqual(
			starts.slice(again).map((s) => s.inFlight),
			starts.slice(again).map(() => 1),
		);
		// No other conversation was asked for twice.
		assert.equal(starts.length, 9);
	});
}

test("a second 429 ends the run, and the next run resumes at that conversation", async () => {
	const convs = convsOf(8);
	const { h, starts } = claude(
		convs,
		() => 10,
		(n) => (n === 4 ? 429 : 200),
	);
	await collectAnthropicLive(h.ctx);
	assertInOrder(h, 3);
	assert.deepEqual(
		h.failures.map((f) => [f.stream, f.retryable]),
		CHAT.map((stream) => [stream, true]),
	);
	// The one that was in flight with it may have been read; no later one was.
	assert.ok(starts.every((s) => s.n <= 5));

	const next = harness(convs, { streams: CHAT, state: h.nextState() });
	await collectAnthropicLive(next.ctx);
	assert.deepEqual(next.ids("conversations"), [4, 5, 6, 7, 8].map(uuid));
});

test("a 429 with no second read in flight ends the run, as before", async () => {
	const { h, starts } = claude(
		convsOf(1),
		() => 1,
		() => 429,
	);
	await collectAnthropicLive(h.ctx);
	assert.equal(starts.length, 1);
	assert.equal(h.failures.length, 2);
});

test("a refused session ends the run at once, without another read", async () => {
	const { h, starts } = claude(
		convsOf(8),
		() => 10,
		(n) => (n === 4 ? 403 : 200),
	);
	await assert.rejects(collectAnthropicLive(h.ctx), /auth_failed: http 403/);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(starts.filter((s) => s.n === 4).length, 1);
	assert.ok(starts.every((s) => s.n <= 5));
	assert.deepEqual(h.ids("conversations"), [1, 2, 3].map(uuid));
});
