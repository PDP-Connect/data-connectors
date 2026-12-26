// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Syncs in a row against a scripted YNAB, through the real collector and the
 * runtime's real record gate. A later sync must read every month whose category
 * amounts may have changed, and must delete what YNAB stopped listing, but only
 * after 7 days and three saved syncs without it.
 */

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	type CollectContext,
	consentTimeFieldResolver,
	type EmittedMessage,
	makeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { type YnabRequest, ynabCollect } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const BUDGET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_BUDGET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEPT = "11111111-1111-4111-8111-111111111111";
const GONE = "22222222-2222-4222-8222-222222222222";
const CATEGORY = "33333333-3333-4333-8333-333333333333";

interface Script {
	accounts?: Record<string, unknown>[];
	budgets?: string[];
	/** Months YNAB names as changed when asked with a saved position. */
	changedMonths?: string[];
	locations?: Record<string, unknown>[];
	months?: string[];
	/** First dates of the scheduled transactions. */
	scheduled?: string[];
	/** Every budget in the list has a name that cannot be read. */
	unreadableBudgets?: true;
	/** The YNAB user the access token belongs to; null: YNAB does not say. */
	user?: string | null;
}

function month(date: string): Record<string, unknown> {
	return {
		month: date,
		income: 0,
		budgeted: 0,
		activity: 0,
		to_be_budgeted: 0,
		deleted: false,
		categories: [
			{
				id: CATEGORY,
				name: "Groceries",
				hidden: false,
				deleted: false,
				budgeted: 0,
				activity: 0,
				balance: 0,
			},
		],
	};
}

function account(id: string): Record<string, unknown> {
	return {
		id,
		name: "Checking",
		type: "checking",
		on_budget: true,
		closed: false,
		balance: 0,
		cleared_balance: 0,
		uncleared_balance: 0,
		deleted: false,
	};
}

function location(id: string): Record<string, unknown> {
	return {
		id,
		payee_id: CATEGORY,
		latitude: "40.0",
		longitude: "-105.0",
		deleted: false,
	};
}

function scheduled(date: string, index: number): Record<string, unknown> {
	return {
		id: `${String(index).padStart(8, "0")}-4444-4444-8444-444444444444`,
		date_first: date,
		date_next: date,
		frequency: "monthly",
		amount: -1000,
		memo: null,
		flag_color: null,
		account_id: KEPT,
		payee_id: null,
		category_id: null,
		transfer_account_id: null,
		deleted: false,
	};
}

async function sync(
	streams: readonly string[],
	script: Script,
	state: Record<string, unknown> = {},
	range?: { since?: string; until?: string },
): Promise<{
	deleted: string[];
	/** `[stream, considered, covered]` of each count that was sent. */
	counts: unknown[][];
	/** The dates of the rows that came, by stream. */
	dates: Record<string, string[]>;
	monthsRead: string[];
	said: string[];
	state: Record<string, unknown>;
}> {
	const messages: EmittedMessage[] = [];
	const monthsRead: string[] = [];
	const said: string[] = [];
	const emit = (message: EmittedMessage): Promise<void> => {
		messages.push(message);
		return Promise.resolve();
	};
	const requested = new Map(
		streams.map((name) => [
			name,
			{ name, ...(range ? { time_range: range } : {}) },
		]),
	);
	const wire = makeEmitRecord({
		emit,
		emittedAt: "2026-08-10T00:00:00Z",
		requested,
		validateRecord,
		isTombstone: (_stream, data) => data.deleted === true,
		timeRangeFieldFor: consentTimeFieldResolver("ynab"),
		recordKeyFields: Object.fromEntries(streams.map((name) => [name, ["id"]])),
	});
	const request: YnabRequest = <T>(
		path: string,
		_token: string,
		options?: { knowledge?: number },
	): Promise<T> => {
		if (path === "/user" && script.user === null) {
			return Promise.reject(new Error("ynab_http_error 503"));
		}
		const data = answer(path, options?.knowledge !== undefined);
		return Promise.resolve({ data } as T);
	};
	const answer = (path: string, delta: boolean): unknown => {
		if (path === "/user") return { user: { id: script.user ?? "user-1" } };
		if (path === "/budgets") {
			return {
				budgets: (script.budgets ?? [BUDGET]).map((id) => ({
					id,
					name: script.unreadableBudgets ? 7 : "Household",
				})),
			};
		}
		const resource = path.split("/").slice(3).join("/");
		if (resource === "accounts") {
			return { accounts: script.accounts ?? [], server_knowledge: 100 };
		}
		if (resource === "payee_locations") {
			return { payee_locations: script.locations ?? [] };
		}
		if (resource === "months") {
			const dates = (delta ? script.changedMonths : script.months) ?? [];
			return { months: dates.map(month), server_knowledge: 100 };
		}
		if (resource === "scheduled_transactions") {
			return {
				scheduled_transactions: (script.scheduled ?? []).map(scheduled),
				server_knowledge: 100,
			};
		}
		assert.match(resource, /^months\//);
		const date = resource.slice("months/".length);
		monthsRead.push(date);
		return { month: month(date) };
	};
	await ynabCollect(
		{
			credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "test-token" },
			emit,
			emitRecord: wire.emit,
			isRecordSelected: wire.isSelected,
			progress: (message: string) => {
				said.push(message);
				return Promise.resolve();
			},
			requested,
			state,
		} as unknown as CollectContext,
		request,
	);
	const next = { ...state };
	for (const message of messages) {
		if (message.type === "STATE") next[message.stream] = message.cursor;
	}
	const dates: Record<string, string[]> = {};
	for (const message of messages) {
		if (message.type !== "RECORD") continue;
		const { date_first, month: monthDate } = message.data;
		(dates[message.stream] ??= []).push(String(date_first ?? monthDate));
	}
	return {
		counts: messages.flatMap((message) =>
			message.type === "DETAIL_COVERAGE"
				? [[message.stream, message.considered, message.covered]]
				: [],
		),
		dates,
		deleted: messages.flatMap((message) =>
			message.type === "RECORD" && message.op === "delete"
				? [`${message.stream} ${String(message.key)}`]
				: [],
		),
		monthsRead,
		said: [
			...said,
			...messages.flatMap((message) =>
				message.type === "PROGRESS" ? [message.message] : [],
			),
		],
		state: next,
	};
}

/** `count` months in a row, the first one at `offset` from this month. */
function monthsFromNow(offset: number, count: number): string[] {
	const now = new Date();
	return Array.from({ length: count }, (_, index) =>
		new Date(
			Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + index, 1),
		)
			.toISOString()
			.slice(0, 10),
	);
}

test("an edit in an older month re-reads that month and every later one", async () => {
	// Four months ago up to this month.
	const months = monthsFromNow(-4, 5);
	const first = await sync(["month_categories"], { months });
	assert.deepEqual(first.monthsRead, months);

	const second = await sync(
		["month_categories"],
		{ months, changedMonths: months.slice(1, 2) },
		first.state,
	);
	assert.deepEqual(second.monthsRead, months.slice(1));

	// The next sync is back to the last two months.
	const third = await sync(["month_categories"], { months }, second.state);
	assert.deepEqual(third.monthsRead, months.slice(-2));
});

test("a budget planned months ahead still re-reads the current month", async () => {
	// Two months ago up to three months ahead.
	const months = monthsFromNow(-2, 6);
	const first = await sync(["months", "month_categories"], { months });

	const named = await sync(
		["months", "month_categories"],
		{ months, changedMonths: months.slice(2, 3) },
		first.state,
	);
	assert.deepEqual(named.monthsRead, months.slice(2));

	const unnamed = await sync(
		["months", "month_categories"],
		{ months },
		first.state,
	);
	assert.deepEqual(unnamed.monthsRead, months.slice(2));
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One sync on each of these days, from the state the one before it saved, and
 * what each of them deleted.
 */
async function syncOnDays(
	t: TestContext,
	streams: readonly string[],
	days: readonly (readonly [day: number, script: Script])[],
	state: Record<string, unknown> = {},
): Promise<{
	deleted: string[][];
	runs: Awaited<ReturnType<typeof sync>>[];
}> {
	const start = Date.UTC(2026, 7, 1);
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const runs: Awaited<ReturnType<typeof sync>>[] = [];
	let saved = state;
	for (const [day, script] of days) {
		t.mock.timers.setTime(start + day * DAY_MS);
		const run = await sync(streams, script, saved);
		runs.push(run);
		saved = run.state;
	}
	return { deleted: runs.map((run) => run.deleted), runs };
}

/** `count` syncs that deleted nothing. */
function nothing(count: number): string[][] {
	return Array.from({ length: count }, () => []);
}

/** A list of these ids, and one in which the first row cannot be read. */
const lists: [
	stream: string,
	rows: (ids: string[]) => Script,
	unreadable: (ids: string[]) => Script,
][] = [
	[
		"accounts",
		(ids) => ({ accounts: ids.map(account) }),
		([first = "", ...ids]) => ({
			accounts: [{ ...account(first), name: 7 }, ...ids.map(account)],
		}),
	],
	[
		"payee_locations",
		(ids) => ({ locations: ids.map(location) }),
		([first = "", ...ids]) => ({
			locations: [{ ...location(first), payee_id: 7 }, ...ids.map(location)],
		}),
	],
	[
		"budgets",
		(ids) => ({ budgets: ids }),
		(ids) => ({ budgets: ids, unreadableBudgets: true }),
	],
];

for (const [stream, rows, unreadable] of lists) {
	const both = rows([KEPT, GONE]);
	const one = rows([KEPT]);
	const gone = [`${stream} ${GONE}`];

	test(`${stream}: a row is deleted once, after 7 days and three saved syncs without it`, async (t) => {
		const { deleted } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, one],
				[3, one],
				[5, one],
				[7.9, one],
				[8, one],
				[9, one],
			],
		);
		assert.deepEqual(deleted, [...nothing(5), gone, []]);
	});

	test(`${stream}: 7 days without three saved syncs delete nothing`, async (t) => {
		const { deleted, runs } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, one],
				[20, one],
				[40, one],
				[60, one],
			],
		);
		assert.deepEqual(deleted, [...nothing(4), gone]);
		assert.ok(
			runs[1]?.said.some((message) =>
				message.startsWith("YNAB no longer lists 1 of 2 saved"),
			),
		);
	});

	test(`${stream}: a row that comes back starts the count again`, async (t) => {
		const { deleted } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, one],
				[2, one],
				[3, one],
				[9, both],
				[10, one],
				[11, one],
				[12, one],
				[16, one],
				[17, one],
			],
		);
		assert.deepEqual(deleted, [...nothing(9), gone]);
	});

	test(`${stream}: an empty list deletes nothing and does not count`, async (t) => {
		const none = rows([]);
		const { deleted, runs } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, none],
				[2, none],
				[3, none],
				[20, none],
				[21, one],
				[22, one],
				[23, one],
				[28, one],
			],
		);
		assert.deepEqual(deleted, [...nothing(8), gone]);
		assert.ok(
			runs[1]?.said.some((message) => message.endsWith("They are kept")),
		);
	});

	test(`${stream}: a list with an unreadable row deletes nothing and does not count`, async (t) => {
		const broken = unreadable([KEPT]);
		const { deleted } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, broken],
				[2, broken],
				[3, broken],
				[20, broken],
				[21, one],
				[22, one],
				[23, one],
				[28, one],
			],
		);
		assert.deepEqual(deleted, [...nothing(8), gone]);
	});

	test(`${stream}: an unreadable row does not start the count of a missing row again`, async (t) => {
		const { deleted } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, one],
				[2, unreadable([KEPT])],
				[3, one],
				[4, one],
				[8, one],
			],
		);
		assert.deepEqual(deleted, [...nothing(5), gone]);
	});

	test(`${stream}: a row that comes back beside an unreadable one starts the count again`, async (t) => {
		const { deleted } = await syncOnDays(
			t,
			[stream],
			[
				[0, both],
				[1, one],
				[2, one],
				[3, one],
				[9, unreadable([KEPT, GONE])],
				[10, one],
			],
		);
		assert.deepEqual(deleted, nothing(6));
	});
}

test("budgets: a token of another YNAB user deletes nothing", async (t) => {
	const theirs = { budgets: [KEPT, GONE, CATEGORY], user: "user-2" };
	const { deleted } = await syncOnDays(
		t,
		["budgets"],
		[
			[0, { budgets: [BUDGET, OTHER_BUDGET] }],
			[1, theirs],
			[2, theirs],
			[3, theirs],
			[20, theirs],
		],
	);
	assert.deepEqual(deleted, nothing(5));
});

test("budgets: a position saved before its user was deletes nothing", async (t) => {
	const mine = await sync(["budgets"], { budgets: [BUDGET, OTHER_BUDGET] });
	const { user_id: _, ...unknownUser } = mine.state.budgets as Record<
		string,
		unknown
	>;
	const one = { budgets: [BUDGET] };
	const { deleted } = await syncOnDays(
		t,
		["budgets"],
		[
			[1, one],
			[2, one],
			[3, one],
			[20, one],
		],
		{ budgets: unknownUser },
	);
	assert.deepEqual(deleted, nothing(4));
});

test("budgets: a sync where YNAB does not name its user goes on and deletes nothing", async (t) => {
	const one = { budgets: [KEPT] };
	const { deleted, runs } = await syncOnDays(
		t,
		["budgets", "payee_locations"],
		[
			[0, { budgets: [KEPT, GONE] }],
			[1, one],
			[2, one],
			[3, one],
			[9, { ...one, locations: [location(CATEGORY)], user: null }],
			[10, { ...one, locations: [location(CATEGORY)] }],
		],
	);
	assert.deepEqual(deleted, [...nothing(5), [`budgets ${GONE}`]]);
	const unnamed = runs[4];
	assert.match(
		JSON.stringify(unnamed?.state.payee_locations),
		new RegExp(CATEGORY),
		"the other data is read",
	);
	assert.ok(unnamed?.said.some((message) => message.includes("whose budgets")));
});

test("budgets: a budget that comes back while YNAB does not name its user starts the count again", async (t) => {
	const one = { budgets: [KEPT] };
	const { deleted } = await syncOnDays(
		t,
		["budgets"],
		[
			[0, { budgets: [KEPT, GONE] }],
			[1, one],
			[2, one],
			[3, one],
			[9, { budgets: [KEPT, GONE], user: null }],
			[10, one],
		],
	);
	assert.deepEqual(deleted, nothing(6));
});

test("a sync limited to dates brings the rows of those days, and a wider one the rest", async () => {
	const streams = ["month_categories", "months", "scheduled_transactions"];
	const months = ["2026-04-01", "2026-05-01", "2026-06-01", "2026-07-01"];
	// After the dates change, YNAB is asked for every change since the start,
	// and names them all.
	const script = { changedMonths: months, months, scheduled: months };
	const narrow = await sync(streams, script, {}, {
		since: "2026-05-01",
		until: "2026-07-01",
	});
	for (const stream of streams) {
		assert.deepEqual(narrow.dates[stream], months.slice(1, 3), stream);
	}
	// A row outside the dates is not counted as missing.
	assert.deepEqual(
		narrow.counts.filter(([, considered, covered]) => considered !== covered),
		[],
	);

	const all = await sync(streams, script, narrow.state);
	for (const stream of streams) {
		assert.deepEqual(all.dates[stream], months, stream);
	}
});
