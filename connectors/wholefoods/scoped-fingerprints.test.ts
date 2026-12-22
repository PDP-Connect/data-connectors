import assert from "node:assert/strict";
import test from "node:test";
import { openWholeFoodsCursor } from "./index.ts";

for (const stream of ["orders", "nutrition"] as const) {
	test(`${stream}: fingerprint only rows accepted by the connection`, () => {
		const a = { id: "a", amount: 1 };
		const b = { id: "b", amount: 2 };
		const collect = (prior: Record<string, string>, chosen: string[]) => {
			const selected = (name: string, row: { id?: unknown }) =>
				name === stream && chosen.includes(String(row.id));
			const cursor = openWholeFoodsCursor(
				{ fingerprints: prior },
				stream,
				selected,
			);
			const sent = [a, b].filter(
				(row) => cursor.shouldEmit(row) && selected(stream, row),
			);
			return { sent, state: cursor.toState() };
		};
		const first = collect({}, ["a"]);
		assert.deepEqual(first.sent, [a]);
		assert.equal(first.state.b, undefined);
		const wide = collect(first.state, ["a", "b"]);
		assert.deepEqual(wide.sent, [b]);
		const narrowed = collect(wide.state, ["a"]);
		assert.deepEqual(narrowed.state, wide.state);
		assert.deepEqual(collect(narrowed.state, ["a", "b"]).sent, []);
	});
}
