// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildPageshim } from "./build.mjs";
import {
	projectChatGptExport,
	syntheticChatGptExport,
} from "./chatgpt-replay.mjs";
import {
	chatGptProgressScenarios,
	runChatGptProgressScenario,
} from "./fixtures/chatgpt-progress.mjs";
import { createChatGptReplayFixtures } from "./fixtures/chatgpt-replay.mjs";
import { runHarness } from "./harness.mjs";

const out = join(process.cwd(), ".scratch", "pageshim-chatgpt-replay-test");
mkdirSync(out, { recursive: true });
// Keep a failed run's bundle for debugging; remove it after a passing run.
process.on("exit", (code) => {
	if (code === 0) rmSync(out, { recursive: true, force: true });
});

test("chatgpt: PageShim counts selected details in completion order", {
	timeout: 45_000,
}, async () => {
	const built = await buildPageshim({
		connector: "chatgpt",
		entryPoint: new URL(
			"./test-fixtures/chatgpt-progress-entry.ts",
			import.meta.url,
		).pathname,
		outfile: join(out, "chatgpt-progress.js"),
	});
	const syncPackets = (scenario) =>
		scenario.packets.filter(({ message }) => message.startsWith("Synced "));
	const concurrent = await runChatGptProgressScenario(
		built.outfile,
		chatGptProgressScenarios.outOfOrder,
	);
	assert.deepEqual([...new Set(concurrent.detailRequests)].sort(), [
		"conv-0",
		"conv-1",
		"conv-2",
	]);
	assert.equal(
		concurrent.inventory.at(-1),
		"conv-2",
		"the held detail was last in the provider queue",
	);
	assert.equal(
		concurrent.completedIds[0],
		"conv-2",
		"the last queued detail must be first to finish",
	);
	assert.deepEqual([...concurrent.emittedConversationIds].sort(), [
		"conv-0",
		"conv-1",
		"conv-2",
	]);
	assert.deepEqual([...concurrent.emittedMessageConversationIds].sort(), [
		"conv-0",
		"conv-1",
		"conv-2",
	]);
	const first = concurrent.packets.findIndex(({ message }) =>
		message.startsWith("Synced "),
	);
	assert.deepEqual(concurrent.packetObservations[first].detailIds, ["conv-2"]);
	assert.ok(
		concurrent.packetObservations.every(
			({ packetIndex, detailIds }) =>
				detailIds.length > 0 || !(concurrent.packets[packetIndex].count > 0),
		),
		"the initial list must not report completed reads",
	);
	assert.deepEqual(
		syncPackets(concurrent).map(({ message }) => message),
		["Synced 1 / 3 conversations", "Synced 3 / 3 conversations"],
	);
	for (const name of [
		"replacement",
		"capped",
		"partial",
		"mismatched",
		"restricted",
		"failedDetail",
	]) {
		const scenario = await runChatGptProgressScenario(
			built.outfile,
			chatGptProgressScenarios[name],
		);
		const expected = {
			replacement: ["Synced 1 / 1 conversations"],
			capped: ["Synced 1 / 3 conversations"],
			partial: ["Synced 1 conversation", "Synced 3 conversations"],
			mismatched: ["Synced 1 conversation", "Synced 3 conversations"],
			restricted: ["Synced 1 conversation", "Synced 2 conversations"],
			failedDetail: ["Synced 1 / 3 conversations"],
		};
		assert.deepEqual(
			syncPackets(scenario).map(({ message }) => message),
			expected[name],
			name,
		);
		if (["partial", "mismatched", "restricted"].includes(name)) {
			assert.ok(
				scenario.packets.every(
					({ message, total }) =>
						!/(?:^|\s)\d+\s+(?:of|\/)\s+\d+/.test(message) &&
						total === undefined,
				),
				`${name} leaks a denominator through a sibling progress message`,
			);
		}
		if (name === "restricted") {
			assert.deepEqual(
				scenario.detailRequests,
				["conv-1", "conv-2"],
				"conversation-only date grant must restrict provider detail requests",
			);
			assert.deepEqual(scenario.emittedConversationIds, ["conv-1", "conv-2"]);
		}
		if (name === "capped") {
			assert.deepEqual(scenario.completedIds, ["conv-0"]);
			assert.ok(
				scenario.packets.some(({ message }) =>
					message.startsWith("Reached the limit for this run"),
				),
			);
		}
		if (name === "failedDetail") {
			assert.deepEqual(scenario.completedIds, ["conv-2"]);
			assert.equal(syncPackets(scenario)[0].stream, "conversations");
		}
	}
	const unsupported = await runChatGptProgressScenario(
		built.outfile,
		chatGptProgressScenarios.unsupportedResource,
	);
	assert.deepEqual(unsupported.completedIds, []);
	assert.deepEqual(unsupported.packets, []);
	assert.match(JSON.stringify(unsupported.errors), /scope_not_supported/);
});

test("ChatGPT reconciles conversation dates before requesting details for a grant", async () => {
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-range.js"),
	});
	// The first two rows have evidence from only one listing. Two other rows
	// disagree across the boundary and two have no usable date from either.
	for (const timeRange of [
		{ since: "2026-01-01T00:00:00Z" },
		{ until: "2026-02-01T00:00:00Z" },
	]) {
		const inside = "2026-01-12T00:00:00Z";
		const outside = timeRange.since ? "2025-12-31T00:00:00Z" : timeRange.until;
		const dates = [
			[inside, null, inside],
			[null, inside, inside],
			[null, null, inside],
			[outside, outside, inside],
			[inside, inside, outside],
			[outside, inside, inside],
			[inside, outside, inside],
			["malformed", null, inside],
		];
		const run = await runChatGptProgressScenario(built.outfile, {
			size: dates.length,
			dates,
			scopes: [{ name: "chatgpt.conversations", time_range: timeRange }],
		});
		assert.deepEqual([...new Set(run.detailRequests)].sort(), [
			"conv-0",
			"conv-1",
			"conv-4",
		]);
		assert.deepEqual(run.emittedConversationIds.sort(), ["conv-0", "conv-1"]);
		assert.ok(
			run.errors.some(
				({ scope, errorClass }) =>
					scope === "chatgpt.conversations" && errorClass === "partial",
			),
		);
		assert.deepEqual(
			run.packets
				.filter(({ message }) => message.startsWith("Synced "))
				.map(({ count }) => count),
			[1, 2],
		);
	}
});

test("a message grant with no selected records reports no completed reads", async () => {
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-empty-range.js"),
	});
	const run = await runChatGptProgressScenario(built.outfile, {
		size: 3,
		scopes: [
			{
				name: "chatgpt.messages",
				time_range: { until: "2020-01-01T00:00:00Z" },
			},
		],
	});
	assert.deepEqual([...new Set(run.detailRequests)].sort(), [
		"conv-0",
		"conv-1",
		"conv-2",
	]);
	assert.deepEqual(run.emittedMessageConversationIds, []);
	assert.deepEqual(run.errors, []);
	assert.deepEqual(
		run.packets.filter(({ count, total }) => count > 0 || total !== undefined),
		[],
	);
});

test("reverse-projects retained ChatGPT records into list pages and details", () => {
	const projected = projectChatGptExport({
		"chatgpt.conversations": {
			conversations: [
				{
					id: "conv-a",
					title: "safe synthetic title",
					create_time: "2025-01-01T00:00:00.000Z",
					update_time: "2025-01-01T00:01:00.000Z",
					current_node: "msg-b",
					message_count_on_current_branch: 2,
				},
			],
		},
		"chatgpt.messages": {
			messages: [
				{
					id: "msg-a",
					conversation_id: "conv-a",
					parent_id: null,
					children_ids: ["msg-b"],
					role: "user",
					content: "safe synthetic message",
					content_type: "text",
					create_time: "2025-01-01T00:00:00.000Z",
					on_current_branch: true,
				},
				{
					id: "msg-b",
					conversation_id: "conv-a",
					parent_id: "msg-a",
					children_ids: [],
					role: "assistant",
					content: "safe synthetic reply",
					content_type: "text",
					create_time: "2025-01-01T00:01:00.000Z",
					on_current_branch: true,
				},
			],
		},
	});

	assert.deepEqual(projected.listPage(0).items[0], {
		id: "conv-a",
		title: "safe synthetic title",
		create_time: 1735689600,
		update_time: 1735689660,
		is_archived: null,
		is_starred: null,
		workspace_id: null,
		current_node: "msg-b",
		gizmo_id: null,
		message_count_on_current_branch: 2,
	});
	assert.deepEqual(projected.detail("conv-a").mapping, {
		"msg-a": {
			id: "msg-a",
			parent: null,
			children: ["msg-b"],
			message: {
				id: "msg-a",
				author: { role: "user" },
				content: { content_type: "text", parts: ["safe synthetic message"] },
				create_time: 1735689600,
				metadata: {
					model_slug: null,
					finish_details: null,
					citations: [],
					tool_calls: [],
					attachments: [],
				},
			},
		},
		"msg-b": {
			id: "msg-b",
			parent: "msg-a",
			children: [],
			message: {
				id: "msg-b",
				author: { role: "assistant" },
				content: { content_type: "text", parts: ["safe synthetic reply"] },
				create_time: 1735689660,
				metadata: {
					model_slug: null,
					finish_details: null,
					citations: [],
					tool_calls: [],
					attachments: [],
				},
			},
		},
	});
	assert.equal(projected.stats.conversations, 1);
	assert.equal(projected.stats.messages, 2);
});

test("reverse-projects ChatGPT 0.3.0 record ids and links back to node ids", () => {
	const message = (node, parent, children, role) => ({
		id: `conv-a:${node}`,
		node_id: node,
		conversation_id: "conv-a",
		parent_id: parent === null ? null : `conv-a:${parent}`,
		children_ids: children.map((child) => `conv-a:${child}`),
		role,
		content: `safe synthetic ${node}`,
		content_type: "text",
		create_time: "2025-01-01T00:00:00.000Z",
		on_current_branch: true,
	});
	const projected = projectChatGptExport({
		"chatgpt.conversations": {
			conversations: [
				{
					id: "conv-a",
					title: "safe synthetic title",
					create_time: "2025-01-01T00:00:00.000Z",
					update_time: "2025-01-01T00:01:00.000Z",
					current_node: "msg-b",
					message_count_on_current_branch: 2,
				},
			],
		},
		"chatgpt.messages": {
			messages: [
				message("msg-a", null, ["msg-b"], "user"),
				message("msg-b", "msg-a", [], "assistant"),
			],
		},
	});
	const mapping = projected.detail("conv-a").mapping;
	assert.deepEqual(Object.keys(mapping), ["msg-a", "msg-b"]);
	assert.deepEqual(
		[mapping["msg-b"].id, mapping["msg-b"].message.id, mapping["msg-b"].parent],
		["msg-b", "msg-b", "msg-a"],
	);
	assert.deepEqual(mapping["msg-a"].children, ["msg-b"]);
	assert.equal(projected.listPage(0).items[0].current_node, "msg-b");
});

test("reverse-projects typed ChatGPT bodies, retained object parts, and escaped strings", () => {
	const assetRecord = {
		content_type: "image_asset_pointer",
		asset_pointer: "file-service://image-1",
		details: { caption: "asset\\u0000caption" },
	};
	const asset = {
		...assetRecord,
		details: { caption: "asset\u0000caption" },
	};
	const transcriptRecord = {
		content_type: "audio_transcription",
		text: "heard\\u0000text",
	};
	const transcript = { ...transcriptRecord, text: "heard\u0000text" };
	const projected = projectChatGptExport({
		"chatgpt.conversations": {
			conversations: [
				{ id: "conv-mixed", title: "mixed", current_node: "m1" },
				{ id: "conv-objects", title: "objects", current_node: "o1" },
			],
		},
		"chatgpt.messages": {
			messages: [
				{
					id: "conv-mixed:m1",
					node_id: "m1",
					conversation_id: "conv-mixed",
					parent_id: null,
					children_ids: [],
					role: "user",
					content: "lead\\u0000text\\u005Cliteral",
					content_type: "multimodal_text",
					non_string_parts: [
						{ index: 1, part: assetRecord },
						{ index: 2, part: transcriptRecord },
					],
				},
				{
					id: "conv-objects:o1",
					node_id: "o1",
					conversation_id: "conv-objects",
					parent_id: null,
					children_ids: [],
					role: "user",
					content: null,
					content_type: "text",
					non_string_parts: [{ index: 0, part: assetRecord }],
				},
			],
		},
	});
	const mixed = projected.detail("conv-mixed").mapping.m1.message.content;
	assert.equal(mixed.content_type, "multimodal_text");
	assert.deepEqual(mixed.parts, ["lead\u0000text\\literal", asset, transcript]);
	const objectsOnly =
		projected.detail("conv-objects").mapping.o1.message.content;
	assert.equal(objectsOnly.content_type, "text");
	assert.deepEqual(objectsOnly.parts, [asset]);
});

// Bridge budget for a full-size run of the real ChatGPT PageShim bundle.
// Before #340 this shape cost one `setData` per record and per comma and one
// `setProgress` per conversation: 8,409 `setData` and 630 `setProgress` calls
// here (about 135,000 `setData` calls on a real 2,042 conversation account),
// against 20 and 55 now. The ceilings sit well above today's counts and far
// below the old ones, so ordinary change passes and a per-record bridge call
// fails.
test("chatgpt: a 600-conversation replay keeps bridge calls bounded", {
	timeout: 300_000,
}, async () => {
	const conversations = 600;
	const messagesPerConversation = 6;
	const projected = projectChatGptExport(
		syntheticChatGptExport({ conversations, messagesPerConversation }),
	);
	const fixtures = createChatGptReplayFixtures(projected);
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-replay.js"),
	});
	const run = await runHarness({
		bundle: built.outfile,
		fixtures,
		scopes: ["chatgpt.conversations", "chatgpt.messages"],
		resultStreaming: true,
		env: {
			PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "0",
			PDPP_CHATGPT_PACING_MIN_INTERVAL_MS: "0",
		},
	});
	assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
	assert.equal(run.streamResult.completed, true);
	assert.equal(
		run.streamDone.exportSummary.details.conversations,
		conversations,
	);
	assert.equal(
		run.streamDone.exportSummary.details.messages,
		conversations * messagesPerConversation,
	);
	// Detail reads go through the batch endpoint, 10 IDs at a time.
	assert.ok(fixtures.requests.batch >= conversations / 10);
	assert.equal(fixtures.requests.detail, 0);
	assert.ok(
		run.streamResult.messageCount < 100,
		`result stream messages: ${run.streamResult.messageCount}`,
	);
	assert.ok(
		(run.calls.setData ?? 0) < 150,
		`setData calls: ${run.calls.setData}`,
	);
	assert.ok(
		(run.calls.setProgress ?? 0) < conversations / 5,
		`setProgress calls: ${run.calls.setProgress}`,
	);
	assert.ok(run.maxBridgePayloadUnits <= 256 * 1024);
});
