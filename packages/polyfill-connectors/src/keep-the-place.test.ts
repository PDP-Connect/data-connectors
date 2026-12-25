// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type {
	EmittedMessage,
	RecordData,
	StreamScope,
} from "@pdpp/connector-protocol";
import {
	desktop,
	type Host,
	phone,
	server,
} from "../../../connectors/_conformance/host-model/hosts.ts";
import { runOnce } from "../../../connectors/_conformance/host-model/run-syncs.ts";
import { connectorsDir } from "./connector-paths.ts";
import {
	type Done,
	OWED_MAX,
	openPlace,
	type PlaceContext,
	type PlaceOptions,
	type PlacePart,
	UNREADABLE_MIN,
} from "./keep-the-place.ts";

const NOTES = "notes";
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
const note = (id: string, on = 1): RecordData => ({ id, on: day(on) });
const isReadable = (_stream: string, record: RecordData) =>
	String(record.id).startsWith("bad")
		? { ok: false as const, issues: [{ path: "id", message: "unreadable" }] }
		: { ok: true as const, data: record };

function optionsFor(emit: PlaceContext["emit"]): PlaceOptions {
	return {
		deferredReason: "notes_deferred",
		names: { one: "note", many: "notes" },
		stream: NOTES,
		timeField: { field: "on", format: "date-time" },
		unreadable: (message) =>
			emit({
				type: "SKIP_RESULT",
				stream: NOTES,
				reason: "shape_check_failed",
				message,
			}),
		validate: isReadable,
	};
}

interface SavedNotes {
	readonly a?: { readonly token: number };
	readonly place?: {
		readonly limits: unknown;
		readonly more?: number;
		readonly owed?: readonly string[];
	};
}

/** Several syncs on one host. Between two syncs only what it keeps remains. */
function syncs(host: Host) {
	const kept = { gaps: new Map(), positions: {} as Record<string, unknown> };
	return {
		place: () => kept.positions[NOTES] as SavedNotes | undefined,
		async sync(
			read: (part: PlacePart, id: number) => Promise<Done> | Done,
			{
				limits = {},
				parts = [""],
				refresh = false,
			}: {
				limits?: Omit<StreamScope, "name">;
				parts?: readonly string[];
				refresh?: boolean;
			} = {},
		) {
			const run = await runOnce(
				{
					host,
					manifest: { streams: [{ name: NOTES }] },
					streams: [{ name: NOTES, ...limits }],
					timeRangeFieldFor: () => ({ field: "on", format: "date-time" }),
					validateRecord: isReadable,
					isTombstone: (_stream, record) => record.deleted === true,
					collect: async (ctx) => {
						const place = openPlace(ctx, optionsFor(ctx.emit));
						for (const [at, id] of parts.entries()) {
							const part = place.part(id);
							part.done(await read(part, at));
						}
						await place.close();
					},
				},
				kept,
				refresh,
			);
			const decision = host.decide(run);
			for (const message of run.messages)
				if (
					message.type === "STATE" &&
					decision.positions.includes(message.stream)
				)
					kept.positions[message.stream] = message.cursor;
			const of = <T extends EmittedMessage["type"]>(type: T) =>
				run.messages.filter(
					(message): message is Extract<EmittedMessage, { type: T }> =>
						message.type === type,
				);
			return {
				complete: decision.complete.includes(NOTES),
				counts: of("DETAIL_COVERAGE").map((m) => [m.considered, m.covered]),
				deleted: of("RECORD")
					.filter((m) => m.op === "delete" || m.data.deleted === true)
					.map((m) => String(m.key)),
				error: run.error,
				kept: decision.positions.includes(NOTES),
				said: [
					...of("PROGRESS").map((m) => m.message),
					...of("SKIP_RESULT").map((m) => `${m.reason}: ${m.message}`),
				],
				sent: of("RECORD")
					.filter((m) => m.op !== "delete" && m.data.deleted !== true)
					.map((m) => String(m.key)),
				whole: of("DETAIL_COVERAGE").some((m) => "whole_stream" in m),
			};
		},
	};
}

const whole = (over: Partial<Done> = {}): Done =>
	({
		at: { token: 1 },
		end: "whole",
		fresh: true,
		moved: true,
		...over,
	}) as Done;
const refused = (over: Partial<Done> = {}): Done =>
	({
		at: { token: 1 },
		end: "refused",
		fresh: false,
		moved: false,
		why: {
			message: "The site did not answer.",
			notice: async () => undefined,
		},
		...over,
	}) as Done;

/** One page with these entries. */
async function page(part: PlacePart, records: readonly RecordData[]) {
	const taken: string[] = [];
	for (const record of records) taken.push(await part.take(record));
	part.page(records.length);
	return taken;
}

// The old desktop app drops the place beside any notice; it is tested below.
const HOSTS = [server, phone];

test("an entry that cannot be read is counted and noted, the place moves on, and it is told until it is stored", async () => {
	for (const host of HOSTS) {
		const w = syncs(host);
		const first = await w.sync(async (part) => {
			assert.equal(part.needsFullRead, true);
			assert.deepEqual(await page(part, [note("a"), note("bad1")]), [
				"sent",
				"owed",
			]);
			return whole();
		});
		assert.deepEqual([first.sent, first.complete], [["a"], false]);
		assert.match(first.said.join(), /1 note could not be read/);
		assert.deepEqual(w.place()?.place, {
			limits: { items: null, since: null, until: null },
			owed: ["bad1"],
		});
		const quiet = await w.sync((part) => {
			assert.deepEqual([part.needsFullRead, part.at], [false, { token: 1 }]);
			return whole({ fresh: false, moved: false });
		});
		assert.equal(quiet.complete, false, "still missing, so not complete");
		const stored = await w.sync((part) => {
			part.pass("bad1", "known");
			part.page(1);
			return whole({ fresh: false });
		});
		assert.equal(stored.complete, true);
		assert.equal(w.place()?.place?.owed, undefined);
	}
});

test("a refused entry is not asked about as new, so the connector does not note it as sent", async () => {
	const w = syncs(server);
	const noted = new Set<string>();
	const isNew = (record: RecordData) => {
		const fresh = !noted.has(String(record.id));
		noted.add(String(record.id));
		return fresh;
	};
	for (const expected of [
		["sent", "owed", "left out"],
		["known", "owed", "left out"],
	])
		await w.sync(
			async (part) => {
				const taken = [];
				for (const record of [note("a", 3), note("bad1", 3), note("old", 1)])
					taken.push(await part.take(record, isNew));
				part.page(3);
				assert.deepEqual(taken, expected);
				return whole();
			},
			{ limits: { time_range: { since: day(2) } } },
		);
	assert.deepEqual([...noted], ["a"]);
	// Readable now, and the dates are open: both are new.
	const next = await w.sync(async (part) => {
		assert.equal(part.needsFullRead, true, "older ones were left out");
		await part.take(note("a", 3), isNew);
		await part.take({ ...note("b", 3) }, isNew);
		await part.take(note("old", 1), isNew);
		part.page(3);
		return whole();
	});
	// "a" too: under new limits the note is not proof that the app has it.
	assert.deepEqual(next.sent, ["a", "b", "old"]);
});

test("an entry on or after the end date does not cost the place", async () => {
	for (const host of HOSTS) {
		const w = syncs(host);
		const { kept, sent } = await w.sync(
			async (part) => {
				await page(part, [note("a", 1), note("new", 5)]);
				return whole();
			},
			{ limits: { time_range: { until: day(5) } } },
		);
		assert.deepEqual([kept, sent], [true, ["a"]]);
	}
});

test("deletions go out with the place, and never without it", async () => {
	for (const host of [server, desktop]) {
		const w = syncs(host);
		const gone = { ...note("a"), deleted: true };
		const failed = await w.sync((part) => {
			part.remove(gone);
			part.page(2); // one entry too many: nothing is certain
			return refused();
		});
		assert.deepEqual([failed.deleted, failed.kept], [[], false]);
		const thrown = await w.sync((part) => {
			part.remove(gone);
			throw new Error("the full read failed");
		});
		assert.deepEqual(
			[thrown.deleted, thrown.error],
			[[], "the full read failed"],
		);
		const back = await w.sync(async (part) => {
			part.remove(gone);
			await part.take(note("a"));
			part.page(2);
			return whole();
		});
		assert.deepEqual(
			[back.deleted, back.sent],
			[[], ["a"]],
			"it is there again",
		);
		const done = await w.sync((part) => {
			part.remove(gone);
			part.page(1);
			return whole({ fresh: false });
		});
		assert.deepEqual(done.deleted, ["a"]);
	}
});

test("a deletion outside the dates waits until the dates allow it", async () => {
	const w = syncs(server);
	const first = await w.sync(
		(part) => {
			part.remove({ ...note("old", 1), deleted: true });
			part.page(1);
			return whole();
		},
		{ limits: { time_range: { since: day(2) } } },
	);
	assert.deepEqual(first.deleted, []);
	const { deleted } = await w.sync(() => whole());
	assert.deepEqual(deleted, ["old"]);
	assert.deepEqual((await w.sync(() => whole())).deleted, [], "only once");
});

test("a page where entries are missing, or where none can be read, holds the place", async () => {
	for (const host of HOSTS)
		for (const read of [
			async (part: PlacePart) => {
				await part.take(note("a"));
				part.page(2);
			},
			(part: PlacePart) =>
				page(
					part,
					Array.from({ length: UNREADABLE_MIN }, (_, i) => note(`bad${i}`)),
				),
		]) {
			const w = syncs(host);
			const { complete, kept, said } = await w.sync(async (part) => {
				await read(part);
				return whole();
			});
			assert.deepEqual([complete, kept], [false, false]);
			assert.match(said.join(), /shape_check_failed/);
		}
});

test("more missing entries than can be noted are still counted, and a full read counts anew", async () => {
	const w = syncs(server);
	const many = Array.from({ length: OWED_MAX + 7 }, (_, i) => note(`bad${i}`));
	const first = await w.sync(async (part) => {
		await page(part, [note("a"), ...many]);
		return whole();
	});
	assert.deepEqual(first.counts, [[OWED_MAX + 8, 1]]);
	const place = w.place()?.place;
	assert.deepEqual([place?.owed?.length, place?.more], [OWED_MAX, 7]);
	const { counts } = await w.sync(async (part) => {
		await page(part, [note("a"), note("bad1")]);
		return whole();
	});
	assert.deepEqual(counts, [[2, 1]]);
});

test("a full refresh sends known entries again, once, also in the sync that goes on with it", async () => {
	const w = syncs(server);
	const known = () => false;
	const read = async (part: PlacePart, id: string) => {
		await part.take(note(id), known);
		await part.take(note(id), known);
		part.page(2);
	};
	await w.sync(() => whole());
	const refreshed = await w.sync(
		async (part) => {
			assert.equal(part.needsFullRead, true);
			assert.deepEqual(part.at, { token: 1 }, "the changes are still found");
			await read(part, "a");
			return refused({ at: { token: 2 }, fresh: true, moved: true });
		},
		{ refresh: true },
	);
	assert.deepEqual(refreshed.sent, ["a"]);
	for (const refresh of [true, false]) {
		const next = await w.sync(
			async (part) => {
				assert.equal(part.needsFullRead, false, "it goes on, not over");
				await read(part, "b");
				return refresh
					? refused({ at: { token: 3 }, moved: true })
					: whole({ fresh: false });
			},
			{ refresh },
		);
		assert.deepEqual(next.sent, ["b"]);
	}
	const after = await w.sync(async (part) => {
		await read(part, "a");
		return whole({ fresh: false });
	});
	assert.deepEqual(after.sent, []);
});

// The server calls its first sync a full refresh, and has to: without the mark a
// person who always refreshes would never see the end of a long first read.
test("a first read that takes several syncs sends known entries again only if it is a full refresh", async () => {
	for (const host of HOSTS) {
		const w = syncs(host);
		const known = () => false;
		await w.sync(async (part) => {
			assert.equal(part.needsFullRead, true);
			await part.take(note("a"));
			part.page(1);
			return refused({ fresh: true, moved: true });
		});
		assert.equal(
			JSON.stringify(w.place()).includes('"refresh"'),
			host.firstSyncIsFullRefresh,
		);
		const next = await w.sync(async (part) => {
			await part.take(note("a"), known);
			await part.take(note("b"));
			part.page(2);
			return whole({ at: { token: 2 } });
		});
		assert.deepEqual(
			next.sent,
			host.firstSyncIsFullRefresh ? ["a", "b"] : ["b"],
			host.name,
		);
	}
});

test("an entry that an earlier version only noted as sent comes with an earlier start date", async () => {
	const w = syncs(server);
	const since = (n: number) => ({ limits: { time_range: { since: day(n) } } });
	const known = () => false;
	const all = [note("old", 1), note("mid", 3), note("new", 5)];
	const read =
		(end: () => Done, entries = all) =>
		async (part: PlacePart) => {
			for (const entry of entries) await part.take(entry, known);
			part.page(entries.length);
			return part.needsFullRead || !part.at ? end() : whole({ fresh: false });
		};
	// The connector knows all three. The app has only what each choice let in.
	const first = await w.sync(read(whole), since(4));
	assert.deepEqual(first.sent, ["new"]);
	assert.deepEqual((await w.sync(read(whole), since(4))).sent, []);
	const wider = await w.sync(
		read(
			() => refused({ at: { token: 2 }, fresh: true, moved: true }),
			[note("mid", 3)],
		),
		since(2),
	);
	assert.deepEqual(wider.sent, ["mid"]);
	const goesOn = await w.sync(read(whole), since(2));
	assert.deepEqual(goesOn.sent, ["mid", "new"]);
	assert.deepEqual((await w.sync(read(whole), since(2))).sent, []);
	assert.deepEqual((await w.sync(read(whole))).sent, ["old", "mid", "new"]);
});

test("one part that is refused for ever: the others keep theirs, a quiet sync gives the notice", async () => {
	for (const host of HOSTS) {
		const w = syncs(host);
		const parts = ["a", "b"];
		let notices = 0;
		const why = {
			message: "Calendar b did not open.",
			notice: async () => {
				notices++;
			},
		};
		const { kept, said } = await w.sync(
			(_part, at) => (at === 0 ? whole() : refused({ at: {}, why })),
			{ parts },
		);
		assert.equal(kept, true);
		assert.match(said.join(), /Calendar b did not open/);
		assert.deepEqual(Object.keys(w.place() ?? {}), ["a"]);
		await w.sync(
			(_part, at) =>
				at === 0
					? whole({ at: { token: 2 }, fresh: false, moved: false })
					: refused({ at: {}, why }),
			{ parts },
		);
		assert.equal(notices, 1);
		assert.deepEqual(w.place()?.a?.token, 1);
		// Not opened at all: its place stays.
		await w.sync(() => whole(), { parts: ["c"] });
		assert.deepEqual(Object.keys(w.place() ?? {}), ["a", "c"]);
	}
});

test("an entry without an id is missing, once, and not left out", async () => {
	const w = syncs(server);
	const limits = { resources: ["a"], time_range: { since: day(2) } };
	const nameless = [undefined, null, ""].map((id, at) => ({
		id,
		on: day(3),
		text: `${at}`,
	}));
	const read = async (part: PlacePart) => {
		const taken = [];
		for (const entry of [note("a", 3), ...nameless, { on: day(1) }])
			taken.push(await part.take(entry as RecordData));
		part.page(5);
		assert.deepEqual(taken.slice(1), ["owed", "owed", "owed", "left out"]);
		return whole({ fresh: part.needsFullRead });
	};
	const first = await w.sync(read, { limits });
	assert.deepEqual([first.sent, first.counts], [["a"], [[4, 1]]]);
	assert.equal(first.kept, true);
	const again = await w.sync(read, { limits });
	assert.deepEqual(again.counts, [[4, 1]], "the same three, not six");
	const deleted = syncs(server);
	const { sent, counts } = await deleted.sync(async (part) => {
		part.remove({ deleted: true });
		part.page(1);
		return whole();
	});
	assert.deepEqual([sent, counts], [[], [[1, 0]]]);
});

test("a part that was not opened: its missing entries are not counted, and no whole list is claimed", async () => {
	const w = syncs(server);
	const read = async (part: PlacePart) => {
		await page(part, part.needsFullRead ? [note("ok"), note("bad1")] : []);
		return whole({ fresh: part.needsFullRead });
	};
	const both = await w.sync(read, { parts: ["a", "b"] });
	assert.deepEqual(both.counts, [[4, 2]]);
	const all = async (part: PlacePart) => {
		await page(part, [note("ok")]);
		return whole({ fresh: true, wholeList: true });
	};
	const one = await w.sync(all, { parts: ["c"] });
	assert.deepEqual([one.counts, one.whole], [[[1, 1]], false]);
	const again = await w.sync(read, { parts: ["a", "c"] });
	assert.deepEqual(again.counts, [[1, 0]], "a still misses one");
	const every = await w.sync(all, { parts: ["a", "b", "c"] });
	assert.equal(every.whole, true);
});

test("the whole list is claimed only when one sync read all of it", async () => {
	const run = async (done: Partial<Done>, limits = {}) =>
		(
			await syncs(server).sync(
				async (part) => {
					await page(part, [note("a", 1), note("b", 3)]);
					return whole(done);
				},
				{ limits },
			)
		).whole;
	assert.equal(await run({ wholeList: true }), true);
	assert.equal(await run({}), false);
	assert.equal(
		await run({ wholeList: true }, { time_range: { since: day(2) } }),
		false,
	);
	assert.equal(await run({ wholeList: true, leftOut: true }), false);
	const w = syncs(server);
	const { whole: claimed } = await w.sync(async (part) => {
		await page(part, [note("a"), note("bad1")]);
		return whole({ wholeList: true });
	});
	assert.equal(claimed, false, "one is missing");
});

test("calls in a wrong order are refused, and a forgotten close fails the shared test", async () => {
	const ctx: PlaceContext = {
		collectionMode: "incremental",
		emit: async () => undefined,
		emitRecord: async () => undefined,
		requested: new Map([[NOTES, { name: NOTES }]]),
	};
	const open = () => openPlace(ctx, optionsFor(ctx.emit));
	await assert.rejects(open().close(), /without a part/);
	const early = open();
	early.part();
	await assert.rejects(early.close(), /before done/);
	const twice = open();
	const part = twice.part();
	assert.throws(() => twice.part(), /opened twice/);
	assert.throws(() => twice.part("a"), /with and without parts/);
	part.pass("a", "known");
	assert.throws(() => part.done(whole()), /after the last page/);
	part.page(1);
	assert.throws(() => part.done(whole({ fresh: false })), /full read was due/);
	part.done(whole());
	assert.throws(() => part.pass("b", "known"), /after done/);
	await twice.close();
	await assert.rejects(twice.close(), /close\(\) twice/);
	await assert.rejects(
		runOnce(
			{
				host: server,
				manifest: { streams: [{ name: NOTES }] },
				streams: [NOTES],
				collect: async (context) => {
					openPlace(context, optionsFor(context.emit)).part();
				},
			},
			{ gaps: new Map(), positions: {} },
		),
		/close\(\) was not called/,
	);
});

test("every connector that keeps its place this way runs the shared test", () => {
	const root = connectorsDir;
	const using: string[] = [];
	for (const name of readdirSync(root)) {
		if (name.startsWith("_")) continue;
		let files: string[];
		try {
			files = readdirSync(join(root, name), { recursive: true }).map(String);
		} catch {
			continue; // a file, not a connector
		}
		const text = (isTest: boolean) =>
			files
				.filter(
					(file) =>
						file.endsWith(".ts") && file.endsWith(".test.ts") === isTest,
				)
				.map((file) => readFileSync(join(root, name, file), "utf8"))
				.join("\n");
		if (!text(false).includes("openPlace(")) continue;
		using.push(name);
		assert.match(text(true), /await assertPlaceMoves\(/, name);
	}
	assert.ok(using.length >= 3, using.join());
});
