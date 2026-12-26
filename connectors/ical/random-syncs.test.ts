// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Retention cannot be applied to alias entries: they are identity, not a
 * suppression cache. These fictional protocol journeys protect the return
 * of an already renamed calendar, including after its UID sketch expires.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { HOSTS, type StreamFacts } from "../_conformance/host-model/hosts.ts";
import { buildEventRecord, hashId, parseIcs } from "./parsers.ts";
import type { IcalState } from "./types.ts";

const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as { streams: StreamFacts[] };
const calendar = (uids: string[]) => [
	"BEGIN:VCALENDAR", "VERSION:2.0",
	...uids.flatMap(uid => ["BEGIN:VEVENT", "UID:" + uid, "DTSTART:20270106T150000Z", "SUMMARY:Fictional event", "END:VEVENT"]),
	"END:VCALENDAR", "",
].join("\r\n");

for (const host of HOSTS) {
	test(`a known renamed alias returns under the original event IDs after sketch expiry on ${host.name}`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "ical-alias-retention-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const events = calendar(["fictional-A", "fictional-B", "fictional-C"]);
		const another = calendar(["separate"]);
		const stored = new Map<string, Record<string, unknown>>();
		let position: IcalState["events"];
		async function sync() {
			const scope = { streams: [{ name: "events" }] };
			const output = await runConnectorProtocolSubprocess({
				cwd: packageRoot,
				entrypoint: connectorEntrypoint("ical"),
				env: { ICAL_IMPORT_DIR: dir, ICAL_SUBSCRIPTION_URL: "" },
				start: { type: "START", protocol_capabilities: ["CONDITIONAL_RECORDS"], scope, state: position ? { events: position } : {} },
			});
			assert.equal(output.code, 0);
			const decision = host.decide({
				messages: output.messages,
				done: { status: "succeeded", threw: false },
				fullRefresh: false,
				knownGaps: [],
				manifest: manifest.streams,
				requested: new Map([["events", { name: "events" }]]),
				withheldAtOrAfterUntil: new Set(),
			});
			if (decision.rows && decision.replaced.includes("events")) stored.clear();
			for (const message of output.messages) {
				if (message.type === "RECORD" && message.stream === "events" && decision.rows) {
					if (message.op === "delete") stored.delete(String(message.key));
					else stored.set(String(message.key), message.data);
				}
				if (message.type === "STATE" && message.stream === "events" && decision.positions.includes("events")) {
					position = message.cursor as IcalState["events"];
				}
			}
		}

		await writeFile(join(dir, "original.ics"), events);
		await writeFile(join(dir, "separate.ics"), another);
		await sync();
		const original = [...stored.keys()].sort();
		assert.equal(original.length, 4);
		await rename(join(dir, "original.ics"), join(dir, "renamed.ics"));
		await sync();
		assert.deepEqual([...stored.keys()].sort(), original);
		const alias = hashId(JSON.stringify(["renamed", null]));
		assert.equal(position?.calendars?.[alias], "original");
		await rm(join(dir, "renamed.ics"));
		for (let scan = 0; scan < 5; scan++) await sync();
		assert.equal(position?.calendarDigests?.[hashId("original")], undefined);
		assert.equal(position?.calendars?.[alias], "original", "identity survives the disposable sketch");
		assert.deepEqual([...stored.keys()].sort(), original, "absence is not deletion");
		await writeFile(join(dir, "renamed.ics"), events);
		await sync();
		assert.deepEqual([...stored.keys()].sort(), original, "returning alias has no duplicate identity");
	});
}

test("600 fictional aliases can require 600 different durable canonical labels", () => {
	const canonical = new Set<string>();
	const renamed = new Set<string>();
	for (let i = 0; i < 600; i++) {
		const original = "calendar-" + i;
		const alias = "renamed-" + i;
		const event = parseIcs(calendar(["same-uid"]), original)[0]!;
		const old = buildEventRecord(event, original);
		const fresh = buildEventRecord(event, alias);
		assert.ok(old && fresh);
		assert.notEqual(old.id, fresh.id, "name participates in record identity");
		canonical.add(old.id);
		renamed.add(fresh.id);
	}
	assert.equal(canonical.size, 600);
	assert.equal(renamed.size, 600);
	assert.ok([...canonical].every(id => !renamed.has(id)));
});
