// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import { ynabPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import {
	type EmittedRecord,
	makeRecordingEmit,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	type BudgetCtx,
	collectCategoriesAndGroups,
	collectPayees,
	collectTransactions,
	createYnabRequest,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

// Two-run proof that categories, category groups and payees are emitted only
// when their content changed. YNAB answers an unchanged delta with an empty
// list, and the collector then re-reads the whole collection to be sure; the
// re-read must not re-emit rows whose content is the same as last run.

const unpacedYnab = createYnabRequest(
	createConnectorHttpGovernor({
		maxAttempts: 1,
		name: "ynab",
		pacingInitialIntervalMs: 0,
		profile: ynabPacingProfile(),
	}),
);

const BUDGET_ID = "44444444-4444-4444-8444-444444444444";
const GROUP_ID = "11111111-1111-4111-8111-111111111111";
const CATEGORY_ID = "22222222-2222-4222-8222-222222222222";
const PAYEE_ID = "55555555-5555-4555-8555-555555555555";
const DELTA_PARAM = "last_knowledge_of_server";

function categoriesBody(budgeted: number, deleted = false) {
	return {
		data: {
			server_knowledge: 100,
			category_groups: [
				{
					id: GROUP_ID,
					name: "Bills",
					hidden: false,
					deleted: false,
					categories: [
						{
							id: CATEGORY_ID,
							name: "Rent",
							hidden: false,
							budgeted,
							activity: 0,
							balance: budgeted,
							deleted,
						},
					],
				},
			],
		},
	};
}

function payeesBody(name: string) {
	return {
		data: {
			server_knowledge: 100,
			payees: [
				{ id: PAYEE_ID, name, transfer_account_id: null, deleted: false },
			],
		},
	};
}

/**
 * Stand in for YNAB: a call that carries a delta cursor gets `deltaBody`, a
 * whole-collection call gets `fullBody`.
 */
function stubYnab(deltaBody: unknown, fullBody: unknown): () => void {
	const original = globalThis.fetch;
	globalThis.fetch = ((input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = url.searchParams.has(DELTA_PARAM) ? deltaBody : fullBody;
		return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
	}) as typeof globalThis.fetch;
	return () => {
		globalThis.fetch = original;
	};
}

const EMPTY_CATEGORY_DELTA = {
	data: { server_knowledge: 100, category_groups: [] },
};
const EMPTY_PAYEE_DELTA = { data: { server_knowledge: 100, payees: [] } };

function makeCtx(
	requestedStreams: readonly string[],
	state: Record<string, unknown>,
): { ctx: BudgetCtx; emitted: EmittedRecord[] } {
	const harness = makeRecordingEmit(validateRecord);
	const ctx: BudgetCtx = {
		budgetId: BUDGET_ID,
		emit: harness.emit as BudgetCtx["emit"],
		newState: {},
		progress: (): Promise<void> => Promise.resolve(),
		request: unpacedYnab,
		requested: new Map(requestedStreams.map((name) => [name, {}])),
		state,
		token: "test-token",
		trackAndEmit: harness.emitRecord,
	};
	return { ctx, emitted: harness.emitted };
}

function streamsEmitted(emitted: EmittedRecord[]): string[] {
	return emitted.map((record) => record.stream).sort();
}

test("legacy transactions are reread once for a budget currency, then resume their delta", async () => {
	const legacy = {
		transactions: {
			[BUDGET_ID]: {
				server_knowledge: 100,
				scope_fingerprint: "[null,null]",
				history_backfilled: true,
				hidden_match_reconciled: true,
			},
		},
	};
	const record = {
		id: CATEGORY_ID,
		account_id: GROUP_ID,
		date: "2026-02-01",
		amount: -1000,
		cleared: "cleared",
		approved: true,
		subtransactions: [],
		deleted: false,
	};
	const original = globalThis.fetch;
	const reads: (string | null)[] = [];
	globalThis.fetch = ((input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const knowledge = url.searchParams.get(DELTA_PARAM);
		reads.push(knowledge);
		return Promise.resolve(
			new Response(
				JSON.stringify({
					data: {
						server_knowledge: 100,
						transactions: knowledge === "1" ? [record] : [],
					},
				}),
				{ status: 200 },
			),
		);
	}) as typeof globalThis.fetch;
	try {
		const first = makeCtx(["transactions"], legacy);
		await collectTransactions({ ...first.ctx, currencyIsoCode: "CAD" }, []);
		assert.equal(first.emitted.length, 1);
		assert.equal(first.emitted[0]?.data.currency_iso_code, "CAD");
		const second = makeCtx(["transactions"], first.ctx.newState);
		await collectTransactions({ ...second.ctx, currencyIsoCode: "CAD" }, []);
		assert.deepEqual(second.emitted, []);
		const missing = makeCtx(["transactions"], legacy);
		await collectTransactions(missing.ctx, []);
		assert.deepEqual(reads, ["1", "100", "100"]);
	} finally {
		globalThis.fetch = original;
	}
});

test("transactions saved while YNAB left the currency out get it once it returns", async () => {
	const row = (id: string) => ({
		id,
		account_id: GROUP_ID,
		date: "2026-02-01",
		amount: -1000,
		cleared: "cleared",
		approved: true,
		subtransactions: [],
		deleted: false,
	});
	let state: Record<string, unknown> = {
		transactions: {
			[BUDGET_ID]: {
				server_knowledge: 100,
				scope_fingerprint: "[null,null]",
				currency_annotation: "CAD",
				history_backfilled: true,
				hidden_match_reconciled: true,
			},
		},
	};
	const original = globalThis.fetch;
	const reads: (string | null)[] = [];
	let delta: unknown[] = [];
	globalThis.fetch = ((input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const knowledge = url.searchParams.get(DELTA_PARAM);
		reads.push(knowledge);
		const transactions = knowledge === "1" ? [row(CATEGORY_ID)] : delta;
		return Promise.resolve(
			new Response(
				JSON.stringify({ data: { server_knowledge: 100, transactions } }),
				{ status: 200 },
			),
		);
	}) as typeof globalThis.fetch;
	const sync = async (currencyIsoCode?: string) => {
		const run = makeCtx(["transactions"], state);
		await collectTransactions({ ...run.ctx, currencyIsoCode }, []);
		state = run.ctx.newState;
		return run.emitted.map((record) => record.data.currency_iso_code);
	};
	try {
		// Nothing new while the currency is missing: the earlier rows still have it.
		assert.deepEqual(await sync(), []);
		assert.deepEqual(await sync("CAD"), []);
		assert.deepEqual(reads, ["100", "100"]);
		// A new row arrives without a currency; when it is back, one re-read.
		delta = [row(CATEGORY_ID)];
		assert.deepEqual(await sync(), [undefined]);
		delta = [];
		assert.deepEqual(await sync("CAD"), ["CAD"]);
		assert.deepEqual(await sync("CAD"), []);
		assert.deepEqual(reads, ["100", "100", "100", "1", "100"]);
	} finally {
		globalThis.fetch = original;
	}
});

test("categories and groups: an unchanged second sync emits nothing, a changed category is emitted alone", async () => {
	const streams = ["categories", "category_groups"];
	const restoreFirst = stubYnab(EMPTY_CATEGORY_DELTA, categoriesBody(1000));
	let state: Record<string, unknown>;
	try {
		const first = makeCtx(streams, {});
		await collectCategoriesAndGroups(first.ctx);
		assert.deepEqual(streamsEmitted(first.emitted), [
			"categories",
			"category_groups",
		]);

		// Second sync: YNAB sees nothing changed, so the empty delta sends the
		// collector back to read everything; nothing is re-emitted.
		const second = makeCtx(streams, first.ctx.newState);
		const coverage = await collectCategoriesAndGroups(second.ctx);
		assert.deepEqual(second.emitted, []);
		assert.equal(
			coverage.categories.covered,
			1,
			"the row still counts as read",
		);
		assert.equal(coverage.categoryGroups.covered, 1);
		state = second.ctx.newState;
	} finally {
		restoreFirst();
	}

	// Third sync: the category's budgeted amount changed in YNAB. Its group did not.
	const restoreChanged = stubYnab(categoriesBody(2500), categoriesBody(2500));
	try {
		const changed = makeCtx(streams, state);
		await collectCategoriesAndGroups(changed.ctx);
		assert.deepEqual(streamsEmitted(changed.emitted), ["categories"]);
		assert.equal(changed.emitted[0]?.data.budgeted, 2500);
	} finally {
		restoreChanged();
	}
});

test("categories: a deleted category is emitted once as a tombstone, then not again", async () => {
	const streams = ["categories"];
	const restoreFirst = stubYnab(EMPTY_CATEGORY_DELTA, categoriesBody(1000));
	let state: Record<string, unknown>;
	try {
		const first = makeCtx(streams, {});
		await collectCategoriesAndGroups(first.ctx);
		state = first.ctx.newState;
	} finally {
		restoreFirst();
	}

	const restoreDeleted = stubYnab(
		categoriesBody(1000, true),
		categoriesBody(1000, true),
	);
	try {
		const deletedRun = makeCtx(streams, state);
		await collectCategoriesAndGroups(deletedRun.ctx);
		assert.equal(deletedRun.emitted.length, 1);
		assert.equal(deletedRun.emitted[0]?.data.deleted, true);

		const replay = makeCtx(streams, deletedRun.ctx.newState);
		await collectCategoriesAndGroups(replay.ctx);
		assert.deepEqual(replay.emitted, []);
	} finally {
		restoreDeleted();
	}
});

test("payees: an unchanged second sync emits nothing, a renamed payee is emitted", async () => {
	const streams = ["payees"];
	const restoreFirst = stubYnab(EMPTY_PAYEE_DELTA, payeesBody("Corner Store"));
	let state: Record<string, unknown>;
	try {
		const first = makeCtx(streams, {});
		await collectPayees(first.ctx);
		assert.deepEqual(streamsEmitted(first.emitted), ["payees"]);
		const second = makeCtx(streams, first.ctx.newState);
		await collectPayees(second.ctx);
		assert.deepEqual(second.emitted, []);
		state = second.ctx.newState;
	} finally {
		restoreFirst();
	}

	const restoreRenamed = stubYnab(
		payeesBody("Corner Market"),
		payeesBody("Corner Market"),
	);
	try {
		const renamed = makeCtx(streams, state);
		await collectPayees(renamed.ctx);
		assert.equal(renamed.emitted.length, 1);
		assert.equal(renamed.emitted[0]?.data.name, "Corner Market");
	} finally {
		restoreRenamed();
	}
});
