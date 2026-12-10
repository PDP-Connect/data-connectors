// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs a pageshim bundle the way the mobile host does, in Playwright Chromium.
//
// Model: vana-com/unity-surfaces apps/mobile-shell/lib/connect/page_shim.dart.
//   - RUNNER page: executes the bundle as `new AsyncFunction('page', 'process', 'initialState', code)`
//     after the host's transform (the last top-level `(async () => {` is returned).
//   - TARGET page: the provider WebView. Its traffic is served from fixtures.
//   - `page`: the shim's method set and nothing else. Reading any other member
//     throws, so a bundle that needs more than the host offers fails here.
//     Host behaviour kept from page_shim.dart: evaluate turns a page error
//     into null; goto waits after the load starts; setData("result") crosses
//     as one JSON string; waitForSelector throws on timeout; promptUser polls
//     the check and throws when the login wait runs out.
//   - captureDownload / extractZipEntries: see exportArchive() below.
//
// This is a re-implementation from the Dart source, not a vendored copy. It
// is not a device run.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { chromium } from "playwright";
import { ResultStreamHarness } from "./result-stream-harness.mjs";

const PAGE_BRIDGE_MAX_UNITS = 256 * 1024;

// Fetch credentials mode is not a wire header: even include can send no cookie,
// and preflights omit cookies. Default fixture policy allows the requesting
// Origin with credentials. Public fixtures can explicitly select "wildcard";
// explicit response CORS headers are authoritative (including negative tests).
export function fixtureCorsHeaders(requestHeaders, responseHeaders = {}, policy = "origin") {
	const headers = Object.fromEntries(
		Object.entries(responseHeaders).map(([key, value]) => [key.toLowerCase(), value]),
	);
	const origin = requestHeaders.origin;
	if (!("access-control-allow-origin" in headers)) {
		headers["access-control-allow-origin"] = origin && policy !== "wildcard" ? origin : "*";
		if (origin && policy !== "wildcard") headers["access-control-allow-credentials"] ??= "true";
	}
	if (headers["access-control-allow-origin"] !== "*") {
		const vary = String(headers.vary ?? "").split(",").map((part) => part.trim()).filter(Boolean);
		if (!vary.some((part) => part.toLowerCase() === "origin") && !vary.includes("*")) vary.push("Origin");
		headers.vary = vary.join(", ");
	}
	if (requestHeaders["access-control-request-method"])
		headers["access-control-allow-methods"] ??= requestHeaders["access-control-request-method"];
	if (requestHeaders["access-control-request-headers"])
		headers["access-control-allow-headers"] ??= requestHeaders["access-control-request-headers"];
	return headers;
}

function jsonPayloadUnits(value) {
	if (value === null) return 4;
	if (typeof value === "string") {
		let units = value.length + 2;
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code === 0x22 || code === 0x5c) units++;
			else if (code < 0x20) units += 5;
		}
		return units;
	}
	if (typeof value === "number") return String(value).length;
	if (typeof value === "boolean") return value ? 4 : 5;
	if (Array.isArray(value))
		return (
			2 +
			value.reduce((sum, item) => sum + jsonPayloadUnits(item), 0) +
			Math.max(0, value.length - 1)
		);
	if (typeof value === "object") {
		const entries = Object.entries(value);
		return (
			2 +
			entries.reduce(
				(sum, [key, item]) =>
					sum + jsonPayloadUnits(key) + 1 + jsonPayloadUnits(item),
				0,
			) +
			Math.max(0, entries.length - 1)
		);
	}
	return 0;
}

// page_shim.dart harnessJs `page` members. Nothing else is exposed.
export const SHIM_METHODS = [
	"requestedScopes",
	"requestedScopeEntries",
	"evaluate",
	"goto",
	"sleep",
	"setData",
	"setProgress",
	"showBrowser",
	"goHeadless",
	"closeBrowser",
	"httpFetch",
	"url",
	"html",
	"click",
	"fill",
	"press",
	"waitForSelector",
	"captureNetwork",
	"clearNetworkCaptures",
	"getCapturedResponse",
	"hasCapturedResponse",
	"captureDownload",
	"extractZipEntries",
	"readZipEntryChunk",
	"promptUser",
];

// The thin host (page_shim.dart with runConnector) also offers page.input,
// and it accepts streamed results. Older shells offer neither.
export const THIN_HOST_SHIM_METHODS = SHIM_METHODS.flatMap((method) =>
	method === "requestedScopeEntries" ? [method, "input"] : [method],
);

// Runs inside the RUNNER page. Builds the shim `page`, runs the bundle.
async function hostMain({
	source,
	scopes,
	initialState,
	supportsStateArgument,
	methods,
	loginWaitMs,
	env,
	timerScale,
	clockNowMs,
	includeScopeEntries,
	omitScopeEntries,
	thinHost,
}) {
	// Deadline time must continue advancing when fixture calendar time is frozen.
	const elapsedNow = performance.now.bind(performance);
	window.__pageshimEnv = env || {};
	if (Number.isFinite(clockNowMs)) Date.now = () => clockNowMs;
	if (timerScale !== 1) {
		const nativeSetTimeout = window.setTimeout.bind(window);
		window.setTimeout = (callback, delay, ...args) =>
			nativeSetTimeout(
				callback,
				Math.max(0, Number(delay) * timerScale),
				...args,
			);
	}
	const call = async (m, a) => {
		const r = await window.__pageApi(m, a || []);
		if (r && typeof r === "object" && typeof r.__shimError === "string")
			throw new Error(r.__shimError);
		return r;
	};
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const captured = new Set();
	const impl = {
		requestedScopes: () =>
			scopes.map((scope) =>
				typeof scope === "string" ? scope : scope.name,
			),
		requestedScopeEntries: () =>
			includeScopeEntries ? scopes : undefined,
		// Opaque run input from the web layer; null for catalog runs.
		...(thinHost ? { input: () => null } : {}),
		evaluate: (code) => call("evaluate", [String(code)]),
		goto: (url) => call("goto", [url]),
		sleep,
		setData: (k, v) =>
			call("setData", [k, k === "result" ? JSON.stringify(v) : v]),
		setProgress: (p) => call("setProgress", [p]),
		showBrowser: (url) => call("showBrowser", [url || null]),
		goHeadless: () => call("goHeadless", []),
		closeBrowser: () => call("closeBrowser", []),
		httpFetch: (url, opts) => call("httpFetch", [url, opts || null]),
		url: () => call("url", []),
		html: () => call("evaluate", ["document.documentElement.outerHTML"]),
		click: (s) => call("click", [String(s)]),
		fill: (s, v) => call("fill", [String(s), String(v)]),
		press: (s, k) => call("press", [String(s), String(k)]),
		waitForSelector: async (selector, options) => {
			const timeout = options?.timeout ?? 30000;
			const state = options?.state || "visible";
			const started = elapsedNow();
			for (;;) {
				if (await call("selectorState", [String(selector), state])) return;
				if (elapsedNow() - started >= timeout)
					throw new Error(
						`waitForSelector timed out after ${timeout}ms: ${selector}`,
					);
				await sleep(200);
			}
		},
		captureNetwork: (c) => call("captureNetwork", [c || {}]),
		clearNetworkCaptures: async () => {
			captured.clear();
			return call("clearNetworkCaptures", []);
		},
		getCapturedResponse: (k) => call("getCapturedResponse", [String(k)]),
		hasCapturedResponse: (k) => captured.has(String(k)),
		captureDownload: (u, o) => call("captureDownload", [String(u), o || null]),
		extractZipEntries: async (h, o) => {
			const r = await call("extractZipEntries", [
				h == null ? null : String(h),
				o || null,
			]);
			if (r?.ok !== true)
				return r || { ok: false, error: "extractZipEntries returned nothing" };
			return { ok: true, handle: r.handle, names: r.names, entries: r.entries, partialErrors: r.partialErrors };
		},
		readZipEntryChunk: (h, name, offset, length) =>
			call("readZipEntryChunk", [
				h == null ? null : String(h),
				String(name),
				offset,
				length,
			]),
		promptUser: async (msg, check, interval) => {
			await call("setData", ["status", msg]);
			await call("promptUser", []);
			const started = elapsedNow();
			while (elapsedNow() - started < loginWaitMs) {
				let ok = false;
				try {
					ok = await check();
				} catch {}
				if (ok) {
					await call("phase", ["login-detected"]);
					await call("log", ["login detected"]);
					return true;
				}
				await sleep(interval || 2000);
			}
			await call("phase", ["login-timed-out"]);
			throw new Error("login wait timed out");
		},
		...(methods.includes("setCover")
			? { setCover: (state) => call("setCover", [state]) }
			: {}),
		...(methods.includes("resultFlowNext")
			? { resultFlowNext: (scope, boundary, afterSeq) =>
				call("resultFlowNext", [scope, boundary, afterSeq]) }
			: {}),
	};
	if (Object.keys(impl).join() !== methods.join())
		throw new Error("harness shim drifted from SHIM_METHODS");
	if (omitScopeEntries) delete impl.requestedScopeEntries;
	const page = new Proxy(impl, {
		get(t, k) {
			if (typeof k === "symbol" || k === "then") return undefined;
			if (!Object.hasOwn(t, k))
				throw new Error(`page.${k} is not part of the PageShim API`);
			return t[k];
		},
	});

	const re = /(?:^|\n)\(async\s*\(\)\s*=>\s*\{/g;
	const matches = [...source.matchAll(re)];
	if (matches.length === 0)
		return { ok: false, error: "no IIFE found in connector source" };
	const last = matches.at(-1);
	const lead = last[0].charAt(0) === "\n" ? "\n" : "";
	const code = `${source.slice(0, last.index)}${lead}return (async () => {${source.slice(last.index + last[0].length)}`;
	try {
		const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
		const runArgs = [
			page,
			Object.freeze({ env: Object.freeze({ ...(env || {}) }) }),
		];
		if (supportsStateArgument) runArgs.push(initialState);
		const parameters = supportsStateArgument
			? ["page", "process", "initialState"]
			: ["page", "process"];
		await new AsyncFunction(...parameters, code)(...runArgs);
		const testMetrics = window.__pageshimTestMetrics;
		return testMetrics ? { ok: true, testMetrics } : { ok: true };
	} catch (e) {
		return { ok: false, error: String(e?.message ?? e) };
	}
}

/** The .json entries of a ZIP, as page_shim.dart's readZipJsonEntries
 * returns them: every central-directory name, and the selected entries as
 * one JSON text. `include` is a list of substrings. Stored and deflate only;
 * an entry that does not parse is skipped; one that does not inflate fails
 * the archive. */
function readZipJsonEntries(bytes, include) {
	let eocd = -1;
	for (
		let i = bytes.length - 22;
		i >= Math.max(0, bytes.length - 22 - 0xffff);
		i--
	)
		if (bytes.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	if (eocd < 0) return { ok: false, error: "not a zip (no EOCD)" };
	const count = bytes.readUInt16LE(eocd + 10);
	let off = bytes.readUInt32LE(eocd + 16);
	const names = [];
	const entries = [];
	const entryTexts = new Map();
	let rawBytes = 0;
	let selectedRawBytes = 0;
	for (let n = 0; n < count; n++) {
		if (bytes.readUInt32LE(off) !== 0x02014b50) break;
		const method = bytes.readUInt16LE(off + 10);
		const compSize = bytes.readUInt32LE(off + 20);
		const rawSize = bytes.readUInt32LE(off + 24);
		const nameLen = bytes.readUInt16LE(off + 28);
		const extraLen = bytes.readUInt16LE(off + 30);
		const commentLen = bytes.readUInt16LE(off + 32);
		const local = bytes.readUInt32LE(off + 42);
		const name = bytes.toString("utf8", off + 46, off + 46 + nameLen);
		off += 46 + nameLen + extraLen + commentLen;
		names.push(name);
		if (!name.endsWith("/")) rawBytes += rawSize;
		if (name.endsWith("/") || !name.endsWith(".json")) continue;
		if (include && !include.some((needle) => name.includes(needle))) continue;
		if (method !== 0 && method !== 8) continue;
		selectedRawBytes += rawSize;
		const start =
			local +
			30 +
			bytes.readUInt16LE(local + 26) +
			bytes.readUInt16LE(local + 28);
		const raw = bytes.subarray(start, start + compSize);
		let text;
		try {
			text = (method === 0 ? raw : inflateRawSync(raw)).toString("utf8");
		} catch {
			// Dart fails the whole archive when an entry does not inflate.
			return { ok: false, error: "noinflate" };
		}
		try {
			JSON.parse(text);
			entries.push({ name, size: text.length });
			entryTexts.set(name, text);
		} catch {}
	}
	return {
		ok: true,
		handle: "run",
		names,
		entries,
		entryTexts,
		stats: {
			entries: names.length,
			rawBytes,
			selected: entries.length,
			selectedRawBytes,
		},
	};
}

/**
 * captureDownload + extractZipEntries, modelled on page_shim.dart
 * (_captureDownload, _mintSignedUrl, _fetchArchive, _extractZipEntries):
 *   - the URL must be /export/{org}/download/{nonce}, else a terminal error;
 *   - the signed URL is minted ONCE per run by a credentialed POST to
 *     /api/organizations/{org}/export_signed_url/{nonce} in the provider
 *     document; 401/403 and a "consumed" body are terminal; any other
 *     refusal is "not ready";
 *   - the archive is fetched outside the page (fixtures.resolve, no cookies);
 *     5xx or a 2xx that is not a ZIP is "not ready"; other non-2xx is terminal;
 *   - "not ready" returns {ok:false, ready:false}; a terminal outcome makes the
 *     call throw, and the host sets data.error.
 */
function exportArchive({ fixtures, evaluateInPage, data, log }) {
	const signedUrls = new Map();
	const mintedKeys = new Set();
	let stash = null;
	let extracted = null;
	const notReady = (why) => {
		log.push(`[capture] not ready: ${why}`);
		return { ok: false, ready: false, error: "export not ready" };
	};
	// The shell's own text for these outcomes (zip_download.dart
	// captureFailures): the bundle sees only the message.
	const shellMessages = {
		consumed:
			"Claude had already handed out the download link for this export, and it only issues each one once. Nothing was saved. Re-run to ask Claude for a fresh export.",
		httpfail:
			"Claude’s storage host refused the download link it had just issued. Nothing was saved. Re-run to ask Claude for a fresh export.",
	};
	const terminal = (outcome) => {
		const message =
			shellMessages[outcome] ??
			`The Claude export could not be downloaded (${outcome}).`;
		log.push(`[capture] fail: ${outcome}`);
		data.error = message;
		return { __shimError: message };
	};
	return {
		get stats() {
			return extracted?.stats ?? null;
		},
		async captureDownload(url) {
			const m = /\/export\/([^/]+)\/download\/([^/?#]+)/.exec(url);
			if (!m) return terminal("badurl");
			const key = `${m[1]}/${m[2]}`;
			let signedUrl = signedUrls.get(key);
			if (!signedUrl) {
				if (mintedKeys.has(key)) return terminal("consumed");
				const mint = await evaluateInPage(`(async () => {
					const r = await fetch("/api/organizations/" + ${JSON.stringify(encodeURIComponent(m[1]))} +
						"/export_signed_url/" + ${JSON.stringify(encodeURIComponent(m[2]))},
						{ method: "POST", credentials: "include",
						  headers: { "content-type": "application/json" }, body: "{}" });
					const body = await r.text();
					let j = null; try { j = JSON.parse(body); } catch {}
					return { status: r.status, ok: r.ok, body: body.slice(0, 4096),
					  url: j && (j.signed_url || j.signedUrl || j.url) };
				})()`);
				if (!mint) return notReady("bridge");
				if (mint.status === 401 || mint.status === 403) return terminal("auth");
				if (!mint.ok)
					return mint.body.toLowerCase().includes("consumed")
						? terminal("consumed")
						: notReady(`mint ${mint.status}`);
				mintedKeys.add(key);
				if (typeof mint.url !== "string" || !mint.url) return notReady("nourl");
				signedUrl = mint.url;
				signedUrls.set(key, signedUrl);
			}
			const res = fixtures.resolve(signedUrl);
			if (res.status >= 500) return notReady(`storage ${res.status}`);
			if (res.status < 200 || res.status >= 300) return terminal("httpfail");
			const bytes = Buffer.from(res.body);
			// Dart classifyArchive: empty is not ready; a "PK" prefix is a ZIP.
			if (bytes.length < 2 || bytes[0] !== 0x50 || bytes[1] !== 0x4b)
				return notReady("not a zip yet");
			stash = bytes;
			return {
				ok: true,
				ready: true,
				path: null,
				name: "claude-export.zip",
				size: bytes.length,
			};
		},
		extractZipEntries(options) {
			if (!stash)
				return { ok: false, error: "no captured download in this run" };
			const bytes = stash;
			stash = null;
			extracted = readZipJsonEntries(
				bytes,
				Array.isArray(options?.include) ? options.include.map(String) : null,
			);
			if (extracted.ok) {
				return {
					ok: true,
					handle: extracted.handle,
					names: extracted.names,
					entries: extracted.entries,
				};
			}
			return extracted;
		},
		readZipEntryChunk(handle, entryName, offset, length) {
			if (handle !== "run")
				return { ok: false, error: "zip entry is not available" };
			if (
				!Number.isInteger(offset) ||
				offset < 0 ||
				!Number.isInteger(length) ||
				length < 1 ||
				length > 120 * 1024
			)
				return {
					ok: false,
					error:
						"readZipEntryChunk requires a non-negative offset and length <= 122880",
				};
			const text = extracted?.entryTexts.get(entryName);
			if (text == null)
				return { ok: false, error: "zip entry is not available" };
			if (offset > text.length)
				return { ok: false, error: "readZipEntryChunk offset is invalid" };
			let end = Math.min(offset + length, text.length);
			if (end < text.length) {
				const next = text.charCodeAt(end);
				if (next >= 0xdc00 && next <= 0xdfff) end--;
			}
			return { ok: true, text: text.slice(offset, end) };
		},
	};
}

// Settles like `promise`, but rejects with the signal's reason if the signal
// aborts first. The run's finally block then closes the browser, which ends the
// evaluate that the caller abandoned.
function untilAborted(promise, signal) {
	if (!signal) return promise;
	return Promise.race([
		promise,
		new Promise((_, reject) => {
			if (signal.aborted) reject(signal.reason);
			else
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
		}),
	]);
}

/**
 * @param {object} o
 * @param {string} o.bundle path to the built bundle
 * @param {{ hosts: RegExp, resolve: (url: string) => {status:number, contentType:string, body:string|Buffer}, setLoggedIn: (v: boolean) => void, loginUrl: string, homeUrl: string }} o.fixtures
 * @param {string[]} o.scopes
 * @param {Record<string, unknown>} [o.initialState] state committed by an earlier run
 * @param {boolean} [o.supportsStateArgument] model an older shell with a two-argument runner
 * @param {boolean} [o.resultStreaming] model the thin host: offer page.input and accept only streamed results
 * @param {Array<{part?: string, entry?: string, reason: string}>} [o.archivePartialErrors] failure evidence reported for a host-merged ZIP
 * @param {boolean} [o.coverSupport] offer the native provider cover bridge
 * @param {boolean} [o.acceptLegacyResult] also accept a one-message result (default: only without resultStreaming)
 * @param {boolean} [o.fixtureReady] await fixture load instead of the host navigation delay
 * @param {number} [o.timerScale] scale browser timers for bounded synthetic fixtures
 * @param {number} [o.stateAckDelayMs] delay STATE bridge acknowledgements
 * @param {boolean} [o.resultStreamNeverAck] never acknowledge result:chunk messages
 * @param {number} [o.scopeDoneAckDelayMs] delay result:scope-done acknowledgements, as a stream-sync host does while it saves the scope
 * @param {unknown} [o.resultFlowDeadlineMs] budget in the v1 scope-done receipt
 * @param {(scope:string, boundary:number, afterSeq:number) => Promise<unknown>} [o.resultFlowNext] opt-in v1 fake host long poll
 * @param {boolean} [o.failResultWrite] fail the first successful result write
 * @param {number} [o.failStateWriteAt] reject this one-based STATE attempt before acknowledgement or commit
 * @param {boolean} [o.failFinalStatusWrite] reject Complete/Partial status before storing it
 * @param {number} [o.loginAfterMs] start signed out; the simulated user signs in after this delay (Infinity: never)
 * @param {(args: {url:string,loggedIn:boolean,call:number}) => string|undefined} [o.fixtures.failGoto] return an error to emulate a PageShim navigation failure
 * @param {boolean} [o.sampleHeap] poll the runner page's JS heap; maxHeapBytes is undefined without it
 * @param {number} [o.loginWaitMs] how long promptUser waits for the login check
 * @param {(method: string, args: unknown[], result: unknown) => void | Promise<void>} [o.observeBridge] sees every bridge call and its reply
 * @param {AbortSignal} [o.signal] reject the run with the signal's reason when it aborts; the browser still closes
 */
export async function runHarness({
	bundle,
	fixtures,
	scopes,
	initialState = {},
	supportsStateArgument = true,
	loginAfterMs = 0,
	sampleHeap = false,
	gotoDelayMs = 2000,
	fixtureReady = false,
	loginWaitMs = 120_000,
	env = {},
	resultStreaming = false,
	coverSupport = false,
	archivePartialErrors = [],
	resultSpoolDirectory = join(
		process.cwd(),
		".scratch",
		`pageshim-result-${randomUUID()}`,
	),
	resultStreamFailure,
	timerScale = 1,
	stateAckDelayMs = 0,
	failResultWrite = false,
	failStateWriteAt = 0,
	failFinalStatusWrite = false,
	resultStreamNeverAck = false,
	scopeDoneAckDelayMs = 0,
	resultFlowNext,
	resultFlowDeadlineMs = 5_000,
	readBridgeLatencyMs = 0,
	clockNowMs,
	legacyScopeBridge = false,
	missingScopeEntries = false,
	acceptLegacyResult,
	observeBridge,
	signal,
}) {
	const source = readFileSync(bundle, "utf8");
	const log = [];
	const calls = {};
	const pageNavigations = [];
	const data = {};
	const states = { ...initialState };
	const pendingStates = {};
	const stateMessages = [];
	const flowSaves = new Map();
	let stateWriteAttempts = 0;
	let failedResultWrite = false;
	let acceptedLegacyResult = false;
	let eventOrder = 0;
	let stateAckOrder = 0;
	let resultDoneAttemptOrder = 0;
	let resultWriteOrder = 0;
	let maxBridgePayloadUnits = 0;
	let bridgeCallCount = 0;
	let result = null;
	let harnessLoggedIn = false;
	const streamHost = new ResultStreamHarness({
		approvedScopes: scopes.map((scope) =>
			typeof scope === "string" ? scope : scope.name,
		),
		directory: resultSpoolDirectory,
		failAt: resultStreamFailure,
		streamingSupported: resultStreaming,
		legacyResults: acceptLegacyResult ?? !resultStreaming,
	});

	let sampling = false;
	let sampler;
	let loginTimer;
	const browser = await chromium.launch({
		headless: true,
		args: ["--enable-precise-memory-info"],
	});
	try {
		const context = await browser.newContext();
		// Default-deny: Playwright runs the last-registered matching route
		// first, so the fixture route below wins for fixture hosts.
		const blockedOrigins = new Set();
		await context.route("**/*", (route) => {
			const { origin } = new URL(route.request().url());
			if (!blockedOrigins.has(origin)) {
				blockedOrigins.add(origin);
				log.push(`[harness] blocked request to ${origin}`);
			}
			return route.abort("blockedbyclient");
		});
		await context.route(fixtures.hosts, (route) => {
			const request = route.request();
			const f = fixtures.resolve(request.url(), {
				method: request.method(),
				postData: request.postData(),
				headers: request.headers(),
			});
			return route.fulfill({
				...f,
				headers: fixtureCorsHeaders(request.headers(), f.headers, fixtures.cors),
			});
		});
		const target = await context.newPage();
		await target.goto(fixtures.loginUrl);

		const evaluateInPage = async (code) => {
			const attempt = (body) =>
				target.evaluate(async (b) => {
					const AsyncFunction = Object.getPrototypeOf(
						async () => {},
					).constructor;
					try {
						return { ok: true, value: await new AsyncFunction(b)() };
					} catch (e) {
						return { ok: false, error: String(e?.message ?? e) };
					}
				}, body);
			try {
				const trimmed = code.trim();
				const r1 = await attempt(`return await (${trimmed});`);
				if (r1.ok) return r1.value ?? null;
				const r2 = await attempt(trimmed);
				if (r2.ok) return r2.value ?? null;
				log.push(`evaluate failed: ${r2.error}`);
			} catch (e) {
				log.push(`evaluate threw: ${e}`);
			}
			return null;
		};

		const archive = exportArchive({ fixtures, evaluateInPage, data, log });
		const dispatch = async (method, a) => {
			calls[method] = (calls[method] || 0) + 1;
			switch (method) {
				case "evaluate":
					return evaluateInPage(String(a[0] ?? ""));
				case "goto":
					pageNavigations.push(String(a[0]));
					if (a[0]) {
						const failure = await fixtures.failGoto?.({
							url: String(a[0]),
							loggedIn: harnessLoggedIn,
							call: calls.goto,
						});
						if (failure) return { __shimError: String(failure) };
						await target
							.goto(a[0], { waitUntil: fixtureReady ? "load" : "commit" })
							.catch((e) => log.push(`goto error ${e.message}`));
						if (!fixtureReady)
							await new Promise((r) => setTimeout(r, gotoDelayMs));
					}
					return null;
				case "resultFlowNext": {
					const [scope, boundary, afterSeq] = a;
					const pending = flowSaves.get(boundary);
					if (!resultFlowNext || pending?.scope !== scope)
						return { __shimError: "unknown result-flow boundary" };
					const frame = await resultFlowNext(scope, boundary, afterSeq);
					if (frame?.kind === "ready" && frame.v === 1 && frame.scope === scope &&
						frame.boundary === boundary && Number.isSafeInteger(frame.seq) && frame.seq > afterSeq) {
						await streamHost.setData("result:scope-done", pending);
						flowSaves.delete(boundary);
					}
					return frame;
				}
				case "setData":
					if (String(a[0]).startsWith("result:")) {
						if (resultStreamNeverAck && a[0] === "result:chunk")
							return new Promise(() => {});
						if (scopeDoneAckDelayMs > 0 && a[0] === "result:scope-done")
							await new Promise((resolve) =>
								setTimeout(resolve, scopeDoneAckDelayMs),
							);
						if (resultFlowNext && a[0] === "result:scope-done" && a[1]?.flow?.v === 1) {
							const { flow, ...pending } = a[1];
							flowSaves.set(flow.boundary, pending);
							return { v: 1, boundary: flow.boundary, deadlineMs: resultFlowDeadlineMs };
						}
						if (a[0] === "result:done") resultDoneAttemptOrder = ++eventOrder;
						const ack = await streamHost.setData(a[0], a[1]);
						if (a[0] === "result:done") {
							resultWriteOrder = resultDoneAttemptOrder;
							Object.assign(states, pendingStates);
						}
						return ack;
					}
					if (a[0] === "result") {
						const nextResult = a[1] == null ? null : JSON.parse(a[1]);
						if (
							failResultWrite &&
							!failedResultWrite &&
							Array.isArray(nextResult?.errors) &&
							!nextResult.errors.length
						) {
							failedResultWrite = true;
							return { __shimError: "synthetic result write failed" };
						}
						await streamHost.setData("result", a[1]);
						resultWriteOrder = ++eventOrder;
						// Accepted replacements really overwrite the payload; committed
						// cursors are not rolled back if a later result is empty/fatal.
						result = nextResult;
						acceptedLegacyResult = nextResult !== null &&
							Array.isArray(nextResult.errors) &&
							!nextResult.errors.some((error) => error.disposition === "fatal");
						if (acceptedLegacyResult)
							Object.assign(states, pendingStates);
					} else if (a[0] === "STATE") {
						if (
							!scopes.some(
								(scope) =>
									(typeof scope === "string" ? scope : scope.name) ===
									a[1]?.stream,
							)
						)
							return { __shimError: "invalid PDPP STATE message" };
						if (++stateWriteAttempts === failStateWriteAt)
							return { __shimError: "synthetic STATE write failed" };
						if (stateAckDelayMs > 0)
							await new Promise((resolve) =>
								setTimeout(resolve, stateAckDelayMs),
							);
						const message = JSON.parse(JSON.stringify(a[1]));
						stateAckOrder = ++eventOrder;
						stateMessages.push(message);
						// Thin-host STATE stays staged until result:done. Legacy results
						// arrive first, so their subsequent acknowledged STATE can commit.
						pendingStates[message.stream] = message.cursor;
						if (acceptedLegacyResult)
							states[message.stream] = message.cursor;
					} else if (
						failFinalStatusWrite &&
						a[0] === "status" &&
						/^(Complete!|Partial:)/.test(String(a[1]))
					) {
						return { __shimError: "synthetic final status write failed" };
					} else data[a[0]] = a[1];
					return null;
				case "setProgress":
				case "phase":
				case "promptUser":
				case "log":
				case "goHeadless":
				case "closeBrowser":
					return null;
				case "setCover":
					return a[0]?.screen === "hidden" ? "hidden" : "shown";
				case "showBrowser":
					return { headed: true };
				case "url":
					return target.url();
				case "captureDownload":
					return archive.captureDownload(String(a[0] ?? ""));
				case "extractZipEntries": {
					const result = archive.extractZipEntries(a[1]);
					return result.ok ? { ...result, partialErrors: archivePartialErrors } : result;
				}
				case "readZipEntryChunk":
					if (readBridgeLatencyMs > 0)
						await new Promise((resolve) =>
							setTimeout(resolve, readBridgeLatencyMs),
						);
					return archive.readZipEntryChunk(a[0], a[1], a[2], a[3]);
				case "httpFetch": {
					const r = await target.evaluate(
						async ({ url, opts }) => {
							try {
								const res = await fetch(url, {
									method: opts?.method || "GET",
									credentials: "include",
									headers: opts?.headers,
									body: opts?.body ? String(opts.body) : undefined,
								});
								const h = {};
								res.headers.forEach((v, k) => {
									h[k.toLowerCase()] = v;
								});
								return {
									status: res.status,
									text: await res.text(),
									headers: h,
									error: null,
								};
							} catch (e) {
								return {
									status: 0,
									text: "",
									headers: {},
									error: String(e?.message ?? e),
								};
							}
						},
						{ url: String(a[0]), opts: a[1] },
					);
					let json = null;
					try {
						json = JSON.parse(r.text);
					} catch {}
					return { ok: r.status >= 200 && r.status < 300, json, ...r };
				}
				default:
					// click/fill/press/selectorState/captureNetwork etc. exist
					// on the host but no eligible connector uses them yet. Fail loudly
					// rather than fake a result.
					return {
						__shimError: `harness: page.${method} is not implemented; add it before enabling a connector that needs it`,
					};
			}
		};

		const runner = await context.newPage();
		await runner.route("https://runner.local/", (r) =>
			r.fulfill({
				contentType: "text/html",
				body: "<!doctype html><body></body>",
			}),
		);
		await runner.exposeBinding("__pageApi", async (_src, method, args) => {
			const requestUnits = jsonPayloadUnits([method, args]);
			maxBridgePayloadUnits = Math.max(maxBridgePayloadUnits, requestUnits);
			bridgeCallCount++;
			if (requestUnits > PAGE_BRIDGE_MAX_UNITS)
				return {
					__shimError:
						"Bridge request argument exceeds 256 Ki UTF-16 code units",
				};
			const result = await dispatch(method, args);
			await observeBridge?.(method, args, result);
			const replyUnits = jsonPayloadUnits(result);
			maxBridgePayloadUnits = Math.max(maxBridgePayloadUnits, replyUnits);
			if (replyUnits > PAGE_BRIDGE_MAX_UNITS)
				return {
					__shimError: "Bridge reply exceeds 256 Ki UTF-16 code units",
				};
			return result;
		});
		runner.on("console", (m) => {
			const message = m.text();
			const limit = message.includes("[chatgpt-timing]") ? 4096 : 300;
			log.push(`[bundle] ${message.slice(0, limit)}`);
		});
		runner.on("pageerror", (e) => log.push(`runner pageerror: ${e.message}`));
		await runner.goto("https://runner.local/");
		let maxHeapBytes;
		if (sampleHeap) {
			const performanceSession = await context.newCDPSession(runner);
			await performanceSession.send("Performance.enable");
			maxHeapBytes = 0;
			sampling = true;
			const sample = async () => {
				const { metrics } = await performanceSession.send(
					"Performance.getMetrics",
				);
				const heap = metrics.find((metric) => metric.name === "JSHeapUsedSize");
				if (heap) maxHeapBytes = Math.max(maxHeapBytes, heap.value);
			};
			sampler = (async () => {
				while (sampling) {
					await sample();
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				await sample();
				// The handler is attached here so a failed sample (closed session,
				// crashed target) cannot go unhandled while evaluate runs. A partial
				// measurement is not a measurement: report none, so a heap-bound
				// assertion fails instead of passing on the samples taken so far.
			})().catch(() => {
				maxHeapBytes = undefined;
			});
		}

		if (loginAfterMs === Number.POSITIVE_INFINITY) {
			harnessLoggedIn = false;
			await fixtures.setLoggedIn(false, target); // the user never signs in
		} else if (loginAfterMs > 0) {
			harnessLoggedIn = false;
			await fixtures.setLoggedIn(false, target);
			loginTimer = setTimeout(() => {
				log.push("[user] signs in");
				harnessLoggedIn = true;
				fixtures.setLoggedIn(true);
				target.goto(fixtures.homeUrl, { waitUntil: "commit" }).catch(() => {});
			}, loginAfterMs);
		} else {
			harnessLoggedIn = true;
			await fixtures.setLoggedIn(true, target);
		}

		const started = Date.now();
		const evaluated = runner.evaluate(hostMain, {
			source,
			scopes,
			initialState,
			supportsStateArgument,
			methods: [
				...(resultStreaming ? THIN_HOST_SHIM_METHODS : SHIM_METHODS),
				...(coverSupport ? ["setCover"] : []),
				...(resultFlowNext ? ["resultFlowNext"] : []),
			],
			loginWaitMs,
			env,
			timerScale,
			clockNowMs,
			includeScopeEntries: !legacyScopeBridge,
			omitScopeEntries: missingScopeEntries,
			thinHost: resultStreaming,
		});
		const ret = await untilAborted(evaluated, signal);
		sampling = false;
		await sampler;
		const stubLine = log.find((l) => l.includes("[pageshim] stubHits="));
		return {
			ret,
			elapsedMs: Date.now() - started,
			maxHeapBytes,
			calls,
			pageNavigations,
			bridgeCallCount,
			maxBridgePayloadUnits,
			data,
			stateAckOrder,
			resultDoneAttemptOrder,
			resultWriteOrder,
			states,
			stateMessages,
			result,
			streamResult: streamHost.mode === "stream" ? streamHost.summary() : null,
			streamDone: streamHost.doneValue ?? null,
			streamScopeFiles:
				streamHost.mode === "stream"
					? Object.fromEntries(
							[...streamHost.files].map(([scope, entry]) => [
								scope,
								entry.path,
							]),
						)
					: {},
			archiveStats: archive.stats,
			stubHits: stubLine ? JSON.parse(stubLine.split("stubHits=")[1]) : null,
			log,
		};
	} finally {
		clearTimeout(loginTimer);
		sampling = false;
		await sampler;
		for (const entry of streamHost.files.values())
			await entry.handle?.close().catch(() => {});
		await browser.close();
	}
}

// Ordinary fixture runs opt into load readiness. Explicit timing controls keep
// authentic wall-clock behavior, including the 45-second sign-in regression.
export function runFixtureHarness(options) {
	return runHarness({
		...options,
		fixtureReady: options.fixtureReady ?? (
			options.loginAfterMs === undefined &&
			options.gotoDelayMs === undefined &&
			options.timerScale === undefined
		),
	});
}
