// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { repoRoot } from "./connector-paths.ts";
import { buildDetailCoverageMessage } from "./detail-coverage.ts";
import { onReportFault } from "./report-faults.ts";

test("no connector writes a coverage report by hand", () => {
	const root = join(repoRoot, "connectors");
	const found = readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => join(entry.parentPath, entry.name))
		.filter(
			(file) =>
				!/\.test\.ts$|[\\/](node_modules|dist|__fixtures__|_conformance)[\\/]/.test(
					file,
				),
		)
		.filter((file) =>
			readFileSync(file, "utf8")
				.split("\n")
				.some(
					(line) =>
						!/^\s*(\*|\/\/)/.test(line) &&
						/\b(required|hydrated|gap|optional_skip|unchanged|empty)_keys["']?\s*[:=]/.test(
							line,
						),
				),
		)
		.map((file) => relative(root, file));
	assert.deepEqual(
		found,
		[],
		"use buildDetailCoverageMessage from src/detail-coverage.ts",
	);
});

test("a key twice and a key that is not required are told; a right report is not", () => {
	const heard: string[] = [];
	onReportFault((fault) => heard.push(fault));
	const report = (keys: {
		requiredKeys: string[];
		hydratedKeys: string[];
		optionalSkipKeys?: string[];
	}) => buildDetailCoverageMessage({ stream: "a", stateStream: "b", ...keys });
	report({
		requiredKeys: ["1", "2"],
		hydratedKeys: ["1"],
		optionalSkipKeys: ["2"],
	});
	assert.deepEqual(heard, []);
	report({ requiredKeys: ["1", "1"], hydratedKeys: ["1"] });
	report({ requiredKeys: [], hydratedKeys: ["1"] });
	report({ requiredKeys: ["1"], hydratedKeys: ["1"], optionalSkipKeys: ["2"] });
	assert.deepEqual(heard, [
		"DETAIL_COVERAGE of a, a key twice",
		"DETAIL_COVERAGE of a, a key not required",
		"DETAIL_COVERAGE of a, a key not required",
	]);
});
