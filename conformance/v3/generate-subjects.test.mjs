// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Run: node --test conformance/v3/generate-subjects.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildSubjects, generate, hasProblems, subjectFor } from "./generate-subjects.mjs";

const digestA = `sha256:${"a".repeat(64)}`;
const digestB = `sha256:${"b".repeat(64)}`;

test("a subject takes its version from the manifest and its digest from the record", () => {
	const manifests = new Map([["oura", { folder: "oura", version: "0.1.37" }]]);
	const declarations = [
		{ connector_key: "oura", version: "0.1.36", digest: digestA },
		{ connector_key: "oura", version: "0.1.37", digest: digestB },
	];
	const { subjects, problems } = buildSubjects({ manifests, declarations });
	assert.deepEqual(subjects, [subjectFor("oura", "0.1.37", digestB)]);
	assert.equal(subjects[0].url, `https://ghcr.io/v2/pdp-connect/connector/oura/blobs/${digestB}`);
	assert.equal(hasProblems(problems), false);
});

test("a version with no recorded digest keeps the current subject and is reported, never invented", () => {
	const manifests = new Map([["oura", { folder: "oura", version: "0.1.37" }]]);
	const declarations = [{ connector_key: "oura", version: "0.1.36", digest: digestA }];
	const current = [subjectFor("oura", "0.1.36", digestA)];
	const { subjects, problems } = buildSubjects({ manifests, declarations, current });
	assert.deepEqual(subjects, current);
	assert.deepEqual(problems.missing, [{ connector_key: "oura", version: "0.1.37", recorded: ["0.1.36"] }]);
});

test("two connector keys with one digest are reported", () => {
	const manifests = new Map([
		["strava", { folder: "strava", version: "1.0.43" }],
		["strava-browser", { folder: "strava_browser", version: "0.1.62" }],
	]);
	const declarations = [
		{ connector_key: "strava", version: "1.0.43", digest: digestA },
		{ connector_key: "strava-browser", version: "0.1.62", digest: digestA },
	];
	const { problems } = buildSubjects({ manifests, declarations });
	assert.deepEqual(problems.shared, [{ digest: digestA, connector_keys: ["strava", "strava-browser"] }]);
});

const repo = generate();
const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("declaration.json product version is the repository version (root package.json)", () => {
	assert.equal(readJson("./declaration.json").product.version, readJson("../../package.json").version);
});

test("parameters.json subjects equal the generator's output", () => {
	assert.deepEqual(repo.current, repo.subjects);
});

test(
	"every subject has a recorded digest for its manifest version, and no two share one",
	{ todo: "29 manifest versions have no recorded digest and 3 pairs share one; see README" },
	() => {
		assert.deepEqual(repo.problems, { missing: [], unknown: [], invalid: [], shared: [] });
	},
);
