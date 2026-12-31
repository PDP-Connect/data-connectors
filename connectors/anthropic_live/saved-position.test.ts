// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Several runs in a row, where the host decides which position is kept. The
// other suites carry every STATE forward; a real host drops some of them.

import assert from "node:assert/strict";
import test from "node:test";
import { collectAnthropicLive } from "./index.ts";
import {
	CAP_ENV,
	type Conv,
	conv,
	harness,
	O,
	ORG,
	type Route,
	stampMessage,
	uuid,
	withEnv,
} from "./test-support.ts";

// The phone's own class. By a variable, because the connectors' type check does
// not cover the phone's sources.
const phoneModule = "../../scripts/pageshim/collection-outcome.ts";
const { CollectionOutcome } = await import(phoneModule);

type State = Record<string, unknown>;
type Run = ReturnType<typeof harness>;
const CHAT = ["conversations", "messages"];

const refuse = (ids: readonly string[], status: number): Route => {
	const paths = new Set(ids.map((id) => `${O}/chat_conversations/${id}`));
	return (url) => (paths.has(url.pathname) ? { status } : undefined);
};

/** DataConnect keeps a stream's position unless the stream failed or sent a
 *  SKIP_RESULT without a continuation. */
function dataConnect(run: Run, prior: State): State {
	const dropped = new Set(run.failures.map((failure) => failure.stream));
	const next = { ...prior };
	for (const m of run.emitted) {
		if (m.type === "SKIP_RESULT" && !m.continuation) {
			dropped.add(String(m.stream));
		}
	}
	for (const m of run.emitted) {
		if (m.type === "STATE" && !dropped.has(m.stream)) next[m.stream] = m.cursor;
	}
	return next;
}

/** A phone decides with its own class. */
function phone(run: Run, prior: State): State {
	const outcome = new CollectionOutcome("claude.", CHAT);
	for (const { stream } of run.failures) {
		outcome.skip({
			type: "SKIP_RESULT",
			stream,
			reason: "stream_collection_failed",
		});
	}
	for (const m of run.emitted) {
		if (m.type === "STATE") outcome.checkpoint(m.stream, m.cursor);
		if (m.type === "SKIP_RESULT") outcome.skip({ ...m });
		if (m.type === "DETAIL_COVERAGE") outcome.coverage({ ...m });
		if (m.type === "RECORD") outcome.record(m.stream);
	}
	const next = { ...prior };
	for (const s of outcome.finalize(new Set(), new Set()).streams) {
		if (s.checkpoint) next[s.stream] = s.checkpoint.cursor;
	}
	return next;
}

/** One source, one host, and what the host has stored after each run. */
function account(
	convs: Conv[],
	keep: typeof dataConnect,
	streams = CHAT,
	state: State = {},
) {
	const stored = new Map<string, unknown>();
	return {
		stored,
		counts: (id: string) =>
			(stored.get(id) as { message_count?: unknown } | undefined)
				?.message_count,
		unread: () =>
			(state.messages as { unread?: unknown[] } | undefined)?.unread?.length ??
			0,
		sync: async (route?: Route) => {
			const run = harness(convs, {
				runtime: true,
				streams,
				state,
				...(route ? { route } : {}),
			});
			await collectAnthropicLive(run.ctx);
			for (const { data } of run.records) stored.set(String(data.id), data);
			state = keep(run, state);
			return run;
		},
	};
}

/** n conversations, each with an old question and an answer at its update. */
function history(n: number): Conv[] {
	return Array.from({ length: n }, (_, i) => {
		const c = conv(i + 1, 0);
		c.updated_at = new Date(Date.UTC(2026, 0, 15, 9, 0, i)).toISOString();
		stampMessage(c, 1, c.updated_at);
		return c;
	});
}

function change(c: Conv | undefined, minute: number): void {
	assert.ok(c);
	c.updated_at = `2026-01-15T10:${minute}:00.000000Z`;
	stampMessage(c, 1, c.updated_at);
}

const HOSTS = [
	["DataConnect", dataConnect],
	["a phone", phone],
] as const;

for (const [host, keep] of HOSTS) {
	test(`${host}: a list longer than one run is read to its end`, async () => {
		const total = 20_060;
		const list = Array.from({ length: total }, (_, i) => {
			const { chat_messages: _messages, ...item } = conv(total - i, 0);
			item.updated_at = new Date(
				Date.UTC(2025, 0, 1) + (total - i) * 1000,
			).toISOString();
			return item;
		});
		const route: Route = (url) => {
			if (url.pathname !== `${O}/chat_conversations`) return undefined;
			const offset = Number(url.searchParams.get("offset"));
			const limit = Number(url.searchParams.get("limit"));
			return { status: 200, body: list.slice(offset, offset + limit) };
		};
		const claude = account([], keep, ["conversations"]);
		await claude.sync(route);
		const second = await claude.sync(route);
		assert.equal(second.ids("conversations").length, 60);
		assert.equal(claude.stored.size, total);
		const third = await claude.sync(route);
		assert.deepEqual([third.records.length, third.skips().length], [0, 0]);
	});

	test(`${host}: a run that stops at its limit is continued by the next`, async () => {
		const claude = account(history(5), keep);
		await withEnv({ [CAP_ENV]: "2" }, async () => {
			const reads: number[] = [];
			for (let i = 0; i < 4; i++) {
				reads.push((await claude.sync()).detailReads().length);
			}
			assert.deepEqual(reads, [2, 2, 1, 0]);
		});
	});

	test(`${host}: one unreadable conversation does not make every run start over`, async () => {
		const claude = account(history(12), keep);
		const reads: number[] = [];
		for (let i = 0; i < 3; i++) {
			const run = await claude.sync(refuse([uuid(5)], 500));
			reads.push(run.detailReads().length);
		}
		// The first run asks for it a second time, with nothing else in flight.
		assert.deepEqual(reads, [13, 1, 1]);
		assert.equal(claude.unread(), 1);
	});

	test(`${host}: a stored message count stays while the conversation cannot be read`, async () => {
		const convs = history(3);
		const claude = account(convs, keep);
		await claude.sync();
		assert.equal(claude.counts(uuid(1)), 2);

		const added = conv(4, 0);
		added.created_at = "2026-01-15T10:05:00.000000Z";
		convs.push(added);
		const broken = refuse([uuid(1), uuid(4)], 500);
		for (const minute of [10, 20]) {
			change(convs[0], minute);
			change(convs[1], minute + 1);
			change(added, minute + 2);
			await claude.sync(broken);
			assert.equal(claude.counts(uuid(1)), 2);
			assert.equal(claude.counts(uuid(4)), null, "new, so stored without one");
		}
		const [first] = convs;
		assert.ok(first);
		first.name = "New title";
		await claude.sync();
		assert.equal(claude.counts(uuid(4)), 2);
		assert.equal(
			(claude.stored.get(uuid(1)) as { title?: unknown }).title,
			"New title",
		);
		assert.equal(claude.unread(), 0);
	});

	test(`${host}: a conversation deleted after a run could not find it is forgotten`, async () => {
		const convs = history(3);
		const claude = account(convs, keep);
		const route = refuse([uuid(2)], 404);
		await claude.sync(route);
		await claude.sync(route);
		assert.equal(claude.unread(), 1, "Claude still lists it");
		convs.splice(1, 1);
		await claude.sync(route);
		assert.equal(claude.unread(), 0);
		assert.deepEqual((await claude.sync(route)).detailReads(), []);
	});

	test(`${host}: a change to one of fifty unread conversations does not stop the others`, async () => {
		const convs = history(151);
		const broken = convs.filter((_, i) => i % 3 === 1).map((c) => c.uuid);
		const claude = account(convs, keep);
		await claude.sync(refuse(broken, 500));
		assert.equal(claude.unread(), 50);
		change(convs[1], 10);
		const added = conv(900, 0);
		change(added, 11);
		convs.push(added);
		const next = await claude.sync(refuse(broken, 500));
		assert.deepEqual(next.failures, []);
		assert.ok(claude.stored.has(added.uuid));
		assert.equal(claude.unread(), 50);
	});

	test(`${host}: a rate limit while an old conversation is tried again costs nothing new`, async () => {
		const convs = history(3);
		const claude = account(convs, keep);
		await claude.sync(refuse([uuid(2)], 500));
		const added = conv(4, 0);
		change(added, 10);
		convs.push(added);
		const limited = await claude.sync(refuse([uuid(2)], 429));
		assert.deepEqual(limited.failures, []);
		assert.ok(claude.stored.has(uuid(4)));
		const next = await claude.sync();
		assert.deepEqual(next.detailReads(), [uuid(2)]);
		assert.equal(claude.unread(), 0);
	});
}

test("in a list longer than one run, only a conversation that was sent before keeps its count", async () => {
	const convs = history(60);
	const key = (n: number) => {
		const c = convs[n - 1];
		assert.ok(c);
		return { update_time: c.updated_at, id: c.uuid };
	};
	// An earlier run read the newest fifty.
	const cursor = {
		version: 3,
		organization_id: ORG,
		scope: { since: null, until: null, resources: null, fields: null },
		read_through: null,
		list_resume: {
			offset: 50,
			boundary: key(11),
			segment_read_through: null,
			drain_through: key(60),
		},
	};
	const claude = account(convs, dataConnect, CHAT, {
		conversations: cursor,
		messages: { ...cursor, emitted_through: null },
	});
	change(convs[29], 10);
	const run = await claude.sync(refuse([uuid(30), uuid(5)], 500));
	const sent = new Map(
		run.of("conversations").map((c) => [c.id, c.message_count]),
	);
	assert.equal(sent.get(uuid(5)), null, "not sent before");
	assert.equal(sent.has(uuid(30)), false, "sent before with its count");
	assert.equal(claude.unread(), 2);
});
