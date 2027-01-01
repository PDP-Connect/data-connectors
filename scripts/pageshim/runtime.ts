// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs a PDPP connector's probe() and collect() on the mobile PageShim host
// and maps PDPP protocol messages onto the shim's page API:
//   RECORD   -> streamed in bounded chunks when the host offers page.input;
//               otherwise buffered
//   PROGRESS -> page.setProgress
//   SKIP_RESULT -> an entry in result.errors
// Failure output matches mobile's legacy github-1.5.0.js: bad requestedScopes
// is a fatal protocol_violation, and a fatal error yields an empty result
// whose only error is that one, with the class inferred from its message.
//   STATE    -> awaited page.setData("STATE", ...) and retained for this run
//
// It does not call runConnector(): that is the stdio + Patchright runtime.
// It reuses makeEmitRecord, so record validation and scope filtering match
// the desktop path.
import {
	consentTimeFieldResolver,
	type ItemNotRead,
	itemNotRead,
	makeEmitRecord,
	type StreamScope,
	streamParentsOf,
	withholdsBoundedProgress,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RequestedStreamsOnly } from "../../packages/polyfill-connectors/src/requested-streams-only.ts";
import {
	isBoundedStreamScope,
	normalizeRequestedScopes,
	StreamCoverageObserver,
	type WholeStreamEvidence,
} from "../../packages/polyfill-connectors/src/stream-coverage.ts";
import { timeRangeUnsupportedReason } from "../../packages/polyfill-connectors/src/time-range.ts";
import { reportWaitTotals } from "../../packages/polyfill-connectors/src/wait-ledger.ts";
import {
	CollectionOutcome,
	fatalCollectionError,
	type ConnectorError,
} from "./collection-outcome.ts";

/** Set by build.mjs: the connector directory whose manifest declares the streams. */
declare const PAGESHIM_CONNECTOR_MANIFEST: string | undefined;
/** Set by build.mjs: streams whose manifest declares coverage_strategy === "full_inventory". */
declare const PAGESHIM_FULL_INVENTORY_STREAMS: readonly string[] | undefined;

/** The subset of the PageShim page API this adapter calls. */
export interface ShimPage {
	requestedScopes: () => string[];
	evaluate: (code: string) => Promise<unknown>;
	goto: (url: string) => Promise<null>;
	sleep: (ms: number) => Promise<void>;
	setData: (key: string, value: unknown) => Promise<void>;
	setProgress: (p: unknown) => Promise<void>;
	showBrowser: (url?: string) => Promise<{ headed: boolean }>;
	goHeadless: () => Promise<void>;
	httpFetch: (
		url: string,
		opts?: unknown,
	) => Promise<{
		ok: boolean;
		status: number;
		text: string;
		json: unknown;
		headers: Record<string, string>;
	}>;
	promptUser: (
		msg: string,
		check: () => Promise<boolean>,
		interval?: number,
	) => Promise<boolean>;
	readZipEntryChunk?: (
		handle: string | null,
		entryName: string,
		offset: number,
		length: number,
	) => Promise<{ ok: boolean; text?: string; error?: string }>;
}

type Msg = { type: string; [k: string]: unknown };
type Rec = Record<string, unknown>;

const PAGE_BRIDGE_MAX_UNITS = 256 * 1024;
// JSON text is escaped again when the platform bridge serializes its envelope.
// Leave room for that second encoding and the message fields.
const RESULT_CHUNK_MAX_UNITS = 125 * 1024;
const MAX_TIMING_BRIDGE_CALLS = 32;
const EVALUATE_INLINE_MAX_UNITS = 64 * 1024;
// A slice is JSON text that the bridge escapes again, so it uses the request
// bound mobile-host-v1 amendment A4 sets for escape-heavy chunks: twice this
// stays under PAGE_BRIDGE_MAX_UNITS.
const EVALUATE_CHUNK_MAX_UNITS = 120 * 1024;
// Slice reads in flight for one large evaluation result.
const EVALUATE_READS_IN_FLIGHT = 4;
const EVALUATE_RESULT_MAX_UNITS = 64 * 1024 * 1024;
const ERROR_TEXT_MAX_UNITS = 4 * 1024;
const EVALUATE_RESULT_STORE = "__pdppPageshimEvaluateResults";
const DEFAULT_BRIDGE_CALL_TIMEOUT_MS = 30_000;
// Navigation (`goto`) on slow residential proxies can legitimately exceed 30s
// (RSS bounds page.goto with a 45-60s floor). Scale `goto` to 2.5x the base
// bridge timeout (75s at default 30s) so slow loads are bounded by the host's
// own nav timeout while hung bridges still fail cleanly (and fast test overrides
// like 50ms stay fast at 125ms).
const GOTO_BRIDGE_TIMEOUT_MULTIPLIER = 2.5;

declare const PAGESHIM_BRIDGE_CALL_TIMEOUT_MS: number;

// Calls that wait for a person, not for the host. The host bounds them with
// its own login wait, so the per-call bridge timeout does not apply.
const USER_WAIT_CALLS = new Set<PropertyKey>(["promptUser"]);

// Result messages the host answers only after it has saved the finished scope.
// A stream-sync host saves the previous scope before it acknowledges
// result:scope-done, and a large scope can take longer than one bridge call is
// allowed. The host bounds each save with its own write timeout and answers
// even when the save fails, so the per-call bridge timeout does not apply.
const HOST_PACED_RESULT_KEYS = new Set<unknown>(["result:scope-done"]);

function waitsOnHostPacing(property: PropertyKey, args: unknown[]): boolean {
	return (
		USER_WAIT_CALLS.has(property) ||
		(property === "setData" && HOST_PACED_RESULT_KEYS.has(args[0]))
	);
}

export function bridgeCallTimeoutFor(
	property: PropertyKey,
	baseTimeoutMs: number,
): number {
	return property === "goto"
		? Math.round(baseTimeoutMs * GOTO_BRIDGE_TIMEOUT_MULTIPLIER)
		: baseTimeoutMs;
}

export function withBridgeCallTimeout(
	shim: ShimPage,
	onBridgeCall: (
		method: string,
		args: unknown[],
		result: unknown,
		elapsedMs: number,
	) => void,
	overrideTimeoutMs?: number,
): ShimPage {
	const baseTimeoutMs =
		typeof overrideTimeoutMs === "number" && overrideTimeoutMs > 0
			? overrideTimeoutMs
			: typeof PAGESHIM_BRIDGE_CALL_TIMEOUT_MS === "number" &&
					PAGESHIM_BRIDGE_CALL_TIMEOUT_MS > 0
				? PAGESHIM_BRIDGE_CALL_TIMEOUT_MS
				: DEFAULT_BRIDGE_CALL_TIMEOUT_MS;
	return new Proxy(shim, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (property === "requestedScopes" || typeof value !== "function")
				return value;
			return async (...args: unknown[]) => {
				const started = performance.now();
				let timer: ReturnType<typeof setTimeout> | undefined;
				let result: unknown;
				try {
					if (waitsOnHostPacing(property, args)) {
						result = await value.apply(target, args);
						return result;
					}
					const callTimeoutMs = bridgeCallTimeoutFor(property, baseTimeoutMs);
					result = await Promise.race([
						value.apply(target, args),
						new Promise<never>((_, reject) => {
							timer = setTimeout(
								() =>
									reject(
										new Error(
											`PageShim bridge call ${String(property)} timed out after ${callTimeoutMs}ms`,
										),
									),
								callTimeoutMs,
							);
						}),
					]);
					return result;
				} finally {
					if (timer) clearTimeout(timer);
					try {
						onBridgeCall(
							String(property),
							args,
							result,
							performance.now() - started,
						);
					} catch {
						// Measurement must not change bridge-call behavior.
					}
				}
			};
		},
	}) as ShimPage;
}

// Shells that offer page.input (the thin host) accept the result:begin,
// result:chunk and result:done messages. Older shells take one whole result
// message. A host page can be a Proxy that throws on unknown members, so a
// throw means "absent".
function hostAcceptsStreamedResults(page: ShimPage): boolean {
	try {
		return typeof (page as { input?: unknown }).input === "function";
	} catch {
		return false;
	}
}

// A host that reads result:done.covered drops a stream left out of it unless it
// says it keeps that stream's records. Vana Mobile 2.1.27 (Personal Server
// 1.50.24) drops them, so a run with no whole-stream attestation saved nothing.
// A host opts in with a page member that returns true synchronously. Any other
// host gets no covered list and settles every stream the run finished, as
// before covered existed.
function hostKeepsUncoveredStreams(page: ShimPage): boolean {
	try {
		const keeps = (page as { keepsUncoveredStreams?: unknown }).keepsUncoveredStreams;
		return typeof keeps === "function" && keeps.call(page) === true;
	} catch {
		return false;
	}
}

function boundedPageEvaluate(shim: ShimPage) {
	let nextId = 0;
	return async (code: string): Promise<unknown> => {
		if (code.length > PAGE_BRIDGE_MAX_UNITS / 4) {
			throw new Error(
				`PageShim evaluation request exceeds ${PAGE_BRIDGE_MAX_UNITS / 4} UTF-16 code units`,
			);
		}
		const id = `pageshim-${nextId++}`;
		const wrapped = `(async () => {
			let value;
			try {
				value = await (${code});
				const json = JSON.stringify(value);
				if (json === undefined) return { type: "undefined" };
				if (json.length > ${EVALUATE_RESULT_MAX_UNITS}) {
					return { type: "too-large", length: json.length };
				}
				if (json.length <= ${EVALUATE_INLINE_MAX_UNITS}) {
					return { type: "value", value };
				}
				const store = globalThis[${JSON.stringify(EVALUATE_RESULT_STORE)}] ||
					(globalThis[${JSON.stringify(EVALUATE_RESULT_STORE)}] = Object.create(null));
				store[${JSON.stringify(id)}] = json;
				return { type: "chunked", id: ${JSON.stringify(id)}, length: json.length };
			} catch (error) {
				return { type: "error", message: String(error?.message ?? error).slice(0, 1000) };
			}
		})()`;
		const response = (await shim.evaluate(wrapped)) as {
			type?: string;
			value?: unknown;
			id?: string;
			length?: number;
			message?: string;
		};
		if (response?.type === "undefined") return undefined;
		if (response?.type === "value") return response.value;
		if (response?.type === "too-large") {
			throw new Error(
				`PageShim evaluation result is ${response.length} UTF-16 code units; the per-item limit is ${EVALUATE_RESULT_MAX_UNITS}`,
			);
		}
		if (response?.type === "error") {
			throw new Error(
				`PageShim evaluation failed: ${response.message ?? "unknown error"}`,
			);
		}
		if (
			response?.type !== "chunked" ||
			response.id !== id ||
			typeof response.length !== "number" ||
			!Number.isSafeInteger(response.length) ||
			(response.length ?? 0) <= EVALUATE_INLINE_MAX_UNITS ||
			(response.length ?? 0) > EVALUATE_RESULT_MAX_UNITS
		) {
			throw new Error(
				"PageShim evaluation returned an invalid transfer marker",
			);
		}

		const length = response.length;
		const readPiece = async (offset: number): Promise<string> => {
			const end = Math.min(offset + EVALUATE_CHUNK_MAX_UNITS, length);
			const piece = await shim.evaluate(
				`globalThis[${JSON.stringify(EVALUATE_RESULT_STORE)}]?.[${JSON.stringify(id)}]?.slice(${offset}, ${end}) ?? null`,
			);
			if (typeof piece !== "string" || piece.length !== end - offset) {
				throw new Error(
					"PageShim evaluation chunk exceeded its transfer bound",
				);
			}
			return piece;
		};
		const chunks: string[] = [];
		try {
			// Keep a few slice reads in flight; each read is one bridge round trip.
			for (
				let offset = 0;
				offset < length;
				offset += EVALUATE_CHUNK_MAX_UNITS * EVALUATE_READS_IN_FLIGHT
			) {
				const offsets: number[] = [];
				for (
					let at = offset;
					at < length && offsets.length < EVALUATE_READS_IN_FLIGHT;
					at += EVALUATE_CHUNK_MAX_UNITS
				)
					offsets.push(at);
				chunks.push(...(await Promise.all(offsets.map(readPiece))));
			}
			const json = chunks.join("");
			if (json.length !== response.length) {
				throw new Error(
					"PageShim evaluation chunks did not match their declared size",
				);
			}
			return JSON.parse(json);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(`PageShim evaluation transfer failed: ${reason}`);
		} finally {
			// Cleanup only frees page memory; the caller need not wait a round trip.
			void shim
				.evaluate(
					`delete globalThis[${JSON.stringify(EVALUATE_RESULT_STORE)}]?.[${JSON.stringify(id)}]`,
				)
				.catch(() => undefined);
		}
	};
}

/** The Playwright `Page` members that connectors on this target call, over the shim. */
export function playwrightPageFacade(shim: ShimPage) {
	const evaluateInPage = boundedPageEvaluate(shim);
	const evaluate = (fn: unknown, arg?: unknown): Promise<unknown> =>
		evaluateInPage(
			typeof fn === "function"
				? `(${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`
				: String(fn),
		);
	const hostRequest = async (
		url: string,
		method: "GET" | "POST",
		headers?: Record<string, string>,
		body?: string,
	) => {
		const r = await shim.httpFetch(url, {
			method,
			...(headers ? { headers } : {}),
			...(body !== undefined ? { body } : {}),
		});
		return {
			ok: () => r.ok,
			status: () => r.status,
			text: async () => r.text,
			json: async () => r.json,
			headers: () => r.headers,
			dispose: async () => {},
		};
	};
	const facade = {
		goto: async (url: string, _opts?: unknown) => {
			await shim.goto(url);
			return null; // Playwright returns a Response; the shim returns nothing.
		},
		content: async () =>
			(await evaluateInPage("document.documentElement.outerHTML")) as string,
		evaluate,
		waitForFunction: async (
			fn: unknown,
			arg: unknown,
			opts?: { timeout?: number; polling?: number },
		) => {
			const timeout = opts?.timeout ?? 30_000;
			const started = Date.now();
			for (;;) {
				// The handle holds the value this read saw; jsonValue() does
				// not read the page again, so it cannot see a later value.
				const value = await evaluate(fn, arg);
				if (value)
					return { jsonValue: async () => value, dispose: async () => {} };
				if (Date.now() - started >= timeout)
					throw new Error(`waitForFunction timed out after ${timeout}ms`);
				await shim.sleep(
					typeof opts?.polling === "number" ? opts.polling : 200,
				);
			}
		},
		// A timer in the runner, not a bridge call: the bridge-call timeout
		// does not bound it.
		waitForTimeout: (ms: number) =>
			new Promise<void>((resolve) => setTimeout(resolve, ms)),
		// The phone has no input events (`page_input`), so a click is a
		// script click on the first match. Like Playwright's actionability
		// check, it waits until the target is attached, visible, enabled and
		// reachable, and fails with the reason if the target never gets there.
		locator: (selector: string) => ({
			count: async () =>
				(await evaluate(
					(s: string) => document.querySelectorAll(s).length,
					selector,
				)) as number,
			first: () => ({
				click: async (opts?: { timeout?: number }) => {
					for (const key of Object.keys(opts ?? {}))
						if (key !== "timeout")
							throw new Error(`locator_click_unsupported_option: ${key}`);
					const timeout = opts?.timeout ?? 30_000;
					// Playwright reads 0 as "no limit"; a run must not wait
					// without one.
					if (
						typeof timeout !== "number" ||
						!Number.isFinite(timeout) ||
						timeout <= 0
					)
						throw new Error(
							`locator_click_invalid_timeout: ${String(timeout)}`,
						);
					const deadline = performance.now() + timeout;
					const pageDeadline = Date.now() + timeout;
					for (;;) {
						const outcome = (await evaluate(({ selector, pageDeadline }: { selector: string; pageDeadline: number }) => {
							const element = document.querySelector<HTMLElement>(selector);
							if (!element) return "missing";
							const box = element.getBoundingClientRect();
							if (
								box.width === 0 ||
								box.height === 0 ||
								getComputedStyle(element).visibility !== "visible"
							)
								return "hidden";
							if (
								element.matches(":disabled") ||
								element.closest('[aria-disabled="true"]')
							)
								return "disabled";
							element.scrollIntoView({ block: "center", behavior: "instant" });
							// Like Playwright, test the center of the part inside the
							// viewport: a target wider or taller than the screen has
							// its own center off screen, where nothing is hit.
							const { x, y, width, height } = element.getBoundingClientRect();
							const left = Math.max(x, 0);
							const top = Math.max(y, 0);
							const right = Math.min(x + width, window.innerWidth);
							const bottom = Math.min(y + height, window.innerHeight);
							if (right <= left || bottom <= top) return "obscured";
							const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
							if (!element.contains(hit)) return "obscured";
							// A bridge retry may arrive in the page after its caller's deadline.
							if (Date.now() >= pageDeadline) return "timeout";
							element.click();
							return "clicked";
						}, { selector, pageDeadline })) as string;
						if (outcome === "clicked") return;
						if (outcome === "timeout")
							throw new Error(`locator_click_target_timeout: ${selector}`);
						// No new check starts at or after the deadline, so a
						// target that becomes clickable late is not clicked.
						const remaining = deadline - performance.now();
						if (remaining > 0) await shim.sleep(Math.min(100, remaining));
						if (performance.now() >= deadline)
							throw new Error(`locator_click_target_${outcome}: ${selector}`);
					}
				},
			}),
		}),
		context: () => ({
			// GET and POST are one host request; the host applies the same
			// origin rules to both.
			request: {
				get: (url: string, opts?: { headers?: Record<string, string> }) =>
					hostRequest(url, "GET", opts?.headers),
				post: async (
					url: string,
					opts?: { data?: unknown; headers?: Record<string, string> },
				) => {
					if (opts?.data !== undefined && typeof opts.data !== "string")
						throw new Error(
							"request.post on PageShim sends string data only",
						);
					return hostRequest(url, "POST", opts?.headers, opts?.data);
				},
			},
		}),
	};
	// A member the facade lacks reads as undefined, as a `typeof` probe
	// expects, and is recorded so the harness can fail on it.
	return new Proxy(facade, {
		get(t, k) {
			if (k in t) return (t as Record<string | symbol, unknown>)[k];
			if (typeof k === "string")
				(globalThis as { __pdppStubHits?: string[] }).__pdppStubHits?.push(
					`Page.${k} (facade)`,
				);
			return undefined;
		},
	});
}

export interface PageshimConnector {
	/** Scope prefix, e.g. "github". */
	platform: string;
	/** Every scope the connector serves, e.g. "github.profile". */
	scopes: string[];
	/** The connector manifest's semver. */
	version: string;
	loginUrl: string;
	loginMessage: string;
	validateRecord: Parameters<typeof makeEmitRecord>[0]["validateRecord"];
	probe: (page: ReturnType<typeof playwrightPageFacade>) => Promise<boolean>;
	/** Optional one-time navigation before the first probe; repeated probes must be observational. */
	prepareProbe?: (
		page: ReturnType<typeof playwrightPageFacade>,
	) => Promise<void>;
	/** Runs before makeEmitRecord snapshots per-stream resource selection. */
	prepareRequested?: (
		requested: Parameters<typeof makeEmitRecord>[0]["requested"],
	) => void;
	collect: (ctx: Record<string, unknown>) => Promise<void>;
	/** PDPP records of one stream -> the scope payload the host stores. */
	toScope: (stream: string, records: Rec[]) => unknown;
	/** Generic collectors use successful STATE to acknowledge empty covered ranges. */
	emptyScopeFromCheckpoint?: boolean;
	/** Optional incremental form for connectors whose scope value is one record array. */
	streamScopeRecords?: {
		/** Large streams first; the connector's other streams follow in scope order. Later streams remain buffered until the active scope closes. */
		order: string[];
		/** The scope value's array key, matching `toScope`. Defaults to "records". */
		arrayKey?: string;
		/** Per-record cleanup matching `toScope`, when required. */
		toRecord?: (stream: string, record: Rec) => unknown;
		summarizeCounts: (counts: Record<string, number>) => {
			count: number;
			label: string;
			details: unknown;
		};
	};
	/** The host's `exportSummary`, computed from the finished scopes. */
	summarize: (scopes: Record<string, unknown>) => {
		count: number;
		label: string;
		details: unknown;
	};
}

class FatalRunError extends Error {
	readonly telemetryError: ConnectorError;
	constructor(telemetryError: ConnectorError) {
		super(telemetryError.reason);
		this.telemetryError = telemetryError;
	}
}

/** github-1.5.0.js resolveRequestedScopes. */
function resolveRequestedScopes(
	raw: unknown,
	connector: PageshimConnector,
): string[] {
	if (raw == null) return [...connector.scopes];
	const fatal = (reason: string) =>
		new FatalRunError({
			errorClass: "protocol_violation",
			reason,
			disposition: "fatal",
			phase: "init",
		});
	if (!Array.isArray(raw) || raw.length === 0)
		throw fatal(
			`${connector.platform} connector received an empty or invalid requestedScopes array.`,
		);
	const deduped = [...new Set(raw as string[])];
	const invalid = deduped.filter((s) => !connector.scopes.includes(s));
	if (invalid.length > 0)
		throw fatal(
			`${connector.platform} connector received unsupported requestedScopes: ${invalid.join(", ")}.`,
		);
	return deduped;
}

/** Give the runtime and the collector one snapshot of the optional host metadata. */
function withScopeEntriesSnapshot(page: ShimPage): ShimPage {
	let snapshot: { value: unknown } | undefined;
	return new Proxy(page, {
		get(target, property, receiver) {
			if (property !== "requestedScopeEntries") return Reflect.get(target, property, receiver);
			return () => {
				if (snapshot) return snapshot.value;
				let read: unknown;
				try {
					read = Reflect.get(target, property, receiver);
				} catch {
					// Older hosts reject access to bridge members they do not offer.
					read = undefined;
				}
				snapshot = { value: typeof read === "function" ? read.call(target) : undefined };
				return snapshot.value;
			};
		},
	});
}

function readHostScopeEntries(page: ShimPage, selected: string[]): Map<string, StreamScope> {
	const entries = (page as ShimPage & { requestedScopeEntries?: () => unknown }).requestedScopeEntries?.();
	if (entries === undefined) return new Map();
	if (!Array.isArray(entries)) throw new Error("invalid requested scope metadata");
	return normalizeRequestedScopes(
		entries.map(entry => typeof entry === "string" ? { name: entry } : entry),
		new Set(selected),
	);
}

/** What the host hands a run: the checkpoints an earlier run saved, and
 * whether it saves the ones this run sends. */
type HostState = {
	initialState: Record<string, unknown>;
	supportsState: boolean;
};

/**
 * The one way an entry runs on the PageShim host. The build's footer calls
 * `__pageshimMain(page, initialState, supportsState)`; this passes the host's
 * saved state into the run, so an entry supplies only its connector config.
 * `makeConnector` receives the page for configs that read from it.
 */
export function definePageShimEntry(
	makeConnector: (page: ShimPage) => PageshimConnector,
): void {
	(globalThis as Record<string, unknown>).__pageshimMain = (
		page: ShimPage,
		initialState: unknown,
		supportsState: unknown,
	) => {
		const host = withScopeEntriesSnapshot(page);
		return runOnPageShim(host, makeConnector(host), {
			initialState:
				initialState !== null &&
				typeof initialState === "object" &&
				!Array.isArray(initialState)
					? (initialState as Record<string, unknown>)
					: {},
			supportsState: supportsState === true,
		});
	};
}

async function runOnPageShim(
	pageShim: ShimPage,
	connector: PageshimConnector,
	{ initialState, supportsState }: HostState,
): Promise<void> {
	let observeBridgeCall:
		| ((
				method: string,
				args: unknown[],
				result: unknown,
				elapsedMs: number,
		  ) => void)
		| null = null;
	const shim = withBridgeCallTimeout(
		pageShim,
		(method, args, result, elapsedMs) =>
			observeBridgeCall?.(method, args, result, elapsedMs),
	);
	const page = playwrightPageFacade(shim);
	let requestedScopes = [...connector.scopes];
	let initError: unknown = null;
	try {
		requestedScopes = resolveRequestedScopes(shim.requestedScopes(), connector);
	} catch (error) {
		initError = error;
	}
	const prefix = `${connector.platform}.`;
	const scopeByStream = new Map(
		connector.scopes
			.filter((scope) => scope.startsWith(prefix))
			.map((scope) => [scope.slice(prefix.length), scope]),
	);
	const requested = new Map<string, StreamScope>(
		requestedScopes
			.filter((s) => s.startsWith(prefix))
			.map((s) => [
				s.slice(prefix.length),
				{
					name: s.slice(prefix.length),
				},
			]),
	);
	const hostBounded = new Set<string>();
	if (!initError) {
		try {
			for (const scope of readHostScopeEntries(pageShim, requestedScopes).values())
				if (isBoundedStreamScope(scope)) hostBounded.add(scope.name.slice(prefix.length));
		} catch (error) {
			initError = error;
		}
	}
	if (!initError && connector.prepareRequested) {
		try {
			connector.prepareRequested(requested);
		} catch (error) {
			initError = error;
		}
	}
	const records: Record<string, Rec[]> = {};
	const state: Record<string, unknown> = {};
	for (const [stream, scope] of scopeByStream)
		if (Object.hasOwn(initialState, scope)) state[stream] = initialState[scope];
	const coverage = new StreamCoverageObserver(requested, false, hostBounded);
	const outcome = new CollectionOutcome(prefix, requested.keys());
	const streamedStreams = new Set<string>();
	// A thin host accepts streamed results only (mobile-host-v1 amendment A6).
	const streamingHost = hostAcceptsStreamedResults(pageShim);
	const reportsCovered = hostKeepsUncoveredStreams(pageShim);
	const streamConfig =
		connector.streamScopeRecords && streamingHost
			? connector.streamScopeRecords
			: null;
	const streamOrder = streamConfig
		? [
				...streamConfig.order,
				...[...scopeByStream.keys()].filter(
					(stream) => !streamConfig.order.includes(stream),
				),
			]
		: [];
	const pendingRecords: Record<string, Rec[]> = {};
	const streamCounts = outcome.counts;
	let streamProtocolUsed = false;
	let legacyResultAccepted = false;
	let activeStream: string | null = null;
	let activeSequence = 0;
	let activeRecordCount = 0;
	let activeChunkConversationIds = new Set<string>();
	// Record text waiting for a full chunk. One bridge message per record made
	// a large ChatGPT run cost two host round trips per message record.
	let pendingStreamText = "";
	let pendingChunkSpans: { id: string; start: number; end: number }[] = [];
	let streamedScopeCount = 0;
	let streamFailure: Error | null = null;
	let streamSendFailed = false;
	const conversationTimings = new Map<
		string,
		{
			providerFetchMs: number;
			jsProcessMs: number;
			bridgeMs: number;
			bridgeCalls: string[];
			bridgeCallsOmitted: number;
			processed: boolean;
			completed: boolean;
			bridgeBytes: number;
			roundTrips: number;
			ackMs: number;
			bytes: number;
		}
	>();
	let activeTimingConversationIds: string[] = [];
	(globalThis as Record<string, unknown>).__pdppPageshimDetailFetched = (
		conversationId: string,
		_providerDetailMs: number,
		providerFetchMs: number,
	) => {
		const current = conversationTimings.get(conversationId);
		if (current) current.providerFetchMs += providerFetchMs;
		else {
			conversationTimings.set(conversationId, {
				providerFetchMs,
				jsProcessMs: 0,
				bridgeMs: 0,
				bridgeCalls: [],
				bridgeCallsOmitted: 0,
				processed: false,
				completed: false,
				bridgeBytes: 0,
				roundTrips: 0,
				ackMs: 0,
				bytes: 0,
			});
		}
	};
	(globalThis as Record<string, unknown>).__pdppPageshimDetailProcessed = (
		conversationId: string,
		processingMs: number,
	) => {
		const timing = conversationTimings.get(conversationId);
		if (timing) {
			timing.jsProcessMs += processingMs;
			timing.processed = true;
		}
	};
	(globalThis as Record<string, unknown>).__pdppPageshimSetTimingConversation =
		(conversationIds: string[] | null) => {
			if (
				conversationIds === null &&
				activeTimingConversationIds.length === 1
			) {
				const timing = conversationTimings.get(activeTimingConversationIds[0]);
				if (timing?.processed) timing.completed = true;
			}
			activeTimingConversationIds = conversationIds ?? [];
			if (conversationIds === null) finishCompletedTimings();
			for (const id of activeTimingConversationIds) {
				if (!conversationTimings.has(id)) {
					conversationTimings.set(id, {
						providerFetchMs: 0,
						jsProcessMs: 0,
						bridgeMs: 0,
						bridgeCalls: [],
						bridgeCallsOmitted: 0,
						processed: false,
						completed: false,
						bridgeBytes: 0,
						roundTrips: 0,
						ackMs: 0,
						bytes: 0,
					});
				}
			}
		};
	const utf8Bytes = (value: unknown): number => {
		try {
			const text =
				typeof value === "string" ? value : (JSON.stringify(value) ?? "");
			return new TextEncoder().encode(text).length;
		} catch {
			return 0;
		}
	};
	observeBridgeCall = (method, args, result, elapsedMs) => {
		const chunkIds =
			method === "setData" && args[0] === "result:chunk"
				? [...activeChunkConversationIds]
				: [];
		const recipients = chunkIds.length ? chunkIds : activeTimingConversationIds;
		if (recipients.length === 0) return;
		const requestBytes = utf8Bytes(args);
		const responseBytes = utf8Bytes(result);
		const label =
			method === "setData" && typeof args[0] === "string"
				? `setData(${args[0]})`
				: method;
		for (const id of recipients) {
			const timing = conversationTimings.get(id);
			if (!timing) continue;
			timing.roundTrips++;
			timing.bridgeMs += elapsedMs;
			timing.ackMs += elapsedMs;
			if (timing.bridgeCalls.length < MAX_TIMING_BRIDGE_CALLS) {
				timing.bridgeCalls.push(
					`${label}:${elapsedMs.toFixed(1)}ms/${requestBytes}+${responseBytes}B`,
				);
			} else timing.bridgeCallsOmitted++;
			timing.bridgeBytes += requestBytes + responseBytes;
		}
	};
	const sendStreamMessage = async (
		key: string,
		value: unknown,
	): Promise<void> => {
		try {
			if (
				JSON.stringify(["setData", [key, value]]).length > PAGE_BRIDGE_MAX_UNITS
			)
				throw new Error("PageShim result metadata exceeds the bridge limit");
			await shim.setData(key, value);
		} catch (error) {
			streamSendFailed = true;
			streamFailure = error instanceof Error ? error : new Error(String(error));
			throw streamFailure;
		}
	};
	const sendStreamText = async (
		scope: string,
		text: string,
		spans: typeof pendingChunkSpans = [],
	): Promise<void> => {
		for (let offset = 0; offset < text.length; ) {
			let end = Math.min(offset + RESULT_CHUNK_MAX_UNITS, text.length);
			if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end--;
			const piece = text.slice(offset, end);
			activeChunkConversationIds = new Set(
				spans
					.filter((span) => span.start < end && span.end > offset)
					.map((span) => span.id),
			);
			await sendStreamMessage("result:chunk", {
				scope,
				sequence: activeSequence,
				text: piece,
			});
			activeSequence++;
			offset = end;
		}
	};
	// Send buffered record text: only whole chunks unless `all` is set.
	// Flushes run one at a time so chunk text keeps its order.
	let streamFlushChain: Promise<void> = Promise.resolve();
	const flushStreamText = (all: boolean): Promise<void> => {
		const run = streamFlushChain.then(() => flushStreamTextNow(all));
		streamFlushChain = run.catch(() => undefined);
		return run;
	};
	const flushStreamTextNow = async (all: boolean): Promise<void> => {
		if (activeStream === null) return;
		const scope = `${prefix}${activeStream}`;
		let end = all
			? pendingStreamText.length
			: pendingStreamText.length -
				(pendingStreamText.length % RESULT_CHUNK_MAX_UNITS);
		if (end === 0) return;
		if (
			end < pendingStreamText.length &&
			isHighSurrogate(pendingStreamText.charCodeAt(end - 1))
		)
			end--;
		const text = pendingStreamText.slice(0, end);
		pendingStreamText = pendingStreamText.slice(end);
		const spans = pendingChunkSpans;
		pendingChunkSpans = spans
			.filter((span) => span.end > end)
			.map((span) => ({
				...span,
				start: Math.max(0, span.start - end),
				end: span.end - end,
			}));
		try {
			await sendStreamText(scope, text, spans);
		} finally {
			activeChunkConversationIds.clear();
			finishCompletedTimings();
		}
	};
	const beginStreamScope = async (stream: string): Promise<void> => {
		const scope = `${prefix}${stream}`;
		streamProtocolUsed = true;
		await sendStreamMessage("result:begin", { scope });
		streamedStreams.add(stream);
		activeStream = stream;
		activeSequence = 0;
		activeRecordCount = 0;
		activeChunkConversationIds = new Set();
		pendingStreamText = `{${JSON.stringify(streamConfig?.arrayKey ?? "records")}:[`;
		pendingChunkSpans = [];
	};
	const appendStreamRecord = async (
		stream: string,
		record: Rec,
	): Promise<void> => {
		if (activeStream !== stream)
			throw new Error("PageShim stream scope order changed");
		try {
			const value = streamConfig?.toRecord
				? streamConfig.toRecord(stream, record)
				: record;
			const serialized = JSON.stringify(value);
			if (serialized === undefined)
				throw new Error("PageShim stream record could not be serialized");
			if (stream === "messages") {
				const conversationId = String(record.conversation_id ?? "");
				if (conversationId) {
					const timing = conversationTimings.get(conversationId);
					if (timing)
						timing.bytes += new TextEncoder().encode(serialized).length;
					pendingChunkSpans.push({
						id: conversationId,
						start: pendingStreamText.length,
						end:
							pendingStreamText.length +
							serialized.length +
							(activeRecordCount > 0 ? 1 : 0),
					});
				}
			}
			pendingStreamText +=
				activeRecordCount > 0 ? `,${serialized}` : serialized;
			activeRecordCount++;
			if (pendingStreamText.length >= RESULT_CHUNK_MAX_UNITS)
				await flushStreamText(false);
		} catch (error) {
			streamFailure = error instanceof Error ? error : new Error(String(error));
			throw streamFailure;
		}
	};
	let timingOrdinal = 0;
	const finishCompletedTimings = (all = false): void => {
		const pending = new Set(pendingChunkSpans.map((span) => span.id));
		for (const [id, timing] of conversationTimings) {
			if (
				!all &&
				(!timing.completed ||
					pending.has(id) ||
					activeChunkConversationIds.has(id) ||
					activeTimingConversationIds.includes(id))
			)
				continue;
			timingOrdinal++;
			console.info(
				`[chatgpt-timing] conversation=${timingOrdinal} providerFetchMs=${Math.round(timing.providerFetchMs)} jsProcessMs=${Math.round(timing.jsProcessMs)} bridgeCalls=${timing.bridgeCalls.join("|")} bridgeBytes=${timing.bridgeBytes} bridgeMs=${Math.round(timing.bridgeMs)} bridgeRoundTrips=${timing.roundTrips} shellAckMs=${Math.round(timing.ackMs)} bytes=${timing.bytes} bridgeCallsOmitted=${timing.bridgeCallsOmitted}`,
			);
			conversationTimings.delete(id);
		}
	};
	const finishStreamScope = async (): Promise<void> => {
		if (activeStream === null) return;
		const scope = `${prefix}${activeStream}`;
		pendingStreamText += "]}";
		await flushStreamText(true);
		await sendStreamMessage("result:scope-done", {
			scope,
			chunkCount: activeSequence,
		});
		if (activeStream === "messages") finishCompletedTimings(true);
		streamedScopeCount++;
		activeStream = null;
	};
	const isHighSurrogate = (unit: number): boolean =>
		unit >= 0xd800 && unit <= 0xdbff;
	const emitMessage = async (msg: Msg): Promise<void> => {
		if (streamFailure) throw streamFailure;
		coverage.observe(msg);
		switch (msg.type) {
			case "RECORD": {
				const stream = String(msg.stream);
				outcome.record(stream);
				if (streamConfig) {
					const target = streamOrder[0];
					if (!streamOrder.includes(stream))
						throw new Error(`PageShim stream serializer missing ${stream}`);
					if (stream === target) {
						if (activeStream === null) await beginStreamScope(stream);
						await appendStreamRecord(stream, msg.data as Rec);
					} else {
						pendingRecords[stream] ??= [];
						pendingRecords[stream].push(msg.data as Rec);
					}
				} else {
					records[stream] ??= [];
					records[stream].push(msg.data as Rec);
				}
				return;
			}
			case "STATE": {
				const stream = String(msg.stream);
				const scope = scopeByStream.get(stream);
				if (!scope) throw new Error(`unsupported STATE stream: ${stream}`);
				// Retain candidates until every late coverage veto has settled.
				outcome.checkpoint(stream, msg.cursor);
				state[stream] = msg.cursor;
				return;
			}
			case "SKIP_RESULT":
				outcome.skip(msg);
				return;
			case "DETAIL_COVERAGE":
				outcome.coverage(msg);
				return;
			case "DETAIL_GAP":
				outcome.detailGap(String(msg.stream));
				return;
			case "PROGRESS":
				await shim.setProgress({
					phase: { label: String(msg.stream ?? "collect") },
					message: String(msg.message ?? "").slice(0, ERROR_TEXT_MAX_UNITS),
					count: msg.count,
				});
				return;
			default:
				console.log(`pageshim: PDPP message ${msg.type} ignored`);
		}
	};
	const pendingStateWrites = new Set<Promise<void>>();
	let stateWriteFailure: Error | null = null;
	const requestedOnly = new RequestedStreamsOnly(
		requested.keys(),
		typeof PAGESHIM_CONNECTOR_MANIFEST === "string"
			? streamParentsOf(PAGESHIM_CONNECTOR_MANIFEST)
			: {},
	);
	const emit = async (sent: Msg): Promise<void> => {
		const shown = requestedOnly.shown(sent);
		// A second report is not kept, but it still contradicts the first one.
		if (shown.length === 0) coverage.observe(sent);
		await Promise.all(shown.map(emitShown));
	};
	const emitShown = (msg: Msg): Promise<void> => {
		const pending = emitMessage(msg);
		if (msg.type === "STATE") {
			const settled = pending.then(
				() => undefined,
				(error: unknown) => {
					stateWriteFailure ??=
						error instanceof Error ? error : new Error(String(error));
				},
			);
			pendingStateWrites.add(settled);
			void settled.finally(() => pendingStateWrites.delete(settled));
		}
		return pending;
	};
	const settleStateWrites = async (): Promise<void> => {
		while (pendingStateWrites.size > 0) {
			await Promise.all([...pendingStateWrites]);
		}
		if (stateWriteFailure) throw stateWriteFailure;
	};
	// time_range applies to each stream's manifest consent_time_field, as on
	// desktop. An unbuilt runtime has no manifest name and drops bounded
	// streams' records rather than guessing a field.
	const timeRangeFieldFor = consentTimeFieldResolver(
		typeof PAGESHIM_CONNECTOR_MANIFEST === "string"
			? PAGESHIM_CONNECTOR_MANIFEST
			: "",
	);
	const emitRecord = makeEmitRecord({
		requested: requested as never,
		emit: emit as never,
		emittedAt: new Date().toISOString(),
		validateRecord: connector.validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor,
	});
	// No phone host can store a single delete. A connector asks isRecordSelected
	// before it sends one; answering no makes it keep the entry and its id. A
	// record that the connector's schema accepts is data, even with `deleted`.
	const isDeleteMarker = (stream: string, data: Rec): boolean =>
		data.deleted === true &&
		connector.validateRecord?.(stream, data as never).ok === false;
	const result = (
		scopes: Record<string, unknown>,
		resultErrors: ConnectorError[],
	) => ({
		requestedScopes: [...requestedScopes],
		timestamp: new Date().toISOString(),
		version: connector.version,
		platform: connector.platform,
		exportSummary: connector.summarize(scopes),
		errors: resultErrors,
		...scopes,
	});

	try {
		if (initError) throw initError;
		await shim.setData("status", `Checking ${connector.platform} login...`);
		if (connector.prepareProbe) await connector.prepareProbe(page);
		if (!(await connector.probe(page))) {
			await page.goto(connector.loginUrl);
			await shim.showBrowser(connector.loginUrl);
			// promptUser throws when the host's login wait runs out.
			await shim.promptUser(
				connector.loginMessage,
				() => connector.probe(page),
				2000,
			);
			await shim.goHeadless();
		}
		await connector.collect({
			// As on desktop: no checkpoint or gap-recovery receipt once a record
			// was withheld at or after `until` in this run.
			emit: (msg: Msg) =>
				withholdsBoundedProgress(
					msg as never,
					emitRecord.withheldAtOrAfterUntil,
				)
					? emit({
							type: "PROGRESS",
							stream: msg.stream,
							message: `${msg.type} for ${String(msg.stream)} not saved: a record at or after the time range's end was withheld`,
						})
					: emit(msg),
			emitRecord: emitRecord.emit,
			isRecordSelected: (stream, data) =>
				!isDeleteMarker(stream, data) && emitRecord.isSelected(stream, data),
			page,
			progress: (message: string) =>
				shim.setProgress({
					phase: { label: "collect" },
					message: message.slice(0, ERROR_TEXT_MAX_UNITS),
				}),
			requested,
			// The phone stores no gaps, so an item that was not read is the
			// connector's plain skip, which keeps the list's old position.
			itemNotRead: (item: ItemNotRead) =>
				emit({ ...itemNotRead(item, new Set()), partial: true }),
			// Same message as the desktop runtime's reportStreamFailure. PageShim
			// has no failed DONE, so the SKIP_RESULT marks the result partial.
			reportStreamFailure: (
				stream: string,
				message: string,
				options: {
					diagnostics?: Record<string, unknown>;
					recoveryHint?: { action: string; retryable?: boolean };
					retryable?: boolean;
				} = {},
			) =>
				emit({
					type: "SKIP_RESULT",
					stream,
					reason: "stream_collection_failed",
					message,
					recovery_hint: {
						action: options.recoveryHint?.action ?? "retry_by_runtime",
						retryable:
							options.recoveryHint?.retryable ?? options.retryable === true,
					},
					...(options.diagnostics === undefined
						? {}
						: { diagnostics: options.diagnostics }),
				}),
			state,
		});
		await Promise.all(requestedOnly.heldPlaces<Msg>().map(emitShown));
		// Some connectors emit STATE without awaiting the returned promise. Drain
		// those host acknowledgements before committing the streamed result.
		await settleStateWrites();
		// Ranges arrive during collect(). A bounded stream that cannot apply its
		// range (no timestamp consent field, or a bound that is not an instant)
		// had its records withheld; say so instead of an empty success, as the
		// desktop runtime does before collection.
		for (const [stream, scope] of requested) {
			const unsupported = timeRangeUnsupportedReason(
				stream,
				scope.time_range,
				timeRangeFieldFor(stream),
			);
			if (unsupported !== null)
				await emit({
					type: "SKIP_RESULT",
					stream,
					reason: "scope_not_supported",
					message: unsupported,
				});
		}
		const withheld = emitRecord.withheldAtOrAfterUntil;
		const { covered, wholeStreamEvidence: evidence } = coverage.finish(withheld);
		const boundedStreams = new Set(hostBounded);
		for (const [stream, scope] of requested)
			if (isBoundedStreamScope(scope)) boundedStreams.add(stream);
		const finalized = outcome.finalize(boundedStreams, withheld);
		const errors = finalized.errors;
		await reportScopeCounts(shim, finalized.streams, outcome.counts);
		const outcomesByStream = new Map(
			finalized.streams.map((stream) => [stream.stream, stream]),
		);
		const fullInventoryStreams =
			typeof PAGESHIM_FULL_INVENTORY_STREAMS !== "undefined"
				? new Set(PAGESHIM_FULL_INVENTORY_STREAMS)
				: null;
		const wholeStreamEvidence: Record<string, WholeStreamEvidence> =
			Object.fromEntries(
				Object.entries(evidence)
					// Withhold populated inventory proof until a run names the account
					// it read. Verified empty inventories still need their proof saved.
					.filter(([stream, proof]) => proof.considered === 0 &&
						(fullInventoryStreams === null || fullInventoryStreams.has(stream)))
					.map(([stream, proof]) => [`${prefix}${stream}`, proof]),
			);
		const sendDone = (
			scopeCount: number,
			exportSummary: unknown,
		): Promise<void> =>
			sendStreamMessage("result:done", {
				scopeCount,
				exportSummary,
				errors,
				...(reportsCovered ? { covered } : {}),
				wholeStreamEvidence,
			});
		const completionStatus = (summary: { count: number; label: string }) =>
			`${finalized.partial ? "Partial:" : "Complete!"} ${summary.count} ${summary.label}`;
		const flushCheckpoints = async (): Promise<void> => {
			if (!supportsState) return;
			for (const stream of finalized.streams) {
				if (stream.checkpoint !== undefined)
					await shim.setData("STATE", {
						type: "STATE",
						stream: stream.scope,
						cursor: stream.checkpoint.cursor,
					});
			}
		};
		if (streamFailure) throw streamFailure;
		if (streamConfig) {
			await finishStreamScope();
			for (const stream of streamOrder) {
				const buffered = pendingRecords[stream] ?? [];
				// A confirmed-empty stream still sends its scope, empty, so the
				// host can tell "collected, none" from "not collected". A
				// windowed stream is not: no rows in the window says nothing
				// about older ones.
				const final = outcomesByStream.get(stream);
				const confirmedEmpty =
					(final?.confirmedEmptyInventory === true ||
						Object.hasOwn(evidence, stream)) &&
					!streamedStreams.has(stream);
				if (buffered.length === 0 && !confirmedEmpty) continue;
				await beginStreamScope(stream);
				for (const record of buffered) await appendStreamRecord(stream, record);
				await finishStreamScope();
			}
			if (streamedScopeCount > 0) {
				await flushCheckpoints();
				const exportSummary = streamConfig.summarizeCounts(streamCounts);
				await sendDone(streamedScopeCount, exportSummary);
				await shim.setData("status", completionStatus(exportSummary));
				return;
			}
		}
		const scopes: Record<string, unknown> = {};
		for (const [stream, recs] of Object.entries(records))
			scopes[`${prefix}${stream}`] = connector.toScope(stream, recs);
		// A successful checkpoint proves coverage of this window, even when no
		// rows exist in it. An empty scope is only this run's payload; requested
		// bounds and deferred/partial errors still describe its coverage.
		for (const stream of finalized.streams) {
			if (connector.emptyScopeFromCheckpoint && stream.emptyFromCheckpoint)
				scopes[stream.scope] ??= connector.toScope(stream.stream, []);
			// A host clears a stream on whole-stream evidence only for a scope it received.
			if (streamingHost && Object.hasOwn(evidence, stream.stream))
				scopes[stream.scope] ??= connector.toScope(stream.stream, []);
		}
		// An omitted scope still carries its incomplete outcome on thin hosts.
		if (streamingHost && Object.keys(scopes).length === 0) {
			for (const stream of finalized.streams) {
				if (stream.partial)
					scopes[stream.scope] = connector.toScope(stream.stream, []);
			}
		}
		if (streamingHost) {
			// The host rejects a stream without scopes, so a run that collected
			// nothing reports its reason as a run error instead.
			const scopeEntries = Object.entries(scopes);
			if (scopeEntries.length === 0)
				throw new Error(errors[0]?.reason ?? "no records collected");
			for (const [scope, value] of scopeEntries) {
				const text = JSON.stringify(value);
				if (text === undefined)
					throw new Error(`PageShim scope ${scope} could not be serialized`);
				streamProtocolUsed = true;
				await sendStreamMessage("result:begin", { scope });
				activeSequence = 0;
				await sendStreamText(scope, text);
				await sendStreamMessage("result:scope-done", {
					scope,
					chunkCount: activeSequence,
				});
			}
			await flushCheckpoints();
			const exportSummary = connector.summarize(scopes);
			await sendDone(scopeEntries.length, exportSummary);
			await shim.setData("status", completionStatus(exportSummary));
			return;
		}
		const done = result(scopes, errors);
		const serialized = JSON.stringify(done);
		if (serialized.length > RESULT_CHUNK_MAX_UNITS) {
			throw new Error(
				`PageShim result exceeds the ${RESULT_CHUNK_MAX_UNITS}-unit legacy bridge limit; this host does not accept streamed results`,
			);
		}
		await shim.setData("result", done);
		legacyResultAccepted = true;
		await flushCheckpoints();
		await shim.setData("status", completionStatus(done.exportSummary));
	} catch (error) {
		const reason = (
			error instanceof Error ? error.message : String(error)
		).slice(0, ERROR_TEXT_MAX_UNITS);
		const fatal =
			error instanceof FatalRunError
				? error.telemetryError
				: fatalCollectionError(error, reason);
		// Keep the records collected before the failure in the host's partial
		// result, as when every record was sent on its own.
		if (!streamSendFailed) await flushStreamText(true).catch(() => undefined);
		// A legacy payload can already back committed checkpoints. Preserve it
		// after a later STATE or status failure, reporting the error separately.
		// Only a run with no accepted payload may emit an empty fatal result.
		if (!streamProtocolUsed && !streamingHost && !legacyResultAccepted)
			await shim.setData("result", result({}, [fatal]));
		await shim.setData("error", fatal.reason);
	} finally {
		reportWaitTotals();
		const hits = [
			...new Set(
				(globalThis as { __pdppStubHits?: string[] }).__pdppStubHits ?? [],
			),
		];
		console.log(`[pageshim] stubHits=${JSON.stringify(hits)}`);
	}
}

/**
 * What each requested stream found, as `page.setData("scopeCounts", ...)`:
 * `{<scope>: {found, ok}}`, ok false when the stream was skipped, left
 * uncovered or has a detail gap. Hosts read it to tell an account that is
 * empty (every stream answered, found nothing) from a connector that could
 * not read (a stream failed), which an empty result alone cannot. Sent only
 * after collect() returned; never fails the run.
 */
async function reportScopeCounts(
	shim: { setData: (key: string, value: unknown) => Promise<void> },
	streams: readonly { stream: string; scope: string; partial: boolean }[],
	counts: Readonly<Record<string, number>>,
): Promise<void> {
	if (streams.length === 0 || streams.length > 64) return;
	const report: Record<string, { found: number; ok: boolean }> = {};
	for (const stream of streams)
		report[stream.scope] = {
			found: counts[stream.stream] ?? 0,
			ok: !stream.partial,
		};
	try {
		await shim.setData("scopeCounts", report);
	} catch {
		// A host that refuses the key loses only the detail, not the run.
	}
}
