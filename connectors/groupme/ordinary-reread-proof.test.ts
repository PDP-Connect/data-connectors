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

type Failure = "network" | "malformed" | 408 | 429 | 503;
async function journey(
	host: Host,
	failedRounds: number,
	failure: Failure = 503,
	absentOnce = false,
	fullAtRecovery = false,
	olderUnavailable = false,
	multipleGroups = false,
) {
	const source = Array.from({ length: 101 }, (_, i) => row(i));
	const secondGroup = "invented-second-group";
	const groupIds = multipleGroups ? [GROUP, secondGroup] : [GROUP];
	const secondId = (id: string) => `second-${id}`;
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
	const secondRereadAnchors: (string | null)[][] = [];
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
			const secondAnchors: (string | null)[] = [];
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
								? groupIds.map((id) => ({
										id,
										name: "Invented group",
										description: null,
										avatar_url: null,
										created_at: BASE,
										updated_at: BASE,
										members_count: 3,
										messages_count: source.length,
									}))
								: [],
					});
				}
				const groupId = groupIds.find(
					(id) => url.pathname === `/v3/groups/${id}/messages`,
				);
				assert.ok(groupId);
				const second = groupId === secondGroup;
				const groupSource = second
					? source.map((r) => ({ ...r, id: secondId(r.id) }))
					: source;
				const after = url.searchParams.get("after_id"),
					before = url.searchParams.get("before_id"),
					anchor = after ?? before;
				const index =
					anchor === null
						? groupSource.length
						: groupSource.findIndex((r) => r.id === anchor);
				assert.ok(index >= 0);
				assert.equal(Number(url.searchParams.get("limit")), 100);
				if (!after) (second ? secondAnchors : anchors).push(before);
				// This is the prior 100-message window advertised in the manifest.
				// Other requests in this run succeed. A temporary 503 on any retry
				// of this single page is consistent with the random-sync fixture.
				if (step > 0 && step <= failedRounds && before !== null && !after) {
					if (!second) failures++;
					if (failure === "network")
						throw new TypeError("Invented temporary transport error");
					if (failure === "malformed")
						return new Response('{"response":', {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					return new Response("Temporary invented read failure", {
						status: failure,
					});
				}
				if (
					olderUnavailable &&
					step === 2 &&
					before === (second ? secondId("fictional-101") : "fictional-101")
				)
					return Response.json(
						{ meta: { code: 404, errors: ["Not found"] }, response: null },
						{ status: 404 },
					);
				const page = after
					? groupSource.slice(index + 1, index + 101)
					: groupSource.slice(0, index).reverse().slice(0, 100);
				return Response.json({
					response: { count: groupSource.length, messages: page },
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
				groupIds.length *
					(source.length -
						(failedRounds === 1 && step >= 2 && !fullAtRecovery ? 1 : 0)),
				"all original and burst rows are still present, with no extra history import",
			);
			failedReads.push(failures);
			rereadAnchors.push(anchors);
			secondRereadAnchors.push(secondAnchors);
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
			if (multipleGroups) {
				assert.equal(state.cursors?.[secondGroup], secondId(source.at(-1)!.id));
				assert.deepEqual(
					state.recent_like_rereads?.[secondGroup] ?? [],
					owed.map(secondId),
				);
				assert.equal(stored.get(secondId(priorHead.id))?.like_count, 0);
			}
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
					olderUnavailable ? 0 : 1,
					olderUnavailable
						? "an unavailable older read cannot claim a fresh like count"
						: "old like is recovered as soon as the service answers",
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
					failure === "malformed" ? 1 : 3,
					"the failed ordinary request uses its existing request budget, no extra while it fails",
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
		if (olderUnavailable) {
			const notices = progress.filter((s) =>
				s.startsWith("Some older likes in "),
			);
			assert.deepEqual(notices, [
				multipleGroups
					? "Some older likes in multiple groups could not be checked and may be out of date."
					: "Some older likes in one group could not be checked and may be out of date.",
			]);
			if (multipleGroups) {
				assert.deepEqual(secondRereadAnchors[recoveryStep], [
					null,
					secondId("fictional-101"),
				]);
				assert.deepEqual(secondRereadAnchors[recoveryStep + 1], [null]);
			}
			assert.equal(
				notices.length,
				1,
				"one neutral notice for the unavailable old window",
			);
			assert.equal(
				progress.filter((s) => s === "The next sync checks them again").length,
				1,
				"only the original temporary failure promises another check",
			);
		}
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

test("a malformed successful reread keeps the same ordinary window for a later healthy sync", async () => {
	assert.deepEqual(
		[
			await journey(HOSTS[0]!, 1, "malformed"),
			await journey(HOSTS[1]!, 1, "malformed"),
			await journey(HOSTS[2]!, 1, "malformed"),
		],
		[1, 1, 1],
	);
});

test("an unavailable owed older reread clears as before but explains the unproven likes once", async () => {
	assert.deepEqual(
		[
			await journey(HOSTS[0]!, 1, 503, false, false, true),
			await journey(HOSTS[1]!, 1, 503, false, false, true),
			await journey(HOSTS[2]!, 1, 503, false, false, true),
		],
		[0, 0, 0],
	);
});

test("unavailable older reads in two groups yield one accurate plural notice", async () => {
	assert.equal(await journey(HOSTS[0]!, 1, 503, false, false, true, true), 0);
});

for (const failure of ["malformed", 503] as const) test(`an owed place that always fails (${failure}) does not keep the others from their turn`, async () => {
	const source = Array.from({ length: 301 }, (_, i) => row(i));
	const kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map<string, DetailGapStartEntry>(),
	};
	const likes = new Map<string, unknown>();
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname === "/v3/groups")
			return Response.json({
				response: url.searchParams.get("page") === "1"
					? [{ id: GROUP, name: "Invented group", description: null, avatar_url: null, created_at: BASE, updated_at: BASE, members_count: 3, messages_count: source.length }]
					: [],
			});
		const after = url.searchParams.get("after_id");
		const before = url.searchParams.get("before_id");
		if (before === "fictional-5")
			return failure === "malformed"
				? new Response('{"response":', { status: 200 })
				: new Response("Invented read failure", { status: failure });
		const at = source.findIndex((r) => r.id === (after ?? before));
		const messages = after
			? source.slice(at + 1, at + 101)
			: source.slice(0, before ? at : source.length).reverse().slice(0, 100);
		return Response.json({ response: { count: source.length, messages } });
	};
	const sync = async () => {
		const run = await runOnce({
			host: HOSTS[0]!, manifest: MANIFEST, streams: [STREAM], validateRecord,
			collect: (ctx) => collect({ ...ctx, credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture-only" } }, {}),
		}, kept);
		for (const m of run.messages) {
			if (m.type === "RECORD" && m.stream === STREAM) likes.set(String(m.key), m.data.like_count);
			if (m.type === "STATE") kept.positions[m.stream] = m.cursor;
		}
		return kept.positions[STREAM] as { recent_like_rereads?: Record<string, string[]> };
	};
	try {
		__setZeroDelayHttpGovernorForTests();
		const state = await sync();
		assert.equal(likes.get("fictional-40"), 0);
		source[40]!.favorited_by = ["invented-like"];
		state.recent_like_rereads = { [GROUP]: ["fictional-5", "fictional-50"] };
		assert.deepEqual((await sync()).recent_like_rereads?.[GROUP], ["fictional-50", "fictional-5"]);
		assert.deepEqual((await sync()).recent_like_rereads?.[GROUP], ["fictional-5"]);
		assert.equal(likes.get("fictional-40"), 1);
	} finally {
		globalThis.fetch = originalFetch;
		__resetHttpGovernorForTests();
	}
});
