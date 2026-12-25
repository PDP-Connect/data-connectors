// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import {
	desktop,
	HOSTS,
	type Host,
	type Kept,
	phone,
	server,
} from "../../../connectors/_conformance/host-model/hosts.ts";
import {
	contains,
	decidePlace,
	type Limits,
	type ListCount,
	NO_LIMITS,
	needsFullRead,
	type PartEnd,
	type PartResult,
	type PlaceDecision,
	placeMessages,
	type SavedPart,
} from "./place-table.ts";

const ENDS: readonly PartEnd[] = ["whole", "limit", "refused", "stopped"];
const BOTH = [false, true] as const;
const OLD: SavedPart = { at: "old", limits: NO_LIMITS, reading: false };

const part = (id: string, over: Partial<PartResult> = {}): PartResult => ({
	addsUp: true,
	asked: NO_LIMITS,
	before: OLD,
	end: "whole",
	fresh: false,
	heldDeletions: 0,
	id,
	leftOut: false,
	moved: true,
	reached: "new",
	...over,
});
const count = (stream: string, owed = 0): ListCount => ({
	owed,
	read: 3,
	stream,
});
const words = {
	message: "Some notes are still missing.",
	reason: "notes_deferred",
} as const;

/** What the host keeps when the sync ends with this decision. */
function keptBy(
	host: Host,
	decision: PlaceDecision,
	lists: readonly ListCount[],
	failed = false,
): Kept {
	const messages: EmittedMessage[] =
		decision.say === "notice"
			? lists.map(({ stream }) => ({
					type: "SKIP_RESULT",
					stream,
					reason: failed ? "stream_collection_failed" : "source_unavailable",
					message: words.message,
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				}))
			: placeMessages(decision, lists, { parts: decision.place }, words);
	const owner = lists[0]?.stream ?? "";
	return host.decide({
		messages,
		done: failed
			? { status: "failed", code: "stream_collection_failed", threw: false }
			: { status: "succeeded", threw: false },
		fullRefresh: false,
		knownGaps: [],
		manifest: lists.map(({ stream }) => ({
			name: stream,
			...(stream === owner ? {} : { state_stream: owner }),
		})),
		requested: new Map(lists.map(({ stream }) => [stream, { name: stream }])),
		withheldAtOrAfterUntil: new Set(),
	});
}

const decide = (
	host: Host,
	parts: readonly PartResult[],
	lists: readonly ListCount[],
) => decidePlace(parts, lists, { phone: host === phone });

test("every pair of endings: the place is kept when something moved, and nothing false is called complete", () => {
	let cases = 0;
	for (const host of HOSTS)
		for (const a of ENDS)
			for (const b of ENDS)
				for (const aMoved of BOTH)
					for (const bMoved of BOTH)
						for (const aAdds of BOTH)
							for (const owed of [0, 2])
								for (const heldDeletions of [0, 1])
									for (const two of BOTH) {
										cases++;
										const parts = [
											part("a", {
												end: a,
												moved: aMoved,
												addsUp: aAdds,
												heldDeletions,
											}),
											part("b", { end: b, moved: bMoved }),
										];
										const lists = [
											count("notes", owed),
											...(two ? [count("files")] : []),
										];
										const decision = decide(host, parts, lists);
										const kept = keptBy(host, decision, lists);
										const name = `${host.name} ${JSON.stringify({ a, b, aMoved, bMoved, aAdds, owed, heldDeletions, two })}`;
										const aWent = aAdds && (aMoved || heldDeletions > 0);
										const unfinished = a !== "whole" || b !== "whole" || !aAdds;
										const place = aWent || bMoved || !unfinished;

										assert.equal(decision.place !== null, place, name);
										// The old desktop app loses the place beside any notice.
										if (host !== desktop)
											assert.equal(
												kept.positions.includes("notes"),
												place,
												name,
											);
										if (host !== desktop && (unfinished || owed > 0))
											assert.equal(
												kept.complete.includes("notes"),
												false,
												name,
											);
										if (!unfinished && owed === 0)
											assert.equal(kept.complete.includes("notes"), true, name);
										if (host === server && two && unfinished)
											assert.equal(
												kept.complete.includes("files"),
												false,
												name,
											);
										if (host === phone && two && unfinished)
											assert.equal(
												kept.complete.includes("files"),
												false,
												name,
											);

										if (!place) {
											assert.deepEqual(decision.releaseDeletionsOf, [], name);
											continue;
										}
										const at = (id: string) => decision.place?.[id]?.at;
										assert.equal(
											at("a"),
											aWent || (a === "whole" && aAdds) ? "new" : "old",
											name,
										);
										assert.equal(
											at("b"),
											bMoved || b === "whole" ? "new" : "old",
											name,
										);
										assert.deepEqual(
											decision.releaseDeletionsOf,
											heldDeletions > 0 && aAdds ? ["a"] : [],
											name,
										);
										// Never "the next sync goes on by itself" beside a slow-down.
										if (a === "stopped" || b === "stopped")
											assert.notEqual(decision.say, "more", name);
									}
	assert.equal(cases, 3 * 4 * 4 * 2 ** 6);
});

test("one refused calendar at every sync: the others keep theirs, and no key is required that was not read", () => {
	for (const host of [server, phone]) {
		const parts = [
			part("a"),
			part("b", { end: "refused", moved: false }),
			part("c"),
		];
		const decision = decide(host, parts, [count("events")]);
		assert.deepEqual(decision.requiredKeys, ["a", "c"]);
		assert.equal(decision.because, "b");
		assert.deepEqual(keptBy(host, decision, [count("events")]).positions, [
			"events",
		]);
	}
});

test("a sync that got nowhere says so, as a notice or a failed list, and another list keeps its place", () => {
	for (const host of HOSTS)
		for (const failed of BOTH) {
			const decision = decide(
				host,
				[part("", { end: "stopped", moved: false })],
				[count("notes")],
			);
			assert.equal(decision.say, "notice");
			assert.deepEqual(
				keptBy(host, decision, [count("notes")], failed).positions,
				[],
			);
		}
});

test("a part without a place gets none from a stop, and an old place is never dropped", () => {
	const parts = [
		part("new", { before: undefined, end: "refused", moved: false }),
		part("known", { end: "stopped", moved: false }),
		part("c"),
	];
	const { place } = decide(server, parts, [count("notes")]);
	assert.deepEqual(Object.keys(place ?? {}), ["known", "c"]);
	assert.deepEqual(place?.known, OLD);
});

// ─── Limits ────────────────────────────────────────────────────────────────

const from = (
	since: number | null,
	until: number | null = null,
	items: readonly string[] | null = null,
): Limits => ({ items, since, until });

test("limits contain narrower ones only", () => {
	assert.ok(contains(NO_LIMITS, from(3, 5, ["a"])));
	assert.ok(contains(from(3), from(3)));
	assert.ok(contains(from(3), from(4)));
	assert.ok(!contains(from(3), from(2)));
	assert.ok(!contains(from(3), NO_LIMITS));
	assert.ok(contains(from(null, 5), from(null, 4)));
	assert.ok(!contains(from(null, 5), from(null, 6)));
	assert.ok(contains(from(null, null, ["a", "b"]), from(null, null, ["a"])));
	assert.ok(!contains(from(null, null, ["a"]), from(null, null, ["a", "b"])));
	assert.ok(!contains(from(null, null, ["a"]), NO_LIMITS));
});

/**
 * A source that lists its entries in no order of date, two on a page, and hands
 * on later changes behind a token. The reader is the smallest one that uses the
 * table. It sees no more of the host than the place it kept.
 */
interface Entry {
	readonly bad?: boolean;
	day: number;
	id: string;
	version: number;
}
interface At {
	readonly depth: number | null;
	readonly token: number;
}
interface Sync {
	readonly asked: Limits;
	/** Changes made at the source before this sync. */
	readonly change?: readonly Partial<Entry>[] | undefined;
	/** Pages until our own limit. */
	readonly pages?: number;
	/** The source stops the sync after this many pages. */
	readonly stopAfter?: number;
}

const PAGE = 2;

function world(size: number) {
	const entries: Entry[] = Array.from({ length: size }, (_, i) => ({
		// Dates go up and down along the list.
		day: (i * 7) % size,
		id: `e${i}`,
		version: 1,
		bad: i === 3,
	}));
	const log: string[] = [];
	const stored = new Map<string, number>();
	let saved: SavedPart | undefined;
	let fullReads = 0;

	function sync(
		host: Host,
		{ asked, change = [], pages = 100, stopAfter = 100 }: Sync,
	): PlaceDecision {
		for (const next of change) {
			const found = entries.find((entry) => entry.id === next.id);
			if (found) {
				Object.assign(found, next);
				found.version++;
			} else entries.push({ day: 0, id: "", version: 1, ...next });
			log.push(String(next.id));
		}
		const wanted = (entry: Entry) =>
			(asked.since === null || entry.day >= asked.since) &&
			(asked.until === null || entry.day < asked.until);
		let leftOut = false;
		let moved = false;
		let read = 0;
		let owed = 0;
		const take = (entry: Entry) => {
			if (!wanted(entry)) leftOut = true;
			else if (entry.bad) owed++;
			else {
				read++;
				stored.set(entry.id, entry.version);
			}
		};
		const before = saved;
		const fresh = needsFullRead(before, asked);
		if (fresh) fullReads++;
		const old = before?.at as At | undefined;
		// A full read notes the token first, so that later changes come behind it.
		const start = fresh ? { depth: 0, token: log.length } : (old as At);
		let depth = start.depth;
		let token = start.token;
		let used = 0;
		let end: PartEnd = "whole";
		while (depth !== null) {
			if (used >= stopAfter) {
				end = "stopped";
				break;
			}
			if (used >= pages) {
				end = "limit";
				break;
			}
			const page = entries.slice(depth, depth + PAGE);
			page.forEach(take);
			used++;
			depth += PAGE;
			moved = true;
			if (depth >= entries.length) depth = null;
		}
		// The changes come once the full read is over.
		if (end === "whole" && !fresh) {
			for (const id of log.slice(token)) {
				const entry = entries.find((e) => e.id === id);
				if (entry) take(entry);
				moved = true;
			}
			token = log.length;
		}
		const result = part("", {
			asked,
			before,
			end,
			fresh,
			leftOut,
			moved,
			reached: { depth, token } satisfies At,
		});
		const lists = [{ owed, read, stream: "notes" }];
		const decision = decide(host, [result], lists);
		if (keptBy(host, decision, lists).positions.includes("notes"))
			saved = decision.place?.[""];
		return decision;
	}
	const missing = (asked: Limits) =>
		entries
			.filter(
				(e) =>
					!e.bad &&
					stored.get(e.id) !== e.version &&
					(asked.since === null || e.day >= asked.since) &&
					(asked.until === null || e.day < asked.until),
			)
			.map((e) => e.id);
	return { fullReads: () => fullReads, missing, saved: () => saved, sync };
}

test("wide, narrow, wide again gives one full read, and nothing is missed", () => {
	for (const host of [server, phone]) {
		const w = world(12);
		w.sync(host, { asked: NO_LIMITS });
		w.sync(host, { asked: from(8), change: [{ id: "e1" }, { id: "e2" }] });
		assert.equal(w.fullReads(), 1);
		w.sync(host, { asked: NO_LIMITS });
		assert.equal(w.fullReads(), 2);
		assert.deepEqual(w.missing(NO_LIMITS), []);
		w.sync(host, { asked: NO_LIMITS });
		assert.equal(w.fullReads(), 2);
	}
});

test("limits that narrow and widen inside one long read do not lose what the narrow sync passed", () => {
	const w = world(12);
	w.sync(server, { asked: NO_LIMITS, pages: 2 });
	w.sync(server, { asked: from(9), pages: 2 });
	assert.deepEqual(w.saved()?.limits, from(9));
	w.sync(server, { asked: NO_LIMITS });
	assert.equal(w.fullReads(), 1, "the read under way ends first");
	assert.notDeepEqual(w.missing(NO_LIMITS), []);
	w.sync(server, { asked: NO_LIMITS });
	assert.equal(w.fullReads(), 2);
	assert.deepEqual(w.missing(NO_LIMITS), []);
});

test("an end date that moves at every sync of a long read lets it reach its end", () => {
	const w = world(12);
	for (let day = 5; day < 11; day++)
		w.sync(server, { asked: from(null, day), pages: 1 });
	assert.equal(w.fullReads(), 1);
	assert.equal(w.saved()?.reading, false);
	assert.deepEqual(w.missing(from(null, 5)), []);
});

test("a start date that moves forward at every sync costs no full read", () => {
	const w = world(12);
	for (let day = 0; day < 6; day++)
		w.sync(server, { asked: from(day), change: [{ id: `e${day}` }] });
	assert.equal(w.fullReads(), 1);
	assert.deepEqual(w.missing(from(5)), []);
});

test("a source that stops after two pages of every sync is read to its end", () => {
	for (const host of [server, phone]) {
		const w = world(12);
		for (let i = 0; i < 4; i++)
			w.sync(host, { asked: NO_LIMITS, stopAfter: 2 });
		assert.deepEqual(w.missing(NO_LIMITS), []);
		assert.equal(w.fullReads(), 1);
	}
});

test("every series of three syncs under changing limits and stops loses nothing, whatever is asked next", () => {
	const limits = [NO_LIMITS, from(6), from(null, 6), from(3, 9)];
	const cuts: readonly Partial<Sync>[] = [
		{},
		{ pages: 2 },
		{ stopAfter: 1 },
		{ stopAfter: 0 },
	];
	const steps = limits.flatMap((asked) =>
		cuts.map((cut) => ({ asked, ...cut })),
	);
	let series = 0;
	for (const host of [server, phone])
		for (const a of steps)
			for (const b of steps)
				for (const c of steps)
					for (const last of limits) {
						series++;
						const w = world(8);
						const name = `${host.name} ${JSON.stringify([a, b, c, last])}`;
						w.sync(host, a);
						w.sync(host, {
							...b,
							change: [
								{ id: "e1", day: 7 },
								{ id: "n1", day: 2 },
							],
						});
						w.sync(host, { ...c, change: [{ id: "e6", day: 0 }] });
						// Once nothing is in the way: end the read under way, begin a full one if
						// the limits ask for it, and take the changes behind it.
						for (let i = 0; i < 3; i++) w.sync(host, { asked: last });
						assert.deepEqual(w.missing(last), [], name);
						assert.equal(needsFullRead(w.saved(), last), false, name);
					}
	assert.equal(series, 2 * 16 ** 3 * limits.length);
});
