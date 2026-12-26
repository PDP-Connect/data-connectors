// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { makeEmitRecord } from "./connector-runtime.ts";
import { MAX_REPLACEMENT_BYTES, trackReplacements } from "./replace-records.ts";
import { hostStore, storesAtEachStop } from "./replace-records-test-helper.ts";

// One case has an id that is not text, as a careless connector could send it.
type Row = Record<string, unknown> & { id: string };

interface Case {
	/** Ids of the new records that this run is given. Default: all. */
	by?: readonly string[];
	/** Ids that this run could read only in part. */
	incomplete?: readonly string[];
	/** The host applies `only_if_absent` and `replaced_by`. Default: yes. */
	conditionalRecords?: boolean;
	next: readonly Row[];
	old: readonly Row[];
	resources?: string[];
	/** What the host refuses for good. */
	refuses?: (data: Record<string, unknown>) => boolean;
	since?: string;
}

const row = (id: string, more: Record<string, unknown> = {}): Row => ({
	id,
	at: "2026-06-01T00:00:00Z",
	...more,
});

/** One run with the real runtime: the new records, then the replacement. */
async function run({
	by,
	conditionalRecords = true,
	incomplete = [],
	next,
	old,
	resources,
	since,
}: Case) {
	const messages: EmittedMessage[] = [];
	const scope = {
		name: "things",
		...(resources && { resources }),
		...(since && { time_range: { since } }),
	};
	const validateRecord = (_stream: string, data: Record<string, unknown>) =>
		data.broken
			? {
					ok: false as const,
					issues: [{ path: "broken", message: "not allowed" }],
				}
			: { ok: true as const, data };
	const runtime = makeEmitRecord({
		requested: new Map([["things", scope]]),
		emit: (message) => {
			messages.push(message);
			return Promise.resolve();
		},
		emittedAt: "2026-12-25T00:00:00Z",
		validateRecord,
		conditionalRecords,
		isTombstone: (_stream, data) => data.replaced === true,
		timeRangeFieldFor: () => ({ field: "at", format: "date-time" }),
	});
	const things = trackReplacements(
		{
			emitRecord: runtime.emit,
			isRecordSelected: runtime.isSelected,
			conditionalRecords,
		},
		validateRecord,
		"things",
	);
	for (const record of next)
		await things.emitRecord(record, {
			incomplete: incomplete.includes(record.id),
		});
	const ids = by ?? next.map(({ id }) => String(id));
	const replaced: boolean[] = [];
	for (const { id, at } of old)
		replaced.push(await things.replace({ id, at, replaced: true }, ids));
	return { messages, replaced: replaced.every(Boolean) };
}

const tooLong = "x".repeat(MAX_REPLACEMENT_BYTES);

for (const [what, given, expected] of [
	["all is fine", { old: [row("old")], next: [row("new")] }, true],
	[
		"two new for one old",
		{ old: [row("old")], next: [row("new"), row("new2")] },
		true,
	],
	[
		"two old for one new",
		{ old: [row("old"), row("old2")], next: [row("new")] },
		true,
	],
	[
		"the new one fails the check",
		{ old: [row("old")], next: [row("new", { broken: true })] },
		false,
	],
	[
		"one of two new ones fails the check",
		{ old: [row("old")], next: [row("new"), row("new2", { broken: true })] },
		false,
	],
	[
		"the new one was not chosen",
		{ old: [row("old")], next: [row("new")], resources: ["old"] },
		false,
	],
	[
		"the old one was not chosen",
		{ old: [row("old")], next: [row("new")], resources: ["new"] },
		false,
	],
	[
		"the new one is from before the start date",
		{
			old: [row("old")],
			next: [row("new", { at: "2024-06-01T00:00:00Z" })],
			since: "2025-01-01T00:00:00Z",
		},
		false,
	],
	[
		"the old one is from before the start date",
		{
			old: [row("old", { at: "2024-06-01T00:00:00Z" })],
			next: [row("new")],
			since: "2025-01-01T00:00:00Z",
		},
		false,
	],
	[
		"the new one is too long for the host",
		{
			old: [row("old")],
			next: [row("new", { text: tooLong })],
			refuses: (data) => String(data.text).length > 100,
		},
		false,
	],
	[
		"the key would differ from the id",
		{
			old: [row("old")],
			next: [row(7 as unknown as string)],
			refuses: (data) => typeof data.id !== "string",
		},
		false,
	],
	[
		"the new one is only a part",
		{ old: [row("old")], next: [row("new")], incomplete: ["new"] },
		false,
	],
	[
		"the new one was never sent",
		{ old: [row("old")], next: [], by: ["new"] },
		false,
	],
	[
		"nothing takes its place",
		{ old: [row("old")], next: [row("new")], by: [] },
		false,
	],
] as [string, Case, boolean][]) {
	test(`a replacement keeps old or new at every stop: ${what}`, async () => {
		const { messages, replaced } = await run(given);
		assert.equal(replaced, expected);
		const before = new Map(given.old.map((data) => [String(data.id), data]));
		const oldIds = [...before.keys()];
		const newIds = given.next.map(({ id }) => String(id));
		const all = (ids: string[], stored: ReadonlyMap<string, unknown>) =>
			ids.length > 0 && ids.every((id) => stored.has(id));
		for (const stored of storesAtEachStop(messages, before, given.refuses))
			assert.ok(
				oldIds.every((id) => stored.has(id)) || all(newIds, stored),
				`stored: ${[...stored.keys()].join(", ")}`,
			);
		const end = hostStore(messages, before, given.refuses);
		assert.deepEqual(
			oldIds.filter((id) => end.has(id)),
			expected ? [] : oldIds,
		);
		// The next sync has no limit and good records: only the new ones are left.
		const later = await run({
			old: given.old,
			next: newIds.map((id) => row(id)),
			...(newIds.length === 0 && { next: [row("new")] }),
		});
		assert.equal(later.replaced, true);
		assert.deepEqual(
			oldIds.filter((id) => hostStore(later.messages, end).has(id)),
			[],
		);
	});
}

for (const conditionalRecords of [true, false]) {
	test(`the old record stays when the host refuses the new one, and goes after the host stores it: the host ${conditionalRecords ? "checks" : "does not check"} what it stored`, async () => {
		const before = new Map([["old", row("old")]]);
		const given = { old: [row("old")], next: [row("new")] };
		const refused = await run({ ...given, conditionalRecords });
		// Without the check the pair stays saved, because nobody can tell.
		assert.equal(refused.replaced, conditionalRecords);
		const kept = hostStore(refused.messages, before, () => true);
		assert.deepEqual([...kept.keys()], ["old"]);
		const stored = hostStore(refused.messages, before);
		assert.deepEqual(
			[...stored.keys()],
			conditionalRecords ? ["new"] : ["old", "new"],
		);
		const updated = await run(given);
		assert.deepEqual([...hostStore(updated.messages, stored).keys()], ["new"]);
	});
}

test("an id that this run stores again is never deleted", async () => {
	const { messages, replaced } = await run({
		old: [row("same")],
		next: [row("same"), row("new")],
	});
	assert.equal(replaced, true);
	assert.deepEqual([...hostStore(messages).keys()], ["same", "new"]);
});

test("an id that this run stores again in part is never deleted", async () => {
	const { messages } = await run({
		old: [row("same")],
		next: [row("same"), row("new")],
		incomplete: ["same"],
	});
	assert.deepEqual([...hostStore(messages).keys()], ["same", "new"]);
});

for (const conditionalRecords of [true, false]) {
	test(`the host is ${conditionalRecords ? "" : "not "}told which copy is a part and what replaces a record`, async () => {
		const { messages } = await run({
			conditionalRecords,
			old: [row("old")],
			next: [row("new"), row("part")],
			by: ["new"],
			incomplete: ["part"],
		});
		const told = messages.map((message) => {
			const { key, only_if_absent, replaced_by } = message as unknown as Record<
				string,
				unknown
			>;
			return [key, only_if_absent, replaced_by];
		});
		assert.deepEqual(told, [
			["new", undefined, undefined],
			["part", conditionalRecords ? true : undefined, undefined],
			...(conditionalRecords ? [["old", undefined, ["new"]]] : []),
		]);
		const whole = new Map([["part", row("part", { text: "whole" })]]);
		assert.equal(
			hostStore(messages, whole).get("part")?.text,
			conditionalRecords ? "whole" : undefined,
		);
	});
}

/** The things "a" and, for a replacement, the old "b", on the real runtime. */
function sender(conditionalRecords = true) {
	const messages: EmittedMessage[] = [];
	const validateRecord = (_stream: string, data: Record<string, unknown>) => ({
		ok: true as const,
		data,
	});
	const runtime = makeEmitRecord({
		requested: new Map([["things", { name: "things" }]]),
		emit: (message) => {
			messages.push(message);
			return Promise.resolve();
		},
		emittedAt: "2026-06-02T00:00:00Z",
		validateRecord,
		conditionalRecords,
		isTombstone: (_stream, data) => data.replaced === true,
		timeRangeFieldFor: () => null,
	});
	const things = trackReplacements(
		{
			emitRecord: runtime.emit,
			isRecordSelected: runtime.isSelected,
			conditionalRecords,
		},
		validateRecord,
		"things",
	);
	return { messages, things };
}

for (const [what, missingFields, more, expected] of [
	["absent and null", ["text", "file"], { text: null }, ["text", "file"]],
	["a field that it has", ["text", "file"], { text: "t" }, undefined],
	["empty text, which is a value", ["text"], { text: "" }, undefined],
	["0, which is a value", ["count"], { count: 0 }, undefined],
] as const) {
	test(`a copy that names as missing: ${what}`, async () => {
		const { messages, things } = sender();
		await things.emitRecord(row("a", more), { missingFields });
		const [sent] = messages as unknown as Record<string, unknown>[];
		assert.equal(sent?.only_if_absent, true);
		assert.deepEqual(sent?.missing_fields, expected);
	});
}

test("a copy that lacks nothing, or a host without the capability, gets no extra field", async () => {
	const able = sender();
	await able.things.emitRecord(row("a"), { missingFields: [] });
	const older = sender(false);
	await older.things.emitRecord(row("a"), { missingFields: ["text"] });
	for (const message of [...able.messages, ...older.messages]) {
		assert.equal("only_if_absent" in message, false);
		assert.equal("missing_fields" in message, false);
	}
});

test("a copy with missing fields replaces only an old record that lacks them too", async () => {
	const old = { ...row("b"), replaced: true };
	const { messages, things } = sender();
	await things.emitRecord(row("a"), { missingFields: ["text"] });
	assert.equal(await things.replace(old, ["a"]), false);
	assert.equal(messages.length, 1);
	assert.equal(await things.replace(old, ["a"], true), true);
	assert.equal(messages.length, 2);

	const failed = sender();
	await failed.things.emitRecord(row("a"), {
		incomplete: true,
		missingFields: ["text"],
	});
	assert.equal(await failed.things.replace(old, ["a"], true), false);
});
