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
 * A list is complete only on the source's own end signal. A missing end
 * signal, a repeated cursor, or a page that adds nothing new fails the stream
 * and writes no STATE. An item that cannot be read is counted and named in one
 * notice; it fails the stream only when no item could be read.
 *
 * A list may be longer than one run reads (MAX_PAGES), and Facebook may stop
 * answering partway through one. Such a run saves its place, at the first page
 * it did not read, when that is further than the place it began with; a stop
 * that got no further fails the stream and the old place stands. For posts,
 * reactions and comments the next run reads what is new at the top and then
 * goes on from there. Friends and groups carry no date, so
 * nothing shows what is new: the next run goes on at the cursor, and the one
 * after the end starts at the top again. `readPlacedList` holds every way a
 * list can end. It does not use `openPlace` (keep-the-place.ts), which keeps
 * one place a list and does not know the chosen fields: here a limited run
 * must leave the place of the whole list alone. A list without dates also
 * begins again after its end, where `openPlace` would look for changes only.
 *
 * A bounded grant narrows the walk at the source:
 *   - `since`: the timeline and the activity log list newest first, so a walk
 *     ends once a run of items older than `since` (OLDER_ITEMS_TO_STOP) closes
 *     a page; nothing after it can be in the window;
 *   - `until` (posts): the timeline query's own `beforeTime`/`afterTime` date
 *     variables carry the window, widened by a day on each side, and only when
 *     the query declares them. A bounded walk that brings no item at all, or
 *     fails, is not trusted: the plain walk runs instead;
 *   - `resources`: a walk ends once every requested id was read.
 * The runtime still drops every record outside the grant; these only stop
 * reading what it would drop. A bounded run that reaches the page limit keeps
 * its own place beside the one of the whole list, with the limits it was read
 * under. Only a run that asks for nothing those limits left out uses it, so it
 * never shortens a later wide one.
 */

import { z } from "zod";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildFullScanCoverageMessage,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	contains,
	type Limits,
} from "../../packages/polyfill-connectors/src/place-table.ts";
import {
	type ConsentTimeField,
	isOutsideTimeRange,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import {
	ACTIVITY_CATEGORIES,
	ACTIVITY_OPERATION,
	type ActivityKind,
	asRecord,
	assertHttpOk,
	assertNoEnvelopeFailure,
	assertReadOnlyOperation,
	buildProfileRecord,
	buildVariables,
	type CapturedOperation,
	type ConnectionMatcher,
	ERROR_CLASSES,
	edgeCreationSeconds,
	erroredItems,
	extractPreloadedPayloads,
	extractProfileIntro,
	extractViewer,
	FB_ORIGIN,
	type FoundConnection,
	FRIENDS_OPERATION,
	facebookError,
	friendRecordKey,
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
	saysTemporaryFault,
	type TextCounter,
	type Viewer,
} from "./parsers.ts";
import { SCHEMAS, validateRecord } from "./schemas.ts";

// ─── Pacing and bounds ──────────────────────────────────────────────────

/** Pause before every query the connector sends: a random time in this range. */
export const REQUEST_DELAY_MS: readonly [number, number] = [2000, 4500];
/** Pause before opening each page. */
export const NAVIGATION_DELAY_MS: readonly [number, number] = [3000, 6000];
/** Pause after each scroll that waits for the page to ask for the next part of a list. */
export const SCROLL_WAIT_MS: readonly [number, number] = [2500, 4000];
export const SCROLL_ATTEMPTS = 4;

/** The most pages of each list that one run asks for. */
export const MAX_PAGES: Readonly<Record<string, number>> = {
	posts: 600,
	friends: 700,
	groups: 200,
	reactions: 400,
	comments: 400,
};

/**
 * A walk under `since` ends when this many items in a row, closing a page,
 * are older than `since`. More than one page of each list, so a single item
 * out of order (a pinned or back-dated post) cannot end it early. A saved
 * place counts the same number twice: that many items at the top give its
 * newest date, and that many older ones in a row show a continued run that it
 * has read all that is new.
 */
export const OLDER_ITEMS_TO_STOP: Readonly<Record<string, number>> = {
	posts: 9,
	reactions: 30,
	comments: 30,
};

/** Lists whose items carry no date: what is new at their top cannot be told. */
const WITHOUT_DATES: ReadonlySet<string> = new Set(["friends", "groups"]);

/** The field that the person's dates are about, as in the manifest. */
const TIME_FIELDS: Readonly<Record<string, ConsentTimeField>> = {
	comments: { field: "time", format: "date-time" },
	posts: { field: "create_time", format: "date-time" },
	reactions: { field: "time", format: "date-time" },
};

/**
 * After a list was started again from the top, how long a run that reaches the
 * limit may not promise "more to come". Without this wait, one item that can
 * never be read would start the same reading again and again.
 */
export const RESTART_WAIT_MS = 20 * 60 * 60 * 1000;
/**
 * How long a place is used. While a page below it fails for good, no sync gets
 * past it, and what is new between the top and the place is not seen. After
 * this time the list is read from the top again.
 */
export const PLACE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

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
	| "emittedAt"
	| "isRecordSelected"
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

type PageReply = Extract<PageGraphqlResult, { kind: "response" }>;

/** Ask for one page. A timeout, an HTTP error or a sign-out throws here. */
async function requestPage(
	services: FacebookServices,
	operation: ResolvedOperation,
	variables: JsonRecord,
): Promise<PageReply> {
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
	return result;
}

/** Find the list in an answer. An answer that refuses the query throws here. */
function readReply(
	reply: PageReply,
	operation: ResolvedOperation,
	match: ConnectionMatcher,
	prefer: OperationSpec["prefer"],
): { connection: FoundConnection; payload: MergedPayload } {
	const payload = parseGraphqlText(reply.text);
	assertNoEnvelopeFailure(payload, operation.friendlyName);
	const connection = pickConnection(payload.data, match, prefer);
	if (!connection)
		throw missingConnectionError(payload, operation.friendlyName);
	return { connection, payload };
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

/** Where a run that reached its page limit stopped. */
interface Place {
	/** The source's cursor for the next page. */
	next_cursor: string;
	/**
	 * The latest time at the top of the list (`NewestTime`), in epoch seconds:
	 * newer items are new. Not there for a list WITHOUT_DATES.
	 */
	newest_time?: number;
}

interface WalkPlan {
	/** Skip the server-rendered first page and start at the query's own first page. */
	fromQuery?: boolean;
	/** Variables set only when the query declares them (the source's date filters). */
	ifDeclared?: JsonRecord;
	/** Date variables belonging to the saved cursor, not the new head. */
	resumeIfDeclared?: JsonRecord;
	maxPages: number;
	/** Variables this stream always sets (for example the activity category). */
	overrides: JsonRecord;
	/** Read what is new at the top, then go on from here; WITHOUT_DATES, go on here at once. */
	place?: Place | null;
	snapshot: PageSnapshot;
	spec: OperationSpec;
	stream: string;
	viewerId: string;
	/** Handle one page of edges. The walk itself decides when the list ended. */
	onEdges: (
		edges: unknown[],
		/** Positions of the items Facebook reported an error on. */
		errored: ReadonlySet<number>,
	) => Promise<void>;
	/** Asked after each page: true when the grant's window or resources are fully read. */
	stopAfterPage?: () => boolean;
	/** True for an edge the grant's resources leave out: it is not read, so its errors do not count. */
	skipsEdge?: (edge: unknown) => boolean;
}

interface WalkState {
	/** True once the walk went on from `plan.place`. */
	continued: boolean;
	cursor: string | null;
	/** Edges the walk was given, on every page. */
	edges: number;
	/** Until the walk goes on from its place: whether the new items at the top were read. */
	head: OlderRun | null;
	newest: NewestTime;
	ownerId: string | null;
	/** What stopped the walk partway, when it ended "stopped". */
	stoppedError?: unknown;
	seenCursors: Set<string>;
	seenKeys: Set<string>;
}

interface Walked {
	continued: boolean;
	edges: number;
	/**
	 * - "end": the source's end signal, or the grant is fully read;
	 * - "limit": `maxPages` were read and the list goes on;
	 * - "refused": Facebook did not go on from `plan.place`;
	 * - "stopped": a page could not be read, after the pages before it were.
	 */
	end: "end" | "limit" | "refused" | "stopped";
	/** At the limit, or stopped: where the next run can go on. */
	place: Place | null;
	/** What stopped the walk, when it ended "stopped". */
	error?: unknown;
}

/** The times of the items not met before, null for one without a readable time. */
function newTimes(
	edges: readonly unknown[],
	keyOf: (edge: unknown) => string | null,
	observed: Set<string>,
): (number | null)[] {
	const times: (number | null)[] = [];
	for (const edge of edges) {
		const key = keyOf(edge);
		if (key !== null) {
			if (observed.has(key)) continue;
			observed.add(key);
		}
		times.push(edgeCreationSeconds(edge));
	}
	return times;
}

/**
 * The latest time among the first `enough` items that have one. One item is
 * not enough: a page can show nothing but a pinned old post.
 */
class NewestTime {
	private readonly enough: number;
	private readonly keyOf: (edge: unknown) => string | null;
	private latest: number | null = null;
	private readonly observed = new Set<string>();
	private used = 0;

	constructor(enough: number, keyOf: (edge: unknown) => string | null) {
		this.enough = enough;
		this.keyOf = keyOf;
	}

	observe(edges: readonly unknown[]): void {
		if (this.used >= this.enough) return;
		for (const seconds of newTimes(edges, this.keyOf, this.observed)) {
			if (seconds === null) continue;
			if (this.used >= this.enough) return;
			this.used += 1;
			this.latest = Math.max(this.latest ?? seconds, seconds);
		}
	}

	value(): number | null {
		return this.latest;
	}
}

/**
 * Counts the items in a row, up to the last one read, that are older than a
 * time. An item met again does not count again.
 */
class OlderRun {
	private readonly enough: number;
	private readonly keyOf: (edge: unknown) => string | null;
	private readonly observed = new Set<string>();
	private readonly olderThan: number;
	private run = 0;
	private readonly undated: "breaks" | "ignored";

	constructor(args: {
		enough: number;
		keyOf: (edge: unknown) => string | null;
		olderThan: number;
		/** What an item with no readable time does to the row. */
		undated: "breaks" | "ignored";
	}) {
		this.enough = args.enough;
		this.keyOf = args.keyOf;
		this.olderThan = args.olderThan;
		this.undated = args.undated;
	}

	observe(edges: readonly unknown[]): void {
		for (const seconds of newTimes(edges, this.keyOf, this.observed)) {
			if (seconds === null && this.undated === "ignored") continue;
			this.run =
				seconds !== null && seconds < this.olderThan ? this.run + 1 : 0;
		}
	}

	reached(): boolean {
		return this.run >= this.enough;
	}
}

/**
 * New items on this page, by the id the record is emitted under. An item
 * without an id counts as new: it is no proof that the page was read before.
 */
function addKeys(
	spec: OperationSpec,
	state: WalkState,
	edges: readonly unknown[],
): number {
	let added = 0;
	for (const edge of edges) {
		const key = spec.itemKey(edge);
		if (key !== null && state.seenKeys.has(key)) continue;
		if (key !== null) state.seenKeys.add(key);
		added += 1;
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
	return info.endCursor;
}

/** The items on this page with a Facebook error on a field the records are built from. */
function erroredOnPage(
	plan: WalkPlan,
	payload: MergedPayload,
	connection: FoundConnection,
): ReadonlySet<number> {
	if (payload.errors.length === 0) return new Set();
	const errored = erroredItems(
		payload.errors,
		connection,
		plan.spec.readPaths,
		(index) => plan.skipsEdge?.(connection.edges[index]) ?? false,
	);
	connectorDiagnostic(SOURCE, "graphql_field_errors", {
		stream: plan.stream,
		count: payload.errors.length,
		items: errored.size,
	});
	return errored;
}

/** Hand one page to the stream and note what the walk itself needs from it. */
async function takePage(
	plan: WalkPlan,
	state: WalkState,
	connection: FoundConnection,
	errored: ReadonlySet<number>,
): Promise<void> {
	state.edges += connection.edges.length;
	state.newest.observe(connection.edges);
	state.head?.observe(connection.edges);
	await plan.onEdges(connection.edges, errored);
}

/** Go to the next page, or to the saved place once all that is new at the top was read. */
function moveTo(plan: WalkPlan, state: WalkState, next: string): void {
	state.cursor = next;
	if (plan.place && state.head?.reached()) {
		state.cursor = plan.place.next_cursor;
		state.continued = true;
		state.head = null;
	}
	state.seenCursors.add(state.cursor);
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

async function walkQueryPages(
	services: FacebookServices,
	plan: WalkPlan,
	state: WalkState,
	first: FoundConnection | null,
): Promise<Walked["end"]> {
	const operation = await resolveOperation(services, plan.spec, plan.stream);
	const match = samePagesMatcher(plan, first);
	// A page Facebook could not answer stops the walk at that page; the place
	// then stands before it, so nothing unread is passed over. A sign-out, a
	// slow-down or a query Facebook no longer knows is not such a stop: those
	// end the run, or need a newer connector, and must stay visible. Nor is a
	// refused request: its cursor could be refused in every later sync as well.
	const canStop = (error: unknown): boolean => {
		const message = error instanceof Error ? error.message : "";
		return [
			ERROR_CLASSES.server,
			ERROR_CLASSES.timeout,
			ERROR_CLASSES.unparseable,
			ERROR_CLASSES.incomplete,
		].some((cls) => message.startsWith(cls));
	};
	const stopped = (error: unknown): "stopped" => {
		state.stoppedError = error;
		return "stopped";
	};
	let provedPlace = false;
	let doubt: { cursor: string; healthyEmpty: boolean } | null = null;
	let previousMore = first?.pageInfo?.hasNextPage === true;
	let acceptedPages = 0;
	for (let page = 0; page < plan.maxPages; page += 1) {
		await pause(services, REQUEST_DELAY_MS);
		const variables = buildVariables({
			cursor: state.cursor,
			defaults: plan.spec.defaults({
				ownerId: state.ownerId,
				viewerId: plan.viewerId,
			}),
			overrides: plan.overrides,
			ifDeclared: state.continued
				? (plan.resumeIfDeclared ?? plan.ifDeclared)
				: plan.ifDeclared,
			provided: operation.provided,
			template: operation.template,
		});
		const atPlace = state.continued && !provedPlace;
		let reply: PageReply;
		try {
			reply = await requestPage(services, operation, variables);
		} catch (error) {
			if (canStop(error)) return stopped(error);
			throw error;
		}
		const restartedFromTop =
			page === 0 && state.cursor === null && state.seenKeys.size > 0;
		let answer: ReturnType<typeof readReply>;
		let added: number;
		try {
			answer = readReply(reply, operation, match, plan.spec.prefer);
			added = addKeys(plan.spec, state, answer.connection.edges);
			// A cursor Facebook no longer knows can also bring an empty last page
			// or the top of the list again. Neither goes on from the place.
			if (atPlace && added === 0) return "refused";
			if (atPlace) nextCursor(plan, state, answer.connection, added, false);
		} catch (error) {
			if (
				atPlace &&
				!isRunEndingError(error) &&
				!saysTemporaryFault(reply.text)
			)
				return "refused";
			if (canStop(error)) return stopped(error);
			throw error;
		}
		provedPlace = state.continued;
		const { connection, payload } = answer;
		// Confirm a doubtful continuation once at exactly the same cursor. An
		// empty terminal reply with a null end cursor is also a shape a healthy
		// list can use: accept only when both answers agree on that shape.
		const emptyEnd =
			connection.edges.length === 0 &&
			connection.pageInfo?.hasNextPage === false;
		const repeated = state.cursor !== null && doubt?.cursor === state.cursor;
		const knownEnd =
			connection.edges.length > 0 && connection.pageInfo?.hasNextPage === false;
		const noProgressMore =
			previousMore &&
			!restartedFromTop &&
			connection.pageInfo?.hasNextPage === true;
		if (
			added === 0 &&
			state.cursor !== null &&
			(knownEnd || (previousMore && emptyEnd) || noProgressMore) &&
			!repeated
		) {
			doubt = {
				cursor: state.cursor,
				healthyEmpty: emptyEnd && connection.pageInfo?.endCursor === null,
			};
			continue;
		}
		const unprovenEmptyEnd =
			repeated &&
			previousMore &&
			emptyEnd &&
			(!doubt?.healthyEmpty || connection.pageInfo?.endCursor !== null);
		await takePage(
			plan,
			state,
			connection,
			erroredOnPage(plan, payload, connection),
		);
		if (plan.stopAfterPage?.()) return "end";
		let next: string;
		try {
			if (unprovenEmptyEnd)
				throw facebookError(
					ERROR_CLASSES.incomplete,
					`${plan.stream}: an empty page was repeated after the list said more follows; the end is not proven`,
				);
			next = nextCursor(plan, state, connection, added, restartedFromTop);
		} catch (error) {
			// Past the first page, stop before this one: the place reached stands.
			if (acceptedPages > 0 && canStop(error)) return stopped(error);
			throw error;
		}
		if (next === "end") return "end";
		moveTo(plan, state, next);
		doubt = null;
		previousMore = true;
		acceptedPages += 1;
	}
	return "limit";
}

/**
 * Walk one list to the source's end signal, until `stopAfterPage` says the
 * grant is fully read, to the page limit, or until a page cannot be read.
 * Throws when a page proves none of these.
 */
export async function walkList(
	services: FacebookServices,
	plan: WalkPlan,
): Promise<Walked> {
	const preloaded = plan.fromQuery
		? null
		: pickPreloadedConnection(
				extractPreloadedPayloads(plan.snapshot.scripts),
				plan.spec.match,
				plan.spec.prefer,
			);
	const first = preloaded?.connection ?? null;
	const enough = OLDER_ITEMS_TO_STOP[plan.stream] ?? 30;
	const newestBefore = plan.place?.newest_time;
	const state: WalkState = {
		continued: false,
		cursor: null,
		edges: 0,
		head:
			newestBefore === undefined
				? null
				: new OlderRun({
						enough,
						keyOf: plan.spec.itemKey,
						// "As old or older" than the newest item of the last run.
						olderThan: newestBefore + 1,
						undated: "ignored",
					}),
		newest: new NewestTime(enough, plan.spec.itemKey),
		ownerId: first?.ownerId ?? null,
		seenCursors: new Set(),
		seenKeys: new Set(),
	};
	const walked = (end: Walked["end"]): Walked => {
		const newest = state.newest.value();
		let place: Place | null = null;
		if ((end === "limit" || end === "stopped") && state.cursor !== null) {
			if (WITHOUT_DATES.has(plan.stream)) place = { next_cursor: state.cursor };
			else if (newest !== null)
				place = { next_cursor: state.cursor, newest_time: newest };
		}
		return {
			continued: state.continued,
			edges: state.edges,
			end,
			place,
			...(end === "stopped" ? { error: state.stoppedError } : {}),
		};
	};
	if (preloaded && first) {
		addKeys(plan.spec, state, first.edges);
		await takePage(
			plan,
			state,
			first,
			erroredOnPage(plan, preloaded.payload, first),
		);
		if (first.pageInfo?.hasNextPage === false || plan.stopAfterPage?.())
			return walked("end");
		if (first.pageInfo?.endCursor)
			moveTo(plan, state, first.pageInfo.endCursor);
	}
	if (plan.place && WITHOUT_DATES.has(plan.stream)) {
		// No request is spent on the top: only what the page itself showed of it
		// was read, and that also tells a cursor that brings the top again.
		state.cursor = plan.place.next_cursor;
		state.seenCursors.add(state.cursor);
		state.continued = true;
	}
	return walked(await walkQueryPages(services, plan, state, first));
}

// ─── Streams ────────────────────────────────────────────────────────────

interface StreamRun {
	ctx: CollectorContext;
	maxPages: Readonly<Record<string, number>>;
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

// ─── The grant's window and resources ───────────────────────────────────

/** What a run asked for: ids, dates in milliseconds, and fields. Null: all. */
interface Asked extends Limits {
	readonly fields: readonly string[] | null;
}

interface StreamGrant {
	asked: Asked;
	/** True when the run may leave out records or fields: it has a place of its own, under `asked`. */
	limited: boolean;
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

/** The stream's own fields that the scope names, or null when it leaves none out. */
function chosenFields(stream: string, fields: unknown): string[] | null {
	const schema = SCHEMAS[stream];
	if (!(Array.isArray(fields) && schema instanceof z.ZodObject)) return null;
	const own = Object.keys(schema.shape);
	const chosen = own.filter((field) => fields.includes(field));
	return chosen.length < own.length ? chosen : null;
}

/** True when `inner` asks for nothing that `outer` left out. */
function covers(outer: Asked, inner: Asked): boolean {
	const { fields } = outer;
	return (
		contains(outer, inner) &&
		(fields === null ||
			(inner.fields?.every((field) => fields.includes(field)) ?? false))
	);
}

/** Saved limits, or null when they are not whole: a missing one must not count as "all". */
function readAsked(value: unknown): Asked | null {
	const saved = asRecord(value);
	if (!saved) return null;
	const texts = (list: unknown): list is string[] | null =>
		list === null ||
		(Array.isArray(list) && list.every((one) => typeof one === "string"));
	const bound = (time: unknown): time is number | null =>
		time === null || typeof time === "number";
	const { fields, items, since, until } = saved;
	return texts(fields) && texts(items) && bound(since) && bound(until)
		? { fields, items, since, until }
		: null;
}

function streamGrant(ctx: CollectorContext, stream: string): StreamGrant {
	const scope = ctx.requested.get(stream);
	const { since, until } = scope?.time_range ?? {};
	const resources: ReadonlySet<string> | null =
		Array.isArray(scope?.resources) && scope.resources.length > 0
			? new Set(scope.resources.map(String))
			: null;
	const fields = chosenFields(stream, scope?.fields);
	const sinceSeconds = boundSeconds(since);
	const untilSeconds = boundSeconds(until);
	return {
		asked: {
			fields,
			items: resources && [...resources].sort(),
			since: sinceSeconds === null ? null : sinceSeconds * 1000,
			until: untilSeconds === null ? null : untilSeconds * 1000,
		},
		limited:
			resources !== null ||
			typeof since === "string" ||
			typeof until === "string" ||
			fields !== null,
		resources,
		sinceSeconds,
		untilSeconds,
	};
}

/**
 * Decides when a newest-first walk has read all of a grant: every requested
 * id was met, or a run of OLDER_ITEMS_TO_STOP items older than `since`
 * closed a page. An item with no readable time breaks the run.
 */
class GrantStop {
	private readonly grant: StreamGrant;
	private readonly keyOf: (edge: unknown) => string | null;
	private readonly older: OlderRun | null;
	private readonly pending: Set<string> | null;

	/** `keyOf` gives an edge's record id when the raw edge proves it, else null. */
	constructor(
		grant: StreamGrant,
		olderToStop: number,
		keyOf: (edge: unknown) => string | null,
	) {
		this.grant = grant;
		this.keyOf = keyOf;
		this.older =
			grant.sinceSeconds === null
				? null
				: new OlderRun({
						enough: olderToStop,
						keyOf,
						olderThan: grant.sinceSeconds,
						undated: "breaks",
					});
		this.pending = grant.resources ? new Set(grant.resources) : null;
	}

	observeEdges(edges: readonly unknown[]): void {
		this.older?.observe(edges);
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
		return this.allMet() || (this.older?.reached() ?? false);
	}
}

/** False for a record the runtime would drop for its shape. */
function fitsSchema(
	ctx: CollectorContext,
	stream: string,
	record: Record<string, unknown>,
): boolean {
	const selected = ctx.isRecordSelected?.(stream, record) ?? true;
	return !selected || validateRecord(stream, record).ok;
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

// ─── The items of a list ────────────────────────────────────────────────

type ItemParse = { id: string } | "not_own" | null;

/** Sends the items of one walk, and counts the ones that could not be read. */
class ListReader {
	private readonly ctx: CollectorContext;
	private readonly itemKey: (edge: unknown) => string | null;
	private readonly parse: (node: JsonRecord) => ItemParse;
	private readAny = false;
	private readonly sent: Set<string>;
	private readonly stop: GrantStop;
	private readonly stream: string;
	private readonly unreadKeys = new Set<string>();
	private unreadWithoutKey = 0;

	constructor(args: {
		ctx: CollectorContext;
		itemKey: (edge: unknown) => string | null;
		/** The record in a node, "not_own" for another person's item, null when it cannot be read. */
		parse: (node: JsonRecord) => ItemParse;
		/** Ids sent in this run, also by an earlier walk of it: each record goes out once. */
		sent: Set<string>;
		stop: GrantStop;
		stream: string;
	}) {
		this.ctx = args.ctx;
		this.itemKey = args.itemKey;
		this.parse = args.parse;
		this.sent = args.sent;
		this.stop = args.stop;
		this.stream = args.stream;
	}

	get unread(): number {
		return this.unreadKeys.size + this.unreadWithoutKey;
	}

	async read(
		edges: readonly unknown[],
		errored: ReadonlySet<number>,
	): Promise<void> {
		this.stop.observeEdges(edges);
		for (const [index, edge] of edges.entries()) {
			if (this.stop.allMet()) return;
			if (this.stop.skips(edge)) continue;
			await this.readItem(edge, errored.has(index));
		}
		// An item Facebook left out of the page and only named in an error.
		for (const index of errored)
			if (index >= edges.length) this.unreadWithoutKey += 1;
	}

	private async readItem(edge: unknown, errored: boolean): Promise<void> {
		const key = this.itemKey(edge);
		const node = nodeOf(edge);
		const parsed = node ? this.parseSafely(node) : null;
		if (parsed === "not_own") {
			this.readAny = true;
			return;
		}
		if (parsed) this.stop.met(parsed.id);
		if (parsed && this.outsideDates({ ...parsed })) {
			this.readAny = true;
			return;
		}
		if (
			!parsed ||
			errored ||
			!fitsSchema(this.ctx, this.stream, { ...parsed })
		) {
			if (key === null) this.unreadWithoutKey += 1;
			else if (!this.sent.has(key)) this.unreadKeys.add(key);
			return;
		}
		this.readAny = true;
		if (key !== null) this.unreadKeys.delete(key);
		if (this.sent.has(parsed.id)) return;
		this.sent.add(parsed.id);
		await this.ctx.emitRecord(this.stream, { ...parsed });
	}

	/**
	 * True for an item outside the person's dates. It is checked here, before the
	 * runtime is asked: once the runtime was asked about an item on or after the
	 * end date, it stores no place of this run.
	 */
	private outsideDates(record: Record<string, unknown>): boolean {
		const range = this.ctx.requested.get(this.stream)?.time_range;
		const time = TIME_FIELDS[this.stream];
		return (
			range !== undefined &&
			time !== undefined &&
			isOutsideTimeRange(range, record[time.field], time.format)
		);
	}

	/** Text that cannot be stored as text makes its own item unreadable, not the list. */
	private parseSafely(node: JsonRecord): ItemParse {
		try {
			return this.parse(node);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.startsWith(ERROR_CLASSES.unsafeText)
			)
				return null;
			throw error;
		}
	}

	/** One unreadable item does not stop a list; a list of nothing else has changed shape. */
	assertReadAny(): void {
		if (!this.readAny && this.unread > 0)
			throw facebookError(
				ERROR_CLASSES.shape,
				`${this.stream}: none of ${this.unread} item(s) could be read`,
			);
	}
}

type SkipResult = Extract<
	Parameters<CollectorContext["emit"]>[0],
	{ type: "SKIP_RESULT" }
>;

const RETRY_NEXT_RUN = {
	action: "retry_by_runtime",
	retryable: true,
} as const;

const countUnread = (unread: number): string =>
	`${unread} item(s) in this Facebook list could not be read and were not saved.`;

function unreadNotice(stream: string, unread: number): SkipResult {
	return {
		type: "SKIP_RESULT",
		stream,
		reason: "shape_check_failed",
		message: countUnread(unread),
		recovery_hint: RETRY_NEXT_RUN,
	};
}

function limitNotice(stream: string, unread: number): SkipResult {
	return {
		type: "SKIP_RESULT",
		stream,
		reason: "facebook_page_limit_reached",
		message: `This Facebook list is longer than one sync reads, so its older part was not read.${unread > 0 ? ` ${countUnread(unread)}` : ""}`,
		recovery_hint: RETRY_NEXT_RUN,
	};
}

// ─── The saved place ────────────────────────────────────────────────────

/**
 * What a list that is not finished keeps between two runs; `{}` when it is
 * finished. It holds only for the account it was read from: another person's
 * list has other dates, and a jump into it would leave out what is above.
 */
type SavedPlace = { account: string } & (
	| (Place & {
			/** The date variables of the query that the cursor belongs to, if it had any. */
			dates?: JsonRecord;
			/** When this place was reached. */
			saved_at: string;
			/** Items above the cursor that could not be read. */
			unread: number;
	  })
	| {
			/** The next run starts at the top. When this was decided. */
			restart: string;
			/** How many items the walk from the top met before it stopped. */
			edges?: number;
	  }
);

/**
 * The place in this state, or null when there is none for this account, or
 * when it is too old or does not say when it was reached.
 */
function savedPlace(
	state: unknown,
	stream: PlacedStream,
	account: string,
	now: string,
): SavedPlace | null {
	const saved = asRecord(state);
	if (saved?.account !== account) return null;
	const { edges, newest_time, next_cursor, restart, saved_at, unread } = saved;
	if (typeof restart === "string")
		return {
			account,
			restart,
			...(typeof edges === "number" ? { edges } : {}),
		};
	if (
		!(
			typeof next_cursor === "string" &&
			next_cursor.length > 0 &&
			typeof saved_at === "string" &&
			isWithin(PLACE_MAX_AGE_MS, saved_at, now) &&
			typeof unread === "number"
		)
	)
		return null;
	const dates = asRecord(saved.dates);
	const place = {
		account,
		next_cursor,
		saved_at,
		unread,
		...(dates ? { dates } : {}),
	};
	if (WITHOUT_DATES.has(stream)) return place;
	return typeof newest_time === "number" ? { ...place, newest_time } : null;
}

/**
 * The state of a list: the place of the whole list, and under `limited` the
 * place of a run that was limited, with those limits.
 */
function placesIn(state: unknown): {
	limited: JsonRecord | null;
	under: Asked | null;
	whole: JsonRecord;
} {
	const { limited, ...whole } = asRecord(state) ?? {};
	const place = asRecord(limited);
	return { limited: place, under: readAsked(place?.under), whole };
}

type PlacedStream = "comments" | "friends" | "groups" | "posts" | "reactions";
type FoundPlace = Extract<SavedPlace, { next_cursor: string }> & {
	/** An identical scope or an exclusive upper date that moved forward. */
	resumeDates?: boolean;
};

interface ListRead {
	/** The date variables of the query that was walked, if it had any. */
	dates?: JsonRecord | undefined;
	reader: ListReader;
	walked: Walked;
}

/**
 * Read a list that may be longer than one run's limit, and end it with one
 * message and one place.
 */
async function readPlacedList(
	run: StreamRun,
	stream: PlacedStream,
	grant: StreamGrant,
	sent: ReadonlySet<string>,
	read: (place: FoundPlace | null) => Promise<ListRead>,
): Promise<void> {
	const { collectionMode, emit, emittedAt, state } = run.ctx;
	const account = run.viewer.id;
	const { limited, under, whole } = placesIn(state[stream]);
	// The server hands over the place also for a full refresh, which reads
	// everything again. The runs after it finish that reading.
	const refresh = collectionMode === "full_refresh";
	const oldUntil = under?.until;
	const movedEnd =
		!WITHOUT_DATES.has(stream) &&
		under !== null &&
		oldUntil != null &&
		grant.asked.until !== null &&
		oldUntil < grant.asked.until &&
		covers(under, { ...grant.asked, until: oldUntil }) &&
		covers({ ...grant.asked, until: oldUntil }, under);
	const usable = grant.limited
		? under && (covers(under, grant.asked) || movedEnd)
			? limited
			: null
		: whole;
	const saved = refresh ? null : savedPlace(usable, stream, account, emittedAt);
	const from: FoundPlace | null =
		saved && "next_cursor" in saved ? saved : null;
	// The padded query may have seen items at or after the old exclusive end
	// without emitting them. They belong to the new head too.
	if (from && under && grant.limited) {
		from.resumeDates =
			movedEnd || (covers(under, grant.asked) && covers(grant.asked, under));
	}
	if (from && movedEnd && oldUntil != null && from.newest_time !== undefined) {
		from.newest_time = Math.min(
			from.newest_time,
			Math.ceil(oldUntil / 1000) - 1,
		);
	}
	const first = await read(from);
	const refused = first.walked.end === "refused";
	if (refused) connectorDiagnostic(SOURCE, "saved_place_refused", { stream });
	const { dates, reader, walked } = refused ? await read(null) : first;
	reader.assertReadAny();

	const atLimit = walked.end === "limit";
	const stopped = walked.end === "stopped";
	// A stop that got no further than the place it began with is a failure:
	// saving the same place again would only hide it, and refresh its age.
	// The host keeps the old place, with everything noted beside it.
	const placeMoved =
		walked.place !== null &&
		(!from ||
			walked.place.next_cursor !== from.next_cursor ||
			walked.place.newest_time !== from.newest_time);
	// So is a walk from the top that, after a restart, gets no further than the
	// one before it: a page that is broken every time would otherwise take turns
	// between a saved part and another start, and never be reported. The restart
	// may be old: daily and weekly syncs are further apart than its wait.
	const stuck =
		saved !== null &&
		"restart" in saved &&
		walked.edges <= (saved.edges ?? -1);
	if (stopped && !refused && (!placeMoved || stuck)) throw walked.error;
	const deferred = atLimit || stopped;
	const unread = reader.unread + (walked.continued ? (from?.unread ?? 0) : 0);
	/** Saves this run's place, or none at the end of its list, beside the other one. */
	const save = (place: SavedPlace | null): Promise<void> => {
		let cursor: JsonRecord;
		if (grant.limited) {
			// A place under limits that this run did not cover is still owed.
			const other =
				limited && under && !refresh && !covers(grant.asked, under)
					? limited
					: null;
			const own = place ? { ...place, under: grant.asked } : other;
			cursor = { ...whole, ...(own ? { limited: own } : {}) };
		} else {
			// The end of the whole list is also the end of each limited one.
			cursor = {
				...place,
				...(place && limited && !refresh ? { limited } : {}),
			};
		}
		return emit({ type: "STATE", stream, cursor });
	};
	const part = {
		stream,
		boundary: stream,
		positionSaved: true,
		read: sent.size,
	} as const;

	if (!deferred && unread === 0) {
		// A host may take this as proof that what is missing here is gone. So it
		// goes out only when this run alone read the list from the top to its end;
		// a walk for chosen ids may end early.
		if (
			WITHOUT_DATES.has(stream) &&
			!walked.continued &&
			grant.resources === null
		)
			await emit(buildFullScanCoverageMessage(stream, sent.size));
		await save(null);
		return;
	}
	if (refused || (walked.continued && !deferred)) {
		// What is missing may be anywhere above, so the next run starts at the top.
		await emit(
			moreToCome({
				...part,
				reason: "facebook_reread_deferred",
				message:
					"This sync could not read all of this Facebook list. The next one starts again at the top.",
			}),
		);
		await save({
			account,
			restart: emittedAt,
			...(stopped ? { edges: walked.edges } : {}),
		});
		return;
	}
	if (!deferred) {
		// Without a STATE the host keeps the place it has.
		await emit(unreadNotice(stream, unread));
		return;
	}
	// Without the time of one item, a later run could not tell what is new.
	if (
		!walked.place ||
		(atLimit && saved && restartedLately(saved, emittedAt))
	) {
		await emit(limitNotice(stream, unread));
		return;
	}
	await emit(
		moreToCome({
			...part,
			reason: "facebook_list_deferred",
			message: stopped
				? `Facebook stopped answering partway through this list. I saved the part I read; the next sync goes on from there.${unread > 0 ? ` ${countUnread(unread)}` : ""}`
				: "I saved part of this Facebook list. The next sync looks for more.",
		}),
	);
	// A place that did not move keeps its time. A new one would look like
	// progress to the server, which stops a list that stays where it is.
	const moved = from?.next_cursor !== walked.place.next_cursor;
	const saved_at = from && !moved ? from.saved_at : emittedAt;
	// Nor does a run that met nothing new count the same damaged items again.
	const metNew = !from || moved || from.newest_time !== walked.place.newest_time;
	await save({
		account,
		...walked.place,
		...(dates ? { dates } : {}),
		saved_at,
		unread: metNew ? unread : Math.max(from.unread, reader.unread),
	});
}

function restartedLately(saved: SavedPlace, now: string): boolean {
	return "restart" in saved && isWithin(RESTART_WAIT_MS, saved.restart, now);
}

function isWithin(span: number, time: string, now: string): boolean {
	return Math.abs(Date.parse(now) - Date.parse(time)) < span;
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
	const valid = fitsSchema(run.ctx, "profile", { ...record });
	await run.ctx.emitRecord("profile", { ...record });
	reportText("profile", counter);
	if (!valid)
		throw facebookError(
			ERROR_CLASSES.shape,
			"profile: the record did not match the stream's schema and was not saved",
		);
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

/** True when both queries have the same date variables: a cursor belongs to its query. */
function sameDates(a: JsonRecord | undefined, b: JsonRecord): boolean {
	return (
		a !== undefined &&
		a.beforeTime === b.beforeTime &&
		a.afterTime === b.afterTime
	);
}

/**
 * Posts are mutable (text, audience), and an edit does not change a post's
 * creation time, so a run after a finished one reads the whole timeline again.
 */
async function collectPosts(run: StreamRun): Promise<void> {
	const counter = newTextCounter();
	const grant = streamGrant(run.ctx, "posts");
	const sent = new Set<string>();
	/** One attempt; its unreadable count is its own, so a discarded dated walk cannot fail the plain one. */
	const walk = async (
		dates: JsonRecord | null,
		place: Place | null,
		resumeDates?: JsonRecord,
	): Promise<ListRead> => {
		const stop = new GrantStop(
			grant,
			OLDER_ITEMS_TO_STOP.posts ?? 9,
			numericKey(postIdKey),
		);
		const reader = new ListReader({
			ctx: run.ctx,
			itemKey: postIdKey,
			parse: (node) => {
				const parsed = parsePostNode(node, run.viewer.id, counter);
				if (parsed.kind === "not_own") return "not_own";
				return parsed.kind === "post" ? parsed.record : null;
			},
			sent,
			stop,
			stream: "posts",
		});
		const walked = await walkList(run.services, {
			stream: "posts",
			spec: POSTS_OPERATION,
			snapshot: run.snapshot,
			viewerId: run.viewer.id,
			overrides: {},
			place,
			// The plain walk clears the date variables: a template captured from
			// the page may be this run's own dated request.
			...(dates
				? { fromQuery: true, ifDeclared: dates }
				: { ifDeclared: { afterTime: null, beforeTime: null } }),
			...(resumeDates ? { resumeIfDeclared: resumeDates } : {}),
			maxPages: run.maxPages.posts ?? 600,
			stopAfterPage: () => stop.done(),
			skipsEdge: (edge) => stop.skips(edge),
			onEdges: (edges, errored) => reader.read(edges, errored),
		});
		return {
			dates: (walked.continued ? (resumeDates ?? dates) : dates) ?? undefined,
			reader,
			walked,
		};
	};
	const dates = timelineDateVariables(grant);
	await readPlacedList(run, "posts", grant, sent, async (saved) => {
		// A place from the plain walk: there the date filter had failed.
		const plain = saved && !saved.dates ? saved : null;
		if (dates && !plain) {
			try {
				const dated = await walk(
					dates,
					sameDates(saved?.dates, dates) || saved?.resumeDates ? saved : null,
					saved?.resumeDates ? saved.dates : undefined,
				);
				// No item under the source's date filter is not proof of an empty
				// window: the filter may have been read differently. A dated walk
				// Facebook stopped partway may be the filter too, so the plain
				// walk below is the proof instead of a place under the filter.
				if (dated.walked.edges > 0 && dated.walked.end !== "stopped")
					return dated;
			} catch (error) {
				// A dated walk that failed at any page may be the date filter itself;
				// the plain walk below is the proof instead. Posts it already
				// delivered are not delivered twice (`sent`).
				if (isRunEndingError(error)) throw error;
				connectorDiagnostic(SOURCE, "date_filter_unused", { stream: "posts" });
			}
		}
		return walk(null, plain);
	});
	reportText("posts", counter);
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
	const sent = new Set<string>();
	await readPlacedList(run, stream, grant, sent, async (place) => {
		const stop = new GrantStop(grant, Number.POSITIVE_INFINITY, recordKey);
		const reader = new ListReader({
			ctx: run.ctx,
			itemKey: recordKey,
			parse: (node) => parse(node, counter),
			sent,
			stop,
			stream,
		});
		const walked = await walkList(run.services, {
			stream,
			spec,
			snapshot: run.snapshot,
			viewerId: run.viewer.id,
			overrides: {},
			place,
			maxPages: run.maxPages[stream] ?? 200,
			stopAfterPage: () => stop.done(),
			skipsEdge: (edge) => stop.skips(edge),
			onEdges: (edges, errored) => reader.read(edges, errored),
		});
		return { reader, walked };
	});
	reportText(stream, counter);
}

async function collectActivity(
	run: StreamRun,
	stream: "comments" | "reactions",
	kind: ActivityKind,
): Promise<void> {
	const counter = newTextCounter();
	const grant = streamGrant(run.ctx, stream);
	const sent = new Set<string>();
	await readPlacedList(run, stream, grant, sent, async (place) => {
		const stop = new GrantStop(
			grant,
			OLDER_ITEMS_TO_STOP[stream] ?? 30,
			ACTIVITY_OPERATION.itemKey,
		);
		const reader = new ListReader({
			ctx: run.ctx,
			itemKey: ACTIVITY_OPERATION.itemKey,
			parse: (node) => parseActivityNode(node, kind, counter),
			sent,
			stop,
			stream,
		});
		const walked = await walkList(run.services, {
			stream,
			spec: ACTIVITY_OPERATION,
			snapshot: run.snapshot,
			viewerId: run.viewer.id,
			overrides: { category_key: ACTIVITY_CATEGORIES[kind] },
			place,
			maxPages: run.maxPages[stream] ?? 400,
			stopAfterPage: () => stop.done(),
			skipsEdge: (edge) => stop.skips(edge),
			onEdges: (edges, errored) => reader.read(edges, errored),
		});
		return { reader, walked };
	});
	reportText(stream, counter);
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
	account: string,
): Promise<void> {
	const text = error instanceof Error ? error.message : String(error);
	// The browser names the address it could not open, and the activity log's
	// address holds the account id.
	const message = text.replace(
		new RegExp(`(?<!\\d)${account}(?!\\d)`, "g"),
		"(account)",
	);
	if (!ctx.reportStreamFailure) throw new Error(message);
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
	maxPages: Readonly<Record<string, number>>,
): Promise<void> {
	const open = async (url: string): Promise<PageSnapshot> => {
		await pause(services, NAVIGATION_DELAY_MS);
		return services.open(url);
	};
	const run = (snapshot: PageSnapshot): StreamRun => ({
		ctx,
		maxPages,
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
	maxPages: Readonly<Record<string, number>> = MAX_PAGES,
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
				await runStream(ctx, services, viewer, me, stream, maxPages);
			} catch (error) {
				if (isRunEndingError(error, "stream")) throw error;
				await failStream(ctx, stream, error, viewer.id);
			}
		}
	} finally {
		stopHeartbeat();
	}
}
