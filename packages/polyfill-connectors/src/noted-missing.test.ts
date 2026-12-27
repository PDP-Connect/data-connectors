// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	desktop,
	HOSTS,
	phone,
	type SyncRun,
} from "../../../connectors/_conformance/host-model/hosts.ts";
import { type ItemNotRead, itemNotRead } from "./connector-runtime.ts";
import { notedMissing } from "./noted-missing.ts";

const say = (ctx: Parameters<typeof notedMissing>[0]["ctx"]): SyncRun => ({
	messages: [
		{ type: "STATE", stream: "items", cursor: { at: 9, unread: ["4"] } },
		...notedMissing({
			ctx,
			stream: "items",
			reason: "example_items_deferred",
			message: "1 item could not be read. The next sync asks for it again.",
			considered: 5,
			covered: 4,
			notedInState: true,
		}),
	],
	done: { status: "succeeded", threw: false },
	fullRefresh: ctx.replacesLists ?? false,
	knownGaps: [],
	manifest: [{ name: "items" }],
	requested: new Map([["items", { name: "items" }]]),
	withheldAtOrAfterUntil: new Set(),
});

for (const host of HOSTS)
	test(`one missing item does not hold the position: ${host.name}`, () => {
		const run = say(host === phone ? {} : { collectionMode: "incremental" });
		assert.deepEqual(host.decide(run).positions, ["items"]);
	});

test("an app that replaces lists keeps the missing item after a full refresh", () => {
	const run = say({ collectionMode: "full_refresh", replacesLists: true });
	assert.deepEqual(desktop.decide(run).replaced, []);
});

test("itemNotRead for an item in the position: a gap where the host stores it, else no plain skip", () => {
	const item: ItemNotRead = {
		message: "1 item could not be read.",
		noted: "example_items_deferred",
		otherwise: { reason: "example_unreadable" },
		reason: "temporary_unavailable",
		recordKey: "4",
		stream: "items",
	};
	const none = new Set<string>();
	const said = (
		...rest: [ReadonlySet<string>, Parameters<typeof itemNotRead>[2]?]
	) => {
		const message = itemNotRead(item, ...rest);
		return "reason" in message ? message.reason : message.type;
	};
	assert.equal(
		said(new Set(["temporary_unavailable"])),
		"temporary_unavailable",
	);
	assert.equal(said(none, { collectionMode: "incremental" }), "PROGRESS");
	assert.equal(said(none), "example_items_deferred", "the phone");
	assert.equal(
		said(none, { collectionMode: "full_refresh", replacesLists: true }),
		"example_unreadable",
	);
});
