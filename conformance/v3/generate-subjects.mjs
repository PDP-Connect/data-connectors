#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Builds the `subjects` list in parameters.json from two sources and nothing else:
// - each connector's manifest (connectors/<folder>/manifest.json: connector_key, version);
// - published-declarations.json, the record of published source-declaration digests.
// It never invents a digest. A subject whose manifest version has no recorded digest
// keeps its current entry and is reported as missing; two subjects with one digest
// are reported as shared. Either problem makes the command exit 1.
//
//   node conformance/v3/generate-subjects.mjs                print the subjects and the summary
//   node conformance/v3/generate-subjects.mjs --write        also rewrite parameters.json
//   node conformance/v3/generate-subjects.mjs --check        exit 1 unless parameters.json equals the output
//                                                            and nothing is missing or shared
//   node conformance/v3/generate-subjects.mjs --check-equal  exit 1 unless parameters.json equals the output

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const PRODUCT_NAME = "pdp-connect-data-connectors";
const BLOB_BASE = "https://ghcr.io/v2/pdp-connect/connector";
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const kitDir = new URL("./", import.meta.url);
const defaultPaths = {
	connectors: new URL("../../connectors/", kitDir),
	record: new URL("published-declarations.json", kitDir),
	parameters: new URL("parameters.json", kitDir),
};

function readJson(url) {
	return JSON.parse(readFileSync(url, "utf8"));
}

/** connector_key -> { folder, version } for every connectors/<folder>/manifest.json. */
export function readManifests(connectorsDir = defaultPaths.connectors) {
	const manifests = new Map();
	const folders = readdirSync(connectorsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	for (const folder of folders) {
		const file = new URL(`${folder}/manifest.json`, connectorsDir);
		if (!existsSync(file)) {
			continue;
		}
		const { connector_key: key, version } = readJson(file);
		if (typeof key !== "string" || typeof version !== "string") {
			throw new Error(`connectors/${folder}/manifest.json lacks connector_key or version`);
		}
		if (manifests.has(key)) {
			throw new Error(`connector_key ${key} is used by connectors/${manifests.get(key).folder} and connectors/${folder}`);
		}
		manifests.set(key, { folder, version });
	}
	return manifests;
}

export function subjectFor(key, version, digest) {
	return {
		kind: "source-declaration",
		name: key,
		version,
		url: `${BLOB_BASE}/${key}/blobs/${digest}`,
		digest,
		about: { name: PRODUCT_NAME, version },
		origin: "published",
	};
}

/**
 * The subjects are the connector keys in the record. Each takes its version from the
 * manifest and its digest from the record entry for that exact version.
 */
export function buildSubjects({ manifests, declarations, current = [] }) {
	const problems = { missing: [], unknown: [], invalid: [], shared: [] };
	const subjects = [];
	const keys = [...new Set(declarations.map((entry) => entry.connector_key))].sort();
	const keep = (key) => {
		const kept = current.find((subject) => subject.name === key);
		if (kept) {
			subjects.push(kept);
		}
	};
	for (const key of keys) {
		const manifest = manifests.get(key);
		if (!manifest) {
			problems.unknown.push(key);
			keep(key);
			continue;
		}
		const entry = declarations.find((d) => d.connector_key === key && d.version === manifest.version);
		if (!entry) {
			const recorded = declarations.filter((d) => d.connector_key === key).map((d) => d.version);
			problems.missing.push({ connector_key: key, version: manifest.version, recorded });
			keep(key);
			continue;
		}
		if (typeof entry.digest !== "string" || !DIGEST_RE.test(entry.digest)) {
			problems.invalid.push({ connector_key: key, version: manifest.version, digest: entry.digest });
			keep(key);
			continue;
		}
		subjects.push(subjectFor(key, manifest.version, entry.digest));
	}
	const byDigest = new Map();
	for (const subject of subjects) {
		byDigest.set(subject.digest, [...(byDigest.get(subject.digest) ?? []), subject.name]);
	}
	for (const [digest, names] of byDigest) {
		if (names.length > 1) {
			problems.shared.push({ digest, connector_keys: names });
		}
	}
	const unpublished = [...manifests.keys()].filter((key) => !keys.includes(key)).sort();
	return { subjects, problems, unpublished };
}

export function hasProblems(problems) {
	return Object.values(problems).some((list) => list.length > 0);
}

export function generate(paths = defaultPaths) {
	const parameters = readJson(paths.parameters);
	const { declarations } = readJson(paths.record);
	const current = parameters.subjects ?? [];
	const result = buildSubjects({ manifests: readManifests(paths.connectors), declarations, current });
	return { ...result, current, parameters };
}

function summary({ subjects, problems, unpublished, current }) {
	const lines = [];
	const resolved = subjects.length - problems.missing.length - problems.unknown.length - problems.invalid.length;
	lines.push(`subjects: ${subjects.length}; digest recorded for the manifest version: ${resolved}`);
	for (const { connector_key, version, recorded } of problems.missing) {
		lines.push(`missing digest: ${connector_key} ${version} (recorded: ${recorded.join(", ") || "none"})`);
	}
	for (const key of problems.unknown) {
		lines.push(`no manifest: ${key}`);
	}
	for (const { connector_key, version, digest } of problems.invalid) {
		lines.push(`invalid digest: ${connector_key} ${version} ${JSON.stringify(digest)}`);
	}
	for (const { digest, connector_keys } of problems.shared) {
		lines.push(`shared digest: ${connector_keys.join(", ")} ${digest}`);
	}
	if (unpublished.length) {
		lines.push(`manifests with no published declaration (not subjects): ${unpublished.join(", ")}`);
	}
	if (!isDeepStrictEqual(current, subjects)) {
		const differing = new Set();
		const names = new Set([...current, ...subjects].map((subject) => subject.name));
		for (const name of names) {
			const a = current.find((subject) => subject.name === name);
			const b = subjects.find((subject) => subject.name === name);
			if (!isDeepStrictEqual(a, b)) {
				differing.add(name);
			}
		}
		lines.push(`parameters.json differs from the output: ${[...differing].join(", ") || "order only"}`);
	}
	return lines.join("\n");
}

function main(argv) {
	const mode = argv[0] ?? "print";
	if (!["print", "--write", "--check", "--check-equal"].includes(mode)) {
		process.stderr.write("usage: generate-subjects.mjs [--write | --check | --check-equal]\n");
		return 2;
	}
	const result = generate();
	const equal = isDeepStrictEqual(result.current, result.subjects);
	const problems = hasProblems(result.problems);
	process.stderr.write(`${summary(result)}\n`);
	if (mode === "print") {
		process.stdout.write(`${JSON.stringify(result.subjects, null, 2)}\n`);
	}
	if (mode === "--write") {
		const parameters = { ...result.parameters, subjects: result.subjects };
		writeFileSync(defaultPaths.parameters, `${JSON.stringify(parameters, null, 2)}\n`);
		return problems ? 1 : 0;
	}
	if (mode === "--check-equal") {
		return equal ? 0 : 1;
	}
	return equal && !problems ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	process.exitCode = main(process.argv.slice(2));
}
