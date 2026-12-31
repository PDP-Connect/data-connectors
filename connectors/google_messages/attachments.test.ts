// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The files of the messages, over a made-up phone. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryChat } from "./memory-phone.ts";
import { A, ago, B, chat, msg, NOW, Run } from "./test-support.ts";

const withFiles = (): MemoryChat[] => [
	{
		address: A,
		messages: [
			msg("1", ago(30), { files: ["one"] }),
			msg("2", ago(20), { files: ["two", null] }),
			msg("3", ago(10), { files: ["x".repeat(200)] }),
			msg("4", ago(2)),
		],
	},
	chat(B, 2, 4),
];

const statuses = (run: Run) =>
	run
		.stored("attachments")
		.map((one) => [one.filename, one.hydration_status])
		.sort();

test("each file is fetched once, stored, or named with what happened", async () => {
	const run = new Run(withFiles());
	await run.sync();
	assert.deepEqual(statuses(run), [
		["1-0.jpg", "hydrated"],
		["2-0.jpg", "hydrated"],
		["2-1.jpg", "missing"],
		["3-0.jpg", "too_large"],
	]);
	const two = run
		.stored("attachments")
		.find((one) => one.filename === "2-1.jpg");
	assert.equal(two?.id, `${String(two?.message_id)}_2`);
	assert.deepEqual([...run.files.files.values()].sort(), ["one", "two"]);
	// The pages were read once, and the conversation without files not for them.
	assert.equal(run.read().length, 3);
	const before = run.phone.requests.length;
	assert.ok(before > 0);
	(run.phone.chats[0] as MemoryChat).messages.push(msg("5", NOW - 1000));
	await run.sync();
	assert.equal(
		run.phone.requests.filter((one) => one.kind === "original").length,
		0,
	);
});

test("a failed file is asked again, also when it lies below what is read", async () => {
	const chats = withFiles();
	const run = new Run(chats);
	run.phone.pageSize = 2;
	run.phone.fail(
		"source_unreadable",
		1,
		(one) => one.kind === "original" && one.message === "1",
	);
	await run.sync();
	assert.equal(
		run.stored("attachments").find((one) => one.filename === "1-0.jpg")
			?.hydration_status,
		"failed",
	);
	await run.sync();
	assert.equal(
		run.stored("attachments").find((one) => one.filename === "1-0.jpg")
			?.hydration_status,
		"hydrated",
	);
	assert.deepEqual(
		run.phone.requests.filter((one) => one.kind === "original"),
		[{ kind: "original", message: "1" }],
	);
});

test("a file the phone does not hand over is asked again; a missing one is not", async () => {
	const run = new Run(withFiles());
	run.phone.notReady.add("1");
	await run.sync();
	const one = () =>
		run.stored("attachments").find((each) => each.filename === "1-0.jpg");
	assert.equal(one()?.hydration_status, "failed");
	assert.equal(one()?.hydration_error, "not_ready");
	run.phone.notReady.clear();
	await run.sync();
	assert.equal(one()?.hydration_status, "hydrated");
	assert.deepEqual(
		run.phone.requests.filter((each) => each.kind === "original"),
		[{ kind: "original", message: "1" }],
	);
});

test("without a place for files, only the file stream says so", async () => {
	const run = new Run(withFiles());
	await run.sync({ upload: null });
	assert.deepEqual(run.skips(), [
		{ reason: "file_store_unavailable", stream: "attachments" },
	]);
	assert.equal(run.stored("messages").length, 6);
});

test("files go on in the next sync when the time is up", async () => {
	const run = new Run(withFiles());
	let used = 0;
	await run.sync({ budget: { shouldStop: () => ++used > 3 } }, ["attachments"]);
	assert.ok(run.stored("attachments").length < 4);
	assert.deepEqual(
		run.skips().map((one) => one.reason),
		["attachments_deferred"],
	);
	await run.sync({}, ["attachments"]);
	assert.equal(run.stored("attachments").length, 4);
});

test("the phone is asked ahead for the next eight wanted files, and for no other", async () => {
	const run = new Run([
		{
			address: A,
			messages: Array.from({ length: 12 }, (_, i) =>
				msg(`f${i}`, ago(2, -i), { files: [`file ${i}`] }),
			),
		},
	]);
	run.phone.pageSize = 20;
	// f0 is the newest, and at the end date: it is not asked for.
	const until = new Date(ago(2)).toISOString();
	await run.sync({}, [{ name: "attachments", time_range: { until } }]);
	const asked = run.phone.requests
		.filter((one) => one.kind === "prepare" || one.kind === "original")
		.map((one) => `${one.kind} ${one.message}`);
	const of = (kind: string, from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, i) => `${kind} f${from + i}`);
	assert.deepEqual(asked, [
		...of("prepare", 1, 8),
		...of("original", 1, 8),
		...of("prepare", 9, 11),
		...of("original", 9, 11),
	]);
});
