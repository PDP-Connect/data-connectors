// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	appleSecFromUnixMs,
	buildChatDbFixture,
	type FixtureMessage,
} from "./fixtures.ts";

const DAY = 86400;
const NOW = appleSecFromUnixMs(Date.now() - DAY * 1000);
const READ = NOW - DAY;
const iso = (appleSeconds: number) =>
	new Date((appleSeconds + 978307200) * 1000).toISOString();

function message(
	rowid: number,
	id: string,
	daysAgo: number,
	dateReadAppleSec?: number | bigint,
): FixtureMessage {
	return {
		rowid,
		guid: id,
		chatId: 1,
		dateAppleSec: NOW - daysAgo * DAY,
		handleRowid: 10,
		isFromMe: false,
		text: "Invented message " + id,
		...(dateReadAppleSec === undefined ? {} : { dateReadAppleSec }),
	};
}
async function sync(
	messages: FixtureMessage[],
	position?: Record<string, unknown>,
) {
	const dir = await mkdtemp(join(tmpdir(), "imessage-ordinary-fixture-"));
	try {
		const dbPath = join(dir, "chat.db");
		buildChatDbFixture(dbPath, {
			chatIds: [1],
			handles: [{ id: "invented-handle", rowid: 10 }],
			messages,
		});
		const run = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: connectorEntrypoint("imessage"),
			env: {
				IMESSAGE_DB_PATH: dbPath,
				PDPP_BLOB_UPLOAD_TOKEN: "",
				PDPP_RS_URL: "",
				RS_URL: "",
			},
			start: {
				type: "START",
				scope: { streams: [{ name: "messages" }] },
				state: position ? { messages: position } : {},
			},
		});
		const rows = run.messages
			.filter(
				(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
					m.type === "RECORD" && m.stream === "messages",
			)
			.map((m) => m.data);
		const state = run.messages.find(
			(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
				m.type === "STATE" && m.stream === "messages",
		);
		assert.ok(state, "ordinary completed messages position");
		assert.ok(
			!run.messages.some((m) => m.type === "SKIP_RESULT"),
			"ordinary synthetic rows were readable",
		);
		return { rows, position: state.cursor as Record<string, unknown> };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
const ids = (result: Awaited<ReturnType<typeof sync>>) =>
	result.rows.map((r) => r.id).sort();

test("dated rows restored below the unchanged saved head are read once; ordinary appends do not reread history", async () => {
	const old = message(1, "old", 40),
		head = message(3, "head", 0),
		added = message(2, "restored", 30);
	const first = await sync([old, head]);
	const second = await sync([old, added, head], first.position);
	assert.deepEqual(ids(second), ["head", "old", "restored"]);
	assert.equal(second.position.known_row_count, "3");
	const third = await sync([old, added, head], second.position);
	assert.deepEqual(ids(third), ["head"]);
	const append = message(4, "append", 0);
	const fourth = await sync([old, added, head, append], third.position);
	assert.deepEqual(ids(fourth), ["append", "head"]);
	assert.equal(fourth.position.known_row_count, "4");
});

test("read receipts on old messages arrive even when seconds and nanos share the watermark; unchanged boundary is quiet", async () => {
	const old1 = message(1, "old-1", 40),
		old2 = message(2, "old-2", 30),
		head = message(3, "head", 0);
	const first = await sync([old1, old2, head]);
	const read1 = { ...old1, dateReadAppleSec: READ };
	const second = await sync([read1, old2, head], first.position);
	assert.deepEqual(ids(second), ["head", "old-1"]);
	assert.equal(second.rows.find((r) => r.id === "old-1")?.date_read, iso(READ));
	assert.equal(
		second.position.last_read_nanos,
		(BigInt(READ) * 1000000000n).toString(),
	);
	const read2 = { ...old2, dateReadAppleSec: BigInt(READ) * 1000000000n };
	const third = await sync([read1, read2, head], second.position);
	assert.deepEqual(ids(third), ["head", "old-1", "old-2"]);
	assert.equal(third.rows.find((r) => r.id === "old-2")?.date_read, iso(READ));
	assert.notEqual(
		third.position.read_boundary_signature,
		second.position.read_boundary_signature,
	);
	const fourth = await sync([read1, read2, head], third.position);
	assert.deepEqual(ids(fourth), ["head"]);
});

test("future-dated read receipt never pushes the watermark past a later ordinary read", async () => {
	const future = message(1, "future", 40, NOW + 30 * DAY),
		old = message(2, "old", 30),
		head = message(3, "head", 0);
	const first = await sync([future, old, head]);
	assert.equal(first.position.last_read_nanos, "0");
	const second = await sync(
		[future, { ...old, dateReadAppleSec: READ }, head],
		first.position,
	);
	assert.deepEqual(ids(second), ["head", "old"]);
	assert.equal(second.rows.find((r) => r.id === "old")?.date_read, iso(READ));
	assert.equal(
		second.position.last_read_nanos,
		(BigInt(READ) * 1000000000n).toString(),
	);
});

test("a position of the previous version receives one full baseline reread, then normal incremental window", async () => {
	const old = message(1, "old", 40, READ),
		head = message(2, "head", 0);
	const first = await sync([old, head]);
	const legacy = { ...first.position };
	delete legacy.known_row_count;
	delete legacy.last_read_nanos;
	delete legacy.read_boundary_signature;
	const second = await sync([old, head], legacy);
	assert.deepEqual(ids(second), ["head", "old"]);
	assert.equal(second.position.known_row_count, "2");
	const third = await sync([old, head], second.position);
	assert.deepEqual(ids(third), ["head"]);
});
