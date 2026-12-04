// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { chromium } from "patchright";

process.stdin.once("data", () => {
	void run().catch((error: unknown) => {
		process.stderr.write(String(error));
		process.exit(1);
	});
});

async function run(): Promise<void> {
	const origin =
		process.env.PDPP_BROWSER_EVIDENCE_ORIGIN ?? "https://fixture.invalid";
	const targets = (process.env.PDPP_BROWSER_EVIDENCE_TARGETS ?? "/plain").split(
		",",
	);
	const context = await chromium.launchPersistentContext("unused-profile", {
		headless: true,
	});
	const visits: { path: string; title: string }[] = [];
	try {
		for (const target of targets) {
			const page = await context.newPage();
			try {
				if (process.env.PDPP_BROWSER_EVIDENCE_FETCH === "1") {
					await page.goto(new URL("/plain", origin).href, {
						waitUntil: "domcontentloaded",
						timeout: 3000,
					});
					const title = await page.evaluate(async (url) => {
						const response = await fetch(url);
						const text = await response.text();
						return /<title>([^<]+)<\/title>/u.exec(text)?.[1] ?? text;
					}, new URL(target, origin).href);
					visits.push({ path: target, title });
				} else {
					await page.goto(new URL(target, origin).href, {
						waitUntil: "domcontentloaded",
						timeout: 3000,
					});
					visits.push({
						path: new URL(page.url()).pathname,
						title: await page.title(),
					});
				}
			} catch {
				visits.push({ path: target, title: "request_failed" });
			} finally {
				await page.close();
			}
		}
	} finally {
		await context.close();
	}
	// Fault injection: simulate a successful child whose evidence writer never runs.
	if (process.env.PDPP_BROWSER_EVIDENCE_MISSING_REPORT === "1") {
		process.removeAllListeners("exit");
	}
	process.stdout.write(
		JSON.stringify({
			type: "RECORD",
			stream: "widgets",
			key: "w1",
			data: { id: "w1", visits },
			emitted_at: "2026-08-01T00:00:00.000Z",
		}) + "\n",
	);
	process.stdout.write(
		JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) +
			"\n",
		() => process.exit(0),
	);
}
