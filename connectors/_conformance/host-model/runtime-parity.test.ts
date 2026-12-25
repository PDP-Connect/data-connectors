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
	type EmittedMessage,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../../packages/polyfill-connectors/src/test-harness.ts";
import { server } from "./hosts.ts";
import { collect, wiring } from "./parity-connector.ts";
import { runOnce } from "./run-syncs.ts";

const CASES: Record<
	string,
	{ name: string; time_range?: { until: string } }[]
> = {
	"a deletion, a refused record and an unrequested one": [{ name: "plain" }],
	"what the connector is given": [{ name: "given" }],
	"a stream reported as failed": [{ name: "failing" }, { name: "plain" }],
	"an unproven list": [{ name: "unproven" }, { name: "plain" }],
	"a thrown failure": [{ name: "plain" }, { name: "throwing" }],
	"a time range that withholds a record": [
		{ name: "plain", time_range: { until: "2026-02-01T00:00:00Z" } },
	],
};
const state = { plain: { read: "before" } };

/** PROGRESS is text for people; the emit time differs between two runs. */
const comparable = (messages: readonly EmittedMessage[]): unknown[] =>
	messages
		.filter((m) => m.type !== "PROGRESS" && m.type !== "DONE")
		.map((m) => ({ ...m, emitted_at: undefined }));

for (const [name, streams] of Object.entries(CASES))
	test(`the same messages as the real runtime: ${name}`, async () => {
		const [real, model] = await Promise.all([
			runConnectorProtocolSubprocess({
				allowFailedDone: true,
				cwd: fileURLToPath(new URL("../../..", import.meta.url)),
				entrypoint: fileURLToPath(
					new URL("./parity-connector.ts", import.meta.url),
				),
				start: { type: "START", scope: { streams }, state },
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
				{ gaps: new Map(), positions: state },
			),
		]);
		assert.deepEqual(comparable(model.messages), comparable(real.messages));
		const done = real.messages.find((m) => m.type === "DONE");
		assert.ok(done?.type === "DONE");
		assert.equal(model.done.status, done.status);
		assert.equal(model.done.code, done.error?.code);
	});
