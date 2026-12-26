// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type EmittedRecord,
	makeRecordingEmit,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	type BudgetCtx,
	collectMonthCategories,
	monthCategoryRecord,
	monthRecord,
	rewindOneMonth,
} from "./index.ts";
import { transactionsSchema, validateRecord } from "./schemas.ts";

test("months retain the currency of their own budget without inventing a default", () => {
	const id = "00000000-0000-4000-8000-000000000000";
	const month = {
		month: "2026-02-01",
		income: 1000,
		budgeted: 800,
		activity: 200,
		to_be_budgeted: 200,
		deleted: false,
	};
	for (const currency of ["CAD", "USD", undefined]) {
		const row = monthRecord(month, id, currency);
		assert.equal(row.currency_iso_code, currency);
		assert.equal(validateRecord("months", row).ok, true);
	}
});

test("each declared currency reference resolves to a property in its own stream", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as {
		streams: {
			name: string;
			schema: {
				properties: Record<string, { x_pdpp_currency_field?: string }>;
			};
		}[];
	};
	for (const stream of manifest.streams) {
		const fields = stream.schema.properties;
		for (const [field, property] of Object.entries(fields)) {
			if (property.x_pdpp_currency_field)
				assert.ok(
					fields[property.x_pdpp_currency_field],
					`${stream.name}.${field}`,
				);
		}
		if (stream.name === "category_groups")
			assert.equal(fields.currency_iso_code, undefined);
	}
});

test("YNAB transactions accept only real Gregorian dates", () => {
	const date = transactionsSchema.shape.date;
	for (const input of ["2024-02-29", "2025-04-30"])
		assert.equal(date.safeParse(input).success, true, input);
	for (const input of ["2025-02-29", "2024-04-31"])
		assert.equal(date.safeParse(input).success, false, input);
});

test("YNAB datetime validation accepts offsets and precision without accepting impossible timestamps", () => {
	const id = "00000000-0000-4000-8000-000000000000";
	const rows = [
		[
			"budgets",
			"last_modified_on",
			{
				id,
				name: "Fixture",
				first_month: null,
				last_month: null,
				currency_iso_code: null,
				currency_symbol: null,
				currency_symbol_first: null,
				currency_decimal_digits: null,
				currency_decimal_separator: null,
				currency_group_separator: null,
				date_format_string: null,
				deleted: false,
			},
		],
		[
			"accounts",
			"last_reconciled_at",
			{
				id,
				budget_id: id,
				type: "checking",
				name: "Fixture",
				on_budget: true,
				closed: false,
				transfer_payee_id: null,
				direct_import_linked: null,
				direct_import_in_error: null,
				note: null,
				debt_interest_rates: null,
				debt_minimum_payments: null,
				debt_escrow_amounts: null,
				deleted: false,
			},
		],
		[
			"categories",
			"goal_snoozed_at",
			{
				id,
				budget_id: id,
				category_group_id: id,
				category_group_name: null,
				name: "Fixture",
				hidden: false,
				budgeted: 0,
				activity: 0,
				balance: 0,
				note: null,
				goal_type: null,
				goal_needs_whole_amount: null,
				goal_day: null,
				goal_cadence: null,
				goal_cadence_frequency: null,
				goal_creation_month: null,
				goal_target: null,
				goal_target_date: null,
				goal_percentage_complete: null,
				goal_months_to_budget: null,
				goal_under_funded: null,
				goal_overall_funded: null,
				goal_overall_left: null,
				deleted: false,
			},
		],
	] as const;

	for (const [stream, field, fixture] of rows) {
		for (const stamp of [
			"2026-01-01T00:00:00Z",
			"2026-01-01T00:00:00+00:00",
			"2024-02-29T23:59:59.123456-05:30",
			"2026-01-01T00:00:00.1Z",
		]) {
			assert.equal(
				validateRecord(stream, { ...fixture, [field]: stamp }).ok,
				true,
				stamp,
			);
		}
		for (const stamp of [
			"2026-02-29T00:00:00Z",
			"2026-04-31T00:00:00Z",
			"2026-13-45T25:00:00Z",
			"2026-01-01T24:00:00Z",
			"2026-01-01T00:60:00Z",
			"2026-01-01T00:00:00+24:00",
			"2026-01-01T00:00:00+12:60",
			"2026-01-01T00:00:00",
		]) {
			assert.equal(
				validateRecord(stream, { ...fixture, [field]: stamp }).ok,
				false,
				stamp,
			);
		}
	}
});

type MonthCategoryInput = Parameters<typeof monthCategoryRecord>[0];

function monthCategoryFixture(
	overrides: Partial<MonthCategoryInput> = {},
): MonthCategoryInput {
	return {
		activity: -42_000,
		balance: 18_000,
		budgeted: 60_000,
		category_group_id: "group-giving",
		category_group_name: "Giving",
		deleted: false,
		goal_percentage_complete: 60,
		goal_target: 100_000,
		goal_type: "TB",
		hidden: false,
		id: "cat-gifts",
		name: "Gifts",
		note: "annual giving target",
		...overrides,
	};
}

function makeCtx(overrides: Partial<BudgetCtx> = {}): {
	ctx: BudgetCtx;
	emitted: EmittedRecord[];
	messages: EmittedMessage[];
} {
	const harness = makeRecordingEmit();
	const ctx: BudgetCtx = {
		budgetId: "budget-main",
		emit: harness.emit as BudgetCtx["emit"],
		newState: {},
		progress: (): Promise<void> => Promise.resolve(),
		request: () => Promise.reject(new Error("not used")),
		requested: new Map([["month_categories", {}]]),
		state: {},
		token: "test-token",
		trackAndEmit: harness.emitRecord,
		...overrides,
	};
	return { ctx, emitted: harness.emitted, messages: harness.protocolMessages };
}

test("monthCategoryRecord: uses stable budget/month/category primary key", () => {
	const record = monthCategoryRecord(
		monthCategoryFixture(),
		"2026-03-01",
		"budget-main",
	);
	assert.equal(record.id, "budget-main:2026-03-01:cat-gifts");
	assert.equal(record.budget_id, "budget-main");
	assert.equal(record.month, "2026-03-01");
	assert.equal(record.category_id, "cat-gifts");
	assert.equal(record.category_name, "Gifts");
	assert.equal(record.goal_percentage_complete, 60);
});

test("rewindOneMonth: stores cutoff one month behind the highest fetched month", () => {
	assert.equal(rewindOneMonth("2026-03-01"), "2026-02-01");
	assert.equal(rewindOneMonth("2026-01-01"), "2025-12-01");
});

test("collectMonthCategories: date-only month overlaps a partial timestamp bound", async () => {
	const { ctx, emitted } = makeCtx();
	await collectMonthCategories(
		ctx,
		[
			{
				activity: 0,
				budgeted: 0,
				categories: [],
				deleted: false,
				income: 0,
				month: "2026-03-01",
				to_be_budgeted: 0,
			},
		],
		{ time_range: { until: "2026-03-01T12:00:00Z" } },
		async (_budgetId, month) => ({
			activity: 0,
			budgeted: 0,
			categories: [monthCategoryFixture()],
			deleted: false,
			income: 0,
			month,
			to_be_budgeted: 0,
		}),
	);

	assert.equal(emitted.length, 1);
	assert.equal(emitted[0]?.data.month, "2026-03-01");
});

test("collectMonthCategories: applies range/cutoff gates, emits records, and stores rewound cursor", async () => {
	const budgetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const categoryId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const time_range = { since: "2026-02-01", until: "2026-05-01" };
	const scope_fingerprint = JSON.stringify([
		null,
		Date.parse(time_range.since),
		Date.parse(time_range.until),
	]);
	const { ctx, emitted, messages } = makeCtx({
		budgetId,
		state: {
			month_categories: {
				[budgetId]: { last_fetched_month: "2026-02-01", scope_fingerprint },
			},
		},
	});

	const fetchedMonths: string[] = [];
	await collectMonthCategories(
		ctx,
		[
			{
				activity: 0,
				budgeted: 0,
				deleted: false,
				income: 0,
				month: "2026-01-01",
				to_be_budgeted: 0,
			},
			{
				activity: 0,
				budgeted: 0,
				deleted: false,
				income: 0,
				month: "2026-02-01",
				to_be_budgeted: 0,
			},
			{
				activity: 0,
				budgeted: 0,
				deleted: true,
				income: 0,
				month: "2026-03-01",
				to_be_budgeted: 0,
			},
			{
				activity: 0,
				budgeted: 0,
				deleted: false,
				income: 0,
				month: "2026-04-01",
				to_be_budgeted: 0,
			},
		],
		{ time_range },
		(_budgetId, month) => {
			fetchedMonths.push(month);
			return Promise.resolve({
				activity: 0,
				budgeted: 0,
				categories: [
					monthCategoryFixture({
						id: categoryId,
						category_group_id: null,
						name: `Category ${month}`,
					}),
				],
				deleted: false,
				income: 0,
				month,
				to_be_budgeted: 0,
			});
		},
	);

	assert.deepEqual(fetchedMonths, ["2026-02-01", "2026-04-01"]);
	assert.deepEqual(
		emitted.map((record) => record.data.id),
		[
			`${budgetId}:2026-02-01:${categoryId}`,
			`${budgetId}:2026-04-01:${categoryId}`,
		],
	);
	assert.deepEqual(ctx.newState.month_categories, {
		[budgetId]: { last_fetched_month: "2026-03-01", scope_fingerprint },
	});

	const stateMessage = messages.find(
		(message): message is Extract<EmittedMessage, { type: "STATE" }> =>
			message.type === "STATE" && message.stream === "month_categories",
	);
	assert.ok(stateMessage, "month_categories state cursor should be emitted");
	assert.deepEqual(stateMessage.cursor, ctx.newState.month_categories);
});

test("collectMonthCategories: empty-delta reconciliation keeps a 24-month detail walk bounded by lastFetchedMonth", async () => {
	const { ctx } = makeCtx({
		state: {
			month_categories: {
				"budget-main": {
					last_fetched_month: "2026-12-01",
					scope_fingerprint: "[null,null,null]",
				},
			},
		},
	});
	const months = Array.from({ length: 24 }, (_, index) => {
		const month = String(index + 1).padStart(2, "0");
		return {
			activity: 0,
			budgeted: 0,
			deleted: false,
			income: 0,
			month: `2026-${month}-01`,
			to_be_budgeted: 0,
		};
	});
	let reconciledDetailCalls = 0;
	const reconciliationFact = await collectMonthCategories(
		ctx,
		months,
		{},
		() => {
			reconciledDetailCalls += 1;
			return Promise.resolve({
				activity: 0,
				budgeted: 0,
				categories: [],
				deleted: false,
				income: 0,
				month: "2026-12-01",
				to_be_budgeted: 0,
			});
		},
		false,
	);

	assert.equal(
		reconciledDetailCalls,
		13,
		"reconciliation walks only December and the rewound current window",
	);
	assert.deepEqual(reconciliationFact, {
		considered: 0,
		covered: 0,
		enumeratedFresh: false,
	});
});

test("collectMonthCategories: a true first full run still walks all 24 historical months", async () => {
	const { ctx } = makeCtx();
	const months = Array.from({ length: 24 }, (_, index) => {
		const month = String(index + 1).padStart(2, "0");
		return {
			activity: 0,
			budgeted: 0,
			deleted: false,
			income: 0,
			month: `2026-${month}-01`,
			to_be_budgeted: 0,
		};
	});
	let firstRunDetailCalls = 0;
	await collectMonthCategories(
		ctx,
		months,
		{},
		() => {
			firstRunDetailCalls += 1;
			return Promise.resolve({
				activity: 0,
				budgeted: 0,
				categories: [],
				deleted: false,
				income: 0,
				month: "2026-01-01",
				to_be_budgeted: 0,
			});
		},
		true,
	);
	assert.equal(firstRunDetailCalls, 24);
});

test("collectMonthCategories: omitted nested categories fail before advancing the month checkpoint", async () => {
	const { ctx, messages } = makeCtx();
	const malformedMonth: Parameters<typeof collectMonthCategories>[1][number] = {
		activity: 0,
		budgeted: 0,
		deleted: false,
		income: 0,
		month: "2026-04-01",
		to_be_budgeted: 0,
	};

	await assert.rejects(
		() =>
			collectMonthCategories(ctx, [malformedMonth], {}, () =>
				Promise.resolve(malformedMonth),
			),
		/ynab_response_malformed/,
	);
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" && message.stream === "month_categories",
		),
		false,
		"a malformed month envelope must not advance last_fetched_month",
	);
	assert.equal(
		messages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "month_categories",
		),
		false,
		"a malformed month envelope must not prove a zero category boundary",
	);
});

test("collectMonthCategories: progress omits budget ids and month values", async () => {
	const progressEvents: Array<{
		message: string;
		extra?: Record<string, unknown>;
	}> = [];
	const { ctx } = makeCtx({
		budgetId: "budget-main",
		budgetOrdinal: 7,
		progress: (message, extra) => {
			progressEvents.push(
				extra === undefined ? { message } : { message, extra },
			);
			return Promise.resolve();
		},
	});

	await collectMonthCategories(
		ctx,
		[
			{
				activity: 0,
				budgeted: 0,
				deleted: false,
				income: 0,
				month: "2026-04-01",
				to_be_budgeted: 0,
			},
		],
		{},
		(_budgetId, month) =>
			Promise.resolve({
				activity: 0,
				budgeted: 0,
				categories: [
					monthCategoryFixture({
						id: `cat-${month}`,
						name: `Category ${month}`,
					}),
				],
				deleted: false,
				income: 0,
				month,
				to_be_budgeted: 0,
			}),
	);

	const serialized = JSON.stringify(progressEvents);
	assert.equal(
		serialized.includes("budget-main"),
		false,
		"budget id must not appear in progress",
	);
	assert.equal(
		serialized.includes("2026-04-01"),
		false,
		"month value must not appear in progress",
	);
	assert.equal(
		progressEvents.some((event) => event.extra?.offset_ordinal === 7),
		true,
	);
	assert.equal(
		progressEvents.some((event) => event.extra?.cursor_present === true),
		true,
	);
});
