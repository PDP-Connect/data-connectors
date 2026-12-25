// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { collectTikTok, type TikTokPage } from "./index.ts";

const ACCOUNT = "/passport/account/info/v2/";
const LIKES = "/api/favorite/item_list/";
const FAVORITES = "/api/user/collect/item_list/";
const COLLECTIONS = "/api/user/collection_list/";
const ITEMS = "/api/collection/item_list/";
const REQUEST = /session\.get\(("[^"]+"), (\{.*?\}), \d+\)/s;
const STREAMS = [
	"videos",
	"profile",
	"favorite_collections",
	"collection_items",
	"following",
	"followers",
	"likes",
	"favorites",
];
const video = {
	id: "123",
	createTime: 1_700_000_000,
	author: { id: "101" },
	authorStats: {
		followerCount: 0,
		followingCount: 0,
		heartCount: 0,
		videoCount: 1,
	},
};

function response(path: string): unknown {
	switch (path) {
		case ACCOUNT:
			return { data: { user_id_str: "101", sec_user_id: "synthetic-owner" } };
		case "/api/user/settings/":
			return { settings: {} };
		case COLLECTIONS:
			return {
				hasMore: false,
				collectionList: [{ collectionId: "301", name: "Sample", total: "1" }],
			};
		case "/api/user/list/":
			return { hasMore: false, userList: [{ user: { id: "401" } }] };
		default:
			return { hasMore: false, itemList: [video] };
	}
}

async function collectWithFailure(
	failingPath: string,
	status: number,
	html = false,
) {
	const calls: string[] = [];
	const watch = watchConnectorRun();
	const messages: EmittedMessage[] = [];
	const records: { stream: string; data: RecordData }[] = [];
	const page: TikTokPage = {
		evaluate: async (expression) => {
			const pathText = REQUEST.exec(expression)?.[1];
			if (!pathText) return { client: true, copied: { [ITEMS]: true } };
			const path = JSON.parse(pathText) as string;
			calls.push(path);
			const fails = path === failingPath;
			return {
				kind: "response",
				status: fails ? status : 200,
				html: fails && html,
				empty: false,
				json: fails ? { message: "synthetic failure" } : response(path),
				signed: true,
				transport: "fetch",
				retryAfterSeconds: null,
			};
		},
		goto: async () => assert.fail("fixture must not navigate"),
	};
	await collectTikTok(
		{
			collectionMode: "incremental",
			emit: async (m) => {
				watch(m);
				messages.push(m);
			},
			emitRecord: async (stream, data) => {
				records.push({ stream, data });
				watch({ type: "RECORD", stream, data } as EmittedMessage);
			},
			page,
			requested: new Map(STREAMS.map((name) => [name, { name }])),
			state: {},
		},
		{ delay: async () => {}, random: () => 0 },
	);
	return {
		calls,
		recordStreams: records.map(({ stream }) => stream),
		stateStreams: messages.flatMap((m) =>
			m.type === "STATE" ? [m.stream] : [],
		),
		skips: messages.filter((m) => m.type === "SKIP_RESULT"),
	};
}

test("TikTok JSON 5xx skips likes but still saves favorites and unrelated streams", async () => {
	const h = await collectWithFailure(LIKES, 503);
	assert.ok(h.calls.includes(FAVORITES));
	assert.deepEqual(
		h.skips.map((m) => [m.stream, m.recovery_hint]),
		[["likes", { action: "retry_by_runtime", retryable: true }]],
	);
	const expected = STREAMS.filter((stream) => stream !== "likes").sort();
	assert.deepEqual(h.recordStreams.sort(), expected);
	assert.deepEqual(h.stateStreams.sort(), expected);
});

test("TikTok collection items JSON 5xx preserves the completed parent stream", async () => {
	const h = await collectWithFailure(ITEMS, 503);
	assert.deepEqual(
		h.skips.map((m) => m.stream),
		["collection_items"],
	);
	assert.ok(h.recordStreams.includes("favorite_collections"));
	assert.ok(h.stateStreams.includes("favorite_collections"));
	assert.ok(h.recordStreams.includes("favorites"));
	assert.ok(!h.stateStreams.includes("collection_items"));
});

test("TikTok collection inventory JSON 5xx fails both dependent streams only", async () => {
	const h = await collectWithFailure(COLLECTIONS, 503);
	assert.deepEqual(
		h.skips.map((m) => m.stream),
		["favorite_collections", "collection_items"],
	);
	assert.ok(!h.calls.includes(ITEMS));
	assert.ok(h.recordStreams.includes("favorites"));
	assert.ok(!h.stateStreams.includes("favorite_collections"));
	assert.ok(!h.stateStreams.includes("collection_items"));
});

for (const [label, status, html] of [
	["rate limit", 429, false],
	["challenge", 503, true],
] as const) {
	test(`TikTok ${label} still stops the run before favorites`, async () => {
		const h = await collectWithFailure(LIKES, status, html);
		assert.ok(!h.calls.includes(FAVORITES));
		assert.deepEqual(
			h.skips.map((m) => m.stream),
			["likes", "favorites"],
		);
		assert.ok(h.stateStreams.includes("profile"));
		assert.ok(!h.stateStreams.includes("likes"));
		assert.ok(!h.stateStreams.includes("favorites"));
	});
}

test("TikTok shared account JSON 5xx still stops all streams", async () => {
	const h = await collectWithFailure(ACCOUNT, 503);
	assert.deepEqual(h.calls, [ACCOUNT]);
	assert.deepEqual(h.recordStreams, []);
	assert.deepEqual(h.stateStreams, []);
	assert.deepEqual(
		h.skips.map((m) => m.stream),
		STREAMS,
	);
});
