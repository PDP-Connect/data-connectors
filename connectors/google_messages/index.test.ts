// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The whole connector over a made-up site, relay and phone: from the page's
 * stored pairing to stored records and files.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import {
	consentTimeFieldResolver,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { STREAMS } from "./collect.ts";
import {
	createFakeMessagesWeb,
	type FakeConversation,
	type FakeMessagesWeb,
} from "./fake-messages-web.ts";
import { CONNECTOR_CONFIG, collectWithPhone } from "./index.ts";
import { memoryStore } from "./memory-phone.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const T = Date.UTC(2024, 0, 1);
const PHOTO = new TextEncoder().encode("a made-up photo");
const me = { rowId: "1", address: "+15555550100", isMe: true };
const ana = {
	rowId: "2",
	address: "+15555550101",
	firstName: "Ana",
	fullName: "Ana Example",
};

const conversations = (): FakeConversation[] => [
	{
		rowId: "7",
		participants: [me, ana],
		messages: [
			{ rowId: "70", timeMs: T, senderRowId: "2", text: "hello" },
			{
				rowId: "71",
				timeMs: T + 1000,
				senderRowId: "1",
				status: 11,
				replyToRowId: "70",
				reactions: [{ emoji: "👍", participantRowIds: ["2"] }],
				text: "hi",
			},
			{
				rowId: "72",
				timeMs: T + 2000,
				senderRowId: "2",
				transport: 2,
				files: [{ partRowId: "p1", bytes: PHOTO, filename: "photo.jpg" }],
			},
		],
	},
	{
		rowId: "8",
		folder: "archive",
		participants: [me, ana],
		otherAddress: "22000",
		messages: [{ rowId: "80", timeMs: T + 3000, text: "a code" }],
	},
];

const fakes: FakeMessagesWeb[] = [];
afterEach(() => {
	for (const fake of fakes.splice(0)) fake.settle();
});

async function sync(fake: FakeMessagesWeb, host: Host) {
	const files = memoryStore();
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: [...STREAMS],
			validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
			collect: (ctx) =>
				collectWithPhone(
					{ ...ctx, page: fake.page as never },
					{
						phoneOptions: fake.phoneOptions,
						upload: files.upload,
						maxFileBytes: 1000,
					},
				),
		},
		{ gaps: new Map(), positions: {} },
	);
	const rows = new Map<string, RecordData[]>();
	for (const message of run.messages)
		if (message.type === "RECORD")
			rows.set(message.stream, [
				...(rows.get(message.stream) ?? []),
				message.data,
			]);
	return { run, rows, files };
}

test("a sync reads everything through the page and sends nothing", async () => {
	const fake = createFakeMessagesWeb({
		conversations: conversations(),
		messagePageSize: 2,
	});
	fakes.push(fake);
	const { run, rows, files } = await sync(fake, HOSTS[0] as Host);
	assert.equal(run.error, undefined);
	assert.equal(run.done.status, "succeeded");
	assert.equal(rows.get("conversations")?.length, 2);
	assert.equal(rows.get("participants")?.length, 2);
	assert.equal(rows.get("account_profile")?.length, 1);
	const messages = rows.get("messages") ?? [];
	assert.deepEqual(messages.map((one) => one.text).sort(), [
		"a code",
		"hello",
		"hi",
		null,
	]);
	const hi = messages.find((one) => one.text === "hi");
	const hello = messages.find((one) => one.text === "hello");
	assert.equal(hi?.reply_to_id, hello?.id);
	assert.deepEqual(hi?.reactions, [{ emoji: "👍", sender_ids: [ana.address] }]);
	const [photo] = rows.get("attachments") ?? [];
	assert.equal(photo?.hydration_status, "hydrated");
	assert.deepEqual(
		[...files.files.values()],
		[new TextDecoder().decode(PHOTO)],
	);
	assert.deepEqual(
		[...new Set(fake.requests.map((one) => one.action))].sort(),
		["list_conversations", "list_messages", "original", "session_start"],
	);
});

test("a phone that does not answer is said to the person", async () => {
	const fake = createFakeMessagesWeb({ conversations: conversations() });
	fakes.push(fake);
	fake.fail("timeout", { action: "list_conversations", times: Infinity });
	const { run } = await sync(fake, HOSTS[0] as Host);
	assert.equal(run.error, undefined);
	assert.ok(
		run.messages.some(
			(m) => m.type === "SKIP_RESULT" && m.reason === "phone_not_answering",
		),
	);
});

test("an unpaired browser is an auth failure", async () => {
	const fake = createFakeMessagesWeb({ conversations: conversations() });
	fakes.push(fake);
	fake.unpair();
	const { run } = await sync(fake, HOSTS[0] as Host);
	assert.equal(run.done.status, "failed");
	assert.match(run.error ?? "", /no longer signed in and paired/);
});

test("the runtime is told to sign in through the browser", () => {
	assert.equal(CONNECTOR_CONFIG.name, "google_messages");
	assert.equal(CONNECTOR_CONFIG.probeSessionIsAuthoritative, true);
});

test("a conversation can be read as a chat: its messages name their conversation, sender and words", () => {
	const messages = MANIFEST.streams.find((one) => one.name === "messages") as
		| {
				relationships: { cardinality: string; foreign_key: string }[];
				schema: { properties: Record<string, { x_pdpp_role?: string }> };
		  }
		| undefined;
	const roleOf = (field: string) =>
		messages?.schema.properties[field]?.x_pdpp_role;
	assert.ok(
		messages?.relationships.some(
			(one) =>
				one.cardinality === "has_one" && one.foreign_key === "conversation_id",
		),
	);
	assert.equal(roleOf("sender_name"), "actor");
	assert.equal(roleOf("text"), "primary-title");
	assert.equal(roleOf("sent_at"), "event-time");
});
