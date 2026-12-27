// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type { DetailGapStartEntry, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { assertPlaceMoves } from "../_conformance/host-model/moves-on.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { PeopleApiError, PeopleSyncTokenExpiredError, type Person, type ContactGroup, type ConnectionsPage } from "./api.ts";
import { collectGoogleContacts } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const stamp = (day: number) => new Date(Date.UTC(2026, 0, day + 1, 12)).toISOString();
const NOW = Date.parse("2026-02-01T00:00:00Z");
type Scope = { since?: string; until?: string };
type Step = { between?: () => void; scope?: Scope | undefined; mutate?: number; fault?: "page" | "expired" | "refused" | "full" | "groups" | "stop"; maxPages?: number; now?: number; unnamed?: boolean };
type Row = { person: Person; revision: number };
const person = (id: string, day: number, label = id): Person => ({
	resourceName: `people/${id}`, updated: stamp(day), deleted: false,
	names: [{ displayName: label, familyName: null, givenName: null }],
	addresses: [], emailAddresses: [], phoneNumbers: [], organizations: [],
	birthday: null, events: [], imClients: [], urls: [],
	memberships: [], biography: null, nickname: null, photoUrl: null,
});
const source = (account = "people/first") => ({
	account,
	revision: 0,
	fullReads: 0,
	rows: Array.from({ length: 7 }, (_, i): Row => ({ person: person(`c${i}`, i), revision: 0 })),
	groups: [{ resourceName: "contactGroups/g1", name: "invented group", memberCount: 1 }] as ContactGroup[],
});

function fakeClient(s: ReturnType<typeof source>, step: Step) {
	let snapshot: Person[] | undefined;
	let failed = false;
	let reads = 0;
	return {
		readAccountId: async () => {
			if (step.unnamed) throw new PeopleApiError(403, "synthetic: not named");
			return s.account;
		},
		listConnectionsPage: async (options: { pageToken?: string; syncToken?: string }): Promise<ConnectionsPage> => {
			if (step.fault === "expired" && options.syncToken && !failed) {
				failed = true;
				throw new PeopleSyncTokenExpiredError();
			}
			// Google's own answer does not always say that the token is too old.
			if (step.fault === "refused" && options.syncToken) throw new PeopleApiError(400, "INVALID_ARGUMENT");
			if (step.fault === "full" && !options.syncToken) throw new PeopleApiError(503, "synthetic failure");
			if (options.pageToken === undefined) {
				if (++reads === 2) step.between?.();
				const revision = options.syncToken === undefined ? -1 : Number(options.syncToken.slice(1));
				// A full listing never names a deleted contact; only a token does.
				snapshot = s.rows.filter((r) => r.revision > revision && (revision >= 0 || !r.person.deleted)).map((r) => r.person);
				if (revision < 0) s.fullReads++;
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
		for (let ticks = 0; !done && ticks < 20000000; ticks++) {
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

/** Change one contact at Google. */
function change(s: ReturnType<typeof source>, id: string, day: number, change: Partial<Person>) {
	s.revision++;
	const row = s.rows.find((r) => r.person.resourceName === `people/${id}`)!;
	// Google names a deleted contact without its data.
	row.person = { ...row.person, ...(change.deleted ? { biography: null } : {}), ...change, updated: stamp(day) };
	row.revision = s.revision;
}
const DAY = 86400000;
/** The schema takes text only, so this contact is refused in every sync. */
const UNREADABLE = { biography: `bio${String.fromCharCode(0)}drift` };
/** Contacts still there. The phone stores a deletion as a contact marked deleted. */
const ids = (kept: ReturnType<typeof keptState>) =>
	[...kept.stored.get("people")!].filter(([, row]) => row.deleted !== true).map(([id]) => id).sort();
const kinds = [["a standing start date", { since: stamp(2) }, false], ["one contact that is always refused", undefined, true]] as const;
for (const [name, scope, refuse] of kinds)
	test(`deletions and changes arrive under ${name}, without a full read each time`, async (t) => withClock(t, async () => {
		for (const host of HOSTS) {
			const s = source();
			const kept = keptState();
			if (refuse) change(s, "c0", 0, UNREADABLE);
			await sync(host, s, kept, { scope });
			for (const [i, id] of ["c3", "c4", "c5"].entries()) {
				change(s, id, 20 + i, { deleted: true });
				change(s, "c6", 20 + i, { nickname: `n${i}` });
				await sync(host, s, kept, { scope, now: NOW + (i + 1) * DAY });
				assert.ok(!ids(kept).includes(`people/${id}`), `${host.name}: ${id} is deleted`);
				assert.equal(kept.stored.get("people")!.get("people/c6")?.nickname, `n${i}`);
			}
			assert.equal(s.fullReads, 1, host.name);
			assert.deepEqual(ids(kept), refuse ? ["people/c1", "people/c2", "people/c6"] : ["people/c2", "people/c6"]);
		}
	}));
test("without the start date the older contacts arrive, and a deletion made meanwhile too", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, { scope: { since: stamp(2) } });
		change(s, "c5", 20, { deleted: true });
		await sync(host, s, kept, {});
		await sync(host, s, kept, {});
		assert.deepEqual(ids(kept), ["c0", "c1", "c2", "c3", "c4", "c6"].map((id) => `people/${id}`));
		assert.equal(s.fullReads, 2, "one full read for the change of limits");
	}
}));
test("a token from an older version reports its deletions, then one full read brings what it left out", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, { scope: { since: stamp(2) } });
		const { place: _new, ...older } = kept.positions.people as Record<string, unknown>;
		kept.positions.people = older;
		change(s, "c5", 20, { deleted: true });
		await sync(host, s, kept, {});
		assert.deepEqual(ids(kept), ["c0", "c1", "c2", "c3", "c4", "c6"].map((id) => `people/${id}`));
		await sync(host, s, kept, {});
		assert.equal(s.fullReads, 2);
	}
}));
test("the version before this one reads the new place with one full read", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, { scope: { since: stamp(2) } });
		const place = kept.positions.people as Record<string, unknown>;
		// It takes the last three fields as they are and does not look at `account`. Its own note of the limits is
		// `read_under`; without one it asks the token for deletions and then reads
		// every contact again. It does not look at `place`.
		assert.deepEqual(Object.keys(place).sort(), ["account", "fingerprints", "place", "sync_token", "synced_at"]);
		assert.equal(typeof place.sync_token, "string");
		assert.ok(!Number.isNaN(Date.parse(String(place.synced_at))));
		for (const hash of Object.values(place.fingerprints as object)) assert.equal(typeof hash, "string");
	}
}));
test("a contact deleted before the six-day full read goes away", async (t) => withClock(t, async () => {
	for (const host of HOSTS) for (const refused of [false, "expired", "refused"] as const) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, {});
		change(s, "c3", 5, { deleted: true });
		change(s, "c4", 5, { nickname: "new" });
		await sync(host, s, kept, { now: NOW + 6 * DAY, ...(refused ? { fault: refused } : {}) });
		assert.equal(s.fullReads, 2, "the full read still follows");
		assert.equal(kept.stored.get("people")!.get("people/c4")?.nickname, "new");
		// Google names it only to a token that it still accepts. Else the full list says it.
		assert.ok(!ids(kept).includes("people/c3"), `${host.name}: refused token ${refused}`);
		assert.equal(ids(kept).length, 6, "and only this one");
	}
}));
/** A second account, with contacts of its own. */
function otherSource() {
	const other = source("people/second");
	for (const row of other.rows) row.person = { ...row.person, resourceName: `${row.person.resourceName}-second` };
	return other;
}
const place = (kept: ReturnType<typeof keptState>) => kept.positions.people as Record<string, unknown> | undefined;
/** The place in the form of the released version: no mark of the account, no limits. */
function released(kept: ReturnType<typeof keptState>) {
	const { account: _account, place: _place, ...old } = place(kept)!;
	kept.positions.people = old;
}
const LATER = [{ now: NOW + DAY }, { now: NOW + 6 * DAY }, { now: NOW + DAY, fault: "expired" }, { now: NOW + 6 * DAY, fault: "refused" }] as const;

test("a sync of another account deletes nothing of the first one, and the first one again nothing of the other", async (t) => withClock(t, async () => {
	for (const host of HOSTS) for (const isOld of [false, true]) for (const step of LATER) {
		const name = `${host.name}, released place ${isOld}, ${JSON.stringify(step)}`;
		const [a, b] = [source(), otherSource()];
		const kept = keptState();
		await sync(host, a, kept, {});
		if (isOld) released(kept);
		const both = [...a.rows, ...b.rows].map((r) => r.person.resourceName).sort();
		for (const [at, s] of [b, b, a, a].entries()) {
			await sync(host, s, kept, { ...step, now: step.now + at * 6 * DAY });
			assert.deepEqual(ids(kept).sort(), both, `${name}, sync ${at + 2}`);
		}
		assert.doesNotMatch(JSON.stringify(place(kept)?.account), /people/);
		// What this account deletes from now on goes away, and only that.
		change(a, "c3", 5, { deleted: true });
		await sync(host, a, kept, { now: step.now + 31 * DAY, ...("fault" in step ? { fault: step.fault } : {}) });
		assert.deepEqual(ids(kept).sort(), both.filter((id) => id !== "people/c3"), `${name}, deleted`);
	}
}));
test("deletions that wait for other dates stay with their account", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const [a, b] = [source(), otherSource()];
		const kept = keptState();
		await sync(host, a, kept, {});
		const scope = { since: stamp(5) };
		await sync(host, a, kept, { scope });
		change(a, "c1", 1, { deleted: true });
		await sync(host, a, kept, { scope });
		assert.match(JSON.stringify(place(kept)), /"removed"/);
		await sync(host, b, kept, {});
		assert.ok(ids(kept).includes("people/c1"), host.name);
		assert.doesNotMatch(JSON.stringify(place(kept)), /"removed"/);
	}
}));
test("while Google does not name the account nothing is deleted, and the place stays", async (t) => withClock(t, async () => {
	for (const host of HOSTS) for (const fault of [undefined, "refused"] as const) {
		const [a, b] = [source(), otherSource()];
		const kept = keptState();
		await sync(host, a, kept, {});
		change(a, "c3", 5, { deleted: true });
		const before = JSON.stringify(place(kept));
		const late = { now: NOW + DAY, unnamed: true, ...(fault ? { fault } : {}) };
		for (const s of [a, b]) {
			await sync(host, s, kept, late);
			assert.ok(ids(kept).includes("people/c3"), host.name);
			assert.equal(JSON.stringify(place(kept)), before);
		}
		await sync(host, a, kept, { now: NOW + 6 * DAY, ...(fault ? { fault } : {}) });
		assert.ok(!ids(kept).includes("people/c3"), "named again");
		// The contacts still arrive.
		change(a, "c4", 5, { nickname: "new" });
		await sync(host, a, kept, { now: NOW + 7 * DAY, unnamed: true });
		assert.equal(kept.stored.get("people")!.get("people/c4")?.nickname, "new");
	}
	// Never named, from the first sync on: everything arrives, and nothing is deleted.
	for (const host of HOSTS) {
		const a = source();
		const kept = keptState();
		await sync(host, a, kept, { unnamed: true });
		verify(a, kept);
		change(a, "c3", 5, { deleted: true });
		await sync(host, a, kept, { now: NOW + 6 * DAY, unnamed: true });
		assert.equal(ids(kept).length, 7);
	}
}));
test("a refused contact and dates that move do not cost the place", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		change(s, "c4", 4, UNREADABLE);
		const outside = ["people/c0", "people/c4", "people/c6"];
		await assertPlaceMoves({
			host, manifest: MANIFEST, validateRecord,
			stream: { name: "people", time_range: { since: stamp(1), until: stamp(6) } },
			refused: "people/c4", older: "people/c0", newer: "people/c6",
			timeRangeFieldFor: (stream) => stream === "people" ? { field: "updated", format: "date-time" } : null,
			isTombstone: (stream, data) => stream === "people" && data.deleted === true,
			wanted: () => s.rows.map((r) => r.person.resourceName).filter((id) => !outside.includes(id)),
			changes: { 2: () => change(s, "c2", 3, { nickname: "two" }), 3: () => change(s, "c3", 4, { nickname: "three" }) },
			collect: (ctx) => collectGoogleContacts(ctx, {
				clientFactory: () => fakeClient(s, {}),
				getAccessToken: async () => ({ accessToken: "fixture-only", expiresAt: NOW + 3600000 }),
				env: {}, now: () => NOW,
			}),
		});
		assert.equal(s.fullReads, 2, `${host.name}: one full read, and one for the other dates`);
	}
}));
test("a contact deleted while a full read fails is not lost when it comes back unchanged", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, {});
		change(s, "c3", 3, { deleted: true });
		await sync(host, s, kept, { now: NOW + 6 * DAY, fault: "full" });
		change(s, "c3", 3, { deleted: false });
		await sync(host, s, kept, { now: NOW + 6 * DAY });
		assert.ok(ids(kept).includes("people/c3"), host.name);
	}
}));
test("a contact deleted between the two reads of one sync goes away", async (t) => withClock(t, async () => {
	for (const host of HOSTS) {
		const s = source();
		const kept = keptState();
		await sync(host, s, kept, {});
		await sync(host, s, kept, { now: NOW + 6 * DAY, between: () => change(s, "c3", 3, { deleted: true }) });
		await sync(host, s, kept, { now: NOW + 7 * DAY });
		assert.ok(!ids(kept).includes("people/c3"), host.name);
	}
}));
test("a refused contact arrives once it is readable, at the latest with the six-day full read", async (t) => withClock(t, async () => {
	for (const host of HOSTS) for (const changed of [true, false]) {
		const s = source();
		const kept = keptState();
		change(s, "c0", 0, UNREADABLE);
		await sync(host, s, kept, {});
		assert.deepEqual((kept.positions.people as { place: { owed?: string[] } }).place.owed, ["people/c0"]);
		if (changed) change(s, "c0", 20, { biography: null });
		else s.rows[0]!.person = { ...s.rows[0]!.person, biography: null };
		await sync(host, s, kept, { now: NOW + (changed ? 1 : 6) * DAY });
		assert.ok(ids(kept).includes("people/c0"));
		assert.equal((kept.positions.people as { place: { owed?: string[] } }).place.owed, undefined);
	}
}));
test("200 seeded series of deletions, refusals and changing limits end with the right contacts", async (t) => withClock(t, async () => {
	for (let seed = 1; seed <= 200; seed++) for (const host of HOSTS) {
		let x = seed;
		const pick = (bound: number) => {
			x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
			return (x >>> 0) % bound;
		};
		const s = source();
		const kept = keptState();
		const log: unknown[] = [];
		let since: string | undefined;
		// Every full read a changed start date, or the first sync, can ask for.
		let allowed = 1;
		for (let i = 0; i < 6; i++) {
			if (pick(3) === 0) {
				const next = pick(2) ? stamp(1 + pick(5)) : undefined;
				if (next !== since && i > 0) allowed++;
				since = next;
			}
			const live = s.rows.filter((r) => !r.person.deleted);
			const id = live[pick(live.length)]!.person.resourceName.slice(7);
			const kind = pick(4);
			if (kind === 0) change(s, id, 20 + i, { deleted: true });
			if (kind === 1) change(s, id, 20 + i, UNREADABLE);
			if (kind === 2) change(s, id, 20 + i, { biography: null, nickname: `n${i}` });
			log.push({ since, id, kind });
			await sync(host, s, kept, since ? { scope: { since } } : {});
		}
		const where = JSON.stringify({ seed, host: host.name, log });
		const stored = kept.stored.get("people")!;
		for (const { person: p } of s.rows) {
			const row = stored.get(p.resourceName);
			if (p.deleted) assert.ok(!ids(kept).includes(p.resourceName), `${p.resourceName} deleted ${where}`);
			else if (p.biography === null && (!since || p.updated! >= since)) assert.equal(row?.nickname, p.nickname, `${p.resourceName} ${where}`);
		}
		assert.ok(s.fullReads <= allowed, `full reads ${s.fullReads} > ${allowed} ${where}`);
	}
}));
