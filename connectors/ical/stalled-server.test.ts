// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

// One server takes the request and never answers. The connector's time limit
// is cut short here so the test does not wait for it.
const STALLED_SERVER = `const limit = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = () => limit(200);
globalThis.fetch = (url, init) => {
	if (!String(url).includes("stalls"))
		return Promise.resolve(new Response(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:invented-1", "DTSTART:20260101T120000Z", "SUMMARY:Invented", "END:VEVENT", "END:VCALENDAR"].join("\\r\\n")));
	const open = setInterval(() => {}, 1000);
	return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => {
		clearInterval(open);
		reject(init.signal.reason);
	}));
};`;

test("a calendar server that never answers does not stop the other calendars", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-ical-stalled-"));
	try {
		const { messages } = await runConnectorProtocolSubprocess({
			cwd: packageRoot,
			entrypoint: connectorEntrypoint("ical"),
			env: {
				NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(STALLED_SERVER)}`,
				ICAL_IMPORT_DIR: dir,
				ICAL_SUBSCRIPTION_URL:
					"https://stalls.example.invalid/a.ics,https://answers.example.invalid/b.ics",
			},
			start: { type: "START", scope: { streams: [{ name: "events" }] } },
			timeoutMs: 10_000,
		});
		assert.equal(messages.filter((m) => m.type === "RECORD").length, 1);
		assert.ok(
			messages.some(
				(m) => m.type === "SKIP_RESULT" && m.reason === "ics_fetch_failed",
			),
		);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});
