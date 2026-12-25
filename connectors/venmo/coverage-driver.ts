// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import type { DriverResult } from "../_conformance/coverage-conformance-drivers.ts";
import {
	collectAllStreams,
	MAX_TRANSACTION_PAGES,
	type VenmoPageFetch,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { VenmoStory, VenmoUser } from "./types.ts";

const STREAMS = ["profile", "friends", "transactions"] as const;

// Deliberately synthetic numeric identifiers, no names, credentials or
// personal information. All responses stay inside this in-memory fixture.
const user = (id: string): VenmoUser => ({
	id,
	username: null,
	display_name: null,
});
const owner = user("1");
const story = (id: string): VenmoStory => ({
	id,
	date_created: "2026-01-01T00:00:00.000Z",
	payment: {
		action: "pay",
		id: null,
		amount: null,
		status: "settled",
		actor: owner,
		target: { user: user("2") },
	},
});

const response = (data: unknown) => ({
	status: 200,
	body: JSON.stringify({ data }),
});

async function runFixture(deferred: boolean): Promise<DriverResult> {
	const recording = makeRecordingEmit(validateRecord);
	const requested = new Map(
		(deferred ? (["transactions"] as const) : STREAMS).map((name) => [
			name,
			{ name },
		]),
	);
	const friends = new Map([
		["0", [user("2"), user("3")]],
		["2", [user("4")]],
		["3", []],
	]);
	const transactionPages: VenmoStory[][] = deferred
		? Array.from({ length: MAX_TRANSACTION_PAGES + 1 }, (_, i) => [
				story(String(10000 - i)),
			])
		: [[story("100"), story("99")], [story("98")], []];

	// Each next page is keyed to the preceding page's final ID. A wrong
	// continuation cannot advance the fixture or accidentally read an empty page.
	const transactionPagesByCursor = new Map<string, VenmoStory[]>();
	let before = "";
	for (const page of transactionPages) {
		transactionPagesByCursor.set(before, page);
		before = page.at(-1)?.id ?? "";
	}
	const friendOffsets: string[] = [];
	const transactionCursors: string[] = [];
	let profileReads = 0;
	const enumeratedCounts = { profile: 0, friends: 0, transactions: 0 };
	const fetchPath: VenmoPageFetch = async (path, query) => {
		switch (path) {
			case "/account":
				profileReads += 1;
				enumeratedCounts.profile += 1;
				return response({ user: owner });
			case `/users/${owner.id}/friends`: {
				const offset = query?.offset ?? "";
				const page = friends.get(offset);
				assert.ok(page, "unexpected synthetic friends offset");
				friendOffsets.push(offset);
				enumeratedCounts.friends += page.length;
				return response(page);
			}
			case `/stories/target-or-actor/${owner.id}`: {
				const cursor = query?.before_id ?? "";
				const page = transactionPagesByCursor.get(cursor);
				assert.ok(page, "unexpected synthetic transaction cursor");
				transactionCursors.push(cursor);
				enumeratedCounts.transactions += page.length;
				return response(page);
			}
			default:
				throw new Error("unexpected synthetic fixture request");
		}
	};

	const ctx: BrowserCollectContext = {
		...recording,
		assist: async () => {
			throw new Error("coverage fixture must not request assistance");
		},
		capture: null,
		collectionMode: "incremental",
		completeAssistance: async () => {},
		context: {} as BrowserCollectContext["context"],
		credentials: {},
		detailGaps: [],
		emittedAt: "2026-04-24T12:00:00.000Z",
		page: {} as BrowserCollectContext["page"],
		progress: async () => {},
		reportStreamFailure: async (stream) => {
			throw new Error(
				`unexpected stream failure in synthetic fixture: ${stream}`,
			);
		},
		requestDetailGapPage: async () => [],
		requested,
		scope: { streams: [...requested.values()] },
		sendInteraction: async () => {
			throw new Error("coverage fixture must not request interaction");
		},
		state: {},
	};
	await collectAllStreams(ctx, fetchPath, owner.id, null, async () => {});

	// The evidence oracle judges reported coverage; these independent fixture
	// expectations also require the actual pagination boundary to have been read.
	assert.equal(profileReads, deferred ? 0 : 1, "profile must be read once");
	assert.deepEqual(friendOffsets, deferred ? [] : ["0", "2", "3"]);
	assert.deepEqual(
		transactionCursors,
		[...transactionPagesByCursor.keys()].slice(
			0,
			deferred ? MAX_TRANSACTION_PAGES : transactionPages.length,
		),
		"transaction collection must read every expected page in order",
	);
	return {
		exercised: true,
		messages: recording.protocolMessages,
		emittedCounts: Object.fromEntries(
			STREAMS.map((stream) => [
				stream,
				recording.emitted.filter((record) => record.stream === stream).length,
			]),
		),
		enumeratedCounts,
		skippedRecords: recording.skipped.map(({ stream }) => ({ stream })),
	};
}

export function runCoverageDriver(): Promise<DriverResult> {
	return runFixture(false);
}

export function runDeferredCoverageDriver(): Promise<DriverResult> {
	return runFixture(true);
}
