// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Codex keeps a session in the folder of the day it began, and adds to that
 * file whenever the person resumes the session.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { walkRollouts } from "./index.ts";

const SINCE = { since: "2026-12-10T00:00:00.000Z" };

async function found(files: Record<string, string>): Promise<string[]> {
	const root = await mkdtemp(join(tmpdir(), "pdpp-codex-resumed-"));
	await Promise.all(
		Object.entries(files).map(async ([file, changed]) => {
			const path = join(root, file);
			await mkdir(join(path, ".."), { recursive: true });
			await writeFile(path, "{}\n");
			await utimes(path, new Date(changed), new Date(changed));
		}),
	);
	const seen: string[] = [];
	for await (const entry of walkRollouts(root, SINCE)) seen.push(entry.file);
	return seen.sort();
}

test("a session begun before the start date and continued after it is read", async () => {
	const name = "rollout-2026-12-01T10-00-00-a.jsonl";
	const old = "rollout-2026-12-01T11-00-00-b.jsonl";
	assert.deepEqual(
		await found({
			[`2026/12/01/${name}`]: "2026-12-20T10:00:00Z",
			[`2026/12/01/${old}`]: "2026-12-01T12:00:00Z",
			"2025/03/04/rollout-2025-03-04T10-00-00-c.jsonl": "2026-12-11T10:00:00Z",
			"2025/03/04/rollout-2025-03-04T11-00-00-d.jsonl": "2025-03-05T10:00:00Z",
		}),
		["rollout-2025-03-04T10-00-00-c.jsonl", name],
	);
});

test("the same holds for an archived session", async () => {
	const name = "rollout-2026-12-01T10-00-00-a.jsonl";
	assert.deepEqual(
		await found({
			[name]: "2026-12-20T10:00:00Z",
			"rollout-2026-12-01T11-00-00-b.jsonl": "2026-12-01T12:00:00Z",
		}),
		[name],
	);
});

test("a session begun after the start date is read whatever its change time says", async () => {
	const name = "rollout-2026-12-12T10-00-00-a.jsonl";
	assert.deepEqual(
		await found({ [`2026/12/12/${name}`]: "2020-01-01T00:00:00Z" }),
		[name],
	);
});
