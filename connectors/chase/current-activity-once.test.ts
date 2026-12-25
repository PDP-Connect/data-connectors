// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A charge on the dashboard is one `current_activity` record from the day it
 * posts. Its sign follows the manifest: money out is negative.
 *
 * Each test reads one dashboard after another through the real
 * `runCurrentActivity` and the runtime's own `emitRecord`, and looks at what a
 * store that applies upserts and deletes would hold.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	type EmittedMessage,
	makeEmitRecord,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type EmitDeps,
	processParsedAccountQfx,
	runCurrentActivity,
} from "./index.ts";
import { shortHash } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ChaseAccount, TransactionsStateShape } from "./types.ts";

const CARD: ChaseAccount = {
	internal_id: "1001",
	last_four: "0001",
	name: "Sapphire Preferred (...0001)",
	type: "credit_card",
};
const CHECKING: ChaseAccount = {
	internal_id: "2002",
	last_four: "0002",
	name: "Total Checking (...0002)",
	type: "checking",
};

/** `id` is Chase's own id for the row, which most tests leave out. */
type Row = [date: string, description: string, amount: string, id?: string];

/** The name tiles of the accounts the overview has loaded so far. */
const tiles = (...accounts: ChaseAccount[]): string =>
	accounts
		.map(
			({ internal_id, name }) =>
				`<button id="accounts-name-link-button-${internal_id}">${name}</button>`,
		)
		.join("");

/** The overview's recent-activity table, one tbody. */
function overview(...rows: Row[]): string {
	return `<table class="mds-activity-table"><tbody>${rows
		.map(
			([date, description, amount, id], i) =>
				`<tr id="ovd-recent-activity-table-dataTableId-row-${i + 1}"${id ? ` data-transaction-id="${id}"` : ""} class="mds-activity-table__row" data-values="${date},${description},${amount},"></tr>`,
		)
		.join("")}</tbody></table>`;
}

type Charge = [day: string, name: string, amount: string];
/** The QFX file of one account, and which part of its history it holds. */
type Export = { activity: "all" | "date_range"; charges: Charge[] };

function qfx(charges: Charge[]): unknown {
	const STMTTRN = charges.map(([day, NAME, TRNAMT], i) => ({
		DTPOSTED: `${day.replaceAll("-", "")}120000`,
		FITID: `${day}-${i}`,
		NAME,
		TRNAMT,
		TRNTYPE: "DEBIT",
	}));
	const CCSTMTRS = { BANKTRANLIST: { STMTTRN }, CURDEF: "USD" };
	return { OFX: { CREDITCARDMSGSRSV1: { CCSTMTTRNRS: { CCSTMTRS } } } };
}

/** What a host holds after each sync, and the position it hands to the next. */
function openStore(
	state: Record<string, unknown> = {},
	txState: TransactionsStateShape = {},
) {
	const records = new Map<string, RecordData>();
	const skips: [reason: string, message: string][] = [];
	const transactions: string[] = [];
	let writes = 0;
	const sync = async (
		day: string,
		html: string,
		account: ChaseAccount = CARD,
		/** The accounts found before the page with the activity was read. */
		dashboard: readonly ChaseAccount[] = [account],
		time_range?: StreamScope["time_range"],
		exported?: Export,
	): Promise<void> => {
		const emittedAt = `${day}T18:00:00.000Z`;
		const requested = new Map<string, StreamScope>([
			[
				"current_activity",
				{ name: "current_activity", ...(time_range ? { time_range } : {}) },
			],
			...(exported
				? [["transactions", { name: "transactions" }] as const]
				: []),
		]);
		const emit = (message: EmittedMessage): Promise<void> => {
			if (message.type === "RECORD" && message.stream === "transactions") {
				transactions.push(String(message.key));
			} else if (message.type === "RECORD") {
				writes += 1;
				const key = String(message.key);
				if (message.op === "delete") records.delete(key);
				else records.set(key, message.data);
			}
			if (
				message.type === "SKIP_RESULT" &&
				message.stream === "current_activity"
			) {
				skips.push([message.reason, message.message]);
			}
			if (
				message.type === "STATE" &&
				message.stream === "current_activity" &&
				runtime.withheldAtOrAfterUntil.size === 0
			) {
				state.current_activity = JSON.parse(JSON.stringify(message.cursor));
			}
			return Promise.resolve();
		};
		const runtime = makeEmitRecord({
			emit,
			emittedAt,
			isTombstone: (_stream, data) => data.deleted === true,
			recordKeyFields: { current_activity: ["id"], transactions: ["id"] },
			requested,
			timeRangeFieldFor: (stream) => ({
				field: stream === "transactions" ? "date" : "activity_date",
				format: "date",
			}),
			validateRecord,
		});
		const deps: EmitDeps = {
			capture: null,
			currentActivityFingerprintCursor: openFingerprintCursor(
				state.current_activity,
			),
			currentActivityState: state.current_activity,
			emit,
			emitRecord: runtime.emit,
			emittedAt,
			isRecordSelected: runtime.isSelected,
			maxSeenByAccount: {},
			progress: (): Promise<void> => Promise.resolve(),
			requested,
			resFilters: new Map(),
			storedTransactions: new Map(),
			tmpDir: "/tmp/chase-test",
			txState,
			wantsAccounts: false,
			wantsBalances: false,
			wantsCurrentActivity: true,
			wantsStatements: false,
			wantsTransactions: exported !== undefined,
		};
		if (exported) {
			const { activity, charges } = exported;
			await processParsedAccountQfx(deps, account, activity, qfx(charges));
		}
		await runCurrentActivity(deps, html, [account], dashboard);
	};
	return {
		records,
		skips,
		sync,
		rows: () =>
			[...records.values()].map((r) => [
				r.status,
				r.activity_date,
				r.description,
				r.amount,
			]),
		transactions,
		writes: () => writes,
	};
}

test("card spending is negative and a payment to the card is positive", async () => {
	const store = openStore();
	await store.sync(
		"2026-05-15",
		readFileSync(
			new URL(
				"./__fixtures__/current-activity-dashboard-overview-real.html",
				import.meta.url,
			),
			"utf8",
		),
		// The account whose tile is on that page.
		{ ...CARD, internal_id: "1212486749" },
	);
	assert.deepEqual(
		store.rows().map((row) => row[3]),
		[-3908, -9884, -7099],
	);

	const payment = openStore();
	await payment.sync(
		"2026-05-15",
		overview(
			["May 14, 2026", "Payment Thank You", "-$500.00"],
			["May 13, 2026", "CREDIT UNION CAFE", "$4.50"],
			["May 13, 2026", "SYNTHETIC PURCHASE", "$6.00"],
			["May 12, 2026", "STATEMENT ADJUSTMENT", "+$2.00"],
		),
	);
	assert.deepEqual(
		payment.rows().map((row) => row[3]),
		[50_000, -450, -600, 200],
	);
});

test("bank account amounts keep the sign Chase shows", async () => {
	const store = openStore();
	await store.sync(
		"2026-05-15",
		overview(
			["May 14, 2026", "PAYROLL", "$1,250.00"],
			["May 13, 2026", "UTILITY CO", "-$42.17"],
		),
		CHECKING,
	);
	assert.deepEqual(
		store.rows().map((row) => row[3]),
		[125_000, -4217],
	);
});

test("a charge is stored once, when it posts", async () => {
	const store = openStore();
	const older: Row = ["May 10, 2026", "GROCER", "$20.00"];
	const grocer = ["posted", "2026-05-10", "GROCER", -2000];
	for (const day of ["2026-05-15", "2026-05-16", "2026-05-17"]) {
		await store.sync(
			day,
			overview(["Pending (1)", "FUEL STATION", "$50.00"], older),
		);
		assert.deepEqual(store.rows(), [grocer]);
	}
	const posted = overview(["May 17, 2026", "FUEL STATION", "$38.12"], older);
	await store.sync("2026-05-18", posted);
	await store.sync("2026-05-19", posted);
	assert.deepEqual(store.rows(), [
		grocer,
		["posted", "2026-05-17", "FUEL STATION", -3812],
	]);
	assert.equal(store.writes(), 2, "an unchanged row is not sent again");
});

test("a page with only pending charges is a page that was read", async () => {
	const store = openStore();
	await store.sync("2026-05-15", overview(["Pending (1)", "CAFE", "$4.00"]));
	assert.deepEqual(store.rows(), []);
	assert.deepEqual(store.skips, []);
});

test("a row outside the dates of one sync is stored by a later one", async () => {
	const page = overview(
		["May 13, 2026", "FUEL STATION", "$50.00"],
		["May 10, 2026", "GROCER", "$20.00"],
	);
	for (const [time_range, first] of [
		[{ since: "2026-05-12" }, ["FUEL STATION"]],
		[{ until: "2026-05-12" }, ["GROCER"]],
	] as const) {
		const store = openStore();
		const stored = () => store.rows().map((row) => row[2]);
		await store.sync("2026-05-14", page, CARD, [CARD], time_range);
		assert.deepEqual(stored(), first);
		await store.sync("2026-05-15", page);
		assert.deepEqual(stored().sort(), ["FUEL STATION", "GROCER"]);
	}
});

test("a sync says when activity saved earlier may be of another account", async () => {
	const store = openStore();
	const html = overview(["May 14, 2026", "COFFEE SHOP", "$4.50"]);
	await store.sync("2026-05-15", html, CARD);
	await store.sync("2026-05-16", html, CHECKING, [CARD, CHECKING]);
	await store.sync("2026-05-16", html, CARD, [CARD, CHECKING]);
	assert.deepEqual(
		store.skips.map(([reason]) => reason),
		[
			"ambiguous_multi_account_overview",
			"multi_account_activity_saved_earlier",
		],
	);
	assert.equal(
		store.skips.at(-1)?.[1],
		"Chase shows recent activity of all your accounts together, so we don't save it. Activity saved earlier may include your other accounts.",
	);
	assert.equal(store.records.size, 1, "what is stored stays");
});

test("two identical charges are two records", async () => {
	const store = openStore();
	const fare: Row = ["May 14, 2026", "TRANSIT FARE", "$3.00"];
	for (const day of ["2026-05-15", "2026-05-16"]) {
		await store.sync(day, overview(fare, fare));
		assert.equal(store.records.size, 2);
	}
	assert.equal(store.writes(), 2);
	// The older one has left the short list.
	await store.sync("2026-05-17", overview(fare));
	assert.equal(store.records.size, 2);
});

test("one charge found twice in nested or repeated markup is one record", async () => {
	const nested = openStore();
	await nested.sync(
		"2026-05-15",
		`<table><tbody><tr class="mds-activity-table__row" data-values="May 14, 2026,TRANSIT FARE,$3.00,"><td data-testid="activity-cell">May 14, 2026 TRANSIT FARE $3.00</td></tr></tbody></table>`,
	);
	assert.equal(nested.records.size, 1);

	const repeated = openStore();
	const table = overview(["May 14, 2026", "TRANSIT FARE", "$3.00"]);
	await repeated.sync("2026-05-15", table + table);
	assert.equal(repeated.records.size, 1);
});

/** An earlier version's id: the amount as shown, and for a pending charge the
 *  day it was read. */
const storedId = (status: string, day: string, amount: number, text: string) =>
	`1001|fallback:${shortHash([status, day, status === "posted" ? day : "", amount, text].join("|"))}`;

/** An owner with records from an earlier version. */
function openEarlierStore(...ids: string[]) {
	const store = openStore({
		current_activity: {
			fetched_at: "2026-05-16T18:00:00.000Z",
			fingerprints: Object.fromEntries(ids.map((id) => [id, "earlier"])),
		},
	});
	for (const id of ids) store.records.set(id, { id });
	return store;
}

test("pending charges an earlier version stored are removed, and its posted ones corrected", async () => {
	const pending = [
		storedId("pending", "2026-05-15", 5000, "fuel station"),
		storedId("pending", "2026-05-16", 5000, "fuel station"),
		storedId("pending", "2026-05-14", 400, "cafe"),
	];
	const posted = storedId("posted", "2026-05-10", 2000, "grocer");
	const scrolledAway = storedId("posted", "2026-04-02", 700, "bakery");
	const store = openEarlierStore(...pending, posted, scrolledAway);
	const page = overview(
		["Pending (1)", "FUEL STATION", "$50.00"],
		["May 16, 2026", "CAFE", "$4.00"],
		["May 10, 2026", "GROCER", "$20.00"],
	);
	await store.sync("2026-05-17", page);
	for (const id of pending) assert.equal(store.records.has(id), false);
	assert.equal(store.records.get(posted)?.amount, -2000, "same id, new sign");
	assert.ok(store.records.has(scrolledAway), "history is not deleted");
	assert.equal(store.records.size, 3);

	const writes = store.writes();
	await store.sync("2026-05-18", page);
	assert.equal(store.writes(), writes, "deleted once");
});

const PAGE = overview(["May 10, 2026", "GROCER", "$20.00"]);
const GROCER: Charge = ["2026-05-10", "GROCER", "-20.00"];
const BAKERY: Charge = ["2026-04-02", "Bakery", "-7.00"];
/** What version 0.2.38 stored for them, with money out as a plus. */
const oldGrocer = storedId("posted", "2026-05-10", 2000, "grocer");
const oldBakery = storedId("posted", "2026-04-02", 700, "bakery");

test("a card row that has left the dashboard goes once its transaction is stored", async () => {
	const oldRefund = storedId("posted", "2026-04-03", -900, "shoe shop");
	const unmatched = storedId("posted", "2026-04-04", 100, "short name");
	const store = openEarlierStore(oldGrocer, oldBakery, oldRefund, unmatched);
	const refund: Charge = ["2026-04-03", "SHOE SHOP", "9.00"];
	const other: Charge = ["2026-04-04", "ANOTHER NAME", "-1.00"];
	const charges = [GROCER, BAKERY, refund, other];
	await store.sync("2026-05-17", PAGE, CARD, [CARD], undefined, {
		activity: "all",
		charges,
	});
	assert.equal(store.transactions.length, 4);
	assert.deepEqual(
		[...store.records.keys()].sort(),
		[oldGrocer, unmatched].sort(),
	);
	assert.equal(store.records.get(oldGrocer)?.amount, -2000);

	// Corrected in place, so it is not an old row when it leaves the dashboard.
	const later = overview(["May 16, 2026", "CAFE", "$4.00"]);
	await store.sync("2026-05-18", later, CARD, [CARD], undefined, {
		activity: "date_range",
		charges,
	});
	assert.equal(store.records.get(oldGrocer)?.amount, -2000);
	assert.equal(store.records.size, 3);
});

test("an old card row stays until its transaction is stored", async () => {
	const store = openEarlierStore(oldBakery);
	const sync = (day: string, ...charges: Charge[]) =>
		store.sync(day, PAGE, CARD, [CARD], undefined, {
			activity: "all",
			charges,
		});
	// No export, one that Chase refused, and one whose row the schema refuses.
	await store.sync("2026-05-17", PAGE);
	assert.ok(store.records.has(oldBakery));
	await sync("2026-05-18", ["2026-04-02", "Bakery", "not a number"]);
	assert.ok(store.records.has(oldBakery));
	await sync("2026-05-19", GROCER, BAKERY);
	assert.equal(store.records.has(oldBakery), false);
});

test("a sync limited to later dates leaves an old card row for the next one", async () => {
	const store = openEarlierStore(oldBakery);
	const exported: Export = { activity: "all", charges: [BAKERY] };
	const since = { since: "2026-05-01" };
	await store.sync("2026-05-17", PAGE, CARD, [CARD], since, exported);
	assert.ok(store.records.has(oldBakery));
	await store.sync("2026-05-18", PAGE, CARD, [CARD], undefined, exported);
	assert.equal(store.records.has(oldBakery), false);
});

test("a bank account's rows stay: their sign was right", async () => {
	const id = oldBakery.replace("1001", "2002");
	const store = openEarlierStore(id);
	await store.sync("2026-05-17", PAGE, CHECKING, [CHECKING], undefined, {
		activity: "all",
		charges: [BAKERY],
	});
	assert.ok(store.records.has(id));
});

test("old card rows go too when the dashboard has several accounts", async () => {
	const store = openEarlierStore(oldBakery);
	await store.sync("2026-05-17", PAGE, CARD, [CARD, CHECKING], undefined, {
		activity: "all",
		charges: [BAKERY],
	});
	assert.equal(store.records.size, 0);
});

test("an old pending copy outside the dates of the first sync is removed by a later one", async () => {
	const copy = storedId("pending", "2026-05-10", 5000, "fuel station");
	const page = overview(["Pending (1)", "FUEL STATION", "$50.00"]);
	for (const time_range of [{ since: "2026-05-12" }, { until: "2026-05-10" }]) {
		const store = openEarlierStore(copy);
		await store.sync("2026-05-14", page, CARD, [CARD], time_range);
		assert.ok(store.records.has(copy));
		await store.sync("2026-05-15", page);
		assert.equal(store.records.size, 0);
	}
});

test("an old pending copy stays until a sync can store the posted charge", async () => {
	const copy = storedId("pending", "2026-05-10", 5000, "fuel station");
	const store = openEarlierStore(copy);
	const page = overview(["May 13, 2026", "FUEL STATION", "$50.00"]);
	await store.sync("2026-05-14", page, CARD, [CARD], { until: "2026-05-12" });
	assert.ok(store.records.has(copy));
	await store.sync("2026-05-15", page);
	assert.deepEqual(store.rows(), [
		["posted", "2026-05-13", "FUEL STATION", -5000],
	]);
});

test("an old pending record with Chase's own id becomes the posted one", async () => {
	const id = "1001|txn_20260515_A1";
	const store = openEarlierStore(id);
	const row = (date: string): string =>
		overview([date, "FUEL STATION", "$50.00", "txn_20260515_A1"]);
	await store.sync("2026-05-15", row("Pending (1)"));
	assert.ok(store.records.has(id));
	await store.sync("2026-05-17", row("May 16, 2026"));
	assert.deepEqual(store.rows(), [
		["posted", "2026-05-16", "FUEL STATION", -5000],
	]);
	assert.ok(store.records.has(id));
});

test("activity is not given to the one shared account when the dashboard has more", async () => {
	// The owner has two accounts and shares one. The list mixes both.
	const store = openStore();
	const html = overview(["Jul 3, 2026", "COFFEE SHOP", "$4.50"]);
	await store.sync("2026-07-03", html, CARD, [CARD, CHECKING]);
	assert.deepEqual(store.rows(), []);
});

test("activity of an account that the dashboard has not shown yet is not given to the other one", async () => {
	const list = overview(["Jul 3, 2026", "COFFEE SHOP", "$4.50"]);

	// The second tile loads between the two reads of the page.
	const late = openStore();
	await late.sync("2026-07-03", tiles(CARD, CHECKING) + list, CARD, [CARD]);
	assert.deepEqual(late.rows(), []);

	// It is missing from both, but an earlier sync saw the account.
	const missing = openStore();
	await missing.sync("2026-07-03", list, CARD, [CARD, CHECKING]);
	await missing.sync("2026-07-04", tiles(CARD) + list, CARD, [CARD]);
	assert.deepEqual(missing.rows(), []);

	// The same, when the earlier sync was by an earlier version.
	const upgraded = openStore(
		{},
		{
			per_account: {
				"1001": { last_fetched_at: "2026-07-02T18:00:00.000Z" },
				"2002": { last_fetched_at: "2026-07-02T18:00:00.000Z" },
			},
		},
	);
	await upgraded.sync("2026-07-03", tiles(CARD) + list, CARD, [CARD]);
	assert.deepEqual(upgraded.rows(), []);

	// An account that closed: its rows leave the list.
	await missing.sync("2026-08-03", list, CARD, [CARD]);
	assert.equal(missing.records.size, 0);
	await missing.sync("2026-08-04", list, CARD, [CARD]);
	assert.equal(missing.records.size, 1);
});
