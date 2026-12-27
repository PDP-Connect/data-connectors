// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
/**
 * Chat histories that are longer than one run can read, over invented chats
 * and the hosts' own rules for what they keep. No page, browser or network.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectInstinct } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { GraphqlFetchResult, InstinctGraphql } from "./types.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const BASE = 1_767_225_600;
const iso = (second: number): string =>
	new Date((BASE + second) * 1000).toISOString();
/** The desktop app drops a position beside any notice; see hosts.ts. */
const KEEPING = HOSTS.filter((host) => host.name !== "desktop");
const WINDOW = 4;

interface Event {
	readonly id: string;
	readonly second: number;
}
interface Account {
	readonly chats: Record<string, Event[]>;
	readonly user: string;
}
const events = (prefix: string, from: number, count: number): Event[] =>
	Array.from({ length: count }, (_, index) => ({
		id: `${prefix}-${String(from + index)}`,
		// Two events in each second, so a window can end inside a second.
		second: Math.floor((from + index) / 2),
	}));

type Range = { since?: string; until?: string };
interface Step {
	/** The cursor counts from the newest event, not from the oldest one. */
	readonly fromNewest?: boolean;
	/** What Instinct makes of a cursor that an earlier run saved. */
	readonly oldCursors?: "refuses" | "starts over" | "says nothing";
	readonly range?: Range;
	/** Stops the connector after so many events, as a killed run. */
	readonly dieAfter?: number;
	/** Older windows this run has time for. */
	readonly windows?: number;
}
interface Kept {
	position: unknown;
	readonly rows: Map<string, RecordData>;
}
interface Ran {
	readonly asked: number;
	readonly gaps: number;
	readonly more: number;
	readonly sent: string[];
}

async function sync(
	host: Host,
	account: Account,
	kept: Kept,
	step: Step = {},
): Promise<Ran> {
	let asked = 0;
	const given = new Set<string>();
	const answer = (data: unknown): GraphqlFetchResult => ({
		json: { data },
		status: 200,
	});
	const graphql: InstinctGraphql = async (query, vars = {}) => {
		if (query.includes("PdppInstinctSession")) {
			return answer({ authSession: { user: { id: account.user } } });
		}
		if (query.includes("PdppInstinctChats(")) {
			return answer({
				chats: {
					chats: Object.keys(account.chats).map((id) => ({
						id,
						source: "invented",
						status: "active",
						title: id,
					})),
					cursor: null,
				},
			});
		}
		assert.match(query, /PdppInstinctChatHistory/);
		const all = account.chats[String(vars.chatId)] ?? [];
		let end = all.length;
		if (typeof vars.cursor === "string") {
			asked += 1;
			end = step.fromNewest
				? all.length - Number(vars.cursor)
				: Number(vars.cursor);
			if (step.oldCursors !== undefined && !given.has(vars.cursor)) {
				if (step.oldCursors === "refuses") return { json: {}, status: 400 };
				if (step.oldCursors === "says nothing") {
					return answer({ chatHistory: { cursor: null, events: [] } });
				}
				end = all.length;
			}
		}
		const start = Math.max(0, end - WINDOW);
		const cursor =
			start <= 0
				? null
				: String(step.fromNewest ? all.length - start : start);
		if (cursor !== null) given.add(cursor);
		return answer({
			chatHistory: {
				cursor,
				events: all.slice(start, end).map((event) => ({
					createdAt: BASE + event.second,
					id: event.id,
					message: { content: event.id, id: `m-${event.id}`, role: "user" },
					type: "message",
				})),
			},
		});
	};
	const sent: string[] = [];
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: ["chats", "chat_events"].map((name) => ({
				name,
				...(step.range && name === "chat_events"
					? { time_range: step.range }
					: {}),
			})),
			timeRangeFieldFor: (name) => ({
				field: name === "chats" ? "last_event_at" : "created_at",
				format: "date-time",
			}),
			validateRecord,
			collect: (ctx) =>
				collectInstinct({
					...ctx,
					budget: {
						shouldStop: () =>
							step.windows !== undefined && asked >= step.windows,
					},
					emitRecord: async (stream, data) => {
						if (stream === "chat_events") {
							if (sent.length === step.dieAfter) {
								throw new Error("the run was cut off");
							}
							sent.push(String(data.id));
						}
						await ctx.emitRecord(stream, data);
					},
					graphql,
					observedAt: iso(0),
					requested: new Set(ctx.requested.keys()),
					scopes: ctx.requested,
				}),
		},
		{
			gaps: new Map(),
			positions: kept.position === undefined ? {} : { chats: kept.position },
		},
	);
	const decision = host.decide(run);
	assert.deepEqual(decision.replaced, [], "nothing stored is replaced");
	for (const message of run.messages) {
		if (message.type === "RECORD" && decision.rows) {
			assert.notEqual(message.op, "delete", "nothing is deleted");
			if (message.stream === "chat_events") {
				kept.rows.set(String(message.key), message.data);
			}
		}
		if (message.type === "STATE" && decision.positions.includes("chats")) {
			kept.position = message.cursor;
		}
	}
	return {
		asked,
		gaps: run.messages.filter((message) => message.type === "DETAIL_GAP")
			.length,
		more: run.messages.filter(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "instinct_history_deferred",
		).length,
		sent,
	};
}

const nothing = (): Kept => ({ position: undefined, rows: new Map() });
const idsOf = (account: Account): string[] =>
	Object.values(account.chats)
		.flat()
		.map((event) => event.id)
		.sort();
const stored = (kept: Kept): string[] => [...kept.rows.keys()].sort();

/** Syncs until one says nothing about more to come. */
async function untilDone(
	host: Host,
	account: Account,
	kept: Kept,
	step: Step,
	between: (sync: number) => void = () => undefined,
): Promise<string[]> {
	const sent: string[] = [];
	for (let count = 1; count <= 30; count += 1) {
		const ran = await sync(host, account, kept, step);
		assert.equal(ran.gaps, 0, `sync ${String(count)} has no gap`);
		sent.push(...ran.sent);
		if (ran.more === 0) return sent;
		between(count);
	}
	throw new Error("it never ended");
}

for (const host of KEEPING) {
	test(`${host.name}: histories longer than one run arrive once each, with new events in between`, async () => {
		const account = {
			chats: { main: events("m", 0, 61), other: events("o", 0, 33) },
			user: "one",
		};
		const kept = nothing();
		let syncs = 1;
		const sent = await untilDone(host, account, kept, { windows: 3 }, (n) => {
			syncs += 1;
			account.chats.main.push(...events("m", 60 + n, 1));
			if (n === 2) account.chats.other.push(...events("o", 33, 9));
		});
		assert.deepEqual(stored(kept), idsOf(account));
		// A sync meets the oldest second of the one before it again: two events.
		const again = sent.length - new Set(sent).size;
		assert.ok(again <= 2 * syncs, `read once, not again: ${String(again)}`);
		const quiet = await sync(host, account, kept, { windows: 3 });
		assert.deepEqual([quiet.sent, quiet.asked], [[], 0]);
	});

	test(`${host.name}: a run that is cut off costs nothing but its own part`, async () => {
		const account = { chats: { main: events("m", 0, 50) }, user: "one" };
		const kept = nothing();
		await sync(host, account, kept, { windows: 3 });
		const place = JSON.stringify(kept.position);
		await assert.doesNotReject(
			sync(host, account, kept, { dieAfter: 5, windows: 3 }),
		);
		assert.equal(JSON.stringify(kept.position), place);
		await untilDone(host, account, kept, { windows: 3 });
		assert.deepEqual(stored(kept), idsOf(account));
	});

	for (const oldCursors of ["refuses", "starts over", "says nothing"] as const) {
		test(`${host.name}: Instinct ${oldCursors} at a saved cursor, and no event is passed over`, async () => {
			const account = { chats: { main: events("m", 0, 50) }, user: "one" };
			const kept = nothing();
			await sync(host, account, kept, { windows: 3 });
			await sync(host, account, kept, { oldCursors, windows: 4 });
			await untilDone(host, account, kept, { windows: 3 });
			assert.deepEqual(stored(kept), idsOf(account));
		});
	}

	test(`${host.name}: events deleted between two syncs move the cursor, and no event is passed over`, async () => {
		const account = { chats: { main: events("m", 0, 50) }, user: "one" };
		const kept = nothing();
		const step = { fromNewest: true, windows: 3 };
		await sync(host, account, kept, step);
		// Six read events go: a cursor that is a plain count now stands six lower.
		account.chats.main.splice(40, 6);
		await untilDone(host, account, kept, step);
		for (const id of idsOf(account)) assert.ok(kept.rows.has(id), id);
	});

	test(`${host.name}: an Instinct that never honours a saved cursor is a gap, not "more to come"`, async () => {
		const account = { chats: { main: events("m", 0, 50) }, user: "one" };
		const kept = nothing();
		const step = { oldCursors: "refuses", windows: 3 } as const;
		await sync(host, account, kept, step);
		await sync(host, account, kept, step);
		const third = await sync(host, account, kept, step);
		assert.deepEqual([third.gaps, third.more], [1, 0]);
	});

	test(`${host.name}: another account's chat with the same id is read whole, and nothing is deleted`, async () => {
		const first = { chats: { main: events("a", 40, 30) }, user: "one" };
		const second = { chats: { main: events("b", 0, 30) }, user: "two" };
		const kept = nothing();
		await untilDone(host, first, kept, { windows: 3 });
		// The first account again, left part-way, then the second one.
		first.chats.main.push(...events("a", 70, 30));
		await sync(host, first, kept, { windows: 3 });
		await untilDone(host, second, kept, { windows: 3 });
		for (const id of idsOf(second)) assert.ok(kept.rows.has(id), id);
		await untilDone(host, first, kept, { windows: 3 });
		assert.deepEqual(stored(kept), [...idsOf(first), ...idsOf(second)].sort());
	});

	test(`${host.name}: dates changed part-way leave nothing out`, async () => {
		const account = { chats: { main: events("m", 0, 60) }, user: "one" };
		const kept = nothing();
		await sync(host, account, kept, { windows: 3 });
		await untilDone(host, account, kept, {
			range: { since: iso(12) },
			windows: 3,
		});
		await untilDone(host, account, kept, {
			range: { since: iso(5), until: iso(20) },
			windows: 20,
		});
		account.chats.main.push(...events("m", 60, 5));
		await untilDone(host, account, kept, { windows: 3 });
		assert.deepEqual(stored(kept), idsOf(account));
	});

	test(`${host.name}: an end date does not keep a long history from going on`, async () => {
		const account = { chats: { main: events("m", 0, 60) }, user: "one" };
		const kept = nothing();
		await untilDone(host, account, kept, {
			range: { until: iso(28) },
			windows: 3,
		});
		assert.deepEqual(
			stored(kept),
			account.chats.main
				.filter((event) => event.second < 28)
				.map((event) => event.id)
				.sort(),
		);
	});
}

test("desktop: stores what each part brings and says that there is more", async () => {
	const desktop = HOSTS.find((host) => host.name === "desktop");
	assert.ok(desktop);
	const account = { chats: { main: events("m", 0, 50) }, user: "one" };
	const kept = nothing();
	const ran = await sync(desktop, account, kept, { windows: 3 });
	assert.deepEqual([ran.more, ran.gaps, kept.rows.size], [2, 0, 16]);
});
