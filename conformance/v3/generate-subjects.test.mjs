// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Run: node --test conformance/v3/generate-subjects.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { subjectsOf } from "./generate-subjects.mjs";

const product = { name: "kit", version: "1.0.0" };
const digestA = `sha256:${"a".repeat(64)}`;
const digestB = `sha256:${"b".repeat(64)}`;
const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("a subject names the connector's version, the published bytes and the declared product", () => {
	assert.deepEqual(subjectsOf([{ connector_key: "oura", version: "0.1.37", digest: digestA }], product), [
		{
			kind: "source-declaration",
			name: "oura",
			version: "0.1.37",
			url: `https://ghcr.io/v2/pdp-connect/connector/oura/blobs/${digestA}`,
			digest: digestA,
			about: product,
			origin: "published",
		},
	]);
});

test("a declaration that two connectors publish is listed once", () => {
	const names = subjectsOf(
		[
			{ connector_key: "gmail", version: "0.2.0", digest: digestB },
			{ connector_key: "strava", version: "1.0.43", digest: digestA },
			{ connector_key: "strava-browser", version: "0.1.62", digest: digestA },
		],
		product,
	).map(({ name }) => name);
	assert.deepEqual(names, ["gmail", "strava"]);
});

test("a connector published without the digest stops the command", () => {
	assert.throws(() => subjectsOf([{ connector_key: "oura", version: "0.1.37" }], product), /oura 0\.1\.37/);
});

test("declaration.json product version is the repository version (root package.json)", () => {
	assert.equal(readJson("./declaration.json").product.version, readJson("../../package.json").version);
});
