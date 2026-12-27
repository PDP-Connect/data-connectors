// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { MAX_REPLACEMENT_BYTES } from "../../packages/polyfill-connectors/src/replace-records.ts";
import {
	hostStore,
	storesAtEachStop,
} from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import {
	type PhotoReplacementState,
	trackPhotoReplacements,
} from "./photo-replacements.ts";
import type { PhotoRecordOut } from "./types.ts";

const OLD = "a".repeat(24);
const NEW = "b".repeat(24);
const OTHER = "c".repeat(24);
const DATE = "2026-01-02T00:00:00.000Z";
const EARLIER = "2026-01-01T00:00:00.000Z";
const HASH = "d".repeat(64);

function photo(
	id = NEW,
	changes: Partial<PhotoRecordOut> = {},
): PhotoRecordOut {
	return {
		id,
		file_modified_at: DATE,
		filename: "synthetic.jpg",
		content_type: "image/jpeg",
		size_bytes: 20,
		content_sha256: HASH,
		hydration_status: "hydrated",
		hydration_error: null,
		blob_ref: {
			blob_id: "fixture",
			mime_type: "image/jpeg",
			sha256: HASH,
			size_bytes: 20,
		},
		camera_make: null,
		camera_model: null,
		taken_at: null,
		latitude: null,
		longitude: null,
		...changes,
	};
}

type Validate = Parameters<typeof trackPhotoReplacements>[1];
const validate = ((_stream: string, data: RecordData) =>
	data.filename === "refused"
		? { ok: false, issues: [{ path: "filename", message: "synthetic" }] }
		: { ok: true }) as Validate;

const initial = () => new Map<string, RecordData>([[OLD, { id: OLD }]]);
const deletes = (messages: readonly EmittedMessage[]) =>
	messages.flatMap((m) =>
		m.type === "RECORD" && m.op === "delete" ? [m.key] : [],
	);

function sync(
	saved: unknown = {},
	scope: { resources?: readonly string[]; since?: string; until?: string } = {},
	hydrated: unknown = undefined,
) {
	const messages: EmittedMessage[] = [];
	const selected = (_stream: string, row: RecordData) =>
		(!scope.resources || scope.resources.includes(String(row.id))) &&
		String(row.file_modified_at) >= (scope.since ?? "") &&
		String(row.file_modified_at) < (scope.until ?? "9");
	const emitRecord: CollectContext["emitRecord"] = async (stream, data) => {
		if (!selected(stream, data)) return;
		if (data.deleted !== true && !validate(stream, data).ok) return;
		messages.push({
			type: "RECORD",
			stream,
			key: String(data.id),
			data,
			...(data.deleted === true ? { op: "delete" as const } : {}),
			emitted_at: DATE,
		});
	};
	const tracker = trackPhotoReplacements(
		{ emitRecord, isRecordSelected: selected, conditionalRecords: true },
		validate,
		saved,
		hydrated,
	);
	return { tracker, messages };
}

function atLeastOne(messages: readonly EmittedMessage[], before = initial()) {
	for (const store of storesAtEachStop(messages, before)) {
		assert.ok(
			store.has(OLD) || store.has(NEW),
			"old or new survives every stop",
		);
	}
}

test("accepted hydrated replacement is sent before a single old delete", async () => {
	const { tracker, messages } = sync();
	await tracker.emitRecord(photo(), OLD);
	assert.deepEqual(deletes(messages), []);
	assert.deepEqual(await tracker.finish(), {});
	assert.deepEqual(deletes(messages), [OLD]);
	atLeastOne(messages);
	assert.deepEqual([...hostStore(messages, initial()).keys()], [NEW]);
});

test("refused shape keeps the pair and old entry until a later accepted sync", async () => {
	const first = sync();
	await first.tracker.emitRecord(photo(NEW, { filename: "refused" }), OLD);
	const debt = await first.tracker.finish();
	assert.deepEqual(debt, { [OLD]: [DATE, [NEW]] });
	assert.deepEqual(first.messages, []);
	assert.deepEqual([...hostStore(first.messages, initial()).keys()], [OLD]);
	assert.doesNotMatch(JSON.stringify(debt), /refused|synthetic/);

	const second = sync(debt);
	await second.tracker.emitRecord(photo(), OLD);
	assert.deepEqual(await second.tracker.finish(), {});
	atLeastOne(second.messages);
	assert.deepEqual([...hostStore(second.messages, initial()).keys()], [NEW]);
});

for (const [label, scope] of [
	["only old id selected", { resources: [OLD] }],
	["only new id selected", { resources: [NEW] }],
	["new date outside selected range", { until: DATE }],
	["old date outside selected range", { since: DATE }],
] as const) {
	test(label + " keeps owed replacement until unrestricted sync", async () => {
		const debt: PhotoReplacementState = { [OLD]: [EARLIER, [NEW]] };
		const first = sync(debt, scope);
		await first.tracker.emitRecord(photo(), OLD);
		assert.deepEqual(await first.tracker.finish(), debt);
		assert.deepEqual(deletes(first.messages), []);
		atLeastOne(first.messages);
		const before = hostStore(first.messages, initial());
		const later = sync(debt);
		await later.tracker.emitRecord(photo(), OLD);
		assert.deepEqual(await later.tracker.finish(), {});
		atLeastOne(later.messages, before);
		assert.deepEqual([...hostStore(later.messages, before).keys()], [NEW]);
	});
}

for (const status of ["failed", "unavailable"] as const) {
	test(status + " original upload never authorizes old deletion", async () => {
		const first = sync();
		await first.tracker.emitRecord(
			photo(NEW, {
				hydration_status: status,
				blob_ref: null,
			}),
			OLD,
		);
		const debt = await first.tracker.finish();
		assert.deepEqual(debt, { [OLD]: [DATE, [NEW]] });
		assert.deepEqual(deletes(first.messages), []);
		assert.ok(hostStore(first.messages, initial()).has(OLD));
		const later = sync(debt);
		await later.tracker.emitRecord(photo(), OLD);
		assert.deepEqual(await later.tracker.finish(), {});
		assert.deepEqual([...hostStore(later.messages, initial()).keys()], [NEW]);
	});
}

test("all replacements for one old id must be accepted before one delete", async () => {
	const first = sync({}, { resources: [OLD, NEW] });
	await first.tracker.emitRecord(photo(), OLD);
	await first.tracker.emitRecord(photo(OTHER), OLD);
	const debt = await first.tracker.finish();
	assert.deepEqual(debt, { [OLD]: [DATE, [NEW, OTHER]] });
	assert.deepEqual(deletes(first.messages), []);
	const later = sync(debt);
	await later.tracker.emitRecord(photo(), OLD);
	await later.tracker.emitRecord(photo(OTHER), OLD);
	assert.deepEqual(await later.tracker.finish(), {});
	assert.deepEqual(deletes(later.messages), [OLD]);
	atLeastOne(later.messages);
	assert.deepEqual([...hostStore(later.messages, initial()).keys()].sort(), [
		NEW,
		OTHER,
	]);
});

test("an old id still used by a discovered record is not deleted even when not selected", async () => {
	const { tracker, messages } = sync({}, { resources: [NEW] });
	await tracker.emitRecord(photo(), OLD);
	await tracker.emitRecord(photo(OLD));
	assert.deepEqual(await tracker.finish(), {});
	assert.deepEqual(deletes(messages), []);
	assert.ok(hostStore(messages, initial()).has(OLD));
});

test("a later failed duplicate cannot overwrite a successful replacement and authorize deletion", async () => {
	const { tracker, messages } = sync();
	await tracker.emitRecord(photo(), OLD);
	await tracker.emitRecord(
		photo(NEW, { hydration_status: "failed", blob_ref: null }),
	);
	assert.deepEqual(await tracker.finish(), { [OLD]: [DATE, [NEW]] });
	assert.deepEqual(deletes(messages), []);
	assert.ok(hostStore(messages, initial()).has(OLD));
	assert.equal(
		hostStore(messages, initial()).get(NEW)?.hydration_status,
		"hydrated",
		"late duplicate must not replace good picture",
	);
});

test("a failed duplicate before the complete copy leaves the complete copy", async () => {
	const { tracker, messages } = sync();
	await tracker.emitRecord(
		photo(NEW, { hydration_status: "failed", blob_ref: null }),
	);
	await tracker.emitRecord(photo(), OLD);
	await tracker.finish();
	assert.equal(
		hostStore(messages, initial()).get(NEW)?.hydration_status,
		"hydrated",
	);
});

test("a known hydrated id does not emit a failed copy on a later import", async () => {
	const { tracker, messages } = sync({}, {}, [NEW]);
	await tracker.emitRecord(
		photo(NEW, { hydration_status: "failed", blob_ref: null }),
	);
	await tracker.finish();
	assert.deepEqual(messages, []);
});

test("host length refusal does not authorize deletion", async () => {
	const { tracker, messages } = sync();
	await tracker.emitRecord(
		photo(NEW, { filename: "x".repeat(MAX_REPLACEMENT_BYTES) }),
		OLD,
	);
	assert.deepEqual(await tracker.finish(), { [OLD]: [DATE, [NEW]] });
	assert.deepEqual(deletes(messages), []);
	const refuses = (row: RecordData) =>
		String(row.filename).length >= MAX_REPLACEMENT_BYTES;
	for (const store of storesAtEachStop(messages, initial(), refuses))
		assert.ok(store.has(OLD));
});

test("malformed prior pairs are ignored without copying arbitrary text", async () => {
	const { tracker } = sync({
		private_name: [DATE, [NEW]],
		[OLD]: ["bad date", [NEW]],
		[OTHER]: [DATE, ["not-an-id"]],
	});
	assert.deepEqual(await tracker.finish(), {});
});
