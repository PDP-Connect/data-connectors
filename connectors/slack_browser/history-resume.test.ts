// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A conversation whose history (or one thread) is longer than a run's page
// cap must finish over several runs: the run that hits the cap records where
// it stopped, the next run resumes older history from there and still reads
// new messages from the top.

import assert from "node:assert/strict";
import test from "node:test";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import { collectSlackBrowser, startSlackRunBudget } from "./collector.ts";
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

test("an edit of a recent message arrives while older history is still owed", async () => {
	const recent = [stamp(M5 + 3 * DAY), stamp(M5 + 4 * DAY)];
	const store = [...OLD, ...recent].map((ts) => message(ts));
	const cap = { history: 2 };
	const first = await runOnce({}, server(() => store), cap);
	assert.deepEqual(first.ids, [recent[1], recent[0]].map(id));

	Object.assign(store.at(-2) as object, { text: "Edited later" });
	const second = await runOnce({ messages: first.h.state("messages") }, server(() => store), cap);
	assert.ok(
		second.h.of("messages").some((m) => m.id === id(recent[0]) && m.text === "Edited later"),
	);
	// The owed history keeps its whole share of pages.
	assert.ok(second.ids.includes(id(OLD[4])) && second.ids.includes(id(OLD[3])));
	assert.equal(second.coverage?.covered, 0);
	assert.ok(second.h.state("messages")?.history_continuations);
});

test("a recent message that cannot be read does not hold the owed older history back", async () => {
	const recent = [stamp(M5 + 3 * DAY), stamp(M5 + 4 * DAY)];
	const store = [...OLD, ...recent].map((ts) => message(ts));
	const cap = { history: 2 };
	const first = await runOnce({}, server(() => store), cap);
	const seen = new Set(first.ids);

	// Slack now gives a stored message of the last week in an unknown form.
	Object.assign(store.at(-2) as object, { ts: Number(recent[0]) });
	let state = first.h.state("messages");
	for (let sync = 0; sync < 2; sync += 1) {
		const next = await runOnce({ messages: state }, server(() => store), cap);
		for (const each of next.ids) seen.add(each);
		state = next.h.state("messages");
	}
	for (const ts of OLD.slice(1)) assert.ok(seen.has(id(ts)), ts);
});

test("a temporarily excluded Slack tail is read when the grant widens", async () => {
	const answer = server(() => OLD.map((ts) => message(ts)));
	const first = await runOnce({}, answer, { history: 3 });
	const firstState = first.h.state("messages");
	assert.ok(firstState?.history_continuations);
	const since = new Date((M5 - 45 * DAY) * 1000).toISOString();
	const narrow = await runOnce(
		{ messages: firstState },
		answer,
		{ history: 10 },
		{ since },
	);
	assert.ok(narrow.h.state("messages")?.history_continuations);
	const owed = [OLD[0], OLD[1]].map(id);
	assert.ok(narrow.ids.every((value) => !owed.includes(value)));
	const wide = await runOnce({ messages: narrow.h.state("messages") }, answer, {
		history: 10,
	});
	assert.deepEqual(
		[...first.ids, ...narrow.ids, ...wide.ids]
			.filter((value) => owed.includes(value))
			.sort(),
		owed.sort(),
	);
	assert.equal(
		Object.hasOwn(wide.h.state("messages") ?? {}, "history_continuations"),
		false,
	);
});

test("the since edge is read now and the preceding microsecond after widening", async () => {
	const boundary = M5 - 70 * DAY;
	const exact = `${boundary}.000000`;
	const below = `${boundary - 1}.999999`;
	const edges = [id(exact), id(below)];
	const rows = [
		...OLD.map((ts) => message(ts)),
		message(exact),
		message(below),
	];
	const answer = server(() => rows);
	const first = await runOnce({}, answer, { history: 3 });
	assert.ok(first.h.state("messages")?.history_continuations);
	const narrow = await runOnce(
		{ messages: first.h.state("messages") },
		answer,
		{ history: 10 },
		{ since: new Date(boundary * 1000).toISOString() },
	);
	assert.deepEqual(
		narrow.ids.filter((value) => edges.includes(value)),
		[id(exact)],
	);
	const wide = await runOnce({ messages: narrow.h.state("messages") }, answer, {
		history: 10,
	});
	assert.deepEqual(
		wide.ids.filter((value) => edges.includes(value)),
		[id(below)],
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

test("a history continuation is cut to the grant's current window, and kept owed when it falls outside", async () => {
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

	// The grant narrows past the stop point: nothing below it is read now, and
	// the continuation stays owed for a later, wider grant.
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
	assert.ok(
		later.h.state("messages")?.history_continuations,
		"the debt below the narrowed window is kept for a wider grant",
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

test("a thread reply owed below a narrowed start is recovered when the original floor is restored", async () => {
	const parent = message(OLD[4], {
		reply_count: 4,
		latest_reply: stamp(M5 + 4),
		thread_ts: OLD[4],
	});
	const REPLIES = [1, 2, 3, 4].map((n) =>
		message(stamp(M5 + n), { thread_ts: OLD[4] }),
	);
	// A much newer message moves the cursor far past the thread, so a later
	// run can only reach the owed reply through its saved continuation, not
	// by scanning the head or the month below it again.
	const newer = message(stamp(M5 + 90 * DAY));
	const replies = { [OLD[4] as string]: [parent, ...REPLIES] };
	const answer = server(
		() => [parent, newer],
		() => replies,
	);
	// A broad run caps inside the thread, owing the replies after the first.
	const first = await runOnce({}, answer, { thread: 2 });
	const cursor = first.h.state("messages");
	assert.ok(cursor);
	assert.ok(first.ids.includes(id(REPLIES[0]?.ts)));
	assert.ok(!first.ids.includes(id(REPLIES[1]?.ts)));

	// The grant narrows to start above the second, still-owed reply: the
	// covered suffix is read, nothing out of scope is emitted, and the
	// reply below the start stays owed rather than being settled.
	const narrowed = await runOnce({ messages: cursor }, answer, {}, {
		since: iso(M5 + 3),
	});
	assert.deepEqual(
		narrowed.ids.sort(),
		[newer.ts, REPLIES[2]?.ts, REPLIES[3]?.ts].map(id).sort(),
		"only the replies inside the narrowed window are emitted",
	);
	assert.ok(
		narrowed.h.state("messages")?.thread_continuations,
		"the reply below the narrowed start stays owed",
	);

	// Restoring the original floor recovers that same reply, once.
	const wide = await runOnce(
		{ messages: narrowed.h.state("messages") },
		answer,
		{},
	);
	assert.ok(
		wide.ids.includes(id(REPLIES[1]?.ts)),
		"the owed reply below the narrowed start is recovered",
	);
	const delivered = [...first.ids, ...narrowed.ids, ...wide.ids].filter(
		(value) => value === id(REPLIES[1]?.ts),
	);
	assert.equal(delivered.length, 1);
	assert.equal(
		Object.hasOwn(wide.h.state("messages") ?? {}, "thread_continuations"),
		false,
		"a finished thread carries no continuation",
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

test("a dense week makes steady tail progress while new messages arrive", async () => {
	const stamps = [1, 2, 3, 4, 5, 6].map((n) => stamp(M5 + n * 3600));
	const rows = stamps.map((ts) => message(ts));
	const arrival = stamp(M5 + 7 * 3600);
	let state: Record<string, unknown> = {};
	const seen = new Set<string>();
	let finished = false;
	for (let i = 0; i < 6; i += 1) {
		const run = await runOnce(state, server(() => rows), { history: 2 });
		for (const key of run.ids) seen.add(key);
		if (i === 0) rows.push(message(arrival));
		state = { messages: run.h.state("messages") };
		if (run.coverage?.covered === 1) {
			finished = true;
			break;
		}
	}
	assert.ok(finished, "the week settles within bounded runs");
	assert.deepEqual(seen, new Set([...stamps, arrival].map(id)));
});

const channelState = (h: { state(stream: string): unknown }) =>
	h.state("messages") as {
		channel_last_ts?: Record<string, string>;
		history_continuations?: Record<string, { latest: string; oldest: number }>;
		replies_checked_by_team?: Record<string, number>;
		thread_continuations?: Record<
			string,
			Record<string, string | Array<{ after: string; latest?: string }>>
		>;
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
	assert.ok((after.replies_checked_by_team?.[TEAM.id] ?? Infinity) <= untilSec);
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
	assert.ok((after.replies_checked_by_team?.[TEAM.id] ?? Infinity) <= untilSec);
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

// ─── Owed intervals and exact grant boundaries ───────────────────────────

const BASE = M5 - 90 * DAY;
/** A message `days` days after BASE; `exact` puts it on the whole second. */
const at = (days: number, fraction = "000100") =>
	`${BASE + days * DAY}.${fraction}`;

test("a narrowed grant whose tail hits the cap keeps the part above its until owed, and a wider grant reads it once", async () => {
	// Days 30 and 20 are read first (page cap 2): the stop point is day 20, the top day 30.
	const days = [30, 20, 15, 10, 8, 5, 3, 1];
	const exactlyAtUntil = at(10, "000000");
	const store = days.map((d) => message(d === 10 ? exactlyAtUntil : at(d)));
	const first = await runOnce(
		{},
		server(() => store),
		{ history: 2 },
	);
	assert.deepEqual(first.ids, [at(30), at(20)].map(id));

	// The until narrows to day 10 and the tail below it hits the cap at day 5.
	const until = iso(BASE + 10 * DAY);
	const second = await runOnce(
		{ messages: first.h.state("messages") },
		server(() => store),
		{ history: 2 },
		{ until },
	);
	assert.deepEqual(second.ids, [at(8), at(5)].map(id));

	// A wide grant reads what is owed: everything from day 10 up to day 20
	// (the message exactly at the old until included) and the rest below day 5.
	const third = await runOnce(
		{ messages: second.h.state("messages") },
		server(() => store),
		{},
	);
	const all = [...first.ids, ...second.ids, ...third.ids];
	for (const ts of store.map((m) => m.ts)) {
		assert.equal(
			all.filter((value) => value === id(ts)).length >= 1,
			true,
			`${ts} was never delivered`,
		);
	}
	assert.equal(
		all.filter((value) => value === id(at(15))).length,
		1,
		"a message above the old until, beyond the head lookback, arrives once",
	);
	assert.equal(
		all.filter((value) => value === id(exactlyAtUntil)).length,
		1,
		"a message exactly at the old until arrives once",
	);
	assert.deepEqual(
		Object.values(channelState(third.h).history_continuations ?? {}),
		[],
	);
});

test("a narrowed grant whose tail completes still reads a message exactly at the old until later", async () => {
	const exactlyAtUntil = at(10, "000000");
	const store = [30, 20, 15, 10, 8, 5].map((d) =>
		message(d === 10 ? exactlyAtUntil : at(d)),
	);
	const first = await runOnce(
		{},
		server(() => store),
		{ history: 2 },
	);
	const second = await runOnce(
		{ messages: first.h.state("messages") },
		server(() => store),
		{},
		{ until: iso(BASE + 10 * DAY) },
	);
	assert.deepEqual(second.ids.sort(), [at(8), at(5)].map(id).sort());
	const third = await runOnce(
		{ messages: second.h.state("messages") },
		server(() => store),
		{},
	);
	assert.ok(third.ids.includes(id(exactlyAtUntil)));
	assert.ok(third.ids.includes(id(at(15))));
});

test("a grant starting inside a second never emits an earlier message of that second", async () => {
	const sinceSec = BASE + 5 * DAY + 0.5;
	const store = [
		message(`${BASE + 5 * DAY}.250000`),
		message(`${BASE + 5 * DAY}.500000`),
		message(`${BASE + 5 * DAY}.750000`),
		message(at(9)),
	];
	const run = await runOnce(
		{},
		server(() => store),
		{},
		{ since: new Date(sinceSec * 1000).toISOString() },
	);
	assert.deepEqual(
		run.ids.sort(),
		[`${BASE + 5 * DAY}.500000`, `${BASE + 5 * DAY}.750000`, at(9)]
			.map(id)
			.sort(),
		"a row exactly at since is kept and an earlier one in the same second is not",
	);
	const cursor = channelState(run.h);
	assert.ok(
		Object.values(cursor.channel_last_ts ?? {}).every(
			(ts) => Number(ts) >= sinceSec,
		),
	);
});

test("a message exactly at a whole-second since is read", async () => {
	const exact = `${BASE + 5 * DAY}.000000`;
	const store = [message(exact), message(at(9)), message(at(2))];
	const run = await runOnce(
		{},
		server(() => store),
		{},
		{ since: iso(BASE + 5 * DAY) },
	);
	assert.deepEqual(run.ids.sort(), [exact, at(9)].map(id).sort());
});

test("a thread reply exactly at since is read", async () => {
	const parentTs = at(9);
	const exact = `${BASE + 5 * DAY}.000000`;
	const parent = message(parentTs, {
		reply_count: 2,
		latest_reply: at(9, "500000"),
		thread_ts: parentTs,
	});
	const replies = {
		[parentTs]: [
			parent,
			message(exact, { thread_ts: parentTs }),
			message(at(9, "500000"), { thread_ts: parentTs }),
		],
	};
	const run = await runOnce(
		{},
		server(
			() => [parent],
			() => replies,
		),
		{},
		{ since: iso(BASE + 5 * DAY) },
	);
	assert.ok(run.ids.includes(id(exact)));
});

/**
 * Slack with these channels, where every page takes `minutes` on a fake clock.
 * `teamOf` names the workspace that lists a channel; without it, all do.
 */
function slowServer(
	channels: Record<string, () => Array<Record<string, unknown>>>,
	minutes: number,
	replies?: () => Record<string, Array<Record<string, unknown>>>,
	teamOf?: (channel: string) => string,
) {
	const clock = { now: 0 };
	const read: string[] = [];
	const asked = { team: TEAM.id };
	const answer = (call: ApiCall): unknown => {
		const { method, params } = call;
		if (method === "users.conversations") {
			return {
				ok: true,
				channels: Object.keys(channels)
					.filter((channel) => (teamOf?.(channel) ?? asked.team) === asked.team)
					.map((channel) => ({
						...channelList.channels.find((c) => c.id === CHANNEL),
						id: channel,
					})),
			};
		}
		if (method.startsWith("conversations.")) {
			clock.now += minutes * 60_000;
			if (method === "conversations.history") read.push(String(params.channel));
		}
		return server(channels[String(params.channel)] ?? (() => []), replies)(call);
	};
	return { answer, asked, clock, read };
}

async function timedRun(
	state: Record<string, unknown>,
	slack: ReturnType<typeof slowServer>,
	mode: "full_refresh" | "incremental" = "incremental",
	host: { dropsPlaceBesideNotice?: boolean } = { dropsPlaceBesideNotice: false },
	teams: readonly (typeof TEAM)[] = [TEAM],
	streams: readonly string[] = ["messages"],
) {
	const h = harness(streams, { mode, state });
	const api = fakeApi(slack.answer);
	await collectSlackBrowser(
		{ ...h.ctx, ...host },
		{
			api: {
				call: (team, ...rest) => {
					slack.asked.team = team;
					return api.call(team, ...rest);
				},
			},
			budget: startRunWallClockBudget(() => slack.clock.now, slack.clock.now),
			concurrency: 1,
			now: () => FIXTURE_NOW,
		},
		teams,
		{ ...DEFAULT_OPTIONS, lookbackDays: 0 },
	);
	return {
		ids: h.of("messages").map((m) => String(m.id)),
		more: h.skips().filter((m) => m.continuation !== undefined),
		plainSkips: h.messages.filter(
			(m) => m.type === "SKIP_RESULT" && !m.continuation,
		),
		gaps: h.gaps(),
		coverage: h.coverage(),
		state: { messages: h.state("messages") } as Record<string, unknown>,
	};
}

/** Sync until nothing is left, as the server does after "more to come". */
async function untilDone(
	slack: ReturnType<typeof slowServer>,
	mode: "full_refresh" | "incremental" = "incremental",
	state: Record<string, unknown> = {},
	teams: readonly (typeof TEAM)[] = [TEAM],
) {
	const part = (from: Record<string, unknown>) =>
		timedRun(from, slack, mode, { dropsPlaceBesideNotice: false }, teams);
	const runs = [await part(state)];
	while ((runs.at(-1)?.more.length ?? 0) > 0) {
		assert.ok(runs.length < 30, "the syncs never finish");
		runs.push(await part(runs.at(-1)?.state ?? {}));
	}
	return runs;
}

// 60 messages, thirty days apart, oldest first.
const LONG = Array.from({ length: 60 }, (_, n) =>
	message(stamp(M5 - (59 - n) * 30 * DAY)),
);

for (const mode of ["incremental", "full_refresh"] as const) {
	test(`an hour of history is read in parts of 18 minutes, nothing twice and nothing skipped (${mode})`, async () => {
		const slack = slowServer({ [CHANNEL]: () => LONG }, 1);
		const runs = await untilDone(slack, mode);
		assert.ok(runs.length >= 4, `${runs.length} syncs`);
		assert.equal(runs[0]?.ids.length, 18);
		const old = LONG.slice(0, -1).map((m) => id(String(m.ts)));
		const got = runs.flatMap((run) => run.ids);
		assert.deepEqual(
			got.filter((key) => old.includes(key)).sort(),
			[...old].sort(),
		);
		assert.ok(got.includes(id(String(LONG.at(-1)?.ts))));
		for (const run of runs) {
			assert.deepEqual([run.plainSkips, run.gaps], [[], []]);
		}
	});
}

test("conversations a sync had no time for come first in the next one", async () => {
	const names = Array.from({ length: 40 }, (_, n) => `C00000000${n + 10}`);
	const slack = slowServer(
		Object.fromEntries(names.map((name) => [name, () => [message(OLD[4])]])),
		1,
	);
	const first = await timedRun({}, slack);
	assert.equal(first.ids.length, 18);
	assert.equal(first.more.length, 1);
	slack.read.length = 0;
	const second = await timedRun(first.state, slack);
	assert.deepEqual(slack.read.slice(0, 2), names.slice(18, 20));
	slack.read.length = 0;
	await timedRun(second.state, slack);
	const all = new Set([...first.ids, ...second.ids]);
	assert.equal(slack.read[0], names[all.size]);
});

const FORTY = Array.from({ length: 40 }, (_, n) => `C00000000${n + 10}`);
const oneEach = () =>
	Object.fromEntries(FORTY.map((name) => [name, () => [message(OLD[4])]]));
const cursorOf = (run: { state: Record<string, unknown> } | undefined) =>
	run?.state.messages as Record<string, unknown>;

for (const mode of ["incremental", "full_refresh"] as const) {
	test(`the parts end once every conversation was read, and the next sync reads all again (${mode})`, async () => {
		const slack = slowServer(oneEach(), 1);
		const runs = await untilDone(slack, mode);
		assert.equal(runs.length, 3);
		assert.deepEqual(slack.read, FORTY, "each once, in order");
		const last = cursorOf(runs.at(-1));
		assert.deepEqual([last.unfinished, last.full_read], [undefined, undefined]);
		slack.read.length = 0;
		await untilDone(slack, "incremental", runs.at(-1)?.state);
		assert.deepEqual(slack.read, FORTY);
	});
}

test("a second workspace is read when the first alone takes longer than a sync", async () => {
	const other = { ...TEAM, id: "T0000000002", name: "Second" };
	const second = FORTY.slice(30);
	const slack = slowServer(oneEach(), 1, undefined, (channel) =>
		second.includes(channel) ? other.id : TEAM.id,
	);
	const runs = await untilDone(slack, "incremental", {}, [TEAM, other]);
	assert.deepEqual([...slack.read].sort(), FORTY);
	assert.equal(runs.length, 3);
});

for (const streams of [["messages", "message_attachments", "reactions"], ["reactions"]]) {
	test(`each requested stream has its own matching continuation (${streams.join(",")})`, async () => {
		const channels = streams.length === 1
			? Object.fromEntries(FORTY.map((name) => [name, () => [message(OLD[3]), message(OLD[4])]]))
			: oneEach();
		const slack = slowServer(channels, 1);
		let state: Record<string, unknown> = {};
		for (let n = 0; ; n += 1) {
			assert.ok(n < 30, "parts end");
			const run = await timedRun(state, slack, "incremental", { dropsPlaceBesideNotice: false }, [TEAM], streams);
			const partial = run.more.length > 0;
			assert.equal(run.more.length, partial ? streams.length : 0);
			for (const stream of streams) {
				const coverage = run.coverage.find((entry) => entry.stream === stream);
				assert.ok(coverage);
				const notices = run.more.filter((entry) => entry.stream === stream);
				assert.equal(notices.length, partial ? 1 : 0);
				if (partial) {
					assert.equal(notices[0]?.continuation?.considered, coverage.considered);
					assert.equal(notices[0]?.continuation?.covered, coverage.covered);
				}
			}
			state = run.state;
			if (!partial) {
				assert.ok(n >= 2);
				break;
			}
		}
	});
}

test("the parts also go on when Slack does not name everyone behind a reaction", async () => {
	const reactions = [{ count: 3, name: "wave", users: ["U0000000001"] }];
	const slack = slowServer(
		Object.fromEntries(
			FORTY.map((name) => [name, () => [message(OLD[4], { reactions })]]),
		),
		1,
	);
	const answer = slack.answer;
	slack.answer = (call) =>
		call.method === "reactions.get"
			? { error: "message_not_found", ok: false }
			: answer(call);
	const host = { dropsPlaceBesideNotice: false };
	const run = await timedRun({}, slack, "incremental", host, [TEAM], [
		"reactions",
	]);
	const coverage = run.coverage.find((entry) => entry.stream === "reactions");
	assert.deepEqual([coverage?.considered, coverage?.covered], [18, 0]);
	assert.deepEqual(
		run.more.map((notice) => [notice.stream, notice.continuation?.covered]),
		[["reactions", 0]],
	);
});

test("the workspace that waited longest is read first", async () => {
	const other = { ...TEAM, id: "T0000000002", name: "Second" };
	const late = "C0000000099";
	const slack = slowServer(
		{ [CHANNEL]: () => LONG, [late]: () => [message(OLD[4])] },
		1,
		undefined,
		(channel) => (channel === late ? other.id : TEAM.id),
	);
	const teams = [TEAM, other];
	const host = { dropsPlaceBesideNotice: false };
	const first = await timedRun({}, slack, "incremental", host, teams);
	slack.read.length = 0;
	await timedRun(first.state, slack, "incremental", host, teams);
	assert.equal(slack.read[0], late);
});

test("a conversation that is gone does not keep the parts going", async () => {
	const channels = oneEach();
	const slack = slowServer(channels, 1);
	const first = await timedRun({}, slack);
	for (const name of FORTY.slice(18)) delete channels[name];
	const second = await timedRun(first.state, slack);
	assert.deepEqual(second.more, []);
	assert.equal(cursorOf(second).unfinished, undefined);
	slack.read.length = 0;
	await timedRun(second.state, slack);
	assert.deepEqual(slack.read, FORTY.slice(0, 18));
});

for (const inSecondWorkspace of [false, true]) {
	test(`a conversation appearing between parts waits until ordinary sync (second workspace: ${inSecondWorkspace})`, async () => {
		const channels = oneEach();
		const late = "C0000000099";
		const other = { ...TEAM, id: "T0000000002", name: "Second" };
		const teams = inSecondWorkspace ? [TEAM, other] : [TEAM];
		const slack = slowServer(channels, 1, undefined, (channel) =>
			inSecondWorkspace && channel === late ? other.id : TEAM.id,
		);
		const first = await timedRun({}, slack, "incremental", { dropsPlaceBesideNotice: false }, teams);
		assert.equal(first.more.length, 1);
		channels[late] = () => OLD.map((ts) => message(ts));
		const runs = [first, ...await untilDone(slack, "incremental", first.state, teams)];
		assert.equal(runs.length, 3);
		assert.deepEqual(slack.read, FORTY);
		assert.ok(runs.flatMap((run) => run.ids).every((key) => !key.startsWith(`${late}:`)));
		assert.equal(cursorOf(runs.at(-1)).unfinished, undefined);
		slack.read.length = 0;
		const ordinary = await untilDone(slack, "incremental", runs.at(-1)?.state, teams);
		assert.deepEqual(
			ordinary.flatMap((run) => run.ids).filter((key) => key.startsWith(`${late}:`)).sort(),
			OLD.map((ts) => `${late}:${ts}`).sort(),
		);
		assert.equal(slack.read.filter((name) => name === late).length, OLD.length);
	});
}

test("replies are looked for since the first of the parts, not since the last", async () => {
	const checkedOf = (run: Parameters<typeof cursorOf>[0]) =>
		cursorOf(run).replies_checked_by_team as Record<string, number>;
	for (const savedBy of ["this version", "a version with one time for all"]) {
		const slack = slowServer(oneEach(), 1);
		const first = await timedRun({}, slack);
		const started = Number(checkedOf(first)[TEAM.id]) - 3600;
		// "T-out" is a workspace that is signed out: its time stays as it is.
		const { replies_checked_by_team: _, ...older } = cursorOf(first);
		const state = {
			messages:
				savedBy === "this version"
					? {
							...cursorOf(first),
							replies_checked_by_team: { [TEAM.id]: started, "T-out": 5 },
						}
					: { ...older, replies_checked_ts: started },
		};
		const runs = await untilDone(slack, "incremental", state);
		assert.equal(checkedOf(runs.at(-1))[TEAM.id], started, savedBy);
		const next = await timedRun(runs.at(-1)?.state ?? {}, slack);
		assert.ok(Number(checkedOf(next)[TEAM.id]) > started, savedBy);
		if (savedBy === "this version") assert.equal(checkedOf(next)["T-out"], 5);
	}
});

test("a long thread stops between two pages and goes on after the last reply read", async () => {
	const parent = String(OLD[4]);
	const answers = Array.from({ length: 30 }, (_, n) =>
		message(stamp(M5 + 60 * (n + 1)), { thread_ts: parent }),
	);
	const head = message(parent, {
		thread_ts: parent,
		reply_count: answers.length,
		latest_reply: answers.at(-1)?.ts,
	});
	const slack = slowServer({ [CHANNEL]: () => [head] }, 1, () => ({
		[parent]: [head, ...answers],
	}));
	const runs = await untilDone(slack);
	assert.ok(runs.length >= 2);
	const got = runs.flatMap((run) => run.ids);
	for (const answer of answers) {
		assert.equal(got.filter((key) => key === id(String(answer.ts))).length, 1);
	}
});

for (const variant of ["old", "waiting conversation", "recent"] as const) {
	test(`searched replies finish over parts (${variant})`, async () => {
		const other = "C0000000099";
		const parents = Array.from({ length: 40 }, (_, n) =>
			stamp(M5 - (variant === "recent" ? 3600 : 80 * DAY) + n * 2),
		);
		const replies = parents.map((parent, n) =>
			message(stamp(M5 + 60 * (n + 1)), { thread_ts: parent }),
		);
		const heads = parents.map((parent, n) => message(parent, {
			thread_ts: parent, latest_reply: replies[n]?.ts, reply_count: 1,
		}));
		const store = [message(OLD[4])];
		const elsewhere = [message(OLD[4])];
		const channels: Record<string, () => Array<Record<string, unknown>>> = { [CHANNEL]: () => store };
		if (variant === "waiting conversation") channels[other] = () => elsewhere;
		let active = false;
		const slack = slowServer(channels, 1, () => Object.fromEntries(
			parents.map((parent, n) => [parent, [heads[n], replies[n]]]),
		) as Record<string, Array<Record<string, unknown>>>);
		const answer = slack.answer;
		const topReads: string[] = [];
		slack.answer = (call) => {
			if (call.method === "search.messages") return {
				ok: true,
				messages: {
					total: active ? parents.length : 0,
					matches: active ? parents.map((parent) => ({
						channel: { id: CHANNEL },
						permalink: `https://example.test/archives/${CHANNEL}/p0?thread_ts=${parent}`,
					})) : [],
					paging: { page: 1, pages: 1 },
				},
			};
			if (call.method === "conversations.replies" && call.params.oldest === undefined && call.params.cursor === undefined) {
				topReads.push(String(call.params.ts));
			}
			return answer(call);
		};
		const initial = await timedRun({}, slack);
		assert.deepEqual(initial.more, []);
		active = true;
		store.push(...heads);
		if (variant === "waiting conversation") {
			elsewhere.push(...Array.from({length: 40}, (_, n) => message(stamp(M5 + n + 1))));
		}
		const runs = await untilDone(slack, "incremental", initial.state);
		const got = runs.flatMap((run) => run.ids);
		for (const reply of replies) assert.ok(got.includes(id(String(reply.ts))), String(reply.ts));
		assert.equal(cursorOf(runs.at(-1)).unfinished, undefined);
		if (variant !== "recent") assert.deepEqual([...topReads].sort(), [...parents].sort());
		if (variant === "waiting conversation") {
			const carried = runs.slice(0, -1).map((run) =>
				(cursorOf(run).unfinished as Record<string, {threads_read?: string[]}> | undefined)?.[`${TEAM.id}/${CHANNEL}`]?.threads_read,
			);
			assert.ok(carried.some((list, n) => list && list.length > 0 && JSON.stringify(list) === JSON.stringify(carried[n + 1])));
		}
	});
}

test("a sync gets one page further even when its time is up before it reads", async () => {
	const slack = slowServer({ [CHANNEL]: () => LONG }, 60);
	const first = await timedRun({}, slack);
	const second = await timedRun(first.state, slack);
	assert.deepEqual(first.ids, [id(String(LONG.at(-1)?.ts))]);
	assert.ok(second.ids.includes(id(String(LONG.at(-2)?.ts))));
});

for (const [what, host] of [
	["says nothing, as the phone,", {}],
	["drops the place beside a notice", { dropsPlaceBesideNotice: true }],
] as const) {
	test(`where the app ${what} a sync reads to the end`, async () => {
		const slack = slowServer({ [CHANNEL]: () => LONG }, 1);
		const run = await timedRun({}, slack, "incremental", host);
		assert.deepEqual([run.ids.length, run.more], [60, []]);
	});
}

test("a run reads for three hours, because a person must start the next one", () => {
	let now = 0;
	const budget = startSlackRunBudget(() => now);
	assert.equal(budget.shouldStop(), false);
	now = 3 * 3_600_000 - 1;
	assert.equal(budget.shouldStop(), false);
	now += 1;
	assert.equal(budget.shouldStop(), true);
});
