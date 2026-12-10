// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Widening a connection's selected resources must deliver the records that
 * earlier runs skipped. The runtime drops records outside `resources`; a
 * fingerprint saved for a dropped record would otherwise say "already sent".
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeEmitRecord } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { FingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	emitWithFingerprint,
	openStreamFingerprintCursors,
	type StreamDeps,
} from "./index.ts";

const USERS = [
	{ id: "U1", name: "one" },
	{ id: "U2", name: "two" },
];

function runPass(
	resources: readonly string[],
	prior: Record<string, string>,
): { cursor: FingerprintCursor; sentKeys: () => Promise<string[]> } {
	const messages: EmittedMessage[] = [];
	const gate = makeEmitRecord({
		requested: new Map([
			["users", { name: "users", resources: [...resources] }],
		]),
		emit: async (m) => {
			messages.push(m);
		},
		emittedAt: "2026-12-08T00:00:00.000Z",
		validateRecord: undefined,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
	});
	const cursors = openStreamFingerprintCursors(
		{ users: { fingerprints: prior } },
		(stream, data) => gate.isSelected(stream, data),
	);
	const deps = {
		emitRecord: gate.emit,
		fingerprintCursors: cursors,
	} as unknown as StreamDeps;
	const cursor = cursors.get("users") as FingerprintCursor;
	return {
		cursor,
		sentKeys: async () => {
			await Promise.all(
				USERS.map((u) => emitWithFingerprint(deps, "users", u)),
			);
			return messages.flatMap((m) =>
				m.type === "RECORD" ? [JSON.stringify(m.key)] : [],
			);
		},
	};
}

test("users: adding a resource sends the user skipped by the narrower run", async () => {
	const pass1 = runPass(["U1"], {});
	assert.deepEqual(await pass1.sentKeys(), ['"U1"']);
	const pass2 = runPass(["U1", "U2"], pass1.cursor.toState());
	assert.deepEqual(await pass2.sentKeys(), ['"U2"']);
});
