// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two syncs in a row against a scripted YNAB, through the real collector and
 * the runtime's real record gate. The second sync must read every month whose
 * category amounts may have changed, and must delete what YNAB stopped listing.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CollectContext,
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

async function sync(
	streams: readonly string[],
	script: Script,
	state: Record<string, unknown> = {},
): Promise<{
	deleted: string[];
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
	const requested = new Map(streams.map((name) => [name, { name }]));
	const wire = makeEmitRecord({
		emit,
		emittedAt: "2026-08-10T00:00:00Z",
		requested,
		validateRecord,
		isTombstone: (_stream, data) => data.deleted === true,
		timeRangeFieldFor: () => null,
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
	return {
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

for (const [stream, rows] of [
	["accounts", (ids: string[]) => ({ accounts: ids.map(account) })],
	["payee_locations", (ids: string[]) => ({ locations: ids.map(location) })],
	["budgets", (ids: string[]) => ({ budgets: ids })],
] as const) {
	test(`${stream}: a row is deleted once two lists in a row leave it out`, async () => {
		const first = await sync([stream], rows([KEPT, GONE]));
		assert.deepEqual(first.deleted, []);
		const second = await sync([stream], rows([KEPT]), first.state);
		assert.deepEqual(second.deleted, []);
		const third = await sync([stream], rows([KEPT]), second.state);
		assert.deepEqual(third.deleted, [`${stream} ${GONE}`]);
		const fourth = await sync([stream], rows([KEPT]), third.state);
		assert.deepEqual(fourth.deleted, []);
	});

	test(`${stream}: a row that comes back starts the count again`, async () => {
		const first = await sync([stream], rows([KEPT, GONE]));
		const second = await sync([stream], rows([KEPT]), first.state);
		const back = await sync([stream], rows([KEPT, GONE]), second.state);
		const again = await sync([stream], rows([KEPT]), back.state);
		assert.deepEqual(
			[second.deleted, back.deleted, again.deleted],
			[[], [], []],
		);
	});

	test(`${stream}: an empty list deletes nothing until it has lasted 7 days`, async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 7, 1) });
		const first = await sync([stream], rows([KEPT, GONE]));
		const empty = await sync([stream], rows([]), first.state);
		assert.deepEqual(empty.deleted, []);
		assert.ok(
			empty.said.some((message) =>
				message.startsWith("YNAB no longer lists 2 of 2 saved"),
			),
		);
		t.mock.timers.tick(6 * DAY_MS);
		const sixDays = await sync([stream], rows([]), empty.state);
		assert.deepEqual(sixDays.deleted, []);

		// The full list is back: nothing was lost, and the count starts again.
		const back = await sync([stream], rows([KEPT, GONE]), sixDays.state);
		t.mock.timers.tick(2 * DAY_MS);
		const emptyAgain = await sync([stream], rows([]), back.state);
		assert.deepEqual([back.deleted, emptyAgain.deleted], [[], []]);

		t.mock.timers.tick(DAY_MS);
		const sevenDays = await sync([stream], rows([]), sixDays.state);
		assert.deepEqual(
			sevenDays.deleted.sort(),
			[KEPT, GONE].map((id) => `${stream} ${id}`),
		);
	});
}

for (const [stream, rows] of [
	["accounts", (ids: string[]) => ({ accounts: ids.map(account) })],
	["payee_locations", (ids: string[]) => ({ locations: ids.map(location) })],
] as const) {
	test(`${stream}: an unreadable row holds deletions at every sync`, async () => {
		const broken = () => {
			const script = rows([KEPT]);
			for (const row of Object.values(script)[0] ?? []) {
				row.name = 7;
				row.payee_id = 7;
			}
			return script;
		};
		let { state } = await sync([stream], rows([KEPT, GONE]));
		for (const _ of [1, 2, 3]) {
			const run = await sync([stream], broken(), state);
			assert.deepEqual(run.deleted, []);
			state = run.state;
		}
		const clean = await sync([stream], rows([KEPT]), state);
		const agreed = await sync([stream], rows([KEPT]), clean.state);
		assert.deepEqual(agreed.deleted, [`${stream} ${GONE}`]);
	});
}

test("budgets: a token of another YNAB user deletes nothing", async () => {
	const mine = await sync(["budgets"], { budgets: [BUDGET, OTHER_BUDGET] });
	let { state } = mine;
	for (const _ of [1, 2, 3]) {
		const theirs = await sync(
			["budgets"],
			{ budgets: [KEPT, GONE, CATEGORY], user: "user-2" },
			state,
		);
		assert.deepEqual(theirs.deleted, []);
		state = theirs.state;
	}
	// A position saved before the user was: whose budgets these are is unknown.
	const { user_id: _, ...unknownUser } = mine.state.budgets as Record<
		string,
		unknown
	>;
	const once = await sync(
		["budgets"],
		{ budgets: [BUDGET] },
		{
			budgets: unknownUser,
		},
	);
	const twice = await sync(["budgets"], { budgets: [BUDGET] }, once.state);
	assert.deepEqual([once.deleted, twice.deleted], [[], []]);
});

const unreadableLists: [string, (ids: string[]) => Script, Script][] = [
	[
		"payee_locations",
		(ids: string[]) => ({ locations: ids.map(location) }),
		{ locations: [{ ...location(KEPT), payee_id: 7 }] },
	],
	[
		"budgets",
		(ids: string[]) => ({ budgets: ids }),
		{ budgets: [KEPT], unreadableBudgets: true },
	],
];
for (const [stream, listed, broken] of unreadableLists) {
	test(`${stream}: an unreadable row does not start the count of a missing row again`, async () => {
		const first = await sync([stream], listed([KEPT, GONE]));
		const missing = await sync([stream], listed([KEPT]), first.state);
		const unreadable = await sync([stream], broken, missing.state);
		assert.deepEqual([missing.deleted, unreadable.deleted], [[], []]);
		const agreed = await sync([stream], listed([KEPT]), unreadable.state);
		assert.deepEqual(agreed.deleted, [`${stream} ${GONE}`]);
	});
}

test("budgets: a sync where YNAB does not name its user goes on and deletes nothing", async () => {
	const first = await sync(["budgets"], { budgets: [KEPT, GONE] });
	const missing = await sync(["budgets"], { budgets: [KEPT] }, first.state);
	const unnamed = await sync(
		["budgets", "payee_locations"],
		{ budgets: [KEPT], locations: [location(CATEGORY)], user: null },
		missing.state,
	);
	assert.deepEqual(unnamed.deleted, []);
	assert.ok("payee_locations" in unnamed.state, "the other data is read");
	assert.ok(unnamed.said.some((message) => message.includes("whose budgets")));
	const named = await sync(["budgets"], { budgets: [KEPT] }, unnamed.state);
	assert.deepEqual(named.deleted, [`budgets ${GONE}`]);
});
