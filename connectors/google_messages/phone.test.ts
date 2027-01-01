// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, test } from "node:test";
import {
	createFakeMessagesWeb,
	type FakeConversation,
	type FakeFile,
	type FakeMessagesWeb,
} from "./fake-messages-web.ts";
import { openPhone } from "./phone.ts";
import { QUIET_URL } from "./session.ts";
import { type Phone, PhoneFailure, type PhoneFailureReason } from "./types.ts";

const T = Date.UTC(2024, 0, 1);
const me = { rowId: "1", address: "+15555550100", isMe: true };
const ana = {
	rowId: "2",
	address: "+15555550101",
	firstName: "Ana",
	fullName: "Ana Example",
	formatted: "(555) 555-0101",
};

const conversation = (
	rowId: string,
	extra: Partial<FakeConversation> = {},
): FakeConversation => ({
	rowId,
	participants: [me, ana],
	messages: [
		{ rowId: `${rowId}0`, timeMs: T, senderRowId: "2", text: "hello" },
	],
	...extra,
});

const opened: { fake: FakeMessagesWeb; phone: Phone | undefined }[] = [];
afterEach(async () => {
	for (const { fake, phone } of opened.splice(0)) {
		await phone?.close();
		fake.settle();
	}
});

function web(options: Parameters<typeof createFakeMessagesWeb>[0] = {}) {
	const fake = createFakeMessagesWeb({
		conversations: [conversation("7")],
		...options,
	});
	opened.push({ fake, phone: undefined });
	return fake;
}

async function connect(fake = web()) {
	const phone = await openPhone(fake.page, fake.phoneOptions);
	opened.push({ fake, phone });
	return { fake, phone };
}

const failsWith = (reason: PhoneFailureReason) => (error: unknown) =>
	error instanceof PhoneFailure && error.reason === reason;

const count = (fake: FakeMessagesWeb, action: string) =>
	fake.requests.filter((each) => each.action === action).length;

async function bytesOf(pieces: AsyncIterable<Uint8Array>) {
	const all: Uint8Array[] = [];
	for await (const piece of pieces) all.push(piece);
	return { pieces: all.length, bytes: Buffer.concat(all) };
}

test("lists a folder across pages, in plain words, without loading the app", async () => {
	const { fake, phone } = await connect(
		web({
			conversationPageSize: 1,
			conversations: [
				conversation("7", {
					name: "Ana",
					pinned: true,
					unread: true,
					type: 2,
				}),
				conversation("8", {
					isGroup: true,
					groupId: "11111111-2222-4333-8444-555555555555",
					folder: "inbox",
				}),
				conversation("9", { folder: "archive" }),
				{ ...conversation("10"), broken: true },
			],
		}),
	);
	const inbox = await phone.listConversations("inbox");
	assert.equal(inbox.unreadable, 1);
	assert.deepEqual(inbox.conversations[0], {
		folder: "inbox",
		groupId: null,
		isGroup: false,
		lastMessageMs: T,
		latestMessageRowId: "70",
		name: "Ana",
		otherAddress: "+15555550101",
		participants: [
			{
				address: "+15555550100",
				formatted: null,
				isMe: true,
				name: null,
				rowId: "1",
			},
			{
				address: "+15555550101",
				formatted: "(555) 555-0101",
				isMe: false,
				name: "Ana Example",
				rowId: "2",
			},
		],
		pinned: true,
		rowId: "7",
		transport: "rcs",
		unread: true,
	});
	const group = inbox.conversations[1];
	assert.equal(group?.groupId, "11111111222243338444555555555555");
	assert.equal(group?.otherAddress, null);
	assert.equal(fake.page.url(), QUIET_URL);
	assert.equal(fake.appLoads, 0);
});

test("reads a page of messages with all its parts and goes on by time alone", async () => {
	const { fake, phone } = await connect(
		web({
			messagePageSize: 2,
			conversations: [
				conversation("7", {
					messages: [
						{
							rowId: "1",
							timeMs: T,
							senderRowId: "2",
							text: "first",
						},
						{ rowId: "2", timeMs: T + 1, broken: true },
						{
							rowId: "3",
							timeMs: T + 2,
							senderRowId: "2",
							status: 11,
							statusText: "Read",
							subject: "Subject",
							text: "look",
							transport: 4,
							replyToRowId: "1",
							link: { url: "https://example.com", title: "Example" },
							reactions: [{ emoji: "👍", participantRowIds: ["1"] }],
							files: [
								{
									partRowId: "p1",
									bytes: new Uint8Array(3),
									contentType: "image/jpeg",
									filename: "a.jpg",
									width: 4,
									height: 5,
								},
							],
						},
					],
				}),
			],
		}),
	);
	const newest = await phone.listMessages("7", null);
	assert.equal(newest.unreadable, 1);
	// The oldest entry's millisecond is left to the next page.
	assert.equal(newest.beforeMs, T + 2);
	assert.deepEqual(newest.messages, [
		{
			files: [
				{
					contentType: "image/jpeg",
					filename: "a.jpg",
					height: 5,
					partRowId: "p1",
					sizeBytes: 3,
					width: 4,
				},
			],
			link: {
				description: null,
				title: "Example",
				url: "https://example.com",
			},
			reactions: [{ emoji: "👍", participantRowIds: ["1"] }],
			replyToRowId: "1",
			rowId: "3",
			sender: {
				address: "+15555550101",
				formatted: "(555) 555-0101",
				isMe: false,
				name: "Ana Example",
				rowId: "2",
			},
			senderRowId: "2",
			sentMs: T + 2,
			status: 11,
			statusText: "Read",
			subject: "Subject",
			text: "look",
			transport: 4,
		},
	]);
	const older = await phone.listMessages("7", newest.beforeMs);
	assert.equal(older.beforeMs, null);
	assert.deepEqual(
		older.messages.map((each) => each.text),
		["first"],
	);
	assert.equal(fake.requests.at(-1)?.beforeMs, T + 2);
});

test("messages of one millisecond are never split over two pages", async () => {
	const at = [T + 5, T + 3, T + 3, T];
	const { phone } = await connect(
		web({
			messagePageSize: 2,
			conversations: [
				conversation("7", {
					messages: at.map((timeMs, index) => ({
						rowId: String(index),
						timeMs,
						senderRowId: "2",
						text: String(index),
					})),
				}),
			],
		}),
	);
	const pages: string[][] = [];
	let beforeMs: number | null = null;
	do {
		const page = await phone.listMessages("7", beforeMs);
		pages.push(page.messages.map((each) => String(each.text)));
		beforeMs = page.beforeMs;
	} while (beforeMs !== null);
	assert.deepEqual(pages, [["0"], ["1", "2"], ["3"]]);
});

test("an empty folder and a conversation without messages are answers", async () => {
	const { fake, phone } = await connect(
		web({ conversations: [conversation("7", { messages: [] })] }),
	);
	assert.deepEqual(await phone.listConversations("archive"), {
		conversations: [],
		unreadable: 0,
	});
	assert.deepEqual(await phone.listMessages("7", null), {
		beforeMs: null,
		messages: [],
		unreadable: 0,
	});
	assert.equal(count(fake, "list_conversations"), 1);
	assert.equal(count(fake, "list_messages"), 1);
});

test("asks ahead once for each file, so the fetch need not wait", async () => {
	const { fake, phone } = await connect(withFile({ bytes: new Uint8Array(3) }));
	await phone.prepareOriginals([{ messageRowId: "5", partRowId: "p" }]);
	assert.equal(count(fake, "original"), 1);
	const original = await phone.fetchOriginal("5", "p", 100);
	assert.equal(original.kind, "found");
	assert.deepEqual(fake.slept, []);
	fake.fail("timeout", { action: "original", times: Number.POSITIVE_INFINITY });
	await phone.prepareOriginals([{ messageRowId: "5", partRowId: "p" }]);
});

test("names the phone by a hash, the same in every sync", async () => {
	const first = await connect();
	const second = await connect();
	assert.match(first.phone.phoneId, /^[0-9a-f]{16}$/);
	assert.equal(second.phone.phoneId, first.phone.phoneId);
});

test("acknowledges answers and pushes, and takes no push for an answer", async () => {
	const { fake, phone } = await connect();
	fake.push(3);
	await phone.listMessages("7", null);
	await phone.close();
	assert.equal(fake.acked.length, 4);
	await phone.close();
});

test("asks again after a time-out and ignores the answer that came late", async () => {
	const { fake, phone } = await connect();
	fake.fail("late", { action: "list_messages" });
	const page = await phone.listMessages("7", null);
	assert.equal(page.messages[0]?.text, "hello");
	assert.equal(count(fake, "list_messages"), 2);
	assert.equal(
		(await phone.listConversations("inbox")).conversations.length,
		1,
	);
});

test("a phone that stays silent is not answering, and the next request works", async () => {
	const { fake, phone } = await connect();
	fake.fail("timeout", { conversationRowId: "7", times: 3 });
	await assert.rejects(
		phone.listMessages("7", null),
		failsWith("phone_not_answering"),
	);
	assert.equal(count(fake, "list_messages"), 3);
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
});

test("opens the listening again when it ends early", async () => {
	const { fake, phone } = await connect();
	fake.fail("stream_end");
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
	assert.equal(count(fake, "list_messages"), 1);
});

test("retries a 429 and a 500, and names them when they stay", async () => {
	const { fake, phone } = await connect();
	fake.fail("429");
	fake.fail("500");
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
	assert.equal(count(fake, "list_messages"), 3);
	fake.fail("429", { times: 3 });
	await assert.rejects(
		phone.listMessages("7", null),
		failsWith("rate_limited"),
	);
	fake.fail("500", { times: 3 });
	await assert.rejects(
		phone.listMessages("7", null),
		failsWith("source_unavailable"),
	);
});

test("renews the token once on a 401 by loading the app, then goes on", async () => {
	const { fake, phone } = await connect();
	fake.fail("401");
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
	assert.equal(fake.appLoads, 1);
	assert.equal(fake.page.url(), QUIET_URL);
});

test("a 401 that stays is a sign-in failure", async () => {
	const { fake, phone } = await connect();
	fake.fail("401", { times: Number.POSITIVE_INFINITY });
	await assert.rejects(
		phone.listMessages("7", null),
		failsWith("sign_in_required"),
	);
	assert.equal(fake.appLoads, 1);
});

test("renews a token that ends within the hour before it starts", async () => {
	const fake = web();
	fake.expireToken(10 * 60_000);
	const { phone } = await connect(fake);
	assert.equal(fake.appLoads, 1);
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
});

test("goes on with a token the app did not renew while it still holds", async () => {
	const fake = web();
	fake.renews = false;
	fake.expireToken(10 * 60_000);
	await connect(fake);
	assert.equal(fake.appLoads, 1);
	assert.equal(count(fake, "session_start"), 1);
});

test("without pairing or without sign-in nothing is asked of the phone", async () => {
	for (const lose of ["unpair", "signOut"] as const) {
		const fake = web();
		fake[lose]();
		await assert.rejects(
			openPhone(fake.page, fake.phoneOptions),
			failsWith("sign_in_required"),
		);
		assert.equal(fake.requests.length, 0);
		assert.equal(fake.appLoads, 0);
	}
});

test("a phone unpaired in the middle of a sync is a sign-in failure", async () => {
	const { fake, phone } = await connect();
	fake.unpair();
	await assert.rejects(
		phone.listMessages("7", null),
		failsWith("sign_in_required"),
	);
});

const withFile = (file: Partial<FakeFile>) =>
	web({
		conversations: [
			conversation("7", {
				messages: [
					{
						rowId: "5",
						timeMs: T,
						files: [{ partRowId: "p", bytes: null, ...file }],
					},
				],
			}),
		],
	});

test("asks for an original twice, then hands it over in pieces", async () => {
	const bytes = randomBytes((1 << 20) * 2 + 5);
	const { fake, phone } = await connect(withFile({ bytes }));
	const original = await phone.fetchOriginal("5", "p", bytes.length);
	assert.equal(original.kind, "found");
	assert.equal(count(fake, "original"), 2);
	assert.deepEqual(fake.slept, [1000]);
	if (original.kind !== "found") return;
	assert.equal(original.sizeBytes, bytes.length);
	const got = await bytesOf(original.pieces);
	assert.equal(got.pieces, 3);
	assert.ok(got.bytes.equals(bytes));
	assert.equal((await bytesOf(original.pieces)).pieces, 0);
});

test("a file the phone never hands over is not ready after twelve asks", async () => {
	const { fake, phone } = await connect(withFile({ bytes: null }));
	assert.deepEqual(await phone.fetchOriginal("5", "p", 100), {
		kind: "not_ready",
	});
	assert.equal(count(fake, "original"), 12);
	assert.deepEqual(fake.slept, Array(11).fill(1000));
	assert.deepEqual(await phone.fetchOriginal("404", "p", 100), {
		kind: "missing",
	});
	assert.equal(count(fake, "original"), 13);
});

test("leaves a file that is larger than asked for", async () => {
	const { phone } = await connect(withFile({ bytes: new Uint8Array(2000) }));
	assert.deepEqual(await phone.fetchOriginal("5", "p", 100), {
		kind: "too_large",
		sizeBytes: 2000,
	});
});

test("also leaves a file that is larger than the listing said", async () => {
	const { phone } = await connect(
		withFile({ bytes: new Uint8Array(2000), sizeBytes: 10 }),
	);
	assert.deepEqual(await phone.fetchOriginal("5", "p", 100), {
		kind: "too_large",
		sizeBytes: 2000,
	});
});

test("opens a session with a first list asked differently", async () => {
	const { fake, phone } = await connect();
	await phone.listConversations("inbox");
	await phone.listConversations("archive");
	assert.deepEqual(
		fake.requests.map((each) => [each.action, each.firstList ?? false]),
		[
			["session_start", false],
			["list_conversations", true],
			["list_conversations", false],
		],
	);
});

test("acknowledges while the sync runs", async () => {
	const { fake, phone } = await connect();
	await phone.listMessages("7", null);
	await new Promise((done) => setTimeout(done, 80));
	assert.equal(fake.acked.length, 1);
});

test("gives up on a list of conversations that does not end", async () => {
	const { phone } = await connect(web({ conversationPageSize: 0 }));
	await assert.rejects(
		phone.listConversations("inbox"),
		failsWith("source_unreadable"),
	);
});

test("refuses an answer whose signature is wrong", async () => {
	const { fake, phone } = await connect();
	fake.fail("forged");
	await assert.rejects(
		phone.listMessages("7", null),
		failsWith("source_unreadable"),
	);
});

test("keeps the token and keys in the page", async () => {
	const fake = web();
	const { evaluate } = fake.page;
	const crossed: string[] = [];
	fake.page.evaluate = (async (script: never, arg: never) => {
		const result = await evaluate(script, arg);
		crossed.push(JSON.stringify([arg, result]) ?? "");
		return result;
	}) as typeof evaluate;
	const secrets = fake.secrets();
	const { phone } = await connect(fake);
	await phone.listConversations("inbox");
	await phone.listMessages("7", null);
	for (const secret of [...secrets, ...fake.secrets()]) {
		assert.equal(crossed.join("").includes(secret), false);
	}
});

test("cursors that read alike as text are still different cursors", async () => {
	const { phone } = await connect(
		web({
			conversationPageSize: 1,
			conversations: Array.from({ length: 131 }, (_, i) =>
				conversation(String(i)),
			),
		}),
	);
	const inbox = await phone.listConversations("inbox");
	assert.equal(inbox.conversations.length, 131);
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("a stream that ends at once is not reopened without a wait", async () => {
	const fake = web();
	fake.briefStreams = true;
	const options = fake.phoneOptions;
	const phone = await openPhone(fake.page, {
		...options,
		timings: { ...options.timings, reconnectMs: 100 },
	});
	opened.push({ fake, phone });
	await pause(150);
	assert.ok(fake.listens < 5, `${fake.listens} streams`);
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
});

test("the late answer to an earlier ask answers the ask that follows", async () => {
	const { fake, phone } = await connect();
	fake.fail("late", { action: "list_messages" });
	fake.fail("timeout", { action: "list_messages" });
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
	assert.equal(count(fake, "list_messages"), 2);
});

test("an answer that arrives in the pause before the retry is taken", async () => {
	const fake = web();
	const phone = await openPhone(fake.page, {
		...fake.phoneOptions,
		sleep: async () => {
			const acked = fake.acked.length;
			fake.deliverLate();
			while (fake.acked.length === acked) await pause(5);
			await pause(30);
		},
	});
	opened.push({ fake, phone });
	fake.fail("late", { action: "list_messages" });
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
	assert.equal(count(fake, "list_messages"), 1);
});

test("a time-out keeps a stream that still brings something", async () => {
	const { fake, phone } = await connect();
	fake.fail("timeout", { action: "list_messages" });
	const before = fake.listens;
	const page = phone.listMessages("7", null);
	await pause(100);
	fake.push();
	await page;
	assert.equal(fake.listens, before || 1);
});

test("a page that was loaded again gets its client back", async () => {
	const { fake, phone } = await connect();
	await phone.listMessages("7", null);
	fake.reload();
	assert.equal((await phone.listMessages("7", null)).messages.length, 1);
});

test("returns to the quiet page also when loading the app fails", async () => {
	const fake = web();
	fake.appFails = true;
	fake.expireToken(1000);
	await assert.rejects(
		openPhone(fake.page, fake.phoneOptions),
		failsWith("source_unavailable"),
	);
	assert.equal(fake.page.url(), QUIET_URL);
});

test("a file not there right after its media id is asked for again later", async () => {
	const { fake, phone } = await connect(withFile({ bytes: new Uint8Array(3) }));
	fake.fileStatus = 404;
	assert.deepEqual(await phone.fetchOriginal("5", "p", 100), {
		kind: "not_ready",
	});
	fake.fileStatus = null;
	assert.equal((await phone.fetchOriginal("5", "p", 100)).kind, "found");
});

test("a file host that keeps saying 401 fails the file, not the sign-in", async () => {
	const { fake, phone } = await connect(withFile({ bytes: new Uint8Array(3) }));
	fake.fileStatus = 401;
	await assert.rejects(
		phone.fetchOriginal("5", "p", 100),
		failsWith("source_unavailable"),
	);
	assert.equal((await phone.listMessages("5", null)).unreadable, 0);
});

test("a download with no chunk is no file", async () => {
	const { phone } = await connect(withFile({ bytes: new Uint8Array() }));
	await assert.rejects(
		phone.fetchOriginal("5", "p", 100),
		failsWith("source_unreadable"),
	);
});

test("a file that its length shows too large is not read", async () => {
	const { fake, phone } = await connect(
		withFile({ bytes: new Uint8Array(3_000_000), sizeBytes: 10 }),
	);
	assert.deepEqual(await phone.fetchOriginal("5", "p", 100), {
		kind: "too_large",
		sizeBytes: 3_000_000,
	});
	assert.ok(fake.fileBytesSent < 200_000, `${fake.fileBytesSent} bytes`);
});

test("a file host that refused a new token is not asked to renew again", async () => {
	const { fake, phone } = await connect(withFile({ bytes: new Uint8Array(3) }));
	fake.fileStatus = 401;
	for (let file = 0; file < 3; file++)
		await assert.rejects(
			phone.fetchOriginal("5", "p", 100),
			failsWith("source_unavailable"),
		);
	assert.equal(fake.appLoads, 1);
});
