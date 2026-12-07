// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateStaticEntry } from "./generate-connector-conformance-index.mjs";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

test("evaluateStaticEntry enforces evidence for promoted tiers and flags scaffolds", () => {
	const promotedStale = evaluateStaticEntry(
		"example_browser",
		{
			capabilities: { public_listing: { tier: "supported" } },
			connector_id: "https://registry.pdpp.dev/connectors/example-browser",
			connector_key: "example-browser",
		},
		{
			isKnownScaffold: false,
			noHttpExemption: false,
			steps: [
				{ detail: "ok", name: "manifest", verdict: "PASS" },
				{ detail: "ok", name: "pilot fixture", verdict: "PASS" },
				{ detail: "stale", name: "evidence", verdict: "WEAK" },
				{ detail: "ok", name: "coverage", verdict: "PASS" },
				{ advisory: true, detail: "optional", name: "semantics", verdict: "ADVISORY" },
			],
		},
	);
	assert.equal(promotedStale.id, "example-browser");
	assert.equal(promotedStale.staticPassed, false);
	assert.equal(promotedStale.isKnownScaffold, false);
	assert.deepEqual(
		promotedStale.gaps.map((g) => [g.name, g.verdict]),
		[["evidence", "WEAK"]],
	);

	const scaffold = evaluateStaticEntry(
		"loom",
		{
			capabilities: { public_listing: { tier: "development" } },
			connector_id: "https://registry.pdpp.dev/connectors/loom",
			connector_key: "loom",
		},
		{
			isKnownScaffold: true,
			noHttpExemption: false,
			steps: [
				{ detail: "ok", name: "manifest", verdict: "PASS" },
				{ detail: "missing", name: "pilot fixture", verdict: "UNKNOWN" },
				{ detail: "missing", name: "evidence", verdict: "UNKNOWN" },
				{ detail: "missing", name: "coverage", verdict: "UNKNOWN" },
			],
		},
	);
	assert.equal(scaffold.isKnownScaffold, true);
	assert.equal(scaffold.staticPassed, true);
	assert.deepEqual(scaffold.gaps, []);
});

test("connector-conformance-index.json is current and covers every indexed connector", () => {
	const check = spawnSync(
		process.execPath,
		["--import", "tsx", path.join(repoRoot, "scripts/generate-connector-conformance-index.mjs"), "--check"],
		{ cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
	);
	assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);

	const conformance = JSON.parse(
		readFileSync(path.join(repoRoot, "connector-conformance-index.json"), "utf8"),
	);
	const impl = JSON.parse(
		readFileSync(path.join(repoRoot, "connector-implementation-index.json"), "utf8"),
	);

	assert.equal(conformance.schema, "pdpp.conformance-index/1");
	assert.equal(conformance.mode, "static");
	assert.ok(Array.isArray(conformance.connectors));

	const implIds = impl.connectors
		.map((c) => c.manifest.connector_key ?? c.manifest.connector_id.split("/").pop())
		.sort();
	const confIds = conformance.connectors.map((c) => c.id);
	assert.deepEqual(confIds, [...confIds].sort((a, b) => a.localeCompare(b)));
	assert.equal(new Set(confIds).size, confIds.length);
	assert.deepEqual(new Set(confIds), new Set(implIds));

	for (const entry of conformance.connectors) {
		assert.equal(typeof entry.dir, "string");
		assert.equal(typeof entry.isKnownScaffold, "boolean");
		assert.equal(entry.staticPassed, entry.gaps.length === 0);
	}
});
