// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { RecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	NO_DETAIL_WAITS,
	readConversationDetail,
} from "../chatgpt/__fixtures__/empty-conversation-details.ts";
import {
	runConversationsAndMessagesStreams,
	runCustomGptsStream,
	runCustomInstructionsStream,
	runMemoriesStream,
	runSharedConversationsStream,
	type StreamDeps,
} from "../chatgpt/index.ts";

export async function driveChatGpt(recording: RecordingEmit): Promise<void> {
	const conversation = {
		id: "fixture-thread",
		title: "Fixture thread",
		create_time: 1_700_000_000,
		update_time: 1_700_000_001,
	};
	const paths = new Map<string, Record<string, unknown>>([
		[
			"/memories?include_memory_entries=true",
			{ memories: [{ id: "fixture-memory", content: "Fixture note" }] },
		],
		[
			"/gizmos/mine?limit=100",
			{
				items: [
					{
						info: { id: "g-fixture", display: { name: "Fixture GPT" } },
						list: {},
					},
				],
			},
		],
		[
			"/user_system_messages",
			{ about_user_message: "Fixture instructions", enabled: true },
		],
		[
			"/shared_conversations?offset=0&limit=100&order=created",
			{
				items: [
					{
						share_id: "fixture-share",
						conversation_id: conversation.id,
						title: conversation.title,
						create_time: conversation.create_time,
					},
				],
			},
		],
	]);
	const expectedIds = {
		conversations: conversation.id,
		messages: "fixture-thread:fixture-thread-m0",
		memories: "fixture-memory",
		custom_gpts: "g-fixture",
		custom_instructions: "user_custom_instructions",
		shared_conversations: "fixture-share",
	};
	const deps: StreamDeps = {
		...recording,
		api: {
			auth: () => Promise.reject(new Error("Unexpected authentication")),
			fetch: async (path) => {
				const url = new URL(path, "https://chatgpt.example");
				if (url.pathname === "/conversations") {
					return {
						status: 200,
						json: {
							items:
								url.searchParams.get("offset") === "0" ? [conversation] : [],
							total: 1,
						},
					};
				}
				if (url.pathname === "/conversations/search") {
					return {
						status: 200,
						json: {
							items:
								url.searchParams.get("cursor") === "0" ? [conversation] : [],
							total: 1,
							has_more: false,
							next_cursor: null,
						},
					};
				}
				if (path === "/conversation/fixture-thread")
					return readConversationDetail(path);
				const json = paths.get(path);
				assert.ok(json, `Unexpected ChatGPT request: ${path}`);
				return { status: 200, json };
			},
		},
		progress: async () => {},
		sleep: async () => {},
		requested: new Map(
			Object.keys(expectedIds).map((name) => [name, { name }]),
		),
	};
	await runMemoriesStream(deps);
	await runCustomGptsStream(deps);
	await runCustomInstructionsStream(deps);
	await runSharedConversationsStream(deps);
	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);
	// A zero/zero coverage packet cannot satisfy this populated fixture.
	for (const [stream, id] of Object.entries(expectedIds)) {
		assert.deepEqual(
			recording.emitted
				.filter((r) => r.stream === stream)
				.map((r) => r.data.id),
			[id],
			stream,
		);
	}
}
