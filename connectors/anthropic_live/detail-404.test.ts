// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { collectAnthropicLive } from "./index.ts";
import {
	type Conv,
	conv,
	harness,
	O,
	type Route,
	stampMessage,
	uuid,
} from "./test-support.ts";

const detailPath = (id: string) => `${O}/chat_conversations/${id}`;

/** Every read of these conversations gets `answer`; the list keeps them. */
const refuse =
	(ids: readonly string[], answer: ReturnType<Route>): Route =>
	(url) =>
		ids.some((id) => url.pathname === detailPath(id)) ? answer : undefined;

async function sync(
	convs: Conv[],
	route?: Route,
	state?: Record<string, unknown>,
) {
	const run = harness(convs, {
		runtime: true,
		streams: ["conversations", "messages"],
		...(route ? { route } : {}),
		...(state ? { state } : {}),
	});
	await collectAnthropicLive(run.ctx);
	const coverage = run.emitted.flatMap((m) =>
		m.type === "DETAIL_COVERAGE" ? [[m.considered, m.covered]] : [],
	);
	const counts = Object.fromEntries(
		run.of("conversations").map((c) => [c.id, c.message_count]),
	);
	return { ...run, counts, coverage, state: run.nextState() };
}

for (const [name, answer] of [
	["is not found", { status: 404 }],
	["gets a server error", { status: 500 }],
	["has no readable messages", { status: 200, body: { error: "?" } }],
] as const) {
	test(`a listed conversation that ${name} on every run does not hold back newer ones`, async () => {
		const convs = [conv(1, 1), conv(2, 2), conv(3, 3)];
		const route = refuse([uuid(2)], answer);
		const first = await sync(convs, route);
		assert.deepEqual(first.ids("messages"), [
			uuid(1001),
			uuid(1002),
			uuid(3001),
			uuid(3002),
		]);
		assert.deepEqual(first.counts, {
			[uuid(1)]: 2,
			[uuid(2)]: null,
			[uuid(3)]: 2,
		});
		assert.deepEqual(first.failures, []);
		// The person is told, without a skip that costs the saved position.
		assert.deepEqual(first.coverage, [[3, 2]]);
		assert.deepEqual(first.skips(), []);

		const added = conv(4, 4);
		stampMessage(added, 0, added.updated_at);
		convs.push(added);
		const second = await sync(convs, route, first.state);
		assert.deepEqual(
			new Set(second.detailReads()),
			new Set([uuid(4), uuid(2)]),
		);
		assert.deepEqual(second.ids("messages"), [uuid(4001), uuid(4002)]);
		assert.deepEqual(second.coverage, [[2, 1]]);

		// Claude serves it again: its old messages arrive, and its count.
		const third = await sync(convs, undefined, second.state);
		assert.deepEqual(third.detailReads(), [uuid(2)]);
		assert.deepEqual(third.ids("messages"), [uuid(2001), uuid(2002)]);
		assert.deepEqual(third.counts, { [uuid(2)]: 2 });
		assert.deepEqual(third.coverage, []);

		const fourth = await sync(convs, undefined, third.state);
		assert.deepEqual(fourth.detailReads(), []);
		assert.equal(
			"unread" in (fourth.state.messages as Record<string, unknown>),
			false,
		);
	});
}

test("a passed conversation that changes later still gives its older messages", async () => {
	const convs = [conv(1, 1), conv(2, 2), conv(3, 30)];
	const first = await sync(convs, refuse([uuid(2)], { status: 500 }));
	const [, changed] = convs;
	assert.ok(changed);
	changed.updated_at = "2026-01-15T09:40:00.000000Z";
	stampMessage(changed, 1, changed.updated_at);
	const second = await sync(convs, undefined, first.state);
	assert.deepEqual(second.ids("messages"), [uuid(2001), uuid(2002)]);
	assert.deepEqual(second.coverage, []);
});

test("a deleted conversation is forgotten, at once or when a later run finds it gone", async () => {
	const convs = [conv(1, 1), conv(2, 2), conv(3, 3)];
	const gone = structuredClone(convs);
	let removed = false;
	const during = await sync(gone, (url) => {
		if (url.pathname !== detailPath(uuid(2))) return undefined;
		if (!removed) gone.splice(1, 1);
		removed = true;
		return { status: 404 };
	});
	assert.deepEqual(during.ids("messages").length, 4);
	assert.deepEqual(during.coverage, []);

	const first = await sync(convs, refuse([uuid(2)], { status: 500 }));
	assert.deepEqual(first.coverage, [[3, 2]]);
	convs.splice(1, 1);
	const later = await sync(convs, undefined, first.state);
	assert.deepEqual(later.detailReads(), [uuid(2)]);
	assert.deepEqual(later.coverage, []);
	const last = await sync(convs, undefined, later.state);
	assert.deepEqual(last.detailReads(), []);
});

test("when Claude gives no conversation at all, the run fails and keeps its position", async () => {
	const convs = [conv(1, 1)];
	const before = await sync(convs);
	convs.push(conv(2, 2), conv(3, 3));
	const outage = await sync(
		convs,
		refuse([uuid(2), uuid(3)], { status: 503 }),
		before.state,
	);
	assert.deepEqual(outage.failures, [
		{ stream: "conversations", retryable: true },
		{ stream: "messages", retryable: true },
	]);
	assert.deepEqual(outage.records, []);
	assert.deepEqual(outage.state, before.state);
});

test("an outage in the middle of a run stops it after ten conversations", async () => {
	const convs = Array.from({ length: 30 }, (_, i) => conv(i + 1, i + 1));
	const down = convs.slice(5).map((c) => c.uuid);
	const outage = await sync(convs, refuse(down, { status: 503 }));
	assert.equal(outage.detailReads().length, 15);
	assert.equal(outage.failures.length, 2);
	// Nothing is lost if the position of the failed run is kept.
	let { state } = outage;
	const seen = new Set(outage.ids("messages"));
	for (let run = 0; run < 2; run++) {
		const next = await sync(convs, undefined, state);
		for (const id of next.ids("messages")) seen.add(id);
		({ state } = next);
	}
	assert.equal(seen.size, 60);
});

test("every passed conversation is tried again in the end", async () => {
	const convs = Array.from({ length: 26 }, (_, i) => conv(i + 1, i + 1));
	const broken = convs.filter((_, i) => i % 2 === 1).map((c) => c.uuid);
	const route = refuse(broken, { status: 500 });
	const first = await sync(convs, route);
	assert.deepEqual(first.coverage, [[26, 13]]);
	const second = await sync(convs, route, first.state);
	const third = await sync(convs, route, second.state);
	assert.equal(second.detailReads().length, 10);
	assert.deepEqual(
		new Set([...second.detailReads(), ...third.detailReads()]),
		new Set(broken),
	);
});
