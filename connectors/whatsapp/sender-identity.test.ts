// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

type Row = Record<string, unknown>;
type Kept = {
	state: Record<string, unknown>;
	chats: Map<string, Row>;
	messages: Map<string, Row>;
};
const empty = (): Kept => ({
	state: {},
	chats: new Map(),
	messages: new Map(),
});
const lines = (start: number, end: number, name = "Fictional Ben") =>
	Array.from({ length: end - start + 1 }, (_, i) => {
		const n = start + i;
		return `14/01/2024, 10:${String(n).padStart(2, "0")} - ${n % 2 ? "Fictional Ana" : name}: invented message ${n}`;
	}).join("\n");
async function run(kept: Kept, files: Record<string, string>) {
	const dir = await mkdtemp(join(tmpdir(), "wa-ordinary-fidelity-"));
	try {
		await Promise.all(
			Object.entries(files).map(([name, body]) =>
				writeFile(join(dir, name), body),
			),
		);
		const result = await runConnectorProtocolSubprocess({
			cwd: packageRoot,
			entrypoint: connectorEntrypoint("whatsapp"),
			env: {
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
				TZ: "UTC",
				WHATSAPP_EXPORT_DIR: dir,
			},
			start: {
				type: "START",
				scope: { streams: [{ name: "chats" }, { name: "messages" }] },
				state: kept.state,
			},
		});
		assert.ok(
			result.messages.some(
				(m) => m.type === "DONE" && m.status === "succeeded",
			),
		);
		assert.ok(
			!result.messages.some((m) => m.type === "SKIP_RESULT"),
			"ordinary fixtures should yield no skip",
		);
		for (const m of result.messages) {
			if (m.type === "STATE") kept.state[m.stream] = m.cursor;
			else if (
				m.type === "RECORD" &&
				m.op !== "delete" &&
				(m.stream === "chats" || m.stream === "messages")
			)
				kept[m.stream].set(String(m.data.id), m.data);
		}
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
}
function onlyChat(kept: Kept) {
	assert.equal(
		kept.chats.size,
		1,
		"the overlapping exports reconcile to one chat",
	);
	return [...kept.chats.values()][0]!;
}

const ids = (kept: Kept) => [...kept.messages.keys()].sort();
const rename = (body: string, old: string, next: string) =>
	body.replaceAll(" - " + old + ":", " - " + next + ":");
const BEN = "Fictional Ben",
	ANA = "Fictional Ana",
	NEW = "Fictional Benjamin";
const base = lines(1, 10);
test("overlap keeps sender message ids, changes displayed name, and rename back keeps ids", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	const before = ids(kept);
	await run(kept, { "chat.txt": rename(base, BEN, NEW) });
	assert.deepEqual(ids(kept), before);
	assert.equal(
		[...kept.messages.values()].filter((m) => m.author === NEW).length,
		5,
	);
	await run(kept, { "chat.txt": base });
	assert.deepEqual(ids(kept), before);
	assert.equal(
		[...kept.messages.values()].filter((m) => m.author === BEN).length,
		5,
	);
});
test("two simultaneous distinct sender renames preserve all ids", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	const before = ids(kept);
	await run(kept, {
		"chat.txt": rename(rename(base, BEN, NEW), ANA, "Fictional Annie"),
	});
	assert.deepEqual(ids(kept), before);
});
test("one-to-one filename rename keeps chat and message ids", async () => {
	const kept = empty();
	await run(kept, { "WhatsApp Chat with Fictional Ben.txt": base });
	const before = ids(kept),
		chat = onlyChat(kept).id;
	await run(kept, {
		"WhatsApp Chat with Fictional Benjamin.txt": rename(base, BEN, NEW),
	});
	assert.equal(onlyChat(kept).id, chat);
	assert.deepEqual(ids(kept), before);
});
test("short same-minute messages are not mistaken for a different sender's identity", async () => {
	const kept = empty();
	const anchors = [
		"anchor one about meeting",
		"anchor two about travel",
		"anchor three about dinner",
	]
		.map((v) => "14/01/2024, 10:00 - Fictional Ana: " + v)
		.join("\n");
	const replies = (name: string) =>
		["yes", "ok", "thanks"]
			.map((v) => "14/01/2024, 10:00 - " + name + ": " + v)
			.join("\n");
	await run(kept, { "chat.txt": replies(BEN) + "\n" + anchors });
	const before = ids(kept);
	await run(kept, { "chat.txt": anchors + "\n" + replies(NEW) });
	assert.equal(kept.messages.size, 9);
	assert.ok(before.every((id) => kept.messages.has(id)));
});
test("old display name reused while renamed person present does not collide", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	const before = ids(kept);
	const renamed = rename(base, BEN, NEW);
	await run(kept, { "chat.txt": renamed });
	assert.deepEqual(ids(kept), before);
	await run(kept, {
		"chat.txt":
			renamed + "\n14/01/2024, 10:10 - Fictional Ben: invented message 10",
	});
	assert.equal(kept.messages.size, 11);
	const extra = ids(kept).filter((id) => !before.includes(id));
	assert.equal(extra.length, 1);
	await run(kept, {
		"chat.txt":
			renamed + "\n14/01/2024, 10:10 - Fictional Ben: invented message 10",
	});
	assert.equal(kept.messages.size, 11);
	assert.equal(
		[...kept.messages.values()].filter((m) => m.author === BEN).length,
		1,
	);
});
test("a short older export after a rename finds the ids stored under the old name", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	const before = ids(kept);
	await run(kept, { "chat.txt": rename(base, BEN, NEW) });
	// Only two of the renamed sender's messages: too few to prove a return.
	await run(kept, { "chat.txt": lines(1, 5) });
	assert.deepEqual(ids(kept), before);
	await run(kept, { "chat.txt": rename(base, BEN, NEW) });
	assert.deepEqual(ids(kept), before);
});
test("disjoint windows stay distinct", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": lines(1, 8) });
	await run(kept, { "chat.txt": lines(20, 28, NEW) });
	assert.equal(kept.chats.size, 2);
	assert.equal(kept.messages.size, 17);
});

test("legacy chat identity without sender samples preserves old behavior then seeds evidence", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	for (const cursor of Object.values(kept.state)) {
		const identity = (cursor as { chat_identity?: Record<string, unknown> })
			.chat_identity;
		if (identity) delete identity.senders;
	}
	await run(kept, { "chat.txt": rename(base, BEN, NEW) });
	assert.equal(
		kept.messages.size,
		15,
		"legacy state does not guess at a rename",
	);
	const afterLegacy = ids(kept);
	await run(kept, { "chat.txt": rename(base, BEN, "Fictional Benji") });
	assert.deepEqual(
		ids(kept),
		afterLegacy,
		"the preceding import seeded distinctive sender evidence",
	);
});

test("text repeated elsewhere in the chat cannot prove a rename", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	const renamed = rename(base, BEN, NEW);
	await run(kept, {
		"chat.txt":
			renamed + "\n14/01/2024, 10:11 - Fictional Ana: invented message 2",
	});
	assert.equal(
		kept.messages.size,
		16,
		"one missing qualifying old sample blocks the whole match",
	);
});

test("two disappeared senders matching one new name remain distinct", async () => {
	const kept = empty();
	await run(kept, { "chat.txt": base });
	await run(kept, { "chat.txt": rename(rename(base, BEN, NEW), ANA, NEW) });
	assert.equal(
		kept.messages.size,
		20,
		"one-to-two ambiguity cannot take over either old canonical identity",
	);
});

test("sender samples bounded at 32 per sender and 500 senders, no message text saved", async () => {
	const { scanWhatsAppChatIdentity, scanSenderEvidence } = await import(
		"./parsers.ts"
	);
	const { resolveSenders } = await import("./sender-identity.ts");
	for (const count of [2, 501]) {
		const source = Array.from({ length: count }, (_, i) =>
			Array.from(
				{ length: 35 },
				(_, n) =>
					"14/01/2024, 10:00 - Fictional Sender " +
					i +
					": distinctive invented text " +
					i +
					" item " +
					n,
			),
		).flat();
		const summary = scanWhatsAppChatIdentity("fixture.txt", () => source);
		assert.ok(summary.dateOrder);
		const candidates = summary.senderSamples ?? new Map();
		const evidence = await scanSenderEvidence(
			source,
			summary.dateOrder,
			[...candidates.values()].flat(),
		);
		const result = resolveSenders(
			"fictional",
			[],
			new Set(summary.participants),
			candidates,
			evidence,
			{ first: summary.firstSentAt, last: summary.lastSentAt },
		);
		assert.equal(result.entries.length, Math.min(count, 500));
		assert.ok(result.entries.every((s) => s.sample.length === 32));
		const saved = JSON.stringify(result.entries);
		assert.ok(!saved.includes("distinctive invented text"));
		console.log(
			"sender sample state",
			result.entries.length,
			"senders:",
			Buffer.byteLength(saved),
			"bytes",
		);
	}
});
