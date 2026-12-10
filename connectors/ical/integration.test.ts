// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

function calendar(...events: string[]): string {
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		...events,
		"END:VCALENDAR",
		"",
	].join("\r\n");
}
function event(uid: string, start: string): string {
	return ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART:${start}`, "END:VEVENT"].join(
		"\r\n",
	);
}
function sync(dir: string, state: Record<string, unknown> = {}) {
	return runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: connectorEntrypoint("ical"),
		env: { ICAL_IMPORT_DIR: dir, ICAL_SUBSCRIPTION_URL: "" },
		start: { type: "START", scope: { streams: [{ name: "events" }] }, state },
	});
}
test("iCal re-reads later-added earlier and same-day events under the existing cursor", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-events-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "a.ics"), calendar(event("A", "20240704T120000Z")));
	const first = await sync(dir);
	assert.deepEqual(
		first.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["A"],
	);
	const one = first.messages.find((msg) => msg.type === "STATE");
	assert.ok(one);
	await writeFile(
		join(dir, "b.ics"),
		calendar(
			event("B", "20240704T120000Z"),
			event("C", "20240701T120000Z"),
			event("bad", "20240230T150000Z"),
			event("bad-extended", "2024-02-30T15:00:00Z"),
		),
	);
	const second = await sync(dir, { events: one.cursor });
	assert.deepEqual(
		second.messages
			.flatMap((msg) => (msg.type === "RECORD" ? [msg.data.uid] : []))
			.sort(),
		["A", "B", "C"],
	);
	assert.ok(!second.messages.some((msg) => msg.type === "STATE"));
	assert.ok(
		second.messages.some(
			(msg) => msg.type === "SKIP_RESULT" && msg.reason === "invalid_record",
		),
	);
	const legacy = await sync(dir, {
		events: { latest_start: "2024-07-04T12:00:00Z" },
	});
	assert.deepEqual(
		legacy.messages
			.flatMap((msg) => (msg.type === "RECORD" ? [msg.data.uid] : []))
			.sort(),
		["A", "B", "C"],
	);
});
test("iCal reports an unreadable file and reads later files without advancing the previous cursor", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-partial-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "a.ics"));
	await writeFile(join(dir, "z.ics"), calendar(event("Z", "20240704T120000Z")));
	const run = await sync(dir, {
		events: { latest_start: "2024-07-01T00:00:00Z" },
	});
	assert.ok(
		run.messages.some(
			(msg) =>
				msg.type === "SKIP_RESULT" &&
				msg.reason === "source_incomplete" &&
				msg.message?.includes("a.ics") &&
				!msg.message.includes(dir),
		),
	);
	assert.deepEqual(
		run.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["Z"],
	);
	const next = run.messages.find((msg) => msg.type === "STATE");
	assert.equal(next, undefined);
});

test("iCal keeps complete events but checkpoints only after readable truncated events are corrected", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-truncated-event-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const complete = event("A", "20240704T120000Z");
	const middle = event("B", "20240702T120000Z");
	const trailing = event("C", "20240705T120000Z");
	const withoutEnd = (item: string) => item.replace("\r\nEND:VEVENT", "");
	const file = join(dir, "sample.ics");
	const state = { events: { latest_start: "2024-07-01T00:00:00Z" } };
	await writeFile(
		file,
		calendar(withoutEnd(middle), complete, withoutEnd(trailing)),
	);
	const partial = await sync(dir, state);
	assert.deepEqual(
		partial.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["A"],
	);
	assert.ok(
		partial.messages.some(
			(msg) =>
				msg.type === "SKIP_RESULT" &&
				msg.reason === "calendar_events_incomplete",
		),
	);
	assert.ok(!partial.messages.some((msg) => msg.type === "STATE"));

	await writeFile(file, calendar(middle, complete, trailing));
	const repaired = await sync(dir, state);
	assert.deepEqual(
		repaired.messages.flatMap((msg) =>
			msg.type === "RECORD" ? [msg.data.uid] : [],
		),
		["B", "A", "C"],
	);
	assert.deepEqual(
		repaired.messages.find((msg) => msg.type === "STATE")?.cursor,
		{
			latest_start: "2024-07-05T12:00:00Z",
		},
	);
});

test("iCal reports both a malformed container and unreadable events without STATE", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "ical-mixed-failures-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const exportText = calendar(
		event("readable", "20240704T120000Z"),
		event("unreadable", "20240230T150000Z"),
	).replace("END:VCALENDAR", "");
	await writeFile(join(dir, "calendar.ics"), exportText);

	const { messages } = await sync(dir);
	assert.deepEqual(
		messages.flatMap((message) =>
			message.type === "RECORD" ? [message.data.uid] : [],
		),
		["readable"],
	);
	const skips = messages.filter((message) => message.type === "SKIP_RESULT");
	assert.deepEqual(
		skips.map(({ reason }) => reason),
		["calendar_events_incomplete", "invalid_record"],
	);
	assert.match(skips[1]?.message ?? "", /1 unreadable calendar event/);
	assert.ok(messages.every((message) => message.type !== "STATE"));
});
