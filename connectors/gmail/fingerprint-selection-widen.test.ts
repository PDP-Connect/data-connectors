// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Widening a connection's selected labels must deliver the labels that earlier
 * runs skipped. `makeEmitRecord` drops records outside `resources`; a
 * fingerprint saved for a dropped record would say "already sent" and the
 * record would never arrive. Threads are not covered here: the mail pass also
 * saves which messages it has read, so widening the threads on an unchanged
 * mailbox needs a re-read when the selection changes, which this does not add.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImapFlow, ListResponse } from "imapflow";
import { emitLabelsStream, makeEmitRecord } from "./index.ts";
import type { StreamRequest } from "./types.ts";

const FROZEN_NOW = "2026-04-21T00:00:00.000Z";

function withResources(
	stream: string,
	resources: readonly string[],
): Map<string, StreamRequest> {
	return new Map([[stream, { name: stream, resources: [...resources] }]]);
}

async function captureStdout<T>(
	run: () => Promise<T>,
): Promise<{ messages: Record<string, unknown>[]; result: T }> {
	const originalWrite = globalThis.process.stdout.write;
	const messages: Record<string, unknown>[] = [];
	globalThis.process.stdout.write = ((data: string): boolean => {
		if (typeof data === "string") {
			try {
				messages.push(JSON.parse(data) as Record<string, unknown>);
			} catch {
				// Ignore non-protocol output.
			}
		}
		return true;
	}) as typeof process.stdout.write;
	try {
		return { messages, result: await run() };
	} finally {
		globalThis.process.stdout.write = originalWrite;
	}
}

function gatedEmit(
	requested: Map<string, StreamRequest>,
	sent: string[],
): ReturnType<typeof makeEmitRecord> {
	const resFilters = new Map<string, Set<string> | null>();
	for (const [name, scope] of requested) {
		resFilters.set(name, scope.resources ? new Set(scope.resources) : null);
	}
	return makeEmitRecord(
		resFilters,
		FROZEN_NOW,
		() => undefined,
		(msg) => {
			if (msg.type === "RECORD") {
				sent.push(String(msg.key));
			}
			return Promise.resolve();
		},
	);
}

test("labels: adding a label to the selection sends the label skipped before", async () => {
	const client = {
		list: () =>
			Promise.resolve([{ path: "Work" }, { path: "Home" }] as ListResponse[]),
	} as unknown as ImapFlow;

	const sent1: string[] = [];
	const requested1 = withResources("labels", ["Work"]);
	const pass1 = await captureStdout(() =>
		emitLabelsStream(client, gatedEmit(requested1, sent1), {}, requested1),
	);
	assert.deepEqual(sent1, ["Work"]);
	const labelsState = pass1.messages.find(
		(m) => m.type === "STATE" && m.stream === "labels",
	);
	assert.ok(labelsState);

	const sent2: string[] = [];
	const requested2 = withResources("labels", ["Work", "Home"]);
	await captureStdout(() =>
		emitLabelsStream(
			client,
			gatedEmit(requested2, sent2),
			{ labels: labelsState.cursor },
			requested2,
		),
	);
	assert.deepEqual(sent2, ["Home"]);
});
