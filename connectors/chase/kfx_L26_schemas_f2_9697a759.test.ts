// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { currentActivitySchema, transactionSchema } from "./schemas.ts";

const activity = {
	id: "checking|row1",
	account_id: "checking",
	account_name: "Undefined Co Checking",
	status: "posted",
	activity_date: "2026-08-13",
	posted_date: "2026-08-13",
	amount: -500,
	currency: "USD",
	description: "Loading Dock Coffee",
	memo: "Please wait sign purchase",
	ui_transaction_id: null,
	source: "chase_activity_ui",
};

test("accepts merchant names and memos containing placeholder words", () => {
	assert.deepEqual(currentActivitySchema.parse(activity), activity);
	const transaction = {
		id: "checking|fit1",
		account_id: "checking",
		account_name: null,
		fitid: "fit1",
		date: "2026-08-13",
		amount: -500,
		currency: "USD",
		type: "DEBIT",
		name: "Loading Dock Coffee",
		memo: "Invoice for Undefined Co",
		check_number: null,
		reference_number: null,
		source: "qfx_download_all_2026-08-13",
	};
	assert.deepEqual(transactionSchema.parse(transaction), transaction);
});

test("still rejects standalone placeholders and captured markup", () => {
	for (const description of [
		" Loading… ",
		"Please wait",
		"undefined",
		"Loading... Please wait...",
		"[object Object]",
		"<div>Shop",
	]) {
		assert.equal(
			currentActivitySchema.safeParse({ ...activity, description }).success,
			false,
			description,
		);
	}
});
