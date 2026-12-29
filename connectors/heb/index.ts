#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP H-E-B Connector (heb.com) — list-then-detail order scraper.
 *
 * Cloned in shape from connectors/amazon (index.ts orchestration / parsers.ts
 * pure DOM->struct / schemas.ts / types.ts). No live H-E-B session has driven
 * this collector — DOM selectors and free-text regexes are derived from
 * docs/research/heb-site-knowledge-2026-07-14.md (mined from a prior
 * open-source H-E-B connector's documented facts), NOT fixture-captured from
 * a real run. design-notes/heb-connector-manifest-design-2026-07-14.md's
 * "Live-verification checklist" lists what must be re-proven in Phase 2
 * before this connector is claimed proven end-to-end.
 *
 * H-E-B is fronted by Imperva Incapsula (confirmed). The session lifecycle
 * probes live first, uses saved sign-in details when the verified login form
 * is present, and otherwise hands the browser to the owner for manual sign-in
 * or challenge completion.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import pRetry from "p-retry";
import { OrderProjectionCursor } from "./order-projection.ts";
import type { Page } from "playwright";
import {
	ensureHebSession,
	probeHebSession,
} from "../../packages/polyfill-connectors/src/auto-login/heb.ts";
import { manualAction } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	type BrowserConnectorConfig,
	buildDetailGap,
	emitDetailCoverage,
	type ProbeSessionArgs,
	politeDelay,
	runConnector,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import {
	type ListEnd,
	unprovenListSkip,
} from "../../packages/polyfill-connectors/src/list-end.ts";
import {
	parseAccountProfile,
	sourceReportsEmptyHistory,
} from "./account-source.ts";
import {
	type InventoryEvidence,
	inventoryIsComplete,
	unprovenInventory,
} from "./inventory-evidence.ts";
import {
	type OrderItemTally,
	summarizeItemCounts,
} from "./item-count-anchor.ts";
import {
	buildNutritionRecord,
	buildOrderItemRecord,
	buildOrderRecord,
	diagnoseEmptyListPage,
	inspectOrderListParsing,
	isIncapsulaBlocked,
	looksLoggedOut,
	mergeOrdersListPage,
	parseNutritionDom,
	parseOrderDate,
	parseOrderDetailDom,
	parseOrdersListDom,
	parseOrdersListStructured,
	readOrderListPosition,
	resolveMaxPage,
} from "./parsers.ts";
import {
	listPageOrderShape,
	orderItemsSchema,
	ordersSchema,
	validateRecord,
} from "./schemas.ts";
import type {
	ListPageDiagnostics,
	ListPageOrder,
	MaxPageResolution,
	OrderDetail,
} from "./types.ts";

const NAV_TIMEOUT_MS = 30_000;
const LIST_PAGE_WAIT_MS = 10_000;
// Site-knowledge doc "Politeness that worked": 1500-2500ms fixed waits after
// every navigation (client-hydrated pages; DOM not ready on `load`).
export const HEB_HYDRATION_WAIT_MIN_MS = 1500;
export const HEB_HYDRATION_WAIT_MAX_MS = 2500;
// 400-500ms between order-history list pages.
const LIST_PAGE_POLITE_DELAY_MS = 450;
// No page cap: the order list is walked to the end H-E-B advertises, however
// many pages that is, so older orders are never stranded behind a ceiling.
// Bounded per-run detail budget (design doc "Collector plan" §3): blast-radius
// stop, not an attempt at exhaustive backfill in one run.
const MAX_DETAIL_ATTEMPTS_PER_RUN = 100;
// H-E-B's detail page carries no completeness signal, so a hydrated order stays
// a pending gap and the old-gap pass retries it on every run. Left unbounded, a
// backlog of 100 such gaps spends the whole budget before the scan for new
// orders starts. A run that also scans forward lets the pass spend half.
const MAX_RECOVERY_ATTEMPTS_PER_RUN = MAX_DETAIL_ATTEMPTS_PER_RUN / 2;
// ~60 days overlap re-scans recently-seen orders to catch status transitions
// (design doc "Collector plan" §4).
const CHECKPOINT_OVERLAP_DAYS = 60;
const MS_PER_DAY = 86_400_000;
// A refund can change an order that is older than the overlap. So the older
// list pages are read again a month after the whole list was last read, a few
// pages in each sync.
const RECHECK_AFTER_DAYS = 30;
const RECHECK_PAGES_PER_RUN = 3;
// H-E-B's order history is not an archive: the site lists only orders inside a
// rolling retention window, and drops older ones from `/my-account/your-orders`
// entirely. There is no archive view, year filter, or date picker to reach them
// — the empty page carries a breadcrumb, the empty-state component, and a
// "Start shopping" link, nothing more (verified against the retained capture of
// the 2026-08-27 failing run).
//
// H-E-B does not publish the window's length, so this is a deliberately
// CONSERVATIVE floor rather than a measured constant: two years is comfortably
// longer than any window H-E-B has been observed to keep, so a checkpoint older
// than this is aged-out under every plausible reading. Being conservative is the
// safe direction — it can only ever make the connector escalate a case it could
// have explained, never explain away a case it should escalate.
export const HEB_ORDER_RETENTION_FLOOR_DAYS = 730;
// Bounded polite delay after a successful mid-run repair re-probe, before
// retrying the one affected detail (design.md Decision 4). Reuses the same
// jitter shape as hydrationWait rather than inventing a second constant pair.
export const HEB_REPAIR_RETRY_DELAY_MIN_MS = 1500;
export const HEB_REPAIR_RETRY_DELAY_MAX_MS = 2500;

const DETAIL_SURFACE_TIMEOUT_MS = 30_000;
const DETAIL_SURFACE_POLL_MS = 250;
const DETAIL_SURFACE_STABLE_POLLS = 3;
const DETAIL_SURFACE_DEBUG_ENV = "HEB_DETAIL_SURFACE_DEBUG";

type DetailSurfaceSettlement = "complete" | "incomplete" | "timeout" | "error";
// These legacy diagnostics select collection identity only, never completeness.
type StaticListEvidence = "declared_count" | null;

interface DetailSurfaceRow {
	html: string;
	key: string;
	qtyShape?: string | null;
	unitCount: number | null;
}

interface DetailSurfaceState {
	actionableControl: string | null;
	actionPerformed: string | null;
	atEnd: boolean;
	clientHeight: number;
	loading: boolean;
	rowCount: number;
	rows: DetailSurfaceRow[];
	scrollHeight: number;
	scrollTop: number;
	staticListEvidence: StaticListEvidence;
}

interface DetailSurfaceDiagnostics {
	actionableControl: string | null;
	clientHeight: number;
	collectedRows: number;
	expectedUnits: number | null;
	lastAction: string | null;
	lastError: string | null;
	loading: boolean;
	scrollHeight: number;
	scrollTop: number;
	settlement: DetailSurfaceSettlement;
	snapshots: number;
	staticListEvidence: StaticListEvidence;
	observedUnits: number | null;
}

interface DetailSurfaceResult {
	diagnostics: DetailSurfaceDiagnostics;
	html: string;
	coherent: boolean;
}

async function hydrationWait(): Promise<void> {
	const jitter =
		HEB_HYDRATION_WAIT_MIN_MS +
		Math.random() * (HEB_HYDRATION_WAIT_MAX_MS - HEB_HYDRATION_WAIT_MIN_MS);
	await politeDelay(jitter);
}

/** Read and advance the provider's detail surface once. The function is
 * serialized into the browser by Playwright, so it has no connector state and
 * does not depend on H-E-B-specific React internals. */
function inspectAndAdvanceDetailSurface(input: {
	debugDiagnostics: boolean;
	expectedItemCount: number | null;
	lastAction: string | null;
}): DetailSurfaceState {
	const { debugDiagnostics, expectedItemCount, lastAction } = input;
	// Visit every row's scrollable ancestors. Scroll geometry schedules collection,
	// but is never a source end-of-inventory signal.
	const scrollPorts = new Set<Element>();
	for (const link of document.querySelectorAll(
		'a[data-qe-id="itemRowDetailsName"]',
	)) {
		for (
			let current: Element | null = link.closest("li") ?? link;
			current;
			current = current.parentElement
		) {
			const style = getComputedStyle(current);
			if (
				(style.overflowY === "auto" || style.overflowY === "scroll") &&
				current.scrollHeight > current.clientHeight
			)
				scrollPorts.add(current);
		}
	}
	scrollPorts.add(document.scrollingElement ?? document.documentElement);
	const scrollPort: Element | Document =
		[...scrollPorts].find(
			(port) => port.scrollTop + port.clientHeight < port.scrollHeight - 2,
		) ??
		[...scrollPorts][0] ??
		document.documentElement;
	const isDocumentScrollPort = scrollPort instanceof Document;
	const scrollTop = isDocumentScrollPort
		? window.scrollY
		: (scrollPort as Element & { scrollTop: number }).scrollTop;
	const scrollHeight = isDocumentScrollPort
		? Math.max(
				document.documentElement.scrollHeight,
				document.body?.scrollHeight ?? 0,
			)
		: scrollPort.scrollHeight;
	const clientHeight = isDocumentScrollPort
		? window.innerHeight
		: scrollPort.clientHeight;
	const rowLinks = [
		...document.querySelectorAll<HTMLAnchorElement>(
			'a[data-qe-id="itemRowDetailsName"]',
		),
	];
	// A quiet, viewport-fitting document is not evidence that every row is
	// mounted: an unanchored virtualizer can hide its reserve with overflow.
	// Document order is safe only when H-E-B's declared count matches the
	// complete mounted row set on this snapshot. Otherwise position-free rows
	// must fail closed rather than become a local index that can repeat.
	const staticListEvidence: StaticListEvidence =
		expectedItemCount !== null && rowLinks.length === expectedItemCount
			? "declared_count"
			: null;
	// Href identity can preserve partial product rows without a source line ID.
	// It cannot establish completeness, even if all observed rows stay mounted.
	const canAttemptVirtualizedContentIdentity = rowLinks.length > 0;
	const rows = rowLinks.map((link, itemIndex) => {
		const itemRow = link.closest("li") ?? link;
		const qtyText =
			itemRow.querySelector('[data-qe-id="orderItemQty"]')?.textContent ?? "";
		// H-E-B writes weighed quantities as "Qty: N of M lbs". N is the
		// number of purchased units; M is the measured weight and is not a
		// second item count. Only whole-unit counts can satisfy the card's
		// integer item total.
		const unitMatch =
			/^\s*Qty:\s*(\d+)(?:\s+of\s+\d+(?:\.\d+)?\s*(?:lb|lbs))?\s*$/i.exec(
				qtyText,
			);
		const unitCount = unitMatch?.[1] ? Number(unitMatch[1]) : null;
		const positionalIdentity = ["data-index", "aria-posinset"]
			.map((attribute) => {
				const value = itemRow.getAttribute(attribute)?.trim();
				return value ? `position:${attribute}=${value}` : null;
			})
			.find((value) => value);
		const href = link.getAttribute("href")?.trim() || null;
		const key =
			positionalIdentity ??
			(staticListEvidence ? `position:document-order=${itemIndex}` : null) ??
			(canAttemptVirtualizedContentIdentity && href
				? `content:href=${href}`
				: null);
		if (!key) {
			// A missing identity is retained for parser-loss accounting only.
			return {
				html: itemRow.outerHTML,
				key: `missing:row=${itemIndex}`,
				unitCount: null,
			};
		}
		const department =
			itemRow
				.closest("section")
				?.querySelector('[data-qe-id="orderDetailsGroupTitle"]')?.textContent ??
			"";
		const escapedDepartment = department
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
		const wrappedHtml = escapedDepartment
			? `<section><h2 data-qe-id="orderDetailsGroupTitle">${escapedDepartment}</h2>${itemRow.outerHTML}</section>`
			: itemRow.outerHTML;
		return {
			html: wrappedHtml,
			key,
			qtyShape:
				debugDiagnostics && unitCount === null
					? /^Qty\s*:/i.test(qtyText.trim())
						? qtyText
								.trim()
								.replace(/\d+\.\d+/g, "#.#")
								.replace(/\d+/g, "#")
								.replace(/\b(?!Qty\b|of\b|lb\b|lbs\b)[a-z]+\b/gi, "[text]")
								.replace(/\s+/g, " ")
						: qtyText.trim()
							? "Qty: [label mismatch]"
							: "Qty: [empty]"
					: null,
			unitCount,
		};
	});
	const atEnd = scrollTop + clientHeight >= scrollHeight - 2;
	const loading = Boolean(
		document.querySelector('[aria-busy="true"], [data-loading="true"]'),
	);
	const controls = [
		...document.querySelectorAll<HTMLElement>('button, [role="button"]'),
	].filter((candidate) => {
		const labels = [
			candidate.textContent?.trim() ?? "",
			candidate.getAttribute("aria-label")?.trim() ?? "",
		];
		return (
			!candidate.hasAttribute("disabled") &&
			candidate.getAttribute("aria-disabled") !== "true" &&
			labels.some((label) =>
				["load more", "show more", "view more", "next"].includes(
					label.toLowerCase(),
				),
			) &&
			candidate.getBoundingClientRect().width > 0
		);
	});
	const [control] = controls;
	const controlText = control
		? ([
				control.textContent?.trim() ?? "",
				control.getAttribute("aria-label")?.trim() ?? "",
			].find((label) =>
				["load more", "show more", "view more", "next"].includes(
					label.toLowerCase(),
				),
			) ?? null)
		: null;
	const actionKey = controlText ? `control:${controlText}` : null;
	let actionPerformed: string | null = null;
	let actionableControl: string | null = null;
	if (actionKey) {
		actionableControl = actionKey;
	}
	if (
		control &&
		actionKey !== lastAction &&
		(atEnd || scrollHeight <= clientHeight)
	) {
		control.click();
		actionPerformed = actionKey;
	} else if (!atEnd && scrollHeight > clientHeight) {
		const nextTop = Math.min(
			scrollTop + Math.max(clientHeight * 0.8, 1),
			scrollHeight - clientHeight,
		);
		if (isDocumentScrollPort) {
			window.scrollTo(0, nextTop);
		} else {
			(scrollPort as Element & { scrollTop: number }).scrollTop = nextTop;
		}
		actionPerformed = "scroll";
	}

	return {
		actionPerformed,
		actionableControl,
		atEnd,
		clientHeight,
		loading,
		rowCount: rows.length,
		rows,
		scrollHeight,
		scrollTop,
		staticListEvidence,
	};
}

/** The identity scheme a snapshot's rows are keyed under (the key prefix up to
 *  `=`, e.g. `position:data-index`). Keys minted under different schemes are
 *  not comparable, so collection may not accumulate across a change. Returns
 *  null for an empty snapshot, which carries no scheme and must not reset an
 *  established one. A mixed snapshot reports its first row's scheme; the
 *  clear-on-change rule still keeps the accumulator single-scheme. */
function identitySchemeOf(rows: readonly DetailSurfaceRow[]): string | null {
	const schemes = new Set(rows.map((row) => row.key.split("=")[0]));
	return schemes.size === 0
		? null
		: schemes.size === 1
			? ([...schemes][0] ?? null)
			: "mixed";
}

function knownUnitTotal(units: Iterable<number | null>): number | null {
	let total = 0;
	for (const unitsForRow of units) {
		if (unitsForRow === null) {
			return null;
		}
		total += unitsForRow;
	}
	return total;
}

function detailSurfaceErrorMessage(
	diagnostics: DetailSurfaceDiagnostics,
): string {
	return [
		`detail_surface_${diagnostics.settlement}`,
		`collected=${diagnostics.collectedRows}`,
		`expected_units=${diagnostics.expectedUnits ?? "unknown"}`,
		`observed_units=${diagnostics.observedUnits ?? "unknown"}`,
		`snapshots=${diagnostics.snapshots}`,
		`scroll_top=${Math.round(diagnostics.scrollTop)}`,
		`scroll_height=${Math.round(diagnostics.scrollHeight)}`,
		`client_height=${Math.round(diagnostics.clientHeight)}`,
		`static_evidence=${diagnostics.staticListEvidence ?? "none"}`,
		`loading=${diagnostics.loading}`,
		`action=${diagnostics.lastAction ?? "none"}`,
		...(diagnostics.lastError
			? [`error=${diagnostics.lastError.slice(0, 160)}`]
			: []),
	].join(";");
}

async function collectDetailSurface(
	page: Page,
	expectedItemCount: number | null | undefined,
	onProgress?: ((message: string) => Promise<void>) | undefined,
	timeoutMs = DETAIL_SURFACE_TIMEOUT_MS,
): Promise<DetailSurfaceResult> {
	const debugDiagnostics = process.env[DETAIL_SURFACE_DEBUG_ENV] === "1";
	const expectedUnits =
		typeof expectedItemCount === "number" && Number.isInteger(expectedItemCount)
			? expectedItemCount
			: null;
	const collected = new Map<string, string>();
	const collectedUnits = new Map<string, number | null>();
	let collectedScheme: string | null = null;
	const startedAt = Date.now();
	let lastSignature = "";
	let lastAction: string | null = null;
	let previousSignatureComponents: {
		keys: string;
		rowsHtml: string;
		scrollHeight: number;
		scrollTop: number;
	} | null = null;
	let stablePolls = 0;
	let snapshots = 0;
	let latest: DetailSurfaceState = {
		actionPerformed: null,
		actionableControl: null,
		atEnd: false,
		clientHeight: 0,
		loading: false,
		rowCount: 0,
		rows: [],
		scrollHeight: 0,
		scrollTop: 0,
		staticListEvidence: null,
	};
	let lastError: string | null = null;
	// `content:href=` rows (virtualized-large-list fallback, see
	// inspectAndAdvanceDetailSurface) carry no positional attribute, so their
	// per-snapshot occurrence rank alone cannot tell "the same row, still
	// mounted or re-mounted after an overlap" apart from "a second, genuinely
	// distinct purchased line of the same product, mounted after the first
	// scrolled out of view and was never co-mounted with it." Both patterns
	// present identically as "href seen at rank 1 again" once the row has
	// unmounted in between: e.g. a same-href pair ~60 rows apart in an 80-row
	// virtualized order would silently collapse to one `collected` entry if
	// this were left unchecked, and a quantity sum is not a reliable backstop
	// against that collapse (a coincidental extra quantity elsewhere could
	// still make the total line up). Rather
	// than trust the count match, track this explicitly: once a
	// `content:href=` base key has been observed, then goes a full snapshot
	// without being mounted, then reappears, that specific href is ambiguous
	// and the whole collection must fail closed rather than silently keep
	// only one of its two rows.
	const contentHrefMountedLastSnapshot = new Set<string>();
	const contentHrefEverUnmounted = new Set<string>();
	const failedQuantityRows = new Map<string, { row: number; shape: string }>();
	let ambiguousContentHref: string | null = null;
	let coherent = true;

	while (Date.now() - startedAt < timeoutMs) {
		try {
			latest = await page.evaluate(inspectAndAdvanceDetailSurface, {
				debugDiagnostics,
				expectedItemCount: expectedUnits,
				lastAction,
			});
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
			break;
		}
		snapshots += 1;
		if (latest.loading) {
			// No row from a loading render may survive into a settled observation.
			collected.clear();
			collectedUnits.clear();
			collectedScheme = null;
			contentHrefMountedLastSnapshot.clear();
			contentHrefEverUnmounted.clear();
			stablePolls = 0;
			lastSignature = "";
			await page.waitForTimeout(DETAIL_SURFACE_POLL_MS);
			continue;
		}
		// Row keys live in disjoint namespaces ("position:data-index=N" vs
		// "position:document-order=N"), so a surface that remounts under a
		// different identity scheme would add a second entry for every row
		// instead of overwriting the first. Because completion tests
		// a matching quantity sum, that inflation satisfies the gate more easily
		// than the truth. Only rows sharing the latest snapshot's
		// scheme are comparable, so a scheme change restarts collection.
		const scheme = identitySchemeOf(latest.rows);
		if (
			scheme === "mixed" ||
			latest.rows.some((row) => row.key.startsWith("missing:"))
		)
			coherent = false;
		if (scheme !== null && scheme !== collectedScheme) {
			collected.clear();
			collectedUnits.clear();
			contentHrefMountedLastSnapshot.clear();
			contentHrefEverUnmounted.clear();
			failedQuantityRows.clear();
			ambiguousContentHref = null;
			collectedScheme = scheme;
		}
		const mountedContentHrefs = new Set<string>();
		const occurrenceByKey = new Map<string, number>();
		let rowIndex = 0;
		for (const row of latest.rows) {
			rowIndex += 1;
			const occurrence = (occurrenceByKey.get(row.key) ?? 0) + 1;
			occurrenceByKey.set(row.key, occurrence);
			const collectedKey = `${row.key}\u001f${occurrence}`;
			const previous = collected.get(collectedKey);
			if (
				previous !== undefined &&
				previous !== row.html &&
				row.key.startsWith("content:href=")
			) {
				coherent = false;
				ambiguousContentHref = row.key;
				lastError = "same-href row changed without stable line identity";
				// Keep the individually observed prior row; do not overwrite it with
				// an ambiguous replacement that could be a different purchased line.
				continue;
			}
			collected.set(collectedKey, row.html);
			collectedUnits.set(collectedKey, row.unitCount);
			if (row.unitCount === null && row.qtyShape) {
				failedQuantityRows.set(collectedKey, {
					row: rowIndex,
					shape: row.qtyShape,
				});
			} else {
				failedQuantityRows.delete(collectedKey);
			}
			if (row.key.startsWith("content:href=")) {
				mountedContentHrefs.add(row.key);
				if (
					contentHrefEverUnmounted.has(row.key) &&
					!contentHrefMountedLastSnapshot.has(row.key)
				) {
					const href = row.key.slice("content:href=".length);
					ambiguousContentHref ??= href;
					lastError ??= `ambiguous repeated product without positional identity: ${href}`;
				}
			}
		}
		for (const href of contentHrefMountedLastSnapshot) {
			if (!mountedContentHrefs.has(href)) {
				contentHrefEverUnmounted.add(href);
			}
		}
		contentHrefMountedLastSnapshot.clear();
		for (const href of mountedContentHrefs) {
			contentHrefMountedLastSnapshot.add(href);
		}
		const signatureComponents = debugDiagnostics
			? {
					scrollTop: latest.scrollTop,
					scrollHeight: latest.scrollHeight,
					keys: [...collected.keys()].join("|"),
					rowsHtml: latest.rows
						.map((row) => `${row.key}=${row.html}`)
						.join("|"),
				}
			: null;
		const changedSignatureComponents = signatureComponents
			? previousSignatureComponents === null
				? ["initial"]
				: [
						...(signatureComponents.scrollTop !==
						previousSignatureComponents.scrollTop
							? ["scrollTop"]
							: []),
						...(signatureComponents.scrollHeight !==
						previousSignatureComponents.scrollHeight
							? ["scrollHeight"]
							: []),
						...(signatureComponents.keys !== previousSignatureComponents.keys
							? ["keys"]
							: []),
						...(signatureComponents.rowsHtml !==
						previousSignatureComponents.rowsHtml
							? ["rows html"]
							: []),
					]
			: [];
		previousSignatureComponents = signatureComponents;
		const signature = `${latest.scrollTop}:${latest.scrollHeight}:${[...collected.keys()].join("|")}:${latest.rows.map((row) => `${row.key}=${row.html}`).join("|")}`;
		const progressed = signature !== lastSignature;
		lastSignature = signature;
		if (progressed) {
			stablePolls = 0;
			lastAction = null;
		} else {
			stablePolls += 1;
		}
		if (latest.actionPerformed) {
			lastAction = latest.actionPerformed;
		}
		if (onProgress && (progressed || latest.actionableControl)) {
			connectorDiagnostic("heb", "detail_surface_rows", {
				rows_observed: collected.size,
				action: latest.actionableControl ?? "settling",
			});
			await onProgress(
				`Loading order details (${collected.size} ${collected.size === 1 ? "item" : "items"} so far)`,
			);
		}
		const observedUnits = knownUnitTotal(collectedUnits.values());
		if (debugDiagnostics) {
			const changed = changedSignatureComponents?.join(",") || "none";
			const qtyFailures =
				[...failedQuantityRows.values()]
					.sort((left, right) => left.row - right.row)
					.map(({ row, shape }) => `row ${row}:${shape}`)
					.join("|") || "none";
			connectorDiagnostic("heb", "detail_surface_poll", {
				changed,
				at_end: latest.atEnd,
				loading: latest.loading,
				actionable_control: Boolean(latest.actionableControl),
				observed_units: observedUnits ?? "unknown",
				expected_units: expectedUnits ?? "unknown",
				stable_polls: stablePolls,
				qty_failures: qtyFailures,
			});
		}
		if (ambiguousContentHref) {
			// A repeated product whose two mounted appearances were never
			// co-mounted cannot be proven complete under content identity — see
			// the comment above `contentHrefMountedLastSnapshot`. Stop polling
			// immediately rather than let further scrolling paper over it; this
			// is reported as an error (not a silent hydrate) below.
			break;
		}
		if (
			latest.atEnd &&
			!latest.loading &&
			!latest.actionableControl &&
			stablePolls >= DETAIL_SURFACE_STABLE_POLLS
		)
			break;
		await page.waitForTimeout(DETAIL_SURFACE_POLL_MS);
	}

	const timedOut = Date.now() - startedAt >= timeoutMs;
	const observedUnits = knownUnitTotal(collectedUnits.values());
	// A settled surface is only a collection stop. No retained fixture supplies
	// a verified owner-bound same-entity count or end signal.
	const complete = false;
	let settlement: DetailSurfaceSettlement = "incomplete";
	if (lastError) {
		settlement = "error";
	} else if (complete) {
		settlement = "complete";
	} else if (timedOut) {
		settlement = "timeout";
	}
	const diagnostics: DetailSurfaceDiagnostics = {
		actionableControl: latest.actionableControl,
		clientHeight: latest.clientHeight,
		collectedRows: collected.size,
		expectedUnits,
		lastAction,
		lastError,
		loading: latest.loading,
		scrollHeight: latest.scrollHeight,
		scrollTop: latest.scrollTop,
		staticListEvidence: latest.staticListEvidence,
		settlement,
		snapshots,
		observedUnits,
	};
	const html =
		collected.size > 0
			? `<html><body><main>${[...collected.values()].join("")}</main></body></html>`
			: "";
	return {
		diagnostics,
		html,
		coherent: coherent && !lastError && !latest.loading,
	};
}

/**
 * Read the run's trigger-kind/automation-mode metadata (the same
 * `PDPP_RUN_TRIGGER_KIND` primitive the ChatGPT connector reads via
 * `chatGptAllowsInteractiveAuthRepair`, src/auto-login/chatgpt.ts:221) to
 * decide whether this run may spend the one shared owner-started manual
 * repair attempt (design.md Decision 4 / spec.md "manual-run-only for
 * owner-started assistance and latch-only for unattended runs"). Absent
 * trigger-kind metadata defaults to allowing repair — mirrors ChatGPT's same
 * default, treating "no metadata" as a manually-invoked/local/test run
 * rather than silently assuming the more restrictive unattended posture,
 * which would make local development impossible to test against.
 */
export function hebAllowsInteractiveAuthRepair(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const triggerKind = env.PDPP_RUN_TRIGGER_KIND?.trim();
	if (!triggerKind) {
		return true;
	}
	return triggerKind === "manual";
}

export type DetailFailureKind =
	| "deferred_budget"
	| "detail_surface_error"
	| "detail_surface_incomplete"
	| "detail_surface_timeout"
	| "navigation_failed_non_retryable"
	| "navigation_retry_exhausted"
	| "parse_missing"
	| "session_repair_required";

export type HebDetailGapReason = "retry_exhausted" | "temporary_unavailable";

/**
 * Connector-neutral recovery class for one H-E-B detail-attempt outcome.
 * Mirrors connectors/amazon/index.ts's AmazonRecoveryClass shape (design doc:
 * "Copy Amazon's exhaustive DetailFailureKind -> RecoveryClass switch shape").
 */
export type HebRecoveryClass =
	| "run_cap_deferred"
	| "transient_no_progress"
	| "owner_repair_required"
	| "connector_defect";

/** Compile-time-exhaustive guard: a switch that reaches this branch has an
 *  unhandled DetailFailureKind, which is a type error at the call site (the
 *  `never` parameter cannot accept a real value), not a silent runtime
 *  fallback. */
function assertNever(kind: never): never {
	throw new Error(`unhandled DetailFailureKind: ${String(kind)}`);
}

export function reasonForDetailFailure(
	kind: DetailFailureKind,
): HebDetailGapReason {
	switch (kind) {
		case "navigation_retry_exhausted":
		case "deferred_budget":
			return "retry_exhausted";
		case "detail_surface_error":
		case "detail_surface_incomplete":
		case "detail_surface_timeout":
		case "parse_missing":
		case "session_repair_required":
		case "navigation_failed_non_retryable":
			return "temporary_unavailable";
		default:
			return assertNever(kind);
	}
}

export function classifyHebDetailFailure(
	kind: DetailFailureKind,
): HebRecoveryClass {
	switch (kind) {
		case "deferred_budget":
			return "run_cap_deferred";
		case "session_repair_required":
			return "owner_repair_required";
		case "navigation_retry_exhausted":
		case "detail_surface_error":
		case "detail_surface_incomplete":
		case "detail_surface_timeout":
		case "parse_missing":
			return "transient_no_progress";
		case "navigation_failed_non_retryable":
			return "connector_defect";
		default:
			return assertNever(kind);
	}
}

export type DetailFetchResult =
	| {
			detail: OrderDetail;
			evidence: InventoryEvidence;
			inventoryComplete: boolean;
			diagnostic?: string;
			elapsedMs?: number;
			pollCount?: number;
			status: "hydrated";
	  }
	| {
			diagnostic?: string;
			elapsedMs?: number;
			failureKind: DetailFailureKind;
			pollCount?: number;
			reason: HebDetailGapReason;
			status: "deferred";
	  }
	| {
			diagnostic?: string;
			elapsedMs?: number;
			failureKind: DetailFailureKind;
			pollCount?: number;
			reason: HebDetailGapReason;
			status: "failed";
	  };

const SIGNIN_URL_RE = /\/(sign-in|login|challenge|checkpoint)/i;
// Amazon's navigation-retry shape (connectors/amazon/index.ts): retry only
// transient transport failures (timeout, connection reset, 5xx). A
// challenge/session failure (Incapsula block, sign-in redirect, password
// form) is not a transport failure and must not consume the retry budget —
// it is classified as session_repair_required instead, below.
const RETRYABLE_ERROR_RE = /timeout|ECONN|ETIMEDOUT|net::|5\d\d/i;
const DETAIL_RETRY_COUNT = 2;
const DETAIL_RETRY_MIN_TIMEOUT_MS = 1500;
const DETAIL_RETRY_FACTOR = 2;

async function navigateToOrderDetail(
	page: Page,
	url: string,
	minTimeoutMs: number,
): Promise<{ status: number | null; succeeded: boolean | null }> {
	let succeeded: boolean | null = null;
	let status: number | null = null;
	await pRetry(
		async (): Promise<void> => {
			const response = await page.goto(url, {
				waitUntil: "domcontentloaded",
				timeout: NAV_TIMEOUT_MS,
			});
			succeeded = response?.ok() ?? null;
			status = response && succeeded === false ? response.status() : null;
			// `goto` resolves for an error status, so the retry gate below only sees
			// one if it is thrown. A 5xx means the server failed, not the request.
			if (status !== null && status >= 500) {
				throw new Error(`HTTP ${String(status)} from the order page`);
			}
		},
		{
			retries: DETAIL_RETRY_COUNT,
			minTimeout: minTimeoutMs,
			factor: DETAIL_RETRY_FACTOR,
			shouldRetry: ({ error }): boolean =>
				RETRYABLE_ERROR_RE.test(error.message),
		},
	);
	return { status, succeeded };
}

export interface HydrationDeps {
	/** Test-only deadline seam; production uses the fixed 30-second bound. */
	detailSurfaceTimeoutMs?: number | undefined;
	/** Expected provider-declared item count from the order list, when sound. */
	expectedItemCount?: number | null | undefined;
	/** Test-only seam for the first delay between navigation retries;
	 *  production uses 1,500 ms. */
	navigationRetryMinTimeoutMs?: number | undefined;
	/** Optional bounded progress sink for browser-surface diagnostics. */
	onDetailProgress?: ((message: string) => Promise<void>) | undefined;
	/** Optional deterministic seam for unit tests; production omits it and
	 *  therefore keeps the 1500–2500ms polite hydration wait. */
	waitForHydration?: (() => Promise<void>) | undefined;
}

export async function fetchOrderDetail(
	page: Page,
	orderId: string,
	deps: HydrationDeps = {},
): Promise<DetailFetchResult> {
	const startedAt = Date.now();
	let pollCount = 0;
	const metrics = () => ({
		elapsedMs: Math.max(0, Date.now() - startedAt),
		pollCount,
	});
	const failed = (
		failureKind: DetailFailureKind,
		diagnostic?: string,
	): DetailFetchResult => ({
		...(diagnostic ? { diagnostic } : {}),
		...metrics(),
		failureKind,
		reason: reasonForDetailFailure(failureKind),
		status: "failed",
	});
	const url = `https://www.heb.com/my-account/order-history/${orderId}`;
	let responseSucceeded: boolean | null = null;
	let httpStatus: number | null = null;
	try {
		({ status: httpStatus, succeeded: responseSucceeded } =
			await navigateToOrderDetail(
				page,
				url,
				deps.navigationRetryMinTimeoutMs ?? DETAIL_RETRY_MIN_TIMEOUT_MS,
			));
	} catch (err) {
		// pRetry's shouldRetry gate (RETRYABLE_ERROR_RE) only lets transient
		// transport errors consume the retry budget — a non-retryable error
		// (e.g. "page closed", ERR_ABORTED) reaches here after exactly one
		// attempt. That is a distinct failure from genuinely exhausting the
		// retry budget on a transient error, so it must not be reported as
		// navigation_retry_exhausted (a false reason that also routes it into
		// the retryable pending-gap class).
		const message = err instanceof Error ? err.message : String(err);
		const failureKind: DetailFailureKind = RETRYABLE_ERROR_RE.test(message)
			? "navigation_retry_exhausted"
			: "navigation_failed_non_retryable";
		return failed(failureKind);
	}
	await (deps.waitForHydration ?? hydrationWait)();

	const initialLandedUrl = page.url();
	let initialHtml: string;
	try {
		initialHtml = await page.content();
	} catch (error) {
		const diagnostic =
			error instanceof Error
				? error.message.slice(0, 160)
				: String(error).slice(0, 160);
		return failed(
			"detail_surface_error",
			`detail_content_error; error=${diagnostic}`,
		);
	}
	if (
		SIGNIN_URL_RE.test(initialLandedUrl) ||
		looksLoggedOut(initialLandedUrl, initialHtml)
	) {
		return failed("session_repair_required");
	}
	if (isIncapsulaBlocked(initialHtml)) {
		return failed("session_repair_required");
	}
	// An error status is judged only after the page above had its say: a 403
	// that serves a sign-in or challenge page is a dead session, not a defect.
	if (responseSucceeded === false) {
		return failed(
			"navigation_failed_non_retryable",
			`http_status=${String(httpStatus)}`,
		);
	}

	const surface = await collectDetailSurface(
		page,
		deps.expectedItemCount,
		deps.onDetailProgress,
		deps.detailSurfaceTimeoutMs,
	);
	pollCount = surface.diagnostics.snapshots;

	const landedUrl = page.url();
	let html: string;
	try {
		html = await page.content();
	} catch (error) {
		const diagnostic =
			error instanceof Error
				? error.message.slice(0, 160)
				: String(error).slice(0, 160);
		return failed(
			"detail_surface_error",
			`detail_content_error; error=${diagnostic}`,
		);
	}
	// Same looksLoggedOut() helper the deep probe uses (URL AND password-form
	// check) — not just the URL pattern — so a login form served at the
	// original order URL (not just a redirect to a sign-in path) is also
	// recognized as a dead session instead of falling through to parse_missing.
	if (
		SIGNIN_URL_RE.test(landedUrl) ||
		(html && looksLoggedOut(landedUrl, html))
	) {
		return failed("session_repair_required");
	}

	if (!html || isIncapsulaBlocked(html)) {
		return failed("session_repair_required");
	}

	if (landedUrl !== url)
		return failed("parse_missing", "detail resource identity mismatch");
	const detail = parseOrderDetailDom(surface.html);
	if (!detail) {
		return failed(
			surface.diagnostics.settlement === "error"
				? "detail_surface_error"
				: "parse_missing",
			detailSurfaceErrorMessage(surface.diagnostics),
		);
	}
	const evidence = unprovenInventory(
		"order_items",
		url,
		landedUrl,
		surface.html,
		detail.parsing?.sourceIds ?? [],
	);
	evidence.coherent = surface.coherent;
	evidence.responseSucceeded = responseSucceeded;
	evidence.loading = surface.diagnostics.loading;
	evidence.rejectedRows = detail.parsing?.rejectedRows ?? 0;
	evidence.missingIdentityRows = detail.parsing?.missingIdentityRows ?? 0;
	return {
		detail,
		evidence,
		inventoryComplete: inventoryIsComplete(evidence),
		diagnostic: detailSurfaceErrorMessage(surface.diagnostics),
		...metrics(),
		status: "hydrated",
	};
}

// ─── List-page extraction with shape-check ────────────────────────────────

/**
 * Extract this page's orders, preferring the structured `__NEXT_DATA__`
 * source per row and falling back to DOM extraction for any row absent or
 * untrustworthy in the structured payload (design.md Decision 1). Every
 * merged row — structured or DOM-sourced — is still shape-checked before
 * emission; a structured row that fails shape-check falls through as a
 * SKIP_RESULT, it is never silently substituted with a possibly-stale DOM
 * row without going through the same check.
 */
async function extractAndShapeCheckOrders(
	html: string,
	emit: BrowserCollectContext["emit"],
): Promise<{ orders: ListPageOrder[]; rejected: number; knownRejected: Array<{ id: string; date: string | null }> }> {
	if (!html) {
		return { orders: [], rejected: 0, knownRejected: [] };
	}
	const domOrders = parseOrdersListDom(html);
	const structuredOrders = parseOrdersListStructured(html);
	const rawOrders = mergeOrdersListPage(structuredOrders, domOrders);
	const orders: ListPageOrder[] = [];
	const knownRejected: Array<{ id: string; date: string | null }> = [];
	for (const r of rawOrders) {
		const parsed = listPageOrderShape.safeParse(r);
		if (parsed.success) {
			orders.push({ ...(parsed.data as ListPageOrder), source: r.source });
		} else {
			if (listPageOrderShape.shape.orderId.safeParse(r.orderId).success) {
				knownRejected.push({ id: r.orderId, date: parseOrderDate(r.orderDateRaw) });
				continue;
			}
			const issues = parsed.error.issues.map((issue) => ({
				code: issue.code,
				field: issue.path.join("."),
			}));
			await emit({
				type: "SKIP_RESULT",
				stream: "orders",
				reason: "list_page_shape_check_failed",
				recovery_hint: {
					action: "retry_on_connector_upgrade",
					retryable: false,
				},
				// Field names and issue codes only: the card holds the owner's
				// address, store and total, and an issue can quote its value.
				message: `list card: ${issues.map((i) => `${i.field}: ${i.code}`).join("; ")}`,
				diagnostics: { issues, source: r.source },
			});
		}
	}
	return { orders, knownRejected, rejected: rawOrders.length - orders.length - knownRejected.length };
}

type EmptyListPageAction = "abort" | "terminal";

/** The order-history list walk stopped on a page that gives no evidence of
 *  the list's end (failed navigation, unresolved pagination, an empty page
 *  that is not H-E-B's own empty state or past the advertised last page).
 *  `collect` turns exactly this error into `stream_collection_failed`; a
 *  page that failed to load or was not the order list (`readFailed`) is
 *  reported as a failed read, everything else as an unproven enumeration.
 *  A sign-in or bot wall is not this error: it throws `heb_session_required`. */
export class HebEnumerationUnprovenError extends Error {
	readonly reason: string;
	readonly ownerMessage: string | undefined;
	readonly diagnostics: Record<string, unknown> | undefined;
	constructor(
		reason: string,
		options?: ErrorOptions & {
			diagnostics?: Record<string, unknown>;
			ownerMessage?: string;
		},
	) {
		super(`heb_empty_list_page_${reason}`, options);
		this.name = "HebEnumerationUnprovenError";
		this.reason = reason;
		this.ownerMessage = options?.ownerMessage;
		this.diagnostics = options?.diagnostics;
	}

	get readFailed(): boolean {
		return HEB_LIST_READ_FAILURES.has(this.reason);
	}
}

/** List-page outcomes where the page itself did not load as the order list:
 *  the read failed, so nothing about the list's end was observed. */
const HEB_LIST_READ_FAILURES: ReadonlySet<string> = new Set([
	"list_page_not_the_one_requested",
	"list_page_repeated",
	"list_page_reported_error",
	"navigation_failed",
	"order_row_unreadable",
	"response_identity_or_readiness_unproven",
	"selector_drift",
]);

/** The error `ensureSession` throws when H-E-B has no live session. A sign-in
 *  page or an Incapsula block during collection ends the run the same way. */
function hebSessionRequired(): Error {
	return new Error("heb_session_required");
}

/** A stream whose read failed (the page did not load, or was not the page
 *  asked for) is a stream failure with the connector's own hint, not an
 *  unproven enumeration. Test contexts without `reportStreamFailure` see the
 *  SKIP_RESULT the runtime would emit. */
async function reportReadFailure(
	deps: Pick<EmitDeps, "emit" | "reportStreamFailure">,
	stream: string,
	message: string,
	recoveryHint: { action: string; retryable: boolean },
	diagnostics: Record<string, unknown>,
): Promise<void> {
	if (deps.reportStreamFailure) {
		await deps.reportStreamFailure(stream, message, {
			recoveryHint,
			diagnostics,
		});
		return;
	}
	await deps.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "stream_collection_failed",
		message,
		recovery_hint: recoveryHint,
		diagnostics,
	});
}

/** An empty page behind a sign-in or bot wall needs the owner; a page whose
 *  markup no longer matches the parser needs a connector upgrade; anything
 *  else is a page that did not load as expected and may load on a later run. */
function emptyListPageRecoveryHint(reason: string): {
	action:
		| "refresh_credentials"
		| "retry_on_connector_upgrade"
		| "retry_by_runtime";
	retryable: boolean;
} {
	if (reason === "source_auth_or_challenge") {
		return { action: "refresh_credentials", retryable: false };
	}
	if (
		reason === "order_row_unreadable" ||
		reason === "selector_drift" ||
		reason === "pagination_metadata_absent" ||
		reason === "pagination_metadata_contradictory"
	) {
		return { action: "retry_on_connector_upgrade", retryable: false };
	}
	return { action: "retry_by_runtime", retryable: true };
}
interface EmptyListPageClassification {
	action: EmptyListPageAction;
	reason: string;
	/** Set only for a failed read, which `collect` reports per stream. */
	diagnostics?: Record<string, unknown>;
	message?: string;
}

/**
 * What this connection already knows about its own order history, threaded
 * explicitly into the otherwise-pure empty-page classifier.
 *
 * `hasPriorOrders` is true when a prior run committed an `orders` checkpoint or
 * left an order's items pending — the in-connector proof that H-E-B once listed
 * orders for this account. It is durable evidence about the CONNECTION, which no
 * single page render can retract.
 */
export interface PriorOrdersEvidence {
	hasPriorOrders: boolean;
	/**
	 * The newest order date (`YYYY-MM-DD`) behind `hasPriorOrders`, when every
	 * piece of that evidence carries one.
	 *
	 * Carried so the classifier can ask HOW OLD the prior evidence is, not merely
	 * whether it exists. Absent/unparseable is treated as "age unknown", which
	 * keeps the escalating branch.
	 */
	newestPriorOrderDate?: string | undefined;
}

/**
 * Whether every order this connection ever recorded predates H-E-B's retention
 * window, making an empty order-history page the expected render rather than a
 * contradiction.
 *
 * Pure, and deliberately strict in the safe direction — it answers "yes" only on
 * positive proof of age:
 *   - no newest date, or one that does not parse -> NO (age unknown)
 *   - a date newer than the floor                -> NO (still in-window)
 * Both fall through to the escalating branch. The only way to reach `true` is a
 * parseable date strictly older than the floor.
 */
export function priorOrdersAreBeyondRetention(
	evidence: PriorOrdersEvidence,
	now: Date,
): boolean {
	if (!evidence.hasPriorOrders) {
		return false;
	}
	const checkpoint = evidence.newestPriorOrderDate;
	if (!checkpoint) {
		return false;
	}
	const checkpointMs = Date.parse(checkpoint);
	if (Number.isNaN(checkpointMs)) {
		return false;
	}
	const ageDays = (now.getTime() - checkpointMs) / MS_PER_DAY;
	return ageDays > HEB_ORDER_RETENTION_FLOOR_DAYS;
}

/** Owner-facing copy for the retention case. It states what was observed and
 *  what it means, and explicitly does NOT ask the owner to do anything: there
 *  is no action available, and inventing one would be a false alarm. */
export const HEB_EMPTY_AFTER_RETENTION_MESSAGE =
	"H-E-B's order history no longer lists this account's orders, which are all older than H-E-B's " +
	"retention window. Your previously collected orders are retained and untouched. This is expected " +
	"and needs no action; new orders will be collected normally.";

/** Owner-facing message for the one classification whose whole point is to be
 *  read by a person. Says exactly what was observed and what was NOT concluded:
 *  neither selector drift nor a bot block is established, so neither is named.
 *  Stored records are untouched — this connector never deletes, tombstones, or
 *  overwrites on an empty page; it only declines to advance. */
export const HEB_EMPTY_AFTER_PRIOR_ORDERS_MESSAGE =
	"H-E-B reported no order history, but orders were previously collected for this account. " +
	"Your stored orders are retained and untouched. This run was stopped instead of recording " +
	"an empty history, because a page showing no orders cannot prove the history is gone.";

/**
 * Classify a zero-order list page: distinguish a genuine end-of-list from
 * selector drift, an auth/challenge block, or missing/contradictory
 * pagination metadata. Pure so the branch is unit-testable without driving
 * the browser.
 *
 * design.md Decision 3 / Stop Condition #3: `pageNum > 1` alone is no longer
 * terminal proof. Normal completion is proven by successfully parsing every
 * list page from page 1 through the source-advertised `maxPage`
 * (`resolveMaxPage`). Source-reported empty state is positive terminal
 * evidence. Otherwise, an empty page is terminal only after the resolved
 * pagination boundary; an empty page at or before that boundary is an error.
 * A resolved maxPage with a value strictly less than the page actually being
 * loaded is therefore treated as a terminal pagination boundary, while an
 * absent or contradictory resolution remains non-terminal.
 */
export function classifyEmptyListPage(
	diag: ListPageDiagnostics,
	pageNum: number,
	maxPageResolution: MaxPageResolution,
	priorOrdersEvidence: PriorOrdersEvidence = { hasPriorOrders: false },
	now: Date = new Date(),
): EmptyListPageClassification {
	if (diag.incapsula_block || diag.password_form) {
		return { action: "abort", reason: "source_auth_or_challenge" };
	}
	// A connection that has already collected orders can never prove itself
	// empty. `hasPriorOrders` is this connection's own durable evidence that
	// H-E-B previously listed orders for this account, threaded in explicitly by
	// `collect()` rather than read from ambient state, so this branch stays pure
	// and unit-testable.
	//
	// Without this check, a connection holding 41 orders could complete a run as
	// "succeeded, considered:0, covered:0, checkpoint committed", replacing a
	// measured coverage claim with a fabricated proven-zero. The two causes are
	// indistinguishable from the page alone — H-E-B may have purged the history
	// upstream (making our stored copy the only copy), or the page may render
	// empty for a degraded session — so the run fails loudly and lets a human
	// decide, rather than guessing.
	//
	// Ordering: BELOW the block/auth check (an established block is the more
	// specific diagnosis and keeps its own reason), and ABOVE the empty_state
	// branch, so a source-authored empty state cannot short-circuit past it.
	if (diag.empty_state && priorOrdersEvidence.hasPriorOrders) {
		// ...unless every order this connection ever recorded is old enough that
		// H-E-B's retention window no longer covers it. Then the empty page is not
		// a contradiction at all: it is precisely what a healthy account looks like
		// once its last order ages out, and escalating it asks the owner to fix
		// something that is not broken and cannot be fixed.
		//
		// This is a NARROW exception, and its narrowness is the whole safety
		// argument. It requires a parseable checkpoint date strictly older than a
		// conservative retention floor. A recent checkpoint — the case the guard was
		// written for, where orders that H-E-B should still be listing have vanished
		// — keeps escalating, because that genuinely cannot be told apart from a
		// purge or a degraded session.
		if (priorOrdersAreBeyondRetention(priorOrdersEvidence, now)) {
			return {
				action: "terminal",
				reason: "source_reported_empty_after_retention",
			};
		}
		return { action: "abort", reason: "heb_empty_history_after_prior_orders" };
	}
	// H-E-B's own empty-state component, rendered inside the order-results
	// container, is the source asserting the history is empty. Trust it as
	// terminal proof: it is positive evidence, unlike every check below, which
	// can only infer emptiness from things being absent.
	//
	// Ordering is load-bearing in both directions. It must stay BELOW the
	// block/auth check, so a challenge page can never be laundered into a proven
	// empty result. It must stay ABOVE the `selector_drift` check, because a
	// genuinely empty page trips that check: the empty-state component's own
	// CSS-module class names match `[class*="order" i]`, producing
	// `order_cards: 0, any_card: 4` — the drift signature. Before this branch
	// existed, every zero-order run aborted as `selector_drift`, which reads as
	// "H-E-B changed their markup" and sends recovery at a selector rewrite that
	// could never succeed, because the markup is fine and the history is empty.
	//
	// Terminal here means "stop paginating, and count this as proven-empty
	// coverage" — honest because order history is account-wide (verified: a
	// single scrape of one connection returned orders from four different H-E-B
	// stores, so the selected store context does not scope what is listed).
	if (diag.empty_state) {
		return { action: "terminal", reason: "source_reported_empty" };
	}
	if (diag.order_cards === 0 && diag.any_card > 0) {
		return { action: "abort", reason: "selector_drift" };
	}
	if (maxPageResolution.kind === "absent") {
		return { action: "abort", reason: "pagination_metadata_absent" };
	}
	if (maxPageResolution.kind === "contradictory") {
		return { action: "abort", reason: "pagination_metadata_contradictory" };
	}
	if (pageNum <= maxPageResolution.value) {
		return { action: "abort", reason: "empty_page_before_max_page" };
	}
	return { action: "terminal", reason: "pagination_exhausted" };
}

async function reportEmptyPageDiagnostics(
	page: Page,
	pageNum: number,
	emit: BrowserCollectContext["emit"],
	progress: BrowserCollectContext["progress"],
	priorOrdersEvidence: PriorOrdersEvidence,
): Promise<EmptyListPageClassification> {
	const html = await page.content().catch((): string => "");
	const diag = diagnoseEmptyListPage(html, page.url());
	const maxPageResolution = resolveMaxPage(html);
	const classification = classifyEmptyListPage(
		diag,
		pageNum,
		maxPageResolution,
		priorOrdersEvidence,
	);
	if (classification.action === "terminal") {
		// A terminal classification must NOT emit a SKIP_RESULT: a skip marks the
		// stream as an unresolved attempt, which permanently vetoes the
		// `considered: 0` enumeration-boundary proof this run is entitled to
		// (reference-contract `evaluateStreamCoherence` rule 1). The retention case
		// still deserves to be legible, so it goes out as run progress — visible in
		// the run log, with no effect on the coverage axis.
		if (classification.reason === "source_reported_empty_after_retention") {
			await progress(HEB_EMPTY_AFTER_RETENTION_MESSAGE, { stream: "orders" });
		}
		return classification;
	}
	const message =
		classification.reason === "heb_empty_history_after_prior_orders"
			? HEB_EMPTY_AFTER_PRIOR_ORDERS_MESSAGE
			: `H-E-B list page ${pageNum}: empty page is not a proven terminal page (${classification.reason}).`;
	const diagnostics = {
		any_card: diag.any_card,
		body_preview: "",
		empty_state: diag.empty_state,
		has_prior_orders: priorOrdersEvidence.hasPriorOrders,
		incapsula_block: diag.incapsula_block,
		max_page_resolution: maxPageResolution,
		order_cards: diag.order_cards,
		password_form: diag.password_form,
		title: "",
		url: "",
	};
	if (HEB_LIST_READ_FAILURES.has(classification.reason)) {
		// `collect` reports the failed read for every affected stream.
		return { ...classification, message, diagnostics };
	}
	await emit({
		type: "SKIP_RESULT",
		stream: "orders",
		reason:
			classification.reason === "source_auth_or_challenge"
				? "session_repair_required"
				: "stream_collection_failed",
		recovery_hint: emptyListPageRecoveryHint(classification.reason),
		message,
		diagnostics,
	});
	return classification;
}

// ─── Coverage accounting (order_items detail hydration) ───────────────────

export interface OrderItemsCoverage {
	gap: string[];
	hydrated: string[];
	required: string[];
}

export function newOrderItemsCoverage(): OrderItemsCoverage {
	return { gap: [], hydrated: [], required: [] };
}

/**
 * Per-run, `orders` list-stream coverage accumulator — a distinct denominator
 * from `OrderItemsCoverage` (that one tracks the `order_items` detail-page
 * enrichment; this one tracks the `orders` list stream itself, so
 * `orders`/`checkpoint_window` can report honest evidence even on a run that
 * skips order_items entirely — H-E-B usage is genuinely light and orders-only
 * scans are a real steady-state).
 *
 * Every list-page order `runForwardScan` reaches `emitOrderAndItems` for is
 * "considered" (the denominator). An order is "covered" once the connector
 * made a real accounting decision for its `orders` record: either it
 * emitted, or the per-order fingerprint cursor deliberately suppressed a
 * byte-identical re-scrape. An order whose date never parses never reaches
 * `emitOrderAndItems`, so it is recorded separately as `dateDropped` —
 * considered, but not covered.
 */
export interface OrdersCoverage {
	considered: string[];
	covered: string[];
	dateDropped: string[];
	/** Known identities reported individually, not claimed as covered. */
	reportedMissing?: string[];
}

export function newOrdersCoverage(): OrdersCoverage {
	return { considered: [], covered: [], dateDropped: [] };
}

export function hasOnlyReportedOrderGaps(coverage: OrdersCoverage | undefined): boolean {
	if (!coverage || coverage.covered.length >= coverage.considered.length) return false;
	const accounted = new Set([...coverage.covered, ...(coverage.reportedMissing ?? [])]);
	return coverage.considered.every((id) => accounted.has(id));
}

/**
 * The detail-hydration outcome for one considered order.
 *  - `hydrated` — the detail page fetched and parsed.
 *  - `gap`      — the detail fetch was attempted but degraded, or the order
 *                 never reached the detail lane (e.g., unparseable order date).
 * Both outcomes remain in the required denominator — the order was enumerated
 * by the parent list scan and must not silently vanish from coverage.
 */
export type DetailOutcome = "hydrated" | "gap";

export function recordDetailOutcome(
	coverage: OrderItemsCoverage,
	orderId: string,
	outcome: DetailOutcome,
): void {
	coverage.required.push(orderId);
	if (outcome === "hydrated") {
		coverage.hydrated.push(orderId);
	} else {
		coverage.gap.push(orderId);
	}
}

function buildHebDetailGap(
	orderId: string,
	reason: HebDetailGapReason,
	failureKind: DetailFailureKind,
	orderDate?: string | undefined,
	diagnostic?: string | undefined,
	metrics: {
		elapsedMs?: number | undefined;
		pollCount?: number | undefined;
	} = {},
	itemCount?: number | null,
) {
	const elapsedMs = Math.max(0, Math.round(metrics.elapsedMs ?? 0));
	const pollCount = Math.max(0, Math.floor(metrics.pollCount ?? 0));
	const errorMessage = [
		`reason_code=${failureKind}`,
		`elapsed_ms=${elapsedMs}`,
		`poll_count=${pollCount}`,
		...(diagnostic ? [diagnostic] : []),
	].join(";");
	return buildDetailGap({
		stream: "order_items",
		parentStream: "orders",
		recordKey: orderId,
		reason,
		locator: {
			kind: "heb.order_detail",
			order_id: orderId,
			...(orderDate ? { order_date: orderDate } : {}),
			...(typeof itemCount === "number" && Number.isSafeInteger(itemCount) && itemCount > 0
				? { item_count: itemCount }
				: {}),
		},
		error: {
			class: classifyHebDetailFailure(failureKind),
			message: errorMessage.slice(0, 500),
		},
	});
}

/**
 * design.md Decision 4 / spec.md "manual-run-only for owner-started
 * assistance and latch-only for unattended runs": `manualRepairAttempted`
 * tracks whether this run has already spent its ONE shared run-scoped
 * repair attempt — shared across pending-gap recovery and forward scanning
 * so the two paths cannot each spend an independent attempt. `isManualRun`
 * is resolved once at run start from the trigger-kind/automation-mode
 * metadata (`hebAllowsInteractiveAuthRepair`) so every later failure site
 * branches on the same decision.
 */
export interface RunFlags {
	detailAttempts: number;
	isManualRun: boolean;
	manualRepairAttempted: boolean;
	sessionRepairRequired: boolean;
}

export interface EmitDeps extends HydrationDeps {
	/** Set when this sync keeps the list of orders whose page is still to be
	 *  read (see `OwedDetails`): `orders` and `nutrition` are asked for. */
	owedDetails?: OwedDetails | undefined;
	/** First-page authenticated source response explicitly reports no retained orders. */
	emptyOrderHistoryProven?: boolean;
	inventoryEvidence?: InventoryEvidence;
	capture?: BrowserCollectContext["capture"];
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	emittedAt: string;
	isRecordSelected?: BrowserCollectContext["isRecordSelected"];
	/** Per-order declared-vs-collected item counts, accumulated across the run
	 *  and rolled up into the `order_items` completeness anchor. Optional so
	 *  existing callers and tests that do not exercise the anchor need no
	 *  change. */
	itemCountTallies?: OrderItemTally[] | undefined;
	itemNotRead?: BrowserCollectContext["itemNotRead"];
	/** A later sync looks for the orders in `orderListDebt`. */
	recoversOrderList?: boolean;
	detailGaps?: BrowserCollectContext["detailGaps"];
	orderListPage?: number;
	orderListDebt?: Map<string, OrderListDebt>;
	deliveredOrderFingerprints?: Map<string, string>;
	orderDateRangeScoped?: boolean;
	/** Sink for unique products observed while collecting order item evidence,
	 *  deduped by product_id — the source `collectNutrition` looks products up
	 *  against. Undefined when nutrition is out of scope this run. */
	nutritionTargetSink?:
		| {
				seenProductIds: Set<string>;
				targets: NutritionTarget[];
		  }
		| undefined;
	orderItemsCoverage: OrderItemsCoverage | undefined;
	ordersCoverage: OrdersCoverage | undefined;
	ordersFingerprintCursor: FingerprintCursor | undefined;
	orderProjectionCursor?: OrderProjectionCursor | undefined;
	progress: BrowserCollectContext["progress"];
	sendInteraction: BrowserCollectContext["sendInteraction"];
	wantsItems: boolean;
	emitItems: boolean;
	wantsOrders: boolean;
}

/** Dependencies for the owner-started manual repair attempt — kept separate
 *  from EmitDeps because repair is browser/session-scoped, not
 *  emit/record-scoped, and tests exercising `resolveOrderDetail` without a
 *  repair scenario should not need to stub these. */
export interface RepairDeps extends HydrationDeps {
	capture?: BrowserCollectContext["capture"];
	sendInteraction: BrowserCollectContext["sendInteraction"];
	/** Optional deterministic seam for tests; production retains the polite
	 *  1500–2500ms post-repair delay by omitting this dependency. */
	waitForRepairRetry?: () => Promise<void>;
}

async function waitForRepairRetry(): Promise<void> {
	await politeDelay(
		HEB_REPAIR_RETRY_DELAY_MIN_MS +
			Math.random() *
				(HEB_REPAIR_RETRY_DELAY_MAX_MS - HEB_REPAIR_RETRY_DELAY_MIN_MS),
	);
}

/**
 * design.md Decision 4: on an owner-started manual run's first detail
 * failure classified as session loss, Incapsula block, or challenge, spend
 * the one shared `manualAction` attempt, re-probe via `probeHebSession`,
 * wait the bounded polite delay, and report whether the session recovered.
 * Never called on an unattended run (callers gate on `flags.isManualRun`
 * before reaching here) and never called more than once per run (callers
 * gate on `flags.manualRepairAttempted`) — this function itself marks the
 * attempt spent unconditionally on entry, before it knows the outcome, so a
 * thrown/rejected manualAction still consumes the one-shot budget rather
 * than being retried.
 */
async function attemptManualSessionRepair(
	page: Page,
	deps: RepairDeps,
	flags: RunFlags,
): Promise<boolean> {
	flags.manualRepairAttempted = true;
	try {
		await manualAction(
			{
				...(deps.capture ? { capture: deps.capture } : {}),
				message:
					"H-E-B needs you to sign back in or complete a challenge so this run can keep collecting your order details.",
				page,
				reason: "login",
			},
			deps.sendInteraction,
		);
	} catch {
		return false;
	}
	const recovered = await probeHebSession(page);
	if (!recovered) {
		return false;
	}
	await (deps.waitForRepairRetry ?? waitForRepairRetry)();
	return true;
}

/**
 * design.md Decision 4 / spec.md "manual-run-only for owner-started
 * assistance and latch-only for unattended runs":
 *   - Unattended run: on the first failure classified as session loss,
 *     Incapsula block, or challenge, latch `sessionRepairRequired`
 *     immediately and defer — no browser assistance is ever opened. This is
 *     the ONLY behavior on an unattended run; it never spends the manual
 *     repair budget, because it never has one.
 *   - Owner-started manual run: on that same first failure, if the one
 *     shared repair attempt has not yet been spent, spend it
 *     (`attemptManualSessionRepair`) and retry only the affected detail once
 *     if it recovers. If the attempt is already spent, or this repair
 *     attempt itself fails, latch and defer exactly like the unattended
 *     path — every subsequent failure this run behaves identically to an
 *     unattended run.
 *
 * `resolveOrderDetail` remains the single choke point every detail fetch
 * (forward-scan and old-gap recovery alike) passes through, so the shared
 * budget in `flags` cannot be spent twice by the two call sites.
 */
export async function resolveOrderDetail(
	page: Page,
	flags: RunFlags,
	orderId: string,
	repairDeps?: RepairDeps,
): Promise<DetailFetchResult> {
	if (flags.sessionRepairRequired) {
		if (flags.isManualRun && !flags.manualRepairAttempted && repairDeps) {
			// Do not open repair when no detail attempt remains for its retry.
			if (flags.detailAttempts >= MAX_DETAIL_ATTEMPTS_PER_RUN) {
				return {
					failureKind: "deferred_budget",
					reason: reasonForDetailFailure("deferred_budget"),
					status: "deferred",
				};
			}
			const recovered = await attemptManualSessionRepair(
				page,
				repairDeps,
				flags,
			);
			if (recovered) {
				flags.sessionRepairRequired = false;
				flags.detailAttempts += 1;
				const retryResult = await fetchOrderDetail(page, orderId, repairDeps);
				if (
					retryResult.status === "failed" &&
					retryResult.failureKind === "session_repair_required"
				) {
					// A second challenge right after a successful re-probe — latch for
					// the rest of the run rather than spending a second attempt.
					flags.sessionRepairRequired = true;
				}
				return retryResult;
			}
			// Repair itself failed (manualAction rejected or re-probe still dead):
			// latch permanently and fall through to the deferred response below.
			flags.sessionRepairRequired = true;
		}
		return Promise.resolve({
			failureKind: "session_repair_required",
			reason: reasonForDetailFailure("session_repair_required"),
			status: "deferred",
		});
	}
	if (flags.detailAttempts >= MAX_DETAIL_ATTEMPTS_PER_RUN) {
		return Promise.resolve({
			failureKind: "deferred_budget",
			reason: reasonForDetailFailure("deferred_budget"),
			status: "deferred",
		});
	}
	flags.detailAttempts += 1;
	return fetchOrderDetail(page, orderId, repairDeps);
}

// ─── Old-gap recovery (drains pending order_items detail gaps) ────────────
// Mirrors connectors/amazon/index.ts's recoverPendingOrderItemDetailGaps*
// shape (design doc "Collector plan" §3: "recovery pass drains old gaps
// before new forward scanning").

function readRecoverableHebOrderDetailGap(
	gap: BrowserCollectContext["detailGaps"][number],
): {
	gapId: string;
	itemCount: number | undefined;
	orderDate: string | undefined;
	orderId: string;
	recordKey: string | number;
} | null {
	if (gap.stream !== "order_items" || gap.status !== "pending") {
		return null;
	}
	const locator = gap.detail_locator;
	if (locator?.kind !== "heb.order_detail") {
		return null;
	}
	const orderId = locator.order_id;
	if (typeof orderId !== "string" || orderId.length === 0) {
		return null;
	}
	const orderDate =
		typeof locator.order_date === "string" && locator.order_date.length > 0
			? locator.order_date
			: undefined;
	return {
		gapId: gap.gap_id,
		itemCount: typeof locator.item_count === "number" && Number.isSafeInteger(locator.item_count) && locator.item_count > 0
			? locator.item_count
			: undefined,
		orderDate,
		orderId,
		recordKey: gap.record_key ?? orderId,
	};
}

export interface HebDetailRecoveryDeps extends HydrationDeps {
	capture?: BrowserCollectContext["capture"];
	detailGaps: readonly BrowserCollectContext["detailGaps"][number][];
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
	emit: BrowserCollectContext["emit"];
	emitRecord: BrowserCollectContext["emitRecord"];
	emittedAt: string;
	requestDetailGapPage?:
		| BrowserCollectContext["requestDetailGapPage"]
		| undefined;
	sendInteraction: BrowserCollectContext["sendInteraction"];
}

async function recoverPendingOrderItemDetailGapPage(
	page: Page,
	deps: HebDetailRecoveryDeps,
	flags: RunFlags,
	gaps: readonly BrowserCollectContext["detailGaps"][number][],
	attemptCeiling: number,
): Promise<{ recovered: number; reDeferred: number; skipped: number }> {
	let recovered = 0;
	let reDeferred = 0;
	let skipped = 0;
	for (const gap of gaps) {
		const locator = readRecoverableHebOrderDetailGap(gap);
		if (!locator) {
			if (gap.stream === "order_items" && gap.status === "pending") {
				skipped += 1;
			}
			continue;
		}
		if (flags.detailAttempts >= attemptCeiling) {
			// Past this run's share of the budget. The host takes back a lease the
			// run did not settle without counting an attempt, and serves the gaps
			// with the fewest attempts first, so these come first next run.
			skipped += 1;
			continue;
		}
		const result = await resolveOrderDetail(page, flags, locator.orderId, {
			...(deps.capture ? { capture: deps.capture } : {}),
			detailSurfaceTimeoutMs: deps.detailSurfaceTimeoutMs,
			sendInteraction: deps.sendInteraction,
			waitForHydration: deps.waitForHydration,
			...(locator.itemCount === undefined ? {} : { expectedItemCount: locator.itemCount }),
		});
		if (result.status === "hydrated") {
			if (!locator.orderDate) {
				// A legacy/pre-fix gap carries no trustworthy order_date in its
				// locator (order_items.order_date is a required, non-null schema
				// field, so we cannot emit an item record here without inventing
				// one). Retain the pending gap unchanged rather than fabricate the
				// current run date as the owner-visible purchase date — a future
				// run whose gap does carry a real date will recover it properly.
				await deps.emit(
					buildHebDetailGap(
						locator.orderId,
						"temporary_unavailable",
						"parse_missing",
						locator.orderDate,
						undefined,
						{},
						locator.itemCount,
					),
				);
				reDeferred += 1;
				continue;
			}
			for (const [itemIndex, item] of result.detail.items.entries()) {
				const accepted = await emitValidatedItem(
					deps,
					buildOrderItemRecord(
						locator.orderId,
						locator.orderDate,
						item,
						itemIndex,
						deps.emittedAt,
						result.detail.items,
					),
				);
				if (!accepted) {
					result.evidence.rejectedRows += 1;
					result.inventoryComplete = false;
				}
			}
			if (!result.inventoryComplete) {
				await emitInventoryIncomplete(deps, "order_items");
				await deps.emit(
					buildHebDetailGap(
						locator.orderId,
						"temporary_unavailable",
						"detail_surface_incomplete",
						locator.orderDate,
						result.diagnostic,
						{ elapsedMs: result.elapsedMs, pollCount: result.pollCount },
						locator.itemCount,
					),
				);
				reDeferred += 1;
				continue;
			}
			await deps.emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: locator.gapId,
				stream: "order_items",
				record_key: locator.recordKey,
			});
			recovered += 1;
			continue;
		}
		if (
			result.status === "failed" &&
			result.failureKind === "session_repair_required"
		) {
			flags.sessionRepairRequired = true;
		}
		await deps.emit(
			buildHebDetailGap(
				locator.orderId,
				result.reason,
				result.failureKind,
				locator.orderDate,
				result.diagnostic,
				{ elapsedMs: result.elapsedMs, pollCount: result.pollCount },
				locator.itemCount,
			),
		);
		reDeferred += 1;
	}
	return { recovered, reDeferred, skipped };
}

export async function recoverPendingOrderItemDetailGaps(
	page: Page,
	deps: HebDetailRecoveryDeps,
	flags: RunFlags,
	attemptCeiling = MAX_DETAIL_ATTEMPTS_PER_RUN,
): Promise<{ recovered: number; stoppedWithPending: boolean }> {
	let recovered = 0;
	let gaps = deps.detailGaps;
	while (gaps.length > 0) {
		const result = await recoverPendingOrderItemDetailGapPage(
			page,
			deps,
			flags,
			gaps,
			attemptCeiling,
		);
		recovered += result.recovered;
		if (!deps.requestDetailGapPage) {
			return {
				recovered,
				stoppedWithPending: result.reDeferred + result.skipped > 0,
			};
		}
		if (result.recovered === 0 && result.reDeferred + result.skipped > 0) {
			return { recovered, stoppedWithPending: true };
		}
		gaps = await deps.requestDetailGapPage({ streams: ["order_items"] });
	}
	return { recovered, stoppedWithPending: false };
}

export async function recoverPendingOrderItemDetailGapsBeforeForwardRun(
	page: Page,
	deps: HebDetailRecoveryDeps,
	flags: RunFlags,
	options: {
		recoveryOnly?: boolean;
		wantsItems: boolean;
		wantsNutrition?: boolean;
	},
): Promise<{
	recovered: number;
	stoppedWithPending: boolean;
	suppressForward: boolean;
}> {
	if (!options.wantsItems) {
		const suppressForward = options.recoveryOnly === true;
		// A nutrition-only run does not recover `order_items` gaps (that would
		// emit an unrequested stream), but a pending gap still means some order's
		// products were never enumerated. Report it so the nutrition coverage gate
		// blocks completion instead of treating those orders as absent.
		const pendingItemGaps = options.wantsNutrition
			? deps.detailGaps.filter(
					(gap) => gap.stream === "order_items" && gap.status === "pending",
				).length
			: 0;
		if (suppressForward && options.wantsNutrition) {
			await emitNutritionCoverageIncomplete(
				deps,
				"order_scan_suppressed",
				"H-E-B nutrition was not collected because recovery-only mode suppressed the order-history scan.",
				{ recovery_only: true },
			);
		}
		return {
			recovered: 0,
			stoppedWithPending: pendingItemGaps > 0,
			suppressForward,
		};
	}
	// A recovery-only run has no forward scan to leave budget for.
	const recovery = await recoverPendingOrderItemDetailGaps(
		page,
		deps,
		flags,
		options.recoveryOnly === true
			? MAX_DETAIL_ATTEMPTS_PER_RUN
			: Math.min(
					MAX_DETAIL_ATTEMPTS_PER_RUN,
					flags.detailAttempts + MAX_RECOVERY_ATTEMPTS_PER_RUN,
				),
	);
	const detailBudgetExhausted =
		flags.detailAttempts >= MAX_DETAIL_ATTEMPTS_PER_RUN;
	const suppressForward =
		options.recoveryOnly === true || detailBudgetExhausted;
	if (suppressForward && options.wantsNutrition) {
		await emitNutritionCoverageIncomplete(
			deps,
			"order_scan_suppressed",
			"H-E-B nutrition was not collected because order-item recovery suppressed the order-history scan.",
			{
				detail_budget_exhausted: detailBudgetExhausted,
				detail_attempts: flags.detailAttempts,
				recovery_only: options.recoveryOnly === true,
			},
		);
	}
	return {
		...recovery,
		suppressForward,
	};
}

async function emitValidatedItem(
	deps: Pick<EmitDeps, "emit" | "emitRecord">,
	record: ReturnType<typeof buildOrderItemRecord>,
): Promise<boolean> {
	if (!orderItemsSchema.safeParse(record).success) {
		await emitInventoryIncomplete(deps, "order_items");
		return false;
	}
	await deps.emitRecord("order_items", record);
	return true;
}

/** Report a known order without claiming that it was delivered. */
async function reportUnreadableOrder(
	deps: EmitDeps,
	orderId: string,
	candidate: Pick<ReturnType<typeof buildOrderRecord>, "id" | "order_date">,
	message: string,
): Promise<void> {
	if (!deps.wantsOrders || !deps.itemNotRead ||
		deps.isRecordSelected?.("orders", candidate) === false) return;
	await deps.itemNotRead({
		stream: "orders",
		recordKey: orderId,
		reason: deps.orderListDebt?.get(orderId)?.exhausted ? "source_unrepresentable" : "temporary_unavailable",
		...(deps.recoversOrderList ? { noted: "heb_orders_deferred" as const } : {}),
		message,
		locator: { kind: "heb.order_list", order_id: orderId, list_page: deps.orderListPage ?? 1,
			...(deps.orderListDebt?.get(orderId)?.exhausted ? { exhausted: true } : {}),
		},
		otherwise: {
			reason: "order_row_unreadable",
			recovery_hint: deps.orderListDebt?.get(orderId)?.exhausted
				? { action: "retry_on_connector_upgrade", retryable: false }
				: { action: "retry_by_runtime", retryable: true },
		},
	});
	if (deps.orderListDebt && !deps.orderListDebt.get(orderId)?.exhausted)
		deps.orderListDebt.set(orderId, { id: orderId, page: deps.orderListPage ?? 1, phase: "hint" });
	if (deps.ordersCoverage) (deps.ordersCoverage.reportedMissing ??= []).push(orderId);
}

/** Emit the order record + per-item detail records for a single list-page order. */
async function emitOrderAndItems(
	deps: EmitDeps,
	listOrder: ListPageOrder,
	detail: OrderDetail | null,
	orderDate: string,
): Promise<void> {
	if (deps.wantsOrders) {
		const orderRecord = buildOrderRecord(listOrder, orderDate, deps.emittedAt);
		if (listOrder.source === "dom") {
			deps.orderProjectionCursor?.mergeFallback(orderRecord);
		}
		const accepted = ordersSchema.safeParse(orderRecord).success;
		const selected = deps.isRecordSelected?.("orders", orderRecord) ?? true;
		const owed = (deps.detailGaps ?? []).filter((gap) =>
			gap.stream === "orders" &&
			gap.status === "pending" &&
			gap.record_key === listOrder.orderId &&
			gap.detail_locator?.kind === "heb.order_list" &&
			gap.detail_locator.order_id === listOrder.orderId,
		);
		if (accepted && selected) {
			deps.orderProjectionCursor?.note(orderRecord);
			const changed = deps.ordersFingerprintCursor?.shouldEmit(orderRecord) ?? true;
			const fingerprint = recordFingerprint(orderRecord);
			const delivered = deps.deliveredOrderFingerprints?.get(listOrder.orderId) === fingerprint;
			if (!delivered && (changed || owed.length > 0 || deps.orderListDebt?.has(listOrder.orderId))) {
				await deps.emitRecord("orders", orderRecord);
				for (const gap of owed) await deps.emit({
					type: "DETAIL_GAP_RECOVERED",
					stream: "orders",
					gap_id: gap.gap_id,
					record_key: listOrder.orderId,
					...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
					reference_only: true,
				});
				deps.orderListDebt?.delete(listOrder.orderId);
				deps.deliveredOrderFingerprints?.set(listOrder.orderId, fingerprint);
			}
		}
		// A selected, valid unchanged record and a fresh emit both count.
		// A scope-excluded row is not a delivery or a missing item.
		if (deps.ordersCoverage && selected) {
			if (!deps.ordersCoverage.considered.includes(listOrder.orderId))
				deps.ordersCoverage.considered.push(listOrder.orderId);
			if (accepted && !deps.ordersCoverage.covered.includes(listOrder.orderId))
				deps.ordersCoverage.covered.push(listOrder.orderId);
		}
		if (!accepted && selected) await reportUnreadableOrder(
			deps, listOrder.orderId, orderRecord,
			"An H-E-B order could not be stored; it will be read again.",
		);
	}
	if (deps.wantsItems && detail) {
		for (const [itemIndex, item] of detail.items.entries()) {
			if (deps.emitItems) {
				await emitValidatedItem(
					deps,
					buildOrderItemRecord(
						listOrder.orderId,
						orderDate,
						item,
						itemIndex,
						deps.emittedAt,
						detail.items,
					),
				);
			}
			if (
				deps.nutritionTargetSink &&
				item.productId &&
				!deps.nutritionTargetSink.seenProductIds.has(item.productId)
			) {
				deps.nutritionTargetSink.seenProductIds.add(item.productId);
				deps.nutritionTargetSink.targets.push({
					name: item.name,
					productId: item.productId,
					productUrl: item.productUrl,
				});
			}
		}
		// Completeness anchor: H-E-B's own list card declared how many items
		// this order has. Recording the pair here — declared (list page) vs
		// collected (detail page) — lets the run compare two independent source
		// surfaces instead of trusting the detail page alone. Only orders whose
		// detail actually hydrated are tallied; a gapped order is already
		// reported as a DETAIL_GAP and must not also be counted as an item
		// shortfall.
		const fulfilledUnits = detail.items.every(
			(item) => item.quantity !== null && Number.isSafeInteger(item.quantity),
		)
			? detail.items.reduce((sum, item) => sum + (item.quantity ?? 0), 0)
			: null;
		if (
			listOrder.itemCount !== null &&
			(listOrder.itemCount !== detail.items.length ||
				fulfilledUnits === null ||
				fulfilledUnits !== listOrder.itemCount)
		) {
			connectorDiagnostic("heb", "item_count_reconciliation", {
				card_units: listOrder.itemCount,
				product_rows: detail.items.length,
				fulfilled_units: fulfilledUnits ?? "unknown",
				...(fulfilledUnits === null ? quantityShapeCounts(detail.items) : {}),
				reason: "unit_and_row_counts_differ",
			});
		}
		// Units are known only when every row has a whole quantity. Without them
		// the card's count has nothing to be compared with: a 2x line is one row
		// and a weighed line is a fraction, so a row count cannot show that items
		// are missing. Only a known shortfall reaches the owner or the run tally.
		if (fulfilledUnits !== null) {
			if (
				listOrder.itemCount !== null &&
				fulfilledUnits < listOrder.itemCount
			) {
				await deps.progress("An order's item count did not match its details");
			}
			deps.itemCountTallies?.push({
				orderId: listOrder.orderId,
				declaredItemCount: listOrder.itemCount,
				collectedItemCount: fulfilledUnits,
			});
		}
	}
}

/** How each row's quantity parsed, as counts only, so an order whose
 *  fulfilled units are unknown says why in its diagnostic line. */
function quantityShapeCounts(items: readonly { quantity: number | null }[]): {
	fractional_qty_rows: number;
	unparsed_qty_rows: number;
	whole_qty_rows: number;
} {
	const counts = {
		fractional_qty_rows: 0,
		unparsed_qty_rows: 0,
		whole_qty_rows: 0,
	};
	for (const { quantity } of items) {
		if (quantity === null) {
			counts.unparsed_qty_rows += 1;
		} else if (Number.isSafeInteger(quantity)) {
			counts.whole_qty_rows += 1;
		} else {
			counts.fractional_qty_rows += 1;
		}
	}
	return counts;
}

/** Process one list-page order: fetch detail (if in scope), account for
 *  coverage, emit gaps, and emit the order + item records. */
/** The `deps.wantsItems` branch of `processListOrder`: fetch the order
 *  detail (spending the repair budget through `resolveOrderDetail` if
 *  needed), account for coverage, and emit a gap on a non-hydrated outcome.
 *  Split out to keep `processListOrder`'s own cognitive complexity bounded. */
async function fetchDetailAndRecordCoverage(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	listOrder: ListPageOrder,
	orderDate: string,
): Promise<OrderDetail | null> {
	const result = await resolveOrderDetail(page, flags, listOrder.orderId, {
		...(deps.capture ? { capture: deps.capture } : {}),
		detailSurfaceTimeoutMs: deps.detailSurfaceTimeoutMs,
		expectedItemCount: listOrder.itemCount,
		onDetailProgress: deps.progress,
		sendInteraction: deps.sendInteraction,
		waitForHydration: deps.waitForHydration,
	});
	if (
		result.status === "failed" &&
		result.failureKind === "session_repair_required"
	) {
		flags.sessionRepairRequired = true;
	}
	if (result.status === "hydrated") {
		const validItems = result.detail.items.filter(
			(item, itemIndex) =>
				orderItemsSchema.safeParse(
					buildOrderItemRecord(
						listOrder.orderId,
						orderDate,
						item,
						itemIndex,
						deps.emittedAt,
						result.detail.items,
					),
				).success,
		);
		result.evidence.rejectedRows +=
			result.detail.items.length - validItems.length;
		result.detail.items = validItems;
		result.evidence.acceptedIds =
			result.evidence.rejectedRows === 0 ? [...result.evidence.sourceIds] : [];
		result.inventoryComplete = inventoryIsComplete(result.evidence);
	}
	if (result.status === "hydrated" && !result.inventoryComplete)
		await emitInventoryIncomplete(deps, "order_items");
	if (deps.orderItemsCoverage) {
		const outcome: DetailOutcome =
			result.status === "hydrated" && result.inventoryComplete
				? "hydrated"
				: "gap";
		recordDetailOutcome(deps.orderItemsCoverage, listOrder.orderId, outcome);
		if (result.status === "hydrated" && !result.inventoryComplete) {
			await deps.emit(
				buildHebDetailGap(
					listOrder.orderId,
					"temporary_unavailable",
					"detail_surface_incomplete",
					orderDate,
					result.diagnostic,
					{ elapsedMs: result.elapsedMs, pollCount: result.pollCount },
					listOrder.itemCount,
				),
			);
		}
		if (result.status !== "hydrated") {
			await deps.emit(
				buildHebDetailGap(
					listOrder.orderId,
					result.reason,
					result.failureKind,
					orderDate,
					result.diagnostic,
					{ elapsedMs: result.elapsedMs, pollCount: result.pollCount },
					listOrder.itemCount,
				),
			);
		}
	}
	return result.status === "hydrated" ? result.detail : null;
}

export async function processListOrder(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	listOrder: ListPageOrder,
): Promise<void> {
	const orderDate = parseOrderDate(listOrder.orderDateRaw);
	if (!orderDate) {
		// Record-level: the order joins the `orders` coverage denominator below
		// (considered, not covered), so a stream SKIP_RESULT would only make the
		// host drop every other order of the run.
		connectorDiagnostic("heb", "unparseable_order_date", {
			stream: "orders",
			coverage: "considered_not_covered",
		});
		await deps.emit({
			type: "PROGRESS",
			stream: "orders",
			message: "We skipped an order because its date could not be read",
		});
		// Unparseable order dates cannot reach the detail hydration lane. When
		// order_items are in scope, emit a DETAIL_GAP (not a policy skip) backed
		// by actionable evidence; the order was enumerated by the list scan, so
		// it must still join the required denominator.
		if (deps.wantsItems && deps.orderItemsCoverage) {
			recordDetailOutcome(deps.orderItemsCoverage, listOrder.orderId, "gap");
			await deps.emit(
				buildHebDetailGap(
					listOrder.orderId,
					"temporary_unavailable",
					"parse_missing",
					undefined,
				),
			);
		}
		// The list scan still enumerated this order, so the `orders` denominator
		// must not silently drop it: considered, but not covered (no accounting
		// decision was made for its `orders` record).
		const candidate = buildOrderRecord(listOrder, "", deps.emittedAt);
		const selected = deps.isRecordSelected?.("orders", candidate) ?? true;
		if (deps.ordersCoverage && (selected || deps.orderDateRangeScoped)) {
			if (!deps.ordersCoverage.considered.includes(listOrder.orderId))
				deps.ordersCoverage.considered.push(listOrder.orderId);
			deps.ordersCoverage.dateDropped.push(listOrder.orderId);
		}
		if (selected) await reportUnreadableOrder(
			deps, listOrder.orderId, candidate,
			"An H-E-B order has an unreadable date; it will be read again.",
		);
		return;
	}

	const owed = deps.wantsItems ? deps.owedDetails : undefined;
	const readAlready =
		owed !== undefined &&
		detailAlreadyRead(owed, listOrder.orderId, orderDate);
	const detail =
		deps.wantsItems && !readAlready
			? await fetchDetailAndRecordCoverage(
					page,
					deps,
					flags,
					listOrder,
					orderDate,
				)
			: null;
	if (owed && !readAlready)
		noteDetail(owed, listOrder, orderDate, detail !== null);

	await emitOrderAndItems(deps, listOrder, detail, orderDate);
}

/** An order whose page a sync had no time for while `order_items` was left
 *  out, so `nutrition` does not know its products yet. */
export interface OwedDetail {
	order_id: string;
	order_date: string;
	/** The card's item count, which the page is checked against. */
	item_count?: number;
}

/** How many orders the position lists. An order with no room is not dropped:
 *  its date is saved (`detail_unlisted_from`), and the walk goes down to it
 *  until it has been read or listed. */
const MAX_OWED_DETAILS = 500;

export interface OwedDetails {
	/** `detail_owed`, in the order in which the pages are asked for. */
	orders: Map<string, OwedDetail>;
	/** `order_items` is left out: an order whose page is not read is listed. */
	itemsLeftOut: boolean;
	/** The checkpoint up to which earlier syncs read or listed every order.
	 *  Absent: the saved position does not prove it. */
	readThrough?: string | undefined;
	/** Set when `unlistedFrom` makes this sync walk the whole list: where the
	 *  walk would otherwise have stopped. */
	skipBefore?: string | undefined;
	/** `detail_unlisted_from` of the saved position: orders of this date and
	 *  older are still to be read or listed. */
	unlistedFrom?: string | undefined;
	/** The date of the newest order this sync had no room to list. */
	firstUnlisted?: string | undefined;
	/** Orders whose page this sync asked for before the walk. */
	readNow: Set<string>;
}

/** Whether the walk need not open this order's page. */
function detailAlreadyRead(
	owed: OwedDetails,
	orderId: string,
	orderDate: string,
): boolean {
	if (owed.readNow.has(orderId)) return true;
	return (
		owed.skipBefore !== undefined &&
		orderDate < owed.skipBefore &&
		!owed.orders.has(orderId) &&
		!(owed.unlistedFrom !== undefined && orderDate <= owed.unlistedFrom)
	);
}

function noteDetail(
	owed: OwedDetails,
	listOrder: ListPageOrder,
	orderDate: string,
	read: boolean,
): void {
	const { orderId, itemCount } = listOrder;
	if (read) {
		owed.orders.delete(orderId);
		return;
	}
	const neverRead =
		(owed.itemsLeftOut &&
			(owed.readThrough === undefined || orderDate >= owed.readThrough)) ||
		(owed.unlistedFrom !== undefined && orderDate <= owed.unlistedFrom);
	if (!neverRead || owed.orders.has(orderId)) return;
	if (owed.orders.size < MAX_OWED_DETAILS) {
		owed.orders.set(orderId, {
			order_id: orderId,
			order_date: orderDate,
			...(itemCount === null ? {} : { item_count: itemCount }),
		});
		return;
	}
	// The list is read newest first, so the first with no room is the newest.
	owed.firstUnlisted ??= orderDate;
}

function readOwedRows(saved: unknown): [string, OwedDetail][] {
	if (!Array.isArray(saved)) return [];
	return saved.flatMap((row: Partial<OwedDetail> | null) =>
		row &&
		listPageOrderShape.shape.orderId.safeParse(row.order_id).success &&
		typeof row.order_date === "string"
			? [[row.order_id, row] as [string, OwedDetail]]
			: [],
	);
}

/** Open the pages of listed orders before the walk, so that their products
 *  reach `nutrition` (and `order_items`, when it is asked for). They take at
 *  most half of the pages that are left, so that the walk still has pages for
 *  new orders. One that fails goes to the back of the list. */
async function readOwedDetails(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	owed: OwedDetails,
): Promise<void> {
	const ceiling =
		flags.detailAttempts +
		Math.ceil((MAX_DETAIL_ATTEMPTS_PER_RUN - flags.detailAttempts) / 2);
	for (const row of [...owed.orders.values()]) {
		if (flags.detailAttempts >= ceiling || flags.sessionRepairRequired) break;
		// No list card here: only the items are sent, never the order's record.
		const order = {
			orderId: row.order_id,
			itemCount: row.item_count ?? null,
		} as ListPageOrder;
		const detail = await fetchDetailAndRecordCoverage(
			page,
			deps,
			flags,
			order,
			row.order_date,
		);
		owed.readNow.add(row.order_id);
		owed.orders.delete(row.order_id);
		if (detail === null) owed.orders.set(row.order_id, row);
		else
			await emitOrderAndItems(
				{ ...deps, wantsOrders: false },
				order,
				detail,
				row.order_date,
			);
	}
}

/** Why the walk stopped and what the source proved are separate: a missing or
 *  contradictory page list also stops the walk, with `no_end_signal`. */
export interface ForwardScanResult {
	end: ListEnd;
	/** Why the list as a whole counts as a failed read, although its readable
	 *  orders were kept. */
	readFailure: ListReadFailure | null;
	sourceReportedEmpty: boolean;
	pages: InventoryEvidence[];
	evidence: InventoryEvidence;
	newestOrderDate: string | null;
	oldestOrderDate: string | null;
	stoppedAtBoundary: boolean;
	truncated: boolean;
	maxPage: number;
}

/**
 * Walk the order-history list pages newest-first, processing every order and
 * tracking the newest order_date seen. Stops on a legitimate terminal page,
 * once a full page is entirely older than the resume boundary, once the
 * source's own pagination max is exhausted. There is no page ceiling: a
 * list longer than any fixed budget is still read to its oldest order, so
 * `truncated` is never set by stopping the walk early.
 */
export async function runForwardScan(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	boundary: string | null,
	priorOrdersEvidence: PriorOrdersEvidence = { hasPriorOrders: false },
): Promise<ForwardScanResult> {
	const pages: InventoryEvidence[] = [];
	let sourceReportedEmpty = false;
	let end: ListEnd = { kind: "no_end_signal" };
	let readFailure: ListReadFailure | null = null;
	let newestOrderDate: string | null = null;
	let oldestOrderDate: string | null = null;
	// Run-scoped dedup: parseOrdersListDom already dedupes within one page, but
	// a pagination-boundary repeat (the last order on page N reappearing as the
	// first order on page N+1) would otherwise be processed twice — double
	// list/item records and two DETAIL_GAPs for one logical order (S5).
	const seenOrderIds = new Set<string>();
	let stoppedAtBoundary = false;
	// The highest last page H-E-B named. A list that ends before it became
	// shorter during the read, so an order can have moved to a page already read.
	let highestLastPage = 0;
	const everyPageAnswered = () =>
		pages.every((read) => read.responseSucceeded === true);
	// Walk until the list itself ends (advertised max page, terminal page, or
	// a full page past the resume boundary). No per-run page budget: capping
	// the walk and restarting at the newest page next run would strand every
	// order past the cap forever.
	for (let pageNum = 1; ; pageNum += 1) {
		const hasMorePages = await (async (): Promise<boolean> => {
			const listPage = await loadListPage(
				page,
				pageNum,
				deps.emit,
				deps.progress,
				priorOrdersEvidence,
				deps.waitForHydration,
			);
			if (listPage === "terminal") {
				return false;
			}
			// Pagination max is captured from THIS page's own HTML inside
			// loadListPage(), before the per-order loop below can navigate the
			// shared page to any order-detail URL (fix for the item-enriched scan
			// silently truncating after page 1: detail HTML has no pagination nav).
			const { maxPage, orders } = listPage;
			const pageDeps = { ...deps, orderListPage: pageNum };
			for (const rejected of listPage.knownRejected ?? []) {
				const candidate = { id: rejected.id, order_date: rejected.date ?? "" };
				if (deps.isRecordSelected?.("orders", candidate) === false) {
					if (!rejected.date && deps.orderDateRangeScoped) readFailure ??= "order_row_unreadable";
					continue;
				}
				if (!deps.wantsOrders || !deps.itemNotRead) {
					readFailure ??= "order_row_unreadable";
					continue;
				}
				if (deps.ordersCoverage && !deps.ordersCoverage.considered.includes(rejected.id))
					deps.ordersCoverage.considered.push(rejected.id);
				await reportUnreadableOrder(pageDeps, rejected.id, candidate,
					"An H-E-B order card could not be read; it will be read again.");
			}
			highestLastPage = Math.max(highestLastPage, maxPage);
			sourceReportedEmpty =
				pageNum === 1 && listPage.sourceReportedEmpty === true;
			pages.push(listPage.evidence);
			readFailure ??= listPage.readFailure;
			if (
				orders.length > 0 &&
				orders.every((order) => seenOrderIds.has(order.orderId))
			) {
				throw new HebEnumerationUnprovenError("list_page_repeated", {
					ownerMessage: `H-E-B list page ${pageNum} repeated orders of the pages before it.`,
				});
			}

			await deps.progress(
				`H-E-B list page ${pageNum}: found ${orders.length} orders`,
				{ stream: "orders" },
			);

			const pageOrderDates: (string | null)[] = (listPage.knownRejected ?? []).map((row) => row.date);
			for (const listOrder of orders) {
				const orderDate = parseOrderDate(listOrder.orderDateRaw);
				// The boundary/pagination-stop decision considers every order date on
				// the page, repeats included — only the actual processing (which emits
				// records/gaps) is deduped below.
				pageOrderDates.push(orderDate);
				if (orderDate && (!newestOrderDate || orderDate > newestOrderDate)) {
					newestOrderDate = orderDate;
				}
				if (orderDate && (!oldestOrderDate || orderDate < oldestOrderDate)) {
					oldestOrderDate = orderDate;
				}
				if (seenOrderIds.has(listOrder.orderId)) {
					continue;
				}
				seenOrderIds.add(listOrder.orderId);
				await processListOrder(page, pageDeps, flags, listOrder);
			}

			if (pageNum >= maxPage) {
				// EXIT A — honest completion. The walk reached the end of the list as
				// H-E-B's own pagination nav advertised it; there is no untraversed
				// tail, so coverage may legitimately read complete. Checked BEFORE the
				// resume boundary: when the last advertised page is also entirely
				// older than the boundary, the walk still observed the end of the
				// list, so it must not be recorded as a boundary stop that leaves
				// history unscanned.
				//
				// A page whose own list is missing or contradictory leaves here too
				// (`loadListPage` then sets `maxPage` to this page): that is no proof.
				if (sourceReportedEmpty) {
					end = { kind: "proven", proof: "empty_state" };
				} else if (
					listPage.isLastPage &&
					pageNum === highestLastPage &&
					everyPageAnswered()
				) {
					end = { kind: "proven", proof: "end_signal" };
				}
				return false;
			}
			if (shouldStopPaginating(pageOrderDates, boundary)) {
				stoppedAtBoundary = true;
				// `collect` passes a boundary only from a position that a proven
				// read saved.
				if (everyPageAnswered()) {
					end = { kind: "proven", proof: "joined_to_proven_read" };
				}
				connectorDiagnostic("heb", "list_page_older_than_checkpoint", {
					page: pageNum,
				});
				await deps.progress("Reached orders we already have; stopping", {
					stream: "orders",
				});
				return false;
			}
			await politeDelay(LIST_PAGE_POLITE_DELAY_MS);
			return true;
		})();
		if (!hasMorePages) {
			break;
		}
	}

	const evidence = unprovenInventory(
		"orders",
		"https://www.heb.com/my-account/your-orders",
		"",
		"",
		[...seenOrderIds],
	);
	return {
		end,
		readFailure,
		sourceReportedEmpty,
		newestOrderDate,
		oldestOrderDate,
		stoppedAtBoundary,
		truncated: false,
		maxPage: highestLastPage,
		evidence,
		pages,
	};
}

type ListReadFailure = "list_page_reported_error" | "order_row_unreadable";

const LIST_READ_FAILURE_MESSAGES: Record<ListReadFailure, string> = {
	list_page_reported_error:
		"H-E-B reported an error on its order-history page. Any orders it still showed were kept.",
	order_row_unreadable:
		"H-E-B listed at least one order that could not be read. The orders that could be read were kept.",
};

interface LoadedListPage {
	sourceReportedEmpty?: boolean;
	evidence: InventoryEvidence;
	/** This page says which page it is, and that the list ends here. */
	isLastPage: boolean;
	readFailure: ListReadFailure | null;
	maxPage: number;
	orders: ListPageOrder[];
	knownRejected?: Array<{ id: string; date: string | null }>;
	paginationResolved?: true;
}

/** Navigate to and extract one order-history list page. Returns "terminal"
 *  when the page is a legitimate end-of-list (caller should stop paginating);
 *  throws on a non-terminal empty page (selector drift / auth challenge), and
 *  also throws — never "terminal" — when the page came up empty AFTER the
 *  list-page `goto()` itself failed (nav timeout/abort/page-closed): a failed
 *  navigation leaves the shared page on whatever HTML it last had (e.g. the
 *  prior order's detail page), which reads as zero order cards and would
 *  otherwise be misclassified as legitimate end-of-history (review3 P1).
 *
 *  `maxPage` is parsed from THIS list page's own HTML before returning — the
 *  caller must not re-read `page.content()` for pagination after this call,
 *  because item-enriched scans (`wantsItems`) navigate the shared Playwright
 *  page to order-detail URLs while processing this page's orders, which
 *  overwrites `page.content()` with detail HTML that has no pagination nav. */
async function loadListPage(
	page: Page,
	pageNum: number,
	emit: BrowserCollectContext["emit"],
	progress: BrowserCollectContext["progress"],
	priorOrdersEvidence: PriorOrdersEvidence,
	waitForHydration?: () => Promise<void>,
): Promise<LoadedListPage | "terminal"> {
	const url = `https://www.heb.com/my-account/your-orders?page=${pageNum}`;
	const navigation = await page
		.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS })
		.then((response) =>
			response?.ok() === false
				? {
						ok: false as const,
						error: new Error("H-E-B list HTTP response failed"),
					}
				: { ok: true as const, responseSucceeded: response?.ok() ?? null },
		)
		.catch((error: unknown) => ({ error, ok: false as const }));
	if (!navigation.ok) {
		throw new HebEnumerationUnprovenError("navigation_failed", {
			cause: navigation.error,
			ownerMessage: `H-E-B list page ${pageNum}: navigation failed; refusing to parse stale page content or advance the cursor.`,
			diagnostics: {
				error_class: navigation.error instanceof Error ? "Error" : "unknown",
			},
		});
	}
	await (waitForHydration ?? hydrationWait)();
	await page
		.waitForSelector('a[href*="/my-account/order-history/HEB"]', {
			timeout: LIST_PAGE_WAIT_MS,
			state: "attached",
		})
		.catch((): undefined => undefined);

	const html = await page.content().catch((): string => "");
	if (looksLoggedOut(page.url(), html) || isIncapsulaBlocked(html)) {
		await emit({
			type: "SKIP_RESULT",
			stream: "orders",
			reason: "session_repair_required",
			recovery_hint: emptyListPageRecoveryHint("source_auth_or_challenge"),
			message: `H-E-B list page ${pageNum} redirected to sign-in or was blocked by Incapsula.`,
		});
		throw hebSessionRequired();
	}
	if (
		page.url() !== url ||
		unprovenInventory("orders", url, page.url(), html).loading
	) {
		throw new HebEnumerationUnprovenError(
			"response_identity_or_readiness_unproven",
			{
				ownerMessage: `H-E-B list page ${pageNum} was not the requested order-history page or did not finish loading.`,
				diagnostics: { landed_on_requested_page: page.url() === url },
			},
		);
	}
	const position = readOrderListPosition(html);
	if (position.currentPages.some((current) => current !== pageNum)) {
		throw new HebEnumerationUnprovenError("list_page_not_the_one_requested", {
			ownerMessage: `H-E-B served a different order-history page than page ${pageNum}.`,
			diagnostics: { requested_page: pageNum, served: position.currentPages },
		});
	}
	const { orders, rejected, knownRejected } = await extractAndShapeCheckOrders(html, emit);
	const parsing = inspectOrderListParsing(html);
	const evidence = unprovenInventory("orders", url, page.url(), html, parsing.sourceIds);
	evidence.rejectedRows = parsing.rejectedRows;
	evidence.missingIdentityRows = parsing.missingIdentityRows;
	evidence.acceptedIds = orders.map((order) => order.orderId);
	evidence.responseSucceeded = navigation.responseSucceeded;
	const isLastPage =
		position.currentPages.length > 0 && position.lastPage === pageNum;
	let readFailure: ListReadFailure | null = null;
	if (position.reportsError) {
		readFailure = "list_page_reported_error";
	} else if (
		rejected > 0 ||
		evidence.rejectedRows > 0 ||
		evidence.missingIdentityRows > 0
	) {
		readFailure = "order_row_unreadable";
	}
	if (orders.length > 0 || knownRejected.length > 0) {
		const maxPageResolution = resolveMaxPage(html);
		if (maxPageResolution.kind !== "resolved") {
			const reason =
				maxPageResolution.kind === "absent"
					? "pagination_metadata_absent"
					: "pagination_metadata_contradictory";
			connectorDiagnostic("heb", "list_end_unproven", {
				page: pageNum,
				reason,
			});
			return { maxPage: pageNum, orders, knownRejected, evidence, isLastPage, readFailure };
		}
		return {
			maxPage: maxPageResolution.value,
			paginationResolved: true,
			orders,
			knownRejected,
			evidence,
			isLastPage,
			readFailure,
		};
	}
	if (
		pageNum === 1 &&
		orders.length === 0 &&
		navigation.responseSucceeded === true &&
		!evidence.loading &&
		evidence.rejectedRows === 0 &&
		evidence.missingIdentityRows === 0 &&
		evidence.sourceIds.length === 0 &&
		sourceReportsEmptyHistory(html) &&
		(!priorOrdersEvidence.hasPriorOrders ||
			priorOrdersAreBeyondRetention(priorOrdersEvidence, new Date()))
	)
		return {
			maxPage: 1,
			orders,
			evidence,
			isLastPage,
			readFailure,
			sourceReportedEmpty: true,
		};
	if (readFailure !== null) {
		throw new HebEnumerationUnprovenError(readFailure, {
			ownerMessage: LIST_READ_FAILURE_MESSAGES[readFailure],
		});
	}
	const classification = await reportEmptyPageDiagnostics(
		page,
		pageNum,
		emit,
		progress,
		priorOrdersEvidence,
	);
	if (classification.action === "terminal") {
		return "terminal";
	}
	if (classification.reason === "source_auth_or_challenge") {
		throw hebSessionRequired();
	}
	throw new HebEnumerationUnprovenError(classification.reason, {
		...(classification.message === undefined
			? {}
			: { ownerMessage: classification.message }),
		...(classification.diagnostics === undefined
			? {}
			: { diagnostics: classification.diagnostics }),
	});
}

const ORDER_DERIVED_STREAMS = ["orders", "order_items", "nutrition"] as const;

/** Those of `streams` that this sync sends, each with its start date. A stream
 *  limited to named records is left out: it does not send every order. */
function startDates(
	requested: ReadonlyMap<string, StreamScope>,
	streams: readonly string[],
): Record<string, string | null> {
	return Object.fromEntries(
		streams.flatMap((stream) => {
			const scope = requested.get(stream);
			return scope && !scope.resources && !scope.time_range?.until
				? [[stream, scope.time_range?.since ?? null]]
				: [];
		}),
	);
}

/** True when the read that saved `readToEnd` sent all that is asked for now:
 *  each stream, from the same start date or an earlier one. */
function wasReadToEnd(
	readToEnd: OrdersStateShape["read_to_end"],
	requested: ReadonlyMap<string, StreamScope>,
): boolean {
	return ORDER_DERIVED_STREAMS.every((stream) => {
		const scope = requested.get(stream);
		if (!scope) return true;
		// An explicit older selection must be read, not hidden by a global head boundary.
		if (scope.resources || scope.time_range?.until) return false;
		const readFrom = readToEnd?.[stream];
		if (readFrom === undefined) return false;
		const since = scope.time_range?.since;
		return (
			readFrom === null ||
			(since !== undefined && Date.parse(since) >= Date.parse(readFrom))
		);
	});
}

/** Build the next `orders` STATE cursor from this run's newest order_date
 *  (falling back to the prior checkpoint when no order was seen) and the
 *  fingerprint cursor, if any.
 *
 *  `truncated` is the page-ceiling exit. It must hold the checkpoint back,
 *  and this is the permanent-loss guard, not a nicety. The list is
 *  reverse-chronological, so `newestOrderDate` comes from page 1 — the very
 *  first page read. Committing it after a truncated walk would claim
 *  "everything at or before this date is covered" while pages 51..N were never
 *  read at all. The next run derives `resumeBoundary` from that checkpoint and
 *  `shouldStopPaginating` halts as soon as one full page falls older than it,
 *  so the untraversed tail would never be revisited by any future run: the
 *  data becomes unreachable forever, silently. Keeping the PRIOR checkpoint
 *  makes the next run re-walk from where coverage was genuinely proven.
 */
export function buildOrdersStateCursor(
	newestOrderDate: string | null,
	ordersState: OrdersStateShape,
	ordersFingerprintCursor: FingerprintCursor | undefined,
	readToEnd: Record<string, string | null>,
	truncated = false,
): OrdersStateShape {
	const nextCheckpoint = truncated
		? ordersState.checkpoint
		: (newestOrderDate ?? ordersState.checkpoint);
	const cursor: OrdersStateShape = {
		...(nextCheckpoint === undefined ? {} : { checkpoint: nextCheckpoint }),
		read_to_end: readToEnd,
	};
	if (ordersFingerprintCursor && ordersFingerprintCursor.size() > 0) {
		cursor.fingerprints = ordersFingerprintCursor.toState();
	}
	return cursor;
}

export async function emitOrderItemsCoverage(
	deps: EmitDeps,
	coverage: OrderItemsCoverage,
): Promise<void> {
	if (
		!inventoryIsComplete(deps.inventoryEvidence) &&
		!(deps.emptyOrderHistoryProven && coverage.required.length === 0)
	) {
		await emitInventoryIncomplete(deps, "order_items");
		return;
	}
	await emitDetailCoverage(deps, {
		stream: "order_items",
		stateStream: "orders",
		requiredKeys: coverage.required,
		hydratedKeys: coverage.hydrated,
		gapKeys: coverage.gap,
		considered: coverage.required.length,
		covered: coverage.hydrated.length,
	});
}

/** Emitted with the finishing STATE, only after the list's end was proven. */
export async function emitOrdersCoverage(
	deps: EmitDeps,
	coverage: OrdersCoverage,
): Promise<void> {
	await emitDetailCoverage(deps, {
		stream: "orders",
		stateStream: "orders",
		requiredKeys: [],
		hydratedKeys: [],
		considered: coverage.considered.length,
		covered: coverage.covered.length,
	});
}

// ─── Checkpoint / incremental planning ─────────────────────────────────────

interface OrderListDebt {
	id: string;
	page: number;
	phase: "hint" | "sweep";
	exhausted?: true;
	unprovenSweep?: true;
}

function validOrderListDebt(value: unknown): value is OrderListDebt {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<OrderListDebt>;
	return listPageOrderShape.shape.orderId.safeParse(row.id).success &&
		Number.isSafeInteger(row.page) && (row.page ?? 0) > 0 &&
		(row.phase === "hint" || row.phase === "sweep") &&
		(row.exhausted === undefined || row.exhausted === true) &&
		(row.unprovenSweep === undefined || row.unprovenSweep === true);
}

function readOrderListDebt(
	saved: unknown,
	gaps: BrowserCollectContext["detailGaps"],
): Map<string, OrderListDebt> {
	const debt = new Map<string, OrderListDebt>();
	if (Array.isArray(saved)) {
		for (const row of saved) if (validOrderListDebt(row)) debt.set(row.id, row);
	}
	// A report may have landed even though the following position did not.
	for (const gap of gaps) {
		const locator = gap.detail_locator;
		if (gap.stream !== "orders" || gap.status !== "pending" ||
			locator?.kind !== "heb.order_list" || locator.order_id !== gap.record_key ||
			typeof locator.order_id !== "string" || debt.has(locator.order_id)) continue;
		const hinted = typeof locator.list_page === "number" && Number.isSafeInteger(locator.list_page) && locator.list_page > 0;
		const row = { id: locator.order_id, page: hinted ? locator.list_page : 1,
			phase: hinted ? "hint" : "sweep", ...(locator.exhausted === true ? { exhausted: true } : {}) };
		if (validOrderListDebt(row)) debt.set(row.id, row);
	}
	return debt;
}

async function finishOrderListSearch(deps: EmitDeps, debt: OrderListDebt): Promise<void> {
	if (!deps.itemNotRead) return;
	await deps.itemNotRead({
		stream: "orders",
		recordKey: debt.id,
		reason: "source_unrepresentable",
		noted: "heb_orders_deferred",
		message: "A previously unreadable H-E-B order was not found in the completed list search. No stored record was removed.",
		locator: { kind: "heb.order_list", order_id: debt.id, list_page: debt.page, exhausted: true },
		otherwise: { reason: "order_not_found_in_list", recovery_hint: { action: "retry_on_connector_upgrade", retryable: false } },
	});
	deps.orderListDebt?.set(debt.id, { ...debt, exhausted: true });
	await deps.progress("A previously unreadable order was not found in the list search; automatic retries have stopped.");
}

/** One extra list page per sync. A moved card is searched from the first
 *  page, one page per later sync. A missed sweep is not a deletion proof. */
async function recoverOneOrderListPage(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	prior: PriorOrdersEvidence,
	observed: ReadonlySet<string> = new Set(),
	seenPrefix = 0,
	maxPageHint = 0,
): Promise<boolean> {
	const debts = deps.orderListDebt;
	const first = debts && [...debts.values()].find((row) => !row.exhausted && !observed.has(row.id));
	if (!first || !deps.itemNotRead || !debts) return false;
	// Every prefix page was already read in this run; search only unseen pages.
	const debt = first.page <= seenPrefix
		? { ...first, page: seenPrefix + 1, phase: "sweep" as const }
		: first;
	// "More to come" is true only then. An order that stays damaged is looked for
	// once in each sync; it must not start the next sync by itself.
	const movedOn = () => {
		const now = debts.get(first.id);
		return now === undefined || now.exhausted === true || now.page > first.page;
	};
	const restart = () => debts.set(debt.id, { id: debt.id, page: 1, phase: "sweep" });
	const movePastUnverified = () => {
		if (debt.phase === "sweep" && debt.page < maxPageHint)
			debts.set(debt.id, { ...debt, page: debt.page + 1, unprovenSweep: true });
		else restart();
	};
	// Move this order to the end so a permanently damaged card cannot starve others.
	debts.delete(debt.id);
	debts.set(debt.id, debt);
	let result: LoadedListPage | "terminal";
	try {
		result = await loadListPage(page, debt.page, async (message) => {
			if (message.type === "PROGRESS") await deps.emit(message);
		}, deps.progress, prior, deps.waitForHydration);
	} catch (error) {
		if (!(error instanceof HebEnumerationUnprovenError)) throw error;
		// A moved or invalid hint does not justify reading an unverified page.
		if (debt.phase === "hint" || error.reason === "list_page_not_the_one_requested" ||
			(error.reason === "response_identity_or_readiness_unproven" && error.diagnostics?.landed_on_requested_page === false))
			movePastUnverified();
		return false;
	}
	if (result === "terminal") {
		// The old page number may no longer exist. Start the sweep at page 1.
		restart();
		return movedOn();
	}
	if (result.readFailure !== null) {
		movePastUnverified();
		return false;
	}
	const candidate = result.orders.find((row) => row.orderId === debt.id);
	if (candidate) {
		// This path is only for orders; the ordinary scan still owns child streams.
		await processListOrder(page, { ...deps, orderListPage: debt.page,
			wantsItems: false }, flags, candidate);
		return movedOn();
	}
	if (result.knownRejected?.some((row) => row.id === debt.id)) return movedOn();
	if (debt.phase === "hint") {
		restart();
	} else if (result.evidence.responseSucceeded === true && (result.sourceReportedEmpty ||
		(result.paginationResolved && result.isLastPage && result.maxPage === debt.page))) {
		// A skipped page was never absence evidence. Start a fresh sweep.
		if (debt.unprovenSweep) restart();
		else await finishOrderListSearch(deps, debt);
	} else if (debt.page < result.maxPage) {
		debts.set(debt.id, { ...debt, page: debt.page + 1 });
	}
	return movedOn();
}

export interface OrdersStateShape {
	checkpoint?: string;
	fingerprints?: Record<string, string>;
	order_projections?: ReturnType<OrderProjectionCursor["toState"]>;
	/** Set when H-E-B showed the end of the list this position covers: the
	 *  streams that read sent, each with its start date (null: from the first
	 *  order on). A later sync may stop at orders it already has only if that
	 *  read sent all that is asked for now. */
	read_to_end?: Record<string, string | null>;
	/** Proven list boundary, with identified missing orders saved separately. */
	enumerated_to_end?: Record<string, string | null>;
	order_list_debt?: OrderListDebt[];
	recheck?: OrderRecheck;
	/** Orders whose page is still to be read for `nutrition`. */
	detail_owed?: OwedDetail[];
	/** Orders of this date and older are still to be read or listed. */
	detail_unlisted_from?: string;
}

/** The place of the monthly read of older list pages. It is not the place of
 *  the ordinary read and never moves that one. */
interface OrderRecheck {
	/** When the whole list was last read, or when this count began. */
	since: string;
	/** The last older page that is done, or that the ordinary read reached.
	 *  Absent while no recheck is under way. */
	page?: number;
	/** The page after it could not be read in the last sync. */
	failed?: true;
}

function readOrderRecheck(saved: unknown): OrderRecheck | null {
	const { since, page, failed } = (saved ?? {}) as Partial<OrderRecheck>;
	if (typeof since !== "string" || Number.isNaN(Date.parse(since))) return null;
	return {
		since,
		...(Number.isSafeInteger(page) && (page ?? 0) > 0 ? { page } : {}),
		...(failed === true ? { failed } : {}),
	};
}

/**
 * Read a few of the list pages that the ordinary read did not reach, and send
 * the orders that changed. Only the list is read, no order details. Nothing
 * here can fail the sync or remove an order. The page read last is read once
 * more, because orders move to other pages when the list changes.
 */
async function recheckOlderOrders(
	page: Page,
	deps: EmitDeps,
	flags: RunFlags,
	prior: PriorOrdersEvidence,
	saved: OrderRecheck | null,
	{ pagesRead, lastPage }: { pagesRead: number; lastPage: number },
): Promise<OrderRecheck> {
	const finished = { since: deps.emittedAt };
	if (!saved) return finished;
	const age = Date.parse(deps.emittedAt) - Date.parse(saved.since);
	if (saved.page === undefined && age < RECHECK_AFTER_DAYS * MS_PER_DAY) return saved;

	// An answer that says less than the stored record must not replace it. The
	// position holds some fields of that record; the others must all be there.
	const saysAll = (order: ListPageOrder): boolean => {
		const date = parseOrderDate(order.orderDateRaw);
		if (date === null || order.total === null || order.itemCount === null ||
			order.fulfillmentMethod === "unknown" || order.fulfillmentLocation === null) return false;
		const record = buildOrderRecord(order, date, deps.emittedAt);
		return ordersSchema.safeParse(record).success &&
			deps.orderProjectionCursor?.saysLess(record, order.source) === false;
	};
	// Only the ordinary read settles what is owed, and counts.
	const recheckDeps: EmitDeps = {
		...deps, detailGaps: [], orderListDebt: new Map(),
		ordersCoverage: undefined, wantsItems: false,
	};
	const first = Math.max(saved.page ?? 0, pagesRead + 1);
	// What failed was the page after the saved one. When the ordinary read has
	// reached beyond it, no other page may take over its failure.
	let place: OrderRecheck = first > (saved.page ?? 0) + 1
		? { since: saved.since, page: first - 1 }
		: saved;
	await deps.progress("Looking for changes in older H-E-B orders", { stream: "orders" });
	for (let pageNum = first; pageNum < first + RECHECK_PAGES_PER_RUN; pageNum += 1) {
		await politeDelay(LIST_PAGE_POLITE_DELAY_MS);
		let list: LoadedListPage | "terminal" | null = null;
		try {
			list = await loadListPage(page, pageNum, async () => {}, async () => {}, prior, deps.waitForHydration);
		} catch {
			// The ordinary read is complete. This one goes on in a later sync.
		}
		if (list === "terminal") return finished;
		if (!list?.paginationResolved || list.evidence.responseSucceeded !== true) {
			connectorDiagnostic("heb", "older_orders_page_unread", { page: pageNum });
			// This page was done before; only the one after it is owed.
			if (pageNum === saved.page) continue;
			if (!place.failed) return { ...place, failed: true };
			// A page that fails in two syncs waits for the next month. It must not
			// keep the pages after it from being read.
			if (pageNum >= lastPage) return finished;
			place = { since: saved.since, page: pageNum };
			continue;
		}
		const orders = list.orders.filter(saysAll);
		if (list.readFailure !== null || orders.length < list.orders.length) {
			connectorDiagnostic("heb", "older_orders_kept_as_stored", {
				page: pageNum, orders: list.orders.length - orders.length,
				...(list.readFailure === null ? {} : { page_problem: list.readFailure }),
			});
		}
		for (const order of orders) {
			await processListOrder(page, recheckDeps, flags, order);
		}
		if (pageNum >= list.maxPage) return finished;
		// Reading the last page again is no progress: a failure stays noted.
		if (pageNum !== saved.page) place = { since: saved.since, page: pageNum };
	}
	return place;
}

/**
 * What this connection already knows about earlier orders, from the two things
 * the host hands back at the start of a run.
 *
 * - The committed `orders` checkpoint. Its existence is the claim that H-E-B
 *   once listed orders for this account, and it is the newest order date
 *   recorded (`buildOrdersStateCursor`).
 * - The pending `order_items` gaps, one per listed order whose items were not
 *   proven complete. The host commits no checkpoint for a list whose end was
 *   not proven, so for such an account these are the only evidence there is.
 *
 * The newest date is what the retention window is tested against. One gap
 * without a date leaves the age unknown.
 */
export function findPriorOrdersEvidence(
	ordersState: Pick<OrdersStateShape, "checkpoint">,
	detailGaps: BrowserCollectContext["detailGaps"],
): PriorOrdersEvidence {
	const orderDates = detailGaps
		.filter((gap) => gap.stream === "order_items" && gap.status === "pending")
		.map((gap) => readRecoverableHebOrderDetailGap(gap)?.orderDate);
	if (ordersState.checkpoint) {
		orderDates.push(ordersState.checkpoint);
	}
	return {
		hasPriorOrders: orderDates.length > 0,
		newestPriorOrderDate: orderDates.includes(undefined)
			? undefined
			: orderDates.sort().at(-1),
	};
}

/**
 * H-E-B's order list is globally reverse-chronological (not year-partitioned
 * like Amazon). Given the prior run's checkpoint date, compute the resume
 * boundary: `checkpoint - overlap` so a re-scan crossing the boundary still
 * catches status transitions on recently-seen orders (design doc "Collector
 * plan" §4). Returns null (scan everything) when there is no prior checkpoint.
 */
export function resumeBoundary(
	priorCheckpoint: string | undefined,
): string | null {
	if (!priorCheckpoint) {
		return null;
	}
	const d = new Date(priorCheckpoint);
	if (Number.isNaN(d.getTime())) {
		return null;
	}
	return new Date(d.getTime() - CHECKPOINT_OVERLAP_DAYS * MS_PER_DAY)
		.toISOString()
		.slice(0, 10);
}

/**
 * Given the newest order_date seen so far and a run's per-page order dates,
 * decide whether the forward walk should keep paginating. Stops once every
 * order on a page is older than the resume boundary (a full page past the
 * boundary means the rest of history is already covered).
 */
export function shouldStopPaginating(
	pageOrderDates: readonly (string | null)[],
	boundary: string | null,
): boolean {
	if (!boundary || pageOrderDates.length === 0) {
		return false;
	}
	return pageOrderDates.every((d) => d !== null && d < boundary);
}

// ─── profile ────────────────────────────────────────────────────────────

const PROFILE_URL = "https://www.heb.com/my-account/profile";

/** Fetch and emit the `profile` record. A profile page that fails to load or
 *  yields no name/email is reported as SKIP_RESULT rather than emitting a
 *  record with both fields null — an all-null profile is more likely a
 *  navigation/selector failure than a genuinely blank H-E-B profile. */
export async function collectProfile(
	page: Page,
	deps: Pick<
		EmitDeps,
		| "emit"
		| "emitRecord"
		| "emittedAt"
		| "reportStreamFailure"
		| "waitForHydration"
	>,
): Promise<void> {
	let responseSucceeded = false;
	try {
		const response = await page.goto(PROFILE_URL, {
			waitUntil: "domcontentloaded",
			timeout: NAV_TIMEOUT_MS,
		});
		responseSucceeded = response?.ok() === true;
	} catch {
		await deps.emit({
			type: "SKIP_RESULT",
			stream: "profile",
			reason: "profile_navigation_failed",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
			message: "H-E-B profile page navigation failed.",
		});
		return;
	}
	await (deps.waitForHydration ?? hydrationWait)();

	const landedUrl = page.url();
	const html = await page.content().catch((): string => "");
	if (SIGNIN_URL_RE.test(landedUrl) || looksLoggedOut(landedUrl, html)) {
		await deps.emit({
			type: "SKIP_RESULT",
			stream: "profile",
			reason: "session_repair_required",
			recovery_hint: { action: "refresh_credentials", retryable: false },
			message: "H-E-B profile page redirected to sign-in.",
		});
		return;
	}
	if (isIncapsulaBlocked(html)) {
		await deps.emit({
			type: "SKIP_RESULT",
			stream: "profile",
			reason: "session_repair_required",
			recovery_hint: { action: "refresh_credentials", retryable: false },
			message: "H-E-B profile page was blocked by Incapsula.",
		});
		return;
	}

	const record = parseAccountProfile(html);
	const loading = unprovenInventory(
		"profile",
		PROFILE_URL,
		landedUrl,
		html,
	).loading;
	if (
		!responseSucceeded ||
		landedUrl !== PROFILE_URL ||
		loading ||
		!record
	) {
		// The profile is one record, not an enumeration: a page that did not
		// load as the readable account profile is a failed read.
		await reportReadFailure(
			deps,
			"profile",
			"H-E-B profile page did not load as a readable account profile.",
			{ action: "retry_by_runtime", retryable: true },
			{
				response_succeeded: responseSucceeded,
				landed_on_profile: landedUrl === PROFILE_URL,
				loading,
				record_parsed: record !== null,
			},
		);
		return;
	}
	await deps.emitRecord("profile", record);
}

async function emitInventoryIncomplete(
	deps: Pick<EmitDeps, "emit">,
	stream: string,
): Promise<void> {
	await deps.emit({
		type: "SKIP_RESULT",
		stream,
		reason: "inventory_not_proven_complete",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message:
			"Valid H-E-B records were retained, but source evidence did not prove this inventory complete.",
	});
}

async function emitUnprovenOrders(
	deps: Pick<EmitDeps, "emit">,
	end: ListEnd,
	oldestRecordAt: string | null,
	message: string,
): Promise<void> {
	const skip = unprovenListSkip(end, {
		message,
		oldestRecordAt,
		stream: "orders",
	});
	if (skip) await deps.emit(skip);
}

// ─── nutrition ──────────────────────────────────────────────────────────

export interface NutritionTarget {
	name: string;
	productId: string;
	productUrl: string | null;
}

export interface NutritionCoverageGateInput {
	itemCountShort: boolean;
	orderHistoryStoppedAtBoundary: boolean;
	orderItemsGapCount: number;
	ordersRequested: boolean;
	orderItemsRequested: boolean;
	ordersTruncated: boolean;
	unrecoveredPriorOrderItemGapCount: number;
}

type NutritionCoverageGateCause =
	| "orders_truncated"
	| "resume_boundary"
	| "prior_detail_gaps"
	| "detail_gaps"
	| "item_count_short";

type NutritionCoverageCause =
	| NutritionCoverageGateCause
	| "order_scan_suppressed";

const NUTRITION_COVERAGE_BLOCK_REASONS: Record<
	NutritionCoverageGateCause,
	string
> = {
	orders_truncated:
		"order history stopped at the page budget before all orders were scanned",
	resume_boundary:
		"order history stopped at the resume checkpoint boundary before all historical orders were scanned in this run",
	prior_detail_gaps: "prior order_items detail gaps are still pending",
	detail_gaps: "order_items detail coverage has unresolved gaps",
	item_count_short:
		"some order_items records are short of the item counts declared by H-E-B",
};

function nutritionCoverageBlockCause(
	input: NutritionCoverageGateInput,
): NutritionCoverageGateCause | null {
	if (input.ordersTruncated) return "orders_truncated";
	if (input.orderHistoryStoppedAtBoundary) return "resume_boundary";
	if (input.unrecoveredPriorOrderItemGapCount > 0) return "prior_detail_gaps";
	if (input.orderItemsGapCount > 0) return "detail_gaps";
	if (input.itemCountShort) return "item_count_short";
	return null;
}

export function nutritionCoverageBlockReason(
	input: NutritionCoverageGateInput,
): string | null {
	const cause = nutritionCoverageBlockCause(input);
	return cause === null ? null : NUTRITION_COVERAGE_BLOCK_REASONS[cause];
}

/** Whether a later run can clear the block decides the hint. Detail gaps and
 *  a suppressed order scan are budget or transient outcomes that a rerun can
 *  finish. The page cap and the item-count shortfall are the same on every
 *  run. An incremental run always stops at its resume boundary by design, so
 *  that cause does not clear on a rerun either; only a collection change
 *  (a full re-walk for nutrition) can fix it. */
export function nutritionCoverageRecoveryHint(
	cause: NutritionCoverageCause,
):
	| { action: "retry_on_connector_upgrade"; retryable: false }
	| { action: "retry_by_runtime"; retryable: true } {
	switch (cause) {
		case "orders_truncated":
		case "resume_boundary":
		case "item_count_short":
			return { action: "retry_on_connector_upgrade", retryable: false };
		case "prior_detail_gaps":
		case "detail_gaps":
		case "order_scan_suppressed":
			return { action: "retry_by_runtime", retryable: true };
	}
}

async function emitNutritionCoverageIncomplete(
	deps: Pick<EmitDeps, "emit" | "reportStreamFailure">,
	cause: NutritionCoverageCause,
	message: string,
	diagnostics: Record<string, unknown>,
): Promise<void> {
	await deps.emit({
		type: "SKIP_RESULT",
		stream: "nutrition",
		reason: "inventory_not_proven_complete",
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message,
		diagnostics: { ...diagnostics, cause },
	});
}

const NUTRITION_PAGE_UNREAD_MESSAGE =
	"An H-E-B product page did not load, so its nutrition facts were not read.";

/** Fetch and emit `nutrition` records for every unique product this run's
 *  `order_items` collection observed. Products without a resolvable
 *  `product_url` receive an explicit not_found outcome; no URL is guessed. */
export async function collectNutrition(
	page: Page,
	targets: readonly NutritionTarget[],
	deps: Pick<
		EmitDeps,
		| "emit"
		| "emitRecord"
		| "emittedAt"
		| "reportStreamFailure"
		| "waitForHydration"
	>,
): Promise<{ lookupSkips: number; readFailures: number }> {
	let lookupSkips = 0;
	/** Lookups already reported as failed reads; a subset of `lookupSkips`. */
	let readFailures = 0;
	for (const target of targets) {
		if (!target.productUrl) {
			lookupSkips += 1;
			await emitInventoryIncomplete(deps, "nutrition");
			continue;
		}
		let responseSucceeded = false;
		try {
			const response = await page.goto(target.productUrl, {
				waitUntil: "domcontentloaded",
				timeout: NAV_TIMEOUT_MS,
			});
			responseSucceeded = response?.ok() === true;
		} catch {
			lookupSkips += 1;
			readFailures += 1;
			await reportReadFailure(
				deps,
				"nutrition",
				NUTRITION_PAGE_UNREAD_MESSAGE,
				{ action: "retry_by_runtime", retryable: true },
				{ source_reason: "nutrition_navigation_failed" },
			);
			continue;
		}
		await (deps.waitForHydration ?? hydrationWait)();
		const html = await page.content().catch((): string => "");
		const landedUrl = page.url();
		let resourceMatches = false;
		try {
			const requested = new URL(target.productUrl);
			const landed = new URL(landedUrl);
			resourceMatches =
				requested.origin === "https://www.heb.com" &&
				landed.origin === requested.origin &&
				landed.pathname === requested.pathname &&
				landed.pathname.split("/").filter(Boolean).at(-1) === target.productId;
		} catch {
			/* Invalid or missing identity is unproven. */
		}
		const loading = unprovenInventory(
			"nutrition",
			target.productUrl,
			landedUrl,
			html,
		).loading;
		if (
			SIGNIN_URL_RE.test(landedUrl) ||
			looksLoggedOut(landedUrl, html) ||
			isIncapsulaBlocked(html)
		) {
			await deps.emit({
				type: "SKIP_RESULT",
				stream: "nutrition",
				reason: "session_repair_required",
				recovery_hint: { action: "refresh_credentials", retryable: false },
				message:
					"H-E-B product page redirected to sign-in or was blocked by Incapsula.",
			});
			throw hebSessionRequired();
		}
		if (!responseSucceeded || !resourceMatches || loading) {
			lookupSkips += 1;
			readFailures += 1;
			await reportReadFailure(
				deps,
				"nutrition",
				NUTRITION_PAGE_UNREAD_MESSAGE,
				{ action: "retry_by_runtime", retryable: true },
				{
					source_reason: "nutrition_navigation_failed",
					response_succeeded: responseSucceeded,
					resource_matches: resourceMatches,
					loading,
				},
			);
			continue;
		}
		const extraction = parseNutritionDom(html);
		const panelReady =
			extraction.found &&
			[
				extraction.calories,
				extraction.proteinG,
				extraction.carbsG,
				extraction.fatG,
				extraction.sodiumMg,
				extraction.fiberG,
				extraction.sugarG,
				extraction.addedSugarG,
				extraction.cholesterolMg,
				extraction.saturatedFatG,
				extraction.transFatG,
				extraction.calciumMg,
				extraction.ironMg,
				extraction.potassiumMg,
				extraction.vitaminDMcg,
				extraction.servingSize,
				extraction.servingsPerContainer,
			].some((value) => value !== null);
		if (!panelReady) {
			lookupSkips += 1;
			await emitInventoryIncomplete(deps, "nutrition");
		}
		// Independent source fields remain useful even when the nutrition panel
		// is unknown. A blank shell never becomes a definitive not_found record.
		if (
			panelReady ||
			extraction.ingredients ||
			extraction.allergens ||
			extraction.highlights ||
			extraction.upc ||
			extraction.category
		) {
			await deps.emitRecord(
				"nutrition",
				buildNutritionRecord(
					target.productId,
					extraction,
					target.name,
					deps.emittedAt,
					target.productUrl,
					panelReady ? "heb_product_page" : "error",
				),
			);
		}
	}
	return { lookupSkips, readFailures };
}

// ─── Main ──────────────────────────────────────────────────────────────────

export function openOrdersFingerprintCursor(
	state: unknown,
	isRecordSelected: BrowserCollectContext["isRecordSelected"],
	collectionMode?: BrowserCollectContext["collectionMode"],
) {
	return openFingerprintCursor(state, {
		collectionMode,
		excludeFromFingerprint: ["fetched_at"],
		isRecordSelected: (record) =>
			isRecordSelected?.("orders", record) ?? true,
	});
}

export const hebConnector: BrowserConnectorConfig = {
	name: "heb",
	validateRecord,
	auth: { kind: "env", required: ["HEB_USERNAME", "HEB_PASSWORD"] },
	authOptional: true,
	// H-E-B is fronted by Incapsula, which fingerprints headless Chromium.
	// Persistent profile keeps cookies + TLS fingerprint warm across runs.
	browser: { profileName: "heb" },
	// Page-based, not cookie-name-based: a live-verified real session used
	// cookies named `sst`, `sat`, and `HEB_AMP_SESSION_ID` — none matched the
	// prior `SESSION_COOKIE_RE` heuristic, so a genuinely live seeded browser
	// profile probed as dead every time (heb_credentials_missing even though
	// no credential was ever needed). probeHebSession(page) loads the orders
	// page and checks for the real logged-in signal instead of guessing from
	// cookie names, which drift across Incapsula/HEB sessions.
	async probeSession({ page }: ProbeSessionArgs): Promise<boolean> {
		return probeHebSession(page);
	},
	// Opt in to treating a live probeSession as authoritative (skips
	// ensureSession/credential resolution entirely): probeHebSession is
	// page-based (navigates the real orders page), not a cookie-name
	// heuristic, so a live result here is a strong signal — see
	// `shouldDeferCredentialsToProbe` / `establishSession`'s doc comments.
	probeSessionIsAuthoritative: true,
	async ensureSession({
		assist,
		page,
		sendInteraction,
		capture,
		checkpoint,
		completeAssistance,
		credentials,
		onCredentialSubmit,
	}): Promise<void> {
		const ok = await ensureHebSession({
			assist,
			capture,
			checkpoint,
			completeAssistance,
			credentials,
			onCredentialSubmit,
			page,
			sendInteraction,
		});
		if (!ok) {
			throw new Error("heb_session_required");
		}
	},
	async collect(ctx: BrowserCollectContext): Promise<void> {
		const {
			collectionMode,
			scope,
			state,
			emitRecord,
			emit,
			progress,
			emittedAt,
			reportStreamFailure,
			page,
			capture,
			sendInteraction,
		} = ctx;
		const requested = new Map((scope?.streams || []).map((s) => [s.name, s]));
		const wantsOrders = requested.has("orders");
		const wantsItems = requested.has("order_items");
		const wantsProfile = requested.has("profile");
		const wantsNutrition = requested.has("nutrition");

		if (wantsProfile) {
			await collectProfile(page, {
				emit,
				emitRecord,
				emittedAt,
				reportStreamFailure,
			});
		}

		// Nutrition discovers products through order history and item details,
		// including when those source streams are not requested for emission.
		if (!(wantsOrders || wantsItems || wantsNutrition)) {
			return;
		}

		const nutritionTargets: NutritionTarget[] = [];
		const seenNutritionProductIds = new Set<string>();
		const collectItemEvidence = wantsItems || wantsNutrition;
		const collectNutritionTargets = wantsNutrition;

		const ordersState = (state.orders ?? {}) as OrdersStateShape;
		const orderListDebt = readOrderListDebt(ordersState.order_list_debt, ctx.detailGaps);
		const orderScope = requested.get("orders");
		const canRecoverOrderList = wantsOrders && !orderScope?.resources && !orderScope?.time_range;
		// An explicit full refresh ignores the resume checkpoint and walks the
		// whole order history. So does a sync whose saved position does not come
		// from a proven read of all that is asked for now: it would hide the orders
		// that read did not reach or did not send.
		const joinedBoundary =
			collectionMode === "full_refresh" ||
			!(wasReadToEnd(ordersState.read_to_end, requested) ||
				(Array.isArray(ordersState.order_list_debt) && ordersState.order_list_debt.every(validOrderListDebt) &&
					wasReadToEnd(ordersState.enumerated_to_end, requested)))
				? null
				: resumeBoundary(ordersState.checkpoint);
		// Orders whose page is still to be read for `nutrition` while items
		// are left out. The list is kept in the `orders` position, so without
		// `orders` there is nowhere to keep it.
		const keepsOwedDetails = wantsOrders && wantsNutrition;
		const unlistedFrom =
			collectionMode === "full_refresh"
				? undefined
				: ordersState.detail_unlisted_from;
		const boundary =
			keepsOwedDetails && unlistedFrom ? null : joinedBoundary;
		const owedDetails: OwedDetails = {
			orders: new Map(
				collectionMode === "full_refresh"
					? []
					: readOwedRows(ordersState.detail_owed),
			),
			itemsLeftOut: !wantsItems,
			readThrough:
				joinedBoundary === null ? undefined : ordersState.checkpoint,
			skipBefore: boundary === null ? (joinedBoundary ?? undefined) : undefined,
			unlistedFrom,
			readNow: new Set(),
		};
		// This connection's own record that H-E-B has listed orders for this
		// account before. It is what makes a later "no order history" page a
		// contradiction to escalate rather than a result to trust. Read here,
		// before gap recovery can settle a gap, and passed down explicitly.
		const priorOrders = findPriorOrdersEvidence(ordersState, ctx.detailGaps);

		const ordersFingerprintCursor = wantsOrders
			? openOrdersFingerprintCursor(state.orders, ctx.isRecordSelected, collectionMode)
			: undefined;
		const orderProjectionCursor = ordersFingerprintCursor ? new OrderProjectionCursor(ordersFingerprintCursor, ordersState.order_projections) : undefined;
		const orderItemsCoverage = collectItemEvidence
			? newOrderItemsCoverage()
			: undefined;
		// `orders` list-stream coverage is only meaningful when `orders` itself
		// is in scope; internal nutrition evidence does not measure an unrequested stream.
		const ordersCoverage = wantsOrders ? newOrdersCoverage() : undefined;
		// Declared-vs-collected item tallies for the `order_items` anchor.
		// Needed whenever item evidence is collected, including nutrition-only runs.
		const itemCountTallies: OrderItemTally[] | undefined = collectItemEvidence
			? []
			: undefined;

		const flags: RunFlags = {
			detailAttempts: 0,
			isManualRun: hebAllowsInteractiveAuthRepair(),
			manualRepairAttempted: false,
			sessionRepairRequired: false,
		};
		const deps: EmitDeps = {
			...(capture ? { capture } : {}),
			emit: async (message) => {
				// List-walk helpers describe an unproven enumeration with a raw
				// `stream_collection_failed` skip for `orders`. The collector reports
				// that failure itself, for each requested stream, through
				// `reportStreamFailure`; forwarding the raw skip would fail an
				// unrequested `orders` stream or double-report a requested one.
				if (
					message.type === "SKIP_RESULT" &&
					message.reason === "stream_collection_failed"
				)
					return;
				if (
					"stream" in message &&
					((message.stream === "orders" && !wantsOrders) ||
						(message.stream === "order_items" && !wantsItems))
				)
					return;
				await emit(message);
			},
			reportStreamFailure,
			emitRecord,
			emittedAt,
			isRecordSelected: ctx.isRecordSelected,
			...(ctx.itemNotRead ? { itemNotRead: ctx.itemNotRead } : {}),
			detailGaps: ctx.detailGaps,
			orderListDebt,
			recoversOrderList: canRecoverOrderList,
			deliveredOrderFingerprints: new Map(),
			orderDateRangeScoped: Boolean(orderScope?.time_range),
			itemCountTallies,
			nutritionTargetSink: collectNutritionTargets
				? {
						seenProductIds: seenNutritionProductIds,
						targets: nutritionTargets,
					}
				: undefined,
			orderItemsCoverage,
			ordersCoverage,
			ordersFingerprintCursor,
			orderProjectionCursor,
			progress,
			sendInteraction,
			wantsItems: collectItemEvidence,
			emitItems: wantsItems,
			wantsOrders,
			owedDetails: keepsOwedDetails ? owedDetails : undefined,
		};

		const hadOrderListDebt = orderListDebt.size > 0;
		let orderRecoveryRead = false;

		const gapRecovery = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
			page,
			{
				...(capture ? { capture } : {}),
				detailGaps: ctx.detailGaps,
				reportStreamFailure,
				emit,
				emitRecord,
				emittedAt,
				requestDetailGapPage: ctx.requestDetailGapPage,
				sendInteraction,
			},
			flags,
			{
				recoveryOnly: ctx.recoveryOnly === true,
				wantsItems,
				wantsNutrition,
			},
		);
		if (gapRecovery.stoppedWithPending && wantsItems) {
			connectorDiagnostic("heb", "gap_recovery_stopped_pending", {
				stoppedWithPending: true,
			});
			await progress(
				"Some order items are still missing; the next run will keep trying",
			);
		}
		if (gapRecovery.suppressForward) {
			const savedOrderRecovery = wantsOrders && canRecoverOrderList && hadOrderListDebt && Boolean(ctx.itemNotRead);
			if (savedOrderRecovery) {
				orderRecoveryRead = await recoverOneOrderListPage(page, deps, flags, priorOrders);
				await emit({
					type: "STATE", stream: "orders",
					cursor: { ...ordersState,
						...(ordersFingerprintCursor ? { fingerprints: ordersFingerprintCursor.toState() } : {}),
						...(orderProjectionCursor ? { order_projections: orderProjectionCursor.toState() } : {}),
						order_list_debt: [...orderListDebt.values()],
					},
				});
				if (orderRecoveryRead && [...orderListDebt.values()].some((debt) => !debt.exhausted))
					await emit(moreToCome({ stream: "orders", boundary: "order_list_recovery",
						reason: "heb_order_list_recovery_deferred", message: "More H-E-B order recovery remains.",
						positionSaved: true, read: 1 }));
			}
			for (const stream of [
				...(wantsOrders && !savedOrderRecovery ? ["orders"] : []),
				...(wantsItems ? ["order_items"] : []),
				...(wantsNutrition ? ["nutrition"] : []),
			])
				await emitInventoryIncomplete({ emit }, stream);
			return;
		}

		await progress("H-E-B session verified; scanning order history");
		if (keepsOwedDetails)
			await readOwedDetails(page, deps, flags, owedDetails);

		let scan: ForwardScanResult;
		try {
			scan = await runForwardScan(
				page,
				deps,
				flags,
				boundary,
				priorOrders,
			);
		} catch (error) {
			if (!(error instanceof HebEnumerationUnprovenError)) throw error;
			// Earlier pages may already have supplied valid product targets.
			if (wantsNutrition)
				await collectNutrition(page, nutritionTargets, {
					emit,
					emitRecord,
					emittedAt,
					reportStreamFailure,
				});
			for (const stream of [
				...(wantsOrders ? ["orders"] : []),
				...(wantsItems ? ["order_items"] : []),
				...(wantsNutrition ? ["nutrition"] : []),
			]) {
				if (error.readFailed)
					await reportReadFailure(
						{ emit, reportStreamFailure },
						stream,
						error.ownerMessage ?? error.message,
						emptyListPageRecoveryHint(error.reason),
						{ source_reason: error.reason, ...error.diagnostics },
					);
				else if (
					stream === "orders" &&
					error.reason === "heb_empty_history_after_prior_orders"
				)
					await emitUnprovenOrders(
						{ emit },
						{ kind: "no_end_signal" },
						null,
						HEB_EMPTY_AFTER_PRIOR_ORDERS_MESSAGE,
					);
				else await emitInventoryIncomplete({ emit }, stream);
			}
			return;
		}
		// The forward scan comes first: do not spend a second page on an order it saw.
		if (canRecoverOrderList && scan.readFailure === null && scan.end.kind === "proven") {
			const observed = new Set(scan.pages.flatMap(({ sourceIds }) => sourceIds));
			if (scan.end.proof !== "joined_to_proven_read") {
				for (const debt of orderListDebt.values()) {
					if (!debt.exhausted && !observed.has(debt.id))
						await finishOrderListSearch(deps, debt);
				}
			} else if (ctx.itemNotRead && [...orderListDebt.values()].some((debt) => !debt.exhausted && !observed.has(debt.id))) {
				await politeDelay(LIST_PAGE_POLITE_DELAY_MS);
				orderRecoveryRead = await recoverOneOrderListPage(
					page, deps, flags, priorOrders, observed, scan.pages.length, scan.maxPage,
				);
			}
		}
		let recheck = readOrderRecheck(ordersState.recheck);
		if (canRecoverOrderList && scan.readFailure === null && scan.end.kind === "proven") {
			recheck = scan.end.proof === "joined_to_proven_read"
				? await recheckOlderOrders(page, deps, flags, priorOrders, recheck,
					{ pagesRead: scan.pages.length, lastPage: scan.maxPage })
				: { since: emittedAt };
		}
		// An order whose search has ended was reported for good. It must not keep
		// the items and the nutrition of all other orders from completing.
		const openOrderDebt = [...orderListDebt.values()].filter((debt) => !debt.exhausted);
		const hasRelevantOrderDebt = canRecoverOrderList && openOrderDebt.length > 0;
		if (ordersCoverage && hasRelevantOrderDebt) {
			for (const { id } of openOrderDebt) {
				if (!ordersCoverage.considered.includes(id)) ordersCoverage.considered.push(id);
				(ordersCoverage.reportedMissing ??= []).push(id);
			}
		}
		// An order that was listed but not recorded is an unreadable row.
		const readFailure =
			scan.readFailure ??
			(ordersCoverage &&
			ordersCoverage.covered.length < ordersCoverage.considered.length
				? "order_row_unreadable"
				: null);
		const reportedGapsOnly = scan.readFailure === null && scan.end.kind === "proven" &&
			hasOnlyReportedOrderGaps(ordersCoverage);
		const listComplete = scan.end.kind === "proven" && readFailure === null && !hasRelevantOrderDebt;
		deps.emptyOrderHistoryProven = scan.sourceReportedEmpty;
		deps.inventoryEvidence = scan.evidence;
		// A walk that listed every order settles what had no room before.
		const stillUnlisted = keepsOwedDetails
			? owedDetails.firstUnlisted
			: unlistedFrom;
		const ordersPosition = (streams: readonly string[]) => ({
			type: "STATE" as const,
			stream: "orders",
			cursor: {
				...buildOrdersStateCursor(
					scan.newestOrderDate, ordersState, ordersFingerprintCursor,
					listComplete ? startDates(requested, streams) : {}, scan.truncated,
				),
				...(orderProjectionCursor ? { order_projections: orderProjectionCursor.toState() } : {}),
				...(orderListDebt.size > 0 ? { order_list_debt: [...orderListDebt.values()] } : {}),
				...(!listComplete ? { enumerated_to_end: startDates(requested, ["orders"]) } : {}),
				...(recheck ? { recheck } : {}),
				...(owedDetails.orders.size > 0
					? { detail_owed: [...owedDetails.orders.values()] }
					: {}),
				...(stillUnlisted ? { detail_unlisted_from: stillUnlisted } : {}),
			},
		});
		if (wantsOrders) {
			if (scan.end.kind === "proven" && scan.readFailure === null &&
				(reportedGapsOnly || (readFailure === null && hasRelevantOrderDebt))) {
				// The list boundary is proven, but some individual orders are owed.
				await emit(ordersPosition(["orders", "order_items"]));
				const missing = ordersCoverage ? ordersCoverage.considered.length - ordersCoverage.covered.length : 0;
				if (ordersCoverage && missing > 0 && canRecoverOrderList) {
					for (const message of notedMissing({
						ctx,
						stream: "orders",
						reason: "heb_orders_deferred",
						message: `${missing === 1 ? "1 H-E-B order" : `${String(missing)} H-E-B orders`} could not be read. A later sync looks again.`,
						considered: ordersCoverage.considered.length,
						covered: ordersCoverage.covered.length,
						notedInState: true,
					})) await emit(message);
				} else if (ordersCoverage) await emitOrdersCoverage(deps, ordersCoverage);
				if (orderRecoveryRead && [...orderListDebt.values()].some((debt) => !debt.exhausted))
					await emit(moreToCome({
						stream: "orders",
						boundary: "order_list_recovery",
						reason: "heb_order_list_recovery_deferred",
						message: "More H-E-B order recovery remains.",
						positionSaved: true,
						read: 1,
					}));
			} else if (readFailure !== null) {
				await reportReadFailure(
					{ emit, reportStreamFailure },
					"orders",
					LIST_READ_FAILURE_MESSAGES[readFailure],
					emptyListPageRecoveryHint(readFailure),
					{ source_reason: readFailure },
				);
			} else if (listComplete) {
				await emit(ordersPosition(["orders", "order_items"]));
				if (ordersCoverage) await emitOrdersCoverage(deps, ordersCoverage);
			} else {
				await emitUnprovenOrders(
					{ emit },
					scan.end,
					scan.oldestOrderDate,
					"Every order H-E-B showed was kept, but H-E-B did not show where its list ends.",
				);
			}
		}
		const detailsComplete =
			listComplete &&
			!gapRecovery.stoppedWithPending &&
			(orderItemsCoverage?.gap.length ?? 0) === 0;
		if (wantsItems && orderItemsCoverage) {
			if (detailsComplete)
				await emitOrderItemsCoverage(deps, orderItemsCoverage);
			else await emitInventoryIncomplete({ emit }, "order_items");
		}
		if (wantsNutrition) {
			// Enumeration completeness gates only completion, never valid upserts.
			const { lookupSkips, readFailures } = await collectNutrition(
				page,
				nutritionTargets,
				{
					emit,
					emitRecord,
					emittedAt,
					reportStreamFailure,
				},
			);
			// A product page that failed to load is read again only if the next
			// sync meets its order again.
			if (wantsOrders && listComplete && readFailures === 0)
				await emit(ordersPosition(ORDER_DERIVED_STREAMS));
			const itemCountShort = itemCountTallies
				? summarizeItemCounts(itemCountTallies).short > 0
				: false;
			// An order still to be read has products `nutrition` does not know.
			const coverageProven =
				detailsComplete &&
				!itemCountShort &&
				owedDetails.orders.size === 0 &&
				!stillUnlisted;
			// A lookup whose page failed to load is already reported as a failed
			// nutrition read; only other gaps leave the inventory unproven.
			const onlyReadFailures = lookupSkips > 0 && lookupSkips === readFailures;
			if (coverageProven && lookupSkips === 0) {
				await emit({
					type: "STATE",
					stream: "nutrition",
					cursor: {
						completed_at: emittedAt,
						product_count: nutritionTargets.length,
						source: "heb_order_history",
					},
				});
			} else if (!(coverageProven && onlyReadFailures))
				await emitInventoryIncomplete({ emit }, "nutrition");
		}
	},
};

if (isMainModule(import.meta.url)) {
	runConnector(hebConnector);
}
