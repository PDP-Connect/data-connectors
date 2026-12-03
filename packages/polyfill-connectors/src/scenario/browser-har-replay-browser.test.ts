// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { type BrowserContext, chromium } from "patchright";
import { writeBrowserHarReplayPreload } from "./browser-har-replay.ts";

test("browser HAR replay preserves cached policies and uses complete bodies or fails closed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "browser-har-cached-headers-"));
	let preload: string | undefined;
	const browser = await chromium.launch({ headless: true });
	try {
		const harPath = join(dir, "recording.har");
		const policy = "default-src 'self'";
		const har = JSON.stringify({
			log: {
				entries: ["ordinary", "cached", "incomplete", "unavailable"].map(
					(name) => ({
						request: { method: "GET", url: `https://fixture.invalid/${name}` },
						response: {
							status: 200,
							headers: [
								{ name: "content-type", value: "text/html" },
								{
									name: "content-security-policy",
									value:
										name === "cached" ? `${policy}\nscript-src 'none'` : policy,
								},
							],
							content:
								name === "unavailable"
									? { size: -1, mimeType: "text/html" }
									: { text: `<title>${name}</title>`, mimeType: "text/html" },
						},
					}),
				),
			},
		});
		const parsed = JSON.parse(har);
		parsed.log.entries.unshift({
			request: { method: "GET", url: "https://fixture.invalid/incomplete" },
			response: {
				status: 200,
				content: { size: -1, mimeType: "text/html" },
				headers: [{ name: "content-type", value: "text/html" }],
			},
		});
		const captured = JSON.stringify(parsed);
		writeFileSync(harPath, captured);
		preload = writeBrowserHarReplayPreload({
			harPath,
			storageStatePath: join(dir, "unused-state.json"),
			harEntryCount: 5,
			fixedNowIso: undefined,
		});
		const source = readFileSync(preload, "utf8");
		const begin = source.indexOf("// BEGIN installSequentialHarRoutes");
		const end = source.indexOf("// END installSequentialHarRoutes");
		assert.ok(begin >= 0 && end > begin);
		const install = new Function(
			"readFileSync",
			"createHash",
			"HAR_PATH",
			"Buffer",
			"dirnamePath",
			"isAbsolutePath",
			"relativePath",
			"resolvePath",
			"pathSeparator",
			`let incompleteBodyReplayCount = 0;\n${source.slice(begin, end)}\nreturn installSequentialHarRoutes;`,
		)(
			readFileSync,
			createHash,
			harPath,
			Buffer,
			dirname,
			isAbsolute,
			relative,
			resolve,
			sep,
		) as (context: BrowserContext) => Promise<void>;
		const context = await browser.newContext({ serviceWorkers: "block" });
		await context.routeFromHAR(harPath, { notFound: "abort" });
		await install(context);
		const results = await Promise.all(
			["ordinary", "cached", "incomplete"].map(async (name) => {
				const page = await context.newPage();
				const response = await page.goto(`https://fixture.invalid/${name}`, {
					waitUntil: "domcontentloaded",
					timeout: 3000,
				});
				assert.ok(response);
				return {
					title: await page.title(),
					status: response.status(),
					policy: response.headers()["content-security-policy"],
				};
			}),
		);
		assert.deepEqual(results, [
			{ title: "ordinary", status: 200, policy },
			{ title: "cached", status: 200, policy: `${policy}, script-src 'none'` },
			{ title: "incomplete", status: 200, policy },
		]);
		const unavailable = await context.newPage();
		await assert.rejects(
			unavailable.goto("https://fixture.invalid/unavailable", {
				timeout: 3000,
			}),
			/ERR_FAILED/,
		);
		assert.equal(
			readFileSync(harPath, "utf8"),
			captured,
			"captured HAR is unchanged",
		);
	} finally {
		await browser.close();
		if (preload) rmSync(preload, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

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
		if (preload) rmSync(preload, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});
