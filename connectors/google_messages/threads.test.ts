// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Two conversations of the phone with one id, and twins of one millisecond. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryChat } from "./memory-phone.ts";
import { A, ago, B, msg, Run } from "./test-support.ts";
import { Pages, type Thread } from "./threads.ts";
import type { SourceMessage } from "./types.ts";

for (const [name, older, newer] of [
	["apart", [40, 39, 38], [12, 11, 10]],
	["overlapping", [14, 12, 10], [13, 11, 9]],
] as const)
	test(`two conversations of one address, ${name}, are one with all its people and messages`, async () => {
		const side = (days: readonly number[], tag: string): MemoryChat => ({
			address: A,
			messages: days.map((day) => msg(`${tag}${day}`, ago(day))),
		});
		const run = new Run([{ ...side(older, "o"), also: [B] }, side(newer, "n")]);
		run.phone.pageSize = 3;
		await run.sync();
		const [conversation, ...rest] = run.stored("conversations");
		assert.equal(rest.length, 0);
		assert.ok(
			(conversation?.participant_ids as string[] | undefined)?.includes(B),
		);
		assert.ok(run.stored("participants").some((one) => one.id === B));
		assert.equal(run.stored("messages").length, 6);
	});

test("twins that differ only in subject or file type keep their ids in any order", async () => {
	const twin = (extra: Partial<SourceMessage>): SourceMessage => ({
		files: [],
		link: null,
		reactions: [],
		replyToRowId: null,
		rowId: "1",
		sender: null,
		senderRowId: null,
		sentMs: 1000,
		status: 100,
		statusText: null,
		subject: null,
		text: "same",
		transport: 2,
		...extra,
	});
	const file = (contentType: string) => ({
		contentType,
		filename: "f",
		height: null,
		partRowId: null,
		sizeBytes: null,
		width: null,
	});
	const thread = {
		id: "c",
		rowIds: ["1"],
		participants: new Map(),
		conversation: { otherAddress: A },
	} as unknown as Thread;
	const idsOf = async (messages: SourceMessage[]) => {
		const pages = new Pages({
			listMessages: async () => ({ beforeMs: null, messages, unreadable: 0 }),
		});
		const page = await pages.read(thread, null);
		return new Map(page.messages.map((one) => [one.source, one.id]));
	};
	for (const [first, second] of [
		[twin({ subject: "a" }), twin({ subject: "b" })],
		[
			twin({ files: [file("image/gif")] }),
			twin({ files: [file("image/png")] }),
		],
	] as const) {
		const one = await idsOf([first, second]);
		const other = await idsOf([second, first]);
		assert.equal(one.get(first), other.get(first));
		assert.equal(one.get(second), other.get(second));
	}
});
