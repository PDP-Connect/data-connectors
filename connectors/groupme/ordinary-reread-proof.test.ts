// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type {
	DetailGapStartEntry,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	collect,
	__setZeroDelayHttpGovernorForTests,
	__resetHttpGovernorForTests,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const STREAM = "group_messages";
const GROUP = "invented-group";
const BASE = 1767225600;
function row(i: number) {
	return {
		id: "fictional-" + i,
		created_at: BASE + i * 60,
		text: "Invented message " + i,
		favorited_by: [] as string[],
		attachments: [],
		user_id: "invented-user",
		name: "Invented",
		system: false,
	};
}

type Failure = "network" | 408 | 429 | 503;
async function journey(
	host: Host,
	failedRounds: number,
	failure: Failure = 503,
	absentOnce = false,
	fullAtRecovery = false,
) {
	const source = Array.from({ length: 101 }, (_, i) => row(i));
	const kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};
	const stored = new Map<string, RecordData>();
	const priorHead = source.at(-1)!;
	const originalFetch = globalThis.fetch;
	const progress: string[] = [];
	const failedReads: number[] = [];
	const rereadAnchors: (string | null)[][] = [];
	try {
		__setZeroDelayHttpGovernorForTests();
		for (const step of Array.from(
			{
				length:
					Math.max(1, failedRounds) +
					Math.max(1, Math.min(failedRounds, 8)) +
					2 +
					(absentOnce ? 1 : 0) +
					(fullAtRecovery ? 1 : 0),
			},
			(_, i) => i,
		)) {
			if (step === 1) priorHead.favorited_by = ["invented-like"];
			if (step > 0 && step <= Math.max(1, failedRounds)) {
				const start = source.length;
				source.push(...Array.from({ length: 101 }, (_, i) => row(start + i)));
			}
			if (failedRounds === 1 && step === 2 && !fullAtRecovery) {
				const late = row(99999);
				late.created_at = BASE + 50 * 60 + 30;
				source.splice(51, 0, late);
			}
			const anchors: (string | null)[] = [];
			let failures = 0;
			globalThis.fetch = async (input) => {
				const url = new URL(
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url,
				);
				assert.equal(url.origin, "https://api.groupme.com");
				if (url.pathname === "/v3/groups") {
					return Response.json({
						response:
							Number(url.searchParams.get("page")) === 1 &&
							!(absentOnce && step === 2)
								? [
										{
											id: GROUP,
											name: "Invented group",
											description: null,
											avatar_url: null,
											created_at: BASE,
											updated_at: BASE,
											members_count: 3,
											messages_count: source.length,
										},
									]
								: [],
					});
				}
				assert.equal(url.pathname, "/v3/groups/" + GROUP + "/messages");
				const after = url.searchParams.get("after_id"),
					before = url.searchParams.get("before_id"),
					anchor = after ?? before;
				const index =
					anchor === null
						? source.length
						: source.findIndex((r) => r.id === anchor);
				assert.ok(index >= 0);
				assert.equal(Number(url.searchParams.get("limit")), 100);
				if (!after) anchors.push(before);
				// This is the prior 100-message window advertised in the manifest.
				// Other requests in this run succeed. A temporary 503 on any retry
				// of this single page is consistent with the random-sync fixture.
				if (step > 0 && step <= failedRounds && before !== null && !after) {
					failures++;
					if (failure === "network")
						throw new TypeError("Invented temporary transport error");
					return new Response("Temporary invented read failure", {
						status: failure,
					});
				}
				const page = after
					? source.slice(index + 1, index + 101)
					: source.slice(0, index).reverse().slice(0, 100);
				return Response.json({
					response: { count: source.length, messages: page },
				});
			};
			const run = await runOnce(
				{
					host,
					manifest: MANIFEST,
					streams: [STREAM],
					validateRecord,
					collect: (ctx) =>
						collect(
							{
								...ctx,
								credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture-only" },
								progress: async (message, extra) => {
									progress.push(message);
									await ctx.progress(message, extra);
								},
							},
							{},
						),
				},
				kept,
				fullAtRecovery && step === 2,
			);
			assert.equal(run.done.status, "succeeded", host.name + " sync " + step);
			const decision = host.decide(run);
			for (const m of run.messages) {
				if (m.type === "RECORD" && m.stream === STREAM && decision.rows) {
					assert.notEqual(m.op, "delete");
					stored.set(String(m.key), m.data);
				}
				if (m.type === "STATE" && decision.positions.includes(m.stream))
					kept.positions[m.stream] = m.cursor;
			}
			assert.equal(
				stored.size,
				source.length -
					(failedRounds === 1 && step >= 2 && !fullAtRecovery ? 1 : 0),
				"all original and burst rows are still present, with no extra history import",
			);
			failedReads.push(failures);
			rereadAnchors.push(anchors);
			const state = kept.positions[STREAM] as {
				cursors?: Record<string, string>;
				recent_like_rereads?: Record<string, string[]>;
			};
			assert.equal(
				state.cursors?.[GROUP],
				source.at(-1)?.id,
				"the forward position advances despite failed rereads",
			);
			const owed = state.recent_like_rereads?.[GROUP] ?? [];
			if (failedRounds === 1 && step >= 2 && !fullAtRecovery)
				assert.ok(
					!stored.has("fictional-99999"),
					"retry only checks stored rows",
				);
			if (step === 0) {
				assert.equal(stored.get(priorHead.id)?.like_count, 0);
				assert.equal(
					state.recent_like_rereads,
					undefined,
					"older position has no pending-window field",
				);
			} else if (step <= failedRounds) {
				assert.equal(
					owed.length,
					Math.min(step, 8),
					"bounded distinct windows",
				);
				assert.equal(
					owed[0],
					"fictional-101",
					"oldest missed window stays owed",
				);
			} else if (absentOnce && step === 2) {
				assert.deepEqual(
					owed,
					["fictional-101"],
					"absent listed group keeps its place and owes no live request",
				);
				assert.deepEqual(anchors, []);
			} else {
				const recovered =
					step -
					Math.max(1, failedRounds) -
					(absentOnce ? 1 : 0) -
					// A full read does not prove the owed window was checked: only
					// its own successful reread, one sync later, clears it.
					(fullAtRecovery ? 1 : 0);
				assert.equal(
					owed.length,
					Math.max(0, Math.min(failedRounds, 8) - recovered),
					"one extra owed anchor per healthy sync",
				);
				assert.equal(
					stored.get(priorHead.id)?.like_count,
					1,
					"old like is recovered as soon as the service answers",
				);
			}
		}
		assert.ok(
			rereadAnchors[1]?.includes("fictional-101"),
			"the prior-head window was attempted",
		);
		const recoveryStep =
			Math.max(failedRounds, 1) +
			1 +
			(absentOnce ? 1 : 0) +
			(fullAtRecovery ? 1 : 0);
		if (failedRounds > 0) {
			for (let step = 1; step <= failedRounds; step++)
				assert.equal(
					failedReads[step],
					3,
					"one failed ordinary request uses the existing three-attempt budget, no extra while it fails",
				);
			assert.ok(
				progress.some((s) => s.includes("The next sync checks them again")),
			);
			for (let i = 0; i < Math.min(failedRounds, 8); i++)
				assert.deepEqual(
					rereadAnchors[recoveryStep + i],
					[null, "fictional-" + (i + 1) * 101],
					"one exact owed anchor per healthy sync",
				);
			if (failedRounds > 8)
				assert.ok(
					progress.some((s) =>
						s.includes("A full refresh can check the missed messages"),
					),
				);
		} else {
			assert.deepEqual(
				rereadAnchors[1],
				["fictional-101"],
				"ordinary burst asks for only one reread",
			);
			assert.deepEqual(
				rereadAnchors[recoveryStep],
				[null],
				"ordinary quiet sync asks for only one reread",
			);
		}
		assert.deepEqual(
			rereadAnchors[recoveryStep + Math.max(1, Math.min(failedRounds, 8))],
			[null],
			"a later ordinary sync does not retry a cleared debt",
		);
		return stored.get(priorHead.id)?.like_count;
	} finally {
		globalThis.fetch = originalFetch;
		__resetHttpGovernorForTests();
	}
}

test("healthy prior-window reread after a burst updates the advertised old head", async () => {
	for (const host of HOSTS) assert.equal(await journey(host, 0), 1, host.name);
});

test("a temporarily failed recent-like reread must not permanently abandon the advertised old head after a burst", async () => {
	const outcomes = [];
	for (const host of HOSTS)
		outcomes.push({ host: host.name, likes: await journey(host, 1) });
	assert.deepEqual(
		outcomes,
		HOSTS.map((host) => ({ host: host.name, likes: 1 })),
		"a failed prior-window read must be recovered by two healthy syncs",
	);
});

test("distinct temporary reread failures retain a bounded queue while new messages advance", async () => {
	assert.equal(await journey(HOSTS[0]!, 10), 1);
});

for (const failure of ["network", 408, 429] as const) {
	test(`ordinary ${failure} failure keeps the owed window for a later healthy sync`, async () => {
		assert.equal(await journey(HOSTS[0]!, 1, failure), 1);
	});
}

test("a temporarily absent group keeps its debt inert until it appears again", async () => {
	assert.equal(await journey(HOSTS[0]!, 1, 503, true), 1);
});

test("a full history read keeps the like debt until its own reread succeeds", async () => {
	assert.equal(await journey(HOSTS[0]!, 1, 503, false, true), 1);
});
