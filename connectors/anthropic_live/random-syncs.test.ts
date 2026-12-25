// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAnthropicLive } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import { at, CAP_ENV, conv, type Conv, harness, O, stampMessage, uuid, withEnv } from "./test-support.ts";

const CHAT = ["conversations", "messages"] as const;
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("anthropic_live");
type Step = { mutation?: number | undefined; fault?: "cap" | "detail" | "stop" | "project" | undefined; since?: string | undefined; until?: string | undefined };

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
function fictional(n: number, start: number, end: number): Conv {
	const c = conv(n, end);
	c.created_at = at(start);
	stampMessage(c, 0, at(start));
	// Only invented visible messages, no private or hidden content.
	c.chat_messages[1]!.content = [{ type: "text", text: "Invented response" }];
	return c;
}
async function journey(host: Host, steps: readonly Step[]) {
	const source = Array.from({ length: 6 }, (_, i) => fictional(i + 1, i + 1, i + 10));
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map(CHAT.map(stream => [stream, new Map<string, RecordData>()]));
	for (const [index, step] of steps.entries()) {
		if (step.mutation !== undefined) {
			const id = step.mutation;
			// Claude lists chats by their last change, so later changes have later times.
			const now = 20 + 8 * id;
			source.push(fictional(100 + id, now, now + 1), fictional(200 + id, now + 2, now + 3));
			const edited = source[id % 6]!;
			edited.updated_at = at(now + 4);
			edited.chat_messages.push({
				uuid: uuid(900000 + id), text: "Invented follow-up", sender: "human",
				created_at: edited.updated_at, updated_at: edited.updated_at,
				parent_message_uuid: edited.chat_messages.at(-1)?.uuid,
			});
		}
		const time_range = {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		};
		const streams = [...CHAT.map(name => ({
			name, ...(step.since || step.until ? { time_range } : {}),
		})), { name: "projects" }];
		const fake = harness(source, {
			streams: [...CHAT, "projects"],
			route: url => {
				if (url.pathname === `${O}/projects`)
					return step.fault === "project" ? { status: 503 } : { status: 200, body: [] };
				// A temporary failure of one listed invented conversation;
				// other fixture routes are handled by the existing fake.
				if (step.fault === "detail" && url.pathname.endsWith(uuid(2)))
					return { status: 503 };
				return undefined;
			},
		});
		let emits = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams, validateRecord, timeRangeFieldFor,
			collect: ctx => withEnv({ [CAP_ENV]: step.fault === "cap" ? "4" : "1000" }, () =>
				collectAnthropicLive({
					...ctx, page: fake.ctx.page,
					emitRecord: async (stream, data) => {
						if (step.fault === "stop" && ++emits === 3)
							throw new Error("Synthetic interruption");
						await ctx.emitRecord(stream, data);
					},
				})),
		}, kept);
		const decision = host.decide(run);
		const previous = new Map([...stored].map(([name, rows]) => [name, new Set(rows.keys())]));
		if (decision.rows) for (const stream of decision.replaced)
			stored.get(stream as typeof CHAT[number])?.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				const rows = stored.get(message.stream as typeof CHAT[number]);
				if (!rows) continue;
				assert.notEqual(message.op, "delete");
				rows.set(String(message.key), message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
				const id = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		for (const [name, ids] of previous) for (const id of ids)
			assert.ok(stored.get(name)?.has(id), "retain earlier accepted fictional records");
		if (index === steps.length - 1) {
			assert.equal(run.done.status, "succeeded", run.error ?? "");
			const conversations = stored.get("conversations")!;
			const messages = stored.get("messages")!;
			assert.equal(conversations.size, source.length);
			assert.equal(messages.size, source.reduce((count, c) => count + c.chat_messages.length, 0));
			for (const c of source) {
				assert.equal(conversations.get(c.uuid)?.message_count, c.chat_messages.length,
					`newest message count for ${c.uuid}`);
				for (const m of c.chat_messages)
					assert.equal(messages.get(String(m.uuid))?.conversation_id, c.uuid);
			}
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: NonNullable<Step["fault"]>[] = ["cap", "detail", "stop", "project"];
	const steps: Step[] = [];
	for (let i = 0; i < 4; i++) {
		const kind = rng(4);
		steps.push({
			mutation: i + 1, fault: faults.splice(rng(faults.length), 1)[0],
			...(kind & 1 ? { since: at(1 + rng(6)) } : {}),
			...(kind & 2 ? { until: at(12 + rng(45)) } : {}),
		});
	}
	return [...steps, {}, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}
test("201 seeded fictional conversation journeys through three host storage policies", { timeout: 60_000 }, async () => {
	for (let i = 0; i < 201; i++) {
		const seed = 0x734100 + i;
		const host = HOSTS[i % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) {
			const minimal = await shortest(host, steps);
			assert.fail(`seed ${seed} ${host.name}: ${String(error)}; shortest failing sync series ${JSON.stringify(minimal)}`);
		}
	}
});
