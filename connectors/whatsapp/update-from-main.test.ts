// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What a person keeps when the connector is updated. The first syncs ran with
 * version 0.2.39 (commit 1a98f14c). Its saved positions and its rows are
 * literals here, exactly as it wrote them for the exports below; the syncs in
 * these tests run with the code of today. All exports are made up.
 *
 * Version 0.2.39 writes its position in `emitStateForCursor`,
 * `emitRequestedState` and `openChatIdentityCursor().toState()` (index.ts), and
 * its message ids in `messageContentFingerprint` (parsers.ts).
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectWhatsApp } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import { makeStoredZip } from "./test-support.ts";

// An export has local times, so the ids below hold for one time zone only.
process.env.TZ = "UTC";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const SYNCED_AT = "2026-07-01T00:00:00.000Z";
const FILE = "WhatsApp Chat with Fictional.txt";

// ─── The made-up exports of the syncs before the update ────────────────────

/** Days first, two equal messages, and a line that WhatsApp wrote itself. */
const CHAT = [
	"05/06/2026, 09:01 - Fictional A: one",
	"05/06/2026, 09:02 - Fictional B: two",
	"over two lines",
	"13/06/2026, 09:03 - Fictional A: same words",
	"13/06/2026, 09:03 - Fictional A: same words",
	"14/06/2026, 09:04 - Fictional B added Fictional C",
	"15/06/2026, 09:05 - Fictional B: three",
].join("\n");
/** Another chat of the same two people. */
const SECOND_CHAT = [
	"20/06/2026, 10:01 - Fictional A: red",
	"21/06/2026, 10:02 - Fictional B: green",
	"22/06/2026, 10:03 - Fictional A: blue",
].join("\n");
/** Nothing here shows whether the day or the month comes first. */
const TWO_READINGS = [
	"02/03/2026, 09:01 - Fictional A: first",
	"03/03/2026, 09:02 - Fictional B: second",
	"04/03/2026, 09:03 - Fictional A: third",
].join("\n");
/** An iPhone puts an invisible mark before the line of a picture. */
const IPHONE_CHAT = [
	"[6/15/26, 9:01:00 AM] Fictional A: one",
	"[6/16/26, 9:02:00 AM] Fictional B: two",
	"\u200e[6/16/26, 9:03:00 AM] Fictional A: \u200e<attached: 1-PHOTO.jpg>",
	"[6/18/26, 9:06:00 AM] Fictional B: three",
].join("\n");
const PHOTO = { name: "1-PHOTO.jpg", data: "made-up picture" };
const iphoneZip = (text: string) =>
	makeStoredZip([{ name: "_chat.txt", data: text }, PHOTO]);

// ─── What version 0.2.39 saved and stored for them ─────────────────────────

const PEOPLE = "853594f7cc4c68b5";
const ID = "3278c0fc08dec238";
const SECOND_ID = "2190bd161e72b558";

const CHAT_SAMPLE = [
	"406cd9387fe53898",
	"a884085e028a1e4e",
	"245b056157c4ce11",
	"fb71f072a9a39458",
	"9eed9423d1bb2269",
];
const SECOND_SAMPLE = [
	"c0df908d4ae2c8d4",
	"3ee104650c447b27",
	"eb777734af37da0a",
];
const CHAT_FINGERPRINTS = {
	[`${ID}:406cd9387fe53898`]: "83af66401e542f400773c83677512d06c983b386",
	[`${ID}:a884085e028a1e4e`]: "d332df23e0506736759df46174e868c7a9d97510",
	[`${ID}:245b056157c4ce11`]: "1730883645249d1fa4230d4ffc8fce76e1e461f0",
	[`${ID}:fb71f072a9a39458`]: "aa3215b3e9c40597e7211d3b1f2af8f4ccd28f31",
	[`${ID}:9eed9423d1bb2269`]: "b1b88ba13db5e16d917c3e118bb39e15443b58b0",
};

const message = (
	chat: string,
	fingerprint: string,
	author: string,
	sent_at: string,
	content: string,
	has_attachment = false,
): RecordData => ({
	id: `${chat}:${fingerprint}`,
	chat_id: chat,
	author,
	content,
	has_attachment,
	sent_at,
});
const chatRow = (
	id: string,
	title: string,
	message_count: number,
	first_message_date: string,
	last_message_date: string,
): RecordData => ({
	id,
	title,
	participants: ["Fictional A", "Fictional B"],
	message_count,
	first_message_date,
	last_message_date,
});

/** It read 05/06 as the 6th of May, and took the line without an author for
 *  more text of the message above. */
const CHAT_MESSAGES = [
	message(
		ID,
		"406cd9387fe53898",
		"Fictional A",
		"2026-05-06T09:01:00.000Z",
		"one",
	),
	message(
		ID,
		"a884085e028a1e4e",
		"Fictional B",
		"2026-05-06T09:02:00.000Z",
		"two\nover two lines",
	),
	message(
		ID,
		"245b056157c4ce11",
		"Fictional A",
		"2026-06-13T09:03:00.000Z",
		"same words",
	),
	message(
		ID,
		"fb71f072a9a39458",
		"Fictional A",
		"2026-06-13T09:03:00.000Z",
		"same words\n14/06/2026, 09:04 - Fictional B added Fictional C",
	),
	message(
		ID,
		"9eed9423d1bb2269",
		"Fictional B",
		"2026-06-15T09:05:00.000Z",
		"three",
	),
];
const chatOf = (title: string) =>
	chatRow(ID, title, 5, "2026-05-06T09:01:00.000Z", "2026-06-15T09:05:00.000Z");
const SECOND_MESSAGES = [
	message(
		SECOND_ID,
		"c0df908d4ae2c8d4",
		"Fictional A",
		"2026-06-20T10:01:00.000Z",
		"red",
	),
	message(
		SECOND_ID,
		"3ee104650c447b27",
		"Fictional B",
		"2026-06-21T10:02:00.000Z",
		"green",
	),
	message(
		SECOND_ID,
		"eb777734af37da0a",
		"Fictional A",
		"2026-06-22T10:03:00.000Z",
		"blue",
	),
];
const SECOND_ROW = chatRow(
	SECOND_ID,
	"b",
	3,
	"2026-06-20T10:01:00.000Z",
	"2026-06-22T10:03:00.000Z",
);

interface Before {
	/** The export of the syncs before the update. */
	files: Record<string, string | Buffer>;
	position: Record<string, unknown>;
	rows: Record<string, RecordData[]>;
}

/** Two syncs of one chat. The second one saves the sample twice. */
const FINISHED: Before = {
	files: { [FILE]: CHAT },
	position: {
		chats: {
			synced_at: SYNCED_AT,
			fingerprints: { [ID]: "bd34c68c7c5bc470aae7b89473bab1af7f250e37" },
		},
		messages: {
			synced_at: SYNCED_AT,
			chat_identity: {
				aliases: {
					[PEOPLE]: [
						{
							chat_id: ID,
							fingerprint_sample: [...CHAT_SAMPLE, ...CHAT_SAMPLE],
						},
					],
				},
				synced_at: SYNCED_AT,
			},
			fingerprints: CHAT_FINGERPRINTS,
		},
	},
	rows: {
		chats: [chatOf("WhatsApp Chat with Fictional")],
		messages: CHAT_MESSAGES,
	},
};

/** The first sync stopped after its third record: rows, but no position. */
const STOPPED: Before = {
	files: { [FILE]: CHAT },
	position: {},
	rows: {
		chats: [chatOf("WhatsApp Chat with Fictional")],
		messages: CHAT_MESSAGES.slice(0, 2),
	},
};

/** The person chose the 1st of June as the start. It left the messages of the
 *  5th of June out, because it read them as May. */
const SINCE = "2026-06-01T00:00:00.000Z";
const FROM_A_DATE: Before = {
	files: { [FILE]: CHAT },
	position: {
		chats: { synced_at: SYNCED_AT },
		messages: {
			...(FINISHED.position.messages as object),
			fingerprints: Object.fromEntries(
				Object.entries(CHAT_FINGERPRINTS).slice(2),
			),
		},
	},
	rows: { messages: CHAT_MESSAGES.slice(2) },
};

const TWO_CHATS_IDENTITY = {
	aliases: {
		[PEOPLE]: [
			{ chat_id: ID, fingerprint_sample: CHAT_SAMPLE },
			{ chat_id: SECOND_ID, fingerprint_sample: SECOND_SAMPLE },
		],
	},
	synced_at: SYNCED_AT,
};
/** Two chats of the same people. Only the position says which is which. */
const TWO_CHATS: Before = {
	files: { "a.txt": CHAT, "b.txt": SECOND_CHAT },
	position: {
		chats: {
			synced_at: SYNCED_AT,
			fingerprints: {
				[ID]: "6ebdd82299068fc1aa38c9c61f08b13289a9c6f0",
				[SECOND_ID]: "f6778b304f408145d87ae78546c535b8852d26ae",
			},
		},
		messages: {
			synced_at: SYNCED_AT,
			chat_identity: TWO_CHATS_IDENTITY,
			fingerprints: {
				...CHAT_FINGERPRINTS,
				[`${SECOND_ID}:c0df908d4ae2c8d4`]:
					"16dce2c81cf77a91e0f5c130fb917fb85580bc1c",
				[`${SECOND_ID}:3ee104650c447b27`]:
					"d1a22ae8977367991eb2fe48131aa0d3a594ce3e",
				[`${SECOND_ID}:eb777734af37da0a`]:
					"f2d55a986a984e93e9c413e7823af6f2b1c7ac39",
			},
		},
	},
	rows: {
		chats: [chatOf("a"), SECOND_ROW],
		messages: [...CHAT_MESSAGES, ...SECOND_MESSAGES],
	},
};
/** The same, when only `chats` was asked for: the second STATE of the stream
 *  replaces the first, so its position has no fingerprints. */
const TWO_CHATS_WITHOUT_MESSAGES: Before = {
	files: TWO_CHATS.files,
	position: {
		chats: { chat_identity: TWO_CHATS_IDENTITY, synced_at: SYNCED_AT },
	},
	rows: { chats: [chatOf("a"), SECOND_ROW] },
};

const UNDECIDED: Before = {
	files: { [FILE]: TWO_READINGS },
	position: {
		chats: {
			synced_at: SYNCED_AT,
			fingerprints: { [ID]: "c461060a3997330d6f5692ae0ccf4ab78119b534" },
		},
		messages: {
			synced_at: SYNCED_AT,
			chat_identity: {
				aliases: {
					[PEOPLE]: [
						{
							chat_id: ID,
							fingerprint_sample: [
								"25de3d815697c04d",
								"bf13a72b12b571be",
								"d551d9c018bdd3d0",
							],
						},
					],
				},
				synced_at: SYNCED_AT,
			},
			fingerprints: {
				[`${ID}:25de3d815697c04d`]: "fd469c46ae631f71b3b6cb3f57469521f208d8a4",
				[`${ID}:bf13a72b12b571be`]: "6ef5edd043d13792bb49cf17af8b733227b014a6",
				[`${ID}:d551d9c018bdd3d0`]: "ea65be02c9dd1e85afb43e1f6d485f8500d2d48a",
			},
		},
	},
	rows: {
		chats: [
			chatRow(
				ID,
				"WhatsApp Chat with Fictional",
				3,
				"2026-02-03T09:01:00.000Z",
				"2026-04-03T09:03:00.000Z",
			),
		],
		messages: [
			message(
				ID,
				"25de3d815697c04d",
				"Fictional A",
				"2026-02-03T09:01:00.000Z",
				"first",
			),
			message(
				ID,
				"bf13a72b12b571be",
				"Fictional B",
				"2026-03-03T09:02:00.000Z",
				"second",
			),
			message(
				ID,
				"d551d9c018bdd3d0",
				"Fictional A",
				"2026-04-03T09:03:00.000Z",
				"third",
			),
		],
	},
};

const PHOTO_ID = `${ID}:attachment:c6c981b504072ef1`;
const PHOTO_SHA =
	"fd58cd5b19ebac4cc8f510cc6c909c7aa5478a892b47a444a3537f85e534a9eb";
const PHOTO_BLOB = {
	blob_id: "blob-fd58cd5b",
	mime_type: "image/jpeg",
	sha256: PHOTO_SHA,
	size_bytes: 15,
};
/** An iPhone chat with a picture, on a host that takes files. */
const WITH_PICTURE: Before = {
	files: { "Fictional.zip": iphoneZip(IPHONE_CHAT) },
	position: {
		attachments: {
			synced_at: SYNCED_AT,
			fingerprints: { [PHOTO_ID]: "4e7a451b6241e1673b9af702d5de9f0f542203a9" },
		},
		chats: {
			synced_at: SYNCED_AT,
			fingerprints: { [ID]: "b64078dc85b0d0f4af524e4f9d253a24c6951ef1" },
		},
		messages: {
			synced_at: SYNCED_AT,
			chat_identity: {
				aliases: {
					[PEOPLE]: [
						{
							chat_id: ID,
							fingerprint_sample: [
								"d562ae85b3b52563",
								"a9736847315e0ee0",
								"cde91458d281261e",
							],
						},
					],
				},
				synced_at: SYNCED_AT,
			},
			fingerprints: {
				[`${ID}:d562ae85b3b52563`]: "e181f3323900a17707b4a4aebf5581bc39e469c1",
				[`${ID}:a9736847315e0ee0`]: "13239ded8b05a34c94d853c1a6098a1107ee96e3",
				[`${ID}:cde91458d281261e`]: "c544269ab7637f5eb10ff495bec295319bde656b",
			},
		},
	},
	rows: {
		chats: [
			chatRow(
				ID,
				"_chat",
				3,
				"2026-06-15T09:01:00.000Z",
				"2026-06-18T09:06:00.000Z",
			),
		],
		messages: [
			message(
				ID,
				"d562ae85b3b52563",
				"Fictional A",
				"2026-06-15T09:01:00.000Z",
				"one",
			),
			message(
				ID,
				"a9736847315e0ee0",
				"Fictional B",
				"2026-06-16T09:02:00.000Z",
				"two\n\u200e[6/16/26, 9:03:00 AM] Fictional A: \u200e<attached: 1-PHOTO.jpg>",
				true,
			),
			message(
				ID,
				"cde91458d281261e",
				"Fictional B",
				"2026-06-18T09:06:00.000Z",
				"three",
			),
		],
		attachments: [
			{
				id: PHOTO_ID,
				blob_ref: PHOTO_BLOB,
				chat_id: ID,
				content_sha256: PHOTO_SHA,
				content_type: "image/jpeg",
				filename: "1-PHOTO.jpg",
				hydration_error: null,
				hydration_status: "hydrated",
				message_id: `${ID}:a9736847315e0ee0`,
				size_bytes: 15,
			},
		],
	},
};

// ─── Syncs after the update ────────────────────────────────────────────────

interface Kept {
	gaps: Map<string, DetailGapStartEntry>;
	positions: Record<string, unknown>;
	rows: Map<string, Map<string, RecordData>>;
}

const memory = ({ position, rows }: Before): Kept => ({
	gaps: new Map(),
	positions: structuredClone(position),
	rows: new Map(
		["chats", "messages", "attachments"].map((stream) => [
			stream,
			new Map((rows[stream] ?? []).map((row) => [String(row.id), row])),
		]),
	),
});

async function importFolder(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "whatsapp-update-fixture-"));
	t.after(() => rm(dir, { force: true, recursive: true }));
	return dir;
}

async function sync(
	host: Host,
	dir: string,
	kept: Kept,
	files: Before["files"],
	{
		streams = ["chats", "messages"],
		since,
	}: { since?: string; streams?: string[] } = {},
) {
	await rm(dir, { force: true, recursive: true });
	await mkdir(dir);
	for (const [name, content] of Object.entries(files)) {
		await writeFile(join(dir, name), content);
	}
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: streams.map((name) => ({
				name,
				...(since ? { time_range: { since } } : {}),
			})),
			validateRecord,
			isTombstone: (stream, data) =>
				stream === "messages" && data.replaced === true,
			timeRangeFieldFor: consentTimeFieldResolver("whatsapp"),
			collect: (ctx) => collectWhatsApp(dir, ctx),
		},
		kept,
	);
	assert.equal(run.error, undefined, `${host.name}: the sync does not fail`);
	const decision = host.decide(run);
	assert.ok(decision.rows, `${host.name}: the rows are stored`);
	let sent = 0;
	const skips: string[] = [];
	for (const msg of run.messages) {
		if (msg.type === "RECORD") {
			const rows = kept.rows.get(msg.stream);
			if (msg.op === "delete") rows?.delete(String(msg.key));
			else {
				rows?.set(String(msg.key), msg.data);
				sent += 1;
			}
		}
		if (msg.type === "STATE" && decision.positions.includes(msg.stream)) {
			kept.positions[msg.stream] = msg.cursor;
		}
		if (msg.type === "SKIP_RESULT") skips.push(msg.reason);
	}
	return { sent, skips };
}

type Shown = [sentAt: string, author: string | null, text: string];

/** The messages of one chat as a person sees them, in order. */
const shown = (kept: Kept, chat = ID): Shown[] =>
	[...(kept.rows.get("messages")?.values() ?? [])]
		.filter((row) => row.chat_id === chat)
		.map(
			(row): Shown => [
				String(row.sent_at).slice(0, 16),
				row.author as string | null,
				String(row.content),
			],
		)
		.sort((a, b) => (a.join() < b.join() ? -1 : 1));

const CHAT_SHOWN: Shown[] = [
	["2026-06-05T09:01", "Fictional A", "one"],
	["2026-06-05T09:02", "Fictional B", "two\nover two lines"],
	["2026-06-13T09:03", "Fictional A", "same words"],
	["2026-06-13T09:03", "Fictional A", "same words"],
	["2026-06-14T09:04", null, "Fictional B added Fictional C"],
	["2026-06-15T09:05", "Fictional B", "three"],
];
/** The phone gets no deletions, so the message that held two stays there. */
const STAYS_ON_PHONE: Shown = [
	"2026-06-13T09:03",
	"Fictional A",
	"same words\n14/06/2026, 09:04 - Fictional B added Fictional C",
];
const onHost = (host: Host, rows: Shown[], stays: Shown[]): Shown[] =>
	host.carriesDeletions
		? rows
		: [...rows, ...stays].sort((a, b) => (a.join() < b.join() ? -1 : 1));

for (const host of HOSTS) {
	test(`the same export again, then a fuller one with a new person, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(FINISHED);

		// The two messages with a new date, the two of the message that held
		// both, and the chat. Two of the seven rows were right and stay unsent.
		const first = await sync(host, dir, kept, FINISHED.files);
		assert.equal(first.sent, 5);
		assert.deepEqual(shown(kept), onHost(host, CHAT_SHOWN, [STAYS_ON_PHONE]));
		assert.equal(kept.rows.get("chats")?.size, 1);

		const again = await sync(host, dir, kept, FINISHED.files);
		if (host.carriesDeletions) assert.equal(again.sent, 0);
		// The phone's runtime names each deletion as a row it cannot read and
		// keeps the position from before the update, with every sync. That is so
		// without an update too.
		else assert.equal(again.sent, 4);

		// Another first message, another last one, and somebody new speaks, so
		// the list of people is no longer the one the chat was saved under.
		const fuller = [
			"01/06/2026, 08:00 - Fictional B: zero",
			CHAT,
			"16/06/2026, 09:06 - Fictional C: four",
		].join("\n");
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, { "another name.txt": fuller });
			assert.deepEqual(
				shown(kept),
				onHost(
					host,
					[
						["2026-06-01T08:00", "Fictional B", "zero"],
						...CHAT_SHOWN,
						["2026-06-16T09:06", "Fictional C", "four"],
					],
					[STAYS_ON_PHONE],
				),
			);
			assert.deepEqual([...(kept.rows.get("chats")?.keys() ?? [])], [ID]);
			assert.equal(kept.rows.get("chats")?.get(ID)?.message_count, 8);
		}
	});

	test(`a first sync that stopped before the update, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(STOPPED);
		// The desktop app stores nothing of a failed sync.
		if (host.name === "desktop") {
			for (const rows of kept.rows.values()) rows.clear();
		}
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, STOPPED.files);
			assert.deepEqual(shown(kept), CHAT_SHOWN);
			assert.equal(kept.rows.get("chats")?.size, 1);
		}
	});

	test(`a start date, later taken away, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(FROM_A_DATE);
		const files = {
			[FILE]: `31/05/2026, 08:00 - Fictional B: before the start\n${CHAT}`,
		};
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, files, { since: SINCE });
			assert.deepEqual(shown(kept), onHost(host, CHAT_SHOWN, [STAYS_ON_PHONE]));
		}
		for (let i = 0; i < 2; i += 1) {
			await sync(host, dir, kept, files);
			assert.deepEqual(
				shown(kept),
				onHost(
					host,
					[
						["2026-05-31T08:00", "Fictional B", "before the start"],
						...CHAT_SHOWN,
					],
					[STAYS_ON_PHONE],
				),
			);
		}
	});

	for (const [asked, before] of [
		["with", TWO_CHATS],
		["without", TWO_CHATS_WITHOUT_MESSAGES],
	] as const) {
		test(`two chats of the same people, saved ${asked} messages, ${host.name}`, async (t) => {
			const dir = await importFolder(t);
			const kept = memory(before);
			// The names change places: the second chat is now read first.
			const files = {
				"a.txt": `${SECOND_CHAT}\n23/06/2026, 10:04 - Fictional B: white`,
				"b.txt": CHAT,
			};
			for (let i = 0; i < 2; i += 1) {
				await sync(host, dir, kept, files);
				assert.deepEqual(
					shown(kept, ID),
					onHost(
						host,
						CHAT_SHOWN,
						before === TWO_CHATS ? [STAYS_ON_PHONE] : [],
					),
				);
				assert.deepEqual(shown(kept, SECOND_ID), [
					["2026-06-20T10:01", "Fictional A", "red"],
					["2026-06-21T10:02", "Fictional B", "green"],
					["2026-06-22T10:03", "Fictional A", "blue"],
					["2026-06-23T10:04", "Fictional B", "white"],
				]);
				assert.deepEqual(
					new Set(kept.rows.get("chats")?.keys()),
					new Set([ID, SECOND_ID]),
				);
			}
		});
	}

	test(`dates with two readings: told, kept, and settled by a later export, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(UNDECIDED);
		const before = shown(kept);
		const newer = `${TWO_READINGS}\n05/03/2026, 09:04 - Fictional B: fourth`;
		for (const text of [TWO_READINGS, newer]) {
			// Nothing is imported and the person is told; nothing stored goes.
			const { skips } = await sync(host, dir, kept, { [FILE]: text });
			assert.deepEqual(skips, ["date_order_unknown"]);
			assert.deepEqual(shown(kept), before);
		}
		for (let i = 0; i < 2; i += 1) {
			const { skips } = await sync(host, dir, kept, {
				[FILE]: `${newer}\n14/03/2026, 09:05 - Fictional A: fifth`,
			});
			assert.deepEqual(skips, []);
			assert.deepEqual(shown(kept), [
				["2026-03-02T09:01", "Fictional A", "first"],
				["2026-03-03T09:02", "Fictional B", "second"],
				["2026-03-04T09:03", "Fictional A", "third"],
				["2026-03-05T09:04", "Fictional B", "fourth"],
				["2026-03-14T09:05", "Fictional A", "fifth"],
			]);
			assert.equal(kept.rows.get("chats")?.size, 1);
		}
	});

	test(`a stored picture keeps its file and finds its message, ${host.name}`, async (t) => {
		const dir = await importFolder(t);
		const kept = memory(WITH_PICTURE);
		const streams = ["chats", "messages", "attachments"];
		const picture = () => kept.rows.get("attachments")?.get(PHOTO_ID);
		const env = ["PDPP_RS_URL", "RS_URL", "PDPP_BLOB_UPLOAD_TOKEN"] as const;
		const saved = env.map((name) => process.env[name]);
		t.after(() => {
			for (const [i, name] of env.entries()) {
				const value = saved[i];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		// A sync that cannot store files does not empty the stored one.
		for (const name of env) delete process.env[name];
		const { skips } = await sync(host, dir, kept, WITH_PICTURE.files, {
			streams,
		});
		assert.ok(skips.includes("blob_upload_unavailable"));
		assert.deepEqual(picture()?.blob_ref, PHOTO_BLOB);

		process.env.PDPP_RS_URL = "http://127.0.0.1:9";
		process.env.PDPP_BLOB_UPLOAD_TOKEN = "made-up";
		t.mock.method(
			globalThis,
			"fetch",
			async (url: URL, init: { body: AsyncIterable<Uint8Array> }) => {
				const chunks: Uint8Array[] = [];
				for await (const chunk of init.body) chunks.push(chunk);
				const bytes = Buffer.concat(chunks);
				const sha256 = createHash("sha256").update(bytes).digest("hex");
				return Response.json({
					object: "blob",
					blob_id: `blob-${sha256.slice(0, 8)}`,
					mime_type: new URL(url).searchParams.get("mime_type"),
					sha256,
					size_bytes: bytes.byteLength,
				});
			},
		);
		const newer = {
			"Fictional 2.zip": iphoneZip(
				`${IPHONE_CHAT}\n[6/19/26, 9:07:00 AM] Fictional A: four`,
			),
		};
		for (const files of [WITH_PICTURE.files, newer, newer]) {
			await sync(host, dir, kept, files, { streams });
			assert.equal(kept.rows.get("attachments")?.size, 1);
			assert.deepEqual(picture()?.blob_ref, PHOTO_BLOB);
			// It was linked to the message that held two, which is now replaced.
			const linked = kept.rows
				.get("messages")
				?.get(String(picture()?.message_id));
			assert.equal(linked?.content, "\u200e<attached: 1-PHOTO.jpg>");
		}
		assert.ok(shown(kept).some(([, , text]) => text === "four"));
		assert.equal(kept.rows.get("chats")?.size, 1);
	});
}
