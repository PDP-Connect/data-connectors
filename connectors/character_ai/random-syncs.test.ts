// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import {
	type BrowserCollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectCharacterAi, type NeoRequest, type NeoResponse } from "./index.ts";
import { type ApiChat, type ApiTurn, validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const day = (n: number) => new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();
const bound = (n: number) => new Date(Date.UTC(2026, 0, n + 1)).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Only the connector's fictional 150ms pacing pause is shortened. The fake
// page never evaluates a browser callback, opens a browser, or uses a session.
const realTimer = globalThis.setTimeout;
before(() => {
	globalThis.setTimeout = new Proxy(realTimer, {
		apply(target, self, args) {
			const [callback, delay, ...rest] = args as [unknown, number, ...unknown[]];
			if (delay === 150 && typeof callback === "function") {
				queueMicrotask(() => callback(...rest));
				const handle = realTimer(() => undefined, 0);
				clearTimeout(handle);
				return handle;
			}
			return Reflect.apply(target, self, args);
		},
	});
});
after(() => { globalThis.setTimeout = realTimer; });

type Step = {
	mutate?: number | undefined;
	since?: string | undefined;
	until?: string | undefined;
	boundChats?: boolean | undefined;
	fault?: "chat" | "list" | "stop" | undefined;
};

function makeChat(n: number, created: number): ApiChat {
	return {
		chat_id: id(n), create_time: day(created),
		character_id: `fictional-character-${n}`, character_name: "Fictional character",
		creator_id: "fictional-person", state: "ACTIVE", type: "ONE_ON_ONE", visibility: "PRIVATE",
	} as ApiChat;
}
function makeTurn(chat: ApiChat, n: number, created: number): ApiTurn {
	const candidate = `fictional-candidate-${n}`;
	return {
		turn_key: { chat_id: chat.chat_id, turn_id: id(n) },
		create_time: day(created), last_update_time: day(created), state: "COMPLETE",
		author: { author_id: chat.character_id, name: "Fictional character", is_human: false },
		primary_candidate_id: candidate,
		candidates: [{ candidate_id: candidate, raw_content: `Fictional answer ${n}`, is_final: true, model_type: "TEXT" }],
	};
}
const random = (seed: number) => {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
};

class FictionalSource {
	readonly chats = [makeChat(1, 0), makeChat(2, 1), makeChat(3, 2)];
	readonly turns = new Map(this.chats.map((chat, i) => [
		chat.chat_id,
		Array.from({ length: 3 }, (_, j) => makeTurn(chat, 100 + i * 10 + j, i + j)),
	]));
	mutate(n: number) {
		const fresh = makeChat(10 + n, 8 + n);
		this.chats.push(fresh);
		this.turns.set(fresh.chat_id, [makeTurn(fresh, 1000 + n, 8 + n)]);
		const first = this.chats[0]!;
		const turns = this.turns.get(first.chat_id)!;
		// One new turn and one late-visible older turn, both after chat creation.
		turns.push(makeTurn(first, 2000 + n, 10 + n), makeTurn(first, 3000 + n, n % 3));
		const old = turns[0]!;
		const selected = `fictional-replacement-${n}`;
		turns[0] = {
			...old,
			last_update_time: day(10 + n),
			primary_candidate_id: selected,
			candidates: [...old.candidates, { candidate_id: selected, raw_content: `Fictional replacement answer ${n}`, is_final: true, model_type: "TEXT" }],
		};
	}

	page(step: Step, onFault: () => void): BrowserCollectContext["page"] {
		let failed = false;
		const source = this;
		const reply = (json: unknown, status = 200): NeoResponse => ({
			json, status, nonJson: false, noToken: false, wrongOrigin: false, challenge: false,
		});
		const paged = <T>(rows: T[], cursor: unknown) => {
			const offset = Number(cursor ?? 0);
			assert.ok(Number.isSafeInteger(offset) && offset >= 0);
			const end = offset + 2;
			return { items: rows.slice(offset, end), next: end < rows.length ? String(end) : null };
		};
		return {
			evaluate: async (_unused: unknown, req?: NeoRequest) => {
				if (req === undefined) return "https://character.ai";
				if (req.path === "/chats/recent/") {
					if (!failed && step.fault === "list" && req.query.next_token) {
						failed = true; onFault();
						return reply({ chats: [], meta: { next_token: req.query.next_token } });
					}
					const rows = [...source.chats].sort((a, b) => b.create_time.localeCompare(a.create_time));
					const { items, next } = paged(rows, req.query.next_token);
					return reply({ chats: items, meta: { next_token: next } });
				}
				const match = /^\/turns\/([0-9a-f-]+)\/$/.exec(req.path);
				if (match) {
					const rows = source.turns.get(match[1]!);
					assert.ok(rows, "only known fictional chats are permitted");
					if (!failed && step.fault === "chat" && match[1] === id(1) && req.query.next_token) {
						failed = true; onFault();
						return reply({}, 404);
					}
					const sorted = [...rows].sort((a, b) => b.create_time.localeCompare(a.create_time) || b.turn_key.turn_id.localeCompare(a.turn_key.turn_id));
					const { items, next } = paged(sorted, req.query.next_token);
					return reply({ turns: items, meta: { next_token: next } });
				}
				const detail = /^\/chat\/([0-9a-f-]+)\/$/.exec(req.path);
				if (detail) {
					const chat = source.chats.find((c) => c.chat_id === detail[1]);
					assert.ok(chat, "only known fictional chats are permitted");
					return reply({ chat });
				}
				assert.fail("Unexpected fictional page operation");
			},
			goto: async () => assert.fail("The fictional page must never navigate"),
		} as unknown as BrowserCollectContext["page"];
	}
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = new FictionalSource();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>([["chats", new Map()], ["messages", new Map()]]);
	for (const step of steps) {
		if (step.mutate !== undefined) source.mutate(step.mutate);
		const scope = step.since || step.until ? {
			time_range: { ...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}) },
		} : {};
		let fired = false;
		let delivered = 0;
		const page = source.page(step, () => { fired = true; });
		const run = await runOnce({
			host, manifest: MANIFEST, validateRecord,
			streams: [{ name: "chats", ...(step.boundChats ? scope : {}) }, { name: "messages", ...scope }],
			timeRangeFieldFor: consentTimeFieldResolver("character_ai"),
			collect: (ctx) => collectCharacterAi({
				...ctx, page,
				emitRecord: async (stream: string, data: RecordData) => {
					if (step.fault === "stop" && stream === "messages" && ++delivered === 3)
						throw new Error("Fictional delivery interrupted");
					await ctx.emitRecord(stream, data);
				},
			} as unknown as BrowserCollectContext),
		}, kept);
		if (step.fault === "chat" || step.fault === "list")
			assert.ok(fired, "intended fictional page fault exercised");
		if (step.fault === "stop") assert.ok(delivered >= 3, "fictional interruption reached");
		if (step.fault === "chat") {
			assert.ok(run.messages.some((m) => m.type === "DETAIL_GAP" && m.stream === "messages"));
			assert.ok(run.messages.some((m) => m.type === "RECORD" && m.stream === "messages" && m.data.chat_id !== id(1)));
		}
		if (step.fault === "list")
			assert.ok(!run.messages.some((m) => m.type === "STATE" || m.type === "RECORD"),
				"an unproven list cannot stage coverage progress or partial chat rows");
		const priorKeys = new Map([...stored].map(([name, rows]) => [name, [...rows.keys()]]));
		const decision = host.decide(run);
		if (decision.rows)
			for (const stream of decision.replaced) stored.get(stream)?.clear();
		for (const m of run.messages) {
			if (m.type === "RECORD" && decision.rows) {
				const key = String(m.key);
				if (m.op === "delete") stored.get(m.stream)?.delete(key);
				else stored.get(m.stream)?.set(key, m.data);
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m as { retryable?: boolean }).retryable !== false) {
				const key = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
			}
		}
		// This fictional source never deletes chats or turns. Even midway
		// through a failure or narrowed window, previous rows must not vanish.
		for (const [stream, keys] of priorKeys)
			for (const key of keys) assert.ok(stored.get(stream)?.has(key), `previous ${stream} row still present: ${key}`);
	}
	assert.equal(stored.get("chats")?.size, source.chats.length, "exact fictional chats");
	let count = 0;
	for (const c of source.chats) {
		const turns = source.turns.get(c.chat_id)!;
		assert.equal(stored.get("chats")?.get(c.chat_id)?.turn_count, turns.length, `chat ${c.chat_id} turn count`);
		for (const turn of turns) {
			count += 1;
			const record = stored.get("messages")?.get(turn.turn_key.turn_id);
			assert.equal(record?.chat_id, c.chat_id);
			assert.equal(record?.primary_candidate_id, turn.primary_candidate_id, `selected answer ${turn.turn_key.turn_id}`);
			assert.equal(record?.text, turn.candidates.find((candidate) => candidate.candidate_id === turn.primary_candidate_id)?.raw_content);
		}
	}
	assert.equal(stored.get("messages")?.size, count, "one record per fictional turn");
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const kind = rng(4);
	const scope = {
		...(kind === 1 || kind === 3 ? { since: bound(rng(3)) } : {}),
		...(kind === 2 || kind === 3 ? { until: bound(5 + rng(7)) } : {}),
		boundChats: rng(2) === 1,
	};
	return [{}, { mutate: 1, fault: rng(2) ? "chat" : "list", ...scope },
		{ mutate: 2, fault: "stop" }, {}, {}];
}

async function shortestFailure(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, mask) =>
		[...prefix.filter((_, i) => (mask & (1 << i)) !== 0), ...steps.slice(-2)],
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		try { await journey(host, candidate); } catch { return candidate; }
	}
	return steps;
}

for (const host of HOSTS) {
	test(`80 fictional Character.AI sync journeys on ${host.name}`, async () => {
		for (let i = 0; i < 80; i++) {
			const seed = 0xcafe3200 + i;
			const steps = stepsFor(seed);
			try { await journey(host, steps); }
			catch (cause) {
				throw new Error(`host=${host.name} seed=${seed} shortest subset=${JSON.stringify(await shortestFailure(host, steps))}`, { cause });
			}
		}
	});
	test(`a failed fictional chat page beside healthy chats on ${host.name}`, async () => {
		await journey(host, [{}, { mutate: 1, fault: "chat" }, {}, {}]);
	});
	test(`a bounded fictional turn read and a later selected answer on ${host.name}`, async () => {
		await journey(host, [{ until: bound(2), boundChats: true }, { mutate: 1 }, {}, {}]);
	});
	test(`a stopped fictional delivery and new messages on ${host.name}`, async () => {
		await journey(host, [{ fault: "stop" }, { mutate: 1 }, {}, {}]);
	});
}

test("each kind of data left out, and turned on again", () =>
	assertLeftOut(() => {
		const source = new FictionalSource();
		return {
			manifest: MANIFEST, validateRecord, timeRangeFieldFor: consentTimeFieldResolver("character_ai"),
			streams: ["chats", "messages"],
			rows: () => ({
				chats: source.chats.map((chat) => chat.chat_id),
				messages: [...source.turns.values()].flatMap((turns) => turns.map((turn) => turn.turn_key.turn_id)),
			}),
			changes: { 2: () => source.mutate(1) },
			collect: (ctx) => collectCharacterAi({ ...ctx, page: source.page({}, () => undefined) } as unknown as BrowserCollectContext),
		};
	}, {
		// The connector says it: messages need their chats.
		skip: (leftOut) => leftOut.includes("chats"),
	}));
