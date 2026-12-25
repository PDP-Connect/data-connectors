// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The Facebook collection walk, separated from the page so it can be tested
 * against recorded responses. `index.ts` supplies the page-backed services.
 *
 * Each list stream follows the same plan:
 *   1. open the page the web app itself shows that list on;
 *   2. take the first page of the list from the page's server-rendered
 *      payloads, when it is there;
 *   3. if the list goes on, find the list's query: from the page's own
 *      request for it (scrolling, as a person would, if the page has not
 *      asked yet), else from the page's loaded query modules. A query that
 *      cannot be found fails the stream as `facebook_query_outdated`;
 *   4. page with the source's cursor until `has_next_page` is false.
 *
 * A list is complete only on the source's own end signal, or once every
 * requested resource was read. A missing end signal, a repeated cursor, or
 * a page that adds nothing new fails the stream and writes no STATE. Each
 * run reads at most `PAGES_PER_RUN` pages of a list; a list that goes on
 * past that budget is left incomplete with a checkpoint in STATE (the
 * anchored next cursor plus the newest item id, bound to the account and
 * the grant's scope), so the next run reads the new head first, until it
 * meets the saved newest id, then continues the tail from the saved
 * cursor. Progress is made on every run, so a very long list is copied
 * over several runs instead of being cut off at the same point each time.
 *
 * A bounded grant narrows the walk at the source only where the source
 * itself can carry the bound:
 *   - `until` (posts): the timeline query's own `beforeTime`/`afterTime` date
 *     variables carry the window, widened by a day on each side, and only when
 *     the query declares them. A bounded walk that brings no item at all, or
 *     fails, is not trusted: the plain walk runs instead;
 *   - `resources`: a walk ends once every requested id was read.
 * The runtime still drops every record outside the grant; these only stop
 * reading what it would drop. A checkpoint is bound to its scope, so a
 * narrow run never shortens a later wide one: a checkpoint whose account
 * or scope does not match this run is ignored and the list is read from
 * the head. An old `{}` STATE carries no checkpoint and also reads from
 * the head.
 */

import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildFullScanCoverageMessage,
	itemNotRead,
	type ItemNotRead,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	ACTIVITY_CATEGORIES,
	ACTIVITY_OPERATION,
	type ActivityKind,
	assertHttpOk,
	assertNoEnvelopeFailure,
	assertReadOnlyOperation,
	buildProfileRecord,
	buildVariables,
	type CapturedOperation,
	type ConnectionMatcher,
	ERROR_CLASSES,
	erroredItemCount,
	extractPreloadedPayloads,
	extractProfileIntro,
	extractViewer,
	FB_ORIGIN,
	type FoundConnection,
	FRIENDS_OPERATION,
	facebookError,
	friendRecordKey,
	friendshipStatus,
	GROUPS_OPERATION,
	groupRecordKey,
	isNumericId,
	isRunEndingError,
	isValidDocId,
	type JsonRecord,
	type MergedPayload,
	missingConnectionError,
	newTextCounter,
	nodeOf,
	type OperationSpec,
	POSTS_OPERATION,
	parseActivityNode,
	parseFriendNode,
	parseGraphqlText,
	parseGroupNode,
	parsePostNode,
	pickConnection,
	pickPreloadedConnection,
	postIdKey,
	postAuthorId,
	postRecordKey,
	type TextCounter,
	type Viewer,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

// ─── Pacing and bounds ──────────────────────────────────────────────────

/** Pause before every query the connector sends: a random time in this range. */
export const REQUEST_DELAY_MS: readonly [number, number] = [2000, 4500];
/** Pause before opening each page. */
export const NAVIGATION_DELAY_MS: readonly [number, number] = [3000, 6000];
/** Pause after each scroll that waits for the page to ask for the next part of a list. */
export const SCROLL_WAIT_MS: readonly [number, number] = [2500, 4000];
export const SCROLL_ATTEMPTS = 4;

/**
 * Pages of one list read in one run. A page count, not a wall-clock guess:
 * with the pause before each query a run's paging stays bounded, and a
 * longer list resumes from its checkpoint on the next run instead of
 * starting over. This is not a cap on the list: every run makes progress
 * and the list is reported incomplete until the source ends.
 */
export const PAGES_PER_RUN = 40;

/** Slack added on each side of a time bound sent in the source's own date variables. */
export const PUSHED_BOUND_SLACK_SECONDS = 86_400;

const SOURCE = "facebook";

// ─── Services the page provides ─────────────────────────────────────────

export interface PageSnapshot {
	/** Where the page landed after redirects. */
	landedUrl: string;
	/** `<script type="application/json">` texts holding Relay payloads, secrets removed. */
	scripts: string[];
}

export interface ModuleOperation {
	docId: string | null;
	provided: JsonRecord;
}

export type PageGraphqlResult =
	| { kind: "signed_out" }
	| {
			contentType: string | null;
			kind: "response";
			/** The `cf-mitigated` header: set when a bot check answered instead of Facebook. */
			mitigated: string | null;
			status: number;
			text: string;
			url: string;
	  };

export interface GraphqlCall {
	asbdId: string | null;
	docId: string;
	friendlyName: string;
	variables: string;
}

export interface FacebookServices {
	graphql: (call: GraphqlCall) => Promise<PageGraphqlResult>;
	/** Navigate and read the page. Forgets requests captured on the previous page. */
	open: (url: string) => Promise<PageSnapshot>;
	random: () => number;
	resolveModule: (friendlyName: string) => Promise<ModuleOperation>;
	scroll: () => Promise<void>;
	sleep: (ms: number) => Promise<void>;
	/** The latest of the page's own requests for this operation, if it made one. */
	takeCaptured: (spec: OperationSpec) => CapturedOperation | null;
	/** False where the host cannot see the page's own requests (PageShim); then no scrolling for one. */
	observesRequests: boolean;
	/** Run `tick` every `ms` until the returned stop function is called. */
	every: (ms: number, tick: () => void) => () => void;
}

// ─── Bounded waits ──────────────────────────────────────────────────────

/** The longest any one page action may take. Past it the action fails as `facebook_page_timeout`. */
export interface PageDeadlines {
	graphql: number;
	open: number;
	resolveModule: number;
	scroll: number;
}

export const PAGE_DEADLINES: PageDeadlines = {
	open: 30_000,
	graphql: 30_000,
	resolveModule: 10_000,
	scroll: 10_000,
};

/** While collecting, a PROGRESS goes out at least this often, so the host never sees a silent run. */
export const HEARTBEAT_MS = 20_000;

export function withDeadline<T>(
	work: Promise<T>,
	ms: number,
	what: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() =>
				reject(
					facebookError(
						ERROR_CLASSES.timeout,
						`${what} took longer than ${ms} ms`,
					),
				),
			ms,
		);
	});
	return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

/** The same services, with every page action bounded. */
export function boundServices(
	services: FacebookServices,
	deadlines: PageDeadlines,
): FacebookServices {
	return {
		...services,
		open: (url) =>
			withDeadline(
				services.open(url),
				deadlines.open,
				"opening a Facebook page",
			),
		graphql: (call) =>
			withDeadline(
				services.graphql(call),
				deadlines.graphql,
				`the ${call.friendlyName} query`,
			),
		resolveModule: (name) =>
			withDeadline(
				services.resolveModule(name),
				deadlines.resolveModule,
				"looking up a query in the page",
			),
		scroll: () =>
			withDeadline(services.scroll(), deadlines.scroll, "scrolling the page"),
	};
}

export type CollectorContext = Pick<
	BrowserCollectContext,
	| "collectionMode"
	| "emit"
	| "emitRecord"
	| "isRecordSelected"
	| "itemNotRead"
	| "progress"
	| "reportStreamFailure"
	| "requested"
	| "state"
>;

function pause(
	services: FacebookServices,
	range: readonly [number, number],
): Promise<void> {
	const [min, max] = range;
	return services.sleep(Math.round(min + services.random() * (max - min)));
}

// ─── One query page ─────────────────────────────────────────────────────

interface ResolvedOperation {
	asbdId: string | null;
	docId: string;
	friendlyName: string;
	provided: JsonRecord;
	template: JsonRecord | null;
}

async function requestPage(
	services: FacebookServices,
	operation: ResolvedOperation,
	variables: JsonRecord,
): Promise<MergedPayload> {
	assertReadOnlyOperation(operation.friendlyName);
	const result = await services.graphql({
		friendlyName: operation.friendlyName,
		docId: operation.docId,
		variables: JSON.stringify(variables),
		asbdId: operation.asbdId,
	});
	if (result.kind === "signed_out")
		throw facebookError(ERROR_CLASSES.auth, "the page is signed out");
	assertHttpOk(result);
	const payload = parseGraphqlText(result.text);
	assertNoEnvelopeFailure(payload, operation.friendlyName);
	return payload;
}

const PROVIDED_PREFIX = "__relay_internal__pv__";

function providedOnly(provided: JsonRecord): JsonRecord {
	return Object.fromEntries(
		Object.entries(provided).filter(([key]) => key.startsWith(PROVIDED_PREFIX)),
	);
}

async function awaitCapture(
	services: FacebookServices,
	spec: OperationSpec,
): Promise<CapturedOperation | null> {
	if (!services.observesRequests) return null;
	let captured = services.takeCaptured(spec);
	for (let attempt = 0; !captured && attempt < SCROLL_ATTEMPTS; attempt += 1) {
		await services.scroll();
		await pause(services, SCROLL_WAIT_MS);
		captured = services.takeCaptured(spec);
	}
	return captured;
}

/** Find the list's query: the page's own request first, then its loaded modules. */
async function resolveOperation(
	services: FacebookServices,
	spec: OperationSpec,
	stream: string,
): Promise<ResolvedOperation> {
	const captured = await awaitCapture(services, spec);
	if (captured) {
		assertReadOnlyOperation(captured.friendlyName);
		return { ...captured, provided: {}, template: captured.variables };
	}
	if (typeof spec.friendlyName !== "string") {
		throw facebookError(
			ERROR_CLASSES.outdated,
			`the page did not reveal the query for ${stream}`,
		);
	}
	assertReadOnlyOperation(spec.friendlyName);
	let module: ModuleOperation;
	try {
		module = await services.resolveModule(spec.friendlyName);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!message.startsWith(ERROR_CLASSES.timeout)) throw error;
		throw facebookError(
			ERROR_CLASSES.outdated,
			`${spec.friendlyName} could not be found in the page in time`,
		);
	}
	if (!isValidDocId(module.docId)) {
		throw facebookError(
			ERROR_CLASSES.outdated,
			`${spec.friendlyName} is not loaded by the page any more`,
		);
	}
	return {
		friendlyName: spec.friendlyName,
		docId: module.docId,
		provided: providedOnly(module.provided),
		template: null,
		asbdId: null,
	};
}

// ─── The list walk ──────────────────────────────────────────────────────

interface Checkpoint {
	nextCursor: string;
	newestId: string | null;
	unread: number;
	headUnread: number;
}

interface WalkPlan {
	/** Raw STATE cursor saved by an earlier run, if any. */
	checkpoint?: unknown;
	/** Pages this run may read; defaults to PAGES_PER_RUN. */
	pagesPerRun?: number | undefined;
	/** Identity of this walk's grant, binding a checkpoint to its scope. */
	scopeKey: string;
	/** Skip the server-rendered first page and start at the query's own first page. */
	fromQuery?: boolean;
	/** Variables set only when the query declares them (the source's date filters). */
	ifDeclared?: JsonRecord;
	/** Variables this stream always sets (for example the activity category). */
	overrides: JsonRecord;
	snapshot: PageSnapshot;
	spec: OperationSpec;
	stream: string;
	viewerId: string;
	/** Handle one page of edges. The walk itself decides when the list ended. */
	onEdges: (edges: unknown[]) => Promise<PageRead>;
	/** Asked after each page: true when the grant's window or resources are fully read. */
	stopAfterPage?: () => boolean;
	/** True for an edge the grant's resources leave out: it is not read, so its errors do not count. */
	skipsEdge?: (edge: unknown) => boolean;
}
interface PageRead {
	read: number;
	unread: number[];
	faults: number;
}

interface WalkState {
	cursor: string | null;
	/** Edges the walk was given, on every page. */
	edges: number;
	ownerId: string | null;
	seenCursors: Set<string>;
	seenKeys: Set<string>;
}

/** New item ids on this page, by the id the record is emitted under. */
function addKeys(
	spec: OperationSpec,
	state: WalkState,
	edges: readonly unknown[],
): number {
	let added = 0;
	for (const edge of edges) {
		const key = spec.itemKey(edge);
		if (key !== null && !state.seenKeys.has(key)) {
			state.seenKeys.add(key);
			added += 1;
		}
	}
	return added;
}

/**
 * Decide, from one page's `page_info`, whether the list ended or goes on.
 * Only the source's own `has_next_page: false` ends it. A page that says
 * more follows but repeats a cursor or brings no new item cannot be trusted.
 */
function nextCursor(
	plan: WalkPlan,
	state: WalkState,
	connection: FoundConnection,
	added: number,
	restartedFromTop: boolean,
): string | "end" {
	const info = connection.pageInfo;
	if (!info || info.hasNextPage === null) {
		throw facebookError(
			ERROR_CLASSES.incomplete,
			`${plan.stream}: a page came without an end signal`,
		);
	}
	if (!info.hasNextPage) return "end";
	if (!info.endCursor || state.seenCursors.has(info.endCursor)) {
		throw facebookError(
			ERROR_CLASSES.incomplete,
			`${plan.stream}: the list repeated its cursor`,
		);
	}
	// A walk that had to restart from the top re-reads the preloaded first page once; that is expected.
	const rereadFirstPage = restartedFromTop && connection.edges.length > 0;
	if (added === 0 && !rereadFirstPage) {
		throw facebookError(
			ERROR_CLASSES.incomplete,
			`${plan.stream}: a page said more follows but added nothing new`,
		);
	}
	state.seenCursors.add(info.endCursor);
	return info.endCursor;
}

/** Fails the walk when Facebook reported errors on fields the records are built from. */
function assertItemsReadable(
	plan: WalkPlan,
	payload: MergedPayload,
	connection: FoundConnection,
): void {
	if (payload.errors.length === 0) return;
	const errored = erroredItemCount(
		payload.errors,
		connection,
		plan.spec.readPaths,
		(index) => plan.skipsEdge?.(connection.edges[index]) ?? false,
	);
	if (errored > 0) {
		throw facebookError(
			ERROR_CLASSES.incomplete,
			`${plan.stream}: Facebook reported errors on ${errored} item(s) of a page`,
		);
	}
	connectorDiagnostic(SOURCE, "graphql_field_errors", {
		stream: plan.stream,
		count: payload.errors.length,
	});
}

/**
 * Later pages are the same list only when they are provably that list (see
 * `OperationSpec.continuation`): the same owner id, the same full path for
 * an ownerless list, or a uniquely named key. Contents are not judged, so an
 * empty last page carrying the end signal is still recognised; an unrelated
 * list that merely shares a key is not.
 */
function samePagesMatcher(
	plan: WalkPlan,
	first: FoundConnection | null,
): ConnectionMatcher {
	if (first === null) return plan.spec.match;
	const samePath = (path: readonly (string | number)[]): boolean =>
		path.length === first.path.length &&
		path.every((step, index) => step === first.path[index]);
	return (key, connection, context) => {
		if (key !== first.key) return false;
		const ownerMatches =
			first.ownerId !== null && context.ancestors.at(-1)?.id === first.ownerId;
		switch (plan.spec.continuation) {
			case "owner":
				return ownerMatches;
			case "path":
				return (
					ownerMatches || (first.ownerId === null && samePath(context.path))
				);
			default:
				return ownerMatches || plan.spec.match(key, connection, context);
		}
	};
}

/** A saved checkpoint, only when it belongs to this account and scope. */
function readCheckpoint(plan: WalkPlan): Checkpoint | null {
	const raw = plan.checkpoint;
	if (!raw || typeof raw !== "object") return null;
	const saved = raw as Record<string, unknown>;
	if (
		saved.v !== 1 ||
		saved.incomplete !== true ||
		saved.account !== plan.viewerId ||
		saved.scope !== plan.scopeKey ||
		typeof saved.next_cursor !== "string" ||
		saved.next_cursor.length === 0 ||
		(saved.unread_in_walk !== undefined &&
			(typeof saved.unread_in_walk !== "number" ||
				!Number.isSafeInteger(saved.unread_in_walk) || saved.unread_in_walk < 0)) ||
		(saved.newest_id !== null && typeof saved.newest_id !== "string")
	)
		return null;
	return {
		nextCursor: saved.next_cursor,
		newestId: saved.newest_id as string | null,
		unread: typeof saved.unread_in_walk === "number" && Number.isSafeInteger(saved.unread_in_walk) && saved.unread_in_walk >= 0 ? saved.unread_in_walk : 0,
		headUnread: typeof saved.head_unread === "number" && Number.isSafeInteger(saved.head_unread) && saved.head_unread >= 0 ? saved.head_unread : (typeof saved.unread_in_walk === "number" ? saved.unread_in_walk : 0),
	};
}

export interface WalkResult {
	/** STATE cursor to emit: `{}` when complete, else the checkpoint. */
	cursor: Record<string, unknown>;
	edges: number;
	read: number;
	/** True only on the source's end signal or a fully read grant. */
	complete: boolean;
	/** This invocation did not skip a prefix read in an earlier run. */
	fullScan: boolean;
	/** An unfinished walk's checkpoint is not the one it was given. */
	moved?: boolean;
}

/**
 * Walk one list within this run's page budget. With a checkpoint, the new
 * head is read first until it meets the saved newest id, then the tail
 * continues from the saved anchored cursor. Running out of budget leaves
 * the stream incomplete with a fresh checkpoint; only the source's end
 * signal (or a fully read grant) completes it.
 */
export async function walkList(
	services: FacebookServices,
	plan: WalkPlan,
): Promise<WalkResult> {
	const budget = plan.pagesPerRun ?? PAGES_PER_RUN;
	const saved = readCheckpoint(plan);
	const preloaded = plan.fromQuery
		? null
		: pickPreloadedConnection(
				extractPreloadedPayloads(plan.snapshot.scripts),
				plan.spec.match,
				plan.spec.prefer,
			);
	const first = preloaded?.connection ?? null;
	const state: WalkState = {
		cursor: null,
		edges: 0,
		ownerId: first?.ownerId ?? null,
		seenCursors: new Set(),
		seenKeys: new Set(),
	};
	let pagesUsed = 0;
	let newestId: string | null = null;
	let unread = 0;
	let observedUnread = 0, read = 0, headUnread = 0, newPrefixUnread = 0;
	const unreadByCursor = new Map<string | null, number>();
	// With no checkpoint there is no tail to resume: the head is the walk.
	let metSaved = saved === null;
	let phase = "head" as "head" | "tail" | "restart";
	let tailCursorPending = false;
	let skippedPriorPrefix = false;

	const checkpointCursor = (
		nextCursor: string,
		newest: string | null,
	): Record<string, unknown> => ({
		v: 1,
		account: plan.viewerId,
		scope: plan.scopeKey,
		next_cursor: nextCursor,
		newest_id: newest,
		incomplete: true,
		...(unread > 0 ? { unread_in_walk: unread } : {}),
		...(unread > 0 ? { head_unread: headUnread } : {}),
	});
	const incomplete = (nextCursor: string): WalkResult => {
		// If the old head anchor is beyond this budget or gone, the newly
		// read contiguous prefix is the safe frontier. Do not walk it over
		// and over or treat the old tail cursor as proof of the gap.
		const cursor = checkpointCursor(nextCursor, newestId);
		connectorDiagnostic(SOURCE, "list_incomplete", {
			stream: plan.stream,
			pages: pagesUsed,
		});
		return {
			edges: state.edges,
			read,
			complete: false,
			fullScan: false,
			cursor,
			moved: nextCursor !== saved?.nextCursor,
		};
	};
	const complete = (): WalkResult => ({
		edges: state.edges,
		read,
		complete: unread === 0,
		cursor: unread > 0 ? { incomplete: true, round_ended: true, unread_in_walk: unread } : {},
		fullScan: unread === 0 && !skippedPriorPrefix,
	});
	/** Count only records stored in this run; keep unread observations from a repeated page once. */
	const countPage = async (edges: unknown[]): Promise<void> => {
		const result = await plan.onEdges(edges);
		if (pagesUsed === 1 && edges.length > 0 && result.faults === edges.length)
			throw facebookError(ERROR_CLASSES.shape, `${plan.stream}: the first page could not be read`);
		read += result.read;
		const old = unreadByCursor.get(state.cursor) ?? 0;
		const added = Math.max(0, result.unread.length - old);
		unreadByCursor.set(state.cursor, Math.max(old, result.unread.length));
		observedUnread += added;
		unread += added;
		if (phase === "head" && pagesUsed === 1) {
			const firstKey = edges.findIndex(edge => plan.spec.itemKey(edge) !== null);
			headUnread = result.unread.filter(index => firstKey < 0 || index < firstKey).length;
		}
		if (phase === "head" && saved && !metSaved) {
			const anchor = edges.findIndex(edge => plan.spec.itemKey(edge) === saved.newestId);
			newPrefixUnread += result.unread.filter(index => anchor < 0 || index < anchor).length;
		}
	};

	/** Handle one page; returns a result when the walk ends on it. */
	const handlePage = async (
		connection: FoundConnection,
		restartedFromTop: boolean,
	): Promise<WalkResult | null> => {
		pagesUsed += 1;
		if (newestId === null && phase === "head") {
			for (const edge of connection.edges) {
				const key = plan.spec.itemKey(edge);
				if (key !== null) {
					newestId = key;
					break;
				}
			}
		}
		const added = addKeys(plan.spec, state, connection.edges);
		state.edges += connection.edges.length;
		await countPage(connection.edges);
		if (plan.stopAfterPage?.()) return complete();
		if (
			phase === "head" &&
			saved &&
			!metSaved &&
			saved.newestId !== null &&
			state.seenKeys.has(saved.newestId)
		)
			metSaved = true;
		const next = nextCursor(plan, state, connection, added, restartedFromTop);
		if (next === "end") return complete();
		if (phase === "head" && saved && metSaved) {
			// The head is caught up; continue the tail from the saved cursor
			// rather than re-reading everything between here and there.
			phase = "tail";
			// The prefix before the previous head is new, except its prior unnamed leading items.
			unread = Math.max(unread, saved.unread + Math.max(0, newPrefixUnread - saved.headUnread));
			tailCursorPending = true;
			state.cursor = saved.nextCursor;
			state.seenCursors = new Set([saved.nextCursor]);
			if (pagesUsed >= budget) return incomplete(saved.nextCursor);
			return null;
		}
		state.cursor = next;
		if (pagesUsed >= budget) return incomplete(next);
		return null;
	};

	if (preloaded && first) {
		assertItemsReadable(plan, preloaded.payload, first);
		// The preloaded page's own end signal is trusted only as before: a
		// missing signal on it is not an error, the query walk proves the end.
		if (first.pageInfo?.hasNextPage === false) {
			pagesUsed += 1;
			addKeys(plan.spec, state, first.edges);
			state.edges += first.edges.length;
			await countPage(first.edges);
			return complete();
		}
		const done = await handlePage(first, false).catch((error: unknown) => {
			// A preloaded page without page_info cannot go through nextCursor;
			// fall through to the query walk from the top, as before.
			if (
				error instanceof Error &&
				(error.message.includes("without an end signal") ||
					error.message.includes("repeated its cursor")) &&
				!first.pageInfo?.endCursor
			)
				return null;
			throw error;
		});
		if (done) return done;
		if (!first.pageInfo?.endCursor && phase === "head" && !metSaved) {
			// Re-read from the query's first page; seenKeys makes that page a
			// known re-read rather than a page that adds nothing new.
			state.cursor = null;
		}
		if (pagesUsed >= budget && state.cursor) return incomplete(state.cursor);
	}

	const operation = await resolveOperation(services, plan.spec, plan.stream);
	const match = samePagesMatcher(plan, first);
	for (let page = 0; ; page += 1) {
		if (pagesUsed >= budget && state.cursor) return incomplete(state.cursor);
		await pause(services, REQUEST_DELAY_MS);
		const variables = buildVariables({
			cursor: state.cursor,
			defaults: plan.spec.defaults({
				ownerId: state.ownerId,
				viewerId: plan.viewerId,
			}),
			overrides: plan.overrides,
			ifDeclared: plan.ifDeclared,
			provided: operation.provided,
			template: operation.template,
		});
		let payload: MergedPayload;
		let connection: FoundConnection | null;
		try {
			payload = await requestPage(services, operation, variables);
			connection = pickConnection(payload.data, match, plan.spec.prefer);
			// An error-only reply to a saved cursor is a rejected cursor.
			if (!connection && phase === "tail" && tailCursorPending)
				throw missingConnectionError(payload, operation.friendlyName);
		} catch (error) {
			if (phase === "tail" && tailCursorPending && !isRunEndingError(error)) {
				// Facebook rejected the saved cursor (it can expire between
				// runs): restart the tail walk from the head within the
				// remaining budget, keeping the newest id and everything
				// already saved; records re-read on the way down are handled
				// once by the caller's seen set.
				phase = "restart";
				tailCursorPending = false;
				state.cursor = null;
				state.seenCursors = new Set();
				state.seenKeys = new Set();
				unread = observedUnread;
				connectorDiagnostic(SOURCE, "checkpoint_cursor_rejected", {
					stream: plan.stream,
				});
				continue;
			}
			throw error;
		}
		skippedPriorPrefix ||= tailCursorPending;
		tailCursorPending = false;
		if (!connection)
			throw missingConnectionError(payload, operation.friendlyName);
		assertItemsReadable(plan, payload, connection);
		const restartedFromTop =
			phase === "restart" ||
			(page === 0 && state.cursor === null && state.seenKeys.size > 0);
		const done = await handlePage(connection, restartedFromTop);
		if (done) return done;
	}
}

// ─── Streams ────────────────────────────────────────────────────────────

interface StreamRun {
	ctx: CollectorContext;
	pagesPerRun?: number | undefined;
	services: FacebookServices;
	snapshot: PageSnapshot;
	viewer: Viewer;
}

function reportText(stream: string, counter: TextCounter): void {
	if (counter.truncated > 0) {
		connectorDiagnostic(SOURCE, "text_truncated", {
			stream,
			truncated: counter.truncated,
		});
	}
}

/** True the first time an item id is met in this walk; a re-read page or a repeated item is handled once. */
function firstSeen(handled: Set<string>, key: string | null): boolean {
	if (key === null) return true;
	if (handled.has(key)) return false;
	handled.add(key);
	return true;
}

// ─── The grant's window and resources ───────────────────────────────────

interface StreamGrant {
	fields: readonly string[] | null;
	/** Requested record ids, or null for every record. */
	resources: ReadonlySet<string> | null;
	sinceSeconds: number | null;
	untilSeconds: number | null;
}

function boundSeconds(value: string | undefined): number | null {
	if (value === undefined) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms / 1000 : null;
}

/** The scope a checkpoint is bound to: stream, resources, window, overrides. */
function scopeKey(
	stream: string,
	grant: StreamGrant,
	extra: JsonRecord,
): string {
	return JSON.stringify([
		stream,
		grant.resources ? [...grant.resources].sort() : null,
		grant.fields,
		grant.sinceSeconds,
		grant.untilSeconds,
		extra,
	]);
}

function streamGrant(ctx: CollectorContext, stream: string): StreamGrant {
	const scope = ctx.requested.get(stream);
	const resources = scope?.resources;
	return {
		fields: Array.isArray(scope?.fields)
			? [...scope.fields].map(String).sort()
			: null,
		resources:
			Array.isArray(resources) && resources.length > 0
				? new Set(resources.map(String))
				: null,
		sinceSeconds: boundSeconds(scope?.time_range?.since),
		untilSeconds: boundSeconds(scope?.time_range?.until),
	};
}

/**
 * Decides when a walk has read all of a grant's requested resources. Time
 * bounds never end a walk early: ordering is not guaranteed, so stopping
 * after older items could skip in-window history and still report complete.
 * The runtime drops records outside the grant.
 */
class GrantStop {
	private readonly grant: StreamGrant;
	private readonly keyOf: (edge: unknown) => string | null;
	private readonly pending: Set<string> | null;

	/** `keyOf` gives an edge's record id when the raw edge proves it, else null. */
	constructor(grant: StreamGrant, keyOf: (edge: unknown) => string | null) {
		this.grant = grant;
		this.keyOf = keyOf;
		this.pending = grant.resources ? new Set(grant.resources) : null;
	}

	/**
	 * True for an edge the grant's resources leave out, by its raw id: it is
	 * not parsed, so an unrequested item cannot fail the stream.
	 */
	skips(edge: unknown): boolean {
		if (this.pending === null || this.grant.resources === null) return false;
		const key = this.keyOf(edge);
		return key !== null && !this.grant.resources.has(key);
	}

	/** True once every requested id was met; the rest of the page need not be read. */
	allMet(): boolean {
		return this.pending !== null && this.pending.size === 0;
	}

	met(id: string): void {
		this.pending?.delete(id);
	}

	done(): boolean {
		return this.pending !== null && this.pending.size === 0;
	}
}

/** Counts records the runtime would drop for their shape: such a stream is not complete. */
async function emitChecked(
	ctx: CollectorContext,
	stream: string,
	record: Record<string, unknown>,
): Promise<boolean> {
	const selected = ctx.isRecordSelected?.(stream, record) ?? true;
	const valid = !selected || validateRecord(stream, record).ok;
	await ctx.emitRecord(stream, record);
	return valid;
}

/** An item key that is a numeric id (the record id of posts, friends and groups), else null. */
function numericKey(
	itemKey: (edge: unknown) => string | null,
): (edge: unknown) => string | null {
	return (edge) => {
		const key = itemKey(edge);
		return isNumericId(key) ? key : null;
	};
}

function rejectedError(stream: string, rejected: number): Error {
	return facebookError(
		ERROR_CLASSES.shape,
		`${stream}: ${rejected} record(s) did not match the stream's schema and were not saved`,
	);
}

/** One reader for all lists. Invalid items are debt, never emitted records. */
function listReader(ctx: CollectorContext, stream: string, emitted = new Set<string>()) {
	const seen = new Set<string>();
	const debts = new Map<string, ItemNotRead>();
	const refused = new Set<string>();
	return {
		seen,
		async item(record: { id: string } | null, key: string | null, stop: GrantStop): Promise<"read" | "unread" | "ignored" | "duplicate_unread"> {
			if (record && ctx.isRecordSelected?.(stream, { ...record }) === false) {
				stop.met(record.id);
				return "ignored";
			}
			const id = record?.id ?? key;
			if (!record || !validateRecord(stream, { ...record }).ok) {
				if (id !== null) {
					if (seen.has(id)) return "ignored";
					if (refused.has(id)) return "duplicate_unread";
					refused.add(id);
					debts.set(id, {
						stream, recordKey: id, reason: "connector_transform_failed",
						message: record ? "A Facebook list item could not be stored." : "A Facebook list item could not be read; its date may be unknown.",
						otherwise: { reason: "shape_check_failed", recovery_hint: { action: "retry_by_runtime", retryable: true } },
					});
				}
				return "unread";
			}
			stop.met(record.id);
			if (!firstSeen(seen, record.id)) return "ignored";
			debts.delete(record.id);
			if (!firstSeen(emitted, record.id)) return "ignored";
			await ctx.emitRecord(stream, { ...record });
			return "read";
		},
		async report() {
			for (const debt of debts.values()) {
				if (ctx.itemNotRead) await ctx.itemNotRead(debt);
				else await ctx.emit(itemNotRead(debt, new Set()));
			}
		},
	};
}

/** A bounded page walk remains incomplete while the next cursor is usable. */
async function emitListState(
	ctx: CollectorContext,
	stream: string,
	{ cursor, read, moved }: Pick<WalkResult, "cursor" | "read" | "moved">,
): Promise<void> {
	if (cursor.incomplete === true && cursor.round_ended !== true) {
		const reason = "facebook_list_deferred";
		const message =
			"I saved part of this Facebook list and will pick up where I left off.";
		// The app drops the position of a list whose skip does not say that the
		// next sync goes on from it. That is true only when the place moved.
		await ctx.emit(
			moved
				? moreToCome({
						stream,
						reason,
						message,
						boundary: stream,
						positionSaved: true,
						read,
					})
				: {
						type: "SKIP_RESULT",
						stream,
						reason,
						message,
						recovery_hint: { action: "retry_by_runtime", retryable: true },
					},
		);
	} else if (typeof cursor.unread_in_walk === "number" && cursor.unread_in_walk > 0) {
		await ctx.progress(`At least ${cursor.unread_in_walk} items in this Facebook list could not be read. The next full round starts at the top.`, { stream });
	}
	await ctx.emit({ type: "STATE", stream, cursor });
}

async function collectProfile(run: StreamRun): Promise<void> {
	const counter = newTextCounter();
	const intro = extractProfileIntro(
		extractPreloadedPayloads(run.snapshot.scripts),
		counter,
	);
	if (intro === null) {
		// The intro (bio, "lives in", "works at") was not in the page, so it was
		// not read; emitting nulls would say the person filled in nothing.
		throw facebookError(
			ERROR_CLASSES.shape,
			"profile: the page did not include the intro card, so the bio and intro could not be read",
		);
	}
	const record = buildProfileRecord(
		run.viewer,
		run.snapshot.landedUrl,
		intro,
		counter,
	);
	const valid = await emitChecked(run.ctx, "profile", { ...record });
	reportText("profile", counter);
	if (!valid) throw rejectedError("profile", 1);
}

/** The timeline's own date variables for a grant with `until`, widened by a day each side. */
function timelineDateVariables(grant: StreamGrant): JsonRecord | null {
	if (grant.untilSeconds === null) return null;
	return {
		beforeTime: Math.ceil(grant.untilSeconds) + PUSHED_BOUND_SLACK_SECONDS,
		...(grant.sinceSeconds === null
			? {}
			: {
					afterTime:
						Math.floor(grant.sinceSeconds) - PUSHED_BOUND_SLACK_SECONDS,
				}),
	};
}

/**
 * Posts are mutable (text, audience), and an edit does not change a post's
 * creation time, so a run that reaches the end re-reads the whole timeline
 * next time. A run stopped by the page budget instead checkpoints in
 * STATE and the next run resumes the tail, so a long timeline still makes
 * progress every run and is incomplete until the source ends.
 */
async function collectPosts(run: StreamRun): Promise<void> {
	const counter = newTextCounter();
	const grant = streamGrant(run.ctx, "posts");
	const handled = new Set<string>();
	/** Keep each attempt's debt separate until the source walk is trusted. */
	const walk = async (dates: JsonRecord | null) => {
		const stop = new GrantStop(grant, numericKey(postIdKey));
		const reader = listReader(run.ctx, "posts", handled);
		const walked = await walkList(run.services, {
			checkpoint: run.ctx.state.posts,
			pagesPerRun: run.pagesPerRun,
			scopeKey: scopeKey("posts", grant, dates ?? {}),
			stream: "posts",
			spec: POSTS_OPERATION,
			snapshot: run.snapshot,
			viewerId: run.viewer.id,
			overrides: {},
			// The plain walk clears the date variables: a template captured from
			// the page may be this run's own dated request.
			...(dates
				? { fromQuery: true, ifDeclared: dates }
				: { ifDeclared: { afterTime: null, beforeTime: null } }),
			stopAfterPage: () => stop.done(),
			skipsEdge: (edge) => stop.skips(edge),
			onEdges: async (edges) => {
				const outcome: PageRead = { read: 0, unread: [], faults: 0 };
				for (const [index, edge] of edges.entries()) {
					if (stop.allMet()) break;
					if (stop.skips(edge)) continue;
					const node = nodeOf(edge);
					const parsed = node ? parsePostNode(node, run.viewer.id, counter) : { kind: "unreadable" as const };
					if (parsed.kind === "not_own") continue;
					const key = node && postAuthorId(node) === run.viewer.id ? postRecordKey(node) : null;
					const status = await reader.item(parsed.kind === "post" ? parsed.record : null, key, stop);
					if (status === "read") outcome.read++;
					if (status === "unread") outcome.unread.push(index);
					if (status === "unread" || status === "duplicate_unread") outcome.faults++;
				}
				return outcome;
			},
		});
		return { ...walked, reader };
	};
	const dates = timelineDateVariables(grant);
	let trusted: Awaited<ReturnType<typeof walk>> | null = null;
	if (dates) {
		try {
			trusted = await walk(dates);
		} catch (error) {
			// A dated walk that failed at any page may be the date filter itself;
			// the plain walk below is the proof instead. Posts it already
			// delivered are not delivered twice (`handled`).
			if (isRunEndingError(error)) throw error;
			connectorDiagnostic(SOURCE, "date_filter_unused", { stream: "posts" });
		}
	}
	// No item under the source's date filter is not proof of an empty window:
	// the filter may have been read differently. Walk without it.
	if (trusted === null || trusted.edges === 0) trusted = await walk(null);
	reportText("posts", counter);
	await trusted.reader.report();
	await emitListState(run.ctx, "posts", { ...trusted, read: handled.size });
}

async function collectInventory(
	run: StreamRun,
	stream: "friends" | "groups",
	spec: OperationSpec,
	parse: (node: JsonRecord, counter: TextCounter) => { id: string } | null,
	recordKey: (edge: unknown) => string | null,
): Promise<void> {
	const counter = newTextCounter();
	const grant = streamGrant(run.ctx, stream);
	const stop = new GrantStop(grant, recordKey);
	const reader = listReader(run.ctx, stream);
	const walked = await walkList(run.services, {
		checkpoint: run.ctx.state[stream],
		pagesPerRun: run.pagesPerRun,
		scopeKey: scopeKey(stream, grant, {}),
		stream,
		spec,
		snapshot: run.snapshot,
		viewerId: run.viewer.id,
		overrides: {},
		stopAfterPage: () => stop.done(),
		skipsEdge: (edge) => stop.skips(edge),
		onEdges: async (edges) => {
			const outcome: PageRead = { read: 0, unread: [], faults: 0 };
			for (const [index, edge] of edges.entries()) {
				if (stop.allMet()) break;
				if (stop.skips(edge)) continue;
				const node = nodeOf(edge);
				const record = node ? parse(node, counter) : null;
				const friendship = stream === "friends" && node ? friendshipStatus(node) : null;
				const otherMembership = stream === "groups" && typeof node?.viewer_join_state === "string" && node.viewer_join_state !== "MEMBER";
				const key = otherMembership || (friendship !== null && friendship !== "ARE_FRIENDS") ? null : recordKey(edge);
				const status = await reader.item(record, key, stop);
				if (status === "read") outcome.read++;
				if (status === "unread") outcome.unread.push(index);
				if (status === "unread" || status === "duplicate_unread") outcome.faults++;
			}
			return outcome;
		},
	});
	reportText(stream, counter);
	await reader.report();

	// A walk for chosen ids may end early, and a budget-stopped walk has not
	// seen the whole list, so neither is a full inventory scan.
	if (grant.resources === null && grant.sinceSeconds === null && grant.untilSeconds === null && walked.complete && walked.fullScan)
		await run.ctx.emit(buildFullScanCoverageMessage(stream, reader.seen.size));
	await emitListState(run.ctx, stream, walked);
}

/**
 * The activity log is walked to its end, or to the end of the grant's
 * window, resuming from a checkpoint when a run's page budget stopped it
 * short: a saved time is never taken as proof that older entries were read.
 */
async function collectActivity(
	run: StreamRun,
	stream: "comments" | "reactions",
	kind: ActivityKind,
): Promise<void> {
	const counter = newTextCounter();
	const grant = streamGrant(run.ctx, stream);
	const stop = new GrantStop(grant, ACTIVITY_OPERATION.itemKey);
	const reader = listReader(run.ctx, stream);
	const walked = await walkList(run.services, {
		checkpoint: run.ctx.state[stream],
		pagesPerRun: run.pagesPerRun,
		scopeKey: scopeKey(stream, grant, {
			category_key: ACTIVITY_CATEGORIES[kind],
		}),
		stream,
		spec: ACTIVITY_OPERATION,
		snapshot: run.snapshot,
		viewerId: run.viewer.id,
		overrides: { category_key: ACTIVITY_CATEGORIES[kind] },
		stopAfterPage: () => stop.done(),
		skipsEdge: (edge) => stop.skips(edge),
		onEdges: async (edges) => {
			const outcome: PageRead = { read: 0, unread: [], faults: 0 };
			for (const [index, edge] of edges.entries()) {
				if (stop.allMet()) break;
				if (stop.skips(edge)) continue;
				const node = nodeOf(edge);
				const record = node ? parseActivityNode(node, kind, counter) : null;
				const rawKey = ACTIVITY_OPERATION.itemKey(edge);
				const key = rawKey !== null && /^[\x21-\x7E]{1,400}$/.test(rawKey) ? rawKey : null;
				const status = await reader.item(record, key, stop);
				if (status === "read") outcome.read++;
				if (status === "unread") outcome.unread.push(index);
				if (status === "unread" || status === "duplicate_unread") outcome.faults++;
			}
			return outcome;
		},
	});
	reportText(stream, counter);
	await reader.report();
	await emitListState(run.ctx, stream, walked);
}

// ─── Run ────────────────────────────────────────────────────────────────

export const STREAM_ORDER = [
	"profile",
	"posts",
	"friends",
	"groups",
	"reactions",
	"comments",
] as const;
export type FacebookStream = (typeof STREAM_ORDER)[number];

export function activityUrl(viewerId: string, kind: ActivityKind): string {
	return `${FB_ORIGIN}/${viewerId}/allactivity?category_key=${ACTIVITY_CATEGORIES[kind]}`;
}

const PROGRESS: Readonly<Record<FacebookStream, string>> = {
	profile: "Reading your Facebook profile",
	posts: "Reading your Facebook posts",
	friends: "Reading your Facebook friends",
	groups: "Reading the Facebook groups you joined",
	reactions: "Reading your Facebook likes and reactions",
	comments: "Reading your Facebook comments",
};

async function failStream(
	ctx: CollectorContext,
	stream: string,
	error: unknown,
): Promise<void> {
	const message = error instanceof Error ? error.message : String(error);
	if (!ctx.reportStreamFailure) throw error;
	await ctx.reportStreamFailure(stream, message.slice(0, 500), {
		recoveryHint: streamFailureHint(message),
	});
}

/**
 * A query the page no longer reveals, or an operation refused as a write,
 * needs a newer connector; retrying the same one cannot help. Other stream
 * failures (an unproven end, a timeout, an unreadable item) may pass on a
 * later run.
 */
export function streamFailureHint(message: string): {
	action: "retry_by_runtime" | "retry_on_connector_upgrade";
	retryable: boolean;
} {
	return message.startsWith(ERROR_CLASSES.outdated) ||
		message.startsWith(ERROR_CLASSES.mutation)
		? { action: "retry_on_connector_upgrade", retryable: false }
		: { action: "retry_by_runtime", retryable: true };
}

async function runStream(
	ctx: CollectorContext,
	services: FacebookServices,
	viewer: Viewer,
	me: PageSnapshot,
	stream: FacebookStream,
	pagesPerRun?: number,
): Promise<void> {
	const open = async (url: string): Promise<PageSnapshot> => {
		await pause(services, NAVIGATION_DELAY_MS);
		return services.open(url);
	};
	const run = (snapshot: PageSnapshot): StreamRun => ({
		ctx,
		pagesPerRun,
		services,
		snapshot,
		viewer,
	});
	switch (stream) {
		case "profile":
			return collectProfile(run(me));
		case "posts":
			return collectPosts(run(me));
		case "friends":
			return collectInventory(
				run(await open(`${FB_ORIGIN}/me/friends_all`)),
				"friends",
				FRIENDS_OPERATION,
				parseFriendNode,
				friendRecordKey,
			);
		case "groups":
			return collectInventory(
				run(await open(`${FB_ORIGIN}/groups/joins/`)),
				"groups",
				GROUPS_OPERATION,
				parseGroupNode,
				groupRecordKey,
			);
		case "reactions":
			return collectActivity(
				run(await open(activityUrl(viewer.id, "reaction"))),
				"reactions",
				"reaction",
			);
		case "comments":
			return collectActivity(
				run(await open(activityUrl(viewer.id, "comment"))),
				"comments",
				"comment",
			);
		default:
			return undefined;
	}
}

/** Collect every requested stream. Auth, challenge and rate-limit errors end the run; others fail one stream. */
export async function collectFacebook(
	ctx: CollectorContext,
	rawServices: FacebookServices,
	deadlines: PageDeadlines = PAGE_DEADLINES,
	pagesPerRun: number = PAGES_PER_RUN,
): Promise<void> {
	const streams = STREAM_ORDER.filter((stream) => ctx.requested.has(stream));
	if (streams.length === 0) return;
	const services = boundServices(rawServices, deadlines);
	let current = "Opening your Facebook profile";
	const stopHeartbeat = services.every(HEARTBEAT_MS, () => {
		ctx.progress(current).catch(() => undefined);
	});
	const say = async (message: string): Promise<void> => {
		current = message;
		await ctx.progress(message);
	};
	try {
		await say(current);
		const me = await services.open(`${FB_ORIGIN}/me`);
		const viewer = extractViewer(me.scripts);
		if (!viewer)
			throw facebookError(
				ERROR_CLASSES.auth,
				"the page shows no signed-in person",
			);
		for (const stream of streams) {
			await say(PROGRESS[stream]);
			try {
				await runStream(ctx, services, viewer, me, stream, pagesPerRun);
			} catch (error) {
				if (isRunEndingError(error, "stream")) throw error;
				await failStream(ctx, stream, error);
			}
		}
	} finally {
		stopHeartbeat();
	}
}
