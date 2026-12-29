// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the USAA connector. Kept free of Playwright / Node I/O
// (except sha256 + pathToFileURL which are purely computational) so they
// can be unit-tested in isolation. See parsers.test.ts for coverage.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isStatementSummaryDescription } from "./statement-reconciliation.ts";
import type {
	AccountRecord,
	AccountStatsRecord,
	BillingKv,
	ClosingContext,
	CreditCardBillingRecord,
	CreditCardBillingStatsRecord,
	DashboardAccount,
	InboxMessageRecord,
	InboxRow,
	ParsedStatementTxn,
	StatementClosing,
	TransactionRecord,
} from "./types.ts";

// ─── Tunables ────────────────────────────────────────────────────────────

const HASH_LENGTH = 32;
const CENTS_MULTIPLIER = 100;

// ─── Module-scope regexes (Biome useTopLevelRegex) ───────────────────────

const CURRENCY_RE = /-?\$?([\d,]+\.\d{2})/;
const NEGATIVE_PREFIX_RE = /^\s*(?:-|\(|\$\s*[-(])/;
const COMMA_RE = /,/g;
const CHECK_NUMBER_RE = /CHECK\s*#?\s*0*(\d+)/i;
const DESCRIPTION_HEADER_RE = /^(description|payee|merchant|memo)$/i;
const DATE_HEADER_RE = /date/i;
const ORIGINAL_HEADER_RE = /original/i;
const CATEGORY_HEADER_RE = /category/i;
const AMOUNT_HEADER_RE = /amount/i;
const BALANCE_HEADER_RE = /balance/i;
const STATUS_HEADER_RE = /^\s*status\s*$/i;
const PENDING_STATUS_RE = /^\s*pending\s*$/i;

const SLUG_SAFE_RE = /^[A-Za-z0-9_-]+$/;
const CREDIT_CARD_CLOSING_RE =
	/Statement\s+Closing\s+Date\s+(\d{1,2})\/\d{1,2}\/(\d{2,4})/i;
const CHECKING_STATEMENT_PERIOD_RE =
	/Statement\s+Period\s+\d{1,2}\/\d{1,2}\/\d{4}\s*[-–]\s*(\d{1,2})\/\d{1,2}\/(\d{4})/i;
const FOUR_DIGIT_YEAR_RE = /\b(19|20)\d{2}\b/;
const LEADING_MINUS_RE = /^-/;
const TRAILING_MINUS_RE = /-\s*$/;
const LEADING_PAREN_RE = /\(/;
const NON_CURRENCY_CHARS_RE = /[^0-9.]/g;
const STMT_LINE_SPLIT_RE = /\r?\n/;
const MODERN_SECTION_START_RE =
	/^\s*(TRANSACTIONS|ACCOUNT\s+ACTIVITY|DEPOSITS?\s+AND\s+OTHER\s+CREDITS|WITHDRAWALS?\s+AND\s+OTHER\s+DEBITS)\s*$/i;
const MODERN_SECTION_END_RE =
	/^\s*(ENDING\s+BALANCE|TOTAL\s+FEES|FEE\s+SUMMARY|DAILY\s+BALANCE\s+SUMMARY)/i;
// Two live-evidenced sub-shapes share this section-header/date-prefix era:
//
//  (a) one signed Amount column: "MM/DD DESC -4.50 95.50" — the amount's own
//      leading sign or parens is authoritative and there is no interleaved
//      Check# token.
//
//  (b) a Debits | Credits | Balance triple (confirmed from the table's own
//      column-header row, live evidence, June-August 2026 checking
//      statements): no column ever carries a minus sign, and the row's
//      Debit-vs-Credit column position is the only sign signal. Text
//      extraction flattens both columns onto one line, and a debit row
//      additionally interleaves the Check# column's value (a literal "0"
//      when no check was written) between the amount and the balance
//      ("$346.22 0 $660.70"); a credit row never does ("$10.00 $1,006.92" —
//      no Check# applies to a credit). 23/23 live wrapped rows followed this
//      rule with zero exceptions. Group 6 (the interleaved placeholder) is
//      therefore load-bearing for SIGN in shape (b), not just noise to
//      consume — see parseModernTxnLine.
const MODERN_TXN_LINE_RE =
	/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s+(.+?)\s+(-?\$?\(?[\d,]+\.\d{2}\)?)(?:\s+(--|\d+))?(?:\s+(-?\$?[\d,]+\.\d{2}))?\s*$/;
/** A logical row's leading date, checked against a whole (possibly
 *  multi-line-joined) row candidate before attempting the full txn match. */
const MODERN_ROW_START_RE = /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/;
/** Mid-table pagination furniture: a page-break marker or the repeated
 *  column-header row a multi-page statement reprints at the top of each new
 *  page. These end the CURRENT ROW (so its wrapped continuation lines never
 *  glue onto the next page's furniture) without ending the TABLE the way
 *  `MODERN_SECTION_END_RE` does — the transaction rows resume right after. */
const MODERN_ROW_BREAK_RE =
	/^\s*(Page\s+\d+\s+of\s+\d+|--\s*\d+\s+of\s+\d+\s*--|Date\s+Description\s.*Balance)\s*$/i;
const WS_RUN_2PLUS_RE = /\s{2,}/g;
const CREDIT_SECTION_START_RE =
	/^\s*(TRANSACTIONS|PURCHASES|PAYMENTS\s+AND\s+CREDITS)\s*$/i;
const CREDIT_SECTION_TOTAL_RE = /^\s*TOTAL/i;
const CREDIT_SECTION_END_RE =
	/^\s*(TOTAL\b|FEES\s+CHARGED|INTEREST\s+CHARGED|YEAR-TO-DATE|IMPORTANT\s+ACCOUNT)/i;
const CREDIT_TXN_LINE_RE =
	/^(\d{1,2})\/(\d{1,2})\s+(\d{1,2})\/(\d{1,2})\s+(.+?)\s+(-?\$?[\d,]+\.\d{2}-?)\s*$/;
// Dated table rows with a trailing amount-shaped token can still be malformed.
const CREDIT_CANDIDATE_RE = /^\d{1,2}\/\d{1,2}\s+.+\s+\(?[-+$]{0,2}[\d,OoIl?]+\.[\dOoIl?]+-?\)?$/;
const LAST4_REF_RE = /\*(\d{4})/;
const MET_RE = /\bmet\b/i;
const NOT_MET_RE = /\bnot(?:\s+(?:been|yet|currently|already|previously|quite|fully)){0,4}\s+met\b|\bunmet\b/i;
const UNREAD_RE = /UNREAD/i;
const EXTERNAL_ACCOUNT_FRESHNESS_SUFFIX_RE = /\s+as of\b.*$/i;

// Backfill window tunables (ms). Used by buildCandidateStarts.
const MS_PER_DAY = 24 * 3600 * 1000;
const DAYS_PER_MONTH = 30;
const BACKFILL_DAYS_5Y = 5 * 365 * MS_PER_DAY;
const BACKFILL_DAYS_2Y = 2 * 365 * MS_PER_DAY;
const BACKFILL_DAYS_1Y = 365 * MS_PER_DAY;
const BACKFILL_DAYS_3MO = 90 * MS_PER_DAY;
export const BACKFILL_17MO = 17 * DAYS_PER_MONTH * MS_PER_DAY;
/** USAA can add a transaction to the export weeks after its date. */
export const INCREMENTAL_OVERLAP_MS = 45 * MS_PER_DAY;
/** How far apart the export and a statement can date the same transaction. */
const PAIR_MAX_DAYS = 5;

// ─── Hash + URL helpers ──────────────────────────────────────────────────

export function hashId(s: string): string {
	return createHash("sha256").update(s).digest("hex").slice(0, HASH_LENGTH);
}

export function sha256Hex(buf: Buffer | Uint8Array): string {
	return createHash("sha256").update(buf).digest("hex");
}

export function fileUrlForPath(p: string): string {
	return pathToFileURL(p).toString();
}

export function safeAccountSlug(
	rawAccountId: string | null | undefined,
	fallback: string | null | undefined,
): string {
	if (rawAccountId && SLUG_SAFE_RE.test(rawAccountId)) {
		return rawAccountId;
	}
	if (rawAccountId) {
		return createHash("sha256").update(rawAccountId).digest("hex").slice(0, 16);
	}
	if (fallback && SLUG_SAFE_RE.test(fallback)) {
		return fallback;
	}
	return "unknown";
}

export function yearMonthFromDate(
	isoDateStr: string | null | undefined,
): string {
	// isoDateStr is "YYYY-MM-DD"; returns "YYYY-MM".
	if (!isoDateStr) {
		return "unknown";
	}
	return isoDateStr.slice(0, 7);
}

// ─── Currency helpers ────────────────────────────────────────────────────

/** CSV-path currency: "$-123.45" / "(123.45)" / "-123.45" → cents. */
export function currencyToCents(s: string | null | undefined): number | null {
	if (!s) {
		return null;
	}
	const str = String(s);
	const m = str.match(CURRENCY_RE);
	if (!m?.[1]) {
		return null;
	}
	const sign = NEGATIVE_PREFIX_RE.test(str) ? -1 : 1;
	const num = Number(m[1].replace(COMMA_RE, "")) * sign;
	return Math.round(num * CENTS_MULTIPLIER);
}

/**
 * Statement-PDF currency: handles trailing-minus ("$10.00-" = credit) and
 * accountants' parens in addition to leading-minus.
 */
export function currencyToCentsFromStatement(
	s: string | null | undefined,
): number | null {
	if (!s) {
		return null;
	}
	const trimmed = s.trim();
	const neg =
		LEADING_MINUS_RE.test(trimmed) ||
		TRAILING_MINUS_RE.test(trimmed) ||
		LEADING_PAREN_RE.test(trimmed);
	const numeric = trimmed.replace(NON_CURRENCY_CHARS_RE, "");
	if (!numeric) {
		return null;
	}
	const num = Number(numeric);
	if (!Number.isFinite(num)) {
		return null;
	}
	return Math.round(num * CENTS_MULTIPLIER) * (neg ? -1 : 1);
}

// ─── Date helpers ────────────────────────────────────────────────────────

const STATEMENT_MONTH_RE =
	/^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),\s*(\d{4})$/i;
const STATEMENT_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Statement calendar dates must not pass through local midnight and UTC. */
export function isoDate(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const value = raw.trim();
	const month = STATEMENT_MONTH_RE.exec(value);
	if (month?.[1] && month[2] && month[3]) {
		const monthNumber = STATEMENT_MONTHS.indexOf(month[1].slice(0, 3).toLowerCase()) + 1;
		return csvDate(`${month[3]}-${monthNumber}-${month[2]}`);
	}
	return csvDate(value);
}

/** Inbox dates contain an abbreviated month and a caller-owned year. */
function inboxDate(raw: string, year: number): string | null {
	const parts = /^([a-z]{3})\.?\s+(\d{1,2})$/i.exec(raw.trim());
	if (!parts?.[1] || !parts[2]) return null;
	const month = STATEMENT_MONTHS.indexOf(parts[1].toLowerCase()) + 1;
	return csvDate(`${year}-${month}-${parts[2]}`);
}

export function mmddyyyy(iso: string): string {
	const [y, m, d] = iso.split("-");
	return `${m}/${d}/${y}`;
}

/**
 * Extract the statement's closing month + year from PDF text.
 * Credit-card: "Statement Closing Date MM/DD/YY".
 * Modern checking: "Statement Period MM/DD/YYYY - MM/DD/YYYY" (closing side).
 */
export function detectStatementClosing(text: string): StatementClosing | null {
	const cc = text.match(CREDIT_CARD_CLOSING_RE);
	if (cc?.[1] && cc[2]) {
		const mm = Number(cc[1]);
		const yy = Number(cc[2]);
		const year = yy < 100 ? 2000 + yy : yy;
		return { closingMonth: mm, closingYear: year };
	}
	const ck = text.match(CHECKING_STATEMENT_PERIOD_RE);
	if (ck?.[1] && ck[2]) {
		return { closingMonth: Number(ck[1]), closingYear: Number(ck[2]) };
	}
	return null;
}

/** Back-compat: some callers still want just the year. */
export function detectStatementYear(text: string): number | null {
	const c = detectStatementClosing(text);
	if (c) {
		return c.closingYear;
	}
	const m3 = text.slice(0, 800).match(FOUR_DIGIT_YEAR_RE);
	return m3 ? Number(m3[0]) : null;
}

function resolveClosingContext(
	ctx: ClosingContext,
): { closingMonth: number; closingYear: number } | null {
	if (typeof ctx === "number") {
		return { closingMonth: 12, closingYear: ctx };
	}
	if (ctx && typeof ctx === "object") {
		return {
			closingMonth: ctx.closingMonth || 12,
			closingYear: ctx.closingYear,
		};
	}
	return null;
}

/**
 * Assign a YYYY to an MM/DD transaction date extracted from a statement,
 * using the statement's closing month to decide whether the transaction
 * falls in the closing year or the prior year.
 */
export function toIso(
	mm: string | number,
	dd: string | number,
	ctx: ClosingContext,
): string | null {
	const m = Number(mm);
	const d = Number(dd);
	if (!m || m < 1 || m > 12 || !d || d < 1 || d > 31) {
		return null;
	}
	const resolved = resolveClosingContext(ctx);
	if (!resolved) {
		return null;
	}
	const { closingMonth, closingYear } = resolved;
	if (!closingYear || closingYear < 1990 || closingYear > 2100) {
		return null;
	}
	const year = m > closingMonth ? closingYear - 1 : closingYear;
	const mmStr = String(m).padStart(2, "0");
	const ddStr = String(d).padStart(2, "0");
	return `${year}-${mmStr}-${ddStr}`;
}

// ─── CSV parsing ─────────────────────────────────────────────────────────

export interface CsvParseResult {
	rows: string[][];
	malformed: boolean;
}

/** Invalid records are withheld; an unterminated quoted tail has unknown
 * record boundaries and is never split into invented transaction rows. */
export function parseCsvWithIntegrity(text: string): CsvParseResult {
	const rows: string[][] = [];
	let cur: string[] = [];
	let field = "";
	let state: "plain" | "quoted" | "closed" = "plain";
	let invalidRow = false;
	let malformed = false;
	let started = false;
	const endRow = () => {
		// Keep an empty placeholder so a malformed header cannot promote a data row.
		rows.push(invalidRow ? [] : [...cur, field]);
		invalidRow = false;
		cur = [];
		field = "";
		state = "plain";
		started = false;
	};
	// Only the initial byte-order mark is framing, never strip field data.
	for (let i = text.startsWith("\uFEFF") ? 1 : 0; i < text.length; i += 1) {
		const c = text[i];
		if (state === "quoted") {
			if (c === '"' && text[i + 1] === '"') {
				field += '"';
				i += 1;
			} else if (c === '"') state = "closed";
			else field += c;
			continue;
		}
		if (c === "\n" || c === "\r") {
			if (c === "\r" && text[i + 1] === "\n") i += 1;
			endRow();
			continue;
		}
		started = true;
		if (c === ",") {
			cur.push(field);
			field = "";
			state = "plain";
		} else if (c === '"' && state === "plain" && field === "") {
			state = "quoted";
		} else if (c === '"' || state === "closed") {
			malformed = true;
			invalidRow = true;
			// A stray quote cannot open a quoted field. Keep scanning later
			// comma-delimited fields so their quoted newlines stay in this row.
			state = "plain";
			field += c;
		} else {
			field += c;
		}
	}
	if (state === "quoted") {
		malformed = true;
		invalidRow = true;
	}
	if (started || cur.length || field !== "") endRow();
	return { rows, malformed };
}

export function parseCsv(text: string): string[][] {
	return parseCsvWithIntegrity(text).rows;
}

/** CSV exports use calendar dates, not Date's rollover or timezone parsing. */
function csvDate(raw: string | null): string | null {
	if (!raw) return null;
	const value = raw.trim();
	const iso = /^(?<y>\d{4})-(?<m>\d{1,2})-(?<d>\d{1,2})$/.exec(value)?.groups;
	const us = /^(?<m>\d{1,2})\/(?<d>\d{1,2})\/(?<y>\d{4})$/.exec(value)?.groups;
	const parts = iso ?? us;
	if (!parts?.y || !parts.m || !parts.d) return null;
	const year = Number(parts.y);
	const month = Number(parts.m);
	const day = Number(parts.d);
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	if (
		year < 1 ||
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > (days[month - 1] ?? 0)
	)
		return null;
	return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Whole-field CSV money only; no substring match or fabricated zero. */
function csvAmountToCents(raw: string): number | null {
	const value = raw.trim();
	const parens = value.startsWith("(") && value.endsWith(")");
	const body = parens ? value.slice(1, -1) : value;
	const parts =
		/^(?<prefix>[+-]?\$?|\$[+-]?)(?<whole>\d+|\d{1,3}(?:,\d{3})+)\.(?<fraction>\d{2})$/.exec(
			body,
		)?.groups;
	if (!parts?.whole || !parts.fraction) return null;
	if (parens && /[+-]/.test(parts.prefix ?? "")) return null;
	const cents =
		BigInt(parts.whole.replace(COMMA_RE, "")) * 100n + BigInt(parts.fraction);
	if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
	const sign = parens || parts.prefix?.includes("-") ? -1 : 1;
	return cents === 0n ? 0 : Number(cents) * sign;
}

export function hasCsvTransactionHeader(header: string[] = []): boolean {
	const idx = csvHeaderIndices(header);
	return idx.idxDate >= 0 && idx.idxAmt >= 0;
}

interface CsvHeaderIndices {
	idxAmt: number;
	idxBal: number;
	idxCat: number;
	idxDate: number;
	idxDesc: number;
	idxOrig: number;
}

function csvHeaderIndices(header: string[]): CsvHeaderIndices {
	const lower = header.map((h) => h.trim().toLowerCase());
	// Only the evidenced single signed Amount column is supported. Other
	// amount-like labels and duplicates cannot silently choose a debit/credit side.
	const amountColumns = lower.flatMap((h, i) =>
		AMOUNT_HEADER_RE.test(h) ? [i] : [],
	);
	const firstAmount = amountColumns[0];
	const amountIndex =
		amountColumns.length === 1 &&
		firstAmount !== undefined &&
		lower[firstAmount] === "amount"
			? firstAmount
			: -1;
	return {
		idxDate: lower.findIndex((h) => DATE_HEADER_RE.test(h)),
		idxDesc: lower.findIndex((h) => DESCRIPTION_HEADER_RE.test(h)),
		idxOrig: lower.findIndex((h) => ORIGINAL_HEADER_RE.test(h)),
		idxCat: lower.findIndex((h) => CATEGORY_HEADER_RE.test(h)),
		idxAmt: amountIndex,
		idxBal: lower.findIndex((h) => BALANCE_HEADER_RE.test(h)),
	};
}

interface RowToTxnArgs {
	accountId: string;
	accountName: string | null;
	fetchedAt: string;
	idx: CsvHeaderIndices;
	row: string[];
	tupleOrdinal: Map<string, number>;
}

function csvRowToTransaction({
	row,
	idx,
	accountId: rowAccountId,
	accountName,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept on the shared args shape so call sites stay stable.
	fetchedAt: _fetchedAt,
	tupleOrdinal,
}: RowToTxnArgs): TransactionRecord | null {
	if (row.every((f) => !f?.trim())) {
		return null;
	}
	const rawDate = idx.idxDate >= 0 ? (row[idx.idxDate] ?? null) : null;
	const date = csvDate(rawDate);
	if (!date) {
		return null;
	}
	const description = idx.idxDesc >= 0 ? (row[idx.idxDesc] ?? "").trim() : "";
	const original =
		idx.idxOrig >= 0
			? (row[idx.idxOrig] ?? "").trim() || description
			: description;
	const amount = idx.idxAmt >= 0 ? (row[idx.idxAmt] ?? "").trim() : "";
	const amountCents = csvAmountToCents(amount);
	if (amountCents === null) return null;
	const tupleKey = `${date}|${amount}|${original}`;
	const ord = tupleOrdinal.get(tupleKey) || 0;
	tupleOrdinal.set(tupleKey, ord + 1);
	const checkMatch = original.match(CHECK_NUMBER_RE);
	const id = hashId(`${rowAccountId}|${tupleKey}|#${ord}`);
	const categoryRaw =
		idx.idxCat >= 0 ? (row[idx.idxCat] ?? "").trim() || null : null;
	const balanceRaw = idx.idxBal >= 0 ? (row[idx.idxBal] ?? null) : null;
	return {
		id,
		account_id: rowAccountId,
		account_name: accountName,
		date,
		description,
		original_description: original,
		category: categoryRaw,
		amount: amountCents,
		currency: "USD",
		balance_after_cents: balanceRaw ? currencyToCents(balanceRaw) : null,
		check_number: checkMatch?.[1] ?? null,
		source: "csv_export",
	};
}

export function rowsToTransactions(
	rows: string[][],
	{
		accountId: rowsAccountId,
		accountName,
		fetchedAt,
	}: { accountId: string; accountName: string | null; fetchedAt: string },
): TransactionRecord[] {
	if (rows.length < 2) {
		return [];
	}
	const header = rows[0] ?? [];
	const idx = csvHeaderIndices(header);
	const out: TransactionRecord[] = [];
	const tupleOrdinal = new Map<string, number>();
	for (let i = 1; i < rows.length; i += 1) {
		const row = rows[i];
		if (!row) {
			continue;
		}
		const rec = csvRowToTransaction({
			row,
			idx,
			accountId: rowsAccountId,
			accountName,
			fetchedAt,
			tupleOrdinal,
		});
		if (rec) {
			out.push(rec);
		}
	}
	return out;
}

/**
 * Split an export's rows, header first in both, by whether the Status column
 * says Pending. An export without that column has no pending rows.
 */
export function splitPendingRows(rows: string[][]): {
	pending: string[][];
	posted: string[][];
} {
	const [header, ...data] = rows;
	if (!header) {
		return { pending: [], posted: [] };
	}
	const status = header.findIndex((h) => STATUS_HEADER_RE.test(h));
	const isPending = (row: string[]): boolean =>
		PENDING_STATUS_RE.test(row[status] ?? "");
	return {
		pending: [header, ...data.filter(isPending)],
		posted: [header, ...data.filter((row) => !isPending(row))],
	};
}

// ─── Statement-PDF transaction parsers ───────────────────────────────────

interface EraParseArgs {
	closing: StatementClosing;
}

function resolveLineClosing(
	yRaw: string | undefined,
	closing: StatementClosing,
): ClosingContext {
	if (yRaw) {
		return yRaw.length === 2 ? 2000 + Number(yRaw) : Number(yRaw);
	}
	return closing;
}

function parseModernTxnLine(
	line: string,
	closing: StatementClosing,
	tupleOrd: Map<string, number>,
): ParsedStatementTxn | null {
	const m = line.match(MODERN_TXN_LINE_RE);
	if (!m) {
		return null;
	}
	const [
		,
		mmRaw,
		ddRaw,
		yRaw,
		descRaw,
		amountRaw,
		checkPlaceholderRaw,
		balanceRaw,
	] = m;
	if (!(mmRaw && ddRaw && descRaw && amountRaw)) {
		return null;
	}
	const ctx = resolveLineClosing(yRaw, closing);
	const iso = toIso(mmRaw, ddRaw, ctx);
	if (!iso) {
		return null;
	}
	const description = descRaw.replace(WS_RUN_2PLUS_RE, " ").trim();
	// USAA's checking-era table prints the period summary as a row shaped
	// exactly like a transaction — "02/04 Ending Balance -- -- $33,821.48" —
	// so this regex matches it and would store the closing BALANCE as a
	// transaction AMOUNT. Live evidence: 14 such rows reached this owner's
	// `transactions` stream, with amounts up to $52,334.41 that never
	// happened. The summary is not a transaction; drop it here, at the point
	// of parse, so no downstream consumer has to know about it.
	if (isStatementSummaryDescription(description)) {
		return null;
	}
	let amount = currencyToCentsFromStatement(amountRaw);
	if (amount === null) {
		return null;
	}
	// Shape (b) (see MODERN_TXN_LINE_RE): the amount column never carries its
	// own sign, so an interleaved Check# placeholder is the only evidence a
	// debit-column figure was printed instead of a credit-column one. Shape
	// (a)'s amount already carries an explicit sign/parens and never has this
	// placeholder, so `amount` is already correctly signed and untouched here.
	if (checkPlaceholderRaw && amount > 0) {
		amount = -amount;
	}
	const balance = balanceRaw ? currencyToCentsFromStatement(balanceRaw) : null;
	const tupleKey = `${iso}|${amount}|${description}`;
	const ord = tupleOrd.get(tupleKey) || 0;
	tupleOrd.set(tupleKey, ord + 1);
	return { iso, amount, description, balance, tupleKey, ord };
}

/**
 * Group the lines inside one TRANSACTIONS...ENDING BALANCE section into
 * logical rows. A wide description cell forces USAA's PDF renderer to wrap
 * one table row across several physical text lines — e.g. (structure only):
 *
 *   08/04 Ach Debit
 *   VENMO CASHOUT
 *   ***********1234
 *   0
 *   $25.00 $490.76
 *
 * `pdf-parse` preserves that visual wrap as separate lines, so a
 * single-line-only transaction regex matches none of them. This groups every
 * line from one date-prefixed line up to (but not including) the next
 * date-prefixed line into one joined row, so a row that was never wrapped
 * (group size 1) parses identically to before, and a wrapped row now forms
 * one string for `parseModernTxnLine` to match against.
 */
function groupModernRows(lines: readonly string[]): string[] {
	const rows: string[] = [];
	let current: string[] | null = null;
	for (const line of lines) {
		if (MODERN_ROW_BREAK_RE.test(line)) {
			// Pagination furniture belongs to no row: it ends whatever row was
			// accumulating (so page 2's repeated header/next date never glues onto
			// page 1's last row) without discarding that row itself.
			if (current) {
				rows.push(current.join(" "));
			}
			current = null;
			continue;
		}
		if (MODERN_ROW_START_RE.test(line)) {
			if (current) {
				rows.push(current.join(" "));
			}
			current = [line];
		} else if (current) {
			current.push(line);
		}
		// Lines before the first date-prefixed row (e.g. the table's column
		// header) are not part of any row and are dropped, exactly as before.
	}
	if (current) {
		rows.push(current.join(" "));
	}
	return rows;
}

/**
 * Era A/B parser: scans for table rows that start with a date, joining a
 * row's wrapped continuation lines (see `groupModernRows`) before matching.
 * Handles "MM/DD" (inherits statement year) and "MM/DD/YY" formats.
 */
export function parseModernCheckingEra(
	text: string,
	{ closing }: EraParseArgs,
): ParsedStatementTxn[] {
	const lines = text.split(STMT_LINE_SPLIT_RE);
	const txns: ParsedStatementTxn[] = [];
	const tupleOrd = new Map<string, number>();
	let inTable = false;
	let sectionLines: string[] = [];
	const flushSection = (): void => {
		for (const row of groupModernRows(sectionLines)) {
			const txn = parseModernTxnLine(row, closing, tupleOrd);
			if (txn) {
				txns.push(txn);
			}
		}
		sectionLines = [];
	};
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) {
			continue;
		}
		if (MODERN_SECTION_START_RE.test(line)) {
			inTable = true;
			continue;
		}
		if (MODERN_SECTION_END_RE.test(line)) {
			if (inTable) {
				flushSection();
			}
			inTable = false;
			continue;
		}
		if (!inTable) {
			continue;
		}
		sectionLines.push(line);
	}
	if (inTable) {
		flushSection();
	}
	return txns;
}

function parseCreditTxnLine(
	line: string,
	closing: StatementClosing,
	tupleOrd: Map<string, number>,
): ParsedStatementTxn | null {
	const m = line.match(CREDIT_TXN_LINE_RE);
	if (!m) {
		return null;
	}
	const [, mmRaw, ddRaw, , , descRaw, amountRaw] = m;
	if (!(mmRaw && ddRaw && descRaw && amountRaw)) {
		return null;
	}
	const iso = toIso(mmRaw, ddRaw, closing);
	if (!iso) {
		return null;
	}
	const description = descRaw.replace(WS_RUN_2PLUS_RE, " ").trim();
	const owed = currencyToCentsFromStatement(amountRaw);
	if (owed === null) {
		return null;
	}
	// A card statement lists what the owner owes: a purchase has no sign and a
	// payment has a minus. Money out is negative in `transactions`.
	const amount = owed === 0 ? 0 : -owed;
	const tupleKey = `${iso}|${amount}|${description}`;
	const ord = tupleOrd.get(tupleKey) || 0;
	tupleOrd.set(tupleKey, ord + 1);
	return { iso, amount, description, balance: null, tupleKey, ord };
}

/**
 * Era C parser for credit-card statements. Credit-card tables surface
 * "Trans Date | Post Date | Description | Amount" with "MM/DD" dates and
 * amounts (trailing minus = credit) in the rightmost column. The result has
 * the sign of `transactions`: a purchase is negative.
 */
export function parseCreditCardEra(
	text: string,
	{ closing }: EraParseArgs,
): ParsedStatementTxn[] & { readonly rejected: number } {
	const lines = text.split(STMT_LINE_SPLIT_RE);
	const txns: ParsedStatementTxn[] = [];
	let inTable = false;
	let rejected = 0;
	const tupleOrd = new Map<string, number>();
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) {
			continue;
		}
		if (
			CREDIT_SECTION_START_RE.test(line) &&
			!CREDIT_SECTION_TOTAL_RE.test(line)
		) {
			inTable = true;
			continue;
		}
		if (CREDIT_SECTION_END_RE.test(line)) {
			inTable = false;
			continue;
		}
		if (!inTable) {
			continue;
		}
		const txn = parseCreditTxnLine(line, closing, tupleOrd);
		if (txn) {
			txns.push(txn);
		} else if (CREDIT_CANDIDATE_RE.test(line)) {
			rejected += 1;
		}
	}
	return Object.defineProperty(txns, "rejected", { value: rejected }) as
		ParsedStatementTxn[] & { readonly rejected: number };
}

/**
 * Find the statement rows of one account that the export has too. USAA words
 * and dates the same transaction differently in the two, so a row pairs with an
 * export row of the same amount at most `PAIR_MAX_DAYS` away, one to one,
 * nearest dates first.
 *
 * On a bank account the sign must be the same too: a purchase only a statement
 * has is not the refund only the export has. No card export was seen, so the
 * sign it gives a purchase is not known. Rows of a card pair with either sign,
 * those with the same sign first.
 *
 * `contested` rows also have an export row in reach, but it is or can be the
 * one of another statement row. Another statement can change which one pairs.
 * `replacedBy` is the id of the export row of each paired row, if given.
 */
export function pairWithExport<
	T extends { amount: number; date: string; id: string },
>(
	statementRows: readonly T[],
	exportRows: Iterable<readonly [date: string, amount: number, id?: string]>,
	isCard: boolean,
): { contested: Set<T>; paired: Set<T>; replacedBy: Map<T, string> } {
	const byAmount = new Map<
		number,
		{ amount: number; date: string; id: string | undefined }[]
	>();
	for (const [date, amount, id] of exportRows) {
		const size = Math.abs(amount);
		byAmount.set(size, [...(byAmount.get(size) ?? []), { amount, date, id }]);
	}
	const candidates = statementRows.flatMap((row) =>
		(byAmount.get(Math.abs(row.amount)) ?? [])
			.map((other) => ({
				days:
					Math.abs(Date.parse(row.date) - Date.parse(other.date)) / MS_PER_DAY,
				other,
				otherSign: row.amount === other.amount ? 0 : 1,
				row,
			}))
			.filter(
				({ days, otherSign }) =>
					days <= PAIR_MAX_DAYS && (isCard || otherSign === 0),
			),
	);
	candidates.sort(
		(a, b) =>
			a.otherSign - b.otherSign ||
			a.days - b.days ||
			a.row.date.localeCompare(b.row.date) ||
			a.other.date.localeCompare(b.other.date) ||
			a.row.id.localeCompare(b.row.id),
	);
	const paired = new Set<T>();
	const replacedBy = new Map<T, string>();
	const taken = new Set<object>();
	const reach = new Map<object, number>();
	for (const { other } of candidates) {
		reach.set(other, (reach.get(other) ?? 0) + 1);
	}
	for (const { other, row } of candidates) {
		if (!(paired.has(row) || taken.has(other))) {
			paired.add(row);
			taken.add(other);
			if (other.id) replacedBy.set(row, other.id);
		}
	}
	const contested = new Set(
		candidates
			.filter(({ other }) => (reach.get(other) ?? 0) > 1)
			.map(({ row }) => row),
	);
	return { contested, paired, replacedBy };
}

// ─── Check-number extraction (shared) ────────────────────────────────────

export function checkNumberFromDescription(description: string): string | null {
	const m = description.match(CHECK_NUMBER_RE);
	return m?.[1] ?? null;
}

// ─── Per-stream record builders ──────────────────────────────────────────

/** Stable account id shared by the entity record and the observation
 *  record so `account_stats.account_id` joins back to `accounts.id`. USAA
 *  exposes no account id on some dashboard tiles, so we fall back to a hash
 *  of the raw tile text — identical input across the two builders. */
export function accountId(a: DashboardAccount): string {
	if (a.account_id_raw) return a.account_id_raw;
	// Remove only a displayed currency amount matching the actual balance.
	// Do not remove account numbers, dates, or other amounts in the tile.
	const amounts = [...a.raw_text.matchAll(/-?\$-?[\d,]+\.\d{2}/g)]
		.filter(match => a.balance_cents !== null && currencyToCents(match[0]) === a.balance_cents);
	if (amounts.length !== 1) return hashId(a.raw_text);
	const amount = amounts[0]!;
	const at = amount.index ?? 0;
	return hashId(a.raw_text.slice(0,at) + "$balance" + a.raw_text.slice(at + amount[0].length));
}

export function buildAccountRecord(
	a: DashboardAccount,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_fetchedAt: string,
	id = accountId(a),
): AccountRecord {
	return {
		id,
		type: a.account_type,
		name: stableAccountName(a),
		last_four: a.last_four,
		status: "open",
	};
}

function stableAccountName(a: DashboardAccount): string | null {
	if (!a.name || a.account_type !== "external-account") {
		return a.name;
	}
	const stable = a.name
		.replace(EXTERNAL_ACCOUNT_FRESHNESS_SUFFIX_RE, "")
		.trim();
	return stable || a.name;
}

/**
 * Family-2 observation record for one account's balances on one UTC day.
 * Keyed `{account_id}:{observed_on}` so a same-day re-pull is idempotent
 * and a later-day pull appends a new point in the balance time series. The
 * point-in-time balance fields moved here out of `buildAccountRecord` so a
 * balance tick no longer versions the entity record.
 */
export function buildAccountStatsRecord(
	a: DashboardAccount,
	observedOn: string,
	id = accountId(a),
): AccountStatsRecord {
	return {
		id: `${id}:${observedOn}`,
		account_id: id,
		observed_on: observedOn,
		balance_cents: a.balance_cents,
		available_balance_cents: null,
	};
}

export function buildInboxMessageRecord(
	m: InboxRow,
	year: number,
	// Collection day chooses the year of a yearless date; collection time is not stored.
	fetchedAt: string,
): InboxMessageRecord | null {
	if (!m.date_short) {
		return null;
	}
	let iso = inboxDate(m.date_short, year);
	const day = fetchedAt.slice(0, 10);
	const collectionDay = /^\d{4}-\d{2}-\d{2}$/.test(day) ? csvDate(day) : null;
	if (iso !== null && collectionDay !== null && iso > collectionDay) {
		iso = inboxDate(m.date_short, year - 1);
	}
	const id = hashId(`${m.date_short}|${m.preview.slice(0, 120)}`);
	return {
		id,
		date_received: iso,
		status: UNREAD_RE.test(m.status) ? "unread" : "read",
		subject: m.preview.slice(0, 120),
		preview: m.preview,
	};
}

/** Stable credit-card id shared by the entity record and the observation
 *  record so `credit_card_billing_stats.card_id` joins back to
 *  `credit_card_billing.id`. Identical fallback chain across both builders. */
export function creditCardId(a: DashboardAccount): string {
	return a.account_id_raw || a.last_four || hashId(a.raw_text);
}

const BILLING_LABELS = [
	"Account Nickname",
	"Nickname",
	"Credit Limit",
	"Annual Percent Rate",
	"Cash Advance APR",
	"Card Holders",
	"Current Balance",
	"Available Credit",
	"Cash Rewards",
	"Billing Information",
];

/** Whether the page a card's details were read from showed any of them. */
export function hasBillingDetails(billing: BillingKv): boolean {
	return BILLING_LABELS.some((label) => billing[label]);
}

export function buildCreditCardBillingRecord(
	a: DashboardAccount,
	billing: BillingKv,
	// Collection time is the envelope's job (PDPP spec-core), not `data`'s.
	// Kept positionally so call sites and siblings stay stable.
	_fetchedAt: string,
): CreditCardBillingRecord {
	return {
		id: creditCardId(a),
		account_id: a.account_id_raw,
		account_nickname: billing["Account Nickname"] ?? billing.Nickname ?? null,
		credit_limit_cents: currencyToCents(billing["Credit Limit"] ?? null),
		annual_percent_rate: billing["Annual Percent Rate"] ?? null,
		cash_advance_apr: billing["Cash Advance APR"] ?? null,
		card_holders: billing["Card Holders"] ?? null,
	};
}

/**
 * Family-2 observation record for one credit card's per-cycle volatile
 * state on one UTC day. Keyed `{card_id}:{observed_on}`. Current balance,
 * available credit, accrued rewards, and the cycle billing-status flip moved
 * here out of `buildCreditCardBillingRecord` so they no longer version the
 * entity record. Stable settings (credit limit, APRs, nickname, card
 * holders) stay on the entity.
 */
export function buildCreditCardBillingStatsRecord(
	a: DashboardAccount,
	billing: BillingKv,
	observedOn: string,
): CreditCardBillingStatsRecord {
	const id = creditCardId(a);
	const status = billing["Billing Information"] || null;
	return {
		id: `${id}:${observedOn}`,
		card_id: id,
		account_id: a.account_id_raw,
		observed_on: observedOn,
		current_balance_cents: currencyToCents(billing["Current Balance"] ?? null),
		available_credit_cents: currencyToCents(
			billing["Available Credit"] ?? null,
		),
		cash_rewards_cents: currencyToCents(billing["Cash Rewards"] ?? null),
		billing_status: status,
		minimum_payment_met:
			status === null
				? null
				: !NOT_MET_RE.test(status) && MET_RE.test(status),
	};
}

/** Resolve a statement-row's account reference against the dashboard accounts. */
export function resolveAccountIdForRef(
	ref: string,
	accounts: readonly DashboardAccount[],
): string | null {
	if (!ref) {
		return null;
	}
	const last4Match = ref.match(LAST4_REF_RE);
	const last4 = last4Match?.[1] ?? null;
	if (last4) {
		const byLast4 = accounts.find((a) => a.last_four === last4);
		if (byLast4?.account_id_raw) {
			return byLast4.account_id_raw;
		}
	}
	const refLower = ref.toLowerCase();
	const byName = accounts.find(
		(a) => a.name && refLower.includes(a.name.toLowerCase()),
	);
	if (byName?.account_id_raw) {
		return byName.account_id_raw;
	}
	return null;
}

/**
 * Incremental-backfill ladder: start with the desired since-date, then fall
 * back to progressively narrower windows (5y → 2y → 1y → 3mo) if the export
 * dialog keeps failing.
 */
export function buildCandidateStarts(
	desiredSince: string,
	now: number = Date.now(),
): string[] {
	const candidateStarts: string[] = [desiredSince];
	const toIsoDay = (ms: number): string =>
		new Date(ms).toISOString().slice(0, 10);
	const ladder = [
		toIsoDay(now - BACKFILL_DAYS_5Y),
		toIsoDay(now - BACKFILL_DAYS_2Y),
		toIsoDay(now - BACKFILL_DAYS_1Y),
		toIsoDay(now - BACKFILL_DAYS_3MO),
	];
	for (const d of ladder) {
		if (d > desiredSince) {
			candidateStarts.push(d);
		}
	}
	return candidateStarts;
}
