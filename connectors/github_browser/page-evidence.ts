// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseHTML } from "linkedom";
import type { InventoryTerminalProof, PageEvidence } from "./inventory-evidence.ts";

export interface BrowserPageObservation {
	readonly requestedUrl: string;
	readonly currentUrl: string;
	readonly html: string;
}

export interface InventoryEndEvidence {
	readonly page: BrowserPageObservation;
	readonly username: string;
	readonly stream: "repositories" | "starred";
	readonly pageNumber: number;
	readonly parsedRows: number;
	readonly rejectedRows: number;
	readonly noProgress: boolean;
	readonly explicitEmpty: boolean;
	readonly hasRecognizedList: boolean;
	readonly renderComplete: boolean;
	readonly hasUnknownContinuation: boolean;
	readonly terminalProof: InventoryTerminalProof;
	readonly nextUrl: string | null;
	/** A cursor successor the starred inspector already bound to this page, or null. */
	readonly cursorNext?: string | null;
}

export interface InventoryEndResult {
	readonly complete: boolean;
	readonly nextUrl: string | null;
	/** The cursor value of a bound cursor successor; null for page-numbered successors. */
	readonly cursor?: string | null;
	readonly reason:
		| "blocked_page"
		| "wrong_navigation"
		| "wrong_owner"
		| "unreadable_list"
		| "render_incomplete"
		| "discarded_rows"
		| "no_progress"
		| "remaining_continuation"
		| "unknown_continuation"
		| "terminal_unverified"
		| "empty_unverified"
		| "terminal_list";
}

/**
 * Decide whether one inventory page proves its own terminal state.
 * Every negative condition is checked before terminal evidence is considered.
 */
export function inspectInventoryEnd(
	evidence: InventoryEndEvidence,
): InventoryEndResult {
	const { page, stream, username, pageNumber } = evidence;
	if (!sameNavigation(page.requestedUrl, page.currentUrl))
		return { complete: false, nextUrl: null, reason: "wrong_navigation" };
	if (!isExpectedRequest(page.requestedUrl, stream, username, pageNumber))
		return { complete: false, nextUrl: null, reason: "wrong_navigation" };
	if (!hasExpectedOwner(page.html, username, stream === "starred" ? page.currentUrl : undefined))
		return { complete: false, nextUrl: null, reason: "wrong_owner" };
	if (!evidence.hasRecognizedList)
		return { complete: false, nextUrl: null, reason: "unreadable_list" };
	if (!evidence.renderComplete)
		return { complete: false, nextUrl: null, reason: "render_incomplete" };
	if (evidence.hasUnknownContinuation)
		return { complete: false, nextUrl: null, reason: "unknown_continuation" };
	if (evidence.noProgress)
		return { complete: false, nextUrl: null, reason: "no_progress" };
	if (evidence.cursorNext != null) {
		const cursor = boundCursor(evidence.cursorNext, page.currentUrl);
		return cursor === null
			? { complete: false, nextUrl: null, reason: "unknown_continuation" }
			: { complete: false, nextUrl: evidence.cursorNext, cursor, reason: "remaining_continuation" };
	}
	if (evidence.nextUrl !== null) {
		const next = validContinuation(
			evidence.nextUrl,
			stream,
			username,
			pageNumber + 1,
		);
		return next
			? { complete: false, nextUrl: next, reason: "remaining_continuation" }
			: { complete: false, nextUrl: null, reason: "wrong_navigation" };
	}
	if (evidence.rejectedRows > 0)
		return { complete: false, nextUrl: null, reason: "discarded_rows" };
	const reason = evidence.terminalProof === null ? "terminal_unverified" : "terminal_list";
	return { complete: reason === "terminal_list", nextUrl: null, reason };
}

function isExpectedRequest(
	request: string,
	stream: "repositories" | "starred",
	username: string,
	pageNumber: number,
): boolean {
	try {
		const url = new URL(request);
		const profileRoute = url.pathname === `/${username}`;
		const starsRoute =
			stream === "starred" && url.pathname === `/stars/${username}`;
		const expectedTab = stream === "repositories" ? "repositories" : "stars";
		// A starred cursor request carries `after` and no page number of its own:
		// GitHub echoes the first request's `page=1` into every cursor link. The walk
		// accepts it only when an inspector bound it (see InventoryEvidence).
		const cursorRequest = stream === "starred" && url.searchParams.has("after");
		return (
			url.origin === "https://github.com" &&
			(profileRoute || starsRoute) &&
			validSelection(url, starsRoute) &&
			(cursorRequest ? (!url.searchParams.has("page") || url.searchParams.get("page") === "1") : Number(url.searchParams.get("page")) === pageNumber) &&
			(starsRoute || url.searchParams.get("tab") === expectedTab)
		);
	} catch {
		return false;
	}
}

export function sameNavigation(
	requestedUrl: string,
	currentUrl: string,
): boolean {
	try {
		const requested = new URL(requestedUrl);
		const current = new URL(currentUrl);
		return (
			requested.origin === "https://github.com" &&
			current.origin === requested.origin &&
			current.pathname === requested.pathname &&
			current.search === requested.search
		);
	} catch {
		return false;
	}
}

/** The login in a profile's nickname line. When a person has set pronouns,
 * GitHub writes them in the same line, after a middle dot. */
export function profileLogin(nickname: string | null | undefined): string | undefined {
	return nickname?.split("·", 1)[0]?.trim();
}

export function hasExpectedOwner(html: string, username: string, currentUrl?: string): boolean {
	const { document } = parseHTML(html);
	const meta = document.querySelector('meta[name="user-login"]');
	if (meta?.getAttribute("content") !== username) return false;
	// The stars listing has no profile nickname. Its exact owner route and
	// signed-in identity bind it instead; request selection is checked above.
	if (currentUrl !== undefined) {
		try {
			const url = new URL(currentUrl);
			if (url.origin === "https://github.com" && !url.username && !url.password &&
				url.pathname === `/stars/${username}`) return true;
		} catch {
			return false;
		}
	}
	return profileLogin(document.querySelector("span.p-nickname")?.textContent) === username;
}

export function inspectProfilePage(
	page: BrowserPageObservation,
	username: string,
	expectedUrl: string,
): boolean {
	if (
		page.requestedUrl !== expectedUrl ||
		page.currentUrl !== expectedUrl ||
		!sameNavigation(page.requestedUrl, page.currentUrl) ||
		!hasExpectedOwner(page.html, username)
	)
		return false;
	// Field readability is tracked separately by parseProfilePage. An owner-bound
	// partial profile may be ingested without receiving completion authority.
	return true;
}

export function isBlocked(html: string): boolean {
	const { document } = parseHTML(html);
	const body = Array.from(document.querySelectorAll("main")).map((node) => node.textContent ?? "").join(" ");
	return /(?:sign in to github|you must be signed in|account suspended|page not found|rate limit exceeded|verify your account)/iu.test(
		body,
	);
}

function validContinuation(
	href: string,
	stream: "repositories" | "starred",
	username: string,
	pageNumber: number,
): string | null {
	try {
		const url = new URL(href, "https://github.com");
		const page = Number(url.searchParams.get("page"));
		const expectedTab = stream === "repositories" ? "repositories" : "stars";
		const validPath =
			url.pathname === `/${username}` ||
			(stream === "starred" && url.pathname === `/stars/${username}`);
		const validTab =
			url.pathname === `/stars/${username}` ||
			url.searchParams.get("tab") === expectedTab;
		if (
			url.origin !== "https://github.com" ||
			!validPath ||
			!validSelection(url, url.pathname === `/stars/${username}`) ||
			!validTab ||
			!Number.isInteger(page) ||
			page !== pageNumber
		)
			return null;
		return url.href;
	} catch {
		return null;
	}
}

/**
 * The cursor value of a Next link that is a safe successor of `current`: same
 * origin, same path and same tab, one non-empty `after` value, and at most the
 * current page's own `page` value, nothing else.
 * Returns null for any other link, which stays an unknown continuation.
 */
export function boundCursor(href: string, current: string): string | null {
	try {
		const next = new URL(href);
		const from = new URL(current);
		const cursor = next.searchParams.getAll("after");
		const keys = Array.from(next.searchParams.keys());
		if (next.origin !== "https://github.com" || from.origin !== next.origin ||
			next.username !== "" || next.password !== "" || next.hash !== "" ||
			next.pathname !== from.pathname || next.searchParams.get("tab") !== from.searchParams.get("tab") ||
			cursor.length !== 1 || (cursor[0] ?? "").trim() === "" ||
			!keys.every(key => key === "after" || key === "tab" || key === "page") || !carriesCurrentPage(next, from) ||
			next.searchParams.getAll("tab").length !== (from.searchParams.has("tab") ? 1 : 0)) return null;
		return cursor[0] ?? null;
	} catch {
		return null;
	}
}

/**
 * GitHub copies the current page's `page` parameter into its cursor links. A
 * link may carry it only unchanged; any other page number is not this list's.
 */
export function carriesCurrentPage(link: URL, current: URL): boolean {
	const values = link.searchParams.getAll("page");
	return values.length === 0 || (values.length === 1 &&
		current.searchParams.getAll("page").length === 1 && values[0] === current.searchParams.get("page"));
}

/** Inventory routes are unfiltered. Reject selection-changing and duplicate params. */
function validSelection(url: URL, starsRoute: boolean): boolean {
	const allowed = starsRoute ? ["page", "after"] : ["page", "tab", "after"];
	return url.username === "" && url.password === "" && url.hash === "" &&
		(!url.searchParams.has("after") || (url.searchParams.get("after")?.trim().length ?? 0) > 0) &&
		Array.from(url.searchParams.keys()).every((key) =>
			allowed.includes(key) && url.searchParams.getAll(key).length === 1);
}

/**
 * Classify one REST page's Link header against the request that produced it.
 * Every relation must name the same endpoint and selection as the request, and
 * the only supported continuation is the immediate successor page. The walk then
 * requests its own owner-bound successor, never the header's target. GitHub names
 * the owner by account id in Link targets: `/user/<id>/x` for `/users/<login>/x`.
 * A bound `last` relation is reported too; it binds every later page of the walk.
 */
export function inspectApiWindow(link: string | null | undefined, request: string, rows: number): PageEvidence {
	const current = new URL(request);
	const page = pageNumber(current);
	if (page === null) return { continuation: { kind: "unknown", reason: "unbound_request" } };
	// Uncaptured headers prove nothing, but an empty first page has nothing to continue.
	if (link === undefined) return page === 1 && rows === 0 ? { continuation: { kind: "end" } } : { continuation: { kind: "unknown", reason: "unobserved_pagination" } };
	// GitHub omits Link only when every result fits on the first page.
	if (link === null) return page === 1 ? { continuation: { kind: "end" } } : { continuation: { kind: "unknown", reason: "missing_pagination" } };
	const relations = new Map<string, number>();
	let endpoint: string | null = null;
	for (const segment of link.split(",")) {
		const match = /^\s*<([^<>]+)>;\s*rel=(?:"(next|prev|first|last)"|(next|prev|first|last))\s*$/u.exec(segment);
		const relation = match?.[2] ?? match?.[3];
		if (match === null || relation === undefined || relations.has(relation)) return { continuation: { kind: "unknown", reason: "unreadable_pagination" } };
		let target: URL;
		try { target = new URL(match[1] ?? ""); } catch { return { continuation: { kind: "unknown", reason: "unreadable_pagination" } }; }
		const targetPage = boundPage(target, current);
		if (targetPage === null || (endpoint ?? target.pathname) !== target.pathname)
			return { continuation: { kind: "unknown", reason: "foreign_pagination" } };
		endpoint = target.pathname;
		relations.set(relation, targetPage);
	}
	const next = relations.get("next");
	const prev = relations.get("prev");
	const first = relations.get("first");
	const last = relations.get("last");
	if ((next !== undefined && next !== page + 1) || (prev !== undefined && prev !== page - 1) ||
		(first !== undefined && first !== 1) || (last !== undefined && last < (next ?? page)))
		return { continuation: { kind: "unknown", reason: "non_adjacent_pagination" } };
	if (next !== undefined) {
		const successor = new URL(current);
		successor.searchParams.set("page", String(next));
		return { continuation: { kind: "next", url: successor.href }, ...(last === undefined ? {} : { lastPage: last }) };
	}
	// GitHub ends a list with a header only on a later page that links back with
	// neither next nor last. A first page with a header always has a successor.
	if (last !== undefined || prev === undefined)
		return { continuation: { kind: "unknown", reason: "unproven_pagination_end" } };
	return { continuation: { kind: "end" } };
}

/** The page a Link target names, if it selects exactly what the request selects. */
function boundPage(target: URL, current: URL): number | null {
	if (target.origin !== current.origin || target.username || target.password || target.hash ||
		!sameEndpoint(target.pathname, current.pathname)) return null;
	const selection = (url: URL) => Array.from(url.searchParams).filter(([key]) => key !== "page")
		.map(([key, value]) => `${key}=${value}`).sort().join("&");
	if (selection(target) !== selection(current)) return null;
	return pageNumber(target);
}

function sameEndpoint(target: string, current: string): boolean {
	if (target === current) return true;
	const owned = /^\/users\/[^/]+(\/.+)$/u.exec(current);
	const alias = /^\/user\/[1-9]\d*(\/.+)$/u.exec(target);
	return owned !== null && alias !== null && owned[1] === alias[1];
}

function pageNumber(url: URL): number | null {
	const pages = url.searchParams.getAll("page");
	return pages.length === 1 && /^[1-9]\d{0,8}$/u.test(pages[0] ?? "") ? Number(pages[0]) : null;
}
