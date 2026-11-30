// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests the detector and a small end-to-end mutation. The fleet sweep runs
 * separately in scripts/mock-mutation-check.ts.
 *
 * THE RATCHET: this is also where a future PR pins specific connectors
 * from advisory (report-only) to blocking. Today nothing here fails the
 * build on a WEAK or UNKNOWN verdict — see scripts/mock-mutation-check.ts
 * for why (34/42 connectors are unproven; most have no mutable mock
 * surface at all). When a connector's mutation verdict is deliberately
 * hardened (all its path literals proven load-bearing, kept that way), add
 * a case here asserting `checkConnector(name).verdict === "PASS"` for that
 * one connector by name — the same one-entry-at-a-time promotion shape as
 * `no-await-in-loops-allowlist.ts`. No such promotion has happened yet.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	findPathLiteralSites,
	passingTestNames,
	runMutationTrial,
} from "../scripts/mock-mutation-check.ts";

test("findPathLiteralSites: detects === string-equality path matchers", () => {
	const source = ['if (path === "/System/Info") {', "  respond();", "}"].join(
		"\n",
	);
	const sites = findPathLiteralSites("fake.test.ts", source);
	assert.deepEqual(
		sites.map((s) => s.literal),
		["/System/Info"],
	);
	assert.equal(sites[0]?.line, 1);
});

test("findPathLiteralSites: detects .startsWith and .includes path matchers", () => {
	const source = [
		'if (path.startsWith("/api/")) {',
		"  return notFound();",
		"}",
		'if (path.includes("/Users/test-user-123/Items")) {',
		"  return items();",
		"}",
	].join("\n");
	const sites = findPathLiteralSites("fake.test.ts", source);
	assert.deepEqual(
		sites.map((s) => s.literal),
		["/api/", "/Users/test-user-123/Items"],
	);
});

test("findPathLiteralSites: ignores comment lines quoting a path", () => {
	const source = [
		"// Jellyfin serves its REST API at the root, NOT under /api/ — a request",
		"// path with that prefix indicates a regression to a URL shape that 404s.",
		" * See /api/ for background.",
		'if (path === "/System/Info") {',
		"  respond();",
		"}",
	].join("\n");
	const sites = findPathLiteralSites("fake.test.ts", source);
	assert.deepEqual(
		sites.map((s) => s.literal),
		["/System/Info"],
		"commented-out path mentions must not be treated as executable matchers",
	);
});

test("findPathLiteralSites: ignores non-path string literals and non-matcher comparisons", () => {
	const source = [
		'const label = "not a path";',
		'assert.equal(status, "ok");',
		'const greeting = "/not/really/checked" + suffix;', // string concat — not a matcher shape
	].join("\n");
	const sites = findPathLiteralSites("fake.test.ts", source);
	assert.deepEqual(
		sites,
		[],
		"no `===`, `.startsWith(...)`, or `.includes(...)` path-matcher shape is present",
	);
});

test("findPathLiteralSites: returns empty for a file with zero path literals (the UNKNOWN case)", () => {
	const source = [
		"const fetchStub = () => Promise.resolve({ ok: true });",
		"test('does nothing HTTP-shaped', () => {});",
	].join("\n");
	assert.deepEqual(findPathLiteralSites("fake.test.ts", source), []);
});

test("findPathLiteralSites: records the correct file and 1-indexed line for a multi-line file", () => {
	const source = ["", "", 'if (url === "/Users/Me") {', "  ok();", "}"].join(
		"\n",
	);
	const sites = findPathLiteralSites(
		"connectors/jellyfin/integration.test.ts",
		source,
	);
	assert.deepEqual(sites, [
		{
			file: "connectors/jellyfin/integration.test.ts",
			line: 3,
			literal: "/Users/Me",
		},
	]);
});

test("a mutation requires a named failure from a passing baseline, even for a noisy test", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "mock-mutation-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "fixture.test.ts");
	const source = [
		'import { test } from "node:test";',
		'import assert from "node:assert/strict";',
		'test("provider route", () => {',
		'  process.stdout.write("a".repeat(2 * 1024 * 1024) + "\\n");',
		'  const path = "/" + "records";',
		'  assert.ok(path === "/records");',
		'  void (path === "/unused");',
		"});",
	].join("\n");
	writeFileSync(file, source);
	const [required, unused] = findPathLiteralSites(file, source);
	assert.ok(required && unused);
	const baseline = passingTestNames(file);
	assert.equal(runMutationTrial(required, baseline), true);
	assert.equal(runMutationTrial(unused, baseline), false);
	writeFileSync(file, 'throw new Error("fixture cannot load");');
	assert.throws(() => passingTestNames(file), /failing or empty baseline/);
});
