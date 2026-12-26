// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import type { FetchMessageObject } from "imapflow";
import { hostStore, storesAtEachStop } from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import { createAttachmentReplacements, readAttachmentReplacementPairs } from "./attachment-replacements.ts";
import { decodeBodystructureForAttachments, isInTimeRange } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { AttachmentRecord, StreamRequest } from "./types.ts";

const date = "2026-01-02T00:00:00.000Z";
const messageId = "abc123";
const msg = { bodyStructure: {
	type: "multipart/mixed",
	childNodes: [
		{ type: "text/plain" },
		{ type: "message/rfc822", childNodes: [{ type: "multipart/mixed", childNodes: [
			{ type: "text/plain" },
			{ type: "application/pdf", disposition: "attachment", size: 12 },
		] }] },
	],
} } as Pick<FetchMessageObject, "bodyStructure">;
const source = decodeBodystructureForAttachments(msg.bodyStructure, messageId, date)[0]!;
const legacy = decodeBodystructureForAttachments(msg.bodyStructure, messageId, date, true)[0]!;
const ready: AttachmentRecord = { ...source, hydration_status: "hydrated",
	blob_ref: { blob_id: "synthetic-blob", sha256: "a".repeat(64), mime_type: "application/pdf", size_bytes: 12 },
	content_sha256: "a".repeat(64) };
const before = new Map([[legacy.id, { ...legacy, blob_ref: { blob_id: "old-file" } }]]);
type Limit = Omit<StreamRequest, "name">;

async function sync(prior: unknown = undefined, limit: Limit = {}, rejected = false, record = ready, conditionalRecords = true) {
	const messages: EmittedMessage[] = [];
	const selected = (data: Record<string, unknown>) =>
		(!limit.resources?.length || limit.resources.includes(String(data.id))) &&
		isInTimeRange(String(data.message_received_at), limit.time_range);
	const tracker = createAttachmentReplacements({
		prior,
		requested: new Map([["attachments", { name: "attachments", ...limit }]]),
		emitRecord: async (stream, data) => {
			if (rejected || !selected(data) || !validateRecord(stream, data).ok) return false;
			messages.push({ type: "RECORD", stream, key: String(data.id), data, emitted_at: date });
			return true;
		},
		conditionalRecords,
		emitDelete: async (stream, data, _keyField, replaced_by) => {
			if (!selected(data)) return false;
			messages.push({ type: "RECORD", stream, key: String(data.id), data, emitted_at: date, op: "delete", ...(replaced_by && { replaced_by: [...replaced_by] }) });
			return true;
		},
	});
	tracker.observe(msg, messageId, date);
	await tracker.emitRecord(record);
	await tracker.flush();
	return { messages, saved: tracker.snapshot(), retry: tracker.retryTargets() };
}

test("Gmail renumbering copies hydrated file before deleting the old record, including each interrupt prefix", async () => {
	assert.notEqual(source.id, legacy.id);
	const next = await sync();
	assert.deepEqual(next.saved, []);
	for (const interrupted of storesAtEachStop(next.messages, before)) {
		assert.ok(interrupted.has(legacy.id) || interrupted.get(source.id)?.blob_ref, "at least one file remains");
		const again = await sync();
		assert.deepEqual([...hostStore(again.messages, interrupted).keys()], [source.id]);
	}
	assert.deepEqual([...hostStore(next.messages, before).keys()], [source.id]);
});

for (const [name, limit, refused, record] of [
	["boolean refusal", {}, true, ready],
	["shape refusal", {}, false, { ...ready, size_bytes: -1 }],
	["file missing", {}, false, { ...ready, blob_ref: null }],
	["new resource omitted", { resources: [legacy.id] }, false, ready],
	["old resource omitted", { resources: [source.id] }, false, ready],
	["date omitted", { time_range: { since: "2027-01-01T00:00:00.000Z" } }, false, ready],
] as [string, Limit, boolean, AttachmentRecord][]) {
	test(`Gmail renumbering: ${name} retains pending pair, full retry safely settles it`, async () => {
		const next = await sync(undefined, limit, refused, record);
		assert.deepEqual(next.saved, [[legacy.id, date, [source.id]]]);
		assert.ok(!next.messages.some((event) => event.type === "RECORD" && event.op === "delete"));
		const stored = hostStore(next.messages, before);
		assert.ok(stored.has(legacy.id));
		const retry = await sync(next.saved);
		for (const at of storesAtEachStop(retry.messages, stored))
			assert.ok(at.has(legacy.id) || at.get(source.id)?.blob_ref);
		assert.deepEqual(retry.saved, []);
		assert.deepEqual([...hostStore(retry.messages, stored).keys()], [source.id]);
	});
}

test("Gmail renumbering: duplicate old pending entries merge and a current old id is never deleted", async () => {
	const extra = `${messageId}:9`;
	assert.deepEqual(readAttachmentReplacementPairs([[legacy.id, date, [source.id]], [legacy.id, date, [extra]]]), [[legacy.id, date, [source.id, extra]]]);
	const tracker = createAttachmentReplacements({
		prior: [[source.id, date, [extra]]],
		conditionalRecords: true,
		emitRecord: async () => true,
		emitDelete: async (_stream, data) => {
			assert.notEqual(data.id, source.id, "current id must not be removed");
			return true;
		},
	});
	tracker.observe(msg, messageId, date);
	await tracker.emitRecord(ready);
	await tracker.flush();
	assert.ok(!tracker.snapshot().some(([old]) => old === source.id));
});

test("Gmail renumbering: an oversized replacement record never settles its old id", async () => {
	const big = await sync(undefined, {}, false, { ...ready, filename: "x".repeat(50 * 1024 * 1024) });
	assert.deepEqual(big.messages, []);
	assert.deepEqual(big.saved, [[legacy.id, date, [source.id]]]);
});

test("Gmail renumbering: a previously observed additional replacement is not silently discarded", async () => {
	const extra = `${messageId}:9`;
	const pending = [[legacy.id, date, [source.id, extra]]];
	const tracker = createAttachmentReplacements({
		prior: pending,
		conditionalRecords: true,
		emitRecord: async () => true,
		emitDelete: async () => { throw new Error("unresolved mapping cannot delete"); },
	});
	tracker.observe(msg, messageId, date);
	await tracker.emitRecord(ready);
	await tracker.flush();
	assert.deepEqual(tracker.snapshot(), pending);
});

test("Gmail renumbering: the old record stays when the host refuses the new one", async () => {
	const refuses = (data: Record<string, unknown>) => data.id === source.id;
	const checks = await sync();
	assert.deepEqual([...hostStore(checks.messages, before, refuses).keys()], [legacy.id]);

	// A host that cannot check gets no delete, and the pair waits without a new download.
	const other = await sync(undefined, {}, false, ready, false);
	assert.deepEqual([...hostStore(other.messages, before, refuses).keys()], [legacy.id]);
	assert.deepEqual(other.saved, [[legacy.id, date, [source.id]]]);
	assert.equal(other.retry.size, 0);

	const updated = await sync(other.saved);
	assert.deepEqual([...hostStore(updated.messages, before).keys()], [source.id]);
	assert.deepEqual(updated.saved, []);
});
