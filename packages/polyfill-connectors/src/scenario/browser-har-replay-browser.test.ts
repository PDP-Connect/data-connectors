// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hashCanonicalJson } from "@pdpp/collector-runtime";
import { chromium } from "patchright";
import { writeBrowserHarReplayPreload } from "./browser-har-replay.ts";
import type { ConnectorScenario } from "./format.ts";

test("browser HAR replay restores a captured session before returning the fresh context", () => {
	const dir = mkdtempSync(join(tmpdir(), "browser-har-session-"));
	let preload: string | undefined;
	try {
		const harPath = join(dir, "recording.har");
		const storageStatePath = join(dir, "state.json");
		writeFileSync(
			harPath,
			JSON.stringify({
				log: {
					entries: [
						{
							request: { method: "GET", url: "https://fixture.invalid/" },
							response: {
								status: 200,
								headers: [{ name: "content-type", value: "text/html" }],
								content: { text: "<title>session fixture</title>" },
							},
						},
					],
				},
			}),
		);
		writeFileSync(
			storageStatePath,
			JSON.stringify({
				cookies: [],
				origins: [
					{
						origin: "https://fixture.invalid",
						localStorage: [{ name: "session", value: "synthetic" }],
					},
				],
			}),
		);
		preload = writeBrowserHarReplayPreload({
			harPath,
			storageStatePath,
			harEntryCount: 1,
			fixedNowIso: undefined,
		});
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				preload,
				"--input-type=module",
				"-e",
				`
const {chromium} = await import('patchright');
const context = await chromium.launchPersistentContext(${JSON.stringify(join(dir, "unused-profile"))},{headless:true,timeout:5000});
try {
 const page = await context.newPage();
 await page.goto('https://fixture.invalid/',{waitUntil:'domcontentloaded',timeout:3000});
 console.log(await page.evaluate(()=>localStorage.getItem('session')));
} finally {await context.close();}
`,
			],
			{
				cwd: new URL("../../", import.meta.url),
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		assert.equal(
			result.status,
			0,
			`${result.error?.message ?? ""}\n${result.stderr}`,
		);
		assert.equal(result.stdout.trim(), "synthetic");
	} finally {
		if (preload) {
			rmSync(preload, { force: true });
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

function verifyBrowserEvidence(
	dir: string,
	origin: string,
	targets: readonly string[],
	visits: { path: string; title: string }[],
	missingReport = false,
	fetchMode = false,
): {
	status: number | null;
	stdout: string;
	stderr: string;
	claimPath: string;
} {
	const claimPath = join(dir, "claim.json");
	const scenarioPath = join(dir, "scenario.json");
	const scenario: ConnectorScenario = {
		format: "pdpp.connector-scenario/1",
		connector: { id: "browser-evidence-fixture" },
		capture: {
			captured_at: "2026-08-01T00:00:00.000Z",
			evidence_class: "synthetic-spike",
			privacy_class: "local-only",
			recorder_version: "test",
			complete: true,
		},
		runs: [
			{
				start: { scope: { streams: [{ name: "widgets" }] }, state: null },
				interactions: [],
				environment: {
					network: {
						driver: "recorded-browser",
						har_path: "recording.har",
						storage_state_path: "state.json",
						har_entry_count: JSON.parse(
							readFileSync(join(dir, "recording.har"), "utf8"),
						).log.entries.length,
					},
				},
				expected: {
					records: {
						widgets: {
							count: 1,
							ids: ["w1"],
							ops: ["upsert"],
							record_sha256s: [hashCanonicalJson({ id: "w1", visits })],
						},
					},
					final_state: {},
				},
			},
		],
	};
	writeFileSync(scenarioPath, JSON.stringify(scenario));
	writeFileSync(
		join(dir, "state.json"),
		JSON.stringify({ cookies: [], origins: [] }),
	);
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			fileURLToPath(new URL("../../bin/scenario-verify.ts", import.meta.url)),
			"browser-evidence-fixture",
			"--entrypoint",
			fileURLToPath(
				new URL(
					"../test-fixtures/scenario-verify-browser-evidence.ts",
					import.meta.url,
				),
			),
			scenarioPath,
			"--json",
			claimPath,
		],
		{
			cwd: new URL("../../", import.meta.url),
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				PLAYWRIGHT_BROWSERS_PATH: chromium
					.executablePath()
					.replace(/[/\\]chromium-\d+[/\\].*$/u, ""),
				TMPDIR: dir,
				PDPP_BROWSER_EVIDENCE_ORIGIN: origin,
				PDPP_BROWSER_EVIDENCE_TARGETS: targets.join(","),
				PDPP_BROWSER_EVIDENCE_MISSING_REPORT: missingReport ? "1" : "0",
				PDPP_BROWSER_EVIDENCE_FETCH: fetchMode ? "1" : "0",
			},
		},
	);
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		claimPath,
	};
}

for (const redirectMode of ["redirect-only", "redirect-then-200"] as const) {
	test(`browser evidence preserves real recorded ${redirectMode} through the verifier`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "browser-real-redirect-verifier-"));
		let gateRequests = 0;
		const server = createServer((request, response) => {
			if (request.url === "/gate" && gateRequests++ === 0) {
				response.writeHead(302, { location: "/login" });
				response.end();
				return;
			}
			const title = request.url?.slice(1) ?? "plain";
			response.writeHead(200, { "content-type": "text/html" });
			response.end(`<title>${title}</title>`);
		});
		const browser = await chromium.launch({ headless: true });
		try {
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			assert.ok(address && typeof address !== "string");
			const origin = `http://127.0.0.1:${address.port}`;
			const context = await browser.newContext({
				recordHar: { path: join(dir, "recording.har"), content: "embed" },
			});
			const page = await context.newPage();
			await page.goto(`${origin}/gate`);
			if (redirectMode === "redirect-then-200")
				await page.goto(`${origin}/gate`);
			await page.goto(`${origin}/plain`);
			await context.close();
			await browser.close();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
			const result = verifyBrowserEvidence(
				dir,
				origin,
				["/gate", "/gate", "/plain"],
				[
					{ path: "/login", title: "login" },
					{
						path: redirectMode === "redirect-only" ? "/login" : "/gate",
						title: redirectMode === "redirect-only" ? "login" : "gate",
					},
					{ path: "/plain", title: "plain" },
				],
			);
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /run 0: PASS/u);
			assert.doesNotMatch(
				readFileSync(result.claimPath, "utf8"),
				/uncaptured bodies|unavailable-body|body substitution/u,
			);
			const fetchResult = verifyBrowserEvidence(
				dir,
				origin,
				["/gate", "/gate"],
				[
					{ path: "/gate", title: "login" },
					{
						path: "/gate",
						title: redirectMode === "redirect-only" ? "login" : "gate",
					},
				],
				false,
				true,
			);
			assert.equal(
				fetchResult.status,
				0,
				fetchResult.stdout + fetchResult.stderr,
			);
			assert.doesNotMatch(
				readFileSync(fetchResult.claimPath, "utf8"),
				/body substitution|replay abort/u,
			);
		} finally {
			await browser.close();
			if (server.listening) {
				server.close();
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

const evidenceCases = [
	{
		name: "unmatched HAR request is disclosed when the connector recovers",
		statuses: [200],
		bodies: ["plain"],
		visits: [{ path: "/unmatched", title: "request_failed" }],
		targets: ["/unmatched"],
		expected: /1 request\(s\).*replay abort.*unknown:1/u,
	},
	{
		name: "cached newline policies retain ordinary browser behavior",
		statuses: [200],
		bodies: ["plain"],
		visits: [{ path: "/plain", title: "plain" }],
		targets: ["/plain"],
		expected: undefined,
		cached: true,
	},
	{
		name: "ordinary control",
		statuses: [200],
		bodies: ["plain"],
		visits: [{ path: "/plain", title: "plain" }],
		targets: ["/plain"],
		expected: undefined,
	},
	{
		name: "substitution is counted once rather than for every later response",
		statuses: [200, 200],
		bodies: [undefined, "plain"],
		visits: [
			{ path: "/plain", title: "plain" },
			{ path: "/plain", title: "plain" },
		],
		targets: ["/plain", "/plain"],
		expected: /1 request\(s\).*body substitution.*200:1/u,
	},
	{
		name: "missing body abort remains diagnostic when the connector recovers",
		statuses: [200],
		bodies: [undefined],
		visits: [{ path: "/plain", title: "request_failed" }],
		targets: ["/plain"],
		expected: /1 request\(s\).*replay abort.*200:1/u,
	},
	{
		name: "a cached response with a declared body and no bytes aborts as diagnostic",
		statuses: [200],
		bodies: [undefined],
		missingSize: 7,
		cached: true,
		visits: [{ path: "/plain", title: "request_failed" }],
		targets: ["/plain"],
		expected: /1 request\(s\).*replay abort.*200:1/u,
	},
	{
		name: "a missing 401 cannot borrow a later 200",
		statuses: [401, 200],
		bodies: [undefined, "plain"],
		visits: [
			{ path: "/plain", title: "request_failed" },
			{ path: "/plain", title: "plain" },
		],
		targets: ["/plain", "/plain"],
		expected: /1 request\(s\).*replay abort.*401:1/u,
	},
	{
		name: "missing report fails closed",
		statuses: [200],
		bodies: ["plain"],
		visits: [{ path: "/plain", title: "plain" }],
		targets: ["/plain"],
		expected: undefined,
		missingReport: true,
	},
];

for (const fixture of evidenceCases) {
	test(`browser evidence ${fixture.name}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "browser-evidence-verifier-"));
		try {
			const entries = fixture.statuses.map((status, index) => ({
				startedDateTime: new Date(
					Date.UTC(2026, 7, 1, 0, 0, index),
				).toISOString(),
				request: {
					method: "GET",
					url: "https://fixture.invalid/plain",
					headers: [],
				},
				response: {
					status,
					headers: [
						{ name: "content-type", value: "text/html" },
						...("cached" in fixture
							? [
									{
										name: "content-security-policy",
										value: "default-src 'self'\nscript-src 'none'",
									},
								]
							: []),
					],
					content:
						fixture.bodies[index] === undefined
							? { size: fixture.missingSize ?? -1, mimeType: "text/html" }
							: {
									text: `<title>${fixture.bodies[index]}</title>`,
									mimeType: "text/html",
								},
				},
			}));
			writeFileSync(
				join(dir, "recording.har"),
				JSON.stringify({ log: { entries } }),
			);
			const result = verifyBrowserEvidence(
				dir,
				"https://fixture.invalid",
				fixture.targets,
				fixture.visits,
				fixture.missingReport,
			);
			if (fixture.missingReport) {
				assert.notEqual(result.status, 0, result.stdout);
				assert.match(
					result.stdout + result.stderr,
					/browser replay.*report.*(missing|unavailable)/u,
				);
				assert.doesNotMatch(result.stdout, /diagnostic_replay: PASS/u);
			} else {
				assert.equal(result.status, 0, result.stdout + result.stderr);
				assert.match(result.stdout, /run 0: PASS/u);
				const claim = readFileSync(result.claimPath, "utf8");
				if (fixture.expected) {
					assert.match(claim, fixture.expected);
				} else {
					assert.doesNotMatch(claim, /body substitution|replay abort/u);
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
