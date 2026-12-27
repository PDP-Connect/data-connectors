// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CollectContext, EmittedMessage, RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { type YnabRequest, ynabCollect } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const BUDGET = "11111111-1111-4111-8111-111111111111";
const GROUP_A = "22222222-2222-4222-8222-222222222222";
const GROUP_B = "33333333-3333-4333-8333-333333333333";
const CAT_X = "44444444-4444-4444-8444-444444444444";
const CAT_Y = "55555555-5555-4555-8555-555555555555";

function category(id: string, name: string) {
	return { id, name, hidden: false, deleted: false, budgeted: 0, activity: 0, balance: 0 };
}
function group(id: string, name: string, categories: ReturnType<typeof category>[]) {
	return { id, name, hidden: false, deleted: false, categories };
}

test("a category moved between groups keeps its new parent after a later unrelated delta", async () => {
	// A synthetic already-synced empty inventory, so every tested call is a
	// positive incremental delta, not a full listing or deletion reconciliation.
	const state: Record<string, unknown> = {
		categories: { [BUDGET]: { server_knowledge: 10, scope_fingerprint: "[null,null,null]", fingerprints: {} } },
	};
	const stored = new Map<string, RecordData>();
	const sync = async (prior: number, groups: ReturnType<typeof group>[]) => {
		const messages: EmittedMessage[] = [];
		const request: YnabRequest = async <T>(path: string, _fixtureToken: string, options?: Parameters<YnabRequest>[2]): Promise<T> => {
			if (path === "/budgets") return { data: { budgets: [{ id: BUDGET, name: "Invented budget" }] } } as T;
			assert.equal(path, `/budgets/${BUDGET}/categories`, "no other provider operation in this fixture");
			assert.equal(options?.knowledge, prior, "carry the saved ordinary delta");
			return { data: { server_knowledge: prior + 1, category_groups: groups } } as T;
		};
		const streams = [{ name: "categories" }];
		const ctx = {
			state,
			credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "invented-offline-fixture" },
			requested: new Map(streams.map(stream => [stream.name, stream])),
			progress: async () => {},
			emit: async (message: EmittedMessage) => { messages.push(message); },
			emitRecord: async (stream: string, record: RecordData) => {
				assert.equal(stream, "categories");
				assert.equal(validateRecord(stream, record).ok, true);
				stored.set(String(record.id), structuredClone(record));
			},
		} as unknown as CollectContext;
		await ynabCollect(ctx, request);
		assert.equal(messages.some(message => message.type === "SKIP_RESULT"), false);
		const position = messages.findLast(message => message.type === "STATE" && message.stream === "categories");
		assert.ok(position && position.type === "STATE");
		state.categories = position.cursor;
	};

	await sync(10, [group(GROUP_A, "Invented group A", [
		category(CAT_X, "Invented X"), category(CAT_Y, "Invented Y"),
	])]);
	assert.equal(stored.size, 2);
	assert.equal(stored.get(CAT_Y)?.category_group_id, GROUP_A);

	// The provider's positive changes contain one renamed category in the
	// first group, and the moved category under its newly added parent group.
	await sync(11, [
		group(GROUP_A, "Invented group A", [category(CAT_X, "Invented X revised")]),
		group(GROUP_B, "Invented group B", [category(CAT_Y, "Invented Y")]),
	]);
	// A later unrelated edit is the only changed category in that delta.
	await sync(12, [
		group(GROUP_A, "Invented group A", [category(CAT_X, "Invented X final")]),
	]);
	assert.deepEqual([...stored.values()].map(row => ({
		id: row.id, name: row.name,
		groupId: row.category_group_id, groupName: row.category_group_name,
	})).sort((a, b) => String(a.id).localeCompare(String(b.id))), [
		{ id: CAT_X, name: "Invented X final", groupId: GROUP_A, groupName: "Invented group A" },
		{ id: CAT_Y, name: "Invented Y", groupId: GROUP_B, groupName: "Invented group B" },
	]);
});
