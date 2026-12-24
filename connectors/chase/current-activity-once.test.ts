// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A charge on the dashboard is one `current_activity` record: one while it is
 * pending, however many days that takes, and none left behind when it posts.
 * Its sign follows the manifest: money out is negative.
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
import { type EmitDeps, runCurrentActivity } from "./index.ts";
import { shortHash } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ChaseAccount } from "./types.ts";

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

/** The overview's recent-activity table, one tbody. */
function overview(...rows: Row[]): string {
	return `<table class="mds-activity-table"><tbody>${rows
		.map(
			([date, description, amount, id], i) =>
				`<tr id="ovd-recent-activity-table-dataTableId-row-${i + 1}"${id ? ` data-transaction-id="${id}"` : ""} class="mds-activity-table__row" data-values="${date},${description},${amount},"></tr>`,
		)
		.join("")}</tbody></table>`;
}

/** What a host holds after each sync, and the position it hands to the next. */
function openStore(state: Record<string, unknown> = {}) {
	const records = new Map<string, RecordData>();
	const skips: [reason: string, message: string][] = [];
	let writes = 0;
	const sync = async (
		day: string,
		html: string,
		account: ChaseAccount = CARD,
		accountsFound = 1,
		/** What the account's exports of posted transactions reach. */
		exported?: { max_seen_date: string; no_gaps: boolean },
		time_range?: StreamScope["time_range"],
	): Promise<void> => {
		const emittedAt = `${day}T18:00:00.000Z`;
		const requested = new Map<string, StreamScope>([
			[
				"current_activity",
				{ name: "current_activity", ...(time_range ? { time_range } : {}) },
			],
		]);
		const emit = (message: EmittedMessage): Promise<void> => {
			if (message.type === "RECORD") {
				writes += 1;
				const key = String(message.key);
				if (message.op === "delete") records.delete(key);
				else records.set(key, message.data);
			}
			if (message.type === "SKIP_RESULT") {
				skips.push([message.reason, message.message]);
			}
			if (
				message.type === "STATE" &&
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
			recordKeyFields: { current_activity: ["id"] },
			requested,
			timeRangeFieldFor: () => ({ field: "activity_date", format: "date" }),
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
			maxSeenByAccount: exported ? { [account.internal_id]: exported } : {},
			progress: (): Promise<void> => Promise.resolve(),
			requested,
			resFilters: new Map(),
			tmpDir: "/tmp/chase-test",
			txState: {},
			wantsAccounts: false,
			wantsBalances: false,
			wantsCurrentActivity: true,
			wantsStatements: false,
			wantsTransactions: false,
		};
		await runCurrentActivity(deps, html, [account], accountsFound);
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
	);
	assert.deepEqual(
		store.rows().map((row) => row[3]),
		[-15_804, -10_124, -3908, -9884, -7099],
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

test("a charge pending for three days is one record, and only its posted record is left", async () => {
	const store = openStore();
	const older: Row = ["May 10, 2026", "GROCER", "$20.00"];
	for (const day of ["2026-05-15", "2026-05-16", "2026-05-17"]) {
		await store.sync(
			day,
			overview(["Pending (1)", "FUEL STATION", "$50.00"], older),
		);
		assert.deepEqual(store.rows(), [
			["pending", "2026-05-15", "FUEL STATION", -5000],
			["posted", "2026-05-10", "GROCER", -2000],
		]);
	}
	assert.equal(store.writes(), 2, "an unchanged dashboard writes nothing");

	await store.sync(
		"2026-05-18",
		overview(["May 17, 2026", "FUEL STATION", "$38.12"], older),
	);
	assert.deepEqual(store.rows(), [
		["posted", "2026-05-10", "GROCER", -2000],
		["posted", "2026-05-17", "FUEL STATION", -3812],
	]);
});

test("the same pending charge seen again after it was removed is stored again", async () => {
	const store = openStore();
	const both = overview(
		["Pending (2)", "FUEL STATION", "$50.00"],
		["Pending (2)", "HOTEL", "$200.00"],
	);
	await store.sync("2026-05-15", both);
	await store.sync("2026-05-15", overview(["Pending (1)", "HOTEL", "$200.00"]));
	assert.equal(store.records.size, 1);
	await store.sync("2026-05-15", both);
	assert.equal(store.records.size, 2);
});

test("a pending charge stays while the dashboard does not show which charges are pending", async () => {
	const older: Row = ["May 10, 2026", "GROCER", "$20.00"];
	const pages: Record<string, string> = {
		"no pending part": overview(["May 15, 2026", "BAKERY", "$6.00"], older),
		"another word for pending": overview(
			["Processing (2)", "FUEL STATION", "$50.00"],
			["Processing (2)", "HOTEL", "$200.00"],
			older,
		),
		"another word for one of them": overview(
			["Pending (1)", "HOTEL", "$200.00"],
			["Authorized", "FUEL STATION", "$50.00"],
			older,
		),
	};
	for (const [name, page] of Object.entries(pages)) {
		const store = openStore();
		await store.sync(
			"2026-05-15",
			overview(
				["Pending (2)", "FUEL STATION", "$50.00"],
				["Pending (2)", "HOTEL", "$200.00"],
				older,
			),
		);
		await store.sync("2026-05-16", page, CARD, 1, {
			max_seen_date: "2026-05-16",
			no_gaps: true,
		});
		const pending = () =>
			store
				.rows()
				.filter((row) => row[0] === "pending")
				.map((row) => row[2])
				.sort();
		assert.deepEqual(pending(), ["FUEL STATION", "HOTEL"], name);
		// Chase shows its pending charges again, and one is gone.
		await store.sync(
			"2026-05-17",
			overview(["Pending (1)", "HOTEL", "$200.00"], older),
		);
		assert.deepEqual(pending(), ["HOTEL"], name);
	}
});

test("without a pending part, a charge leaves only when the same purchase posts", async () => {
	const store = openStore();
	const stored: Row = ["May 12, 2026", "CAFE", "$4.00"];
	const pending = () =>
		store
			.rows()
			.filter((row) => row[0] === "pending")
			.map((row) => `${row[2]} ${row[3]}`)
			.sort();
	await store.sync(
		"2026-05-15",
		overview(
			["Pending (3)", "CAFE", "$4.00"],
			["Pending (3)", "CAFE", "$5.00"],
			["Pending (3)", "FUEL STATION", "$50.00"],
			stored,
		),
	);
	const all = ["CAFE -400", "CAFE -500", "FUEL STATION -5000"];
	assert.deepEqual(pending(), all);

	// None of these is the posted form of a pending charge: one was stored
	// before the charge was, one is money back, one is an older fill-up.
	const others: Row[] = [
		["May 16, 2026", "FUEL STATION", "-$50.00"],
		stored,
		["May 11, 2026", "FUEL STATION", "$31.00"],
	];
	await store.sync("2026-05-16", overview(...others));
	assert.deepEqual(pending(), all);

	// One posted row is one purchase: the one of the same amount.
	await store.sync(
		"2026-05-17",
		overview(["May 16, 2026", "CAFE", "$5.00"], ...others),
	);
	assert.deepEqual(pending(), ["CAFE -400", "FUEL STATION -5000"]);

	// A fuel station posts the real amount, not the one it held.
	await store.sync(
		"2026-05-18",
		overview(["May 17, 2026", "FUEL STATION", "$38.12"], ...others),
	);
	assert.deepEqual(pending(), ["CAFE -400"]);
});

test("a charge too old to be pending leaves once a complete export has its days", async () => {
	const store = openStore();
	const page = overview(["May 10, 2026", "GROCER", "$20.00"]);
	await store.sync("2026-05-15", overview(["Pending (1)", "HOTEL", "$200.00"]));
	for (const exported of [
		undefined,
		{ max_seen_date: "2026-06-14", no_gaps: true },
		{ max_seen_date: "2026-06-20", no_gaps: false },
	]) {
		await store.sync("2026-06-20", page, CARD, 1, exported);
		assert.equal(store.records.size, 2, JSON.stringify(exported));
	}
	await store.sync("2026-06-20", page, CARD, 1, {
		max_seen_date: "2026-06-15",
		no_gaps: true,
	});
	assert.deepEqual(store.rows(), [["posted", "2026-05-10", "GROCER", -2000]]);
});

test("a charge still shown as pending lately is not too old to be pending", async () => {
	// A daily fare: one pending record, first seen on May 15 and last on Jun 19.
	const store = openStore();
	const fare = overview(["Pending (1)", "TRANSIT FARE", "$3.00"]);
	await store.sync("2026-05-15", fare);
	await store.sync("2026-06-19", fare);
	const page = overview(["May 10, 2026", "GROCER", "$20.00"]);
	const pending = () => store.rows().filter((row) => row[0] === "pending");
	for (const [day, left] of [
		["2026-06-20", 1],
		["2026-07-19", 1],
		["2026-07-20", 0],
	] as const) {
		await store.sync(day, page, CARD, 1, { max_seen_date: day, no_gaps: true });
		assert.equal(pending().length, left, day);
	}
});

test("a transaction dated in the future does not make a charge too old", async () => {
	const store = openStore();
	await store.sync("2026-05-15", overview(["Pending (1)", "HOTEL", "$200.00"]));
	await store.sync(
		"2026-05-20",
		overview(["May 10, 2026", "GROCER", "$20.00"]),
		CARD,
		1,
		{ max_seen_date: "2026-07-01", no_gaps: true },
	);
	assert.ok(store.rows().some((row) => row[2] === "HOTEL"));
});

test("a posted purchase with Chase's own id stays when the sync that stored it saved no position", async () => {
	const store = openStore();
	const older: Row = ["May 10, 2026", "GROCER", "$20.00"];
	await store.sync(
		"2026-05-15",
		overview(
			["Pending (1)", "FUEL STATION", "$50.00", "txn_20260515_A1"],
			older,
		),
	);
	const posted: Row = [
		"May 16, 2026",
		"FUEL STATION",
		"$50.00",
		"txn_20260515_A1",
	];
	// One row can't be read, so this sync saves no position.
	await store.sync(
		"2026-05-16",
		overview(posted, ["May 16, 2026", "NO AMOUNT", ""], older),
	);
	// The purchase has left the short list, and another one is pending.
	await store.sync(
		"2026-05-17",
		overview(["Pending (1)", "CAFE", "$4.00"], older),
	);
	assert.deepEqual(store.rows(), [
		["posted", "2026-05-16", "FUEL STATION", -5000],
		["posted", "2026-05-10", "GROCER", -2000],
		["pending", "2026-05-17", "CAFE", -400],
	]);
});

test("a pending charge from before the start date is removed by a later sync", async () => {
	const store = openStore();
	await store.sync(
		"2026-05-10",
		overview(["Pending (1)", "FUEL STATION", "$50.00"]),
	);
	const posted: Row = ["May 13, 2026", "FUEL STATION", "$50.00"];
	await store.sync("2026-05-14", overview(posted), CARD, 1, undefined, {
		since: "2026-05-12",
	});
	await store.sync(
		"2026-05-15",
		overview(["Pending (1)", "CAFE", "$4.00"], posted),
	);
	assert.deepEqual(store.rows(), [
		["posted", "2026-05-13", "FUEL STATION", -5000],
		["pending", "2026-05-15", "CAFE", -400],
	]);
});

test("a row outside the dates of one sync is stored by a later one", async () => {
	const page = overview(
		["Pending (1)", "CAFE", "$4.00"],
		["May 13, 2026", "FUEL STATION", "$50.00"],
		["May 10, 2026", "GROCER", "$20.00"],
	);
	for (const [time_range, first] of [
		[{ since: "2026-05-12" }, ["CAFE", "FUEL STATION"]],
		[{ until: "2026-05-12" }, ["GROCER"]],
	] as const) {
		const store = openStore();
		const stored = () => store.rows().map((row) => row[2]);
		await store.sync("2026-05-14", page, CARD, 1, undefined, time_range);
		assert.deepEqual(stored(), first);
		await store.sync("2026-05-15", page);
		assert.deepEqual(stored().sort(), ["CAFE", "FUEL STATION", "GROCER"]);
	}
});

test("a purchase from before the start date is not the posted form of a pending charge", async () => {
	const store = openStore();
	const older: Row = ["May 10, 2026", "CAFE", "$4.00"];
	const since = { since: "2026-05-12" };
	const sync = (day: string, ...rows: Row[]) =>
		store.sync(day, overview(...rows), CARD, 1, undefined, since);
	await sync("2026-05-15", ["Pending (1)", "CAFE", "$4.00"], older);
	await sync("2026-05-16", older);
	assert.deepEqual(store.rows(), [["pending", "2026-05-15", "CAFE", -400]]);
});

test("a sync whose end date leaves out a row removes no pending charge", async () => {
	const older: Row = ["May 9, 2026", "GROCER", "$20.00"];
	const grocer = ["posted", "2026-05-09", "GROCER", -2000];
	const until = { until: "2026-05-12" };
	const open = async () => {
		const store = openStore();
		await store.sync(
			"2026-05-10",
			overview(["Pending (1)", "FUEL STATION", "$50.00"], older),
		);
		return store;
	};
	const stillPending = ["pending", "2026-05-10", "FUEL STATION", -5000];

	// It posted, but its posted row is after the end.
	const gone = await open();
	const page = overview(
		["Pending (1)", "CAFE", "$4.00"],
		["May 13, 2026", "FUEL STATION", "$50.00"],
		older,
	);
	await gone.sync("2026-05-14", page, CARD, 1, undefined, until);
	assert.deepEqual(gone.rows(), [stillPending, grocer]);
	await gone.sync("2026-05-15", page);
	assert.deepEqual(gone.rows().slice(1), [
		["pending", "2026-05-14", "CAFE", -400],
		["posted", "2026-05-13", "FUEL STATION", -5000],
	]);
	assert.deepEqual(gone.rows()[0], grocer);

	// Another purchase at the same shop posted, and this one is still pending.
	const kept = await open();
	const other: Row = ["May 13, 2026", "FUEL STATION", "$31.00"];
	await kept.sync(
		"2026-05-14",
		overview(other, older),
		CARD,
		1,
		undefined,
		until,
	);
	await kept.sync(
		"2026-05-15",
		overview(["Pending (1)", "FUEL STATION", "$50.00"], other, older),
	);
	assert.deepEqual(kept.rows(), [
		stillPending,
		grocer,
		["posted", "2026-05-13", "FUEL STATION", -3100],
	]);
});

test("a pending charge of another account stays", async () => {
	const store = openStore();
	await store.sync(
		"2026-05-15",
		overview(["Pending (1)", "UTILITY CO", "-$42.17"]),
		CHECKING,
	);
	await store.sync("2026-05-16", overview(["Pending (1)", "CAFE", "$4.00"]));
	assert.equal(store.records.size, 2);
});

test("a sync says when activity saved earlier may be of another account", async () => {
	const store = openStore();
	const html = overview(["May 14, 2026", "COFFEE SHOP", "$4.50"]);
	await store.sync("2026-05-15", html, CHECKING, 2);
	await store.sync("2026-05-15", html, CARD, 1);
	await store.sync("2026-05-16", html, CHECKING, 2);
	await store.sync("2026-05-16", html, CARD, 2);
	assert.deepEqual(
		store.skips.map(([reason]) => reason),
		[
			"ambiguous_multi_account_overview",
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

test("a pending charge that Chase's own count says is not shown stays stored", async () => {
	const store = openStore();
	await store.sync(
		"2026-05-15",
		overview(
			["Pending (2)", "FUEL STATION", "$50.00"],
			["Pending (2)", "HOTEL", "$200.00"],
		),
	);
	// Three are pending and two are shown: the hotel may be the third.
	await store.sync(
		"2026-05-16",
		overview(
			["Pending (3)", "CAFE", "$4.00"],
			["Pending (3)", "FUEL STATION", "$50.00"],
		),
	);
	assert.deepEqual(
		store
			.rows()
			.map((row) => row[2])
			.sort(),
		["CAFE", "FUEL STATION", "HOTEL"],
	);
	await store.sync(
		"2026-05-17",
		overview(
			["May 16, 2026", "CAFE", "$4.00"],
			["May 16, 2026", "FUEL STATION", "$50.00"],
			["May 16, 2026", "HOTEL", "$200.00"],
		),
	);
	assert.deepEqual(store.rows(), [
		["posted", "2026-05-16", "CAFE", -400],
		["posted", "2026-05-16", "FUEL STATION", -5000],
		["posted", "2026-05-16", "HOTEL", -20_000],
	]);
});

test("a dashboard that could not be read removes nothing", async () => {
	const store = openStore();
	await store.sync(
		"2026-05-15",
		overview(["Pending (1)", "FUEL STATION", "$50.00"]),
	);
	await store.sync("2026-05-16", "<html><body></body></html>");
	await store.sync(
		"2026-05-17",
		overview(
			["May 16, 2026", "NO AMOUNT", ""],
			["May 16, 2026", "CAFE", "$4.00"],
		),
	);
	assert.ok(store.rows().some((row) => row[2] === "FUEL STATION"));
});

test("two identical charges are two records", async () => {
	const store = openStore();
	const fares = overview(
		["Pending (2)", "TRANSIT FARE", "$3.00"],
		["Pending (2)", "TRANSIT FARE", "$3.00"],
		["May 14, 2026", "TRANSIT FARE", "$3.00"],
		["May 14, 2026", "TRANSIT FARE", "$3.00"],
	);
	await store.sync("2026-05-15", fares);
	assert.equal(store.records.size, 4);
	await store.sync("2026-05-16", fares);
	assert.equal(store.records.size, 4);
	assert.equal(store.writes(), 4);

	// One of the two pending fares posts.
	await store.sync(
		"2026-05-17",
		overview(
			["Pending (1)", "TRANSIT FARE", "$3.00"],
			["May 16, 2026", "TRANSIT FARE", "$3.00"],
			["May 14, 2026", "TRANSIT FARE", "$3.00"],
			["May 14, 2026", "TRANSIT FARE", "$3.00"],
		),
	);
	assert.deepEqual(
		store
			.rows()
			.map((row) => `${row[0]} ${row[1]}`)
			.sort(),
		[
			"pending 2026-05-15",
			"posted 2026-05-14",
			"posted 2026-05-14",
			"posted 2026-05-16",
		],
	);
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

test("records stored by the earlier connector are corrected, not doubled", async () => {
	// Earlier ids: the shown amount, and for a pending charge the day it was read.
	const storedId = (
		status: string,
		day: string,
		amount: number,
		text: string,
	) =>
		`1001|fallback:${shortHash([status, day, status === "posted" ? day : "", amount, text].join("|"))}`;
	const pending15 = storedId("pending", "2026-05-15", 5000, "fuel station");
	const pending16 = storedId("pending", "2026-05-16", 5000, "fuel station");
	const nowPosted = storedId("pending", "2026-05-14", 400, "cafe");
	const posted = storedId("posted", "2026-05-10", 2000, "grocer");
	const scrolledAway = storedId("posted", "2026-04-02", 700, "bakery");
	const ids = [pending15, pending16, nowPosted, posted, scrolledAway];
	const store = openStore({
		current_activity: {
			fetched_at: "2026-05-16T18:00:00.000Z",
			fingerprints: Object.fromEntries(ids.map((id) => [id, "earlier"])),
		},
	});
	for (const id of ids) store.records.set(id, { id });

	await store.sync(
		"2026-05-17",
		overview(
			["Pending (1)", "FUEL STATION", "$50.00"],
			["May 16, 2026", "CAFE", "$4.00"],
			["May 10, 2026", "GROCER", "$20.00"],
		),
	);
	assert.equal(store.records.has(pending15), false);
	assert.equal(store.records.has(pending16), false);
	assert.equal(store.records.has(nowPosted), false);
	assert.equal(store.records.get(posted)?.amount, -2000, "same id, new sign");
	assert.ok(store.records.has(scrolledAway), "history is not deleted");
	assert.equal(store.records.size, 4);
});

test("an old copy outside the dates of the first sync is deleted by a later one", async () => {
	// The earlier connector stored a pending charge again on each day.
	const copy = `1001|fallback:${shortHash("pending|2026-05-10||5000|fuel station")}`;
	const page = overview(["Pending (1)", "FUEL STATION", "$50.00"]);
	for (const time_range of [{ since: "2026-05-12" }, { until: "2026-05-12" }]) {
		const store = openStore({
			current_activity: {
				fetched_at: "2026-05-10T18:00:00.000Z",
				fingerprints: { [copy]: "earlier" },
			},
		});
		store.records.set(copy, { id: copy });
		await store.sync("2026-05-14", page, CARD, 1, undefined, time_range);
		assert.ok(store.records.has(copy));
		await store.sync("2026-05-15", page);
		assert.deepEqual(store.rows(), [
			["pending", "2026-05-14", "FUEL STATION", -5000],
		]);
	}
});

test("activity is not given to the one shared account when the dashboard has more", async () => {
	// The owner has two accounts and shares one. The list mixes both.
	const store = openStore();
	const html = overview(["Jul 3, 2026", "COFFEE SHOP", "$4.50"]);
	await store.sync("2026-07-03", html, CARD, 2);
	assert.deepEqual(store.rows(), []);
	await store.sync("2026-07-03", html, CARD, 1);
	assert.equal(store.records.size, 1);
});
