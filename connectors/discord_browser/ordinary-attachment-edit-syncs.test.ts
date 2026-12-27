// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { collectMessageInventory } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";

const OWNER = "100000000000000001";
const SERVER = "100000000000000002";
const CHANNEL = "100000000000000003";
const BASE = Date.parse("2026-01-01T00:00:00Z");
const at = (hour: number) => new Date(BASE + hour * 3_600_000).toISOString();
const idAt = (hour: number, serial: number) =>
	String(((BigInt(Date.parse(at(hour))) - 1_420_070_400_000n) << 22n) | BigInt(serial));

function message(hour: number, serial: number, content: string) {
	return {
		id: idAt(hour, serial), author: { id: OWNER }, channel_id: CHANNEL,
		content, timestamp: at(hour), attachments: [] as Array<{ id: string; filename: string; content_type: string; size: number }>,
		hit: true as const,
	};
}

type Row = ReturnType<typeof message> & { edited_timestamp?: string };
type Api = Parameters<typeof collectMessageInventory>[1]["api"];

function reader(rows: readonly Row[]): Api {
	let requests = 0;
	return {
		get: async path => {
			requests += 1;
			// Ordinary, entirely invented search replies through the inventory
			// reader seam. No browser, account, transport, or live messages.
			const query = new URL(path, "https://example.invalid");
			const upper = query.searchParams.get("max_id");
			const lower = query.searchParams.get("min_id");
			const offset = Number(query.searchParams.get("offset"));
			const listed = rows.filter(row =>
				(!upper || BigInt(row.id) < BigInt(upper)) &&
				(!lower || BigInt(row.id) > BigInt(lower)),
			).sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
			return {
				kind: "response", status: 200, waitMs: null,
				json: { total_results: listed.length, messages: listed.slice(offset, offset + 25).map(row => [row]) },
			};
		},
		requests: () => requests,
		waitBeforeNext: () => {},
	};
}

test("an attachment-only edit overwrites old caption text and new messages still arrive on later syncs", async () => {
	const original = {
		...message(10, 1, "Original caption"),
		attachments: [{ id: "100000000000000004", filename: "fixture.txt", content_type: "text/plain", size: 12 }],
	};
	const sibling = message(11, 2, "Unchanged note");
	const edited = { ...original, content: "", edited_timestamp: at(13) };
	const recent = message(14, 3, "Later note");
	const stored = new Map<string, RecordData>();
	let state: Record<string, unknown> = {};
	const snapshots = [[original, sibling], [edited, sibling, recent], [edited, sibling, recent]];
	for (const [i, rows] of snapshots.entries()) {
		const next = { ...state };
		await collectMessageInventory({
			collectionMode: "incremental",
			requested: new Map([["messages", { name: "messages" }]]),
			state,
			emit: async m => { if (m.type === "STATE") next[m.stream] = m.cursor; },
			emitRecord: async (stream, record) => {
				assert.equal(stream, "messages");
				assert.ok(validateRecord(stream, record).ok);
				stored.set(String(record.id), record);
			},
		}, {
			api: reader(rows), ownerId: OWNER, serverIds: [SERVER],
			serverNames: new Map([[SERVER, "Invented server"]]),
			options: { now: () => BASE + (15 + i) * 3_600_000 },
		});
		assert.ok(next.messages, "keep the observed position unchanged for the next sync");
		state = next;
	}
	assert.deepEqual([...stored.keys()].sort(), [original.id, sibling.id, recent.id].sort());
	// The parser represents empty source text as null. The stale caption must be gone.
	assert.equal(stored.get(original.id)?.content, null);
	assert.equal(stored.get(original.id)?.edited_timestamp, at(13));
	assert.deepEqual(stored.get(original.id)?.attachments, original.attachments);
	assert.equal(stored.get(sibling.id)?.content, "Unchanged note");
	assert.equal(stored.get(recent.id)?.content, "Later note");
});
