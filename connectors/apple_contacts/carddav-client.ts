// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * CardDAV wire client: address book enumeration, REPORT-based sync, and
 * capability discovery (RFC 6352 CardDAV, RFC 6578 WebDAV sync-collection,
 * RFC 4791-family `getctag`).
 *
 * Whether iCloud's specific CardDAV server implements `sync-collection` is
 * UNVERIFIABLE without a live probe (connector-primary-reconcile-0807.md
 * §4). This client therefore always PROBES capability first — it never
 * assumes either way — and falls back to a bounded full snapshot +
 * fingerprint cursor (via fingerprint-cursor.ts, applied in index.ts) when
 * `sync-collection` REPORT is unsupported (405/501) or absent from the
 * address book's supported-report-set.
 */

import {
	describeBoundedReadRejection,
	readBoundedText,
} from "./bounded-response-read.ts";
import type { DiscoveryFetch, DiscoveryFetchResponse } from "./discovery.ts";
import { isSafeRedirectTarget, MAX_RESPONSE_BYTES } from "./discovery.ts";

export interface AddressBookInfo {
	ctag?: string;
	displayName?: string;
	syncToken?: string;
	url: string;
}

/** A contact resource the server enumerated but this run could not read.
 *  Named (by href) so the caller can report a durable, retryable gap and
 *  hold its checkpoint behind it instead of losing the contact silently. */
export interface ContactGap {
	href: string;
	reason: string;
}

export interface VCardResource {
	etag?: string;
	href: string;
	vcardText: string;
}

export interface SyncCollectionResult {
	deletedHrefs: string[];
	/**
	 * Hrefs the REPORT enumerated as present-and-current but for which the
	 * server returned NO `address-data` body, even though the request asked for
	 * it. RFC 6578 §3.2 does not oblige a server to inline arbitrary properties
	 * in a sync-collection response, and iCloud in fact does not: its
	 * sync-collection multistatus carries `getetag` only. These hrefs are real
	 * members whose bodies must be fetched in a follow-up
	 * `addressbook-multiget` (RFC 6352 §8.7) — dropping them silently is how a
	 * populated address book reports as empty.
	 */
	hrefsMissingBodies: string[];
	/** Enumerated members that could not be read (member failure, or a
	 *  single response block past the per-block memory guard). Siblings are
	 *  still delivered; when this is non-empty no replacement sync token is
	 *  returned, so nothing past a gap is marked done. */
	gaps: ContactGap[];
	resources: VCardResource[];
	supportsSyncCollection: boolean;
	syncToken?: string;
}

const MAX_REDIRECT_HOPS = 5;

/**
 * A structural, non-transient `davRequest` failure: the server's response
 * shape itself is the problem (missing/unsafe redirect location, oversized
 * body, redirect loop) rather than a status code that might clear on retry.
 * Every `davRequest` call site (sync-collection, addressbook-query,
 * list-addressbooks) throws this same class for these four shapes so
 * retryable-classification can dispatch by `instanceof` once, consistently,
 * instead of re-deriving it from message text at each call site.
 */
export class CardDavStructuralError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CardDavStructuralError";
	}
}

function originOf(url: string): string {
	return new URL(url).origin;
}

/** Resolve one enumerated member href, or null when it is missing or
 *  cannot be parsed. Every collection path uses this so one malformed
 *  member becomes a named gap instead of rejecting the whole REPORT and
 *  losing its readable siblings. */
function resolveMemberHref(
	href: string | null | undefined,
	baseUrl: string,
): string | null {
	const trimmed = href?.trim();
	if (!trimmed) {
		return null;
	}
	try {
		return new URL(trimmed, baseUrl).toString();
	} catch {
		return null;
	}
}

async function davRequestRaw(
	fetchImpl: DiscoveryFetch,
	url: string,
	method: string,
	authHeader: string,
	extraHeaders: Record<string, string>,
	body: string,
	trustedOrigins: string[],
): Promise<{
	finalUrl: string;
	status: number;
	response: DiscoveryFetchResponse;
}> {
	let currentUrl = url;
	for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
		const res: DiscoveryFetchResponse = await fetchImpl(currentUrl, {
			method,
			headers: {
				Authorization: authHeader,
				"Content-Type": "application/xml; charset=utf-8",
				...extraHeaders,
			},
			body,
			// See discovery.ts's propfindFollowingRedirects for why auto-follow
			// must stay disabled: it would drop Authorization on a cross-origin
			// follow before this module validates the redirect target.
			redirect: "manual",
		});
		if (
			res.status === 301 ||
			res.status === 302 ||
			res.status === 307 ||
			res.status === 308
		) {
			const location = res.headers.get("location");
			if (!location) {
				throw new CardDavStructuralError("carddav_redirect_missing_location");
			}
			const nextUrl = new URL(location, currentUrl).toString();
			if (!isSafeRedirectTarget(currentUrl, nextUrl, trustedOrigins)) {
				throw new CardDavStructuralError(
					`carddav_unsafe_redirect: ${originOf(currentUrl)} -> ${originOf(nextUrl)}`,
				);
			}
			currentUrl = nextUrl;
			continue;
		}
		return { finalUrl: currentUrl, status: res.status, response: res };
	}
	throw new CardDavStructuralError(`carddav_too_many_redirects: ${url}`);
}

async function davRequest(
	fetchImpl: DiscoveryFetch,
	url: string,
	method: string,
	authHeader: string,
	extraHeaders: Record<string, string>,
	body: string,
	trustedOrigins: string[],
): Promise<{ finalUrl: string; status: number; text: string }> {
	const res = await davRequestRaw(
		fetchImpl,
		url,
		method,
		authHeader,
		extraHeaders,
		body,
		trustedOrigins,
	);
	const outcome = await readBoundedText(res.response, MAX_RESPONSE_BYTES);
	if (outcome.kind !== "ok") {
		throw new CardDavStructuralError(
			`carddav_response_too_large: ${describeBoundedReadRejection(outcome)}`,
		);
	}
	return { finalUrl: res.finalUrl, status: res.status, text: outcome.text };
}

type MultistatusEntry =
	| { kind: "block"; block: string }
	| { kind: "gap"; href: string | null; reason: string };

const RESPONSE_OPEN_RE = /<((?:[A-Za-z_][\w.-]*:)?response)(?:\s[^<>]*)?>/i;
/** Tail kept unprocessed so a tag split across stream chunks still matches. */
const TAG_TAIL_CHARS = 1024;

/**
 * Stream a multistatus body, handing each `<response>` block to `handle` as
 * soon as its close tag arrives, and return the small "skeleton" outside the
 * blocks (root element, sync-token, responsedescription) for validation.
 * The parser's own buffer stays bounded (callers still accumulate the
 * resources they keep until the REPORT returns): a large address book
 * whose enumeration exceeds MAX_RESPONSE_BYTES in total still copies
 * every contact. The byte
 * cap survives as a per-block memory guard — one block past it (a huge
 * embedded photo, say) is discarded to its close tag and reported as a gap
 * naming its href, while its siblings keep flowing. The skeleton is held to
 * the same cap, so a body with no response blocks cannot grow unbounded.
 */
async function streamMultistatus(
	response: DiscoveryFetchResponse,
	handle: (entry: MultistatusEntry) => void,
): Promise<string> {
	if (!response.body) {
		return "";
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let skeleton = "";
	let blockTag: string | null = null;
	let block = "";
	let blockHead = "";
	let blockOversize = false;

	const emitBlock = (): void => {
		if (blockOversize) {
			handle({
				kind: "gap",
				href: extractTag(blockHead, "href"),
				reason: "response_too_large",
			});
		} else {
			handle({ kind: "block", block });
		}
		block = "";
		blockHead = "";
		blockOversize = false;
		blockTag = null;
	};

	const drain = (final: boolean): void => {
		for (;;) {
			if (blockTag === null) {
				const open = RESPONSE_OPEN_RE.exec(buffer);
				if (!open) {
					const keep = final ? 0 : Math.min(TAG_TAIL_CHARS, buffer.length);
					skeleton += buffer.slice(0, buffer.length - keep);
					buffer = buffer.slice(buffer.length - keep);
					if (skeleton.length > MAX_RESPONSE_BYTES) {
						throw new CardDavStructuralError(
							"carddav_response_too_large: multistatus skeleton exceeds cap",
						);
					}
					return;
				}
				skeleton += buffer.slice(0, open.index);
				buffer = buffer.slice(open.index + open[0].length);
				blockTag = open[1] ?? "response";
				continue;
			}
			const closeRe = new RegExp(
				`</${blockTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*>`,
				"i",
			);
			const close = closeRe.exec(buffer);
			if (!close) {
				const keep = final ? 0 : Math.min(TAG_TAIL_CHARS, buffer.length);
				const taken = buffer.slice(0, buffer.length - keep);
				buffer = buffer.slice(buffer.length - keep);
				if (!blockOversize) {
					block += taken;
					if (block.length > MAX_RESPONSE_BYTES) {
						// Memory guard, not a data gate for the book: keep only
						// the head (it carries the href) and discard the rest
						// of this one block.
						blockHead = block.slice(0, 65536);
						block = "";
						blockOversize = true;
					}
				}
				if (final && blockTag !== null) {
					// Body ended inside a response block: that one contact is
					// unreadable, its already-delivered siblings are not.
					const head = blockOversize ? blockHead : block;
					handle({
						kind: "gap",
						href: extractTag(head, "href"),
						reason: "response_truncated",
					});
					block = "";
					blockHead = "";
					blockOversize = false;
					blockTag = null;
				}
				return;
			}
			if (!blockOversize) {
				block += buffer.slice(0, close.index);
				if (block.length > MAX_RESPONSE_BYTES) {
					blockHead = block.slice(0, 65536);
					block = "";
					blockOversize = true;
				}
			}
			buffer = buffer.slice(close.index + close[0].length);
			emitBlock();
		}
	};

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			buffer += decoder.decode(value, { stream: true });
			drain(false);
		}
		buffer += decoder.decode();
		drain(true);
	} finally {
		reader.releaseLock();
		await response.body.cancel().catch((): undefined => undefined);
	}
	return skeleton;
}

async function cancelBody(response: DiscoveryFetchResponse): Promise<void> {
	await response.body?.cancel().catch((): undefined => undefined);
}

/** True when an error answer says that the sync token is not valid any more.
 *  RFC 6578 §3.2 names this error but no HTTP status for it. */
async function namesInvalidSyncToken(
	response: DiscoveryFetchResponse,
): Promise<boolean> {
	const body = await readBoundedText(response, MAX_RESPONSE_BYTES);
	return (
		body.kind === "ok" &&
		/<(?:[A-Za-z_][\w.-]*:)?valid-sync-token[\s/>]/i.test(body.text)
	);
}

function extractAllHrefBlocks(xml: string): string[] {
	const responseRe = /<[^:>]*:?response[^>]*>([\s\S]*?)<\/[^:>]*:?response>/gi;
	const blocks: string[] = [];
	let match: RegExpExecArray | null = responseRe.exec(xml);
	while (match !== null) {
		if (match[1] !== undefined) {
			blocks.push(match[1]);
		}
		match = responseRe.exec(xml);
	}
	return blocks;
}

function extractTag(xml: string, localName: string): string | null {
	const re = new RegExp(
		`<[^:>]*:?${localName}[^>]*>([\\s\\S]*?)</[^:>]*:?${localName}>`,
		"i",
	);
	return re.exec(xml)?.[1]?.trim() ?? null;
}

const STATUS_CODE_RE = /\s(\d{3})\s/;

function statusCodeOf(block: string): number | null {
	const statusText = extractTag(block, "status");
	if (!statusText) {
		return null;
	}
	const m = STATUS_CODE_RE.exec(` ${statusText} `);
	return m?.[1] ? Number(m[1]) : null;
}

// A propstat failure applies only to the properties in that block.
const PROPSTAT_RE =
	/<((?:[A-Za-z_][\w.-]*:)?propstat)(?=\s|>)[^>]*>([\s\S]*?)<\/\1\s*>/gi;

function statusAllowsData(status: number | null): boolean {
	return status === null || (status >= 200 && status < 300);
}

function contactResponseOf(block: string) {
	const propstats = [...block.matchAll(PROPSTAT_RE)];
	const resource = block.replace(PROPSTAT_RE, "");
	const status = statusCodeOf(resource);
	const properties = propstats.length
		? propstats
				.map((match) => match[2] ?? "")
				.filter((propstat) => statusAllowsData(statusCodeOf(propstat)))
				.map((propstat) => extractTag(propstat, "prop") ?? "")
		: [resource];
	let vcardText: string | null = null;
	let etag: string | null = null;
	if (statusAllowsData(status)) {
		for (const prop of properties) {
			vcardText ||= extractTag(prop, "address-data");
			etag ||= extractTag(prop, "getetag");
		}
	}
	return { status, vcardText, etag };
}

const ADDRESSBOOK_RESOURCETYPE_RE = /addressbook/i;

const ADDRESSBOOK_SET_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav" xmlns:CS="http://calendarserver.org/ns/">
  <D:prop>
    <D:resourcetype/>
    <D:displayname/>
    <CS:getctag/>
    <D:sync-token/>
    <D:supported-report-set/>
  </D:prop>
</D:propfind>`;

/** List address book collections under the home-set URL (RFC 6352 §7.1). */
export async function listAddressBooks(args: {
	authHeader: string;
	fetchImpl: DiscoveryFetch;
	homeUrl: string;
	trustedOrigins: string[];
}): Promise<AddressBookInfo[]> {
	const { authHeader, fetchImpl, homeUrl, trustedOrigins } = args;
	const res = await davRequest(
		fetchImpl,
		homeUrl,
		"PROPFIND",
		authHeader,
		{ Depth: "1" },
		ADDRESSBOOK_SET_BODY,
		trustedOrigins,
	);
	if (res.status < 200 || res.status >= 300) {
		throw new Error(
			`carddav_list_addressbooks_failed: status=${String(res.status)}`,
		);
	}
	// A web page with status 200 is not a list without address books.
	if (!/<(?:[A-Za-z_][\w.-]*:)?multistatus[\s>/]/.test(res.text)) {
		throw new CardDavStructuralError("carddav_invalid_addressbook_multistatus");
	}
	const books: AddressBookInfo[] = [];
	for (const block of extractAllHrefBlocks(res.text)) {
		const resourcetype = extractTag(block, "resourcetype") ?? "";
		if (!ADDRESSBOOK_RESOURCETYPE_RE.test(resourcetype)) {
			continue;
		}
		const href = extractTag(block, "href");
		if (!href) {
			continue;
		}
		const url = new URL(href, res.finalUrl).toString();
		const displayName = extractTag(block, "displayname");
		const ctag = extractTag(block, "getctag");
		const syncToken = extractTag(block, "sync-token");
		books.push({
			url,
			...(displayName ? { displayName } : {}),
			...(ctag ? { ctag } : {}),
			...(syncToken ? { syncToken } : {}),
		});
	}
	return books;
}

const SYNC_COLLECTION_BODY = (
	syncToken: string,
): string => `<?xml version="1.0" encoding="utf-8" ?>
<D:sync-collection xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:sync-token>${syncToken}</D:sync-token>
  <D:sync-level>1</D:sync-level>
  <D:prop>
    <D:getetag/>
    <C:address-data/>
  </D:prop>
</D:sync-collection>`;

const ADDRESSBOOK_QUERY_ALL_BODY = `<?xml version="1.0" encoding="utf-8" ?>
<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:prop>
    <D:getetag/>
    <C:address-data/>
  </D:prop>
</C:addressbook-query>`;

/** Hrefs per addressbook-multiget request. Bounds both the request body and
 *  the response size so one large change set can't produce an unbounded
 *  round-trip (davRequest's MAX_RESPONSE_BYTES would reject it outright). */
const MULTIGET_CHUNK_SIZE = 50;

function xmlEscapeText(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/**
 * Reduce an href to the path form (`/path/to/card.vcf`) a multiget body must
 * carry. `syncCollectionReport` resolves member hrefs to absolute URLs so the
 * rest of the connector can key records by a stable absolute id, but iCloud
 * answers `400 Bad Request` to an absolute `<D:href>` inside an
 * addressbook-multiget and `207` to the path form (probe against
 * p196-contacts.icloud.com, 2026-08-19). RFC 6352 §8.7's own examples use the
 * path form, so this is the interoperable shape, not an Apple workaround.
 * A value that does not parse as a URL is passed through unchanged.
 */
function hrefPathOnly(href: string): string {
	try {
		const url = new URL(href);
		return `${url.pathname}${url.search}`;
	} catch {
		return href;
	}
}

const MULTIGET_BODY = (
	hrefs: readonly string[],
	properties = "<D:getetag/>\n    <C:address-data/>",
): string => `<?xml version="1.0" encoding="utf-8" ?>
<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">
  <D:prop>
    ${properties}
  </D:prop>
${hrefs.map((href) => `  <D:href>${xmlEscapeText(hrefPathOnly(href))}</D:href>`).join("\n")}
</C:addressbook-multiget>`;

type SyncCollectionArgs = Parameters<typeof syncCollectionPage>[0];

/**
 * Read all pages of a sync-collection. A server may stop early: it then names
 * the collection itself with status 507 and gives a token to go on from (RFC
 * 6578 §3.6).
 */
export async function syncCollectionReport(
	args: SyncCollectionArgs,
): Promise<SyncCollectionResult> {
	let { nextToken, ...all } = await syncCollectionPage(args);
	const asked = new Set([args.priorSyncToken]);
	while (nextToken !== undefined) {
		const page = asked.has(nextToken)
			? null
			: await syncCollectionPage({ ...args, priorSyncToken: nextToken });
		if (!page?.supportsSyncCollection || page.syncToken === "") {
			throw new Error("carddav_sync_collection_failed: status=507");
		}
		asked.add(nextToken);
		// A contact can change between two pages. The later page is right.
		const updated = new Set([
			...page.resources.map(({ href }) => href),
			...page.deletedHrefs,
			...page.hrefsMissingBodies,
		]);
		const isLatest = (href: string): boolean => !updated.has(href);
		const gaps = [...all.gaps, ...page.gaps];
		all = {
			resources: [
				...all.resources.filter(({ href }) => isLatest(href)),
				...page.resources,
			],
			deletedHrefs: [
				...all.deletedHrefs.filter(isLatest),
				...page.deletedHrefs,
			],
			hrefsMissingBodies: [
				...all.hrefsMissingBodies.filter(isLatest),
				...page.hrefsMissingBodies,
			],
			gaps,
			supportsSyncCollection: true,
			...(gaps.length === 0 && page.syncToken
				? { syncToken: page.syncToken }
				: {}),
		};
		nextToken = page.nextToken;
	}
	return all;
}

/**
 * Attempt RFC 6578 `sync-collection` REPORT. `priorSyncToken` empty string
 * means "initial sync" per RFC 6578 §3.2. Returns
 * `supportsSyncCollection: false` (never throws for this reason) when the
 * server responds 405/501/415 or omits a `sync-token` in the multistatus —
 * the caller falls back to a full `addressbook-query` snapshot.
 */
async function syncCollectionPage(args: {
	authHeader: string;
	bookUrl: string;
	fetchImpl: DiscoveryFetch;
	priorSyncToken: string;
	trustedOrigins: string[];
}): Promise<SyncCollectionResult & { nextToken?: string }> {
	const { authHeader, bookUrl, fetchImpl, priorSyncToken, trustedOrigins } =
		args;
	const res = await davRequestRaw(
		fetchImpl,
		bookUrl,
		"REPORT",
		authHeader,
		{ Depth: "1" },
		SYNC_COLLECTION_BODY(priorSyncToken),
		trustedOrigins,
	);
	if (res.status === 405 || res.status === 501 || res.status === 415) {
		await cancelBody(res.response);
		return {
			resources: [],
			deletedHrefs: [],
			hrefsMissingBodies: [],
			gaps: [],
			supportsSyncCollection: false,
		};
	}
	const failed = res.status < 200 || res.status >= 300;
	if (
		res.status === 507 ||
		(failed && priorSyncToken && (await namesInvalidSyncToken(res.response)))
	) {
		await cancelBody(res.response);
		// A stale token permits one retry. A 507 without a prior token
		// cannot prove inventory, so use the addressbook-query fallback.
		return {
			resources: [],
			deletedHrefs: [],
			hrefsMissingBodies: [],
			gaps: [],
			supportsSyncCollection: priorSyncToken !== "",
			...(priorSyncToken ? { syncToken: "" } : {}),
		};
	}
	if (failed) {
		await cancelBody(res.response);
		throw new Error(
			`carddav_sync_collection_failed: status=${String(res.status)}`,
		);
	}
	const resources: VCardResource[] = [];
	const deletedHrefs: string[] = [];
	const hrefsMissingBodies: string[] = [];
	const gaps: ContactGap[] = [];
	let hasMore = false;
	// Streamed: each member is processed as its block completes, so an
	// enumeration larger than the old whole-body cap still delivers every
	// readable contact.
	const skeleton = await streamMultistatus(res.response, (entry) => {
		if (entry.kind === "gap") {
			// An oversize/truncated member whose extracted identity is
			// missing or unresolvable is still just a gap: name the book
			// (where to retry), never reject the readable siblings.
			gaps.push({
				href: resolveMemberHref(entry.href, res.finalUrl) ?? res.finalUrl,
				reason: entry.reason,
			});
			return;
		}
		const block = entry.block;
		const href = extractTag(block, "href")?.trim();
		const absoluteHref = resolveMemberHref(href, res.finalUrl);
		if (!absoluteHref) {
			// The book URL identifies where to retry, not an invented contact.
			gaps.push({
				href: res.finalUrl,
				reason: href ? "member_invalid_href" : "member_missing_href",
			});
			return;
		}
		const { status, vcardText, etag } = contactResponseOf(block);
		if (status === 507 && isSameCollection(absoluteHref, res.finalUrl)) {
			hasMore = true;
			return;
		}
		if (status === 404) {
			deletedHrefs.push(absoluteHref);
			return;
		}
		if (status !== null && (status < 200 || status >= 300)) {
			// One unreadable member must not lose its valid siblings: name
			// it as a gap and withhold the replacement token below, so the
			// next sync retries it instead of marking it done.
			gaps.push({
				href: absoluteHref,
				reason: `member_status_${String(status)}`,
			});
			return;
		}
		// The collection's own href appears in the multistatus alongside its
		// members (iCloud reports the collection with its own getetag). It is not
		// a contact resource, so it must not be queued for a body fetch.
		if (isSameCollection(absoluteHref, res.finalUrl)) {
			return;
		}
		if (!vcardText) {
			// Enumerated member with no inlined body: record it for the multiget
			// follow-up rather than dropping it.
			hrefsMissingBodies.push(absoluteHref);
			return;
		}
		resources.push({
			href: absoluteHref,
			...(etag ? { etag } : {}),
			vcardText: decodeXmlEntities(vcardText),
		});
	});
	const newSyncToken = extractTag(skeleton, "sync-token");
	if (!newSyncToken) {
		return {
			resources: [],
			deletedHrefs: [],
			hrefsMissingBodies: [],
			gaps: [],
			supportsSyncCollection: false,
		};
	}
	return {
		resources,
		deletedHrefs,
		hrefsMissingBodies,
		gaps,
		supportsSyncCollection: true,
		// With a gap outstanding the replacement token would mark the
		// unread contact done; withholding it keeps the prior checkpoint.
		...(gaps.length === 0 ? { syncToken: newSyncToken } : {}),
		...(hasMore ? { nextToken: newSyncToken } : {}),
	};
}

/** True when two URLs name the same collection, ignoring a trailing slash.
 *  iCloud reports the collection itself as `.../card` while the request URL is
 *  `.../card/`, so a bare string compare would miss it. */
function isSameCollection(candidate: string, collectionUrl: string): boolean {
	const strip = (u: string): string => u.replace(TRAILING_SLASH_RE, "");
	return strip(candidate) === strip(collectionUrl);
}

const TRAILING_SLASH_RE = /\/+$/;

/**
 * Fetch vCard bodies for an explicit set of member hrefs
 * (RFC 6352 §8.7 `addressbook-multiget`). This is the companion to
 * `syncCollectionReport` for servers — iCloud among them — that enumerate
 * members in a sync-collection response without inlining `address-data`.
 *
 * Requests are chunked so a large change set cannot produce a single
 * unbounded request or response body, and a rejected or oversize batch is
 * re-split down to singletons (see fetchBatch).
 */
export async function addressbookMultiget(args: {
	authHeader: string;
	bookUrl: string;
	fetchImpl: DiscoveryFetch;
	hrefs: readonly string[];
	trustedOrigins: string[];
}): Promise<{ resources: VCardResource[]; gaps: ContactGap[] }> {
	const { authHeader, bookUrl, fetchImpl, hrefs, trustedOrigins } = args;
	const resources: VCardResource[] = [];
	const gaps: ContactGap[] = [];

	// Fetch one batch. A batch the server rejects (one malformed vCard can
	// fail the whole multiget) or whose response is oversize is split in
	// half and retried, down to one resource per fetch, so valid siblings
	// are never lost with the bad one. Only a resource that still fails on
	// its own becomes a named, retryable gap. Auth failures and structural
	// redirect failures are not per-resource problems and still throw.
	const fetchBatch = async (batch: readonly string[]): Promise<void> => {
		let res: Awaited<ReturnType<typeof davRequest>>;
		try {
			res = await davRequest(
				fetchImpl,
				bookUrl,
				"REPORT",
				authHeader,
				{ Depth: "1" },
				MULTIGET_BODY(batch),
				trustedOrigins,
			);
		} catch (err) {
			const tooLarge =
				err instanceof CardDavStructuralError &&
				err.message.startsWith("carddav_response_too_large");
			if (!tooLarge) {
				throw err;
			}
			if (batch.length > 1) {
				const mid = Math.ceil(batch.length / 2);
				await fetchBatch(batch.slice(0, mid));
				await fetchBatch(batch.slice(mid));
				return;
			}
			gaps.push({ href: batch[0] as string, reason: "response_too_large" });
			return;
		}
		if (res.status < 200 || res.status >= 300) {
			if (res.status === 401 || res.status === 403) {
				throw new Error(
					`carddav_addressbook_multiget_failed: status=${String(res.status)}`,
				);
			}
			if (batch.length > 1) {
				const mid = Math.ceil(batch.length / 2);
				await fetchBatch(batch.slice(0, mid));
				await fetchBatch(batch.slice(mid));
				return;
			}
			gaps.push({
				href: batch[0] as string,
				reason: `member_status_${String(res.status)}`,
			});
			return;
		}
		const byHref = new Map<string, VCardResource>();
		const seenHrefs = new Set<string>();
		for (const block of extractAllHrefBlocks(res.text)) {
			// Skip a response member whose identity cannot be resolved:
			// readable siblings still copy, and any expected href left
			// absent follows the singleton/gap path below.
			const absoluteHref = resolveMemberHref(
				extractTag(block, "href"),
				res.finalUrl,
			);
			if (!absoluteHref) {
				continue;
			}
			seenHrefs.add(absoluteHref);
			const { vcardText, etag } = contactResponseOf(block);
			if (!vcardText) {
				continue;
			}
			byHref.set(absoluteHref, {
				href: absoluteHref,
				...(etag ? { etag } : {}),
				vcardText: decodeXmlEntities(vcardText),
			});
		}
		for (const href of batch) {
			const absoluteHref = resolveMemberHref(href, res.finalUrl);
			if (!absoluteHref) {
				gaps.push({ href, reason: "member_invalid_href" });
				continue;
			}
			const resource = byHref.get(absoluteHref);
			if (resource) {
				resources.push(resource);
			} else if (batch.length > 1) {
				// Present-but-unreadable (or absent) inside a batch: isolate
				// it with a singleton fetch before calling it a gap, in case
				// the batch response itself was the problem.
				await fetchBatch([href]);
			} else {
				gaps.push({
					href,
					reason: seenHrefs.has(absoluteHref)
						? "member_unreadable"
						: "missing_from_response",
				});
			}
		}
	};

	for (let start = 0; start < hrefs.length; start += MULTIGET_CHUNK_SIZE) {
		await fetchBatch(hrefs.slice(start, start + MULTIGET_CHUNK_SIZE));
	}
	return { resources, gaps };
}

/**
 * The hrefs that the server says do not exist. A multiget answers with a 404
 * for each of those (RFC 6352 §8.7). Any other answer, or none, proves
 * nothing: a contact can be missing from a list and still exist.
 */
export async function findGoneHrefs(args: {
	authHeader: string;
	bookUrl: string;
	fetchImpl: DiscoveryFetch;
	hrefs: readonly string[];
	trustedOrigins: string[];
}): Promise<Set<string>> {
	const { authHeader, bookUrl, fetchImpl, hrefs, trustedOrigins } = args;
	const gone = new Set<string>();
	for (let start = 0; start < hrefs.length; start += MULTIGET_CHUNK_SIZE) {
		const chunk = hrefs.slice(start, start + MULTIGET_CHUNK_SIZE);
		const res = await davRequest(
			fetchImpl,
			bookUrl,
			"REPORT",
			authHeader,
			{ Depth: "1" },
			MULTIGET_BODY(chunk, "<D:getetag/>"),
			trustedOrigins,
		);
		if (res.status < 200 || res.status >= 300) {
			break;
		}
		const missing = new Set(
			extractAllHrefBlocks(res.text)
				.filter((block) => contactResponseOf(block).status === 404)
				.map((block) =>
					resolveMemberHref(extractTag(block, "href"), res.finalUrl),
				),
		);
		for (const href of chunk) {
			if (missing.has(resolveMemberHref(href, res.finalUrl))) {
				gone.add(href);
			}
		}
	}
	return gone;
}

/**
 * Validate the streamed skeleton of an addressbook-query multistatus: the
 * root element must be a DAV multistatus, and anything outside the response
 * blocks other than one trailing DAV responsedescription is rejected, so a
 * successful non-DAV body is never read as an empty book.
 */
function validateAddressbookSkeleton(skeleton: string): void {
	const document = skeleton.trim().replace(/^<\?xml\s[^?]*\?>\s*/, "");
	const root =
		/^<((?:[A-Za-z_][\w.-]*:)?multistatus)(\s[^<>]*)?(?:\/>|>([\s\S]*)<\/\1\s*>)$/.exec(
			document,
		);
	const prefix = root?.[1]?.split(":") ?? [];
	const attributes = root?.[2] ?? "";
	const namespace = prefix.length === 2 ? "xmlns:" + prefix[0] : "xmlns";
	const namespaces = (attrs: string) =>
		new Map(
			[
				...attrs.matchAll(
					/\s(xmlns(?::[A-Za-z_][\w.-]*)?)\s*=\s*(["'])([^"']*)\2/g,
				),
			].map(([, key, , value]) => [key, value] as const),
		);
	const rootNamespaces = namespaces(attributes);
	if (!root || rootNamespaces.get(namespace) !== "DAV:") {
		throw new CardDavStructuralError("carddav_invalid_addressbook_multistatus");
	}
	const body = (root[3] ?? "").replace(/<!--[\s\S]*?-->/g, "");
	const unmatched = body.trim();
	if (unmatched) {
		// A multistatus may end with a single DAV response description.
		const description =
			/^<((?:([A-Za-z_][\w.-]*):)?responsedescription)(\s[^<>]*)?(?:\/>|>[^<]*<\/\1\s*>)$/.exec(
				unmatched,
			);
		const key = description?.[2] ? "xmlns:" + description[2] : "xmlns";
		const declared =
			description &&
			(namespaces(description[3] ?? "").get(key) ?? rootNamespaces.get(key));
		if (declared !== "DAV:" || !body.trimEnd().endsWith(unmatched)) {
			throw new CardDavStructuralError(
				"carddav_invalid_addressbook_multistatus",
			);
		}
	}
}

/** Full snapshot via `addressbook-query` (RFC 6352 §8.6) — the fallback
 *  path when sync-collection is unsupported. The response is streamed
 *  block by block (see streamMultistatus), so a large book is not rejected
 *  for its total size; the caller (index.ts) applies the fingerprint
 *  cursor to the result. CardDAV has no standardized paging mechanism
 *  (unlike CalDAV time-range limits), so this remains one REPORT. */
export async function addressbookQueryAll(args: {
	authHeader: string;
	bookUrl: string;
	fetchImpl: DiscoveryFetch;
	trustedOrigins: string[];
}): Promise<{
	resources: VCardResource[];
	unreadable: number;
	gaps: ContactGap[];
}> {
	const { authHeader, bookUrl, fetchImpl, trustedOrigins } = args;
	const res = await davRequestRaw(
		fetchImpl,
		bookUrl,
		"REPORT",
		authHeader,
		{ Depth: "1" },
		ADDRESSBOOK_QUERY_ALL_BODY,
		trustedOrigins,
	);
	if (res.status < 200 || res.status >= 300) {
		await cancelBody(res.response);
		throw new Error(
			`carddav_addressbook_query_failed: status=${String(res.status)}`,
		);
	}
	const resources: VCardResource[] = [];
	const gaps: ContactGap[] = [];
	let unreadable = 0;
	// Streamed like sync-collection: total size past the old whole-body
	// cap no longer loses the book; one oversize block is a named gap.
	const skeleton = await streamMultistatus(res.response, (entry) => {
		if (entry.kind === "gap") {
			unreadable += 1;
			gaps.push({
				href: resolveMemberHref(entry.href, res.finalUrl) ?? res.finalUrl,
				reason: entry.reason,
			});
			return;
		}
		const block = entry.block;
		const href = extractTag(block, "href")?.trim();
		const absoluteHref = resolveMemberHref(href, res.finalUrl);
		if (!absoluteHref) {
			unreadable += 1;
			gaps.push({
				href: res.finalUrl,
				reason: href ? "member_invalid_href" : "member_missing_href",
			});
			return;
		}
		if (isSameCollection(absoluteHref, res.finalUrl)) return;
		const { status, vcardText, etag } = contactResponseOf(block);
		if (!vcardText) {
			unreadable += 1;
			if (status !== 404) {
				gaps.push({
					href: absoluteHref,
					reason:
						status !== null && (status < 200 || status >= 300)
							? `member_status_${String(status)}`
							: "member_unreadable",
				});
			}
			return;
		}
		resources.push({
			href: absoluteHref,
			...(etag ? { etag } : {}),
			vcardText: decodeXmlEntities(vcardText),
		});
	});
	validateAddressbookSkeleton(skeleton);
	return { resources, unreadable, gaps };
}

const NUMERIC_XML_ENTITY_RE = /&#(?:x([0-9a-fA-F]+)|([0-9]+));/g;

function decodeNumericXmlEntity(
	entity: string,
	hexadecimal: string | undefined,
	decimal: string | undefined,
): string {
	const codePoint = Number.parseInt(
		hexadecimal ?? decimal ?? "",
		hexadecimal === undefined ? 10 : 16,
	);
	if (
		!(Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10_ff_ff)
	) {
		return entity;
	}
	return String.fromCodePoint(codePoint);
}

function decodeXmlEntities(text: string): string {
	return text
		.replace(NUMERIC_XML_ENTITY_RE, decodeNumericXmlEntity)
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}
