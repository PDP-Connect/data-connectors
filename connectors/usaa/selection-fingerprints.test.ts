// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { openScopedFingerprintCursor } from "./index.ts";

for (const stream of ["accounts","inbox_messages","credit_card_billing","transactions","statements"]) {
	test(`${stream}: widen without fingerprinting records the emitter withheld`, () => {
		const a = { id: "a", value: "unchanged" }, b = { id: "b", value: "unchanged" }, c = { id: "c", value: "unchanged" };
		const scan = (resources: Set<string>, prior: Record<string, string> = {}) => {
			const allowed = (_stream: string, row: { id?: unknown }) => resources.has(String(row.id));
			const cursor = openScopedFingerprintCursor({ fingerprints: prior }, undefined, stream, allowed);
			const sent = [a, b, c].filter((record) => cursor.shouldEmit(record) && allowed(stream, record)).map((r) => r.id);
			cursor.dropUnseenIds(); // exercises prior-fingerprint retention on full scans
			return { sent, state: cursor.toState() };
		};
		const first = scan(new Set(["a", "b"]));
		assert.deepEqual(first.sent, ["a", "b"]);
		const narrow = scan(new Set(["a"]), first.state);
		assert.deepEqual(narrow.sent, []);
		assert.deepEqual(narrow.state, first.state, "present withheld B keeps its previous fingerprint");
		const wide = scan(new Set(["a", "b", "c"]), narrow.state);
		assert.deepEqual(wide.sent, ["c"], "C arrives; A and B are not sent again");
		assert.deepEqual(scan(new Set(["a", "b", "c"]), wide.state).sent, []);
	});
}
