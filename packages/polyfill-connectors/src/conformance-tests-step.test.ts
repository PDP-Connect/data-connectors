// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { checkTests } from "../scripts/conformance.ts";
import { connectorsDir } from "./connector-paths.ts";

// A passing suite's output size must not decide the tests step. chatgpt's
// suite prints about 72 MB; when conformance buffered it in 64 MB the
// overflow (ENOBUFS) read as a failing suite.
const PRINT_MIB = 80;

// checkTests runs the suite with this process's environment. Under node
// --test, NODE_TEST_CONTEXT would make that nested runner report to this one
// and exit 0 whatever its tests did, so run it as conformance does.
function runCheckTests(key: string): ReturnType<typeof checkTests> {
	const context = process.env.NODE_TEST_CONTEXT;
	delete process.env.NODE_TEST_CONTEXT;
	try {
		return checkTests(key);
	} finally {
		if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
	}
}

function connectorWithTest(body: string): { key: string; cleanup: () => void } {
	const dir = mkdtempSync(join(connectorsDir, "conformance-tests-step-"));
	writeFileSync(
		join(dir, "loud.test.ts"),
		`import test from "node:test";\n${body}\n`,
	);
	return {
		key: basename(dir),
		cleanup: () => rmSync(dir, { force: true, recursive: true }),
	};
}

test("a passing suite that prints more than 64 MiB is a pass", () => {
	const { key, cleanup } = connectorWithTest(`
test("prints a lot, then passes", () => {
	const chunk = "x".repeat(1024 * 1024 - 1) + "\\n";
	for (let i = 0; i < ${PRINT_MIB}; i += 1) process.stdout.write(chunk);
});`);
	try {
		const step = runCheckTests(key);
		assert.equal(step.verdict, "PASS", step.detail);
	} finally {
		cleanup();
	}
});

test("a failing suite is still a failure", () => {
	const { key, cleanup } = connectorWithTest(`
test("fails", () => {
	throw new Error("expected failure");
});`);
	try {
		const step = runCheckTests(key);
		assert.equal(step.verdict, "FAIL");
		assert.match(step.detail, /suite FAILS/u);
	} finally {
		cleanup();
	}
});
