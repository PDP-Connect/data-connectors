#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP DoorDash Connector (v0.2.0) — order history via GraphQL response capture.
 *
 * Streams: doordash.orders, doordash.order_items (per capability-map.json,
 * lane cut-doordash: doordash.orders splits into the two per D3).
 *
 * ## Acquisition strategy
 *
 * DoorDash's orders page (https://www.doordash.com/orders) fires a
 * `getConsumerOrdersWithDetails` GraphQL request as its own SPA loads. The
 * legacy Playwright scraper (data-connectors/doordash/doordash-playwright.js)
 * confirmed this endpoint name and used `page.captureNetwork` keyed on it,
 * plus a DOM-scrape fallback when the network capture came back empty. This
 * connector captures the SAME response with a plain Playwright
 * `page.waitForResponse` (no bespoke capture API — Patchright/Playwright's
 * response object is enough), and does not fall back to DOM scraping: the
 * authoring guide's structure-over-text rule (§2) says DOM scraping is a last
 * resort, and this connector has an evidenced network-response path, so a
 * duplicate/inconsistent DOM path only adds a second thing that can drift.
 * If the GraphQL response never arrives, the run reports a SKIP_RESULT
 * (`doordash_orders_response_not_observed`) instead of guessing from the DOM.
 *
 * Pagination: DoorDash's orders page infinite-scrolls, firing a repeat
 * `getConsumerOrdersWithDetails` request as the owner (or an automated
 * scroll) nears the bottom. Same approach as the legacy scraper: scroll,
 * capture, and repeat until a bottom scroll triggers no orders request or
 * two consecutive responses add no orders.
 *
 * ## Incremental cursor — NOT implemented; full refresh only
 *
 * Neither the legacy scraper nor any other evidence available to this lane
 * shows a `getConsumerOrdersWithDetails` request carrying an `after`/`offset`
 * cursor parameter, a `hasMore` field, or a stable "next page token" in its
 * response envelope — the legacy code's own pagination is scroll-triggered
 * and stops on "no new orders in this scroll", which is an anti-duplicate
 * heuristic, not a documented cursor contract. Per the authoring guide §6
 * ("don't invent cursors where the platform has none") and the task's
 * explicit instruction to default to full refresh when a stable stop
 * condition can't be justified, this connector performs a FULL REFRESH every
 * run: it walks the order list from the top and does not use a STATE cursor.
 * `manifests/doordash.json` reflects this (`incremental: false`,
 * `coverage_strategy: full_inventory`). Re-evaluate this once a live capture
 * shows the real request/response shape.
 *
 * ## Money
 *
 * DoorDash's GraphQL money envelope (`{ unitAmount, displayString }`) is
 * already integer minor units in `unitAmount` — no scaling needed. See
 * `parsers.ts#centsFromMonetary`.
 *
 * ## Auth
 *
 * Session-based via the shared Playwright persistent profile
 * (`browser: { profileName: "doordash" }`), same posture as Amazon/Reddit:
 * try the profile's existing session first, fall back to automated
 * email/password login (env `DOORDASH_USERNAME`/`DOORDASH_PASSWORD`), then
 * manual browser hand-off. DoorDash's login form is multi-step
 * (email → Continue → password → Submit) per the legacy scraper.
 *
 * ## Live-verified 2026-09-22 (cut-doordash-live lane)
 *
 * Two live runs against a real, freshly-authenticated DoorDash account
 * (`www.doordash.com/orders`, confirmed not `identity.doordash.com`)
 * captured the real `getConsumerOrdersWithDetails` response: 3 orders,
 * identical ids across both runs (full-refresh consistency, no dupes). The
 * real response did NOT carry `deliveryStatus` or `orderItems` on any of
 * the 3 orders (both fields absent, not empty-array) — `status` and
 * `item_count` correctly resolve to `null` for every record, and no
 * `order_items` records were ever emitted (there is nothing to emit). No
 * `payment_method_summary` source field was observed, confirming the
 * pre-existing null-only decision below. No incremental cursor/`hasMore`/
 * `after` param was observed on the real request either, confirming the
 * full-refresh design. `fixtures/doordash/scrubbed/pilot-real-shape/` is
 * now populated, calibrated by this capture's null/non-null field pattern
 * (no real owner values committed — see the pilot-fixture.test.ts header
 * and the lane report's Live evidence section). A negative control against
 * a fresh empty profile root confirmed the connector fails honestly
 * (`doordash_login_manual_incomplete`, landing on `identity.doordash.com`)
 * instead of reporting a false empty success.
 *
 * CHANGES
 *   v0.2.0 (2026-09-22) — real GraphQL response-capture collector; parsers.ts
 *     extracted and unit-tested against synthetic fixtures; full-refresh
 *     cursor policy (no evidenced incremental cursor). Live-verified same
 *     day (see above) after the session-probe host-detection fix.
 *   v0.1.0 (2026-04-19) — scaffold: session reachability probe only,
 *     unconditional SKIP_RESULT.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page, Request, Response } from "playwright";
import { ensureDoorDashSession } from "../../packages/polyfill-connectors/src/auto-login/doordash.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	type EnsureSessionArgs,
	type ProbeSessionArgs,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import {
	orderItemRecords,
	orderRecord,
	parseOrdersResponse,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { DoorDashOrderNode } from "./types.ts";

const SESSION_COOKIE = /^(session_id|dd_login|_cfuvid)$/;
const ORDERS_GRAPHQL_URL_RE = /getConsumerOrdersWithDetails/i;
const ORDERS_URL = "https://www.doordash.com/orders";

const SCROLL_SETTLE_MS = 3000;
const RESPONSE_WAIT_TIMEOUT_MS = 12_000;

export const DOORDASH_RETRYABLE_PATTERN =
	/ECONN|ETIMEDOUT|fetch failed|net::ERR_/i;

// ─── Network capture ─────────────────────────────────────────────────────

/**
 * Wait for the next `getConsumerOrdersWithDetails` response after triggering
 * `action` (a navigation or scroll). A request without a usable response
 * is a gap. A scroll that triggers no request can end a readable walk.
 */
export type OrdersResponse =
	| { kind: "none" }
	| { kind: "unreadable" }
	| { kind: "body"; body: unknown };

export async function waitForOrdersResponse(
	page: Page,
	action: () => Promise<void>,
): Promise<OrdersResponse> {
	let requestedOrders = false;
	const observeRequest = (req: Request): void => {
		if (ORDERS_GRAPHQL_URL_RE.test(req.url())) requestedOrders = true;
	};
	page.on("request", observeRequest);
	try {
		const responsePromise = page
			.waitForResponse(
				(res: Response) => ORDERS_GRAPHQL_URL_RE.test(res.url()),
				{
					timeout: RESPONSE_WAIT_TIMEOUT_MS,
				},
			)
			.catch((): null => null);
		await action();
		const response = await responsePromise;
		if (!response) return { kind: requestedOrders ? "unreadable" : "none" };
		if (!response.ok()) return { kind: "unreadable" };
		try {
			return { kind: "body", body: await response.json() };
		} catch {
			return { kind: "unreadable" };
		}
	} finally {
		page.off("request", observeRequest);
	}
}

// ─── Collect ─────────────────────────────────────────────────────────────

function reportsGraphqlErrors(
	body: unknown,
): body is { errors: unknown[]; data?: unknown } {
	return (
		typeof body === "object" &&
		body !== null &&
		"errors" in body &&
		Array.isArray(body.errors) &&
		body.errors.length > 0
	);
}

export interface CollectOrdersResult {
	invalidMembers: number;
	nodes: DoorDashOrderNode[];
	truncated: boolean;
	incompletePage: number | null;
	/** The scroll that did not start because the run budget was spent, or null. */
	budgetStoppedPage: number | null;
}

/**
 * Walk the orders page, capturing every `getConsumerOrdersWithDetails`
 * response as the page loads and then as it's scrolled. Dedupes by
 * `orderUuid` across pages (DoorDash's scroll-triggered refetch can overlap
 * the previous page). Injected `waitForResponseFn` + `scrollFn` so this is
 * testable without a real Playwright page.
 */
export async function collectOrderNodes(args: {
	page: Page;
	/** Pacing delay between scroll pages. Defaults to politeDelay(3000ms).
	 *  Tests inject a no-op. */
	delay?: (ms: number) => Promise<void>;
	progress?: (
		message: string,
		extra?: Record<string, unknown>,
	) => Promise<void>;
	scrollFn?: (page: Page) => Promise<void>;
	waitForResponseFn?: typeof waitForOrdersResponse;
	/**
	 * Checked before each scroll; a spent budget ends the walk as incomplete.
	 *
	 * The next sync cannot continue past this stop; it reads the list from the
	 * top. The orders page is an infinite scroll, and the only way to reach an
	 * older order is to scroll through the newer ones: no observed request or
	 * response carries an offset, cursor or "has more" field (see the header),
	 * so there is no request that opens the list at a given order, and the
	 * connector does not guess one. An order's `createdAt` and `orderUuid`
	 * would let a later sync skip emitting orders it has read, but not the
	 * scrolling that costs the time. The retryable skip below is the honest
	 * outcome; a history that takes longer than the budget to scroll cannot
	 * finish until a live capture shows a request that resumes mid-list.
	 */
	budget?: { shouldStop(): boolean };
}): Promise<CollectOrdersResult> {
	const { page, progress } = args;
	const delay = args.delay ?? politeDelay;
	const scrollFn =
		args.scrollFn ??
		(async (p: Page): Promise<void> => {
			await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		});
	const waitForResponseFn = args.waitForResponseFn ?? waitForOrdersResponse;

	const seen = new Set<string>();
	const nodes: DoorDashOrderNode[] = [];
	let invalidMembers = 0;

	const addNodes = (newNodes: DoorDashOrderNode[]): number => {
		let added = 0;
		for (const node of newNodes) {
			const id = node.orderUuid;
			// A node with no orderUuid can't be deduped across pages — keep it
			// (don't drop it silently here); collectAllStreams reports it as a
			// shape anomaly via SKIP_RESULT rather than swallowing it at this
			// layer. Only an already-seen id is a true duplicate to skip.
			if (id && seen.has(id)) {
				continue;
			}
			if (id) {
				seen.add(id);
			}
			nodes.push(node);
			// Malformed rows do not prove cursor progress on repeated scrolls.
			if (id) added += 1;
		}
		return added;
	};

	// Page 1: the orders page's own initial load fires the query.
	const initialBody = await waitForResponseFn(page, async () => {
		await page
			.goto(ORDERS_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
			.catch((): undefined => undefined);
	});
	const initialPayload =
		initialBody.kind === "body" ? initialBody.body : undefined;
	const initialPartial = reportsGraphqlErrors(initialPayload);
	const initialUnreadable = initialBody.kind === "unreadable" || initialPartial;
	const initialMissing = initialBody.kind === "none";
	if (initialBody.kind === "body") {
		const orders = parseOrdersResponse(initialPayload, initialPartial);
		invalidMembers += orders.invalidMembers;
		addNodes(orders);
	}
	await progress?.("Fetched DoorDash orders page", {
		phase: "page",
		page_index: 0,
		item_count: nodes.length,
	});

	let zeroAddResponses = 0;
	let incompletePage: number | null = initialUnreadable ? 0 : null;
	let budgetStoppedPage: number | null = null;
	for (let pageNumber = 1; ; pageNumber += 1) {
		// Every scroll can reveal new orders, so only the budget bounds the walk
		// when DoorDash keeps returning fresh ones. It ends incomplete, never
		// as the end of the list.
		if (args.budget?.shouldStop()) {
			budgetStoppedPage = pageNumber;
			break;
		}
		const body = await waitForResponseFn(page, async () => {
			await scrollFn(page);
		});
		if (body.kind === "unreadable") {
			incompletePage ??= initialMissing ? 0 : pageNumber;
			break;
		}
		if (body.kind === "none") break;
		const payload = body.body;
		const partial = reportsGraphqlErrors(payload);
		const orders = parseOrdersResponse(payload, partial);
		invalidMembers += orders.invalidMembers;
		const added = addNodes(orders);
		await progress?.("Fetched DoorDash orders page", {
			phase: "page",
			page_index: pageNumber,
			item_count: nodes.length,
		});
		// A partial response can still contain orders, but cannot prove that
		// this page (or the overall history) was completely read.
		if (partial) {
			incompletePage ??= initialMissing ? 0 : pageNumber;
			break;
		}
		zeroAddResponses = added === 0 ? zeroAddResponses + 1 : 0;
		// DoorDash can repeat the current page while the next scroll renders.
		// Two consecutive zero-add responses also end the walk.
		if (zeroAddResponses >= 2) break;
		await delay(SCROLL_SETTLE_MS);
	}
	// A later response with orders establishes that the first page was missed.
	if (initialMissing && nodes.length > 0) incompletePage = 0;
	return {
		invalidMembers,
		nodes,
		truncated: incompletePage !== null || budgetStoppedPage !== null,
		incompletePage,
		budgetStoppedPage,
	};
}

export async function collectAllStreams(
	ctx: BrowserCollectContext,
	/** Pacing delay between scroll pages, forwarded to collectOrderNodes.
	 *  Defaults to politeDelay(3000ms); tests inject a no-op. */
	delay?: (ms: number) => Promise<void>,
	budget: RunBudget = startRunWallClockBudget(),
): Promise<void> {
	const { emit, emitRecord, page, progress, requested } = ctx;

	const wantsOrders = requested.has("orders");
	const wantsItems = requested.has("order_items");
	if (!(wantsOrders || wantsItems)) {
		return;
	}

	const { invalidMembers, nodes, incompletePage, budgetStoppedPage } =
		await collectOrderNodes({
			page,
			progress,
			budget,
			...(delay ? { delay } : {}),
		});

	let ordersConsidered = 0;
	let ordersCovered = 0;
	let itemsCovered = 0;
	let itemsConsidered = 0;
	if (wantsOrders && invalidMembers > 0) {
		connectorDiagnostic("doordash", "shape_check_failed", {
			stream: "orders",
			reason: "order node missing orderUuid",
		});
		await emit({
			type: "PROGRESS",
			stream: "orders",
			message: "Skipped an order DoorDash returned without an ID",
		});
	}

	if (wantsItems && invalidMembers > 0) {
		// An order row with no ID cannot be split into items, so its items are
		// unknown. Say so for the child stream too, instead of letting item
		// coverage read as a complete (or empty) history.
		connectorDiagnostic("doordash", "shape_check_failed", {
			stream: "order_items",
			reason: "order node missing orderUuid",
		});
		await emit({
			type: "PROGRESS",
			stream: "order_items",
			message:
				"Skipped an order DoorDash returned without an ID; its items could not be read",
		});
	}

	for (const node of nodes) {
		const order = orderRecord(node);
		if (!order) {
			// No orderUuid — the platform's own primary key is absent; skip
			// silently is wrong here, report it as a record-level shape anomaly
			// (PROGRESS, not a stream SKIP_RESULT: one bad node must not drop every
			// order) so drift is visible rather than swallowed. The node still
			// counts as considered and not covered.
			ordersConsidered += 1;
			if (wantsOrders) {
				connectorDiagnostic("doordash", "shape_check_failed", {
					stream: "orders",
					reason: "order node missing orderUuid",
				});
				await emit({
					type: "PROGRESS",
					stream: "orders",
					message: "Skipped an order DoorDash returned without an ID",
				});
			}
			continue;
		}
		ordersConsidered += 1;
		if (wantsOrders) {
			const validation = validateRecord("orders", order);
			if (validation.ok) {
				ordersCovered += 1;
			}
			await emitRecord("orders", order);
		}

		if (wantsItems) {
			const items = orderItemRecords(order.id, node.orderItems);
			itemsConsidered += items.length;
			for (const item of items) {
				const validation = validateRecord("order_items", item);
				if (validation.ok) {
					itemsCovered += 1;
				}
				await emitRecord("order_items", item);
			}
		}
	}

	if (incompletePage !== null) {
		const reportIncomplete = async (stream: string): Promise<void> => {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "doordash_orders_response_unreadable",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					incompletePage === 0
						? "The first DoorDash orders page could not be read completely. Your newest orders may be missing."
						: "The next DoorDash orders page could not be read completely. Older orders may be missing.",
				diagnostics: { page_index: incompletePage, total_seen: nodes.length },
			});
		};
		if (wantsOrders) await reportIncomplete("orders");
		if (wantsItems) await reportIncomplete("order_items");
	}

	if (budgetStoppedPage !== null) {
		const reportBudget = async (stream: string): Promise<void> => {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "doordash_orders_run_budget_reached",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"This sync reached its time limit before the whole DoorDash order history was read. The next sync reads it again.",
				diagnostics: {
					page_index: budgetStoppedPage,
					total_seen: nodes.length,
				},
			});
		};
		if (wantsOrders) await reportBudget("orders");
		if (wantsItems) await reportBudget("order_items");
	}

	if (
		nodes.length === 0 &&
		invalidMembers === 0 &&
		incompletePage === null &&
		budgetStoppedPage === null
	) {
		// Zero orders observed across the whole walk is a drift signal, not
		// necessarily "no data" — the GraphQL response for the order list never
		// arrived (or arrived empty). Report it so a selector/endpoint break is
		// visible instead of looking like a quiet, complete, empty run.
		const reportEmpty = async (stream: string): Promise<void> => {
			await emit({
				type: "SKIP_RESULT",
				stream,
				reason: "doordash_orders_response_not_observed",
				// Both causes (endpoint drift, or an account with no orders) look
				// the same on every run, so a rerun cannot clear this.
				recovery_hint: {
					action: "retry_on_connector_upgrade",
					retryable: false,
				},
				message:
					"No getConsumerOrdersWithDetails response was observed on the orders page; the account may have no orders, or DoorDash's endpoint/shape has changed.",
			});
		};
		if (wantsOrders) {
			await reportEmpty("orders");
		}
		if (wantsItems) {
			await reportEmpty("order_items");
		}
	}

	if (wantsOrders) {
		await emit(
			buildDetailCoverageMessage({
				stream: "orders",
				stateStream: "orders",
				requiredKeys: [],
				hydratedKeys: [],
				considered: ordersConsidered + invalidMembers,
				covered: ordersCovered,
			}),
		);
	}
	if (wantsItems) {
		await emit(
			buildDetailCoverageMessage({
				stream: "order_items",
				stateStream: "order_items",
				requiredKeys: [],
				hydratedKeys: [],
				// Each unreadable order holds at least one unknown item.
				considered: itemsConsidered + invalidMembers,
				covered: itemsCovered,
			}),
		);
	}

	// Full refresh only (see header comment) — no STATE cursor is emitted for
	// either stream. Emitting a STATE message here would imply a resumable
	// incremental cursor this connector cannot honestly claim.
}

// ─── Entry ──────────────────────────────────────────────────────────────

export async function doorDashEnsureSession(
	args: EnsureSessionArgs,
): Promise<void> {
	await ensureDoorDashSession({
		assist: args.assist,
		capture: args.capture,
		checkpoint: args.checkpoint,
		completeAssistance: args.completeAssistance,
		context: args.context,
		credentials: args.credentials,
		onCredentialSubmit: args.onCredentialSubmit,
		page: args.page,
		sendInteraction: args.sendInteraction,
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "doordash",
		browser: { profileName: "doordash" },
		validateRecord,
		retryablePattern: DOORDASH_RETRYABLE_PATTERN,
		auth: { kind: "env", required: ["DOORDASH_USERNAME", "DOORDASH_PASSWORD"] },
		authOptional: true,
		ensureSession: doorDashEnsureSession,
		async probeSession({ context }: ProbeSessionArgs): Promise<boolean> {
			const cookies = await context.cookies("https://www.doordash.com/");
			return cookies.some(
				(c) => SESSION_COOKIE.test(c.name) && Boolean(c.value),
			);
		},
		async collect(ctx: BrowserCollectContext): Promise<void> {
			await collectAllStreams(ctx);
		},
	});
}
