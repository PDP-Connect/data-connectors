// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Random series of syncs: time running out, conversations that do not answer,
 * new messages, edits and reactions, replies, messages of one millisecond,
 * messages on the way, groups whose id changes or whose member leaves, and a
 * new phone that numbers every row anew, and a server that does not take a
 * file or whose limit for one is raised. At the end the stored records equal the
 * phone, each once.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	ReferenceBlobUploadFailure,
	type ReferenceBlobUploadFn,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collect, STREAMS } from "./collect.ts";
import {
	ME,
	type MemoryChat,
	type MemoryMessage,
	MemoryPhone,
	memoryStore,
} from "./memory-phone.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const START = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 60 * 60_000;

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return Math.floor((state / 0x100000000) * n);
	};
}

function world(rng: (n: number) => number) {
	let clock = START;
	let serial = 0;
	const tick = () => {
		clock += (1 + rng(60)) * HOUR;
		return clock;
	};
	const message = (from: string): MemoryMessage => {
		const key = `k${serial++}`;
		return {
			key,
			ms: tick(),
			text: `text ${key}`,
			from: rng(3) === 0 ? ME : from,
			...(rng(5) === 0
				? { files: [`file ${key}`.padEnd(6 + (serial % 6), "!")] }
				: {}),
		};
	};
	/** One more message, now and then a twin of the last or a reply to it. */
	const add = (chat: MemoryChat, from: string, mine = message(from)) => {
		const last = chat.messages.at(-1);
		const what = rng(8);
		// Some way back: a target is on the same page or a few further down.
		const target = chat.messages.at(-1 - rng(10)) ?? last;
		if (
			what === 1 &&
			target &&
			target.status !== 5 &&
			mine.status !== 5 &&
			mine.ms - target.ms < 3 * 24 * HOUR
		)
			mine.replyTo = target.key;
		chat.messages.push(mine);
		// Twins arrive together.
		if (what === 0 && mine.status !== 5)
			chat.messages.push({ ...message(from), ms: mine.ms, from: mine.from });
	};
	let membersChanged = false;
	const chats: MemoryChat[] = [];
	const addChat = () => {
		const address = `+1555555${String(1000 + chats.length)}`;
		const chat: MemoryChat = {
			...(rng(4) === 0
				? {
						group: {
							id: `g${serial++}`,
							members: [address, `${address}1`, `${address}2`],
						},
						transport: "rcs",
					}
				: { address }),
			folder: (["inbox", "inbox", "archive"] as const)[rng(3)] ?? "inbox",
			messages: [],
		};
		for (let i = rng(14); i > 0; i--) add(chat, address);
		chats.push(chat);
	};
	for (let i = 2 + rng(4); i > 0; i--) addChat();
	/** Something happens on the phone. */
	const change = () => {
		const chat = chats[rng(chats.length)] as MemoryChat;
		const from = chat.address ?? (chat.group?.members[0] as string);
		if (chat.group && rng(3) === 0) chat.group.id = `g${serial++}`;
		if (chat.group && chat.group.members.length > 1 && rng(5) === 0) {
			chat.group.members.pop();
			membersChanged = true;
		}
		const recent = chat.messages
			.filter((one) => one.ms > clock - 24 * HOUR)
			.at(-1);
		// What was on the way went out, and has the time of going out.
		for (const one of chats.flatMap((other) => other.messages))
			if (one.status === 5) {
				one.status = 2;
				one.ms = tick();
			}
		const what = rng(6);
		if (what === 0) addChat();
		else if (what === 1 && recent) {
			// An edit or a reaction arrives with the next message.
			recent.text = `${recent.text} edited`;
			add(chat, from);
		} else if (what === 2 && recent) {
			recent.reaction = "👍";
			add(chat, from);
		} else if (what === 3)
			add(chat, ME, { ...message(ME), from: ME, status: 5 });
		else for (let i = 1 + rng(4); i > 0; i--) add(chat, from);
	};
	/** A new phone cannot know a group again that lost a member since. */
	const canMovePhones = () => !membersChanged;
	return { chats, change, canMovePhones, now: () => clock + HOUR };
}

async function journey(seed: number, host: Host): Promise<void> {
	const rng = random(seed);
	const { chats, change, canMovePhones, now } = world(rng);
	const phone = new MemoryPhone(chats);
	// A page that ends inside a millisecond holds one less.
	phone.pageSize = 4 + rng(3);
	const files = memoryStore();
	/** Of its own, so that the limit draws nothing from the phone's history. */
	const limits = random(seed * 7919);
	/** Some files are above it, until it is raised. */
	let maxFileBytes = limits(2) === 0 ? 1000 : 6 + limits(3);
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map() };
	const rows = new Map<string, Map<string, RecordData>>();

	/** The server takes every file, or now and then none. */
	const flaky: ReferenceBlobUploadFn = async (args) => {
		if (rng(4) === 0)
			throw new ReferenceBlobUploadFailure(
				(["http_4xx", "http_5xx", "transport"] as const)[rng(3)] ?? "transport",
				"made-up refusal",
			);
		return await files.upload(args);
	};

	const sync = async (
		requests: number,
		upload = files.upload,
		isDated = false,
	) => {
		let left = requests;
		const since = new Date(START + rng(20) * 24 * HOUR).toISOString();
		const run = await runOnce(
			{
				host,
				manifest: MANIFEST,
				streams: isDated
					? STREAMS.map((name) =>
							name === "messages" || name === "attachments"
								? { name, time_range: { since } }
								: name,
						)
					: [...STREAMS],
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
				collect: (ctx) =>
					collect(ctx, {
						phone,
						upload,
						maxFileBytes,
						now,
						budget: { shouldStop: () => left-- <= 0 },
					}),
			},
			kept,
		);
		assert.equal(run.error, undefined);
		const decision = host.decide(run);
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				const stream = rows.get(message.stream) ?? new Map();
				const before = stream.get(String(message.key))?.reply_to_id;
				if (before)
					assert.equal(message.data.reply_to_id, before, "a reply lost");
				// The desktop app keeps no place beside a notice, so what it stored
				// may be in no saved place, and be fetched again.
				if (
					host.name !== "desktop" &&
					stream.get(String(message.key))?.hydration_status === "hydrated"
				)
					assert.equal(
						message.data.hydration_status,
						"hydrated",
						"a stored file replaced",
					);
				stream.set(String(message.key), message.data);
				rows.set(message.stream, stream);
			}
			if (
				message.type === "STATE" &&
				decision.positions.includes(message.stream)
			)
				kept.positions[message.stream] = message.cursor;
		}
	};

	for (let step = 0; step < 7; step++) {
		if (step > 0) change();
		// Never lowered: a file read under a lower limit is not looked at again.
		if (limits(4) === 0)
			maxFileBytes = Math.min(1000, maxFileBytes + limits(3));
		if (rng(4) === 0 && canMovePhones()) phone.renumber();
		if (rng(3) === 0) {
			const chat = rng(chats.length);
			phone.fail("phone_not_answering", 1 + rng(2), (one) => one.chat === chat);
		}
		await sync(
			rng(2) === 0 ? rng(6) : Number.POSITIVE_INFINITY,
			rng(3) === 0 ? flaky : files.upload,
			// Now and then a start date; the next sync without it reads all again.
			rng(8) === 0,
		);
		phone.heal();
	}
	// Two quiet syncs after a last change.
	change();
	maxFileBytes = 1000;
	for (const one of chats.flatMap((chat) => chat.messages))
		if (one.status === 5) one.status = 2;
	await sync(Number.POSITIVE_INFINITY);
	await sync(Number.POSITIVE_INFINITY);

	const stored = [...(rows.get("messages")?.values() ?? [])];
	const source = chats.flatMap((chat) => chat.messages);
	const line = (text: unknown, sentAt: unknown, reacted: boolean) =>
		`${sentAt}|${text}|${reacted}`;
	// A message that changed while on the way was never stored before.
	assert.deepEqual(
		stored
			.map((one) =>
				line(one.text, one.sent_at, (one.reactions as []).length > 0),
			)
			.sort(),
		source
			.map((one) =>
				line(one.text, new Date(one.ms).toISOString(), Boolean(one.reaction)),
			)
			.sort(),
		"messages",
	);
	assert.equal(rows.get("conversations")?.size, chats.length, "conversations");
	const textOf = new Map(source.map((one) => [one.key, one.text]));
	const byId = new Map(stored.map((one) => [one.id, one]));
	const conversationOf = new Map(stored.map((one) => [one.text, one]));
	for (const chat of chats) {
		const used = new Set(
			chat.messages.map(
				(one) => conversationOf.get(one.text)?.conversation_id as string,
			),
		);
		assert.ok(used.size <= 1, "one conversation per chat");
		for (const one of chat.messages.filter((each) => each.replyTo)) {
			const target = conversationOf.get(one.text)?.reply_to_id;
			assert.equal(
				byId.get(target as string)?.text,
				textOf.get(one.replyTo as string),
				"reply",
			);
		}
	}
	const expectedFiles = source
		.flatMap((one) => {
			const message = conversationOf.get(one.text);
			return (one.files ?? []).map((bytes, index) => {
				const id = `${message?.id}_${index + 1}`;
				const blob = {
					blob_id: `blob-${id}`,
					mime_type: "image/jpeg",
					sha256: "a".repeat(64),
					size_bytes: String(bytes).length,
				};
				return {
					id,
					message_id: message?.id,
					conversation_id: message?.conversation_id,
					filename: `${one.key}-${index}.jpg`,
					content_type: blob.mime_type,
					size_bytes: blob.size_bytes,
					width: 10,
					height: 10,
					sent_at: new Date(one.ms).toISOString(),
					content_sha256: blob.sha256,
					hydration_status: "hydrated",
					hydration_error: null,
					blob_ref: blob,
				};
			});
		})
		.sort((a, b) => a.id.localeCompare(b.id));
	assert.deepEqual(
		[...(rows.get("attachments")?.values() ?? [])].sort((a, b) =>
			String(a.id).localeCompare(String(b.id)),
		),
		expectedFiles,
		"attachments",
	);
	assert.deepEqual(
		[...files.files.values()].sort(),
		source.flatMap((one) => one.files ?? []).sort(),
		"files stored",
	);
}

test("random series of syncs end with every message and file once", async () => {
	for (let seed = 1; seed <= 300; seed++) {
		const host = HOSTS[seed % HOSTS.length] as Host;
		try {
			await journey(seed, host);
		} catch (error) {
			assert.fail(`seed ${seed} (${host.name}): ${String(error)}`);
		}
	}
});
