// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type {
	DetailGapStartEntry,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { GooglePeopleClient } from "./api.ts";
import { collectGoogleContacts } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const NOW = Date.parse("2026-02-01T00:00:00Z");
const ID = "people/fictional_primary";
const DAY = 86400000;

/**
 * Google's Person reference: field item order is unspecified; every nonempty
 * field has exactly one metadata.primary=true. A Person can combine contact
 * and profile sources. https://developers.google.com/people/api/rest/v1/people
 *
 * This fixture changes the authoritative primary without reordering the two
 * values. All text and identifiers are invented.
 */
function person(secondPrimary: boolean) {
	const field = (second: boolean) => ({
		primary: second === secondPrimary,
		sourcePrimary: true,
		source: {
			type: second ? "CONTACT" : "PROFILE",
			id: second ? "fictional-c" : "fictional-p",
		},
	});
	return {
		resourceName: ID,
		metadata: {
			sources: [
				{
					type: "CONTACT",
					id: "fictional-c",
					updateTime: new Date(NOW + (secondPrimary ? DAY : 0)).toISOString(),
				},
				{
					type: "PROFILE",
					id: "fictional-p",
					updateTime: new Date(NOW).toISOString(),
				},
			],
		},
		names: [
			{ displayName: "Fictional Display A", metadata: field(false) },
			{ displayName: "Fictional Display B", metadata: field(true) },
		],
		nicknames: [
			{ value: "Fictional Nickname A", metadata: field(false) },
			{ value: "Fictional Nickname B", metadata: field(true) },
		],
		birthdays: [
			{ date: { month: 1, day: 1 }, metadata: field(false) },
			{ date: { month: 2, day: 2 }, metadata: field(true) },
		],
		biographies: [
			{ value: "Invented biography A", metadata: field(false) },
			{ value: "Invented biography B", metadata: field(true) },
		],
		photos: [
			{ url: "https://example.invalid/a", metadata: field(false) },
			{ url: "https://example.invalid/b", metadata: field(true) },
		],
		organizations: [
			{ name: "Invented organization A", metadata: field(false) },
			{ name: "Invented organization B", metadata: field(true) },
		],
		addresses: [
			{ city: "Invented city A", metadata: field(false) },
			{ city: "Invented city B", metadata: field(true) },
		],
	};
}

async function withClock(t: TestContext, work: () => Promise<void>) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
	let done = false;
	const pending = work().finally(() => {
		done = true;
	});
	void pending.catch(() => {});
	try {
		for (let ticks = 0; !done && ticks < 200000; ticks++) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			t.mock.timers.tick(10000);
		}
		assert.ok(done, "synthetic pacing drained");
		await pending;
	} finally {
		t.mock.timers.reset();
	}
}

test("a changed primary name and nickname survive two more healthy Google syncs", async (t) =>
	withClock(t, async () => {
		const outcomes: { host: string; display: unknown; nickname: unknown }[] =
			[];
		for (const host of HOSTS) {
			const kept = {
				positions: {} as Record<string, unknown>,
				gaps: new Map<string, DetailGapStartEntry>(),
			};
			const stored = new Map<string, RecordData>();
			const requested: (string | null)[][] = [];
			// Baseline, source primary change, unchanged delta, then a full
			// reread after the ordinary seven-day token lifetime.
			for (const step of [0, 1, 2, 8]) {
				const calls: (string | null)[] = [];
				const run = await runOnce(
					{
						host,
						manifest: MANIFEST,
						validateRecord,
						streams: ["people"],
						collect: (ctx) =>
							collectGoogleContacts(ctx, {
								now: () => NOW + step * DAY,
								env: {},
								getAccessToken: async () => ({
									accessToken: "fixture-only",
									expiresAt: NOW + 20 * DAY,
								}),
								clientFactory: () =>
									new GooglePeopleClient({
										accessToken: "fixture-only",
										baseUrl: "https://people.invalid/v1",
										fetch: async (address) => {
											const url = new URL(address);
											assert.equal(url.hostname, "people.invalid");
											if (!url.pathname.endsWith("/connections"))
												return Response.json({
													resourceName: "people/fixture",
												});
											const token = url.searchParams.get("syncToken");
											calls.push(token);
											if (step === 8 && token !== null)
												return Response.json(
													{
														error: {
															status: "INVALID_ARGUMENT",
															details: [{ reason: "EXPIRED_SYNC_TOKEN" }],
														},
													},
													{ status: 400 },
												);
											return Response.json({
												connections:
													token === null || step === 1
														? [person(step > 0)]
														: [],
												nextSyncToken: "fixture-" + step,
											});
										},
									}),
							}),
					},
					kept,
				);
				assert.equal(run.done.status, "succeeded", host.name + " step " + step);
				const decision = host.decide(run);
				if (decision.rows && decision.replaced.includes("people"))
					stored.clear();
				for (const message of run.messages) {
					if (
						message.type === "RECORD" &&
						message.stream === "people" &&
						decision.rows
					) {
						assert.notEqual(message.op, "delete");
						stored.set(String(message.key), message.data);
					}
					if (
						message.type === "STATE" &&
						decision.positions.includes(message.stream)
					)
						kept.positions[message.stream] = message.cursor;
				}
				requested.push(calls);
				if (step === 0) {
					assert.equal(stored.get(ID)?.display_name, "Fictional Display A");
					assert.equal(stored.get(ID)?.nickname, "Fictional Nickname A");
				}
			}
			assert.ok(
				requested[1]!.some((token) => token !== null),
				host.name + " reads the primary-change delta",
			);
			assert.ok(
				requested[2]!.some((token) => token !== null),
				host.name + " reads a healthy empty delta",
			);
			assert.ok(
				requested[3]!.includes(null),
				host.name + " performs a complete fresh read",
			);
			outcomes.push({
				host: host.name,
				display: stored.get(ID)?.display_name,
				nickname: stored.get(ID)?.nickname,
			});
			assert.equal(stored.get(ID)?.birthday, "--02-02");
			assert.equal(stored.get(ID)?.biography, "Invented biography B");
			assert.equal(stored.get(ID)?.photo_url, "https://example.invalid/b");
			assert.deepEqual(stored.get(ID)?.names, [
				{
					display_name: "Fictional Display A",
					given_name: null,
					family_name: null,
				},
				{
					display_name: "Fictional Display B",
					given_name: null,
					family_name: null,
				},
			]);
			assert.deepEqual(stored.get(ID)?.organizations, [
				{ name: "Invented organization A", title: null },
				{ name: "Invented organization B", title: null },
			]);
			assert.deepEqual(
				(stored.get(ID)?.addresses as { city: string }[]).map((a) => a.city),
				["Invented city A", "Invented city B"],
			);
		}
		assert.deepEqual(
			outcomes,
			HOSTS.map((host) => ({
				host: host.name,
				display: "Fictional Display B",
				nickname: "Fictional Nickname B",
			})),
		);
	}));

test("no global primary falls back to first, despite per-source primary marks", async () => {
	const fixture = person(true);
	for (const field of [
		fixture.names,
		fixture.nicknames,
		fixture.birthdays,
		fixture.biographies,
		fixture.photos,
	]) {
		for (const value of field) value.metadata.primary = false;
	}
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		baseUrl: "https://people.invalid/v1",
		fetch: async (address) => {
			assert.equal(new URL(address).hostname, "people.invalid");
			return Response.json({
				connections: [fixture],
				nextSyncToken: "fixture",
			});
		},
	});
	const parsed = (await client.listConnectionsPage({})).people[0]!;
	assert.equal(parsed.names[0]?.displayName, "Fictional Display A");
	assert.ok(parsed.names.every((name) => !name.primary));
	assert.equal(parsed.nickname, "Fictional Nickname A");
	assert.equal(parsed.birthday, "--01-01");
	assert.equal(parsed.biography, "Invented biography A");
	assert.equal(parsed.photoUrl, "https://example.invalid/a");
});

test("a primary entry without a value does not hide the first one", async () => {
	const fixture = person(true);
	fixture.nicknames[1]!.value = "";
	Object.assign(fixture.birthdays[1]!, { date: null });
	fixture.biographies[1]!.value = "";
	fixture.photos[1]!.url = "";
	const client = new GooglePeopleClient({
		accessToken: "fixture-only",
		baseUrl: "https://people.invalid/v1",
		fetch: async (address) => {
			assert.equal(new URL(address).hostname, "people.invalid");
			return Response.json({
				connections: [fixture],
				nextSyncToken: "fixture",
			});
		},
	});
	const parsed = (await client.listConnectionsPage({})).people[0]!;
	assert.equal(parsed.nickname, "Fictional Nickname A");
	assert.equal(parsed.birthday, "--01-01");
	assert.equal(parsed.biography, "Invented biography A");
	assert.equal(parsed.photoUrl, "https://example.invalid/a");
});

test("the routine six-day reread repairs a legacy wrong primary once without resending an unchanged contact", async (t) =>
	withClock(t, async () => {
		for (const host of HOSTS) {
			const unchangedId = "people/fictional_unchanged";
			const kept = {
				positions: {} as Record<string, unknown>,
				gaps: new Map<string, DetailGapStartEntry>(),
			};
			const stored = new Map<string, RecordData>();
			const sent: string[][] = [];
			const requests: (string | null)[][] = [];
			// First row stands for the legacy projection: the old connector picked A
			// even though the authoritative source had B marked. Its old fingerprint
			// is exactly the same as the new connector projecting A as primary.
			for (const step of [0, 1, 6, 7, 8]) {
				const calls: (string | null)[] = [];
				const run = await runOnce(
					{
						host,
						manifest: MANIFEST,
						validateRecord,
						streams: ["people"],
						collect: (ctx) =>
							collectGoogleContacts(ctx, {
								now: () => NOW + step * DAY,
								env: {},
								getAccessToken: async () => ({
									accessToken: "fixture-only",
									expiresAt: NOW + 20 * DAY,
								}),
								clientFactory: () =>
									new GooglePeopleClient({
										accessToken: "fixture-only",
										baseUrl: "https://people.invalid/v1",
										fetch: async (address) => {
											const url = new URL(address);
											assert.equal(url.hostname, "people.invalid");
											if (!url.pathname.endsWith("/connections"))
												return Response.json({
													resourceName: "people/fixture",
												});
											const token = url.searchParams.get("syncToken");
											calls.push(token);
											return Response.json({
												connections:
													token === null
														? [
																person(step > 0),
																{ ...person(false), resourceName: unchangedId },
															]
														: [],
												nextSyncToken: "fixture-" + step,
											});
										},
									}),
							}),
					},
					kept,
				);
				assert.equal(run.done.status, "succeeded");
				const decision = host.decide(run);
				const keys: string[] = [];
				for (const m of run.messages) {
					if (m.type === "RECORD" && m.stream === "people" && decision.rows) {
						assert.notEqual(m.op, "delete");
						stored.set(String(m.key), m.data);
						keys.push(String(m.key));
					}
					if (m.type === "STATE" && decision.positions.includes(m.stream))
						kept.positions[m.stream] = m.cursor;
				}
				sent.push(keys);
				requests.push(calls);
			}
			assert.equal(requests[1]?.includes(null), false);
			assert.ok(requests[2]?.includes(null), "automatic six-day fresh listing");
			assert.deepEqual(sent, [[ID, unchangedId], [], [ID], [], []], host.name);
			assert.equal(stored.get(ID)?.display_name, "Fictional Display B");
			assert.equal(
				stored.get(unchangedId)?.display_name,
				"Fictional Display A",
			);
			assert.equal(stored.size, 2);
		}
	}));
