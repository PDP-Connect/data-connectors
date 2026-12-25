// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	type BrowserCollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectAllStreams, type VenmoPageFetch } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { VenmoStory, VenmoUser } from "./types.ts";

const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const DAY = 86_400_000;
const START = Date.parse("2026-01-01T12:00:00.000Z");
const at = (day: number) => new Date(START + day * DAY).toISOString();

const user = (id: string): VenmoUser => ({ id, username: null, display_name: null });
const owner = user("1");
interface Payment {
	id: string;
	day: number;
	cents: number;
	status: "pending" | "settled";
}
const story = (p: Payment): VenmoStory => ({
	id: p.id,
	date_created: at(p.day),
	payment: {
		id: "9" + p.id, action: "pay", actor: owner,
		target: { user: user("2") }, amount: p.cents / 100, status: p.status,
	},
});
interface Step {
	since?: number;
	until?: number;
	friendCap?: number;
	transient?: boolean;
}
function stepsFor(seed: number): Step[] {
	let x = seed >>> 0;
	const pick = (n: number) => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return Math.floor((x / 4294967296) * n);
	};
	const bounded = (): Step => {
		const since = pick(2) ? pick(3) : undefined;
		const until = pick(2) ? 4 + pick(4) : undefined;
		return {
			...(since === undefined ? {} : { since }),
			...(until === undefined ? {} : { until }),
		};
	};
	return [
		{ ...bounded(), friendCap: 2 },
		{ ...bounded(), transient: true },
		...Array.from({ length: pick(3) }, bounded),
		{}, {},
	];
}

/** Synthetic local source, never calls a browser or a remote service. */
function sourceFor(friends: VenmoUser[], payments: Payment[], step: Step): VenmoPageFetch {
	let failed = false;
	const reply = (data: unknown) => ({ status: 200, body: JSON.stringify({ data }) });
	return async (path, query) => {
		if (path === "/users/1/friends") {
			const offset = Number(query?.offset ?? "0");
			assert.ok(Number.isSafeInteger(offset) && offset >= 0);
			return reply(friends.slice(offset, offset + 2));
		}
		assert.equal(path, "/stories/target-or-actor/1");
		if (step.transient && !failed) {
			failed = true;
			return { status: 500, body: "{}" };
		}
		const list = [...payments].sort((a, b) => b.day - a.day || Number(b.id) - Number(a.id));
		const before = query?.before_id;
		const index = before ? list.findIndex((p) => p.id === before) + 1 : 0;
		assert.ok(!before || index > 0, "unknown fictional position");
		return reply(list.slice(index, index + 2).map(story));
	};
}

async function series(host: Host, steps: readonly Step[]) {
	const friends = ["2", "3", "4", "5", "6", "7"].map(user);
	const payments: Payment[] = [
		{ id: "10", day: 1, cents: 100, status: "settled" },
		{ id: "11", day: 3, cents: 200, status: "pending" },
		{ id: "12", day: 5, cents: 300, status: "settled" },
	];
	const kept = { positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (let i = 0; i < steps.length; i += 1) {
		const step = steps[i]!;
		if (i === 1) {
			friends.unshift(user("8"));
			payments.push({ id: "13", day: 6, cents: 400, status: "settled" });
		}
		if (i === 2) {
			payments.push({ id: "14", day: 4, cents: 500, status: "settled" });
			payments.find((p) => p.id === "11")!.status = "settled";
		}
		const time_range = {
			...(step.since === undefined ? {} : { since: at(step.since) }),
			...(step.until === undefined ? {} : { until: at(step.until) }),
		};
		const run = await runOnce({
			host, manifest, validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("venmo"),
			streams: ["friends", {
				name: "transactions",
				...(Object.keys(time_range).length ? { time_range } : {}),
			}],
			collect: (ctx) => collectAllStreams(
				ctx as BrowserCollectContext, sourceFor(friends, payments, step),
				owner.id, null, async () => {}, step.friendCap,
			),
		}, kept);
		const decision = host.decide(run);
		const emitted = new Set<string>();
		if (decision.rows) {
			for (const stream of decision.replaced) {
				for (const key of stored.keys()) if (key.startsWith(stream + ":")) stored.delete(key);
			}
			for (const message of run.messages) {
				if (message.type !== "RECORD") continue;
				const key = message.stream + ":" + String(message.key);
				assert.ok(!emitted.has(key), "duplicate record key in one sync");
				emitted.add(key);
				assert.notEqual(message.op, "delete", "fictional source has no deletions");
				stored.set(key, message.data);
			}
		}
		for (const message of run.messages) {
			if (message.type === "STATE" && decision.positions.includes(message.stream)) {
				kept.positions[message.stream] = message.cursor;
			}
		}
	}
	assert.equal(stored.size, friends.length + payments.length);
	for (const friend of friends) assert.ok(stored.has("friends:" + friend.id));
	for (const payment of payments) {
		const record = stored.get("transactions:" + payment.id);
		assert.equal(record?.amount_cents, payment.cents);
		assert.equal(record?.date_created, at(payment.day));
		assert.equal(record?.status, payment.status);
	}
}

test("fictional friends and payment syncs across host position decisions", { timeout: 60000 }, async () => {
	for (let seed = 1; seed <= 240; seed += 1) {
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try {
			await series(host, steps);
		} catch (error) {
			throw new Error("seed " + seed + ", host " + host.name +
				", steps " + JSON.stringify(steps), { cause: error });
		}
	}
});
