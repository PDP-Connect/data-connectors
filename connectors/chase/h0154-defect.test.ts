// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("a limited account scan preserves the excluded accounts' fingerprints", async () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const from = source.indexOf("export async function emitAccountsStream(");
	const to = source.indexOf("\n}\n", from);
	assert.ok(from >= 0 && to > from);
	const emitAccounts = runInNewContext(
		stripTypeScriptTypes(source.slice(from + 7, to + 2)) +
			"\nemitAccountsStream",
		{ buildDetailCoverageMessage: (v: unknown) => v },
	);
	const prior = new Map([
		["fixture-a", "stored-a"],
		["fixture-b", "stored-b"],
	]);
	const records: unknown[] = [];
	const messages: {
		type?: string;
		cursor?: { fingerprints?: Record<string, string> };
	}[] = [];
	const seen = new Set<string>();
	const cursor = {
		shouldEmit: ({ id }: { id: string }) => {
			seen.add(id);
			return !prior.has(id);
		},
		dropUnseenIds: () => {
			for (const id of prior.keys()) if (!seen.has(id)) prior.delete(id);
		},
		size: () => prior.size,
		toState: () => Object.fromEntries(prior),
	};
	const deps = {
		emittedAt: "2026-01-01T00:00:00Z",
		emit: async (v: (typeof messages)[number]) => {
			messages.push(v);
		},
		emitRecord: async (_stream: string, v: unknown) => {
			records.push(v);
		},
	};
	const A = { internal_id: "fixture-a" },
		B = { internal_id: "fixture-b" };
	await emitAccounts(deps, [A], cursor, false);
	assert.equal(
		messages.at(-1)?.cursor?.fingerprints?.["fixture-b"],
		"stored-b",
	);
	await emitAccounts(deps, [A, B], cursor, true);
	assert.equal(records.length, 0);
	seen.clear();
	await emitAccounts(deps, [A], cursor, true);
	assert.equal(messages.at(-1)?.cursor?.fingerprints?.["fixture-b"], undefined);
});
