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
import { recordSkipped } from "../../packages/polyfill-connectors/src/refused-record.ts";
import { skipPoliteDelays } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	buildIndexRows,
	type EmitDeps,
	emitPdfStatementTransactions,
	extractAccounts,
	openTransactionFingerprintCursor,
	runTransactionsStream,
} from "./index.ts";
import { hashId, pairWithExport } from "./parsers.ts";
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
	ends: string[];
	page: Page;
	starts: string[];
} {
	const ends: string[] = [];
	const starts: string[] = [];
	const listeners = new Map<string, Set<(arg: unknown) => void>>();
	const values = { end: "", start: "" };
	let active: "end" | "start" | null = null;
	let url = "";
	const submit = (): void => {
		starts.push(values.start);
		ends.push(values.end);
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
	return { ends, page: page as unknown as Page, starts };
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
	/** Each delete sent, with the rows it names. */
	const deletes: [string, readonly string[] | undefined][] = [];
	const saved: { transactions: Record<string, unknown> } = { transactions: {} };
	return {
		deletes,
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
			range: {
				/** Records that the person did not choose. */
				leftOut?: (data: Row) => boolean;
				since?: string;
				until?: string;
			} = {},
		) {
			const messages: EmittedMessage[] = [];
			let isPositionKept = true;
			const deps = {
				emit: async (m: EmittedMessage) => {
					messages.push(m);
				},
				emitRecord: async (
					_stream: string,
					data: Row,
					options: { replacedBy?: readonly string[] } = {},
				) => {
					if (range.leftOut?.(data)) {
						recordSkipped(data); // as the runtime does
						return;
					}
					// The runtime withholds these, and saves no position after it
					// withheld one because of the end date.
					if (range.since && String(data.date) < range.since) {
						return;
					}
					if (range.until && String(data.date) >= range.until) {
						isPositionKept = false;
						return;
					}
					if (data.deleted === true) {
						const by = options.replacedBy;
						deletes.push([data.id, by]);
						// As a host that checks the named rows does.
						if (by?.every((id) => store.has(id)) ?? true) {
							store.delete(data.id);
						}
					} else {
						store.set(data.id, data);
					}
				},
			} as unknown as EmitDeps;
			const { ends, page, starts } = exportPage(csvFor);
			const cursor = openTransactionFingerprintCursor(saved, range);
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
			if (isPositionKept) {
				saved.transactions = JSON.parse(
					JSON.stringify({ ...position, fingerprints: cursor.toState() }),
				);
			}
			return { ends, messages, starts };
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
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [JULY, JANUARY_2025]);
	assert.deepEqual(one.rows(), once, "the next sync adds nothing");
});

test("a statement transaction that was left out arrives once it is chosen", async () => {
	const { rows, store, sync } = owner();
	const isGrocer = (data: Row) =>
		String(data.original_description).includes("OLD GROCER");
	await sync(() => csv(PAY_CSV), [JANUARY_2025], { leftOut: isGrocer });
	assert.equal([...store.values()].some(isGrocer), false);
	await sync(() => csv(PAY_CSV), [JANUARY_2025]);
	assert.equal([...store.values()].filter(isGrocer).length, 1);
	const before = rows();
	await sync(() => csv(PAY_CSV), [JANUARY_2025]);
	assert.deepEqual(rows(), before);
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
	const next = await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [JULY, JANUARY_2025]);
	assert.deepEqual(next.starts, ["05/31/2026"], "then only the overlap");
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

test("a sync without one of two cards does not store its purchases again", async () => {
	const dashboard = [card, account()];
	const one = owner(dashboard);
	const purchase = "2024-04-03,Coffee,COFFEE SHOP 0042,Dining,-4.50,Posted";
	const statement = cardStatement(
		"PURCHASES",
		"04/03 04/04 COFFEE SHOP 4.50",
		"TOTAL PURCHASES 4.50",
	);
	// The fixture gives both accounts the same export.
	const ofCard = () =>
		[...one.store.values()].filter((r) => r.account_id !== "acct-1").length;
	await one.sync(() => csv(purchase), [statement]);
	assert.equal(ofCard(), 1);
	dashboard.splice(0, 1);
	await one.sync(() => csv(PAY_CSV), [statement]);
	assert.equal(ofCard(), 1, "while the card is not on the dashboard");
	dashboard.unshift(card);
	await one.sync(() => csv(purchase), [statement]);
	assert.equal(ofCard(), 1);
});

test("an account that closes keeps one copy of its transactions", async () => {
	const savings = account({
		account_id_raw: "acct-2",
		account_type: "savings",
		last_four: "2222",
		name: "Fixture Savings",
	});
	// The other account can also have the name of the closed one.
	for (const name of ["Fixture Savings", "Fixture Checking"]) {
		const dashboard = [account(), { ...savings, name }];
		const one = owner(dashboard);
		const named = { ...JULY, reference: "Fixture Checking *1234" };
		// Statement rows of the savings account only, so nothing pairs with them.
		await one.sync(
			(start) => (start === FULL_START ? csv(COFFEE_CSV, PAY_CSV) : null),
			[named, JANUARY_2025],
		);
		const stored = [...one.store.keys()].sort();
		dashboard.splice(0, 1);
		await one.sync(() => null, [named, JANUARY_2025]);
		assert.deepEqual([...one.store.keys()].sort(), stored, name);
	}
});

test("the statements of a card's old number still belong to the card", async () => {
	const dashboard = [card];
	const one = owner(dashboard);
	const purchase = "2024-04-03,Coffee,COFFEE SHOP 0042,Dining,-4.50,Posted";
	await one.sync(() => csv(purchase), [CARD_BOTH]);
	const stored = [...one.store.keys()].sort();
	assert.equal(stored.length, 2);
	dashboard[0] = { ...card, last_four: "1111" };
	for (let i = 0; i < 2; i += 1) {
		await one.sync(() => csv(purchase), [CARD_BOTH]);
		assert.deepEqual([...one.store.keys()].sort(), stored);
	}
});

test("rows stored while the card was not on the dashboard go away when it is", async () => {
	const one = owner([card]);
	one.had(
		pdfRow("2024-04-03", 450, "COFFEE SHOP", "2024-04", "Card *9876"),
		pdfRow("2024-04-05", 50_000, "AUTOPAY THANK YOU", "2024-04", "Card *9876"),
	);
	await one.sync(() => null, [CARD_BOTH]);
	assert.deepEqual(
		[...one.store.values()].map((r) => [r.account_id, r.amount]),
		[
			["card-1", 50_000],
			["card-1", -450],
		],
	);
});

test("an evening sync does not ask for an export that ends tomorrow", async () => {
	mock.timers.setTime(Date.parse("2026-08-21T03:00Z")); // still August 20 in the US
	try {
		const one = owner();
		one.saved.transactions["acct-1"] = {
			last_date: "2026-08-18",
			pending_export: { since: "2026-07-01", until: "2026-08-21" },
		};
		const { ends } = await one.sync(() => csv(PAY_CSV));
		assert.deepEqual([...new Set(ends)], ["08/20/2026"]);
	} finally {
		mock.timers.setTime(Date.parse("2026-08-20T12:00Z"));
	}
});

// ─── Pairing ─────────────────────────────────────────────────────────────

/** An export that holds `rows` from the start it was asked for. */
const exportOf =
	(rows: readonly string[]) =>
	(start: string): string => {
		const [m, d, y] = start.split("/");
		return csv(...rows.filter((row) => row.slice(0, 10) >= `${y}-${m}-${d}`));
	};
const bankStatement = (delivered: string, ...rows: string[]): Statement => ({
	delivered,
	lines: [
		`Statement Closing Date ${delivered.slice(0, 6)}${delivered.slice(8)}`,
		"TRANSACTIONS",
		...rows,
		"ENDING BALANCE",
	],
});

for (const [name, before] of [
	["already stored", true],
	["on a new connection", false],
] as const) {
	test(`a file that starts later than asked loses no older statement row, ${name}`, async () => {
		const one = owner();
		if (before) {
			one.saved.transactions["acct-1"] = { last_date: "2026-07-15" };
			one.had(pdfRow("2025-06-09", -90_000, "RENT CHECK", "2025-06"));
		}
		const rent = bankStatement("06/30/2025", "06/09 RENT CHECK -$900.00");
		const late = "2025-12-01,Grocer,GROCER,Food,-20.00,Posted";
		for (let i = 0; i < 2; i += 1) {
			await one.sync(() => csv(late, PAY_CSV), [rent]);
			assert.deepEqual(one.rows(), [
				"2025-06-09 -90000 RENT CHECK",
				"2025-12-01 -2000 GROCER",
				"2026-07-15 200000 EMPLOYER PAYROLL",
			]);
		}
	});
}

const HOTEL = "2026-08-01,Hotel,HOTEL FINAL,Travel,-310.00,Posted";
const GROCER_10 = "2026-08-10,Grocer,GROCER,Food,-20.00,Posted";
const GROCER_18 = "2026-08-18,Grocer,GROCER,Food,-22.00,Posted";
const AUGUST = bankStatement(
	"08/19/2026",
	"08/01 HOTEL FINAL -$310.00",
	"08/10 GROCER -$20.00",
	"08/18 GROCER -$22.00",
);

test("a transaction USAA adds under an older date is stored once", async () => {
	const one = owner();
	await one.sync(exportOf([GROCER_10]));
	await one.sync(exportOf([GROCER_10, HOTEL, GROCER_18]), [AUGUST]);
	assert.deepEqual(one.rows(), [
		"2026-08-01 -31000 HOTEL FINAL",
		"2026-08-10 -2000 GROCER",
		"2026-08-18 -2200 GROCER",
	]);
});

test("a transaction that never gets into the export is kept from the statement", async () => {
	const one = owner();
	await one.sync(exportOf([GROCER_10]));
	await one.sync(exportOf([GROCER_10, GROCER_18]), [AUGUST]);
	assert.equal(one.rows().length, 3);
	assert.ok(one.rows().includes("2026-08-01 -31000 HOTEL FINAL"));
});

test("the two sources date a transaction differently at the first day of the export", async () => {
	const one = owner();
	await one.sync(
		exportOf([
			"2025-03-27,Before,BEFORE THE EXPORT,Other,-11.00,Posted",
			"2025-03-28,First,FIRST DAY,Other,-12.00,Posted",
			PAY_CSV,
		]),
		[
			bankStatement(
				"03/31/2025",
				"03/28 BEFORE -$11.00",
				"03/27 FIRST DAY OF IT -$12.00",
			),
		],
	);
	assert.deepEqual(one.rows(), [
		"2025-03-28 -1100 BEFORE",
		"2025-03-28 -1200 FIRST DAY",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
});

test("after a break longer than the export reaches, nothing is stored twice", async () => {
	const one = owner();
	one.saved.transactions["acct-1"] = {
		exported: { old: ["2024-11-01", -100] },
		last_date: "2024-11-01",
	};
	const file = (start: string) =>
		start === "09/17/2024" ? null : csv(COFFEE_CSV, PAY_CSV);
	for (let i = 0; i < 2; i += 1) {
		await one.sync(file, [JULY]);
		assert.equal(one.rows().length, 2);
	}
});

test("a file with an unreadable row does not end the one-time full read", async () => {
	const one = owner();
	one.saved.transactions["acct-1"] = { last_date: "2026-07-15" };
	one.had(
		pdfRow("2026-07-03", -450, "COFFEE SHOP 0042", "2026-07"),
		pdfRow("2026-07-15", 200_000, "EMPLOYER PAYROLL", "2026-07"),
	);
	await one.sync(() => csv(PAY_CSV, "someday,X,X,X,-1.00,Posted"), [JULY]);
	const { starts } = await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [JULY]);
	assert.deepEqual(starts, [FULL_START]);
	assert.deepEqual(one.rows(), [
		"2026-07-03 -450 COFFEE SHOP 0042 AUSTIN",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
});

test("a sync that ends before the export row keeps the statement row", async () => {
	const one = owner();
	const july = bankStatement("07/31/2026", "07/30 COFFEE SHOP -$4.50");
	const later = "2026-08-01,Coffee Shop,COFFEE SHOP 0042,Dining,-4.50,Posted";
	await one.sync(() => csv(PAY_CSV), [july]);
	await one.sync(() => csv(PAY_CSV, later), [july], { until: "2026-08-01" });
	assert.deepEqual(one.rows(), [
		"2026-07-15 200000 EMPLOYER PAYROLL",
		"2026-07-30 -450 COFFEE SHOP",
	]);
	const both = [
		"2026-07-15 200000 EMPLOYER PAYROLL",
		"2026-08-01 -450 COFFEE SHOP 0042",
	];
	await one.sync(() => csv(PAY_CSV, later), [july]);
	assert.deepEqual(one.rows(), both);
	// The export row is stored now, so the end date does not bring the copy back.
	await one.sync(() => csv(PAY_CSV, later), [july], { until: "2026-08-01" });
	assert.deepEqual(one.rows(), both);
});

test("a row deleted by an interrupted sync comes back when its export row is another one's", async () => {
	const one = owner();
	const first = bankStatement("07/04/2026", "07/03 COFFEE ONE -$4.50");
	const second = bankStatement("08/04/2026", "07/05 COFFEE TWO -$4.50");
	const file = () =>
		csv(PAY_CSV, "2026-07-05,Coffee,COFFEE TWO EXPORT,Dining,-4.50,Posted");
	await one.sync(() => csv(PAY_CSV), [first]);
	const position = structuredClone(one.saved.transactions);
	await one.sync(file, [first]);
	one.saved.transactions = position; // it stopped before it saved its position
	await one.sync(file, [first, second]);
	assert.deepEqual(one.rows(), [
		"2026-07-03 -450 COFFEE ONE",
		"2026-07-05 -450 COFFEE TWO EXPORT",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
});

test("a row an interrupted sync sent again is deleted again when it gets an export row", async () => {
	const one = owner();
	const first = bankStatement("07/04/2026", "07/03 COFFEE ONE -$4.50");
	const second = bankStatement("08/04/2026", "07/05 COFFEE TWO -$4.50");
	const two = "2026-07-05,Coffee,COFFEE TWO EXPORT,Dining,-4.50,Posted";
	const late = "2026-07-03,Coffee,COFFEE ONE EXPORT,Dining,-4.50,Posted";
	await one.sync(() => csv(PAY_CSV, two), [first]);
	const position = structuredClone(one.saved.transactions);
	await one.sync(() => csv(PAY_CSV, two), [first, second]);
	assert.ok(one.rows().includes("2026-07-03 -450 COFFEE ONE"));
	one.saved.transactions = position; // it stopped before it saved its position
	await one.sync(() => csv(PAY_CSV, two, late), [first, second]);
	assert.deepEqual(one.rows(), [
		"2026-07-03 -450 COFFEE ONE EXPORT",
		"2026-07-05 -450 COFFEE TWO EXPORT",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
});

test("a sync that starts after the export row keeps the statement row", async () => {
	const one = owner();
	const july = bankStatement("07/31/2026", "07/02 COFFEE SHOP -$4.50");
	const file = () =>
		csv(PAY_CSV, "2026-06-30,Coffee Shop,COFFEE SHOP 0042,Dining,-4.50,Posted");
	await one.sync(file, [july], { since: "2026-07-01" });
	assert.deepEqual(one.rows(), [
		"2026-07-02 -450 COFFEE SHOP",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
	await one.sync(file, [july]);
	assert.deepEqual(one.rows(), [
		"2026-06-30 -450 COFFEE SHOP 0042",
		"2026-07-15 200000 EMPLOYER PAYROLL",
	]);
});

test("a bank purchase is not taken for a refund that only the export has", async () => {
	const one = owner();
	await one.sync(
		() => csv(PAY_CSV, "2026-08-01,Shop,SHOP REFUND,Shopping,50.00,Posted"),
		[bankStatement("07/31/2026", "07/29 SHOP -$50.00")],
	);
	assert.deepEqual(one.rows(), [
		"2026-07-15 200000 EMPLOYER PAYROLL",
		"2026-07-29 -5000 SHOP",
		"2026-08-01 5000 SHOP REFUND",
	]);
});

/** The same seed gives the same cases. */
function dice(seed: number) {
	let a = seed;
	const next = (): number => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
	return {
		chance: (p: number) => next() < p,
		from: (low: number, high: number) =>
			low + Math.floor(next() * (high - low + 1)),
	};
}

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-08-20T12:00Z");
const iso = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * One owner over six syncs, about 20 days apart. Some syncs are refused, read
 * only part of the statements, or stop before the position is saved. The
 * export file can start later than asked, and can get a row weeks late.
 *
 * `daily` repeats one amount every day with the same date in both sources.
 * Otherwise one to three equal amounts fall on one day, at least 11 days from
 * the next ones, and each statement row is dated up to five days away.
 */
async function generatedOwner(seed: number, daily: boolean): Promise<void> {
	const { chance, from } = dice(seed);
	const fileStart = chance(0.5) ? iso(NOW - from(60, 400) * DAY) : "";
	const wasStoredTwice = !fileStart && chance(0.3);
	const real: {
		added: number;
		cents: number;
		day: string;
		group: string;
		n: number;
		onStatement: string | null;
	}[] = [];
	for (const cents of daily ? [-290] : [-450, -2000, 200_000]) {
		let at = NOW - from(daily ? 90 : 500, daily ? 120 : 540) * DAY;
		while (at < NOW + 100 * DAY) {
			const lacksStatement = !daily && chance(0.1);
			for (let k = daily ? 1 : from(1, 3); k > 0; k -= 1) {
				const shift = daily ? 0 : from(-5, 5);
				real.push({
					added: !daily && chance(0.15) ? at + from(1, 40) * DAY : at,
					cents,
					day: iso(at),
					group: `${cents} ${iso(at)}`,
					n: real.length,
					onStatement: lacksStatement && k === 1 ? null : iso(at + shift * DAY),
				});
			}
			at += (daily ? 1 : from(11, 40)) * DAY;
		}
	}
	const money = (cents: number): string => (cents / 100).toFixed(2);
	const one = owner();
	const inExport = new Set<number>();
	const inPosition = new Set<number>();
	if (wasStoredTwice) {
		const old = real.filter((t) => t.added <= NOW - 20 * DAY);
		one.saved.transactions["acct-1"] = { last_date: old.at(-1)?.day };
		one.had(
			...old.flatMap((t) =>
				t.onStatement && t.onStatement < iso(NOW - 25 * DAY)
					? [
							pdfRow(
								t.onStatement,
								t.cents,
								`STATEMENT ${t.n} X`,
								t.onStatement.slice(0, 7),
							),
						]
					: [],
			),
		);
	}
	try {
		for (let step = 0; step < 6; step += 1) {
			const now = NOW + step * 20 * DAY;
			mock.timers.setTime(now);
			const isLast = step === 5;
			const isRefused = !isLast && chance(0.2);
			const isCut = !isLast && chance(0.2);
			const lacksStatement = !isLast && chance(0.2);
			const months = new Map<string, typeof real>();
			for (const t of real) {
				const month = t.onStatement?.slice(0, 7);
				if (month && month < iso(now).slice(0, 7)) {
					months.set(month, [...(months.get(month) ?? []), t]);
				}
			}
			const read = [...months].filter(() => !(lacksStatement && chance(0.3)));
			const position = structuredClone(one.saved.transactions);
			await one.sync(
				(start) => {
					if (isRefused) {
						return null;
					}
					const [m, d, y] = start.split("/");
					const file = real.filter(
						(t) =>
							t.added <= now &&
							t.day <= iso(now) &&
							t.day >= `${y}-${m}-${d}` &&
							t.day >= fileStart,
					);
					for (const { n } of file) {
						inExport.add(n);
						if (!isCut) {
							inPosition.add(n);
						}
					}
					return csv(
						...file.map(
							(t) =>
								`${t.day},Shop,EXPORT ${t.n} X,Other,${money(t.cents)},Posted`,
						),
					);
				},
				read.map(([month, rows]) => {
					const [year, m] = month.split("-").map(Number);
					const [y, mm, dd] = iso(Date.UTC(year ?? 0, m ?? 0, 0)).split("-");
					return bankStatement(
						`${mm}/${dd}/${y}`,
						...rows.map(
							(t) =>
								`${t.onStatement?.slice(5).replace("-", "/")} STATEMENT ${t.n} X ${money(t.cents)}`,
						),
					);
				}),
			);
			if (isCut) {
				one.saved.transactions = position;
			}

			const stored = [...one.store.values()].map((r) => {
				const [, source, n] = String(r.original_description).match(
					/^(\w+) (\d+) X$/,
				) ?? ["", "", ""];
				return { n: Number(n), source };
			});
			const exported = stored.filter((r) => r.source === "EXPORT");
			assert.deepEqual(
				exported.map((r) => r.n).sort((a, b) => a - b),
				[...inExport].sort((a, b) => a - b),
				`seed ${seed}, sync ${step}: every export row is stored`,
			);
			const onStatements = new Set(
				read.flatMap(([, rows]) => rows.map((t) => t.n)),
			);
			const count = (group: string, has: (n: number) => boolean): number =>
				real.filter((t) => t.group === group && has(t.n)).length;
			for (const group of new Set(real.map((t) => t.group))) {
				const have = stored.filter((r) => real[r.n]?.group === group).length;
				const shown = Math.max(
					count(group, (n) => inExport.has(n)),
					count(group, (n) => onStatements.has(n)),
				);
				const label = `seed ${seed}, sync ${step}, ${group}`;
				// While a statement is not read, a row beside it can pair with one
				// of its export rows. It comes back when the statement is read.
				if (!(daily && lacksStatement)) {
					assert.ok(have >= shown, `${label}: ${have} of ${shown} stored`);
				}
				// The oldest rows of a failed sync can be out of reach for the next.
				const isKnown =
					count(group, (n) => inExport.has(n) && !inPosition.has(n)) === 0;
				if (isKnown && !(isRefused || lacksStatement)) {
					assert.equal(have, shown, `${label}: stored once`);
				}
			}
		}
	} finally {
		mock.timers.setTime(NOW);
	}
}

for (const [name, daily] of [
	["equal amounts, dated up to five days apart", false],
	["the same amount every day", true],
] as const) {
	test(`generated: nothing is missing or stored twice, ${name}`, async () => {
		for (let seed = 1; seed <= 25; seed += 1) {
			await generatedOwner(seed, daily);
		}
	});
}

test("generated: every row left out has an export row of its own", () => {
	for (let seed = 1; seed <= 300; seed += 1) {
		const { chance, from } = dice(seed);
		const rows = (size: number) =>
			Array.from({ length: size }, (_, i) => ({
				amount: from(1, 2) * 100 * (chance(0.2) ? 1 : -1),
				date: iso(NOW + from(0, 30) * DAY),
				id: String(i),
			}));
		const statement = rows(from(0, 25));
		const exported = rows(from(0, 25));
		const isCard = chance(0.5);
		const paired = [
			...pairWithExport(
				statement,
				exported.map((e) => [e.date, e.amount] as const),
				isCard,
			).paired,
		];
		const owned = new Map<number, (typeof paired)[number]>();
		const claim = (row: (typeof paired)[number], seen: Set<number>): boolean =>
			exported.some((e, i) => {
				const days = Math.abs(Date.parse(e.date) - Date.parse(row.date)) / DAY;
				if (
					seen.has(i) ||
					days > 5 ||
					(e.amount !== row.amount && !(isCard && e.amount === -row.amount))
				) {
					return false;
				}
				seen.add(i);
				const holder = owned.get(i);
				if (holder && !claim(holder, seen)) {
					return false;
				}
				owned.set(i, row);
				return true;
			});
		assert.ok(
			paired.every((row) => claim(row, new Set())),
			`seed ${seed}`,
		);
	}
});

test("a card purchase left out of the export is not taken for its refund", () => {
	const row = (id: string, date: string, amount: number) => ({
		amount,
		date,
		id,
	});
	const purchase = row("purchase", "2026-07-02", -2000);
	const refund = row("refund", "2026-07-05", 2000);
	const inExport = [["2026-07-03", 2000]] as const;
	assert.deepEqual(
		[...pairWithExport([purchase, refund], inExport, true).paired],
		[refund],
	);
	assert.deepEqual(
		[...pairWithExport([purchase], [["2026-07-02", 2000]], true).paired],
		[purchase],
		"a source that shows the other sign is still paired",
	);
});

// ─── Parser by account ───────────────────────────────────────────────────

test("a bank statement whose only row has two dates keeps its sign", async () => {
	const withdrawal = "01/09 01/08 ATM WITHDRAWAL -$40.00";
	const stored = pdfRow("2025-01-09", -4000, "01/08 ATM WITHDRAWAL", "2025-01");
	const one = owner();
	one.had(stored);
	await one.sync(() => null, [bankStatement("01/31/2025", withdrawal)]);
	assert.deepEqual(one.rows(), ["2025-01-09 -4000 01/08 ATM WITHDRAWAL"]);

	const closed = owner();
	closed.had({ ...stored, id: "other" });
	await closed.sync(
		() => null,
		[
			{
				delivered: "01/31/2025",
				lines: [
					"BEGINNING BALANCE $100.00",
					"TRANSACTIONS",
					withdrawal,
					"ENDING BALANCE $60.00",
				],
				reference: "Old Account *5555",
			},
		],
	);
	assert.deepEqual(
		[...new Set([...closed.store.values()].map((r) => r.amount))],
		[-4000],
		"also when the account is no longer on the dashboard",
	);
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

test("a card purchase is stored once when the export shows it without a minus", async () => {
	const one = owner([card]);
	await one.sync(
		() => csv("2024-04-03,Coffee,COFFEE SHOP 0042,Dining,4.50,Posted"),
		[
			cardStatement(
				"TRANSACTIONS",
				"04/03 04/04 COFFEE SHOP 4.50",
				"TOTAL 4.50",
			),
		],
	);
	assert.deepEqual(one.rows(), ["2024-04-03 450 COFFEE SHOP 0042"]);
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

test("a statement total that an earlier version stored as money in goes away", async () => {
	const statement = cardStatement(
		"TRANSACTIONS",
		"04/03 04/04 COFFEE SHOP 4.50",
		"04/09 04/10 GROCER 12.00",
		"TOTAL 16.50",
	);
	const one = owner([card]);
	one.had(
		pdfRow(
			"2024-04-09",
			1650,
			"04/10 GROCER 12.00 TOTAL",
			"2024-04",
			"card-1",
			"Fixture Card",
		),
	);
	await one.sync(() => null, [statement]);
	assert.deepEqual(one.rows(), [
		"2024-04-03 -450 COFFEE SHOP",
		"2024-04-09 -1200 GROCER",
	]);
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
	await one.sync(() => null, [CARD_BOTH], { since: "2024-04-04" });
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
		csv(PAY_CSV, "2026-08-01,Fuel Stop,FUEL STOP 77,Auto,-41.20,Posted", later),
	);
	assert.deepEqual(starts, ["06/17/2026"], "reads back past the hold");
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
	assert.deepEqual(starts, ["06/17/2026"]);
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

test("a pending charge deleted by a sync that stopped is stored when it posts unchanged", async () => {
	const one = owner();
	const posted = HOLD.replace("Pending", "Posted");
	await one.sync(() => csv(posted));
	// An earlier version stored the same record while the charge was pending. Its
	// position has the fingerprint, and no list of the export's rows.
	const position = {
		"acct-1": { last_date: "2026-08-01" },
		fingerprints: one.saved.transactions.fingerprints,
	};
	one.saved.transactions = structuredClone(position);
	await one.sync(() => csv(PAY_CSV, HOLD));
	assert.deepEqual(one.rows(), ["2026-07-15 200000 EMPLOYER PAYROLL"]);
	one.saved.transactions = position; // it stopped before it saved its position
	await one.sync(() => csv(PAY_CSV, posted));
	assert.deepEqual(one.rows(), [
		"2026-07-15 200000 EMPLOYER PAYROLL",
		"2026-08-01 -100 FUEL STOP HOLD",
	]);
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

const LATE_CSV = "2026-08-10,Later,LATER ANCHOR,Food,-1.00,Posted";
const LATE_ROW = "2026-08-10 -100 LATER ANCHOR";

test("a corrected posted charge replaces the old export amount", async () => {
	const one=owner();
	await one.sync(()=>csv(PAY_CSV,"2026-08-01,Grocer,GROCER,Food,-10.00,Posted",LATE_CSV));
	await one.sync(()=>csv(PAY_CSV,"2026-08-01,Grocer,GROCER,Food,-12.00,Posted",LATE_CSV));
	assert.deepEqual(one.rows(),["2026-07-15 200000 EMPLOYER PAYROLL","2026-08-01 -1200 GROCER",LATE_ROW]);
});

test("an absent posted export row disappears only in a complete in-window export",async()=>{
	const old="2026-08-01,Grocer,GROCER,Food,-10.00,Posted";
	const same="2026-08-01,Grocer,GROCER,Food,-12.00,Posted";
	for(const [label,exportText] of [
		["empty",csv()],
		["malformed",csv(PAY_CSV,"2026-08-01,GROCER,\"unterminated")],
		["partial",csv(PAY_CSV,"bad-date,Grocer,GROCER,Food,-12.00,Posted")],
		["outside",csv("2025-01-01,Grocer,GROCER,Food,-12.00,Posted")],
	] as const) {
		const one=owner();
		await one.sync(()=>csv(PAY_CSV,old,LATE_CSV));
		await one.sync(()=>exportText);
		assert.ok(one.rows().includes("2026-08-01 -1000 GROCER"),label);
	}
	const one=owner();
	await one.sync(()=>csv(PAY_CSV,old,old,LATE_CSV));
	await one.sync(()=>csv(PAY_CSV,old,LATE_CSV));
	assert.equal(one.rows().filter(row=>row.includes("GROCER")).length,1);
	await one.sync(()=>csv(PAY_CSV,same,LATE_CSV));
	assert.deepEqual(one.rows(),["2026-07-15 200000 EMPLOYER PAYROLL","2026-08-01 -1200 GROCER",LATE_ROW]);
	await one.sync(()=>csv(PAY_CSV,old,LATE_CSV));
	assert.deepEqual(one.rows(),["2026-07-15 200000 EMPLOYER PAYROLL","2026-08-01 -1000 GROCER",LATE_ROW]);
});

test("a corrected export does not remove a saved PDF-only row",async()=>{
	const one=owner();
	one.had(pdfRow("2026-08-01",-1000,"STATEMENT ONLY",""));
	await one.sync(()=>csv(PAY_CSV,"2026-08-01,Grocer,GROCER,Food,-12.00,Posted",LATE_CSV));
	assert.ok(one.rows().includes("2026-08-01 -1000 STATEMENT ONLY"));
});

test("a correction in one complete export does not reconcile the other account",async()=>{
	const one=owner([account(),account({account_id_raw:"acct-2",account_url:"/my/checking?accountId=acct-2"})]);
	const old="2026-08-01,Grocer,GROCER,Food,-10.00,Posted";
	const corrected="2026-08-01,Grocer,GROCER,Food,-12.00,Posted";
	await one.sync(()=>csv(PAY_CSV,old,LATE_CSV));
	let n=0;
	await one.sync(()=>csv(PAY_CSV,++n===1?corrected:old,LATE_CSV));
	assert.deepEqual([...one.store.values()].filter(row=>row.original_description==="GROCER").map(row=>{assert.ok(typeof row.amount==="number");return row.amount;}).sort((a,b)=>a-b),[-1200,-1000]);
});

test("complete window leaves edge transactions and a later narrowed range alone",async()=>{
	const one=owner();
	const first="2026-07-06,Edge,EDGE ONE,Food,-1.00,Posted";
	const last="2026-08-19,Edge,EDGE TWO,Food,-2.00,Posted";
	await one.sync(()=>csv(PAY_CSV,first,last));
	await one.sync(()=>csv(PAY_CSV),[],{until:"2026-07-20"});
	assert.ok(one.rows().includes("2026-08-19 -200 EDGE TWO"),"outside request cannot be reconciled");
	assert.ok(one.rows().includes("2026-07-06 -100 EDGE ONE"),"first edge remains");
});

const charge = (date: string, n: number) =>
	`${date},Fixture charge,FIXTURE CHARGE ${n},Food,-1.00,Posted`;
const chargeRows = (date: string, count: number, start = 1) =>
	Array.from({ length: count }, (_, i) => charge(date, start + i));
const chargesInStore = (one: ReturnType<typeof owner>) =>
	[...one.store.values()].filter(row => String(row.original_description).startsWith("FIXTURE CHARGE "));

for (const [label, present, omitted] of [
	["ends early", ["2026-07-20", "2026-08-03"], ["2026-08-03", "2026-08-05"]],
	["starts late", ["2026-07-25", "2026-08-10"], ["2026-07-22", "2026-07-25"]],
] as const) {
	test(`a syntactically whole file that ${label} preserves charges outside and on its observed edges`, async () => {
		const one = owner();
		const anchors = present.map((d, i) => charge(d, i + 1));
		const other = omitted.map((d, i) => charge(d, i + 3));
		await one.sync(() => csv(...anchors, ...other));
		const before = one.rows();
		await one.sync(() => csv(...anchors));
		assert.deepEqual(one.rows(), before);
	});
}

for (const [saved, missing, suppressed] of [
	[4, 3, false],  // 3 removals, even >1/5, allowed.
	[20, 4, false], // 4/20 equals one fifth, allowed.
	[19, 4, true],  // 4/19 just exceeds one fifth, all held back.
	[10, 4, true],  // ordinary large hole, all held back.
] as const) {
	test(`${missing}/${saved} missing saved inner charges: ${suppressed ? "hold all" : "reconcile"}`, async () => {
		const one = owner();
		const rows = chargeRows("2026-08-01", saved);
		await one.sync(() => csv(PAY_CSV, ...rows, LATE_CSV));
		assert.equal(chargesInStore(one).length, saved);
		const { messages } = await one.sync(() => csv(PAY_CSV, ...rows.slice(missing), LATE_CSV));
		assert.equal(chargesInStore(one).length, suppressed ? saved : saved - missing);
		assert.ok(!messages.some(m => m.type === "SKIP_RESULT" || m.type === "DETAIL_GAP"));
		if (suppressed) {
			const prior = one.saved.transactions["acct-1"] as { exported: Record<string, unknown> };
			for (const row of chargesInStore(one)) assert.ok(prior.exported[row.id], "retained correction evidence stays in position");
		}
	});
}

test("a later whole export can settle all corrections suppressed by a hole in a smaller observed span", async () => {
	const one = owner();
	const inner = chargeRows("2026-08-01", 10);
	const earlier = chargeRows("2026-07-20", 15, 20);
	const late = charge("2026-08-12", 100);
	await one.sync(() => csv(PAY_CSV, ...earlier, ...inner, LATE_CSV, late));
	await one.sync(() => csv(charge("2026-07-30", 101), ...inner.slice(4), LATE_CSV));
	assert.equal(chargesInStore(one).filter(row => row.date === "2026-08-01").length, 10);
	await one.sync(() => csv(PAY_CSV, ...earlier, charge("2026-07-30", 101), ...inner.slice(4), LATE_CSV, late));
	assert.equal(chargesInStore(one).filter(row => row.date === "2026-08-01").length, 6);
});

test("a statement with no date that can be read gets no guessed year", async () => {
	const one = owner();
	const run = await one.sync(
		() => null,
		[
			{
				delivered: "first quarter",
				lines: [
					"Statement Closing Date 07/31/26",
					"TRANSACTIONS",
					"07/03 COFFEE SHOP 0042 -$4.50",
					"ENDING BALANCE",
				],
			},
			{
				delivered: "second quarter",
				lines: ["TRANSACTIONS", "01/09 OLD GROCER -$31.00", "ENDING BALANCE"],
			},
		],
	);
	assert.deepEqual(one.rows(), ["2026-07-03 -450 COFFEE SHOP 0042"]);
	const skips = run.messages
		.filter((m) => m.type === "SKIP_RESULT")
		.filter((m) => m.reason.startsWith("pdf_"));
	assert.deepEqual(
		skips.map((m) => [m.stream, m.reason, m.message]),
		[
			[
				"transactions",
				"pdf_template_unknown",
				"No date could be read for the statement at row 2, so its transactions were not saved",
			],
		],
	);
});

test("a card statement with no readable lines reports their count", async () => {
	const one = owner([card]);
	const run = await one.sync(() => null, [cardStatement(
		"TRANSACTIONS",
		"07/03 07/04 COFFEE SHOP 0042 $4.5O",
		"07/05 07/06 OLD GROCER $3I.O0",
		"TOTAL TRANSACTIONS $35.50",
	)]);
	assert.equal(one.store.size, 0);
	assert.deepEqual(
		run.messages.flatMap((m) => m.type === "SKIP_RESULT" && m.reason.startsWith("pdf_")
			? [[m.reason, m.message]] : []),
		[["pdf_parse_failed", "2 line(s) of the statement at row 1 could not be read"]],
	);
});

test("a card statement line that cannot be read is reported, and the others are kept", async () => {
	const one = owner([card]);
	const run = await one.sync(
		() => null,
		[
			cardStatement(
				"TRANSACTIONS",
				"07/03 07/04 COFFEE SHOP 0042 $4.50",
				"07/05 07/06 OLD GROCER $3I.O0",
				"TOTAL TRANSACTIONS $35.50",
			),
		],
	);
	assert.equal(one.store.size, 1, "the line that was read is stored");
	const skips = run.messages
		.filter((m) => m.type === "SKIP_RESULT")
		.filter((m) => m.reason.startsWith("pdf_"));
	assert.deepEqual(
		skips.map((m) => [m.stream, m.reason, m.message]),
		[
			[
				"transactions",
				"pdf_parse_failed",
				"1 line(s) of the statement at row 1 could not be read",
			],
		],
	);
	assert.equal(JSON.stringify(skips).includes("GROCER"), false);
});

// ─── Two real purchases that look the same ──────────────────────────────

const TWICE_JULY = bankStatement(
	"07/31/2026",
	"07/03 COFFEE SHOP 0042 -$4.50",
	"07/03 COFFEE SHOP 0042 -$4.50",
);
const ONCE_JULY = bankStatement("07/31/2026", "07/03 COFFEE SHOP 0042 -$4.50");

for (const [name, inFile, statements] of [
	["the export alone", 2, []],
	["a statement alone", 0, [TWICE_JULY]],
	["two in the export and two in a statement", 2, [TWICE_JULY]],
	["two in the export and one in a statement", 2, [ONCE_JULY]],
	["one in the export and two in a statement", 1, [TWICE_JULY]],
] as const) {
	const file = (count: number) => () =>
		inFile === 0
			? null
			: csv(...Array<string>(count).fill(COFFEE_CSV), PAY_CSV, LATE_CSV);
	const coffees = (one: ReturnType<typeof owner>) =>
		one.rows().filter((row) => row.includes("COFFEE")).length;

	test(`two equal purchases both stay: ${name}`, async () => {
		const one = owner();
		for (let i = 0; i < 3; i += 1) {
			await one.sync(file(inFile), [...statements]);
			assert.equal(coffees(one), 2, `sync ${i + 1}`);
		}
		// A saved place from before the list of exported rows.
		delete (one.saved.transactions["acct-1"] as { exported?: unknown } | undefined)
			?.exported;
		for (let i = 0; i < 2; i += 1) {
			await one.sync(file(inFile), [...statements]);
			assert.equal(coffees(one), 2, `after the update, sync ${i + 1}`);
		}
	});

	if (inFile > 0 && statements.length > 0) {
		test(`two equal purchases both stay when the export comes later: ${name}`, async () => {
			const one = owner();
			await one.sync(() => null, [...statements]);
			for (let i = 0; i < 2; i += 1) {
				await one.sync(file(inFile), [...statements]);
				assert.equal(coffees(one), 2, `sync ${i + 1}`);
			}
		});
	}
}

// ─── A delete names the row that takes its place ────────────────────────

/** The text of the rows each delete names, `undefined` for a plain delete. */
const named = (one: ReturnType<typeof owner>) =>
	one.deletes.map(([, by]) =>
		by?.map((id) => one.store.get(id)?.original_description).join(),
	);

test("a statement copy of an export row is deleted in favour of that row", async () => {
	for (const early of [null, () => csv(PAY_CSV)]) {
		const one = owner();
		await one.sync(early ?? (() => null), [ONCE_JULY]);
		await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [ONCE_JULY]);
		assert.deepEqual(named(one), ["COFFEE SHOP 0042 AUSTIN"]);
		assert.equal(one.rows().length, 2);
	}
	// The export row is from an earlier sync, and this one has no export.
	const one = owner();
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV));
	await one.sync(() => null, [ONCE_JULY]);
	assert.deepEqual(named(one), ["COFFEE SHOP 0042 AUSTIN"]);
});

test("each of two equal statement rows names its own export row", async () => {
	const one = owner();
	await one.sync(() => null, [TWICE_JULY]);
	await one.sync(() => csv(COFFEE_CSV, COFFEE_CSV, PAY_CSV), [TWICE_JULY]);
	const ids = one.deletes.map(([, by]) => by?.join());
	assert.equal(new Set(ids).size, 2);
	assert.ok(ids.every((id) => id && one.store.has(id)));
});

test("an export row that was not chosen is not named", async () => {
	const one = owner();
	await one.sync(() => null, [ONCE_JULY]);
	await one.sync(() => csv(COFFEE_CSV, PAY_CSV), [ONCE_JULY], {
		leftOut: (row) => row.original_description === "COFFEE SHOP 0042 AUSTIN",
	});
	assert.deepEqual(named(one), [undefined]);
});

test("a row stored under an older id is deleted in favour of the new one", async () => {
	const one = owner([card]);
	one.had(
		pdfRow("2024-04-03", 450, "COFFEE SHOP", "2024-04", "card-1", "Fixture Card"),
	);
	await one.sync(() => null, [CARD_BOTH]);
	assert.deepEqual(named(one), ["COFFEE SHOP"]);

	// Stored before the card was known, under the number on the statement.
	const equal = cardStatement(
		"PURCHASES",
		"04/03 04/04 COFFEE SHOP 4.50",
		"04/03 04/04 COFFEE SHOP 4.50",
		"TOTAL PURCHASES 9.00",
	);
	const former = owner([card]);
	const old = [0, 1].map((ord) => ({
		...pdfRow("2024-04-03", -450, "COFFEE SHOP", "2024-04", equal.reference),
		id: hashId(`${equal.reference}|2024-04-03|-450|COFFEE SHOP|#${ord}`),
	}));
	former.had(...old);
	await former.sync(() => null, [equal]);
	assert.deepEqual(named(former), ["COFFEE SHOP", "COFFEE SHOP"]);
	assert.equal(new Set(former.deletes.map(([, by]) => by?.join())).size, 2);
	assert.equal(former.store.size, 2);
});

test("a pending row and a charge the bank took back are deleted as before", async () => {
	const pending = owner();
	pending.had({
		...pdfRow("2026-08-01", -100, "FUEL STOP HOLD", ""),
		id: hashId("acct-1|2026-08-01|-1.00|FUEL STOP HOLD|#0"),
		source: "csv_export",
	});
	await pending.sync(() => csv(PAY_CSV, HOLD));
	assert.deepEqual(named(pending), [undefined]);

	const corrected = owner();
	const grocer = (amount: string) =>
		`2026-08-01,Grocer,GROCER,Food,${amount},Posted`;
	await corrected.sync(() => csv(PAY_CSV, grocer("-10.00"), LATE_CSV));
	await corrected.sync(() => csv(PAY_CSV, grocer("-12.00"), LATE_CSV));
	assert.deepEqual(named(corrected), [undefined]);
});
