import assert from "node:assert/strict";
import test from "node:test";
import { groupMeFingerprintCursor } from "./index.ts";

for (const stream of [
	"groups",
	"group_messages",
	"direct_messages",
	"direct_chat_messages",
	"attachments",
]) {
	test(`${stream} fingerprints only selected records across narrowing and widening`, () => {
		const a = { id: "a", value: 1 };
		const b = { id: "b", value: 2 };
		const run = (prior: Record<string, string>, ids: readonly string[]) => {
			const selected = (name: string, row: { id?: unknown }) =>
				name === stream && ids.includes(String(row.id));
			const cursor = groupMeFingerprintCursor(
				{ fingerprints: prior },
				stream,
				selected,
			);
			const sent = [a, b].filter(
				(record) => cursor.shouldEmit(record) && selected(stream, record),
			);
			return { sent, state: cursor.toState() };
		};
		const first = run({}, ["a"]);
		assert.deepEqual(first.sent, [a]);
		assert.equal(first.state.b, undefined);
		const wide = run(first.state, ["a", "b"]);
		assert.deepEqual(wide.sent, [b]);
		const narrow = run(wide.state, ["a"]);
		assert.deepEqual(narrow.state, wide.state);
		assert.deepEqual(run(narrow.state, ["a", "b"]).sent, []);
	});
}
