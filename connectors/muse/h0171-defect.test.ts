// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { collectMuseWith, type MuseCtx, type MuseGateway } from "./index.ts";

function fixtureContext(names: string[]) {
	const events: Array<Parameters<MuseCtx["emit"]>[0]> = [];
	const failures: string[] = [];
	const ctx: MuseCtx = {
		collectionMode: "incremental",
		detailGaps: [],
		state: {},
		requested: new Map(names.map((name) => [name, { name }])),
		emit: async (event) => {
			events.push(event);
		},
		emitRecord: async () => undefined,
		progress: async () => undefined,
		reportStreamFailure: async (stream) => {
			failures.push(stream);
		},
	};
	return { ctx, events, failures };
}

test("a repeated terminal chat page is recorded as a detail gap", async () => {
	const { ctx, events } = fixtureContext(["conversations", "messages"]);
	const row = {
		message_id: "fixture-message",
		occurred_at_ms: 1792608185077,
		seq: 1,
		role: "assistant",
		display_text: "fixture",
		display_text_ready: true,
	};
	let historyReads = 0;
	const gateway: MuseGateway = {
		async call(method, params) {
			if (method === "sessions.list") {
				return {
					sessions:
						params.view === "archived"
							? []
							: [
									{
										session_id: "fixture-chat",
										title: "Fixture",
										archived: false,
										created_at_ms: row.occurred_at_ms,
										updated_at_ms: row.occurred_at_ms,
									},
								],
					has_more: false,
				};
			}
			if (method === "chat.history") {
				historyReads += 1;
				return {
					chat_events: [row],
					transcript_revision: 31,
					has_more: params.before_seq == null,
				};
			}
			assert.fail(`unexpected RPC: ${method}`);
		},
	};
	await collectMuseWith(ctx, gateway);
	assert.equal(historyReads, 2);
	assert.ok(
		events.some(
			(event) => event.type === "DETAIL_GAP" && event.stream === "messages",
		),
	);
});

test("a repeated terminal library page cannot certify inventory", async () => {
	const { ctx, events, failures } = fixtureContext(["files"]);
	const gateway: MuseGateway = {
		async call(method, params) {
			assert.equal(method, "fs.library");
			return {
				entries: [{ path: "notes/one.md", name: "one.md" }],
				total: 1,
				has_more: params.offset === 0,
			};
		},
	};
	await collectMuseWith(ctx, gateway);
	assert.deepEqual(failures, ["files"]);
	assert.ok(
		!events.some((event) => event.type === "STATE" && event.stream === "files"),
	);
});
