// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Lasting-loss proofs: each journey syncs once healthy, then the fault, then
 * two more healthy syncs, and asserts what the person should still have.
 * Everything here is made up; the fake page answers from memory.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import {
	type BrowserCollectContext,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { server } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectCharacterAi, type NeoRequest } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
// The scrubbed provider response fixtures are the observed envelope and field
// vocabulary; all instance identities and body text below are invented.
const readFixture = (name: string) =>
	JSON.parse(
		readFileSync(new URL("./__fixtures__/" + name, import.meta.url), "utf8"),
	);
const turnShape = readFixture("get-neo-turns-uuid.json").turns[0];
const chatShape = readFixture("get-neo-chats-recent.json").chats[0];
const detailShape = readFixture("get-neo-chat-uuid.json").chat;
const uuid = (n: number): string =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const day = (n: number): string =>
	new Date(Date.UTC(2026, 0, n + 1, 12)).toISOString();

interface Turn {
	turn_key: { chat_id: string; turn_id: string };
	create_time: string;
	last_update_time: string;
	state: string;
	author: { author_id: string; name: string; is_human: boolean };
	primary_candidate_id: string;
	candidates: Array<{
		candidate_id: string;
		raw_content: string;
		is_final: boolean;
		model_type: string;
	}>;
}

const turn = (
	chatId: string,
	n: number,
	created: number,
	isFinal = true,
): Turn => ({
	turn_key: { chat_id: chatId, turn_id: uuid(n) },
	create_time: day(created),
	last_update_time: day(created),
	state: turnShape.state,
	author: {
		author_id: "fictional-character",
		name: "Made up",
		is_human: false,
	},
	primary_candidate_id: `fictional-candidate-${n}`,
	candidates: [
		{
			candidate_id: `fictional-candidate-${n}`,
			raw_content: `Fictional answer ${n}`,
			is_final: isFinal,
			model_type: turnShape.candidates[0].model_type,
		},
	],
});

class Account {
	readonly chats = [
		{ chat_id: uuid(1), create_time: day(0) },
		{ chat_id: uuid(2), create_time: day(10) },
	];
	readonly turns = new Map<string, Turn[]>([
		[uuid(1), [turn(uuid(1), 101, 0)]],
		[uuid(2), [turn(uuid(2), 201, 10)]],
	]);
	/** Chat whose list row and detail both cannot be read (not a 404). */
	unreadable: string | null = null;
	readonly detailReads = new Map<string, number>();

	readonly page = {
		evaluate: async (_script: unknown, req?: NeoRequest) => {
			if (req === undefined) return "https://character.ai";
			const reply = (json: unknown, status = 200) => ({
				json,
				status,
				nonJson: false,
				noToken: false,
				wrongOrigin: false,
				challenge: false,
			});
			if (req.path === "/chats/recent/") {
				return reply({
					chats: this.chats.map((chat) => ({
						chat_id: chat.chat_id,
						create_time:
							chat.chat_id === this.unreadable ? "no date" : chat.create_time,
						character_id: "fictional-character",
						character_name: "Made up",
						creator_id: "fictional-person",
						state: chatShape.state,
						type: chatShape.type,
						visibility: chatShape.visibility,
					})),
					meta: { next_token: null },
				});
			}
			const turnsMatch = /^\/turns\/([0-9a-f-]+)\/$/.exec(req.path);
			if (turnsMatch) {
				return reply({
					turns: this.turns.get(turnsMatch[1] ?? "") ?? [],
					meta: { next_token: null },
				});
			}
			const chatMatch = /^\/chat\/([0-9a-f-]+)\/$/.exec(req.path);
			if (chatMatch) {
				const id = chatMatch[1] ?? "";
				this.detailReads.set(id, (this.detailReads.get(id) ?? 0) + 1);
				const chat = this.chats.find((c) => c.chat_id === id);
				return reply({
					chat: {
						chat_id: id,
						create_time: id === this.unreadable ? "no date" : chat?.create_time,
						character_id: "fictional-character",
						state: detailShape.state,
						type: detailShape.type,
						visibility: detailShape.visibility,
					},
				});
			}
			return reply({ detail: "Not found" }, 404);
		},
		goto: async () => assert.fail("the page must not navigate"),
	} as unknown as BrowserCollectContext["page"];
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

class Journey {
	readonly stored = new Map<string, Map<string, RecordData>>([
		["chats", new Map()],
		["messages", new Map()],
	]);
	private readonly kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};

	private readonly account: Account;

	constructor(account: Account) {
		this.account = account;
	}

	async sync(recoveryOnly = false, streams: SyncPlan["streams"] = ["chats", "messages"]) {
		const run = await runOnce(
			{
				host: server,
				manifest: MANIFEST,
				validateRecord,
				streams, timeRangeFieldFor: () => ({ field: "create_time", format: "date-time" }),
				collect: (ctx) =>
					collectCharacterAi({
						...ctx,
						page: this.account.page,
						...(recoveryOnly ? { recoveryOnly: true } : {}),
					} as unknown as BrowserCollectContext),
			},
			this.kept,
		);
		const decision = server.decide(run);
		if (decision.rows) {
			for (const m of run.messages) {
				if (m.type === "RECORD") {
					this.stored.get(m.stream)?.set(String(m.key), m.data);
				}
				if (m.type === "STATE" && decision.positions.includes(m.stream)) {
					this.kept.positions[m.stream] = m.cursor;
				}
				if (m.type === "DETAIL_GAP_RECOVERED") this.kept.gaps.delete(m.gap_id);
				if (
					m.type === "DETAIL_GAP" &&
					(m as { retryable?: boolean }).retryable !== false
				) {
					const key = JSON.stringify([m.stream, m.record_key]);
					this.kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
				}
			}
		}
		return { ...run, decision };
	}
}

test("a turn still generating does not hold back the final turns of its chat", async (t) => {
	noPauses(t);
	const account = new Account();
	const journey = new Journey(account);
	await journey.sync();
	assert.ok(journey.stored.get("messages")?.has(uuid(101)));
	// One answer is left unfinished; the person carries on and a later answer
	// is final. The unfinished one may stay a gap, the final one must arrive.
	account.turns.set(uuid(1), [
		turn(uuid(1), 101, 0),
		turn(uuid(1), 102, 1, false),
		turn(uuid(1), 103, 2),
	]);
	const partial = await journey.sync();
	await journey.sync();
	await journey.sync();
	assert.ok(
		partial.messages.some(
			(m) => m.type === "DETAIL_GAP" && m.record_key === uuid(1),
		),
	);
	assert.ok(!partial.decision.complete.includes("messages"));
	assert.ok(!journey.stored.get("messages")?.has(uuid(102)));
	assert.ok(
		journey.stored.get("messages")?.has(uuid(103)),
		"the final turn after an unfinished one is stored",
	);
	account.turns.set(uuid(1), [
		turn(uuid(1), 101, 0),
		turn(uuid(1), 102, 1),
		turn(uuid(1), 103, 2),
	]);
	const recovered = await journey.sync();
	assert.equal(
		journey.stored.get("messages")?.get(uuid(102))?.create_time,
		day(1),
	);
	assert.equal(
		journey.stored.get("messages")?.get(uuid(102))?.text,
		"Fictional answer 102",
	);
	assert.ok(
		recovered.messages.some(
			(m) => m.type === "DETAIL_GAP_RECOVERED" && m.record_key === uuid(1),
		),
	);
	assert.ok(recovered.decision.complete.includes("messages"));
});

test("a chat that cannot be read at all leaves a gap, and messages do not read complete", async (t) => {
	noPauses(t);
	const account = new Account();
	const journey = new Journey(account);
	await journey.sync();
	assert.equal(journey.stored.get("messages")?.size, 2);
	// The second chat's list row and its own endpoint both answer in a shape
	// that cannot be stored. It is not gone (no 404): it must stay a gap that
	// later syncs retry, and messages coverage must not claim it is covered.
	account.unreadable = uuid(2);
	for (let i = 0; i < 3; i += 1) {
		const run = await journey.sync();
		assert.ok(!run.decision.complete.includes("messages"));
		assert.equal(account.detailReads.get(uuid(2)), i + 1);
		assert.ok(
			!run.messages.some(
				(m) =>
					m.type === "RECORD" &&
					((m.stream === "chats" && m.key === uuid(2)) ||
						(m.stream === "messages" && m.data.chat_id === uuid(2))),
			),
		);
		assert.ok(journey.stored.get("messages")?.has(uuid(201)));

		const gaps = run.messages.filter(
			(m) => m.type === "DETAIL_GAP" && m.record_key === uuid(2),
		);
		assert.equal(
			gaps.length,
			1,
			`sync ${i + 2} leaves a gap for the unreadable chat`,
		);
		const coverage = run.messages.find(
			(m) => m.type === "DETAIL_COVERAGE" && m.stream === "messages",
		) as { gap_keys?: string[] } | undefined;
		assert.ok(
			(coverage?.gap_keys ?? []).includes(uuid(2)),
			`sync ${i + 2} messages coverage names the unreadable chat as a gap`,
		);
	}
	const partialRecovery = await journey.sync(true);
	assert.equal(account.detailReads.get(uuid(2)), 4);
	assert.ok(
		partialRecovery.messages.some(
			(m) => m.type === "DETAIL_GAP" && m.record_key === uuid(2),
		),
	);
	assert.ok(!partialRecovery.decision.complete.includes("messages"));
	account.unreadable = null;
	account.turns.set(uuid(2), [turn(uuid(2), 201, 10), turn(uuid(2), 202, 11)]);
	const repaired = await journey.sync();
	assert.ok(journey.stored.get("messages")?.has(uuid(202)));
	assert.ok(
		repaired.messages.some(
			(m) => m.type === "DETAIL_GAP_RECOVERED" && m.record_key === uuid(2),
		),
	);
	assert.ok(repaired.decision.complete.includes("messages"));
});

test("an in-progress replacement keeps the earlier final body and sends later finished siblings", async (t) => {
	noPauses(t);
	const account = new Account();
	const journey = new Journey(account);
	await journey.sync();
	const pending = turn(uuid(1), 101, 0, false);
	pending.candidates[0]!.raw_content = "Short in-progress text";
	account.turns.set(uuid(1), [pending, turn(uuid(1), 102, 1)]);
	const partial = await journey.sync();
	assert.equal(
		journey.stored.get("messages")?.get(uuid(101))?.text,
		"Fictional answer 101",
	);
	assert.ok(journey.stored.get("messages")?.has(uuid(102)));
	assert.ok(!partial.decision.complete.includes("messages"));
});

test("a named malformed chat leaves a messages gap until the same chat is readable", async (t) => {
	noPauses(t);
	const account = new Account();
	const journey = new Journey(account);
	const streams = [{ name: "chats", resources: [uuid(2)] }, "messages"];
	await journey.sync(false, streams);
	assert.ok(journey.stored.get("messages")?.has(uuid(201)));
	account.unreadable = uuid(2);
	const partial = await journey.sync(false, streams);
	assert.ok(!partial.decision.complete.includes("messages"));
	assert.equal(partial.messages.filter(m => m.type === "DETAIL_GAP" && m.record_key === uuid(2)).length, 1);
	const stillPartial = await journey.sync(false, streams);
	assert.ok(!stillPartial.decision.complete.includes("messages"));
	assert.equal(stillPartial.messages.filter(m => m.type === "DETAIL_GAP" && m.record_key === uuid(2)).length, 1);
	account.unreadable = null;
	const repaired = await journey.sync(false, streams);
	assert.ok(repaired.messages.some(m => m.type === "DETAIL_GAP_RECOVERED" && m.record_key === uuid(2)));
	assert.ok(repaired.decision.complete.includes("messages"));
});

test("named malformed chat does not invent a whole-chat gap for a bounded messages read", async (t) => {
	noPauses(t);
	const account = new Account();
	const journey = new Journey(account);
	account.unreadable = uuid(2);
	const chats = { name: "chats", resources: [uuid(2)] };
	const byDate = await journey.sync(false, [chats, { name: "messages", time_range: { since: day(9) } }]);
	assert.ok(!byDate.messages.some(m => m.type === "DETAIL_GAP"));
	const byMessage = await journey.sync(false, [chats, { name: "messages", resources: [uuid(201)] }]);
	assert.ok(!byMessage.messages.some(m => m.type === "DETAIL_GAP"));
	const byChatDate = await journey.sync(false, [{ ...chats, time_range: { since: day(9) } }, "messages"]);
	assert.ok(!byChatDate.messages.some(m => m.type === "DETAIL_GAP"));
});
