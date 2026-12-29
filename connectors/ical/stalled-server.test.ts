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

// The connector's two limits are cut short here so the test does not wait for
// them. Every answer that does arrive is in memory, and so is read before any
// timer can end it, however busy the computer is. Like the real fetch, this one
// ends a body when the request is aborted.
const SERVERS = `const timer = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => timer(run, ms === 120000 ? 200 : ms, ...rest);
const limit = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => limit(ms === 600000 ? 5000 : ms === 120000 ? 200 : ms);
let open = 0;
const calendar = (name) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:" + name, "DTSTART:20260101T120000Z", "SUMMARY:" + name + " open " + open, "END:VEVENT", "END:VCALENDAR"].join("\\r\\n");
const unending = (signal, everyMs) => new Response(new ReadableStream({ start(controller) {
	const bytes = () => controller.enqueue(new TextEncoder().encode("BEGIN:VCALENDAR\\r\\n"));
	bytes();
	const more = setInterval(everyMs ? bytes : () => {}, everyMs || 1000);
	signal.addEventListener("abort", () => { clearInterval(more); controller.error(signal.reason); });
} }));
globalThis.fetch = (url, init) => {
	const name = new URL(url).hostname.split(".")[0];
	if (name === "silent") {
		const held = setInterval(() => {}, 1000);
		return new Promise((_, reject) => init.signal.addEventListener("abort", () => { clearInterval(held); reject(init.signal.reason); }));
	}
	if (name === "stops") return Promise.resolve(unending(init.signal, 0));
	if (name === "endless") return Promise.resolve(unending(init.signal, 20));
	if (name === "slow") {
		const lines = calendar(name).split("\\r\\n");
		return Promise.resolve(new Response(new ReadableStream({ start(controller) {
			const more = setInterval(() => {
				controller.enqueue(new TextEncoder().encode(lines.shift() + "\\r\\n"));
				if (lines.length === 0) { clearInterval(more); controller.close(); }
			}, 40);
			init.signal.addEventListener("abort", () => { clearInterval(more); controller.error(init.signal.reason); });
		} })));
	}
	open += 1;
	const body = calendar(name);
	const later = Number(name.slice(1));
	return new Promise((resolve) => timer(() => { open -= 1; resolve(new Response(body)); }, (6 - later) * 5));
};`;

async function syncSubscriptions(names: readonly string[]) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-ical-stalled-"));
	try {
		const { messages } = await runConnectorProtocolSubprocess({
			cwd: packageRoot,
			entrypoint: connectorEntrypoint("ical"),
			env: {
				NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(SERVERS)}`,
				ICAL_IMPORT_DIR: dir,
				ICAL_SUBSCRIPTION_URL: names
					.map((name) => `https://${name}.example.invalid/a.ics`)
					.join(","),
			},
			start: { type: "START", scope: { streams: [{ name: "events" }] } },
			timeoutMs: 120_000,
		});
		return {
			titles: messages.flatMap((m) =>
				m.type === "RECORD" ? [String(m.data.summary)] : [],
			),
			failed: messages.filter(
				(m) => m.type === "SKIP_RESULT" && m.reason === "ics_fetch_failed",
			).length,
			saved: messages.some((m) => m.type === "STATE"),
		};
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}

for (const [name, how] of [
	["silent", "never answers"],
	["stops", "stops sending in the middle of a calendar"],
	["endless", "never ends its calendar"],
] as const) {
	test(`a calendar server that ${how} does not stop the other calendars`, async () => {
		const run = await syncSubscriptions([name, "c5"]);
		assert.equal(run.titles.length, 1);
		assert.equal(run.failed, 1);
		assert.equal(run.saved, false);
	});
}

test("a calendar that arrives slowly is read, past the limit for silence", async () => {
	// Seven pieces, 40 ms apart, against a limit of 200 ms without a new byte.
	const run = await syncSubscriptions(["slow"]);
	assert.equal(run.titles.length, 1);
	assert.equal(run.failed, 0);
	assert.equal(run.saved, true);
});

test("subscriptions are read four at a time and kept in the order of their addresses", async () => {
	const run = await syncSubscriptions(["c0", "c1", "c2", "c3", "c4", "c5"]);
	// Each title says how many requests were open when this one was made.
	assert.deepEqual(run.titles, [
		"c0 open 1",
		"c1 open 2",
		"c2 open 3",
		"c3 open 4",
		"c4 open 4",
		"c5 open 4",
	]);
});
