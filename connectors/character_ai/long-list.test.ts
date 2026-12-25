// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A chat list that takes several runs. Everything here is made up: the fake
 * page answers from memory, and the clock is a count of requests.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import { runSyncs, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectCharacterAi, type NeoRequest } from "./index.ts";
import { type ApiChat, type ApiTurn, validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
/** The desktop app from before December drops the place beside any notice. */
const KEEPS_PLACES = HOSTS.filter(({ name }) => name !== "desktop");
/** The first 16 digits tell the chats apart, as in a real random id. */
const uuid = (n: number): string => {
	const hex = n.toString(16).padStart(8, "0");
	return `${hex}-0000-4000-8000-000000000000`;
};
const at = (n: number): string => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();

class Account {
	readonly chats: ApiChat[] = [];
	readonly turns = new Map<string, ApiTurn[]>();
	/** Chats whose turns answer 404. */
	readonly broken = new Set<string>();
	/** How often the turns of a chat were read from their first page. */
	readonly reads = new Map<string, number>();
	requests = 0;

	add(n: number, turnCount = 2): string {
		const id = uuid(n);
		this.chats.unshift({
			chat_id: id, create_time: at(n), character_id: `character-${n}`, character_name: "Made up",
			creator_id: "person", state: "ACTIVE", type: "ONE_ON_ONE", visibility: "PRIVATE",
		} as ApiChat);
		this.turns.set(id, Array.from({ length: turnCount }, (_, i) => ({
			turn_key: { chat_id: id, turn_id: uuid(n * 1000 + i) },
			create_time: at(n + i), last_update_time: at(n + i), state: "COMPLETE",
			author: { author_id: "character", name: "Made up", is_human: false },
			primary_candidate_id: "c",
			candidates: [{ candidate_id: "c", raw_content: `Answer ${i}`, is_final: true, model_type: "TEXT" }],
		})) as ApiTurn[]);
		return id;
	}

	readonly page = {
		evaluate: async (_script: unknown, req?: NeoRequest) => {
			if (req === undefined) return "https://character.ai";
			this.requests += 1;
			const reply = (json: unknown, status = 200) => ({
				json, status, nonJson: false, noToken: false, wrongOrigin: false, challenge: false,
			});
			const slice = <T>(rows: T[]) => {
				const from = Number(req.query.next_token ?? 0);
				return { items: rows.slice(from, from + 2), next: from + 2 < rows.length ? String(from + 2) : null };
			};
			if (req.path === "/chats/recent/") {
				const { items, next } = slice(this.chats);
				return reply({ chats: items, meta: { next_token: next } });
			}
			const id = /^\/turns\/([0-9a-f-]+)\/$/.exec(req.path)?.[1];
			assert.ok(id && this.turns.has(id), "only listed chats are read");
			if (!req.query.next_token) this.reads.set(id, (this.reads.get(id) ?? 0) + 1);
			if (this.broken.has(id)) return reply({}, 404);
			const { items, next } = slice(this.turns.get(id)!);
			return reply({ turns: items, meta: { next_token: next } });
		},
		goto: async () => assert.fail("the page must not navigate"),
	} as unknown as BrowserCollectContext["page"];

	rows() {
		const whole = this.chats.filter(({ chat_id }) => !this.broken.has(chat_id));
		return {
			chats: whole.map(({ chat_id }) => chat_id),
			messages: whole.flatMap(({ chat_id }) => this.turns.get(chat_id)!.map((turn) => turn.turn_key.turn_id)),
		};
	}
}

/** The connector's pauses take no time here. */
function noPauses(t: TestContext): void {
	const real = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number, ...rest: unknown[]) =>
		real(run, ms === 150 ? 0 : ms, ...rest)) as typeof setTimeout);
}

/** One run reads `perRun` pages of turns, then its time is over. */
const collecting = (account: () => Account, perRun: number, stopAt?: number) => {
	let run = 0;
	return async (ctx: Parameters<SyncPlan["collect"]>[0]): Promise<void> => {
		run += 1;
		const source = account();
		const listPages = Math.ceil(source.chats.length / 2);
		const end = source.requests + listPages + perRun;
		let sent = 0;
		const cut = run === stopAt;
		await collectCharacterAi({
			...ctx,
			page: source.page,
			emitRecord: async (stream: string, record: Record<string, unknown>) => {
				if (cut && (sent += 1) === 4) throw new Error("the app was closed");
				await ctx.emitRecord(stream, record);
			},
		} as unknown as BrowserCollectContext, { shouldStop: () => source.requests >= end });
	};
};

for (const host of KEEPS_PLACES) {
	test(`${host.name}: more chats than one run reads, one run cut, all arrive`, async (t) => {
		noPauses(t);
		const source = new Account();
		for (let n = 1; n <= 20; n += 1) source.add(n);
		const { faults, syncs } = await runSyncs({
			host, manifest: MANIFEST, validateRecord, streams: ["chats", "messages"],
			collect: collecting(() => source, 5, 2),
			changes: { 3: () => { source.add(50); } },
			rows: () => source.rows(),
			maxSyncs: 6,
		});
		assert.deepEqual(faults, []);
		assert.deepEqual(syncs.at(-1)?.keys.chats?.sort(), source.rows().chats.sort());
		assert.deepEqual(syncs.at(-1)?.keys.messages?.sort(), source.rows().messages.sort());
		// The cut run saved nothing, so its chats are read once more. All others once.
		const twice = [...source.reads.values()].filter((count) => count > 1).length;
		assert.ok(twice <= 5, `${twice} chats were read again`);
	});

	test(`${host.name}: a chat that cannot be read does not hold back the others or the next pass`, async (t) => {
		noPauses(t);
		const source = new Account();
		for (let n = 1; n <= 12; n += 1) source.add(n);
		source.broken.add(uuid(11));
		const { syncs } = await runSyncs({
			host, manifest: MANIFEST, validateRecord, streams: ["chats", "messages"],
			collect: collecting(() => source, 5),
			changes: { 5: () => { source.add(60); source.broken.clear(); } },
			rows: () => source.rows(),
			maxSyncs: 8,
		});
		assert.deepEqual(syncs.at(-1)?.keys.chats?.sort(), source.rows().chats.sort());
		assert.deepEqual(syncs.slice(0, 3).map(({ complete }) => complete), [[], [], []], "not complete while a chat is missing");
	});

	test(`${host.name}: another account in the middle of the list is read whole and removes nothing`, async (t) => {
		noPauses(t);
		const first = new Account();
		const second = new Account();
		for (let n = 1; n <= 12; n += 1) first.add(n);
		for (let n = 101; n <= 112; n += 1) second.add(n);
		let current = first;
		const { faults, syncs } = await runSyncs({
			host, manifest: MANIFEST, validateRecord, streams: ["chats", "messages"],
			collect: collecting(() => current, 5),
			changes: { 2: () => { current = second; } },
			rows: () => {
				const [a, b] = [first.rows(), second.rows()];
				return current === first ? a : {
					chats: [...a.chats.slice(0, 5), ...b.chats],
					messages: [...a.messages.slice(0, 10), ...b.messages],
				};
			},
			maxSyncs: 5,
		});
		assert.deepEqual(faults, []);
		assert.equal(syncs.at(-1)?.keys.chats?.length, 5 + 12);
	});

	test(`${host.name}: wider dates in the middle of a pass begin a new one`, async (t) => {
		noPauses(t);
		const source = new Account();
		for (let n = 1; n <= 12; n += 1) source.add(n);
		const streams: Array<{ name: string; time_range?: { since: string } }> = [
			{ name: "chats", time_range: { since: at(9) } }, { name: "messages", time_range: { since: at(9) } },
		];
		const { syncs } = await runSyncs({
			host, manifest: MANIFEST, validateRecord, streams,
			timeRangeFieldFor: () => ({ field: "create_time", format: "date-time" }),
			collect: collecting(() => source, 5),
			changes: { 2: () => { streams[0] = { name: "chats" }; streams[1] = { name: "messages" }; } },
			rows: () => source.rows(),
			maxSyncs: 8,
		});
		assert.deepEqual(syncs.at(-1)?.keys.messages?.sort(), source.rows().messages.sort());
	});
}

test("a chat longer than one run is left as a gap, and the chats after it arrive", async (t) => {
	noPauses(t);
	const [server] = HOSTS;
	const source = new Account();
	for (let n = 1; n <= 4; n += 1) source.add(n);
	const long = source.add(9, 40);
	const { syncs } = await runSyncs({
		host: server!, manifest: MANIFEST, validateRecord, streams: ["chats", "messages"],
		collect: collecting(() => source, 5),
		rows: () => source.rows(),
		maxSyncs: 3,
	});
	assert.deepEqual(
		syncs.at(-1)?.keys.chats?.sort(),
		source.rows().chats.filter((id) => id !== long).sort(),
	);
	assert.deepEqual(syncs.map(({ complete }) => complete), syncs.map(() => []));
});
