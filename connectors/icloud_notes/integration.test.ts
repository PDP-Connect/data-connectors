// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the iCloud Notes connector's `collect()` layer.
 *
 * No browser is spun up. A fake `page.evaluate` dispatches on the target
 * URL/body shape to return scripted CloudKit responses — the same
 * same-origin `page.evaluate(fetch(...))` bridge the real connector uses
 * (mirrors `connectors/reddit/integration.test.ts`'s approach). Every
 * emitted record is run through the real zod schema via
 * `makeRecordingEmit(validateRecord)`.
 *
 * Proves: scope filtering (a stream absent from `requested` emits
 * nothing), START->RECORD->STATE ordering, and the fingerprint-cursor
 * no-op behavior across two runs.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { chromium } from "patchright";
import type { Page } from "playwright";
import type {
	BrowserCollectContext,
	EnsureSessionArgs,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collectAllStreams,
	ensureICloudNotesSession,
	isICloudNotesTombstone,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const EMITTED_AT = "2026-09-22T12:00:00.000Z";
const VALIDATE_URL = "https://setup.icloud.com/setup/ws/1/validate";
const CK_BASE = "https://p00-ckdatabasews.icloud.com:443";
const DSID = "12345";
const PRIVATE_DATABASE = `${CK_BASE}/database/1/com.apple.notes/production/private`;
const QUERY_URL = `${PRIVATE_DATABASE}/records/query?dsid=${DSID}`;
const CHANGES_URL = `${PRIVATE_DATABASE}/changes/zone?dsid=${DSID}`;
const LOOKUP_URL = `${PRIVATE_DATABASE}/records/lookup?dsid=${DSID}`;

function b64(s: string): string {
	return Buffer.from(s, "utf-8").toString("base64");
}

function readableEmptyNoteFields(overrides: Record<string, unknown> = {}) {
	return {
		TitleEncrypted: { value: null },
		SnippetEncrypted: { value: null },
		Folder: { value: null },
		IsPinned: { value: null },
		CreationDate: { value: null },
		ModificationDate: { value: null },
		Attachments: { value: [] },
		TextDataEncrypted: { value: "" },
		...overrides,
	};
}

const VALIDATE_RESPONSE = {
	dsInfo: { dsid: DSID, fullName: "Test User" },
	webservices: { ckdatabasews: { url: CK_BASE } },
};

function folderQueryResponse() {
	return {
		records: [
			{
				recordName: "folder-work",
				recordType: "Folder",
				fields: { TitleEncrypted: { value: b64("Work") } },
			},
		],
	};
}

function noteQueryResponse(overrides: { continuationMarker?: string } = {}) {
	return {
		records: [
			{
				recordName: "note-1",
				recordType: "Note",
				fields: {
					TitleEncrypted: { value: b64("Grocery list") },
					SnippetEncrypted: { value: b64("milk, eggs") },
					Folder: { value: { recordName: "folder-work" } },
					IsPinned: { value: 0 },
					CreationDate: { value: 1_700_000_000_000 },
					ModificationDate: { value: 1_700_000_000_000 },
					Attachments: { value: [] },
					TextDataEncrypted: { value: "" },
				},
			},
		],
		...(overrides.continuationMarker
			? { continuationMarker: overrides.continuationMarker }
			: {}),
	};
}

/** Folder pages are scripted as `{ records, continuationMarker? }`, like note
 *  pages. This wraps one in the zone change feed's own envelope. */
function asZoneChanges(json: unknown): unknown {
	if (
		typeof json !== "object" ||
		json === null ||
		!Array.isArray((json as { records?: unknown }).records)
	)
		return json;
	const { records, continuationMarker } = json as {
		records: unknown[];
		continuationMarker?: string;
	};
	return {
		zones: [
			{
				zoneID: { zoneName: "Notes" },
				records,
				moreComing: continuationMarker !== undefined,
				syncToken: continuationMarker ?? "end-of-feed",
			},
		],
	};
}

/** Build a fake Playwright Page whose `evaluate` dispatches on the target
 *  URL embedded in the call args, mirroring how the real connector's
 *  `page.evaluate(fn, { evalUrl, evalBody })` / `page.evaluate(fn, url)`
 *  calls are shaped. `queryResponses` is consumed in order for calls to
 *  QUERY_URL and CHANGES_URL, letting a test script pagination. A lookup by
 *  name answers "not found" unless the test scripts `onLookup`. */
function makeFakePage(
	queryResponses: unknown[],
	onQuery?: () => void,
	readiness: {
		readyState?: string;
		blocked?: boolean;
		readyStateAfterWait?: string;
		failReadinessEvaluations?: number;
		onReadinessEvaluationPending?: (resolve: () => void) => void;
		onReadinessEvaluationFailure?: () => void;
		onValidate?: () => void;
		reloadReadyState?: string;
		reloadUrl?: string;
		onReload?: () => void;
		onLookup?: (ids: string[]) => { status: number; json: unknown };
	} = {},
): Page {
	const streams: Record<string, unknown[]> = { folders: [], notes: [] };
	let currentUrl = "https://www.icloud.com/notes";
	let readyState = readiness.readyState ?? "complete";
	let readinessEvaluationFailures = readiness.failReadinessEvaluations ?? 0;
	for (const candidate of queryResponses) {
		if (
			typeof candidate === "object" &&
			candidate !== null &&
			"stream" in candidate &&
			"response" in candidate
		) {
			const spec = candidate as { stream: string; response: unknown };
			streams[spec.stream]?.push(spec.response);
			continue;
		}
		const possibleResponse =
			typeof candidate === "object" && candidate !== null && "json" in candidate
				? (candidate as { json: unknown }).json
				: candidate;
		const firstRecord =
			typeof possibleResponse === "object" &&
			possibleResponse !== null &&
			"records" in possibleResponse &&
			Array.isArray((possibleResponse as { records?: unknown }).records)
				? (possibleResponse as { records: unknown[] }).records[0]
				: null;
		const recordType =
			typeof firstRecord === "object" &&
			firstRecord !== null &&
			"recordType" in firstRecord
				? (firstRecord as { recordType?: unknown }).recordType
				: null;
		streams[recordType === "Folder" ? "folders" : "notes"]?.push(candidate);
	}
	const queryCallIndex: Record<string, number> = { folders: 0, notes: 0 };
	const evaluate = (_fn: unknown, arg: unknown): Promise<unknown> => {
		if (arg === "icloud-notes-location") return Promise.resolve(currentUrl);
		if (arg === undefined) {
			const onReadinessEvaluationPending =
				readiness.onReadinessEvaluationPending;
			if (onReadinessEvaluationPending !== undefined) {
				return new Promise((resolve) => {
					onReadinessEvaluationPending(() =>
						resolve({
							href: currentUrl,
							readyState,
							blocked: readiness.blocked ?? false,
						}),
					);
				});
			}
			if (readinessEvaluationFailures > 0) {
				readinessEvaluationFailures -= 1;
				readiness.onReadinessEvaluationFailure?.();
				return Promise.reject(
					new Error("transient document evaluation failure"),
				);
			}
			return Promise.resolve({
				href: currentUrl,
				readyState,
				blocked: readiness.blocked ?? false,
			});
		}
		if (arg === VALIDATE_URL) {
			readiness.onValidate?.();
			return Promise.resolve({ status: 200, json: VALIDATE_RESPONSE });
		}
		const { evalUrl } = (arg ?? {}) as { evalUrl?: string };
		if (evalUrl === LOOKUP_URL) {
			const { evalBody } = arg as {
				evalBody: {
					records: { recordName: string }[];
					zoneID: { zoneName: string };
				};
			};
			assert.equal(evalBody.zoneID.zoneName, "Notes");
			const ids = evalBody.records.map(({ recordName }) => recordName);
			assert.ok(ids.length > 0 && ids.length <= 200);
			return Promise.resolve(
				readiness.onLookup?.(ids) ?? {
					status: 200,
					json: {
						records: ids.map((recordName) => ({
							recordName,
							serverErrorCode: "NOT_FOUND",
							reason: "Record not found",
						})),
					},
				},
			);
		}
		if (evalUrl === QUERY_URL || evalUrl === CHANGES_URL) {
			const stream = evalUrl === CHANGES_URL ? "folders" : "notes";
			let requestedMarker: string | undefined;
			if (stream === "folders") {
				const { evalBody } = arg as {
					evalBody: {
						zones: {
							zoneID: { zoneName: string };
							desiredRecordTypes: string[];
							desiredKeys: string[];
							syncToken?: string;
						}[];
						resultsLimit: number;
					};
				};
				assert.equal(evalBody.resultsLimit, 200);
				assert.equal(evalBody.zones.length, 1);
				const zone = evalBody.zones[0];
				assert.equal(zone?.zoneID.zoneName, "Notes");
				assert.deepEqual(zone?.desiredRecordTypes, ["Folder"]);
				assert.deepEqual(zone?.desiredKeys, ["TitleEncrypted", "Deleted"]);
				requestedMarker = zone?.syncToken;
			} else {
				const { evalBody } = arg as {
					evalBody: {
						query: {
							recordType: string;
							filterBy: {
								fieldName: string;
								fieldValue: { value: string; type: string };
							}[];
							sortBy: { fieldName: string; ascending: boolean }[];
						};
						zoneID: { zoneName: string };
						resultsLimit: number;
						continuationMarker?: string;
					};
				};
				assert.equal(evalBody.query.recordType, "SearchIndexes");
				assert.equal(evalBody.query.filterBy[0]?.fieldName, "indexName");
				assert.deepEqual(evalBody.query.filterBy[0]?.fieldValue, {
					value: "recents",
					type: "STRING",
				});
				assert.equal(evalBody.zoneID.zoneName, "Notes");
				assert.equal(evalBody.resultsLimit, 200);
				assert.deepEqual(evalBody.query.sortBy, [
					{ fieldName: "modTime", ascending: false },
				]);
				requestedMarker = evalBody.continuationMarker;
			}
			const streamResponses = streams[stream] ?? [];
			const index = queryCallIndex[stream] ?? 0;
			assert.ok(
				index < streamResponses.length,
				`unexpected extra ${stream} request`,
			);
			const response = streamResponses[index];
			const priorResponse = streamResponses[index - 1];
			const priorJson =
				typeof priorResponse === "object" &&
				priorResponse !== null &&
				"json" in priorResponse
					? (priorResponse as { json: unknown }).json
					: priorResponse;
			const expectedMarker =
				typeof priorJson === "object" &&
				priorJson !== null &&
				"continuationMarker" in priorJson
					? (priorJson as { continuationMarker?: unknown }).continuationMarker
					: undefined;
			assert.equal(requestedMarker, expectedMarker);
			queryCallIndex[stream] = index + 1;
			onQuery?.();
			if (
				typeof response === "object" &&
				response !== null &&
				"status" in response &&
				"json" in response
			) {
				const scripted = response as { status: number; json: unknown };
				return Promise.resolve(
					stream === "folders"
						? { ...scripted, json: asZoneChanges(scripted.json) }
						: scripted,
				);
			}
			return Promise.resolve({
				status: 200,
				json: stream === "folders" ? asZoneChanges(response) : response,
			});
		}
		return Promise.resolve({ status: 0, json: null });
	};
	return {
		evaluate,
		url: () => currentUrl,
		waitForLoadState: async () => {
			if (readiness.readyStateAfterWait !== undefined) {
				readyState = readiness.readyStateAfterWait;
			}
		},
		goto: async (url: string) => {
			currentUrl = url;
			readiness.onReload?.();
			if (readiness.reloadReadyState !== undefined) {
				readyState = readiness.reloadReadyState;
			}
			if (readiness.reloadUrl !== undefined) currentUrl = readiness.reloadUrl;
			return null;
		},
		setUrl: (url: string) => {
			currentUrl = url;
		},
	} as unknown as Page;
}

/** Notes collection always performs a same-run folders projection request. */
function makeNotePage(noteResponses: unknown[], onQuery?: () => void): Page {
	return makeFakePage(
		[
			{ stream: "folders", response: folderQueryResponse() },
			...noteResponses.map((response) =>
				typeof response === "object" &&
				response !== null &&
				"stream" in response
					? response
					: { stream: "notes", response },
			),
		],
		onQuery,
	);
}

function makeCtx(
	page: Page,
	harness: ReturnType<typeof makeRecordingEmit>,
	requestedStreams: string[],
	state: Record<string, unknown> = {},
): BrowserCollectContext {
	const requested = new Map(requestedStreams.map((s) => [s, { name: s }]));
	return {
		assist: async (): Promise<never> => {
			throw new Error("mock assist not implemented");
		},
		capture: null,
		completeAssistance: async () => undefined,
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt: EMITTED_AT,
		page,
		progress: async () => undefined,
		requestDetailGapPage: async (): Promise<readonly never[]> => [],
		requested,
		scope: { streams: requestedStreams.map((name) => ({ name })) },
		sendInteraction: async (): Promise<never> => {
			throw new Error("mock sendInteraction not implemented");
		},
		state,
	};
}

function diagnosticField(
	message: { diagnostics?: unknown },
	name: string,
): unknown {
	const diagnostics = message.diagnostics;
	if (typeof diagnostics !== "object" || diagnostics === null) return undefined;
	return (diagnostics as Record<string, unknown>)[name];
}

test("collectAllStreams: only requested streams emit records (scope filtering)", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeNotePage([noteQueryResponse()]);
	const ctx = makeCtx(page, harness, ["notes"]);

	await collectAllStreams(ctx);

	assert.ok(
		harness.emitted.every((r) => r.stream === "notes"),
		"folders must not emit when not requested",
	);
	assert.ok(harness.emitted.length > 0, "expected at least one notes record");
});

test("collectAllStreams: requesting only folders emits no notes records", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeFakePage([folderQueryResponse()]);
	const ctx = makeCtx(page, harness, ["folders"]);

	await collectAllStreams(ctx);

	assert.ok(
		harness.emitted.every((r) => r.stream === "folders"),
		"notes must not emit when not requested",
	);
	assert.ok(harness.emitted.length > 0, "expected at least one folders record");
});

test("collectAllStreams: RECORD emits before STATE for each requested stream", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeFakePage([folderQueryResponse(), noteQueryResponse()]);
	const ctx = makeCtx(page, harness, ["folders", "notes"]);

	await collectAllStreams(ctx);

	const lastRecordIdx = harness.events.reduce(
		(acc, e, i) => (e.kind === "record" ? i : acc),
		-1,
	);
	const lastStateIdx = harness.events.reduce(
		(acc, e, i) =>
			e.kind === "message" && e.message.type === "STATE" ? i : acc,
		-1,
	);
	assert.ok(lastRecordIdx !== -1, "expected at least one RECORD event");
	assert.ok(lastStateIdx !== -1, "expected at least one STATE event");
	assert.ok(lastStateIdx > lastRecordIdx, "a STATE must land after records");
});

test("collectAllStreams: no records fail schema validation for well-formed CloudKit data", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeFakePage([folderQueryResponse(), noteQueryResponse()]);
	const ctx = makeCtx(page, harness, ["folders", "notes"]);

	await collectAllStreams(ctx);

	assert.equal(
		harness.skipped.length,
		0,
		`expected no SKIP_RESULTs, got ${JSON.stringify(harness.skipped)}`,
	);
});

test("collectAllStreams: two runs, second run's fingerprint cursor suppresses an unchanged note", async () => {
	const firstHarness = makeRecordingEmit(validateRecord);
	const firstPage = makeNotePage([noteQueryResponse()]);
	const firstCtx = makeCtx(firstPage, firstHarness, ["notes"]);
	await collectAllStreams(firstCtx);

	const firstState = firstHarness.protocolMessages.find(
		(m) => m.type === "STATE" && m.stream === "notes",
	);
	assert.ok(firstState && firstState.type === "STATE");
	assert.equal(firstHarness.emitted.length, 1, "first run emits the note");

	const secondHarness = makeRecordingEmit(validateRecord);
	const secondPage = makeNotePage([noteQueryResponse()]);
	const secondCtx = makeCtx(secondPage, secondHarness, ["notes"], {
		notes: firstState.cursor,
	});
	await collectAllStreams(secondCtx);

	assert.equal(
		secondHarness.emitted.length,
		0,
		"second run must not re-emit an unchanged note (fingerprint no-op gate)",
	);
});

test("collectAllStreams: a note whose content changed between runs re-emits", async () => {
	const firstHarness = makeRecordingEmit(validateRecord);
	const firstPage = makeNotePage([noteQueryResponse()]);
	const firstCtx = makeCtx(firstPage, firstHarness, ["notes"]);
	await collectAllStreams(firstCtx);
	const firstState = firstHarness.protocolMessages.find(
		(m) => m.type === "STATE" && m.stream === "notes",
	);
	assert.ok(firstState && firstState.type === "STATE");

	const changedResponse = noteQueryResponse();
	(
		changedResponse.records[0] as { fields: Record<string, unknown> }
	).fields.TitleEncrypted = { value: b64("Updated title") };

	const secondHarness = makeRecordingEmit(validateRecord);
	const secondPage = makeNotePage([changedResponse]);
	const secondCtx = makeCtx(secondPage, secondHarness, ["notes"], {
		notes: firstState.cursor,
	});
	await collectAllStreams(secondCtx);

	assert.equal(
		secondHarness.emitted.length,
		1,
		"a genuinely changed note must re-emit",
	);
	assert.equal(secondHarness.emitted[0]?.data.title, "Updated title");
});

test("collectAllStreams: paginates notes via continuationMarker", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeNotePage([
		noteQueryResponse({ continuationMarker: "page-2" }),
		{
			records: [
				{
					recordName: "note-2",
					recordType: "Note",
					fields: readableEmptyNoteFields({
						TitleEncrypted: { value: b64("Second note") },
					}),
				},
			],
		},
	]);
	const ctx = makeCtx(page, harness, ["notes"]);

	await collectAllStreams(ctx);

	const ids = harness.emitted.map((r) => r.data.id);
	assert.deepEqual(new Set(ids), new Set(["note-1", "note-2"]));
});

for (const reorderKeys of [false, true]) {
	test(`collectAllStreams: identical overlap with fresh rows follows the continuation (reordered=${reorderKeys})`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const first = noteQueryResponse().records[0];
		assert.ok(first);
		const overlap = reorderKeys ? { fields: Object.fromEntries(Object.entries(first.fields).reverse()), recordType: first.recordType, recordName: first.recordName } : structuredClone(first);
		const fresh = (id: string) => ({ ...structuredClone(first), recordName: id });
		let requests = 0;
		await collectAllStreams(makeCtx(makeFakePage([
			{ stream: "folders", response: folderQueryResponse() },
			{ stream: "notes", response: { records: [first], continuationMarker: "page-2" } },
			{ stream: "notes", response: { records: [overlap, fresh("note-2")], continuationMarker: "page-3" } },
			{ stream: "notes", response: { records: [fresh("note-3")] } },
		], () => { requests += 1; }), harness, ["notes"]));
		assert.equal(requests, 4, "continue past the overlapping page");
		assert.deepEqual(harness.emitted.map(row => row.data.id), ["note-1", "note-2", "note-3"]);
		assert.equal(harness.protocolMessages.some(message => message.type === "SKIP_RESULT"), false);
		assert.ok(harness.protocolMessages.some(message => message.type === "STATE" && message.stream === "notes"));
	});
}

test("collectAllStreams: conflicting overlap salvages its prefix and asks for a rescan", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const first = noteQueryResponse().records[0];
		assert.ok(first);
	const changed = structuredClone(first);
	changed.fields.TitleEncrypted.value = b64("Changed during scan");
	let requests = 0;
	await collectAllStreams(makeCtx(makeFakePage([
		{ stream: "folders", response: folderQueryResponse() },
		{ stream: "notes", response: { records: [first], continuationMarker: "page-2" } },
		{ stream: "notes", response: { records: [changed, { ...structuredClone(first), recordName: "note-2" }], continuationMarker: "page-3" } },
	], () => { requests += 1; }), harness, ["notes"]));
	assert.equal(requests, 3);
	assert.deepEqual(harness.emitted.map(row => row.data.id), ["note-1", "note-2"]);
	const skip = harness.protocolMessages.find(message => message.type === "SKIP_RESULT" && message.stream === "notes");
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.equal(skip.reason, "inventory_not_proven_complete");
	assert.equal(diagnosticField(skip, "source_reason"), "icloud_inventory_changed");
	assert.deepEqual(skip.recovery_hint, { action: "retry_by_runtime", retryable: true });
	assert.equal(harness.protocolMessages.some(message => message.type === "STATE" && message.stream === "notes"), false);
});

for (const repeatedMarker of [false, true]) {
	test(`collectAllStreams: duplicate-only continuation is bounded (repeatedMarker=${repeatedMarker})`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		let requests = 0;
		const first = noteQueryResponse().records[0];
		assert.ok(first);
		await collectAllStreams(makeCtx(makeFakePage([
			{ stream: "folders", response: folderQueryResponse() },
			{ stream: "notes", response: { records: [first], continuationMarker: "page-2" } },
			{ stream: "notes", response: { records: [structuredClone(first)], continuationMarker: repeatedMarker ? "page-2" : "page-3" } },
		], () => { requests += 1; }), harness, ["notes"]));
		assert.equal(requests, 3, "stop before a third notes request");
		const skip = harness.protocolMessages.find(message => message.type === "SKIP_RESULT" && message.stream === "notes");
		assert.ok(skip && skip.type === "SKIP_RESULT");
		assert.equal(diagnosticField(skip, "source_reason"), "icloud_no_progress");
		assert.deepEqual(skip.recovery_hint, { action: "retry_by_runtime", retryable: true });
		assert.equal(harness.protocolMessages.some(message => message.type === "STATE" && message.stream === "notes"), false);
	});
}

test("collectAllStreams: refuses malformed successful envelopes and does not checkpoint them", async () => {
	for (const stream of ["folders", "notes"] as const) {
		for (const malformed of [
			null,
			{},
			{ error: "temporarilyUnavailable" },
			{ records: null },
			{ records: [], continuationMarker: "" },
		]) {
			const harness = makeRecordingEmit(validateRecord);
			const page = makeFakePage(
				stream === "notes"
					? [
							{ stream: "folders", response: { records: [] } },
							{ stream, response: malformed },
						]
					: [{ stream, response: malformed }],
			);
			await collectAllStreams(makeCtx(page, harness, [stream]));
			assert.equal(harness.emitted.length, 0);
			assert.equal(
				harness.protocolMessages.some(
					(message) => message.type === "STATE" && message.stream === stream,
				),
				false,
				`${stream} malformed envelope ${JSON.stringify(malformed)} must not commit state`,
			);
			assert.ok(
				harness.protocolMessages.some(
					(message) =>
						message.type === "SKIP_RESULT" &&
						message.stream === stream &&
						message.reason === "stream_collection_failed" &&
						diagnosticField(message, "source_reason") ===
							"icloud_invalid_query_response",
				),
				"malformed envelopes must leave a durable stream gap",
			);
		}
	}
});

test("collectAllStreams: a failed folder query leaves notes withheld without a folder projection", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeFakePage([
		{
			stream: "folders",
			response: { status: 200, json: { error: "temporarilyUnavailable" } },
		},
		noteQueryResponse(),
	]);
	await collectAllStreams(makeCtx(page, harness, ["folders", "notes"]));
	assert.equal(harness.emitted.length, 0);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "SKIP_RESULT" && message.stream === "folders",
		),
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.stream === "notes" &&
				message.reason === "stream_collection_failed" &&
				diagnosticField(message, "source_reason") === "icloud_omitted_rows" &&
				diagnosticField(message, "dependency_reason") ===
					"icloud_invalid_query_response",
		),
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
	);
});

test("collectAllStreams: a later note-page failure salvages its prefix without pruning prior state", async () => {
	const previous = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([noteQueryResponse()]), previous, ["notes"]),
	);
	const priorState = previous.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "notes",
	);
	assert.ok(priorState && priorState.type === "STATE");
	const harness = makeRecordingEmit(validateRecord);
	const prefix = noteQueryResponse({ continuationMarker: "page-2" });
	(
		prefix.records[0] as { fields: Record<string, unknown> }
	).fields.TitleEncrypted = {
		value: b64("Changed prefix row"),
	};
	const failure = { status: 503, json: null };
	await collectAllStreams(
		makeCtx(
			makeNotePage([
				{ stream: "notes", response: prefix },
				{ stream: "notes", response: failure },
			]),
			harness,
			["notes"],
			{ notes: priorState.cursor },
		),
	);
	assert.equal(
		harness.emitted.length,
		1,
		"a valid changed prefix row is salvaged",
	);
	assert.equal(harness.emitted[0]?.data.title, "Changed prefix row");
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
		"a partial scan leaves the previous cursor intact instead of pruning unseen IDs",
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
		),
	);
});

test("collectAllStreams: repeated continuation markers stop as a gap", async () => {
	const harness = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeNotePage([
				noteQueryResponse({ continuationMarker: "same-page" }),
				noteQueryResponse({ continuationMarker: "same-page" }),
			]),
			harness,
			["notes"],
		),
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "inventory_not_proven_complete" &&
				diagnosticField(message, "source_reason") === "icloud_no_progress",
		),
	);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
		"a repeated page cannot advance or prune the cursor",
	);
});

test("collectAllStreams: note records keep empty title values and reject non-Note rows", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const progress: { intentional_exclusions?: number }[] = [];
	const ctx = makeCtx(
		makeNotePage([
			{
				stream: "notes",
				response: {
					records: [
						{ recordName: "folder-like", recordType: "Folder", fields: {} },
						{
							recordName: "note-empty-title",
							recordType: "Note",
							fields: readableEmptyNoteFields({
								TitleEncrypted: { value: b64("") },
							}),
						},
					],
				},
			},
		]),
		harness,
		["notes"],
	);
	ctx.progress = async (_message, extra) => {
		if (
			extra &&
			"intentional_exclusions" in extra &&
			typeof extra.intentional_exclusions === "number"
		) {
			progress.push({
				intentional_exclusions: extra.intentional_exclusions,
			});
		}
	};
	await collectAllStreams(ctx);
	assert.equal(harness.emitted.length, 1);
	assert.equal(harness.emitted[0]?.data.id, "note-empty-title");
	assert.equal(harness.emitted[0]?.data.title, "");
	assert.deepEqual(progress.at(-1)?.intentional_exclusions, 1);
});

test("collectAllStreams: unknown recordType withholds both streams and preserves seeded state", async () => {
	const previous = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeFakePage([
				{ stream: "folders", response: folderQueryResponse() },
				{ stream: "notes", response: noteQueryResponse() },
			]),
			previous,
			["folders", "notes"],
		),
	);
	const seed = Object.fromEntries(
		previous.protocolMessages
			.filter((message) => message.type === "STATE")
			.map((message) => [message.stream, message.cursor]),
	);
	assert.deepEqual(Object.keys(seed).sort(), ["folders", "notes"]);

	const harness = makeRecordingEmit(validateRecord);
	const ctx = makeCtx(
		makeFakePage([
			{
				stream: "folders",
				response: {
					records: [
						{
							recordName: "folder-unknown-type",
							recordType: "",
							fields: { TitleEncrypted: { value: b64("Work") } },
						},
					],
				},
			},
			{
				stream: "notes",
				response: {
					records: [
						{
							recordName: "note-missing-type",
							fields: readableEmptyNoteFields({
								TitleEncrypted: { value: b64("Unknown type") },
							}),
						},
					],
				},
			},
		]),
		harness,
		["folders", "notes"],
		seed,
	);
	await collectAllStreams(ctx);

	assert.equal(harness.emitted.length, 0);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
		"an unavailable record discriminator must veto both stream checkpoints",
	);
	assert.deepEqual(ctx.state, seed, "prior cursors must remain untouched");
	for (const [stream, reason, shape] of [
		["folders", "malformed_record_type", { type: "string", length: 0 }],
		["notes", "missing_record_type", { type: "missing" }],
	] as const) {
		const skip = harness.protocolMessages.find(
			(message) => message.type === "SKIP_RESULT" && message.stream === stream,
		);
		assert.ok(
			skip && skip.type === "SKIP_RESULT",
			`${stream} must be withheld`,
		);
		assert.equal(skip.reason, "inventory_not_proven_complete");
		// The same unreadable discriminator fails every retry of this revision.
		assert.deepEqual(skip.recovery_hint, {
			action: "not_retriable",
			retryable: false,
		});
		assert.equal(diagnosticField(skip, "source_reason"), "icloud_omitted_rows");
		assert.deepEqual(diagnosticField(skip, "omitted_row_diagnostics"), [
			{
				row_index: 0,
				record_id:
					stream === "folders" ? "folder-unknown-type" : "note-missing-type",
				field_count: 1,
				field_omissions: [{ field: "recordType", reason, source_shape: shape }],
				row_reason: "unavailable_fields",
			},
		]);
	}
});

test("collectAllStreams: sparse CloudKit optional fields emit their defaults and cover the row", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeNotePage([
		{
			records: [
				{
					recordName: "note-sparse-defaults",
					recordType: "Note",
					fields: {
						TitleEncrypted: { value: b64("Sparse note") },
						TextDataEncrypted: { value: "" },
					},
				},
			],
		},
	]);
	await collectAllStreams(makeCtx(page, harness, ["notes"]));

	assert.deepEqual(harness.emitted, [
		{
			stream: "notes",
			data: {
				id: "note-sparse-defaults",
				title: "Sparse note",
				snippet: null,
				folder_id: null,
				folder_name: null,
				is_pinned: false,
				created_at: null,
				modified_at: null,
				has_attachments: false,
				text_content: null,
			},
		},
	]);
	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		"a valid sparse row and verified query end must cover notes",
	);
});

test("collectAllStreams: folder query follows its continuation pages", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const folder = (id: string) => ({
		recordName: id,
		recordType: "Folder",
		fields: { TitleEncrypted: { value: null } },
	});
	await collectAllStreams(
		makeCtx(
			makeFakePage([
				{ records: [folder("folder-1")], continuationMarker: "folders-2" },
				{ records: [folder("folder-2")] },
			]),
			harness,
			["folders"],
		),
	);
	assert.deepEqual(
		new Set(harness.emitted.map((record) => record.data.id)),
		new Set(["folder-1", "folder-2"]),
	);
});

test("collectAllStreams: notes collection loads and projects folder names even when folders are not requested", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const folder = {
		records: [
			{
				recordName: "folder-work",
				recordType: "Folder",
				fields: { TitleEncrypted: { value: b64("Work") } },
			},
		],
	};
	await collectAllStreams(
		makeCtx(makeFakePage([folder, noteQueryResponse()]), harness, ["notes"]),
	);
	assert.deepEqual(
		harness.emitted.map((record) => record.stream),
		["notes"],
	);
	assert.equal(harness.emitted[0]?.data.folder_name, "Work");
});

test("collectAllStreams: unreadable mapped fields are reported and veto both stream checkpoints", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeFakePage([
		{
			stream: "folders",
			response: {
				records: [
					{
						recordName: "folder-unreadable-title",
						recordType: "Folder",
						fields: { TitleEncrypted: { value: 42 } },
					},
					{
						recordName: "folder-invalid-title-encoding",
						recordType: "Folder",
						fields: { TitleEncrypted: { value: "!!!" } },
					},
				],
			},
		},
		{
			stream: "notes",
			response: {
				records: [
					{
						recordName: "note-unreadable-fields",
						recordType: "Note",
						fields: readableEmptyNoteFields({
							TitleEncrypted: { value: "!!!" },
							SnippetEncrypted: {
								type: 42,
								value: b64("synthetic snippet"),
							},
							Folder: { value: { recordName: "folder-unreadable-title" } },
							IsPinned: { value: {} },
							Attachments: { value: "unreadable" },
							CreationDate: {},
							TextDataEncrypted: {
								value: gzipSync(Buffer.from([0x00, 0xff, 0xfe])).toString(
									"base64",
								),
							},
						}),
					},
					{
						recordName: "note-unreadable-folder-reference",
						recordType: "Note",
						fields: readableEmptyNoteFields({
							Folder: { value: { recordName: 42 } },
						}),
					},
				],
			},
		},
	]);
	await collectAllStreams(makeCtx(page, harness, ["folders", "notes"]));
	assert.equal(
		harness.emitted.length,
		0,
		"rows with any unreadable mapped field must be withheld entirely",
	);

	for (const stream of ["folders", "notes"] as const) {
		assert.equal(
			harness.protocolMessages.some(
				(message) => message.type === "STATE" && message.stream === stream,
			),
			false,
			`${stream} unreadable mapped fields must veto STATE`,
		);
		const skip = harness.protocolMessages.find(
			(message) => message.type === "SKIP_RESULT" && message.stream === stream,
		);
		assert.ok(skip && skip.type === "SKIP_RESULT");
		assert.ok(
			Array.isArray(diagnosticField(skip, "field_omissions")),
			`${stream} must report the omitted field names`,
		);
	}
	const noteSkip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(noteSkip && noteSkip.type === "SKIP_RESULT");
	const noteRows = diagnosticField(noteSkip, "omitted_row_diagnostics") as {
		row_index: number;
		field_omissions: { field: string; reason: string; source_shape: unknown }[];
	}[];
	assert.deepEqual(
		noteRows.map((row) => ({
			row_index: row.row_index,
			omissions: row.field_omissions.map(({ field, reason, source_shape }) => ({
				field,
				reason,
				source_shape,
			})),
		})),
		[
			{
				row_index: 0,
				omissions: [
					{
						field: "created_at",
						reason: "malformed_field_wrapper",
						source_shape: { type: "object", keys: [] },
					},
					{
						field: "folder_name",
						reason: "folder_name_unavailable",
						source_shape: { type: "string", length: 23 },
					},
					{
						field: "has_attachments",
						reason: "expected_attachment_list",
						source_shape: { type: "string", length: 10 },
					},
					{
						field: "is_pinned",
						reason: "expected_boolean_flag",
						source_shape: { type: "object", keys: [] },
					},
					{
						field: "snippet",
						reason: "malformed_field_wrapper",
						source_shape: { type: "object", keys: ["type", "value"] },
					},
					{
						field: "text_content",
						reason: "body_protobuf_malformed",
						source_shape: { type: "string", length: 32 },
					},
					{
						field: "title",
						reason: "invalid_base64_text",
						source_shape: { type: "string", length: 3 },
					},
				],
			},
			{
				row_index: 1,
				omissions: [
					{
						field: "folder_id",
						reason: "malformed_folder_reference",
						source_shape: { type: "object", keys: ["recordName"] },
					},
					{
						field: "folder_name",
						reason: "folder_reference_unavailable",
						source_shape: { type: "object", keys: ["recordName"] },
					},
				],
			},
		],
	);
	assert.deepEqual(
		(diagnosticField(noteSkip, "field_omissions") as { field: string }[])
			.map((omission) => omission.field)
			.filter((field, index, fields) => fields.indexOf(field) === index),
		[
			"created_at",
			"folder_id",
			"folder_name",
			"has_attachments",
			"is_pinned",
			"snippet",
			"text_content",
			"title",
		],
	);
});

test("collectAllStreams: absent required title/body fields withhold the note row", async () => {
	const harness = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeNotePage([
				{
					records: [
						{
							recordName: "note-missing-title",
							recordType: "Note",
							fields: { Folder: { value: null } },
						},
					],
				},
			]),
			harness,
			["notes"],
		),
	);
	assert.equal(
		harness.emitted.length,
		0,
		"a row with an unavailable mapped field must be withheld entirely",
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
	);
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.ok(
		(
			diagnosticField(skip, "field_omissions") as {
				field: string;
				reason: string;
			}[]
		).some(
			(omission) =>
				omission.field === "title" && omission.reason === "missing_field",
		),
	);
	const omittedRows = diagnosticField(skip, "omitted_row_diagnostics") as {
		row_index: number;
		field_omissions: { field: string; reason: string; source_shape: unknown }[];
	}[];
	assert.deepEqual(
		omittedRows.map((row) => ({
			row_index: row.row_index,
			omissions: row.field_omissions.map(({ field, reason, source_shape }) => ({
				field,
				reason,
				source_shape,
			})),
		})),
		[
			{
				row_index: 0,
				omissions: [
					{
						field: "text_content",
						reason: "missing_field",
						source_shape: { type: "missing" },
					},
					{
						field: "title",
						reason: "missing_field",
						source_shape: { type: "missing" },
					},
				],
			},
		],
	);
	assert.equal(diagnosticField(skip, "rows_seen"), 1);
	assert.equal(diagnosticField(skip, "source_rows_seen"), 1);
	assert.equal(diagnosticField(skip, "note_rows_seen"), 1);
	assert.equal(diagnosticField(skip, "deleted_note_rows"), 0);
});

test("collectAllStreams: malformed Deleted controls withhold rows and preserve seeded state", async () => {
	const previous = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([noteQueryResponse()]), previous, ["notes"]),
	);
	const previousState = previous.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "notes",
	);
	assert.ok(previousState && previousState.type === "STATE");
	const seed = { notes: previousState.cursor };

	const harness = makeRecordingEmit(validateRecord);
	const malformedNotes = {
		records: [
			{
				recordName: "note-deleted-wrapper-malformed",
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TitleEncrypted: { value: b64("Wrapper malformed") },
					Deleted: {},
				}),
			},
			{
				recordName: "note-deleted-value-malformed",
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TitleEncrypted: { value: b64("Value malformed") },
					Deleted: { value: "bad" },
				}),
			},
		],
	};
	const ctx = makeCtx(makeNotePage([malformedNotes]), harness, ["notes"], seed);
	await collectAllStreams(ctx);

	assert.equal(
		harness.emitted.length,
		0,
		"malformed control rows must not emit",
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
		"an unavailable deletion status must veto notes STATE",
	);
	assert.deepEqual(ctx.state, seed, "the prior cursor must remain untouched");
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.equal(skip.reason, "inventory_not_proven_complete");
	// The same malformed control fails every retry of this revision.
	assert.deepEqual(skip.recovery_hint, {
		action: "not_retriable",
		retryable: false,
	});
	assert.equal(diagnosticField(skip, "source_reason"), "icloud_omitted_rows");
	assert.deepEqual(diagnosticField(skip, "omitted_row_diagnostics"), [
		{
			row_index: 0,
			record_id: "note-deleted-wrapper-malformed",
			field_count: 1,
			field_omissions: [
				{
					field: "deleted",
					reason: "malformed_field_wrapper",
					source_shape: { type: "object", keys: [] },
				},
			],
			row_reason: "unavailable_fields",
		},
		{
			row_index: 1,
			record_id: "note-deleted-value-malformed",
			field_count: 1,
			field_omissions: [
				{
					field: "deleted",
					reason: "expected_deleted_flag",
					source_shape: { type: "string", length: 3 },
				},
			],
			row_reason: "unavailable_fields",
		},
	]);
});

test("collectAllStreams: notes-only folder projection reports unreadable referenced names", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeFakePage([
		{
			stream: "folders",
			response: {
				records: [
					{
						recordName: "folder-projection-unreadable",
						recordType: "Folder",
						fields: { TitleEncrypted: { value: 42 } },
					},
				],
			},
		},
		{
			stream: "notes",
			response: {
				records: [
					{
						recordName: "note-with-unreadable-folder-name",
						recordType: "Note",
						fields: readableEmptyNoteFields({
							Folder: {
								value: { recordName: "folder-projection-unreadable" },
							},
						}),
					},
				],
			},
		},
	]);
	await collectAllStreams(makeCtx(page, harness, ["notes"]));

	assert.equal(
		harness.emitted.length,
		0,
		"an unresolved folder projection makes the whole note row uncovered",
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
	);
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.deepEqual(diagnosticField(skip, "field_omissions"), [
		{
			field: "folder_name",
			reason: "folder_name_unavailable",
			source_shape: {
				type: "string",
				length: "folder-projection-unreadable".length,
			},
		},
	]);
});

test("collectAllStreams: drains notes beyond the old 200-page cap", async () => {
	const pages = Array.from({ length: 201 }, (_, index) => ({
		records: [
			{
				recordName: `note-${index}`,
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TitleEncrypted: { value: b64(`Synthetic ${index}`) },
				}),
			},
		],
		...(index < 200 ? { continuationMarker: `page-${index + 1}` } : {}),
	}));
	const harness = makeRecordingEmit(validateRecord);
	await collectAllStreams(makeCtx(makeNotePage(pages), harness, ["notes"]));
	assert.equal(harness.emitted.length, 201);
	assert.equal(harness.skipped.length, 0);
});

test("collectAllStreams: rejected schema rows produce an omission gap and cannot prune state", async () => {
	const prior = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([noteQueryResponse()]), prior, ["notes"]),
	);
	const priorState = prior.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "notes",
	);
	assert.ok(priorState && priorState.type === "STATE");
	const longTitle = "x".repeat(2001);
	const response = {
		records: [
			{
				recordName: "note-oversized",
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TitleEncrypted: { value: b64(longTitle) },
				}),
			},
		],
	};
	const harness = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([response]), harness, ["notes"], {
			notes: priorState.cursor,
		}),
	);
	assert.equal(harness.emitted.length, 0);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "inventory_not_proven_complete" &&
				diagnosticField(message, "source_reason") === "icloud_omitted_rows",
		),
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
		"discarded rows veto the completion checkpoint",
	);
});

test("collectAllStreams: wrong page cannot start a CloudKit scan", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = makeNotePage([noteQueryResponse()]) as Page & {
		setUrl: (url: string) => void;
	};
	page.setUrl("https://www.icloud.com/mail");
	await assert.rejects(
		collectAllStreams(makeCtx(page, harness, ["notes"])),
		/icloud_wrong_page/,
	);
	assert.equal(harness.protocolMessages.length, 0);
});

test("collectAllStreams: an open note subroute is still the Notes app", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let page: Page & {
		setUrl: (url: string) => void;
	};
	page = makeNotePage([noteQueryResponse()], () => {
		page.setUrl("https://www.icloud.com/notes");
	}) as Page & { setUrl: (url: string) => void };
	page.setUrl("https://www.icloud.com/notes/note/synthetic-note-id");

	await collectAllStreams(makeCtx(page, harness, ["notes"]));

	assert.ok(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		"the open note route should permit collection after the full query completes",
	);
});

test("collectAllStreams: unloaded and blocked pages veto collection", async () => {
	await Promise.all(
		(
			[
				[{ readyState: "loading" }, /icloud_readiness_exhausted/],
				[{ blocked: true }, /icloud_page_blocked/],
			] as const
		).map(async ([readiness, reason]) => {
			const harness = makeRecordingEmit(validateRecord);
			await assert.rejects(
				collectAllStreams(
					makeCtx(makeFakePage([], undefined, readiness), harness, ["notes"]),
				),
				reason,
			);
			assert.equal(harness.protocolMessages.length, 0);
		}),
	);
});

test("collectAllStreams: readiness recovers after load and transient document evaluation failures", async () => {
	const loadingHarness = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeFakePage([folderQueryResponse(), noteQueryResponse()], undefined, {
				readyState: "loading",
				readyStateAfterWait: "complete",
			}),
			loadingHarness,
			["notes"],
		),
	);
	assert.ok(
		loadingHarness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		"a page that finishes loading should proceed to collection",
	);

	let reloads = 0;
	const transientHarness = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeFakePage([folderQueryResponse(), noteQueryResponse()], undefined, {
				failReadinessEvaluations: 1,
				onReload: () => {
					reloads += 1;
				},
				reloadReadyState: "complete",
			}),
			transientHarness,
			["notes"],
		),
	);
	assert.equal(reloads, 1);
	assert.ok(
		transientHarness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		"a stable Notes page after a transient evaluation failure should collect",
	);
});

test("collectAllStreams: readiness exhaustion and navigation away fail closed", async () => {
	let reloads = 0;
	const loadingHarness = makeRecordingEmit(validateRecord);
	await assert.rejects(
		collectAllStreams(
			makeCtx(
				makeFakePage([folderQueryResponse(), noteQueryResponse()], undefined, {
					readyState: "loading",
					onReload: () => {
						reloads += 1;
					},
				}),
				loadingHarness,
				["notes"],
			),
		),
		/icloud_readiness_exhausted/,
	);
	assert.equal(reloads, 2, "only the configured bounded reloads should run");
	assert.equal(loadingHarness.protocolMessages.length, 0);

	let blockedReloads = 0;
	const blockedHarness = makeRecordingEmit(validateRecord);
	await assert.rejects(
		collectAllStreams(
			makeCtx(
				makeFakePage([folderQueryResponse(), noteQueryResponse()], undefined, {
					blocked: true,
					onReload: () => {
						blockedReloads += 1;
					},
				}),
				blockedHarness,
				["notes"],
			),
		),
		/icloud_page_blocked/,
	);
	assert.equal(
		blockedReloads,
		0,
		"blocked pages must never be reloaded past sign-in",
	);
	assert.equal(blockedHarness.protocolMessages.length, 0);

	const navigationHarness = makeRecordingEmit(validateRecord);
	let navigationReloads = 0;
	const navigationPage = makeFakePage(
		[folderQueryResponse(), noteQueryResponse()],
		undefined,
		{
			failReadinessEvaluations: 1,
			onReadinessEvaluationFailure: () => {
				(navigationPage as Page & { setUrl: (url: string) => void }).setUrl(
					"https://www.icloud.com/mail",
				);
			},
			onReload: () => {
				navigationReloads += 1;
			},
		},
	) as Page & { setUrl: (url: string) => void };
	await assert.rejects(
		collectAllStreams(makeCtx(navigationPage, navigationHarness, ["notes"])),
		/icloud_wrong_page/,
	);
	assert.equal(
		navigationReloads,
		0,
		"recovery must not reload after navigation leaves Notes during evaluation",
	);
	assert.equal(navigationHarness.protocolMessages.length, 0);
});

test("collectAllStreams: pending readiness evaluations are bounded and cannot start collection", {
	timeout: 20_000,
}, async () => {
	let validations = 0;
	let queries = 0;
	const finishPendingEvaluations: Array<() => void> = [];
	const harness = makeRecordingEmit(validateRecord);
	await assert.rejects(
		collectAllStreams(
			makeCtx(
				makeFakePage(
					[folderQueryResponse(), noteQueryResponse()],
					() => {
						queries += 1;
					},
					{
						onReadinessEvaluationPending: (resolve) => {
							finishPendingEvaluations.push(resolve);
						},
						onValidate: () => {
							validations += 1;
						},
					},
				),
				harness,
				["notes"],
			),
		),
		/icloud_readiness_exhausted/,
	);
	assert.ok(
		finishPendingEvaluations.length > 0,
		"readiness must start a probe before it can exhaust its budget",
	);
	for (const finish of finishPendingEvaluations) finish();
	assert.equal(validations, 0, "validate must not run after readiness timeout");
	assert.equal(queries, 0, "queries must not run after readiness timeout");
	assert.equal(harness.emitted.length, 0, "no records should be emitted");
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "STATE"),
		false,
		"no stream state should be emitted",
	);
});

for (const locationRead of [1, 2, 3, 4]) {
	test(`collectAllStreams: location read ${locationRead} never settling stays within the readiness deadline`, async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
		const harness = makeRecordingEmit(validateRecord);
		let reads = 0;
		let validations = 0;
		let reloads = 0;
		const page = makeFakePage([], undefined, {
			readyState: "loading",
			onValidate: () => {
				validations += 1;
			},
			onReload: () => {
				reloads += 1;
			},
		});
		const evaluate = page.evaluate.bind(page);
		page.evaluate = ((_fn: unknown, arg: unknown) => {
			if (arg === "icloud-notes-location" && ++reads >= locationRead) {
				return new Promise(() => {});
			}
			return evaluate(_fn as never, arg);
		}) as Page["evaluate"];
		let settled = false;
		const collection = assert
			.rejects(
				collectAllStreams(makeCtx(page, harness, ["notes"])),
				/icloud_readiness_exhausted/,
			)
			.then(() => {
				settled = true;
			});
		for (let elapsed = 0; elapsed <= 20_000 && !settled; elapsed += 1000) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			if (elapsed < 20_000) t.mock.timers.tick(1000);
		}
		assert.equal(
			settled,
			true,
			"location reads must not escape the shared 20 s deadline",
		);
		await collection;
		assert.ok(Date.now() <= 20_000);
		assert.ok(reads >= locationRead);
		assert.equal(validations, 0);
		assert.equal(
			reloads,
			0,
			"an unreadable current route must never be reloaded",
		);
		assert.equal(harness.events.length, 0);
	});

	test(`collectAllStreams: location read ${locationRead} destroyed context recovers safely`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		let reads = 0;
		let reloads = 0;
		const page = makeFakePage([folderQueryResponse()], undefined, {
			...(locationRead === 4
				? { readyState: "loading", readyStateAfterWait: "loading" }
				: {}),
			onReload: () => {
				reloads += 1;
			},
			reloadReadyState: "complete",
		});
		const evaluate = page.evaluate.bind(page);
		let probes = 0;
		page.evaluate = ((fn: unknown, arg: unknown) => {
			if (arg === "icloud-notes-location" && ++reads === locationRead) {
				return Promise.reject(
					new Error(
						"Execution context was destroyed, most likely because of a navigation",
					),
				);
			}
			if (arg === undefined && ++probes > 1) {
				return Promise.resolve({
					href: "https://www.icloud.com/notes",
					readyState: "complete",
					blocked: false,
				});
			}
			return evaluate(fn as never, arg);
		}) as Page["evaluate"];
		await collectAllStreams(makeCtx(page, harness, ["folders"]));
		assert.ok(
			reads > locationRead,
			"the transient location failure must retry",
		);
		assert.equal(reloads, locationRead === 4 ? 0 : 1);
		assert.ok(
			harness.protocolMessages.some((message) => message.type === "STATE"),
		);
	});
}

test("collectAllStreams: location failure followed by navigation away vetoes recovery reload", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let reloads = 0;
	const page = makeFakePage([], undefined, {
		onReload: () => {
			reloads += 1;
		},
	}) as Page & { setUrl: (url: string) => void };
	const evaluate = page.evaluate.bind(page);
	let reads = 0;
	page.evaluate = ((fn: unknown, arg: unknown) => {
		if (arg === "icloud-notes-location" && ++reads === 2) {
			page.setUrl("https://www.icloud.com/mail");
			return Promise.reject(new Error("Execution context was destroyed"));
		}
		return evaluate(fn as never, arg);
	}) as Page["evaluate"];
	await assert.rejects(
		collectAllStreams(makeCtx(page, harness, ["notes"])),
		/icloud_wrong_page/,
	);
	assert.equal(reloads, 0);
	assert.equal(harness.events.length, 0);
});
test("collectAllStreams: navigation change vetoes a terminal query response", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let page!: Page & { setUrl: (url: string) => void };
	page = makeNotePage([noteQueryResponse()], () => {
		page.setUrl("https://www.icloud.com/mail");
	}) as Page & { setUrl: (url: string) => void };
	await collectAllStreams(makeCtx(page, harness, ["notes"]));
	assert.equal(
		harness.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
	);
	assert.ok(
		harness.protocolMessages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "stream_collection_failed" &&
				diagnosticField(message, "source_reason") ===
					"icloud_navigation_changed",
		),
	);
});

test("collectAllStreams: throws when the CloudKit config cannot be resolved (auth not live)", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const page = {
		evaluate: (_fn: unknown, arg: unknown): Promise<unknown> =>
			Promise.resolve(
				arg === "icloud-notes-location"
					? "https://www.icloud.com/notes"
					: arg === undefined
						? {
								href: "https://www.icloud.com/notes",
								readyState: "complete",
								blocked: false,
							}
						: { status: 401, json: null },
			),
		url: () => "https://www.icloud.com/notes",
	} as unknown as Page;
	const ctx = makeCtx(page, harness, ["notes"]);

	await assert.rejects(collectAllStreams(ctx), /icloud_auth_failed/);
});

test("collectAllStreams: an empty stream selection makes no page request", async () => {
	let pageCalls = 0;
	const page = {
		evaluate: () => {
			pageCalls += 1;
			return Promise.resolve(null);
		},
		url: () => {
			pageCalls += 1;
			return "https://www.icloud.com/notes";
		},
	} as unknown as Page;
	const harness = makeRecordingEmit(validateRecord);
	await collectAllStreams(makeCtx(page, harness, []));
	assert.equal(pageCalls, 0);
	assert.deepEqual(harness.protocolMessages, []);
	assert.deepEqual(harness.emitted, []);
});

test("iCloud sign-in keeps one Patchright tab and collection reuses the authenticated page", async () => {
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext();
		await context.route("https://www.icloud.com/**", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: "<!doctype html><title>iCloud fixture</title>",
			}),
		);
		let validateCalls = 0;
		await context.route("https://setup.icloud.com/**", (route) => {
			validateCalls += 1;
			const cors = {
				"access-control-allow-credentials": "true",
				"access-control-allow-origin": "https://www.icloud.com",
			};
			const hasSession = Boolean(
				route
					.request()
					.headers()
					.cookie?.includes("icloud-fixture-session=live"),
			);
			return route.fulfill({
				status: hasSession ? 200 : 401,
				headers: cors,
				contentType: "application/json",
				body: JSON.stringify(hasSession ? VALIDATE_RESPONSE : {}),
			});
		});
		let openedPages = 0;
		context.on("page", () => {
			openedPages += 1;
		});
		const page = (await context.newPage()) as unknown as Page;
		openedPages = 0;
		const completions: string[] = [];
		await ensureICloudNotesSession({
			assist: async () => {
				await page.evaluate(() => {
					document.cookie =
						"icloud-fixture-session=live; domain=.icloud.com; path=/; Secure";
				});
				return "icloud_fixture_handoff";
			},
			completeAssistance: async (_id, status) => {
				completions.push(status);
			},
			capture: null,
			checkpoint: async () => undefined,
			context: context as unknown as EnsureSessionArgs["context"],
			credentials: {},
			onCredentialSubmit: () => undefined,
			page,
			progress: async () => undefined,
			sendInteraction: async () => {
				throw new Error("unexpected manual-action fallback");
			},
		});

		assert.deepEqual(completions, ["resolved"]);
		assert.equal(openedPages, 0);
		assert.equal(context.pages().length, 1);
		assert.equal(new URL(page.url()).origin, "https://www.icloud.com");
		const cloudKitQueries: string[] = [];
		await context.route("https://p00-ckdatabasews.icloud.com/**", (route) => {
			const request = route.request();
			const hasSession = Boolean(
				request.headers().cookie?.includes("icloud-fixture-session=live"),
			);
			const isFolderFeed = request.url().includes("/changes/zone?");
			cloudKitQueries.push(
				`${isFolderFeed ? "folders" : "notes"}:${hasSession ? "session" : "none"}`,
			);
			return route.fulfill({
				status: hasSession ? 200 : 401,
				headers: {
					"access-control-allow-credentials": "true",
					"access-control-allow-origin": "https://www.icloud.com",
				},
				contentType: "application/json",
				body: JSON.stringify(
					isFolderFeed
						? asZoneChanges(folderQueryResponse())
						: noteQueryResponse(),
				),
			});
		});
		const validateCallsBeforeCollection = validateCalls;
		const harness = makeRecordingEmit(validateRecord);
		await collectAllStreams(makeCtx(page, harness, ["notes"]));
		assert.ok(
			validateCalls > validateCallsBeforeCollection,
			"collection resolves CloudKit from the authenticated page",
		);
		assert.deepEqual(
			cloudKitQueries,
			["folders:session", "notes:session"],
			"both CloudKit queries carry the session cookie set during sign-in",
		);
		assert.deepEqual(
			harness.emitted.map((record) => ({
				stream: record.stream,
				id: record.data.id,
				folder_name: record.data.folder_name,
			})),
			[{ stream: "notes", id: "note-1", folder_name: "Work" }],
		);
		assert.ok(
			harness.protocolMessages.some(
				(message) => message.type === "STATE" && message.stream === "notes",
			),
			"the collected notes stream checkpoints",
		);
		assert.equal(context.pages().length, 1);
		await context.close();
	} finally {
		await browser.close();
	}
});

test("collectAllStreams: invalid UTF-8 in a title, snippet or folder name withholds the row and the checkpoint until a repaired retry re-emits it", async () => {
	// "/w==" is valid base64 for the one byte 0xFF, which is not UTF-8.
	const INVALID_UTF8 = "/w==";
	const note = (fields: Record<string, unknown>) => ({
		records: [
			{
				recordName: "note-text",
				recordType: "Note",
				fields: readableEmptyNoteFields(fields),
			},
		],
	});
	const folder = (title: string) => ({
		records: [
			{
				recordName: "folder-text",
				recordType: "Folder",
				fields: { TitleEncrypted: { value: title } },
			},
		],
	});
	const notesPage = (response: unknown) => makeNotePage([response]);
	const foldersPage = (response: unknown) =>
		makeFakePage([{ stream: "folders", response }]);
	const cases = [
		{
			stream: "notes",
			field: "title",
			page: notesPage,
			seed: noteQueryResponse(),
			broken: note({ TitleEncrypted: { value: INVALID_UTF8 } }),
			repaired: note({ TitleEncrypted: { value: b64("Repaired title") } }),
			emitted: { id: "note-text", value: "Repaired title" },
		},
		{
			stream: "notes",
			field: "snippet",
			page: notesPage,
			seed: noteQueryResponse(),
			broken: note({ SnippetEncrypted: { value: INVALID_UTF8 } }),
			repaired: note({ SnippetEncrypted: { value: b64("Repaired snippet") } }),
			emitted: { id: "note-text", value: "Repaired snippet" },
		},
		{
			stream: "folders",
			field: "name",
			page: foldersPage,
			seed: folderQueryResponse(),
			broken: folder(INVALID_UTF8),
			repaired: folder(b64("Repaired folder")),
			emitted: { id: "folder-text", value: "Repaired folder" },
		},
	];
	const stateOf = (harness: ReturnType<typeof makeRecordingEmit>, stream: string) =>
		harness.protocolMessages.find(
			(message) => message.type === "STATE" && message.stream === stream,
		);
	await Promise.all(
		cases.map(async ({ stream, field, page, seed, broken, repaired, emitted }) => {
			const previous = makeRecordingEmit(validateRecord);
			await collectAllStreams(makeCtx(page(seed), previous, [stream]));
			const previousState = stateOf(previous, stream);
			assert.ok(previousState && previousState.type === "STATE", field);
			const seeded = { [stream]: previousState.cursor };

			const failed = makeRecordingEmit(validateRecord);
			const failedCtx = makeCtx(page(broken), failed, [stream], seeded);
			await collectAllStreams(failedCtx);
			assert.equal(failed.emitted.length, 0, `${field}: no row`);
			assert.equal(stateOf(failed, stream), undefined, `${field}: no checkpoint`);
			assert.deepEqual(failedCtx.state, seeded, `${field}: prior cursor kept`);
			const skip = failed.protocolMessages.find(
				(message) => message.type === "SKIP_RESULT" && message.stream === stream,
			);
			assert.ok(skip && skip.type === "SKIP_RESULT", field);
			assert.deepEqual(
				(
					diagnosticField(skip, "field_omissions") as {
						field: string;
						reason: string;
					}[]
				).map((omission) => ({ field: omission.field, reason: omission.reason })),
				[{ field, reason: "invalid_utf8_text" }],
			);

			const retry = makeRecordingEmit(validateRecord);
			await collectAllStreams(makeCtx(page(repaired), retry, [stream], seeded));
			assert.deepEqual(
				retry.emitted.map((record) => ({
					id: record.data.id,
					value: record.data[field],
				})),
				[emitted],
			);
			assert.ok(stateOf(retry, stream), `${field}: repaired retry checkpoints`);
		}),
	);
});

test("collectAllStreams: exact note whitespace checkpoints, forbidden controls retain the prior cursor", async () => {
	const field = (number: number, value: Buffer) => {
		assert.ok(value.length < 128);
		return Buffer.concat([
			Buffer.from([(number << 3) | 2, value.length]),
			value,
		]);
	};
	const sourceText = "Title\n\n• apples\n\t• green\r\n1. milk\n";
	const response = (text: string) => ({
		records: [
			{
				recordName: "note-whitespace",
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TextDataEncrypted: {
						value: gzipSync(
							field(2, field(3, field(2, Buffer.from(text)))),
						).toString("base64"),
					},
				}),
			},
		],
	});
	const valid = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([response(sourceText)]), valid, ["notes"]),
	);
	assert.equal(valid.emitted[0]?.data.text_content, sourceText);
	const state = valid.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "notes",
	);
	assert.ok(state && state.type === "STATE");
	const seed = { notes: state.cursor };
	const invalid = makeRecordingEmit(validateRecord);
	const ctx = makeCtx(
		makeNotePage([response(`${sourceText}\u0000`)]),
		invalid,
		["notes"],
		structuredClone(seed),
	);
	await collectAllStreams(ctx);
	assert.equal(invalid.emitted.length, 0);
	assert.equal(
		invalid.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
	);
	assert.deepEqual(ctx.state, seed);
	const skip = invalid.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.deepEqual(
		(diagnosticField(skip, "field_omissions") as { field: string; reason: string }[])
			.map(({ field, reason }) => ({ field, reason })),
		[{ field: "text_content", reason: "body_text_forbidden_control" }],
	);
});

test("collectAllStreams: an undecodable body withholds the row and the checkpoint until a repaired retry re-emits it", async () => {
	const noteWithBody = (decompressedBody: Buffer) => ({
		records: [
			{
				recordName: "note-body-only",
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TitleEncrypted: { value: b64("Body under repair") },
					TextDataEncrypted: {
						value: gzipSync(decompressedBody).toString("base64"),
					},
				}),
			},
		],
	});
	// note_body 2 -> note_document 3 -> rich_text { text as varint, empty metadata }
	const wrongWireType = Buffer.from([
		0x12, 0x06, 0x1a, 0x04, 0x10, 0x01, 0x1a, 0x00,
	]);
	// Same note: a short run after a long one, in a readable structure.
	// Values stay under 128 bytes, so each length is one varint byte.
	const field = (fieldNumber: number, value: Buffer) => {
		assert.ok(value.length < 0x80);
		return Buffer.concat([
			Buffer.from([(fieldNumber << 3) | 2, value.length]),
			value,
		]);
	};
	const repaired = field(
		2,
		field(
			3,
			Buffer.concat([
				field(2, Buffer.from("First paragraph")),
				field(2, Buffer.from("hi")),
			]),
		),
	);

	const previous = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([noteQueryResponse()]), previous, ["notes"]),
	);
	const previousState = previous.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "notes",
	);
	assert.ok(previousState && previousState.type === "STATE");
	const seed = { notes: previousState.cursor };

	const broken = makeRecordingEmit(validateRecord);
	const brokenCtx = makeCtx(
		makeNotePage([noteWithBody(wrongWireType)]),
		broken,
		["notes"],
		seed,
	);
	await collectAllStreams(brokenCtx);
	assert.equal(broken.emitted.length, 0, "an undecodable body emits no row");
	assert.equal(
		broken.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		false,
		"an undecodable body vetoes the notes checkpoint",
	);
	assert.deepEqual(brokenCtx.state, seed, "the prior cursor stays untouched");
	const skip = broken.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.deepEqual(
		(
			diagnosticField(skip, "field_omissions") as {
				field: string;
				reason: string;
			}[]
		).map(({ field, reason }) => ({ field, reason })),
		[{ field: "text_content", reason: "body_text_wrong_wire_type" }],
	);

	const retry = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(makeNotePage([noteWithBody(repaired)]), retry, ["notes"], seed),
	);
	assert.deepEqual(
		retry.emitted.map((record) => ({
			id: record.data.id,
			text_content: record.data.text_content,
		})),
		[{ id: "note-body-only", text_content: "First paragraph\nhi" }],
	);
	assert.ok(
		retry.protocolMessages.some(
			(message) => message.type === "STATE" && message.stream === "notes",
		),
		"a decodable body lets the notes checkpoint advance",
	);
});

test("collectAllStreams: a permanently malformed note is not retried as the same revision, never checkpoints false coverage, and emits once repaired", async () => {
	// "/w==" is valid base64 for the one byte 0xFF, which is not UTF-8.
	const INVALID_UTF8 = "/w==";
	const good = (title: string) => ({
		recordName: "note-good",
		recordType: "Note",
		fields: readableEmptyNoteFields({ TitleEncrypted: { value: b64(title) } }),
	});
	const bad = (titleValue: string) => ({
		recordName: "note-bad",
		recordType: "Note",
		fields: readableEmptyNoteFields({ TitleEncrypted: { value: titleValue } }),
	});
	const notesStateOf = (harness: ReturnType<typeof makeRecordingEmit>) =>
		harness.protocolMessages.find(
			(message) => message.type === "STATE" && message.stream === "notes",
		);

	const healthy = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeNotePage([{ records: [good("Good v0"), bad(b64("Bad v0"))] }]),
			healthy,
			["notes"],
		),
	);
	const healthyState = notesStateOf(healthy);
	assert.ok(healthyState && healthyState.type === "STATE");
	const seed = { notes: healthyState.cursor };

	// The bad note's bytes stay identical on every run. The healthy note
	// changes on every run.
	for (const revision of ["Good v1", "Good v2", "Good v3"]) {
		const run = makeRecordingEmit(validateRecord);
		const ctx = makeCtx(
			makeNotePage([{ records: [good(revision), bad(INVALID_UTF8)] }]),
			run,
			["notes"],
			structuredClone(seed),
		);
		await collectAllStreams(ctx);

		assert.deepEqual(
			run.emitted.map((record) => ({
				id: record.data.id,
				title: record.data.title,
			})),
			[{ id: "note-good", title: revision }],
			`${revision}: the changed healthy note emits; the malformed note does not`,
		);
		assert.ok(
			!JSON.stringify(run.emitted).includes("�"),
			`${revision}: no replacement-character text`,
		);
		assert.equal(
			notesStateOf(run),
			undefined,
			`${revision}: no checkpoint claims complete inventory`,
		);
		assert.deepEqual(ctx.state, seed, `${revision}: prior cursor kept`);
		const skip = run.protocolMessages.find(
			(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
		);
		assert.ok(skip && skip.type === "SKIP_RESULT", revision);
		assert.deepEqual(
			skip.recovery_hint,
			{ action: "not_retriable", retryable: false },
			`${revision}: an unchanged malformed revision is not offered for automatic retry`,
		);
		assert.deepEqual(
			(
				diagnosticField(skip, "omitted_row_diagnostics") as {
					record_id?: string;
					field_omissions: { field: string; reason: string }[];
				}[]
			).map((row) => ({
				record_id: row.record_id,
				fields: row.field_omissions.map(({ field, reason }) => ({
					field,
					reason,
				})),
			})),
			[
				{
					record_id: "note-bad",
					fields: [{ field: "title", reason: "invalid_utf8_text" }],
				},
			],
			`${revision}: the rejected row is identified by its record id`,
		);
	}

	// The source repairs the bad note: both notes emit and the stream
	// checkpoints, after which the next run is a fixed point.
	const repaired = makeRecordingEmit(validateRecord);
	const repairedCtx = makeCtx(
		makeNotePage([{ records: [good("Good v3"), bad(b64("Bad v1"))] }]),
		repaired,
		["notes"],
		seed,
	);
	await collectAllStreams(repairedCtx);
	assert.deepEqual(
		repaired.emitted
			.map((record) => ({ id: record.data.id, title: record.data.title }))
			.sort((left, right) => String(left.id).localeCompare(String(right.id))),
		[
			{ id: "note-bad", title: "Bad v1" },
			{ id: "note-good", title: "Good v3" },
		],
	);
	const repairedState = notesStateOf(repaired);
	assert.ok(repairedState && repairedState.type === "STATE");
	assert.equal(
		repaired.protocolMessages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);

	const steady = makeRecordingEmit(validateRecord);
	await collectAllStreams(
		makeCtx(
			makeNotePage([{ records: [good("Good v3"), bad(b64("Bad v1"))] }]),
			steady,
			["notes"],
			{ notes: repairedState.cursor },
		),
	);
	assert.equal(steady.emitted.length, 0, "converged: nothing re-emits");
	assert.ok(notesStateOf(steady), "converged: the checkpoint holds");
});

test("collectAllStreams: notes withheld by a transient folders failure keep the folders retry hint", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const ctx = makeCtx(
		makeFakePage([
			{ stream: "folders", response: { status: 503, json: null } },
			{ stream: "notes", response: noteQueryResponse() },
		]),
		harness,
		["notes"],
	);
	await collectAllStreams(ctx);

	assert.equal(harness.emitted.length, 0);
	const skip = harness.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(skip && skip.type === "SKIP_RESULT");
	assert.deepEqual(
		(
			diagnosticField(skip, "field_omissions") as {
				field: string;
				reason: string;
			}[]
		).map(({ field, reason }) => ({ field, reason })),
		[{ field: "folder_name", reason: "folder_projection_incomplete" }],
	);
	assert.deepEqual(
		skip.recovery_hint,
		{ action: "retry_by_runtime", retryable: true },
		"the folders outage is transient, so the notes it withheld stay retryable",
	);
});

for (const phase of ["validate", "query page 2", "location read"] as const) {
	test(`collectAllStreams: a ${phase} that never settles after readiness ends in a bounded failure`, async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
		const harness = makeRecordingEmit(validateRecord);
		const seed = { notes: { fingerprints: { "note-1": "prior" } } };
		let validated = false;
		let notesQueries = 0;
		const page = makeNotePage([
			noteQueryResponse({ continuationMarker: "page-2" }),
			noteQueryResponse(),
		]);
		const evaluate = page.evaluate.bind(page);
		page.evaluate = ((fn: unknown, arg: unknown) => {
			const evalBody = (arg as { evalBody?: { query?: unknown } } | undefined)
				?.evalBody;
			const isNotesQuery =
				evalBody !== undefined &&
				JSON.stringify(evalBody.query).includes('"recents"');
			if (isNotesQuery) notesQueries += 1;
			const pending =
				(phase === "validate" && arg === VALIDATE_URL) ||
				(phase === "query page 2" && isNotesQuery && notesQueries === 2) ||
				(phase === "location read" &&
					validated &&
					arg === "icloud-notes-location");
			if (arg === VALIDATE_URL) validated = true;
			if (pending) return new Promise(() => {});
			return evaluate(fn as never, arg);
		}) as Page["evaluate"];
		const ctx = makeCtx(page, harness, ["notes"], structuredClone(seed));
		const run: { outcome: "pending" | "resolved" | Error } = {
			outcome: "pending",
		};
		const collection = collectAllStreams(ctx).then(
			() => {
				run.outcome = "resolved";
			},
			(error: Error) => {
				run.outcome = error;
			},
		);
		for (let tick = 0; tick < 200 && run.outcome === "pending"; tick += 1) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			t.mock.timers.tick(1000);
		}
		assert.notEqual(run.outcome, "pending", `${phase}: collection settles`);
		await collection;
		assert.equal(
			harness.protocolMessages.some(
				(message) => message.type === "STATE" && message.stream === "notes",
			),
			false,
			`${phase}: no notes checkpoint`,
		);
		assert.deepEqual(ctx.state, seed, `${phase}: prior cursor kept`);
		if (phase === "query page 2") {
			assert.equal(run.outcome, "resolved");
			const skip = harness.protocolMessages.find(
				(message) =>
					message.type === "SKIP_RESULT" && message.stream === "notes",
			);
			assert.ok(skip && skip.type === "SKIP_RESULT");
			assert.equal(diagnosticField(skip, "source_reason"), "icloud_http_error");
			assert.deepEqual(skip.recovery_hint, {
				action: "retry_by_runtime",
				retryable: true,
			});
		} else {
			assert.ok(run.outcome instanceof Error, `${phase}: collection fails`);
			assert.match(run.outcome.message, /icloud_page_unresponsive/);
		}
	});
}

for (const { name, validate, code, retryable } of [
	{
		name: "a network failure",
		validate: () => Promise.resolve({ status: 0, json: null }),
		code: "icloud_http_error",
		retryable: true,
	},
	{
		name: "HTTP 429",
		validate: () => Promise.resolve({ status: 429, json: {} }),
		code: "icloud_rate_limited",
		retryable: true,
	},
	{
		name: "HTTP 503",
		validate: () => Promise.resolve({ status: 503, json: {} }),
		code: "icloud_http_error",
		retryable: true,
	},
	{
		name: "a rejected page call",
		validate: () =>
			Promise.reject(new Error("Execution context was destroyed")),
		code: "icloud_http_error",
		retryable: true,
	},
	{
		name: "HTTP 401",
		validate: () => Promise.resolve({ status: 401, json: {} }),
		code: "icloud_auth_failed",
		retryable: false,
	},
	{
		name: "HTTP 403",
		validate: () => Promise.resolve({ status: 403, json: {} }),
		code: "icloud_auth_failed",
		retryable: false,
	},
	{
		name: "a malformed 200 response",
		validate: () => Promise.resolve({ status: 200, json: { dsInfo: {} } }),
		code: "icloud_invalid_config_response",
		retryable: false,
	},
]) {
	test(`collectAllStreams: a validate that returns ${name} fails with its own cause`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const seed = { notes: { fingerprints: { "note-1": "prior" } } };
		const page = makeNotePage([noteQueryResponse()]);
		const evaluate = page.evaluate.bind(page);
		page.evaluate = ((fn: unknown, arg: unknown) =>
			arg === VALIDATE_URL
				? validate()
				: evaluate(fn as never, arg)) as Page["evaluate"];
		const ctx = makeCtx(
			page,
			harness,
			["profile", "notes"],
			structuredClone(seed),
		);
		await assert.rejects(collectAllStreams(ctx), (error: unknown) => {
			const failure = error as Error & { code?: string; retryable?: boolean };
			assert.equal(failure.code, code, name);
			assert.equal(failure.retryable, retryable, name);
			assert.ok(failure.message.startsWith(`${code}:`), failure.message);
			return true;
		});
		assert.deepEqual(harness.events, [], `${name}: no RECORD or STATE`);
		assert.deepEqual(ctx.state, seed, `${name}: prior cursor kept`);
	});
}

for (const { name, folders, notes, hint, reason } of [
	{
		name: "an unrecognized folders response",
		folders: {},
		notes: [] as unknown[],
		hint: { action: "retry_on_connector_upgrade", retryable: false },
		reason: "icloud_invalid_query_response",
	},
	{
		name: "a folders HTTP 401",
		folders: { status: 401, json: null },
		notes: [] as unknown[],
		hint: { action: "manual_action_required", retryable: false },
		reason: "icloud_auth_failed",
	},
	{
		name: "a folders HTTP 403 and a permanently malformed note",
		folders: { status: 403, json: null },
		notes: [
			{
				recordName: "note-bad",
				recordType: "Note",
				fields: readableEmptyNoteFields({ TitleEncrypted: { value: "/w==" } }),
			},
		],
		hint: { action: "manual_action_required", retryable: false },
		reason: "icloud_auth_failed",
	},
	{
		name: "a folders HTTP 503 and a permanently malformed note",
		folders: { status: 503, json: null },
		notes: [
			{
				recordName: "note-bad",
				recordType: "Note",
				fields: readableEmptyNoteFields({ TitleEncrypted: { value: "/w==" } }),
			},
		],
		hint: { action: "retry_by_runtime", retryable: true },
		reason: "icloud_http_error",
	},
]) {
	test(`collectAllStreams: notes withheld after ${name} follow the folders cause`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const seed = { notes: { fingerprints: { "note-1": "prior" } } };
		const ctx = makeCtx(
			makeFakePage([
				{ stream: "folders", response: folders },
				{
					stream: "notes",
					response: {
						records: [...noteQueryResponse().records, ...notes],
					},
				},
			]),
			harness,
			["notes"],
			structuredClone(seed),
		);
		if (reason === "icloud_auth_failed") {
			// A rejected session is the run's failure, not a withheld stream.
			await assert.rejects(collectAllStreams(ctx), (error: unknown) => {
				const failure = error as Error & { code?: string; retryable?: boolean };
				assert.equal(failure.code, "icloud_auth_failed", name);
				assert.equal(failure.retryable, hint.retryable, name);
				return true;
			});
			assert.equal(harness.emitted.length, 0, name);
			assert.equal(
				harness.protocolMessages.some(
					(message) =>
						message.type === "STATE" || message.type === "SKIP_RESULT",
				),
				false,
				`${name}: no checkpoint and no stream failure`,
			);
			assert.deepEqual(ctx.state, seed, `${name}: prior cursor kept`);
			return;
		}
		await collectAllStreams(ctx);

		assert.equal(harness.emitted.length, 0, name);
		assert.equal(
			harness.protocolMessages.some((message) => message.type === "STATE"),
			false,
			`${name}: no checkpoint`,
		);
		assert.deepEqual(ctx.state, seed, `${name}: prior cursor kept`);
		const skip = harness.protocolMessages.find(
			(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
		);
		assert.ok(skip && skip.type === "SKIP_RESULT", name);
		assert.deepEqual(skip.recovery_hint, hint, name);
		assert.equal(diagnosticField(skip, "dependency_stream"), "folders", name);
		assert.equal(diagnosticField(skip, "dependency_reason"), reason, name);
	});
}

test("collectAllStreams: a query that resolves after its timeout changes nothing, during or after a later collection", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	const seed = { notes: { fingerprints: { "note-1": "prior" } } };
	const late = {
		records: [
			{
				recordName: "note-late",
				recordType: "Note",
				fields: readableEmptyNoteFields({
					TitleEncrypted: { value: b64("Late") },
				}),
			},
		],
	};
	let releaseLate: (value: unknown) => void = () => undefined;
	let notesQueries = 0;
	const page = makeFakePage([]);
	const evaluate = page.evaluate.bind(page);
	page.evaluate = ((fn: unknown, arg: unknown) => {
		const evalBody = (arg as { evalBody?: { query?: unknown } } | undefined)
			?.evalBody;
		if (evalBody === undefined) return evaluate(fn as never, arg);
		if (evalBody.query === undefined) {
			return Promise.resolve({
				status: 200,
				json: asZoneChanges(folderQueryResponse()),
			});
		}
		notesQueries += 1;
		if (notesQueries === 1) {
			return Promise.resolve({
				status: 200,
				json: noteQueryResponse({ continuationMarker: "page-2" }),
			});
		}
		if (notesQueries === 2) {
			return new Promise((resolve) => {
				releaseLate = resolve;
			});
		}
		return Promise.resolve({ status: 200, json: noteQueryResponse() });
	}) as Page["evaluate"];
	const settle = async (collection: Promise<void>) => {
		let done = false;
		const tracked = collection.then(() => {
			done = true;
		});
		for (let tick = 0; tick < 200 && !done; tick += 1) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			t.mock.timers.tick(1000);
		}
		assert.equal(done, true, "collection settles");
		await tracked;
	};

	const timedOut = makeRecordingEmit(validateRecord);
	const timedOutCtx = makeCtx(page, timedOut, ["notes"], structuredClone(seed));
	await settle(collectAllStreams(timedOutCtx));
	const timedOutSkip = timedOut.protocolMessages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "notes",
	);
	assert.ok(timedOutSkip && timedOutSkip.type === "SKIP_RESULT");
	assert.deepEqual(timedOutSkip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});

	const later = makeRecordingEmit(validateRecord);
	const laterCtx = makeCtx(page, later, ["notes"], structuredClone(seed));
	await settle(collectAllStreams(laterCtx));
	const timedOutEvents = structuredClone(timedOut.events);
	const laterEvents = structuredClone(later.events);

	releaseLate({ status: 200, json: late });
	for (let turn = 0; turn < 5; turn += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}

	assert.deepEqual(
		timedOut.events,
		timedOutEvents,
		"no late message in the timed-out run",
	);
	assert.deepEqual(
		later.events,
		laterEvents,
		"no late message in the later run",
	);
	assert.equal(
		[...timedOut.emitted, ...later.emitted].some(
			(record) => record.data.id === "note-late",
		),
		false,
	);
	assert.deepEqual(timedOutCtx.state, seed, "timed-out run state unchanged");
	assert.deepEqual(laterCtx.state, seed, "later run state unchanged");
	assert.equal(notesQueries, 3);
});

// A failed CloudKit read is not an unproven enumeration (Collection Profile
// 5.5): a rejected session ends the run as the config step does, and any
// other failed read goes through reportStreamFailure with the connector's
// own hint and diagnostics. Only a stalled continuation or rows that could
// not be read or kept keep `inventory_not_proven_complete`.
function withStreamFailureSpy(ctx: BrowserCollectContext): {
	ctx: BrowserCollectContext;
	reports: Array<{ stream: string; message: string; options: unknown }>;
} {
	const reports: Array<{ stream: string; message: string; options: unknown }> =
		[];
	return {
		ctx: {
			...ctx,
			reportStreamFailure: (stream, message, options) => {
				reports.push({ stream, message, options });
				return Promise.resolve();
			},
		},
		reports,
	};
}

for (const status of [401, 403]) {
	test(`collectAllStreams: a notes query HTTP ${String(status)} ends the run as icloud_auth_failed, not a stream failure`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const seed = { notes: { fingerprints: { "note-1": "prior" } } };
		const { ctx, reports } = withStreamFailureSpy(
			makeCtx(
				makeFakePage([
					{ stream: "folders", response: folderQueryResponse() },
					{ stream: "notes", response: { status, json: null } },
				]),
				harness,
				["profile", "notes"],
				structuredClone(seed),
			),
		);
		await assert.rejects(collectAllStreams(ctx), (error: unknown) => {
			const failure = error as Error & { code?: string; retryable?: boolean; recoveryHint?: unknown };
			assert.equal(failure.code, "icloud_auth_failed");
			assert.deepEqual(failure.recoveryHint, { action: "manual_action_required", retryable: false });
			assert.equal(failure.retryable, false);
			assert.equal(
				failure.message,
				`icloud_auth_failed: iCloud Notes notes query did not return a valid page (HTTP ${String(status)}); the stream was not checkpointed.`,
			);
			return true;
		});
		assert.deepEqual(reports, [], "no certified stream failure");
		assert.deepEqual(
			harness.protocolMessages
				.filter((message) => message.type === "SKIP_RESULT")
				.map((message) => message.type === "SKIP_RESULT" && message.reason),
			[],
			"no unproven-enumeration SKIP_RESULT",
		);
		assert.deepEqual(ctx.state.notes, seed.notes, "prior cursor kept");
	});
}

test("collectAllStreams: notes withheld after a folders HTTP 401 end the run as icloud_auth_failed", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const { ctx, reports } = withStreamFailureSpy(
		makeCtx(
			makeFakePage([
				{ stream: "folders", response: { status: 401, json: null } },
				{ stream: "notes", response: noteQueryResponse() },
			]),
			harness,
			["notes"],
		),
	);
	await assert.rejects(collectAllStreams(ctx), (error: unknown) => {
		const failure = error as Error & { code?: string; retryable?: boolean };
		assert.equal(failure.code, "icloud_auth_failed");
		assert.equal(failure.retryable, false);
		assert.equal(
			failure.message,
			"icloud_auth_failed: iCloud Notes folders query did not return a valid page (HTTP 401); the stream was not checkpointed.",
		);
		return true;
	});
	assert.deepEqual(reports, []);
	assert.equal(
		harness.protocolMessages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);
});

for (const { name, response, reason, hint } of [
	{
		name: "HTTP 429",
		response: { status: 429, json: null },
		reason: "icloud_rate_limited",
		hint: { action: "retry_by_runtime", retryable: true },
	},
	{
		name: "HTTP 503",
		response: { status: 503, json: null },
		reason: "icloud_http_error",
		hint: { action: "retry_by_runtime", retryable: true },
	},
	{
		name: "HTTP 404",
		response: { status: 404, json: null },
		reason: "icloud_http_error",
		hint: { action: "retry_on_connector_upgrade", retryable: false },
	},
	{
		name: "an unrecognized 200 body",
		response: { status: 200, json: { unexpected: true } },
		reason: "icloud_invalid_query_response",
		hint: { action: "retry_on_connector_upgrade", retryable: false },
	},
]) {
	test(`collectAllStreams: a notes query with ${name} is a reported stream failure with the connector's hint`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const { ctx, reports } = withStreamFailureSpy(
			makeCtx(
				makeFakePage([
					{ stream: "folders", response: folderQueryResponse() },
					{ stream: "notes", response },
				]),
				harness,
				["notes"],
			),
		);
		await collectAllStreams(ctx);
		const status = response.status === 200 ? 200 : response.status;
		assert.deepEqual(reports, [
			{
				stream: "notes",
				message: `iCloud Notes notes query did not return a valid page (HTTP ${String(status)}); the stream was not checkpointed.`,
				options: {
					recoveryHint: hint,
					diagnostics: {
						source_reason: reason,
						page_count: 1,
						rows_seen: 0,
						source_rows_seen: 0,
						note_rows_seen: 0,
						deleted_note_rows: 0,
						intentional_exclusions: 0,
					},
				},
			},
		]);
		assert.equal(
			harness.protocolMessages.some(
				(message) =>
					message.type === "SKIP_RESULT" &&
					message.reason === "inventory_not_proven_complete",
			),
			false,
			"a failed read is not an unproven enumeration",
		);
	});
}

// Exercise the production notes -> folders dependency cause through collect(),
// including both runtime reporting and the standalone SKIP_RESULT fallback.
for (const fixture of [
	{ name: "transient", folders: { status: 503, json: null }, action: "retry_by_runtime", retryable: true, reason: "icloud_http_error" },
	{ name: "auth rejected", folders: { status: 401, json: null }, action: "manual_action_required", retryable: false, reason: "icloud_auth_failed" },
	{ name: "unrecognized response", folders: {}, action: "retry_on_connector_upgrade", retryable: false, reason: "icloud_invalid_query_response" },
	{
		name: "unrepresentable folder",
		folders: { records: [{ recordName: "folder-work", recordType: "Folder", fields: { TitleEncrypted: { value: "/w==" } } }] },
		action: "not_retriable", retryable: false, reason: "icloud_omitted_rows",
	},
]) {
	for (const runtimeReports of [false, true]) {
		test(`collectAllStreams: nested ${fixture.name} cause preserves recovery with runtime reports ${runtimeReports}`, async () => {
			const harness = makeRecordingEmit(validateRecord);
			const seed = { notes: { fingerprints: { "note-1": "prior" } } };
			const base = makeCtx(makeFakePage([
				{ stream: "folders", response: fixture.folders },
				{ stream: "notes", response: noteQueryResponse() },
			]), harness, ["notes"], structuredClone(seed));
			const spy = withStreamFailureSpy(base);
			const ctx = runtimeReports ? spy.ctx : base;
			const hint = { action: fixture.action, retryable: fixture.retryable };
			if (fixture.reason === "icloud_auth_failed") {
				await assert.rejects(collectAllStreams(ctx), (error: unknown) => {
					const failure = error as Error & { code: string; retryable: boolean; recoveryHint: unknown };
					assert.equal(failure.code, "icloud_auth_failed");
					assert.equal(failure.retryable, false);
					assert.deepEqual(failure.recoveryHint, hint);
					return true;
				});
				assert.equal(spy.reports.length, 0);
				assert.equal(harness.protocolMessages.some((message) => message.type === "SKIP_RESULT"), false);
			} else {
				await collectAllStreams(ctx);
				if (runtimeReports && fixture.reason !== "icloud_omitted_rows") {
					assert.equal(spy.reports.length, 1);
					const [report] = spy.reports;
					assert.ok(report);
					assert.equal(report.stream, "notes");
					const options = report.options as { recoveryHint: unknown; diagnostics: Record<string, unknown> };
					assert.deepEqual(options.recoveryHint, hint);
					assert.equal(options.diagnostics.dependency_stream, "folders");
					assert.equal(options.diagnostics.dependency_reason, fixture.reason);
					assert.equal(harness.protocolMessages.some((message) => message.type === "SKIP_RESULT"), false);
				} else {
					assert.equal(spy.reports.length, 0);
					const skips = harness.protocolMessages.filter((message) => message.type === "SKIP_RESULT");
					assert.equal(skips.length, 1);
					const [skip] = skips;
					assert.ok(skip);
					assert.equal(skip.stream, "notes");
					assert.equal(skip.reason, fixture.reason === "icloud_omitted_rows" ? "inventory_not_proven_complete" : "stream_collection_failed");
					assert.deepEqual(skip.recovery_hint, hint);
					assert.equal(diagnosticField(skip, "dependency_stream"), "folders");
					assert.equal(diagnosticField(skip, "dependency_reason"), fixture.reason);
				}
			}
			assert.deepEqual(harness.emitted, []);
			assert.equal(harness.protocolMessages.some((message) => message.type === "STATE"), false);
			assert.deepEqual(ctx.state, seed);

			const repaired = makeRecordingEmit(validateRecord);
			await collectAllStreams(makeCtx(makeFakePage([
				{ stream: "folders", response: folderQueryResponse() },
				{ stream: "notes", response: noteQueryResponse() },
			]), repaired, ["notes"], structuredClone(seed)));
			assert.equal(repaired.emitted.length, 1);
			const [emitted] = repaired.emitted;
			assert.ok(emitted);
			assert.equal(emitted.data.folder_name, "Work");
			assert.ok(repaired.protocolMessages.some((message) => message.type === "STATE" && message.stream === "notes"));
		});
	}
}

// ─── Folders inside folders, and deletions ───────────────────────────────

/** As `validateRecord`, but keeps a deletion as the runtime does. The runtime
 *  sends it as `op: "delete"` with the id only. */
const acceptDeletions: typeof validateRecord = (stream, data) =>
	isICloudNotesTombstone(stream, data)
		? { ok: true, data }
		: validateRecord(stream, data);

const listedNote = (recordName: string, fields: Record<string, unknown> = {}) => ({
	recordName,
	recordType: "Note",
	fields: readableEmptyNoteFields(fields),
});
const listedFolder = (recordName: string, title: string) => ({
	recordName,
	recordType: "Folder",
	fields: { TitleEncrypted: { value: b64(title) } },
});

async function syncOnce(
	folders: unknown[],
	notes: unknown[],
	state: Record<string, unknown> = {},
	options: {
		onLookup?: (ids: string[]) => { status: number; json: unknown };
		sendsDeletes?: boolean;
	} = {},
) {
	const harness = makeRecordingEmit(acceptDeletions);
	const page = makeFakePage(
		[
			...folders.map((response) => ({ stream: "folders", response })),
			...notes.map((response) => ({ stream: "notes", response })),
		],
		undefined,
		options.onLookup === undefined ? {} : { onLookup: options.onLookup },
	);
	await collectAllStreams(
		makeCtx(page, harness, ["folders", "notes"], state),
		options.sendsDeletes === undefined
			? {}
			: { sendsDeletes: options.sendsDeletes },
	);
	assert.deepEqual(harness.skipped, []);
	const nextState: Record<string, unknown> = {};
	for (const message of harness.protocolMessages) {
		if (message.type === "STATE") nextState[message.stream] = message.cursor;
	}
	return {
		sent: harness.emitted.map(
			({ stream, data }): Record<string, unknown> => ({ ...data, stream }),
		),
		deleted: harness.emitted
			.filter(({ data }) => data.deleted === true)
			.map(({ stream, data }) => `${stream}/${String(data.id)}`),
		skips: harness.protocolMessages.filter(
			(message) => message.type === "SKIP_RESULT",
		),
		state: nextState,
	};
}

test("a note in a folder inside another folder arrives with that folder's name", async () => {
	const run = await syncOnce(
		[
			{
				records: [listedFolder("folder-clients", "Clients")],
				continuationMarker: "feed-2",
			},
			// The feed filters by type after it cuts a page, so a page can be empty.
			{ records: [], continuationMarker: "feed-3" },
			{ records: [listedFolder("folder-work", "Work")] },
		],
		[
			{
				records: [
					listedNote("note-nested", {
						Folder: { value: { recordName: "folder-clients" } },
					}),
				],
			},
		],
	);
	const note = run.sent.find(({ stream }) => stream === "notes");
	assert.equal(note?.id, "note-nested");
	assert.equal(note?.folder_name, "Clients");
	assert.deepEqual(run.skips, []);
	assert.deepEqual(Object.keys(run.state).sort(), ["folders", "notes"]);
});

test("a note whose folder iCloud does not list arrives without a folder name", async () => {
	const run = await syncOnce(
		[{ records: [listedFolder("folder-work", "Work")] }],
		[
			{
				records: [
					listedNote("note-1", {
						Folder: { value: { recordName: "folder-unlisted" } },
					}),
				],
			},
		],
	);
	const note = run.sent.find(({ stream }) => stream === "notes");
	assert.equal(note?.folder_id, "folder-unlisted");
	assert.equal(note?.folder_name, null);
	assert.deepEqual(run.skips, []);
	assert.ok(run.state.notes, "the notes position is saved");
});

for (const [name, row] of [
	["marked deleted", listedNote("note-2", { Deleted: { value: 1 } })],
	["a deletion marker without a type", { recordName: "note-2", deleted: true }],
] as const) {
	test(`a stored note that iCloud lists as ${name} is deleted once`, async () => {
		const folders = [{ records: [listedFolder("folder-work", "Work")] }];
		const first = await syncOnce(folders, [
			{ records: [listedNote("note-1"), listedNote("note-2")] },
		]);
		const after = [{ records: [listedNote("note-1"), row] }];
		const second = await syncOnce(folders, after, first.state);
		assert.deepEqual(second.deleted, ["notes/note-2"]);
		assert.equal(second.sent.length, 1);
		const third = await syncOnce(folders, after, second.state);
		assert.deepEqual(third.sent, [], "the deletion is not repeated");
		const restored = await syncOnce(
			folders,
			[{ records: [listedNote("note-1"), listedNote("note-2")] }],
			third.state,
		);
		assert.deepEqual(
			restored.sent.map(({ id }) => id),
			["note-2"],
			"a restored note is sent again",
		);
	});
}

test("a note deleted before this version is deleted at the next sync", async () => {
	// The earlier version dropped a deleted note's id from the saved position.
	const run = await syncOnce(
		[{ records: [] }],
		[{ records: [listedNote("note-old", { Deleted: { value: 1 } })] }],
		{ notes: { fingerprints: {} } },
	);
	assert.deepEqual(run.deleted, ["notes/note-old"]);
});

test("a stored note or folder that is no longer listed is deleted only when iCloud confirms it", async () => {
	const first = await syncOnce(
		[{ records: [listedFolder("folder-a", "A"), listedFolder("folder-b", "B")] }],
		[
			{
				records: [
					listedNote("note-kept"),
					listedNote("note-gone"),
					listedNote("note-marked"),
					listedNote("note-unlisted"),
				],
			},
		],
	);
	const folders = [{ records: [listedFolder("folder-a", "A")] }];
	const notes = [{ records: [listedNote("note-kept")] }];
	const asked: string[][] = [];
	const answers: Record<string, unknown> = {
		"folder-b": { recordName: "folder-b", deleted: true },
		"note-gone": { recordName: "note-gone", serverErrorCode: "NOT_FOUND" },
		"note-marked": listedNote("note-marked", { Deleted: { value: 1 } }),
		"note-unlisted": listedNote("note-unlisted"),
	};
	const second = await syncOnce(folders, notes, first.state, {
		onLookup: (ids) => {
			asked.push(ids);
			return { status: 200, json: { records: ids.map((id) => answers[id]) } };
		},
	});
	assert.deepEqual(asked, [
		["folder-b"],
		["note-gone", "note-marked", "note-unlisted"],
	]);
	assert.deepEqual(second.deleted, [
		"folders/folder-b",
		"notes/note-gone",
		"notes/note-marked",
	]);
	assert.equal(second.sent.length, 3, "nothing else is sent");

	const failed = await syncOnce(folders, notes, first.state, {
		onLookup: () => ({ status: 503, json: null }),
	});
	assert.deepEqual(failed.deleted, [], "no answer deletes nothing");
	assert.ok(failed.state.notes, "and does not hold back the position");
	const retried = await syncOnce(folders, notes, failed.state);
	assert.deepEqual(retried.deleted.sort(), [
		"folders/folder-b",
		"notes/note-gone",
		"notes/note-marked",
		"notes/note-unlisted",
	]);
});

for (const [name, savedBy] of [
	["another Apple account", "67890"],
	["an earlier version, which did not note the account", undefined],
] as const) {
	test(`nothing is deleted for being missing when the position was saved by ${name}`, async () => {
		const first = await syncOnce(
			[{ records: [listedFolder("folder-a", "A")] }],
			[{ records: [listedNote("note-1"), listedNote("note-2")] }],
		);
		const saved = Object.fromEntries(
			Object.entries(first.state).map(([stream, cursor]) => [
				stream,
				{ ...(cursor as object), dsid: savedBy },
			]),
		);
		// CloudKit answers NOT_FOUND for the rows of any other account.
		const notFound = {
			onLookup: (ids: string[]) => ({
				status: 200,
				json: {
					records: ids.map((recordName) => ({
						recordName,
						serverErrorCode: "NOT_FOUND",
					})),
				},
			}),
		};
		const folders = [{ records: [listedFolder("folder-x", "X")] }];
		const second = await syncOnce(
			folders,
			[{ records: [listedNote("note-3"), listedNote("note-4")] }],
			saved,
			notFound,
		);
		assert.deepEqual(second.deleted, []);
		assert.equal(second.sent.length, 3, "this account's rows arrive");
		const third = await syncOnce(
			folders,
			[{ records: [listedNote("note-3")] }],
			second.state,
			notFound,
		);
		assert.deepEqual(
			third.deleted,
			["notes/note-4"],
			"only a row that this account listed before is deleted",
		);
	});
}

test("a partial notes listing deletes nothing that is only missing", async () => {
	const lookups: string[][] = [];
	const first = await syncOnce(
		[{ records: [] }],
		[{ records: [listedNote("note-1"), listedNote("note-2")] }],
	);
	const run = await syncOnce(
		[{ records: [] }],
		[
			{ records: [listedNote("note-1")], continuationMarker: "page-2" },
			{ status: 503, json: null },
		],
		first.state,
		{
			onLookup: (ids) => {
				lookups.push(ids);
				return {
					status: 200,
					json: {
						records: ids.map((recordName) => ({
							recordName,
							serverErrorCode: "NOT_FOUND",
						})),
					},
				};
			},
		},
	);
	assert.deepEqual(lookups, [], "a partial listing asks for no lookup");
	assert.deepEqual(run.deleted, []);
	assert.equal(run.state.notes, undefined);
});

for (const [name, notes] of [
	[
		"the next page fails",
		(row: unknown) => [
			{ records: [listedNote("note-1"), row], continuationMarker: "page-2" },
			{ status: 503, json: null },
		],
	],
	[
		"another note cannot be read",
		(row: unknown) => [
			{ records: [listedNote("note-1"), row, listedNote("note-3", { TitleEncrypted: { value: "/w==" } })] },
		],
	],
] as const) {
	test(`a note deleted while ${name} is deleted later, and returns when it is restored`, async () => {
		const folders = [{ records: [] }];
		const both = [{ records: [listedNote("note-1"), listedNote("note-2")] }];
		const gone = listedNote("note-2", { Deleted: { value: 1 } });
		const stored = new Set<string>();
		let state: Record<string, unknown> = {};
		const sync = async (page: unknown[]) => {
			const run = await syncOnce(folders, page, state);
			for (const row of run.sent)
				if (row.stream === "notes") {
					if (row.deleted === true) stored.delete(String(row.id));
					else stored.add(String(row.id));
				}
			// As DataConnect: a stream without a new position keeps the old one.
			state = { ...state, ...run.state };
		};
		await sync(both);
		await sync(notes(gone));
		await sync(both);
		assert.deepEqual([...stored].sort(), ["note-1", "note-2"], "restored");
		await sync(notes(gone));
		await sync([{ records: [listedNote("note-1"), gone] }]);
		assert.deepEqual([...stored], ["note-1"], "deleted");
		await sync(both);
		assert.deepEqual([...stored].sort(), ["note-1", "note-2"], "returned");
	});
}

test("a sync that stops anywhere while it deletes loses no other note, and the next one finishes", async () => {
	const folders = [{ records: [] }];
	const title = (text: string) => ({ TitleEncrypted: { value: b64(text) } });
	const first = await syncOnce(folders, [
		{ records: [listedNote("note-1"), listedNote("note-2"), listedNote("note-3", title("Old"))] },
	]);
	const after = [
		{
			records: [
				listedNote("note-1"),
				listedNote("note-2", { Deleted: { value: 1 } }),
				listedNote("note-3", title("New")),
				listedNote("note-4"),
			],
		},
	];
	const apply = (stored: Map<string, unknown>, rows: Record<string, unknown>[]) => {
		for (const row of rows) {
			if (row.stream !== "notes") continue;
			if (row.deleted === true) stored.delete(String(row.id));
			else stored.set(String(row.id), row.title);
		}
	};
	const { sent, deleted } = await syncOnce(folders, after, first.state);
	assert.deepEqual(deleted, ["notes/note-2"]);
	assert.equal(sent.at(-1)?.id, "note-2", "the delete comes last");
	// A stopped sync saves no position, so the next one starts from the old one.
	const again = await syncOnce(folders, after, first.state);

	for (let stop = 0; stop <= sent.length; stop += 1) {
		const stored = new Map<string, unknown>();
		apply(stored, first.sent);
		apply(stored, sent.slice(0, stop));
		assert.ok(stored.has("note-1") && stored.has("note-3"), `stopped after ${stop}`);
		apply(stored, again.sent);
		assert.deepEqual([...stored.keys()].sort(), ["note-1", "note-3", "note-4"]);
		assert.equal(stored.get("note-3"), "New");
	}
});

test("a folder deleted while another cannot be read returns when it is restored", async () => {
	const work = listedFolder("folder-work", "Work");
	const gone = { ...work, fields: { ...work.fields, Deleted: { value: 1 } } };
	const broken = { recordName: "folder-x", recordType: "Folder", fields: { TitleEncrypted: { value: "/w==" } } };
	const first = await syncOnce([{ records: [work] }], [{ records: [] }]);
	const second = await syncOnce(
		[{ records: [gone, broken] }],
		[{ records: [] }],
		first.state,
	);
	assert.deepEqual(second.deleted, [], "no delete without a saved position");
	assert.equal(second.state.folders, undefined);
	const third = await syncOnce(
		[{ records: [gone] }],
		[{ records: [] }],
		first.state,
	);
	assert.deepEqual(third.deleted, ["folders/folder-work"]);
	const restored = await syncOnce(
		[{ records: [work] }],
		[{ records: [] }],
		third.state,
	);
	assert.deepEqual(
		restored.sent.map(({ id }) => id),
		["folder-work"],
	);
});

test("a deletion marker without a type deletes only a folder that was stored", async () => {
	const first = await syncOnce(
		[{ records: [listedFolder("folder-a", "A"), listedFolder("folder-b", "B")] }],
		[{ records: [] }],
	);
	const run = await syncOnce(
		[
			{
				records: [
					listedFolder("folder-a", "A"),
					{ recordName: "folder-b", deleted: true },
					{ recordName: "note-9", deleted: true },
				],
			},
		],
		[{ records: [] }],
		first.state,
	);
	assert.deepEqual(run.deleted, ["folders/folder-b"]);
	assert.deepEqual(run.skips, []);
	assert.ok(run.state.folders);
});

test("a host that cannot take deletions keeps the ids for later", async () => {
	const folders = [{ records: [listedFolder("folder-work", "Work")] }];
	const first = await syncOnce(folders, [
		{ records: [listedNote("note-1"), listedNote("note-2"), listedNote("note-3")] },
	]);
	const after = [
		{ records: [listedNote("note-1"), listedNote("note-2", { Deleted: { value: 1 } })] },
	];
	const phone = await syncOnce(folders, after, first.state, {
		sendsDeletes: false,
		onLookup: () => assert.fail("no lookup without deletions"),
	});
	assert.deepEqual(phone.sent, []);
	assert.deepEqual(phone.state.notes, first.state.notes);
	const desktop = await syncOnce(folders, after, phone.state);
	assert.deepEqual(desktop.deleted, ["notes/note-2", "notes/note-3"]);
});

for (const [code, sourceReason] of [
	["THROTTLED", "icloud_rate_limited"],
	["TRY_AGAIN_LATER", "icloud_http_error"],
	["ZONE_NOT_FOUND", "icloud_http_error"],
] as const) {
	test(`a folder feed that answers ${code} inside HTTP 200 is not an empty folder list`, async () => {
		const run = await syncOnce(
			[
				{
					zones: [
						{ zoneID: { zoneName: "Notes" }, serverErrorCode: code, reason: "x" },
					],
				},
			],
			[{ records: [] }],
			{ folders: { fingerprints: { "folder-work": "prior" } } },
		);
		assert.equal(run.state.folders, undefined);
		assert.deepEqual(run.deleted, []);
		const skip = run.skips.find(({ stream }) => stream === "folders");
		assert.ok(skip);
		assert.equal(diagnosticField(skip, "source_reason"), sourceReason);
	});
}

test("explicit full refresh replays all complete iCloud Notes snapshot streams", async () => {
	const streams=["profile","folders","notes"];
	const run=async (state:Record<string,unknown>={},mode?:"full_refresh")=>{
		const harness=makeRecordingEmit(validateRecord);
		const ctx=makeCtx(makeFakePage([folderQueryResponse(),noteQueryResponse()]),harness,streams,state);
		await collectAllStreams({...ctx,...(mode?{collectionMode:mode}:{})});
		return harness;
	};
	const first=await run();
	assert.equal(first.emitted.length,3);
	const state=Object.fromEntries(first.protocolMessages.flatMap(m=>m.type==="STATE"?[[m.stream,m.cursor]]:[]));
	assert.deepEqual((await run(state)).emitted,[]);
	assert.deepEqual((await run(state,"full_refresh")).emitted,first.emitted);
});
