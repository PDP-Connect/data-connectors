// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildCreditCardBillingStatsRecord,
	currencyToCents,
	parseCreditCardEra,
	rowsToTransactions,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

test("a card statement table counts an unreadable dated transaction line", () => {
	const closing = { closingYear: 2026, closingMonth: 8 };
	const lines = [
		"TRANSACTIONS",
		"Trans Date Post Date Description Amount",
		"08/01 08/02 Readable purchase $12.34",
		"08/03 08/04 Damaged amount $45.OO",
		"TOTAL PURCHASES $57.34",
	];
	const mixed = parseCreditCardEra(lines.join("\n"), { closing });
	const rejected = (rows: ReturnType<typeof parseCreditCardEra>) =>
		(rows as typeof rows & { rejected?: number }).rejected;
	assert.equal(mixed.length, 1);
	assert.equal(mixed[0]?.amount, -1234);
	assert.equal(rejected(mixed), 1);
	const headings = parseCreditCardEra(lines.filter((_, i) => i < 2 || i === 4).join("\n"), { closing });
	assert.equal(headings.length, 0);
	assert.equal(rejected(headings), 0);
});

test("damaged credit amounts with a sign or a damaged integer part are counted as rejected", () => {
	const closing = { closingYear: 2026, closingMonth: 8 };
	const header = "TRANSACTIONS\nTrans Date Post Date Description Amount";
	const footer = "TOTAL PURCHASES $57.34";
	for (const damaged of ["-$45.OO", "$-45.OO", "$4O.00"]) {
		const rows = parseCreditCardEra(
			`${header}\n08/03 08/04 Credit ${damaged}\n${footer}`,
			{ closing },
		);
		assert.equal(rows.length, 0, damaged);
		assert.equal(rows.rejected, 1, damaged);
	}
	assert.equal(
		parseCreditCardEra(`${header}\n${footer}`, { closing }).rejected,
		0,
	);
});

test("currency keeps minus signs before or after the dollar symbol", () => {
	for (const input of [
		"$-123.45",
		"-$123.45",
		" $-123.45 ",
		"($123.45)",
		"-123.45",
	]) {
		assert.equal(currencyToCents(input), -12345);
	}
	assert.equal(currencyToCents("$123.45"), 12345);
	assert.equal(currencyToCents(""), null);
	assert.equal(currencyToCents(null), null);
	const [result] = rowsToTransactions(
		[
			["Date", "Description", "Amount", "Balance"],
			["2026-08-04", "Fixture shop", "-4.50", "$-123.45"],
		],
		{ accountId: "A1", accountName: null, fetchedAt: "2026-08-05T00:00:00Z" },
	);
	assert.equal(result?.amount, -450);
	assert.equal(result?.balance_after_cents, -12345);
});

test("billing does not label unmet or absent minimum payment evidence as met", () => {
	const account = { account_id_raw: "fixture-account" } as Parameters<
		typeof buildCreditCardBillingStatsRecord
	>[0];
	for (const [status, met] of [
		["Minimum payment met", true],
		["Minimum payment not met", false],
		["Minimum payment unmet", false],
		["", null],
		[undefined, null],
	] as const) {
		const billing = {
			"Current Balance": "$-123.45",
			"Available Credit": "$-3.50",
			"Cash Rewards": "$-1.10",
			...(status === undefined ? {} : { "Billing Information": status }),
		};
		const result = buildCreditCardBillingStatsRecord(
			account,
			billing,
			"2026-08-05",
		);
		assert.equal(result.minimum_payment_met, met, String(status));
		assert.equal(result.current_balance_cents, -12345);
		assert.equal(result.available_credit_cents, -350);
		assert.equal(result.cash_rewards_cents, -110);
	}
});

test("only a text that is a placeholder as a whole is refused", () => {
	const isStored = (preview: string) =>
		validateRecord("inbox_messages", {
			id: "message-1",
			date_received: "2026-08-05",
			status: "unread",
			subject: preview,
			preview,
		}).ok;
	for (const preview of [
		"Thanks for uploading your document",
		"Card reloading is on",
		"Please wait two days before you call",
		"The Loading Dock",
	]) {
		assert.equal(isStored(preview), true, preview);
	}
	for (const preview of [
		"Loading",
		"Loading...",
		" loading\u2026 ",
		"Please wait...",
		"undefined",
		"Your [object Object] is ready",
	]) {
		assert.equal(isStored(preview), false, preview);
	}
});

test("not yet met is not met", () => {
	const account = { account_id_raw: "fixture-account" } as Parameters<
		typeof buildCreditCardBillingStatsRecord
	>[0];
	for (const [status, expected] of [
		["Minimum payment not yet met", false],
		["Minimum payment has not been fully met", false],
		["Not due yet. Minimum payment met", true],
	] as const) {
		assert.equal(
			buildCreditCardBillingStatsRecord(
				account,
				{ "Billing Information": status },
				"2026-08-05",
			).minimum_payment_met,
			expected,
		);
	}
});

test("dollar then space then parenthesis is negative", () => {
	assert.equal(currencyToCents("$ (123.45)"), -12345);
	assert.equal(currencyToCents(" $(1,234.56) "), -123456);
	assert.equal(currencyToCents("$ 123.45"), 12345);
});

test("a transaction from a statement whose date was not read is still stored", () => {
	const checked = validateRecord("transactions", {
		id: "a".repeat(32),
		account_id: "fixture-account",
		account_name: null,
		date: "2026-01-05",
		description: "Fictional purchase",
		original_description: "Fictional purchase",
		category: null,
		amount: -100,
		currency: "USD",
		balance_after_cents: null,
		check_number: null,
		source: "pdf_statement_unknown",
	});
	assert.equal(checked.ok, true, JSON.stringify(checked));
});
