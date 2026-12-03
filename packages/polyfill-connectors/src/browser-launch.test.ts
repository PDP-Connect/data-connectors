// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";
import {
	acquireBrowserForConnector,
	acquireIsolatedBrowser,
	CDP_ATTACH_SESSION_RACE_EXHAUSTED_CODE,
	CdpAttachSessionRaceExhaustedError,
	closeRemoteCdpPageTargets,
	configuredBrowserChannel,
	connectOverCdpWithRetry,
	DISABLE_SERVICE_WORKER_NETWORK_ENV,
	decideContainerHeadedBrowserGate,
	fetchPageTargetWsUrl,
	fileFlushOutcome,
	HAR_RECORD_PATH_ENV,
	HEADED_BROWSER_UNAVAILABLE_CODE,
	HeadedBrowserUnavailableError,
	isCdpAttachSessionRaceError,
	isDefinitivelyZeroViewport,
	redactHarDocument,
	redactHarFileBestEffort,
	remoteCdpPageCleanupSkipReason,
	resolveDeploymentBrowserHeadless,
	resolvePageTargetWsUrl,
	runCdpAttemptWithRaceGuard,
	STORAGE_STATE_RECORD_PATH_ENV,
	shouldCleanRemoteCdpPageTargets,
	startRemoteCdpHarRecording,
	type UnhandledRejectionHost,
	warnIfRecordingSharedRemoteBrowser,
	withScenarioClockPaused,
} from "./browser-launch.ts";

const ENV_VARS = [
	"PDPP_BROWSER_HEADLESS",
	"PDPP_FORCE_CONTAINER",
	"PDPP_ALLOW_HEADED_CONTAINER_BROWSER",
] as const;

test("macOS local connector browser uses system Chrome with its sandbox enabled", {
	skip: process.platform !== "darwin",
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-browser-security-"));
	const previousRoot = process.env.PDPP_BROWSER_PROFILE_ROOT;
	const previousChannel = process.env.PDPP_BROWSER_CHANNEL;
	const previousCdpHost = process.env.PDPP_BROWSER_CDP_HOST;
	const previousCdpPort = process.env.PDPP_BROWSER_CDP_PORT;
	let handle: Awaited<ReturnType<typeof acquireIsolatedBrowser>> | undefined;
	process.env.PDPP_BROWSER_PROFILE_ROOT = dir;
	delete process.env.PDPP_BROWSER_CHANNEL;
	t.after(async () => {
		await handle?.release();
		if (previousRoot === undefined) {
			delete process.env.PDPP_BROWSER_PROFILE_ROOT;
		} else {
			process.env.PDPP_BROWSER_PROFILE_ROOT = previousRoot;
		}
		if (previousChannel === undefined) {
			delete process.env.PDPP_BROWSER_CHANNEL;
		} else {
			process.env.PDPP_BROWSER_CHANNEL = previousChannel;
		}
		if (previousCdpHost === undefined) {
			delete process.env.PDPP_BROWSER_CDP_HOST;
		} else {
			process.env.PDPP_BROWSER_CDP_HOST = previousCdpHost;
		}
		if (previousCdpPort === undefined) {
			delete process.env.PDPP_BROWSER_CDP_PORT;
		} else {
			process.env.PDPP_BROWSER_CDP_PORT = previousCdpPort;
		}
		await rm(dir, { recursive: true, force: true });
	});
	handle = await acquireIsolatedBrowser({
		profileName: "security-check",
		headless: true,
		streamingEnabled: true,
		harRecording: { path: join(dir, "capture.har") },
		storageStateRecording: { path: join(dir, "storage.json") },
	});
	const browser = handle.context.browser();
	assert.ok(browser);
	const cdp = await browser.newBrowserCDPSession();
	const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
	const main = processInfo.find((entry) => entry.type === "browser");
	assert.ok(main);
	const command = execFileSync(
		"ps",
		["-p", String(main.id), "-o", "command="],
		{ encoding: "utf8" },
	);
	assert.ok(
		command.includes(
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		),
		"connector must use the system browser that receives security updates",
	);
	assert.ok(
		!command.includes("--no-sandbox"),
		"connector must retain Chromium sandboxing on macOS",
	);
	await handle.context.route("http://fixture.invalid/**", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: '<input type="file"><a download="fixture.txt" href="data:text/plain,synthetic">download</a>',
		}),
	);
	const page = await handle.context.newPage();
	await page.goto("http://fixture.invalid/");
	await page.evaluate(() => localStorage.setItem("fixture", "retained"));
	await handle.context.addCookies([
		{
			name: "fixture",
			value: "cookie",
			url: "http://fixture.invalid",
			expires: Date.now() / 1000 + 3600,
		},
	]);
	await page.locator("input").setInputFiles({
		name: "upload.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("upload"),
	});
	assert.equal(
		await page.locator("input").evaluate((input) => {
			if (!(input instanceof HTMLInputElement)) {
				throw new Error("missing file input");
			}
			return input.files?.[0]?.text();
		}),
		"upload",
	);
	const download = page.waitForEvent("download");
	await page.locator("a").click();
	await (await download).saveAs(join(dir, "download.txt"));
	assert.equal(await readFile(join(dir, "download.txt"), "utf8"), "synthetic");
	const running = await cdp.send("SystemInfo.getProcessInfo");
	const renderers = running.processInfo.filter(
		(entry) => entry.type === "renderer",
	);
	assert.ok(renderers.length > 0, "must inspect at least one real renderer");
	for (const renderer of renderers) {
		assert.equal(
			execFileSync(
				"/usr/bin/python3",
				[
					"-c",
					"import ctypes,sys; f=ctypes.CDLL('/usr/lib/libsandbox.1.dylib').sandbox_check; print(f(int(sys.argv[1]),None,0))",
					String(renderer.id),
				],
				{ encoding: "utf8" },
			).trim(),
			"1",
			"renderer must have the macOS sandbox enabled",
		);
	}
	const remote = await acquireIsolatedBrowser({
		profileName: "remote-security-check",
		headless: true,
		remoteCdpUrl: `http://127.0.0.1:${process.env.PDPP_BROWSER_CDP_PORT}`,
		preserveRemotePagesOnAcquire: true,
	});
	try {
		assert.ok(
			remote.context.pages().some((entry) => entry.url() === page.url()),
		);
		const remotePage = await remote.context.newPage();
		await remotePage.setContent("<title>remote fixture</title>");
		assert.equal(await remotePage.title(), "remote fixture");
	} finally {
		await remote.release();
	}
	assert.equal(
		await page.evaluate(() => localStorage.getItem("fixture")),
		"retained",
	);
	await handle.release();
	assert.equal((await handle.harRecordingOutcome?.())?.flushed, true);
	assert.equal((await handle.storageStateRecordingOutcome?.())?.flushed, true);
	handle = await acquireIsolatedBrowser({
		profileName: "security-check",
		headless: true,
	});
	await handle.context.route("http://fixture.invalid/**", (route) =>
		route.fulfill({ body: "fixture" }),
	);
	const reopened = await handle.context.newPage();
	await reopened.goto("http://fixture.invalid/");
	assert.equal(
		await reopened.evaluate(() => localStorage.getItem("fixture")),
		"retained",
	);
	assert.equal(
		(await handle.context.cookies()).find((cookie) => cookie.name === "fixture")
			?.value,
		"cookie",
	);
});

test("macOS missing Chrome fails before profile creation even with a prepared browser cache", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-missing-chrome-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"--eval",
			`
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		import assert from "node:assert/strict";
		Object.defineProperty(process, "platform", { value: "darwin" });
		const exists = fs.existsSync;
		const access = fs.accessSync;
		fs.accessSync = (path, mode) => { if (path === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") throw new Error("simulated missing Chrome"); return access(path, mode); };
		fs.existsSync = path => path === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ? false : exists(path);
		syncBuiltinESMExports();
		delete process.env.PDPP_BROWSER_CHANNEL;
		process.env.PDPP_BROWSER_PROFILE_ROOT = ${JSON.stringify(join(dir, "profiles"))};
		process.env.PLAYWRIGHT_BROWSERS_PATH = ${JSON.stringify(join(dir, "cache"))};
		const { chromium } = await import("patchright");
		const binary = chromium.executablePath();
		fs.mkdirSync(new URL(".", "file://" + binary), { recursive: true });
		fs.writeFileSync(binary, ${JSON.stringify("#!/bin/sh\nexit 97\n")}, { mode: 0o700 });
		const { acquireIsolatedBrowser } = await import(${JSON.stringify(new URL("./browser-launch.ts", import.meta.url).href)});
		// copy-assertion-ok: missing-Chrome recovery must require the updated system browser in Applications.
		await assert.rejects(acquireIsolatedBrowser({ profileName: "missing", headless: true }), /Install or update Google Chrome.*Applications/);
		assert.equal(fs.existsSync(process.env.PDPP_BROWSER_PROFILE_ROOT), false);
	`,
		],
		{ encoding: "utf8", timeout: 30_000 },
	);
	assert.equal(result.status, 0, result.stderr);
});

for (const [message, expected] of [
	[
		"[err] sandbox initialization failed: Operation not permitted",
		// copy-assertion-ok: the sandbox-init remedy must require approved execution while retaining browser sandboxing.
		/browser sandbox.*failed.*approved execution outside that sandbox/i,
	],
	["Timeout 30000ms exceeded", /^Timeout 30000ms exceeded$/],
	["spawn EPERM", /^spawn EPERM$/],
	[
		"sandbox initialization failed: unknown reason",
		/^sandbox initialization failed: unknown reason$/,
	],
] as const) {
	test(`local launch diagnostic preserves the observed cause: ${message}`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "pdpp-launch-error-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"--input-type=module",
				"--eval",
				`
			import { registerHooks } from "node:module";
			import assert from "node:assert/strict";
			Object.defineProperty(process, "platform", { value: "darwin" });
			process.env.PDPP_BROWSER_PROFILE_ROOT = ${JSON.stringify(dir)};
			process.env.PDPP_BROWSER_CHANNEL = "chromium";
			registerHooks({ resolve(specifier, context, next) {
				if (specifier === "patchright") return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(`import assert from "node:assert/strict";
				export const attempts = [];
				export const chromium = { launchPersistentContext(_profile, options) {
					attempts.push(options);
					assert.equal(options.chromiumSandbox, true);
					assert.equal(options.args.some(flag => /^--(?:no-sandbox|disable-setuid-sandbox)(?:=|$)/.test(flag)), false);
					throw new Error(${JSON.stringify(message)});
				} };`)}), shortCircuit: true };
				return next(specifier, context);
			} });
			const { acquireIsolatedBrowser } = await import(${JSON.stringify(new URL("./browser-launch.ts", import.meta.url).href)});
			const { attempts } = await import("patchright");
			await assert.rejects(acquireIsolatedBrowser({ profileName: "failure", headless: true }), error => {
				// copy-assertion-ok: known sandbox-init failure gets approved-execution guidance; unrelated causes remain unchanged.
				assert.match(error.message, ${expected.toString()});
				${message.includes("Operation not permitted") ? `assert.equal(error.cause.message, ${JSON.stringify(message)});` : ""}
				return true;
			});
			assert.equal(attempts.length, 1, "startup failure must not retry the browser launch");
			assert.equal(attempts[0].chromiumSandbox, true);
			assert.equal(attempts[0].args.some(flag => /^--(?:no-sandbox|disable-setuid-sandbox)(?:=|$)/.test(flag)), false);
		`,
			],
			{ encoding: "utf8", timeout: 30_000 },
		);
		assert.equal(result.status, 0, result.stderr);
	});
}

function withEnv(values: Partial<Record<(typeof ENV_VARS)[number], string>>) {
	const previous = new Map<string, string | undefined>();
	for (const name of ENV_VARS) {
		previous.set(name, process.env[name]);
		delete process.env[name];
	}
	for (const [name, value] of Object.entries(values)) {
		if (typeof value === "string") {
			process.env[name] = value;
		}
	}
	return () => {
		for (const [name, value] of previous) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	};
}

// ─── In-container fail-closed gate (narrow: HEADED only) ──────────────
//
// We exercise the gate via the pure decision helper rather than against
// the live launcher. The launcher itself successfully spawns a Chromium
// in this test environment when the gate does NOT fire, which would
// turn every "must NOT throw the typed error" assertion into a real
// browser launch — slow, flaky, and unrelated to the policy under test.
// One integration test remains for the fail-closed case because it
// short-circuits before any launcher work runs.

test("decideContainerHeadedBrowserGate: host-direct headed acquisition proceeds", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: false,
			escapeHatchEnabled: false,
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: host-direct headless acquisition proceeds", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: true,
			inContainer: false,
			escapeHatchEnabled: false,
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: HEADLESS in container proceeds (legitimate non-interactive workload)", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: true,
			inContainer: true,
			escapeHatchEnabled: false,
		}),
		{
			kind: "proceed",
		},
	);
});

test("decideContainerHeadedBrowserGate: HEADED in container fails closed", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: true,
			escapeHatchEnabled: false,
		}),
		{ kind: "fail_closed" },
	);
});

test("decideContainerHeadedBrowserGate: Core's managed browser runtime permits headed local Chromium", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: true,
			escapeHatchEnabled: false,
			managedDisplayAvailable: true,
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: Core's omitted browser mode uses the managed headed path", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: undefined,
			inContainer: true,
			escapeHatchEnabled: false,
			managedDisplayAvailable: true,
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: escape hatch downgrades HEADED-in-container to warn_and_proceed", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: true,
			escapeHatchEnabled: true,
		}),
		{
			kind: "warn_and_proceed",
		},
	);
});

test("decideContainerHeadedBrowserGate: escape hatch is a no-op when not in container", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: false,
			escapeHatchEnabled: true,
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: undefined headless in container fails closed (mirrors the headed baseline)", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: undefined,
			inContainer: true,
			escapeHatchEnabled: false,
		}),
		{ kind: "fail_closed" },
	);
});

test("decideContainerHeadedBrowserGate: undefined headless on host (no container) proceeds", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: undefined,
			inContainer: false,
			escapeHatchEnabled: false,
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: HEADED in container with remoteCdpUrl proceeds (remote browser is operator-visible)", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: true,
			escapeHatchEnabled: false,
			remoteCdpUrl: "http://neko:9223",
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: undefined headless in container with remoteCdpUrl proceeds", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: undefined,
			inContainer: true,
			escapeHatchEnabled: false,
			remoteCdpUrl: "http://neko:9223",
		}),
		{ kind: "proceed" },
	);
});

test("decideContainerHeadedBrowserGate: HEADED in container WITHOUT remoteCdpUrl still fails closed (local headed)", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: true,
			escapeHatchEnabled: false,
		}),
		{ kind: "fail_closed" },
	);
});

test("decideContainerHeadedBrowserGate: empty-string remoteCdpUrl does not bypass the gate", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: false,
			inContainer: true,
			escapeHatchEnabled: false,
			remoteCdpUrl: "",
		}),
		{ kind: "fail_closed" },
	);
});

test("decideContainerHeadedBrowserGate: explicit headless: true in container proceeds even when undefined would not", () => {
	assert.deepEqual(
		decideContainerHeadedBrowserGate({
			headless: true,
			inContainer: true,
			escapeHatchEnabled: false,
		}),
		{
			kind: "proceed",
		},
	);
});

test("acquireBrowserForConnector fails closed when caller omits 'headless' in container", async () => {
	const restore = withEnv({ PDPP_FORCE_CONTAINER: "1" });
	try {
		await assert.rejects(
			() => acquireBrowserForConnector({ profileName: "test_connector" }),
			(err: unknown) => {
				assert.ok(
					err instanceof HeadedBrowserUnavailableError,
					`got ${String(err)}`,
				);
				if (err instanceof HeadedBrowserUnavailableError) {
					assert.equal(err.code, HEADED_BROWSER_UNAVAILABLE_CODE);
					assert.match(err.message, /collector/i);
				}
				return true;
			},
		);
	} finally {
		restore();
	}
});

test("acquireBrowserForConnector fails closed for HEADED in container with no local collector (PDPP_FORCE_CONTAINER=1)", async () => {
	const restore = withEnv({ PDPP_FORCE_CONTAINER: "1" });
	try {
		await assert.rejects(
			() =>
				acquireBrowserForConnector({
					profileName: "test_connector",
					headless: false,
				}),
			(err: unknown) => {
				assert.ok(
					err instanceof HeadedBrowserUnavailableError,
					`got ${String(err)}`,
				);
				if (err instanceof HeadedBrowserUnavailableError) {
					assert.equal(err.code, HEADED_BROWSER_UNAVAILABLE_CODE);
					assert.match(err.message, /container/i);
					assert.match(err.message, /collector/i);
					// Message must explicitly mention that headless is unaffected so
					// the operator who hits this never thinks the gate applies to
					// their non-interactive workload.
					assert.match(err.message, /[Hh]eadless/);
				}
				return true;
			},
		);
	} finally {
		restore();
	}
});

test("HeadedBrowserUnavailableError carries the stable code", () => {
	const err = new HeadedBrowserUnavailableError({ message: "test" });
	assert.equal(err.code, HEADED_BROWSER_UNAVAILABLE_CODE);
	assert.equal(err.name, "HeadedBrowserUnavailableError");
	assert.ok(err instanceof Error);
});

test("configuredBrowserChannel defaults to bundled Patchright Chromium", () => {
	assert.equal(configuredBrowserChannel({}), undefined);
	assert.equal(
		configuredBrowserChannel({ PDPP_BROWSER_CHANNEL: "   " }),
		undefined,
	);
});

test("configuredBrowserChannel preserves explicit channel override", () => {
	assert.equal(
		configuredBrowserChannel({ PDPP_BROWSER_CHANNEL: " chrome " }),
		"chrome",
	);
	assert.equal(
		configuredBrowserChannel({ PDPP_BROWSER_CHANNEL: "chromium" }),
		"chromium",
	);
});

test("resolveDeploymentBrowserHeadless keeps mode deployment-owned when callers omit it", () => {
	assert.equal(resolveDeploymentBrowserHeadless(undefined, {}), false);
	assert.equal(
		resolveDeploymentBrowserHeadless(undefined, { PDPP_BROWSER_HEADLESS: "1" }),
		true,
	);
	assert.equal(
		resolveDeploymentBrowserHeadless(undefined, { PDPP_BROWSER_HEADLESS: "0" }),
		false,
	);
	assert.equal(
		resolveDeploymentBrowserHeadless(false, { PDPP_BROWSER_HEADLESS: "1" }),
		false,
	);
	assert.equal(
		resolveDeploymentBrowserHeadless(true, { PDPP_BROWSER_HEADLESS: "0" }),
		true,
	);
});

// ─── wsUrl extraction (DevToolsActivePort + /json target listing) ──────
//
// We exercise the extraction helpers via injectable `fetch` and a real
// temp dir holding a `DevToolsActivePort` file written in Chromium's
// canonical format. We do NOT spin up a real Chromium for this — the
// extraction's contract is "given a userDataDir with a port file and a
// fetch returning the standard /json shape, return the first page
// target's webSocketDebuggerUrl"; that's a pure data-shape problem.

const FAKE_JSON_RESPONSE = [
	{
		type: "background_page",
		webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/extension",
	},
	{
		type: "page",
		title: "about:blank",
		url: "about:blank",
		webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/PAGE_TARGET_ID",
	},
];

function fakeFetchOk(body: unknown): typeof fetch {
	return ((): Promise<Response> =>
		Promise.resolve(
			new Response(JSON.stringify(body), { status: 200 }),
		)) as typeof fetch;
}

function urlOf(input: string | URL | Request): string {
	if (typeof input === "string") {
		return input;
	}
	if (input instanceof URL) {
		return input.toString();
	}
	return (input as Request).url;
}

test("fetchPageTargetWsUrl picks the first page target from /json", async () => {
	const wsUrl = await fetchPageTargetWsUrl({
		port: 9999,
		fetchImpl: fakeFetchOk(FAKE_JSON_RESPONSE),
	});
	assert.equal(wsUrl, "ws://127.0.0.1:9999/devtools/page/PAGE_TARGET_ID");
});

test("fetchPageTargetWsUrl returns null when no page target is present", async () => {
	const wsUrl = await fetchPageTargetWsUrl({
		port: 9999,
		fetchImpl: fakeFetchOk([
			{
				type: "service_worker",
				webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/page/sw",
			},
			{
				type: "browser",
				webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/abc",
			},
		]),
	});
	assert.equal(wsUrl, null);
});

test("fetchPageTargetWsUrl returns null on /json non-200", async () => {
	const wsUrl = await fetchPageTargetWsUrl({
		port: 9999,
		fetchImpl: ((): Promise<Response> =>
			Promise.resolve(new Response("nope", { status: 500 }))) as typeof fetch,
	});
	assert.equal(wsUrl, null);
});

test("fetchPageTargetWsUrl returns null on /json network error (does not throw)", async () => {
	const wsUrl = await fetchPageTargetWsUrl({
		port: 9999,
		fetchImpl: ((): Promise<Response> =>
			Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch,
	});
	assert.equal(wsUrl, null);
});

test("fetchPageTargetWsUrl returns null on non-JSON body (does not throw)", async () => {
	const wsUrl = await fetchPageTargetWsUrl({
		port: 9999,
		fetchImpl: ((): Promise<Response> =>
			Promise.resolve(
				new Response("not json", { status: 200 }),
			)) as typeof fetch,
	});
	assert.equal(wsUrl, null);
});

test("closeRemoteCdpPageTargets replaces stale page targets before closing them", async () => {
	const seenRequests: Array<{ method: string; url: string }> = [];
	let listCalls = 0;
	const fetchImpl = ((
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = urlOf(input);
		seenRequests.push({ method: init?.method ?? "GET", url });
		if (url.endsWith("/json")) {
			listCalls += 1;
			const body =
				listCalls === 1
					? [
							{
								id: "PAGE_TARGET_ID",
								type: "page",
								url: "https://www.amazon.com/your-orders/orders",
							},
							{
								id: "IFRAME_TARGET_ID",
								type: "iframe",
								url: "https://www.amazon.com/frame",
							},
							{
								id: "SERVICE_WORKER_ID",
								type: "service_worker",
								url: "https://www.amazon.com/sw.js",
							},
						]
					: [
							{ id: "FRESH_PAGE_TARGET_ID", type: "page", url: "about:blank" },
							{
								id: "IFRAME_TARGET_ID",
								type: "iframe",
								url: "https://www.amazon.com/frame",
							},
							{
								id: "SERVICE_WORKER_ID",
								type: "service_worker",
								url: "https://www.amazon.com/sw.js",
							},
						];
			return Promise.resolve(
				new Response(JSON.stringify(body), { status: 200 }),
			);
		}
		if (url.endsWith("/json/new?about:blank")) {
			return Promise.resolve(
				new Response(
					JSON.stringify({
						id: "FRESH_PAGE_TARGET_ID",
						type: "page",
						url: "about:blank",
					}),
					{ status: 200 },
				),
			);
		}
		return Promise.resolve(new Response("Target is closing", { status: 200 }));
	}) as typeof fetch;

	const result = await closeRemoteCdpPageTargets({
		cdpUrl: "http://neko.example.test:9223/devtools/browser/browser-id",
		fetchImpl,
		timeoutMs: 500,
		pollMs: 1,
	});

	assert.deepEqual(result, {
		closed: 1,
		remaining: 0,
		replacementCreated: true,
		skipped: false,
	});
	assert.deepEqual(seenRequests, [
		{ method: "GET", url: "http://neko.example.test:9223/json" },
		{
			method: "PUT",
			url: "http://neko.example.test:9223/json/new?about:blank",
		},
		{
			method: "GET",
			url: "http://neko.example.test:9223/json/close/PAGE_TARGET_ID",
		},
		{ method: "GET", url: "http://neko.example.test:9223/json" },
	]);
});

test("closeRemoteCdpPageTargets does not close the last page when replacement creation fails", async () => {
	const seenRequests: Array<{ method: string; url: string }> = [];
	const fetchImpl = ((
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = urlOf(input);
		seenRequests.push({ method: init?.method ?? "GET", url });
		if (url.endsWith("/json")) {
			return Promise.resolve(
				new Response(
					JSON.stringify([
						{
							id: "ONLY_PAGE_TARGET_ID",
							type: "page",
							url: "https://www.amazon.com",
						},
					]),
					{
						status: 200,
					},
				),
			);
		}
		if (url.endsWith("/json/new?about:blank")) {
			return Promise.resolve(new Response("nope", { status: 500 }));
		}
		return Promise.resolve(new Response("should not close", { status: 200 }));
	}) as typeof fetch;

	const result = await closeRemoteCdpPageTargets({
		cdpUrl: "http://neko.example.test:9223/",
		fetchImpl,
		timeoutMs: 500,
		pollMs: 1,
	});

	assert.deepEqual(result, {
		closed: 0,
		remaining: 1,
		replacementCreated: false,
		skipped: true,
	});
	assert.deepEqual(seenRequests, [
		{ method: "GET", url: "http://neko.example.test:9223/json" },
		{
			method: "PUT",
			url: "http://neko.example.test:9223/json/new?about:blank",
		},
	]);
});

test("closeRemoteCdpPageTargets skips when the CDP URL cannot expose an HTTP target list", async () => {
	let called = false;
	const result = await closeRemoteCdpPageTargets({
		cdpUrl: "unix:/tmp/chrome.sock",
		fetchImpl: (() => {
			called = true;
			return Promise.resolve(new Response("unexpected", { status: 200 }));
		}) as typeof fetch,
	});

	assert.deepEqual(result, {
		closed: 0,
		remaining: 0,
		replacementCreated: false,
		skipped: true,
	});
	assert.equal(called, false);
});

test("shouldCleanRemoteCdpPageTargets skips cleanup only for preserved remote pages", () => {
	assert.equal(shouldCleanRemoteCdpPageTargets({}), true);
	assert.equal(
		shouldCleanRemoteCdpPageTargets({ preserveRemotePagesOnAcquire: false }),
		true,
	);
	assert.equal(
		shouldCleanRemoteCdpPageTargets({ preserveRemotePagesOnAcquire: true }),
		false,
	);
});

test("remoteCdpPageCleanupSkipReason names why cleanup is skipped; the env opt-in needs exactly 1", () => {
	assert.equal(remoteCdpPageCleanupSkipReason({}, {}), null);
	assert.equal(
		remoteCdpPageCleanupSkipReason(
			{},
			{ PDPP_REMOTE_CDP_SKIP_PAGE_CLEANUP: "1" },
		),
		"recording_host_fresh_browser",
	);
	for (const value of ["", "0", "true", "yes"]) {
		assert.equal(
			remoteCdpPageCleanupSkipReason(
				{},
				{ PDPP_REMOTE_CDP_SKIP_PAGE_CLEANUP: value },
			),
			null,
			`value ${JSON.stringify(value)} must not skip cleanup`,
		);
	}
	// The caller's own preserve option wins and is the reported reason.
	assert.equal(
		remoteCdpPageCleanupSkipReason(
			{ preserveRemotePagesOnAcquire: true },
			{ PDPP_REMOTE_CDP_SKIP_PAGE_CLEANUP: "1" },
		),
		"preserve_remote_pages_on_acquire",
	);
	assert.equal(
		shouldCleanRemoteCdpPageTargets(
			{},
			{ PDPP_REMOTE_CDP_SKIP_PAGE_CLEANUP: "1" },
		),
		false,
	);
});

test("withScenarioClockPaused nests, and restores the pause counter when the body throws", async () => {
	const scope = globalThis as { __pdppScenarioClockPaused?: number };
	const before = scope.__pdppScenarioClockPaused ?? 0;
	const seen: number[] = [];
	await withScenarioClockPaused(async () => {
		seen.push(scope.__pdppScenarioClockPaused ?? 0);
		await withScenarioClockPaused(async () => {
			seen.push(scope.__pdppScenarioClockPaused ?? 0);
		});
		seen.push(scope.__pdppScenarioClockPaused ?? 0);
	});
	assert.deepEqual(seen, [before + 1, before + 2, before + 1]);
	await assert.rejects(
		withScenarioClockPaused(() => Promise.reject(new Error("acquire failed"))),
		/acquire failed/,
	);
	assert.equal(scope.__pdppScenarioClockPaused ?? 0, before);
});

function freeLoopbackPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createNetServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

test("remote CDP attach records HAR and storage state, keeps existing tabs, and leaves the browser running", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-remote-har-test-"));
	const site = createHttpServer((_req, res) => {
		res.writeHead(200, {
			"content-type": "text/html",
			"set-cookie": "remote_session=abc123; Path=/",
		});
		res.end("<html><body>remote har fixture</body></html>");
	});
	await new Promise<void>((resolve) => {
		site.listen(0, "127.0.0.1", resolve);
	});
	const siteAddress = site.address();
	const sitePort =
		typeof siteAddress === "object" && siteAddress ? siteAddress.port : 0;
	const cdpPort = await freeLoopbackPort();
	// A persistent context is the browser's default context, the one a CDP
	// attach hands to the connector, so the owner's tab shares it with ours.
	const remote = await chromium.launchPersistentContext(join(dir, "profile"), {
		args: [`--remote-debugging-port=${String(cdpPort)}`],
	});
	t.after(async () => {
		await remote.close().catch(() => undefined);
		await new Promise<void>((resolve) => {
			site.close(() => resolve());
		});
		await rm(dir, { recursive: true, force: true });
	});
	const ownersTab = await remote.newPage();
	await ownersTab.goto("about:blank#owners-tab");

	const harPath = join(dir, "remote.har");
	const storageStatePath = join(dir, "remote-storage-state.json");
	const handle = await acquireIsolatedBrowser({
		profileName: "remote_har_test",
		remoteCdpUrl: `http://127.0.0.1:${String(cdpPort)}`,
		preserveRemotePagesOnAcquire: true,
		harRecording: { path: harPath },
		storageStateRecording: { path: storageStatePath },
	});
	const page = await handle.context.newPage();
	await page.goto(`http://127.0.0.1:${String(sitePort)}/fixture`);
	// The runtime leaves its page open during a recording run and expects
	// release() to close it, so the test does not close it either.
	await handle.release();

	assert.deepEqual(await handle.harRecordingOutcome?.(), {
		flushed: true,
		path: harPath,
	});
	assert.deepEqual(await handle.storageStateRecordingOutcome?.(), {
		flushed: true,
		path: storageStatePath,
	});
	const har = JSON.parse(await readFile(harPath, "utf8")) as {
		log: { entries: { request: { url: string } }[] };
	};
	assert.ok(
		har.log.entries.some((entry) =>
			entry.request.url.endsWith(`:${String(sitePort)}/fixture`),
		),
		"HAR must contain the request made through the attached context",
	);
	const storageState = JSON.parse(await readFile(storageStatePath, "utf8")) as {
		cookies: { name: string }[];
	};
	assert.ok(
		storageState.cookies.some((cookie) => cookie.name === "remote_session"),
		"storage state must contain the cookie set during the attached run",
	);
	assert.equal(
		remote.browser()?.isConnected() ?? true,
		true,
		"remote browser must keep running",
	);
	assert.equal(ownersTab.isClosed(), false, "pre-existing tab must stay open");
	assert.equal(
		remote.pages().some((p) => p.url().endsWith("/fixture")),
		false,
		"release() must close the page the run created",
	);
});

test("remote CDP recording embeds the bodies of downloads from run-owned pages only", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-remote-har-download-test-"));
	const site = createHttpServer((req, res) => {
		if (req.url?.endsWith(".zip")) {
			res.writeHead(200, {
				"content-type": "application/zip",
				"content-disposition": "attachment; filename=export.zip",
			});
			res.end(`zip-bytes-for-${req.url}`);
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<html><body>downloads</body></html>");
	});
	await new Promise<void>((resolve) => {
		site.listen(0, "127.0.0.1", resolve);
	});
	const siteAddress = site.address();
	const sitePort =
		typeof siteAddress === "object" && siteAddress ? siteAddress.port : 0;
	const origin = `http://127.0.0.1:${String(sitePort)}`;
	const cdpPort = await freeLoopbackPort();
	const remote = await chromium.launchPersistentContext(join(dir, "profile"), {
		args: [`--remote-debugging-port=${String(cdpPort)}`],
	});
	t.after(async () => {
		await remote.close().catch(() => undefined);
		await new Promise<void>((resolve) => {
			site.close(() => resolve());
		});
		await rm(dir, { recursive: true, force: true });
	});
	const harPath = join(dir, "remote.har");
	const handle = await acquireIsolatedBrowser({
		profileName: "remote_har_download_test",
		remoteCdpUrl: `http://127.0.0.1:${String(cdpPort)}`,
		preserveRemotePagesOnAcquire: true,
		harRecording: { path: harPath },
	});
	// The owner opens a tab in the attached browser and downloads a file
	// while the run is recording; the run downloads its own export.
	const attachedContext = handle.context;
	const ownersTab = await remote.newPage();
	await ownersTab.goto(`${origin}/owner`);
	const ownerDownload = ownersTab.waitForEvent("download");
	await ownersTab.evaluate((href) => {
		window.location.href = href;
	}, `${origin}/owner-private.zip`);
	await (await ownerDownload).path();

	const page = await attachedContext.newPage();
	await page.goto(`${origin}/run`);
	const runDownload = page.waitForEvent("download");
	await page.evaluate((href) => {
		window.location.href = href;
	}, `${origin}/export.zip`);
	await (await runDownload).path();
	await handle.release();

	const har = JSON.parse(await readFile(harPath, "utf8")) as {
		log: {
			entries: {
				request: { url: string };
				response: { content?: { encoding?: string; text?: string } };
			}[];
		};
	};
	const bodyFor = (suffix: string): string | undefined => {
		const entry = har.log.entries.findLast((e) =>
			e.request.url.endsWith(suffix),
		);
		const content = entry?.response.content;
		return content?.encoding === "base64" && content.text
			? Buffer.from(content.text, "base64").toString("utf8")
			: undefined;
	};
	assert.equal(bodyFor("/export.zip"), "zip-bytes-for-/export.zip");
	assert.equal(
		bodyFor("/owner-private.zip"),
		undefined,
		"a download in the owner's tab must not be embedded",
	);
	assert.equal(ownersTab.isClosed(), false, "owner's tab must stay open");
});

test("remote CDP HAR start failure disconnects without closing any page", async () => {
	let disconnects = 0;
	let failureHook = 0;
	await assert.rejects(
		startRemoteCdpHarRecording({
			browser: {
				close: () => {
					disconnects += 1;
					return Promise.resolve();
				},
			},
			context: {
				routeFromHAR: () => Promise.reject(new Error("har start refused")),
			},
			harPath: "/nonexistent/remote.har",
			onFailure: () => {
				failureHook += 1;
			},
			profileName: "remote_har_test",
		}),
		/har start refused/,
	);
	// The fake context exposes no pages and no close(), so the only way to
	// pass is to disconnect the client and touch nothing else.
	assert.equal(disconnects, 1);
	assert.equal(failureHook, 1);
});

test("warnIfRecordingSharedRemoteBrowser warns once when other pages are open, not for blank ones", () => {
	const writes: string[] = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		writes.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	const page = (url: string) => ({ isClosed: () => false, url: () => url });
	try {
		warnIfRecordingSharedRemoteBrowser(
			{ pages: () => [page("about:blank")] } as never,
			"p",
		);
		assert.equal(writes.length, 0);
		warnIfRecordingSharedRemoteBrowser(
			{
				pages: () => [page("about:blank"), page("https://mail.example/")],
			} as never,
			"p",
		);
	} finally {
		process.stderr.write = original;
	}
	assert.equal(writes.length, 1);
	assert.match(writes[0] ?? "", /1 other open page/);
	assert.match(writes[0] ?? "", /dedicated sandbox profile/);
});

test("resolvePageTargetWsUrl reads DevToolsActivePort then queries /json with the parsed port", async () => {
	const userDataDir = await mkdtemp(join(tmpdir(), "pdpp-launch-test-"));
	try {
		// Chromium writes two lines: PORT, then /devtools/browser/<id>.
		await writeFile(
			join(userDataDir, "DevToolsActivePort"),
			"9999\n/devtools/browser/abc-123\n",
			"utf8",
		);
		let calledUrl: string | null = null;
		const wsUrl = await resolvePageTargetWsUrl({
			userDataDir,
			timeoutMs: 200,
			pollMs: 5,
			fetchImpl: ((input: string | URL | Request): Promise<Response> => {
				calledUrl = urlOf(input);
				return Promise.resolve(
					new Response(JSON.stringify(FAKE_JSON_RESPONSE), { status: 200 }),
				);
			}) as typeof fetch,
		});
		assert.equal(
			calledUrl,
			"http://127.0.0.1:9999/json",
			"fetch should target the parsed port on loopback",
		);
		assert.equal(wsUrl, "ws://127.0.0.1:9999/devtools/page/PAGE_TARGET_ID");
	} finally {
		await rm(userDataDir, { recursive: true, force: true });
	}
});

test("resolvePageTargetWsUrl returns null when DevToolsActivePort never appears", async () => {
	const userDataDir = await mkdtemp(join(tmpdir(), "pdpp-launch-test-"));
	try {
		// Don't write the file; resolver should give up after timeoutMs.
		const wsUrl = await resolvePageTargetWsUrl({
			userDataDir,
			timeoutMs: 100,
			pollMs: 10,
			fetchImpl: fakeFetchOk(FAKE_JSON_RESPONSE),
		});
		assert.equal(wsUrl, null);
	} finally {
		await rm(userDataDir, { recursive: true, force: true });
	}
});

test("resolvePageTargetWsUrl returns null when DevToolsActivePort is malformed", async () => {
	const userDataDir = await mkdtemp(join(tmpdir(), "pdpp-launch-test-"));
	try {
		await writeFile(
			join(userDataDir, "DevToolsActivePort"),
			"not-a-port\n/devtools/browser/abc\n",
			"utf8",
		);
		const wsUrl = await resolvePageTargetWsUrl({
			userDataDir,
			timeoutMs: 100,
			pollMs: 10,
			fetchImpl: fakeFetchOk(FAKE_JSON_RESPONSE),
		});
		assert.equal(wsUrl, null);
	} finally {
		await rm(userDataDir, { recursive: true, force: true });
	}
});

// ─── Remote-CDP attach session-closed race recognition + retry ─────────
//
// The production failure was `connectOverCDP` rejecting with
// `Protocol error (Network.setCacheDisabled): Internal server error,
// session closed.` when Patchright auto-attaches to a transient n.eko
// target that is being torn down mid-attach. The race is transient, so we
// retry the WHOLE attach. We exercise the predicate and the retry policy
// directly with an injectable `connect` and `sleep` — no live browser.

// The exact production error message shape (patchright crConnection.js
// `dispose()` sets this message; `setMessage` prefixes the CDP method).
const PRODUCTION_RACE_MESSAGE =
	"Protocol error (Network.setCacheDisabled): Internal server error, session closed.";

test("isCdpAttachSessionRaceError matches the production setCacheDisabled session-closed error", () => {
	assert.equal(
		isCdpAttachSessionRaceError(new Error(PRODUCTION_RACE_MESSAGE)),
		true,
	);
	// Bare string form (some transports surface message-only).
	assert.equal(isCdpAttachSessionRaceError(PRODUCTION_RACE_MESSAGE), true);
});

test("isCdpAttachSessionRaceError does NOT match unrelated protocol errors (fail fast)", () => {
	// Wrong CDP method — a session-closed on some other command is not this race.
	assert.equal(
		isCdpAttachSessionRaceError(
			new Error("Protocol error (Target.attachToTarget): session closed"),
		),
		false,
	);
	// setCacheDisabled but not session-closed (e.g. a real argument error).
	assert.equal(
		isCdpAttachSessionRaceError(
			new Error(
				"Protocol error (Network.setCacheDisabled): Invalid parameters",
			),
		),
		false,
	);
	// Completely unrelated failures must fail fast.
	assert.equal(
		isCdpAttachSessionRaceError(
			new Error("connect ECONNREFUSED 127.0.0.1:9223"),
		),
		false,
	);
	assert.equal(
		isCdpAttachSessionRaceError(new Error("WebSocket error: 403 Forbidden")),
		false,
	);
	assert.equal(isCdpAttachSessionRaceError(undefined), false);
	assert.equal(isCdpAttachSessionRaceError(null), false);
	assert.equal(isCdpAttachSessionRaceError({}), false);
});

// The retry-LOOP tests inject a trivial `runAttempt` that just calls `connect`
// directly. They exercise the loop's backoff/budget/fail-fast policy, NOT the
// per-attempt unhandled-rejection guard (which has its own block below). This
// keeps them fast (no 250ms settle window) and isolated to one concern.
const directAttempt: typeof runCdpAttemptWithRaceGuard = ({ connect }) =>
	connect();

test("connectOverCdpWithRetry returns immediately on first-attempt success (no retry)", async () => {
	let attempts = 0;
	let slept = 0;
	const browser = await connectOverCdpWithRetry<string>({
		connect: () => {
			attempts += 1;
			return Promise.resolve("BROWSER");
		},
		profileName: "amazon",
		redactedUrl: "http://neko/",
		runAttempt: directAttempt,
		sleep: () => {
			slept += 1;
			return Promise.resolve();
		},
	});
	assert.equal(browser, "BROWSER");
	assert.equal(attempts, 1);
	assert.equal(slept, 0, "no sleep on first-attempt success");
});

test("connectOverCdpWithRetry rides out a transient session-closed race then succeeds", async () => {
	let attempts = 0;
	const delays: number[] = [];
	const browser = await connectOverCdpWithRetry<string>({
		connect: () => {
			attempts += 1;
			if (attempts < 3) {
				return Promise.reject(new Error(PRODUCTION_RACE_MESSAGE));
			}
			return Promise.resolve("BROWSER");
		},
		profileName: "amazon",
		redactedUrl: "http://neko/",
		retryDelayMs: 7,
		runAttempt: directAttempt,
		sleep: (ms) => {
			delays.push(ms);
			return Promise.resolve();
		},
	});
	assert.equal(browser, "BROWSER");
	assert.equal(attempts, 3, "two failed attempts then a success");
	assert.deepEqual(
		delays,
		[7, 7],
		"slept the configured delay between each retry",
	);
});

test("connectOverCdpWithRetry rethrows a typed CdpAttachSessionRaceExhaustedError after exhausting the attempt budget", async () => {
	// This IS the source boundary the reference runtime must key off of: the
	// typed .code, not message-text pattern-matching downstream.
	let attempts = 0;
	let slept = 0;
	await assert.rejects(
		() =>
			connectOverCdpWithRetry<string>({
				connect: () => {
					attempts += 1;
					return Promise.reject(new Error(PRODUCTION_RACE_MESSAGE));
				},
				profileName: "amazon",
				redactedUrl: "http://neko/",
				maxAttempts: 3,
				runAttempt: directAttempt,
				sleep: () => {
					slept += 1;
					return Promise.resolve();
				},
			}),
		(err: unknown) => {
			assert.ok(err instanceof CdpAttachSessionRaceExhaustedError);
			assert.equal(err.code, CDP_ATTACH_SESSION_RACE_EXHAUSTED_CODE);
			assert.equal(err.code, "browser_surface_attach_exhausted");
			assert.match(
				err.message,
				/session closed/i,
				"original race message preserved for diagnostics",
			);
			assert.ok(
				err.cause instanceof Error,
				"original error preserved as cause",
			);
			return true;
		},
	);
	assert.equal(attempts, 3, "tried the full budget");
	assert.equal(
		slept,
		2,
		"slept between attempts but not after the final failure",
	);
});

test("connectOverCdpWithRetry does NOT tag a non-race error with the exhausted code, even after retries would have applied", async () => {
	// Guards the negative direction: an unrelated failure (that happens to
	// fail on the first attempt, so there IS no retry) must never acquire the
	// typed code — only the narrow race, only on budget exhaustion.
	await assert.rejects(
		() =>
			connectOverCdpWithRetry<string>({
				connect: () =>
					Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:9223")),
				profileName: "amazon",
				redactedUrl: "http://neko/",
				maxAttempts: 3,
				runAttempt: directAttempt,
				sleep: () => Promise.resolve(),
			}),
		(err: unknown) => {
			assert.ok(!(err instanceof CdpAttachSessionRaceExhaustedError));
			assert.equal((err as { code?: unknown })?.code, undefined);
			return true;
		},
	);
});

test("connectOverCdpWithRetry fails fast on a non-race error (no retry, no sleep)", async () => {
	let attempts = 0;
	let slept = 0;
	await assert.rejects(
		() =>
			connectOverCdpWithRetry<string>({
				connect: () => {
					attempts += 1;
					return Promise.reject(
						new Error("connect ECONNREFUSED 127.0.0.1:9223"),
					);
				},
				profileName: "amazon",
				redactedUrl: "http://neko/",
				runAttempt: directAttempt,
				sleep: () => {
					slept += 1;
					return Promise.resolve();
				},
			}),
		/ECONNREFUSED/,
	);
	assert.equal(attempts, 1, "non-race error is not retried");
	assert.equal(slept, 0, "no sleep on a fail-fast error");
});

// ─── v2: scoped unhandled-rejection guard around each attach attempt ────
//
// The v1 fix wrapped `connectOverCDP` in a try/catch. That was the WRONG catch
// boundary: in production `connectOverCDP` RESOLVES, then patchright's floated
// `setRequestInterception(true)` (CRPage constructor, no await/no catch) rejects
// on a LATER tick as a Node UNHANDLED REJECTION — escaping the connect promise
// entirely and crashing the process (`node:internal/process/promises`). These
// tests drive a fake `unhandledRejection` host so we can model that escape
// deterministically without a live browser or touching the real process.

interface FakeRejectionHost {
	/** Emit an unhandled rejection to all currently-registered listeners. */
	emit: (reason: unknown) => void;
	host: UnhandledRejectionHost;
	/** How many listeners are currently registered (must return to 0). */
	listenerCount: () => number;
}

function makeFakeRejectionHost(): FakeRejectionHost {
	const listeners = new Set<(reason: unknown) => void>();
	return {
		host: {
			on: (_event, listener) => {
				listeners.add(listener);
			},
			off: (_event, listener) => {
				listeners.delete(listener);
			},
		},
		emit: (reason) => {
			// Copy so a listener removing itself mid-iteration is safe.
			for (const listener of [...listeners]) {
				listener(reason);
			}
		},
		listenerCount: () => listeners.size,
	};
}

test("runCdpAttemptWithRaceGuard resolves and removes its listener on a clean attach", async () => {
	const fake = makeFakeRejectionHost();
	const browser = await runCdpAttemptWithRaceGuard<string>({
		connect: () => Promise.resolve("BROWSER"),
		settleMs: 0,
		host: fake.host,
	});
	assert.equal(browser, "BROWSER");
	assert.equal(
		fake.listenerCount(),
		0,
		"guard listener is removed after a clean attach",
	);
});

test("runCdpAttemptWithRaceGuard converts an UNHANDLED setCacheDisabled rejection (after connect resolved) into a retryable throw", async () => {
	const fake = makeFakeRejectionHost();
	let disconnected: string | null = null;
	// Model production exactly: connect resolves with a live browser, THEN the
	// floated setRequestInterception rejection escapes as an unhandled rejection
	// a tick later — while the guard's settle window is still open.
	await assert.rejects(
		() =>
			runCdpAttemptWithRaceGuard<string>({
				connect: () => {
					// Schedule the escape for just after connect resolves, like the real
					// floated promise. The guard's settle window must still be open.
					setTimeout(() => fake.emit(new Error(PRODUCTION_RACE_MESSAGE)), 5);
					return Promise.resolve("LIVE_BROWSER");
				},
				disconnect: (b) => {
					disconnected = b;
				},
				settleMs: 200,
				host: fake.host,
			}),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			assert.match((err as Error).message, /Network\.setCacheDisabled/);
			assert.match((err as Error).message, /session closed/i);
			return true;
		},
	);
	assert.equal(
		disconnected,
		"LIVE_BROWSER",
		"the orphaned just-connected browser is disconnected before retry",
	);
	assert.equal(
		fake.listenerCount(),
		0,
		"guard listener is removed even when it converts a race to a throw",
	);
});

test("runCdpAttemptWithRaceGuard converts an UNHANDLED race while connect is still pending", async () => {
	const fake = makeFakeRejectionHost();
	let resolveConnect: ((browser: string) => void) | undefined;
	const disconnected: string[] = [];

	await assert.rejects(
		() =>
			runCdpAttemptWithRaceGuard<string>({
				connect: () =>
					new Promise<string>((resolve) => {
						resolveConnect = resolve;
						setTimeout(() => fake.emit(new Error(PRODUCTION_RACE_MESSAGE)), 5);
					}),
				disconnect: (b) => {
					disconnected.push(b);
				},
				settleMs: 200,
				host: fake.host,
			}),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			assert.match((err as Error).message, /Network\.setCacheDisabled/);
			assert.match((err as Error).message, /session closed/i);
			return true;
		},
	);

	assert.equal(
		fake.listenerCount(),
		0,
		"guard listener is removed after the pending-connect race",
	);
	assert.deepEqual(
		disconnected,
		[],
		"no Browser existed at the moment the guarded attempt rejected",
	);

	// If Patchright eventually resolves the stale connect promise after the
	// attempt already retried, the late Browser is still disconnected
	// best-effort so the abandoned CDP client does not leak.
	assert.ok(resolveConnect, "connect promise was started");
	resolveConnect("LATE_BROWSER");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(
		disconnected,
		["LATE_BROWSER"],
		"late browser was disconnected after pending-connect race",
	);
});

test("runCdpAttemptWithRaceGuard does NOT swallow an unrelated unhandled rejection (re-throws to preserve crash semantics)", async () => {
	const fake = makeFakeRejectionHost();
	// A non-race unhandled rejection must NOT be consumed — the guard re-throws
	// it from the listener so Node's default crash-on-unhandled-rejection applies.
	// We assert that synchronous re-throw here (the real process would terminate).
	await runCdpAttemptWithRaceGuard<string>({
		connect: () => Promise.resolve("BROWSER"),
		settleMs: 0,
		host: fake.host,
	});
	// Listener was removed on the clean resolve above; re-arm one to assert the
	// non-race re-throw behavior directly against the guard's listener contract.
	const fake2 = makeFakeRejectionHost();
	let caught: unknown;
	const guarded = runCdpAttemptWithRaceGuard<string>({
		connect: () =>
			new Promise<string>((resolve) => {
				// Emit an unrelated unhandled rejection while the connect is pending.
				// The guard's listener must re-throw it synchronously.
				try {
					fake2.emit(new Error("some unrelated subsystem failure"));
				} catch (err) {
					caught = err;
				}
				resolve("BROWSER");
			}),
		settleMs: 0,
		host: fake2.host,
	});
	await guarded;
	assert.ok(
		caught instanceof Error,
		"the non-race rejection was re-thrown, not swallowed",
	);
	assert.match((caught as Error).message, /unrelated subsystem failure/);
	assert.equal(
		fake2.listenerCount(),
		0,
		"guard removed its listener before re-throwing the non-race rejection",
	);
});

test("runCdpAttemptWithRaceGuard with no escape during the settle window resolves the connected browser", async () => {
	const fake = makeFakeRejectionHost();
	// No unhandled rejection emitted: a clean attach where the transient target
	// never raced. Short settle window so the test is fast.
	const browser = await runCdpAttemptWithRaceGuard<string>({
		connect: () => Promise.resolve("CLEAN_BROWSER"),
		settleMs: 10,
		host: fake.host,
	});
	assert.equal(browser, "CLEAN_BROWSER");
	assert.equal(fake.listenerCount(), 0);
});

test("connectOverCdpWithRetry rides out an UNHANDLED-rejection race end-to-end then succeeds", async () => {
	// Full integration of the loop + guard: attempt 1's connect resolves but the
	// floated rejection escapes as an unhandled rejection (converted to a retry);
	// attempt 2 attaches cleanly. Uses a per-call fake host so each attempt's
	// guard is independent, mirroring the real `process` host across attempts.
	let attempts = 0;
	let slept = 0;
	const disconnects: string[] = [];
	const browser = await connectOverCdpWithRetry<string>({
		connect: () => {
			attempts += 1;
			return Promise.resolve(`BROWSER_ATTEMPT_${attempts}`);
		},
		disconnect: (b) => {
			disconnects.push(b);
		},
		profileName: "amazon",
		redactedUrl: "http://neko/",
		retryDelayMs: 1,
		sleep: () => {
			slept += 1;
			return Promise.resolve();
		},
		runAttempt: ({ connect, disconnect }) => {
			const fake = makeFakeRejectionHost();
			return runCdpAttemptWithRaceGuard({
				connect: () => {
					const p = connect();
					// Only attempt 1 races: schedule the escape just after connect resolves.
					if (attempts === 1) {
						setTimeout(() => fake.emit(new Error(PRODUCTION_RACE_MESSAGE)), 2);
					}
					return p;
				},
				settleMs: attempts === 1 ? 200 : 5,
				host: fake.host,
				...(disconnect ? { disconnect } : {}),
			});
		},
	});
	assert.equal(browser, "BROWSER_ATTEMPT_2", "second attempt attached cleanly");
	assert.equal(attempts, 2, "one raced attempt, then a clean one");
	assert.equal(slept, 1, "slept once between the converted race and the retry");
	assert.deepEqual(
		disconnects,
		["BROWSER_ATTEMPT_1"],
		"the orphaned first browser was disconnected before retry",
	);
});

// ─── isDefinitivelyZeroViewport (unusable-display predicate) ──────────────
//
// `failFastOnUnusableViewport` itself is not practically testable
// headless-in-CI: a real headless launch has a real, non-zero viewport by
// construction, and reproducing the actual broken-display failure mode (a
// headed Chromium under a misconfigured X server / tmux with empty
// XAUTHORITY) needs a genuinely broken display, not something this suite
// can fabricate. Only the pure classification predicate is unit-tested
// here; the wiring around it (launch → evaluate → throw) was verified by
// reading `acquireIsolatedBrowser`'s launch path, not by an automated test.

test("isDefinitivelyZeroViewport: both dimensions zero is unusable", () => {
	assert.equal(
		isDefinitivelyZeroViewport({ innerWidth: 0, innerHeight: 0 }),
		true,
	);
});

test("isDefinitivelyZeroViewport: a normal viewport is not unusable", () => {
	assert.equal(
		isDefinitivelyZeroViewport({ innerWidth: 1280, innerHeight: 720 }),
		false,
	);
});

test("isDefinitivelyZeroViewport: a small-but-nonzero viewport is NOT flagged (conservative)", () => {
	assert.equal(
		isDefinitivelyZeroViewport({ innerWidth: 1, innerHeight: 1 }),
		false,
	);
});

test("isDefinitivelyZeroViewport: only width zero is not enough (must be BOTH dimensions)", () => {
	assert.equal(
		isDefinitivelyZeroViewport({ innerWidth: 0, innerHeight: 720 }),
		false,
	);
});

test("isDefinitivelyZeroViewport: only height zero is not enough (must be BOTH dimensions)", () => {
	assert.equal(
		isDefinitivelyZeroViewport({ innerWidth: 1280, innerHeight: 0 }),
		false,
	);
});

test("isDefinitivelyZeroViewport: undefined measurements (unreadable) are NOT flagged", () => {
	assert.equal(
		isDefinitivelyZeroViewport({
			innerWidth: undefined,
			innerHeight: undefined,
		}),
		false,
	);
	assert.equal(
		isDefinitivelyZeroViewport({ innerWidth: 0, innerHeight: undefined }),
		false,
	);
});

// ─── HAR secret-hygiene pass (redactHarDocument / redactHarFileBestEffort) ─
//
// Pure-unit coverage of the actual redaction transform, independent of any
// subprocess/CLI wiring. A synthetic HAR document exercises every field
// this module claims to redact and, separately, every field it deliberately
// does NOT — both directions matter for a secret-hygiene claim.

function harWithOneEntry(overrides: {
	requestCookies?: Array<{ name: string; value: string }>;
	requestHeaders?: Array<{ name: string; value: string }>;
	requestPostData?: {
		mimeType?: string;
		params?: Array<{ name: string; value: string }>;
		text?: string;
	};
	responseCookies?: Array<{ name: string; value: string }>;
	responseContent?: { text: string };
	responseHeaders?: Array<{ name: string; value: string }>;
}) {
	return {
		log: {
			entries: [
				{
					request: {
						method: "POST",
						url: "https://provider.example.test/login",
						...(overrides.requestHeaders
							? { headers: overrides.requestHeaders }
							: {}),
						...(overrides.requestCookies
							? { cookies: overrides.requestCookies }
							: {}),
						...(overrides.requestPostData
							? { postData: overrides.requestPostData }
							: {}),
					},
					response: {
						status: 200,
						...(overrides.responseHeaders
							? { headers: overrides.responseHeaders }
							: {}),
						...(overrides.responseCookies
							? { cookies: overrides.responseCookies }
							: {}),
						...(overrides.responseContent
							? { content: overrides.responseContent }
							: {}),
					},
				},
			],
		},
	};
}

test("redactHarDocument: strips Cookie/Authorization request headers (keeps the name, blanks the value)", () => {
	const har = harWithOneEntry({
		requestHeaders: [
			{ name: "Cookie", value: "session=super-secret" },
			{ name: "authorization", value: "Bearer super-secret-token" },
			{ name: "accept", value: "application/json" },
		],
	});
	const redacted = redactHarDocument(har) as ReturnType<typeof harWithOneEntry>;
	const headers = redacted.log.entries[0]?.request.headers as Array<{
		name: string;
		value: string;
	}>;
	const cookie = headers.find((h) => h.name === "Cookie");
	const auth = headers.find((h) => h.name === "authorization");
	const accept = headers.find((h) => h.name === "accept");
	assert.ok(
		cookie && !cookie.value.includes("super-secret"),
		"Cookie value must be redacted",
	);
	assert.equal(cookie?.name, "Cookie", "header NAME is preserved");
	assert.ok(
		auth && !auth.value.includes("super-secret-token"),
		"Authorization value must be redacted",
	);
	assert.equal(
		accept?.value,
		"application/json",
		"an unrelated header must survive untouched",
	);
});

test("redactHarDocument: strips Set-Cookie response headers and x-csrf-token/x-xsrf-token headers case-insensitively", () => {
	const har = harWithOneEntry({
		responseHeaders: [
			{ name: "Set-Cookie", value: "session=super-secret; Path=/" },
			{ name: "X-CSRF-Token", value: "csrf-secret-value" },
			{ name: "x-xsrf-token", value: "xsrf-secret-value" },
			{ name: "content-type", value: "application/json" },
		],
	});
	const redacted = redactHarDocument(har) as ReturnType<typeof harWithOneEntry>;
	const headers = redacted.log.entries[0]?.response.headers as Array<{
		name: string;
		value: string;
	}>;
	for (const name of ["Set-Cookie", "X-CSRF-Token", "x-xsrf-token"]) {
		const header = headers.find((h) => h.name === name);
		assert.ok(header, `${name} header should still be present (name kept)`);
		assert.ok(
			!header?.value.includes("secret"),
			`${name} value must be redacted`,
		);
	}
	assert.equal(
		headers.find((h) => h.name === "content-type")?.value,
		"application/json",
	);
});

test("redactHarDocument: strips HAR cookies[] arrays on both request and response sides", () => {
	const har = harWithOneEntry({
		requestCookies: [{ name: "session", value: "super-secret-session" }],
		responseCookies: [{ name: "session", value: "super-secret-session" }],
	});
	const redacted = redactHarDocument(har) as ReturnType<typeof harWithOneEntry>;
	const reqCookies = redacted.log.entries[0]?.request.cookies as Array<{
		name: string;
		value: string;
	}>;
	const resCookies = redacted.log.entries[0]?.response.cookies as Array<{
		name: string;
		value: string;
	}>;
	assert.equal(reqCookies[0]?.name, "session");
	assert.ok(!reqCookies[0]?.value.includes("super-secret-session"));
	assert.ok(!resCookies[0]?.value.includes("super-secret-session"));
});

test("redactHarDocument: blanks a credential-shaped form POST (password field) — both text and params", () => {
	const har = harWithOneEntry({
		requestPostData: {
			mimeType: "application/x-www-form-urlencoded",
			text: "username=alice&password=hunter2",
			params: [
				{ name: "username", value: "alice" },
				{ name: "password", value: "hunter2" },
			],
		},
	});
	const redacted = redactHarDocument(har) as ReturnType<typeof harWithOneEntry>;
	const postData = redacted.log.entries[0]?.request.postData as {
		mimeType: string;
		params: Array<{ name: string; value: string }>;
		text: string;
	};
	assert.equal(
		postData.mimeType,
		"application/x-www-form-urlencoded",
		"mimeType is preserved",
	);
	assert.ok(
		!postData.text.includes("hunter2"),
		"postData.text must be redacted",
	);
	assert.ok(
		postData.params.every((p) => p.value !== "hunter2"),
		"every param value must be redacted once the post looks like a credential submission",
	);
	assert.equal(
		postData.params.find((p) => p.name === "username")?.name,
		"username",
		"field NAMES are preserved",
	);
});

test("redactHarDocument: a non-credential form POST is left untouched", () => {
	const har = harWithOneEntry({
		requestPostData: {
			mimeType: "application/x-www-form-urlencoded",
			text: "search=hello+world",
			params: [{ name: "search", value: "hello world" }],
		},
	});
	const redacted = redactHarDocument(har) as ReturnType<typeof harWithOneEntry>;
	const postData = redacted.log.entries[0]?.request.postData as {
		params: Array<{ name: string; value: string }>;
	};
	assert.equal(
		postData.params[0]?.value,
		"hello world",
		"a search param is not a credential and must survive",
	);
});

test("redactHarDocument: does NOT redact response/request body content — stated residual exposure", () => {
	const har = harWithOneEntry({
		responseContent: {
			text: JSON.stringify({
				account_id: "acct_12345",
				token: "not-a-header",
			}),
		},
	});
	const redacted = redactHarDocument(har) as ReturnType<typeof harWithOneEntry>;
	const content = redacted.log.entries[0]?.response.content as { text: string };
	assert.match(
		content.text,
		/acct_12345/,
		"body content must survive unredacted — this is a documented gap, not a bug",
	);
});

test("redactHarDocument: a HAR with no log.entries is returned unchanged (no throw)", () => {
	const empty = { log: {} };
	assert.deepEqual(redactHarDocument(empty), empty);
	assert.deepEqual(redactHarDocument({}), {});
});

// ─── redactHarFileBestEffort (file-level, best-effort) ─────────────────────

test("redactHarFileBestEffort: redacts a real file on disk in place, 0600", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-har-redact-test-"));
	try {
		const harPath = join(dir, "capture.har");
		await writeFile(
			harPath,
			JSON.stringify(
				harWithOneEntry({
					requestHeaders: [{ name: "cookie", value: "s3cr3t" }],
				}),
			),
			"utf8",
		);
		await redactHarFileBestEffort(harPath);
		const written = JSON.parse(await readFile(harPath, "utf8")) as ReturnType<
			typeof harWithOneEntry
		>;
		const headers = written.log.entries[0]?.request.headers as Array<{
			name: string;
			value: string;
		}>;
		assert.ok(!headers[0]?.value.includes("s3cr3t"));
		const info = await stat(harPath);
		// 0600 => only owner read/write bits set.
		// biome-ignore lint/suspicious/noBitwiseOperators: masking a real POSIX file mode, not a boolean/logic bug
		assert.equal(info.mode & 0o777, 0o600);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("redactHarFileBestEffort: a missing file is a silent no-op (does not throw)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-har-redact-missing-test-"));
	try {
		await assert.doesNotReject(() =>
			redactHarFileBestEffort(join(dir, "does-not-exist.har")),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("redactHarFileBestEffort: an unparseable file is left unmodified and does not throw", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-har-redact-garbage-test-"));
	try {
		const harPath = join(dir, "garbage.har");
		await writeFile(harPath, "not valid json {{{", "utf8");
		await assert.doesNotReject(() => redactHarFileBestEffort(harPath));
		const stillThere = await readFile(harPath, "utf8");
		assert.equal(
			stillThere,
			"not valid json {{{",
			"an unparseable file is left byte-for-byte unmodified",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ─── fileFlushOutcome (the shared "did the expected file actually land"
// honesty check backing HarRecordingOutcome/StorageStateRecordingOutcome) ──

test("fileFlushOutcome: a nonempty file reports flushed:true", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-flush-outcome-test-"));
	try {
		const filePath = join(dir, "artifact.json");
		await writeFile(filePath, "{}", "utf8");
		const outcome = await fileFlushOutcome(filePath);
		assert.deepEqual(outcome, { path: filePath, flushed: true });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("fileFlushOutcome: a missing file reports flushed:false (the honest crash/SIGKILL signal)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-flush-outcome-missing-test-"));
	try {
		const outcome = await fileFlushOutcome(join(dir, "never-written.json"));
		assert.equal(outcome.flushed, false);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("fileFlushOutcome: a zero-byte file reports flushed:false (not a real capture)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-flush-outcome-empty-test-"));
	try {
		const filePath = join(dir, "empty.json");
		await writeFile(filePath, "", "utf8");
		const outcome = await fileFlushOutcome(filePath);
		assert.equal(
			outcome.flushed,
			false,
			"a zero-byte file must not be reported as a successful flush",
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ─── opt-in cost: HAR recording env vars have stable, documented names ─────
//
// A change to either constant is a silent breaking change for the
// subprocess-boundary contract (see HAR_RECORD_PATH_ENV's doc comment) —
// pinned here so a rename shows up as an intentional, reviewed diff instead
// of a runtime-only surprise.

test("HAR_RECORD_PATH_ENV and STORAGE_STATE_RECORD_PATH_ENV have stable names", () => {
	assert.equal(HAR_RECORD_PATH_ENV, "PDPP_SCENARIO_HAR_RECORD_PATH");
	assert.equal(
		STORAGE_STATE_RECORD_PATH_ENV,
		"PDPP_SCENARIO_STORAGE_STATE_RECORD_PATH",
	);
});

// ─── HAR export with a navigation-preload service worker ─────────────────
//
// A service worker's navigation-preload request never gets its raw headers,
// and Playwright's HAR export at context.close() waited for them forever
// (see DISABLE_SERVICE_WORKER_NETWORK_ENV). These tests serve a site whose
// worker loads every page through navigation preload, the way Amazon's order
// pages load, and bound release() so a regression fails instead of hanging.

const PRELOAD_SERVICE_WORKER = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
	event.waitUntil(
		Promise.all([
			self.registration.navigationPreload.enable(),
			self.clients.claim(),
		]),
	);
});
self.addEventListener("fetch", (event) => {
	if (event.request.mode === "navigate") {
		event.respondWith(
			(async () => (await event.preloadResponse) || fetch(event.request))(),
		);
	}
});
`;

async function startNavigationPreloadSite(): Promise<{
	origin: string;
	close: () => Promise<void>;
}> {
	const site = createHttpServer((req, res) => {
		if (req.url === "/sw.js") {
			res.writeHead(200, { "content-type": "text/javascript" });
			res.end(PRELOAD_SERVICE_WORKER);
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end(
			`<html><body>orders-fixture ${req.url ?? ""}<script>` +
				"navigator.serviceWorker.register('/sw.js')" +
				".then(() => navigator.serviceWorker.ready)" +
				".then(() => { document.title = 'sw-ready'; });" +
				"</script></body></html>",
		);
	});
	await new Promise<void>((resolve) => {
		site.listen(0, "127.0.0.1", resolve);
	});
	const address = site.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		origin: `http://127.0.0.1:${String(port)}`,
		close: () =>
			new Promise<void>((resolve) => {
				site.closeAllConnections();
				site.close(() => resolve());
			}),
	};
}

/** Load a page through the worker's navigation preload. */
async function visitThroughPreloadWorker(
	page: Page,
	origin: string,
): Promise<void> {
	await page.goto(`${origin}/`);
	await page.waitForFunction(() => document.title === "sw-ready");
	await page.goto(`${origin}/orders?page=2`);
	assert.equal(
		await page.evaluate(() => navigator.serviceWorker.controller !== null),
		true,
		"the worker must control the page, or the test does not exercise it",
	);
}

async function settlesWithin(
	work: Promise<unknown>,
	ms: number,
): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
	});
	try {
		return await Promise.race([work.then(() => true), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

async function harBodiesFor(
	harPath: string,
	suffix: string,
): Promise<string[]> {
	const har = JSON.parse(await readFile(harPath, "utf8")) as {
		log: {
			entries: {
				request: { url: string };
				response: { content?: { encoding?: string; text?: string } };
			}[];
		};
	};
	return har.log.entries
		.filter((entry) => entry.request.url.endsWith(suffix))
		.map((entry) => {
			const content = entry.response.content;
			return content?.encoding === "base64" && content.text
				? Buffer.from(content.text, "base64").toString("utf8")
				: (content?.text ?? "");
		});
}

function restoreServiceWorkerNetworkEnv(previous: string | undefined): void {
	if (previous === undefined) {
		delete process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	} else {
		process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV] = previous;
	}
}

test("local HAR recording finishes when a service worker loads pages through navigation preload", {
	timeout: 120_000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-har-sw-preload-"));
	const site = await startNavigationPreloadSite();
	const previousRoot = process.env.PDPP_BROWSER_PROFILE_ROOT;
	const previousSwEnv = process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	delete process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	process.env.PDPP_BROWSER_PROFILE_ROOT = dir;
	let browserPid: number | undefined;
	t.after(async () => {
		// Still set only when release() hung with the browser alive.
		if (browserPid !== undefined) {
			try {
				process.kill(browserPid, "SIGKILL");
			} catch {
				/* already gone */
			}
		}
		if (previousRoot === undefined) {
			delete process.env.PDPP_BROWSER_PROFILE_ROOT;
		} else {
			process.env.PDPP_BROWSER_PROFILE_ROOT = previousRoot;
		}
		restoreServiceWorkerNetworkEnv(previousSwEnv);
		await site.close();
		await rm(dir, { recursive: true, force: true });
	});
	const harPath = join(dir, "capture.har");
	const handle = await acquireIsolatedBrowser({
		profileName: "har_sw_preload",
		headless: true,
		harRecording: { path: harPath },
	});
	const browser = handle.context.browser();
	if (browser) {
		const cdp = await browser.newBrowserCDPSession();
		const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
		browserPid = processInfo.find((entry) => entry.type === "browser")?.id;
		await cdp.detach();
	}
	const page = handle.context.pages()[0] ?? (await handle.context.newPage());
	await visitThroughPreloadWorker(page, site.origin);

	assert.equal(
		await settlesWithin(handle.release(), 20_000),
		true,
		"release() must export the HAR instead of hanging at context.close()",
	);
	browserPid = undefined;
	assert.deepEqual(await handle.harRecordingOutcome?.(), {
		flushed: true,
		path: harPath,
	});
	const bodies = await harBodiesFor(harPath, "/orders?page=2");
	assert.ok(
		bodies.some((body) => body.includes("orders-fixture /orders?page=2")),
		"the HAR must keep the body of the page the worker served",
	);
});

test("remote CDP HAR recording finishes when a service worker loads pages through navigation preload", {
	timeout: 120_000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-remote-har-sw-preload-"));
	const site = await startNavigationPreloadSite();
	const previousSwEnv = process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	delete process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	const cdpPort = await freeLoopbackPort();
	const remote = await chromium.launchPersistentContext(join(dir, "profile"), {
		args: [`--remote-debugging-port=${String(cdpPort)}`],
	});
	t.after(async () => {
		// Closing the remote browser also ends a release() that hung.
		await remote.close().catch(() => undefined);
		restoreServiceWorkerNetworkEnv(previousSwEnv);
		await site.close();
		await rm(dir, { recursive: true, force: true });
	});
	const harPath = join(dir, "remote.har");
	const handle = await acquireIsolatedBrowser({
		profileName: "remote_har_sw_preload",
		remoteCdpUrl: `http://127.0.0.1:${String(cdpPort)}`,
		preserveRemotePagesOnAcquire: true,
		harRecording: { path: harPath },
	});
	const page = await handle.context.newPage();
	await visitThroughPreloadWorker(page, site.origin);

	assert.equal(
		await settlesWithin(handle.release(), 20_000),
		true,
		"release() must export the HAR instead of hanging at context.close()",
	);
	assert.deepEqual(await handle.harRecordingOutcome?.(), {
		flushed: true,
		path: harPath,
	});
	const bodies = await harBodiesFor(harPath, "/orders?page=2");
	assert.ok(
		bodies.some((body) => body.includes("orders-fixture /orders?page=2")),
		"the HAR must keep the body of the page the worker served",
	);
});

test("overlapping HAR recordings hold the service-worker switch until the last release, then restore it", {
	timeout: 120_000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-har-sw-switch-"));
	const previousRoot = process.env.PDPP_BROWSER_PROFILE_ROOT;
	const previousSwEnv = process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	delete process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	process.env.PDPP_BROWSER_PROFILE_ROOT = dir;
	const handles: Awaited<ReturnType<typeof acquireIsolatedBrowser>>[] = [];
	t.after(async () => {
		await Promise.all(
			handles.map((handle) => handle.release().catch(() => undefined)),
		);
		if (previousRoot === undefined) {
			delete process.env.PDPP_BROWSER_PROFILE_ROOT;
		} else {
			process.env.PDPP_BROWSER_PROFILE_ROOT = previousRoot;
		}
		restoreServiceWorkerNetworkEnv(previousSwEnv);
		await rm(dir, { recursive: true, force: true });
	});
	const first = await acquireIsolatedBrowser({
		profileName: "har_sw_switch_first",
		headless: true,
		harRecording: { path: join(dir, "first.har") },
	});
	handles.push(first);
	assert.equal(process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV], "1");
	const second = await acquireIsolatedBrowser({
		profileName: "har_sw_switch_second",
		headless: true,
		harRecording: { path: join(dir, "second.har") },
	});
	handles.push(second);
	assert.equal(process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV], "1");
	await first.release();
	assert.equal(
		process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV],
		"1",
		"the switch must stay set while another HAR recording is live",
	);
	await second.release();
	assert.equal(
		process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV],
		undefined,
		"the last release must restore the unset switch",
	);
	// A preexisting value is restored, not deleted or left at "1".
	process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV] = "0";
	const third = await acquireIsolatedBrowser({
		profileName: "har_sw_switch_third",
		headless: true,
		harRecording: { path: join(dir, "third.har") },
	});
	handles.push(third);
	assert.equal(process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV], "1");
	await third.release();
	assert.equal(process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV], "0");
});

test("a failed HAR acquisition rolls the service-worker switch back", {
	timeout: 120_000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-har-sw-switch-fail-"));
	const previousSwEnv = process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	delete process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV];
	t.after(async () => {
		restoreServiceWorkerNetworkEnv(previousSwEnv);
		await rm(dir, { recursive: true, force: true });
	});
	const cdpPort = await freeLoopbackPort();
	await assert.rejects(
		acquireIsolatedBrowser({
			profileName: "har_sw_switch_failed",
			remoteCdpUrl: `http://127.0.0.1:${String(cdpPort)}`,
			harRecording: { path: join(dir, "failed.har") },
		}),
	);
	assert.equal(
		process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV],
		undefined,
		"failed acquisition must not leak the switch",
	);
	process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV] = "0";
	await assert.rejects(
		acquireIsolatedBrowser({
			profileName: "har_sw_switch_failed_again",
			remoteCdpUrl: `http://127.0.0.1:${String(cdpPort)}`,
			harRecording: { path: join(dir, "failed-again.har") },
		}),
	);
	assert.equal(process.env[DISABLE_SERVICE_WORKER_NETWORK_ENV], "0");
});
