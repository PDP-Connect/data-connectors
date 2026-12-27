// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { buildDetailCoverageMessage, buildDetailGap, type CollectContext, type ItemNotRead } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { validateRecord } from "./schemas.ts";

// Production supplies its fixed, governed reader; tests supply only in-memory data.
export interface NotionIO {
	read: (path: string, token: string, init: NotionRequestInit, progress?: (message: string, extra?: ProgressExtra) => Promise<void>, extra?: ProgressExtra, observeServerTime?: (milliseconds: number) => void) => Promise<unknown>;
	/** Local-clock fallback, injectable in deterministic tests. */
	now?: () => number;
}

const PAGE_SIZE = 100;

export interface ProgressExtra {
	cursor_present?: boolean;
	item_count?: number;
	page_index?: number;
	phase?: string;
	rate_limit_pressure?: number;
	stream?: string;
	total_seen?: number;
}

interface NotionTitlePart {
	plain_text?: string;
}

interface NotionParent {
	block_id?: string;
	database_id?: string;
	page_id?: string;
	type?: string;
	workspace?: boolean | string;
}

interface NotionProperty {
	title?: NotionTitlePart[];
	type?: string;
}

interface NotionObject {
	/** The older name of `in_trash`, for the same fact. */
	archived?: boolean;
	created_by?: { id?: string } | null;
	created_time?: string | null;
	/** On a data source: where its database is. */
	database_parent?: NotionParent | null;
	data_sources?: unknown;
	listed_sources?: readonly NotionObject[];
	id: string;
	in_trash?: boolean;
	last_edited_by?: { id?: string } | null;
	last_edited_time?: string | null;
	object?: string;
	parent?: NotionParent | null;
	properties?: Record<string, NotionProperty>;
	title?: NotionTitlePart[];
	url?: string | null;
}

interface NotionSearchResponse {
	has_more?: boolean;
	next_cursor?: string | null;
	results: NotionObject[];
}

interface NotionSearchFilter {
	in_trash?: boolean;
	property: string;
	value: string;
}

interface NotionSearchBody {
	filter?: NotionSearchFilter;
	page_size: number;
	sort: { direction: string; timestamp: string };
	start_cursor?: string;
}

export interface NotionRequestInit {
	body?: NotionSearchBody;
	method: "GET" | "POST";
}

function extractTitle(obj: NotionObject): string | null {
	// Pages: properties[*].title[].plain_text   Databases: title[].plain_text
	if (obj.properties) {
		for (const p of Object.values(obj.properties)) {
			if (p?.type === "title" && Array.isArray(p.title)) {
				return p.title.map((t) => t.plain_text || "").join("") || null;
			}
		}
	}
	if (Array.isArray(obj.title)) {
		return obj.title.map((t) => t.plain_text || "").join("") || null;
	}
	return null;
}

/**
 * The kind of parent. A page in a database names its data source and its
 * database. The record names the database, which is the row in `databases`.
 */
function parentType(parent: NotionParent | null | undefined): string | null {
	return parent?.database_id ? "database_id" : (parent?.type ?? null);
}

function parentId(parent: NotionParent | null | undefined): string | null {
	if (!parent) {
		return null;
	}
	if (parent.page_id) {
		return parent.page_id;
	}
	if (parent.block_id) {
		return parent.block_id;
	}
	if (parent.database_id) {
		return parent.database_id;
	}
	if (parent.workspace) {
		return typeof parent.workspace === "string" ? parent.workspace : null;
	}
	return null;
}

async function searchAll(
	io: NotionIO,
	token: string,
	filter: NotionSearchFilter | undefined,
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
	streamName: string,
): Promise<NotionObject[]> {
	const results = new Map<string, NotionObject>();
	const usedCursors = new Set<string>();
	let cursor: string | undefined;
	let pageIndex = 0;
	for (;;) {
		const body: NotionSearchBody = {
			sort: { direction: "descending", timestamp: "last_edited_time" },
			page_size: PAGE_SIZE,
		};
		if (filter) {
			body.filter = filter;
		}
		if (cursor) {
			body.start_cursor = cursor;
		}
		const pageExtra = {
			stream: streamName,
			phase: "fetch",
			page_index: pageIndex,
			total_seen: results.size,
			cursor_present: Boolean(cursor),
		};
		await progress("Fetching Notion search page", pageExtra);
		const json = (await io.read(
			"/search",
			token,
			{ method: "POST", body },
			progress,
			pageExtra,
		)) as NotionSearchResponse;
		if (
			!json ||
			!Array.isArray(json.results) ||
			typeof json.has_more !== "boolean"
		) {
			throw new Error("notion_search_page_invalid");
		}
		// A page can move while search is paginated. Keep one observed version
		// per ID, never replace a positively newer edit with an older sighting.
		for (const row of json.results) {
			const prior = results.get(row.id);
			if (!prior || (row.last_edited_time ?? "") >= (prior.last_edited_time ?? "")) {
				results.set(row.id, row);
			}
		}
		await progress("Fetched Notion search page", {
			stream: streamName,
			phase: "page",
			page_index: pageIndex,
			item_count: json.results.length,
			total_seen: results.size,
			cursor_present: Boolean(json.has_more && json.next_cursor),
		});
		const nextCursor = json.next_cursor;
		if (json.has_more !== true) {
			// A continuing cursor contradicts a terminal or missing page flag.
			if (typeof nextCursor === "string" && nextCursor.trim().length > 0) {
				throw new Error("notion_pagination_contradiction");
			}
			break;
		}
		// `has_more` is the provider's claim that another page exists. A missing
		// cursor contradicts that claim, so stopping here would silently hide the
		// unfetched tail and let runStream advance its edit-time watermark past
		// data this run never enumerated.
		if (typeof nextCursor !== "string" || nextCursor.trim().length === 0) {
			throw new Error("notion_pagination_contradiction");
		}
		if (usedCursors.has(nextCursor)) throw new Error("notion_pagination_cycle");
		usedCursors.add(nextCursor);
		cursor = nextCursor;
		pageIndex += 1;
	}
	return [...results.values()];
}

interface NotionRichTextPart {
	plain_text?: string;
}

interface NotionBlockPayload {
	caption?: NotionRichTextPart[];
	cells?: NotionRichTextPart[][];
	expression?: string;
	rich_text?: NotionRichTextPart[];
	title?: string;
}

interface NotionBlock {
	has_children?: boolean;
	id: string;
	type: string;
	[blockType: string]: unknown;
}

interface NotionBlockChildrenResponse {
	has_more?: boolean;
	next_cursor?: string | null;
	results: NotionBlock[];
}

function richText(parts: NotionRichTextPart[] | undefined): string {
	return Array.isArray(parts)
		? parts.map((part) => part.plain_text || "").join("")
		: "";
}

/**
 * The plain-text lines one block contributes, in reading order. Most block
 * types carry `rich_text`; media and code blocks add a `caption`, table rows
 * carry `cells`, child pages/databases a `title`, equations an `expression`.
 * Blocks with no text (dividers, images without captions, …) contribute no
 * line. Forbidden control characters are dropped so one stray byte cannot
 * make the whole page record fail safe-text validation.
 */
function blockTextLines(block: NotionBlock): string[] {
	const payload = block[block.type] as NotionBlockPayload | undefined;
	if (!payload || typeof payload !== "object") {
		return [];
	}
	const lines: string[] = [];
	if (Array.isArray(payload.cells)) {
		lines.push(payload.cells.map((cell) => richText(cell)).join(" | "));
	}
	lines.push(richText(payload.rich_text));
	if (typeof payload.title === "string") {
		lines.push(payload.title);
	}
	if (typeof payload.expression === "string") {
		lines.push(payload.expression);
	}
	lines.push(richText(payload.caption));
	return lines
		.map((line) =>
			[...line]
				.filter((ch) => {
					const code = ch.codePointAt(0) ?? 0;
					return !(
						code <= 0x08 ||
						code === 0x0b ||
						code === 0x0c ||
						(code >= 0x0e && code <= 0x1f) ||
						(code >= 0x7f && code <= 0x9f)
					);
				})
				.join(""),
		)
		.filter((line) => line.length > 0);
}

/**
 * Append every block under `blockId` to `lines` as plain text in reading
 * order: each block's own text, then its children's, depth-first (toggles,
 * lists, columns and synced blocks nest this way). Full cursor paging at
 * every level; a pagination contradiction, or a listing that hands back a
 * cursor it already used (A to A, A to B to A), throws instead of looping or
 * silently truncating the page. Child pages and child databases are separate
 * records in their own right, so their titles are kept but their contents are
 * not inlined here. A visited set guards against a synced-block cycle. Lines
 * go into one shared array by iteration, never spread into a call, so a valid
 * tree of any size stays under the engine's argument-count ceiling.
 */
async function readBlockText(
	io: NotionIO,
	token: string,
	blockId: string,
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
	visited: Set<string>,
	lines: string[],
	observeServerTime?: (milliseconds: number) => void,
): Promise<void> {
	let cursor: string | undefined;
	// Per listing: the same cursor value is legitimate in two different lists.
	const usedCursors = new Set<string>();
	for (;;) {
		const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
		if (cursor) {
			query.set("start_cursor", cursor);
		}
		const json = (await io.read(
			`/blocks/${encodeURIComponent(blockId)}/children?${query.toString()}`,
			token,
			{ method: "GET" },
			progress,
			{ stream: "pages", phase: "blocks", cursor_present: Boolean(cursor) },
			cursor === undefined ? observeServerTime : undefined,
		)) as NotionBlockChildrenResponse;
		if (
			!json ||
			!Array.isArray(json.results) ||
			typeof json.has_more !== "boolean"
		) {
			throw new Error("notion_block_page_invalid");
		}
		for (const block of json.results) {
			for (const line of blockTextLines(block)) {
				lines.push(line);
			}
			if (
				block.has_children &&
				block.type !== "child_page" &&
				block.type !== "child_database" &&
				!visited.has(block.id)
			) {
				visited.add(block.id);
				await readBlockText(io, token, block.id, progress, visited, lines);
			}
		}
		const nextCursor = json.next_cursor;
		if (json.has_more !== true) {
			if (typeof nextCursor === "string" && nextCursor.trim().length > 0) {
				throw new Error("notion_pagination_contradiction");
			}
			break;
		}
		if (typeof nextCursor !== "string" || nextCursor.trim().length === 0) {
			throw new Error("notion_pagination_contradiction");
		}
		if (usedCursors.has(nextCursor)) {
			throw new Error("notion_pagination_cycle");
		}
		usedCursors.add(nextCursor);
		cursor = nextCursor;
	}
}

/** A page's full text, or a throw the caller turns into a per-page gap. */
async function readPageText(
	io: NotionIO,
	token: string,
	pageId: string,
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
): Promise<{ text: string; observedAt: number }> {
	const lines: string[] = [];
	let observedAt = io.now?.() ?? Date.now();
	let hasServerTime = false;
	await readBlockText(io, token, pageId, progress, new Set([pageId]), lines, (milliseconds) => {
		if (!hasServerTime && Number.isFinite(milliseconds)) {
			observedAt = milliseconds;
			hasServerTime = true;
		}
	});
	return { text: lines.join("\n"), observedAt };
}

/** Repeat an unexpectedly empty complete listing exactly once. A second
 * empty answer is real for this run, but must be checked again next run. */
async function readPageTextWithConfirmation(
	io: NotionIO,
	token: string,
	pageId: string,
	progress: (message: string, extra?: ProgressExtra) => Promise<void>,
	hadText: boolean,
): Promise<{ text: string; observedAt: number; confirmedEmpty: boolean }> {
	const body = await readPageText(io, token, pageId, progress);
	if (body.text !== "" || !hadText) return { ...body, confirmedEmpty: false };
	const reread = await readPageText(io, token, pageId, progress);
	return {
		text: reread.text,
		observedAt: Math.min(body.observedAt, reread.observedAt),
		confirmedEmpty: reread.text === "",
	};
}

// Notion rounds edit times to the minute. Include a few minutes for clock
// skew and transport timing; an edit timestamp in the future is also unsettled.
const EDIT_SETTLE_MS = 5 * 60_000;
function recentEdit(edited: string | null | undefined, observedAt: number): boolean {
	const time = edited ? Date.parse(edited) : NaN;
	return Number.isFinite(time) && observedAt - time < EDIT_SETTLE_MS;
}

function toPageRecord(p: NotionObject): Record<string, unknown> {
	return {
		id: p.id,
		object: p.object,
		parent_type: parentType(p.parent),
		parent_id: parentId(p.parent),
		title: extractTitle(p),
		url: p.url ?? null,
		archived: p.in_trash ?? p.archived ?? null,
		created_time: p.created_time ?? null,
		last_edited_time: p.last_edited_time ?? null,
		created_by_id: p.created_by?.id ?? null,
		last_edited_by_id: p.last_edited_by?.id ?? null,
		// Filled by runStream from the page's blocks. null means no text was
		// read for this row (an archived page); a page whose blocks failed to
		// read emits no row at all. A page read successfully with no text
		// blocks carries "".
		body_text: null,
	};
}

function toDatabaseRecord(d: NotionObject): Record<string, unknown> {
	return {
		id: d.id,
		title: extractTitle(d),
		parent_type: parentType(d.parent),
		parent_id: parentId(d.parent),
		url: d.url ?? null,
		archived: d.in_trash ?? d.archived ?? null,
		created_time: d.created_time ?? null,
		last_edited_time: d.last_edited_time ?? null,
		property_names: d.properties ? Object.keys(d.properties) : [],
	};
}

/**
 * The databases behind the data sources a search lists: one item for each,
 * under the database's own id, with the columns of its live data sources.
 * The database's own trash status is read separately.
 */
function groupByDatabase(sources: NotionObject[]): NotionObject[] {
	const byDatabase = new Map<string, NotionObject[]>();
	for (const source of sources) {
		const id = source.parent?.database_id;
		if (!id) {
			throw new Error("notion_data_source_without_database");
		}
		byDatabase.set(id, [...(byDatabase.get(id) ?? []), source]);
	}
	return [...byDatabase].flatMap(([id, all]) => {
		const live = all.filter((source) => !(source.in_trash ?? source.archived));
		// The oldest first, so that an edit does not change the column order.
		const used = (live.length > 0 ? live : all).toSorted(
			(a, b) =>
				(a.created_time ?? "").localeCompare(b.created_time ?? "") ||
				a.id.localeCompare(b.id),
		);
		const [first] = used;
		return first
			? [
					{
						...first,
						id,
						parent: first.database_parent ?? null,
						listed_sources: all,
						properties: live.length > 0
							? Object.assign({}, ...used.map((source) => source.properties))
							: {},
					},
				]
			: [];
	});
}

/** An empty column list needs positive evidence from the database and its own sources. */
function provenNoLiveSources(database: NotionObject, listed: NotionObject): boolean {
	// A live source without columns says so itself.
	if (listed.listed_sources?.some((source) => (source.in_trash ?? source.archived) === false)) return true;
	if (!Array.isArray(database.data_sources) || !listed.listed_sources) return false;
	const sources = new Map(listed.listed_sources.map((source) => [source.id, source]));
	const seen = new Set<string>();
	return database.data_sources.every((entry: unknown) => {
		if (typeof entry !== "object" || entry === null || !("id" in entry) ||
			typeof entry.id !== "string" || !entry.id || seen.has(entry.id)) return false;
		seen.add(entry.id);
		const source = sources.get(entry.id);
		return source !== undefined && (source.in_trash ?? source.archived) === true &&
			source.in_trash !== false && source.archived !== false;
	}) && listed.listed_sources.every((source) =>
		(source.in_trash ?? source.archived) === true && source.in_trash !== false && source.archived !== false,
	);
}

/**
 * How one item that could not be read is reported. A refused sign-in and a
 * rate limit end the run: every item after it would fail the same way.
 */
function gapErrorOf(error: unknown): { class: string; httpStatus?: number } {
	const message = error instanceof Error ? error.message : String(error);
	if (message === "notion_auth_failed" || message === "notion_rate_limited") {
		throw error;
	}
	if (message === "notion_database_trash_status_unknown") {
		return { class: "database_trash_status_unknown" };
	}
	if (message === "notion_database_columns_unproven") {
		return { class: "database_columns_unproven" };
	}
	const http = /^notion_http_(\d+):/.exec(message);
	return http
		? { class: `notion_http_${http[1]}`, httpStatus: Number(http[1]) }
		: message === "notion_pagination_cycle"
			? { class: "block_pagination_cycle" }
			: { class: "block_read_failed" };
}

interface RunStreamArgs {
	fullRefresh: boolean;
	detailGaps: CollectContext["detailGaps"] | undefined;
	io: NotionIO;
	emit: (msg: EmittedMessage) => Promise<void>;
	emitRecord: (stream: string, data: Record<string, unknown>) => Promise<void>;
	itemNotRead?: ((item: ItemNotRead) => Promise<void>) | undefined;
	filter: NotionSearchFilter;
	isRecordSelected?:
		| ((stream: string, data: Record<string, unknown>) => boolean)
		| undefined;
	/**
	 * The app would drop the position beside a notice, and it does not replace
	 * the list in this sync. So a pause is said with a progress line and short
	 * counts.
	 */
	pausesWithoutNotice: boolean;
	progress: (message: string, extra?: ProgressExtra) => Promise<void>;
	state: Record<string, unknown>;
	streamName: string;
	token: string;
	toRecord: (o: NotionObject) => Record<string, unknown>;
}

const isRateLimit = (error: unknown): boolean =>
	error instanceof Error && error.message === "notion_rate_limited";

/** Returns "paused" when Notion's rate limit ended it after some progress. */
async function runStream(args: RunStreamArgs): Promise<"done" | "paused"> {
	const {
		fullRefresh,
		detailGaps,
		io,
		streamName,
		filter,
		isRecordSelected,
		toRecord,
		state,
		token,
		emit,
		emitRecord,
		itemNotRead,
		pausesWithoutNotice,
		progress,
	} = args;
	await progress(`Searching ${streamName}`, {
		stream: streamName,
		phase: "start",
	});
	// A search leaves the trash out unless it asks for it. An item trashed
	// between the two searches is in both; the later answer holds.
	const live = await searchAll(io, token, filter, progress, streamName);
	const trashed = await searchAll(
		io,
		token,
		{ ...filter, in_trash: true },
		progress,
		streamName,
	);
	const trashedIds = new Set(trashed.map((item) => item.id));
	const found = [
		...live.filter((item) => !trashedIds.has(item.id)),
		...trashed,
	];
	const items = streamName === "databases" ? groupByDatabase(found) : found;
	const streamState = state[streamName] as
		| { last_edited_time?: string; delivered_edits?: Record<string, string>; nonempty_bodies?: string[] }
		| undefined;
	const prior = streamState?.last_edited_time;
	const rawDelivered = streamState?.delivered_edits;
	const delivered = new Map(
		Object.entries(
			rawDelivered && typeof rawDelivered === "object" ? rawDelivered : {},
		),
	);
	const nextDelivered = new Map<string, string>();
	// Only a boolean fact per previously delivered page, never its text. A
	// position of an older version does not hold it: then each page it
	// delivered may have had text. An empty one costs one more read, once.
	const hadText = new Set(streamName !== "pages"
		? []
		: Array.isArray(streamState?.nonempty_bodies)
			? streamState.nonempty_bodies.filter((id) => typeof id === "string")
			: delivered.keys());
	const nextHadText = new Set<string>();
	const pageBodyState = () => streamName === "pages" ? { nonempty_bodies: [...nextHadText] } : {};
	// Each database costs a request, also an unchanged one. What was never
	// delivered goes first, so a rate limit cannot keep the end of the list away.
	if (streamName === "databases")
		items.sort(
			(a, b) => Number(delivered.has(a.id)) - Number(delivered.has(b.id)),
		);
	const visited = new Set<string>();
	// Rows this sync delivered. A pause before the first one is a failure:
	// there is nothing to go on from.
	let deliveredNow = 0;
	let latest = prior;
	const validEditTimes: string[] = [];
	let earliestRejected: string | undefined;
	// Rows this run objectively accounted for — emitted-and-valid, or correctly
	// suppressed as unchanged. NEVER aliased to `items.length`: the schema is
	// strict (title ≤ 4000 chars, url ≤ 4096, safe-text), so a real page CAN be
	// rejected, and a rejected page must not be claimed as covered just because
	// it was enumerated. Tallied from the same `validateRecord` verdict the
	// runtime's emitRecord applies.
	let covered = 0;
	// An item that an earlier sync noted as missing stays so in the app until
	// it is told that the item came.
	const foundAgain = async (id: string): Promise<void> => {
		for (const gap of detailGaps ?? []) {
			if (gap.stream !== streamName || String(gap.record_key) !== id) continue;
			await emit({
				type: "DETAIL_GAP_RECOVERED",
				reference_only: true,
				gap_id: gap.gap_id,
				...(gap.lease_id ? { lease_id: gap.lease_id } : {}),
				record_key: id,
				stream: streamName,
			});
		}
	};
	try {
		for (const listed of items) {
			let item = listed;
			let gapError: { class: string; httpStatus?: number } | undefined;
			if (streamName === "databases") {
				// A data source has a name, a link and dates of its own. Those of the
				// database, which the record holds, are only in the database.
				try {
					const database = (await io.read(
						`/databases/${encodeURIComponent(listed.id)}`,
						token,
						{ method: "GET" },
						progress,
						{ stream: streamName, phase: "database" },
					)) as NotionObject;
					const inTrash = database.in_trash ?? database.archived;
					if (
						database.object !== "database" ||
						database.id !== listed.id ||
						typeof inTrash !== "boolean" ||
						(typeof database.in_trash === "boolean" &&
							typeof database.archived === "boolean" &&
							database.in_trash !== database.archived)
					) {
						throw new Error("notion_database_trash_status_unknown");
					}
					if (!inTrash && Object.keys(listed.properties ?? {}).length === 0 &&
						!provenNoLiveSources(database, listed)) {
						throw new Error("notion_database_columns_unproven");
					}
					item = { ...database, properties: listed.properties ?? {} };
				} catch (error) {
					gapError = gapErrorOf(error);
				}
			}
			const record = toRecord(item);
			const selected = isRecordSelected?.(streamName, record) ?? true;
			// The stamp hashes the pre-hydration record (body_text: null), so it
			// changes exactly when the search-visible page — including
			// last_edited_time — changes. An unchanged page is suppressed below
			// with no block requests; a changed page re-reads its blocks.
			const stamp = item.last_edited_time
				? createHash("sha256").update(JSON.stringify(record)).digest("base64url")
				: undefined;
			let bodyNeedsRecheck = false;
			const unchanged = Boolean(
				!fullRefresh && selected && stamp && delivered.get(item.id) === stamp,
			);
			if (
				streamName === "pages" &&
				selected &&
				!unchanged &&
				record.archived !== true &&
				validateRecord(streamName, record).ok
			) {
				try {
					const body = await readPageTextWithConfirmation(io, token, item.id, progress, hadText.has(item.id));
					record.body_text = body.text;
					bodyNeedsRecheck = body.confirmedEmpty || recentEdit(item.last_edited_time, body.observedAt);
				} catch (error) {
					// One unreadable page: no row is emitted, because a row with no
					// text would replace whatever text a store already holds for the
					// page. The page is not covered and its stamp is not stored (so
					// the next run retries it), and the run continues.
					gapError = gapErrorOf(error);
				}
			}
			if (gapError) {
				if (streamName === "pages" && selected && hadText.has(item.id) && record.archived !== true) nextHadText.add(item.id);
				visited.add(item.id);
				// Like a rejected row, an unread page holds the watermark back.
				if (
					item.last_edited_time &&
					(!earliestRejected || item.last_edited_time < earliestRejected)
				) {
					earliestRejected = item.last_edited_time;
				}
				if (gapError.class === "database_columns_unproven" && itemNotRead) {
					await itemNotRead({
						stream: streamName,
						recordKey: item.id,
						reason: "temporary_unavailable",
						locator: { kind: "notion.database", database_id: item.id },
						message: "Could not confirm a Notion database's columns; previously saved columns are unchanged.",
						otherwise: { reason: "notion_database_columns_unproven", recovery_hint: { action: "retry_by_runtime", retryable: true } },
					});
					continue;
				}
				await emit(
					buildDetailGap({
						stream: streamName,
						recordKey: item.id,
						reason: "temporary_unavailable",
						locator:
							streamName === "databases"
								? { kind: "notion.database", database_id: item.id }
								: { kind: "notion.page_blocks", page_id: item.id },
						error: gapError,
					}),
				);
				continue;
			}
			visited.add(item.id);
			const valid = validateRecord(streamName, record).ok;
			if (valid) {
				covered += 1;
				// Tally the edit time before the unchanged early exit: a page
				// delivered earlier still moves the diagnostic watermark once an
				// older page it was waiting behind reads.
				if (item.last_edited_time) {
					validEditTimes.push(item.last_edited_time);
				}
				if (unchanged && stamp) {
					if (streamName === "pages" && selected && hadText.has(item.id) && record.archived !== true) nextHadText.add(item.id);
					nextDelivered.set(item.id, stamp);
					await foundAgain(item.id);
					continue;
				}
				if (selected && stamp) {
					deliveredNow += 1;
					if (!bodyNeedsRecheck) nextDelivered.set(item.id, stamp);
				}
			} else if (
				item.last_edited_time &&
				(!earliestRejected || item.last_edited_time < earliestRejected)
			) {
				earliestRejected = item.last_edited_time;
			}
			await emitRecord(streamName, record);
			if (valid && selected && streamName === "pages" && record.archived !== true &&
				typeof record.body_text === "string" && record.body_text.length > 0) {
				nextHadText.add(item.id);
			} else if (!valid && selected && streamName === "pages" && record.archived !== true && hadText.has(item.id)) {
				nextHadText.add(item.id);
			}
			if (valid && selected) await foundAgain(item.id);
		}
	} catch (error) {
		if (!isRateLimit(error) || deliveredNow === 0) throw error;
		// What this sync did not get to stays as an earlier one left it. After a
		// full refresh it counts as not delivered, so the next syncs read it again.
		if (!fullRefresh) {
			for (const [id, stamp] of delivered) {
				if (!visited.has(id)) nextDelivered.set(id, stamp);
			}
		}
		// The saved text of a page stays saved, also in a full refresh.
		for (const id of hadText) if (!visited.has(id)) nextHadText.add(id);
		await emit({
			type: "STATE",
			stream: streamName,
			cursor: {
				last_edited_time: prior ?? null,
				delivered_edits: Object.fromEntries(nextDelivered),
				...pageBodyState(),
			},
		});
		const message = `Notion asked for a pause, so a later sync reads the rest of your ${streamName}.`;
		if (pausesWithoutNotice) {
			await emit({ type: "PROGRESS", stream: streamName, message });
			// Always short: the item at which the pause came is listed and not
			// covered.
			await emit(
				buildDetailCoverageMessage({
					stream: streamName,
					stateStream: streamName,
					requiredKeys: [],
					hydratedKeys: [],
					considered: items.length,
					covered,
				}),
			);
			return "paused";
		}
		await emit(
			moreToCome({
				stream: streamName,
				reason: "notion_rate_limit_deferred",
				message,
				boundary: streamName,
				positionSaved: true,
				read: covered,
			}),
		);
		return "paused";
	}
	// Search order must not let a newer valid row leap over an older rejected
	// row. Suppression itself no longer relies on this diagnostic watermark.
	for (const edited of validEditTimes) {
		if (
			(!earliestRejected || edited < earliestRejected) &&
			(!latest || edited > latest)
		) {
			latest = edited;
		}
	}
	await progress(`Emitted ${streamName}`, {
		stream: streamName,
		phase: "emit",
		item_count: items.length,
		total_seen: items.length,
		cursor_present: Boolean(latest || prior),
	});
	// The search result is the complete enumeration boundary for this stream.
	// Emit measured full-scan evidence even when it is empty; record counts alone
	// cannot distinguish a verified empty workspace from missing coverage proof.
	//
	// `considered` is that boundary (`items.length`, measured at the enumeration
	// site); `covered` is the independently tallied count above, so a page the
	// schema rejected reads a real `partial` instead of being silently absorbed.
	// A page that could not be read is in `considered` only. It has no key here: the
	// server ends a sync whose gap is not a required key, and a required key that
	// is missing would cost the position of every other page.
	// `buildFullScanCoverageMessage` is deliberately NOT used: it forces
	// `covered === considered`, which cannot express a dropped page.
	//
	// Deletion-safe by construction: a page in the trash is listed by the
	// search of the trash, so a deletion stays inside the
	// boundary, is validated like any other row, and counts as covered. The
	// runtime turns it into a tombstone (`isTombstone`, below). An upstream
	// deletion is therefore a covered fact, never a coverage gap — which is what
	// keeps this proof from firing on PDPP's deliberate retention of records the
	// provider has since removed.
	await emit(
		buildDetailCoverageMessage({
			stream: streamName,
			stateStream: streamName,
			requiredKeys: [],
			hydratedKeys: [],
			considered: items.length,
			covered,
		}),
	);
	await emit({
		type: "STATE",
		stream: streamName,
		cursor: {
			last_edited_time: latest || prior || null,
			delivered_edits: Object.fromEntries(nextDelivered),
			...pageBodyState(),
		},
	});
	return "done";
}

export async function collectNotion({
	collectionMode,
	detailGaps,
	dropsPlaceBesideNotice,
	state,
	requested,
	credentials,
	emit,
	emitRecord,
	progress,
	replacesLists,
	itemNotRead,
	isRecordSelected,
}: CollectContext, io: NotionIO): Promise<void> {
	const token = credentials.NOTION_API_TOKEN;
	if (!token) {
		throw new Error("notion_auth_failed");
	}

	// An app that replaces its lists needs the notice: without it, a full
	// refresh that stopped part way would take the unread items away.
	const pausesWithoutNotice =
		dropsPlaceBesideNotice === true && replacesLists !== true;
	const fullRefresh = collectionMode === "full_refresh";
	let pages: "done" | "paused" | "not asked" = "not asked";
	if (requested.has("pages")) {
		pages = await runStream({
			fullRefresh,
			detailGaps,
			io,
			streamName: "pages",
			filter: { property: "object", value: "page" },
			isRecordSelected,
			toRecord: toPageRecord,
			state,
			token,
			emit,
			emitRecord,
			pausesWithoutNotice,
			progress,
		});
	}
	if (!requested.has("databases")) return;

	const databasesWait = async (): Promise<void> => {
		const message = "Notion asked for a pause, so a later sync reads your databases.";
		const place = state.databases as { last_edited_time?: string | null } | undefined;
		if ((fullRefresh && place) || (collectionMode === undefined && !place)) {
			// The next sync would pass over these databases as unchanged. A plain
			// notice would make the app keep that older place. The phone gives a
			// refresh neither a mode nor a place, so it looks like a first sync;
			// for a real first sync the empty place changes nothing.
			await emit({
				type: "STATE",
				stream: "databases",
				cursor: { last_edited_time: place?.last_edited_time ?? null, delivered_edits: {} },
			});
			await emit(
				moreToCome({
					stream: "databases",
					reason: "notion_rate_limit_deferred",
					message,
					boundary: "databases",
					positionSaved: true,
					read: 0,
				}),
			);
			return;
		}
		await emit({
			type: "SKIP_RESULT",
			stream: "databases",
			reason: "notion_rate_limited",
			message,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	};
	if (pages === "paused") {
		// Asking on would fail the sync, and with it the place of the pages.
		await databasesWait();
		return;
	}
	try {
		await runStream({
			fullRefresh,
			detailGaps,
			io,
			streamName: "databases",
			filter: { property: "object", value: "data_source" },
			isRecordSelected,
			toRecord: toDatabaseRecord,
			state,
			token,
			emit,
			emitRecord,
			itemNotRead,
			pausesWithoutNotice,
			progress,
		});
	} catch (error) {
		// The pages came to their end. A failed sync would lose their place, and
		// the databases have no new one to lose. A pause before anything was read
		// is still an error.
		if (pages !== "done" || !isRateLimit(error)) throw error;
		await databasesWait();
	}
}
