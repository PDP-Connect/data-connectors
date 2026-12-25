// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	messageRangeQueries,
	messageRowsSql,
	queryMessageRows,
} from "./index.ts";

function messageDb(rows: Array<[number, number | null, string]>): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
		CREATE TABLE message (
			ROWID INTEGER PRIMARY KEY, guid TEXT, handle_id INTEGER, service TEXT,
			is_from_me INTEGER, text TEXT, date INTEGER, date_read INTEGER,
			cache_has_attachments INTEGER
		);
		CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
		CREATE TABLE chat_recoverable_message_join (chat_id INTEGER, message_id INTEGER);
		CREATE INDEX message_idx_date ON message (date);
	`);
	const insert = db.prepare(
		"INSERT INTO message (ROWID, guid, date, is_from_me, cache_has_attachments) VALUES (?, ?, ?, 0, 0)",
	);
	for (const [id, date, guid] of rows) insert.run(id, guid, date);
	return db;
}

test("every resume range reads the date index, never the whole message table", () => {
	const db = messageDb([[1, 1_000, "a"]]);
	for (const hasChatJoin of [true, false]) {
		const ranges = messageRangeQueries(1_000_000_000_000n);
		for (const [name, query] of Object.entries(ranges)) {
			const plan = db
				.prepare(
					`EXPLAIN QUERY PLAN ${messageRowsSql(hasChatJoin, query, false, true)}`,
				)
				.all(...query.params) as Array<{ detail: string }>;
			const details = plan.map((step) => step.detail).join(" | ");
			if (name === "unusable") continue;
			if (name === "late") {
				assert.match(details, /SEARCH m USING INTEGER PRIMARY KEY/, details);
				assert.doesNotMatch(details, /SCAN m|TEMP B-TREE/, details);
				continue;
			}
			assert.match(
				details,
				/SEARCH m USING (COVERING )?INDEX message_idx_date/,
				`${name}: ${details}`,
			);
			assert.doesNotMatch(details, /SCAN m/, `${name}: ${details}`);
			assert.doesNotMatch(details, /TEMP B-TREE/, `${name}: ${details}`);
		}
	}
});

test("the old normalizing query scans the table, which is what the raw ranges avoid", () => {
	const db = messageDb([[1, 1_000, "a"]]);
	const time =
		"CASE WHEN m.date > 10000000000 THEN m.date ELSE m.date * 1000000000 END";
	const plan = db
		.prepare(
			`EXPLAIN QUERY PLAN SELECT m.ROWID FROM message m WHERE (${time}) >= ? OR m.date IS NULL ORDER BY (${time}) ASC, m.ROWID ASC`,
		)
		.all(1) as Array<{ detail: string }>;
	assert.match(plan.map((step) => step.detail).join(" | "), /SCAN m/);
});

test("seconds and nanoseconds rows merge by normalized time, then row id, from a nanosecond cursor", () => {
	const db = messageDb([
		[1, 900, "s-before"], // 900 s: before the cursor
		[2, 1_000, "s-tie"], // 1000 s == 1e12 ns
		[3, 1_000_000_000_000, "n-tie"], // the same instant as s-tie, higher row id
		[4, 1_500_000_000_000, "n-mid"], // 1500 s
		[5, 2_000, "s-late"], // 2000 s
		[6, 3_000_000_000_000, "n-late"], // 3000 s
		[7, null, "undated"],
		[8, 0, "zero"],
	]);
	const rows = [...queryMessageRows(db, 1_000_000_000_000n, false)];
	assert.deepEqual(
		rows.map((row) => row.guid),
		["undated", "zero", "s-tie", "n-tie", "n-mid", "s-late", "n-late"],
	);
});

test("a seconds cursor and a larger value in nanoseconds select the same rows", () => {
	const db = messageDb([
		[1, 999, "before"],
		[2, 1_000, "edge"],
		[3, 1_000_000_000_001, "just-after-edge"],
		[4, 4_000, "later"],
	]);
	const bySeconds = [...queryMessageRows(db, 1_000n, false)].map((r) => r.guid);
	const byNanos = [...queryMessageRows(db, 1_000_000_000_000n, false)].map(
		(r) => r.guid,
	);
	assert.deepEqual(bySeconds, byNanos);
	assert.deepEqual(bySeconds, ["edge", "just-after-edge", "later"]);
});

test("rows added after the last run are read whatever their date, once", () => {
	const db = messageDb([
		[1, 900, "known-old"],
		[2, 2_000, "known-new"],
		[3, 800, "late-seconds"],
		[4, 700_000_000_000, "late-nanos"],
		[5, 3_000, "added-new"],
	]);
	assert.deepEqual(
		[...queryMessageRows(db, 1_000_000_000_000n, false, 2n)].map(
			(row) => row.guid,
		),
		["late-seconds", "late-nanos", "known-new", "added-new"],
	);
});
