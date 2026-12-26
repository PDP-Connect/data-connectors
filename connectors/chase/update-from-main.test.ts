// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated.
 *
 * Every case starts from a position and a store as version 0.2.38 left them,
 * then runs this version on the same made-up accounts and compares what the
 * host holds with what the source shows. "0.2.38" is main at 1a98f14c. There,
 * in index.ts, `emitTransactionsStateIfAny`, `emitAccountsStream`,
 * `runCurrentActivity` (`buildCursor`) and `runStatements` write the positions.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	type CollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	openStatementHydrationCursor,
	readPriorStatementHydration,
} from "../../packages/polyfill-connectors/src/statement-hydration-carry-forward.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import * as chase from "./index.ts";
import * as parsers from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ChaseAccount,
	StatementRow,
	TransactionCursor,
	TransactionsStateShape,
} from "./types.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const CHECKING: ChaseAccount = {
	internal_id: "2002",
	last_four: "0002",
	name: "Total Checking (...0002)",
	type: "checking",
};
const CARD: ChaseAccount = {
	internal_id: "1001",
	last_four: "0001",
	name: "Freedom (...0001)",
	type: "credit_card",
};

/** What a host keeps for one person between two syncs. */
class Person {
	readonly gaps = new Map<string, DetailGapStartEntry>();
	readonly host: Host;
	readonly positions: Record<string, unknown> = {};
	readonly rows = new Map<string, Map<string, RecordData>>();
	/** Records and deletes of the last sync, by stream. */
	sent: Record<string, number> = {};

	constructor(host: Host) {
		this.host = host;
	}

	stored(stream: string): Map<string, RecordData> {
		const rows = this.rows.get(stream) ?? new Map<string, RecordData>();
		this.rows.set(stream, rows);
		return rows;
	}

	async sync(
		day: string,
		streams: readonly StreamScope[],
		collect: (deps: chase.EmitDeps, ctx: CollectContext) => Promise<void>,
	) {
		const wants = (name: string) => streams.some((s) => s.name === name);
		const run = await runOnce(
			{
				host: this.host,
				isTombstone: (_stream, data) => data.deleted === true,
				manifest: MANIFEST,
				streams,
				timeRangeFieldFor: consentTimeFieldResolver("chase"),
				validateRecord,
				// As `collect()` in index.ts opens a sync.
				collect: async (ctx) => {
					const txState = (ctx.state.transactions ??
						{}) as TransactionsStateShape;
					await collect(
						{
							capture: null,
							currentActivityFingerprintCursor: openFingerprintCursor(
								ctx.state.current_activity,
								{ excludeFromFingerprint: ["fetched_at"] },
							),
							currentActivityState: ctx.state.current_activity,
							emit: ctx.emit,
							emitRecord: ctx.emitRecord,
							emittedAt: `${day}T18:00:00.000Z`,
							// The phone's own answer (`isDeleteMarker` in
							// scripts/pageshim/runtime.ts), which the model leaves out.
							isRecordSelected: (stream, data) =>
								(this.host.carriesDeletions || data.deleted !== true) &&
								ctx.isRecordSelected?.(stream, data) !== false,
							maxSeenByAccount: { ...txState.per_account } as Record<
								string,
								TransactionCursor
							>,
							progress: ctx.progress,
							requested: ctx.requested,
							resFilters: new Map(),
							servedAccountGaps: chase.buildServedAccountGapLookup(
								ctx.detailGaps,
							),
							servedStatementGaps: chase.buildServedStatementGapLookup(
								ctx.detailGaps,
							),
							tmpDir: "/made-up-and-never-used",
							transactionsFingerprintCursor: openFingerprintCursor(
								ctx.state.transactions,
								{ excludeFromFingerprint: ["fetched_at", "source"] },
							),
							txState,
							wantsAccounts: wants("accounts"),
							wantsBalances: wants("balances"),
							wantsCurrentActivity: wants("current_activity"),
							wantsStatements: wants("statements"),
							wantsTransactions: wants("transactions"),
						},
						ctx,
					);
				},
			},
			this,
		);
		const kept = this.host.decide(run);
		if (kept.rows)
			for (const stream of kept.replaced) this.stored(stream).clear();
		this.sent = {};
		for (const message of run.messages) {
			if (message.type === "RECORD" && kept.rows) {
				const key = String(message.key);
				this.sent[message.stream] = (this.sent[message.stream] ?? 0) + 1;
				if (message.op === "delete") this.stored(message.stream).delete(key);
				else this.stored(message.stream).set(key, message.data);
			}
			if (message.type === "STATE" && kept.positions.includes(message.stream))
				this.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED")
				this.gaps.delete(message.gap_id);
			if (
				message.type === "DETAIL_GAP" &&
				this.host.storedGapReasons.has(message.reason)
			) {
				const id = JSON.stringify([message.stream, message.record_key]);
				this.gaps.set(id, { ...message, gap_id: id } as DetailGapStartEntry);
			}
		}
		return { kept, run };
	}
}

// ─── transactions, accounts, balances ─────────────────────────────────────

interface Transaction {
	amount: string;
	/** YYYY-MM-DD */
	date: string;
	id: string;
}

class Bank {
	readonly accounts: ChaseAccount[] = [CHECKING, CARD];
	/** Accounts whose export does not arrive. */
	readonly failing = new Set<string>();
	readonly transactions: Record<string, Transaction[]> = {
		"1001": [
			{ amount: "-9.00", date: "2026-01-05", id: "c1" },
			{ amount: "-8.00", date: "2026-03-20", id: "c2" },
		],
		"2002": [
			{ amount: "-1.00", date: "2025-11-03", id: "t1" },
			{ amount: "-2.00", date: "2026-02-10", id: "t2" },
			{ amount: "-3.00", date: "2026-03-01", id: "t3" },
			{ amount: "-4.00", date: "2026-03-25", id: "t4" },
		],
	};

	async read(person: Person, day: string) {
		const choices: Record<string, string> = {};
		const result = await person.sync(
			day,
			[{ name: "accounts" }, { name: "transactions" }, { name: "balances" }],
			async (deps, ctx) => {
				await chase.emitAccountsStream(
					deps,
					this.accounts,
					openFingerprintCursor(ctx.state.accounts, {
						excludeFromFingerprint: ["fetched_at"],
					}),
				);
				await chase.runTransactionsAndBalances(
					deps,
					{} as Parameters<typeof chase.runTransactionsAndBalances>[1],
					this.accounts,
					async (d, _page, account) => {
						const id = account.internal_id;
						if (this.failing.has(id))
							return {
								kind: "gap",
								accountId: id,
								errorClass: "made_up_download_failed",
								reason: "temporary_unavailable",
							};
						const choice = parsers.chooseActivity(
							d.requested,
							d.txState,
							"transactions",
							id,
							d.emittedAt,
						);
						choices[id] = choice.activity;
						const { from = "", to = "9999" } = choice.dateRange ?? {};
						return chase.processParsedAccountQfx(d, account, choice.activity, {
							OFX: {
								BANKMSGSRSV1: {
									STMTTRNRS: {
										STMTRS: {
											BANKTRANLIST: {
												STMTTRN: (this.transactions[id] ?? [])
													.filter((t) => t.date >= from && t.date <= to)
													// 0.2.38 asked for this list: it starts at the last
													// statement, here the first of the month.
													.filter(
														(t) =>
															choice.activity !== "since_last_statement" ||
															t.date >= `${day.slice(0, 8)}01`,
													)
													.map((t) => ({
														DTPOSTED: t.date.replaceAll("-", ""),
														FITID: t.id,
														NAME: "Made-up purchase",
														TRNAMT: t.amount,
														TRNTYPE: "DEBIT",
													})),
											},
											CURDEF: "USD",
											LEDGERBAL: {
												BALAMT: "100.00",
												DTASOF: day.replaceAll("-", ""),
											},
										},
									},
								},
							},
						});
					},
				);
				await chase.emitTransactionsStateIfAny(deps);
			},
		);
		return { ...result, choices };
	}
}
// ─── current_activity ─────────────────────────────────────────────────────

/** `id` is Chase's own id of the row, which most rows do not have. */
type Row = [date: string, text: string, amount: string, id?: string];

const dashboard = (rows: readonly Row[]): string =>
	`<button id="accounts-name-link-button-${CARD.internal_id}">${CARD.name}</button><table class="mds-activity-table"><tbody>${rows
		.map(
			([date, text, amount, id], i) =>
				`<tr id="ovd-recent-activity-table-dataTableId-row-${i + 1}"${id ? ` data-transaction-id="${id}"` : ""} class="mds-activity-table__row" data-values="${date},${text},${amount},"></tr>`,
		)
		.join("")}</tbody></table>`;

function readActivity(person: Person, day: string, rows: readonly Row[]) {
	return person.sync(day, [{ name: "current_activity" }], (deps) =>
		chase.runCurrentActivity(deps, dashboard(rows), [CARD], [CARD]),
	);
}
// ─── Cases ────────────────────────────────────────────────────────────────

// No case has a start date: for the streams of these cases the runtime reports
// that a time range is not supported, in both versions.

/** `recordFingerprint` of the stored rows, as 0.2.38 saved it. */
const ACCOUNT_FINGERPRINTS = {
	"1001": "1a2cc2beae3af054050f0530ad87c27a81f224dc",
	"2002": "fb890f02b975ed7e6b8f4049ef6c17f20b838fe2",
};
const TRANSACTION_FINGERPRINTS: Record<string, string> = {
	"2002|t1": "84d417bdb88f2b2b613c64806ff19828aff31aa2",
	"2002|t2": "5dcd5b49a06658836483829dfbeb4e4e5ba3daaf",
	"2002|t3": "54a84e73c3ff40a72a9f85b641131f42e7a4e926",
	"1001|c1": "fe89f0530ed6788823d097c43adb640ddbb3d71e",
	"2002|t4": "9e4cecfa2b7ee79a382b9fb691fa4426865b1360",
};

/** A person who last synced on 28 March 2026 and holds these transactions. */
function updatedBank(
	host: Host,
	held: readonly string[],
	transactions: object,
) {
	const bank = new Bank();
	const person = new Person(host);
	for (const account of bank.accounts) {
		const id = account.internal_id;
		person.stored("accounts").set(id, { id, name: account.name });
		person
			.stored("balances")
			.set(`${id}|2026-03-28T00:00:00Z`, { ledger_balance_cents: 10_000 });
		for (const t of bank.transactions[id] ?? []) {
			const key = `${id}|${t.id}`;
			if (held.includes(key))
				person.stored("transactions").set(key, {
					account_id: id,
					amount: Math.round(Number(t.amount) * 100),
					date: t.date,
					fitid: t.id,
					id: key,
				});
		}
	}
	person.positions.accounts = {
		fetched_at: "2026-03-28T18:00:00.000Z",
		fingerprints: ACCOUNT_FINGERPRINTS,
	};
	person.positions.transactions = transactions;
	return { bank, person };
}

function holdsAll(bank: Bank, person: Person): void {
	const wanted = Object.entries(bank.transactions).flatMap(([id, rows]) =>
		rows.map((t) => [`${id}|${t.id}`, Math.round(Number(t.amount) * 100)]),
	);
	assert.deepEqual(
		[...person.stored("transactions")].map(([k, r]) => [k, r.amount]).sort(),
		wanted.sort(),
		`${person.host.name}: the stored transactions`,
	);
	assert.deepEqual([...person.stored("accounts").keys()].sort(), [
		"1001",
		"2002",
	]);
}
const known = (...ids: string[]) =>
	Object.fromEntries(ids.map((id) => [id, TRANSACTION_FINGERPRINTS[id]]));

for (const host of HOSTS) {
	test(`transactions: a gap that 0.2.38 passed over is filled: ${host.name}`, async () => {
		// Its last export, "since last statement", left out t2 and t3.
		const held = ["2002|t1", "2002|t4", "1001|c1"];
		const { bank, person } = updatedBank(host, held, {
			per_account: {
				"1001": {
					max_seen_date: "2026-01-05",
					last_activity: "date_range",
					last_fetched_at: "2026-03-28T18:00:00.000Z",
				},
				"2002": {
					max_seen_date: "2026-03-25",
					last_activity: "since_last_statement",
					last_fetched_at: "2026-03-28T18:00:00.000Z",
				},
			},
			fingerprints: known(...held),
		});
		bank.transactions["2002"]?.push({
			amount: "-6.00",
			date: "2026-04-02",
			id: "t5",
		});
		const [first] = bank.transactions["1001"] ?? [];
		assert.ok(first);
		first.amount = "-9.50";
		const { choices } = await bank.read(person, "2026-04-03");
		assert.deepEqual(choices, { "1001": "all", "2002": "all" });
		holdsAll(bank, person);
		// t2, t3, t5 and c2 are new here, c1 has changed; t1 and t4 are not sent.
		assert.equal(person.sent.transactions, 5);
		assert.equal(person.sent.accounts, undefined);
		assert.equal(
			person.stored("balances").size,
			4,
			"the earlier balances stay",
		);

		bank.transactions["1001"]?.push({
			amount: "-7.00",
			date: "2026-04-10",
			id: "c3",
		});
		const next = await bank.read(person, "2026-04-20");
		assert.deepEqual(next.choices, {
			"1001": "date_range",
			"2002": "date_range",
		});
		holdsAll(bank, person);
		assert.equal(person.sent.transactions, 1);
	});

	test(`transactions: an account whose export failed before the update: ${host.name}`, async () => {
		const held = ["2002|t1", "2002|t2", "2002|t3", "2002|t4"];
		const { bank, person } = updatedBank(host, held, {
			per_account: {
				"2002": {
					max_seen_date: "2026-03-25",
					last_activity: "all",
					last_fetched_at: "2026-03-28T18:00:00.000Z",
				},
			},
			fingerprints: known(...held),
		});
		bank.failing.add("1001");
		await bank.read(person, "2026-04-03");
		bank.failing.clear();
		for (const day of ["2026-04-04", "2026-04-05"])
			await bank.read(person, day);
		holdsAll(bank, person);
		assert.equal(person.sent.transactions, undefined);
		assert.equal(person.gaps.size, 0);
	});

	test(`transactions: a position without fingerprints, or ahead of today: ${host.name}`, async () => {
		const held = Object.keys(TRANSACTION_FINGERPRINTS);
		const { bank, person } = updatedBank(host, held, {
			per_account: {
				"1001": { max_seen_date: "2026-01-05" },
				// An export can hold a transaction dated in the future.
				"2002": { max_seen_date: "2026-05-30" },
			},
		});
		bank.transactions["2002"]?.push({
			amount: "-6.00",
			date: "2026-04-02",
			id: "t5",
		});
		await bank.read(person, "2026-04-03");
		holdsAll(bank, person);
		assert.equal(person.sent.transactions, 7, "every transaction once more");
		await bank.read(person, "2026-04-04");
		assert.equal(person.sent.transactions, undefined);
	});
}

/** `currentActivityId` and `emitCurrentActivityForAccount` of 0.2.38: a charge
 *  without a Chase id got a new id on each day that it was pending. */
const ACTIVITY = [
	{
		amount: 5000,
		day: "2026-05-14",
		description: "FUEL STATION",
		id: "1001|fallback:4e20c92141b52f6c0594eef9bd9dd9fa",
		print: "bae447b012c409f5a0fdc367d39db37c9751ba2f",
		status: "pending",
	},
	{
		amount: 5000,
		day: "2026-05-15",
		description: "FUEL STATION",
		id: "1001|fallback:de2c23e3dbd465989d77358c2b282ee6",
		print: "95d110cfd958653c8db499c165aea7e1a0d16f12",
		status: "pending",
	},
	{
		amount: 2000,
		day: "2026-05-10",
		description: "GROCER",
		id: "1001|fallback:719f2c0c41d04be009ebe6609ba2918e",
		print: "0a7361b345cf6f6208818a4c4f7c9698d02958b6",
		status: "posted",
	},
] as const;
const GROCER_ID = ACTIVITY[2].id;

function updatedActivity(host: Host): Person {
	const person = new Person(host);
	for (const { amount, day, description, id, status } of ACTIVITY)
		person.stored("current_activity").set(id, {
			account_id: "1001",
			account_name: CARD.name,
			activity_date: day,
			amount,
			currency: "USD",
			description,
			id,
			memo: null,
			posted_date: status === "posted" ? day : null,
			source: "chase_activity_ui",
			status,
			ui_transaction_id: null,
		});
	person.positions.current_activity = {
		fetched_at: "2026-05-15T18:00:00.000Z",
		fingerprints: Object.fromEntries(ACTIVITY.map((r) => [r.id, r.print])),
	};
	return person;
}
const posted = (person: Person) =>
	[...person.stored("current_activity").values()]
		.filter((row) => row.status === "posted")
		.map((row) => [row.activity_date, row.description, row.amount])
		.sort();

for (const host of HOSTS) {
	test(`current activity goes on from a store with pending charges: ${host.name}`, async () => {
		const person = updatedActivity(host);
		const grocer: Row = ["May 10, 2026", "GROCER", "$20.00"];
		const bakery: Row = ["May 15, 2026", "BAKERY", "$3.00"];
		const fuel: Row = ["May 16, 2026", "FUEL STATION", "$50.00"];

		const first = await readActivity(person, "2026-05-16", [
			["Pending (1)", "FUEL STATION", "$50.00"],
			bakery,
			grocer,
		]);
		// This is where an update went wrong on the phone: the deletes of the two
		// pending copies were refused there, and no sync kept its position.
		assert.deepEqual(first.kept.positions, ["current_activity"]);
		assert.deepEqual(first.kept.complete, ["current_activity"]);
		assert.deepEqual(posted(person), [
			["2026-05-10", "GROCER", -2000],
			["2026-05-15", "BAKERY", -300],
		]);

		// The charge posts, and the grocer leaves the short list.
		await readActivity(person, "2026-05-17", [fuel, bakery]);
		const last = await readActivity(person, "2026-05-18", [fuel, bakery]);
		assert.deepEqual(last.kept.positions, ["current_activity"]);
		assert.equal(person.sent.current_activity, undefined, "it comes to an end");
		assert.deepEqual(posted(person), [
			["2026-05-10", "GROCER", -2000],
			["2026-05-15", "BAKERY", -300],
			["2026-05-16", "FUEL STATION", -5000],
		]);
		assert.ok(person.stored("current_activity").has(GROCER_ID), "same id");
		// A phone cannot take a stored copy away; the others no longer hold one.
		assert.equal(
			person.stored("current_activity").size,
			host.carriesDeletions ? 3 : 5,
		);
	});
}

// ─── statements ───────────────────────────────────────────────────────────

const SHA = "a".repeat(64);
const STATEMENT: StatementRow = {
	account_reference: null,
	date_delivered_raw: "Jan 22, 2026",
	doc_kind: "statement",
	rowAnchorId: "made-up",
	rowIdx: "0",
	tableIdx: "0",
	title: "Made-up statement",
};

for (const host of HOSTS)
	test(`a statement keeps its file when it cannot be opened again: ${host.name}`, async () => {
		const person = new Person(host);
		const file = {
			document_url: "file:///made-up/statement.pdf",
			pdf_path: "/made-up/statement.pdf",
			pdf_sha256: SHA,
			pdf_text_sha256: null,
			pdf_page_count: null,
		};
		person.stored("statements").set("made-up-1", { id: "made-up-1", ...file });
		// `runStatements` of 0.2.38, here for a position without fingerprints.
		person.positions.statements = {
			fetched_at: "2026-03-28T18:00:00.000Z",
			hydration: { "made-up-1": file },
		};
		await person.sync(
			"2026-04-03",
			[{ name: "statements" }],
			async (deps, ctx) => {
				await chase.emitStatementIndexOnly(
					deps,
					"made-up-1",
					STATEMENT,
					CHECKING.internal_id,
					"2026-01-22",
					openFingerprintCursor(ctx.state.statements),
					openStatementHydrationCursor(
						readPriorStatementHydration(ctx.state.statements),
					),
				);
			},
		);
		const row = person.stored("statements").get("made-up-1");
		assert.equal(row?.pdf_sha256, SHA);
		assert.equal(row?.title, STATEMENT.title);
	});
