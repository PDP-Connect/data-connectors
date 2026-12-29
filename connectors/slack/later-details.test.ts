// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Reactions and attachments that were chosen after the messages, and one
// conversation that Slack no longer describes. Invented data only.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, before, test } from "node:test";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	FINGERPRINT_EXCLUDE,
	readWithAfter,
	runRequestedStreams,
	type StreamDeps,
} from "./index.ts";
import { fetchDmReadStates, resetSlackApiGovernor } from "./slack-api.ts";

const TS = "1760000010.000001";

interface Emitted {
	stream: string;
	data: Record<string, unknown>;
}

function makeDeps(
	db: DatabaseSync,
	streams: readonly string[],
	emitted: Emitted[],
): StreamDeps {
	return {
		db,
		emit: () => Promise.resolve(),
		emitRecord: (stream, data) => {
			emitted.push({ stream, data: data as Record<string, unknown> });
			return Promise.resolve();
		},
		emittedAt: "2026-01-01T00:00:00.000Z",
		failedStreams: new Set(),
		fingerprintCursors: new Map(
			streams.map((stream) => [
				stream,
				openFingerprintCursor(undefined, {
					excludeFromFingerprint:
						FINGERPRINT_EXCLUDE[stream as keyof typeof FINGERPRINT_EXCLUDE] ??
						[],
				}),
			]),
		),
		progress: () => Promise.resolve(),
		requested: new Map<string, StreamScope>(
			streams.map((name) => [name, { name }]),
		),
	};
}

async function runStreams(
	db: DatabaseSync,
	streams: readonly string[],
	emitted: Emitted[],
	state: Record<string, unknown>,
	afterChunkId: number,
) {
	const deps = makeDeps(db, streams, emitted);
	return runRequestedStreams(
		deps,
		state,
		{} as Parameters<typeof runRequestedStreams>[2],
		() => Promise.resolve(),
		{ afterChunkId },
	);
}

function messageDb(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec(
		"CREATE TABLE MESSAGE (CHANNEL_ID TEXT, TS TEXT, THREAD_TS TEXT, IS_PARENT INTEGER, TXT TEXT, NUM_FILES INTEGER, DATA BLOB, CHUNK_ID INTEGER)",
	);
	db.prepare("INSERT INTO MESSAGE VALUES (?, ?, NULL, 1, ?, 0, ?, 1)").run(
		"CFAKE",
		TS,
		"fictional message",
		JSON.stringify({
			text: "fictional message",
			type: "message",
			user: "UFAKE",
			reactions: [{ name: "tada", count: 1, users: ["UFAKE"] }],
			attachments: [{ fallback: "fictional attachment" }],
		}),
	);
	return db;
}

test("what was read with the messages is remembered per stream and channel", () => {
	const run = (scopes: Record<string, string[] | null>) =>
		new Map<string, StreamScope>(
			Object.entries(scopes).map(([name, resources]) => [
				name,
				{ name, ...(resources ? { resources } : {}) },
			]),
		);
	const all = run({ messages: null, reactions: null });
	assert.deepEqual(readWithAfter(all, undefined, true), { reactions: null });
	// An archive that could not be read still owes its reactions.
	assert.deepEqual(readWithAfter(all, undefined, false), {});
	const everything = { read_with: { reactions: null } };
	assert.deepEqual(readWithAfter(all, everything, false), { reactions: null });
	// The position moves without the reactions: they are owed again.
	assert.deepEqual(readWithAfter(run({ messages: null }), everything, true), {});
	// The messages of one channel: the other channels kept their place.
	const one = run({ messages: ["C1"], reactions: null });
	assert.deepEqual(readWithAfter(one, everything, true), { reactions: null });
	assert.deepEqual(readWithAfter(one, undefined, true), { reactions: ["C1"] });
	// All messages, but the reactions of one channel only.
	assert.deepEqual(
		readWithAfter(run({ messages: null, reactions: ["C1"] }), everything, true),
		{ reactions: ["C1"] },
	);
	const wider = { read_with: { reactions: ["C1"] } };
	assert.deepEqual(readWithAfter(all, wider, false), {});
	assert.deepEqual(readWithAfter(all, wider, true), { reactions: null });
	assert.deepEqual(readWithAfter(new Map(), wider, true), wider.read_with);
});

test("reactions and attachments switched on later reach messages already read", async () => {
	const db = messageDb();
	try {
		// Sync 1: only messages was chosen. The caller then saves the channel
		// cursor and the newest read chunk, exactly as collect() does when
		// allRowsSettled is true.
		const first: Emitted[] = [];
		const result = await runStreams(db, ["messages"], first, {}, 0);
		assert.equal(result.allRowsSettled, true);
		assert.deepEqual(
			first.map((r) => r.stream),
			["messages"],
		);
		const state = {
			messages: {
				channel_last_ts: result.channelMaxTs,
				last_ts: result.maxMessageTs,
				read_chunk_ids: { archive: 1 },
				read_since: null,
			},
		};

		// The person now switches reactions and message_attachments on.
		// Two healthy syncs must deliver the children of the message that
		// was already read; nothing about it changed in Slack.
		for (let sync = 0; sync < 2; sync += 1) {
			const emitted: Emitted[] = [];
			await runStreams(
				db,
				["messages", "reactions", "message_attachments"],
				emitted,
				state,
				1,
			);
			assert.deepEqual(
				emitted
					.filter((r) => r.stream !== "messages")
					.map((r) => r.stream)
					.sort(),
				["message_attachments", "reactions"],
				`sync ${String(sync + 2)}: children of an already-read message are still missing`,
			);
		}
	} finally {
		db.close();
	}
});

// The Slack API governor paces requests with real timers; resolve pacing
// waits instantly, as slack-api.test.ts does.
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_SET_TIMEOUT = globalThis.setTimeout;
before(() => {
	globalThis.setTimeout = new Proxy(ORIGINAL_SET_TIMEOUT, {
		apply: (_target, _thisArg, callArgs: unknown[]) => {
			const [handler, , ...args] = callArgs as [
				TimerHandler,
				number?,
				...unknown[],
			];
			if (typeof handler === "function") {
				queueMicrotask(() => (handler as (...a: unknown[]) => void)(...args));
			}
			const handle = ORIGINAL_SET_TIMEOUT(() => undefined, 0);
			clearTimeout(handle);
			return handle;
		},
	});
});
afterEach(() => {
	globalThis.fetch = ORIGINAL_FETCH;
	resetSlackApiGovernor();
});

test("one conversation Slack will not describe does not block every DM read state", async () => {
	// DLEFT is a group DM the person has left; Slack answers
	// channel_not_found for it on every sync. DOPEN is an ordinary DM.
	globalThis.fetch = (url) => {
		const channel = new URL(String(url)).searchParams.get("channel");
		const body =
			channel === "DLEFT"
				? { ok: false, error: "channel_not_found" }
				: {
						ok: true,
						channel: {
							last_read: TS,
							unread_count: 2,
							unread_count_display: 2,
						},
					};
		return Promise.resolve(
			new Response(JSON.stringify(body), { status: 200 }),
		);
	};

	for (let sync = 0; sync < 2; sync += 1) {
		const states = await fetchDmReadStates("xoxc-fake", "fake-cookie", [
			"DLEFT",
			"DOPEN",
		]);
		assert.deepEqual(
			states.map((s) => s.channelId),
			["DOPEN"],
			`sync ${String(sync + 1)}: the readable DM's read state is still blocked`,
		);
	}
});