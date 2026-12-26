// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { NO_DETAIL_WAITS } from "./__fixtures__/empty-conversation-details.ts";
import { makePagingApi } from "./__fixtures__/paging-conversation-api.ts";
import {
	ChatGptRecoverableRetryExhaustedError,
	runConversationsAndMessagesStreams,
	stateForFullRefresh,
} from "./index.ts";
import { readDetailProgress } from "./conversation-detail-progress.ts";
import { validateRecord } from "./schemas.ts";
import type { ChatGptFetchResult, ChatGptNode, ConversationListItem } from "./types.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const BASE = Date.parse("2026-12-20T00:00:00Z") / 1000;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
type Message = { node: string; text: string; time: number };
type Chat = { id: string; title: string; created: number; updated: number; messages: Message[] };
type Step = { mutate?: number | undefined; fault?: "detail" | "page" | "stop" | "persistent" | undefined; since?: string | undefined; until?: string | undefined; limit?: number | undefined };
const makeChat = (id: string, created: number, updated = created): Chat => ({
	id, title: `Fictional chat ${id}`, created, updated,
	messages: [{ node: `${id}-m0`, text: `Fictional visible message ${id}`, time: created }],
});
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 16) % n;
	};
}
const listRow = (chat: Chat): ConversationListItem => ({
	id: chat.id, title: chat.title, create_time: chat.created, update_time: chat.updated,
	is_archived: false, is_starred: false, workspace_id: null,
	current_node: chat.messages.at(-1)!.node,
});
/** Only invented visible user messages, no hidden/system/tool content. */
function detail(chat: Chat): ChatGptFetchResult {
	const root = `${chat.id}-root`;
	const mapping: Record<string, ChatGptNode> = {
		[root]: { id: root, parent: null, children: [chat.messages[0]!.node] },
	};
	for (const [i, msg] of chat.messages.entries()) {
		const next = chat.messages[i + 1]?.node;
		mapping[msg.node] = {
			id: msg.node, parent: chat.messages[i - 1]?.node ?? root, children: next ? [next] : [],
			message: { id: msg.node, author: { role: "user" },
				content: { content_type: "text", parts: [msg.text] }, create_time: msg.time, metadata: {} },
		};
	}
	return { status: 200, json: {
		conversation_id: chat.id, title: chat.title, current_node: chat.messages.at(-1)!.node,
		create_time: chat.created, update_time: chat.updated, mapping,
	} };
}
const busy = () => new ChatGptRecoverableRetryExhaustedError("fictional list unavailable", { class: "upstream_pressure" });

async function journey(host: Host, steps: readonly Step[], initial = 4, persistent = false, onlyConversations = false): Promise<void> {
	const chats = new Map<string, Chat>();
	for (let i = 0; i < initial; i++) chats.set(`c${i}`, makeChat(`c${i}`, BASE - i * 60));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>([["conversations", new Map()], ["messages", new Map()]]);
	let retriedUnavailable = 0;
	for (const step of steps) {
		if (step.mutate !== undefined) {
			const n = step.mutate, updated = BASE + n * 60;
			chats.set(`new${n}`, makeChat(`new${n}`, updated));
			chats.set(`late${n}`, makeChat(`late${n}`, BASE - 3600 - n, updated));
			const old = chats.get("c0")!;
			old.title = `Edited fictional title ${n}`;
			old.updated = updated;
			old.messages.push({ node: `c0-added-${n}`, text: `Fictional visible addition ${n}`, time: updated });
			// A changed list row whose detail becomes unavailable.
			if (step.fault === "persistent") chats.get("c1")!.updated = updated;
		}
		const priorBroken = structuredClone(stored.get("messages")?.get("c1:c1-m0"));
		const savedWatermark = readDetailProgress(kept.positions.conversations).watermark;
		const historyEdge = savedWatermark === null ? Math.max(...[...chats.values()].map(chat => chat.updated)) : savedWatermark / 1000;
		let failed = false, stopped = false, emitted = 0;
		const reads: string[] = [];
		const bad = step.fault === "persistent" ? "c1" : `new${step.mutate}`;
		const api = makePagingApi({
			list: () => [...chats.values()].sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id)).map(listRow),
			detail: id => {
				reads.push(id);
				const chat = chats.get(id);
				assert.ok(chat, "only fictional listed conversations are available");
				if ((step.fault === "detail" || step.fault === "persistent") && id === bad) {
					failed = true;
					return { status: 404, json: null };
				}
				return detail(chat);
			},
			onListPage: cursor => {
				if (step.fault === "page" && cursor === 30) { failed = true; throw busy(); }
				return undefined;
			},
		});
		const scope = step.since || step.until ? { time_range: {
			...(step.since ? { since: step.since } : {}), ...(step.until ? { until: step.until } : {}),
		} } : {};
		const run = await runOnce({
			host, manifest: MANIFEST,
			streams: onlyConversations ? [{ name: "conversations", ...scope }] : [{ name: "conversations", ...scope }, { name: "messages", ...scope }],
			validateRecord, timeRangeFieldFor: consentTimeFieldResolver("chatgpt"),
			collect: ctx => runConversationsAndMessagesStreams({
				...ctx, api, sleep: async () => undefined,
				emitRecord: async (stream, data, options?: Parameters<typeof ctx.emitRecord>[2]) => {
					if (step.fault === "stop" && ++emitted === 3) {
						stopped = true;
						throw new Error("fictional sink interruption");
					}
					await ctx.emitRecord(stream, data, options);
				},
			}, ctx.collectionMode === "full_refresh" ? stateForFullRefresh(ctx.state) : ctx.state, {
				detailPacing: NO_DETAIL_WAITS,
				...(step.limit === undefined ? {} : { detailBackfillLimit: step.limit }),
			}),
		}, kept);
		const decision = host.decide(run);
		for (const stream of decision.replaced) if (decision.rows) stored.get(stream)?.clear();
		for (const m of run.messages) {
			if (m.type === "RECORD" && decision.rows) {
				const key = String(m.key);
				if (m.op === "delete") stored.get(m.stream)?.delete(key);
				else { assert.equal(m.data.id, key); stored.get(m.stream)?.set(key, m.data); }
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
			}
		}
		if (step.fault === "detail" || step.fault === "page") assert.ok(failed, "the fictional source fault really fired");
		if (step.fault === "stop") assert.ok(stopped, "the publication interruption really fired");
		if (step.fault === "persistent") {
			if (reads.includes(bad)) retriedUnavailable += 1;
			assert.ok(priorBroken, "the original visible message was previously retained");
			assert.deepEqual(stored.get("messages")?.get("c1:c1-m0"), priorBroken, "unavailable detail is not evidence of message deletion");
		}
		if (step.limit !== undefined) {
			// The newest edge (including exact ties) and fresh arrivals are not
			// historical backfill. This fixture has no failures in that slice.
			const historical = reads.filter(id => chats.get(id)!.updated < historyEdge);
			assert.ok(historical.length > 0 && historical.length <= step.limit,
				`honor the bounded history slice: ${historical.length} of ${step.limit}`);
		}
	}
	const conversations = stored.get("conversations")!, messages = stored.get("messages")!;
	const expectedMessages = new Set<string>();
	for (const chat of chats.values()) {
		const got = conversations.get(chat.id);
		assert.ok(got, `conversation missing: ${chat.id}`);
		assert.equal(got.title, chat.title, `latest title ${chat.id}`);
		if (!persistent || chat.id !== "c1") assert.equal(got.message_count_on_current_branch, chat.messages.length, `visible message count ${chat.id}`);
		if (onlyConversations) continue;
		for (const msg of chat.messages) {
			const key = `${chat.id}:${msg.node}`;
			expectedMessages.add(key);
			assert.equal(messages.get(key)?.content, msg.text, `latest visible message ${key}`);
			assert.equal(messages.get(key)?.create_time, iso(msg.time), `source message date ${key}`);
		}
	}
	assert.equal(conversations.size, chats.size, "each conversation stored once");
	assert.equal(messages.size, expectedMessages.size, "each visible message stored once");
	if (persistent) assert.ok(retriedUnavailable > 1, "noted chat is retried on a later sync");
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed), bounds = rng(4);
	const first = rng(2) === 0 ? "detail" : "stop";
	const faultStep = (mutate: number, fault: "detail" | "stop"): Step => {
		// Keep the interrupted sink run unbounded so it really emits at least
		// three records. The unread-detail run may limit historical messages,
		// but its synthetic new chat is inside the requested interval.
		const range = fault === "detail" ? rng(4) : 0;
		return { mutate, fault,
			...(range & 1 ? { since: iso(BASE - 90) } : {}),
			...(range & 2 ? { until: iso(BASE + mutate * 60 + 1) } : {}),
		};
	};
	return [
		{ ...(bounds & 1 ? { since: iso(BASE - 100) } : {}), ...(bounds & 2 ? { until: iso(BASE - 20) } : {}) },
		faultStep(1, first), faultStep(2, first === "detail" ? "stop" : "detail"),
		{}, {},
	];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	for (const candidate of Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length)) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded fictional visible-conversation journeys across three hosts", { timeout: 60_000 }, async () => {
	for (let seed = 1; seed <= 200; seed++) {
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			throw new Error(`seed ${seed} ${host.name}; shortest ${JSON.stringify(await shortest(host, steps))}`, { cause: error });
		}
	}
});
test("a later list page interruption settles on later clean runs", async () => {
	for (const host of HOSTS) await journey(host, [{ fault: "page" }, { mutate: 1 }, {}, {}], 35);
});
test("a bounded conversation-summary detail slice settles while new chats arrive", async () => {
	// This limit belongs to the conversation-only detail backfill path; a
	// messages request has a different job, so do not impose this cap on it.
	for (const host of HOSTS) await journey(host, [{ limit: 2 }, { mutate: 1, limit: 2 }, {}, {}, {}], 6, false, true);
});
test("an unavailable noted detail retains its previous visible message beside healthy changes", async () => {
	for (const host of HOSTS) await journey(host, [{}, { mutate: 1, fault: "persistent" }, { fault: "persistent" }, { fault: "persistent" }], 4, true);
});
