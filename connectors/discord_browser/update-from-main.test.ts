// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated from version 0.1.33 (main,
 * 1a98f14c). That version filled the store and saved the positions; this one
 * runs every sync after it. All data is made up.
 *
 * The old version (connectors/discord_browser/index.ts) saved:
 * - profile, servers, connections: `{ fetched_at }` (`checkpoint`);
 * - messages: `{ queue, servers }` (the end of `collectDiscordBrowser`), with a
 *   `{ newest_id, floor_ms, until_ms }` for each server that it had read to the
 *   end (`finish` in `searchServer`). It read the last 90 days only, and did
 *   not say so beside the position: `floor_ms` is the only trace.
 *
 * This version does not use that messages position, because it names no account
 * and does not say that age-restricted channels were asked for. So it reads
 * every server again, also what is older than 90 days, under the same ids.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	collectDiscordBrowser,
	type DiscordCollectContext,
	type DiscordCollectOptions,
} from "./index.ts";
import { PROBE_EXPRESSION, WATCH_EXPRESSION } from "./page-script.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAMS = ["profile", "servers", "connections", "messages"];
const OWNER = "100000000000000001";
const CHANNEL = "100000000000000009";
const [A, B, C] = [
	"100000000000000002",
	"100000000000000003",
	"100000000000000004",
] as const;
const SERVERS = [A, B, C];
const DAY = 86_400_000;
/** The last sync of the old version. */
const OLD_SYNC = Date.parse("2026-10-01T00:00:00.000Z");
/** 90 days before it, as the old version saved it. */
const OLD_FLOOR = Date.parse("2026-07-03T00:00:00.000Z");
const FETCHED = { fetched_at: "2026-10-01T00:00:00.000Z" };

interface Raw {
	author: { id: string };
	channel_id: string;
	content: string;
	edited_timestamp: string | null;
	hit: true;
	id: string;
	timestamp: string;
}
type Range = { since?: string; until?: string };
type Rows = Map<string, Map<string, RecordData>>;
/** A failed answer, or undefined for the usual one. */
type Failure = (path: string) => { status: number; json: unknown } | undefined;

/** A message `days` before the old version's last sync, or after it when negative. */
function message(server: string, days: number, content = `Day ${days}`): Raw {
	const ms = OLD_SYNC - days * DAY;
	const sequence = BigInt(SERVERS.indexOf(server as typeof A));
	return {
		id: String(((BigInt(ms) - 1_420_070_400_000n) << 22n) | sequence),
		author: { id: OWNER },
		channel_id: CHANNEL,
		content,
		edited_timestamp: null,
		hit: true,
		timestamp: new Date(ms).toISOString(),
	};
}

/** In each server: every second day up to day 80, and two older messages. */
const startSource = (): Map<string, Raw[]> =>
	new Map(
		SERVERS.map((server) => [
			server,
			[...Array.from({ length: 40 }, (_, i) => 2 + 2 * i), 100, 200].map(
				(days) => message(server, days),
			),
		]),
	);

const messageRow = (server: string, raw: Raw): RecordData => ({
	id: raw.id,
	server_id: server,
	server_name: `Made-up server ${server.at(-1)}`,
	channel_id: raw.channel_id,
	content: raw.content,
	timestamp: raw.timestamp,
	edited_timestamp: raw.edited_timestamp,
	type: null,
	pinned: null,
	reply_to_message_id: null,
	attachments: [],
	embed_count: 0,
});
const byKey = (rows: RecordData[]): Map<string, RecordData> =>
	new Map(rows.map((row) => [String(row.id), row]));

/** The lists beside the messages: read whole in each sync of both versions. */
const smallLists = (): Rows =>
	new Map([
		[
			"profile",
			byKey([
				{
					id: OWNER,
					username: "made-up-owner",
					global_name: null,
					discriminator: null,
					avatar: null,
					banner: null,
					accent_color: null,
					bio: null,
					locale: null,
					verified: null,
					premium_type: null,
					created_at: "2015-10-03T22:44:17.910Z",
				},
			]),
		],
		[
			"servers",
			byKey(
				SERVERS.map((id) => ({
					id,
					name: `Made-up server ${id.at(-1)}`,
					icon: null,
					is_owner: null,
					permissions: null,
					features: [],
					created_at: "2015-10-03T22:44:17.910Z",
				})),
			),
		],
		[
			"connections",
			byKey([
				{
					id: "example:made-up",
					type: "example",
					account_id: "made-up",
					name: null,
					verified: null,
					revoked: null,
					visibility: null,
					friend_sync: null,
					show_activity: null,
					two_way_link: null,
				},
			]),
		],
	]);

/** Everything the source has: the messages of now, and the small lists. */
const wholeSource = (source: Map<string, Raw[]>): Rows =>
	new Map([
		...smallLists(),
		[
			"messages",
			byKey(
				[...source].flatMap(([server, raws]) =>
					raws.map((raw) => messageRow(server, raw)),
				),
			),
		],
	]);

/** discord.com for one sync: answers what the page reader asks. */
function sitePage(source: Map<string, Raw[]>, failure: Failure) {
	const searches: string[] = [];
	const answer = (path: string): { status: number; json: unknown } => {
		const failed = failure(path);
		if (failed) return failed;
		if (path === "/users/@me")
			return { status: 200, json: { id: OWNER, username: "made-up-owner" } };
		if (path === "/users/@me/guilds")
			return {
				status: 200,
				json: SERVERS.map((id) => ({
					id,
					name: `Made-up server ${id.at(-1)}`,
				})),
			};
		if (path === "/users/@me/connections")
			return { status: 200, json: [{ type: "example", id: "made-up" }] };
		const url = new URL(path, "https://example.invalid");
		const server = url.pathname.split("/")[2] ?? "";
		searches.push(server);
		const [min, max] = ["min_id", "max_id"].map((name) =>
			url.searchParams.get(name),
		);
		const offset = Number(url.searchParams.get("offset"));
		const found = (source.get(server) ?? [])
			.filter(
				({ id }) =>
					(!min || BigInt(id) > BigInt(min)) &&
					(!max || BigInt(id) < BigInt(max)),
			)
			.sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1));
		return {
			status: 200,
			json: {
				total_results: found.length,
				messages: found.slice(offset, offset + 25).map((raw) => [raw]),
			},
		};
	};
	const page = {
		goto: async () => null,
		evaluate: async (expression: unknown) => {
			if (expression === PROBE_EXPRESSION) return true;
			if (expression === WATCH_EXPRESSION)
				return { captured: true, transport: "xhr", version: "v9" };
			const path = /session\.get\(("[^"]*"),/.exec(String(expression))?.[1];
			assert.ok(path, "an expression that this page does not know");
			return {
				kind: "response",
				retryAfterSeconds: null,
				...answer(JSON.parse(path) as string),
			};
		},
	} as unknown as DiscordCollectContext["page"];
	return { page, searches };
}

interface SyncStep {
	failure?: Failure;
	maxMessages?: number;
	range?: Range;
}

/** What the host kept from the old version, and the syncs after the update. */
function updated(
	host: Host,
	source: Map<string, Raw[]>,
	{ messages, rows }: { messages: unknown; rows: RecordData[] },
) {
	const stored: Rows = new Map([...smallLists(), ["messages", byKey(rows)]]);
	const kept = {
		gaps: new Map<string, DetailGapStartEntry>(),
		positions: {
			profile: FETCHED,
			servers: FETCHED,
			connections: FETCHED,
			...(messages === undefined ? {} : { messages }),
		} as Record<string, unknown>,
	};
	let day = 0;
	return {
		position: (): unknown => kept.positions.messages,
		messages: (): Map<string, RecordData> =>
			stored.get("messages") ?? new Map(),
		/** Every list as the source has it now. */
		assertWhole: (): void =>
			assert.deepEqual(sorted(stored), sorted(wholeSource(source))),
		async sync({
			failure = () => undefined,
			maxMessages = 1000,
			range = {},
		}: SyncStep = {}) {
			day += 1;
			const now = OLD_SYNC + day * DAY;
			const { page, searches } = sitePage(source, failure);
			const options: DiscordCollectOptions = {
				delay: async () => {},
				maxMessages,
				now: () => now,
				random: () => 0,
			};
			const run = await runOnce(
				{
					host,
					manifest: MANIFEST,
					streams: STREAMS.map((name) =>
						name === "messages" && Object.keys(range).length > 0
							? { name, time_range: range }
							: name,
					),
					validateRecord,
					timeRangeFieldFor: consentTimeFieldResolver("discord_browser"),
					collect: (ctx) =>
						collectDiscordBrowser(
							{ ...ctx, page } as DiscordCollectContext,
							options,
						),
				},
				kept,
			);
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			const decision = host.decide(run);
			assert.ok(decision.rows);
			assert.deepEqual(decision.replaced, []);
			let sent = 0;
			for (const line of run.messages) {
				if (line.type === "STATE" && decision.positions.includes(line.stream))
					kept.positions[line.stream] = line.cursor;
				if (line.type !== "RECORD") continue;
				assert.notEqual(line.op, "delete", "nobody said that it is gone");
				stored.get(line.stream)?.set(String(line.key), line.data);
				if (line.stream === "messages") sent += 1;
			}
			return {
				complete: decision.complete.includes("messages"),
				saves: decision.positions.includes("messages"),
				searches,
				sent,
			};
		},
	};
}

const sorted = (rows: Rows) =>
	[...rows]
		.map(([stream, of]) => [
			stream,
			[...of].sort(([a], [b]) => (a < b ? -1 : 1)),
		])
		.sort();

/** One new message in each server, and a changed text of its newest old one. */
function change(source: Map<string, Raw[]>, day: number): void {
	for (const [server, raws] of source) {
		const newest = raws.reduce((a, b) => (BigInt(a.id) > BigInt(b.id) ? a : b));
		newest.content = `Changed on day ${day}`;
		newest.edited_timestamp = new Date(OLD_SYNC + day * DAY).toISOString();
		raws.push(message(server, -day));
	}
}

/** What the old version stored of a server: its last 90 days, or the newest few. */
const oldRows = (
	source: Map<string, Raw[]>,
	server: string,
	most = 40,
): RecordData[] =>
	(source.get(server) ?? [])
		.slice(0, Math.min(most, 40))
		.map((raw) => messageRow(server, raw));

const newestId = (server: string): string => message(server, 2).id;
const finished = (server: string) => ({
	newest_id: newestId(server),
	floor_ms: OLD_FLOOR,
	until_ms: null,
});
const finishedPosition = () => ({
	queue: [A, B, C],
	servers: { [A]: finished(A), [B]: finished(B), [C]: finished(C) },
});

/** Two unchanged syncs more: only the newest page of each server is read. */
async function assertSettled(me: ReturnType<typeof updated>): Promise<void> {
	for (let i = 0; i < 2; i += 1) {
		const before = me.messages().size;
		const { complete, saves, searches, sent } = await me.sync();
		assert.ok(complete && saves);
		assert.deepEqual(searches.sort(), [...SERVERS]);
		assert.ok(sent < before, "it does not start over");
		me.assertWhole();
	}
}

for (const host of HOSTS) {
	test(`a finished position: nothing is lost, and the time before the 90 days is added, ${host.name}`, async () => {
		const source = startSource();
		const me = updated(host, source, {
			messages: finishedPosition(),
			rows: SERVERS.flatMap((server) => oldRows(source, server)),
		});
		change(source, 0);
		const first = await me.sync();
		assert.ok(first.complete && first.saves);
		// Every message is sent again, once: 3 servers with 43 each.
		assert.equal(first.sent, 129);
		me.assertWhole();
		change(source, 1);
		// A message that goes away at the source stays: no answer says so.
		const gone = source.get(A)?.shift();
		assert.ok(gone);
		await me.sync();
		assert.ok(me.messages().has(gone.id));
		source.get(A)?.unshift(gone);
		await assertSettled(me);
	});

	test(`a position saved at the message limit goes on to the end, ${host.name}`, async () => {
		const source = startSource();
		// The old version stopped after 50 messages: one server whole, one begun.
		// Beside its notice only the phone, which got none, kept the position.
		const me = updated(host, source, {
			messages:
				host.name === "phone"
					? { queue: [C, A, B], servers: { [A]: finished(A) } }
					: undefined,
			rows: [...oldRows(source, A), ...oldRows(source, B, 10)],
		});
		let syncs = 0;
		const isMissing = (): boolean =>
			[...source.values()].flat().some(({ id }) => !me.messages().has(id));
		while (syncs < 2 || isMissing()) {
			if (syncs < 2) change(source, syncs);
			syncs += 1;
			assert.ok(syncs <= 4, "each sync goes on where the last one stopped");
			const { saves, sent } = await me.sync({ maxMessages: 50 });
			assert.ok(saves, `sync ${syncs} keeps its place`);
			assert.ok(sent > 0);
		}
		await me.sync();
		me.assertWhole();
		await assertSettled(me);
	});

	test(`a position saved with a start and an end date, ${host.name}`, async () => {
		const source = startSource();
		const range = {
			since: new Date(OLD_SYNC - 50 * DAY).toISOString(),
			until: new Date(OLD_SYNC - 10 * DAY).toISOString(),
		};
		const inRange = () =>
			[...source].flatMap(([server, raws]) =>
				raws
					.filter(
						({ timestamp }) =>
							timestamp >= range.since && timestamp < range.until,
					)
					.map((raw) => messageRow(server, raw)),
			);
		const cursor = (server: string) => ({
			newest_id: message(server, 12).id,
			floor_ms: OLD_SYNC - 50 * DAY,
			until_ms: OLD_SYNC - 10 * DAY,
		});
		const me = updated(host, source, {
			messages: {
				queue: [A, B, C],
				servers: { [A]: cursor(A), [B]: cursor(B), [C]: cursor(C) },
			},
			rows: inRange(),
		});
		source.get(A)?.push(message(A, 15));
		const changed = source.get(B)?.find(({ id }) => id === message(B, 20).id);
		assert.ok(changed);
		changed.content = "Changed within the dates";
		await me.sync({ range });
		assert.deepEqual(
			sorted(new Map([["messages", me.messages()]])),
			sorted(new Map([["messages", byKey(inRange())]])),
		);
		change(source, 0);
		await me.sync();
		me.assertWhole();
		await assertSettled(me);
	});

	test(`the first sync after the update is cut off, ${host.name}`, async () => {
		const source = startSource();
		const me = updated(host, source, {
			messages: finishedPosition(),
			rows: SERVERS.flatMap((server) => oldRows(source, server)),
		});
		change(source, 0);
		const before = new Set(me.messages().keys());
		let calls = 0;
		// The first server fails on its second page, then Discord slows us down.
		const first = await me.sync({
			failure: (path) => {
				if (!path.startsWith("/guilds/")) return undefined;
				calls += 1;
				if (calls === 2) return { status: 500, json: {} };
				if (calls === 4)
					return { status: 429, json: { retry_after: 600, global: false } };
				return undefined;
			},
		});
		assert.ok(first.saves, "a sync that was cut off keeps its place");
		assert.ok(first.sent > 0);
		for (const id of before) assert.ok(me.messages().has(id));
		change(source, 1);
		await me.sync();
		await me.sync();
		me.assertWhole();
		await assertSettled(me);
	});

	test(`positions that the old version itself did not trust any more, ${host.name}`, async () => {
		const source = startSource();
		// `readMessagesState` of the old version dropped both of these shapes.
		const me = updated(host, source, {
			messages: {
				queue: [C, A, B],
				servers: {
					[A]: { newest_id: newestId(A) },
					[B]: { ...finished(B), backfill: { offset: 25 } },
				},
			},
			rows: [...oldRows(source, A, 25), ...oldRows(source, B, 25)],
		});
		change(source, 0);
		assert.ok((await me.sync()).complete);
		me.assertWhole();
		change(source, 1);
		await me.sync();
		await assertSettled(me);
	});
}
