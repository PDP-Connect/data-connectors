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
import { collectMuseWith, MuseRpcError, type MuseGateway, type MusePageBudgets } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAMS = ["conversations", "messages", "goals"] as const;
const epoch = (day: number) => Date.UTC(2026, 0, day + 1, 12);
const iso = (day: number) => new Date(epoch(day)).toISOString().replace(".000Z", "Z");
const stamp = (day: number) => new Date(Date.UTC(2026, 0, day + 1)).toISOString();

type Message = {
	message_id: string;
	seq: number;
	occurred_at_ms: number;
	display_text: string;
	role: string;
};
type Chat = {
	session_id: string;
	title: string;
	archived: boolean;
	created_at_ms: number;
	updated_at_ms: number;
	revision: number;
	messages: Message[];
};
type Goal = {
	goal_id: string;
	source: string;
	created_at: string;
	updated_at: string;
	title: string;
	status: string;
};
type Step = {
	mutate?: number | undefined;
	since?: string | undefined;
	until?: string | undefined;
	fault?: "chat" | "list" | "goal" | "stop" | undefined;
	budgets?: MusePageBudgets | undefined;
};

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state % n;
	};
}
function message(chatId: string, seq: number, day: number, text = "Fictional message"): Message {
	return { message_id: `${chatId}-${seq}`, seq, occurred_at_ms: epoch(day), display_text: text, role: "user" };
}
function chat(id: string, archived: boolean, day: number, count = 5): Chat {
	return {
		session_id: id, title: "Fictional conversation", archived,
		created_at_ms: epoch(day), updated_at_ms: epoch(day + count),
		revision: 1,
		messages: Array.from({ length: count }, (_, i) => message(id, i + 1, day + i)),
	};
}
const variant = ["user_goal", "assistant_tracking", "completed"] as const;
const goal = (source: string, id: string, day: number): Goal => ({
	goal_id: id, source, title: "Fictional goal", created_at: iso(day),
	updated_at: iso(day), status: source === "completed" ? "completed" : "active",
});

class FictionalSource {
	readonly chats = [
		...Array.from({ length: 3 }, (_, i) => chat(`fictional-active-${i}`, false, i)),
		...Array.from({ length: 3 }, (_, i) => chat(`fictional-archived-${i}`, true, i)),
	];
	readonly goals = variant.flatMap((source) =>
		[goal(source, `${source}-0`, 0), goal(source, `${source}-1`, 1)],
	);

	mutate(revision: number) {
		this.chats.push(chat(`fictional-new-${revision}`, false, 12 + revision, 2));
		this.chats.push(chat(`fictional-late-${revision}`, true, 0, 2));
		const changed = this.chats[0]!;
		// A known transcript revision catches an edit even when list update
		// time has not changed. The existing message's ID and sequence stay.
		changed.messages[2] = { ...changed.messages[2]!, display_text: `Fictional edit ${revision}` };
		changed.revision += 1;
		// Goal variants independently gain a late/new record and an edited one.
		for (const source of variant) {
			this.goals.push(goal(source, `${source}-new-${revision}`, 6 + revision));
			const old = this.goals.find((g) => g.goal_id === `${source}-0`)!;
			old.title = `Fictional goal edit ${revision}`;
			old.updated_at = iso(6 + revision);
		}
	}

	gateway(step: Step): MuseGateway {
		const thisSource = this;
		let fired = false;
		// Pure in-memory fake. No page handles or external calls exist here.
		const view = (c: Chat) => ({
			session_id: c.session_id, title: c.title, archived: c.archived,
			created_at_ms: c.created_at_ms, updated_at_ms: c.updated_at_ms,
		});
		const page = <T>(rows: T[], cursor: unknown) => {
			const offset = Number(cursor ?? 0);
			assert.ok(Number.isSafeInteger(offset) && offset >= 0);
			return { part: rows.slice(offset, offset + 2), next: offset + 2 < rows.length ? String(offset + 2) : null };
		};
		return {
			async call(method, params) {
				if (method === "sessions.list") {
					if (!fired && step.fault === "list") {
						fired = true;
						return { sessions: null };
					}
					const archived = params.view === "archived";
					const rows = thisSource.chats.filter((c) => c.archived === archived)
						.sort((a, b) => b.updated_at_ms - a.updated_at_ms || a.session_id.localeCompare(b.session_id));
					const { part, next } = page(rows, params.cursor);
					return { sessions: part.map(view), next_cursor: next, has_more: next !== null };
				}
				if (method === "sessions.get") {
					const found = thisSource.chats.find((c) => c.session_id === params.session_id);
					assert.ok(found);
					return { session: view(found) };
				}
				if (method === "chat.history") {
					const found = thisSource.chats.find((c) => c.session_id === params.session_id);
					assert.ok(found, "only fictional known chat IDs");
					if (!fired && step.fault === "chat" && found.session_id === "fictional-active-0") {
						fired = true;
						// An unreadable answer is a missing chat, not deletion evidence.
						throw new MuseRpcError("not_found", "Fictional transient chat read failure");
					}
					const before = typeof params.before_seq === "number" ? params.before_seq : Infinity;
					const rows = [...found.messages].filter((m) => m.seq < before).sort((a, b) => b.seq - a.seq);
					const size = Math.min(2, Number(params.limit));
					assert.ok(size > 0);
					return {
						chat_events: rows.slice(0, size), has_more: rows.length > size,
						transcript_revision: found.revision,
					};
				}
				if (method === "goals.list") {
					if (!fired && step.fault === "goal") {
						fired = true;
						return { goals: null };
					}
					const source = typeof params.source === "string" ? params.source : "completed";
					assert.ok(variant.some((v) => v === source));
					const rows = thisSource.goals.filter((g) => g.source === source)
						.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.goal_id.localeCompare(b.goal_id));
					const { part, next } = page(rows, params.cursor);
					return { goals: part, pagination: { has_next_page: next !== null, next_cursor: next } };
				}
				assert.fail(`Unexpected fictional method ${method}`);
			},
		};
	}
}

async function journey(host: Host, steps: readonly Step[]): Promise<void> {
	const source = new FictionalSource();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>(STREAMS.map((s) => [s, new Map()]));
	for (const step of steps) {
		if (step.mutate !== undefined) source.mutate(step.mutate);
		const scope = step.since || step.until ? {
			time_range: {
				...(step.since ? { since: step.since } : {}),
				...(step.until ? { until: step.until } : {}),
			},
		} : {};
		let delivered = 0;
		const gateway = source.gateway(step);
		const run = await runOnce({
			host, manifest: MANIFEST, validateRecord,
			streams: ["conversations", { name: "messages", ...scope }, { name: "goals", ...scope }],
			timeRangeFieldFor: consentTimeFieldResolver("muse"),
			collect: (ctx) => collectMuseWith({
				...ctx,
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && stream === "messages" && ++delivered === 3)
						throw new Error("Fictional delivery interrupted");
					await ctx.emitRecord(stream, data);
				},
			}, gateway, step.budgets),
		}, kept);
		if (step.since || step.until)
			for (const m of run.messages) {
				if (m.type === "STATE" && m.stream === "goals")
					assert.deepEqual(m.cursor, kept.positions.goals);
			}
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
	}
	assert.equal(stored.get("conversations")?.size, source.chats.length, "one record per fictional chat");
	for (const c of source.chats) {
		assert.equal(stored.get("conversations")?.get(c.session_id)?.archived, c.archived);
		for (const m of c.messages) {
			assert.equal(stored.get("messages")?.get(m.message_id)?.session_id, c.session_id, `parent of ${m.message_id}`);
			assert.equal(stored.get("messages")?.get(m.message_id)?.text, m.display_text, `latest text of ${m.message_id}`);
		}
	}
	assert.equal(stored.get("messages")?.size, source.chats.reduce((n, c) => n + c.messages.length, 0));
	assert.equal(stored.get("goals")?.size, source.goals.length);
	for (const g of source.goals)
		assert.equal(stored.get("goals")?.get(g.goal_id)?.title, g.title, `latest goal ${g.goal_id}`);
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const bounds = (): Pick<Step, "since" | "until"> => {
		const kind = rng(4);
		return {
			...(kind === 1 || kind === 3 ? { since: stamp(rng(5)) } : {}),
			...(kind === 2 || kind === 3 ? { until: stamp(4 + rng(8)) } : {}),
		};
	};
	const faults = ["chat", "list", "goal"] as const;
	const steps: Step[] = [
		{},
		{ mutate: 1, ...bounds(), budgets: { sessions: 1, history: 2, goals: 2 } },
		{ mutate: 2, fault: faults[rng(faults.length)]! },
	];
	if (rng(2)) steps.push({ mutate: 3, ...bounds(), fault: "stop" });
	return [...steps, {}, {}];
}

async function shortestFailure(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const variants = Array.from({ length: 1 << prefix.length }, (_, mask) =>
		[...prefix.filter((_, i) => (mask & (1 << i)) !== 0), ...steps.slice(-2)],
	).sort((a, b) => a.length - b.length);
	for (const candidate of variants) {
		try { await journey(host, candidate); } catch { return candidate; }
	}
	return steps;
}

for (const host of HOSTS) {
	test(`80 fictional mixed Muse sync journeys on ${host.name}`, async () => {
		for (let i = 0; i < 80; i++) {
			const seed = 0xcafe2900 + i;
			const steps = stepsFor(seed);
			try { await journey(host, steps); }
			catch (cause) {
				throw new Error(`host=${host.name} seed=${seed} shortest subset=${JSON.stringify(await shortestFailure(host, steps))}`, { cause });
			}
		}
	});
	test(`a changed fictional transcript cannot be skipped after a saved partial read on ${host.name}`, async () => {
		await journey(host, [{ budgets: { history: 2 } }, { mutate: 1 }, {}, {}]);
	});
	test(`a budget ending between goal variants and a later edit retain the newest records on ${host.name}`, async () => {
		await journey(host, [{ budgets: { goals: 2 } }, { mutate: 1, budgets: { goals: 2 } }, {}, {}]);
	});
	test(`a fictional chat failure does not erase its older records on ${host.name}`, async () => {
		await journey(host, [{}, { mutate: 1, fault: "chat" }, {}, {}]);
	});
	test(`a narrow fictional goals window leaves the earlier whole-list place alone on ${host.name}`, async () => {
		await journey(host, [{ budgets: { goals: 1 } }, { mutate: 1, since: stamp(5), budgets: { goals: 2 } }, {}, {}]);
	});
}

// A failing chat with a perfectly readable sibling must not make the
// host discard those sibling rows. This exercises the real history
// reader (not only its one-message revision probe).
for (const host of HOSTS) {
	for (const stage of ["first-page", "next-page", "final-revision"] as const) {
		test(`isolated fictional history failure at ${stage}, ${host.name}`, async () => {
			const source = new FictionalSource();
			const failed = source.chats[0]!;
			const healthy = source.chats[1]!;
			const base = source.gateway({});
			let continuationRead = false;
			const savedResume = { cursor: 4, boundary_id: failed.messages[3]!.message_id,
				head_id: failed.messages[4]!.message_id, head_seq: 5, transcript_revision: failed.revision };
			const kept = { positions: { conversations: { version: 3, chats: {},
				history_resume: { [failed.session_id]: savedResume } } },
				gaps: new Map<string, DetailGapStartEntry>() };
			const collect = async (ctx: Parameters<typeof collectMuseWith>[0]) =>
				collectMuseWith(ctx, {
					async call(method, params) {
						if (method === "chat.history" && params.session_id === failed.session_id) {
							const continuation = typeof params.before_seq === "number";
							if (stage === "first-page" ||
								(stage === "next-page" && continuation) ||
								(stage === "final-revision" && continuationRead && params.limit === 1))
								throw new MuseRpcError("server_error", "Invented history failure");
							const raw = await base.call(method, params);
							if (stage === "final-revision" && continuation) {
								continuationRead = true;
								return { ...(raw as Record<string, unknown>), transcript_revision: null };
							}
							return raw;
						}
						return base.call(method, params);
					},
				});
			const plan = { host, manifest: MANIFEST, validateRecord,
				streams: ["conversations", "messages"], collect };
			const run = await runOnce(plan, kept);
			assert.equal(run.done.status, "succeeded");
			assert.ok(host.decide(run).rows);
			assert.deepEqual(run.messages.flatMap(m =>
				m.type === "DETAIL_GAP" ? [m.record_key] : []), [failed.session_id]);
			const healthyRows = run.messages.flatMap(m =>
				m.type === "RECORD" && m.stream === "messages" &&
					m.data.session_id === healthy.session_id ? [String(m.key)] : []);
			assert.deepEqual(new Set(healthyRows), new Set(healthy.messages.map(m => m.message_id)));
			const state = run.messages.find(m => m.type === "STATE" && m.stream === "conversations");
			assert.ok(state?.type === "STATE");
			const marks = (state.cursor as { chats: Record<string, unknown> }).chats;
			assert.ok(marks[healthy.session_id]);
			assert.equal(marks[failed.session_id], undefined);
			assert.deepEqual((state.cursor as { history_resume: Record<string, unknown> })
				.history_resume[failed.session_id], savedResume);
		});
	}
}
