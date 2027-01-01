// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The files of the messages, over a made-up phone. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ReferenceBlobUploadFailure,
	type ReferenceBlobUploadFailureKind,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import type { CollectDependencies } from "./collect.ts";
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

/** `n` messages with a file each, one a day, the newest `newestAgo` days old. */
const manyFiles = (n: number, newestAgo: number): MemoryChat => ({
	address: A,
	messages: Array.from({ length: n }, (_, i) =>
		msg(`f${i}`, ago(newestAgo + i), { files: [`file ${i}`] }),
	),
});

/** A server that takes no file for which `isRefused`. */
const refusing = (
	run: Run,
	kind: ReferenceBlobUploadFailureKind,
	isRefused: (recordKey: string) => boolean = () => true,
): CollectDependencies["upload"] => {
	return async (args) => {
		if (isRefused(args.recordKey))
			throw new ReferenceBlobUploadFailure(kind, "made-up refusal");
		return await run.files.upload(args);
	};
};

const originals = (run: Run) =>
	run.phone.requests.filter((one) => one.kind === "original").length;

const hydrated = (run: Run) =>
	run.stored("attachments").filter((one) => one.hydration_status === "hydrated")
		.length;

test("a file the server did not take is fetched again by the next sync", async () => {
	const run = new Run([manyFiles(2, 10)]);
	await run.sync({ upload: refusing(run, "transport") });
	assert.deepEqual(
		run.stored("attachments").map((one) => one.hydration_error),
		["upload_transport", "upload_transport"],
	);
	await run.sync();
	assert.equal(hydrated(run), 2);
});

test("five files in a row that the server does not take end the walk of the files", async () => {
	const run = new Run([manyFiles(12, 10)]);
	run.phone.pageSize = 20;
	await run.sync({ upload: refusing(run, "http_5xx") }, ["attachments"]);
	assert.equal(originals(run), 5);
	assert.ok(run.said("The server did not take the last files."));
	await run.sync({}, ["attachments"]);
	assert.equal(hydrated(run), 12);
});

test("files that are never taken are not forgotten and hold nothing up", async () => {
	const run = new Run([manyFiles(230, 10)]);
	run.phone.pageSize = 8;
	const upload = refusing(run, "http_4xx", (key) => key.endsWith("_1"));
	for (let i = 0; i < 60; i++) {
		await run.sync({ upload }, ["attachments"]);
		assert.ok(originals(run) <= 10, `one sync fetched ${originals(run)}`);
	}
	await run.sync({}, ["attachments"]);
	for (let i = 0; i < 60; i++) await run.sync({}, ["attachments"]);
	assert.equal(hydrated(run), 230);
});

test("files behind refused ones are reached", async () => {
	const run = new Run([manyFiles(20, 10)]);
	run.phone.pageSize = 4;
	// The six newest are refused for good.
	const bad = new Set<string>();
	const upload = refusing(run, "http_4xx", (key) => {
		if (bad.size < 6) bad.add(key);
		return bad.has(key);
	});
	for (let i = 0; i < 6; i++) await run.sync({ upload }, ["attachments"]);
	assert.equal(hydrated(run), 14);
});

test("three files in a row without an answer end the walk of the files", async () => {
	const run = new Run([manyFiles(6, 10)]);
	run.phone.pageSize = 8;
	run.phone.fail(
		"phone_not_answering",
		Number.POSITIVE_INFINITY,
		(one) => one.kind === "original",
	);
	await run.sync({}, ["attachments"]);
	assert.equal(originals(run), 3);
	run.phone.heal();
	await run.sync({}, ["attachments"]);
	assert.equal(hydrated(run), 6);
});

test("a request to slow down part way through the files keeps what is stored", async () => {
	const run = new Run([manyFiles(6, 10)]);
	run.phone.pageSize = 8;
	run.phone.fail("rate_limited", 1, (one) => one.message === "f3");
	await run.sync({}, ["attachments"]);
	assert.equal(originals(run), 4);
	assert.equal(hydrated(run), 3);
	await run.sync({}, ["attachments"]);
	assert.equal(hydrated(run), 6);
});

const oneFile = (run: Run) => run.stored("attachments")[0];
const state = (run: Run) => [
	oneFile(run)?.hydration_status,
	oneFile(run)?.hydration_error,
];

test("a file three syncs in a row did not get from the phone is missing, and left", async () => {
	const run = new Run([manyFiles(1, 10)]);
	run.phone.notReady.add("f0");
	for (let sync = 1; sync <= 2; sync++) {
		await run.sync();
		assert.deepEqual(state(run), ["failed", "not_ready"], `sync ${sync}`);
	}
	await run.sync();
	assert.deepEqual(state(run), ["missing", "not_ready"]);
	await run.sync();
	assert.equal(originals(run), 0);
});

test("a failed upload or network is not counted, and is tried for ever", async () => {
	const run = new Run([manyFiles(1, 10)]);
	run.phone.notReady.add("f0");
	await run.sync();
	await run.sync();
	run.phone.fail("source_unavailable", 1, (one) => one.kind === "original");
	await run.sync();
	// The count begins again: two more syncs do not end it.
	await run.sync();
	await run.sync();
	assert.deepEqual(state(run), ["failed", "not_ready"]);
	run.phone.notReady.clear();
	for (let sync = 0; sync < 5; sync++)
		await run.sync({ upload: refusing(run, "transport") });
	assert.deepEqual(state(run), ["failed", "upload_transport"]);
	await run.sync();
	assert.equal(oneFile(run)?.hydration_status, "hydrated");
});

test("a saved entry without a number of tries counts as one", async () => {
	const run = new Run([manyFiles(1, 10)]);
	run.phone.notReady.add("f0");
	await run.sync();
	const saved = run.kept.positions.attachments as Record<
		string,
		{ retry: unknown[][] }
	>;
	for (const position of Object.values(saved))
		for (const entry of position.retry) entry.length = 2;
	await run.sync();
	await run.sync();
	assert.deepEqual(state(run), ["missing", "not_ready"]);
});

test("a file walk takes its newest from all messages, not from those with a file", async () => {
	const messages = [
		msg("photo", ago(60), { files: ["one"] }),
		...Array.from({ length: 12 }, (_, i) => msg(`t${i}`, ago(20 + i))),
	];
	const run = new Run([{ address: A, messages }]);
	// The newest page holds no file; the messages walk has read it for both.
	await run.sync();
	await run.sync();
	assert.deepEqual(run.read(), []);
	messages.push(msg("new", ago(19)));
	await run.sync();
	assert.ok(run.read().length <= 5, `${run.read().length} pages`);
});

test("a failed file whose message is gone is asked for no more", async () => {
	const chats = [manyFiles(2, 10)];
	const run = new Run(chats);
	run.phone.notReady.add("f1");
	await run.sync({}, ["attachments"]);
	chats[0]?.messages.pop();
	await run.sync({}, ["attachments"]);
	assert.equal(run.read().length, 1);
	await run.sync({}, ["attachments"]);
	assert.deepEqual(run.read(), []);
});

const statusOf = (run: Run, key: string) =>
	run.stored("attachments").find((one) => one.filename === `${key}-0.jpg`)
		?.hydration_status;

for (const [name, lose, back] of [
	[
		"the phone no longer has it",
		(_run: Run, chats: MemoryChat[]) => {
			const [first] = chats[0]?.messages ?? [];
			if (first) first.files = [null];
		},
		false,
	],
	[
		"the phone does not hand it over",
		(run: Run) => void run.phone.notReady.add("f0"),
		true,
	],
] as const)
	test(`a full read leaves a stored file in place when ${name}`, async () => {
		// The second one is older than the start date of the first sync.
		const chats = [manyFiles(1, 10)];
		chats[0]?.messages.push(msg("old", ago(60), { files: ["old"] }));
		const run = new Run(chats);
		const since = new Date(ago(50)).toISOString();
		await run.sync({}, [{ name: "attachments", time_range: { since } }]);
		assert.equal(hydrated(run), 1);
		lose(run, chats);
		for (let sync = 1; sync <= 4; sync++) {
			await run.sync({}, ["attachments"]);
			assert.equal(statusOf(run, "f0"), "hydrated", `sync ${sync}`);
		}
		assert.equal(statusOf(run, "old"), "hydrated");
		if (!back) return;
		// Asked three times in all, then left as it is stored.
		run.phone.notReady.clear();
		await run.sync({}, ["attachments"]);
		assert.equal(originals(run), 0);
	});

test("a failed file is still asked again after a full read", async () => {
	const chats = [manyFiles(1, 10)];
	chats[0]?.messages.push(msg("old", ago(60), { files: ["old"] }));
	const run = new Run(chats);
	const since = new Date(ago(50)).toISOString();
	await run.sync({ upload: refusing(run, "transport") }, [
		{ name: "attachments", time_range: { since } },
	]);
	await run.sync({}, ["attachments"]);
	assert.equal(hydrated(run), 2);
});

for (const [status, file] of [
	["missing", null],
	["too_large", "x".repeat(200)],
] as const)
	test(`an older file than the start date gets its record when it is ${status}`, async () => {
		const chats = [manyFiles(1, 10)];
		chats[0]?.messages.push(msg("old", ago(60), { files: [file] }));
		const run = new Run(chats);
		const since = new Date(ago(50)).toISOString();
		await run.sync({}, [{ name: "attachments", time_range: { since } }]);
		await run.sync({}, ["attachments"]);
		assert.equal(statusOf(run, "old"), status);
	});

for (const [status, lose] of [
	["missing", [null]],
	["too_large", ["x".repeat(200)]],
] as const)
	test(`a full refresh leaves a stored file that is now ${status}`, async () => {
		for (const host of HOSTS) {
			const chats = [manyFiles(1, 10)];
			const run = new Run(chats);
			await run.sync({}, ["attachments"], host);
			const [first] = chats[0]?.messages ?? [];
			if (first) first.files = [...lose];
			await run.sync({}, ["attachments"], host, true);
			// A host that sends no saved place cannot say what is stored.
			if (host.fullRefreshGetsState)
				assert.equal(statusOf(run, "f0"), "hydrated", host.name);
		}
	});

test("unreadable files without a reported size stop after three syncs", async () => {
	const run = new Run([
		{
			address: A,
			messages: [msg("f0", ago(10), { files: ["one"], fileSizes: [null] })],
		},
	]);
	run.phone.fail("source_unreadable", 10, (one) => one.kind === "original");
	for (let sync = 0; sync < 2; sync++) {
		await run.sync();
		assert.deepEqual(state(run), ["failed", "source_unreadable"]);
	}
	await run.sync();
	assert.deepEqual(state(run), ["missing", "source_unreadable"]);
	await run.sync();
	assert.equal(originals(run), 0);
});

test("unreadable files with a reported size remain retryable", async () => {
	const run = new Run([manyFiles(1, 10)]);
	run.phone.fail("source_unreadable", 10, (one) => one.kind === "original");
	for (let sync = 0; sync < 5; sync++) {
		await run.sync();
		assert.deepEqual(state(run), ["failed", "source_unreadable"]);
		assert.equal(originals(run), 1);
	}
});

test("the file request cannot exceed the connector's memory ceiling", async () => {
	const ceiling = 512 * 1024 * 1024;
	const run = new Run([manyFiles(1, 10)]);
	run.phone.fetchOriginal = async (_message, _part, maxBytes) => {
		assert.equal(maxBytes, ceiling);
		return { kind: "too_large", sizeBytes: ceiling + 1 };
	};
	await run.sync({ maxFileBytes: ceiling * 2 });
	assert.equal(oneFile(run)?.hydration_status, "too_large");
});

const MiB = 1024 * 1024;
const OLD = { maxFileBytes: 100 };
const NEW = { maxFileBytes: 300 };
const big = "b".repeat(200);

/** A file above the old limit between two that are not. */
const oneBig = (): MemoryChat[] => [
	{
		address: A,
		messages: [
			msg("small", ago(30), { files: ["one"] }),
			msg("big", ago(20), { files: [big] }),
			msg("unsized", ago(15), { files: [big], fileSizes: [null] }),
			msg("gone", ago(12), { files: [null] }),
			msg("later", ago(10), { files: ["two"] }),
		],
	},
];

const asked = (run: Run) =>
	run.phone.requests
		.filter((one) => one.kind === "original")
		.map((one) => one.message);

test("after the limit is raised, only the files it left out are fetched, once", async () => {
	for (const host of HOSTS) {
		const run = new Run([...oneBig(), chat(B, 2, 40)]);
		await run.sync(OLD, ["attachments"], host);
		await run.sync(NEW, ["attachments"], host);
		assert.deepEqual(asked(run), ["big"], host.name);
		assert.equal(statusOf(run, "big"), "hydrated", host.name);
		assert.equal(statusOf(run, "unsized"), "too_large", host.name);
		// The conversation without files is read too: nothing says it is empty.
		assert.equal(run.read().length, 3, host.name);
		assert.deepEqual(run.skips(), [], host.name);
		await run.sync(NEW, ["attachments"], host);
		assert.deepEqual(run.read(), [], host.name);
	}
});

test("a conversation known to hold no file gets no second look", async () => {
	const run = new Run([...oneBig(), chat(B, 2, 40)]);
	await run.sync(OLD);
	await run.sync(NEW);
	assert.deepEqual(
		run.read().map((one) => one.chat),
		[0, 0],
	);
});

test("an unchanged limit reads no page again", async () => {
	const run = new Run(oneBig());
	await run.sync(OLD, ["attachments"]);
	await run.sync(OLD, ["attachments"]);
	assert.deepEqual(run.read(), []);
});

test("a place without a limit counts as 50 MiB and reads no messages again", async () => {
	for (const host of HOSTS) {
		const run = new Run([
			{
				address: A,
				messages: [
					msg("under", ago(30), { files: ["one"], fileSizes: [40 * MiB] }),
					msg("over", ago(20), { files: [big], fileSizes: [55 * MiB] }),
				],
			},
		]);
		await run.sync(OLD, undefined, host);
		const saved = run.kept.positions.attachments as Record<
			string,
			{ limit?: number; raise?: unknown }
		>;
		for (const position of Object.values(saved)) {
			delete position.limit;
			delete position.raise;
		}
		await run.sync({ maxFileBytes: 50 * MiB }, undefined, host);
		assert.deepEqual(run.read(), [], host.name);
		await run.sync({ maxFileBytes: 60 * MiB }, undefined, host);
		assert.deepEqual(asked(run), ["over"], host.name);
		assert.equal(statusOf(run, "over"), "hydrated", host.name);
	}
});

/** Six files above the old limit, three to a page. */
const sixBig = (address = A): MemoryChat => ({
	address,
	messages: Array.from({ length: 6 }, (_, i) =>
		msg(`${address.slice(-2)}f${i}`, ago(20 + i), { files: [big + i] }),
	),
});

const shortBudget = () => {
	let used = 0;
	return { budget: { shouldStop: () => ++used > 1 } };
};

test("a second look cut by the time goes on in later syncs", async () => {
	// The desktop app before 0.20.0 keeps no place beside a pause.
	for (const host of HOSTS.filter((one) => one.name !== "desktop")) {
		const run = new Run([sixBig()]);
		await run.sync(OLD, ["attachments"], host);
		const fetched: (string | undefined)[] = [];
		for (let sync = 1; sync <= 12 && hydrated(run) < 6; sync++) {
			await run.sync({ ...NEW, ...shortBudget() }, ["attachments"], host);
			fetched.push(...asked(run));
			if (hydrated(run) < 6)
				assert.deepEqual(
					run.skips().map((one) => one.reason),
					["attachments_deferred"],
					`${host.name} ${sync}`,
				);
		}
		assert.equal(hydrated(run), 6, host.name);
		assert.equal(new Set(fetched).size, 6, host.name);
		assert.equal(fetched.length, 6, host.name);
		await run.sync(NEW, ["attachments"], host);
		assert.deepEqual(run.read(), [], host.name);
	}
});

test("new files come before the second look", async () => {
	const chats = [sixBig(), chat(B, 2, 4)];
	const run = new Run(chats);
	await run.sync(OLD, ["attachments"]);
	chats[1]?.messages.push(msg("new", ago(1), { files: ["fresh"] }));
	await run.sync(NEW, ["attachments"]);
	assert.equal(asked(run)[0], "new");
	assert.equal(asked(run).length, 7);
});

test("a first read under way goes on with the new limit and misses none", async () => {
	const run = new Run([sixBig()]);
	await run.sync({ ...OLD, ...shortBudget() }, ["attachments"]);
	assert.ok(run.stored("attachments").length < 6);
	for (let sync = 0; sync < 6; sync++) await run.sync(NEW, ["attachments"]);
	assert.equal(hydrated(run), 6);
});

test("a fetch that fails on the second look keeps the record and is tried again", async () => {
	const run = new Run(oneBig());
	await run.sync(OLD, ["attachments"]);
	run.phone.fail("source_unavailable", 1, (one) => one.message === "big");
	await run.sync(NEW, ["attachments"]);
	assert.equal(statusOf(run, "big"), "too_large");
	await run.sync(NEW, ["attachments"]);
	assert.deepEqual(asked(run), ["big"]);
	assert.equal(statusOf(run, "big"), "hydrated");
});

test("a lower limit changes nothing, and raising it back fetches nothing", async () => {
	const run = new Run(oneBig());
	await run.sync(NEW, ["attachments"]);
	for (const limit of [OLD, NEW]) {
		await run.sync(limit, ["attachments"]);
		assert.deepEqual(run.read(), []);
	}
	assert.equal(statusOf(run, "big"), "hydrated");
});

test("a file that arrives under a lowered limit is fetched after the limit is back", async () => {
	for (const host of HOSTS) {
		const chats = oneBig();
		const run = new Run(chats);
		await run.sync(NEW, ["attachments"], host);
		chats[0]?.messages.push(
			msg("new", ago(5), { files: ["n".repeat(250)] }),
			msg("none", ago(4)),
		);
		await run.sync(OLD, ["attachments"], host);
		assert.equal(statusOf(run, "new"), "too_large", host.name);
		assert.equal(statusOf(run, "big"), "hydrated", host.name);
		await run.sync(NEW, ["attachments"], host);
		// "big" is smaller than what was left out, so it is not asked for again.
		assert.deepEqual(asked(run), ["new"], host.name);
		assert.equal(statusOf(run, "new"), "hydrated", host.name);
		await run.sync(NEW, ["attachments"], host);
		assert.deepEqual(asked(run), [], host.name);
	}
});

test("a file that arrives under a lowered limit during a second look is not lost", async () => {
	const chats = [sixBig()];
	const run = new Run(chats);
	await run.sync(OLD, ["attachments"]);
	await run.sync({ ...NEW, ...shortBudget() }, ["attachments"]);
	assert.ok(hydrated(run) < 6);
	chats[0]?.messages.push(
		msg("new", ago(1), { files: ["n".repeat(250)] }),
		msg("none", ago(0.5)),
	);
	await run.sync(OLD, ["attachments"]);
	assert.equal(statusOf(run, "new"), "too_large");
	for (let sync = 0; sync < 3; sync++) await run.sync(NEW, ["attachments"]);
	assert.equal(hydrated(run), 7);
	await run.sync(NEW, ["attachments"]);
	assert.deepEqual(asked(run), []);
});

test("a limit raised twice, also while the second look is under way, loses nothing", async () => {
	const chats = [sixBig()];
	chats[0]?.messages.push(
		msg("huge", ago(22, 1), { files: ["h".repeat(400)] }),
		msg("first", ago(20, -1), { files: ["h".repeat(401)] }),
	);
	const run = new Run(chats);
	await run.sync(OLD, ["attachments"]);
	await run.sync({ ...NEW, ...shortBudget() }, ["attachments"]);
	assert.ok(hydrated(run) < 6);
	for (let sync = 0; sync < 4; sync++)
		await run.sync({ maxFileBytes: 500 }, ["attachments"]);
	assert.equal(hydrated(run), 8);
	await run.sync({ maxFileBytes: 500 }, ["attachments"]);
	assert.deepEqual(run.read(), []);
});

test("a second look leaves out what is before the start date, which a full read brings", async () => {
	const run = new Run(oneBig());
	await run.sync(OLD, ["attachments"]);
	const since = new Date(ago(11)).toISOString();
	await run.sync(NEW, [{ name: "attachments", time_range: { since } }]);
	assert.deepEqual(asked(run), []);
	await run.sync(NEW, ["attachments"]);
	assert.equal(statusOf(run, "big"), "hydrated");
});
