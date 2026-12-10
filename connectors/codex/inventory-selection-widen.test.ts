// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Widening the selected Codex inventory records must deliver the ones an
 * earlier, narrower run skipped. The emitter drops records outside
 * `resources`; a fingerprint saved for a dropped one would say "already sent".
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { buildLocalCollectionCoverage } from "../../packages/polyfill-connectors/src/local-collection-coverage.ts";
import { emitLocalInventoryStreams } from "./index.ts";

const RECORDS: RecordData[] = [
	{ id: "a", store: "config", size_bytes: 1 },
	{ id: "b", store: "config", size_bytes: 2 },
];

async function pass(
	resources: readonly string[],
	state: Record<string, unknown>,
): Promise<{ sent: string[]; state: Record<string, unknown> }> {
	const selected = new Set(resources);
	const sent: string[] = [];
	const written: string[] = [];
	const originalWrite = process.stdout.write;
	process.stdout.write = ((data: string): boolean => {
		written.push(String(data));
		return true;
	}) as typeof process.stdout.write;
	try {
		await emitLocalInventoryStreams({
			coverage: buildLocalCollectionCoverage(() => ({
				ok: true,
				data: {},
				issues: [],
			})),
			codexHome: "/nonexistent",
			// Same drop the runtime-side emitter applies to unselected resources.
			emitRecord: (_stream, data) => {
				if (selected.has(String(data.id))) {
					sent.push(String(data.id));
				}
			},
			inventory: {
				recordsByStream: new Map([["config_inventory", RECORDS]]),
			} as unknown as Parameters<
				typeof emitLocalInventoryStreams
			>[0]["inventory"],
			nowIso: () => "2026-06-01T10:00:00.000Z",
			requested: new Map<string, StreamScope>([
				["config_inventory", { name: "config_inventory" }],
			]),
			resFilters: new Map([["config_inventory", selected]]),
			state,
		});
	} finally {
		process.stdout.write = originalWrite;
	}
	const stateLine = written
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.find((m) => m.type === "STATE" && m.stream === "config_inventory");
	return {
		sent,
		state: { config_inventory: stateLine?.cursor ?? {} },
	};
}

test("config_inventory: widening the selection sends the record skipped before", async () => {
	const first = await pass(["a"], {});
	assert.deepEqual(first.sent, ["a"]);
	const second = await pass(["a", "b"], first.state);
	assert.deepEqual(second.sent, ["b"]);
});
