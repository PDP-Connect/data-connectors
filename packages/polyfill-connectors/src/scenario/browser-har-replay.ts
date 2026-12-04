// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * REPLAY half of the `"recorded-browser"` driver — HAR-backed browser
 * network replay for connectors that drive their own HTTP traffic through
 * `page.evaluate(fetch)` inside a Patchright browser context (chatgpt,
 * amazon, and every other browser-driven connector), where the existing
 * `recorded-http` driver's `globalThis.fetch`/`node:http` preload
 * (subprocess-fetch-preloads.ts) structurally cannot see anything: that
 * traffic never touches the connector Node process's own fetch/http/net —
 * it originates inside the browser's own JS engine.
 *
 * OWNERSHIP NOTE: this module does NOT edit src/browser-launch.ts or
 * bin/scenario-record.ts (owned by the sibling RECORD-half lane). Instead it
 * follows the exact pattern subprocess-fetch-preloads.ts's REPLAY preload
 * already established for `node:http`/`node:net`: a NODE_OPTIONS preload
 * module, installed via `--import` BEFORE the connector subprocess's own
 * code (and therefore before its `import("./browser-launch.ts") ->
 * import("patchright")` chain) ever runs, that patches patchright's
 * `chromium` `BrowserType` PROTOTYPE method `launchPersistentContext` —
 * confirmed empirically (own-property-descriptor probe) writable/
 * configurable on the prototype, and — because `import("patchright")` is a
 * cached singleton within one process — visible to every LATER dynamic
 * import of the same module, including browser-launch.ts's own. This is the
 * same "Node's built-in/vendored module namespace objects are mutable, and a
 * later import sees an earlier import's patch" property
 * `writeReplayBridgePreload` already documents and relies on for
 * `node:http`.
 *
 * ─── SCOPE: DATA MAPPING, NOT CHOREOGRAPHY ─────────────────────────────────
 *
 * See format.ts's `ScenarioBrowserNetworkDriver` doc comment for the full
 * statement — restated here because it drives every design choice below:
 * this driver replays NETWORK TRAFFIC into the connector's real browser
 * context via Playwright's `routeFromHAR`, then proves the connector's
 * DATA MAPPING (recorded responses -> emitted RECORDs) exactly the way
 * `recorded-http` proves it for fetch traffic — using the SAME
 * `verifyScenario`/RECORD-STATE-trace oracle in verify.ts, unchanged. It
 * does NOT attempt to prove click/navigation choreography deterministic:
 * anti-bot JS and timer nondeterminism make that non-reproducible across two
 * separate browser runs even against an identical HAR, so this driver never
 * tries. `claims.ts` enforces the consequence structurally (recorded-browser
 * can never reach the canonical `recorded_replay` claim) and via a mandatory
 * staleness limitation on every earned `diagnostic_replay: PASS`.
 *
 * ─── EGRESS DENIAL SCOPE (mirrors subprocess-fetch-preloads.ts's stance) ───
 *
 * `notFound: "abort"` on `context.routeFromHAR` is REQUIRED, never optional
 * (this module never constructs the options object without it) — an
 * unmatched request must fail loudly, never silently fall through to the
 * real network, exactly like `recorded-http`'s `ScenarioEgressDeniedError`
 * posture for a connector calling `node:http` directly. `serviceWorkers:
 * "block"` closes a real HAR-replay-specific gap `routeFromHAR` alone does
 * not: a page-registered service worker can intercept fetches BEFORE they
 * reach Playwright's routing layer and serve them from its own cache or let
 * them reach the real network, silently bypassing `notFound: "abort"`'s
 * egress-denial guarantee. Blocking service workers entirely for a replay
 * context closes that gap at the same layer this driver already controls
 * (context creation), rather than trying to detect/intercept SW-originated
 * requests after the fact.
 *
 * NOT CAPTURED/REPLAYED — WebSocket/EventSource/SSE traffic and browser
 * download events. See format.ts's `ScenarioBrowserNetworkDriver` doc
 * comment for why (Playwright's HAR machinery is HTTP request/response
 * only; download bodies can bypass route interception) and the standing
 * fleet fact backing the decision not to build for them (zero of this
 * package's connectors use either surface as of this driver's
 * introduction). If that ever changes, THIS is the file that needs a new
 * interception layer — noted here so the gap is a documented boundary, not
 * a silent one.
 *
 * ─── SESSION STATE (storage_state_path) ────────────────────────────────────
 *
 * Capture runs against a WARM persistent profile — the connector's page-side
 * JS decides whether it's logged in from real cookie/localStorage state, not
 * from anything this harness controls. A `launchPersistentContext` profile
 * directory does carry its own on-disk cookie jar, but the REPLAY profile
 * (a scenario-evidence-workspace-scoped throwaway directory — see
 * `browserReplayProfileDir`) starts genuinely empty; without an explicit
 * storage-state injection, the app takes the login-wall path and every
 * subsequent request the page issues misses the HAR entirely (the
 * login-wall page's own requests were never recorded), which surfaces as a
 * confusing CASCADE of unrelated `notFound: "abort"` aborts instead of one
 * clear diagnosis. `assertStorageStateUsable` (below) checks this BEFORE any
 * browser launches and fails with one specific, named reason instead.
 *
 * ─── CLOCK (fixed_now) ──────────────────────────────────────────────────
 *
 * Connectors compute date-window request params (e.g. a 30-day scope
 * window) from wall-clock "now" — a HAR captured today therefore encodes
 * URLs that will stop matching a live-clock replay the moment enough real
 * time has passed for the window to shift. `run.clock.fixed_now` (format.ts,
 * pre-existing, driver-neutral) is the SAME mechanism `recorded-http` replay
 * already uses for the connector Node process's own `Date.now()`/timers
 * (subprocess-fetch-preloads.ts's REPLAY preload, gated on
 * `PDPP_SCENARIO_CLOCK_FIXED_NOW_ENV`) — this module extends that, it does
 * not invent a parallel clock. TWO clocks need pinning for a browser
 * scenario, and this module pins BOTH from the same `fixed_now`:
 *   (1) the connector Node PROCESS clock — this preload's generated source
 *       includes the identical `Date`/`setTimeout`/`setInterval` patch
 *       `writeReplayBridgePreload` installs (necessarily duplicated, not
 *       imported — this preload's source is serialized into a standalone
 *       `.mjs` module that runs in a separate OS process with no access to
 *       this package's module graph, the same constraint that file's own
 *       doc comment states for `scaleReplayDelayMs`);
 *   (2) the in-PAGE clock — Playwright's `context.clock.install({time})`
 *       (called once per created context, inside the patched
 *       `launchPersistentContext` wrapper below), which patches the
 *       browser's own `Date`/timers for every page in that context. Without
 *       this, a browser-side date computation (many connectors build their
 *       date-window query params via in-page `new Date()`, not Node-side)
 *       would keep drifting from the HAR's capture time even though the
 *       Node-side clock was pinned.
 *
 * ─── NO AUTOMATIC RE-RECORD/REFRESH ────────────────────────────────────────
 *
 * This module has no code path that re-captures, refreshes, or extends a
 * HAR/storage-state file's validity — no timer-based re-record (the failure
 * mode VCR's `re_record_interval` and similar "cassette" tooling exhibit:
 * a passing replay can silently mean "the cassette was quietly
 * re-recorded a moment ago", not "this exact evidence still matches").
 * Re-capture is scenario-record.ts's job (the sibling lane), triggered only
 * by an explicit human-run command — never something this replay path
 * decides to do on a schedule, on a miss, or on staleness. The staleness
 * limitation (claims.ts's `buildBrowserStalenessLimitation`) exists
 * BECAUSE this module refuses to paper over the problem automatically.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ScenarioRun } from "./format.ts";
import { PDPP_SCENARIO_CLOCK_FIXED_NOW_ENV } from "./subprocess-fetch-preloads.ts";

/**
 * ─── ISOLATED REPLAY PROFILE (never the connector's live `~/.pdpp/profiles`) ──
 *
 * `browser-launch.ts`'s `acquireIsolatedBrowser` always calls
 * `localChromium.launchPersistentContext(isolatedDir, ...)` with
 * `isolatedDir` resolved from `PDPP_BROWSER_PROFILE_ROOT` (default
 * `~/.pdpp/profiles/<profileName>`) — the OWNER'S REAL, PERSISTENT browser
 * profile, the one their live capture/record runs (and any other connector
 * invocation) actually write session cookies into. Reproduced directly: a
 * replay launched against that path hangs for the full watchdog timeout
 * behind that profile's own lock file (patchright's persistent-context lock,
 * `<userDataDir>/SingletonLock`) whenever anything else touched the profile
 * recently, and — even when it doesn't hang — is not hermetic: replay is
 * supposed to prove the DATA MAPPING recorded in `storage_state_path`/the
 * HAR, not "whatever session state happens to be on disk on the machine
 * running verify today". `context.setStorageState(...)` below seeds the
 * REPLAY context correctly, but only fixes correctness if that context was
 * never launched against the live profile in the first place — seeding a
 * context that has already read the live profile's on-disk cookie jar at
 * launch does not undo that read.
 *
 * The wrapper below therefore ignores the `userDataDir` argument
 * `acquireIsolatedBrowser` passes (the real profile path) and substitutes a
 * fresh, empty, per-run temp directory — never seeded from anything but
 * `context.setStorageState(STORAGE_STATE_PATH)` immediately after launch.
 * This closes all three problems named in the task that motivated it:
 * correctness (replay evidence is ONLY the captured storage state, never
 * ambient live-profile disk state), reliability (a fresh mkdtemp directory
 * has no pre-existing `SingletonLock` to contend with), and safety (replay
 * can now structurally never read from OR write to the owner's real
 * profile directory — it never opens it at all).
 *
 * Cleaned up via `process.once("exit", ...)` (synchronous — the only
 * lifecycle hook guaranteed to run before the subprocess actually exits;
 * an async `finally` in the connector's own code is not something this
 * preload controls) rather than left for the OS temp-dir janitor, matching
 * this module's existing cleanup discipline for its own generated preload
 * file (bin/scenario-verify.ts's `runBrowserCollector` `finally` block).
 * Unique per LAUNCH CALL — `mkdtempSync`'s own random-suffix guarantee, the
 * same primitive `createScenarioEvidenceWorkspace` (subprocess-fetch-
 * preloads.ts) already relies on for collision-free naming — so two
 * concurrent replay subprocesses, or one subprocess whose connector calls
 * `acquireIsolatedBrowser` more than once in a single run, never collide on
 * the same directory.
 *
 * ─── THIS DRIVER DOES NOT SCALE setTimeout/setInterval (Date IS still pinned) ──
 *
 * `writeReplayBridgePreload`'s (subprocess-fetch-preloads.ts) REPLAY-side
 * `REPLAY_TIME_SCALE` timer scaling exists to compress the CONNECTOR's own
 * pacing/backoff waits (`politeDelay`, governor pacing, inline
 * `PAGE_DELAY_MS` sleeps) — every one of those is built on the global
 * `setTimeout`/`setInterval`. Reproduced directly, in three escalating
 * probes, while making replay actually work end-to-end against a real
 * captured scenario: that same global `setTimeout` is ALSO what
 * patchright/Playwright's OWN internal API timeouts are built on —
 * `launchPersistentContext({timeout})`, `page.goto({timeout})`,
 * `locator.click({timeout})`, `waitForSelector`, effectively every
 * Playwright call that accepts a `timeout` option. With scaling installed,
 * a `launchPersistentContext({timeout: 180000})` call failed after ~1800ms
 * of REAL time (180000 / 100 = 1800) — and even after narrowing the fix to
 * restore real timers around JUST that one call, `page.goto({timeout:
 * 10000})` against the routed HAR immediately afterward failed the same way
 * (10000 / 100 = 100ms real). `recorded-http` never hits this: its preload
 * scales the SAME timers but never drives a real patchright instance
 * in-process at all — the fetch/http mocking there has nothing to do with
 * Playwright's own timeout machinery. `recorded-browser` is the first
 * driver to put a real, live-for-the-whole-run Playwright instance and this
 * scaling patch in the same process, and Playwright timeouts fire
 * throughout a run's entire lifetime (every navigation, every wait), not
 * only at launch — there is no single call boundary narrow enough to wrap
 * with a temporary real-timer restore without either missing some
 * Playwright call (still broken) or wrapping so broadly that the
 * connector's OWN pacing waits stop being scaled anyway (defeating the
 * point).
 *
 * Decision: this driver's preload installs NO `setTimeout`/`setInterval`
 * scaling at all — real timers throughout, for both Playwright's internals
 * and the connector's own pacing waits. This is the SAFER of the two
 * choices, not merely the simpler one: this file's own module doc
 * ("SCOPE: DATA MAPPING, NOT CHOREOGRAPHY") already establishes that this
 * driver never attempts deterministic click/navigation TIMING — only the
 * DATA proven by routeFromHAR matters — so real time elapsing during
 * navigation/interaction is not a correctness problem here the way a
 * skipped connector-code wait might be. The cost is bounded: browser-driven
 * connectors' own explicit pacing is small relative to page-load time
 * (reddit's, for example, is a single 500ms `politeDelay` between pages —
 * see connectors/reddit/index.ts's `PAGE_DELAY_MS`), so real replay time
 * here is dominated by real Chromium page-load/network-idle waits either
 * way, not by whether a 500ms pacing sleep was compressed to 5ms.
 * `Date`/`Date.now()` pinning (this file's module doc comment, "CLOCK")
 * stays — it is a VALUE read (needed so a connector's in-page date-window
 * computation matches the HAR's capture time), not a deadline-timer
 * mechanism, and a separate direct probe confirmed patching `Date` alone
 * (no timer scaling) does not perturb `launchPersistentContext` or
 * `page.goto` timeout behavior at all.
 */

/**
 * Generated module written by `writeBrowserHarReplayPreload` below does
 * `await import("patchright")` — a BARE specifier, unlike every other
 * preload this package generates (subprocess-fetch-preloads.ts's preloads
 * only import `node:*` builtins, which need no package resolution at all).
 * Node resolves a bare specifier by walking UP from the IMPORTING module's
 * own path looking for the nearest `node_modules` containing it. Writing
 * this file into `workspace.dir` (a `mkdtempSync(join(tmpdir(), ...))`
 * directory — see subprocess-fetch-preloads.ts's `createScenarioEvidenceWorkspace`)
 * would put it under `os.tmpdir()`, OUTSIDE this package tree entirely: that
 * walk reaches `/` and never finds this package's `node_modules/patchright`,
 * so the generated preload's own `import("patchright")` dies with
 * `ERR_MODULE_NOT_FOUND` before any of its patching ever runs. Reproduced
 * directly; not a hypothetical.
 *
 * This is the IDENTICAL defect class commit 2b674fdf1 fixed for
 * bin/scenario-cli.test.ts's generated connector fixtures (which import
 * src/connector-runtime.ts -> @pdpp/connector-protocol and hit the same
 * resolution walk, failing with ERR_PACKAGE_PATH_NOT_EXPORTED instead). That
 * fix's convention is reused verbatim here: write the file inside THIS
 * package tree, under the repo's existing gitignored `tmp/` (root
 * `.gitignore`'s bare `tmp/` line already matches
 * `packages/polyfill-connectors/tmp/`), with unique per-run naming so
 * concurrent runs never collide, and 0600 permissions matching this
 * function's existing security posture (this evidence is
 * `capture.privacy_class: "local-only"` — see subprocess-fetch-preloads.ts's
 * "Secure evidence workspace" module doc comment). Deliberately NARROWER
 * than that precedent: only THIS preload file moves — `workspace` (the 0700
 * mkdtemp evidence workspace) is untouched and still holds the HAR/
 * storage-state paths' resolution base, the UDS bridge socket, and
 * everything `runReplaySubprocess`'s network-namespace isolation binds —
 * none of which import anything and so none of which need to live inside
 * the package tree.
 *
 * ALTERNATIVE CONSIDERED — resolve patchright's absolute path in the PARENT
 * process (where resolution already works) and bake that path into the
 * generated `import(...)` call instead of moving the file: rejected in favor
 * of relocation. Baking in an absolute path freezes today's install layout
 * (e.g. pnpm's `.pnpm/patchright@<version>/node_modules/patchright/...`)
 * into generated source; a different install layout (npm/yarn classic
 * flat node_modules, a different pnpm hoist config, Yarn PnP where
 * `import.meta.resolve` behaves differently or virtual paths are involved)
 * could resolve to something this preload's baked-in path no longer matches,
 * or that patchright's own internal asset/binary lookups (relative to ITS
 * own module location) don't expect to be imported from. Writing the file
 * inside the package tree instead lets Node's ordinary resolution algorithm
 * do the work fresh every run, in every environment — no dependency on how
 * the parent process happened to resolve it.
 */
const PACKAGE_TMP_DIR = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"tmp",
);

function packageScratchDir(): string {
	mkdirSync(PACKAGE_TMP_DIR, { recursive: true });
	return PACKAGE_TMP_DIR;
}

/**
 * Thrown when a `recorded-browser` run's `environment.network` is missing
 * required fields, or when `har_path`/`storage_state_path` don't resolve to
 * a readable file relative to the scenario's own directory. A distinct,
 * named error class (not a generic `Error`) so `bin/scenario-verify.ts` can
 * report it the same plain-verdict way `ScenarioValidationError` and
 * `WatchdogTimeoutError` already are — a missing/misconfigured evidence
 * file is a diagnosed pre-flight verdict, not a crash in this module's own
 * code.
 */
export class BrowserReplayEvidenceError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "BrowserReplayEvidenceError";
	}
}

const browserReplayReportSchema = z.object({
	fallbackMatchCount: z.number().int().nonnegative(),
	incompleteBodyReplayCount: z.number().int().nonnegative(),
	incompleteBodyAbortCount: z.number().int().nonnegative(),
	bodyReplayStatuses: z.object({
		substituted: z.record(z.string(), z.number().int().nonnegative()),
		aborted: z.record(z.string(), z.number().int().nonnegative()),
	}),
});

export type BrowserReplayReport = z.infer<typeof browserReplayReportSchema>;

export function readBrowserReplayReport(path: string): BrowserReplayReport {
	try {
		const report = browserReplayReportSchema.parse(
			JSON.parse(readFileSync(path, "utf8")),
		);
		const sum = (counts: Record<string, number>): number =>
			Object.values(counts).reduce((total, count) => total + count, 0);
		if (
			sum(report.bodyReplayStatuses.substituted) !==
				report.incompleteBodyReplayCount ||
			sum(report.bodyReplayStatuses.aborted) !== report.incompleteBodyAbortCount
		) {
			throw new Error("inconsistent outcome counts");
		}
		return report;
	} catch (cause) {
		throw new BrowserReplayEvidenceError(
			"browser replay evidence report missing or invalid; fallback and abort outcomes are unavailable",
			{ cause },
		);
	}
}

interface ResolvedBrowserEvidence {
	fixedNowIso: string | undefined;
	harEntryCount: number;
	harPath: string;
	storageStatePath: string;
}

interface HarLog {
	log?: { entries?: unknown[] };
}

/** Counts HTTP entries in a HAR file at `harPath` — used only to cross-check
 *  the scenario's own declared `har_entry_count` (see
 *  `resolveBrowserEvidence`), not as this module's primary evidence source
 *  (the format field is — see wire-registry.ts's `DRIVER_EVIDENCE_POLICIES`
 *  doc comment for why the pre-flight evidence-sufficiency check reads the
 *  declared count rather than re-parsing the file). A HAR that fails to
 *  parse as JSON, or has no `log.entries` array, counts as zero rather than
 *  throwing here — `assertHarUsable` (the actual pre-flight gate) is what
 *  turns "zero" into a named failure; this helper just counts.
 */
function countHarEntries(harPath: string): number {
	let parsed: HarLog;
	try {
		parsed = JSON.parse(readFileSync(harPath, "utf8")) as HarLog;
	} catch {
		return 0;
	}
	const entries = parsed.log?.entries;
	return Array.isArray(entries) ? entries.length : 0;
}

/** The subset of a HAR entry's shape the APIRequestContext → HAR bridge
 *  (see `findApiRequestHarMatch`/`buildApiResponseFromHarEntry` below, and
 *  `installApiRequestContextHarBridge`'s generated-source mirror in
 *  `writeBrowserHarReplayPreload`) reads. */
export interface ApiRequestHarEntry {
	request?: { method?: unknown; url?: unknown };
	response?: {
		content?: { encoding?: unknown; text?: unknown };
		headers?: readonly { name?: unknown; value?: unknown }[];
		status?: unknown;
		statusText?: unknown;
	};
}

/**
 * Finds the HAR entry a `context.request` (Playwright `APIRequestContext`)
 * call should be served from — the pure matching rule
 * `installApiRequestContextHarBridge`'s generated-source mirror
 * duplicates inline inside the subprocess preload (that duplication is
 * necessarily by copy, not import — see this file's "APIRequestContext →
 * HAR bridge" module comment and `writeBrowserHarReplayPreload`'s own doc
 * comment on why a generated preload can't import this package's module
 * graph). Exported and unit-tested here specifically so the ONE place the
 * matching logic can be verified deterministically is a plain function
 * call, not a spawned browser subprocess.
 *
 * An EXACT match (method + full URL including the query string) wins
 * whenever one exists. Only for `GET` does this fall back to the
 * highest-scoring same-origin-and-pathname entry that shares at least one
 * query parameter NAME with the live request (zero shared names is "not a
 * plausible match", never guessed) — scored by how many of those shared
 * names also agree in VALUE, ties broken by file order. A mutating method
 * never falls back: it must match exactly or not at all.
 */
export function findApiRequestHarMatch(
	entries: readonly ApiRequestHarEntry[],
	method: string,
	urlString: string,
): ApiRequestHarEntry | undefined {
	for (const entry of entries) {
		if (entry.request?.method === method && entry.request?.url === urlString) {
			return entry;
		}
	}
	if (method !== "GET") {
		return undefined;
	}
	let live: URL;
	try {
		live = new URL(urlString);
	} catch {
		return undefined;
	}
	const liveKeys = new Set(live.searchParams.keys());
	let best: ApiRequestHarEntry | undefined;
	let bestScore = -1;
	for (const entry of entries) {
		if (
			entry.request?.method !== method ||
			typeof entry.request.url !== "string"
		) {
			continue;
		}
		let candidate: URL;
		try {
			candidate = new URL(entry.request.url);
		} catch {
			continue;
		}
		if (
			candidate.origin !== live.origin ||
			candidate.pathname !== live.pathname
		) {
			continue;
		}
		const sharedKeys = [...liveKeys].filter((k) =>
			candidate.searchParams.has(k),
		);
		if (sharedKeys.length === 0) {
			continue;
		}
		const score = sharedKeys.filter(
			(k) => live.searchParams.get(k) === candidate.searchParams.get(k),
		).length;
		if (score > bestScore) {
			bestScore = score;
			best = entry;
		}
	}
	return best;
}

/**
 * A HAR entry as `sequentialHarResponseGroups` reads it: the request's
 * method, URL and body, the response's status and body, and start time.
 */
export interface SequentialHarEntry {
	request?: {
		bodySize?: unknown;
		headers?: readonly { name?: unknown; value?: unknown }[];
		method?: unknown;
		postData?: { text?: unknown };
		url?: unknown;
	};
	response?: {
		content?: { encoding?: unknown; text?: unknown };
		headers?: readonly { name?: unknown; value?: unknown }[];
		redirectURL?: unknown;
		status?: unknown;
	};
	startedDateTime?: unknown;
}

const sha256 = (value: string): string =>
	createHash("sha256").update(value).digest("hex");

/** The multipart boundary of a content-type value, as Playwright reads it. */
function multipartBoundary(contentType: unknown): string | undefined {
	if (
		typeof contentType !== "string" ||
		!contentType.includes("multipart/form-data")
	) {
		return undefined;
	}
	return /boundary=(\S+)/.exec(contentType)?.[1];
}

/**
 * The identity a recorded or live request is replayed by: method, URL and
 * the request body (hashed). A multipart body is compared without its
 * boundary, which is random per request, as Playwright's own HAR matcher
 * does. Two POSTs to one GraphQL URL with different bodies are different
 * requests and never share a sequence.
 */
export function sequentialHarRequestKey(
	method: unknown,
	url: unknown,
	postData: unknown,
	contentType?: unknown,
): string {
	const body = typeof postData === "string" ? postData : "";
	const boundary = multipartBoundary(contentType);
	const normalized = boundary ? body.replaceAll(boundary, "") : body;
	return `${String(method)} ${String(url)} ${sha256(normalized)}`;
}

function headerValue(
	headers: readonly { name?: unknown; value?: unknown }[] | undefined,
	name: string,
): unknown {
	return headers?.find((header) => String(header.name).toLowerCase() === name)
		?.value;
}

/**
 * A recorded request that HAD a body the HAR kept no text for (a binary
 * octet-stream upload): its identity cannot be known, so it is never
 * sequenced and stays with routeFromHAR.
 */
function hasOpaqueBody(entry: SequentialHarEntry): boolean {
	const text = entry.request?.postData?.text;
	const bodySize = entry.request?.bodySize;
	return (
		typeof bodySize === "number" &&
		bodySize > 0 &&
		!(typeof text === "string" && text.length > 0)
	);
}

/** Status plus the hash of the actual response body (not its size). */
function responseIdentity(entry: SequentialHarEntry): string {
	const content = entry.response?.content;
	const text = typeof content?.text === "string" ? content.text : "";
	return `${String(entry.response?.status)}:${String(headerValue(entry.response?.headers, "location") ?? entry.response?.redirectURL ?? "")}:${String(content?.encoding ?? "")}:${sha256(text)}`;
}

/**
 * `routeFromHAR` answers every request with the FIRST matching entry, so a
 * URL the connector polls (an export status that answered 404 and later 200)
 * replays "not ready" forever. This groups entries by full request identity
 * (`sequentialHarRequestKey`) and returns, in recorded order, the groups
 * whose responses DIFFER in status or body content; the replay preload
 * serves those in order (the last one repeats) and leaves every other
 * request to `routeFromHAR`. A group whose responses are all identical is
 * left out: order cannot change what it replays.
 *
 * The pure rule the generated preload's `installSequentialHarRoutes` mirrors
 * inline (by copy, not import; see `findApiRequestHarMatch`). The generated
 * copy is exercised directly in browser-har-replay.test.ts.
 */
export function sequentialHarResponseGroups<T extends SequentialHarEntry>(
	entries: readonly T[],
): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const entry of entries) {
		if (hasOpaqueBody(entry)) {
			continue;
		}
		const key = sequentialHarRequestKey(
			entry.request?.method,
			entry.request?.url,
			entry.request?.postData?.text,
			headerValue(entry.request?.headers, "content-type"),
		);
		const group = groups.get(key);
		if (group) {
			group.push(entry);
		} else {
			groups.set(key, [entry]);
		}
	}
	const sequential = new Map<string, T[]>();
	for (const [key, group] of groups) {
		if (group.length < 2 || new Set(group.map(responseIdentity)).size < 2) {
			continue;
		}
		const started = (entry: T): number =>
			Date.parse(String(entry.startedDateTime));
		sequential.set(
			key,
			[...group].sort((left, right) => started(left) - started(right)),
		);
	}
	return sequential;
}

/** Minimal `APIResponse` polyfill backing the bridge above — only the
 *  surface this package's current `context.request` callers use
 *  (`status`/`ok`/`text`/`json`/`dispose`; see the "APIRequestContext → HAR
 *  bridge" module comment for which connectors). Narrower is more honest
 *  than a speculative full polyfill of Playwright's real `APIResponse`. */
export function buildApiResponseFromHarEntry(entry: ApiRequestHarEntry): {
	body: () => Promise<Buffer>;
	dispose: () => Promise<void>;
	headers: () => Record<string, string>;
	json: () => Promise<unknown>;
	ok: () => boolean;
	status: () => number;
	statusText: () => string;
	text: () => Promise<string>;
	url: () => string;
} {
	const response = entry.response ?? {};
	const content = response.content ?? {};
	const rawText = typeof content.text === "string" ? content.text : "";
	const bodyBuffer =
		content.encoding === "base64"
			? Buffer.from(rawText, "base64")
			: Buffer.from(rawText, "utf8");
	const status = typeof response.status === "number" ? response.status : 0;
	return {
		body: () => Promise.resolve(bodyBuffer),
		dispose: () => Promise.resolve(),
		headers: () => {
			const out: Record<string, string> = {};
			for (const h of response.headers ?? []) {
				if (typeof h.name === "string" && typeof h.value === "string") {
					out[h.name.toLowerCase()] = h.value;
				}
			}
			return out;
		},
		json: () => Promise.resolve(JSON.parse(bodyBuffer.toString("utf8"))),
		ok: () => status >= 200 && status < 300,
		status: () => status,
		statusText: () =>
			typeof response.statusText === "string" ? response.statusText : "",
		text: () => Promise.resolve(bodyBuffer.toString("utf8")),
		url: () =>
			typeof entry.request?.url === "string" ? entry.request.url : "",
	};
}

/** Resolves a scenario-relative path (`har_path`/`storage_state_path`,
 *  format.ts's `ScenarioBrowserNetworkDriver`) against the scenario file's
 *  own directory — both fields are documented as "never absolute", but this
 *  still tolerates an absolute path defensively (`isAbsolute` short-circuit)
 *  rather than double-joining, since nothing in validate.ts rejects one. */
function resolveScenarioRelativePath(
	scenarioDir: string,
	relativeOrAbsolutePath: string,
): string {
	return isAbsolute(relativeOrAbsolutePath)
		? relativeOrAbsolutePath
		: join(scenarioDir, relativeOrAbsolutePath);
}

/**
 * Pre-flight gate — throws `BrowserReplayEvidenceError` with ONE specific,
 * named reason before any browser is launched, rather than letting a
 * missing/unreadable/empty evidence file degrade into the generic
 * unmatched-request-abort cascade this file's module doc describes. Called
 * once per run, before `runBrowserReplaySubprocess` below does anything
 * else.
 */
export function resolveBrowserEvidence(
	scenarioDir: string,
	run: ScenarioRun,
): ResolvedBrowserEvidence {
	const network = run.environment?.network;
	if (network?.driver !== "recorded-browser") {
		throw new BrowserReplayEvidenceError(
			`browser replay requires run.environment.network.driver === "recorded-browser" — this run declares ${JSON.stringify(network?.driver)}`,
		);
	}
	const {
		har_path: harPathRaw,
		storage_state_path: storageStatePathRaw,
		har_entry_count: declaredHarEntryCount,
	} = network;
	if (typeof harPathRaw !== "string" || harPathRaw.trim().length === 0) {
		throw new BrowserReplayEvidenceError(
			"browser replay requires run.environment.network.har_path — this run's is missing or empty",
		);
	}
	if (
		typeof storageStatePathRaw !== "string" ||
		storageStatePathRaw.trim().length === 0
	) {
		// The failure this module's module doc names explicitly: absence here
		// is the single most likely first failure (a HAR without its paired
		// session state), so it gets its own exact wording rather than folding
		// into a generic "missing field" message.
		throw new BrowserReplayEvidenceError(
			"browser replay requires the captured session state (run.environment.network.storage_state_path is missing or empty) " +
				"— without it, the replaying page takes the login-wall path and every subsequent request misses the HAR",
		);
	}
	const harPath = resolveScenarioRelativePath(scenarioDir, harPathRaw);
	const storageStatePath = resolveScenarioRelativePath(
		scenarioDir,
		storageStatePathRaw,
	);
	if (!existsSync(harPath)) {
		throw new BrowserReplayEvidenceError(
			`browser replay: HAR file not found at ${harPath} (run.environment.network.har_path)`,
		);
	}
	if (!existsSync(storageStatePath)) {
		throw new BrowserReplayEvidenceError(
			`browser replay requires the captured session state — storage_state_path ${storageStatePath} does not exist ` +
				"(run.environment.network.storage_state_path)",
		);
	}
	let storageStateParsed: unknown;
	try {
		storageStateParsed = JSON.parse(readFileSync(storageStatePath, "utf8"));
	} catch (err) {
		throw new BrowserReplayEvidenceError(
			`browser replay requires the captured session state — storage_state_path ${storageStatePath} is not valid JSON: ${
				err instanceof Error ? err.message : String(err)
			}`,
			{ cause: err },
		);
	}
	if (
		typeof storageStateParsed !== "object" ||
		storageStateParsed === null ||
		Array.isArray(storageStateParsed)
	) {
		throw new BrowserReplayEvidenceError(
			`browser replay requires the captured session state — storage_state_path ${storageStatePath} does not contain a storage-state object`,
		);
	}
	const harEntryCount =
		typeof declaredHarEntryCount === "number"
			? declaredHarEntryCount
			: countHarEntries(harPath);
	if (harEntryCount <= 0) {
		throw new BrowserReplayEvidenceError(
			`browser replay: HAR at ${harPath} declares har_entry_count ${JSON.stringify(declaredHarEntryCount)} — no recorded entries to replay`,
		);
	}
	return {
		harPath,
		storageStatePath,
		harEntryCount,
		fixedNowIso: run.clock?.fixed_now,
	};
}

/**
 * Writes the browser-replay NODE_OPTIONS preload module and returns its
 * path — the browser-driven sibling of `writeReplayBridgePreload`
 * (subprocess-fetch-preloads.ts), covering `patchright`'s
 * `launchPersistentContext` instead of `node:http`/`node:net`/`fetch`.
 *
 * The generated module:
 *   1. Patches `Date` (value only — `Date.now()`/`new Date()`) in the
 *      connector Node PROCESS, pinned to `fixedNowIso` when the scenario
 *      declares one. Deliberately does NOT patch `setTimeout`/`setInterval`
 *      the way `writeReplayBridgePreload` does — see this file's module doc
 *      comment, "THIS DRIVER DOES NOT SCALE setTimeout/setInterval", for the
 *      three-probe reproduction showing why: that scaling collides with
 *      Playwright/patchright's own internal per-call timeout machinery,
 *      which is built on the identical global `setTimeout` and live for a
 *      run's entire browser session, not just at launch.
 *   2. Dynamically imports `patchright` once, up front (winning the same
 *      "preload runs before the connector's own `import(...)`" race
 *      `writeReplayBridgePreload` already relies on for `node:http` — see
 *      this file's module doc comment for the empirical confirmation this
 *      also holds for patchright's `chromium` export).
 *   3. Replaces `chromium`'s PROTOTYPE `launchPersistentContext` with a
 *      wrapper that: substitutes a fresh isolated profile directory for
 *      whatever `userDataDir` the caller passed (this file's module doc
 *      comment, "ISOLATED REPLAY PROFILE"); calls the REAL implementation
 *      with `serviceWorkers: "block"` forced into the options (overriding
 *      anything the connector itself passed, since egress denial must not
 *      be optional); calls
 *      `context.setStorageState(storageStatePath)` on the returned context
 *      BEFORE returning it to the caller (browser-launch.ts's
 *      `acquireIsolatedBrowser`), so every page the connector later opens
 *      already carries the captured session; calls
 *      `context.routeFromHAR(harPath, { notFound: "abort" })`, REQUIRED —
 *      see this file's module doc comment; and, when `fixedNowIso` is set,
 *      calls `context.clock.install({ time: fixedNowIso })` so in-page date
 *      reads are pinned to the same instant the Node-process clock patch
 *      pins Date.now() to.
 *
 * Written into this package's own gitignored `tmp/` (via `packageScratchDir`
 * above), NOT into the caller's `ScenarioEvidenceWorkspace` — see this file's
 * module doc comment for why. `workspace` is therefore no longer a parameter
 * here (it would be unused — this package's `noUnusedParameters` tsconfig
 * option rejects that); the HAR/storage-state paths already come fully
 * resolved via `evidence`, so nothing else about this function's contract
 * depended on the workspace directory.
 */
export function writeBrowserHarReplayPreload(
	evidence: ResolvedBrowserEvidence,
	options: {
		fallbackReportPath?: string;
		/** `run.clock.trace` (format.ts) when the scenario recorded one —
		 *  see subprocess-fetch-preloads.ts's `createTraceReplayClock` doc
		 *  comment (this file's copy is "necessarily duplicated, not
		 *  imported", same as the rest of the clock-pin logic here). */
		clockTrace?: readonly number[];
		/** Written on exit with `{ beyondTraceCount }` — see
		 *  `createTraceReplayClock`'s doc comment. */
		clockReportPath?: string;
		/** The caller's fetch bridge (subprocess-fetch-preloads.ts's
		 *  `startFetchBridgeServer`) serving this run's recorded
		 *  `interactions`: the connector process's own `fetch` calls go
		 *  there instead of the network. `udsPath` when the subprocess is
		 *  network-namespace-isolated. */
		hostFetchBridge?: { udsPath?: string; url: string };
	} = {},
): string {
	const preloadFileName = `browser-har-replay-preload-${String(process.pid)}-${String(Date.now())}.mjs`;
	const src = `
// Captured at the very top, before ANY patching below (including the
// clock patch further down) — the one real reference this preload's own
// pre-arm clock pass-through uses. Module loading (this file's own
// remaining setup, tsx's own TS-transform work for the connector module
// and its dependents) happens before a run is armed and must see the
// real clock, identically to record, not the deterministic replay clock
// below.
// The clock trace is for the CONNECTOR's own clock reads. Patchright runs
// its driver in this process, and its internals (HAR tracer, network
// events, routing) read the clock a different number of times in record
// (remote CDP attach, HAR recording) and in replay (local launch,
// routeFromHAR); traced, those reads shift every later recorded value.
// So a read whose nearest caller outside this preload is patchright or
// playwright code, or one made while browser-launch.ts has paused the
// trace (browser acquire and release), sees the real clock, untraced.
const PRELOAD_URL = import.meta.url;
const BROWSER_LIBRARY_FRAME = /[\\\\/]node_modules[\\\\/](?:patchright|playwright)(?:-core)?[\\\\/]/;
const untracedClockRead = () => {
  if (globalThis.__pdppScenarioClockPaused) return true;
  const frames = String(new Error().stack ?? "").split("\\n").slice(1);
  for (const frame of frames) {
    if (frame.includes(PRELOAD_URL)) continue;
    return BROWSER_LIBRARY_FRAME.test(frame);
  }
  return false;
};
const realDateNowForClock = Date.now;
let clockArmed = false;
// Peeks at this process's own stdin for the START line WITHOUT consuming
// or altering what connector-runtime.ts's own readline interface reads
// from it (same mechanism, same "why this is safe," as
// subprocess-fetch-preloads.ts's writeRecordPreload/
// writeReplayBridgePreload — necessarily duplicated here too, since a
// generated \`.mjs\` string can't import from this package's module graph).
let stdinPeekBuffer = Buffer.alloc(0);
const armOnStartLine = (chunk) => {
  stdinPeekBuffer = Buffer.concat([stdinPeekBuffer, chunk]);
  let newlineAt = stdinPeekBuffer.indexOf(10);
  while (newlineAt !== -1) {
    const lineBytes = stdinPeekBuffer.subarray(0, newlineAt);
    stdinPeekBuffer = stdinPeekBuffer.subarray(newlineAt + 1);
    if (!clockArmed) {
      const line = lineBytes.toString("utf8").trim();
      if (line.length > 0) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && parsed.type === "START") {
            clockArmed = true;
            process.stdin.off("data", armOnStartLine);
          }
        } catch {
          // Not parseable JSON — not this listener's concern; the
          // runtime's own parser decides whether that is fatal.
        }
      }
    }
    newlineAt = stdinPeekBuffer.indexOf(10);
  }
};
process.stdin.on("data", armOnStartLine);

const HAR_PATH = ${JSON.stringify(evidence.harPath)};
// Written on process exit with { fallbackMatchCount } — see claims.ts's
// ApiRequestFallbackMatchLimitation and this file's "APIRequestContext →
// HAR bridge" module comment. Null when the caller didn't ask (every
// call site other than bin/scenario-verify.ts's recorded-browser replay
// path, if any is ever added, e.g. a future record-side use of this same
// preload shape).
const FALLBACK_REPORT_PATH = ${JSON.stringify(options.fallbackReportPath ?? null)};
let apiRequestFallbackMatchCount = 0;
let incompleteBodyReplayCount = 0;
let incompleteBodyAbortCount = 0;
const bodyReplayStatuses = { substituted: {}, aborted: {} };
function noteBodyReplay(outcome, responseStatus) {
  const status = Number.isInteger(responseStatus) ? String(responseStatus) : "unknown";
  const counts = bodyReplayStatuses[outcome];
  counts[status] = (counts[status] ?? 0) + 1;
  if (outcome === "substituted") incompleteBodyReplayCount += 1;
  else incompleteBodyAbortCount += 1;
}
if (FALLBACK_REPORT_PATH) {
  process.on("exit", () => {
    try {
      writeFileSync(
        FALLBACK_REPORT_PATH,
        JSON.stringify({ fallbackMatchCount: apiRequestFallbackMatchCount, incompleteBodyReplayCount, incompleteBodyAbortCount, bodyReplayStatuses }),
      );
    } catch {
      // Best-effort, same posture as this file's other process.on("exit")
      // cleanup — a report write failing must never crash an otherwise-
      // successful replay.
    }
  });
}
const STORAGE_STATE_PATH = ${JSON.stringify(evidence.storageStatePath)};
const FIXED_NOW_ISO = ${JSON.stringify(evidence.fixedNowIso ?? null)} ?? process.env.${PDPP_SCENARIO_CLOCK_FIXED_NOW_ENV} ?? null;
const CLOCK_TRACE = ${JSON.stringify(options.clockTrace ?? null)};
const CLOCK_REPORT_PATH = ${JSON.stringify(options.clockReportPath ?? null)};

// ── Host-process fetch → recorded interactions. A browser connector can
// also call the API from this Node process (github_browser sends its
// api.github.com calls from the host on the desktop runtime). The recorder
// captures those calls as the run's \`interactions\`, beside the HAR, so
// replay must serve them from there through the caller's fetch bridge —
// the same matcher and leftover check the recorded-http driver uses.
// Without this, they reached the live network (or failed closed under
// isolation) and the recorded interactions went unconsumed. Patchright
// never calls globalThis.fetch, so this patch only sees the connector's
// own calls.
const HOST_FETCH_BRIDGE_URL = ${JSON.stringify(options.hostFetchBridge?.url ?? null)};
const HOST_FETCH_BRIDGE_UDS_PATH = ${JSON.stringify(options.hostFetchBridge?.udsPath ?? null)};
if (HOST_FETCH_BRIDGE_URL !== null) {
  const realHostFetch = globalThis.fetch;
  const bridgeOverUds = (payload) => new Promise((resolve, reject) => {
    const req = nodeHttp.request({ socketPath: HOST_FETCH_BRIDGE_UDS_PATH, path: "/", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.end(payload);
  });
  const bridgeRequest = async (payload) => {
    if (HOST_FETCH_BRIDGE_UDS_PATH !== null) return bridgeOverUds(payload);
    const bridged = await realHostFetch(HOST_FETCH_BRIDGE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });
    return bridged.text();
  };
  // Same envelope as subprocess-fetch-preloads.ts's writeReplayBridgePreload
  // (necessarily duplicated: this generated module cannot import it).
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const bodyText = request.body === null ? undefined : await request.clone().text();
    const envelope = JSON.parse(await bridgeRequest(JSON.stringify({
      method: request.method,
      url: request.url,
      body: bodyText,
    })));
    if (envelope.error) throw new Error(envelope.error);
    const headers = {};
    if (envelope.content_type) headers["content-type"] = envelope.content_type;
    for (const [name, value] of envelope.headers ?? []) headers[name] = value;
    const serialized = envelope.is_raw_text || typeof envelope.body === "string"
      ? envelope.body
      : JSON.stringify(envelope.body);
    const response = new Response(envelope.body === null ? null : serialized, {
      status: envelope.status,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    // A constructed Response has url "". The matcher served the recorded
    // reply to exactly this request URL, so report it, as a live fetch
    // without a redirect would (a connector may check response.url).
    Object.defineProperty(response, "url", { value: request.url });
    return response;
  };
}

// ── Node-process clock pin — VALUE only (Date.now()/new Date()), no
// setTimeout/setInterval scaling. See this file's module doc comment,
// "THIS DRIVER DOES NOT SCALE setTimeout/setInterval", for the reproduced
// reason: that scaling (which subprocess-fetch-preloads.ts's REPLAY preload
// does apply, for the recorded-http driver) collides with Playwright/
// patchright's own internal per-call timeout machinery, which is built on
// the identical global setTimeout and live for this run's entire browser
// session — not a narrow window this preload could safely wrap.
if (FIXED_NOW_ISO) {
  const startMs = new Date(FIXED_NOW_ISO).getTime();
  if (!Number.isNaN(startMs)) {
    // createTraceReplayClock's inline mirror (subprocess-fetch-preloads.ts)
    // — consumes CLOCK_TRACE's recorded values IN ORDER first; only once
    // exhausted does it fall back to the pre-existing 1ms-per-call counter,
    // now starting from the trace's LAST value (or startMs when there is
    // no trace at all).
    // Array.isArray, not just "truthy": an undefined CLOCK_TRACE (never
    // recorded — an old scenario captured before this field existed) is
    // deliberately different from a declared-but-empty one — see
    // createTraceReplayClock's doc comment (subprocess-fetch-preloads.ts)
    // for why only the latter's overflow counts as "beyond the trace".
    const traceWasDeclared = Array.isArray(CLOCK_TRACE);
    const trace = traceWasDeclared ? CLOCK_TRACE : [];
    let traceIndex = 0;
    let fallbackCallCount = 0;
    let beyondTraceCount = 0;
    const advance = () => {
      // Before arming (armOnStartLine above), this is module-loading-era
      // code (this preload's own remaining setup, tsx's own TS-transform
      // work) — not part of the replayed run, so it must see the REAL
      // clock, identically to record, rather than consuming trace entries
      // that belong to the connector's own calls.
      if (!clockArmed || untracedClockRead()) {
        return realDateNowForClock();
      }
      if (traceIndex < trace.length) {
        const value = trace[traceIndex];
        traceIndex += 1;
        return value;
      }
      if (traceWasDeclared) {
        beyondTraceCount += 1;
      }
      fallbackCallCount += 1;
      const base = trace.length > 0 ? trace[trace.length - 1] : startMs;
      return base + fallbackCallCount;
    };
    if (CLOCK_REPORT_PATH) {
      process.on("exit", () => {
        try {
          writeFileSync(CLOCK_REPORT_PATH, JSON.stringify({ beyondTraceCount }));
        } catch {
          // Best-effort — same posture as this file's other process.on("exit")
          // cleanup.
        }
      });
    }
    Date.now = () => advance();
    const RealDate = Date;
    class ScenarioFixedDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) {
          super(advance());
        } else {
          super(...args);
        }
      }
      static now() {
        return advance();
      }
    }
    globalThis.Date = ScenarioFixedDate;
  }
}

// ── Isolated replay profile (this file's module doc comment, "ISOLATED
// REPLAY PROFILE" section): every \`launchPersistentContext\` call below
// gets a FRESH mkdtemp directory in place of whatever \`userDataDir\` the
// caller (browser-launch.ts's \`acquireIsolatedBrowser\`) passed — which is
// always the owner's real, persistent \`~/.pdpp/profiles/<name>\` path.
// Replay must never open that path: not for correctness (hermeticity —
// evidence is ONLY the captured storage state), not for reliability (no
// contention on that profile's own SingletonLock), and not for safety (a
// replay run must not be able to read from or mutate live session cookies).
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import nodeHttp from "node:http";
import { tmpdir } from "node:os";
import { dirname as dirnamePath, isAbsolute as isAbsolutePath, join as joinPath, relative as relativePath, resolve as resolvePath, sep as pathSeparator } from "node:path";

// ── APIRequestContext → HAR bridge ──────────────────────────────────────
//
// \`context.request\`/\`page.context().request\` (Playwright's
// \`APIRequestContext\`, used by every browser connector's own
// "is this session still signed in" probe — strava_browser's
// \`probeStravaSession\`, spotify's \`hasSpotifySession\`, github_browser's
// \`probeGitHubBrowserSession\`) is a STRUCTURALLY SEPARATE network path
// from the browser's own page/CDP traffic: it issues its HTTP call
// directly from the Playwright driver process, never touching the
// browser engine. Confirmed empirically (both directions, against this
// exact patchright version): a \`context.request.get()\` call made while
// \`recordHar\` is active does NOT appear in the resulting HAR, and the
// identical call made while \`context.routeFromHAR(har, { notFound:
// "abort" })\` is active still reaches the REAL network instead of being
// served OR aborted — \`context.routeFromHAR\`'s interception is built on
// \`context.route()\`, which only ever patches CDP-level network
// interception for pages in that context (see \`HarRouter.addContextRoute\`
// in patchright/playwright-core's own client code), and \`context.request\`
// never goes through \`context.route()\` at all.
//
// Left unpatched, this is a double failure: at RECORD time, the
// probe's traffic is invisible to the recorder, so no scenario can ever
// capture it; at REPLAY time, inside this driver's network-isolated
// sandbox (isolation.ts), the same call fails closed (no egress) rather
// than failing because of anything about the SCENARIO — \`probeStravaSession\`
// (etc.) swallows that failure and reports "not logged in", and the
// connector falls through to its real login-wall navigation, which was
// never recorded either (the capture session was already warm) — exactly
// the \`net::ERR_FAILED\` at the login URL this bridge exists to fix.
//
// This patches \`APIRequestContext.prototype.fetch\` (the one method
// \`get\`/\`post\`/\`put\`/\`patch\`/\`head\` all funnel through — confirmed in
// patchright/playwright-core's \`lib/client/fetch.js\`) to serve EVERY
// \`context.request\` call from THIS run's OWN HAR file, in-process,
// instead of ever reaching the real network — closing the same "never
// silently fall through to the real network" egress-denial gap
// \`notFound: "abort"\` already closes for ordinary page traffic.
//
// Matching: an EXACT match (method + full URL, including the query
// string) is tried first, so a recording that captures this exact call
// (once the paired RECORD-side fix lands) always wins. Only for GET (a
// mutating method always requires an exact match — never guessed) does
// this fall back to the same pathname with the HIGHEST-scoring query:
// among HAR entries sharing this request's method + origin + pathname
// that share AT LEAST ONE query parameter NAME with the live request
// (zero shared names is "not a plausible match", never guessed), pick
// the one whose shared parameter NAMES agree in VALUE most often, tying
// on file order. This is deliberately generic (no per-connector/
// per-field allowlist) — a probe's own page-size/pagination choice is
// exactly the kind of parameter that legitimately differs between two
// calls to the identical liveness check without it being a different
// request in any sense the probe cares about.
let harEntriesCache;
function loadHarEntriesForApiRequestBridge() {
  if (harEntriesCache) return harEntriesCache;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(HAR_PATH, "utf8"));
  } catch {
    harEntriesCache = [];
    return harEntriesCache;
  }
  const entries = parsed && parsed.log && parsed.log.entries;
  harEntriesCache = Array.isArray(entries) ? entries : [];
  return harEntriesCache;
}
function findApiRequestHarMatch(method, urlString) {
  const entries = loadHarEntriesForApiRequestBridge();
  for (const entry of entries) {
    if (entry.request?.method === method && entry.request?.url === urlString) {
      return entry;
    }
  }
  if (method !== "GET") {
    return undefined;
  }
  let live;
  try {
    live = new URL(urlString);
  } catch {
    return undefined;
  }
  const liveKeys = new Set(live.searchParams.keys());
  let best;
  let bestScore = -1;
  for (const entry of entries) {
    if (entry.request?.method !== method) {
      continue;
    }
    let candidate;
    try {
      candidate = new URL(entry.request.url);
    } catch {
      continue;
    }
    if (candidate.origin !== live.origin || candidate.pathname !== live.pathname) {
      continue;
    }
    const sharedKeys = [...liveKeys].filter((k) => candidate.searchParams.has(k));
    if (sharedKeys.length === 0) {
      continue;
    }
    const score = sharedKeys.filter(
      (k) => live.searchParams.get(k) === candidate.searchParams.get(k),
    ).length;
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}
// Minimal APIResponse polyfill — only the surface this package's current
// APIRequestContext callers use (status/ok/text/json/dispose). Throws (via
// the real method simply being absent) for anything else, same as this
// file's module doc comment's "zero of this package's connectors use
// either surface" precedent elsewhere: narrower is more honest than a
// speculative full polyfill.
function buildApiResponseFromHarEntry(entry) {
  const response = entry.response ?? {};
  const content = response.content ?? {};
  const rawText = typeof content.text === "string" ? content.text : "";
  const bodyBuffer = content.encoding === "base64"
    ? Buffer.from(rawText, "base64")
    : Buffer.from(rawText, "utf8");
  const status = typeof response.status === "number" ? response.status : 0;
  return {
    status: () => status,
    statusText: () => response.statusText ?? "",
    ok: () => status >= 200 && status < 300,
    url: () => entry.request?.url ?? "",
    headers: () => {
      const out = {};
      for (const h of response.headers ?? []) {
        out[String(h.name).toLowerCase()] = h.value;
      }
      return out;
    },
    body: async () => bodyBuffer,
    text: async () => bodyBuffer.toString("utf8"),
    json: async () => JSON.parse(bodyBuffer.toString("utf8")),
    dispose: async () => {},
  };
}
function installApiRequestContextHarBridge(context) {
  const proto = Object.getPrototypeOf(context.request);
  if (proto.__pdppHarBridgeInstalled) {
    return;
  }
  proto.__pdppHarBridgeInstalled = true;
  proto.fetch = async function pdppReplayApiRequestContextFetch(urlOrRequest, options) {
    const isRequestObject = urlOrRequest !== null && typeof urlOrRequest === "object";
    const url = isRequestObject ? urlOrRequest.url() : urlOrRequest;
    const method = String(
      options?.method ?? (isRequestObject ? urlOrRequest.method() : "GET") ?? "GET",
    ).toUpperCase();
    const entry = findApiRequestHarMatch(method, url);
    if (!entry) {
      throw new TypeError(
        \`apiRequestContext.fetch: \${method} \${url} has no matching HAR entry \` +
          "(recorded-browser replay's APIRequestContext bridge — browser-har-replay.ts)",
      );
    }
    // Exact vs fallback is cheap to re-derive here (same two fields the
    // exact-match pass inside findApiRequestHarMatch already checked) —
    // see claims.ts's ApiRequestFallbackMatchLimitation for why this count
    // must be disclosed.
    if (!(entry.request?.method === method && entry.request?.url === url)) {
      apiRequestFallbackMatchCount += 1;
    }
    return buildApiResponseFromHarEntry(entry);
  };
}
// BEGIN installSequentialHarRoutes
// Polled URLs replay in recorded order. Inline mirror of
// sequentialHarResponseGroups (browser-har-replay.ts), which is the tested
// rule: routeFromHAR answers every request with the FIRST matching entry, so
// for one request identity (method, URL, request body) whose responses
// differ in status or body content the entries are served in recorded order
// (the last one repeats). Registered AFTER routeFromHAR, so it is consulted
// first. Cached newline-delimited headers and missing-body observations
// also need explicit handling; ordinary complete responses fall through.
async function installSequentialHarRoutes(context) {
  let har;
  try {
    har = JSON.parse(readFileSync(HAR_PATH, "utf8"));
  } catch {
    return;
  }
  const sha256 = (value) => createHash("sha256").update(value).digest("hex");
  const multipartBoundary = (contentType) =>
    typeof contentType === "string" && contentType.includes("multipart/form-data")
      ? /boundary=(\\S+)/.exec(contentType)?.[1]
      : undefined;
  const requestKey = (method, url, postData, contentType) => {
    const body = typeof postData === "string" ? postData : "";
    const boundary = multipartBoundary(contentType);
    return String(method) + " " + String(url) + " " + sha256(boundary ? body.replaceAll(boundary, "") : body);
  };
  const headerValue = (headers, name) =>
    (headers ?? []).find((header) => String(header.name).toLowerCase() === name)?.value;
  const hasOpaqueBody = (entry) => {
    const text = entry.request?.postData?.text;
    const bodySize = entry.request?.bodySize;
    return typeof bodySize === "number" && bodySize > 0 && !(typeof text === "string" && text.length > 0);
  };
  const responseIdentity = (entry) => {
    const content = entry.response?.content;
    const text = typeof content?.text === "string" ? content.text : "";
    return String(entry.response?.status) + ":" + String(headerValue(entry.response?.headers, "location") ?? entry.response?.redirectURL ?? "") + ":" + String(content?.encoding ?? "") + ":" + sha256(text);
  };
  const groups = new Map();
  for (const entry of har.log?.entries ?? []) {
    if (hasOpaqueBody(entry)) continue;
    const key = requestKey(entry.request?.method, entry.request?.url, entry.request?.postData?.text, headerValue(entry.request?.headers, "content-type"));
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  // Patchright records redirects with size -1 even though Location is usable.
  // Keep observations in their original slots; dropping an entry changes every
  // later request. Only a genuinely unavailable body needs diagnostic handling.
  const missingBody = (entry) => {
    const response = entry.response;
    const status = response?.status;
    const location = headerValue(response?.headers, "location") ?? response?.redirectURL;
    const emptyByProtocol = entry.request?.method === "HEAD" ||
      (status >= 100 && status < 200) || status === 204 || status === 205 || status === 304 ||
      (status >= 300 && status < 400 && typeof location === "string" && location.length > 0);
    const content = response?.content;
    const hasInlineBody = typeof content?.text === "string" &&
      (content.text.length > 0 || !(content.size > 0));
    const hasBodyFile = typeof content?._file === "string" && content._file.length > 0;
    return !emptyByProtocol && content?.size !== 0 && !hasInlineBody && !hasBodyFile;
  };
  const capturedRequestHeaders = (entry) => {
    if (!Array.isArray(entry.request?.headers)) return undefined;
    return JSON.stringify(entry.request.headers
      .map(({ name, value }) => [String(name).toLowerCase(), value])
      .sort(([a], [b]) => a.localeCompare(b)));
  };
  const variesByUnrecordedInput = (entry) =>
    (entry.response?.headers ?? []).some(({ name, value }) =>
      String(name).toLowerCase() === "vary" &&
      String(value).split(",").some((field) => field.trim() === "*"),
    );
  const sequences = new Map();
  for (const [key, group] of groups) {
    if (group.length < 2 || new Set(group.map(responseIdentity)).size < 2) continue;
    const started = (entry) => Date.parse(String(entry.startedDateTime));
    sequences.set(key, { entries: [...group].sort((a, b) => started(a) - started(b)), next: 0 });
  }
  // Cached responses can flatten repeated headers into a newline-delimited
  // value. Chromium refuses that value during fulfillment, leaving the
  // navigation pending. Keep native HAR matching for ordinary responses;
  // repair only these values, without editing the captured evidence.
  const responseOverrides = new Map([...groups].filter(([key, group]) =>
    !sequences.has(key) && (group.some(missingBody) || group.some((entry) =>
      (entry.response?.headers ?? []).some((header) =>
        String(header.name).toLowerCase() !== "set-cookie" && /[\\r\\n]/.test(String(header.value)),
      ),
    )),
  ));
  const explicitlyAborted = new WeakSet();
  context.on?.("requestfailed", (request) => {
    if (explicitlyAborted.has(request)) return;
    explicitlyAborted.add(request);
    noteBodyReplay("aborted", undefined);
  });
  const abortReplay = (route, status) => {
    explicitlyAborted.add(route.request());
    noteBodyReplay("aborted", status);
    return route.abort();
  };
  if (sequences.size === 0 && responseOverrides.size === 0) return;
  const selectRecorded = (key, requestHeaders, overridesOnly) => {
    const sequence = sequences.get(key);
    if (sequence) {
      const entry = sequence.entries[Math.min(sequence.next, sequence.entries.length - 1)];
      sequence.next += 1;
      return entry;
    }
    const candidates = (overridesOnly ? responseOverrides : groups).get(key);
    let entry;
    let best = -1;
    for (const candidate of candidates ?? []) {
      const score = (candidate.request?.headers ?? []).filter((header) =>
        requestHeaders[String(header.name).toLowerCase()] === header.value,
      ).length;
      if (score > best) { entry = candidate; best = score; }
    }
    return entry;
  };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const requestHeaders = request.headers();
    let method = request.method();
    let url = request.url();
    let postData = request.postData();
    let key = requestKey(method, url, postData, requestHeaders["content-type"]);
    let entry = selectRecorded(key, requestHeaders, true);
    if (!entry) return route.fallback();
    // Chromium does not re-enter normal routing for a fulfilled HTTP redirect.
    // Match pinned Patchright's native HAR navigation path, and resolve fetch
    // redirect chains from captured entries only (never route.fetch/network).
    const visited = new Set();
    while ([301, 302, 303, 307, 308].includes(entry?.response?.status)) {
      const location = headerValue(entry.response.headers, "location") ?? entry.response.redirectURL;
      if (typeof location !== "string" || !location) break;
      if (visited.has(entry)) return abortReplay(route, entry.response.status);
      visited.add(entry);
      const target = new URL(location, url).href;
      if (request.isNavigationRequest?.()) {
        if (typeof route._redirectNavigationRequest !== "function") throw new Error("pinned Patchright HAR navigation redirect API unavailable");
        return route._redirectNavigationRequest(target);
      }
      if (((entry.response.status === 301 || entry.response.status === 302) && method === "POST") || (entry.response.status === 303 && method !== "HEAD" && method !== "GET")) { method = "GET"; postData = null; }
      url = target;
      key = requestKey(method, url, postData, requestHeaders["content-type"]);
      const redirected = selectRecorded(key, requestHeaders, false);
      if (!redirected) return abortReplay(route, entry.response.status);
      entry = redirected;
    }
    if (!entry || !(entry.response?.status > 0)) {
      return abortReplay(route, entry?.response?.status);
    }
    let substituted = false;
    if (missingBody(entry)) {
      const status = entry.response.status;
      const headers = capturedRequestHeaders(entry);
      // A complete body from another request variant is not a substitute.
      // Even an aligned capture is diagnostic because it came from another observation.
      entry = headers !== undefined && !variesByUnrecordedInput(entry)
        ? groups.get(key)?.find(candidate =>
          candidate.response?.status === status && !missingBody(candidate) &&
          !variesByUnrecordedInput(candidate) && capturedRequestHeaders(candidate) === headers,
        )
        : undefined;
      if (!entry) {
        return abortReplay(route, status);
      }
      substituted = true;
    }
    const content = entry.response.content ?? {};
    let body;
    if (typeof content._file === "string") {
      const base = dirnamePath(HAR_PATH);
      const file = resolvePath(base, content._file);
      const relative = relativePath(base, file);
      if (relative === ".." || relative.startsWith(".." + pathSeparator) || isAbsolutePath(relative)) {
        throw new Error("HAR entry _file escapes base directory");
      }
      body = readFileSync(file);
    } else {
      body = typeof content.text === "string"
        ? Buffer.from(content.text, content.encoding === "base64" ? "base64" : "utf8")
        : Buffer.alloc(0);
    }
    const headers = {};
    for (const header of entry.response.headers ?? []) {
      const name = header.name.toLowerCase();
      if (name === "content-length" || name === "content-encoding" || name.startsWith(":")) continue;
      const value = name === "set-cookie" ? header.value : String(header.value).split(/\\r?\\n/).join(", ");
      headers[name] = headers[name] === undefined ? value : headers[name] + (name === "set-cookie" ? "\\n" : ", ") + value;
    }
    if (headers.location === undefined && typeof entry.response.redirectURL === "string" && entry.response.redirectURL) headers.location = entry.response.redirectURL;
    if (substituted) noteBodyReplay("substituted", entry.response.status);
    await route.fulfill({ status: entry.response.status, headers, body });
  });
}
// END installSequentialHarRoutes
const ISOLATED_PROFILE_DIRS = [];
let isolatedProfileCleanupRegistered = false;
function freshIsolatedProfileDir() {
  const dir = mkdtempSync(joinPath(tmpdir(), "pdpp-scenario-replay-profile-"));
  ISOLATED_PROFILE_DIRS.push(dir);
  if (!isolatedProfileCleanupRegistered) {
    isolatedProfileCleanupRegistered = true;
    // Synchronous exit hook — the only lifecycle point guaranteed to run
    // before this subprocess actually exits (this file's module doc
    // comment). Best-effort: a directory Chromium still has open files in
    // at process-exit time is left for the OS temp janitor rather than
    // risking a hang here.
    process.once("exit", () => {
      for (const d of ISOLATED_PROFILE_DIRS) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          // best-effort cleanup only, per this file's module doc comment
        }
      }
    });
  }
  return dir;
}

// ── Browser-context patch: HAR routing + session state + service-worker
// block + in-page clock pin. Patched on the PROTOTYPE (not the instance) so
// every later \`await import("patchright")\` in this process — including
// browser-launch.ts's own — resolves to the SAME cached module and sees
// this patch, per this file's module doc comment.
import("patchright").then((patchright) => {
  const chromium = patchright.chromium;
  const proto = Object.getPrototypeOf(chromium);
  const realLaunchPersistentContext = proto.launchPersistentContext;
  proto.launchPersistentContext = async function scenarioHarReplayLaunch(userDataDir, options) {
    // Never the real \`userDataDir\` the caller passed (the owner's live
    // profile) — see this file's module doc comment, "ISOLATED REPLAY
    // PROFILE". \`userDataDir\` itself is intentionally unused below other
    // than this substitution.
    const isolatedUserDataDir = freshIsolatedProfileDir();
    // No timer-scaling save/restore needed here — this preload never
    // installs setTimeout/setInterval scaling in the first place (this
    // file's module doc comment, "THIS DRIVER DOES NOT SCALE setTimeout/
    // setInterval"), so patchright's own internal launch-timeout deadline
    // always runs against real wall-clock time, the same as every other
    // Playwright call this driver's connector makes for the rest of the run.
    const context = await realLaunchPersistentContext.call(this, isolatedUserDataDir, {
      ...(options ?? {}),
      // Egress-denial posture (this file's module doc comment): a page
      // service worker could otherwise intercept fetches before
      // routeFromHAR's routing layer sees them, silently bypassing
      // notFound:"abort". Forced regardless of what the connector's own
      // browser config requested.
      serviceWorkers: "block",
    });
    // Session state BEFORE routeFromHAR / clock install / returning to the
    // caller — the connector's first navigation must already be
    // authenticated, or it takes the login-wall path (see this file's
    // module doc comment on SESSION STATE).
    // This is a fresh isolated profile. Its startup tab has no evidence to
    // preserve, and setStorageState's cache reset can stall on that tab.
    // Close it before restoration; the collector opens its own page later.
    await Promise.all(context.pages().map((page) => page.close()));
    await context.setStorageState(STORAGE_STATE_PATH);
    // notFound: "abort" is REQUIRED — see this file's module doc comment
    // ("EGRESS DENIAL SCOPE"). An unmatched request must fail loudly, never
    // silently reach the real network.
    await context.routeFromHAR(HAR_PATH, { notFound: "abort" });
    await installSequentialHarRoutes(context);
    // See this file's "APIRequestContext → HAR bridge" comment above —
    // context.request never goes through context.routeFromHAR at all, so
    // without this it would silently reach the real network (or, under
    // this driver's network-isolated sandbox, simply fail closed for a
    // reason that has nothing to do with the scenario).
    installApiRequestContextHarBridge(context);
    if (FIXED_NOW_ISO) {
      // In-page clock pin — see this file's module doc comment ("CLOCK").
      // Installed AFTER routeFromHAR/setStorageState so neither of those
      // calls (which may themselves touch the page) observes a
      // clock-patched environment before the app's own code does.
      await context.clock.install({ time: FIXED_NOW_ISO });
    }
    return context;
  };
});
`;
	// 0600, inside this package's own gitignored tmp/ — NOT the 0700 mkdtemp
	// evidence workspace every other generated preload uses (see this file's
	// module doc comment on why: this preload's generated `import("patchright")`
	// needs package-tree resolution, which os.tmpdir() can never provide).
	// Still never loose in the shared OS tmpdir root, and still 0600 — same
	// content-confidentiality posture subprocess-fetch-preloads.ts's "Secure
	// evidence workspace" module doc comment establishes, just a different
	// parent directory.
	const path = join(packageScratchDir(), preloadFileName);
	writeFileSync(path, src, { mode: 0o600 });
	return path;
}
