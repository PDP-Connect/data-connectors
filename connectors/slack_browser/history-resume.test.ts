// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A conversation whose history (or one thread) is longer than a run's page
// cap must finish over several runs: the run that hits the cap records where
// it stopped, the next run resumes older history from there and still reads
// new messages from the top.

import assert from "node:assert/strict";
import test from "node:test";
import { collectSlackBrowser } from "./collector.ts";
import {
	type ApiCall,
	DEFAULT_OPTIONS,
	FIXTURE_NOW,
	fakeApi,
	fixture,
	harness,
	TEAM,
} from "./test-support.ts";

const CHANNEL = "C0123456789";
const channelList = fixture("users.conversations") as {
	channels: Array<{ id: string }>;
};
const template = (
	fixture(`conversations.history-${CHANNEL}-p1`) as {
		messages: Array<Record<string, unknown>>;
	}
).messages[0] as Record<string, unknown>;

const DAY = 86_400;
// Oldest first: m1..m5 thirty days apart, then m6 a few days after m5.
const M5 = 1_790_000_000;
const stamp = (seconds: number) => `${seconds}.000100`;
const OLD = [1, 2, 3, 4, 5].map((n) => stamp(M5 - (5 - n) * 30 * DAY));
const NEW = stamp(M5 + 4 * DAY);

function message(ts: string | undefined, extra: Record<string, unknown> = {}) {
	return {
		type: template.type,
		user: template.user,
		team: template.team,
		text: `Synthetic ${ts}`,
		ts,
		...extra,
	};
}

/** A channel that serves history newest first, one message a page, the way Slack pages it. */
function server(
	messages: () => Array<Record<string, unknown>>,
	replies: () => Record<string, Array<Record<string, unknown>>> = () => ({}),
) {
	return (call: ApiCall): unknown => {
		const { method, params } = call;
		if (method === "users.conversations") {
			return {
				ok: true,
				channels: channelList.channels.filter((c) => c.id === CHANNEL),
			};
		}
		const page = params.cursor === undefined ? 0 : Number(params.cursor);
		if (method === "conversations.history") {
			if (params.limit === "1") {
				return { ok: true, messages: [], has_more: false };
			}
			const oldest = params.oldest === undefined ? 0 : Number(params.oldest);
			const latest =
				params.latest === undefined ? Infinity : Number(params.latest);
			const inRange = messages()
				.filter((m) => Number(m.ts) > oldest && Number(m.ts) < latest)
				.sort((a, b) => Number(b.ts) - Number(a.ts));
			const hasMore = page + 1 < inRange.length;
			return {
				ok: true,
				messages: inRange.slice(page, page + 1),
				has_more: hasMore,
				response_metadata: { next_cursor: hasMore ? String(page + 1) : "" },
			};
		}
		if (method === "conversations.replies") {
			const all = replies()[params.ts ?? ""] ?? [];
			const after = params.oldest === undefined ? 0 : Number(params.oldest);
			const before =
				params.latest === undefined ? Infinity : Number(params.latest);
			const rest = all.filter(
				(m) =>
					(Number(m.ts) > after && Number(m.ts) < before) || m.ts === params.ts,
			);
			const parentOnly = params.oldest !== undefined;
			const pool = parentOnly ? rest.filter((m) => m.ts !== params.ts) : rest;
			const hasMore = page + 1 < pool.length;
			return {
				ok: true,
				messages: pool.slice(page, page + 1),
				has_more: hasMore,
				response_metadata: { next_cursor: hasMore ? String(page + 1) : "" },
			};
		}
		return undefined;
	};
}

async function runOnce(
	state: Record<string, unknown>,
	answer: (call: ApiCall) => unknown,
	pageCaps: { history?: number; thread?: number },
	timeRange?: { since?: string; until?: string },
) {
	const h = harness(["messages"], {
		state,
		...(timeRange ? { timeRange } : {}),
	});
	const api = fakeApi(answer);
	await collectSlackBrowser(
		h.ctx,
		{ api, concurrency: 1, now: () => FIXTURE_NOW, pageCaps },
		[TEAM],
		{ ...DEFAULT_OPTIONS, lookbackDays: 0 },
	);
	const coverage = h.coverage().find((entry) => entry.stream === "messages");
	return {
		h,
		api,
		ids: h.of("messages").map((m) => String(m.id)),
		coverage,
	};
}

const id = (ts: string | undefined) => `${CHANNEL}:${ts}`;

test("history longer than the page cap resumes next run, and a message that arrives in between is read too", async () => {
	const store = OLD.map((ts) => message(ts));
	const cap = { history: 3 };
	const first = await runOnce(
		{},
		server(() => store),
		cap,
	);
	assert.deepEqual(
		first.ids,
		[OLD[4], OLD[3], OLD[2]].map(id),
		"the first run reads cap pages, newest first",
	);
	assert.equal(first.coverage?.covered, 0);
	assert.deepEqual(first.coverage?.gap_keys, [CHANNEL]);
	const cursor = first.h.state("messages");
	assert.ok(cursor, "the capped run still checkpoints");
	assert.deepEqual(
		cursor.channel_last_ts,
		{},
		"the new-message watermark does not advance",
	);

	store.push(message(NEW));
	const second = await runOnce(
		{ messages: cursor },
		server(() => store),
		cap,
	);
	assert.deepEqual(
		[...second.ids].sort(),
		[NEW, OLD[4], OLD[1], OLD[0]].map(id).sort(),
		"the new message and the older tail arrive; the prefix is not read again",
	);
	assert.equal(second.coverage?.covered, 1);
	assert.deepEqual(second.coverage?.gap_keys ?? [], []);
	assert.deepEqual(second.h.gaps(), []);
	assert.deepEqual(second.h.state("messages")?.channel_last_ts, {
		[CHANNEL]: NEW,
	});
	assert.equal(
		Object.hasOwn(second.h.state("messages") ?? {}, "history_continuations"),
		false,
		"a finished conversation carries no continuation",
	);
	assert.deepEqual(
		new Set([...first.ids, ...second.ids]),
		new Set([...OLD, NEW].map(id)),
	);
});

test("a thread longer than the reply page cap resumes after the last reply read", async () => {
	const parent = message(OLD[4], {
		reply_count: 4,
		latest_reply: stamp(M5 + 4),
		thread_ts: OLD[4],
	});
	const REPLIES = [1, 2, 3, 4].map((n) =>
		message(stamp(M5 + n), { thread_ts: OLD[4] }),
	);
	const replies = { [OLD[4] as string]: [parent, ...REPLIES] };
	const answer = server(
		() => [parent],
		() => replies,
	);
	// The first page of replies carries the parent, so three pages read two replies.
	const cap = { thread: 3 };
	const first = await runOnce({}, answer, cap);
	assert.deepEqual(
		first.ids.sort(),
		[OLD[4], REPLIES[0]?.ts, REPLIES[1]?.ts].map(id).sort(),
	);
	assert.equal(first.coverage?.covered, 0);
	assert.deepEqual(first.coverage?.gap_keys, [CHANNEL]);
	const cursor = first.h.state("messages");
	assert.ok(cursor);

	const second = await runOnce({ messages: cursor }, answer, cap);
	assert.deepEqual(
		second.ids.sort(),
		[OLD[4], REPLIES[2]?.ts, REPLIES[3]?.ts].map(id).sort(),
		"the parent is read again as a message; of the replies, only those after the last one read",
	);
	assert.equal(second.coverage?.covered, 1);
	assert.deepEqual(second.h.gaps(), []);
});

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

test("a history continuation is cut to the grant's current window, and dropped when it falls outside", async () => {
	const store = OLD.map((ts) => message(ts));
	const cap = { history: 2 };
	// Wide grant: the run stops after the two newest messages.
	const first = await runOnce(
		{},
		server(() => store),
		cap,
	);
	assert.deepEqual(first.ids, [OLD[4], OLD[3]].map(id));
	const cursor = first.h.state("messages");
	assert.ok(cursor);

	// The grant narrows to start between OLD[1] and OLD[2]: only OLD[2] is
	// still readable below the stop.
	const since = iso(Number(OLD[2]) - DAY);
	const narrowed = await runOnce(
		{ messages: cursor },
		server(() => store),
		cap,
		{ since },
	);
	const sinceSec = Date.parse(since) / 1000;
	for (const emitted of narrowed.ids) {
		assert.ok(
			Number(emitted.split(":")[1]) >= sinceSec,
			`${emitted} is outside the narrowed window`,
		);
	}
	assert.ok(narrowed.ids.includes(id(OLD[2])));
	assert.ok(!narrowed.ids.includes(id(OLD[1])));
	assert.ok(!narrowed.ids.includes(id(OLD[0])));

	// The grant narrows past the stop point: the continuation is dropped.
	const later = await runOnce(
		{ messages: cursor },
		server(() => store),
		cap,
		{ since: iso(Number(OLD[3]) + DAY) },
	);
	assert.deepEqual(
		later.ids.filter((emitted) => emitted !== id(OLD[4])),
		[],
		"nothing below the narrowed window is read",
	);
	assert.deepEqual(later.coverage?.gap_keys ?? [], []);
	assert.equal(
		Object.hasOwn(later.h.state("messages") ?? {}, "history_continuations"),
		false,
	);
});

test("a thread continuation reads only the replies inside the grant's current window", async () => {
	const parent = message(OLD[4], {
		reply_count: 4,
		latest_reply: stamp(M5 + 4),
		thread_ts: OLD[4],
	});
	const REPLIES = [1, 2, 3, 4].map((n) =>
		message(stamp(M5 + n), { thread_ts: OLD[4] }),
	);
	const replies = { [OLD[4] as string]: [parent, ...REPLIES] };
	const answer = server(
		() => [parent],
		() => replies,
	);
	const first = await runOnce({}, answer, { thread: 2 });
	const cursor = first.h.state("messages");
	assert.ok(cursor);
	assert.deepEqual(first.ids.sort(), [OLD[4], REPLIES[0]?.ts].map(id).sort());

	// The grant narrows to start after the second reply.
	const narrowed = await runOnce(
		{ messages: cursor },
		answer,
		{},
		{
			since: iso(M5 + 3),
		},
	);
	assert.deepEqual(
		narrowed.ids.sort(),
		[REPLIES[2]?.ts, REPLIES[3]?.ts].map(id).sort(),
		"replies before the narrowed start are not read or emitted",
	);
});

test("a catch-up head that hits the cap twice on a checkpointed channel does not request the same head again", async () => {
	const store = OLD.map((ts) => message(ts));
	// Run 1 reads everything there is and checkpoints the channel at OLD[4].
	const settled = await runOnce(
		{},
		server(() => store),
		{},
	);
	let cursor = settled.h.state("messages");
	assert.ok(cursor);

	// Six new messages arrive, ten days apart: more than a two-page cap.
	const fresh = [1, 2, 3, 4, 5, 6].map((n) => stamp(M5 + n * 10 * DAY));
	for (const ts of fresh) store.push(message(ts));
	const cap = { history: 2 };
	const seen: string[][] = [];
	let gapKeys: Array<string | number> = [];
	for (let run = 0; run < 6; run += 1) {
		const next = await runOnce(
			{ messages: cursor },
			server(() => store),
			cap,
		);
		seen.push(next.ids);
		gapKeys = next.coverage?.gap_keys ?? [];
		cursor = next.h.state("messages") ?? cursor;
		if (gapKeys.length === 0) break;
	}
	assert.deepEqual(
		seen[0],
		[fresh[5], fresh[4]].map(id),
		"the first catch-up run reads the two newest",
	);
	assert.ok(
		!seen[1]?.includes(id(fresh[4])),
		"the second run does not request the head the first run already read",
	);
	assert.ok(seen[1]?.includes(id(fresh[3])), "the second run makes progress");
	assert.deepEqual(gapKeys, [], "the channel stabilizes");
	assert.deepEqual(
		new Set(seen.flat()),
		new Set([...fresh, OLD[4]].map(id)),
		"every new message is read",
	);
});

const channelState = (h: { state(stream: string): unknown }) =>
	h.state("messages") as {
		channel_last_ts?: Record<string, string>;
		history_continuations?: Record<string, { latest: string; oldest: number }>;
		replies_checked_ts?: number;
		thread_continuations?: Record<string, Record<string, string>>;
	};

test("a resumed history read stays under a grant whose until narrows, and the unread part waits for a wider grant", async () => {
	const MID = stamp(Math.floor((Number(OLD[2]) + Number(OLD[3])) / 2));
	const store = [...OLD, MID].map((ts) => message(ts));
	// Wide grant: stops after the two newest messages.
	const first = await runOnce(
		{},
		server(() => store),
		{ history: 2 },
	);
	assert.deepEqual(first.ids, [OLD[4], OLD[3]].map(id));
	const cursor = first.h.state("messages");

	// The grant's until narrows to just above OLD[2].
	const until = iso(Number(OLD[2]) + DAY);
	const untilSec = Date.parse(until) / 1000;
	const narrowed = await runOnce(
		{ messages: cursor },
		server(() => store),
		{},
		{ until },
	);
	assert.deepEqual(
		narrowed.ids.sort(),
		[OLD[2], OLD[1], OLD[0]].map(id).sort(),
	);
	for (const call of narrowed.api.calls) {
		if (!call.method.startsWith("conversations.")) continue;
		assert.ok(
			call.params.latest !== undefined &&
				Number(call.params.latest) <= untilSec,
			`${call.method} asked for ${call.params.latest ?? "no latest"}`,
		);
	}
	const after = channelState(narrowed.h);
	for (const ts of Object.values(after.channel_last_ts ?? {})) {
		assert.ok(Number(ts) < untilSec, "the cursor stays inside until");
	}
	assert.ok((after.replies_checked_ts ?? Infinity) <= untilSec);
	// What lies between the new until and the stop point is still owed.
	assert.equal(Object.values(after.history_continuations ?? {}).length, 1);

	// A wider grant later reads it.
	const wide = await runOnce(
		{ messages: narrowed.h.state("messages") },
		server(() => store),
		{},
	);
	assert.ok(wide.ids.includes(id(MID)));
});

test("a thread continuation stays under a grant whose until narrows, and the later replies wait for a wider grant", async () => {
	const parent = message(OLD[4], {
		reply_count: 4,
		latest_reply: stamp(M5 + 4),
		thread_ts: OLD[4],
	});
	const REPLIES = [1, 2, 3, 4].map((n) =>
		message(stamp(M5 + n), { thread_ts: OLD[4] }),
	);
	const replies = { [OLD[4] as string]: [parent, ...REPLIES] };
	const answer = server(
		() => [parent],
		() => replies,
	);
	const first = await runOnce({}, answer, { thread: 2 });
	const cursor = first.h.state("messages");
	assert.ok(cursor);

	const until = iso(M5 + 3);
	const untilSec = Date.parse(until) / 1000;
	const narrowed = await runOnce({ messages: cursor }, answer, {}, { until });
	// The head walk re-reads the parent; the replies stop short of until.
	assert.deepEqual(
		narrowed.ids.sort(),
		[OLD[4], REPLIES[1]?.ts].map(id).sort(),
	);
	for (const call of narrowed.api.calls) {
		if (call.method !== "conversations.replies") continue;
		assert.ok(
			call.params.latest !== undefined &&
				Number(call.params.latest) <= untilSec,
			`replies asked for ${call.params.latest ?? "no latest"}`,
		);
	}
	const after = channelState(narrowed.h);
	assert.ok((after.replies_checked_ts ?? Infinity) <= untilSec);
	const owed = Object.values(after.thread_continuations ?? {})[0] ?? {};
	assert.ok(Number(owed[OLD[4] as string]) <= untilSec);

	const wide = await runOnce(
		{ messages: narrowed.h.state("messages") },
		answer,
		{},
	);
	for (const reply of [REPLIES[2], REPLIES[3]]) {
		assert.ok(wide.ids.includes(id(reply?.ts)), "the later replies are read");
	}
});

test("nothing after the grant's until is emitted or checkpointed even if Slack ignores the bound", async () => {
	const store = OLD.map((ts) => message(ts));
	const inner = server(() => store);
	// A stand-in that drops `latest`, as if Slack served past the bound.
	const ignoring = (call: ApiCall): unknown => {
		const { latest: _latest, ...params } = call.params;
		return inner({ ...call, params });
	};
	const until = iso(Number(OLD[3]) - DAY);
	const untilSec = Date.parse(until) / 1000;
	const run = await runOnce({}, ignoring, {}, { until });
	assert.deepEqual(run.ids.sort(), [OLD[2], OLD[1], OLD[0]].map(id).sort());
	const after = channelState(run.h);
	for (const ts of Object.values(after.channel_last_ts ?? {})) {
		assert.ok(Number(ts) < untilSec);
	}
});
