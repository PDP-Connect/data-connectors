// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { FetchMessageObject, ListResponse } from "imapflow";
import { runAllMailPasses } from "./index.ts";
import type { EmittedMessage, StreamRequest } from "./types.ts";

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12)).toISOString();
const imapDay = (s: string) => {
	const [d, month, year] = s.split("-");
	return Date.UTC(Number(year), ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].indexOf(month!), Number(d));
};

function fixture(items: [number, number][], since = day(1)) {
	const rows: FetchMessageObject[] = items.map(([uid, date]) => ({
		seq: uid, uid, emailId: uid.toString(16), threadId: "a", flags: new Set(["\\Seen"]),
		labels: new Set(["Synthetic"]), internalDate: new Date(day(date)), size: 20,
		headers: Buffer.from(""), envelope: { subject: "Synthetic message" },
		bodyStructure: { type: "text/plain", part: "1", encoding: "7bit" },
	}));
	const box = { path: "Synthetic", delimiter: "/", exists: rows.length, flags: new Set<string>(),
		uidNext: Math.max(0, ...rows.map(row => row.uid)) + 1, uidValidity: 123n, highestModseq: 10n };
	const control = { refuse: "none" as "none" | "all" | "catchup", bodyFailure: false };
	const client = {
		mailbox: box, usable: true, close() {},
		async search(query: { since?: string; before?: string }) {
			if (control.refuse === "all" || (control.refuse === "catchup" && query.before)) return false;
			return rows.filter(row =>
				(!query.since || new Date(row.internalDate!).getTime() >= imapDay(query.since)) &&
				(!query.before || new Date(row.internalDate!).getTime() < imapDay(query.before))
			).map(row => row.uid);
		},
		async *fetch(range: string, _query: unknown, options?: { changedSince?: bigint }) {
			if (options?.changedSince !== undefined && options.changedSince >= 10n) return;
			for (const row of rows) {
				const includes = range.split(",").some(part => {
					const [a, b] = part.split(":");
					return Number(a) <= row.uid && (b === "*" || Number(b ?? a) >= row.uid);
				});
				if (includes) yield row;
			}
		},
		async fetchOne(uid: string) {
			if (control.bodyFailure) throw new Error("synthetic transient body fault");
			return { ...rows.find(row => row.uid === Number(uid)), bodyParts: new Map([["1", Buffer.from("invented text")]]) };
		},
	} as unknown as Parameters<typeof runAllMailPasses>[0];
	let state: Record<string, unknown> = {};
	const stored = new Map<string, Record<string, unknown>>();
	const writes: string[] = [];
	const run = async (range = since) => {
		const protocol: EmittedMessage[] = [], oldWrite = process.stdout.write;
		process.stdout.write = ((data: string) => {
			try { protocol.push(JSON.parse(data)); } catch { /* nonprotocol */ }
			return true;
		}) as typeof process.stdout.write;
		try {
			const streams = new Map<string, StreamRequest>([["messages", { name: "messages", time_range: { since: range } }]]);
			await runAllMailPasses(client, { path: box.path } as ListResponse, state, {
				emittedAt: day(30), requested: streams,
				async emitRecord(stream, data) {
					if (stream === "messages") { stored.set(String(data.id), data); writes.push(String(data.id)); }
					return true;
				},
			});
		} finally { process.stdout.write = oldWrite; }
		for (const event of protocol) if (event.type === "STATE") state = { ...state, [event.stream]: event.cursor };
	};
	return { control, run, stored, writes, state: () => structuredClone(state), rows, box };
}

test("a refused date SEARCH on the first page cannot skip a real message", async () => {
	const control = fixture([[1, 2]]);
	await control.run(); assert.deepEqual([...control.stored.keys()], ["1"]);
	const f = fixture([[1, 2]]);
	f.control.refuse = "all";
	await assert.rejects(f.run(), /gmail_metadata_search_failed/);
	assert.deepEqual(f.state(), {});
	f.control.refuse = "none";
	await f.run(); await f.run();
	assert.deepEqual(f.writes, ["1"]);
});

test("a refused date SEARCH on a later history page preserves the accepted page", async () => {
	const f = fixture([[1, 2], [502, 2], [1001, 2]]);
	await f.run();
	const before = f.state();
	assert.deepEqual(f.writes, ["1"]);
	f.control.refuse = "all";
	for (let n = 0; n < 2; n++) {
		await assert.rejects(f.run(), /gmail_metadata_search_failed/);
		assert.deepEqual(f.state(), before);
		assert.deepEqual(f.writes, ["1"]);
	}
	f.control.refuse = "none";
	await f.run(); await f.run(); await f.run();
	assert.deepEqual(f.writes, ["1", "1f6", "3e9"]);
});

test("a refused date SEARCH during forward and retry debt does not erase either", async () => {
	const f = fixture([[1, 2]]);
	f.control.bodyFailure = true;
	await f.run();
	const before = f.state();
	assert.deepEqual(f.writes, []);
	f.rows.push({ ...f.rows[0]!, uid: 2, seq: 2, emailId: "2" });
	f.box.uidNext = 3; f.box.exists = 2;
	f.control.bodyFailure = false;
	f.control.refuse = "all";
	await assert.rejects(f.run(), /gmail_metadata_search_failed/);
	assert.deepEqual(f.state(), before);
	f.control.refuse = "none";
	await f.run(); await f.run();
	assert.deepEqual(f.writes, ["1", "2"]);
});

test("a refused historical catch-up SEARCH leaves the widened band owed", async () => {
	const f = fixture([[1, 2], [2, 10]], day(8));
	await f.run();
	const before = f.state();
	assert.deepEqual(f.writes, ["2"]);
	f.control.refuse = "catchup";
	await assert.rejects(f.run(day(1)), /gmail_catchup_search_failed/);
	assert.deepEqual(f.state(), before);
	f.control.refuse = "none";
	await f.run(day(1)); await f.run(day(1));
	assert.deepEqual(f.writes, ["2", "1"]);
});

test("a successful empty date SEARCH credits empty pages and a successful empty catch-up does not invent mail", async () => {
	const f = fixture([[1, 2]], day(20));
	await f.run();
	assert.deepEqual(f.writes, []);
	assert.ok(Object.keys(f.state()).length);
	const before = f.state();
	await f.run();
	assert.deepEqual(f.writes, []);
	await f.run(day(10)); await f.run(day(10));
	assert.deepEqual(f.writes, []);
	assert.notDeepEqual(f.state(), {});
	assert.ok(Object.keys(before).length);
});
