// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Chase connector. Kept free of Playwright / Node
// I/O (except sha256 + fs path helpers that are purely computational)
// so they can be unit-tested in isolation.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseHTML } from "linkedom";
import { currencyMinorUnits } from "../../packages/polyfill-connectors/src/currency-minor-units.ts";
import { parseIsoInstant } from "../../packages/polyfill-connectors/src/time-range.ts";
import type {
	ActivityChoice,
	ActivityKind,
	ChaseAccount,
	ChaseAccountType,
	CurrentActivityRow,
	CurrentActivityStatus,
	OfxRecord,
	OfxValue,
	QfxExtracted,
	QfxTransaction,
	StatementRow,
	TransactionCursor,
	TransactionsStateShape,
} from "./types.ts";

// ─── Tunables shared with the connector entry ────────────────────────────

const HASH_SLUG_LEN = 32;
const CENTS_MULTIPLIER = 100;
const QFX_TRANSACTION_AMOUNT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const QFX_CURRENCY_SYMBOL_RE = /^[A-Z]{3}$/;

// ─── Shared module-scope regexes (Biome useTopLevelRegex) ────────────────
// These were hoisted from page.evaluate() callbacks when we moved DOM
// parsing from the browser bridge to linkedom. In-Node regexes can live
// at module scope; they previously had to be redeclared inside the
// browser callback because module-scoped values can't cross the
// serialization boundary.
const DASHBOARD_ACCOUNT_ID_RE = /^accounts-name-link-button-(\d+)(?:-label)?$/;
const CARD_RE =
	/Sapphire|Freedom|Ink|Amazon|Southwest|United|Hyatt|Disney|Marriott|IHG|Prime|Platinum|Slate|Aeroplan|British Airways|DoorDash|Instacart|\bcard\b|\bvisa\b/i;
const CHECKING_RE = /Checking|\bCHK\b|\bCKG\b/i;
const SAVINGS_RE = /Savings|\bSAV\b/i;
const WS_RE = /\s+/g;
const LAST4_RE = /\.\.\.(\d{3,4})/;

const ANCHOR_ID_RE =
	/accountsTable-\d+-row\d+-cell\d+-requestThisDocumentAnchor-download/;
const ACCORDION_ID_RE = /documentsAccordion-(\d+)/;
const TABLE_ROW_RE = /accountsTable-(\d+)-row(\d+)-/;
const STATEMENT_RE = /statement/i;

const ACCOUNT_SLUG_SAFE_RE = /^[A-Za-z0-9_-]+$/;
const STATEMENT_LAST_FOUR_RE = /\.\.\.(\d{3,4})/;
// Brackets mean money only with a $ or cents: "(123)" is part of a shop's name.
const AMOUNT_RE =
	/(?:[-+]?\s*\$\s*\d[\d,]*(?:\.\d{2})?|\(\s*(?:\$\s*\d[\d,]*(?:\.\d{2})?|\d[\d,]*\.\d{2})\s*\))/;
// What a dashboard table row's description has always had removed. Its id is
// made from the description, so a narrower pattern there would store it twice.
const MDS_DESCRIPTION_AMOUNT_RE =
	/(?:[-+]?\s*\$\s*\d[\d,]*(?:\.\d{2})?|\(\s*\$?\s*\d[\d,]*(?:\.\d{2})?\s*\))/;
const DATE_NUMERIC_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/;
const DATE_MONTH_RE =
	/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:,\s*(\d{4}))?\b/i;
const ACTIVITY_CREDIT_CARD_RE = /\bcredit card\b/gi;
const ACTIVITY_CREDIT_WORD_RE =
	/\b(?:refund|return|credit|reversal|deposit|payment received)\b/i;
// A whole column that is only a bare number, as an amount or balance column is.
const MDS_BARE_AMOUNT_COLUMN_END_RE =
	/(?:^|,)\s*[+-]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\s*$/;
const MDS_BARE_AMOUNT_RE =
	/,\s*([+-]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*(?=,\s*(?:(?:Posted|Completed|Pending)\s*,?)?\s*$|$)/gi;
const ACTIVITY_DEBIT_WORD_RE = /\bwithdrawal\b|\bpurchase\b|\bdebit\b/i;
const PENDING_RE = /\bpending\b/i;
const POSTED_RE = /\bposted\b|\bcompleted\b/i;
const MONTH_DOT_RE = /\.$/;
const DIGIT_RE = /\d/;
const CURRENT_ACTIVITY_SELECTOR =
	'[data-testid*="transaction" i], [data-testid*="activity" i], [id*="transaction" i], [id*="activity" i], tr';
const CURRENT_ACTIVITY_MDS_ROW_SELECTOR =
	'tr.mds-activity-table__row[data-values], tr[id*="activity" i][data-values]';
const UI_TRANSACTION_ID_ATTRS = [
	"data-transaction-id",
	"data-transactionid",
	"data-activity-id",
	"data-id",
	"id",
] as const;
const HASHED_ID_RE = /^(?:row-|transaction-|activity-)?[A-Za-z0-9_-]{8,}$/;
const POSITIONAL_CURRENT_ACTIVITY_ID_RE =
	/^ovd-recent-activity-table-dataTableId-row-\d+$/;

const MONTH_INDEX: Record<string, string> = {
	jan: "01",
	january: "01",
	feb: "02",
	february: "02",
	mar: "03",
	march: "03",
	apr: "04",
	april: "04",
	may: "05",
	jun: "06",
	june: "06",
	jul: "07",
	july: "07",
	aug: "08",
	august: "08",
	sep: "09",
	sept: "09",
	september: "09",
	oct: "10",
	october: "10",
	nov: "11",
	november: "11",
	dec: "12",
	december: "12",
};

// ─── Text helpers ─────────────────────────────────────────────────────────

function textOf(el: Element | null | undefined): string {
	if (!el) {
		return "";
	}
	// linkedom exposes innerText on HTMLElement-ish nodes; fall back to
	// textContent for safety. Both collapse similarly after /\s+/ normalization.
	const maybe = (el as { innerText?: string }).innerText;
	return typeof maybe === "string" ? maybe : (el.textContent ?? "");
}

function normWhitespace(s: string): string {
	return s.replace(WS_RE, " ").trim();
}

// ─── Error-message helpers (also used by the runtime entry) ──────────────

export function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export function truncate(s: string, max: number): string {
	return s.length > max ? s.slice(0, max) : s;
}

// ─── Hash + URL helpers ──────────────────────────────────────────────────

export function sha256Hex(buf: Buffer | Uint8Array): string {
	return createHash("sha256").update(buf).digest("hex");
}

/**
 * True when a downloaded statement buffer is a usable PDF: non-empty and
 * carrying the `%PDF` magic header. A 0-byte (or HTML/error-page) download
 * is otherwise hashed and recorded as a "successful" hydration — the empty
 * buffer yields the empty-string sha256
 * (e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855),
 * which then flips back and forth with the real sha across runs and
 * manufactures version churn on an immutable statement (and leaves the
 * owner pointing at a 0-byte file they believe is captured). Guarding the
 * persist path turns an empty/garbage download into an honest index-only
 * fallback instead of a fake capture. PDFs always begin with `%PDF-` per
 * the PDF spec; we check the magic bytes rather than only length so an
 * HTML error page served with a 200 is also rejected.
 */
export function isUsablePdfBuffer(buf: Buffer | Uint8Array): boolean {
	if (buf.length < PDF_MAGIC.length) {
		return false;
	}
	for (let i = 0; i < PDF_MAGIC.length; i += 1) {
		if (buf[i] !== PDF_MAGIC[i]) {
			return false;
		}
	}
	return true;
}

// "%PDF" — the leading magic bytes every PDF file carries (PDF spec §7.5.2).
const PDF_MAGIC = Buffer.from("%PDF", "ascii");

export function shortHash(s: string): string {
	return createHash("sha256").update(s).digest("hex").slice(0, HASH_SLUG_LEN);
}

export function fileUrl(p: string | null | undefined): string | null {
	if (!p) {
		return null;
	}
	return pathToFileURL(p).href;
}

// ─── Date helpers ─────────────────────────────────────────────────────────

/**
 * "YYYY-MM-DD" → "MMDDYYYY" (Chase date-picker's accepted packed form).
 * Returns null if the input is missing any of the three date parts.
 */
export function isoToPacked(iso: string): string | null {
	const parts = iso.split("-");
	const [y, m, d] = parts;
	if (!(y && m && d)) {
		return null;
	}
	return `${m}${d}${y}`;
}

/** Format a validated calendar date without a host-zone conversion. */
function calendarDate(year: number, month: number, day: number): string | null {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	if (
		!Number.isInteger(year) ||
		year < 1 ||
		year > 9999 ||
		!Number.isInteger(month) ||
		month < 1 ||
		month > 12 ||
		!Number.isInteger(day) ||
		day < 1 ||
		day > (days[month - 1] ?? 0)
	)
		return null;
	return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const CALENDAR_ISO_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const CALENDAR_US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/** Chase statement dates are calendar dates, not instants. */
export function parseDateDelivered(
	raw: string | null | undefined,
): string | null {
	if (!raw) return null;
	const value = raw.trim();
	const iso = CALENDAR_ISO_RE.exec(value);
	if (iso) return calendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
	const numeric = CALENDAR_US_RE.exec(value);
	if (numeric)
		return calendarDate(
			Number(numeric[3]),
			Number(numeric[1]),
			Number(numeric[2]),
		);
	const month = DATE_MONTH_RE.exec(value);
	if (month?.[0] !== value || !month?.[1] || !month[2] || !month[3])
		return null;
	return calendarDate(
		Number(month[3]),
		Number(MONTH_INDEX[month[1].toLowerCase()]),
		Number(month[2]),
	);
}

export function yearMonthFromIso(iso: string | null): string {
	return iso ? iso.slice(0, 7) : "unknown";
}

export function accountSlug(accountId: string | null): string {
	if (!accountId) {
		return "unknown";
	}
	if (ACCOUNT_SLUG_SAFE_RE.test(accountId)) {
		return accountId;
	}
	return shortHash(accountId);
}

// ─── OFX value helpers ────────────────────────────────────────────────────

export function isOfxRecord(v: OfxValue): v is OfxRecord {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function ofxGet(v: OfxValue, key: string): OfxValue {
	return isOfxRecord(v) ? v[key] : undefined;
}

export function ofxString(v: OfxValue): string | null {
	if (v === null || v === undefined) {
		return null;
	}
	if (typeof v === "string") {
		return v;
	}
	if (typeof v === "number" || typeof v === "boolean") {
		return String(v);
	}
	return null;
}

export function ofxNumber(v: OfxValue): number | null {
	if (v === null || v === undefined) {
		return null;
	}
	let s: string;
	if (typeof v === "string") {
		s = v;
	} else if (typeof v === "number") {
		s = String(v);
	} else {
		s = "";
	}
	if (!s.trim()) {
		return null;
	}
	const n = Number(s);
	return Number.isFinite(n) ? n : null;
}

// OFX datetime format: YYYYMMDDHHMMSS[.sss][TZ] — strip to YYYY-MM-DD.
export function ofxDateToIso(raw: OfxValue): string | null {
	const src = ofxString(raw);
	if (!src) {
		return null;
	}
	const s = src.trim();
	if (s.length < 8) {
		return null;
	}
	const y = s.slice(0, 4);
	const m = s.slice(4, 6);
	const d = s.slice(6, 8);
	return `${y}-${m}-${d}`;
}

export function ofxDateToFullIso(raw: OfxValue): string | null {
	const src = ofxString(raw);
	if (!src) {
		return null;
	}
	const s = src.trim();
	if (s.length < 8) {
		return null;
	}
	const date = ofxDateToIso(s);
	if (!date) {
		return null;
	}
	const hh = s.slice(8, 10) || "00";
	const mm = s.slice(10, 12) || "00";
	const ss = s.slice(12, 14) || "00";
	return `${date}T${hh}:${mm}:${ss}Z`;
}

// ─── Dashboard DOM parsing (accounts list) ────────────────────────────────

function classifyAccountType(displayName: string): ChaseAccountType {
	// "Sapphire Checking" is a checking account: the card brands also name bank
	// accounts, but no card is called checking or savings.
	if (CHECKING_RE.test(displayName)) {
		return "checking";
	}
	if (SAVINGS_RE.test(displayName)) {
		return "savings";
	}
	if (CARD_RE.test(displayName)) {
		return "credit_card";
	}
	return "unknown";
}

/**
 * Parse the Chase dashboard-overview HTML into ChaseAccount rows. Mirrors
 * the former page.evaluate() callback but runs in Node via linkedom so it
 * can be unit-tested offline.
 *
 * Chase has rendered account cards in two observed shapes:
 *   <span id="accounts-name-link-button-<INTERNAL_ID>-label">...</span>
 *   <button id="accounts-name-link-button-<INTERNAL_ID>">...</button>
 *
 * The INTERNAL_ID is stable and is what the download form's account selector
 * expects. We pull every supported label/button, extract the id, name, last
 * four, and heuristic type.
 */
export function parseDashboardAccountsDom(
	html: string,
): ChaseAccount[] & { readonly unreadable: number } {
	const { document } = parseHTML(html);
	const labels = [
		...document.querySelectorAll<HTMLElement>(
			'[id^="accounts-name-link-button-"][id$="-label"], button[id^="accounts-name-link-button-"], button[data-testid^="accounts-name-link-button-"]',
		),
	];
	const results: ChaseAccount[] = [];
	const seen = new Set<string>();
	const malformed: string[] = [];
	for (const el of labels) {
		const id = el.id || el.getAttribute("data-testid") || "";
		const idMatch = DASHBOARD_ACCOUNT_ID_RE.exec(id);
		if (!idMatch?.[1]) {
			malformed.push(id);
			continue;
		}
		if (seen.has(idMatch[1])) {
			continue;
		}
		seen.add(idMatch[1]);
		const displayName = normWhitespace(textOf(el));
		const lastFourMatch = LAST4_RE.exec(displayName);
		results.push({
			internal_id: idMatch[1],
			name: displayName,
			type: classifyAccountType(displayName),
			last_four: lastFourMatch?.[1] ?? null,
		});
	}
	// Deduplicate only when a readable entry proves the same numeric ID.
	// Count remaining DOM nodes, since distinct tiles can reuse a broken ID.
	const unreadable = malformed.filter((id) => {
		const hintedId = /^accounts-name-link-button-(\d+)(?=-|$)/.exec(id)?.[1];
		return hintedId === undefined || !seen.has(hintedId);
	}).length;
	// Keep iteration, serialization and existing array equality unchanged.
	return Object.defineProperty(results, "unreadable", {
		value: unreadable,
	}) as ChaseAccount[] & { readonly unreadable: number };
}

type ActivityAmount = Pick<
	CurrentActivityRow,
	"amount_cents" | "shown_amount_cents"
>;

function parseVisibleAmount(
	text: string,
	accountType: ChaseAccountType,
): ActivityAmount | null {
	const match = AMOUNT_RE.exec(text.replace(/\u2212/g, "-"));
	if (!match?.[0]) {
		return null;
	}
	return activityAmount(match[0], text, accountType);
}

function activityAmount(
	raw: string,
	text: string,
	accountType: ChaseAccountType,
): ActivityAmount | null {
	const leading = raw.trimStart()[0] ?? "";
	const shownSign =
		leading === "-" ||
		leading === "(" ||
		(leading !== "+" &&
			!ACTIVITY_CREDIT_WORD_RE.test(
				text.replace(ACTIVITY_CREDIT_CARD_RE, ""),
			) &&
			ACTIVITY_DEBIT_WORD_RE.test(text))
			? -1
			: 1;
	const normalized = raw.replace(/[$,\s+()-]/g, "");
	const n = Number(normalized);
	if (!Number.isFinite(n)) {
		return null;
	}
	const cents = Math.round(n * CENTS_MULTIPLIER);
	// A card's activity lists what the owner owes: a purchase has no sign and a
	// payment or refund has a minus, the reverse of a bank account.
	const cardSign = leading && "-(+".includes(leading) ? 1 : -1;
	return {
		amount_cents:
			cents * (accountType === "credit_card" ? cardSign : shownSign),
		shown_amount_cents: cents * shownSign,
	};
}

/**
 * The amount is the first money token that fills a whole column: the
 * description can mention other amounts, and a balance column can follow the
 * amount. Without such a column, the last token is the amount, because
 * description text comes before it.
 */
function findAmountColumn(text: string): RegExpExecArray | undefined {
	let last: RegExpExecArray | undefined;
	for (const found of text.matchAll(new RegExp(AMOUNT_RE.source, "g"))) {
		const before = text.slice(0, found.index).trimEnd();
		const after = text.slice(found.index + found[0].length).trimStart();
		if (
			(before === "" || before.endsWith(",")) &&
			(after === "" || after.startsWith(","))
		) {
			return found;
		}
		last = found;
	}
	return last;
}

function inferActivityStatus(text: string): CurrentActivityStatus {
	if (PENDING_RE.test(text)) {
		return "pending";
	}
	if (POSTED_RE.test(text)) {
		return "posted";
	}
	return "unknown";
}

function activityCalendarDate(
	month: number,
	day: number,
	yearRaw: string | undefined,
	referenceDateIso: string,
): string | null {
	if (yearRaw) {
		const year =
			yearRaw.length === 2 ? Number(`20${yearRaw}`) : Number(yearRaw);
		return calendarDate(year, month, day);
	}
	const reference = CALENDAR_ISO_RE.exec(referenceDateIso);
	if (
		!reference ||
		!calendarDate(
			Number(reference[1]),
			Number(reference[2]),
			Number(reference[3]),
		)
	)
		return null;
	let year = Number(reference[1]);
	// The most recent occurrence not after the scrape day (at most one year
	// back). Do not normalize an impossible day or search older leap years.
	if (
		month > Number(reference[2]) ||
		(month === Number(reference[2]) && day > Number(reference[3]))
	)
		year -= 1;
	return calendarDate(year, month, day);
}

function parseVisibleDate(
	text: string,
	referenceDateIso: string,
): string | null {
	const month = DATE_MONTH_RE.exec(text);
	if (month?.[1] && month[2]) {
		const monthNum =
			MONTH_INDEX[month[1].toLowerCase().replace(MONTH_DOT_RE, "")];
		if (monthNum)
			return activityCalendarDate(
				Number(monthNum),
				Number(month[2]),
				month[3],
				referenceDateIso,
			);
	}
	const numeric = DATE_NUMERIC_RE.exec(text);
	if (numeric?.[1] && numeric[2]) {
		return activityCalendarDate(
			Number(numeric[1]),
			Number(numeric[2]),
			numeric[3],
			referenceDateIso,
		);
	}
	return null;
}

function extractUiTransactionId(el: Element): string | null {
	for (const attr of UI_TRANSACTION_ID_ATTRS) {
		const value = el.getAttribute(attr);
		if (
			value &&
			HASHED_ID_RE.test(value) &&
			!POSITIONAL_CURRENT_ACTIVITY_ID_RE.test(value)
		) {
			return value;
		}
	}
	return null;
}

function normalizeDescription(text: string, amountRe = AMOUNT_RE): string {
	return normWhitespace(
		text
			.replace(/\u2212/g, "-")
			.replace(amountRe, " ")
			.replace(DATE_MONTH_RE, " ")
			.replace(DATE_NUMERIC_RE, " ")
			.replace(/\b(Pending|Posted|Completed)\b/gi, " "),
	);
}

function parseMdsActivityDataValues(
	raw: string,
	referenceDateIso: string,
	accountType: ChaseAccountType,
): Omit<CurrentActivityRow, "occurrence" | "ui_transaction_id"> | null {
	const normalizedRaw = raw.replace(/\u2212/g, "-");
	// A pending Date column can contain "Pending (N)", which is not money.
	const firstComma = normalizedRaw.indexOf(",");
	const searchStart =
		firstComma >= 0 && PENDING_RE.test(normalizedRaw.slice(0, firstComma))
			? firstComma + 1
			: 0;
	const afterDate = normalizedRaw.slice(searchStart);
	const marked = findAmountColumn(afterDate);
	const bare = [...afterDate.matchAll(MDS_BARE_AMOUNT_RE)].at(-1);
	// Preserve a marked whole-column amount; a later bare field may be a balance.
	// An amount merely quoted in the description must not hide the final bare amount.
	const markedBefore = marked ? afterDate.slice(0, marked.index).trimEnd() : "";
	const markedAfter = marked
		? afterDate.slice(marked.index + marked[0].length).trimStart()
		: "";
	const markedColumn =
		(!markedBefore || markedBefore.endsWith(",")) &&
		(!markedAfter || markedAfter.startsWith(","));
	const useBare = Boolean(bare && (!marked || !markedColumn));
	// Two bare numeric columns in a row cannot be told apart (amount, then
	// running balance). Never guess which is the amount; the row is reported
	// as unreadable.
	if (
		useBare &&
		bare &&
		MDS_BARE_AMOUNT_COLUMN_END_RE.test(afterDate.slice(0, bare.index))
	) {
		return null;
	}
	const amount = useBare ? bare?.[1] : marked?.[0];
	if (!amount) return null;
	const amountOffset =
		searchStart +
		(useBare && bare
			? bare.index + bare[0].indexOf(amount)
			: (marked?.index ?? 0));
	// Extract before splitting: commas inside a dollar amount are not columns.
	const beforeAmount = normalizedRaw.slice(0, amountOffset);
	const withoutAmount =
		beforeAmount + normalizedRaw.slice(amountOffset + amount.length);
	const parts = withoutAmount
		.split(",")
		.map((part) => normWhitespace(part))
		.filter(Boolean);
	if (parts.length < 2) {
		return null;
	}

	// Keep the existing description boundary, ignoring columns after the amount.
	const amountIndex = beforeAmount
		.split(",")
		.map((part) => normWhitespace(part))
		.filter(Boolean).length;

	let activityDate: string | null = null;
	let descriptionStart = 1;
	let status = inferActivityStatus(parts[0] ?? "");
	const first = parts[0] ?? "";
	const second = parts[1] ?? "";

	if (status === "pending") {
		// Chase's dashboard activity table renders pending authorizations with
		// "Pending (N)" in the Date column and no per-row date. Use the fetch date
		// as the UI-visible activity date while keeping status=pending.
		activityDate = referenceDateIso;
	} else if (DATE_MONTH_RE.test(`${first}, ${second}`)) {
		activityDate = parseVisibleDate(`${first}, ${second}`, referenceDateIso);
		descriptionStart = 2;
		status = "posted";
	} else {
		activityDate = parseVisibleDate(first, referenceDateIso);
		status = activityDate ? "posted" : status;
	}

	if (!activityDate) {
		return null;
	}
	// A dated row can still say Pending in its status column, after the amount.
	if (parts.slice(amountIndex).some((part) => /^pending$/i.test(part))) {
		status = "pending";
	}

	const description = normalizeDescription(
		parts.slice(descriptionStart, amountIndex).join(", "),
		MDS_DESCRIPTION_AMOUNT_RE,
	);
	const amounts = activityAmount(amount, description, accountType);
	if (!amounts || !description || description.length > 240) {
		return null;
	}

	return {
		activity_date: activityDate,
		...amounts,
		description,
		memo: null,
		posted_date: status === "posted" ? activityDate : null,
		status,
	};
}

function isParseableCurrentActivityText(
	text: string,
	referenceDateIso: string,
): boolean {
	return Boolean(
		text &&
			DIGIT_RE.test(text) &&
			parseVisibleDate(text, referenceDateIso) &&
			AMOUNT_RE.test(text.replace(/\u2212/g, "-")),
	);
}

function hasParseableCurrentActivityDescendant(
	el: Element,
	referenceDateIso: string,
): boolean {
	for (const child of el.querySelectorAll<HTMLElement>(
		CURRENT_ACTIVITY_SELECTOR,
	)) {
		if (
			isParseableCurrentActivityText(
				normWhitespace(textOf(child)),
				referenceDateIso,
			)
		) {
			return true;
		}
	}
	return false;
}

/** What identifies a row that has no Chase id, as Chase shows it. */
function currentActivityContent(row: CurrentActivityRow): string {
	return [
		row.status,
		row.activity_date,
		row.posted_date ?? "",
		row.shown_amount_cents,
		row.description.toLowerCase(),
		// Only a repeat adds its number, so a lone row's id does not depend on it.
		...(row.occurrence > 0 ? [row.occurrence] : []),
	].join("|");
}

export function currentActivityId(
	accountId: string,
	row: CurrentActivityRow,
): string {
	return row.ui_transaction_id
		? `${accountId}|${row.ui_transaction_id}`
		: `${accountId}|fallback:${shortHash(currentActivityContent(row))}`;
}

/**
 * Collects rows once each. Two identical rows in one list are two charges, so
 * the second gets its own `occurrence`. The same row in another list is Chase
 * showing the list twice: it has the same occurrence and is dropped.
 */
function currentActivityCollector(): {
	add: (el: Element, row: Omit<CurrentActivityRow, "occurrence">) => void;
	rows: CurrentActivityRow[];
} {
	const rows: CurrentActivityRow[] = [];
	const seen = new Set<string>();
	const countsByList = new Map<Element | null, Map<string, number>>();
	return {
		rows,
		add(el, parsed): void {
			const row: CurrentActivityRow = { ...parsed, occurrence: 0 };
			const content = currentActivityContent(row);
			if (!row.ui_transaction_id) {
				const counts = countsByList.get(el.parentElement) ?? new Map();
				countsByList.set(el.parentElement, counts);
				row.occurrence = counts.get(content) ?? 0;
				counts.set(content, row.occurrence + 1);
			}
			const key = `${row.ui_transaction_id ?? ""}|${currentActivityContent(row)}`;
			if (!seen.has(key)) {
				seen.add(key);
				rows.push(row);
			}
		},
	};
}

function parseMdsCurrentActivityRow(
	el: Element,
	referenceDateIso: string,
	accountType: ChaseAccountType,
): Omit<CurrentActivityRow, "occurrence"> | null {
	const parsed = parseMdsActivityDataValues(
		el.getAttribute("data-values") ?? "",
		referenceDateIso,
		accountType,
	);
	if (!parsed) {
		return null;
	}
	return {
		...parsed,
		ui_transaction_id: extractUiTransactionId(el),
	};
}

function parseGenericCurrentActivityRow(
	el: Element,
	referenceDateIso: string,
	accountType: ChaseAccountType,
): Omit<CurrentActivityRow, "occurrence"> | null {
	const text = normWhitespace(textOf(el));
	if (!isParseableCurrentActivityText(text, referenceDateIso)) {
		return null;
	}
	if (hasParseableCurrentActivityDescendant(el, referenceDateIso)) {
		return null;
	}

	const activityDate = parseVisibleDate(text, referenceDateIso);
	const amounts = parseVisibleAmount(text, accountType);
	if (!(activityDate && amounts)) {
		return null;
	}

	const description = normalizeDescription(text);
	if (!description || description.length > 240) {
		return null;
	}

	const status = inferActivityStatus(text);
	return {
		activity_date: activityDate,
		...amounts,
		description,
		memo: null,
		posted_date: status === "posted" ? activityDate : null,
		status,
		ui_transaction_id: extractUiTransactionId(el),
	};
}

/**
 * Parse Chase account-activity DOM visible to the signed-in UI. This parser is
 * intentionally conservative: a candidate row must contain both a recognizable
 * date and amount, and the remaining text becomes the visible descriptor.
 */
export function parseCurrentActivityDom(
	html: string,
	referenceDateIso: string,
	accountType: ChaseAccountType = "unknown",
): CurrentActivityRow[] {
	return parseCurrentActivityDomWithCoverage(
		html,
		referenceDateIso,
		accountType,
	).rows;
}

export function parseCurrentActivityDomWithCoverage(
	html: string,
	referenceDateIso: string,
	accountType: ChaseAccountType = "unknown",
): { rows: CurrentActivityRow[]; unreadableRows: number } {
	const { document } = parseHTML(html);
	const { add, rows } = currentActivityCollector();
	let unreadableRows = 0;
	for (const el of document.querySelectorAll<HTMLElement>(
		CURRENT_ACTIVITY_MDS_ROW_SELECTOR,
	)) {
		const row = parseMdsCurrentActivityRow(el, referenceDateIso, accountType);
		if (row) {
			add(el, row);
		} else {
			const raw = el.getAttribute("data-values") ?? "";
			const [date = "", next = "", ...rest] = raw.split(",");
			const description = /^\s*\d{4}\s*$/.test(next)
				? rest.join(",")
				: [next, ...rest].join(",");
			if (
				(PENDING_RE.test(date) || parseVisibleDate(date, referenceDateIso)) &&
				/\p{L}/u.test(normalizeDescription(description))
			)
				unreadableRows++;
		}
	}

	for (const el of document.querySelectorAll<HTMLElement>(
		CURRENT_ACTIVITY_SELECTOR,
	)) {
		// A part of a row that was read above is not another row.
		if (el.closest(CURRENT_ACTIVITY_MDS_ROW_SELECTOR)) {
			continue;
		}
		// Chase activity tables often put broad "activity" ids/testids on
		// containers. Only parse leaf candidates so a wrapper around multiple
		// rows cannot synthesize duplicate aggregate rows.
		const row = parseGenericCurrentActivityRow(
			el,
			referenceDateIso,
			accountType,
		);
		if (row) {
			add(el, row);
		} else if (
			el.matches("tr") &&
			!el.querySelector(CURRENT_ACTIVITY_SELECTOR)
		) {
			const text = normWhitespace(textOf(el));
			if (
				parseVisibleDate(text, referenceDateIso) &&
				/\p{L}/u.test(normalizeDescription(text))
			)
				unreadableRows++;
		}
	}
	return { rows, unreadableRows };
}

// ─── Statements DOM parsing ──────────────────────────────────────────────

interface AccordionInfo {
	label: string;
	tableIdx: string | undefined;
}

function collectAccordions(document: Document): Map<string, string> {
	const accordions: AccordionInfo[] = [
		...document.querySelectorAll<HTMLElement>(
			'[id^="button-documentsAccordion-"]',
		),
	].map((b): AccordionInfo => {
		const m = ACCORDION_ID_RE.exec(b.id);
		return {
			tableIdx: m?.[1],
			label: normWhitespace(textOf(b)),
		};
	});
	const accountByTableIdx = new Map<string, string>();
	for (const a of accordions) {
		if (a.tableIdx) {
			accountByTableIdx.set(a.tableIdx, a.label);
		}
	}
	return accountByTableIdx;
}

function findParentRow(el: Element): Element | null {
	let tr: Element | null = el;
	while (tr && tr.tagName !== "TR") {
		tr = tr.parentElement;
	}
	return tr;
}

/**
 * Enumerate the statement rows rendered on Chase's Statements & Documents
 * page. Mirrors the prior page.evaluate() body, now run via linkedom in
 * Node. Each statement row maps to one monthly PDF download anchor.
 *
 * Only rows whose doc_kind matches /statement/i are returned — tax
 * documents and other row kinds are skipped at the parse layer so the
 * caller doesn't need to filter.
 */
export function parseStatementsListDom(html: string): StatementRow[] {
	const { document } = parseHTML(html);
	const accountByTableIdx = collectAccordions(document);
	const anchors = [...document.querySelectorAll<HTMLElement>("a[id]")].filter(
		(el) => ANCHOR_ID_RE.test(el.id ?? ""),
	);
	const rows: StatementRow[] = [];
	for (const a of anchors) {
		const anchorId = a.id ?? "";
		const m = TABLE_ROW_RE.exec(anchorId);
		const tableIdx = m?.[1];
		const rowIdx = m?.[2];
		const tr = findParentRow(a);
		const cells: Element[] = tr ? [...tr.querySelectorAll("td, th")] : [];
		const date_delivered_raw = textOf(cells[0]).trim();
		const doc_kind = textOf(cells[1]).trim();
		if (!(doc_kind && STATEMENT_RE.test(doc_kind))) {
			continue;
		}
		const account_reference = tableIdx
			? (accountByTableIdx.get(tableIdx) ?? null)
			: null;
		const title = [date_delivered_raw, doc_kind, account_reference]
			.filter(Boolean)
			.join(" ");
		rows.push({
			rowAnchorId: anchorId,
			tableIdx,
			rowIdx,
			date_delivered_raw,
			doc_kind,
			account_reference,
			title,
		});
	}
	return rows;
}

/**
 * Resolve a statement row's `account_reference` text (e.g.
 * "SAPPHIRE PREFERRED (...9241)") to the stable Chase internal account id
 * from our accounts array. Matches last-four first, then name substring.
 */
export function resolveAccountIdForRow(
	row: StatementRow,
	accounts: readonly ChaseAccount[],
): string | null {
	if (!row.account_reference) {
		return null;
	}
	const last4Match = STATEMENT_LAST_FOUR_RE.exec(row.account_reference);
	if (last4Match?.[1]) {
		const byLast4 = accounts.find((a) => a.last_four === last4Match[1]);
		if (byLast4) {
			return byLast4.internal_id;
		}
	}
	const refLower = row.account_reference.toLowerCase();
	const byName = accounts.find(
		(a) => a.name && refLower.includes(a.name.toLowerCase()),
	);
	return byName ? byName.internal_id : null;
}

// ─── QFX structural extraction ───────────────────────────────────────────

export interface QfxExtractionIntegrity {
	rawCandidateCount: number;
	extractedCount: number;
	malformedCount: number;
	sourceShapeValid: boolean;
}

/**
 * The currency TRNAMT is denominated in. OFX lets a STMTTRN override the
 * statement's CURDEF with a <CURRENCY> aggregate, whose CURSYM then names
 * the amount's currency. <ORIGCURRENCY> is the opposite case: TRNAMT is
 * already converted to CURDEF, so it does not change the label.
 *
 * Returns null when the row states a currency that cannot be read: labelling
 * that amount with the statement default would assert a currency the source
 * contradicts.
 */
function transactionCurrency(
	txn: OfxValue,
	statementCurrency: string,
): string | null {
	const stated = ofxGet(txn, "CURRENCY");
	if (stated === undefined) {
		return statementCurrency;
	}
	const symbol = normalizeCurrencyCode(
		ofxString(ofxGet(stated, "CURSYM")) ?? "",
	);
	return QFX_CURRENCY_SYMBOL_RE.test(symbol) ? symbol : null;
}

/**
 * ISO 4217 codes are upper case, but OFX writers do not all follow that
 * (`<CURDEF>usd`). Compare and emit them in upper case so a lower-case code
 * names the same currency instead of failing the records' `^[A-Z]{3}$` check.
 */
export function normalizeCurrencyCode(code: string): string {
	return code.trim().toUpperCase();
}

function extractTransactions(
	stmt: OfxValue,
	currency: string,
): { transactions: QfxTransaction[]; integrity: QfxExtractionIntegrity } {
	const trList = ofxGet(stmt, "BANKTRANLIST");
	const rawTxns = ofxGet(trList, "STMTTRN");
	let txnArray: OfxValue[];
	if (Array.isArray(rawTxns)) {
		txnArray = rawTxns;
	} else if (rawTxns !== undefined) {
		txnArray = [rawTxns];
	} else {
		txnArray = [];
	}
	// Count source candidates before any identity/date filtering.
	const rawCandidateCount = txnArray.length;
	const transactions: QfxTransaction[] = [];
	for (const t of txnArray) {
		const amtStr = (ofxString(ofxGet(t, "TRNAMT")) ?? "").trim();
		const txnCurrency = transactionCurrency(t, currency);
		const amountCents = currencyMinorUnits(Number(amtStr), txnCurrency);
		const fitid = ofxString(ofxGet(t, "FITID")) ?? "";
		const date = ofxDateToIso(ofxGet(t, "DTPOSTED"));
		const parsedDate = date ? Date.parse(`${date}T00:00:00.000Z`) : Number.NaN;
		if (
			!(
				txnCurrency &&
				QFX_TRANSACTION_AMOUNT_RE.test(amtStr) &&
				Number.isFinite(Number(amtStr)) &&
				Number.isSafeInteger(amountCents) &&
				fitid.trim() &&
				date &&
				Number.isFinite(parsedDate) &&
				new Date(parsedDate).toISOString().slice(0, 10) === date
			)
		) {
			continue;
		}
		transactions.push({
			fitid,
			date,
			amount_cents: amountCents,
			currency: txnCurrency,
			type: ofxString(ofxGet(t, "TRNTYPE")),
			name: ofxString(ofxGet(t, "NAME")),
			memo: ofxString(ofxGet(t, "MEMO")),
			check_number: ofxString(ofxGet(t, "CHECKNUM")),
			reference_number: ofxString(ofxGet(t, "REFNUM")),
		});
	}
	return {
		transactions,
		integrity: {
			rawCandidateCount,
			extractedCount: transactions.length,
			malformedCount: rawCandidateCount - transactions.length,
			sourceShapeValid: isOfxRecord(trList) || trList === "",
		},
	};
}

function extractBalance(
	stmt: OfxValue,
	currency: string,
): Pick<QfxExtracted, "balance" | "balanceUnreadable"> {
	const ledgerBal = ofxGet(stmt, "LEDGERBAL");
	const availBal = ofxGet(stmt, "AVAILBAL");
	if (ledgerBal === undefined && availBal === undefined) {
		return { balance: null };
	}
	const asOf = ofxDateToFullIso(
		ofxGet(ledgerBal, "DTASOF") ?? ofxGet(availBal, "DTASOF"),
	);
	if (!asOf || !parseIsoInstant(asOf)) {
		return { balance: null, balanceUnreadable: true };
	}
	const ledgerAmt = ofxNumber(ofxGet(ledgerBal, "BALAMT"));
	const availAmt = ofxNumber(ofxGet(availBal, "BALAMT"));
	const amountUnreadable =
		(ledgerBal !== undefined && ledgerAmt === null) ||
		(availBal !== undefined && availAmt === null);
	return {
		...(amountUnreadable ? { balanceUnreadable: true as const } : {}),
		balance: {
			as_of: asOf,
			ledger_cents:
				ledgerAmt === null ? null : currencyMinorUnits(ledgerAmt, currency),
			available_cents:
				availAmt === null ? null : currencyMinorUnits(availAmt, currency),
			currency,
		},
	};
}

/**
 * Walk an ofx-js parsed structure and extract our canonical shape.
 * Credit cards live under CREDITCARDMSGSRSV1 > CCSTMTTRNRS > CCSTMTRS;
 * checking/savings under BANKMSGSRSV1 > STMTTRNRS > STMTRS. Structures
 * are otherwise parallel.
 */
export function extractFromQfx(
	parsed: unknown,
): QfxExtracted & { integrity: QfxExtractionIntegrity } {
	const root: OfxValue = ofxGet(parsed, "OFX") ?? parsed;
	if (!isOfxRecord(root)) {
		return {
			transactions: [],
			balance: null,
			balanceUnreadable: true,
			integrity: {
				rawCandidateCount: 0,
				extractedCount: 0,
				malformedCount: 0,
				sourceShapeValid: false,
			},
		};
	}

	const cc = ofxGet(
		ofxGet(ofxGet(root, "CREDITCARDMSGSRSV1"), "CCSTMTTRNRS"),
		"CCSTMTRS",
	);
	const bank = ofxGet(
		ofxGet(ofxGet(root, "BANKMSGSRSV1"), "STMTTRNRS"),
		"STMTRS",
	);
	let stmt: OfxValue = null;
	if (isOfxRecord(cc)) {
		stmt = cc;
	} else if (isOfxRecord(bank)) {
		stmt = bank;
	}
	if (!stmt) {
		return {
			transactions: [],
			balance: null,
			balanceUnreadable: true,
			integrity: {
				rawCandidateCount: 0,
				extractedCount: 0,
				malformedCount: 0,
				sourceShapeValid: false,
			},
		};
	}

	const curdef = ofxString(ofxGet(stmt, "CURDEF"));
	const currency = curdef === null ? "USD" : normalizeCurrencyCode(curdef);
	const { transactions, integrity } = extractTransactions(stmt, currency);
	return { transactions, ...extractBalance(stmt, currency), integrity };
}

// ─── Activity choice (cursor + scope → ActivityKind) ─────────────────────

// Minimal shape for the time_range slice we consume from StreamScope,
// duplicated here so parsers.ts doesn't reach into connector-runtime.ts.
interface TimeRange {
	since?: string;
	until?: string;
}

export interface StreamScopeLike {
	time_range?: TimeRange;
}

/**
 * How far before the saved position an export starts. A transaction can be
 * listed weeks after the date it posted on, so later ones may have been seen
 * first. Ids are stable, so reading a day again stores nothing twice.
 */
const TRANSACTION_OVERLAP_DAYS = 45;

const MS_PER_DAY = 86_400_000;

/**
 * Whole days between two YYYY-MM-DD dates, or null when either is not a
 * usable date. The caller treats null as "no usable position".
 */
export function cursorAgeInDays(
	maxSeenDate: string,
	runDate: string,
): number | null {
	const seen = Date.parse(`${maxSeenDate.slice(0, 10)}T00:00:00Z`);
	const now = Date.parse(`${runDate.slice(0, 10)}T00:00:00Z`);
	if (!(Number.isFinite(seen) && Number.isFinite(now))) {
		return null;
	}
	return Math.floor((now - seen) / MS_PER_DAY);
}

export function hasInvalidActivityTimeRange(
	range: StreamScopeLike["time_range"],
): boolean {
	const since = range?.since,
		until = range?.until;
	return (
		(since != null && !Number.isFinite(Date.parse(since))) ||
		(until != null && !Number.isFinite(Date.parse(until))) ||
		(since != null && until != null && Date.parse(since) > Date.parse(until))
	);
}

/**
 * The day it is in Hawaii, the last US state to begin one. UTC is a day ahead
 * of the US every evening, and an export can't end on a day that has not begun.
 */
function dayBegunInEveryState(runTime: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: "Pacific/Honolulu",
	}).format(new Date(runTime));
}

/**
 * Pick the QFX download "activity" option for an account:
 *   1. an explicit scope time_range, as a date range;
 *   2. a saved position with no gaps before it, as a date range that starts
 *      some weeks earlier;
 *   3. otherwise "all".
 *
 * "Since last statement" is never used. It starts at the last statement, not
 * at the saved position, so when a statement closed after the last run it
 * leaves out the days between the two, and the position then moves past them.
 */
export function chooseActivity(
	requested: Map<string, StreamScopeLike>,
	state: TransactionsStateShape,
	stream: string,
	accountId: string,
	runDate: string,
): ActivityChoice {
	const today = dayBegunInEveryState(runDate);
	const streamScope = requested.get(stream);
	const timeRange = streamScope?.time_range;
	if (
		(timeRange?.since || timeRange?.until) &&
		!hasInvalidActivityTimeRange(timeRange)
	) {
		const dayUpToNow = (time: string): string => {
			const day = new Date(Date.parse(time)).toISOString().slice(0, 10);
			return day < today ? day : today;
		};
		return {
			activity: "date_range",
			dateRange: {
				from: timeRange.since ? dayUpToNow(timeRange.since) : undefined,
				to: timeRange.until ? dayUpToNow(timeRange.until) : today,
			},
		};
	}
	const cursor = state.per_account?.[accountId];
	const age = cursor?.max_seen_date
		? cursorAgeInDays(cursor.max_seen_date, today)
		: null;
	if (age === null || !cursor?.no_gaps) {
		return { activity: "all" };
	}
	const daysBack = Math.max(age, 0) + TRANSACTION_OVERLAP_DAYS;
	return {
		activity: "date_range",
		dateRange: {
			from: new Date(Date.parse(today) - daysBack * MS_PER_DAY)
				.toISOString()
				.slice(0, 10),
			to: today,
		},
	};
}

/**
 * Drop `per_account` cursors for accounts the current run did not discover,
 * and report which ones were dropped.
 *
 * Why this matters: the cursor map was carried forward wholesale, so an
 * account that disappeared from `discoverAccounts()` kept its cursor
 * forever. That is not merely untidy — the stale entry is indistinguishable
 * from a live one, so the account is skipped silently with no gap emitted
 * and nothing ever reports that it stopped being collected.
 *
 * `dropped` is returned rather than logged here so the caller can surface it
 * as a real finding. An account vanishing from discovery is exactly the kind
 * of event that should be visible: it may be a closed account (fine) or a
 * discovery regression (not fine), and this function deliberately does not
 * guess which.
 *
 * `known` is the set of accounts discovered THIS run. When discovery itself
 * failed the caller must not call this with an empty set — pruning against a
 * failed discovery would erase every cursor. See the caller's guard.
 */
export function prunePerAccountCursors(
	perAccount: Record<string, TransactionCursor>,
	known: ReadonlySet<string>,
): { kept: Record<string, TransactionCursor>; dropped: string[] } {
	const kept: Record<string, TransactionCursor> = {};
	const dropped: string[] = [];
	for (const [accountId, cursor] of Object.entries(perAccount)) {
		if (known.has(accountId)) {
			kept[accountId] = cursor;
		} else {
			dropped.push(accountId);
		}
	}
	return { kept, dropped };
}

// ─── Public labels used by the click-path (exported for entry point) ──────

export const ACTIVITY_LABELS: Record<ActivityKind, string> = {
	all: "All transactions",
	since_last_statement: "Since last statement",
	year_to_date: "Year to date",
	last_year: "Last year",
	current: "Current display, including filters",
	date_range: "Choose a date range",
};
