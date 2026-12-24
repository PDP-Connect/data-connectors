// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A transaction is stored once, with the sign of the money movement, whether
 * it came from the CSV export or from a statement PDF. These tests run the
 * export and statement paths over the same state and hold what they emit in a
 * store, as the server does. All rows are synthetic.
 */

import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { parseHTML } from "linkedom";
import type { BrowserContext, Page } from "playwright";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	buildIndexRows,
	type EmitDeps,
	emitPdfStatementTransactions,
	extractAccounts,
	openTransactionFingerprintCursor,
	runTransactionsStream,
} from "./index.ts";
import { hashId } from "./parsers.ts";
import type { DashboardAccount, HydrationResult } from "./types.ts";

// A refused export leaves its 45 s wait for a file behind. It must not hold
// the test process.
const armTimer = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
	const timer = armTimer(fn, ms, ...args) as unknown as NodeJS.Timeout;
	return (ms ?? 0) >= 45_000 ? timer.unref() : timer;
}) as unknown as typeof setTimeout;
after(() => {
	globalThis.setTimeout = armTimer;
});
after(skipPoliteDelays());
before(() => {
	setConnectorDiagnosticSink(() => undefined);
	mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-20T12:00Z") });
});
after(() => {
	setConnectorDiagnosticSink(undefined);
	mock.timers.reset();
});

const FULL_START = "03/28/2025"; // 17 months of 30 days before 2026-08-20

type Row = Record<string, unknown> & { id: string };

function account(over: Partial<DashboardAccount> = {}): DashboardAccount {
	return {
		account_id_raw: "acct-1",
		account_type: "checking",
		account_url: "/my/checking?accountId=acct-1",
		balance_cents: 100,
		last_four: "1234",
		name: "Fixture Checking",
		raw_text: "",
		...over,
	};
}

/** The account page with its export dialog. `csvFor` gives the file for a
 *  start date, or null when USAA refuses that range. */
function exportPage(csvFor: (start: string) => string | null): {
	page: Page;
	starts: string[];
} {
	const starts: string[] = [];
	const listeners = new Map<string, Set<(arg: unknown) => void>>();
	const values = { end: "", start: "" };
	let active: "end" | "start" | null = null;
	let url = "";
	const submit = (): void => {
		starts.push(values.start);
		const csv = csvFor(values.start);
		if (csv === null) {
			return;
		}
		const response = {
			body: async () => Buffer.from(csv),
			headers: () => ({
				"content-disposition": 'attachment; filename="export.csv"',
				"content-type": "text/csv",
			}),
			request: () => ({ method: () => "GET" }),
			status: () => 200,
			url: () => "https://www.usaa.com/export.csv",
		};
		for (const [event, arg] of [
			["response", response],
			["download", {}],
		] as const) {
			for (const listener of listeners.get(event) ?? []) {
				listener(arg);
			}
		}
	};
	const locator = (selector: string): Record<string, unknown> => {
		const field = /fromDate|startDate/.test(selector)
			? "start"
			: selector.includes("endDate")
				? "end"
				: null;
		const isError = /errorMessage|no transactions/.test(selector);
		const absent = selector.includes("selectionType");
		const self: Record<string, unknown> = {
			click: async () => {
				if (selector.includes('type="submit"')) {
					submit();
				} else if (field) {
					active = field;
				}
			},
			count: async () => (absent ? 0 : 1),
			filter: () => self,
			first: () => self,
			innerHTML: async () => "",
			isEditable: async () => true,
			isEnabled: async () => true,
			isVisible: async () => true,
			locator: (child: string) => locator(child),
			pressSequentially: async (text: string) => {
				if (field) {
					values[field] += text;
				}
			},
			textContent: async () => (isError ? "Please try again later" : null),
			waitFor: async ({ state }: { state: string }) => {
				const refused = isError && csvFor(values.start) === null;
				if (state === "visible" && (absent || (isError && !refused))) {
					throw new Error("not shown");
				}
			},
		};
		return self;
	};
	const page = {
		context: () => ({
			newCDPSession: () => Promise.reject(new Error("no CDP in a fixture")),
		}),
		evaluate: async () => null,
		goto: async (next: string) => {
			url = next;
			return null;
		},
		keyboard: {
			press: async () => {
				if (active) {
					values[active] = "";
				}
			},
		},
		locator,
		off: (event: string, fn: (arg: unknown) => void) =>
			listeners.get(event)?.delete(fn),
		on: (event: string, fn: (arg: unknown) => void) =>
			listeners.set(event, (listeners.get(event) ?? new Set()).add(fn)),
		url: () => url,
	};
	return { page: page as unknown as Page, starts };
}

/** A one-page PDF with one text line per entry. */
function pdf(lines: readonly string[]): Buffer {
	const text = lines
		.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`)
		.join("\n");
	const stream = `BT /F1 10 Tf 14 TL 40 760 Td\n${text}\nET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	];
	let out = "%PDF-1.4\n";
	const offsets = objects.map((body, i) => {
		const at = out.length;
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return at;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	out += offsets
		.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)
		.join("");
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

interface Statement {
	delivered: string;
	lines: string[];
	reference?: string;
}

/** One owner's store and saved position over several syncs. */
function owner(accounts: DashboardAccount[] = [account()]) {
	const store = new Map<string, Row>();
	const saved: { transactions: Record<string, unknown> } = { transactions: {} };
	return {
		saved,
		store,
		/** Store a record as an earlier version did, with its fingerprint. */
		had(...records: Row[]): void {
			const fingerprints: Record<string, string> = {};
			saved.transactions.fingerprints = fingerprints;
			for (const record of records) {
				store.set(record.id, record);
				fingerprints[record.id] = recordFingerprint(record, ["fetched_at"]);
			}
		},
		rows: () =>
			[...store.values()]
				.map((r) => `${r.date} ${r.amount} ${r.original_description}`)
				.sort(),
		async sync(
			csvFor: (start: string) => string | null,
			statements: Statement[] = [],
			since?: string,
		) {
			const messages: EmittedMessage[] = [];
			const deps = {
				emit: async (m: EmittedMessage) => {
					messages.push(m);
				},
				emitRecord: async (_stream: string, data: Row) => {
					if (since && String(data.date) < since) {
						return; // withheld by the runtime
					}
					if (data.deleted === true) {
						store.delete(data.id);
					} else {
						store.set(data.id, data);
					}
				},
			} as unknown as EmitDeps;
			const { page, starts } = exportPage(csvFor);
			const cursor = openTransactionFingerprintCursor(saved, since);
			const position = await runTransactionsStream(
				deps,
				{} as BrowserContext,
				page,
				async () => ({
					request_id: "fixture",
					status: "success",
					type: "INTERACTION_RESPONSE",
				}),
				accounts,
				saved,
				new Map([["transactions", { name: "transactions" }]]),
				{ sessionDeadMidRun: false, sessionRepairAttempted: false },
				cursor,
			);
			const docs = statements.map((s, rowIndex) => ({
				account_reference: s.reference ?? "Checking *1234",
				date_delivered: s.delivered,
				rowIndex,
				title: "Account Statement",
			}));
			const hydrated = new Map<number, HydrationResult>(
				statements.map((s, i) => [
					i,
					{
						buffer: pdf(s.lines),
						pdfPath: "fixture",
					} as unknown as HydrationResult,
				]),
			);
			await emitPdfStatementTransactions(
				deps,
				buildIndexRows(docs, accounts),
				hydrated,
				accounts,
				cursor,
				position,
			);
			saved.transactions = JSON.parse(
				JSON.stringify({ ...position, fingerprints: cursor.toState() }),
			);
			return { messages, starts };
		},
	};
}

const HEAD = "Date,Description,Original Description,Category,Amount,Status";
const csv = (...rows: string[]): string => `${[HEAD, ...rows].join("\n")}\n`;

const COFFEE_CSV =
	"2026-07-03,Coffee Shop,COFFEE SHOP 0042 AUSTIN,Dining,-4.50,Posted";
const PAY_CSV = "2026-07-15,Payroll,EMPLOYER PAYROLL,Income,2000.00,Posted";
const JULY: Statement = {
	delivered: "07/31/2026",
	lines: [
		"Statement Closing Date 07/31/26",
		"TRANSACTIONS",
		"07/03 COFFEE SHOP 0042 -$4.50",
		"07/15 EMPLOYER PAYROLL $2,000.00",
		"ENDING BALANCE",
	],
};
const JANUARY_2025: Statement = {
	delivered: "01/31/2025",
	lines: [
		"Statement Closing Date 01/31/25",
		"TRANSACTIONS",
		"01/09 OLD GROCER -$31.00",
		"ENDING BALANCE",
	],
};

function pdfRow(
	date: string,
	cents: number,
	text: string,
	period: string,
	accountId = "acct-1",
	name = "Fixture Checking",
): Row {
	return {
		id: hashId(`${accountId}|${date}|${cents}|${text}|#0`),
		account_id: accountId,
		account_name: name,
		amount: cents,
		balance_after_cents: null,
		category: null,
		check_number: null,
		currency: "USD",
		date,
		description: text,
		original_description: text,
		source: `pdf_statement_${period}`,
	};
}

// ─── Export and statement ────────────────────────────────────────────────

test("a purchase in the export and in a statement is stored once; an older one comes from the statement", async () => {
	const one = owner();
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [JULY, JANUARY_2025]);
	const once = [
		"2025-01-09 -3100 OLD GROCER",
		"2026-07-03 -450 COFFEE SHOP 0042 AUSTIN",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	];
	assert.deepEqual(one.rows(), once);
	await one.sync(() => csv(PAY_CSV), [JULY, JANUARY_2025]);
	assert.deepEqual(one.rows(), once, "the next sync adds nothing");
});

test("an account known only by its last four digits is matched to its statement", async () => {
	const one = owner([account({ account_id_raw: null })]);
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [JULY]);
	assert.equal(one.rows().length, 2);
});

test("copies stored by an earlier version go away at the next sync, and older statement rows stay", async () => {
	const one = owner();
	one.saved.transactions["acct-1"] = { last_date: "2026-07-15" };
	one.had(
		pdfRow("2026-07-03", -450, "COFFEE SHOP 0042", "2026-07"),
		pdfRow("2026-07-15", 200_000, "EMPLOYER PAYROLL", "2026-07"),
		pdfRow("2025-01-09", -3100, "OLD GROCER", "2025-01"),
	);
	const { starts } = await one.sync(
		() => csv(COFFEE_CSV, PAY_CSV),
		[JULY, JANUARY_2025],
	);
	assert.deepEqual(starts, [FULL_START], "reads the whole window once");
	assert.deepEqual(one.rows(), [
		"2025-01-09 -3100 OLD GROCER",
		"2026-07-03 -450 COFFEE SHOP 0042 AUSTIN",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
	const next = await one.sync(() => csv(PAY_CSV), [JULY, JANUARY_2025]);
	assert.deepEqual(next.starts, ["07/10/2026"], "then only the overlap");
	assert.equal(one.rows().length, 3);
});

test("when USAA refuses the whole window, the shorter one that worked still moves the position", async () => {
	const one = owner();
	one.saved.transactions["acct-1"] = { last_date: "2026-07-15" };
	const { messages } = await one.sync(
		(start) => (start === FULL_START ? null : csv(COFFEE_CSV, PAY_CSV)),
		[JULY],
	);
	assert.equal(messages.filter((m) => m.type === "DETAIL_GAP").length, 0);
	assert.equal(one.rows().length, 2);
});

test("a first export that reached back only part of the way still stores those days once", async () => {
	const one = owner();
	await one.sync(
		(start) => (start === FULL_START ? null : csv(COFFEE_CSV, PAY_CSV)),
		[JULY, JANUARY_2025],
	);
	assert.equal(one.rows().length, 3);
	const position = one.saved.transactions["acct-1"] as {
		last_date: string | null;
	};
	assert.equal(position.last_date, null, "the window is still owed");
});

test("with no export, the statement is the only source and is kept until the export has the day", async () => {
	const one = owner();
	await one.sync(() => null, [JULY]);
	assert.deepEqual(one.rows(), [
		"2026-07-03 -450 COFFEE SHOP 0042",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [JULY]);
	assert.deepEqual(one.rows(), [
		"2026-07-03 -450 COFFEE SHOP 0042 AUSTIN",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
});

test("the statement of a closed account with the same name keeps its transactions", async () => {
	const one = owner();
	const closed = { ...JULY, reference: "Fixture Checking *5555" };
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [closed]);
	assert.equal(one.rows().length, 4);
});

// ─── Card statements ─────────────────────────────────────────────────────

const card = account({
	account_id_raw: "card-1",
	account_type: "credit-card",
	last_four: "9876",
	name: "Fixture Card",
});
const cardStatement = (...rows: string[]): Statement => ({
	delivered: "04/20/2024",
	lines: ["Statement Closing Date 04/17/24", ...rows],
	reference: "Card *9876",
});
const CARD_BOTH = cardStatement(
	"PAYMENTS AND CREDITS",
	"04/05 04/06 AUTOPAY THANK YOU 500.00-",
	"TOTAL PAYMENTS AND CREDITS 500.00-",
	"PURCHASES",
	"04/03 04/04 COFFEE SHOP 4.50",
	"TOTAL PURCHASES 4.50",
);

test("a card statement stores a purchase as money out and a payment as money in", async () => {
	const one = owner([card]);
	await one.sync(() => null, [CARD_BOTH]);
	assert.deepEqual(one.rows(), [
		"2024-04-03 -450 COFFEE SHOP",
		"2024-04-05 50000 AUTOPAY THANK YOU",
	]);
});

test("a card statement under one TRANSACTIONS heading is read as a card statement", async () => {
	const one = owner([card]);
	await one.sync(
		() => null,
		[
			cardStatement(
				"TRANSACTIONS",
				"04/03 04/04 COFFEE SHOP 4.50",
				"TOTAL 4.50",
			),
		],
	);
	assert.deepEqual(one.rows(), ["2024-04-03 -450 COFFEE SHOP"]);
});

test("card rows an earlier version stored with the wrong sign or text are replaced", async () => {
	const one = owner([card]);
	const old = (date: string, cents: number, text: string) =>
		pdfRow(date, cents, text, "2024-04", "card-1", "Fixture Card");
	one.had(
		old("2024-04-03", 450, "COFFEE SHOP"),
		old("2024-04-05", -50_000, "AUTOPAY THANK YOU"),
	);
	await one.sync(() => null, [CARD_BOTH]);
	assert.deepEqual(one.rows(), [
		"2024-04-03 -450 COFFEE SHOP",
		"2024-04-05 50000 AUTOPAY THANK YOU",
	]);

	const other = owner([card]);
	other.had(old("2024-04-03", 450, "04/04 COFFEE SHOP 4.50 TOTAL"));
	await other.sync(
		() => null,
		[
			cardStatement(
				"TRANSACTIONS",
				"04/03 04/04 COFFEE SHOP 4.50",
				"TOTAL 4.50",
			),
		],
	);
	assert.deepEqual(other.rows(), ["2024-04-03 -450 COFFEE SHOP"]);
});

test("a sync narrowed to later days leaves the old rows for the next full one", async () => {
	const one = owner([card]);
	one.had(
		pdfRow(
			"2024-04-03",
			450,
			"COFFEE SHOP",
			"2024-04",
			"card-1",
			"Fixture Card",
		),
	);
	await one.sync(() => null, [CARD_BOTH], "2024-04-04");
	assert.deepEqual(one.rows(), [
		"2024-04-03 450 COFFEE SHOP",
		"2024-04-05 50000 AUTOPAY THANK YOU",
	]);
	await one.sync(() => null, [CARD_BOTH]);
	assert.deepEqual(one.rows(), [
		"2024-04-03 -450 COFFEE SHOP",
		"2024-04-05 50000 AUTOPAY THANK YOU",
	]);
});

test("a purchase and its same-day refund with the same text both stay", async () => {
	const statement = cardStatement(
		"TRANSACTIONS",
		"04/03 04/04 COFFEE SHOP 4.50",
		"04/03 04/04 COFFEE SHOP 4.50-",
		"TOTAL 0.00",
	);
	const one = owner([card]);
	const both = ["2024-04-03 -450 COFFEE SHOP", "2024-04-03 450 COFFEE SHOP"];
	await one.sync(() => null, [statement]);
	assert.deepEqual(one.rows(), both);
	await one.sync(() => null, [statement]);
	assert.deepEqual(one.rows(), both);
});

// ─── Pending ─────────────────────────────────────────────────────────────

const HOLD = "2026-08-01,Fuel Stop,FUEL STOP HOLD,Auto,-1.00,Pending";

test("a pending charge is stored only when it posts, even much later with another amount", async () => {
	const one = owner();
	await one.sync(() => csv(PAY_CSV, HOLD));
	assert.deepEqual(one.rows(), ["2026-07-15 200000 EMPLOYER PAYROLL"]);

	const later = "2026-08-18,Grocer,GROCER,Food,-20.00,Posted";
	await one.sync(() => csv(PAY_CSV, HOLD, later));
	assert.equal(one.rows().length, 2);

	const { starts } = await one.sync(() =>
		csv("2026-08-01,Fuel Stop,FUEL STOP 77,Auto,-41.20,Posted", later),
	);
	assert.deepEqual(starts, ["07/27/2026"], "reads back to the hold");
	assert.deepEqual(one.rows(), [
		"2026-07-15 200000 EMPLOYER PAYROLL",
		"2026-08-01 -4120 FUEL STOP 77",
		"2026-08-18 -2000 GROCER",
	]);
});

test("a failed export keeps the day of the oldest hold", async () => {
	const one = owner();
	await one.sync(() =>
		csv(HOLD, "2026-08-18,Grocer,GROCER,Food,-20.00,Posted"),
	);
	await one.sync(() => null);
	const { starts } = await one.sync(() => csv(HOLD));
	assert.deepEqual(starts, ["07/27/2026"]);
});

test("a pending charge an earlier version stored goes away while it is still pending", async () => {
	const one = owner();
	one.saved.transactions["acct-1"] = { last_date: "2026-08-01" };
	one.had({
		...pdfRow("2026-08-01", -100, "FUEL STOP HOLD", ""),
		id: hashId("acct-1|2026-08-01|-1.00|FUEL STOP HOLD|#0"),
		source: "csv_export",
	});
	await one.sync(() => csv(PAY_CSV, HOLD));
	assert.deepEqual(one.rows(), ["2026-07-15 200000 EMPLOYER PAYROLL"]);
	await one.sync(() => csv(PAY_CSV, HOLD.replace("Pending", "Posted")));
	assert.equal(one.rows().length, 2, "and is stored when it posts unchanged");
});

test("an export with only pending rows is not reported as unreadable or empty", async () => {
	const one = owner();
	const { messages } = await one.sync(() => csv(HOLD));
	assert.deepEqual(one.rows(), []);
	assert.deepEqual(
		messages.filter((m) => m.type === "SKIP_RESULT" || m.type === "DETAIL_GAP"),
		[],
	);
});

// ─── Balance ─────────────────────────────────────────────────────────────

for (const [shown, cents] of [
	["$1,250.00", 125_000],
	["-$25.00", -2500],
	["$-25.00", -2500],
	["\u2212$25.00", -2500],
	["($25.00)", -2500],
	[" - $25.00", 2500],
] as const) {
	test(`a balance shown as "${shown}" is stored as ${cents} cents`, async () => {
		const { document } = parseHTML(
			`<a href="/my/checking?accountId=acct-1">Fixture Checking Ending in *1234 ${shown}</a>`,
		);
		const page = {
			evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
				const had = Object.getOwnPropertyDescriptor(globalThis, "document");
				Object.defineProperty(globalThis, "document", {
					configurable: true,
					value: document,
				});
				try {
					return fn(arg);
				} finally {
					if (had) {
						Object.defineProperty(globalThis, "document", had);
					} else {
						Reflect.deleteProperty(globalThis, "document");
					}
				}
			},
			goto: async () => null,
			url: () => "https://www.usaa.com/my/usaa",
			waitForSelector: async () => null,
		};
		const accounts = await extractAccounts(
			{ emit: async () => undefined } as unknown as EmitDeps,
			{} as BrowserContext,
			page as unknown as Page,
			async () => {
				throw new Error("no sign-in expected");
			},
			{ sessionDeadMidRun: false, sessionRepairAttempted: false },
		);
		assert.equal(accounts[0]?.balance_cents, cents);
	});
}
