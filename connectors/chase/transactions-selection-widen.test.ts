// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Widening the selected transactions must deliver the ones an earlier,
 * narrower run skipped. The runtime drops transactions outside `resources`; a
 * fingerprint saved for a dropped one would say "already sent".
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type EmittedMessage,
	makeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type EmitDeps,
	emitTransactionsForAccount,
	emitTransactionsStateIfAny,
	openTransactionsFingerprintCursor,
} from "./index.ts";
import type { ChaseAccount, QfxTransaction } from "./types.ts";

const ACCOUNT: ChaseAccount = {
	internal_id: "INTACC123",
	last_four: "9241",
	name: "Sapphire Preferred",
	type: "credit_card",
};

function txn(fitid: string): QfxTransaction {
	return {
		amount_cents: -4599,
		check_number: null,
		currency: "USD",
		date: "2026-04-10",
		fitid,
		memo: null,
		name: "COFFEE SHOP",
		reference_number: null,
		type: "DEBIT",
	};
}

async function pass(
	resources: readonly string[],
	prior: Record<string, unknown>,
): Promise<{ sent: string[]; state: Record<string, unknown> }> {
	const messages: EmittedMessage[] = [];
	const gate = makeEmitRecord({
		requested: new Map([
			["transactions", { name: "transactions", resources: [...resources] }],
		]),
		emit: async (m) => {
			messages.push(m);
		},
		emittedAt: "2026-06-01T10:00:00.000Z",
		validateRecord: undefined,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
	});
	const cursor = openTransactionsFingerprintCursor(prior, (stream, data) =>
		gate.isSelected(stream, data),
	);
	const deps = {
		capture: null,
		emit: async (m: EmittedMessage) => {
			messages.push(m);
		},
		emitRecord: gate.emit,
		emittedAt: "2026-06-01T10:00:00.000Z",
		maxSeenByAccount: {},
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map([["transactions", { name: "transactions" }]]),
		resFilters: new Map(),
		tmpDir: "/tmp/chase-test",
		txState: {},
		transactionsFingerprintCursor: cursor,
		wantsAccounts: false,
		wantsBalances: false,
		wantsCurrentActivity: false,
		wantsStatements: false,
		wantsTransactions: true,
	} as unknown as EmitDeps;
	await emitTransactionsForAccount(
		deps,
		ACCOUNT,
		"since_last_statement",
		[txn("F1"), txn("F2")],
		cursor,
	);
	await emitTransactionsStateIfAny(deps);
	const stateMsg = messages
		.filter((m) => m.type === "STATE" && m.stream === "transactions")
		.at(-1) as { cursor?: Record<string, unknown> } | undefined;
	return {
		sent: messages.flatMap((m) => (m.type === "RECORD" ? [String(m.key)] : [])),
		state: { transactions: stateMsg?.cursor ?? {} },
	};
}

test("transactions: widening the selection sends the transaction skipped before", async () => {
	const first = await pass([`${ACCOUNT.internal_id}|F1`], {});
	assert.deepEqual(first.sent, [`${ACCOUNT.internal_id}|F1`]);
	const second = await pass(
		[`${ACCOUNT.internal_id}|F1`, `${ACCOUNT.internal_id}|F2`],
		first.state,
	);
	assert.deepEqual(second.sent, [`${ACCOUNT.internal_id}|F2`]);
});
