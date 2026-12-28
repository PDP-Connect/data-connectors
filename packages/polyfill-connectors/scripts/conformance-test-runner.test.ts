// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { checkTests } from "./conformance.ts";

test("connector conformance delegates fixture paths to the normal test dispatcher", () => {
	const root = mkdtempSync(join(tmpdir(), "conformance-runner-"));
	try {
		const dir = join(root, "groupme");
		mkdirSync(dir);
		const files = ["index.test.ts", "ordinary.test.ts"];
		for (const file of [...files, "__mutation_scratch_0.test.ts"]) {
			writeFileSync(join(dir, file), "export {};\n");
		}
		const calls: string[][] = [];
		const outcome = checkTests("groupme", root, (args) => {
			calls.push(args);
			return { status: 0 };
		});
		assert.equal(outcome.verdict, "PASS");
		assert.equal(calls.length, 1);
		assert.equal(basename(calls[0][0]), "test-dispatch.mjs");
		assert.equal(calls[0][1], "1");
		assert.deepEqual(
			calls[0].slice(2).sort(),
			files.map((file) => join(dir, file)).sort(),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
