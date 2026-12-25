// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { connectorDir, repoRoot } from "./connector-paths.ts";
import {
	fallbackReasons,
	type HeldPositionList,
	heldPositionProblems,
	watchHeldPositions,
} from "./held-position.ts";

const list = JSON.parse(
	readFileSync(new URL("held-positions.json", import.meta.url), "utf8"),
) as HeldPositionList;

function held(...messages: EmittedMessage[]): string[] {
	const run = watchHeldPositions();
	for (const message of messages) {
		run.observe(message);
	}
	return run.held();
}

const position = (stream: string): EmittedMessage => ({
	type: "STATE",
	stream,
	cursor: { after: 1 },
});
// The type asks for a stream; a connector that is not type-checked can omit it.
const skip = (reason: string, stream?: string) =>
	({
		type: "SKIP_RESULT",
		...(stream === undefined ? {} : { stream }),
		reason,
		message: "Not read.",
	}) as EmittedMessage;

const CONTINUES = {
	boundary: "notes",
	considered: 5,
	covered: 5,
	owner: "runtime",
	remaining: true,
	slice_end: 5,
	slice_start: 0,
} as const;

test("a position and a plain skip for one stream are found, in either order", () => {
	assert.deepEqual(held(position("notes"), skip("bad_row", "notes")), [
		"notes bad_row",
	]);
	assert.deepEqual(held(skip("bad_row", "notes"), position("notes")), [
		"notes bad_row",
	]);
});

test("a skip that names no stream holds every position", () => {
	assert.deepEqual(held(position("notes"), skip("gave_up")), [
		"(every stream) gave_up",
	]);
	assert.deepEqual(held(skip("gave_up")), []);
});

test("the other calls, another stream and a withheld position are fine", () => {
	assert.deepEqual(held(skip("page_failed", "notes")), []);
	assert.deepEqual(held(position("notes"), skip("page_failed", "files")), []);
	assert.deepEqual(
		held(position("notes"), {
			type: "PROGRESS",
			stream: "notes",
			message: "Copied.",
		}),
		[],
	);
	assert.deepEqual(
		held(position("notes"), {
			type: "SKIP_RESULT",
			stream: "notes",
			reason: "notes_deferred",
			message: "More comes with the next sync.",
			continuation: CONTINUES,
		}),
		[],
	);
});

test("the runtime's own skips for a refused row and a failed list count too", () => {
	assert.deepEqual(
		held(position("notes"), skip("stream_collection_failed", "notes")),
		["notes stream_collection_failed"],
	);
	assert.deepEqual(
		held(position("notes"), {
			...skip("shape_check_failed", "notes"),
			diagnostics: { id: "1", issues: [], record: { id: "1" } },
		} as EmittedMessage),
		["notes shape_check_failed"],
	);
});

test("a case of a refused row or a failed list stands with its reason", () => {
	const needed = Object.entries(list.cases)
		.filter(([, cases]) =>
			Object.keys(cases).some((item) =>
				/ (?:shape_check_failed|stream_collection_failed)$/u.test(item),
			),
		)
		.map(([connector]) => connector);
	assert.deepEqual(Object.keys(list.why).sort(), needed.sort());
	for (const [connector, why] of Object.entries(list.why)) {
		assert.match(why, /wave 8/u, connector);
	}
});

test("a planned stop is reported for the desktop app, and is not a case", () => {
	const run = watchHeldPositions();
	run.observe(position("notes"));
	run.observe({
		...skip("notes_deferred", "notes"),
		continuation: CONTINUES,
	} as EmittedMessage);
	assert.deepEqual(run.held(), []);
	assert.deepEqual(run.heldByDesktop(), ["notes notes_deferred"]);
});

test("the plain skip that itemNotRead falls back to is not a new case", () => {
	const source = `
		await ctx.itemNotRead({
			message: "One line could not be read.",
			otherwise: {
				diagnostics: { at: { file: "a", line: 1 } },
				recovery_hint: { action: "retry_by_runtime" },
				reason: "line_unreadable",
			},
			reason: "source_unrepresentable",
			recordKey: "a:1",
			stream: "notes",
		});
		await ctx.emit({ type: "SKIP_RESULT", stream: "notes", reason: "plain" });
	`;
	assert.deepEqual([...fallbackReasons(source)], ["line_unreadable"]);
});

test("the list only shrinks: a new case and a gone case both fail", () => {
	const listed = { "notes a": "x.test.ts", "notes b": "y.test.ts" };
	assert.deepEqual(
		heldPositionProblems(new Set(["notes a"]), listed, "x.test.ts"),
		[],
	);
	assert.deepEqual(
		heldPositionProblems(new Set(["notes c"]), listed, "x.test.ts"),
		[
			'new: "notes c": "x.test.ts"',
			'gone, remove it from held-positions.json: "notes a"',
		],
	);
	// Another test file may show the same case; it is already listed.
	assert.deepEqual(
		heldPositionProblems(new Set(["notes a"]), listed, "z.test.ts"),
		[],
	);
});

test("every listed case names a test file that still runs the connector", () => {
	for (const [connector, cases] of Object.entries(list.cases)) {
		for (const testFile of new Set(Object.values(cases))) {
			const path = join(connectorDir(connector), testFile);
			assert.ok(existsSync(path), `${path} is gone; remove its cases`);
		}
	}
});

test("a new connector has a test that is watched", () => {
	const recorder =
		/\b(?:makeRecordingEmit|runConnectorProtocolSubprocess|watchConnectorRun)\(/u;
	// The index, not the directory: other tests put short-lived connectors there.
	const index = JSON.parse(
		readFileSync(join(repoRoot, "connector-implementation-index.json"), "utf8"),
	) as { connectors: { entry: string }[] };
	const unwatched = index.connectors
		.map(({ entry }) => basename(dirname(entry)))
		.sort()
		.filter((connector) => {
			const dir = connectorDir(connector);
			return !readdirSync(dir, { encoding: "utf8", recursive: true })
				.filter((name) => /(?:\.test|test-support)\.ts$/u.test(name))
				.map((name) => readFileSync(join(dir, name), "utf8"))
				// Vitest does not start the test file itself, so the check sees no name.
				.some((test) => recorder.test(test) && !test.includes('from "vitest"'));
		});
	assert.deepEqual(
		unwatched,
		[...list.unwatched],
		"run the connector with makeRecordingEmit, runConnectorProtocolSubprocess or watchConnectorRun in one of its tests; a watched connector leaves `unwatched` in held-positions.json",
	);
});
