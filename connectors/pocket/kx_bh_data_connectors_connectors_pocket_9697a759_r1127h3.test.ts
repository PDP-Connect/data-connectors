// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("an out-of-range Pocket time becomes absent instead of throwing in item projection", () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const chunk = source.slice(
		source.indexOf("const isoFromUnix"),
		source.indexOf("async function fetchPocketPage"),
	);
	const itemRecord = runInNewContext(
		stripTypeScriptTypes(chunk) + "\nitemRecord",
	);
	const out = itemRecord({
		item_id: "1",
		time_added: "8640000000001",
		time_updated: "1700000000",
		status: "0",
	});
	assert.equal(out.time_added, null);
	assert.equal(out.time_updated, "2023-11-14T22:13:20.000Z");
});

interface CursorFixtureItem {
	item_id: string;
	time_added?: string | number;
	time_updated?: string | number;
}

interface CursorFixtureEvent {
	type: "STATE";
	stream: "items";
	cursor: { last_time_updated_unix: number | null };
}

interface CursorFixtureInput {
	credentials: Record<string, string>;
	emit: (event: CursorFixtureEvent) => Promise<void>;
	emitRecord: (stream: string, record: { id: string }) => Promise<void>;
	progress: (message: string, detail: { stream: string }) => Promise<void>;
	requested: ReadonlySet<string>;
	state: Record<string, unknown>;
}

interface CursorFixtureConfig {
	collect: (input: CursorFixtureInput) => Promise<void>;
}

async function collectResponse(
	response: unknown,
	events: CursorFixtureEvent[] = [],
	records: { id: string }[] = [],
) {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const collector = source.slice(source.indexOf("interface PocketAuthor"));
	const capture: { config?: CursorFixtureConfig } = {};
	runInNewContext(stripTypeScriptTypes(collector), {
		fetch: async () => ({
			ok: true,
			status: 200,
			json: async () => response,
		}),
		runConnector: (config: CursorFixtureConfig) => {
			capture.config = config;
		},
		validateRecord: () => {},
	});
	assert.ok(capture.config, "the connector registered its collector");
	await capture.config.collect({
		credentials: {
			POCKET_ACCESS_TOKEN: "fixture-token",
			POCKET_CONSUMER_KEY: "fixture-key",
		},
		emit: async (event: CursorFixtureEvent) => {
			events.push(event);
		},
		emitRecord: async (stream: string, record: { id: string }) => {
			assert.equal(stream, "items");
			records.push(record);
		},
		progress: async () => {},
		requested: new Set(["items"]),
		state: {},
	});
	return { events, records };
}

async function collectCursorFixture(item: CursorFixtureItem) {
	const { events, records } = await collectResponse({
		list: { [item.item_id]: item },
	});
	assert.equal(records.length, 1);
	assert.equal(records[0]?.id, item.item_id);
	assert.equal(events.length, 1);
	assert.equal(events[0]?.type, "STATE");
	return events[0]?.cursor.last_time_updated_unix;
}

test("Pocket cursor falls back from string zero to a valid added time", async () => {
	assert.equal(
		await collectCursorFixture({
			item_id: "zero",
			time_added: "1700000000",
			time_updated: "0",
		}),
		1700000000,
	);
});

test("Pocket cursor ignores out-of-range timestamps", async () => {
	assert.equal(
		await collectCursorFixture({
			item_id: "overflow",
			time_added: "8640000000001",
			time_updated: "253402300800",
		}),
		null,
	);
});

test("Pocket cursor prefers a valid update time over the added time", async () => {
	assert.equal(
		await collectCursorFixture({
			item_id: "updated",
			time_added: "1700000000",
			time_updated: "1710000000",
		}),
		1710000000,
	);
});

test("does not silently drop items when Pocket returns list as an array", async () => {
	const raw = { item_id: "1", status: "0", time_updated: "1700000000" };
	const result = await collectResponse({ list: [raw] });
	assert.equal(result.records.length, 1);
	assert.equal(result.records[0]?.id, "1");
	assert.equal(result.events[0]?.cursor.last_time_updated_unix, 1700000000);
	const object = await collectResponse({ list: { [raw.item_id]: raw } });
	assert.equal(object.records.length, 1);
	assert.equal(object.records[0]?.id, "1");
});

test("only a usable empty list finishes without items", async () => {
	const emptyResults = await Promise.all(
		[[], {}].map((list) => collectResponse({ list })),
	);
	for (const result of emptyResults) {
		assert.equal(result.records.length, 0);
		assert.equal(result.events.length, 1);
	}
	const malformed = [
		{},
		{ list: "bad" },
		{ list: [null] },
		{ list: [{ item_id: 1 }] },
	];
	await Promise.all(
		malformed.map(async (json) => {
			const events: CursorFixtureEvent[] = [];
			await assert.rejects(
				collectResponse(json, events),
				/pocket_malformed_response/u,
			);
			assert.equal(events.length, 0);
		}),
	);
});

test("a keyed item without an id is rejected before any event", async () => {
	const valid = { item_id: "good", status: "0", time_updated: "1700000000" };
	const bad = { status: "0", time_updated: "1900000000" };
	for (const list of [{ bad }, { good: valid, bad }]) {
		const events: CursorFixtureEvent[] = [];
		const records: { id: string }[] = [];
		await assert.rejects(
			collectResponse({ list }, events, records),
			/pocket_malformed_response/u,
		);
		assert.equal(events.length, 0);
		assert.equal(records.length, 0);
	}
	const control = await collectResponse({ list: { good: valid } });
	assert.equal(control.records[0]?.id, "good");
	assert.equal(control.events[0]?.cursor.last_time_updated_unix, 1700000000);
});
