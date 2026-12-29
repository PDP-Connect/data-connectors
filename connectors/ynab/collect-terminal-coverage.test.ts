// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Terminal coverage proof for the YNAB connector's required-by-default
 * streams (`budgets`, `accounts`, `payee_locations`, `scheduled_transactions`
 * — all `full_inventory` — per manifests/ynab.json) plus `account_stats`
 * (`singleton_presence`, not required but needs an explicit disposition).
 *
 * Before this change, `accounts` and `payee_locations` NEVER called
 * `emitDetailCoverage` — a succeeded run with real records retained would
 * still project `unknown`/`unmeasured` under the `full_inventory` strategy,
 * indistinguishable from a run that skipped the stream entirely. This file
 * drives the real production entrypoint (`ynabCollect`, the exact function
 * `runConnector` invokes — see index.ts) rather than re-implementing a
 * parallel orchestration, so a future edit that deletes one of these
 * coverage emits fails a test that exercises the true call path.
 *
 * Every scenario below feeds the run's emitted facts through
 * `evaluateStreamCoherence` (@pdpp/reference-contract/evidence) — the same
 * pure function the reference implementation's projection boundary uses — so
 * "the coverage message shape looks right" is never accepted as a substitute
 * for "the coherence evaluator actually reads this run as proven."
 *
 * `ynabCollect`'s second parameter is the injected `request` — the sole DI
 * seam, matching `ynab()`'s own signature (see index.ts's `YnabRequest`
 * type). This test never stubs `globalThis.fetch` and never calls the real
 * `ynab()`, so the module-level `httpGovernor` (real per-request pacing
 * floor from `ynabPacingProfile()`) is never on the call path — a fixture
 * lookup resolves synchronously instead of waiting on the governor.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	type CoverageProofStrategy,
	evaluateStreamCoherence,
	type StreamEvidenceEnvelope,
} from "@pdpp/reference-contract/evidence";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	type DetailGapStartEntry,
	type EmittedMessage,
	type RecordData,
	makeEmitRecord,
	withholdsBoundedProgress,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { ynabPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	createYnabRequest,
	YnabHttpError,
	type YnabRequest,
	ynabCollect,
} from "./index.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import { runOnce } from "../_conformance/host-model/run-syncs.ts";
import { validateRecord } from "./schemas.ts";

const BUDGET_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BUDGET_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACCOUNT_1 = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_2 = "22222222-2222-4222-8222-222222222222";
const PAYEE_1 = "33333333-3333-4333-8333-333333333333";
const PAYEE_LOC_1 = "44444444-4444-4444-8444-444444444444";
const SCHEDULED_1 = "55555555-5555-4555-8555-555555555555";

interface BudgetFixture {
	accounts?: Record<string, unknown>[];
	id: string;
	payeeLocations?: Record<string, unknown>[];
	scheduledTransactions?: Record<string, unknown>[];
}

function budgetSummary(id: string): Record<string, unknown> {
	return { id, name: `Budget ${id}` };
}

function account(
	id: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		id,
		name: "Checking",
		type: "checking",
		on_budget: true,
		closed: false,
		balance: 100_000,
		cleared_balance: 100_000,
		uncleared_balance: 0,
		deleted: false,
		...overrides,
	};
}

function payeeLocation(
	id: string,
	payeeId: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		id,
		payee_id: payeeId,
		latitude: "40.0",
		longitude: "-105.0",
		deleted: false,
		...overrides,
	};
}

function scheduledTxn(
	id: string,
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		id,
		date_first: "2026-01-01",
		date_next: "2026-09-01",
		frequency: "monthly",
		amount: -50_000,
		account_id: ACCOUNT_1,
		deleted: false,
		...overrides,
	};
}

/**
 * A deterministic double for `YnabRequest` (index.ts), keyed by path suffix
 * so a multi-budget, multi-stream `ynabCollect` run can be driven with one
 * fake. Injected directly as `ynabCollect`'s `request` parameter — this
 * never touches `globalThis.fetch`, `ynab()`, or the module-level
 * `httpGovernor`, so none of `ynabPacingProfile()`'s real pacing floor is on
 * the call path. `knowledgeSeenFor` records the `knowledge` option the
 * connector passed per endpoint+budget, so incremental-vs-fresh behavior is
 * observable without inspecting connector internals.
 */
function fakeRequest(budgets: readonly BudgetFixture[]): {
	knowledgeSeenFor: (path: string) => number | undefined;
	requestsFor: (path: string) => Array<number | undefined>;
	request: <T>(
		path: string,
		token: string,
		options?: { knowledge?: number; sinceDate?: string },
	) => Promise<T>;
} {
	const knowledgeSeen = new Map<string, number | undefined>();
	const requestKnowledge = new Map<string, Array<number | undefined>>();
	const byId = new Map(budgets.map((b) => [b.id, b]));

	const request = <T>(
		path: string,
		_token: string,
		options?: { knowledge?: number; sinceDate?: string },
	): Promise<T> => {
		knowledgeSeen.set(path, options?.knowledge);
		requestKnowledge.set(path, [
			...(requestKnowledge.get(path) ?? []),
			options?.knowledge,
		]);

		if (path === "/user") {
			return Promise.resolve({ data: { user: { id: "user-1" } } } as T);
		}
		if (path === "/budgets") {
			return Promise.resolve({
				data: { budgets: budgets.map((b) => budgetSummary(b.id)) },
			} as T);
		}
		const budgetMatch = path.match(/^\/budgets\/([^/]+)\/(.+)$/);
		const [, budgetId, resource] = budgetMatch ?? [];
		const fixture = budgetId ? byId.get(budgetId) : undefined;
		if (!fixture) {
			return Promise.reject(
				new Error(`ynab_http_404 [endpoint ${path}]: not_found`),
			);
		}
		if (resource === "accounts") {
			return Promise.resolve({
				data: { accounts: fixture.accounts ?? [], server_knowledge: 100 },
			} as T);
		}
		if (resource === "payee_locations") {
			return Promise.resolve({
				data: { payee_locations: fixture.payeeLocations ?? [] },
			} as T);
		}
		if (resource === "scheduled_transactions") {
			return Promise.resolve({
				data: {
					scheduled_transactions: fixture.scheduledTransactions ?? [],
					server_knowledge: 200,
				},
			} as T);
		}
		if (resource === "categories") {
			return Promise.resolve({
				data: { category_groups: [], server_knowledge: 300 },
			} as T);
		}
		if (resource === "payees") {
			return Promise.resolve({
				data: { payees: [], server_knowledge: 400 },
			} as T);
		}
		if (resource === "transactions") {
			return Promise.resolve({
				data: { transactions: [], server_knowledge: 500 },
			} as T);
		}
		if (resource === "months") {
			return Promise.resolve({
				data: { months: [], server_knowledge: 600 },
			} as T);
		}
		return Promise.reject(
			new Error(`ynab_http_404 [endpoint ${path}]: not_found`),
		);
	};

	return {
		request,
		knowledgeSeenFor: (path: string) => knowledgeSeen.get(path),
		requestsFor: (path: string) => requestKnowledge.get(path) ?? [],
	};
}

function makeCtx(
	streamNames: readonly string[],
	state: Record<string, unknown> = {},
): {
	ctx: CollectContext;
	emitted: ReturnType<typeof makeRecordingEmit>["emitted"];
	messages: EmittedMessage[];
	events: ReturnType<typeof makeRecordingEmit>["events"];
} {
	const harness = makeRecordingEmit(validateRecord);
	const ctx: CollectContext = {
		assist: () => Promise.reject(new Error("not used")),
		capture: null,
		completeAssistance: () => Promise.resolve(),
		credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "test-token" },
		detailGaps: [],
		emit: harness.emit,
		emitRecord: (stream, data, options) =>
			stream === "transactions" &&
			data.deleted === true &&
			typeof data.id === "string"
				? harness.emit({
						type: "RECORD",
						stream,
						key: data.id,
						data: { id: data.id },
						op: "delete",
						emitted_at: "2026-08-10T00:00:00Z",
					})
				: harness.emitRecord(stream, data, options),
		emittedAt: "2026-08-10T00:00:00Z",
		progress: () => Promise.resolve(),
		requestDetailGapPage: () => Promise.resolve([]),
		requested: new Map(streamNames.map((name) => [name, { name }])),
		scope: { streams: streamNames.map((name) => ({ name })) },
		sendInteraction: () => Promise.reject(new Error("not used")),
		state,
	};
	return {
		ctx,
		emitted: harness.emitted,
		messages: harness.protocolMessages,
		events: harness.events,
	};
}

const SCOPED_STREAMS = [
	["categories", "categories", ACCOUNT_1, ACCOUNT_2],
	["category_groups", "categories", ACCOUNT_1, ACCOUNT_2],
	["payees", "payees", ACCOUNT_1, ACCOUNT_2],
	["scheduled_transactions", "scheduled_transactions", ACCOUNT_1, ACCOUNT_2],
	["months", "months", `${BUDGET_A}|2026-04-01`, `${BUDGET_A}|2026-03-01`],
	[
		"month_categories",
		"months",
		`${BUDGET_A}:2026-04-01:${ACCOUNT_1}`,
		`${BUDGET_A}:2026-03-01:${ACCOUNT_1}`,
	],
] as const;

function scopedRowsRequest(
	endpoint: string,
	initialNarrow: boolean,
	calls: (number | undefined)[],
): YnabRequest {
	const category = (id: string) => ({
		id,
		name: "Fixture category",
		hidden: false,
		deleted: false,
		budgeted: 0,
		activity: 0,
		balance: 0,
	});
	const month = (date: string) => ({
		month: date,
		income: 0,
		budgeted: 0,
		activity: 0,
		to_be_budgeted: 0,
		deleted: false,
		categories: [category(ACCOUNT_1)],
	});
	return async <T>(
		path: string,
		_fixture: string,
		options?: { knowledge?: number },
	): Promise<T> => {
		if (path === "/budgets")
			return { data: { budgets: [budgetSummary(BUDGET_A)] } } as T;
		const prefix = `/budgets/${BUDGET_A}/`;
		assert.ok(path.startsWith(prefix));
		const resource = path.slice(prefix.length);
		if (resource.startsWith("months/")) {
			return { data: { month: month(resource.slice("months/".length)) } } as T;
		}
		assert.equal(resource, endpoint);
		calls.push(options?.knowledge);
		const firstOnly = initialNarrow || (options?.knowledge ?? 1) > 1;
		const ids = firstOnly ? [ACCOUNT_1] : [ACCOUNT_1, ACCOUNT_2];
		const dates = firstOnly ? ["2026-04-01"] : ["2026-04-01", "2026-03-01"];
		const rows =
			endpoint === "categories"
				? {
						category_groups: ids.map((id) => ({
							id,
							name: "Fixture group",
							hidden: false,
							deleted: false,
							categories: [category(id)],
						})),
					}
				: endpoint === "payees"
					? {
							payees: ids.map((id) => ({
								id,
								name: "Fixture payee",
								deleted: false,
							})),
						}
					: endpoint === "scheduled_transactions"
						? { scheduled_transactions: ids.map((id) => scheduledTxn(id)) }
						: { months: dates.map(month) };
		return { data: { ...rows, server_knowledge: 40 } } as T;
	};
}

const CHANGE_GATED_STREAMS = new Set<string>([
	"categories",
	"category_groups",
	"payees",
]);

for (const [stream, endpoint, firstId, otherId] of SCOPED_STREAMS) {
	test(`ynabCollect: widening ${stream} replays the older rows after a narrow receipt`, async () => {
		const streams =
			stream === "category_groups"
				? [stream, "categories"]
				: stream === "month_categories"
					? [stream, "months"]
					: [stream];
		const narrow = makeCtx(streams);
		const selection =
			stream === "months" || stream === "month_categories"
				? { name: stream, time_range: { since: "2026-04-01T00:00:00Z" } }
				: { name: stream, resources: [firstId] };
		narrow.ctx.requested.set(stream, selection);
		await ynabCollect(narrow.ctx, scopedRowsRequest(endpoint, true, []));
		assert.deepEqual(
			narrow.emitted
				.filter((row) => row.stream === stream)
				.map(({ data }) => data.id),
			[firstId],
		);
		const state: Record<string, unknown> = {};
		for (const message of narrow.messages) {
			if (message.type === "STATE") state[message.stream] = message.cursor;
		}
		assert.ok(state[stream], "the narrow sync must leave a checkpoint");
		const wide = makeCtx(streams, state);
		const calls: (number | undefined)[] = [];
		await ynabCollect(wide.ctx, scopedRowsRequest(endpoint, false, calls));
		// A stream with a change gate does not send the row it already sent.
		const expectedAfterWidening = CHANGE_GATED_STREAMS.has(stream)
			? [otherId]
			: [firstId, otherId].sort();
		assert.deepEqual(
			wide.emitted
				.filter((row) => row.stream === stream)
				.map(({ data }) => data.id)
				.sort(),
			expectedAfterWidening,
		);
		assert.deepEqual(calls, [1]);
	});
}

test("ynabCollect: an account held by selection can still be emitted when widened", async () => {
	const { request } = fakeRequest([
		{ id: BUDGET_A, accounts: [account(ACCOUNT_1), account(ACCOUNT_2)] },
	]);
	const narrow = makeCtx(["accounts"]);
	const originalEmit = narrow.ctx.emitRecord;
	narrow.ctx.isRecordSelected = (_stream, record) => record.id === ACCOUNT_1;
	narrow.ctx.emitRecord = (stream, record, options) =>
		record.id === ACCOUNT_1
			? originalEmit(stream, record, options)
			: Promise.resolve();
	await ynabCollect(narrow.ctx, request);
	assert.deepEqual(
		narrow.emitted.map(({ data }) => data.id),
		[ACCOUNT_1],
	);
	const checkpoint = narrow.messages.find(
		(message): message is Extract<EmittedMessage, { type: "STATE" }> =>
			message.type === "STATE" && message.stream === "accounts",
	);
	const wide = makeCtx(["accounts"], { accounts: checkpoint?.cursor });
	await ynabCollect(wide.ctx, request);
	assert.ok(wide.emitted.some(({ data }) => data.id === ACCOUNT_2));
	assert.equal(
		checkpoint,
		undefined,
		"the held account must not be checkpointed",
	);
});

function coverageFor(
	messages: EmittedMessage[],
	stream: string,
): Record<string, unknown> | undefined {
	return messages.find(
		(m) =>
			m.type === "DETAIL_COVERAGE" &&
			m.stream === stream &&
			m.state_stream === stream,
	) as Record<string, unknown> | undefined;
}

function hasCommittedState(
	messages: EmittedMessage[],
	stream: string,
): boolean {
	return messages.some((m) => m.type === "STATE" && m.stream === stream);
}

/** Build the coherence envelope a real projection would read from this run's
 *  facts and evaluate it through the shared, zero-I/O reference evaluator. */
function coherenceFor(
	messages: EmittedMessage[],
	stream: string,
	strategy: CoverageProofStrategy,
): ReturnType<typeof evaluateStreamCoherence> {
	const coverage = coverageFor(messages, stream);
	const envelope: StreamEvidenceEnvelope = {
		checkpoint: hasCommittedState(messages, stream) ? "committed" : null,
		...(coverage?.considered === undefined
			? {}
			: { considered: coverage.considered as number }),
		...(coverage?.covered === undefined
			? {}
			: { covered: coverage.covered as number }),
	};
	return evaluateStreamCoherence(envelope, { coverage_strategy: strategy });
}

const ALL_STREAMS = [
	"budgets",
	"accounts",
	"account_stats",
	"payee_locations",
	"scheduled_transactions",
];

test("YNAB composite record IDs match the fields that identify their row", () => {
	const month = "2026-08-01";
	const monthRow = {
		id: `${BUDGET_A}|${month}`,
		budget_id: BUDGET_A,
		month,
		income: 1,
		budgeted: 2,
		activity: -3,
		to_be_budgeted: 4,
		age_of_money: null,
		note: null,
		deleted: false,
	};
	const categoryRow = {
		id: `${BUDGET_A}:${month}:${PAYEE_1}`,
		budget_id: BUDGET_A,
		month,
		category_id: PAYEE_1,
		category_name: "Groceries",
		category_group_id: null,
		category_group_name: null,
		budgeted: 100,
		activity: -40,
		balance: 60,
		goal_type: null,
		goal_target: null,
		goal_percentage_complete: null,
		goal_months_to_budget: null,
		goal_creation_month: null,
		goal_under_funded: null,
		goal_overall_funded: null,
		goal_overall_left: null,
		hidden: false,
		note: null,
		deleted: false,
	};
	const statsRow = {
		id: `${ACCOUNT_1}:${month}`,
		account_id: ACCOUNT_1,
		account_name: "Checking",
		budget_id: BUDGET_A,
		observed_on: month,
		balance: 100,
		cleared_balance: 80,
		uncleared_balance: 20,
	};
	const cases = [
		["months", monthRow, [`${BUDGET_A}|bad`, `${BUDGET_B}|${month}`]],
		[
			"month_categories",
			categoryRow,
			[
				`${BUDGET_B}:${month}:${PAYEE_1}`,
				`${BUDGET_A}:2026-09-01:${PAYEE_1}`,
				`${BUDGET_A}:${month}:${PAYEE_LOC_1}`,
			],
		],
		[
			"account_stats",
			statsRow,
			[`${ACCOUNT_2}:${month}`, `${ACCOUNT_1}:2026-09-01`, `${ACCOUNT_1}:bad`],
		],
	] as const;
	for (const [stream, record, invalidIds] of cases) {
		assert.ok(
			validateRecord(stream, record).ok,
			`${stream}: accepts its own id`,
		);
		for (const id of invalidIds) {
			assert.equal(
				validateRecord(stream, { ...record, id }).ok,
				false,
				`${stream}: rejects ${id}`,
			);
		}
	}
});

// ─── Multi-budget, nonzero, fresh: every required stream proves coverage ──

test("ynabCollect: multi-budget fresh run proves coverage for every required-by-default stream plus account_stats", async () => {
	const fixtures: BudgetFixture[] = [
		{
			id: BUDGET_A,
			accounts: [
				account(ACCOUNT_1),
				account(ACCOUNT_2, { name: "Savings", type: "savings" }),
			],
			payeeLocations: [payeeLocation(PAYEE_LOC_1, PAYEE_1)],
			scheduledTransactions: [scheduledTxn(SCHEDULED_1)],
		},
		{
			id: BUDGET_B,
			accounts: [account(ACCOUNT_1)],
			payeeLocations: [],
			scheduledTransactions: [],
		},
	];
	const { request } = fakeRequest(fixtures);
	const { ctx, messages } = makeCtx(ALL_STREAMS);
	await ynabCollect(ctx, request);

	const accountsCov = coverageFor(messages, "accounts");
	assert.ok(accountsCov, "accounts declares self-coverage");
	assert.equal(
		accountsCov?.considered,
		3,
		"3 accounts total across both budgets",
	);
	assert.equal(accountsCov?.covered, 3, "all 3 accounted for");

	const statsCov = coverageFor(messages, "account_stats");
	assert.ok(
		statsCov,
		"account_stats declares an explicit disposition, not silence",
	);
	assert.equal(statsCov?.considered, 3);
	assert.equal(
		statsCov?.covered,
		3,
		"singleton_presence: every enumerated account is accounted for",
	);

	const payeeLocCov = coverageFor(messages, "payee_locations");
	assert.ok(payeeLocCov, "payee_locations declares self-coverage");
	assert.equal(
		payeeLocCov?.considered,
		1,
		"only budget A has a payee location",
	);
	assert.equal(payeeLocCov?.covered, 1);

	const schedCov = coverageFor(messages, "scheduled_transactions");
	assert.ok(schedCov, "scheduled_transactions declares self-coverage");
	assert.equal(schedCov?.considered, 1);
	assert.equal(schedCov?.covered, 1);

	const budgetsCov = coverageFor(messages, "budgets");
	assert.ok(budgetsCov, "budgets declares self-coverage");
	assert.equal(budgetsCov?.considered, 2);
	assert.equal(budgetsCov?.covered, 2);

	for (const [stream, strategy] of [
		["budgets", "full_inventory"],
		["accounts", "full_inventory"],
		["account_stats", "singleton_presence"],
		["payee_locations", "full_inventory"],
		["scheduled_transactions", "full_inventory"],
	] as const) {
		const verdict = coherenceFor(messages, stream, strategy);
		assert.equal(
			verdict.proven,
			true,
			`${stream}: coherence evaluator must read this run as proven`,
		);
		assert.equal(
			verdict.reason,
			"enumeration_boundary",
			`${stream}: proof came from a measured boundary`,
		);
	}
});

// ─── Zero budgets: no facts collected, coverage must not be fabricated ────

test("ynabCollect: zero-budget run emits no coverage for per-budget streams — a checkpoint alone is not proof", async () => {
	const { request } = fakeRequest([]);
	const { ctx, messages } = makeCtx(ALL_STREAMS);
	await ynabCollect(ctx, request);

	assert.equal(
		coverageFor(messages, "accounts"),
		undefined,
		"no budgets ran → no accounts coverage fabricated",
	);
	assert.equal(coverageFor(messages, "account_stats"), undefined);
	assert.equal(coverageFor(messages, "payee_locations"), undefined);
	assert.equal(coverageFor(messages, "scheduled_transactions"), undefined);

	// budgets itself is a single top-level call (not per-budget), so it DOES
	// enumerate and prove a genuine zero — verified-empty, not unmeasured.
	const budgetsCov = coverageFor(messages, "budgets");
	assert.ok(budgetsCov, "budgets still proves its own (empty) boundary");
	assert.equal(budgetsCov?.considered, 0);
	assert.equal(budgetsCov?.covered, 0);
	const budgetsVerdict = coherenceFor(messages, "budgets", "full_inventory");
	assert.equal(
		budgetsVerdict.proven,
		true,
		"budgets: genuine zero is proven-empty",
	);

	// accounts/payee_locations/scheduled_transactions never staged a
	// checkpoint (no budgets to iterate), so the coherence evaluator must
	// NOT read them as proven — the invariant this whole change exists to
	// guarantee: absence of evidence must not launder into `complete`.
	for (const [stream, strategy] of [
		["accounts", "full_inventory"],
		["payee_locations", "full_inventory"],
		["scheduled_transactions", "full_inventory"],
	] as const) {
		const verdict = coherenceFor(messages, stream, strategy);
		assert.equal(
			verdict.proven,
			false,
			`${stream}: zero budgets must not read as proven`,
		);
	}
});

test("ynabCollect: established zero streams prove empty only after a fresh provider traversal", async () => {
	const fixtures: BudgetFixture[] = [{ id: BUDGET_A }];
	const { request, knowledgeSeenFor, requestsFor } = fakeRequest(fixtures);
	const priorState = {
		category_groups: {
			[BUDGET_A]: {
				server_knowledge: 10,
				scope_fingerprint: "[null,null,null]",
			},
		},
		categories: {
			[BUDGET_A]: {
				server_knowledge: 10,
				scope_fingerprint: "[null,null,null]",
			},
		},
		payees: {
			[BUDGET_A]: {
				server_knowledge: 20,
				scope_fingerprint: "[null,null,null]",
			},
		},
		transactions: {
			[BUDGET_A]: {
				server_knowledge: 30,
				scope_fingerprint: UNSCOPED_TXNS,
				since_date: "2026-01-01",
			},
		},
		months: {
			[BUDGET_A]: {
				server_knowledge: 40,
				scope_fingerprint: "[null,null,null]",
			},
		},
		month_categories: {
			[BUDGET_A]: {
				last_fetched_month: "2026-07-01",
				server_knowledge: 40,
				scope_fingerprint: "[null,null,null]",
			},
		},
		scheduled_transactions: {
			[BUDGET_A]: {
				server_knowledge: 50,
				scope_fingerprint: "[null,null,null]",
			},
		},
	};
	const streams = [
		"category_groups",
		"categories",
		"payees",
		"transactions",
		"scheduled_transactions",
		"months",
		"month_categories",
	];
	const { ctx, messages } = makeCtx(streams, priorState);

	await ynabCollect(ctx, request);

	for (const stream of streams) {
		const coverage = coverageFor(messages, stream);
		assert.ok(
			coverage,
			`${stream}: successful full traversal emits zero proof`,
		);
		assert.equal(
			coverage?.considered,
			0,
			`${stream}: provider returned an empty inventory`,
		);
		assert.equal(
			coverage?.covered,
			0,
			`${stream}: empty inventory is fully covered`,
		);
		assert.equal(
			coherenceFor(messages, stream, "full_inventory").proven,
			true,
			`${stream}: zero is proven`,
		);
	}
	assert.equal(knowledgeSeenFor(`/budgets/${BUDGET_A}/categories`), undefined);
	assert.equal(knowledgeSeenFor(`/budgets/${BUDGET_A}/payees`), undefined);
	assert.equal(knowledgeSeenFor(`/budgets/${BUDGET_A}/transactions`), 1);
	assert.equal(knowledgeSeenFor(`/budgets/${BUDGET_A}/months`), undefined);
	assert.equal(
		knowledgeSeenFor(`/budgets/${BUDGET_A}/scheduled_transactions`),
		undefined,
	);
	assert.deepEqual(requestsFor(`/budgets/${BUDGET_A}/categories`), [
		10,
		undefined,
	]);
	assert.deepEqual(requestsFor(`/budgets/${BUDGET_A}/payees`), [20, undefined]);
	assert.deepEqual(requestsFor(`/budgets/${BUDGET_A}/transactions`), [
		undefined,
		30,
		1,
	]);
	assert.deepEqual(requestsFor(`/budgets/${BUDGET_A}/months`), [40, undefined]);
	assert.deepEqual(requestsFor(`/budgets/${BUDGET_A}/scheduled_transactions`), [
		50,
		undefined,
	]);
});

test("ynabCollect: a nonempty prior-cursor delta stays incremental", async () => {
	const fixtures: BudgetFixture[] = [
		{ id: BUDGET_A, scheduledTransactions: [scheduledTxn(SCHEDULED_1)] },
	];
	const { request, requestsFor } = fakeRequest(fixtures);
	const { ctx, messages } = makeCtx(["scheduled_transactions"], {
		scheduled_transactions: {
			[BUDGET_A]: {
				server_knowledge: 50,
				scope_fingerprint: "[null,null,null]",
			},
		},
	});

	await ynabCollect(ctx, request);

	assert.deepEqual(
		requestsFor(`/budgets/${BUDGET_A}/scheduled_transactions`),
		[50],
	);
	const coverage = coverageFor(messages, "scheduled_transactions");
	assert.equal(coverage?.considered, 1);
	assert.equal(coverage?.covered, 1);
});

// ─── Malformed row: covered must fall short of considered, never overclaim ─

test("ynabCollect: a malformed account/payee_location row leaves covered < considered, never silently aliased to the raw count", async () => {
	const fixtures: BudgetFixture[] = [
		{
			id: BUDGET_A,
			// Second account has a non-UUID id: validateRecord rejects it, the
			// runtime's real emitRecord SKIPs it, and it must NOT be counted as
			// covered even though the API "considered" it.
			accounts: [account(ACCOUNT_1), account("not-a-uuid")],
			payeeLocations: [
				payeeLocation(PAYEE_LOC_1, PAYEE_1),
				payeeLocation("also-not-a-uuid", PAYEE_1),
			],
			scheduledTransactions: [],
		},
	];
	const { request } = fakeRequest(fixtures);
	const { ctx, messages } = makeCtx(["accounts", "payee_locations"]);
	await ynabCollect(ctx, request);

	const accountsCov = coverageFor(messages, "accounts");
	assert.ok(accountsCov);
	assert.equal(
		accountsCov?.considered,
		2,
		"both rows were in the API response",
	);
	assert.equal(
		accountsCov?.covered,
		1,
		"only the valid row is covered — never aliased to the raw count of 2",
	);

	const payeeLocCov = coverageFor(messages, "payee_locations");
	assert.ok(payeeLocCov);
	assert.equal(payeeLocCov?.considered, 2);
	assert.equal(payeeLocCov?.covered, 1);

	// `full_inventory` is a window-bounding strategy for an ABSENT `covered`
	// count: once `considered` is measured and the checkpoint closes without
	// an explicit numerator, evaluateStreamCoherence proves the ENUMERATED
	// BOUNDARY on `collected` alone, because a closed window's `collected` may
	// legitimately read below `considered` for suppressed-unchanged rows (see
	// reference-contract/test/evidence-coherence.test.ts "a closed window
	// proves its measured boundary despite a changed-record-only collected
	// count"). That does NOT extend to an EXPLICIT `covered` numerator: when
	// the connector supplies one (as YNAB always does — see
	// AccountsBudgetFact's doc comment), it is a coverage numerator regardless
	// of strategy, so `covered: 1 < considered: 2` here is a genuine
	// boundary_shortfall — the window closing does not launder it, unlike an
	// absent-covered run. This is the exact real-world shape the
	// coverage-oracle covered-count fix exists to catch (a real YNAB
	// multi-budget run undercounting `account_stats`/`accounts`).
	const accountsVerdict = coherenceFor(messages, "accounts", "full_inventory");
	assert.equal(
		accountsVerdict.proven,
		false,
		"an explicit covered shortfall is a real gap, not proven by a closed window",
	);
	assert.equal(hasCommittedState(messages, "accounts"), false);

	const payeeLocVerdict = coherenceFor(
		messages,
		"payee_locations",
		"full_inventory",
	);
	assert.equal(payeeLocVerdict.proven, false);
	assert.equal(payeeLocVerdict.reason, "boundary_shortfall");
});

// ─── Steady-state connection: accounts/account_stats must keep proving
//     coverage on every run, not just the connection's first ever run ─────
//
// `/accounts` never returns a total-boundary count on its own — a
// `server_knowledge`-scoped call only returns changed rows — so
// `fetchBudgetAccounts` never sends `knowledge` at all: every call walks the
// full account list, which also supplies account types on transactions.
// A full list and a delta each cost one request. The full list makes
// `accounts`/`account_stats` provable
// on EVERY run, not just the first — matching manifest.json's declared
// `full_inventory` strategy, which the shared coherence oracle
// (coherence.ts) evaluates fresh per run with no "proven once, stays proven"
// concept. A live UAT connection (run #26 on the same connector instance)
// hit exactly this gap before the fix: `accounts`/`account_stats` fell back
// to checkpoint-only evidence forever after run 1.

test("ynabCollect: a run on an established (many-runs-old) connection still proves accounts/account_stats coverage, never sends a knowledge cursor to /accounts", async () => {
	const fixtures: BudgetFixture[] = [
		{ id: BUDGET_A, accounts: [account(ACCOUNT_1)] },
	];
	const { request, requestsFor } = fakeRequest(fixtures);

	// First run: fresh (no prior state) — proves the boundary and commits a
	// server_knowledge cursor (still recorded for other consumers of state,
	// even though collectAccounts itself no longer reads it back as a delta
	// scope).
	const first = makeCtx(["accounts", "account_stats"]);
	await ynabCollect(first.ctx, request);
	const firstCov = coverageFor(first.messages, "accounts");
	assert.ok(firstCov, "fresh run proves accounts coverage");
	assert.equal(firstCov?.considered, 1);
	const expectedAccount = {
		id: ACCOUNT_1,
		budget_id: BUDGET_A,
		name: "Checking",
		type: "checking",
		on_budget: true,
		closed: false,
		transfer_payee_id: null,
		direct_import_linked: null,
		direct_import_in_error: null,
		last_reconciled_at: null,
		note: null,
		debt_interest_rates: null,
		debt_minimum_payments: null,
		debt_escrow_amounts: null,
		deleted: false,
	};
	function expectedStats(run: ReturnType<typeof makeCtx>) {
		const state = run.messages.find(
			(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
				m.type === "STATE" && m.stream === "account_stats",
		);
		assert.ok(state, "run commits the observation day");
		const { observed_on } = state.cursor as Record<string, unknown>;
		assert.ok(typeof observed_on === "string");
		assert.match(observed_on, /^\d{4}-\d{2}-\d{2}$/);
		return {
			stream: "account_stats",
			data: {
				id: `${ACCOUNT_1}:${observed_on}`,
				account_id: ACCOUNT_1,
				account_name: "Checking",
				budget_id: BUDGET_A,
				observed_on,
				balance: 100_000,
				cleared_balance: 100_000,
				uncleared_balance: 0,
			},
		};
	}
	assert.deepEqual(first.emitted, [
		{ stream: "accounts", data: expectedAccount },
		expectedStats(first),
	]);

	const stateMsg = first.messages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "accounts",
	);
	assert.ok(stateMsg, "fresh run commits an accounts STATE cursor");

	// Second run: reuse the persisted cursor, exactly as a long-running
	// connection's scheduler would. If `collectAccounts` still gated on
	// `knowledge === undefined`, this would be the incremental/non-fresh path
	// and coverage would silently stop being provable forever after.
	const second = makeCtx(["accounts", "account_stats"], {
		accounts: stateMsg.cursor as Record<string, unknown>,
	});
	await ynabCollect(second.ctx, request);

	assert.deepEqual(
		requestsFor(`/budgets/${BUDGET_A}/accounts`),
		[undefined, undefined],
		"neither inventory pass sends a knowledge cursor",
	);
	assert.deepEqual(second.emitted, [expectedStats(second)]);

	const secondCov = coverageFor(second.messages, "accounts");
	assert.ok(
		secondCov,
		"a run on an established connection still proves accounts coverage",
	);
	assert.equal(secondCov?.considered, 1);
	assert.equal(secondCov?.covered, 1);
	assert.ok(
		coverageFor(second.messages, "account_stats"),
		"account_stats also still proves coverage",
	);

	const accountsVerdict = coherenceFor(
		second.messages,
		"accounts",
		"full_inventory",
	);
	assert.equal(
		accountsVerdict.proven,
		true,
		"an established connection's run must still read as proven",
	);
	assert.equal(accountsVerdict.reason, "enumeration_boundary");

	// Simulate a third run — the exact shape of the live UAT connection this
	// regression came from (dozens of runs deep). Coverage must still hold;
	// this is not a one-time "second run" exception.
	const thirdStateMsg = second.messages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "accounts",
	);
	assert.ok(thirdStateMsg);
	const third = makeCtx(["accounts", "account_stats"], {
		accounts: thirdStateMsg.cursor as Record<string, unknown>,
	});
	await ynabCollect(third.ctx, request);
	assert.ok(
		coverageFor(third.messages, "accounts"),
		"a third run on the same connection still proves coverage",
	);
	const thirdVerdict = coherenceFor(
		third.messages,
		"accounts",
		"full_inventory",
	);
	assert.equal(thirdVerdict.proven, true);
});

// ─── Full-walk semantics: an account absent from a later full list was
//     genuinely deleted, and its fingerprint must be pruned from committed
//     STATE ─────────────────────────────────────────────────────────────────
//
// This is only safe because `collectAccounts` never sends a `knowledge`
// cursor (see above) — a partial delta could never license a prune, since an
// id absent from a delta might just be unchanged, not deleted. Once every
// call is a full walk, an id genuinely missing this run MUST be dropped from
// `newState.accounts[budgetId].fingerprints`, or a future re-creation of the
// same id would silently no-op against the stale fingerprint instead of
// re-emitting. One list can be wrong, so `settleMissing` prunes it only once it
// was missing for 7 days and in three saved runs — this test asserts the
// deleted account's fingerprint is then actually gone from the committed
// cursor, not just that the record wasn't re-emitted.

test("ynabCollect: an account missing for 7 days and three runs is pruned from committed accounts STATE", async () => {
	const runOneFixtures: BudgetFixture[] = [
		{ id: BUDGET_A, accounts: [account(ACCOUNT_1), account(ACCOUNT_2)] },
	];
	const { request: requestOne } = fakeRequest(runOneFixtures);

	const first = makeCtx(["accounts"]);
	await ynabCollect(first.ctx, requestOne);

	const firstStateMsg = first.messages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "accounts",
	);
	assert.ok(firstStateMsg, "run 1 commits an accounts STATE cursor");
	const firstCursor = firstStateMsg.cursor as Record<
		string,
		{ fingerprints?: Record<string, string> }
	>;
	const firstFingerprints = firstCursor[BUDGET_A]?.fingerprints ?? {};
	assert.ok(
		ACCOUNT_1 in firstFingerprints,
		"run 1's committed STATE fingerprints ACCOUNT_1",
	);
	assert.ok(
		ACCOUNT_2 in firstFingerprints,
		"run 1's committed STATE fingerprints ACCOUNT_2",
	);

	// Run 2: the same budget's full account list now omits ACCOUNT_2 entirely
	// (closed and purged at the source, not merely marked `deleted: true`) —
	// the only way `/accounts` can signal a deletion on a full walk.
	const runTwoFixtures: BudgetFixture[] = [
		{ id: BUDGET_A, accounts: [account(ACCOUNT_1)] },
	];
	const { request: requestTwo } = fakeRequest(runTwoFixtures);

	const second = makeCtx(["accounts"], {
		accounts: firstStateMsg.cursor as Record<string, unknown>,
	});
	await ynabCollect(second.ctx, requestTwo);

	const secondStateMsg = second.messages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "accounts",
	);
	assert.ok(secondStateMsg, "run 2 commits an accounts STATE cursor");
	const secondCursor = secondStateMsg.cursor as Record<
		string,
		{ fingerprints?: Record<string, string> }
	>;
	const secondFingerprints = secondCursor[BUDGET_A]?.fingerprints ?? {};

	assert.ok(
		ACCOUNT_1 in secondFingerprints,
		"ACCOUNT_1 is still present this run, so its fingerprint must survive into committed STATE",
	);
	assert.ok(
		ACCOUNT_2 in secondFingerprints,
		"one list without ACCOUNT_2 is not proof of deletion, so run 2 keeps its fingerprint",
	);

	const { request: requestThree } = fakeRequest(runTwoFixtures);
	// The position after three runs without ACCOUNT_2, the first one long ago.
	const third = makeCtx(["accounts"], {
		accounts: {
			[BUDGET_A]: {
				...secondCursor[BUDGET_A],
				missed: { [ACCOUNT_2]: ["2026-08-01", "2026-08-03", "2026-08-05"] },
			},
		},
	});
	await ynabCollect(third.ctx, requestThree);
	const thirdStateMsg = third.messages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "accounts",
	);
	assert.ok(thirdStateMsg, "the last run commits an accounts STATE cursor");
	const thirdFingerprints =
		(
			thirdStateMsg.cursor as Record<
				string,
				{ fingerprints?: Record<string, string> }
			>
		)[BUDGET_A]?.fingerprints ?? {};
	assert.ok(
		!(ACCOUNT_2 in thirdFingerprints),
		"the list after that wait removes ACCOUNT_2's fingerprint, or a re-created ACCOUNT_2 would silently no-op against the stale entry",
	);

	const secondCov = coverageFor(second.messages, "accounts");
	assert.equal(
		secondCov?.considered,
		1,
		"run 2's boundary is 1 account — the deleted account is not double-counted",
	);
});

// A dedicated "regression pin" test was deliberately NOT added as a separate
// scenario: the first test's `assert.ok(accountsCov)`/`assert.ok(payeeLocCov)`
// (and the loop asserting every required stream's coherence verdict) already
// fail hard if a future edit deletes the `emitDetailCoverage` call for any of
// these streams — a second `ynabCollect` invocation to re-prove the identical
// fact would add fake-fixture calls without adding coverage. Each
// `ynabCollect` call below is real production orchestration end to end, with
// only the `request` boundary faked; this file intentionally keeps their
// count to the minimum the distinct scenarios (fresh/zero/malformed/
// incremental) require.

test("money rows keep their milliunits and receive only their own budget's ISO currency", async () => {
	const fixture = (stream: string): Record<string, unknown> =>
		JSON.parse(
			readFileSync(
				new URL(
					"./fixtures/scrubbed/pilot-real-shape/records/" + stream + ".jsonl",
					import.meta.url,
				),
				"utf8",
			)
				.trim()
				.split("\n")[0]!,
		);
	const exportedTransaction = fixture("transactions");
	const exportedAccount = {
		...fixture("accounts"),
		...fixture("account_stats"),
		id: ACCOUNT_1,
	};
	const exportedCategory = fixture("categories");
	const exportedScheduled = fixture("scheduled_transactions");
	const streams = [
		"accounts",
		"account_stats",
		"categories",
		"transactions",
		"scheduled_transactions",
	];
	const { ctx, emitted } = makeCtx(streams);
	const budgetCurrencies = new Map([
		[BUDGET_A, "CAD"],
		[BUDGET_B, "EUR"],
		[PAYEE_1, undefined],
	]);
	const request = <T>(path: string): Promise<T> => {
		if (path === "/budgets") {
			return Promise.resolve({
				data: {
					budgets: [...budgetCurrencies].map(([id, iso_code]) => ({
						...budgetSummary(id),
						...(iso_code ? { currency_format: { iso_code } } : {}),
					})),
				},
			} as T);
		}
		const [, budgetId, resource] =
			path.match(/^\/budgets\/([^/]+)\/(.+)$/) ?? [];
		assert.ok(budgetId && budgetCurrencies.has(budgetId), path);
		// The provider's own currency on a split must never survive: the budget decides.
		const split = [
			{
				id: PAYEE_LOC_1,
				amount: -1_000,
				memo: "split",
				currency_iso_code: "GBP",
			},
		];
		const byResource: Record<string, unknown> = {
			accounts: [exportedAccount],
			category_groups: [
				{
					id: ACCOUNT_2,
					name: "Everyday",
					hidden: false,
					deleted: false,
					categories: [exportedCategory],
				},
			],
			scheduled_transactions: [
				{ ...exportedScheduled, id: SCHEDULED_1, subtransactions: split },
			],
			transactions: [{ ...exportedTransaction, subtransactions: split }],
		};
		const key = resource === "categories" ? "category_groups" : resource;
		assert.ok(key && Object.hasOwn(byResource, key), path);
		return Promise.resolve({
			data: { [key]: byResource[key], server_knowledge: 1 },
		} as T);
	};
	await ynabCollect(ctx, request);
	for (const stream of streams) {
		const records = emitted.filter((entry) => entry.stream === stream);
		assert.equal(records.length, 3, stream);
		for (const { data } of records) {
			const code = budgetCurrencies.get(String(data.budget_id));
			assert.equal(data.currency_iso_code, code, stream);
			if (code === undefined)
				assert.equal(Object.hasOwn(data, "currency_iso_code"), false);
			if (stream !== "transactions" && stream !== "scheduled_transactions")
				continue;
			assert.equal(
				data.amount,
				stream === "transactions"
					? exportedTransaction.amount
					: exportedScheduled.amount,
			);
			assert.deepEqual(data.subtransactions, [
				{
					id: PAYEE_LOC_1,
					amount: -1_000,
					memo: "split",
					...(code === undefined ? {} : { currency_iso_code: code }),
				},
			]);
		}
	}
});

const TXN_PATH = `/budgets/${BUDGET_A}/transactions`;
const ORDINARY_TXN = "66666666-6666-4666-8666-666666666666";
const HISTORICAL_TXN = "77777777-7777-4777-8777-777777777777";

function txn(id: string, fields: Record<string, unknown> = {}) {
	return {
		id,
		date: "2026-04-10",
		account_id: ACCOUNT_1,
		amount: -1000,
		approved: true,
		cleared: "cleared",
		deleted: false,
		...fields,
	};
}

type TxnAnswer = (options: {
	knowledge?: number;
	sinceDate?: string;
}) => unknown;
function txnRequest(
	window: TxnAnswer,
	detail?: (id: string) => unknown,
): YnabRequest {
	const delegate = fakeRequest([{ id: BUDGET_A }]).request;
	return async <T>(
		endpoint: string,
		token: string,
		options = {},
	): Promise<T> => {
		if (endpoint === TXN_PATH) return window(options) as T;
		if (detail && endpoint.startsWith(`${TXN_PATH}/`))
			return detail(
				decodeURIComponent(endpoint.slice(TXN_PATH.length + 1)),
			) as T;
		return await delegate<T>(endpoint, token, options);
	};
}

function txnCursor(run: ReturnType<typeof makeCtx>) {
	const message = run.messages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "transactions",
	);
	assert.ok(message);
	const budget = (message.cursor as Record<string, Record<string, unknown>>)[
		BUDGET_A
	];
	assert.ok(budget);
	return budget;
}

function assertTransactionsBeforeState(run: ReturnType<typeof makeCtx>) {
	const stateAt = run.events.findIndex(
		(e) =>
			e.kind === "message" &&
			e.message.type === "STATE" &&
			e.message.stream === "transactions",
	);
	const rowAt = run.events.findLastIndex(
		(e) => e.kind === "record" && e.stream === "transactions",
	);
	assert.ok(
		rowAt >= 0 && stateAt > rowAt,
		"STATE follows the last transaction record",
	);
}

test("YNAB first transaction run explicitly requests its whole history", async () => {
	const run = makeCtx(["transactions"]);
	await ynabCollect(
		run.ctx,
		txnRequest((options) => {
			assert.deepEqual(options, { sinceDate: "1900-01-01" });
			return {
				data: {
					transactions: [txn(HISTORICAL_TXN, { date: "2008-01-01" })],
					server_knowledge: 50,
				},
			};
		}),
	);
	assert.equal(run.emitted[0]?.data.id, HISTORICAL_TXN);
	assert.equal(txnCursor(run).history_backfilled, true);
	assertTransactionsBeforeState(run);
});

test("YNAB scoped first run does not mark the whole history backfilled", async () => {
	const run = makeCtx(["transactions"]);
	run.ctx.requested.set("transactions", {
		name: "transactions",
		time_range: { since: "2026-01-01T00:00:00Z" },
	});
	await ynabCollect(
		run.ctx,
		txnRequest((options) => {
			assert.deepEqual(options, { sinceDate: "2026-01-01" });
			return {
				data: { transactions: [txn(ORDINARY_TXN)], server_knowledge: 50 },
			};
		}),
	);
	assert.equal(run.emitted[0]?.data.id, ORDINARY_TXN);
	assert.equal(txnCursor(run).history_backfilled, undefined);
	assertTransactionsBeforeState(run);
});

test("YNAB existing cursor fills old history once, with delta taking precedence", async () => {
	const run = makeCtx(["transactions"], {
		transactions: {
			[BUDGET_A]: {
				server_knowledge: 40,
				scope_fingerprint: UNSCOPED_TXNS,
				hidden_match_reconciled: true,
			},
		},
	});
	const calls: Array<{ knowledge?: number; sinceDate?: string }> = [];
	const request = txnRequest((options) => {
		calls.push(options);
		const rows =
			options.knowledge === undefined
				? [
						txn(HISTORICAL_TXN, { date: "2008-01-01" }),
						txn(ORDINARY_TXN, { amount: -2000 }),
					]
				: [txn(ORDINARY_TXN, { amount: -3000 })];
		return { data: { transactions: rows, server_knowledge: 50 } };
	});
	await ynabCollect(run.ctx, request);
	assert.deepEqual(calls, [
		{ sinceDate: "1900-01-01" },
		{ knowledge: 40, sinceDate: F },
	]);
	assert.deepEqual(
		run.emitted.map(({ data }) => [data.id, data.amount]),
		[
			[HISTORICAL_TXN, -1000],
			[ORDINARY_TXN, -3000],
		],
	);
	assert.deepEqual(txnCursor(run), {
		server_knowledge: 50,
		scope_fingerprint: UNSCOPED_TXNS,
		history_backfilled: true,
		hidden_match_reconciled: true,
	});
	assertTransactionsBeforeState(run);
	calls.length = 0;
	await ynabCollect(
		makeCtx(["transactions"], { transactions: { [BUDGET_A]: txnCursor(run) } })
			.ctx,
		request,
	);
	assert.deepEqual(calls, [{ knowledge: 50, sinceDate: F }]);
});

test("YNAB failed history backfill leaves its marker unset without blocking the delta", async () => {
	const run = makeCtx(["transactions"], {
		transactions: {
			[BUDGET_A]: {
				server_knowledge: 40,
				scope_fingerprint: UNSCOPED_TXNS,
				hidden_match_reconciled: true,
			},
		},
	});
	await ynabCollect(
		run.ctx,
		txnRequest((options) => {
			if (options.knowledge === undefined)
				throw new YnabHttpError(429, "fixture rate limit");
			return {
				data: { transactions: [txn(ORDINARY_TXN)], server_knowledge: 50 },
			};
		}),
	);
	assert.deepEqual(txnCursor(run), {
		server_knowledge: 50,
		scope_fingerprint: UNSCOPED_TXNS,
		hidden_match_reconciled: true,
	});
	assert.equal(run.emitted[0]?.data.id, ORDINARY_TXN);
	assertTransactionsBeforeState(run);
});

const H = "eeeeeeee-eeee-4eee-8eee-000000000099";
const S = "ffffffff-ffff-4fff-8fff-000000000099";
const F = "1900-01-01";
const UNSCOPED_TXNS = "[null,null]";
const pair = (id = H, partner = S) =>
	txn(id, { import_id: "fixture-import", matched_transaction_id: partner });
const txnWindow = (transactions: unknown[], knowledge = 50) => ({
	data: { transactions, server_knowledge: knowledge },
});
const missingMatch = () => new YnabHttpError(404, "fixture not found");

function queueRun(cursor: Record<string, unknown> = {}) {
	return makeCtx(["transactions"], {
		transactions: {
			[BUDGET_A]: {
				server_knowledge: 40,
				scope_fingerprint: UNSCOPED_TXNS,
				history_backfilled: true,
				hidden_match_reconciled: true,
				...cursor,
			},
		},
	});
}

function deletes(run: ReturnType<typeof makeCtx>) {
	return run.messages.flatMap((m) =>
		m.type === "RECORD" && m.op === "delete" && m.stream === "transactions"
			? [m]
			: [],
	);
}

test("YNAB confirms both rows by detail when the candidate queue is small", async () => {
	const run = queueRun();
	const calls: Array<string | number | undefined> = [];
	const details: string[] = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge, sinceDate }) => {
				calls.push(knowledge ?? sinceDate);
				return knowledge === undefined
					? txnWindow([{ ...pair(S, H), amount: -1234 }], 51)
					: txnWindow([pair(), pair(S, H)]);
			},
			(id) => {
				details.push(id);
				if (id === H) throw missingMatch();
				return { data: { transaction: txn(id, { amount: -1234 }) } };
			},
		),
	);
	assert.deepEqual(calls, [40]);
	assert.deepEqual(details, [H, S]);
	assert.deepEqual(
		deletes(run).map((m) => [m.key, m.data]),
		[[H, { id: H }]],
	);
	assert.deepEqual(
		run.emitted.map(({ data }) => [data.id, data.amount]),
		[[S, -1234]],
	);
	assert.equal(txnCursor(run).pending_hidden_check, undefined);
	assert.ok(
		run.events.findIndex(
			(e) => e.kind === "message" && e.message.type === "RECORD",
		) <
			run.events.findIndex(
				(e) =>
					e.kind === "message" &&
					e.message.type === "STATE" &&
					e.message.stream === "transactions",
			),
	);
	assertTransactionsBeforeState(run);
});

test("YNAB drains 62 hidden current rows across two syncs without holding the cursor", async () => {
	const ids = Array.from(
		{ length: 62 },
		(_, i) => `eeeeeeee-eeee-4eee-8eee-${String(i).padStart(12, "0")}`,
	);
	const reads: string[] = [];
	const req = txnRequest(
		({ knowledge }) =>
			knowledge === undefined
				? txnWindow([], 61)
				: knowledge === 40
					? txnWindow(ids.map((id) => pair(id)))
					: txnWindow([], 60),
		(id) => {
			reads.push(id);
			throw missingMatch();
		},
	);
	const first = queueRun();
	await ynabCollect(first.ctx, req);
	assert.deepEqual(reads, ids.slice(0, 60));
	assert.equal(txnCursor(first).server_knowledge, 50);
	assert.deepEqual(txnCursor(first).pending_hidden_check, ids.slice(60));
	assert.equal(deletes(first).length, 60);
	const second = queueRun(txnCursor(first));
	reads.length = 0;
	await ynabCollect(second.ctx, req);
	assert.deepEqual(reads, ids.slice(60));
	assert.deepEqual(
		deletes(second).map((m) => m.key),
		ids.slice(60),
	);
	assert.equal(txnCursor(second).server_knowledge, 60);
	assert.equal(txnCursor(second).pending_hidden_check, undefined);
});

test("YNAB keeps failed and malformed detail rows queued and counts them as uncovered", async () => {
	const run = queueRun();
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge }) =>
				knowledge === undefined
					? txnWindow([])
					: txnWindow([pair(), pair(S, H), txn(ORDINARY_TXN)]),
			(id) => {
				if (id === H) throw new YnabHttpError(500, "fixture unavailable");
				return { data: { transaction: txn(id, { amount: 1.25 }) } };
			},
		),
	);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H, S]);
	assert.equal(txnCursor(run).server_knowledge, 50);
	assert.equal(deletes(run).length, 0);
	const coverage = coverageFor(run.messages, "transactions");
	assert.equal(coverage?.considered, 3);
	assert.equal(coverage?.covered, 1);
});

test("YNAB: a transaction that stays unreadable is asked for in each sync while the position moves on", async () => {
	let readable = false;
	const windows: unknown[] = [];
	const request = txnRequest(
		(options) => {
			windows.push(options);
			return options.knowledge === undefined
				? txnWindow([{ ...pair(), amount: 1.25 }, txn(ORDINARY_TXN)], 50)
				: txnWindow([], options.knowledge === 1 ? 60 : options.knowledge + 10);
		},
		(id) => ({
			data: { transaction: txn(id, readable ? {} : { amount: 1.25 }) },
		}),
	);
	let state: Record<string, unknown> = {};
	const sync = async () => {
		const run = makeCtx(["transactions"], state);
		await ynabCollect(run.ctx, request);
		assert.equal(
			run.messages.some((message) => message.type === "SKIP_RESULT"),
			false,
			"the server drops the position of a list with a skip",
		);
		state = { transactions: { [BUDGET_A]: txnCursor(run) } };
		return {
			ids: run.emitted.map(({ data }) => data.id),
			pending: txnCursor(run).pending_hidden_check,
		};
	};
	assert.deepEqual(await sync(), { ids: [ORDINARY_TXN], pending: [H] });
	assert.deepEqual(await sync(), { ids: [], pending: [H] });
	readable = true;
	assert.deepEqual(await sync(), { ids: [H], pending: undefined });
	assert.deepEqual(windows, [
		{ sinceDate: F },
		{ knowledge: 50, sinceDate: F },
		{ knowledge: 1, sinceDate: F },
		{ knowledge: 60, sinceDate: F },
	]);
});

test("YNAB emits a valid detail row, and an own-id 404 needs no surviving partner", async () => {
	const run = queueRun();
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge }) =>
				knowledge === undefined
					? txnWindow([])
					: txnWindow([pair(), pair(S, H)]),
			(id) => {
				if (id === H) throw missingMatch();
				return { data: { transaction: txn(id, { deleted: true }) } };
			},
		),
	);
	assert.deepEqual(
		deletes(run).map((m) => m.key),
		[S, H],
	);
	assert.equal(txnCursor(run).pending_hidden_check, undefined);

	const live = queueRun();
	await ynabCollect(
		live.ctx,
		txnRequest(
			({ knowledge }) =>
				knowledge === undefined ? txnWindow([]) : txnWindow([pair()]),
			(id) => ({ data: { transaction: txn(id, { amount: -6700 }) } }),
		),
	);
	assert.deepEqual(
		live.emitted.map(({ data }) => [data.id, data.amount]),
		[[H, -6700]],
	);
	assert.equal(deletes(live).length, 0);
	assert.equal(txnCursor(live).pending_hidden_check, undefined);
});

test("YNAB failed list and nonconfirming details leave candidates pending without emitting", async () => {
	const run = queueRun();
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge }) => {
				if (knowledge === undefined)
					throw new YnabHttpError(503, "fixture list unavailable");
				return txnWindow([pair(), pair(S, H)]);
			},
			() => {
				throw new YnabHttpError(500, "fixture detail unavailable");
			},
		),
	);
	assert.equal(run.emitted.length, 0);
	assert.equal(deletes(run).length, 0);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H, S]);
});

test("YNAB replay feeds the pending list and marks only successful unscoped enumeration", async () => {
	const run = queueRun({ hidden_match_reconciled: undefined });
	const calls: Array<string | number | undefined> = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge, sinceDate }) => {
				calls.push(knowledge ?? sinceDate);
				if (knowledge === undefined) return txnWindow([]);
				return txnWindow(
					knowledge === 1 ? [pair(), txn(HISTORICAL_TXN)] : [txn(ORDINARY_TXN)],
				);
			},
			() => {
				throw new YnabHttpError(500, "fixture");
			},
		),
	);
	assert.deepEqual(calls, [40, 1]);
	assert.deepEqual(
		run.emitted.map(({ data }) => data.id),
		[ORDINARY_TXN],
	);
	assert.equal(txnCursor(run).hidden_match_reconciled, true);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H]);
});

test("YNAB with no candidates or pending work does not read a confirmation list", async () => {
	const run = queueRun();
	await ynabCollect(
		run.ctx,
		txnRequest(
			(options) => {
				assert.deepEqual(options, { knowledge: 40, sinceDate: F });
				return txnWindow([txn(ORDINARY_TXN)]);
			},
			() => assert.fail("ordinary transaction must not use detail"),
		),
	);
	assert.equal(run.emitted.length, 1);
});

test("YNAB rate limit stops details; pending tombstones survive resource and date gates", async () => {
	const run = txnWire(
		{
			hidden_match_reconciled: undefined,
			pending_hidden_check: [H, S],
		},
		{
			time_range: { since: "2026-06-01" },
			resources: [H],
		},
	);
	const reads: string[] = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			() => txnWindow([]),
			(id) => {
				reads.push(id);
				throw missingMatch();
			},
		),
	);
	assert.deepEqual(reads, [H, S]);
	assert.deepEqual(run.ids(), []);
	// The scoped wire cannot deliver one ID at all, or a dateless
	// tombstone for the other. Neither absence is an acknowledgment.
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H, S]);

	const limited = queueRun({ pending_hidden_check: [H, S] });
	reads.length = 0;
	await ynabCollect(
		limited.ctx,
		txnRequest(
			() => txnWindow([]),
			(id) => {
				reads.push(id);
				throw new Error("ynab_rate_limited");
			},
		),
	);
	assert.deepEqual(reads, [H]);
	assert.deepEqual(txnCursor(limited).pending_hidden_check, [S, H]);
	assert.equal(deletes(limited).length, 0);
});

test("YNAB moves a failing detail behind untried work and honors explicit deletions", async () => {
	const ids = Array.from(
		{ length: 61 },
		(_, i) => `eeeeeeee-eeee-4eee-8eee-${String(i).padStart(12, "0")}`,
	);
	const [failing] = ids;
	assert.ok(failing);
	const seen: string[] = [];
	const req = txnRequest(
		({ knowledge }) =>
			knowledge === undefined
				? txnWindow([], 60)
				: knowledge === 40
					? txnWindow(ids.map((id) => pair(id)))
					: txnWindow([txn(S, { deleted: true })], 60),
		(id) => {
			seen.push(id);
			if (id === failing)
				throw new YnabHttpError(500, "fixture detail unavailable");
			throw missingMatch();
		},
	);
	const first = queueRun();
	await ynabCollect(first.ctx, req);
	assert.deepEqual(txnCursor(first).pending_hidden_check, [
		ids.at(-1),
		failing,
	]);
	const second = queueRun(txnCursor(first));
	seen.length = 0;
	await ynabCollect(second.ctx, req);
	assert.deepEqual(seen, [ids.at(-1), failing]);
	assert.deepEqual(txnCursor(second).pending_hidden_check, [failing]);
	assert.deepEqual(
		deletes(second).map(({ key, data }) => [key, data]),
		[
			[S, { id: S }],
			[ids.at(-1), { id: ids.at(-1) }],
		],
	);
});

test("scope fix: widening a dated sync restores the history floor", async () => {
	const first = makeCtx(["transactions"]);
	first.ctx.requested.set("transactions", {
		name: "transactions",
		time_range: { since: "2026-01-01" },
	});
	await ynabCollect(
		first.ctx,
		txnRequest(() => txnWindow([], 40)),
	);
	const next = queueRun(txnCursor(first));
	// Preserve the actual first checkpoint, including absent markers.
	next.ctx.state.transactions = { [BUDGET_A]: txnCursor(first) };
	const floors: string[] = [];
	await ynabCollect(
		next.ctx,
		txnRequest(({ knowledge, sinceDate }) => {
			if (sinceDate) floors.push(sinceDate);
			return txnWindow(
				knowledge === 1 ? [txn(HISTORICAL_TXN, { date: "2008-01-01" })] : [],
			);
		}),
	);
	assert.deepEqual(floors, [F]);
	assert.equal(txnCursor(next).history_backfilled, undefined);
	assert.equal(txnCursor(next).hidden_match_reconciled, true);
	assert.equal(txnCursor(next).scope_fingerprint, UNSCOPED_TXNS);
	assert.equal(txnCursor(next).since_date, undefined);
	assert.equal(next.emitted[0]?.data.id, HISTORICAL_TXN);
});

test("scope fix: a resource filter keeps a hidden own-id deletion pending until widening", async () => {
	const run = txnWire({}, { resources: [S] });
	const seen: string[] = [];
	const request = txnRequest(
		() => txnWindow([pair(), txn(S), txn(ORDINARY_TXN)]),
		(id) => {
			seen.push(id);
			throw missingMatch();
		},
	);
	await ynabCollect(run.ctx, request);
	assert.deepEqual(seen, [H]);
	assert.deepEqual(run.ids(), [S]);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H]);
	assert.equal(txnCursor(run).server_knowledge, 50);
	const wide = txnWire(txnCursor(run));
	await ynabCollect(wide.ctx, request);
	assert.deepEqual(
		wide.messages
			.filter((m) => m.type === "RECORD" && m.op === "delete")
			.map((m) => (m.type === "RECORD" ? [m.key, m.data] : null)),
		[[H, { id: H }]],
	);
});

test("scope fix: a live detail outside the current time range stays pending until unscoped sync", async () => {
	const run = queueRun({ pending_hidden_check: [H] });
	run.ctx.requested.set("transactions", {
		name: "transactions",
		time_range: { since: "2026-05-01" },
	});
	const seen: string[] = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge }) =>
				knowledge === undefined
					? txnWindow([txn(H, { date: "2019-01-01" })])
					: txnWindow([pair()]),
			(id) => {
				seen.push(id);
				return { data: { transaction: txn(id, { date: "2019-01-01" }) } };
			},
		),
	);
	assert.deepEqual(
		seen,
		[H],
		"a small queue resolves directly, without a full history read",
	);
	assert.deepEqual(run.emitted, []);
	assert.deepEqual(deletes(run), []);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H]);

	const later = queueRun(txnCursor(run));
	await ynabCollect(
		later.ctx,
		txnRequest(
			() => txnWindow([], 51),
			(id) => ({ data: { transaction: txn(id, { date: "2019-01-01" }) } }),
		),
	);
	assert.deepEqual(
		later.emitted.map(({ data }) => data.id),
		[H],
	);
	assert.equal(txnCursor(later).pending_hidden_check, undefined);
});

test("scope fix: a resource-only run emits unselected ordinary rows without claiming full history", async () => {
	const run = makeCtx(["transactions"]);
	run.ctx.requested.set("transactions", {
		name: "transactions",
		resources: [S],
	});
	await ynabCollect(
		run.ctx,
		txnRequest(() => txnWindow([txn(S), txn(ORDINARY_TXN)])),
	);
	assert.equal(txnCursor(run).history_backfilled, undefined);
	assert.equal(txnCursor(run).hidden_match_reconciled, undefined);
	assert.deepEqual(
		run.emitted.map(({ data }) => data.id),
		[S, ORDINARY_TXN],
	);
});

test("scope fix: an invalid observation cannot clear an existing pending ID", async () => {
	const run = queueRun({ pending_hidden_check: [H] });
	const seen: string[] = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			() => txnWindow([txn(H, { amount: 1.25 })]),
			(id) => {
				seen.push(id);
				throw new YnabHttpError(500, "unavailable");
			},
		),
	);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H]);
	assert.equal(txnCursor(run).server_knowledge, 50);
	assert.equal(run.emitted.length, 0);
	assert.equal(deletes(run).length, 0);
	assert.deepEqual(seen, [H]);
	assert.equal(coverageFor(run.messages, "transactions")?.considered, 1);
	assert.equal(coverageFor(run.messages, "transactions")?.covered, 0);
});

test("scope fix: a failed required replay cannot turn a full list into a fresh empty proof", async () => {
	const run = queueRun({ hidden_match_reconciled: undefined });
	const queries: Array<{ knowledge?: number; sinceDate?: string }> = [];
	await ynabCollect(
		run.ctx,
		txnRequest((options) => {
			queries.push(options);
			if (options.knowledge === 1)
				throw new YnabHttpError(500, "replay unavailable");
			return txnWindow([]);
		}),
	);
	assert.equal(txnCursor(run).hidden_match_reconciled, undefined);
	assert.equal(txnCursor(run).server_knowledge, 50);
	assert.equal(coverageFor(run.messages, "transactions"), undefined);
	assert.deepEqual(
		queries,
		[
			{ knowledge: 40, sinceDate: F },
			{ knowledge: 1, sinceDate: F },
		],
		"a quiet checkpoint needs no redundant full-list fallback",
	);
});

for (const error of [
	new YnabHttpError(401, "unauthorized"),
	new YnabHttpError(403, "forbidden"),
	new YnabHttpError(429, "fixture"),
	new Error("ynab_auth_failed"),
	new Error("ynab_rate_limited"),
	new Error("retryable status 503"),
]) {
	test(`scope fix: detail pass stops on ${error.message} without dropping queued work`, async () => {
		const run = queueRun({ pending_hidden_check: [H, S] });
		const seen: string[] = [];
		await ynabCollect(
			run.ctx,
			txnRequest(
				() => txnWindow([]),
				(id) => {
					seen.push(id);
					throw error;
				},
			),
		);
		assert.deepEqual(seen, [H]);
		assert.deepEqual(txnCursor(run).pending_hidden_check, [S, H]);
		assert.equal(txnCursor(run).server_knowledge, 50);
	});
}

test("scope fix: a stale delta emits neither rows nor a replacement checkpoint", async () => {
	const run = queueRun({ server_knowledge: 100, pending_hidden_check: [H] });
	const prior = structuredClone(run.ctx.state);
	await assert.rejects(
		ynabCollect(
			run.ctx,
			txnRequest(() => txnWindow([txn(S)], 90)),
		),
		/ynab_response_stale/,
	);
	assert.deepEqual(run.emitted, []);
	assert.equal(
		run.messages.some(({ type }) => type === "STATE"),
		false,
	);
	assert.deepEqual(run.ctx.state, prior);
});

test("scope fix: stale backfill rows cannot resurrect an already deleted row", async () => {
	const run = queueRun({
		server_knowledge: 100,
		history_backfilled: undefined,
	});
	await ynabCollect(
		run.ctx,
		txnRequest(({ knowledge }) =>
			knowledge === undefined
				? txnWindow([txn(S)], 90)
				: txnWindow([txn(ORDINARY_TXN)], 101),
		),
	);
	assert.deepEqual(
		run.emitted.map(({ data }) => data.id),
		[ORDINARY_TXN],
	);
	assert.equal(txnCursor(run).history_backfilled, undefined);
	assert.equal(txnCursor(run).server_knowledge, 101);
});

test("scope fix: stale replay cannot claim the hidden history was reconciled", async () => {
	const run = queueRun({
		server_knowledge: 100,
		hidden_match_reconciled: undefined,
	});
	await ynabCollect(
		run.ctx,
		txnRequest(({ knowledge }) =>
			knowledge === 1
				? txnWindow([pair()], 90)
				: txnWindow([txn(ORDINARY_TXN)], 101),
		),
	);
	assert.deepEqual(
		run.emitted.map(({ data }) => data.id),
		[ORDINARY_TXN],
	);
	assert.equal(txnCursor(run).hidden_match_reconciled, undefined);
	assert.equal(txnCursor(run).server_knowledge, 101);
});

test("scope fix: a backfill and replay at the prior cursor combine with the fresh delta", async () => {
	const run = queueRun({
		server_knowledge: 100,
		history_backfilled: undefined,
		hidden_match_reconciled: undefined,
	});
	await ynabCollect(
		run.ctx,
		txnRequest(({ knowledge }) =>
			knowledge === undefined
				? txnWindow([txn(S)], 100)
				: knowledge === 1
					? txnWindow([], 100)
					: txnWindow([txn(ORDINARY_TXN)], 101),
		),
	);
	assert.deepEqual(
		run.emitted.map(({ data }) => data.id),
		[S, ORDINARY_TXN],
	);
	assert.equal(txnCursor(run).history_backfilled, true);
	assert.equal(txnCursor(run).hidden_match_reconciled, true);
	assert.equal(txnCursor(run).server_knowledge, 101);
});

test("scope fix: invalid candidate IDs cannot stay in the queue, and a departed budget keeps its queue", async () => {
	const run = queueRun({ pending_hidden_check: ["invalid", H] });
	const stored = run.ctx.state.transactions as Record<string, unknown>;
	stored[BUDGET_B] = { server_knowledge: 23, pending_hidden_check: [S] };
	const seen: string[] = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			() => txnWindow([pair("also-invalid")]),
			(id) => {
				seen.push(id);
				throw missingMatch();
			},
		),
	);
	assert.deepEqual(seen, [H]);
	assert.equal(txnCursor(run).pending_hidden_check, undefined);
	const final = run.messages.find(
		(m) => m.type === "STATE" && m.stream === "transactions",
	);
	assert.ok(final?.type === "STATE");
	assert.deepEqual((final.cursor as Record<string, unknown>)[BUDGET_B], {
		server_knowledge: 23,
		pending_hidden_check: [S],
	});
});

test("scope fix: a large positive list after replay failure salvages survivors, not completeness", async () => {
	const ids = Array.from(
		{ length: 61 },
		(_, i) => `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, "0")}`,
	);
	const run = queueRun({
		hidden_match_reconciled: undefined,
		pending_hidden_check: ids,
	});
	const labels: string[] = [];
	run.ctx.progress = (label) => {
		labels.push(label);
		return Promise.resolve();
	};
	const calls: Array<string | number | undefined> = [];
	await ynabCollect(
		run.ctx,
		txnRequest(
			({ knowledge, sinceDate }) => {
				calls.push(knowledge ?? sinceDate);
				if (knowledge === 1) throw new YnabHttpError(500, "replay unavailable");
				if (knowledge === undefined)
					return txnWindow([{ id: "bad-row" }, ...ids.map((id) => txn(id))]);
				return txnWindow([]);
			},
			() =>
				assert.fail("the positive list resolves all of the known candidates"),
		),
	);
	assert.deepEqual(calls, [40, 1, F]);
	assert.equal(run.emitted.length, ids.length);
	assert.equal(deletes(run).length, 0);
	assert.equal(txnCursor(run).hidden_match_reconciled, undefined);
	assert.equal(txnCursor(run).pending_hidden_check, undefined);
	assert.ok(
		labels.some((label) =>
			label.includes("checkpoint window; older duplicate checks still pending"),
		),
	);
	assert.equal(
		coverageFor(run.messages, "transactions")?.considered,
		ids.length,
	);
});

test("scope fix: the detail cap is shared across budgets without starving the second", async () => {
	const ids = Array.from(
		{ length: 61 },
		(_, i) => `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, "0")}`,
	);
	const prior = Object.fromEntries(
		[BUDGET_A, BUDGET_B].map((id) => [
			id,
			{
				server_knowledge: 40,
				scope_fingerprint: UNSCOPED_TXNS,
				history_backfilled: true,
				hidden_match_reconciled: true,
			},
		]),
	);
	const run = makeCtx(["transactions"], { transactions: prior });
	const delegate = fakeRequest([{ id: BUDGET_A }, { id: BUDGET_B }]).request;
	const counts = new Map<string, number>();
	const req: YnabRequest = async <T>(
		endpoint: string,
		token: string,
		options?: { knowledge?: number; sinceDate?: string },
	): Promise<T> => {
		const match = endpoint.match(/^\/budgets\/([^/]+)\/transactions(\/.*)?$/);
		if (!match) return delegate<T>(endpoint, token, options);
		const id = match[1] ?? "";
		if (match[2]) {
			counts.set(id, (counts.get(id) ?? 0) + 1);
			throw missingMatch();
		}
		return (
			options?.knowledge === undefined
				? txnWindow([])
				: txnWindow(ids.map((key) => pair(key)))
		) as T;
	};
	await ynabCollect(run.ctx, req);
	assert.deepEqual([...counts.values()], [30, 30]);
});

test("scope fix: an invalid scope cannot consume a valid delta cursor", async () => {
	const run = queueRun();
	run.ctx.requested.set("transactions", {
		name: "transactions",
		time_range: { since: "not-a-date" },
	});
	await assert.rejects(
		ynabCollect(
			run.ctx,
			txnRequest(() => txnWindow([txn(S)])),
		),
		/ynab_invalid_transaction_time_range/,
	);
	assert.equal(
		run.messages.some(
			(message) =>
				message.type === "STATE" && message.stream === "transactions",
		),
		false,
	);
});

function txnWire(
	cursor: Record<string, unknown>,
	scope: {
		resources?: readonly string[];
		time_range?: { since?: string; until?: string };
	} = {},
) {
	const run = queueRun(cursor);
	const messages: EmittedMessage[] = [];
	run.ctx.requested.set("transactions", { name: "transactions", ...scope });
	const emit = async (message: EmittedMessage) => {
		messages.push(message);
	};
	const wire = makeEmitRecord({
		emit,
		emittedAt: run.ctx.emittedAt,
		requested: run.ctx.requested,
		validateRecord,
		isTombstone: (_stream, data) => data.deleted === true,
		timeRangeFieldFor: (stream) =>
			stream === "transactions" ? { field: "date", format: "date" } : null,
		recordKeyFields: { transactions: ["id"] },
	});
	run.ctx.emitRecord = wire.emit;
	run.ctx.isRecordSelected = wire.isSelected;
	run.ctx.emit = async (message) => {
		if (!withholdsBoundedProgress(message, wire.withheldAtOrAfterUntil))
			await emit(message);
	};
	const ids = () =>
		messages.flatMap((message) =>
			message.type === "RECORD" && message.stream === "transactions"
				? [message.key]
				: [],
		);
	return { ...run, messages, ids };
}

test("scope checkpoint: widening replays excluded ordinary and pending records on the wire", async () => {
	const narrow = txnWire({ pending_hidden_check: [H] }, { resources: [S] });
	const queries: Array<{ knowledge?: number; sinceDate?: string }> = [];
	const request = txnRequest(
		(options) => {
			queries.push(options);
			return options.knowledge === 50
				? txnWindow([], 51)
				: txnWindow([txn(ORDINARY_TXN), txn(S)], 50);
		},
		(id) => ({ data: { transaction: txn(id) } }),
	);
	await ynabCollect(narrow.ctx, request);
	assert.deepEqual(narrow.ids(), [S]);
	const checkpoint = txnCursor(narrow);
	const wide = txnWire(checkpoint);
	await ynabCollect(wide.ctx, request);
	assert.deepEqual(new Set(wide.ids()), new Set([ORDINARY_TXN, S, H]));
	assert.deepEqual(queries, [
		{ knowledge: 1, sinceDate: F },
		{ knowledge: 1, sinceDate: F },
	]);
	assert.equal(txnCursor(wide).scope_fingerprint, UNSCOPED_TXNS);
	assert.equal(txnCursor(wide).pending_hidden_check, undefined);
});

test("scope checkpoint: until exclusion at the wire holds STATE and the next run rereads it", async () => {
	const prior = { server_knowledge: 40 };
	const bounded = txnWire(prior, { time_range: { until: "2026-05-01" } });
	const request = txnRequest(() =>
		txnWindow([
			txn(S, { date: "2026-04-30" }),
			txn(ORDINARY_TXN, { date: "2026-05-01" }),
		]),
	);
	await ynabCollect(bounded.ctx, request);
	assert.deepEqual(bounded.ids(), [S]);
	assert.equal(
		bounded.messages.some((m) => m.type === "STATE"),
		false,
	);
	const later = txnWire(prior);
	await ynabCollect(later.ctx, request);
	assert.deepEqual(later.ids(), [S, ORDINARY_TXN]);
});

test("scope checkpoint: a repeated until-bounded sync keeps reading from the saved cursor", async () => {
	const prior = { server_knowledge: 40, scope_fingerprint: UNSCOPED_TXNS };
	const queries: Array<{ knowledge?: number; sinceDate?: string }> = [];
	const request = txnRequest((options) => {
		queries.push(options);
		return txnWindow([
			txn(S, { date: "2026-04-30" }),
			txn(ORDINARY_TXN, { date: "2026-05-01" }),
		]);
	});
	const scope = { time_range: { until: "2026-05-01" } };
	const first = txnWire(prior, scope);
	await ynabCollect(first.ctx, request);
	const again = txnWire(prior, scope);
	await ynabCollect(again.ctx, request);
	assert.deepEqual(first.ids(), [S]);
	assert.deepEqual(again.ids(), [S]);
	assert.deepEqual(queries, [
		{ knowledge: 40, sinceDate: F },
		{ knowledge: 40, sinceDate: F },
	]);
});

test("scope checkpoint: an unchanged unscoped run keeps the existing delta requests", async () => {
	const queries: Array<{ knowledge?: number; sinceDate?: string }> = [];
	const check = async (run: ReturnType<typeof txnWire>, knowledge: number) => {
		await ynabCollect(
			run.ctx,
			txnRequest((options) => {
				queries.push(options);
				return txnWindow([], knowledge);
			}),
		);
		const checkpoint = txnCursor(run);
		assert.equal(checkpoint.scope_fingerprint, UNSCOPED_TXNS);
		return checkpoint;
	};
	const first = await check(txnWire({ server_knowledge: 40 }), 50);
	await check(txnWire(first), 51);
	assert.deepEqual(queries, [
		{ knowledge: 40, sinceDate: F },
		{ knowledge: 50, sinceDate: F },
	]);
});

test("scope checkpoint: scope change retires an inherited pending row only after selected output", async () => {
	const first = txnWire({ pending_hidden_check: [H] }, { resources: [H, S] });
	const q: Array<{ knowledge?: number; sinceDate?: string }> = [];
	const request = txnRequest(
		(options) => {
			q.push(options);
			return txnWindow([]);
		},
		(id) => ({ data: { transaction: txn(id) } }),
	);
	await ynabCollect(first.ctx, request);
	assert.deepEqual(first.ids(), [H]);
	assert.equal(txnCursor(first).pending_hidden_check, undefined);
	const reordered = txnWire(txnCursor(first), { resources: [S, H, S] });
	await ynabCollect(reordered.ctx, request);
	assert.deepEqual(q, [
		{ knowledge: 1, sinceDate: F },
		{ knowledge: 50, sinceDate: F },
	]);
	assert.deepEqual(reordered.ids(), []);
	assert.equal(txnCursor(reordered).pending_hidden_check, undefined);
});

test("round 6: a provider-dated tombstone crosses the stable since gate", async () => {
	const scope = { time_range: { since: "2026-01-01" } };
	const first = txnWire({}, scope);
	await ynabCollect(
		first.ctx,
		txnRequest(() => txnWindow([], 40)),
	);
	const next = txnWire(txnCursor(first), scope);
	await ynabCollect(
		next.ctx,
		txnRequest(() =>
			txnWindow([txn(H, { deleted: true, date: "2026-04-10" })], 50),
		),
	);
	assert.deepEqual(
		deletes(next).map(({ key, data }) => [key, data]),
		// The date is what the server's time limit reads.
		[[H, { id: H, date: "2026-04-10" }]],
	);
	assert.equal(txnCursor(next).server_knowledge, 50);
});

test("round 6: a changed scope rewinds the request but still rejects a stale response", async () => {
	const narrow = txnWire({}, { resources: [S] });
	await ynabCollect(
		narrow.ctx,
		txnRequest(() => txnWindow([], 100)),
	);
	const wide = txnWire(txnCursor(narrow));
	const requests: Array<{ knowledge?: number; sinceDate?: string }> = [];
	await assert.rejects(
		ynabCollect(
			wide.ctx,
			txnRequest((options) => {
				requests.push(options);
				return txnWindow([txn(H)], 90);
			}),
		),
		/ynab_response_stale/,
	);
	assert.deepEqual(requests, [{ knowledge: 1, sinceDate: F }]);
	assert.deepEqual(wide.ids(), []);
	assert.equal(
		wide.messages.some((m) => m.type === "STATE"),
		false,
	);
});

test("round 6: a legacy checkpoint of unknown scope replays exactly once", async () => {
	const legacy = txnWire({
		server_knowledge: 50,
		scope_fingerprint: undefined,
		history_backfilled: undefined,
		hidden_match_reconciled: undefined,
	});
	const requests: Array<{ knowledge?: number; sinceDate?: string }> = [];
	const fake = txnRequest((options) => {
		requests.push(options);
		return options.knowledge === 1
			? txnWindow([txn(H)], 51)
			: txnWindow([], 52);
	});
	await ynabCollect(legacy.ctx, fake);
	assert.deepEqual(legacy.ids(), [H]);
	assert.deepEqual(requests, [{ knowledge: 1, sinceDate: F }]);
	const next = txnWire(txnCursor(legacy));
	assert.ok(txnCursor(legacy).scope_fingerprint);
	await ynabCollect(next.ctx, fake);
	assert.equal(requests.filter(({ knowledge }) => knowledge === 1).length, 1);
	assert.equal(requests.at(-1)?.knowledge, 51);
});

test("round 6: reached pending IDs rotate even when their records cannot be emitted", async () => {
	const scope = { time_range: { since: "2026-05-01" } };
	const first = txnWire({}, scope);
	await ynabCollect(
		first.ctx,
		txnRequest(() => txnWindow([], 40)),
	);
	const older = Array.from(
		{ length: 61 },
		(_, i) => `ffffffff-ffff-4fff-8fff-${String(i).padStart(12, "0")}`,
	);
	const cursor = { ...txnCursor(first), pending_hidden_check: [...older, H] };
	const checked: string[] = [];
	const fake = txnRequest(
		({ knowledge }) =>
			txnWindow(knowledge === undefined ? older.map((id) => txn(id)) : [], 50),
		(id) => {
			checked.push(id);
			if (id === H) throw missingMatch();
			return { data: { transaction: txn(id) } };
		},
	);
	const next = txnWire(cursor, scope);
	await ynabCollect(next.ctx, fake);
	const last = txnWire(txnCursor(next), scope);
	await ynabCollect(last.ctx, fake);
	assert.deepEqual(checked.slice(0, 60), older.slice(0, 60));
	assert.deepEqual(checked.slice(60, 62), [older[60], H]);
	assert.equal(last.ids().length, 0);
	assert.ok(
		(txnCursor(last).pending_hidden_check as string[] | undefined)?.includes(H),
	);
});

test("round 6: coverage counts selected output and pending IDs only once", async () => {
	const scope = { resources: [S] };
	const first = txnWire({}, scope);
	await ynabCollect(
		first.ctx,
		txnRequest(() => txnWindow([], 40)),
	);
	const run = txnWire(
		{ ...txnCursor(first), pending_hidden_check: [H] },
		scope,
	);
	await ynabCollect(
		run.ctx,
		txnRequest(
			() => txnWindow([txn(ORDINARY_TXN), txn(S)], 50),
			(id) => ({ data: { transaction: txn(id) } }),
		),
	);
	assert.deepEqual(run.ids(), [S]);
	const coverage = coverageFor(run.messages, "transactions");
	assert.equal(coverage?.covered, 1);
	assert.equal(coverage?.considered, 3);
	assert.deepEqual(txnCursor(run).pending_hidden_check, [H]);
});

test("round 6: scoped deltas do not keep backfilling; changing scope preserves earned markers", async () => {
	const scope = { resources: [S] };
	const initial = txnWire({}, scope);
	await ynabCollect(
		initial.ctx,
		txnRequest(() => txnWindow([], 40)),
	);
	const same = txnWire(txnCursor(initial), scope);
	const queries: Array<{ knowledge?: number; sinceDate?: string }> = [];
	await ynabCollect(
		same.ctx,
		txnRequest((options) => {
			queries.push(options);
			return txnWindow([], 50);
		}),
	);
	assert.deepEqual(queries, [{ knowledge: 40, sinceDate: F }]);
	const prior = txnWire({});
	await ynabCollect(
		prior.ctx,
		txnRequest(() => txnWindow([], 51)),
	);
	const narrowed = txnWire(
		{ ...txnCursor(prior), hidden_match_reconciled: true },
		scope,
	);
	await ynabCollect(
		narrowed.ctx,
		txnRequest(() => txnWindow([], 52)),
	);
	assert.equal(txnCursor(narrowed).history_backfilled, true);
	assert.equal(txnCursor(narrowed).hidden_match_reconciled, true);
});

test("ynabCollect: a budget accounts 503 preserves independent streams and reads later budgets", async (t) => {
	const budgetC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	const fixture = fakeRequest([
		{ id: BUDGET_A, accounts: [account(ACCOUNT_1)] },
		{
			id: BUDGET_B,
			payeeLocations: [payeeLocation(PAYEE_LOC_1, PAYEE_1)],
			scheduledTransactions: [scheduledTxn(SCHEDULED_1)],
		},
		{ id: budgetC, accounts: [account(ACCOUNT_2)] },
	]);
	const category = {
		id: ACCOUNT_1,
		name: "Groceries",
		hidden: false,
		deleted: false,
		budgeted: 100,
		activity: -10,
		balance: 90,
	};
	const month = {
		month: "2026-04-01",
		income: 100,
		budgeted: 100,
		activity: -10,
		to_be_budgeted: 0,
		deleted: false,
		categories: [category],
	};
	const failedBudgetResponses = new Map<string, unknown>([
		[
			"categories",
			{
				data: {
					server_knowledge: 300,
					category_groups: [
						{
							id: ACCOUNT_2,
							name: "Everyday",
							hidden: false,
							deleted: false,
							categories: [category],
						},
					],
				},
			},
		],
		[
			"payees",
			{
				data: {
					server_knowledge: 400,
					payees: [{ id: PAYEE_1, name: "Grocery store", deleted: false }],
				},
			},
		],
		["months", { data: { server_knowledge: 600, months: [month] } }],
		[`months/${month.month}`, { data: { month } }],
	]);
	const actualRequest = createYnabRequest(
		createConnectorHttpGovernor({
			name: "ynab",
			maxAttempts: 1,
			pacingInitialIntervalMs: 0,
			profile: ynabPacingProfile(),
		}),
	);
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async () => new Response("synthetic accounts 503", { status: 503 }),
	);
	const failedBudget = `/budgets/${BUDGET_B}/`;
	const failedAccounts = `/budgets/${BUDGET_B}/accounts`;
	const request: YnabRequest = async <T>(
		path: string,
		token: string,
		options = {},
	): Promise<T> => {
		if (path === failedAccounts) return actualRequest<T>(path, token, options);
		if (path.startsWith(failedBudget)) {
			const response = failedBudgetResponses.get(
				path.slice(failedBudget.length),
			);
			if (response) return response as T;
		}
		if (path === `/budgets/${budgetC}/transactions`) {
			return txnWindow([txn(ORDINARY_TXN, { account_id: ACCOUNT_2 })]) as T;
		}
		return fixture.request<T>(path, token, options);
	};
	const streams = [
		"accounts",
		"account_stats",
		"category_groups",
		"categories",
		"payees",
		"payee_locations",
		"transactions",
		"scheduled_transactions",
		"months",
		"month_categories",
	];
	const { ctx, messages, emitted } = makeCtx(streams);
	await ynabCollect(ctx, request);

	assert.equal(
		fetchMock.mock.callCount(),
		1,
		"do not refetch an unavailable dependency for transactions",
	);
	for (const budgetId of [BUDGET_A, budgetC]) {
		assert.deepEqual(fixture.requestsFor(`/budgets/${budgetId}/accounts`), [
			undefined,
		]);
	}
	for (const stream of ["accounts", "account_stats", "transactions"]) {
		const skip = messages.find(
			(m) => m.type === "SKIP_RESULT" && m.stream === stream,
		);
		assert.ok(skip?.type === "SKIP_RESULT");
		assert.deepEqual(skip.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		assert.equal(coverageFor(messages, stream), undefined);
	}
	assert.deepEqual(budgetsWithPlace(messages, "accounts"), [BUDGET_A, budgetC]);
	assert.deepEqual(budgetsWithPlace(messages, "transactions"), [
		BUDGET_A,
		budgetC,
	]);
	assert.deepEqual(
		emitted
			.filter((record) => record.stream === "accounts")
			.map((record) => record.data.budget_id),
		[BUDGET_A, budgetC],
	);
	assert.deepEqual(
		emitted
			.filter((record) => record.stream === "transactions")
			.map((record) => [record.data.budget_id, record.data.account_type]),
		[[budgetC, "checking"]],
	);
	for (const stream of [
		"categories",
		"category_groups",
		"payees",
		"payee_locations",
		"scheduled_transactions",
		"months",
		"month_categories",
	]) {
		assert.ok(
			emitted.some(
				(record) =>
					record.stream === stream && record.data.budget_id === BUDGET_B,
			),
			`${stream} reads the budget whose accounts failed`,
		);
		assert.ok(
			messages.some(
				(message) =>
					message.type === "STATE" &&
					message.stream === stream &&
					Object.hasOwn(message.cursor as object, BUDGET_B) &&
					Object.hasOwn(message.cursor as object, budgetC),
			),
			`${stream} checkpoints the failed and later budgets`,
		);
	}
});

for (const [shape, data] of [
	["missing", { server_knowledge: 100 }],
	["null", { server_knowledge: 100, accounts: null }],
	[
		"a null member in",
		{ server_knowledge: 100, accounts: [account(ACCOUNT_2), null] },
	],
	["a scalar member in", { server_knowledge: 100, accounts: ["invalid"] }],
	["a non-string ID in", { server_knowledge: 100, accounts: [{ id: 1 }] }],
] as const) {
	test(`ynabCollect: a successful response with ${shape} accounts skips dependent streams`, async () => {
		const run = async (dependent: string[]) => {
			const fixture = fakeRequest([
				{ id: BUDGET_A, payeeLocations: [payeeLocation(PAYEE_LOC_1, PAYEE_1)] },
				{ id: BUDGET_B, accounts: [account(ACCOUNT_1)] },
			]);
			const request: YnabRequest = <T>(
				path: string,
				token: string,
				options = {},
			) =>
				path === `/budgets/${BUDGET_A}/accounts`
					? Promise.resolve({ data } as T)
					: fixture.request<T>(path, token, options);
			const { ctx, messages, emitted } = makeCtx([
				...dependent,
				"payee_locations",
			]);
			await ynabCollect(ctx, request);
			for (const stream of dependent) {
				const skip = messages.find(
					(message) =>
						message.type === "SKIP_RESULT" && message.stream === stream,
				);
				assert.ok(skip?.type === "SKIP_RESULT", `${stream} must report a skip`);
				assert.deepEqual(skip.recovery_hint, {
					action: "retry_by_runtime",
					retryable: true,
				});
				if (stream !== "account_stats")
					assert.deepEqual(budgetsWithPlace(messages, stream), [BUDGET_B]);
				assert.equal(
					emitted.some(
						(record) =>
							record.stream === stream && record.data.budget_id === BUDGET_A,
					),
					false,
				);
			}
			assert.deepEqual(
				fixture.requestsFor(`/budgets/${BUDGET_A}/transactions`),
				[],
			);
			assert.deepEqual(fixture.requestsFor(`/budgets/${BUDGET_B}/accounts`), [
				undefined,
			]);
			assert.ok(
				emitted.some(
					(record) =>
						record.stream === "payee_locations" &&
						record.data.budget_id === BUDGET_A,
				),
			);
			assert.ok(hasCommittedState(messages, "payee_locations"));
		};
		await Promise.all([
			run(["transactions"]),
			run(["accounts", "account_stats", "transactions"]),
		]);
	});
}

test("ynabCollect: an empty accounts list completes normally", async () => {
	const fixture = fakeRequest([{ id: BUDGET_A, accounts: [] }]);
	const streams = ["accounts", "account_stats", "transactions"];
	const { ctx, messages } = makeCtx(streams);
	await ynabCollect(ctx, fixture.request);
	for (const stream of streams) assert.ok(hasCommittedState(messages, stream));
	assert.equal(
		messages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);
	assert.equal(coverageFor(messages, "accounts")?.considered, 0);
});

test("ynabCollect: unreadable accounts JSON in a transactions-only sync skips transactions", async () => {
	const { request: fixture } = fakeRequest([{ id: BUDGET_A }]);
	const request: YnabRequest = (path, token, options) =>
		path.endsWith("/accounts")
			? Promise.reject(new SyntaxError("synthetic malformed JSON"))
			: fixture(path, token, options);
	const { ctx, messages } = makeCtx(["transactions", "payees"]);
	await ynabCollect(ctx, request);
	const skip = messages.find(
		(m) => m.type === "SKIP_RESULT" && m.stream === "transactions",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.equal(hasCommittedState(messages, "transactions"), false);
	assert.equal(hasCommittedState(messages, "payees"), true);
});

test("ynabCollect: an account-wide failure is not treated as a retryable accounts skip", async () => {
	const failures = [
		new Error("ynab_auth_failed"),
		new YnabHttpError(403, "synthetic denial"),
		new Error("ynab_rate_limited"),
	];
	await Promise.all(
		failures.flatMap((failure) => {
			const fixture = fakeRequest([{ id: BUDGET_A }]);
			const request: YnabRequest = (path, token, options) =>
				path.endsWith("/accounts")
					? Promise.reject(failure)
					: fixture.request(path, token, options);
			return ["accounts", "transactions"].map(async (stream) => {
				const { ctx, messages } = makeCtx([stream, "scheduled_transactions"]);
				await assert.rejects(
					ynabCollect(ctx, request),
					(error) => error === failure,
				);
				assert.equal(
					messages.some((m) => m.type === "SKIP_RESULT"),
					false,
				);
				assert.equal(
					hasCommittedState(messages, "scheduled_transactions"),
					false,
				);
			});
		}),
	);
});

test("ynabCollect: rows saved before the currency was known get it in one re-read", async () => {
	const streams = [
		"categories",
		"months",
		"month_categories",
		"scheduled_transactions",
	];
	const category = {
		id: ACCOUNT_1,
		name: "Rent",
		hidden: false,
		budgeted: 1000,
		activity: 0,
		balance: 1000,
		deleted: false,
	};
	const month = (day: string) => ({
		month: day,
		income: 1000,
		budgeted: 1000,
		activity: 0,
		to_be_budgeted: 0,
		deleted: false,
	});
	const allMonths = ["2026-03-01", "2026-04-01", "2026-05-01", "2026-06-01"];
	const sync = async (state: Record<string, unknown>, currency?: string) => {
		const request = <T>(
			path: string,
			_token: string,
			options?: { knowledge?: number },
		): Promise<T> => {
			// The latest delta holds the newest month only; a replay holds all.
			const delta = (options?.knowledge ?? 0) > 1;
			const [, , , resource, day] = path.split("/");
			const data =
				path === "/budgets"
					? {
							budgets: [
								{
									...budgetSummary(BUDGET_A),
									...(currency
										? { currency_format: { iso_code: currency } }
										: {}),
								},
							],
						}
					: day
						? { month: { ...month(day), categories: [category] } }
						: resource === "months"
							? {
									months: (delta ? allMonths.slice(-1) : allMonths).map(month),
								}
							: resource === "categories"
								? {
										category_groups: [
											{
												id: ACCOUNT_2,
												name: "Bills",
												hidden: false,
												deleted: false,
												categories: [category],
											},
										],
									}
								: { scheduled_transactions: [scheduledTxn(SCHEDULED_1)] };
			return Promise.resolve({
				data: { ...data, server_knowledge: 100 },
			} as T);
		};
		const { ctx, emitted, messages } = makeCtx(streams, state);
		await ynabCollect(ctx, request);
		const next = { ...state };
		for (const m of messages)
			if (m.type === "STATE" && m.stream) next[m.stream] = m.cursor;
		return { emitted, state: next };
	};

	const before = await sync({});
	assert.ok(before.emitted.every((r) => !r.data.currency_iso_code));

	const known = await sync(before.state, "CAD");
	assert.deepEqual(
		streams.map((stream) => {
			const rows = known.emitted.filter((r) => r.stream === stream);
			return [
				stream,
				rows.length,
				rows.every((r) => r.data.currency_iso_code === "CAD"),
			];
		}),
		[
			["categories", 1, true],
			["months", 4, true],
			["month_categories", 4, true],
			["scheduled_transactions", 1, true],
		],
	);

	const settled = await sync(known.state, "CAD");
	const oldMonth = settled.emitted.filter(
		(r) => r.stream === "months" && r.data.month === "2026-03-01",
	);
	assert.deepEqual(oldMonth, [], "the re-read does not repeat");
	assert.ok(
		settled.emitted.filter((r) => r.stream === "month_categories").length < 4,
	);
});

test("YNAB holds the original malformed delta window and releases it on correction", async () => {
	const first = queueRun();
	await ynabCollect(first.ctx, txnRequest((options) => {
		assert.equal(options.knowledge, 40);
		return txnWindow([txn(S), txn(H, { amount: 1.25 }), { id: null }], 50);
	}));
	assert.deepEqual(first.emitted.map((r) => r.data.id), [S]);
	assert.deepEqual(txnCursor(first).held, { from: 40, tries: 1 });
	assert.equal(txnCursor(first).server_knowledge, 50);
	assert.equal(first.messages.some((m) => m.type === "SKIP_RESULT"), false);
	const second = queueRun(txnCursor(first));
	await ynabCollect(second.ctx, txnRequest((options) => {
		assert.equal(options.knowledge, 40);
		return txnWindow([txn(S), txn(H), txn(ORDINARY_TXN)], 60);
	}));
	assert.equal(txnCursor(second).held, undefined);
	assert.equal(txnCursor(second).server_knowledge, 60);
	assert.ok(second.emitted.some((r) => r.data.id === H));
	const third = queueRun(txnCursor(second));
	await ynabCollect(third.ctx, txnRequest((options) => {
		assert.equal(options.knowledge, 60);
		return txnWindow([], 60);
	}));
});

test("YNAB records a permanent gap after five bad window reads, not before", async () => {
	let prior: Record<string, unknown> = {};
	const gaps: Array<{ recordKey: string | number; reason: string }> = [];
	for (let tries = 1; tries <= 5; tries++) {
		const run = queueRun(prior);
		run.ctx.itemNotRead = async (item) => { gaps.push(item); };
		await ynabCollect(run.ctx, txnRequest((options) => {
			assert.equal(options.knowledge, 40);
			return txnWindow([txn(H, { amount: 1.25 }), { id: null }], 50 + tries);
		}));
		prior = txnCursor(run);
		assert.deepEqual(prior.held, tries === 5 ? undefined : { from: 40, tries });
		assert.equal(gaps.length, tries === 5 ? 2 : 0);
		assert.equal(run.emitted.length, 0);
	}
	assert.ok(gaps.every((g) => g.reason === "source_unrepresentable"));
	assert.ok(gaps.some((g) => g.recordKey === H));
	const next = queueRun(prior);
	await ynabCollect(next.ctx, txnRequest((options) => {
		assert.equal(options.knowledge, 55);
		return txnWindow([], 55);
	}));
});

test("YNAB keeps a healthy budget moving when a sibling window is locally unavailable (200 seeds)", async () => {
	for (let seed = 1; seed <= 200; seed++) {
		const badBudget = seed & 1 ? BUDGET_A : BUDGET_B;
		const goodBudget = badBudget === BUDGET_A ? BUDGET_B : BUDGET_A;
		const prior = {
			server_knowledge: 40,
			scope_fingerprint: UNSCOPED_TXNS,
			history_backfilled: true,
			hidden_match_reconciled: true,
		};
		const run = makeCtx(["transactions"], { transactions: {
			[BUDGET_A]: prior, [BUDGET_B]: prior,
		} });
		const gaps: Array<{ recordKey: string | number; reason: string }> = [];
		run.ctx.itemNotRead = async (item) => { gaps.push(item); };
		const delegate = fakeRequest([{ id: BUDGET_A }, { id: BUDGET_B }]).request;
		const request: YnabRequest = async <T>(path: string, fixture: string, options = {}): Promise<T> => {
			if (path === `/budgets/${badBudget}/transactions`)
				throw seed % 3 === 0 ? new SyntaxError("fixture JSON") : new YnabHttpError(503, "fixture unavailable");
			if (path === `/budgets/${goodBudget}/transactions`)
				return txnWindow([txn(S, { amount: -1000 - seed })], 50 + seed) as T;
			return delegate<T>(path, fixture, options);
		};
		await ynabCollect(run.ctx, request);
		const state = run.messages.find((m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "transactions");
		assert.ok(state, `seed ${seed}: no checkpoint`);
		const cursors = state.cursor as Record<string, Record<string, unknown>>;
		assert.deepEqual(cursors[badBudget], prior, `seed ${seed}: failed position moved`);
		assert.equal(cursors[goodBudget]!.server_knowledge, 50 + seed);
		assert.deepEqual(gaps.map((g) => [g.recordKey, g.reason]),
			[[`${badBudget}:transactions-window`, "temporary_unavailable"]]);
		assert.ok(run.emitted.some((r) => r.data.id === S));
		assert.equal(run.messages.some((m) => m.type === "SKIP_RESULT"), false);
	}
});

test("YNAB 200 multi-sync, two-budget seeded host journeys retain the newest valid values", { timeout: 15000 }, async () => {
	for (let seed = 1; seed <= 200; seed++) {
		let random = seed >>> 0;
		const rng = (n: number) => {
			random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
			return random % n;
		};
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const budgets = [BUDGET_A, BUDGET_B];
		const fixture = fakeRequest(budgets.map((id) => ({ id }))).request;
		const id = (b: number, key: number) => `a0000000-0000-4000-8000-${String(b * 100 + key).padStart(12, "0")}`;
		const source = budgets.map(() => new Map<string, { data: ReturnType<typeof txn>; version: number }>());
		const put = (b: number, key: number, version: number, fields: Record<string, unknown>) =>
			source[b]!.set(id(b, key), { data: txn(id(b, key), fields), version });
		for (let b = 0; b < 2; b++) {
			put(b, 1, 10, {}); put(b, 2, 10, {});
		}
		const badBudget = rng(2), failBudget = rng(2), onceBudget = rng(2);
		const faultAt = 1 + rng(2);
		const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
		const stored = new Map<string, RecordData>();
		for (let step = 0; step <= 8; step++) {
			const version = 10 + step;
			if (step === 1) {
				for (let b = 0; b < 2; b++) {
					put(b, 1, version, { amount: -2000 - rng(100) }); // edit
					put(b, 2, version, { deleted: true }); // explicit delete
					put(b, 3, version, { amount: -3000 - rng(100) }); // new
					put(b, 4, version, { date: "2008-01-01" }); // late older date
				}
				put(badBudget, 5, version, { amount: 1.25 }); // permanently invalid
			}
			let failed = false, malformed = false;
			const request: YnabRequest = async <T>(path: string, token: string, options = {}): Promise<T> => {
				const b = budgets.findIndex((budget) => path === `/budgets/${budget}/transactions`);
				if (b < 0) return fixture<T>(path, token, options);
				if (step === faultAt && b === failBudget && !failed) {
					failed = true;
					throw new YnabHttpError(503, "synthetic failure");
				}
				const rows = [...source[b]!.values()].filter((row) =>
					(options as { knowledge?: number }).knowledge === undefined || row.version > (options as { knowledge: number }).knowledge).map((row) => row.data);
				if (step === 1 && b === onceBudget && !malformed) {
					malformed = true;
					return txnWindow(rows.map((row) => row.id === id(b, 3) ? { ...row, amount: 1.25 } : row), version) as T;
				}
				return txnWindow(rows, version) as T;
			};
			const run = await runOnce({
				host, manifest: { streams: [{ name: "transactions" }] },
				streams: ["transactions"], validateRecord,
				timeRangeFieldFor: () => null, isTombstone: (_stream, data) => data.deleted === true,
				collect: (ctx) => ynabCollect({ ...ctx, credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "fixture" } }, request),
			}, kept);
			const decision = host.decide(run);
			if (decision.rows && decision.replaced.includes("transactions")) stored.clear();
			for (const message of run.messages) {
				if (message.type === "RECORD" && message.stream === "transactions" && decision.rows) {
					const key = String(message.key);
					if (message.op === "delete") stored.delete(key);
					else stored.set(key, message.data);
				}
				if (message.type === "STATE" && decision.positions.includes(message.stream))
					kept.positions[message.stream] = message.cursor;
				if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
				if (message.type === "DETAIL_GAP" && (message.retryable as boolean | undefined) !== false) {
					const key = JSON.stringify([message.stream, message.record_key]);
					kept.gaps.set(key, { ...message, gap_id: key } as DetailGapStartEntry);
				}
			}
		}
		for (const rows of source) for (const [key, { data }] of rows) {
			const label = `seed ${seed}, host ${host.name}, synthetic key ${key}`;
			if (data.deleted) {
				if (host.carriesDeletions) assert.equal(stored.has(key), false, label);
			} else if (Number.isInteger(data.amount)) {
				assert.equal(stored.get(key)?.amount, data.amount, label);
			} else assert.equal(stored.has(key), false, label);
		}
	}
});

test("full refresh replays current budgets, accounts, payee locations and scoped category/payee rows", async () => {
 const streams=["budgets","accounts","payee_locations","categories","category_groups","payees"];
 const fixture=fakeRequest([{id:BUDGET_A,accounts:[account(ACCOUNT_1)],payeeLocations:[payeeLocation(PAYEE_LOC_1,PAYEE_1)]}]);
 const calls: (number|undefined)[]=[];
 const request:YnabRequest=async <T>(path:string,token:string,options?:{knowledge?:number;sinceDate?:string})=>{
  if(path.endsWith("/categories"))return scopedRowsRequest("categories",false,calls)<T>(path,token,options);
  if(path.endsWith("/payees"))return scopedRowsRequest("payees",false,calls)<T>(path,token,options);
  return fixture.request<T>(path,token,options);
 };
 const first=makeCtx(streams);await ynabCollect(first.ctx,request);
 const saved:Record<string,unknown>={};for(const m of first.messages)if(m.type==="STATE")saved[m.stream]=m.cursor;
 const ids=(run:ReturnType<typeof makeCtx>)=>run.emitted.map(r=>`${r.stream}:${r.data.id}`).sort();
 const prior=ids(first);assert.ok(prior.length>=9,JSON.stringify(prior));
 const ordinary=makeCtx(streams,saved);await ynabCollect(ordinary.ctx,request);assert.deepEqual(ids(ordinary),[]);
 calls.length=0;
 const refresh=makeCtx(streams,saved);refresh.ctx.collectionMode="full_refresh";await ynabCollect(refresh.ctx,request);
 assert.deepEqual(ids(refresh),prior);assert.deepEqual(calls,[1,1]);
});

const LIST_STREAMS = [
	"accounts",
	"category_groups",
	"categories",
	"payees",
	"payee_locations",
	"transactions",
	"scheduled_transactions",
	"months",
	"month_categories",
];

/** Two budgets with one row in every list. `fail` answers for a path instead. */
function twoFullBudgets(fail: (path: string) => unknown = () => undefined) {
	const calls: string[] = [];
	const rowId = (budgetId: string) =>
		budgetId === BUDGET_A ? ACCOUNT_1 : ACCOUNT_2;
	const request: YnabRequest = async <T>(path: string): Promise<T> => {
		calls.push(path);
		const answer = fail(path);
		if (answer instanceof Error) throw answer;
		if (answer !== undefined) return answer as T;
		if (path === "/budgets") {
			return {
				data: { budgets: [BUDGET_A, BUDGET_B].map(budgetSummary) },
			} as T;
		}
		const [, , budgetId = "", list = "", month] = path.split("/");
		const id = rowId(budgetId);
		const category = {
			id,
			name: "Groceries",
			hidden: false,
			deleted: false,
			budgeted: 100,
			activity: -10,
			balance: 90,
		};
		const april = {
			month: "2026-04-01",
			income: 100,
			budgeted: 100,
			activity: -10,
			to_be_budgeted: 0,
			deleted: false,
			categories: [category],
		};
		if (month) return { data: { month: april } } as T;
		const rows: Record<string, unknown[]> = {
			accounts: [account(id)],
			categories: [
				{
					id,
					name: "Everyday",
					hidden: false,
					deleted: false,
					categories: [category],
				},
			],
			payees: [{ id, name: "Grocery store", deleted: false }],
			payee_locations: [payeeLocation(id, id)],
			transactions: [txn(id, { account_id: id })],
			scheduled_transactions: [scheduledTxn(id, { account_id: id })],
			months: [april],
		};
		const key = list === "categories" ? "category_groups" : list;
		return { data: { [key]: rows[list], server_knowledge: 40 } } as T;
	};
	return { calls, request };
}

function savedPlaces(
	messages: readonly EmittedMessage[],
	state: Record<string, unknown> = {},
): Record<string, unknown> {
	const saved = { ...state };
	for (const message of messages) {
		if (message.type === "STATE") {
			saved[message.stream] = structuredClone(message.cursor);
		}
	}
	return saved;
}

const down = () => new YnabHttpError(503, "ynab_http_503");

/** The budgets with a place of their own in the last STATE of a stream. */
function budgetsWithPlace(
	messages: readonly EmittedMessage[],
	stream: string,
): string[] {
	const place = savedPlaces(messages)[stream];
	return Object.keys((place ?? {}) as object);
}

for (const [list, unread, answer] of [
	["categories", ["category_groups", "categories"], down],
	[
		"categories",
		["category_groups", "categories"],
		() => ({ data: { category_groups: [{ id: ACCOUNT_1, categories: [null] }] } }),
	],
	["payees", ["payees"], down],
	["payees", ["payees"], () => new SyntaxError("not JSON")],
	["payees", ["payees"], () => ({ data: { payees: null } })],
	["payee_locations", ["payee_locations"], down],
	["scheduled_transactions", ["scheduled_transactions"], down],
	[
		"scheduled_transactions",
		["scheduled_transactions"],
		() => ({
			data: {
				scheduled_transactions: [
					scheduledTxn(ACCOUNT_1, { account_id: ACCOUNT_1 }),
					{ ...scheduledTxn(ACCOUNT_2), subtransactions: {} },
				],
			},
		}),
	],
	["months", ["months", "month_categories"], down],
] as const) {
	test(`ynabCollect: ${list} that one budget does not give (${String(answer)}) wait for the next sync, and the rest arrives`, async () => {
		const path = `/budgets/${BUDGET_A}/${list}`;
		const first = makeCtx(LIST_STREAMS);
		await ynabCollect(
			first.ctx,
			twoFullBudgets((asked) => (asked === path ? answer() : undefined))
				.request,
		);
		const budgetsOf = (run: typeof first, stream: string) =>
			run.emitted
				.filter((row) => row.stream === stream)
				.map(({ data }) => data.budget_id);
		for (const stream of LIST_STREAMS) {
			const missing = (unread as readonly string[]).includes(stream);
			assert.deepEqual(
				budgetsOf(first, stream),
				missing ? [BUDGET_B] : [BUDGET_A, BUDGET_B],
				stream,
			);
			assert.deepEqual(
				budgetsWithPlace(first.messages, stream),
				missing ? [BUDGET_B] : [BUDGET_A, BUDGET_B],
				stream,
			);
			assert.deepEqual(
				first.messages.flatMap((message) =>
					message.type === "SKIP_RESULT" && message.stream === stream
						? [message.message]
						: [],
				),
				missing
					? [
							`YNAB ${stream.replaceAll("_", " ")} could not be read for one or more budgets, and the next sync asks for them again.`,
						]
					: [],
				stream,
			);
			if (missing) assert.equal(coverageFor(first.messages, stream), undefined);
		}

		const next = makeCtx(LIST_STREAMS, savedPlaces(first.messages));
		await ynabCollect(next.ctx, twoFullBudgets().request);
		assert.deepEqual(
			next.messages.filter((message) => message.type === "SKIP_RESULT"),
			[],
		);
		for (const stream of unread) {
			assert.ok(budgetsOf(next, stream).includes(BUDGET_A), stream);
			assert.ok(hasCommittedState(next.messages, stream), stream);
		}
	});
}

test("ynabCollect: a month with a damaged category is asked for again, and the rest arrives", async () => {
	const path = `/budgets/${BUDGET_A}/months/2026-04-01`;
	const damaged = { data: { month: { month: "2026-04-01", categories: [null] } } };
	const first = makeCtx(LIST_STREAMS);
	await ynabCollect(
		first.ctx,
		twoFullBudgets((asked) => (asked === path ? damaged : undefined)).request,
	);
	const next = makeCtx(LIST_STREAMS, savedPlaces(first.messages));
	await ynabCollect(next.ctx, twoFullBudgets().request);
	const budgetsOf = (run: typeof first) =>
		run.emitted
			.filter((row) => row.stream === "month_categories")
			.map(({ data }) => data.budget_id);
	assert.deepEqual(budgetsOf(first), [BUDGET_B]);
	assert.ok(budgetsOf(next).includes(BUDGET_A));
});

for (const list of ["categories", "payees", "payee_locations"]) {
	test(`ynabCollect: ${list} that fail in a later sync delete nothing and keep their place`, async () => {
		const first = makeCtx(LIST_STREAMS);
		await ynabCollect(first.ctx, twoFullBudgets().request);
		const saved = savedPlaces(first.messages);
		const later = makeCtx(LIST_STREAMS, structuredClone(saved));
		await ynabCollect(
			later.ctx,
			twoFullBudgets((path) =>
				path === `/budgets/${BUDGET_B}/${list}` ? down() : undefined,
			).request,
		);
		assert.equal(
			later.emitted.some(({ data }) => data.deleted === true),
			false,
		);
		const after = savedPlaces(later.messages, saved);
		assert.deepEqual(
			(after[list] as Record<string, unknown>)[BUDGET_B],
			(saved[list] as Record<string, unknown>)[BUDGET_B],
		);
	});
}

test("ynabCollect: one bad list in each budget does not end the sync", async () => {
	const { ctx, messages } = makeCtx(LIST_STREAMS);
	await ynabCollect(
		ctx,
		twoFullBudgets((path) =>
			[
				`/budgets/${BUDGET_A}/payees`,
				`/budgets/${BUDGET_B}/scheduled_transactions`,
			].includes(path)
				? down()
				: undefined,
		).request,
	);
	assert.deepEqual(
		messages.flatMap((message) =>
			message.type === "SKIP_RESULT" ? [message.stream] : [],
		).sort(),
		["payees", "scheduled_transactions"],
	);
});

for (const error of [
	new Error("ynab_auth_failed"),
	new Error("ynab_rate_limited"),
	new Error("fetch failed"),
]) {
	test(`ynabCollect: ${error.message} in the middle ends the sync`, async () => {
		const { ctx, messages } = makeCtx(LIST_STREAMS);
		const ynab = twoFullBudgets((path) =>
			path === `/budgets/${BUDGET_A}/payees` ? error : undefined,
		);
		await assert.rejects(ynabCollect(ctx, ynab.request), error);
		assert.equal(ynab.calls.at(-1), `/budgets/${BUDGET_A}/payees`);
		assert.equal(
			messages.some((message) => message.type === "STATE"),
			false,
		);
	});
}

test("ynabCollect: two damaged lists in a row leave every other list its place", async () => {
	const { ctx, messages } = makeCtx(LIST_STREAMS);
	await ynabCollect(
		{
			...ctx,
			reportStreamFailure: () =>
				assert.fail("a reported failure costs every stream its place"),
		},
		twoFullBudgets((path) =>
			/\/(payees|payee_locations)$/.test(path)
				? new SyntaxError("not JSON")
				: undefined,
		).request,
	);
	for (const stream of LIST_STREAMS)
		assert.deepEqual(
			budgetsWithPlace(messages, stream),
			["payees", "payee_locations"].includes(stream)
				? []
				: [BUDGET_A, BUDGET_B],
			stream,
		);
});

test("ynabCollect: a YNAB that is down ends the sync at the second list", async () => {
	const { ctx } = makeCtx(LIST_STREAMS);
	const ynab = twoFullBudgets((path) =>
		path === "/budgets" ? undefined : down(),
	);
	await assert.rejects(ynabCollect(ctx, ynab.request), /ynab_http_503/);
	assert.deepEqual(ynab.calls, [
		"/budgets",
		`/budgets/${BUDGET_A}/accounts`,
		`/budgets/${BUDGET_A}/categories`,
	]);
});

test("ynabCollect: transactions and the list after them both failing end the sync with YNAB's error", async () => {
	const { ctx } = makeCtx(LIST_STREAMS);
	const ynab = twoFullBudgets((path) =>
		/\/(payee_locations|transactions)$/.test(path) ? down() : undefined,
	);
	await assert.rejects(ynabCollect(ctx, ynab.request), /ynab_http_503/);
	assert.equal(ynab.calls.at(-1), `/budgets/${BUDGET_A}/transactions`);
});
