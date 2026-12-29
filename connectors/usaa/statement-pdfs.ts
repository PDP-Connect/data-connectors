// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * USAA statement-PDF archive + parser.
 *
 * Phase A: for each row in /my/documents, drive the "Options" kebab -> "Download"
 * menu to trigger the PDF download. Save each PDF to
 *   <connector-artifact-root>/usaa/statements/<account_id>/<YYYY-MM>-<hash>.pdf
 * and return an array of hydrated-statement records (pdf_path, pdf_sha256,
 * document_url as file://) alongside pdf bytes.
 *
 * Phase B: run each PDF through pdf-parse, split the transaction table by
 * known USAA statement templates, and emit transactions with
 *   source: "pdf_statement_<YYYY-MM>"
 * The same transaction has another id in the CSV export, because USAA words it
 * differently there. `emitPdfStatementTransactions` pairs the two.
 *
 * Selector strategy (live capture deferred — see design-notes/usaa-historical-
 * coverage-gap.md). The /my/documents UI on 2026-04-19 showed a table of rows
 * with the final cell containing an "Options" control; clicking it opens a
 * small menu with a "Download" item that fires a PDF download. The selectors
 * below try several shapes in order so the first-run failure emits diagnostics
 * rather than silently broken. If all fail we fall back to opening the row
 * link (`<a>`) which USAA sometimes surfaces as a direct-PDF link.
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, Locator, Page } from "playwright";
import {
	attachBodyResponseQueue,
	type BodyResponseDiagnostics,
	type BodyResponseQueue,
	isLikelyPdfResponseBody,
	waitForOptionalBodyResponse,
} from "../../packages/polyfill-connectors/src/browser-artifact-response.ts";
import { resolveConnectorArtifactDir } from "../../packages/polyfill-connectors/src/connector-artifact-root.ts";
import {
	attachDownloadQueue,
	type DownloadQueue,
} from "../../packages/polyfill-connectors/src/download-queue.ts";
import type { CaptureSession } from "../../packages/polyfill-connectors/src/fixture-capture.ts";
import { readPlaywrightDownloadBuffer } from "../../packages/polyfill-connectors/src/playwright-download.ts";
import {
	extractStatementContentFingerprint,
	extractStatementPdfTextAndPages,
} from "../../packages/polyfill-connectors/src/statement-content-fingerprint.ts";
import {
	currencyToCentsFromStatement as _currencyFromStatement,
	detectStatementClosing,
	detectStatementYear,
	hashId,
	isoDate,
	parseCreditCardEra,
	parseModernCheckingEra,
	fileUrlForPath as parsersFileUrlForPath,
	safeAccountSlug,
	sha256Hex,
	yearMonthFromDate,
} from "./parsers.ts";
import {
	extractPeriodBalances,
	reconcileStatementPeriod,
	type StatementReconciliation,
} from "./statement-reconciliation.ts";
import type {
	DownloadFail,
	DownloadFailReason,
	DownloadResult,
	HydratedStatement,
	ParsedStatementTxn,
	ParseMeta,
	StatementClosing,
	StatementDownloadDiagnostic,
	StatementKind,
	StatementResponseDiagnostic,
	StatementRow,
	StatementTxnRecord,
} from "./types.ts";

// Downloaded statement PDFs are durable: emitted records carry `pdf_path` /
// `document_url` pointing at these files. They live on the deployment-owned
// artifact root, not under homedir(), which the documented single-volume
// deployment discards on container replacement. See
// src/connector-artifact-root.ts.
const STATEMENT_ROOT = resolveConnectorArtifactDir("usaa", ["statements"]).root;

// ─── Selector regexes (kept here; Node-side, not pure data) ──────────────
const OPTIONS_BUTTON_TEXT_RE = /^\s*(Options|More|\.{3})\s*$/i;
const DOWNLOAD_MENU_ITEM_RE = /download/i;
const DOWNLOAD_BUTTON_TEXT_RE = /^\s*Download( PDF)?\s*$/i;
const DOCUMENTS_PATH_RE = /\/my\/documents/;
const CHECK_NUMBER_RE = /CHECK\s*#?\s*0*(\d+)/i;

// ─── Timing constants ────────────────────────────────────────────────────
const DOWNLOAD_TIMEOUT_MS = 45_000;
const RESPONSE_FALLBACK_GRACE_MS = 3000;
const DOCUMENTS_NAV_TIMEOUT_MS = 30_000;
const DOCUMENTS_RELOAD_SETTLE_MS = 5000;
const CLICK_TIMEOUT_MS = 5000;
const OPTIONS_MENU_SETTLE_MS = 500;
const ROW_JITTER_MS = 400;

// ─── Tiny helpers ────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

function structuralErrorClass(error: unknown): "Error" | "unknown" {
	return error instanceof Error ? "Error" : "unknown";
}

function structuralErrorDiagnostic(
	error: unknown,
): StatementDownloadDiagnostic {
	return { error_class: structuralErrorClass(error) };
}

export function buildUsaaStatementMenuDiagnostic({
	downloadCandidateCount,
	menuActionCount,
	menuItemCount,
	menuPresent,
}: {
	downloadCandidateCount: number;
	menuActionCount: number;
	menuItemCount: number;
	menuPresent: boolean;
}): StatementDownloadDiagnostic {
	return {
		menu: {
			action_count: menuActionCount,
			download_candidate_count: downloadCandidateCount,
			item_count: menuItemCount,
			present: menuPresent,
		},
	};
}

export function summarizeUsaaStatementResponseDiagnostics(
	diagnostics: BodyResponseDiagnostics,
): {
	response: StatementResponseDiagnostic;
} {
	const sourceCounts = { cdp: 0, playwright: 0 };
	for (const candidate of diagnostics.candidates) {
		sourceCounts[candidate.source] += 1;
	}
	return {
		response: {
			body_error_count: diagnostics.candidates.filter(
				(candidate) => candidate.reason === "body_error",
			).length,
			candidate_count: diagnostics.candidates.length,
			cdp_error: diagnostics.cdpError !== null,
			cdp_ready: diagnostics.cdpReady,
			matched_count: diagnostics.candidates.filter(
				(candidate) => candidate.reason === "matched",
			).length,
			source_counts: sourceCounts,
			status_codes: [
				...new Set(diagnostics.candidates.map((candidate) => candidate.status)),
			]
				.filter((status) => Number.isInteger(status))
				.slice(0, 8),
		},
	};
}

function attachPdfResponseQueue(page: Page): BodyResponseQueue {
	return attachBodyResponseQueue(page, {
		isExpectedBody: isLikelyPdfResponseBody,
		shouldInspect(headers) {
			const contentDisposition =
				headers["content-disposition"]?.toLowerCase() ?? "";
			const contentType = headers["content-type"]?.toLowerCase() ?? "";
			return (
				contentType.includes("pdf") ||
				contentDisposition.includes(".pdf") ||
				contentDisposition.includes("attachment")
			);
		},
	});
}

// ─── Download orchestration ──────────────────────────────────────────────

/**
 * Diagnostic-only instrumentation for the `pdf_download_timeout` hypothesis:
 * the Download menuitem may open a NEW page/tab that `attachDownloadQueue`
 * (page-scoped, see download-queue.ts:14-24) and `attachPdfResponseQueue`
 * cannot see. `context.on('page', ...)` fires for every new page/popup
 * created anywhere in the context, regardless of which page's click
 * triggered it — this is the direct, minimal way to confirm or rule out the
 * hypothesis from a single captured run, without guessing from a trace's
 * screenshot timeline. Best-effort and capture-gated: throws never reach the
 * caller, and with no CaptureSession this records nothing and costs nothing.
 */
function attachNewPageWatcher(
	context: BrowserContext | undefined,
	capture: CaptureSession | null | undefined,
	labelPrefix: string,
): { detach: () => void } {
	if (!(context && capture)) {
		return { detach: (): void => undefined };
	}
	let seq = 0;
	const onPage = (newPage: Page): void => {
		seq += 1;
		const label = `${labelPrefix}-new-page-${seq}`;
		// Fire-and-forget: a popup page can be short-lived (e.g. a PDF viewer
		// tab that immediately triggers its own download and closes), so this
		// must not block the click/consume race in the caller.
		capture.captureDom(newPage, label).catch((): undefined => undefined);
		process.stderr.write(
			`[usaa-statements] new page/popup observed during ${labelPrefix}: url=${newPage.url()} label=${label}\n`,
		);
	};
	context.on("page", onPage);
	return {
		detach(): void {
			context.off("page", onPage);
		},
	};
}

/**
 * Locate the per-row "Options" trigger. USAA's documents table renders as a
 * standard <table> with the trailing cell containing either a button labeled
 * "Options" / "..." or an icon-only button with aria-label containing
 * "Options" or "More". Try each in order; the first match wins.
 */
async function locateRowOptionsButton(row: Locator): Promise<Locator | null> {
	const candidates: Locator[] = [
		row
			.locator('button[aria-label*="Options" i], button[aria-label*="More" i]')
			.first(),
		row
			.locator(
				'[role="button"][aria-label*="Options" i], [role="button"][aria-label*="More" i]',
			)
			.first(),
		row.locator("button", { hasText: OPTIONS_BUTTON_TEXT_RE }).first(),
		// Icon-only kebab: last button in the last cell.
		row.locator("td").last().locator('button, [role="button"]').last(),
	];
	for (const c of candidates) {
		if (await c.count().catch(() => 0)) {
			return c;
		}
	}
	return null;
}

/**
 * Locate the "Download" / "Download PDF" menu item in an open menu. Menus
 * on USAA's SPA are usually `[role="menu"]` with `[role="menuitem"]`
 * children, but some legacy components use plain buttons/links. Try each.
 */
async function locateDownloadMenuItem(page: Page): Promise<Locator | null> {
	const candidates: Locator[] = [
		page
			.locator('[role="menuitem"]', { hasText: DOWNLOAD_MENU_ITEM_RE })
			.first(),
		page
			.locator('[role="menu"] a, [role="menu"] button', {
				hasText: DOWNLOAD_MENU_ITEM_RE,
			})
			.first(),
		page
			.locator("a, button")
			.filter({ hasText: DOWNLOAD_BUTTON_TEXT_RE })
			.first(),
	];
	for (const c of candidates) {
		if (await c.count().catch(() => 0)) {
			return c;
		}
	}
	return null;
}

async function consumeDownloadOrResponse({
	downloadQueue,
	responseQueue,
}: {
	downloadQueue: DownloadQueue;
	responseQueue: BodyResponseQueue;
}): Promise<{
	buffer: Buffer;
	diag?: StatementDownloadDiagnostic;
	suggestedFilename: string;
} | null> {
	const responsePromise = responseQueue.waitForNextResponse({
		timeoutMs: DOWNLOAD_TIMEOUT_MS,
	});
	const downloadPromise = downloadQueue.waitForNextDownload({
		timeoutMs: DOWNLOAD_TIMEOUT_MS,
	});
	try {
		const result = await Promise.any([
			responsePromise.then((raceResponse) => ({
				kind: "response" as const,
				response: raceResponse,
			})),
			downloadPromise.then((raceDownload) => ({
				download: raceDownload,
				kind: "download" as const,
			})),
		]);
		if (result.kind === "response") {
			return {
				buffer: result.response.body,
				suggestedFilename: result.response.suggestedFilename || "statement.pdf",
			};
		}

		try {
			const buffer = await readPlaywrightDownloadBuffer(result.download);
			if (buffer.length > 0) {
				return {
					buffer,
					suggestedFilename: result.download.suggestedFilename(),
				};
			}
		} catch (err) {
			const response = await waitForOptionalBodyResponse(
				responsePromise,
				RESPONSE_FALLBACK_GRACE_MS,
			);
			if (response) {
				return {
					buffer: response.body,
					diag: {
						bytes: response.body.length,
						error_class: structuralErrorClass(err),
						response_source: response.source,
					},
					suggestedFilename:
						response.suggestedFilename || result.download.suggestedFilename(),
				};
			}
			throw err;
		}
		const response = await waitForOptionalBodyResponse(
			responsePromise,
			RESPONSE_FALLBACK_GRACE_MS,
		);
		if (response) {
			return {
				buffer: response.body,
				diag: {
					bytes: response.body.length,
					download_empty: true,
					response_source: response.source,
				},
				suggestedFilename:
					response.suggestedFilename || result.download.suggestedFilename(),
			};
		}
		return null;
	} catch (err) {
		return {
			buffer: Buffer.alloc(0),
			diag: {
				error_class: structuralErrorClass(err),
				response: summarizeUsaaStatementResponseDiagnostics(
					responseQueue.diagnostics(),
				).response,
			},
			suggestedFilename: "statement.pdf",
		};
	}
}

/** Fallback path: the row has a direct <a href="*.pdf"> link. */
async function downloadViaDirectLink(
	page: Page,
	row: Locator,
): Promise<DownloadResult | null> {
	const link = row.locator('a[href$=".pdf"], a[href*=".pdf?"]').first();
	if (!(await link.count().catch(() => 0))) {
		return null;
	}
	const downloadQueue = attachDownloadQueue(page);
	const responseQueue = attachPdfResponseQueue(page);
	await responseQueue.ready;
	try {
		await link.click({ timeout: CLICK_TIMEOUT_MS }).catch(() => {
			/* ignore */
		});
		const result = await consumeDownloadOrResponse({
			downloadQueue,
			responseQueue,
		});
		if (!result) {
			return { ok: false, reason: "download_empty" };
		}
		if (result.buffer.length === 0) {
			return {
				ok: false,
				reason: "download_timeout",
				diag: result.diag ?? null,
			};
		}
		return {
			ok: true,
			buffer: result.buffer,
			suggestedFilename: result.suggestedFilename,
		};
	} catch (err) {
		return {
			ok: false,
			reason: "direct_link_failed",
			diag: structuralErrorDiagnostic(err),
		};
	} finally {
		downloadQueue.detach();
		responseQueue.detach();
	}
}

/** Open the per-row Options menu. Returns the DownloadResult on failure, null on success. */
async function openOptionsMenu(optBtn: Locator): Promise<DownloadFail | null> {
	try {
		await optBtn.click({ timeout: CLICK_TIMEOUT_MS });
		return null;
	} catch (err) {
		return {
			ok: false,
			reason: "options_click_failed",
			diag: structuralErrorDiagnostic(err),
		};
	}
}

/** Capture structural menu facts + dismiss the menu when no Download menuitem was found. */
async function noDownloadMenuitemFailure(page: Page): Promise<DownloadFail> {
	const menuCount = await page
		.locator('[role="menu"]')
		.count()
		.catch(() => 0);
	const menuItemCount = await page
		.locator('[role="menu"] [role="menuitem"]')
		.count()
		.catch(() => 0);
	const menuActionCount = await page
		.locator('[role="menu"] a, [role="menu"] button')
		.count()
		.catch(() => 0);
	const downloadCandidateCount = await page
		.locator(
			'[role="menu"] [role="menuitem"], [role="menu"] a, [role="menu"] button',
		)
		.filter({ hasText: DOWNLOAD_MENU_ITEM_RE })
		.count()
		.catch(() => 0);
	await page.keyboard.press("Escape").catch(() => {
		/* ignore */
	});
	return {
		ok: false,
		reason: "no_download_menuitem",
		diag: buildUsaaStatementMenuDiagnostic({
			downloadCandidateCount,
			menuActionCount,
			menuItemCount,
			menuPresent: menuCount > 0,
		}),
	};
}

/** Click the Download menuitem and consume the resulting download. */
async function clickDownloadAndConsume(
	page: Page,
	dlItem: Locator,
	diagCapture?: { capture: CaptureSession | null | undefined; label: string },
): Promise<DownloadResult> {
	const downloadQueue = attachDownloadQueue(page);
	const responseQueue = attachPdfResponseQueue(page);
	await responseQueue.ready;
	// Diagnostic-only: DOM snapshot immediately before the click that is
	// hypothesized to open a page the page-scoped download/response queues
	// above cannot observe. Paired with attachNewPageWatcher (armed by the
	// caller for the whole batch) this is the direct evidence for whether
	// the Download menuitem opens a new page/tab. No-op without capture.
	if (diagCapture?.capture) {
		await diagCapture.capture
			.captureDom(page, `${diagCapture.label}-pre-click`)
			.catch((): undefined => undefined);
	}
	try {
		await dlItem.click({ timeout: CLICK_TIMEOUT_MS });
	} catch (err) {
		downloadQueue.detach();
		responseQueue.detach();
		await page.keyboard.press("Escape").catch(() => {
			/* ignore */
		});
		return {
			ok: false,
			reason: "download_click_failed",
			diag: structuralErrorDiagnostic(err),
		};
	}
	try {
		const result = await consumeDownloadOrResponse({
			downloadQueue,
			responseQueue,
		});
		await page.keyboard.press("Escape").catch(() => {
			/* ignore */
		});
		if (!result) {
			return { ok: false, reason: "download_empty" };
		}
		if (result.buffer.length === 0) {
			return {
				ok: false,
				reason: "download_timeout",
				diag: result.diag ?? null,
			};
		}
		return {
			ok: true,
			buffer: result.buffer,
			suggestedFilename: result.suggestedFilename,
		};
	} catch (err) {
		await page.keyboard.press("Escape").catch(() => {
			/* ignore */
		});
		return {
			ok: false,
			reason: "download_timeout",
			diag: structuralErrorDiagnostic(err),
		};
	} finally {
		downloadQueue.detach();
		responseQueue.detach();
	}
}

/**
 * Drive a single statement row to capture its PDF. Returns
 *   { ok: true, buffer, suggestedFilename } on success
 *   { ok: false, reason, diag }            on failure
 */
const cellText = (value: string | null | undefined): string =>
	(value ?? "").replace(/\s+/g, " ").trim();

/** Rows whose date was not read and that another listed row looks the same as:
 *  nothing tells which PDF belongs to which. */
function undatedLookalikes(
	statements: readonly StatementRow[],
): Set<StatementRow> {
	const firstByLook = new Map<string, StatementRow>();
	const lookalikes = new Set<StatementRow>();
	for (const s of statements) {
		if (s.date_delivered !== null) continue;
		const look = JSON.stringify([
			s.title,
			cellText(s.date_listed),
			cellText(s.account_reference),
		]);
		const first = firstByLook.get(look);
		if (first) lookalikes.add(first).add(s);
		else firstByLook.set(look, s);
	}
	return lookalikes;
}

/** True when the row still holds the statement it was listed as. The list on
 *  the page can change while earlier PDFs download. A date that was not read
 *  must show the same text as when it was listed. */
async function rowStillHolds(
	row: Locator,
	statement: StatementRow,
): Promise<boolean> {
	const [title = "", date = "", account = ""] = (
		await row.locator("td").allInnerTexts()
	).map(cellText);
	const sameDate =
		statement.date_delivered === null
			? date !== "" && date === cellText(statement.date_listed)
			: isoDate(date) === statement.date_delivered;
	return (
		title === (statement.title ?? "") &&
		sameDate &&
		account === cellText(statement.account_reference)
	);
}

async function downloadStatementFromRow({
	page,
	statement,
	capture,
	captureLabel,
}: {
	page: Page;
	statement: StatementRow;
	capture?: CaptureSession | null | undefined;
	captureLabel?: string | undefined;
}): Promise<DownloadResult> {
	const row = page.locator("tbody tr").nth(statement.rowIndex);
	if (!(await row.count().catch(() => 0))) {
		return { ok: false, reason: "row_missing" };
	}
	if (!(await rowStillHolds(row, statement).catch(() => false))) {
		return { ok: false, reason: "row_unverified" };
	}

	const optBtn = await locateRowOptionsButton(row);
	if (!optBtn) {
		const direct = await downloadViaDirectLink(page, row);
		return direct ?? { ok: false, reason: "no_options_affordance" };
	}

	const openErr = await openOptionsMenu(optBtn);
	if (openErr) {
		return openErr;
	}
	await sleep(OPTIONS_MENU_SETTLE_MS);

	const dlItem = await locateDownloadMenuItem(page);
	if (!dlItem) {
		return await noDownloadMenuitemFailure(page);
	}

	return await clickDownloadAndConsume(
		page,
		dlItem,
		captureLabel ? { capture, label: captureLabel } : undefined,
	);
}

/**
 * Persist a PDF to disk at ~/.pdpp/usaa-statements/<account_slug>/<YYYY-MM>-<sha8>.pdf.
 * Skips rewriting if the file already exists with the same content hash.
 * Returns { pdfPath, pdfSha256 }.
 */
async function persistPdf({
	buffer,
	accountId,
	dateDelivered,
}: {
	buffer: Buffer;
	accountId: string | null;
	dateDelivered: string | null;
}): Promise<{ pdfPath: string; pdfSha256: string }> {
	const pdfSha256 = sha256Hex(buffer);
	const slug = safeAccountSlug(accountId, "unknown");
	const dir = join(STATEMENT_ROOT, slug);
	await mkdir(dir, { recursive: true });
	const ym = yearMonthFromDate(dateDelivered);
	const pdfPath = join(dir, `${ym}-${pdfSha256.slice(0, 16)}.pdf`);
	// Re-write is a cheap idempotency guarantee; skip if already at same size.
	const existing = await stat(pdfPath).catch(() => null);
	if (!existing || existing.size !== buffer.length) {
		await writeFile(pdfPath, buffer);
	}
	return { pdfPath, pdfSha256 };
}

/** Defensively (re-)navigate to /my/documents if we're not already there. */
async function ensureOnDocumentsPage(page: Page): Promise<void> {
	if (DOCUMENTS_PATH_RE.test(page.url())) {
		return;
	}
	await page
		.goto("https://www.usaa.com/my/documents", {
			waitUntil: "domcontentloaded",
			timeout: DOCUMENTS_NAV_TIMEOUT_MS,
		})
		.catch(() => {
			throw new Error(
				"Unable to open the Documents page for statement downloads",
			);
		});
	await sleep(DOCUMENTS_RELOAD_SETTLE_MS);
	if (!DOCUMENTS_PATH_RE.test(page.url())) {
		throw new Error(
			"Unable to open the Documents page for statement downloads",
		);
	}
}

interface HydrateCallbacks {
	onProgress?:
		| ((p: { index: number; total: number; title: string | null }) => void)
		| undefined;
	onSkip?:
		| ((p: {
				statement: StatementRow;
				reason: DownloadFailReason;
				diag: StatementDownloadDiagnostic | null;
		  }) => void)
		| undefined;
}

/** Persist a single downloaded PDF and append to the hydrated list. */
async function persistHydratedStatement(
	statement: StatementRow,
	download: { buffer: Buffer; suggestedFilename: string },
	hydrated: HydratedStatement[],
	onSkip: HydrateCallbacks["onSkip"],
): Promise<void> {
	try {
		const { pdfPath, pdfSha256 } = await persistPdf({
			buffer: download.buffer,
			accountId: statement.account_id,
			dateDelivered: statement.date_delivered,
		});
		hydrated.push({
			statement,
			pdfPath,
			pdfSha256,
			content: await extractStatementContentFingerprint(download.buffer),
			buffer: download.buffer,
			suggestedFilename: download.suggestedFilename,
		});
	} catch (err) {
		if (onSkip) {
			onSkip({
				statement,
				reason: "persist_failed",
				diag: structuralErrorDiagnostic(err),
			});
		}
	}
}

/** Handle one statement row: download, persist, emit callbacks. */
async function hydrateOneStatement(
	page: Page,
	statement: StatementRow,
	total: number,
	hydrated: HydratedStatement[],
	{ onProgress, onSkip }: HydrateCallbacks,
	capture?: CaptureSession | null,
	isLookalike = false,
): Promise<void> {
	if (onProgress) {
		onProgress({
			index: statement.rowIndex,
			total,
			title: statement.title,
		});
	}
	const result = isLookalike
		? ({ ok: false, reason: "row_unverified", diag: null } as const)
		: await downloadStatementFromRow({
				page,
				statement,
				capture,
				captureLabel: capture
					? `statement-download-row-${statement.rowIndex}`
					: undefined,
			});
	if (!result.ok) {
		if (onSkip) {
			onSkip({
				statement,
				reason: result.reason,
				diag: result.diag ?? null,
			});
		}
		return;
	}
	await persistHydratedStatement(statement, result, hydrated, onSkip);
}

/**
 * Hydrate every row in the currently-loaded /my/documents table. Callers
 * pass `onRecord({ index, statement, result })` to react per-row as we go
 * (so the main connector can emit hydrated statement records incrementally
 * and still make progress if the page/session dies partway through).
 *
 * Returns an array of { statement, pdfPath, pdfSha256, buffer } for every
 * successful download, and emits SKIP-equivalent diagnostics via onSkip
 * for rows that failed.
 */
export async function hydrateStatementPdfs({
	page,
	statements,
	onProgress,
	onSkip,
	context,
	capture,
}: {
	page: Page;
	statements: StatementRow[];
	onProgress?: (p: {
		index: number;
		total: number;
		title: string | null;
	}) => void;
	onSkip?: (p: {
		statement: StatementRow;
		reason: DownloadFailReason;
		diag: StatementDownloadDiagnostic | null;
	}) => void;
	/**
	 * Optional. When supplied together with `capture`, arms a context-level
	 * `page` event watcher for the whole hydration batch — the direct test of
	 * the pdf_download_timeout hypothesis (does the Download menuitem open a
	 * new page the page-scoped download/response queues can't see). Neither
	 * changes collection behavior; both are diagnostic-only and no-op unless
	 * PDPP_CAPTURE_FIXTURES=1 / PDPP_CAPTURE_ON_FAILURE=1 armed `capture`.
	 */
	context?: BrowserContext | undefined;
	capture?: CaptureSession | null | undefined;
}): Promise<HydratedStatement[]> {
	const hydrated: HydratedStatement[] = [];
	if (!statements.length) {
		return hydrated;
	}
	await ensureOnDocumentsPage(page);

	const newPageWatcher = attachNewPageWatcher(
		context,
		capture,
		"statement-hydration",
	);
	const lookalikes = undatedLookalikes(statements);
	try {
		for (const s of statements) {
			await hydrateOneStatement(
				page,
				s,
				statements.length,
				hydrated,
				{
					onProgress,
					onSkip,
				},
				capture,
				lookalikes.has(s),
			);
			// Small jitter between rows so we don't visibly hammer USAA's SPA.
			await sleep(ROW_JITTER_MS);
		}
	} finally {
		newPageWatcher.detach();
	}
	return hydrated;
}

export function fileUrlForPath(p: string): string {
	return parsersFileUrlForPath(p);
}

// ─── Phase B: PDF -> transactions ─────────────────────────────────────────

/**
 * USAA statement PDFs have shifted formats over time. Known eras:
 *
 * Era A ("modern", ~2022-present):
 *   - Columns: Date | Description | Amount | Balance
 *   - Dates formatted "MM/DD" or "MM/DD/YY"
 *   - Transactions section titled "TRANSACTIONS" or "Account Activity"
 *
 * Era B ("legacy", ~2015-2022):
 *   - Similar column layout but with "Posting Date / Description / Amount"
 *   - May wrap long descriptions across two lines
 *
 * Era C ("credit card"):
 *   - Columns: Trans Date | Post Date | Description | Amount
 *   - Section "Transactions" per card-holder
 *
 * The type of the account selects the parser. If it reads nothing we emit a
 * structural SKIP_RESULT with the parser era and statement year; raw statement
 * text never enters the durable diagnostic payload.
 */

// Statement text extraction reuses the shared `pdf-parse` path so the USAA
// transaction-splitting parse and the content fingerprint hash identically and
// no second PDF library is introduced.
async function extractPdfText(buffer: Buffer): Promise<string> {
	return (await extractStatementPdfTextAndPages(buffer)).text;
}

/**
 * Determine the statement's closing context: prefer the in-PDF closing date,
 * then the period supplied by the statement index (YYYY-MM). Null when neither
 * gives one: a year is never guessed.
 */
function resolveClosing(
	text: string,
	period: string | null,
): StatementClosing | null {
	const fromText = detectStatementClosing(text);
	if (fromText) {
		return fromText;
	}
	if (period) {
		const [y, m] = period.split("-").map(Number);
		if (y && m) {
			return { closingYear: y, closingMonth: m };
		}
	}
	return null;
}

/** Parse with the parser for the kind of account. A statement of an account
 *  that is no longer on the dashboard has no known type: only a bank statement
 *  prints a beginning and an ending balance, and without them the parser that
 *  produced the most transactions wins. */
function runEraParsers(
	text: string,
	closing: StatementClosing,
	kind: StatementKind | null,
): { chosen: string | null; best: ParsedStatementTxn[] & { rejected?: number } } {
	const attempts: Array<{
		era: string;
		fn: (t: string, c: { closing: StatementClosing }) => ParsedStatementTxn[];
	}> = [
		// First, so that it wins a tie: the checking parser also matches a card
		// row, and takes its second date for the start of the description.
		{ era: "credit_card", fn: parseCreditCardEra },
		{ era: "modern_checking", fn: parseModernCheckingEra },
	];
	const era = kind ?? (extractPeriodBalances(text) ? "modern_checking" : null);
	let chosen: string | null = null;
	let best: ParsedStatementTxn[] = [];
	for (const a of attempts) {
		if (era && a.era !== era) {
			continue;
		}
		const txns = a.fn(text, { closing });
		if (chosen === null || txns.length > best.length) {
			best = txns;
			chosen = a.era;
		}
	}
	return { chosen, best };
}

/** What an earlier version, which let the parser with the most rows win, can
 *  have stored for the rows of `best`: a card row with the opposite sign, or
 *  what the other parser reads, which on a card can be the total line. */
function supersededRows(
	text: string,
	closing: StatementClosing,
	best: readonly ParsedStatementTxn[],
): ParsedStatementTxn[] {
	const read = new Set(best.map((t) => `${t.iso}|${Math.abs(t.amount)}`));
	const cardRows = parseCreditCardEra(text, { closing });
	return [
		...cardRows,
		...cardRows.map((t) => ({
			...t,
			amount: -t.amount,
			tupleKey: `${t.iso}|${-t.amount}|${t.description}`,
		})),
	]
		.filter((t) => read.has(`${t.iso}|${Math.abs(t.amount)}`))
		.concat(parseModernCheckingEra(text, { closing }));
}

/** Shape parsed transactions into emitted records. */
function buildStatementRecords(
	best: ParsedStatementTxn[],
	{
		accountId,
		accountName,
		period,
	}: { accountId: string; accountName: string | null; period: string | null },
): StatementTxnRecord[] {
	const provenance = `pdf_statement_${period || "unknown"}`;
	return best.map((t) => ({
		id: hashId(`${accountId}|${t.tupleKey}|#${t.ord}`),
		account_id: accountId,
		account_name: accountName,
		date: t.iso,
		description: t.description,
		original_description: t.description,
		category: null,
		amount: t.amount,
		currency: "USD",
		balance_after_cents: t.balance,
		check_number: (t.description.match(CHECK_NUMBER_RE) || [])[1] || null,
		source: provenance,
	}));
}

/**
 * Parse one statement PDF's bytes into transaction records. Caller supplies
 *   accountId, accountName, period (YYYY-MM for provenance), originalDescription
 *   fallback.
 *
 * Returns { txns: Array<TxnRecord>, parseMeta: { era, year } }.
 * When no parser matches, txns is [] and parseMeta.era === "unknown"; the
 * connector surfaces a bounded structural SKIP_RESULT without statement text.
 */
export async function parsePdfStatement({
	buffer,
	accountId,
	accountName,
	period,
	kind = null,
	formerAccountId = null,
}: {
	buffer: Buffer;
	accountId: string;
	accountName: string | null;
	period: string | null;
	/** The kind of account, or null when the dashboard does not show it. */
	kind?: StatementKind | null;
	/** Another account id these rows can be stored under. */
	formerAccountId?: string | null;
}): Promise<{
	txns: StatementTxnRecord[];
	parseMeta: ParseMeta;
	reconciliation: StatementReconciliation;
	/** Other records an earlier version can have made from the same rows. They
	 *  can include a record of `txns`. */
	superseded: StatementTxnRecord[];
	/** By id of a `superseded` record: the record of `txns` that takes its
	 *  place, where only one can. */
	newIdOf?: Map<string, string>;
	/** Card statement lines that look like transactions and were not read. */
	unreadLines: number;
	/** Neither the PDF nor the list gave a date, so no row has a known year. */
	isUndated?: true;
}> {
	const text = await extractPdfText(buffer);
	const closing = resolveClosing(text, period);
	if (!closing) {
		return {
			txns: [],
			parseMeta: { era: "unknown", year: 0 },
			reconciliation: { status: "unavailable", reason: "no_period_balances" },
			superseded: [],
			unreadLines: 0,
			isUndated: true,
		};
	}
	const { chosen, best } = runEraParsers(text, closing, kind);

	// The completeness anchor. Computed here because this is the only place
	// that holds BOTH the statement text (USAA's printed period totals) and
	// the transactions parsed from it. It is deliberately computed even when
	// no parser matched: a period whose balance moved but which yielded zero
	// transactions is precisely the failure worth catching, and returning
	// early without checking would hide it.
	const reconciliation = reconcileStatementPeriod(text, best);

	if (!best.length) {
		return {
			txns: [],
			parseMeta: {
				era: "unknown",
				year: closing.closingYear,
			},
			reconciliation,
			superseded: [],
			unreadLines: best.rejected ?? 0,
		};
	}

	const owner = { accountId, accountName, period };
	const records = buildStatementRecords(best, owner);
	const otherRows = supersededRows(text, closing, best);
	const former = formerAccountId
		? buildStatementRecords([...best, ...otherRows], {
				...owner,
				accountId: formerAccountId,
			})
		: [];
	const superseded = [...buildStatementRecords(otherRows, owner), ...former];
	const newIdOf = new Map<string, string>();
	for (const old of superseded) {
		const [only, another] = records.filter(
			(r) => r.date === old.date && Math.abs(r.amount) === Math.abs(old.amount),
		);
		if (only && !another) newIdOf.set(old.id, only.id);
	}
	// The same line under the other account id, also among equal ones.
	records.forEach((r, i) => {
		const old = former[i];
		if (old) newIdOf.set(old.id, r.id);
	});
	return {
		superseded,
		newIdOf,
		txns: records,
		parseMeta: {
			era: chosen ?? "unknown",
			year: closing.closingYear,
			closingMonth: closing.closingMonth,
		},
		reconciliation,
		unreadLines: best.rejected ?? 0,
	};
}

// Exposed for introspection / tests.
export const _internals = {
	parseModernCheckingEra,
	parseCreditCardEra,
	detectStatementYear,
	currencyToCentsFromStatement: _currencyFromStatement,
	STATEMENT_ROOT,
};
