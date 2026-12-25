// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type { DetailGapStartEntry, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { PeopleApiError, PeopleSyncTokenExpiredError, type Person, type ContactGroup, type ConnectionsPage } from "./api.ts";
import { collectGoogleContacts } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const stamp = (day: number) => new Date(Date.UTC(2026, 0, day + 1, 12)).toISOString();
const NOW = Date.parse("2026-02-01T00:00:00Z");
type Scope = { since?: string; until?: string };
type Step = { scope?: Scope | undefined; mutate?: number; fault?: "page" | "expired" | "groups" | "stop"; maxPages?: number; now?: number };
type Row = { person: Person; revision: number };
const person = (id: string, day: number, label = id): Person => ({
	resourceName: `people/${id}`, updated: stamp(day), deleted: false,
	names: [{ displayName: label, familyName: null, givenName: null }],
	addresses: [], emailAddresses: [], phoneNumbers: [], organizations: [],
	memberships: [], biography: null, nickname: null, photoUrl: null,
});
const source = () => ({
	revision: 0,
	rows: Array.from({ length: 7 }, (_, i): Row => ({ person: person(`c${i}`, i), revision: 0 })),
	groups: [{ resourceName: "contactGroups/g1", name: "invented group", memberCount: 1 }] as ContactGroup[],
});

function fakeClient(s: ReturnType<typeof source>, step: Step) {
	let snapshot: Person[] | undefined;
	let failed = false;
	return {
		listConnectionsPage: async (options: { pageToken?: string; syncToken?: string }): Promise<ConnectionsPage> => {
			if (step.fault === "expired" && options.syncToken && !failed) {
				failed = true;
				throw new PeopleSyncTokenExpiredError();
			}
			if (options.pageToken === undefined) {
				const revision = options.syncToken === undefined ? -1 : Number(options.syncToken.slice(1));
				snapshot = s.rows.filter((r) => r.revision > revision).map((r) => r.person);
			}
			assert.ok(snapshot);
			const offset = Number(options.pageToken ?? 0);
			if (step.fault === "page" && offset > 0 && !failed) {
				failed = true;
				throw new PeopleApiError(503, "synthetic failure");
			}
			const end = offset + 3;
			return { people: snapshot.slice(offset, end), nextPageToken: end < snapshot.length ? String(end) : null,
				nextSyncToken: end < snapshot.length ? null : `v${s.revision}` };
		},
		listContactGroups: async () => {
			if (step.fault === "groups") throw new SyntaxError("synthetic absent groups");
			return s.groups;
		},
	};
}
const keptState = () => ({
	positions: {} as Record<string, unknown>,
	gaps: new Map<string, DetailGapStartEntry>(),
	stored: new Map<string, Map<string, RecordData>>([
		["people", new Map()], ["contact_groups", new Map()],
	]),
});

async function sync(host: Host, s: ReturnType<typeof source>, kept: ReturnType<typeof keptState>, step: Step) {
	let emissions = 0;
	const run = await runOnce({
		host, manifest: MANIFEST, validateRecord,
		streams: [{ name: "people", ...(step.scope ? { time_range: step.scope } : {}) }, { name: "contact_groups" }],
		timeRangeFieldFor: (stream) => stream === "people" ? { field: "updated", format: "date-time" } : null,
		isTombstone: (stream, data) => stream === "people" && data.deleted === true,
		collect: (ctx) => collectGoogleContacts({
			...ctx,
			emitRecord: async (stream, data) => {
				if (step.fault === "stop" && stream === "people" && ++emissions === 2) throw new Error("synthetic stop");
				await ctx.emitRecord(stream, data);
			},
		}, {
			clientFactory: () => fakeClient(s, step),
			getAccessToken: async () => ({ accessToken: "fixture-only", expiresAt: NOW + 3600000 }),
			env: {}, now: () => step.now ?? NOW,
			...(step.maxPages === undefined ? {} : { maxPages: step.maxPages }),
		}),
	}, kept);
	const decision = host.decide(run);
	if (decision.rows) for (const stream of decision.replaced) kept.stored.get(stream)?.clear();
	for (const message of run.messages) {
		if (message.type === "RECORD" && decision.rows) {
			const records = kept.stored.get(message.stream);
			if (message.op === "delete") records?.delete(String(message.key));
			else records?.set(String(message.key), message.data);
		}
		if (message.type === "STATE" && decision.positions.includes(message.stream)) kept.positions[message.stream] = message.cursor;
		if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
		if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
			const key = JSON.stringify([message.stream, message.record_key]);
			kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
		}
	}
}

function verify(s: ReturnType<typeof source>, kept: ReturnType<typeof keptState>) {
	const rows = kept.stored.get("people")!;
	assert.equal(rows.size, s.rows.length, "exact contact keys");
	for (const r of s.rows) {
		const saved = rows.get(r.person.resourceName);
		assert.equal(saved?.display_name, r.person.names[0]?.displayName, `newest ${r.person.resourceName}`);
		assert.equal(saved?.updated, r.person.updated);
	}
	const groups = kept.stored.get("contact_groups")!;
	assert.equal(groups.size, s.groups.length);
	for (const g of s.groups) assert.equal(groups.get(g.resourceName)?.name, g.name);
}

function mutate(s: ReturnType<typeof source>, n: number) {
	s.revision++;
	s.rows.push({ person: person(`head${n}`, 20 + n), revision: s.revision },
		{ person: person(`late${n}`, n % 3), revision: s.revision });
	const index = n % 7;
	const old = s.rows[index]!;
	s.rows[index] = { person: { ...old.person, names: [{ displayName: `edit-${n}`, familyName: null, givenName: null }], updated: stamp(20 + n) }, revision: s.revision };
	s.groups[0] = { ...s.groups[0]!, name: `group-${n}` };
}
function stepsFor(seed: number): Step[] {
	let x = seed >>> 0;
	const pick = (bound: number) => {
		x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
		return (x >>> 0) % bound;
	};
	const scope = (): Scope | undefined => {
		const kind = pick(4);
		return kind === 0 ? undefined : {
			...(kind !== 2 ? { since: stamp(2 + pick(5)) } : {}),
			...(kind !== 1 ? { until: stamp(8 + pick(10)) } : {}),
		};
	};
	const faults = ["page", "expired", "groups", "stop"] as const;
	return [{}, { mutate: 1, scope: scope(), maxPages: 1 },
		{ mutate: 2, scope: scope(), fault: faults[pick(4)]! }, {}, {}];
}
async function journey(host: Host, steps: readonly Step[]) {
	const s = source();
	const kept = keptState();
	for (const step of steps) {
		if (step.mutate !== undefined) mutate(s, step.mutate);
		await sync(host, s, kept, step);
	}
	verify(s, kept);
}
async function minimize(host: Host, steps: Step[]) {
	let current = steps;
	for (let i = 0; i < current.length - 2;) {
		const candidate = current.filter((_, index) => index !== i);
		try { await journey(host, candidate); i++; }
		catch { current = candidate; i = 0; }
	}
	return current;
}

/** Drive only the fixture's clock; no production pacing changes. */
async function withClock(t: TestContext, run: () => Promise<void>) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
	let done = false;
	const work = run().finally(() => { done = true; });
	void work.catch(() => {});
	try {
		for (let ticks = 0; !done && ticks < 5000000; ticks++) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			t.mock.timers.tick(10000);
		}
		assert.ok(done, "synthetic clock drained");
		await work;
	} finally {
		t.mock.timers.reset();
	}
}

test("scope-withheld delta contacts arrive on the next unrestricted sync", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		await journey(host, [{}, { mutate: 1, scope: { until: stamp(5) } }, {}, {}]);
	}
}));
test("delta token retains the original full-sync age", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, {});
		const before = kept.positions.people as { synced_at?: string } | undefined;
		assert.ok(before?.synced_at);
		mutate(s, 1);
		await sync(host, s, kept, { now: NOW + 86400000 });
		const after = kept.positions.people as { synced_at?: string } | undefined;
		assert.equal(after?.synced_at, before.synced_at, "delta does not renew full-sync age");
	}
}));
test("initial scoped full scan does not establish an unrestricted token", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		await journey(host, [{ mutate: 2, scope: { since: stamp(2) } }, {}, {}]);
	}
}));
test("an unreadable group list leaves the saved group intact", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, {});
		const before = kept.stored.get("contact_groups")?.get("contactGroups/g1");
		assert.ok(before);
		await sync(host, s, kept, { fault: "groups" });
		assert.deepEqual(kept.stored.get("contact_groups")?.get("contactGroups/g1"), before);
	}
}));
test("fixed-seed contact histories converge across actual host decisions", async (t) => withClock(t, async () => {
	for (let seed = 1; seed <= 200; seed++) for (const host of HOSTS) {
		const steps = stepsFor(seed);
		try { await journey(host, steps); }
		catch (error) { throw new Error(JSON.stringify({ host: host.name, seed, steps, minimal: await minimize(host, steps) }), { cause: error }); }
	}
}));
