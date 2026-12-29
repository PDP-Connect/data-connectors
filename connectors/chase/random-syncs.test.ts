// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "@pdpp/connector-protocol";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type CollectContext,
	type DetailGapStartEntry,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { openStatementHydrationCursor } from "../../packages/polyfill-connectors/src/statement-hydration-carry-forward.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { ServerMessages } from "../_conformance/host-model/server-messages.ts";
import {
	buildServedAccountGapLookup,
	buildServedStatementGapLookup,
	emitAccountsStream,
	emitStatementDetailCoverage,
	emitStatementIndexOnly,
	emitTransactionsStateIfAny,
	emitTransactionsDetailCoverage,
	processNoActivity,
	forgetUnlistedAccounts,
	processParsedAccountQfx,
	readPriorAccountFingerprints,
	readPriorCurrentActivityFingerprints,
	readPriorTransactionFingerprints,
	runCurrentActivity,
	runTransactionsAndBalances,
	type EmitDeps,
} from "./index.ts";
import { chooseActivity } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { ChaseAccount, StatementRow, TransactionCursor, TransactionsStateShape } from "./types.ts";

const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const accounts: ChaseAccount[] = [
	{ internal_id: "fixture-a", last_four: null, name: "Fictional checking A", type: "checking" },
	{ internal_id: "fixture-b", last_four: null, name: "Fictional checking B", type: "checking" },
];
const day = (offset: number) => new Date(Date.UTC(2026, 0, offset+1, 12)).toISOString().slice(0, 10);
const at = (offset: number) => day(offset)+"T00:00:00Z";
const packed = (offset: number) => day(offset).replaceAll("-", "");
const key = (account: ChaseAccount, fitid: string) => `${account.internal_id}|${fitid}`;
type Row = { FITID: string; DTPOSTED: string; TRNTYPE: string; TRNAMT: string; NAME: string };
function row(id: string, offset: number, amount = "-2.50"): Row {
	return { FITID: id, DTPOSTED: packed(offset), TRNTYPE: "DEBIT", TRNAMT: amount, NAME: "Fictional purchase" };
}
function payload(rows: readonly Row[], balance: number, malformed = false) {
	return {
		OFX: { BANKMSGSRSV1: { STMTTRNRS: { STMTRS: {
			CURDEF: "USD",
			BANKTRANLIST: { STMTTRN: malformed ? [...rows, { TRNAMT: "-1.00" }] : rows },
			LEDGERBAL: { BALAMT: String(balance), DTASOF: packed(22) },
		} } } },
	};
}
type Fault = "account" | "malformed" | "stop";
type Step = { change?: number | undefined; since?: string | undefined; until?: string | undefined; fault?: Fault | undefined };

function depsFor(ctx: CollectContext, state: Record<string, unknown>, flags: Partial<EmitDeps>): EmitDeps {
	const txState = (state.transactions ?? {}) as TransactionsStateShape;
	return {
		capture: null,
		emit: ctx.emit,
		emitRecord: ctx.emitRecord,
		emittedAt: ctx.emittedAt,
		maxSeenByAccount: structuredClone(txState.per_account ?? {}) as Record<string, TransactionCursor>,
		progress: ctx.progress,
		requested: ctx.requested,
		resFilters: new Map(),
		tmpDir: "/fictional-test-never-used",
		txState,
		wantsAccounts: false,
		wantsBalances: false,
		wantsCurrentActivity: false,
		wantsStatements: false,
		wantsTransactions: false,
		...flags,
	};
}

function initial() {
	return {
		transactions: new Map(accounts.map((a) => [a.internal_id, [
			row("equal-1", 10), row("equal-2", 10), row("original", 15),
		]])),
		balance: new Map(accounts.map((a) => [a.internal_id, 100])),
	};
}
function random(seed: number) {
	let x = seed >>> 0;
	return (n: number) => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return (x >>> 8) % n;
	};
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const faults: Fault[] = ["account", "malformed", "stop"];
	const steps: Step[] = [{}];
	const count = 1+rng(3);
	for (let i=0; i<count; i++) {
		const range = rng(4);
		steps.push({
			change: i+1,
			...(range & 1 ? { since: at(12) } : {}),
			...(range & 2 ? { until: at(22) } : {}),
			fault: faults[rng(faults.length)],
		});
	}
	return [...steps, {}, {}];
}

async function journey(host: Host, steps: readonly Step[]) {
	const source = initial();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>(["accounts","transactions","balances"].map((s) => [s,new Map()]));
	for (const step of steps) {
		if (step.change !== undefined) {
			for (const a of accounts) {
				const entries = source.transactions.get(a.internal_id)!;
				entries.push(row(`new-${step.change}`, 21+step.change), row(`late-${step.change}`, 5+step.change));
				entries[2]!.TRNAMT = String(-3-step.change);
				source.balance.set(a.internal_id, 100+step.change);
			}
		}
		const range = step.since || step.until ? {time_range: {
			...(step.since ? { since: step.since } : {}),
			...(step.until ? { until: step.until } : {}),
		}} : {};
		const scopes: StreamScope[] = [{name:"accounts"},{name:"transactions"},{name:"balances",...range}];
		let observed = false;
		let healthy = false;
		const run = await runOnce({
			host, manifest, streams: scopes, validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("chase"),
			collect: async (ctx) => {
				const state = ctx.state;
				const deps = depsFor(ctx, state, {
					wantsAccounts: true, wantsTransactions: true, wantsBalances: true,
					servedAccountGaps: buildServedAccountGapLookup(ctx.detailGaps),
					transactionsFingerprintCursor: openFingerprintCursor(state.transactions, {
						excludeFromFingerprint: ["fetched_at","source"],
						priorFingerprints: readPriorTransactionFingerprints(state),
					}),
					// Independent fixed fictional source clock, not the user's local data.
					emittedAt: "2026-02-01T12:00:00Z",
				});
				let emits=0;
				deps.emitRecord = async (stream, data, options) => {
					if (stream === "transactions" && step.fault === "stop" && ++emits === 1) {
						observed = true;
						throw new Error("synthetic stop before transaction acceptance");
					}
					await ctx.emitRecord(stream,data,options);
				};
				await emitAccountsStream(deps, accounts, openFingerprintCursor(state.accounts,{
					excludeFromFingerprint:["fetched_at"],priorFingerprints:readPriorAccountFingerprints(state),
				}));
				await runTransactionsAndBalances(deps, {} as Parameters<typeof runTransactionsAndBalances>[1], accounts,
					async (d, _page, account) => {
						const isB = account === accounts[1];
						if (isB && step.fault === "account") {
							observed = true;
							return {kind:"gap",accountId:account.internal_id,reason:"temporary_unavailable",errorClass:"synthetic_download_failed"};
						}
						const choice = chooseActivity(d.requested, d.txState, "transactions", account.internal_id, d.emittedAt);
						const available = source.transactions.get(account.internal_id)!;
						const rows = available.filter((r) =>
							(!choice.dateRange?.from || r.DTPOSTED >= choice.dateRange.from.replaceAll("-","")) &&
							(!choice.dateRange?.to || r.DTPOSTED <= choice.dateRange.to.replaceAll("-","")));
						const malformed = isB && step.fault === "malformed";
						if (malformed) observed = true;
						const result = await processParsedAccountQfx(d, account, choice.activity, payload(rows, source.balance.get(account.internal_id)!, malformed));
						if (!isB && result.kind === "hydrated") healthy = true;
						return result;
					});
				await emitTransactionsStateIfAny(deps);
			},
		},kept);
		if (step.fault && step.fault !== "stop") assert.ok(observed, "fault actually reached");
		if (step.fault === "account" || step.fault === "malformed") {
			assert.ok(healthy, "healthy account collected before failing sibling");
			assert.ok(run.messages.some((m) => m.type === "DETAIL_GAP" && m.record_key === accounts[1]!.internal_id));
		}
		// Stop may not be reached if all records were unchanged; explicit stop
		// fixtures below change a transaction before the interruption.
		if (step.fault === "stop" && step.change !== undefined) assert.ok(observed);
		const decision = host.decide(run);
		const previous = new Map([...stored].map(([s,rows]) => [s,new Set(rows.keys())]));
		if (decision.rows) for (const stream of decision.replaced) stored.get(stream)?.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				assert.notEqual(message.op,"delete","ordinary partial read is not deletion");
				stored.get(message.stream)?.set(String(message.key),message.data);
			}
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && host.storedGapReasons.size && (message as {retryable?:boolean}).retryable !== false) {
				const id = JSON.stringify([message.stream,message.record_key]);
				kept.gaps.set(id,{...message,gap_id:id} as DetailGapStartEntry);
			}
		}
		for (const [stream, prior] of previous)
			for (const id of prior) assert.ok(stored.get(stream)?.has(id),"prior row retained");
	}
	assert.equal(stored.get("accounts")!.size,accounts.length);
	assert.equal(stored.get("transactions")!.size,[...source.transactions.values()].reduce((n,rows)=>n+rows.length,0));
	for (const a of accounts) {
		for (const row of source.transactions.get(a.internal_id)!)
			assert.equal(stored.get("transactions")!.get(key(a,row.FITID))?.amount,Math.round(Number(row.TRNAMT)*100));
		assert.equal(stored.get("balances")!.get(key(a,at(22)))?.ledger_balance_cents,source.balance.get(a.internal_id)!*100);
	}
	assert.equal(stored.get("balances")!.size,accounts.length);
	assert.equal(kept.gaps.size,0,"no remaining account debt after clean passes");
}

async function shortestFailure(host: Host, steps: Step[]) {
	const prefix = steps.slice(0,-2);
	for (let n=0;n<=prefix.length;n++) for (let mask=0;mask<1<<prefix.length;mask++) {
		const part=prefix.filter((_,i)=>mask & (1<<i));
		if(part.length!==n) continue;
		const candidate=[...part,...steps.slice(-2)];
		try { await journey(host,candidate); } catch { return candidate; }
	}
	return steps;
}

function activityHtml(posted: boolean) {
	return `<!doctype html><html><body><table><tbody>
	<tr class="mds-activity-table__row" data-transaction-id="fixture-posted" data-values="${posted?"01/22/2026":"Pending (1)"}, Fictional café, -$2.50"><td>Fictional</td></tr>
	<tr class="mds-activity-table__row" data-values="01/22/2026, Fictional equal, -$2.50"><td>Fictional</td></tr>
	<tr class="mds-activity-table__row" data-values="01/22/2026, Fictional equal, -$2.50"><td>Fictional</td></tr>
	</tbody></table></body></html>`;
}
async function activityJourney(host: Host) {
	const kept = { positions:{} as Record<string,unknown>, gaps:new Map<string,DetailGapStartEntry>() };
	const stored=new Map<string,RecordData>();
	for (const [posted,ambiguous] of [[false,false],[true,false],[true,true],[true,false]] as const) {
		const run=await runOnce({
			host,manifest,streams:["current_activity"],validateRecord,
			timeRangeFieldFor:consentTimeFieldResolver("chase"),
			collect:async(ctx)=>{
				const deps=depsFor(ctx,ctx.state,{
					wantsCurrentActivity:true,
					emittedAt:"2026-02-01T12:00:00Z",
					currentActivityState:ctx.state.current_activity,
					currentActivityFingerprintCursor:openFingerprintCursor(ctx.state.current_activity,{
						excludeFromFingerprint:["fetched_at"],
						priorFingerprints:readPriorCurrentActivityFingerprints(ctx.state),
					}),
				});
				await runCurrentActivity(deps,activityHtml(posted),[accounts[0]!],ambiguous?accounts:[accounts[0]!]);
			},
		},kept);
		const decision=host.decide(run);
		if(ambiguous) {
			assert.ok(run.messages.some((m)=>m.type==="SKIP_RESULT"));
			assert.ok(!run.messages.some((m)=>m.type==="RECORD"));
		}
		for(const m of run.messages) {
			if(m.type==="RECORD"&&decision.rows) stored.set(String(m.key),m.data);
			if(m.type==="STATE"&&decision.positions.includes(m.stream)) kept.positions[m.stream]=m.cursor;
		}
		assert.equal(stored.size,posted?3:2,"identical posted rows stay distinct; pending is not stored");
	}
	assert.equal([...stored.values()].filter(r=>r.ui_transaction_id==="fixture-posted").length,1);
}

const statement: StatementRow={account_reference:null,date_delivered_raw:"Jan 22, 2026",doc_kind:"statement",rowAnchorId:"fixture",rowIdx:"0",tableIdx:"0",title:"Fictional statement"};
async function statementJourney(host: Host) {
	const kept={positions:{} as Record<string,unknown>,gaps:new Map<string,DetailGapStartEntry>()};
	const pointers={document_url:"file:///fictional-fixture.pdf",pdf_path:"/fictional-fixture.pdf",pdf_sha256:"a".repeat(64)};
	const stored=new Map<string,RecordData>();
	for(const failed of [true,false] as const) {
		const run=await runOnce({
			host,manifest,streams:["statements"],validateRecord,
			timeRangeFieldFor:consentTimeFieldResolver("chase"),
			collect:async(ctx)=>{
				const deps=depsFor(ctx,ctx.state,{wantsStatements:true,servedStatementGaps:buildServedStatementGapLookup(ctx.detailGaps)});
				// Seed fictional previously known pointer values; no PDF is opened.
				const hydration=openStatementHydrationCursor(new Map([["fixture-statement",pointers]]));
				await emitStatementIndexOnly(deps,"fixture-statement",statement,accounts[0]!.internal_id,day(21),undefined,hydration);
				await emitStatementDetailCoverage(deps,[failed?
					{kind:"gap",id:"fixture-statement",reason:"temporary_unavailable",errorClass:"synthetic_pdf_unavailable"}:
					{kind:"hydrated",id:"fixture-statement"}]);
			},
		},kept);
		const decision=host.decide(run);
		for(const m of run.messages) {
			if(m.type==="RECORD"&&decision.rows) stored.set(String(m.key),m.data);
			if(m.type==="DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if(m.type==="DETAIL_GAP"&&(m as {retryable?:boolean}).retryable!==false&&host.storedGapReasons.size)
				kept.gaps.set("served-statement",{...m,gap_id:"served-statement"} as DetailGapStartEntry);
		}
		if(failed) assert.ok(run.messages.some(m=>m.type==="DETAIL_GAP"));
	}
	assert.equal(stored.get("fixture-statement")?.pdf_sha256,pointers.pdf_sha256);
	assert.equal(kept.gaps.size,0);
}

for(const host of HOSTS) {
	test(`Chase: 80 seeded account series on ${host.name}`,async()=>{
		for(let seed=1;seed<=80;seed++) {
			const steps=stepsFor(seed);
			try { await journey(host,steps); }
			catch(error) { throw new Error(`seed ${seed}, shortest failing subset ${JSON.stringify(await shortestFailure(host,steps))}`,{cause:error}); }
		}
	});
	for(const fault of ["account","malformed","stop"] as const)
		test(`Chase: ${fault} on ${host.name}`,()=>journey(host,[{},{change:1,fault},{},{}]));
	test(`Chase: pending/posted, equal rows and refusal on ${host.name}`,()=>activityJourney(host));
	test(`Chase: index-only statement pointer and served gap on ${host.name}`,()=>statementJourney(host));
}

test("a file that starts after the saved place holds that place until a second file agrees", async () => {
	const account = accounts[0]!;
	let per: Record<string, TransactionCursor> = {
		[account.internal_id]: { max_seen_date: day(10), no_gaps: true },
	};
	const sent: EmittedMessage[] = [];
	let host: { collectionMode?: "incremental" } = { collectionMode: "incremental" };
	const read = async (rows: Row[]) => {
		sent.length = 0;
		const deps = depsFor(
			{ emit: async (message: EmittedMessage) => { sent.push(message); }, emitRecord: async () => {}, progress: async () => {},
				requested: new Map([["transactions", { name: "transactions" }]]), emittedAt: at(60) } as unknown as CollectContext,
			{ transactions: { per_account: per } },
			{ wantsTransactions: true, host },
		);
		await processParsedAccountQfx(deps, account, "date_range", payload(rows, 1));
		await emitTransactionsDetailCoverage(deps, []);
		per = deps.maxSeenByAccount as Record<string, TransactionCursor>;
		return per[account.internal_id]!;
	};
	const short = [row("late", 50)];
	// Every file of an account that saw no new row holds the saved day's row.
	assert.equal((await read([row("old", 10)])).max_seen_date, day(10));
	assert.equal((await read(short)).max_seen_date, day(10));
	// Days are missing: the sync says so, and keeps the place it just saved.
	const counts = () => sent.flatMap((m) =>
		m.type === "DETAIL_COVERAGE" ? [[m.stream, m.considered, m.covered]] : []);
	const notices = () => sent.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.reason] : []));
	assert.deepEqual(counts(), [["transactions", 1, 0]]);
	assert.deepEqual(notices(), []);
	const before = structuredClone(per);
	per = { [account.internal_id]: { max_seen_date: day(10), no_gaps: true } };
	host = {};
	await read(short);
	// The phone keeps a saved place only beside a notice of this kind.
	assert.deepEqual(notices(), ["transactions_late_start_deferred"]);
	per = before;
	// The next file is whole: the place moves on and nothing is remembered.
	const whole = await read([row("old", 10), row("middle", 30), ...short]);
	assert.equal(whole.max_seen_date, day(50));
	assert.ok(!("late_start" in whole));
	// Chase really lists nothing that old now: the same answer twice is accepted.
	const gone = [row("later", 58)];
	assert.equal((await read(gone)).max_seen_date, day(50));
	const accepted = await read(gone);
	assert.equal(accepted.max_seen_date, day(58));
	assert.ok(!("late_start" in accepted));
	assert.equal(accepted.no_gaps, true);
});

/** Syncs of one account from a saved day with a known row, on the server or the desktop app. */
function lateSyncs(position: TransactionCursor) {
	const account = accounts[0]!;
	let per: Record<string, TransactionCursor> = { [account.internal_id]: position };
	const sent: EmittedMessage[] = [];
	const sync = async (read: (deps: EmitDeps) => Promise<unknown>, dayOfSync = 60) => {
		sent.length = 0;
		const deps = depsFor(
			{ emit: async (message: EmittedMessage) => { sent.push(message); }, emitRecord: async () => {}, progress: async () => {},
				requested: new Map([["transactions", { name: "transactions" }]]), emittedAt: at(dayOfSync) } as unknown as CollectContext,
			{ transactions: { per_account: per } },
			{ wantsTransactions: true, host: { collectionMode: "incremental" } },
		);
		await read(deps);
		await emitTransactionsDetailCoverage(deps, []);
		per = deps.maxSeenByAccount as Record<string, TransactionCursor>;
		return {
			position: per[account.internal_id]!,
			told: sent.some((m) => m.type === "DETAIL_COVERAGE" && m.stream === "transactions" && m.covered === 0),
		};
	};
	const file = (rows: Row[], activity: "all" | "date_range" = "date_range", dayOfSync?: number) =>
		sync((deps) => processParsedAccountQfx(deps, account, activity, payload(rows, 1)), dayOfSync);
	const noActivity = () => sync((deps) => processNoActivity(deps, account, "date_range"));
	return { file, noActivity };
}

test("a file of all transactions that starts late holds the saved place too", async () => {
	const { file } = lateSyncs({ max_seen_date: day(10), no_gaps: false });
	const held = await file([row("late", 50)], "all");
	assert.equal(held.position.max_seen_date, day(10));
	assert.ok(held.told);
	const whole = await file([row("old", 10), row("middle", 30), row("late", 50)], "all");
	assert.equal(whole.position.max_seen_date, day(50));
});

test("a bank window that moves forward is accepted on the second late file", async () => {
	const { file } = lateSyncs({ max_seen_date: day(10), no_gaps: true });
	assert.equal((await file([row("b", 30), row("z", 50)])).position.max_seen_date, day(10));
	// A file that starts earlier than the first one is another answer: held.
	assert.equal((await file([row("a", 25), row("z", 50)])).position.max_seen_date, day(10));
	const moved = await file([row("b", 32), row("z", 50)]);
	assert.equal(moved.position.max_seen_date, day(50));
	assert.ok(!moved.told);
	assert.ok(!("late_start" in moved.position));
});

for (const empty of ["file", "no activity page"] as const)
	test(`an empty ${empty} where the saved day has a row is held once, then accepted`, async () => {
		const { file, noActivity } = lateSyncs({ max_seen_date: day(10), no_gaps: true });
		const read = () => (empty === "file" ? file([]) : noActivity());
		const first = await read();
		assert.equal(first.position.max_seen_date, day(10));
		assert.ok(first.told, "missing days are said");
		for (const later of [await read(), await read()]) {
			assert.ok(!later.told, "no notice at each sync");
			assert.equal(later.position.max_seen_date, day(10));
		}
		// Rows that come back are read and the memory of the empty file goes.
		const back = await file([row("old", 10), row("new", 55)]);
		assert.ok(!("late_start" in back.position));
	});

test("a quiet account is asked for its saved day and gets no notice", async () => {
	const account = accounts[0]!;
	const position = { max_seen_date: day(10), no_gaps: true };
	const { file } = lateSyncs(position);
	for (const later of [100, 200, 300]) {
		const asked = chooseActivity(new Map(), { per_account: { [account.internal_id]: position } }, "transactions", account.internal_id, at(later));
		assert.ok(asked.dateRange!.from! < position.max_seen_date, "the range holds the saved day");
		const read = await file([row("old", 10)], "date_range", later);
		assert.ok(!read.told);
		assert.ok(!("late_start" in read.position));
	}
});

test("an unreadable account tile and a late file in one run are one report the server accepts", async () => {
	const [listed, hidden] = accounts as [ChaseAccount, ChaseAccount];
	const positions = { transactions: { per_account: {
		[listed.internal_id]: { max_seen_date: day(10), no_gaps: true },
		[hidden.internal_id]: { max_seen_date: day(10), no_gaps: true },
	} } };
	const host = HOSTS.find((candidate) => candidate.name === "server")!;
	let kept: string[] = [];
	// What Chase sends. The model's run keeps only the first report of a stream.
	const sent: EmittedMessage[] = [];
	const run = await runOnce({
		host, manifest, streams: ["accounts", "transactions"], validateRecord,
		timeRangeFieldFor: consentTimeFieldResolver("chase"),
		collect: async (ctx) => {
			const emit = async (message: EmittedMessage) => { sent.push(message); await ctx.emit(message); };
			const deps = depsFor({ ...ctx, emit }, ctx.state, { wantsAccounts: true, wantsTransactions: true, host: ctx });
			await forgetUnlistedAccounts(deps, Object.assign([listed], { unreadable: 1 }));
			await runTransactionsAndBalances(deps, {} as Parameters<typeof runTransactionsAndBalances>[1], [listed], async (inner, _page, account) => {
				await processParsedAccountQfx(inner, account, "date_range", payload([row("late", 50)], 1));
				return { kind: "hydrated", accountId: account.internal_id };
			});
			kept = Object.keys(deps.maxSeenByAccount);
		},
	}, { positions, gaps: new Map() });
	assert.equal(run.error, undefined);
	// The server's own rules for each line: a second report ends the run there.
	const server = new ServerMessages(manifest.streams, ["accounts", "transactions"], new Set());
	for (const message of sent) server.check(message);
	assert.deepEqual(kept, [listed.internal_id, hidden.internal_id]);
	assert.deepEqual(
		sent.flatMap((m) => (m.type === "DETAIL_COVERAGE" && m.state_stream === "transactions" ? [[m.considered, m.covered]] : [])),
		[[2, 0]],
	);
});

test("an unreadable new account is reported even without a saved account", async () => {
	const sent: EmittedMessage[] = [];
	const deps = depsFor({} as CollectContext, {}, {
		wantsTransactions: true,
		emit: async (message) => { sent.push(message); },
	});
	await forgetUnlistedAccounts(deps, Object.assign([accounts[0]!], { unreadable: 1 }));
	await emitTransactionsDetailCoverage(deps, []);
	const notice = sent.find((m) => m.type === "SKIP_RESULT" && m.reason === "account_unreadable_deferred");
	assert.ok(notice?.type === "SKIP_RESULT");
	const copy = "The next sync will recheck the account we could not read";
	assert.equal(notice.message, copy);
	assert.equal(JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"))
		.reason_display_messages.account_unreadable_deferred, copy);
});
