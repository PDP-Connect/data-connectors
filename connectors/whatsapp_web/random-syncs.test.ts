// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { consentTimeFieldResolver, type DetailGapStartEntry, type RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectWith, type WhatsAppWebStores } from "./index.ts";
import { TextTally } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const BASE = 1767225600;
const iso = (i: number) => new Date((BASE + i * 60) * 1000).toISOString();
const A = "fixture-a@lid";
const B = "fixture-b@lid";
const C = "fixture-c@lid";
const COMPLETE = "COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY";
const MORE = "COMPLETE_BUT_MORE_MESSAGES_REMAIN_ON_PRIMARY";
const ZERO = { settleAttempts: 1, settleMs: 0, historyAttempts: 1, historyMs: 0 };
type Row = { id: string; remote: string; type: "chat"; t: number; body: string; from_me: boolean };
type Step = {
	change?: number | undefined; since?: string | undefined; until?: string | undefined;
	fault?: "page" | "row" | "stop" | undefined;
	omitChat?: boolean | undefined; omitContact?: boolean | undefined; holdOld?: boolean | undefined;
};

function row(chat: string, suffix: string, minute: number): Row {
	return { id: chat + "-" + suffix, remote: chat, type: "chat", t: BASE + minute * 60, body: "fixture-" + suffix, from_me: false };
}
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
}
function fakeStores(source: Map<string, Row[]>, names: Map<string, string>, step: Step): WhatsAppWebStores {
	let faulted = false;
	const present = [...source.keys()].filter((id) => !step.omitChat || id !== B);
	const listChats = async () => present.map((id) => ({
		id, server: "lid", title: "fixture-" + id, t: Math.max(...source.get(id)!.map((r) => r.t)),
		history_state: step.holdOld && id === C ? MORE : COMPLETE,
	}));
	return {
		listChats,
		syncState: async () => ({ mode: "MAIN", resume_complete: true }),
		readChatMessages: async (chatId, token) => {
			assert.ok(present.includes(chatId));
			const rows = [...source.get(chatId)!]
				.filter((r) => !(step.holdOld && chatId === C && r.id.endsWith("-late")))
				.sort((a, b) => b.t - a.t || a.id.localeCompare(b.id));
			const pageSize = 4;
			const offset = token ? Number(token) : 0;
			if (chatId === A && token && step.fault === "page" && !faulted) {
				faulted = true;
				throw new Error("temporary synthetic second-page failure");
			}
			const page: unknown[] = rows.slice(offset, offset + pageSize);
			if (chatId === A && token && step.fault === "row" && !faulted && page.length) {
				faulted = true;
				page[0] = { ...(page[0] as Row), id: null };
			}
			const more = offset + pageSize < rows.length;
			return { chat_id: chatId, status: 200, memory: offset === 0 ? page : [],
				messages: offset === 0 ? [] : page, complete: !more, anchored: true,
				stop: more ? "page_cap" : "short_page", more, token: more ? String(offset + pageSize) : null,
			};
		},
		releaseChatWalk: async () => null,
		listContacts: async (ids) => ids.filter((id) => !(step.omitContact && id === B)).map((id) => ({ id, name: names.get(id) })),
		listGroups: async () => [],
		// No phone access. The fake phone can expose older rows on a later sync.
		sendHistorySyncOnDemand: async () => ({ sent: false, reason: "phone_not_answering" }),
	};
}

async function journey(host: Host, steps: Step[]): Promise<void> {
	const source = new Map([A, B, C].map((chat) => [chat, Array.from({ length: 8 }, (_, i) => row(chat, "initial-" + i, i + 10))]));
	const names = new Map([[A, "Fixture A"], [B, "Fixture B"], [C, "Fixture C"]]);
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>();
	for (const step of steps) {
		if (step.change !== undefined) {
			const n = step.change;
			for (const [chat, rows] of source) {
				rows.push(row(chat, "new-" + n, 20 + n));
				rows.push(row(chat, "older-" + n + "-late", 2 + n));
				rows[n % 8]!.body = "fixture-edit-" + n;
			}
			names.set(A, "Fixture A " + n);
		}
		const range = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		} } : {};
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST,
			streams: [{ name: "chats", ...range }, { name: "messages", ...range }, "contacts"],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("whatsapp_web"),
			collect: (ctx) => collectWith({
				...ctx,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && ++emits === 6) throw new Error("synthetic stop mid-collection");
					await ctx.emitRecord(stream, data);
				},
			}, fakeStores(source, names, step), new TextTally(), ZERO),
		}, kept);
		const decision = host.decide(run);
		for (const stream of decision.replaced) if (decision.rows) stored.delete(stream);
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				const data = stored.get(message.stream) ?? new Map<string, RecordData>();
				stored.set(message.stream, data);
				const key = String(message.key);
				if (message.op === "delete") data.delete(key);
				else data.set(key, message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
			}
		}
		// Even before healthy final syncs, omitted contact metadata must not
		// overwrite a previously stored name on an ordinary sync.
		if (step.omitContact && !step.omitChat) {
			assert.equal(stored.get("contacts")?.get(B)?.name, names.get(B), "contact name survives temporary omission");
		}
	}
	const expected = [...source.values()].flat();
	assert.equal(stored.get("messages")?.size, expected.length, "unique message keys");
	for (const r of expected) assert.equal(stored.get("messages")?.get(r.id)?.text, r.body, "latest text " + r.id);
	assert.equal(stored.get("chats")?.size, source.size);
	assert.equal(stored.get("contacts")?.size, names.size);
	for (const [id, name] of names) assert.equal(stored.get("contacts")?.get(id)?.name, name);
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const steps: Step[] = [{}];
	const faults = ["page", "row", "stop"] as const;
	for (let i = 1; i <= 3; i++) {
		const range = rng(4);
		steps.push({ change: i, fault: faults[(i + seed) % faults.length],
			...(range & 1 ? { since: iso(4 + rng(8)) } : {}),
			...(range & 2 ? { until: iso(15 + rng(8)) } : {}),
			...(i === 1 ? { holdOld: true } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]) {
	const prefix = steps.slice(1, -2);
	for (const subset of Array.from({length: 1 << prefix.length}, (_, bits) => prefix.filter((_, i) => bits & (1 << i))).sort((a,b) => a.length-b.length)) {
		const trial = [{}, ...subset, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("known contact survives a temporarily missing chat then missing contact response", async () => {
	for (const host of HOSTS) await journey(host, [{}, { omitChat: true }, { omitContact: true }, {}, {}]);
});
test("200 seeded fixture-only WhatsApp host-model journeys", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 200; i++) {
		const seed = 0x574100 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest ${JSON.stringify(await shortest(host, steps))}`); }
	}
});
