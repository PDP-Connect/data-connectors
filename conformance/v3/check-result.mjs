#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Compares a finished run with passing.json, the rules that passed when it was recorded.
// Exits 1 when a rule fails, or when a rule in passing.json no longer passes.
//
//   node conformance/v3/check-result.mjs RESULT_FOLDER            compare
//   node conformance/v3/check-result.mjs RESULT_FOLDER --record   write passing.json from this run

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const passingFile = new URL("passing.json", import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const keyOf = ({ role, id }) => `${role} ${id}`;

/** What changed for the worse: `rows` is the run's records.json, `passing` the recorded keys. */
export function worse(rows, passing) {
	const verdicts = new Map(rows.map((row) => [keyOf(row), row.verdict]));
	const failed = rows.filter(({ verdict }) => verdict === "fail" || verdict === "error").map(keyOf);
	const lost = passing.filter((key) => verdicts.get(key) !== "pass" && !failed.includes(key));
	return [
		...failed.map((key) => ({ key, now: verdicts.get(key) })),
		...lost.map((key) => ({ key, now: verdicts.get(key) ?? "no longer in the suite" })),
	];
}

function main([folder, mode]) {
	const run = readJson(join(folder, "run.json"));
	if (run.status !== "complete" || run.cleanup?.ok !== true) {
		console.log(`The run did not finish: ${run.status}.`);
		return 1;
	}
	const { rows } = readJson(join(folder, "records.json"));
	const passed = rows.filter(({ verdict }) => verdict === "pass").map(keyOf);
	if (mode === "--record") {
		writeFileSync(passingFile, `${JSON.stringify(passed.sort(), null, 2)}\n`);
		return 0;
	}
	const open = rows.filter(({ verdict }) => !["pass", "not-applicable"].includes(verdict));
	const changes = worse(rows, readJson(passingFile));
	console.log(`${passed.length} rules pass, ${open.length} have no result or fail.\n`);
	console.log("| Rule | Result | Reason |\n| --- | --- | --- |");
	for (const row of open) {
		console.log(`| ${keyOf(row)} | ${row.verdict} | ${row.reasons.join(", ")} |`);
	}
	for (const { key, now } of changes) {
		console.log(`\n**${key}: ${now}.** It must pass.`);
	}
	return changes.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	process.exitCode = main(process.argv.slice(2));
}
