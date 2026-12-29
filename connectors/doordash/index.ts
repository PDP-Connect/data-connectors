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
 * scroll) nears the bottom. A scroll that triggers no request, or a page
 * that repeats orders already seen, is NOT the end of history: the next
 * page may simply be slow to render, so the walk keeps scrolling. Only an
 * explicit empty orders list from DoorDash ends the walk as complete. If
 * repeated scrolls still bring nothing new, the run reports the history
 * incomplete (with the oldest order seen as the boundary) instead of
 * certifying it; the next sync starts again from the newest orders and
 * re-walks past that boundary.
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
 * run: it walks the order list from the top. The one saved position, for
 * `order_items`, is no place in the list: it remembers orders seen open, so
 * that an item taken out of an order can be removed (removed-items.ts).
 * The manifest reflects this (`coverage_strategy: full_inventory`). Re-evaluate this once a live capture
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
 * `order_items` records were ever emitted. The items were in the response
 * under another name: see types.ts, source 3. No incremental cursor/`hasMore`/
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
	type ItemNotRead,
	itemNotRead,
	type ProbeSessionArgs,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	orderItemRecords,
	orderItems,
	orderPhase,
	orderRecord,
	parseOrdersResponse,
} from "./parsers.ts";
import { openRemovedItems } from "./removed-items.ts";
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

/** A request without a usable response is a gap. A scroll that triggers no
 *  request can end a readable walk. */
export type OrdersResponse =
	| { kind: "none" }
	| { kind: "unreadable" }
	| { kind: "body"; body: unknown };

async function readOrdersResponse(response: Response): Promise<OrdersResponse> {
	if (!response.ok()) return { kind: "unreadable" };
	try {
		return { kind: "body", body: await response.json() };
	} catch {
		return { kind: "unreadable" };
	}
}

/**
 * Keep every `getConsumerOrdersWithDetails` response from now until `stop`.
 * DoorDash also loads orders between two scrolls, so one listener covers the
 * whole walk. `next` gives the oldest response that was not read yet. Only when
 * there is none does it run `action` (a navigation or scroll) and wait.
 */
export function listenForOrders(page: Page): {
	next: (action: () => Promise<void>) => Promise<OrdersResponse>;
	stop: () => void;
} {
	const responses: Promise<OrdersResponse>[] = [];
	let unanswered = false;
	const isOrders = (message: Request | Response): boolean =>
		ORDERS_GRAPHQL_URL_RE.test(message.url());
	const onRequest = (request: Request): void => {
		if (isOrders(request)) unanswered = true;
	};
	const onResponse = (response: Response): void => {
		if (!isOrders(response)) return;
		unanswered = false;
		responses.push(readOrdersResponse(response));
	};
	page.on("request", onRequest);
	page.on("response", onResponse);
	return {
		next: async (action) => {
			if (responses.length === 0) {
				const arrival = page
					.waitForResponse(isOrders, { timeout: RESPONSE_WAIT_TIMEOUT_MS })
					.catch((): null => null);
				await action();
				await arrival;
			}
			return (
				(await responses.shift()) ?? {
					kind: unanswered ? "unreadable" : "none",
				}
			);
		},
		stop: () => {
			page.off("request", onRequest);
			page.off("response", onResponse);
		},
	};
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
	/** Oldest order identity seen, saved as the resume boundary when the
	 * walk ends incomplete; null when no identified order was seen. */
	boundaryOrderId: string | null;
}

/** Consecutive idle or repeated scrolls tolerated before the walk gives
 * up for this run and reports incomplete. This is a per-run budget, not a
 * history cap: the next sync re-reads from the newest orders and resumes
 * past the saved boundary, and the stream stays incomplete until an
 * explicit empty page proves the history is done. */
const MAX_STALLED_SCROLLS = 4;

/**
 * Walk the orders page, capturing every `getConsumerOrdersWithDetails`
 * response as the page loads and then as it's scrolled. Dedupes by
 * `orderUuid` across pages (DoorDash's scroll-triggered refetch can overlap
 * the previous page). Injected `nextResponse` + `scrollFn` so this is testable
 * without a real Playwright page.
 */
export async function collectOrderNodes(
	args: OrdersWalk,
): Promise<CollectOrdersResult> {
	const orders = listenForOrders(args.page);
	try {
		return await walkOrders(args, args.nextResponse ?? orders.next);
	} finally {
		orders.stop();
	}
}

type NextOrdersResponse = ReturnType<typeof listenForOrders>["next"];

interface OrdersWalk {
	page: Page;
	/** Pacing delay between scroll pages. Defaults to politeDelay(3000ms).
	 *  Tests inject a no-op. */
	delay?: (ms: number) => Promise<void>;
	progress?: (
		message: string,
		extra?: Record<string, unknown>,
	) => Promise<void>;
	scrollFn?: (page: Page) => Promise<void>;
	nextResponse?: NextOrdersResponse;
}

async function walkOrders(
	args: OrdersWalk,
	nextResponse: NextOrdersResponse,
): Promise<CollectOrdersResult> {
	const { page, progress } = args;
	const delay = args.delay ?? politeDelay;
	const scrollFn =
		args.scrollFn ??
		(async (p: Page): Promise<void> => {
			await p.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
		});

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
	const initialBody = await nextResponse(async () => {
		await page
			.goto(ORDERS_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
			.catch((): undefined => undefined);
	});
	const initialPayload =
		initialBody.kind === "body" ? initialBody.body : undefined;
	const initialPartial = reportsGraphqlErrors(initialPayload);
	const initialOrders =
		initialBody.kind === "body"
			? parseOrdersResponse(initialPayload, initialPartial)
			: undefined;
	const initialUnreadable =
		initialBody.kind === "unreadable" ||
		initialPartial ||
		initialOrders?.recognized === false;
	const initialMissing = initialBody.kind === "none";
	if (initialOrders) {
		invalidMembers += initialOrders.invalidMembers;
		addNodes(initialOrders);
	}
	await progress?.("Fetched DoorDash orders page", {
		phase: "page",
		page_index: 0,
		item_count: nodes.length,
	});

	let stalledScrolls = 0;
	let incompletePage: number | null = initialUnreadable ? 0 : null;
	// An explicit empty first page is DoorDash saying there is no history;
	// anything else must be walked until an explicit empty page ends it.
	const initialExplicitEmpty =
		!initialPartial && initialOrders?.explicitEmpty === true;
	for (let pageNumber = 1; !initialExplicitEmpty; pageNumber += 1) {
		const body = await nextResponse(async () => {
			await scrollFn(page);
		});
		if (body.kind === "unreadable") {
			incompletePage ??= initialMissing ? 0 : pageNumber;
			break;
		}
		if (body.kind === "none") {
			// A scroll that triggered no request may just be slow to render
			// the next page. Keep scrolling; only a run of idle scrolls ends
			// this run, and then as incomplete, never as complete history.
			stalledScrolls += 1;
			if (stalledScrolls > MAX_STALLED_SCROLLS) {
				incompletePage ??= initialMissing ? 0 : pageNumber;
				break;
			}
			await delay(SCROLL_SETTLE_MS);
			continue;
		}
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
		// A successful HTTP response of the wrong shape is an observed gap,
		// not a repeat. Keep it even if a later page explicitly ends the list.
		if (!orders.recognized) {
			incompletePage ??= initialMissing ? 0 : pageNumber;
		}
		// The only complete ending: DoorDash itself returned an empty list.
		if (orders.explicitEmpty) break;
		if (added === 0) {
			// A repeated page while the next scroll renders is not the end
			// of history either; keep scrolling past it.
			stalledScrolls += 1;
			if (stalledScrolls > MAX_STALLED_SCROLLS) {
				incompletePage ??= initialMissing ? 0 : pageNumber;
				break;
			}
		} else {
			stalledScrolls = 0;
		}
		await delay(SCROLL_SETTLE_MS);
	}
	// A later response with orders establishes that the first page was missed.
	if (initialMissing && nodes.length > 0) incompletePage = 0;
	const boundaryOrderId =
		[...nodes].reverse().find((node) => node.orderUuid)?.orderUuid ?? null;
	return {
		invalidMembers,
		nodes,
		truncated: incompletePage !== null,
		incompletePage,
		boundaryOrderId,
	};
}

/** The record key of the gap that stands for all unread orders of a stream. */
const UNREAD_ORDERS_KEY = "unread-orders";

export async function collectAllStreams(
	ctx: BrowserCollectContext,
	/** Pacing delay between scroll pages, forwarded to collectOrderNodes.
	 *  Defaults to politeDelay(3000ms); tests inject a no-op. */
	delay?: (ms: number) => Promise<void>,
): Promise<void> {
	const { emit, emitRecord, page, progress, requested } = ctx;

	const wantsOrders = requested.has("orders");
	const wantsItems = requested.has("order_items");
	if (!(wantsOrders || wantsItems)) {
		return;
	}

	const { boundaryOrderId, invalidMembers, nodes, incompletePage } =
		await collectOrderNodes({
			page,
			progress,
			...(delay ? { delay } : {}),
		});

	let ordersConsidered = 0;
	let ordersCovered = 0;
	let itemsCovered = 0;
	let itemsConsidered = 0;
	let ordersWithUnreadItems = 0;
	const removedItems = openRemovedItems(ctx.state?.order_items);

	for (const node of nodes) {
		const order = orderRecord(node);
		// Orders without an ID are not in `nodes`; invalidMembers counts them.
		if (!order) continue;
		ordersConsidered += 1;
		if (wantsOrders) {
			const validation = validateRecord("orders", order);
			if (validation.ok) {
				ordersCovered += 1;
			}
			await emitRecord("orders", order);
		}

		if (wantsItems) {
			const { items, unread } = orderItems(node);
			// An order with an unread item list counts as one unread item.
			const records = orderItemRecords(order.id, items, order.currency);
			itemsConsidered += items.length + (unread ? 1 : 0);
			// orderItemRecords leaves out an item without a name.
			if (unread || records.length < items.length) ordersWithUnreadItems += 1;
			let storable = 0;
			for (const item of records) {
				const validation = validateRecord("order_items", item);
				if (validation.ok) {
					itemsCovered += 1;
					storable += 1;
				}
				await emitRecord("order_items", item);
			}
			for (const id of removedItems.take({
				id: order.id,
				listed: items.length,
				phase: orderPhase(node),
				records,
				whole: !unread && storable === items.length,
			})) {
				await emitRecord("order_items", { id, deleted: true });
			}
		}
	}

	// Hosts that store gaps keep one per stream, closed by a later complete read.
	// Hosts without gap storage need the plain skip: a desktop full refresh
	// otherwise treats this stream as complete and replaces previously saved
	// items with the readable subset. One gap per stream also handles orders
	// with no ID, without inventing identities or treating absence as deletion.
	const reportUnread = async (
		stream: string,
		cause: string,
		message: string,
	): Promise<void> => {
		connectorDiagnostic("doordash", "shape_check_failed", {
			stream,
			reason: cause,
		});
		const item: ItemNotRead = {
			stream,
			recordKey: UNREAD_ORDERS_KEY,
			reason: "temporary_unavailable",
			locator: { kind: "doordash.orders" },
			message,
			otherwise: {
				reason: "doordash_order_unreadable",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			},
		};
		if (ctx.itemNotRead) {
			await ctx.itemNotRead(item);
		} else {
			await emit(itemNotRead(item, new Set()));
		}
	};
	const closeUnread = async (stream: string): Promise<void> => {
		// Only the whole list proves that no order is unread.
		if (incompletePage !== null || nodes.length === 0) return;
		const gap = ctx.detailGaps?.find(
			(open) => open.stream === stream && open.record_key === UNREAD_ORDERS_KEY,
		);
		if (!gap) return;
		await emit({
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: gap.gap_id,
			...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
			stream,
			record_key: UNREAD_ORDERS_KEY,
		});
	};
	if (wantsOrders) {
		if (invalidMembers > 0) {
			await reportUnread(
				"orders",
				"order node missing orderUuid",
				"DoorDash returned an order without an ID, so it could not be saved.",
			);
		} else if (ordersCovered < ordersConsidered) {
			await reportUnread(
				"orders",
				"order record could not be read",
				"Some DoorDash orders could not be saved in full.",
			);
		} else {
			await closeUnread("orders");
		}
	}
	if (wantsItems) {
		if (invalidMembers > 0) {
			await reportUnread(
				"order_items",
				"order node missing orderUuid",
				"DoorDash returned an order without an ID, so its items could not be read.",
			);
		} else if (ordersWithUnreadItems > 0) {
			await reportUnread(
				"order_items",
				"order node without a readable item list",
				`The items of ${ordersWithUnreadItems} DoorDash order(s) could not be read completely.`,
			);
		} else if (itemsCovered < itemsConsidered) {
			await reportUnread(
				"order_items",
				"item record could not be read",
				"Some DoorDash order items could not be saved in full.",
			);
		} else {
			await closeUnread("order_items");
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
				diagnostics: {
					page_index: incompletePage,
					total_seen: nodes.length,
					boundary_order_id: boundaryOrderId,
				},
			});
		};
		if (wantsOrders) await reportIncomplete("orders");
		if (wantsItems) await reportIncomplete("order_items");
	}

	if (nodes.length === 0 && invalidMembers === 0 && incompletePage === null) {
		// DoorDash answered with an empty order list. That may be true, or a
		// change on their side; say so instead of a quiet, complete, empty run.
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
					"DoorDash showed no orders for this account. If you do have orders there, DoorDash may have changed its orders page.",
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

	// Every sync reads the whole list (see header comment): this position is no
	// place in it. It only remembers orders whose items can still change. A list
	// that ended early, or was empty, was reported above with a plain skip, and
	// hosts keep the position before beside one.
	const position =
		wantsItems && incompletePage === null && nodes.length > 0
			? removedItems.position(invalidMembers === 0)
			: undefined;
	if (position) {
		await emit({ type: "STATE", stream: "order_items", cursor: position });
	}
}

export const isDoorDashTombstone = (
	stream: string,
	data: Record<string, unknown>,
): boolean => stream === "order_items" && data.deleted === true;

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
		isTombstone: isDoorDashTombstone,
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
