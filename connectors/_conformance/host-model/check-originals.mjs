// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Says whether the host code that hosts.ts was taken from has changed.
 *
 *   node check-originals.mjs <data-connect checkout>
 *   node check-originals.mjs <data-connect checkout> --accept
 *
 * After a change: read it, edit that host's function in hosts.ts, then run
 * with --accept, which records the new code and copies the shared code again.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The lines from `first` up to the next line equal to `last`. Without `last`: that line. */
function region(text, { first, last }) {
	if (first === undefined) return text;
	const lines = text.split("\n");
	const from = lines.findIndex((line) => line.startsWith(first));
	const to =
		last === undefined
			? from
			: lines.findIndex((line, i) => i > from && line === last);
	if (from < 0 || to < 0) return null;
	return lines.slice(from, to + 1).join("\n");
}

/** Everything below this line in a copy with `parts` is the host's own code. */
const BELOW = "// ---- Copied unchanged. See originals.json. ----\n";

/** The recorded code: the whole file, a region of it, or several regions. */
function codeOf(text, original) {
	if (!original.parts) return region(text, original);
	const parts = original.parts.map((part) => region(text, part));
	return parts.includes(null) ? null : `${parts.join("\n\n")}\n`;
}

/** The host's code in a copy. */
function copied(text, original) {
	return original.parts ? text.split(BELOW)[1] : text;
}

/** One line per original that is not as recorded. */
export function changedOriginals(checkout, originals, copies = here) {
	const changed = [];
	for (const original of originals) {
		const file = path.join(checkout, original.file);
		const text = existsSync(file) ? readFileSync(file, "utf8") : null;
		const code = text === null ? null : codeOf(text, original);
		const name = `${original.host}: ${original.file}${original.first ? ` (${original.first.trim()})` : ""}`;
		if (code === null) changed.push(`${name} is no longer there`);
		else if (sha256(code) !== original.sha256) changed.push(`${name} changed`);
		if (
			original.copy &&
			sha256(
				copied(
					readFileSync(path.join(copies, original.copy), "utf8"),
					original,
				) ?? "",
			) !== original.sha256
		)
			changed.push(`${original.copy} is not the recorded original`);
	}
	return changed;
}

function accept(checkout, recorded) {
	for (const original of recorded.originals) {
		const text = readFileSync(path.join(checkout, original.file), "utf8");
		const code = codeOf(text, original);
		if (code === null)
			throw new Error(
				`${original.file}: give it new "first" and "last" lines in originals.json`,
			);
		original.sha256 = sha256(code);
		if (original.copy) {
			const copy = path.join(here, original.copy);
			const [ours] = original.parts
				? readFileSync(copy, "utf8").split(BELOW)
				: [];
			writeFileSync(copy, original.parts ? `${ours}${BELOW}${code}` : text);
		}
	}
	recorded.commit = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: checkout,
		encoding: "utf8",
	}).trim();
	writeFileSync(
		path.join(here, "originals.json"),
		`${JSON.stringify(recorded, null, "\t")}\n`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [checkout, flag] = process.argv.slice(2);
	if (!checkout)
		throw new Error(
			"usage: check-originals.mjs <data-connect checkout> [--accept]",
		);
	const recorded = JSON.parse(
		readFileSync(path.join(here, "originals.json"), "utf8"),
	);
	if (flag === "--accept") accept(checkout, recorded);
	const changed = changedOriginals(checkout, recorded.originals);
	for (const line of changed) console.error(line);
	if (changed.length > 0) {
		console.error(
			`\nThe host's code is no longer the code read at ${recorded.repository} ${recorded.commit}. See README.md, "When a host changes".`,
		);
		process.exitCode = 1;
	} else
		console.log(`All ${recorded.originals.length} originals are as recorded.`);
}
