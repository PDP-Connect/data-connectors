// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectorEntrypoint, packageRoot } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

function calendar(...events: string[]): string {
	return ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR", ""].join("\r\n");
}
function event(uid: string, start: string): string {
	return ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART:${start}`, "END:VEVENT"].join("\r\n");
}
function sync(dir: string, state: Record<string, unknown> = {}) {
	return runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: connectorEntrypoint("ical"),
		env: { ICAL_IMPORT_DIR: dir, ICAL_SUBSCRIPTION_URL: "" },
		start: { type: "START", scope: { streams: [{ name: "events" }] }, state },
	});
}
test("iCal imports later-added earlier and same-day events once", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-events-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "a.ics"), calendar(event("A", "20240704T120000Z")));
	const first = await sync(dir);
	assert.deepEqual(first.messages.flatMap((msg) => msg.type === "RECORD" ? [msg.data.uid] : []), ["A"]);
	const one = first.messages.find((msg) => msg.type === "STATE");
	assert.ok(one);
	await writeFile(join(dir, "b.ics"), calendar(event("B", "20240704T120000Z"), event("C", "20240701T120000Z"), event("bad", "20240230T250000Z")));
	const second = await sync(dir, { events: one.cursor });
	assert.deepEqual(second.messages.flatMap((msg) => msg.type === "RECORD" ? [msg.data.uid] : []).sort(), ["B", "C"]);
	const two = second.messages.find((msg) => msg.type === "STATE");
	assert.ok(two);
	const third = await sync(dir, { events: two.cursor });
	assert.equal(third.messages.filter((msg) => msg.type === "RECORD").length, 0);
	const legacy = await sync(dir, { events: { latest_start: "2024-07-04T12:00:00Z" } });
	assert.deepEqual(legacy.messages.flatMap((msg) => msg.type === "RECORD" ? [msg.data.uid] : []).sort(), ["A", "B", "C"]);
});
test("iCal reports an unreadable file and reads later files without pruning prior IDs", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-partial-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "a.ics"));
	await writeFile(join(dir, "z.ics"), calendar(event("Z", "20240704T120000Z")));
	const prior = "abcdefabcdefabcdefabcdef";
	const run = await sync(dir, { events: { emitted_event_ids: [prior] } });
	assert.ok(run.messages.some((msg) => msg.type === "SKIP_RESULT" && msg.reason === "source_incomplete" && msg.message?.includes("a.ics") && !msg.message.includes(dir)));
	assert.deepEqual(run.messages.flatMap((msg) => msg.type === "RECORD" ? [msg.data.uid] : []), ["Z"]);
	const next = run.messages.find((msg) => msg.type === "STATE");
	assert.ok(next);
	assert.ok((next.cursor as { emitted_event_ids: string[] }).emitted_event_ids.includes(prior));
});
