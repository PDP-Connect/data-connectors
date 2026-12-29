// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkConnectorIds, formatResult } from "./check-connector-ids.mjs";

test("a changed fixture ID blocks a patch and is allowed in a new major release", async () => {
	const root = await mkdtemp(join(tmpdir(), "check-connector-ids-test-"));
	try {
		const connectors = [];
		for (const [name, version] of [
			["test_patch", "1.1.1"],
			["test_major", "2.0.0"],
		]) {
			const key = name.replaceAll("_", "-");
			const dir = join(root, "connectors", name);
			await mkdir(dir, { recursive: true });
			await writeFile(
				join(dir, "manifest.json"),
				JSON.stringify({
					connector_key: key,
					version,
					streams: [{ name: "entries" }],
				}),
			);
			connectors.push({
				connector_key: key,
				latest: { version: "1.1.0", digest: `${name}-published` },
				versions: [{ version: "1.1.0", digest: `${name}-published` }],
			});
		}

		const fixtures = join(root, "scripts", "pageshim", "fixtures");
		await mkdir(fixtures, { recursive: true });
		for (const name of ["test_patch", "test_major"]) {
			await writeFile(
				join(fixtures, `${name}.mjs`),
				"export const pageshimCase = { sourceId: 'entry-1' };",
			);
		}

		const replayed = [];
		const fixtureByConnector = new Map();
		const results = await checkConnectorIds({
			root,
			catalog: { connectors },
			replay: ({ connector, pageshimCase, release }) => {
				if (release) fixtureByConnector.set(connector, pageshimCase);
				else assert.equal(pageshimCase, fixtureByConnector.get(connector));
				const { sourceId } = pageshimCase;
				replayed.push([connector, release?.version ?? "candidate", sourceId]);
				const id = release ? `old-${sourceId}` : `new-${sourceId}`;
				return new Map([
					[
						"entries",
						[
							{ id, name: sourceId },
							{ id: "unchanged", name: "Other record" },
						],
					],
				]);
			},
		});

		assert.deepEqual(replayed, [
			["test_major", "1.1.0", "entry-1"],
			["test_major", "candidate", "entry-1"],
			["test_patch", "1.1.0", "entry-1"],
			["test_patch", "candidate", "entry-1"],
		]);
		const changed = [
			{ stream: "entries", oldId: "old-entry-1", newId: "new-entry-1" },
		];
		assert.deepEqual(
			results.map(({ connector, status, changedIds }) => ({
				connector,
				status,
				changedIds,
			})),
			[
				{
					connector: "test_major",
					status: "major update",
					changedIds: changed,
				},
				{ connector: "test_patch", status: "refused", changedIds: changed },
			],
		);
		assert.match(formatResult(results[1]), /test_patch.*entries.*old-entry-1/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

async function checkInventedFixture(streams, before, after) {
	const root = await mkdtemp(join(tmpdir(), "check-record-mapping-"));
	try {
		await mkdir(join(root, "connectors", "invented"), { recursive: true });
		await writeFile(
			join(root, "connectors", "invented", "manifest.json"),
			JSON.stringify({ connector_key: "invented", version: "1.0.1", streams }),
		);
		const fixtures = join(root, "scripts", "pageshim", "fixtures");
		await mkdir(fixtures, { recursive: true });
		await writeFile(
			join(fixtures, "invented.mjs"),
			"export const pageshimCase = {};",
		);
		return await checkConnectorIds({
			root,
			catalog: {
				connectors: [
					{ connector_key: "invented", latest: { version: "1.0.0" } },
				],
			},
			replay: ({ release }) =>
				new Map(Object.entries(release ? before : after)),
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("swapping two IDs is refused even when the ID set is unchanged", async () => {
	const [row] = await checkInventedFixture(
		[
			{
				name: "notes",
				compaction_fingerprint: { exclude_keys: ["fetched_at"] },
			},
		],
		{
			notes: [
				{ id: "a", title: "First", fetched_at: "old" },
				{ id: "b", title: "Second" },
			],
		},
		{
			notes: [
				{ title: "Second", id: "a" },
				{ fetched_at: "new", title: "First", id: "b" },
			],
		},
	);
	assert.equal(row.status, "refused");
	assert.deepEqual(row.changedIds, [
		{ stream: "notes", oldId: "a", newId: "b" },
		{ stream: "notes", oldId: "b", newId: "a" },
	]);
	assert.match(formatResult(row), /invented.*notes.*"a".*"b"/);
});

test("streams without published records are named as not compared", async () => {
	const same = [{ id: "a", title: "Same" }];
	const [row] = await checkInventedFixture(
		["kept", "new_only", "empty", "edited"].map((name) => ({ name })),
		{ kept: same, edited: same },
		{ kept: same, new_only: same, edited: [{ id: "a", title: "Changed" }] },
	);
	assert.equal(row.status, "partly compared");
	assert.equal(row.comparedIds, 2);
	assert.deepEqual(
		row.notCompared.map(({ stream }) => stream),
		["new_only", "empty"],
	);
	assert.match(formatResult(row), /new_only.*not compared/);
});

test("a stream that no longer emits its records is refused", async () => {
	const same = [{ id: "a", title: "Same" }];
	const [row] = await checkInventedFixture(
		[{ name: "kept" }, { name: "lost" }],
		{ kept: same, lost: same },
		{ kept: same },
	);
	assert.equal(row.status, "refused");
	assert.deepEqual(row.missingIds, [{ stream: "lost", id: "a" }]);
});

test("an ID that changes together with its content is refused", async () => {
	const [row] = await checkInventedFixture(
		[{ name: "notes" }],
		{
			notes: [
				{ id: "a", title: "First" },
				{ id: "b", title: "Second" },
			],
		},
		{
			notes: [
				{ id: "c", title: "First, edited" },
				{ id: "b", title: "Second" },
			],
		},
	);
	assert.equal(row.status, "refused");
	assert.deepEqual(row.missingIds, [{ stream: "notes", id: "a" }]);
	assert.match(formatResult(row), /invented.*notes ID "a" disappeared/);
});

test("ordinary edits that keep every ID pass, also when one repeats old content", async () => {
	const [row] = await checkInventedFixture(
		[{ name: "notes" }],
		{
			notes: [
				{ id: "a", title: "First" },
				{ id: "b", title: "Second" },
			],
		},
		{
			notes: [
				{ id: "a", title: "Second" },
				{ id: "b", title: "Third" },
			],
		},
	);
	assert.equal(row.status, "kept");
	assert.deepEqual(row.changedIds, []);
});

test("three IDs that trade places are refused, records with equal content are not", async () => {
	const notes = (...titles) =>
		titles.map((title, at) => ({ id: "abc"[at], title }));
	const check = async (before, after) =>
		(
			await checkInventedFixture(
				[{ name: "notes" }],
				{ notes: before },
				{ notes: after },
			)
		)[0];
	const moved = await check(notes("1", "2", "3"), notes("3", "1", "2"));
	assert.equal(moved.status, "refused");
	assert.equal(moved.changedIds.length, 3);
	const equal = await check(notes("1", "1", "2"), notes("1", "2", "1"));
	assert.equal(equal.status, "kept");
});

test("an empty comparison has a summary and a failing outcome", async () => {
	const { summarizeResults } = await import("./check-connector-ids.mjs");
	const rows = await checkInventedFixture([{ name: "empty" }], {}, {});
	assert.deepEqual(summarizeResults(rows), {
		line: "0 compared, 1 partly compared, 0 not replayable, 0 no fixtures",
		exitCode: 1,
	});
});

test("a missing ID still blocks when all remaining records match", async () => {
	const remaining = { id: "a", title: "Retained" };
	const [row] = await checkInventedFixture(
		[{ name: "notes" }],
		{ notes: [remaining, { id: "b", title: "Missing" }] },
		{ notes: [remaining] },
	);
	assert.equal(row.status, "refused");
	assert.deepEqual(row.missingIds, [{ stream: "notes", id: "b" }]);
});
