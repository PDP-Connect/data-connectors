// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { collect, type WhatsAppRunContext } from "./index.ts";

const groupId = "synthetic@g.us";
const contactId = "synthetic@c.us";
const t = 1_700_000_000;
const streams = ["chats", "messages", "groups", "contacts"];
const timings = {
	settleAttempts: 1,
	settleMs: 0,
	historyAttempts: 1,
	historyMs: 0,
};

for (const failed of ["groups", "contacts", null] as const) {
	test(`a malformed ${failed ?? "neither"} store does not discard independent WhatsApp streams`, async () => {
		const events: Array<{
			type: string;
			stream?: string;
			id?: unknown;
			retryable?: boolean | undefined;
		}> = [];
		let contactReads = 0;
		const page = {
			evaluate: async (script: string) => {
				if (script.includes("typeof window.require")) {
					return {
						require_function: true,
						chats: true,
						contacts: true,
						groups: true,
						find_messages: true,
						send_request: true,
					};
				}
				if (script.includes("WAWebStreamModel"))
					return { mode: "MAIN", resume_complete: true };
				if (script.includes("getModelsArray().map((c) =>")) {
					return [
						{
							id: groupId,
							t,
							history_state: "COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY",
						},
					];
				}
				if (script.includes("msgFindBefore")) {
					return {
						chat_id: groupId,
						status: 200,
						anchored: true,
						complete: true,
						stop: "short_page",
						memory: [
							{
								id: "synthetic-message",
								remote: groupId,
								t,
								type: "chat",
								body: "Fixture",
							},
						],
						messages: [],
					};
				}
				if (
					script.includes("WAWebGroupMetadataCollection.getModelsArray().map")
				) {
					return failed === "groups"
						? [{ id: groupId, participants: false }]
						: [{ id: groupId, participants: [{ id: contactId }] }];
				}
				if (script.includes("Contact.getModelsArray().filter")) {
					contactReads += 1;
					return failed === "contacts" ? [{ id: false }] : [{ id: contactId }];
				}
				return null;
			},
		};
		await collect(
			{
				requested: new Map(streams.map((name) => [name, { name }])),
				page: page as WhatsAppRunContext["page"],
				emit: async (event) => {
					events.push(event);
				},
				emitRecord: async (stream, record) => {
					events.push({ type: "RECORD", stream, id: record.id });
				},
				// PageShim translates this shared callback into SKIP_RESULT.
				reportStreamFailure: async (stream, _message, options) => {
					events.push({
						type: "SKIP_RESULT",
						stream,
						retryable: options?.retryable,
					});
				},
			},
			timings,
		);

		assert.equal(contactReads, failed === "groups" ? 0 : 1);
		const skips = events.filter((event) => event.type === "SKIP_RESULT");
		assert.deepEqual(
			skips,
			(failed === "groups"
				? ["groups", "contacts"]
				: failed === "contacts"
					? ["contacts"]
					: []
			).map((stream) => ({ type: "SKIP_RESULT", stream, retryable: true })),
		);
		const states = events.filter((event) => event.type === "STATE");
		assert.deepEqual(
			states.map((event) => event.stream),
			failed === "groups"
				? ["chats"]
				: failed === "contacts"
					? ["groups", "chats"]
					: ["groups", "contacts", "chats"],
		);
		const records = events.filter((event) => event.type === "RECORD");
		assert.equal(
			records.find((event) => event.stream === "chats")?.id,
			groupId,
		);
		assert.ok(
			records.some(
				(event) => event.stream === "messages" && typeof event.id === "string",
			),
		);
		const chatCheckpoint = events.findIndex(
			(event) => event.type === "STATE" && event.stream === "chats",
		);
		assert.ok(
			chatCheckpoint >
				events.findIndex((event) => event.type === "DETAIL_COVERAGE"),
		);
		assert.ok(
			events.some(
				(event) =>
					event.type === "DETAIL_COVERAGE" && event.stream === "messages",
			),
		);
		assert.equal(
			records.some((event) => event.stream === "groups"),
			failed !== "groups",
		);
		assert.equal(
			records.some((event) => event.stream === "contacts"),
			failed === null,
		);
	});
}
