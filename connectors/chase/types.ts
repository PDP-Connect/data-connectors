// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Parsed shapes for the Chase connector. Extracted from index.ts so
// parsers.ts and tests can import them without pulling in the Playwright-
// flavored runtime entry.

import type { StatementContentFingerprint } from "../../packages/polyfill-connectors/src/statement-content-fingerprint.ts";

export type ChaseAccountType =
	| "credit_card"
	| "checking"
	| "savings"
	| "unknown";

export interface ChaseAccount {
	internal_id: string;
	last_four: string | null;
	name: string;
	type: ChaseAccountType;
}

export type ActivityKind =
	| "all"
	| "since_last_statement"
	| "year_to_date"
	| "last_year"
	| "current"
	| "date_range";

export interface DateRange {
	from?: string | undefined;
	to?: string | undefined;
}

export interface DownloadOptions {
	activity?: ActivityKind;
	dateRange?: DateRange;
}

export interface DownloadSuccess {
	activity: ActivityKind;
	downloaded: true;
	qfxPath: string;
}

export interface DownloadFailure {
	downloaded: false;
	error: string;
}

export interface DownloadNoActivity {
	activity: ActivityKind;
	noActivity: true;
}

export type DownloadResult =
	| DownloadSuccess
	| DownloadFailure
	| DownloadNoActivity;

export interface DateFillOk {
	ok: true;
}

export interface DateFillErr {
	error: string;
	ok: false;
}

export type DateFillResult = DateFillOk | DateFillErr;

export interface StatementRow {
	account_reference: string | null;
	date_delivered_raw: string;
	doc_kind: string;
	rowAnchorId: string;
	rowIdx: string | undefined;
	tableIdx: string | undefined;
	title: string;
}

export interface StatementDownloadOk {
	content: StatementContentFingerprint;
	ok: true;
	pdfPath: string;
	pdfSha256: string;
}

export interface StatementDownloadErr {
	error: string;
	ok: false;
}

export type StatementDownloadResult =
	| StatementDownloadOk
	| StatementDownloadErr;

export interface QfxTransaction {
	amount_cents: number;
	check_number: string | null;
	currency: string;
	date: string | null;
	fitid: string;
	memo: string | null;
	name: string | null;
	reference_number: string | null;
	type: string | null;
}

export interface QfxBalance {
	as_of: string;
	available_cents: number | null;
	/** The statement's CURDEF, which BALAMT is denominated in. */
	currency: string;
	ledger_cents: number | null;
}

export interface QfxExtracted {
	balance: QfxBalance | null;
	/** The statement was unreadable, or a balance block had a missing date or amount. */
	balanceUnreadable?: true;
	transactions: QfxTransaction[];
}

export type CurrentActivityStatus = "pending" | "posted" | "unknown";

export interface CurrentActivityRow {
	activity_date: string;
	/** Negative for money out, for every account type. */
	amount_cents: number;
	description: string;
	memo: string | null;
	/** 0 for the first of several identical rows in one list, then 1, 2, … */
	occurrence: number;
	posted_date: string | null;
	/** The amount with the sign Chase's own text gives it. Part of the record
	 *  id, so it stays as it was when `amount_cents` is corrected. */
	shown_amount_cents: number;
	status: CurrentActivityStatus;
	ui_transaction_id: string | null;
}

export interface DashboardDiagnostics {
	body_preview: string;
	income_capture_description_count: number;
	income_capture_heading_count: number;
	title: string;
	url: string;
}

export interface TransactionCursor {
	last_activity?: string;
	last_fetched_at?: string;
	max_seen_date?: string | null;
	/** Everything Chase listed up to `max_seen_date` was read. */
	no_gaps?: boolean;
	/** First day of a file that started after `max_seen_date`, and so held it. For
	 *  a file without rows, the day it was read; that one stays once accepted. */
	late_start?: string;
}

export interface TransactionsStateShape {
	per_account?: Record<string, TransactionCursor | undefined>;
}

export interface ActivityChoice {
	activity: ActivityKind;
	dateRange?: DateRange;
}

// OFX parser output is deeply nested, loosely typed, and varies by ofx-js
// version. We model only what we read as nested `unknown`-backed objects.
export type OfxValue = unknown;
export type OfxRecord = Record<string, OfxValue>;
