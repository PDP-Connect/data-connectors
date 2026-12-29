// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { corosApi, fixtureData } from "./fake-coros.ts";
import { collectCorosBrowser, type CorosCollectContext, type DayCursor } from "./index.ts";

function journey() {
	const data = fixtureData();
	const template = data.days[0] as Record<string, unknown>;
	const set = (day: number, load: number) => {
		data.days = data.days.filter(row => (row as Record<string, unknown>).happenDay !== day);
		data.days.push({ ...template, happenDay: day, trainingLoad: load });
	};
	data.days = [];
	const stored = new Map<string, unknown>();
	let state: Record<string, unknown> = {};
	let failHistory = false;
	const sync = async (day: string, maxRequestsPerRun = 200) => {
		const requests: string[] = [];
		const messages: Array<Parameters<CorosCollectContext["emit"]>[0]> = [];
		const api = corosApi(data, (_data, path) =>
			failHistory && path.includes("startDay=202609")
				? { status: 503, contentType: "text/html", body: "" }
				: undefined);
		const page = {
			goto: async () => null,
			evaluate: async (_fn: unknown, arg: { path: string }) => {
				requests.push(arg.path);
				return { kind: "response", retryAfter: null, region: 1, ...api(arg.path) };
			},
		} as unknown as CorosCollectContext["page"];
		const ctx: CorosCollectContext = {
			page, state, collectionMode: "incremental",
			requested: new Map([["daily_metrics", { name: "daily_metrics" }]]),
			emit: async message => { messages.push(message); },
			emitRecord: async (_stream, record) => { stored.set(String(record.id), record.training_load); },
		};
		await collectCorosBrowser(ctx, { maxRequestsPerRun, requestDelayMs: 0, sleep: async () => {} }, new Date(day + "T12:00:00Z"));
		const cursor = savedPosition(messages, "daily_metrics") as DayCursor;
		assert.ok(cursor);
		state = { daily_metrics: cursor };
		return { cursor, requests, windows: requests.filter(p => p.startsWith("/analyse/dayDetail/query")), messages };
	};
	const setUnreadable = (day: string) => {
		data.days.push({ ...template, happenDay: day });
	};
	return { set, setUnreadable, stored, sync, legacy: () => {
		const { last_whole_walk: _last, whole_walk_pending: _pending, ...legacy } = state.daily_metrics as DayCursor;
		state = { daily_metrics: legacy };
	}, fail: (value: boolean) => { failHistory = value; } };
}

test("monthly daily history finds an old correction after exactly 30 days, not sooner", async () => {
	const j = journey();
	j.set(20260925, 42);
	await j.sync("2026-11-10");
	assert.equal(j.stored.get("2026-09-25"), 42);
	j.set(20260925, 75);
	for (const day of ["2026-11-11", "2026-11-20", "2026-11-30", "2026-12-09"]) {
		const run = await j.sync(day);
		assert.equal(run.windows.length, 2, day + ": overlap and latest days only");
		assert.equal(j.stored.get("2026-09-25"), 42);
	}
	const due = await j.sync("2026-12-10");
	assert.equal(j.stored.get("2026-09-25"), 75);
	assert.equal(due.cursor.last_whole_walk, "2026-12-10");
	assert.equal(due.cursor.history_from, "2016-01-01");
	assert.equal((await j.sync("2026-12-11")).windows.length, 2);
});

test("monthly daily history resumes under the existing budget and does not delay new days", async () => {
	const j = journey();
	j.set(20260925, 42);
	await j.sync("2026-11-10");
	j.set(20260925, 75);
	j.set(20261210, 20);
	const cut = await j.sync("2026-12-10", 4);
	assert.equal(cut.requests.length, 4);
	assert.equal(j.stored.get("2026-12-10"), 20);
	assert.equal(cut.cursor.last_whole_walk, "2026-11-10");
	assert.ok(cut.cursor.history_from > "2016-01-01");
	j.set(20261211, 21);
	const resume = await j.sync("2026-12-11", 4);
	assert.equal(resume.requests.length, 4);
	assert.equal(j.stored.get("2026-12-11"), 21);
	assert.ok(resume.cursor.history_from < cut.cursor.history_from);
	assert.equal(resume.cursor.last_whole_walk, "2026-11-10");
	const complete = await j.sync("2026-12-12");
	assert.equal(j.stored.get("2026-09-25"), 75);
	assert.equal(complete.cursor.last_whole_walk, "2026-12-12");
});

test("a legacy daily cursor starts the due walk without delaying the latest day", async () => {
	const j = journey();
	j.set(20260925, 42);
	await j.sync("2026-11-10");
	j.legacy();
	j.set(20260925, 81);
	j.set(20261111, 19);
	const complete = await j.sync("2026-11-11");
	assert.equal(j.stored.get("2026-09-25"), 81);
	assert.equal(j.stored.get("2026-11-11"), 19);
	assert.equal(complete.cursor.last_whole_walk, "2026-11-11");
});

test("a stopped monthly daily history walk retries later and never dates the stop as done", async () => {
	const j = journey();
	j.set(20260925, 42);
	await j.sync("2026-11-10");
	j.set(20260925, 75);
	j.set(20261210, 20);
	j.fail(true);
	const stopped = await j.sync("2026-12-10");
	assert.ok(stopped.messages.some(message => message.type === "SKIP_RESULT"));
	assert.equal(stopped.cursor.last_whole_walk, "2026-11-10");
	assert.equal(j.stored.get("2026-12-10"), 20);
	assert.equal(j.stored.get("2026-09-25"), 42);
	j.fail(false);
	const resumed = await j.sync("2026-12-11");
	assert.equal(j.stored.get("2026-09-25"), 75);
	assert.equal(resumed.cursor.last_whole_walk, "2026-12-11");
});

test("one day COROS never repairs does not end the monthly recheck of all other days", async () => {
	const j = journey();
	j.set(20260615, 42);
	j.setUnreadable("20260902.5");
	const first = await j.sync("2026-11-10");
	assert.equal(first.cursor.last_whole_walk, "2026-11-10");
	assert.deepEqual(first.cursor.history_debt, [{ from: "2026-08-20", to: "2026-09-16" }]);
	assert.ok(first.messages.some(message => message.type === "SKIP_RESULT"), "the unread day is still said");
	j.set(20260615, 99);
	const between = await j.sync("2026-11-20");
	assert.equal(between.windows.length, 3, "overlap, latest days and the owed window only");
	assert.equal(j.stored.get("2026-06-15"), 42);
	const due = await j.sync("2026-12-20");
	assert.equal(j.stored.get("2026-06-15"), 99);
	assert.equal(due.cursor.last_whole_walk, "2026-12-20");
	assert.equal(due.cursor.history_debt?.length, 1, "the unread day is still owed");
	assert.ok(due.cursor.history_debt.every(({ from, to }) => from <= "2026-09-02" && to >= "2026-09-02"));
});
