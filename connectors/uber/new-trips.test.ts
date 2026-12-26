// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** New trips between two syncs, while older ones are still being copied. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	BrowserCollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import { collectAllStreams, type UberPageFetch } from "./index.ts";

const PAGE = 5;

/** One personal list, newest first. A page token is the last trip of the page. */
function account(old: number) {
	const trips = Array.from({ length: old }, (_, i) => `old-${i}`);
	const got = new Set<string>();
	const broken = new Set<string>();
	let state: Record<string, unknown> = {};
	let made = 0;
	let elapsed = 0;
	const fetchPath: UberPageFetch = async (name, _query, vars) => {
		if (name === "Activities") {
			const list = vars.profileType === "BUSINESS" ? [] : trips;
			const token = vars.nextPageToken;
			const from = token ? list.indexOf(String(token)) + 1 : 0;
			const page = list.slice(from, from + PAGE);
			return {
				status: 200,
				body: JSON.stringify({
					data: {
						activities: {
							past: {
								activities: page.map((uuid) => ({ uuid })),
								nextPageToken:
									from + PAGE < list.length ? page.at(-1) : null,
							},
						},
					},
				}),
			};
		}
		elapsed += 1;
		if (broken.has(String(vars.tripUUID))) return { status: 404, body: "" };
		return {
			status: 200,
			body: JSON.stringify({
				data: { getTrip: { trip: { status: "COMPLETED" } } },
			}),
		};
	};
	return {
		broken,
		take(n: number): string[] {
			const ids = Array.from({ length: n }, () => `new-${made++}`).reverse();
			trips.unshift(...ids);
			return ids;
		},
		missing: () => trips.filter((id) => !(got.has(id) || broken.has(id))),
		/** One sync that reads at most `details` trips. Returns whether more is to come. */
		async sync(details: number): Promise<boolean> {
			elapsed = 0;
			const messages: EmittedMessage[] = [];
			const requested = new Map<string, StreamScope>([
				["trips", { name: "trips" }],
			]);
			await collectAllStreams(
				{
					requested,
					state,
					emit: async (message: EmittedMessage) => {
						messages.push(message);
					},
					emitRecord: async (_stream: string, data: RecordData) => {
						got.add(String(data.id));
					},
				} as unknown as BrowserCollectContext,
				fetchPath,
				async () => undefined,
				new RunBudget({ maxWallClockMs: details, now: () => elapsed }),
			);
			state = savedState("uber", {
				messages,
				prior: state,
				requested: ["trips"],
			});
			return messages.some((m) => m.type === "SKIP_RESULT");
		},
	};
}

for (const taken of [6, 8, 13]) {
	test(`${taken} new trips between two syncs are there after the next one, and the old list ends`, async () => {
		const uber = account(40);
		assert.equal(await uber.sync(10), true);
		for (let i = 0; i < 2; i++) {
			const fresh = uber.take(taken);
			await uber.sync(taken + PAGE + 5);
			assert.deepEqual(
				uber.missing().filter((id) => fresh.includes(id)),
				[],
			);
		}
		let syncs = 0;
		while (await uber.sync(10)) assert.ok(++syncs < 12, "the walk does not end");
		assert.deepEqual(uber.missing(), []);
	});
}

test("new trips before every sync do not send the walk back to the start of the old list", async () => {
	const uber = account(60);
	let syncs = 0;
	while (await uber.sync(20)) {
		assert.ok(++syncs < 12, "the walk does not end");
		uber.take(6);
	}
	assert.deepEqual(uber.missing(), []);
});

test("a newest page that a sync did not finish hides no trip from the next one", async () => {
	const uber = account(40);
	await uber.sync(10);
	uber.take(3);
	// The time is up after one of the three.
	await uber.sync(1);
	uber.take(3);
	// The newest page now ends with the one trip that was read.
	await uber.sync(20);
	assert.deepEqual(
		uber.missing().filter((id) => id.startsWith("new-")),
		[],
	);
});

test("newest trips that Uber never returns do not keep the old list from ending", async () => {
	const uber = account(40);
	for (const id of uber.take(PAGE)) uber.broken.add(id);
	let syncs = 0;
	while (await uber.sync(17)) assert.ok(++syncs < 12, "the walk does not end");
	assert.deepEqual(uber.missing(), []);
});
