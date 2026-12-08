// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Widening a connection's selected resources must deliver the labels and
 * threads that earlier runs skipped. `makeEmitRecord` drops records outside
 * `resources`; a fingerprint saved for a dropped record would say "already
 * sent" and the record would never arrive.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type {
	FetchMessageObject,
	ImapFlow,
	ListResponse,
	MessageEnvelopeObject,
} from "imapflow";
import { emitLabelsStream, makeEmitRecord, runAllMailPasses } from "./index.ts";
import type { StreamRequest } from "./types.ts";

const FROZEN_NOW = "2026-04-21T00:00:00.000Z";

function withResources(
	stream: string,
	resources: readonly string[],
): Map<string, StreamRequest> {
	return new Map([[stream, { name: stream, resources: [...resources] }]]);
}

async function captureStdout<T>(
	run: () => Promise<T>,
): Promise<{ messages: Record<string, unknown>[]; result: T }> {
	const originalWrite = globalThis.process.stdout.write;
	const messages: Record<string, unknown>[] = [];
	globalThis.process.stdout.write = ((data: string): boolean => {
		if (typeof data === "string") {
			try {
				messages.push(JSON.parse(data) as Record<string, unknown>);
			} catch {
				// Ignore non-protocol output.
			}
		}
		return true;
	}) as typeof process.stdout.write;
	try {
		return { messages, result: await run() };
	} finally {
		globalThis.process.stdout.write = originalWrite;
	}
}

function gatedEmit(
	requested: Map<string, StreamRequest>,
	sent: string[],
): ReturnType<typeof makeEmitRecord> {
	const resFilters = new Map<string, Set<string> | null>();
	for (const [name, scope] of requested) {
		resFilters.set(name, scope.resources ? new Set(scope.resources) : null);
	}
	return makeEmitRecord(
		resFilters,
		FROZEN_NOW,
		() => undefined,
		(msg) => {
			if (msg.type === "RECORD") {
				sent.push(String(msg.key));
			}
			return Promise.resolve();
		},
	);
}

test("labels: adding a label to the selection sends the label skipped before", async () => {
	const client = {
		list: () =>
			Promise.resolve([{ path: "Work" }, { path: "Home" }] as ListResponse[]),
	} as unknown as ImapFlow;

	const sent1: string[] = [];
	const requested1 = withResources("labels", ["Work"]);
	const pass1 = await captureStdout(() =>
		emitLabelsStream(client, gatedEmit(requested1, sent1), {}, requested1),
	);
	assert.deepEqual(sent1, ["Work"]);
	const labelsState = pass1.messages.find(
		(m) => m.type === "STATE" && m.stream === "labels",
	);
	assert.ok(labelsState);

	const sent2: string[] = [];
	const requested2 = withResources("labels", ["Work", "Home"]);
	await captureStdout(() =>
		emitLabelsStream(
			client,
			gatedEmit(requested2, sent2),
			{ labels: labelsState.cursor },
			requested2,
		),
	);
	assert.deepEqual(sent2, ["Home"]);
});

function makeMsg(uid: number, threadId: string): FetchMessageObject {
	const envelope: MessageEnvelopeObject = {
		date: new Date("2026-04-20T10:00:00.000Z"),
		subject: "Test subject",
		from: [{ name: "Alice", address: "alice@example.com" }],
		to: [{ name: "Bob", address: "bob@example.com" }],
		cc: [],
		bcc: [],
		messageId: `<msg-${uid}@example.com>`,
	};
	return {
		seq: uid,
		uid,
		emailId: `gmmsgid-${uid}`,
		threadId,
		flags: new Set<string>(["\\Seen"]),
		labels: new Set<string>(["\\Inbox"]),
		envelope,
		internalDate: new Date("2026-04-20T10:00:05.000Z"),
		size: 1024,
		headers: Buffer.from(""),
		bodyStructure: { type: "multipart/mixed", childNodes: [] },
	} as FetchMessageObject;
}

function allMailMailbox(): ListResponse {
	return {
		delimiter: "/",
		flags: new Set(["\\All"]),
		listed: true,
		name: "All Mail",
		path: "[Gmail]/All Mail",
		pathAsListed: "[Gmail]/All Mail",
		parent: ["[Gmail]"],
		parentPath: "[Gmail]",
		specialUse: "\\All",
		subscribed: true,
	};
}

async function threadsPass(
	resources: readonly string[],
	state: Record<string, unknown>,
): Promise<{ sent: string[]; state: Record<string, unknown> | undefined }> {
	const sent: string[] = [];
	const requested = withResources("threads", resources);
	const threads = [makeMsg(1, "a1"), makeMsg(2, "b2")];
	const client: Pick<
		ImapFlow,
		"close" | "download" | "fetch" | "fetchOne" | "mailbox" | "search"
	> = {
		close: mock.fn(),
		download: () => {
			throw new Error("download must not be called without attachments");
		},
		fetchOne: () => {
			throw new Error("fetchOne must not be called without bodies");
		},
		search: mock.fn(async () => []),
		mailbox: {
			delimiter: "/",
			exists: 2,
			flags: new Set<string>(),
			path: "[Gmail]/All Mail",
			uidNext: 3,
			uidValidity: 123n,
		},
		async *fetch() {
			for (const m of threads) {
				yield m;
			}
		},
	};
	const { messages } = await captureStdout(() =>
		runAllMailPasses(client, allMailMailbox(), state, {
			emitRecord: gatedEmit(requested, sent),
			emittedAt: FROZEN_NOW,
			requested,
		}),
	);
	const threadsState = messages.find(
		(m) => m.type === "STATE" && m.stream === "threads",
	);
	return {
		sent,
		state: threadsState?.cursor as Record<string, unknown> | undefined,
	};
}

test("threads: adding a thread to the selection sends the thread skipped before", async () => {
	const pass1 = await threadsPass(["a1"], {});
	assert.deepEqual(pass1.sent, ["a1"]);
	assert.ok(pass1.state);

	const pass2 = await threadsPass(["a1", "b2"], {
		threads: pass1.state,
	});
	assert.deepEqual(pass2.sent, ["b2"]);
});
