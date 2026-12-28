// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * After a phone links the browser, WhatsApp Web runs normally at once while the
 * phone sends the messages in parts for minutes. A run that reads before the
 * last part has few messages of each chat. All data here is synthetic.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import type { RecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collectWith,
	FIRST_HISTORY_MESSAGE,
	SYNC_SCRIPT,
	sendHistorySyncOnDemand,
	type WhatsAppWebStores,
} from "./index.ts";
import { parseSyncState, TextTally } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const CHAT_ID = "15550000001@c.us";
const REMAINS = "COMPLETE_BUT_MORE_MESSAGES_REMAIN_ON_PRIMARY";
const TIMINGS = {
	settleAttempts: 2,
	settleMs: 0,
	historyAttempts: 1,
	historyMs: 0,
	initialSyncAttempts: 5,
	initialSyncMs: 0,
	initialSyncProgressEvery: 5,
	firstHistoryStallReads: 4,
	firstHistoryReads: 200,
};

/** The app's note about its first history, run through the real page script. */
function syncScript(note: {
	status: unknown;
	chunk?: string;
	noModule?: boolean;
}) {
	return parseSyncState(
		vm.runInNewContext(SYNC_SCRIPT, {
			window: {
				require: (name: string) => {
					if (name === "WAWebStreamModel") return { Stream: { mode: "MAIN" } };
					if (name === "WAWebOfflineHandler")
						return { OfflineMessageHandler: { isResumeComplete: () => true } };
					if (name === "WAWebUserPrefsHistorySync" && !note.noModule)
						return {
							getHistorySyncStatus: () => note.status,
							getLastHistorySyncedChunk: () => note.chunk,
						};
					throw new Error(`no module ${name}`);
				},
			},
		}),
	);
}

/** A phone that sends one part per read until `sends`, of `parts` in all. */
function world(options: {
	parts: number;
	sends: number;
	started?: boolean;
	state?: string | null;
}) {
	let reads = 0;
	let asked = 0;
	const arrived = () => Math.min(reads, options.sends);
	const whole = () => arrived() >= options.parts;
	const stores: WhatsAppWebStores = {
		syncState: async () => {
			reads += 1;
			return syncScript({
				status:
					options.started === false ? undefined : { recentCompleted: whole() },
				chunk: `3_${arrived()}`,
			});
		},
		listChats: async () => [
			{
				id: CHAT_ID,
				server: "c.us",
				title: "Synthetic chat",
				t: 1792608300,
				archive: false,
				pin: null,
				mute_expiration: 0,
				unread_count: 0,
				read_only: false,
				history_state: options.state === undefined ? REMAINS : options.state,
				msgs_in_memory: 1,
			},
		],
		readChatMessages: async () => ({
			status: 200,
			chat_id: CHAT_ID,
			me_id: "15550000000@c.us",
			memory: Array.from({ length: Math.max(1, arrived()) }, (_, i) => ({
				id: `false_${CHAT_ID}_M${i}`,
				from_me: false,
				remote: CHAT_ID,
				author: null,
				type: "chat",
				body: `synthetic ${i}`,
				t: 1792608300 - i,
			})),
			messages: [],
			pages: 1,
			complete: true,
			more: false,
			token: null,
			stop: "short_page",
		}),
		releaseChatWalk: async () => null,
		listContacts: async () => [],
		listGroups: async () => [],
		sendHistorySyncOnDemand: async () => {
			asked += 1;
			return { sent: false, reason: "history_sync_on_demand_disabled" };
		},
	};
	return { stores, asked: () => asked, reads: () => reads };
}

async function run(stores: WhatsAppWebStores, freshLink: boolean) {
	const harness: RecordingEmit = makeRecordingEmit(validateRecord);
	const progress: string[] = [];
	await collectWith(
		{
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			requested: new Map([
				["chats", {}],
				["messages", {}],
			]),
			freshLink,
			progress: async (message) => {
				progress.push(message);
			},
		},
		stores,
		new TextTally(),
		TIMINGS,
	);
	const gaps = harness.protocolMessages.filter(
		(m) => (m as { type?: string }).type === "DETAIL_GAP",
	) as Array<{ reason?: string; last_error?: { class?: string } }>;
	return {
		messages: harness.emitted.filter((e) => e.stream === "messages").length,
		gaps,
		progress,
	};
}

for (const freshLink of [true, false])
	test(`a run ${freshLink ? "right after linking" : "a little later"} waits until the phone sent its last part`, async () => {
		const w = world({ parts: 30, sends: 30 });
		const r = await run(w.stores, freshLink);
		assert.equal(r.messages, 30, "every message the phone sent");
		assert.ok(r.progress.includes(FIRST_HISTORY_MESSAGE));
		assert.equal(w.asked(), 1, "older messages are asked for after that");
		assert.equal(r.gaps[0]?.last_error?.class, "history_not_offered");
	});

test("a phone that stops sending: what arrived is read, and a later run is named as the way to the rest", async () => {
	const w = world({ parts: 30, sends: 6 });
	const r = await run(w.stores, true);
	assert.equal(r.messages, 6);
	assert.equal(w.asked(), 0, "nothing is asked for in the middle of it");
	assert.deepEqual(
		r.gaps.map((g) => [g.reason, g.last_error?.class]),
		[["temporary_unavailable", "first_history_incomplete"]],
	);
	assert.ok(w.reads() < 20, "it stops waiting for a phone that is not sending");
});

test("a browser linked earlier whose note never says done still asks the phone", async () => {
	const w = world({ parts: 30, sends: 6 });
	const r = await run(w.stores, false);
	assert.equal(r.messages, 6);
	assert.equal(w.asked(), 1);
	assert.equal(r.gaps[0]?.last_error?.class, "history_not_offered");
	assert.ok(w.reads() < 20);
});

for (const state of [null, "NOT_INCLUDED_IN_HIST_SYNC"])
	test(`a chat in state ${String(state)} is not called whole after a history that stopped`, async () => {
		const w = world({ parts: 30, sends: 6, state });
		const r = await run(w.stores, false);
		assert.deepEqual(
			r.gaps.map((g) => g.last_error?.class),
			["first_history_incomplete"],
		);
	});

test("a browser linked long ago without a note about its first history is not held up", async () => {
	const w = world({ parts: 1, sends: 0, started: false });
	const r = await run(w.stores, false);
	assert.deepEqual(r.progress, []);
	assert.equal(r.messages, 1);
});

test("the page's note is read as not started, arriving, done or not known", () => {
	assert.equal(syncScript({ status: undefined })?.history, "not_started");
	assert.equal(
		syncScript({ status: { initialCompleted: true } })?.history,
		"arriving",
	);
	assert.equal(
		syncScript({ status: { recentCompleted: true } })?.history,
		"done",
	);
	assert.equal(
		syncScript({ status: { fullCompleted: true } })?.history,
		"done",
	);
	const unknown = syncScript({ status: null, noModule: true });
	assert.equal(unknown?.history, null);
	assert.equal(unknown?.mode, "MAIN");
});

test("a switch that is off because the phone has not said yet is told apart from one that is off", async () => {
	const ask = (received: boolean | null) =>
		sendHistorySyncOnDemand(
			{
				evaluate: async (script: string) =>
					vm.runInNewContext(script, {
						window: {
							require: (name: string) => {
								if (name === "WAWebSyncGatingUtils")
									return { isHistorySyncOnDemandEnabled: () => false };
								if (name === "WAWebPrimaryFeaturesModel" && received !== null)
									return {
										PrimaryFeatures: { hasReceivedFeatures: () => received },
									};
								throw new Error(`no module ${name}`);
							},
						},
					}),
			} as Parameters<typeof sendHistorySyncOnDemand>[0],
			CHAT_ID,
		);
	const reason = async (received: boolean | null) =>
		((await ask(received)) as { reason?: string }).reason;
	assert.equal(await reason(false), "history_sync_on_demand_not_announced");
	assert.equal(await reason(true), "history_sync_on_demand_disabled");
	assert.equal(await reason(null), "history_sync_on_demand_disabled");
});
