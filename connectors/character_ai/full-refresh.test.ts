// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Read everything again" while single chats cannot be read, on the models of
 * the three hosts. Everything here is made up; the fake page answers from memory.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type {
	BrowserCollectContext,
	EmittedMessage,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	desktop,
	HOSTS,
	server,
	type Host,
} from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	runSyncs,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectCharacterAi, type NeoRequest } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAMS = ["chats", "messages"] as const;
const uuid = (n: number): string =>
	`${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const at = (n: number): string =>
	new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();

/** How a chat fails: its turns, its list row and detail, or one of its turns. */
type Broken = "turns" | "row" | "one turn" | "generating";

class Account {
	readonly broken = new Map<string, Broken>();
	requests = 0;
	readonly ids: string[];

	constructor(count: number) {
		this.ids = Array.from({ length: count }, (_, i) => uuid(i + 1));
	}

	private turns(id: string) {
		const n = Number.parseInt(id.slice(0, 8), 16);
		const how = this.broken.get(id);
		return [0, 1].map((i) => ({
			turn_key: { chat_id: id, turn_id: uuid(n * 1000 + i) },
			create_time: at(n + i),
			state: "COMPLETE",
			author: { author_id: "character", name: "Made up", is_human: false },
			primary_candidate_id: "c",
			candidates: [
				{
					candidate_id: "c",
					raw_content: i === 1 && how === "one turn" ? null : "Hi",
					is_final: !(i === 1 && how === "generating"),
					model_type: "TEXT",
				},
			],
		}));
	}

	readonly page = {
		evaluate: async (_script: unknown, req?: NeoRequest) => {
			if (req === undefined) return "https://character.ai";
			this.requests += 1;
			const reply = (json: unknown, status = 200) => ({
				json,
				status,
				nonJson: false,
				noToken: false,
				wrongOrigin: false,
				challenge: false,
			});
			if (req.path === "/chats/recent/") {
				const chats = this.ids.map((id) => ({
					chat_id: id,
					create_time: this.broken.get(id) === "row" ? "no date" : at(1),
					character_id: "character",
					character_name: "Made up",
				}));
				return reply({ chats, meta: { next_token: null } });
			}
			const [, kind, id = ""] =
				/^\/(turns|chat)\/([0-9a-f-]+)\/$/.exec(req.path) ?? [];
			if (kind === "chat")
				return reply({
					chat: {
						chat_id: id,
						create_time: this.broken.get(id) === "row" ? "no date" : at(1),
						character_id: "character",
					},
				});
			if (this.broken.get(id) === "turns") return reply({}, 404);
			return reply({ turns: this.turns(id), meta: { next_token: null } });
		},
		goto: async () => assert.fail("the page must not navigate"),
	} as unknown as BrowserCollectContext["page"];

	rows() {
		return {
			chats: this.ids,
			messages: this.ids.flatMap((id) =>
				this.turns(id).map((turn) => turn.turn_key.turn_id),
			),
		};
	}

	/** One run reads the list and `perRun` chats, then its time is over. */
	collect(perRun = 1000) {
		return (ctx: Parameters<SyncPlan["collect"]>[0]): Promise<void> => {
			const end = this.requests + 1 + perRun;
			return collectCharacterAi(
				{ ...ctx, page: this.page } as unknown as BrowserCollectContext,
				{ shouldStop: () => this.requests >= end },
			);
		};
	}
}

/** The connector's pauses take no time here. */
function noPauses(t: TestContext): void {
	const real = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", ((
		run: () => void,
		ms?: number,
		...rest: unknown[]
	) => real(run, ms === 150 ? 0 : ms, ...rest)) as typeof setTimeout);
}

const notices = (messages: readonly EmittedMessage[]) =>
	messages.flatMap((m) =>
		m.type === "SKIP_RESULT" && !m.continuation ? [m.stream] : [],
	);
const one = (
	host: Host,
	source: Account,
	fullRefresh: boolean,
	streams: readonly string[] = STREAMS,
) =>
	runOnce(
		{
			host,
			manifest: MANIFEST,
			validateRecord,
			streams,
			collect: source.collect(),
		},
		{ positions: {}, gaps: new Map() },
		fullRefresh,
	);

for (const host of HOSTS)
	for (const how of ["turns", "row", "one turn", "generating"] as const)
		test(`${host.name}: a full refresh keeps what was stored of a chat that fails now (${how})`, async (t) => {
			noPauses(t);
			const source = new Account(4);
			const { faults, syncs } = await runSyncs({
				host,
				manifest: MANIFEST,
				validateRecord,
				streams: STREAMS,
				collect: source.collect(),
				changes: {
					2: () => source.broken.set(uuid(2), how),
					3: () => source.broken.clear(),
				},
				fullRefresh: [2],
				rows: () => source.rows(),
				maxSyncs: 5,
			});
			assert.deepEqual(faults, []);
			for (const { stored } of syncs)
				assert.deepEqual(stored, { chats: 4, messages: 8 });
		});

test("the desktop app still replaces a list that came whole", async (t) => {
	noPauses(t);
	const source = new Account(3);
	const whole = desktop.decide(await one(desktop, source, true));
	assert.deepEqual(whole.replaced, ["chats", "messages"]);
	// Every chat record came, and one message did not.
	source.broken.set(uuid(2), "one turn");
	const run = await one(desktop, source, true);
	assert.deepEqual(notices(run.messages), ["messages"]);
	assert.deepEqual(desktop.decide(run).replaced, ["chats"]);
	const chatsOnly = await one(desktop, source, true, ["chats"]);
	assert.deepEqual(notices(chatsOnly.messages), []);
});

test("an ordinary sync, and every sync of the server, sends no such notice", async (t) => {
	noPauses(t);
	const source = new Account(3);
	source.broken.set(uuid(2), "turns");
	for (const host of HOSTS)
		assert.deepEqual(notices((await one(host, source, false)).messages), []);
	const run = await one(server, source, true);
	assert.deepEqual(notices(run.messages), []);
	assert.deepEqual(server.decide(run).positions, ["chats"]);
});

test("server: a full refresh over several syncs moves its place past a chat that fails", async (t) => {
	noPauses(t);
	const source = new Account(9);
	source.broken.set(uuid(2), "turns");
	const { syncs } = await runSyncs({
		host: server,
		manifest: MANIFEST,
		validateRecord,
		streams: STREAMS,
		collect: source.collect(4),
		fullRefresh: [1, 2, 3],
		rows: () => source.rows(),
		maxSyncs: 3,
	});
	const read = syncs.map(({ positions }) => {
		const { resume, chat_count } = positions.chats as {
			resume?: { done: string[] };
			chat_count?: number;
		};
		return resume?.done.length ?? { whole: chat_count };
	});
	assert.deepEqual(read, [4, 8, { whole: 9 }]);
	assert.equal(syncs.at(-1)?.stored.chats, 8);
});

test("desktop: a full refresh that stops at its time limit beside a failing chat clears nothing", async (t) => {
	noPauses(t);
	const source = new Account(9);
	// The first sync reads all, the second four chats, the others all.
	const perRun = [1000, 4];
	const { faults, syncs } = await runSyncs({
		host: desktop,
		manifest: MANIFEST,
		validateRecord,
		streams: STREAMS,
		collect: (ctx) => source.collect(perRun.shift())(ctx),
		changes: {
			2: () => source.broken.set(uuid(2), "turns"),
			4: () => source.broken.clear(),
		},
		fullRefresh: [2, 3],
		rows: () => source.rows(),
		maxSyncs: 5,
	});
	assert.deepEqual(faults, []);
	for (const { stored } of syncs)
		assert.deepEqual(stored, { chats: 9, messages: 18 });
});

test("desktop: a full refresh of chosen chats or messages does not replace the list left out of", async (t) => {
	noPauses(t);
	const source = new Account(3);
	const narrowed = [
		[{ name: "chats", resources: [uuid(1)] }, { name: "messages" }],
		[{ name: "chats" }, { name: "messages", resources: [uuid(1000)] }],
	];
	for (const [i, streams] of narrowed.entries()) {
		const run = await runOnce(
			{ host: desktop, manifest: MANIFEST, validateRecord, streams, collect: source.collect() },
			{ positions: {}, gaps: new Map() },
			true,
		);
		// Chosen messages leave the list of chats whole.
		assert.deepEqual(desktop.decide(run).replaced, i === 0 ? [] : ["chats"], String(i));
	}
});
