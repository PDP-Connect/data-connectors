// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
	consentTimeFieldResolver,
	makeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { validateRecord } from "./schemas.ts";

// Poll budgets are read once when index.ts loads; keep the not-ready
// export in the third test to milliseconds.
process.env.PDPP_ANTHROPIC_MAX_POLL_WAIT_MS = "50";
process.env.PDPP_ANTHROPIC_POLL_INTERVAL_MS = "10";
process.env.PDPP_ANTHROPIC_DOWNLOAD_TIMEOUT_MS = "50";
const { collectAnthropic } = await import("./index.ts");

function zip(rows: readonly unknown[]): Buffer {
	const name = Buffer.from("conversations.json");
	const body = Buffer.from(JSON.stringify(rows));
	const compressed = deflateRawSync(body);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x800, 6);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(compressed.length, 18);
	local.writeUInt32LE(body.length, 22);
	local.writeUInt16LE(name.length, 26);
	const entry = Buffer.concat([local, name, compressed]);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0x800, 8);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(compressed.length, 20);
	central.writeUInt32LE(body.length, 24);
	central.writeUInt16LE(name.length, 28);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + name.length, 12);
	end.writeUInt32LE(entry.length, 16);
	return Buffer.concat([entry, central, name, end]);
}

const chat = (uuid: string, messages: unknown) => ({
	uuid,
	name: `fiction ${uuid}`,
	created_at: "2026-01-01T12:00:00.000Z",
	updated_at: "2026-01-02T12:00:00.000Z",
	chat_messages: messages,
});
const message = (uuid: string) => ({
	uuid,
	sender: "human",
	created_at: "2026-01-01T12:00:00.000Z",
	updated_at: "2026-01-01T12:00:00.000Z",
	content: [{ type: "text", text: `fiction ${uuid}` }],
});

interface RunOptions {
	streams: string[];
	orgs: Array<{ uuid: string; capabilities: string[] }>;
	rows: readonly unknown[];
	ready?: boolean;
	state?: Record<string, unknown>;
}

async function run(options: RunOptions) {
	const harness = makeRecordingEmit(validateRecord);
	let exportPosts = 0;
	const snapshots = new Map<string, Buffer>();
	const page = new EventEmitter() as EventEmitter & {
		goto: (url: string) => Promise<null>;
		evaluate: <T, A>(fn: (a: A) => Promise<T> | T, arg?: A) => Promise<T>;
		waitForTimeout: () => Promise<void>;
	};
	page.waitForTimeout = async () => {};
	page.evaluate = async (fn, arg) => {
		const old = globalThis.fetch;
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url.includes("/api/organizations") && !url.includes("export_data"))
				return Response.json(options.orgs);
			if (url.includes("/export_data")) {
				exportPosts += 1;
				const nonce = `fiction-${exportPosts}`;
				snapshots.set(nonce, zip(options.rows));
				return Response.json({ nonce });
			}
			throw new Error("unexpected synthetic fetch");
		};
		try {
			return await fn(arg as never);
		} finally {
			globalThis.fetch = old;
		}
	};
	page.goto = async (url) => {
		if (url.includes("/export/") && options.ready !== false) {
			const payload = [...snapshots.entries()].find(([id]) =>
				url.endsWith(`/${id}`),
			)?.[1];
			assert.ok(payload, "download must refer to a known synthetic snapshot");
			queueMicrotask(() =>
				page.emit("download", {
					saveAs: (path: string) => writeFile(path, payload),
					suggestedFilename: () => "fiction.zip",
				}),
			);
		}
		return null;
	};
	const requested = new Map(options.streams.map((name) => [name, { name }]));
	const selector = makeEmitRecord({
		requested,
		emit: harness.emit,
		emittedAt: "2026-01-03T12:00:00.000Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: consentTimeFieldResolver("anthropic"),
	});
	await collectAnthropic({
		assist: () => {
			throw new Error("assist not expected");
		},
		capture: null,
		completeAssistance: () => Promise.resolve(),
		credentials: {},
		detailGaps: [],
		emit: harness.emit,
		emitRecord: selector.emit,
		isRecordSelected: selector.isSelected,
		emittedAt: "2026-01-03T12:00:00.000Z",
		progress: (text: string, extra: object = {}) =>
			harness.emit({ type: "PROGRESS", message: text, ...extra }),
		requestDetailGapPage: () => Promise.resolve([]),
		requested,
		scope: { streams: options.streams.map((name) => ({ name })) },
		sendInteraction: () => {
			throw new Error("sendInteraction not expected");
		},
		state: options.state ?? {},
		context: {},
		page,
		storeSourceRecords: false,
		testOverrides: { initialDelayMs: 0 },
	} as unknown as Parameters<typeof collectAnthropic>[0]);
	return { messages: harness.protocolMessages, exportPosts };
}

const coverage = (
	messages: Awaited<ReturnType<typeof run>>["messages"],
	stream: string,
) =>
	messages.filter((m) => m.type === "DETAIL_COVERAGE" && m.stream === stream);
type Messages = Awaited<ReturnType<typeof run>>["messages"];

/** The position as the next sync gets it. */
function saved(
	messages: Messages,
	before: Record<string, unknown> = {},
): Record<string, unknown> {
	const state = { ...before };
	for (const m of messages) if (m.type === "STATE") state[m.stream] = m.cursor;
	return state;
}
const cursorOf = (state: Record<string, unknown>, stream: string) =>
	state[stream] as Record<string, unknown> & {
		consumed_export?: { organization_id: string };
		pending_export?: { organization_id: string };
	};
const told = (messages: Messages) =>
	messages.flatMap((m) =>
		m.type === "PROGRESS" && /workspaces with chats/u.test(m.message ?? "")
			? [m.message]
			: [],
	);
const BOTH = ["conversations", "messages"];
const personal = { uuid: "fiction-org-a", capabilities: ["chat"] };
const team = { uuid: "fiction-org-b", capabilities: ["chat"] };
const rows = [chat("c-a", [message("m-a")])];
/** The same position two days later, so that a new export may be requested. */
function twoDaysLater(state: Record<string, unknown>): Record<string, unknown> {
	const then = new Date(Date.now() - 48 * 3_600_000).toISOString();
	return Object.fromEntries(
		Object.entries(state).map(([stream, cursor]) => [
			stream,
			{
				...(cursor as object),
				...((cursor as Record<string, unknown>).last_export_requested_at
					? { last_export_requested_at: then }
					: {}),
			},
		]),
	);
}

test("a second chat organization is not silently left out of a complete sync", async () => {
	const { messages, exportPosts } = await run({
		streams: ["conversations", "messages"],
		orgs: [
			{ uuid: "fiction-org-a", capabilities: ["chat"] },
			{ uuid: "fiction-org-b", capabilities: ["chat"] },
		],
		rows: [chat("c-a", [message("m-a")])],
	});
	// Either both organizations are exported, or the sync must not claim
	// complete conversations/messages coverage for the account.
	assert.ok(
		exportPosts >= 2 || coverage(messages, "conversations").length === 0,
		"one organization's export must not prove the whole account complete",
	);
	assert.ok(
		exportPosts >= 2 || coverage(messages, "messages").length === 0,
		"one organization's export must not prove all messages complete",
	);
});

test("a messages-only sync saves its pending export for the next sync", async () => {
	const first = await run({
		streams: ["messages"],
		orgs: [{ uuid: "fiction-org", capabilities: ["chat"] }],
		rows: [chat("c-1", [message("m-1")])],
		ready: false,
	});
	assert.equal(first.exportPosts, 1);
	const saved: Record<string, unknown> = {};
	for (const m of first.messages)
		if (m.type === "STATE") saved[m.stream] = m.cursor;
	const second = await run({
		streams: ["messages"],
		orgs: [{ uuid: "fiction-org", capabilities: ["chat"] }],
		rows: [chat("c-1", [message("m-1")])],
		ready: false,
		state: saved,
	});
	assert.equal(
		second.exportPosts,
		0,
		"the next sync must resume the pending export, not request another",
	);
});

test("the sync says how many workspaces it leaves out, and names none", async () => {
	const { messages } = await run({
		streams: BOTH,
		orgs: [personal, team],
		rows,
	});
	assert.deepEqual(told(messages), [
		"Your Claude account has 2 workspaces with chats. This sync copies one of them. The other one is not copied.",
	]);
	assert.equal(
		messages.some((m) => m.type === "SKIP_RESULT"),
		false,
		"the chats of the read workspace still count as read",
	);
});

test("the workspace read before is read again when Claude lists them in another order", async () => {
	let state: Record<string, unknown> = {};
	for (const orgs of [
		[personal, team],
		[team, personal],
		[personal, team],
		[team, personal],
	]) {
		const { messages, exportPosts } = await run({
			streams: BOTH,
			orgs,
			rows,
			state: twoDaysLater(state),
		});
		assert.equal(exportPosts, 1);
		assert.equal(coverage(messages, "conversations").length, 0);
		state = saved(messages, state);
		assert.equal(
			cursorOf(state, "conversations").consumed_export?.organization_id,
			personal.uuid,
		);
	}
});

test("a workspace that left the list is not deleted by the export of another one", async () => {
	const first = await run({ streams: BOTH, orgs: [personal], rows });
	assert.equal(coverage(first.messages, "conversations").length, 1);
	let state = saved(first.messages);
	for (let sync = 0; sync < 2; sync += 1) {
		const { messages } = await run({
			streams: BOTH,
			orgs: [team],
			rows: [chat("c-b", [message("m-b")])],
			state: twoDaysLater(state),
		});
		for (const stream of BOTH)
			assert.equal(coverage(messages, stream).length, 0);
		assert.deepEqual(told(messages), []);
		state = saved(messages, state);
	}
});

test("a position of an earlier version keeps its workspace", async () => {
	const requested_at = new Date(Date.now() - 48 * 3_600_000).toISOString();
	const { messages } = await run({
		streams: BOTH,
		orgs: [personal, team],
		rows,
		state: {
			conversations: {
				consumed_export: {
					organization_id: team.uuid,
					nonce: "fiction-old",
					requested_at,
				},
				last_export_requested_at: requested_at,
			},
		},
	});
	assert.equal(
		cursorOf(saved(messages), "conversations").consumed_export?.organization_id,
		team.uuid,
	);
});

test("one workspace beside an API account is still reported complete, sync after sync", async () => {
	const api = { uuid: "fiction-org-api", capabilities: ["api"] };
	let state: Record<string, unknown> = {};
	for (let sync = 0; sync < 3; sync += 1) {
		const { messages, exportPosts } = await run({
			streams: BOTH,
			orgs: [api, personal],
			rows,
			state: twoDaysLater(state),
		});
		assert.equal(exportPosts, 1);
		for (const stream of BOTH)
			assert.equal(coverage(messages, stream).length, 1);
		assert.deepEqual(told(messages), []);
		state = saved(messages, state);
	}
	assert.deepEqual(cursorOf(state, "conversations").export_workspaces, [
		personal.uuid,
	]);
});

test("an unreadable entry in the workspace list withholds completeness", async () => {
	const { messages } = await run({
		streams: BOTH,
		orgs: [personal, null as never],
		rows,
	});
	for (const stream of BOTH) assert.equal(coverage(messages, stream).length, 0);
});

for (const streams of [["messages"], ["projects"], ["account_profile"]]) {
	test(`a sync of ${streams[0]} only asks for one export in a day`, async () => {
		const only = streams[0] as string;
		let state: Record<string, unknown> = {};
		let posts = 0;
		for (const ready of [false, false, false]) {
			const { messages, exportPosts } = await run({
				streams,
				orgs: [personal],
				rows,
				ready,
				state,
			});
			posts += exportPosts;
			assert.ok(
				messages.every((m) => m.type !== "STATE" || m.stream === only),
				"a host refuses a position for a stream nobody asked for",
			);
			for (const m of messages)
				if (exportPosts && m.type === "SKIP_RESULT")
					assert.ok(m.continuation, "a plain skip drops the saved request");
			state = saved(messages, state);
		}
		assert.equal(posts, 1);
		assert.equal(
			cursorOf(state, only).pending_export?.organization_id,
			personal.uuid,
		);
	});
}

test("a read export of messages only is not requested again on the same day", async () => {
	const first = await run({ streams: ["messages"], orgs: [personal], rows });
	const state = saved(first.messages);
	assert.ok(cursorOf(state, "messages").synced_at);
	const second = await run({
		streams: ["messages"],
		orgs: [personal],
		rows,
		ready: false,
		state,
	});
	assert.equal(second.exportPosts, 0);
});

test("a request saved with messages is used when chats are asked for later", async () => {
	const first = await run({
		streams: ["messages"],
		orgs: [personal],
		rows,
		ready: false,
	});
	const second = await run({
		streams: BOTH,
		orgs: [personal],
		rows,
		ready: false,
		state: saved(first.messages),
	});
	assert.equal(second.exportPosts, 0);
});
