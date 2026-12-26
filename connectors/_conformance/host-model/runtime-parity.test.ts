// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `runOnce` calls a connector's collect function without its runtime. This
 * runs one connector both ways and compares every message and the end.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type EmittedMessage,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../../packages/polyfill-connectors/src/test-harness.ts";
import { desktop, server } from "./hosts.ts";
import { collect, wiring } from "./parity-connector.ts";
import { runOnce } from "./run-syncs.ts";

const FIRST_SYNC = "what the connector is given on the first sync";
const CASES: Record<
	string,
	{ name: string; time_range?: { until: string } }[]
> = {
	[FIRST_SYNC]: [{ name: "given" }],
	"a deletion, a refused record and an unrequested one": [{ name: "plain" }],
	"what the connector is given": [{ name: "given" }],
	"a record that replaces another": [{ name: "replacing" }],
	"a stream reported as failed": [{ name: "failing" }, { name: "plain" }],
	"an unproven list": [{ name: "unproven" }, { name: "plain" }],
	"a thrown failure": [{ name: "plain" }, { name: "throwing" }],
	"a stream reported as failed, then a thrown failure": [
		{ name: "failing" },
		{ name: "throwing" },
	],
	"items that were not read": [{ name: "unread" }],
	"a time range that withholds a record": [
		{ name: "plain", time_range: { until: "2026-02-01T00:00:00Z" } },
	],
};
const gap: DetailGapStartEntry = {
	gap_id: "gap-1",
	stream: "given",
	record_key: "unread",
	detail_locator: { kind: "record" },
	status: "pending",
};

type Start = Parameters<typeof runConnectorProtocolSubprocess>[0]["start"];

/** The START the server sends (`startMsg` and `deriveCollectionState`). */
function serverStart(
	streams: (typeof CASES)[string],
	state: Record<string, unknown>,
	detailGaps: DetailGapStartEntry[],
): Start {
	const saved = Object.keys(state).length > 0;
	const start = {
		type: "START",
		run_id: "run-1",
		bindings: { network: {} },
		collection_mode: saved ? "incremental" : "full_refresh",
		detail_gap_reasons: [...server.storedGapReasons],
		detail_gaps: detailGaps,
		protocol_capabilities: [
			"OBSERVATION",
			"BLOB",
			"STREAM_EVIDENCE",
			"CONDITIONAL_RECORDS",
		],
		scope: { streams },
		state: saved ? state : null,
	};
	// The harness types fewer fields than a host sends.
	return start as unknown as Start;
}

/** PROGRESS is text for people; the emit time differs between two runs. */
const comparable = (messages: readonly EmittedMessage[]): unknown[] =>
	messages
		.filter((m) => m.type !== "PROGRESS" && m.type !== "DONE")
		.map((m) => ({ ...m, emitted_at: undefined }));

for (const [name, streams] of Object.entries(CASES))
	test(`the same messages as the real runtime: ${name}`, async () => {
		const first = name === FIRST_SYNC;
		const state = first ? {} : { plain: { read: "before" } };
		const gaps = first ? [] : [gap];
		const [real, model] = await Promise.all([
			runConnectorProtocolSubprocess({
				allowFailedDone: true,
				cwd: fileURLToPath(new URL("../../..", import.meta.url)),
				entrypoint: fileURLToPath(
					new URL("./parity-connector.ts", import.meta.url),
				),
				start: serverStart(streams, state, gaps),
				timeoutMs: 60_000,
			}),
			runOnce(
				{
					...wiring,
					host: server,
					manifest: { streams: [] },
					streams,
					collect,
					timeRangeFieldFor: consentTimeFieldResolver(
						"host_model_parity",
						"at",
					),
				},
				{ gaps: new Map(gaps.map((g) => [g.gap_id, g])), positions: state },
			),
		]);
		assert.deepEqual(comparable(model.messages), comparable(real.messages));
		const done = real.messages.find((m) => m.type === "DONE");
		assert.ok(done?.type === "DONE");
		assert.equal(model.done.status, done.status);
		assert.equal(model.done.code, done.error?.code);
	});

for (const fullRefresh of [false, true])
	test(`what the connector is given by the desktop app, ${fullRefresh ? "full refresh" : "ordinary sync"}`, async () => {
		const state = { plain: { read: "before" } };
		const streams = [{ name: "given" }];
		// It sends neither `detail_gaps` nor `protocol_capabilities`.
		const start = {
			type: "START",
			run_id: "run-1",
			bindings: { network: {} },
			collection_mode: fullRefresh ? "full_refresh" : "incremental",
			scope: { streams },
			state: fullRefresh ? null : state,
		} as unknown as Start;
		const [real, model] = await Promise.all([
			runConnectorProtocolSubprocess({
				cwd: fileURLToPath(new URL("../../..", import.meta.url)),
				entrypoint: fileURLToPath(
					new URL("./parity-connector.ts", import.meta.url),
				),
				start,
				timeoutMs: 60_000,
			}),
			runOnce(
				{
					...wiring,
					host: desktop,
					manifest: { streams: [] },
					streams,
					collect,
					timeRangeFieldFor: consentTimeFieldResolver(
						"host_model_parity",
						"at",
					),
				},
				{ gaps: new Map(), positions: state },
				fullRefresh,
			),
		]);
		assert.deepEqual(comparable(model.messages), comparable(real.messages));
	});
