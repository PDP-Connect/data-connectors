// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person ends up with after several syncs. Each test runs the real
 * entrypoint once per sync against a changed Signal database, and applies the
 * records to a store the way a server does: the same id replaces, `delete`
 * removes, and a stream that a skip names keeps its old position. All data is
 * synthetic.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	type FixtureMessage,
	type MockSigtopOptions,
	type SignalExportFixtureOptions,
	setupMockSigtop,
} from "./fixtures.ts";

const CHAT_A = "11111111-1111-4111-8111-111111111111";
const CHAT_B = "44444444-4444-4444-8444-444444444444";
const FRIEND = "66666666-6666-4666-8666-666666666666";
const FIRST = "22222222-2222-4222-8222-222222222222";
const SECOND = "55555555-5555-4555-8555-555555555555";
const T0 = Date.parse("2024-06-05T13:00:00.123Z");
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;

interface SyncOptions {
	allowFailedDone?: boolean;
	env?: Record<string, string>;
	fullRefresh?: boolean;
	streams: (string | { name: string; resources: string[] })[];
}

/** One person's Signal: a store that lives across syncs, and a private temp folder. */
class Person {
	readonly tmp: string;
	state: Record<string, unknown> = {};
	readonly #dir: string;
	readonly #streams = new Map<string, Map<string, Row>>();
	#syncs = 0;

	constructor(dir: string) {
		this.#dir = dir;
		this.tmp = join(dir, "tmp");
		mkdirSync(this.tmp);
	}

	static async create(t: TestContext): Promise<Person> {
		const dir = await mkdtemp(join(tmpdir(), "signal-repeat-sync-"));
		t.after(() => rm(dir, { force: true, recursive: true }));
		return new Person(dir);
	}

	/** This connector's folders in the temp folder; the test runner's own cache is there too. */
	folders(): string[] {
		return readdirSync(this.tmp)
			.filter((name) => name.startsWith("pdpp-signal-"))
			.sort();
	}

	/** The records of a stream the person has now, by id. */
	stored(stream: string): Map<string, Row> {
		const known = this.#streams.get(stream) ?? new Map<string, Row>();
		this.#streams.set(stream, known);
		return known;
	}

	async sync(
		database: SignalExportFixtureOptions,
		options: SyncOptions,
		sigtop: Omit<MockSigtopOptions, "fixtureDbPath"> = {},
	): Promise<readonly EmittedMessage[]> {
		this.#syncs += 1;
		const { messages } = await runConnectorProtocolSubprocess({
			allowFailedDone: options.allowFailedDone ?? false,
			cwd: PACKAGE_ROOT,
			entrypoint: connectorEntrypoint("signal"),
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				SIGNAL_ATTACHMENTS_EXPORT_DIR: "",
				SIGTOP_BIN: setupMockSigtop(
					join(this.#dir, `sync-${this.#syncs}`),
					database,
					sigtop,
				),
				TMPDIR: this.tmp,
				...options.env,
			},
			start: {
				collection_mode: options.fullRefresh ? "full_refresh" : "incremental",
				scope: {
					streams: options.streams.map((s) =>
						typeof s === "string" ? { name: s } : s,
					),
				},
				state: this.state,
				type: "START",
			},
		});
		const skipped = new Set(
			messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.stream] : [])),
		);
		for (const m of messages) {
			// What the local collector does with a report that something is missing.
			assert.ok(
				m.type !== "DETAIL_COVERAGE" || m.considered === m.covered,
				"the local collector ends the run here",
			);
			// A skip keeps the position from being saved, so a connector sends one or
			// the other. No upload access is the runtime's own notice.
			assert.ok(
				m.type !== "SKIP_RESULT" ||
					m.reason === "blob_upload_unavailable" ||
					!messages.some((s) => s.type === "STATE" && s.stream === m.stream),
				"a skip and a position for one stream",
			);
		}
		const succeeded = messages.some(
			(m) => m.type === "DONE" && m.status === "succeeded",
		);
		for (const m of messages) {
			if (m.type === "STATE" && succeeded && !skipped.has(m.stream)) {
				this.state[m.stream] = m.cursor;
			}
			if (m.type !== "RECORD") continue;
			if (m.op === "delete") this.stored(m.stream).delete(String(m.key));
			else this.stored(m.stream).set(String(m.key), m.data);
		}
		return messages;
	}
}

function message(id: string, more: Partial<FixtureMessage> = {}) {
	return {
		body: "hello",
		conversationId: CHAT_A,
		id,
		json: "{}",
		sentAt: T0,
		...more,
	};
}

function reactedWith(...emoji: string[]): string {
	return JSON.stringify({
		reactions: emoji.map((e) => ({ emoji: e, fromId: FRIEND })),
	});
}

function sentIds(messages: readonly EmittedMessage[], stream: string) {
	return messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === stream ? [m.key] : [],
	);
}

function skipReasons(messages: readonly EmittedMessage[]) {
	return messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m.reason] : []));
}

/** How many of a stream's items the sync says it could account for, of how many. */
function coverage(messages: readonly EmittedMessage[], stream: string) {
	return messages.flatMap((m) => {
		if (m.type === "DETAIL_COVERAGE" && m.stream === stream) {
			return [`${m.covered} of ${m.considered}`];
		}
		return m.type === "PROGRESS" && m.stream === stream
			? [
					/^Only (\d+ of \d+) \w+ could be copied/.exec(m.message)?.[1] ?? [],
				].flat()
			: [];
	});
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

// ─── Reactions ──────────────────────────────────────────────────────────

test("a reaction added after its message was synced arrives", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages", "reactions"];
	await person.sync({ messages: [message(FIRST)] }, { streams });
	await person.sync(
		{ messages: [message(FIRST, { json: reactedWith("👍") })] },
		{ streams },
	);
	assert.deepEqual(
		[...person.stored("reactions").values()].map((r) => r.emoji),
		["👍"],
	);
});

test("a changed reaction replaces the old one, and a removed one goes", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages", "reactions"];
	const emoji = () =>
		[...person.stored("reactions").values()].map((r) => r.emoji);
	for (const [reactions, expected] of [
		[["👍"], ["👍"]],
		[["❤️"], ["❤️"]],
		[[], []],
	] as const) {
		await person.sync(
			{ messages: [message(FIRST, { json: reactedWith(...reactions) })] },
			{ streams },
		);
		assert.deepEqual(emoji(), expected);
	}
});

test("a reaction stays when its message is gone or no longer lists reactions at all", async (t) => {
	const person = await Person.create(t);
	const streams = ["reactions"];
	const both = [FIRST, SECOND].map((id) =>
		message(id, { json: reactedWith("👍") }),
	);
	await person.sync({ messages: both }, { streams });
	// FIRST expired in Signal; SECOND's details cannot be read this time.
	await person.sync(
		{ messages: [message(SECOND, { json: "{broken" })] },
		{ streams },
	);
	assert.equal(person.stored("reactions").size, 2);
	// SECOND is readable again without the reaction: now it was removed.
	await person.sync(
		{ messages: [message(SECOND, { json: reactedWith() })] },
		{ streams },
	);
	assert.deepEqual(
		[...person.stored("reactions").values()].map((r) => r.message_id),
		[FIRST],
	);
});

test("a reaction taken back while its message has no usable date goes once the date is there", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages", "reactions"];
	const stored = message(FIRST, { json: reactedWith("👍") });
	await person.sync({ messages: [stored] }, { streams });
	assert.equal(person.stored("reactions").size, 1);
	const undated = message(FIRST, { receivedAtMs: null, sentAt: null });
	await person.sync({ messages: [undated] }, { streams });
	assert.equal(person.stored("reactions").size, 1);
	const back = message(FIRST, { json: reactedWith() });
	await person.sync({ messages: [back] }, { streams });
	assert.equal(person.stored("reactions").size, 0);
});

test("no reaction is deleted before every message was read", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages", "reactions"];
	const first = message(FIRST, { json: reactedWith("👍") });
	await person.sync({ messages: [first] }, { streams });
	const messages = await person.sync(
		{
			messages: [
				message(FIRST, { json: reactedWith() }),
				message(SECOND, { json: reactedWith("❤️"), sentAt: T0 + 1000 }),
			],
		},
		{ streams },
	);
	const order = messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === "reactions" ? [m.op ?? "new"] : [],
	);
	assert.deepEqual(order, ["new", "delete"]);
});

test("reactions that cannot be read any more delete nothing, and the run says so", async (t) => {
	const person = await Person.create(t);
	const streams = ["reactions"];
	await person.sync(
		{ messages: [message(FIRST, { json: reactedWith("👍", "❤️") })] },
		{ streams },
	);
	for (const [readable, reactions] of [
		[
			"0 of 2",
			[
				{ emoji: "👍", from: FRIEND },
				{ emoji: "❤️", from: FRIEND },
			],
		],
		[
			"0 of 2",
			[
				{ fromId: FRIEND, symbol: "👍" },
				{ fromId: FRIEND, symbol: "❤️" },
			],
		],
		// One can be read: the other may be the unreadable one.
		[
			"1 of 2",
			[
				{ emoji: "👍", fromId: FRIEND },
				{ emoji: "❤️", from: FRIEND },
			],
		],
	] as const) {
		const messages = await person.sync(
			{ messages: [message(FIRST, { json: JSON.stringify({ reactions }) })] },
			{ streams },
		);
		assert.equal(person.stored("reactions").size, 2);
		assert.deepEqual(coverage(messages, "reactions"), [readable]);
	}
	// Still remembered: once readable, a real withdrawal arrives.
	await person.sync(
		{ messages: [message(FIRST, { json: reactedWith("👍") })] },
		{ streams },
	);
	assert.deepEqual(
		[...person.stored("reactions").values()].map((r) => r.emoji),
		["👍"],
	);
});

test("a reaction that is added and then taken back goes, also while another one stays unreadable", async (t) => {
	const person = await Person.create(t);
	const unreadable = JSON.stringify({ reactions: [{ emoji: "👍" }] });
	for (const [reactions, expected] of [
		[[], []],
		[["👍"], ["👍"]],
		[[], []],
	] as const) {
		await person.sync(
			{
				messages: [
					message(FIRST, { json: reactedWith(...reactions) }),
					message(SECOND, { json: unreadable }),
				],
			},
			{ streams: ["reactions"] },
		);
		assert.deepEqual(
			[...person.stored("reactions").values()].map((r) => r.emoji),
			expected,
		);
	}
});

test("a reaction taken back during a narrower request goes at the next full one", async (t) => {
	const person = await Person.create(t);
	const both = (first: string) => ({
		messages: [
			message(FIRST, { json: first }),
			message(SECOND, { json: reactedWith("👍") }),
		],
	});
	await person.sync(both(reactedWith("👍", "❤️")), { streams: ["reactions"] });
	const narrow = { name: "reactions", resources: [`${SECOND}:👍:${FRIEND}`] };
	await person.sync(both(reactedWith("👍")), { streams: [narrow] });
	assert.equal(person.stored("reactions").size, 3);
	await person.sync(both(reactedWith("👍")), { streams: ["reactions"] });
	assert.deepEqual(
		[...person.stored("reactions").values()].map((r) => [
			r.message_id,
			r.emoji,
		]),
		[
			[FIRST, "👍"],
			[SECOND, "👍"],
		],
	);
});

// ─── Messages ───────────────────────────────────────────────────────────

test("an edited message and one deleted for everyone are brought up to date, and nothing else is sent", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages"];
	const third = "77777777-7777-4777-8777-777777777777";
	await person.sync(
		{ messages: [message(FIRST), message(SECOND), message(third)] },
		{ streams },
	);
	const second = await person.sync(
		{
			messages: [
				message(FIRST, {
					body: "hello, edited",
					json: JSON.stringify({ editHistory: [{}, {}] }),
				}),
				message(SECOND, {
					body: null,
					json: JSON.stringify({ deletedForEveryone: true, reactions: [] }),
				}),
				message(third),
			],
		},
		{ streams },
	);
	const messages = person.stored("messages");
	assert.equal(messages.get(FIRST)?.body, "hello, edited");
	assert.equal(messages.get(FIRST)?.is_edited, true);
	assert.equal(messages.get(SECOND)?.body, null);
	assert.equal(messages.get(third)?.body, "hello");
	assert.deepEqual(sentIds(second, "messages").sort(), [FIRST, SECOND]);
});

test("a message from a phone with a clock in the future does not hide later messages", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages"];
	const future = message(FIRST, { sentAt: Date.parse("2099-01-01T00:00:00Z") });
	await person.sync({ messages: [future] }, { streams });
	const second = await person.sync(
		{ messages: [future, message(SECOND)] },
		{ streams },
	);
	assert.ok(person.stored("messages").has(SECOND));
	assert.deepEqual(skipReasons(second), []);
});

test("a message that a sync from an older version skipped arrives, under the same ids", async (t) => {
	const person = await Person.create(t);
	person.state = {
		messages: {
			emitted_ids: [SECOND],
			emitted_ids_complete: true,
			last_sent_at_ms: T0 + 1000,
		},
	};
	await person.sync(
		{ messages: [message(FIRST), message(SECOND, { sentAt: T0 + 1000 })] },
		{ streams: ["messages"] },
	);
	assert.deepEqual([...person.stored("messages").keys()], [FIRST, SECOND]);
});

test("a message without a date does not make every sync send the whole history", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages"];
	const undated = message(SECOND, { receivedAtMs: null, sentAt: null });
	const database = { messages: [message(FIRST), undated] };
	const first = await person.sync(database, { streams });
	assert.deepEqual(coverage(first, "messages"), ["1 of 2"]);
	const second = await person.sync(database, { streams });
	assert.deepEqual(sentIds(second, "messages"), []);
});

test("a full refresh sends every message and reaction again", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages", "reactions"];
	const database = {
		messages: [message(FIRST, { json: reactedWith("👍") }), message(SECOND)],
	};
	await person.sync(database, { streams });
	const quiet = await person.sync(database, { streams });
	assert.deepEqual(sentIds(quiet, "messages"), []);
	assert.deepEqual(sentIds(quiet, "reactions"), []);
	const full = await person.sync(database, { fullRefresh: true, streams });
	assert.equal(sentIds(full, "messages").length, 2);
	assert.equal(sentIds(full, "reactions").length, 1);
});

test("a message outside a run's scope is sent once the scope includes it", async (t) => {
	const person = await Person.create(t);
	const database = { messages: [message(FIRST), message(SECOND)] };
	await person.sync(database, {
		streams: [{ name: "messages", resources: [FIRST] }],
	});
	assert.deepEqual([...person.stored("messages").keys()], [FIRST]);
	await person.sync(database, { streams: ["messages"] });
	assert.equal(person.stored("messages").size, 2);
});

test("a message keeps has_attachments when Signal Desktop moves its attachments to their own table", async (t) => {
	const person = await Person.create(t);
	const streams = ["messages"];
	await person.sync(
		{
			messages: [
				message(FIRST, { json: JSON.stringify({ attachments: [{}] }) }),
				message(SECOND),
			],
		},
		{ streams },
	);
	const picture = { contentType: "image/jpeg", fileName: null, size: 4 };
	const third = "77777777-7777-4777-8777-777777777777";
	await person.sync(
		{
			messageAttachments: [
				{ ...picture, messageId: FIRST },
				{ ...picture, attachmentType: "preview", messageId: SECOND },
				{ ...picture, messageId: third },
			],
			messages: [message(FIRST), message(SECOND), message(third)],
		},
		{ streams },
	);
	const stored = person.stored("messages");
	assert.equal(stored.get(FIRST)?.has_attachments, true);
	assert.equal(stored.get(SECOND)?.has_attachments, false, "only a preview");
	assert.equal(stored.get(third)?.has_attachments, true, "new since");
});

// ─── Attachments ────────────────────────────────────────────────────────

const PICTURE = Buffer.from("first picture");
const OTHER_PICTURE = Buffer.from("another picture");
const TWO_PICTURES: SignalExportFixtureOptions = {
	messageAttachments: [
		{
			contentType: "image/jpeg",
			fileName: "image.jpg",
			messageId: FIRST,
			size: PICTURE.length,
		},
		{
			contentType: "image/png",
			fileName: "image.jpg",
			messageId: SECOND,
			size: OTHER_PICTURE.length,
		},
	],
	messages: [
		message(FIRST),
		message(SECOND, { conversationId: CHAT_B, sentAt: T0 + 5000 }),
	],
};

function exported(
	bytes: Buffer,
	sentAt: number,
	filename: string,
	conversationDir = "Alex",
) {
	return { bytes, conversationDir, filename, sentAt };
}

test("each picture is stored once, whatever its exported name is in the next sync", async (t) => {
	const person = await Person.create(t);
	const streams = ["attachments"];
	await person.sync(
		TWO_PICTURES,
		{ streams },
		{
			attachments: [
				exported(PICTURE, T0, "image.jpg"),
				exported(OTHER_PICTURE, T0 + 5000, "image-2.jpg"),
			],
		},
	);
	const before = [...person.stored("attachments").keys()].sort();
	assert.equal(before.length, 2);
	// The first message expired, so its picture no longer takes the name; the
	// contact was renamed as well.
	await person.sync(
		TWO_PICTURES,
		{ streams },
		{
			attachments: [
				exported(OTHER_PICTURE, T0 + 5000, "image.jpg", "Alex from work"),
			],
		},
	);
	assert.deepEqual([...person.stored("attachments").keys()].sort(), before);
	assert.deepEqual(
		[...person.stored("attachments").values()]
			.map((a) => a.content_sha256)
			.sort(),
		[sha256(PICTURE), sha256(OTHER_PICTURE)].sort(),
	);
});

test("the same picture twice in one message is stored twice, and a large one keeps its id", async (t) => {
	const person = await Person.create(t);
	const attachments = [
		exported(PICTURE, T0, "image.jpg"),
		exported(PICTURE, T0, "image-2.jpg"),
	];
	const streams = ["attachments"];
	await person.sync(TWO_PICTURES, { streams }, { attachments });
	assert.equal(person.stored("attachments").size, 2);
	await person.sync(
		TWO_PICTURES,
		{ env: { PDPP_SIGNAL_MAX_ATTACHMENT_BYTES: "3" }, streams },
		{ attachments },
	);
	assert.deepEqual(
		[...person.stored("attachments").values()].map((a) => a.hydration_status),
		["too_large", "too_large"],
	);
});

test("two pictures with one name are each tied to their own message", async (t) => {
	const person = await Person.create(t);
	await person.sync(
		TWO_PICTURES,
		{ streams: ["attachments"] },
		{
			attachments: [
				exported(PICTURE, T0, "image.jpg", "Alex"),
				exported(OTHER_PICTURE, T0 + 5000, "image.jpg", "Sam"),
			],
		},
	);
	const link = (bytes: Buffer) => {
		const row = [...person.stored("attachments").values()].find(
			(a) => a.content_sha256 === sha256(bytes),
		);
		return [row?.message_id, row?.content_type];
	};
	assert.deepEqual(link(PICTURE), [FIRST, "image/jpeg"]);
	assert.deepEqual(link(OTHER_PICTURE), [SECOND, "image/png"]);
});

test("a picture that fits two messages is tied to neither", async (t) => {
	const person = await Person.create(t);
	const twin = { contentType: "image/jpeg", fileName: null, size: 13 };
	await person.sync(
		{
			messageAttachments: [
				{ ...twin, messageId: FIRST },
				{ ...twin, messageId: SECOND },
			],
			messages: [message(FIRST), message(SECOND)],
		},
		{ streams: ["attachments"] },
		{ attachments: [exported(PICTURE, T0, "attachment-1.jpg")] },
	);
	const [row] = person.stored("attachments").values();
	assert.equal(row?.message_id, null);
	assert.equal(row?.content_type, "image/jpeg");
});

test("a folder the person chose keeps its ids, its files and its certain links", async (t) => {
	const person = await Person.create(t);
	const exportDir = join(dirname(person.tmp), "kept");
	const options = {
		env: { SIGNAL_ATTACHMENTS_EXPORT_DIR: exportDir },
		streams: ["attachments"],
	};
	// Exported by an older version, so the files do not carry the send time.
	const attachments = [
		{ bytes: PICTURE, conversationDir: "Alex", filename: "image.jpg" },
		{ bytes: OTHER_PICTURE, conversationDir: "Alex", filename: "trip.png" },
	];
	await person.sync(
		{
			...TWO_PICTURES,
			messageAttachments: [
				...(TWO_PICTURES.messageAttachments ?? []),
				{
					contentType: "image/png",
					fileName: "trip.png",
					messageId: SECOND,
					size: 1,
				},
			],
		},
		options,
		{ attachments },
	);
	const stored = person.stored("attachments");
	const image = join(exportDir, "Alex", "image.jpg");
	const trip = join(exportDir, "Alex", "trip.png");
	assert.deepEqual(
		[...stored.keys()].sort(),
		[sha256(image), sha256(trip)].sort(),
	);
	assert.equal(stored.get(sha256(image))?.message_id, null, "name used twice");
	assert.equal(stored.get(sha256(trip))?.message_id, SECOND);
	assert.ok(existsSync(image), "the person's own folder is not deleted");
});

test("attachments that could be exported arrive when others could not, and the run says so", async (t) => {
	const person = await Person.create(t);
	const messages = await person.sync(
		TWO_PICTURES,
		{ streams: ["attachments"] },
		{
			attachments: [exported(PICTURE, T0, "image.jpg")],
			exportAttachmentsExitCode: 1,
			exportAttachmentsStderr:
				'skipping attachment without path (conversation: "Alex")\n',
		},
	);
	assert.equal(person.stored("attachments").size, 1);
	assert.deepEqual(coverage(messages, "attachments"), ["1 of 2"]);
	assert.ok(!JSON.stringify(messages).includes("Alex"), "names a contact");
});

test("an attachment that Signal Desktop is still downloading counts as missing", async (t) => {
	const person = await Person.create(t);
	const messages = await person.sync(
		TWO_PICTURES,
		{ streams: ["attachments"] },
		{
			attachments: [exported(PICTURE, T0, "image.jpg")],
			exportAttachmentsStderr:
				'skipping pending attachment (conversation: "Alex", sent: 2024-06-05 13:00:05)\n',
		},
	);
	assert.deepEqual(coverage(messages, "attachments"), ["1 of 2"]);
});

test("a run fails without naming a chat when no attachment could be exported", async (t) => {
	const person = await Person.create(t);
	const streams = ["attachments"];
	const never = 'skipping attachment without path (conversation: "Alex")\n';
	const failed = await person.sync(
		TWO_PICTURES,
		{ allowFailedDone: true, streams },
		{
			attachments: [],
			exportAttachmentsExitCode: 1,
			exportAttachmentsStderr: `${never}cannot read the database\n`,
		},
	);
	assert.match(JSON.stringify(failed), /sigtop_export_attachments_failed/);
	assert.ok(!JSON.stringify(failed).includes("Alex"), "names a contact");
	const unnamed = await person.sync(
		TWO_PICTURES,
		{ allowFailedDone: true, streams },
		{
			attachments: [],
			exportAttachmentsExitCode: 1,
			exportAttachmentsStderr:
				"mkdirat Alex Doe (+15550100): no space left on device\n",
		},
	);
	assert.match(JSON.stringify(unnamed), /sigtop_export_attachments_failed/);
	assert.doesNotMatch(JSON.stringify(unnamed), /Alex|15550100/);
	const nothing = await person.sync(
		TWO_PICTURES,
		{ streams },
		{
			attachments: [],
			exportAttachmentsExitCode: 1,
			exportAttachmentsStderr: never,
		},
	);
	assert.deepEqual(skipReasons(nothing), ["no_attachments_exported"]);
	assert.deepEqual(coverage(nothing, "attachments"), ["0 of 1"]);
});

test("a run that sigtop's database steps fail does not repeat what sigtop said", async (t) => {
	const person = await Person.create(t);
	const said = "row 5 of Alex Doe (+15550100) is broken";
	for (const [error, sigtop] of [
		[
			/signal_db_check_failed/,
			{ checkDatabaseExitCode: 1, checkDatabaseStdout: said },
		],
		[
			/sigtop_export_database_failed/,
			{ exportDatabaseExitCode: 1, exportDatabaseStderr: said },
		],
	] as const) {
		const failed = JSON.stringify(
			await person.sync(
				TWO_PICTURES,
				{ allowFailedDone: true, streams: ["messages"] },
				sigtop,
			),
		);
		assert.match(failed, error);
		assert.doesNotMatch(failed, /Alex|15550100/);
	}
});

/** Runs `fn` while a folder cannot be read. */
async function whileUnreadable<T>(
	folder: string,
	fn: () => Promise<T>,
): Promise<T> {
	chmodSync(folder, 0);
	try {
		return await fn();
	} finally {
		chmodSync(folder, 0o700);
	}
}

/** Root reads every folder, whatever its mode. */
const AS_ROOT = process.getuid?.() === 0;

test("attachments in a folder that cannot be read are reported, and the others arrive", {
	skip: AS_ROOT,
}, async (t) => {
	const person = await Person.create(t);
	const exportDir = join(dirname(person.tmp), "kept");
	const options = {
		env: { SIGNAL_ATTACHMENTS_EXPORT_DIR: exportDir },
		streams: ["attachments"],
	};
	const sam = join(exportDir, "Sam");
	mkdirSync(sam, { recursive: true });
	writeFileSync(join(sam, "image.jpg"), OTHER_PICTURE);
	const some = await whileUnreadable(sam, () =>
		person.sync(TWO_PICTURES, options, {
			attachments: [exported(PICTURE, T0, "image.jpg")],
		}),
	);
	assert.deepEqual(coverage(some, "attachments"), ["1 of 2"]);
	assert.equal(person.stored("attachments").size, 1);

	await rm(join(exportDir, "Alex"), { recursive: true });
	const none = await whileUnreadable(sam, () =>
		person.sync(TWO_PICTURES, { ...options, allowFailedDone: true }),
	);
	assert.match(JSON.stringify(none), /signal_attachments_unreadable/);
	assert.doesNotMatch(JSON.stringify(none), /Sam/);
});

// ─── Decrypted copies on disk ───────────────────────────────────────────

/** A server that stores uploaded files, or refuses them. */
async function uploadServer(t: TestContext) {
	const server = {
		accepts: true,
		env: {} as Record<string, string>,
		uploads: 0,
	};
	const store = async (req: IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const bytes = Buffer.concat(chunks);
		return {
			blob_id: `blob_${sha256(bytes)}`,
			mime_type: "image/jpeg",
			object: "blob",
			sha256: sha256(bytes),
			size_bytes: bytes.length,
		};
	};
	const http = createServer((req, res) => {
		server.uploads += 1;
		store(req).then((blob) => {
			res.writeHead(server.accepts ? 201 : 403, {
				"Content-Type": "application/json",
			});
			res.end(JSON.stringify(server.accepts ? blob : { error: "refused" }));
		});
	});
	await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
	t.after(() => http.close());
	server.env = {
		PDPP_BLOB_UPLOAD_TOKEN: "synthetic",
		PDPP_RS_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
	};
	return server;
}

for (const folder of ["temporary", "kept"]) {
	test(`a stored picture keeps its file when a later sync cannot upload it (${folder} folder)`, async (t) => {
		const person = await Person.create(t);
		const server = await uploadServer(t);
		const env: Record<string, string> =
			folder === "kept"
				? { SIGNAL_ATTACHMENTS_EXPORT_DIR: join(dirname(person.tmp), "kept") }
				: {};
		const sync = (more: Record<string, string>, fullRefresh = false) =>
			person.sync(
				TWO_PICTURES,
				{ env: { ...env, ...more }, fullRefresh, streams: ["attachments"] },
				{ attachments: [exported(PICTURE, T0, "image.jpg")] },
			);
		const stored = () =>
			[...person.stored("attachments").values()].map((a) => [
				a.hydration_status,
				(a.blob_ref as { sha256?: string } | null)?.sha256,
			]);
		await sync(server.env);
		assert.deepEqual(stored(), [["hydrated", sha256(PICTURE)]]);
		for (const fullRefresh of [false, true]) {
			await sync({}, fullRefresh);
			assert.deepEqual(stored(), [["hydrated", sha256(PICTURE)]], "no upload");
			await sync(
				{ ...server.env, PDPP_SIGNAL_MAX_ATTACHMENT_BYTES: "3" },
				fullRefresh,
			);
			assert.deepEqual(stored(), [["hydrated", sha256(PICTURE)]], "limit");
			server.accepts = false;
			await sync(server.env, fullRefresh);
			assert.deepEqual(stored(), [["hydrated", sha256(PICTURE)]], "refused");
			server.accepts = true;
		}
	});
}

test("a stored picture keeps its file while others are missing, refused or not asked for", async (t) => {
	const person = await Person.create(t);
	const server = await uploadServer(t);
	const idOf = (bytes: Buffer, sentAt: number) =>
		sha256(`${sentAt}:${sha256(bytes)}:0`);
	const sync = (stream: string | { name: string; resources: string[] }) =>
		person.sync(
			TWO_PICTURES,
			{ env: server.env, streams: [stream] },
			{
				attachments: [
					exported(PICTURE, T0, "image.jpg"),
					exported(OTHER_PICTURE, T0 + 5000, "image-2.jpg"),
				],
				exportAttachmentsExitCode: 1,
				exportAttachmentsStderr:
					'skipping attachment without path (conversation: "Alex", sent: 2024-06-05 13:00:09)\n',
			},
		);
	await sync({ name: "attachments", resources: [idOf(PICTURE, T0)] });
	server.accepts = false;
	const refused = await sync("attachments");
	const stored = person.stored("attachments");
	assert.equal(stored.get(idOf(PICTURE, T0))?.hydration_status, "hydrated");
	assert.equal(
		stored.get(idOf(OTHER_PICTURE, T0 + 5000))?.hydration_status,
		"failed",
		"never stored, so its record arrives without the file",
	);
	assert.deepEqual(coverage(refused, "attachments"), ["1 of 3"]);
});

/** Syncs one picture, and says what the sync uploaded and which records it sent. */
async function pictureSyncs(t: TestContext, keptFolder = false) {
	const person = await Person.create(t);
	const server = await uploadServer(t);
	const exportDir = join(dirname(person.tmp), "kept");
	const env: Record<string, string> = keptFolder
		? { SIGNAL_ATTACHMENTS_EXPORT_DIR: exportDir }
		: {};
	const sync = async (
		more: {
			bytes?: Buffer;
			database?: SignalExportFixtureOptions;
			fullRefresh?: boolean;
			resources?: string[];
		} = {},
	) => {
		const before = server.uploads;
		const messages = await person.sync(
			more.database ?? TWO_PICTURES,
			{
				env: { ...server.env, ...env },
				fullRefresh: more.fullRefresh ?? false,
				streams: [
					more.resources
						? { name: "attachments", resources: more.resources }
						: "attachments",
				],
			},
			{ attachments: [exported(more.bytes ?? PICTURE, T0, "image.jpg")] },
		);
		return {
			coverage: coverage(messages, "attachments"),
			sent: sentIds(messages, "attachments").length,
			uploads: server.uploads - before,
		};
	};
	const only = () => {
		const all = [...person.stored("attachments").values()];
		assert.equal(all.length, 1);
		return {
			file: (all[0]?.blob_ref as { sha256?: string } | null)?.sha256,
			messageId: all[0]?.message_id,
		};
	};
	return { exportDir, only, person, server, sync };
}

const SENT_ONCE = { coverage: ["1 of 1"], sent: 1, uploads: 1 };
const NOTHING_SENT = { coverage: ["1 of 1"], sent: 0, uploads: 0 };

for (const keptFolder of [false, true]) {
	const folder = keptFolder ? "kept" : "temporary";

	test(`a stored picture is not uploaded again, except by a full refresh (${folder} folder)`, async (t) => {
		const { only, sync } = await pictureSyncs(t, keptFolder);
		assert.deepEqual(await sync(), SENT_ONCE);
		assert.deepEqual(await sync(), NOTHING_SENT);
		assert.deepEqual(await sync(), NOTHING_SENT, "remembered in a quiet sync");
		assert.deepEqual(await sync({ fullRefresh: true }), SENT_ONCE);
		assert.deepEqual(await sync(), NOTHING_SENT);
		assert.equal(only().file, sha256(PICTURE));
	});
}

test("a sync with nothing new still shows how far it is, and sends only the renamed file", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	const sync = (lastName: string) =>
		person.sync(
			TWO_PICTURES,
			{ env, streams: ["attachments"] },
			{
				attachments: Array.from({ length: 26 }, (_, i) =>
					exported(
						Buffer.from(`invented picture ${i}`),
						T0 + i * 1000,
						i === 25 ? lastName : `image-${i}.jpg`,
					),
				),
			},
		);
	const progress = (messages: readonly EmittedMessage[]) =>
		messages.flatMap((m) =>
			m.type === "PROGRESS" && m.message.startsWith("Checked ")
				? [m.message]
				: [],
		);
	await sync("last.jpg");
	const quiet = await sync("last.jpg");
	assert.equal(sentIds(quiet, "attachments").length, 0);
	assert.deepEqual(progress(quiet), ["Checked 25 of 26 attachments"]);
	const renamed = await sync("renamed.jpg");
	assert.equal(sentIds(renamed, "attachments").length, 1);
});

test("a picture whose message became known is sent again, with its file", async (t) => {
	const { only, sync } = await pictureSyncs(t);
	await sync({ database: { ...TWO_PICTURES, messageAttachments: [] } });
	assert.deepEqual(only(), { file: sha256(PICTURE), messageId: null });
	assert.deepEqual(await sync(), SENT_ONCE);
	assert.deepEqual(only(), { file: sha256(PICTURE), messageId: FIRST });
	assert.deepEqual(await sync(), NOTHING_SENT);
});

test("a position from an older version uploads once more, and then nothing", async (t) => {
	const { person, sync } = await pictureSyncs(t);
	await sync();
	const { fingerprints, ...older } = person.state.attachments as Row;
	assert.equal(Object.keys(fingerprints as Row).length, 1);
	assert.ok(Array.isArray(older.with_file), "older versions read this list");
	person.state.attachments = older;
	assert.deepEqual(await sync(), SENT_ONCE);
	assert.deepEqual(await sync(), NOTHING_SENT);
});

test("an upload that failed is tried again, for a new picture and a changed one", async (t) => {
	const { only, server, sync } = await pictureSyncs(t);
	const unlinked = { database: { ...TWO_PICTURES, messageAttachments: [] } };
	server.accepts = false;
	for (let i = 0; i < 2; i += 1) {
		assert.equal((await sync(unlinked)).uploads, 1);
	}
	server.accepts = true;
	assert.deepEqual(await sync(unlinked), SENT_ONCE);
	server.accepts = false;
	for (let i = 0; i < 2; i += 1) {
		assert.equal((await sync()).uploads, 1, "changed, so not skipped");
		assert.deepEqual(only(), { file: sha256(PICTURE), messageId: null });
	}
	server.accepts = true;
	assert.deepEqual(await sync(), SENT_ONCE);
	assert.deepEqual(only(), { file: sha256(PICTURE), messageId: FIRST });
	assert.deepEqual(await sync(), NOTHING_SENT);
});

test("a picture that a request leaves out is sent by the next one that includes it", async (t) => {
	const { only, sync } = await pictureSyncs(t);
	assert.equal((await sync({ resources: [sha256("another")] })).sent, 0);
	assert.deepEqual(await sync(), SENT_ONCE);
	assert.deepEqual(await sync(), NOTHING_SENT);
	assert.equal(only().file, sha256(PICTURE));
});

test("a file that was replaced under its old name in a kept folder is sent again", async (t) => {
	const { exportDir, only, sync } = await pictureSyncs(t, true);
	await sync();
	// As large as before and with the same time, so only its content differs.
	const replaced = Buffer.from("other picture");
	assert.equal(replaced.length, PICTURE.length);
	assert.deepEqual(await sync({ bytes: replaced }), SENT_ONCE);
	assert.equal(
		sha256(readFileSync(join(exportDir, "Alex", "image.jpg"))),
		only().file,
	);
	assert.equal(only().file, sha256(replaced));
	assert.deepEqual(await sync({ bytes: replaced }), NOTHING_SENT);
});

test("doubled copies are also deleted in a sync that has nothing to upload", async (t) => {
	const { person, sync } = await pictureSyncs(t);
	await sync();
	const [old = ""] = leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
	});
	const { uploads } = await sync();
	assert.equal(uploads, 0);
	assert.ok(!person.stored("attachments").has(old));
	assert.equal(person.stored("attachments").size, 1);
	assert.deepEqual(person.folders(), []);
});

test("items that stay unreadable do not make a sync start over, and every sync says so", async (t) => {
	const person = await Person.create(t);
	const server = await uploadServer(t);
	const streams = ["messages", "reactions", "attachments"];
	const reactions = [{ emoji: "👍", fromId: FRIEND }, { emoji: "❤️" }];
	const database = {
		messages: [
			message(FIRST, { json: JSON.stringify({ reactions }) }),
			message(SECOND, { receivedAtMs: null, sentAt: null }),
		],
	};
	const files = {
		attachments: [exported(PICTURE, T0, "image.jpg")],
		exportAttachmentsStderr:
			'skipping pending attachment (conversation: "Alex", sent: 2024-06-05 13:00:05)\n',
	};
	for (const sync of ["first", "second", "third"]) {
		const before = Object.keys(person.state).sort();
		assert.deepEqual(before, sync === "first" ? [] : [...streams].sort(), sync);
		const messages = await person.sync(
			database,
			{ env: server.env, streams },
			files,
		);
		assert.equal(
			sentIds(messages, "messages").length,
			sync === "first" ? 1 : 0,
		);
		assert.equal(
			sentIds(messages, "reactions").length,
			sync === "first" ? 1 : 0,
		);
		assert.deepEqual(
			streams.map((s) => coverage(messages, s)),
			[["1 of 2"], ["1 of 2"], ["1 of 2"]],
			sync,
		);
	}
});

const OLD_FOLDER =
	"pdpp-signal-attachments-88888888-8888-4888-8888-88888888888";

/**
 * Leaves a temporary folder as an earlier sync would have, and the records it
 * stored of its files. Returns their ids.
 */
function leave(
	person: Person,
	folder: string,
	files: Record<string, Buffer>,
): string[] {
	const longAgo = new Date(Date.now() - TWO_DAYS_MS);
	const ids = Object.entries(files).map(([name, bytes]) => {
		const file = join(person.tmp, folder, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, bytes);
		utimesSync(file, longAgo, longAgo);
		return sha256(file);
	});
	utimesSync(join(person.tmp, folder), longAgo, longAgo);
	for (const id of ids) person.stored("attachments").set(id, { id });
	return ids;
}

test("no decrypted copy stays on disk after a sync, or after one that failed", async (t) => {
	const person = await Person.create(t);
	const attachments = [exported(PICTURE, T0, "image.jpg")];
	const streams = ["messages", "attachments"];
	await person.sync(TWO_PICTURES, { streams }, { attachments });
	assert.deepEqual(person.folders(), [], "after a sync");
	await person.sync(
		TWO_PICTURES,
		{ allowFailedDone: true, streams },
		{ exportDatabaseWritesNothing: true },
	);
	assert.deepEqual(person.folders(), [], "database did not open");
	await person.sync(
		TWO_PICTURES,
		{ allowFailedDone: true, streams: ["attachments"] },
		{ attachments, exportDatabaseExitCode: 1 },
	);
	assert.deepEqual(person.folders(), [], "attachments were exported");
});

test("copies left by earlier syncs are deleted, and the doubled records with them", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	leave(person, "pdpp-signal-aB3xYz", {
		"export.sqlite": Buffer.from("messages"),
	});
	person.stored("attachments").clear();
	// Those versions stored sigtop's own list as an attachment too.
	leave(person, `${OLD_FOLDER}1`, {
		".incremental": Buffer.from("exported-id\n"),
		"Alex/image.jpg": PICTURE,
	});
	// Signal has deleted the picture that had the name then. It is as large as
	// the one that has the name now.
	const [gone = ""] = leave(person, `${OLD_FOLDER}2`, {
		"Alex/image.jpg": Buffer.from("older picture"),
		"Alex/image-2.jpg": PICTURE,
	});
	mkdirSync(join(person.tmp, "pdpp-signal-other-tool"));
	mkdirSync(join(person.tmp, "pdpp-signal-nowRun"));

	await person.sync(
		TWO_PICTURES,
		{ env, streams: ["attachments"] },
		{ attachments: [exported(PICTURE, T0, "image.jpg")] },
	);
	assert.equal(person.stored("attachments").size, 2);
	assert.ok(person.stored("attachments").has(gone), "not lost");
	assert.deepEqual(person.folders(), [
		"pdpp-signal-nowRun",
		"pdpp-signal-other-tool",
	]);
});

test("a stored attachment that Signal no longer has stays, also when the same picture is still there elsewhere", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	// Alex's message expired; Sam got the same picture.
	const [alex = "", sam = ""] = leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
		"Sam/image.jpg": PICTURE,
	});
	// One of two messages of Kim with the same picture expired: which one is
	// not known.
	const kim = leave(person, `${OLD_FOLDER}2`, {
		"Kim/image.jpg": PICTURE,
		"Kim/image-2.jpg": PICTURE,
	});
	// Lee's message expired, and Lee sent the picture again since.
	const lee = leave(person, `${OLD_FOLDER}3`, { "Lee/image.jpg": PICTURE });
	await person.sync(
		TWO_PICTURES,
		{ env, streams: ["attachments"] },
		{
			attachments: [
				exported(PICTURE, T0, "image.jpg", "Sam"),
				exported(PICTURE, T0 + 1000, "image.jpg", "Kim"),
				exported(PICTURE, Date.now(), "image.jpg", "Lee"),
			],
		},
	);
	const stored = person.stored("attachments");
	for (const id of [alex, ...kim, ...lee]) assert.ok(stored.has(id));
	assert.ok(!stored.has(sam), "stored again, so the double goes");
	assert.equal(stored.size, 4 + 3);
	assert.deepEqual(person.folders(), []);
});

test("an earlier record and its folder stay until the file is stored again", async (t) => {
	const person = await Person.create(t);
	const server = await uploadServer(t);
	const [old = ""] = leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
	});
	const attachments = [exported(PICTURE, T0, "image.jpg")];
	const sync = (env: Record<string, string>) =>
		person.sync(
			TWO_PICTURES,
			{ env, streams: ["attachments"] },
			{ attachments },
		);
	server.accepts = false;
	for (const env of [{}, server.env]) {
		await sync(env);
		assert.ok(person.stored("attachments").has(old));
		assert.deepEqual(person.folders(), [`${OLD_FOLDER}1`]);
	}
	server.accepts = true;
	await sync(server.env);
	assert.deepEqual(
		[...person.stored("attachments").values()].map((a) => a.hydration_status),
		["hydrated"],
	);
	assert.deepEqual(person.folders(), []);
});

test("an earlier record stays when its file is now too large to store", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	const [old = ""] = leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
	});
	await person.sync(
		TWO_PICTURES,
		{
			env: { ...env, PDPP_SIGNAL_MAX_ATTACHMENT_BYTES: "3" },
			streams: ["attachments"],
		},
		{ attachments: [exported(PICTURE, T0, "image.jpg")] },
	);
	assert.ok(person.stored("attachments").has(old));
	// It will be too large in every later sync as well.
	assert.deepEqual(person.folders(), []);
});

test("an earlier folder that cannot be compared in full is left for a later sync", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	const old = leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
		"Sam/image.jpg": OTHER_PICTURE,
	});
	// Sam's picture is not exported because the disk was full.
	const options = { env, streams: ["attachments"] };
	await person.sync(TWO_PICTURES, options, {
		attachments: [exported(PICTURE, T0, "image.jpg")],
		exportAttachmentsExitCode: 1,
		exportAttachmentsStderr: "write: no space left on device\n",
	});
	assert.ok(person.stored("attachments").has(String(old[1])));
	assert.deepEqual(person.folders(), [`${OLD_FOLDER}1`]);
	await person.sync(TWO_PICTURES, options, {
		attachments: [
			exported(PICTURE, T0, "image.jpg"),
			exported(OTHER_PICTURE, T0 + 5000, "image.jpg", "Sam"),
		],
	});
	assert.equal(person.stored("attachments").size, 2);
	assert.deepEqual(person.folders(), []);
});

test("an earlier folder does not stay for a file that was exported under a name without a type", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
		"Sam/image.jpg": OTHER_PICTURE, // its message expired since
	});
	await person.sync(
		TWO_PICTURES,
		{ env, streams: ["attachments"] },
		{
			attachments: [exported(PICTURE, T0, "attachment-1")],
			exportAttachmentsExitCode: 1,
			exportAttachmentsStderr: [
				'no filename extension for content type "application/x-synthetic" (sent: 1717592400123)',
				"attachment without content type (sent: 1717592400123)",
				'skipping attachment without path (conversation: "Alex", sent: 2024-06-05 13:00:09)\n',
			].join("\n"),
		},
	);
	assert.deepEqual(person.folders(), []);
});

test("a narrower request leaves the copies of earlier syncs for a full one", async (t) => {
	const person = await Person.create(t);
	const { env } = await uploadServer(t);
	const [old = ""] = leave(person, `${OLD_FOLDER}1`, {
		"Alex/image.jpg": PICTURE,
	});
	const attachments = [exported(PICTURE, T0, "image.jpg")];
	// The new record is outside this request, so the old one is the only copy.
	const narrow = { name: "attachments", resources: [old] };
	await person.sync(TWO_PICTURES, { env, streams: [narrow] }, { attachments });
	assert.deepEqual([...person.stored("attachments").keys()], [old]);
	await person.sync(
		TWO_PICTURES,
		{ env, streams: ["attachments"] },
		{ attachments },
	);
	assert.equal(person.stored("attachments").size, 1);
	assert.ok(!person.stored("attachments").has(old));
	assert.deepEqual(person.folders(), []);
});

test("seeded message lifetimes converge after scoped and unreadable syncs", async (t) => {
	const third = "77777777-7777-4777-8777-777777777777";
	for (const seed of [17, 42, 103]) {
		const person = await Person.create(t);
		const streams = ["messages", "reactions"];
		const initial = [FIRST, SECOND].map((id) =>
			message(id, { json: reactedWith("👍") }),
		);
		await person.sync({ messages: initial }, { streams });
		const edited = seed % 2 === 0 ? FIRST : SECOND;
		const other = edited === FIRST ? SECOND : FIRST;
		const body = `edition ${seed}`;
		const changed = message(edited, {
			body,
			json: JSON.stringify({ editHistory: [{}, {}], reactions: [] }),
		});
		const added = message(third, { body: `new ${seed}` });
		await person.sync(
			{ messages: [changed, message(other, { json: reactedWith("👍") }), added] },
			{ streams: [{ name: "messages", resources: [edited] }] },
		);
		await person.sync(
			{ messages: [changed, message(other, { json: "{broken" }), added] },
			{ streams },
		);
		assert.ok([...person.stored("reactions").values()].some(r => r.message_id === other),
			`seed ${seed}: unreadable reaction must stay`);
		const final = { messages: [
			changed,
			message(other, { json: reactedWith("❤️") }),
			added,
		] };
		await person.sync(final, { streams });
		assert.deepEqual([...person.stored("messages").keys()].sort(),
			[FIRST, SECOND, third].sort(), `seed ${seed}`);
		assert.equal(person.stored("messages").get(edited)?.body, body, `seed ${seed}`);
		assert.equal(person.stored("messages").get(third)?.body, `new ${seed}`, `seed ${seed}`);
		assert.deepEqual([...person.stored("reactions").values()].map(r => [r.message_id, r.emoji]),
			[[other, "❤️"]], `seed ${seed}`);
	}
});
