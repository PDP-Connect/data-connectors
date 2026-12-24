// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Codex keeps a session's file in one of four forms: in the dated folders of
 * sessions/ or flat in archived_sessions/, and as `.jsonl` or `.jsonl.zst`.
 * It moves a file between them during normal use. These tests check that every
 * form is read, and that a change of form sends nothing again.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { CodexArtifactLedger } from "./artifact-ledger.ts";
import { scanRollouts } from "./index.ts";
import { selectRolloutFiles } from "./parsers.ts";
import type { RolloutAggregate, RolloutFileCursor } from "./types.ts";

const A = "019d922d-c38b-7e11-ae99-9187af386148";
const B = "029d922d-c38b-7e11-ae99-9187af386149";
const C = "039d922d-c38b-7e11-ae99-9187af386150";
const DAY = "2026-04-15";

const nameOf = (id: string, day = DAY) => `rollout-${day}T12-26-06-${id}.jsonl`;
const activePath = (home: string, id: string) =>
	join(home, "sessions", ...DAY.split("-"), nameOf(id));
const archivedPath = (home: string, id: string, day = DAY) =>
	join(home, "archived_sessions", nameOf(id, day));

function line(type: string, payload: unknown): string {
	return `${JSON.stringify({ type, timestamp: `${DAY}T17:34:00.000Z`, payload })}\n`;
}
const message = (text: string) =>
	line("response_item", {
		type: "message",
		role: "user",
		content: [{ text }],
	});
const session = (id: string, ...texts: string[]) =>
	line("session_meta", { id, cwd: "/repo" }) + texts.map(message).join("");

async function put(path: string, body: string | Buffer): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, body);
	// Whole seconds, so that `compress` can copy the time exactly.
	const now = Math.floor(Date.now() / 1000);
	await utimes(path, now, now);
}

/** Replace `path` by `path.zst` with the same modification time, as Codex does. */
async function compress(path: string): Promise<string> {
	const { atime, mtime } = await stat(path);
	const target = `${path}.zst`;
	await writeFile(target, zstdCompressSync(await readFile(path)));
	await utimes(target, atime, mtime);
	await rm(path);
	return target;
}

const newHome = () => mkdtemp(join(tmpdir(), "pdpp-codex-forms-"));

async function collect(
	home: string,
	state?: Record<string, unknown>,
	since?: string,
) {
	const { code, messages } = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: { CODEX_HOME: home, PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0" },
		start: {
			type: "START",
			scope: {
				streams: [
					{ name: "messages", ...(since ? { time_range: { since } } : {}) },
				],
			},
			...(state ? { state: { messages: state } } : {}),
		},
	});
	assert.equal(code, 0);
	const next = messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(next);
	const records = messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === "messages" ? [m.data] : [],
	);
	return {
		state: next.cursor as Record<string, unknown>,
		records,
		texts: records.map((r) => r.content).sort(),
		skips: messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [m.reason] : [],
		),
	};
}

test("every form of a session file is read, with the same records as the plain file", async () => {
	const plainHome = await newHome();
	await Promise.all(
		[A, B, C].map((id) =>
			put(activePath(plainHome, id), session(id, `text ${id}`)),
		),
	);

	const home = await newHome();
	await put(archivedPath(home, A), session(A, `text ${A}`));
	await put(archivedPath(home, B), session(B, `text ${B}`));
	await compress(archivedPath(home, B));
	await put(activePath(home, C), session(C, `text ${C}`));
	await compress(activePath(home, C));

	const expected = await collect(plainHome);
	const actual = await collect(home);
	const byId = (records: Record<string, unknown>[]) =>
		records.toSorted((x, y) => String(x.id).localeCompare(String(y.id)));
	assert.equal(expected.records.length, 3);
	assert.deepEqual(byId(actual.records), byId(expected.records));
	assert.deepEqual(actual.skips, []);
});

test("archiving, compressing and restoring a collected session sends only what was added", async () => {
	const home = await newHome();
	await put(activePath(home, A), session(A, "one", "two"));
	let run = await collect(home);
	assert.deepEqual(run.texts, ["one", "two"]);

	await mkdir(join(home, "archived_sessions"));
	await rename(activePath(home, A), archivedPath(home, A));
	run = await collect(home, run.state);
	assert.deepEqual(run.texts, [], "archived");

	const compressed = await compress(archivedPath(home, A));
	run = await collect(home, run.state);
	assert.deepEqual(run.texts, [], "compressed");

	// Codex restores the plain file before it appends to it.
	await rm(compressed);
	await put(activePath(home, A), session(A, "one", "two", "three"));
	run = await collect(home, run.state);
	assert.deepEqual(run.texts, ["three"], "restored and continued");
});

test("text added to a session just before it was compressed is still collected", async () => {
	const home = await newHome();
	await put(activePath(home, A), session(A, "one"));
	const first = await collect(home);

	await put(activePath(home, A), session(A, "one", "two"));
	await compress(activePath(home, A));
	assert.deepEqual((await collect(home, first.state)).texts, ["two"]);
});

test("an unchanged compressed session is not unpacked again", async () => {
	const home = await newHome();
	await put(activePath(home, A), session(A, "one"));
	const path = await compress(activePath(home, A));
	const first = await collect(home);

	// Unpacking these bytes would fail and be reported.
	const { atime, mtime, size } = await stat(path);
	await writeFile(path, Buffer.alloc(size));
	await utimes(path, atime, mtime);
	const second = await collect(home, first.state);
	assert.deepEqual(second.texts, []);
	assert.deepEqual(second.skips, []);
});

test("a damaged compressed session is reported, read later from its new place, and then no longer reported", async () => {
	const home = await newHome();
	await put(activePath(home, B), session(B, "fine"));
	await put(activePath(home, A), session(A, "one"));
	const path = await compress(activePath(home, A));
	const whole = await readFile(path);
	await writeFile(path, whole.subarray(0, whole.length - 8));

	const first = await collect(home);
	assert.ok(first.texts.includes("fine"), "other sessions continue");
	assert.deepEqual(first.skips, ["rollout_source_read_error"]);

	await rm(path);
	await put(archivedPath(home, A), session(A, "one"));
	const second = await collect(home, first.state);
	assert.deepEqual(second.texts, ["one"]);
	assert.deepEqual(second.skips, []);
	assert.deepEqual((await collect(home, second.state)).skips, []);
});

test("a readable copy in another folder is used when the first copy is damaged", async () => {
	const home = await newHome();
	await put(`${activePath(home, A)}.zst`, "not compressed");
	await put(archivedPath(home, A), session(A, "one"));
	const run = await collect(home);
	assert.deepEqual(run.texts, ["one"]);
});

test("an unfinished last line of a compressed session is reported on every run and read once finished", async () => {
	const home = await newHome();
	await put(activePath(home, A), session(A, "one") + message("two").trimEnd());
	const path = await compress(activePath(home, A));
	const first = await collect(home);
	const second = await collect(home, first.state);
	for (const run of [first, second])
		assert.deepEqual(run.skips, ["truncated_jsonl_tail"]);
	assert.deepEqual([...first.texts, ...second.texts], ["one"]);

	await rm(path);
	await put(activePath(home, A), session(A, "one", "two"));
	assert.deepEqual((await collect(home, second.state)).texts, ["two"]);
});

test("a compressed session says that its file was not saved, unless it was saved before", async () => {
	const home = await newHome();
	await put(activePath(home, A), session(A, "one"));
	const scan = async (fileCursors: Record<string, RolloutFileCursor>) => {
		const newFileCursors: Record<string, RolloutFileCursor> = {};
		const rolloutAggregates = new Map<string, RolloutAggregate>();
		await scanRollouts({
			activeQuietMs: 0,
			captureFile: async () => ({ status: "captured", sha256: digest }),
			captureLedger: new CodexArtifactLedger({ enabled: true }),
			emitRecord: () => {},
			fileCursors,
			fileMtimes: {},
			newFileCursors,
			newMtimes: {},
			requested: new Map([["sessions", { name: "sessions" }]]),
			rolloutAggregates,
			roots: [{ baseDir: join(home, "sessions"), label: "sessions" }],
			scanStartedAtMs: Date.now(),
			seenCursorKeysThisScan: new Set(),
			sourceGaps: {},
		});
		return {
			capture: rolloutAggregates.get(A)?.artifactCapture,
			cursors: newFileCursors,
		};
	};
	const digest = createHash("sha256")
		.update(await readFile(activePath(home, A)))
		.digest("hex");
	const plain = await scan({});
	assert.equal(plain.capture, "captured");

	await compress(activePath(home, A));
	assert.equal((await scan({})).capture, "unavailable");
	const later = await scan(plain.cursors);
	assert.equal(later.capture, undefined);
	assert.equal(later.cursors[A]?.captured_sha256, digest);
});

test("a chosen start date also applies to archived sessions", async () => {
	const home = await newHome();
	await put(archivedPath(home, A, "2026-03-01"), session(A, "old"));
	await put(archivedPath(home, B), session(B, "new"));
	const run = await collect(home, undefined, "2026-04-10T00:00:00.000Z");
	assert.deepEqual(run.texts, ["new"]);
});

test("the plain file wins while both forms of one session are present", () => {
	assert.deepEqual(
		selectRolloutFiles([
			`${nameOf(A)}.zst`,
			nameOf(A),
			`${nameOf(B)}.zst`,
			`${nameOf(C)}.bak`,
			"notes.jsonl.zst",
		]),
		[nameOf(A), `${nameOf(B)}.zst`],
	);
});
