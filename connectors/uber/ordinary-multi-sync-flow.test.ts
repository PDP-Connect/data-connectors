// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	BrowserCollectContext,
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import { collectAllStreams, type UberPageFetch } from "./index.ts";
import { validateRecord } from "./schemas.ts";

interface DisplayPage {
	ids: readonly string[];
	next?: string;
}

/** Only invented trip details and ordinary successful/temporary page answers.
 * State is what the repository's host helper actually saves after each sync. */
function journey(pages: Readonly<Record<string, DisplayPage>>) {
	let state: Record<string, unknown> = {};
	const stored = new Map<string, RecordData>();
	const reads: string[][] = [];
	return {
		reads,
		stored,
		async sync(details: number, unavailablePage?: string) {
			let elapsed = 0;
			const thisRead: string[] = [];
			reads.push(thisRead);
			const messages: EmittedMessage[] = [];
			const fetchPath: UberPageFetch = async (name, _query, vars) => {
				if (name === "Activities") {
					const key =
						typeof vars.nextPageToken === "string"
							? vars.nextPageToken
							: "head";
					const page =
						vars.profileType === "BUSINESS" ? { ids: [] } : pages[key];
					assert.ok(page, "invented page exists");
					if (key === unavailablePage)
						return { status: 503, body: "invented temporary page failure" };
					return {
						status: 200,
						body: JSON.stringify({
							data: {
								activities: {
									past: {
										activities: page.ids.map((uuid) => ({ uuid })),
										nextPageToken: page.next ?? null,
									},
								},
							},
						}),
					};
				}
				assert.equal(name, "GetTrip");
				const id = String(vars.tripUUID);
				thisRead.push(id);
				elapsed++;
				return {
					status: 200,
					body: JSON.stringify({
						data: {
							getTrip: {
								trip: {
									status: "COMPLETED",
									waypoints: [`Start ${id}`, `Finish ${id}`],
								},
								receipt: {
									distance: "2",
									distanceLabel: "kilometers",
									duration: "6 minutes",
									vehicleType: "Standard",
								},
							},
						},
					}),
				};
			};
			await collectAllStreams(
				{
					requested: new Map([["trips", { name: "trips" }]]),
					state,
					emit: async (msg) => {
						messages.push(msg);
					},
					emitRecord: async (stream, data) => {
						assert.equal(stream, "trips");
						assert.ok(validateRecord(stream, data).ok);
						stored.set(String(data.id), data);
					},
				} as BrowserCollectContext,
				fetchPath,
				async () => undefined,
				new RunBudget({ maxWallClockMs: details, now: () => elapsed }),
			);
			state = savedState("uber", {
				messages,
				prior: state,
				requested: ["trips"],
			});
		},
	};
}

function assertStored(stored: Map<string, RecordData>, ids: string[]) {
	assert.deepEqual([...stored.keys()].sort(), [...ids].sort());
	for (const id of ids) {
		const record = stored.get(id);
		assert.equal(record?.title, `Start ${id} to Finish ${id}`);
		assert.equal(record?.distance_meters, 2000);
		assert.equal(record?.duration_seconds, 360);
	}
}

test("three short syncs keep distinct completed head trips and finish the backlog", async () => {
	const run = journey({
		head: { ids: ["a", "b", "c"], next: "two" },
		two: { ids: ["d", "e"] },
	});
	await run.sync(1);
	await run.sync(1);
	await run.sync(3);
	assertStored(run.stored, ["a", "b", "c", "d", "e"]);
	assert.deepEqual(run.reads, [["a"], ["b"], ["c", "d", "e"]]);
});

test("three short syncs remember every completed trip on a partial middle page", async () => {
	const run = journey({
		head: { ids: ["a"], next: "two" },
		two: { ids: ["b", "c", "d"], next: "three" },
		three: { ids: ["e"] },
	});
	await run.sync(2);
	await run.sync(1);
	await run.sync(2);
	assertStored(run.stored, ["a", "b", "c", "d", "e"]);
	assert.deepEqual(run.reads, [["a", "b"], ["c"], ["d", "e"]]);
});

test("a temporary middle-page failure retains completed rows for the third sync", async () => {
	const run = journey({
		head: { ids: ["a"], next: "two" },
		two: { ids: ["b", "c", "d"], next: "three" },
		three: { ids: ["e"] },
	});
	await run.sync(2);
	await run.sync(3, "two");
	await run.sync(3);
	assertStored(run.stored, ["a", "b", "c", "d", "e"]);
	assert.deepEqual(run.reads, [["a", "b"], [], ["c", "d", "e"]]);
});
