#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Refuses a new entry in held-positions.json, the list of connectors that send
 * a position and a plain skip for one stream, or that no test watches (see
 * src/held-position.ts in packages/polyfill-connectors). Entries may only leave.
 * The same holds for known-report-faults.json, the messages that a host refuses.
 *
 * Usage: BEFORE_SHA=<merge base> AFTER_SHA=<head> node scripts/check-held-positions-shrink.mjs
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = "packages/polyfill-connectors/src";
const LISTS = [`${DIR}/held-positions.json`, `${DIR}/known-report-faults.json`];

/** Each entry of `after` that `before` lacks: "<connector> <stream> <reason>" or "<connector> unwatched". */
export function addedEntries(before, after) {
  return [
    ...Object.entries(after.cases).flatMap(([connector, cases]) =>
      Object.keys(cases)
        .filter((item) => !Object.hasOwn(before.cases[connector] ?? {}, item))
        .map((item) => `${connector} ${item}`),
    ),
    ...after.unwatched
      .filter((connector) => !before.unwatched.includes(connector))
      .map((connector) => `${connector} unwatched`),
  ];
}

function listAt(commit, path) {
  const exists = execFileSync("git", ["ls-tree", "--name-only", commit, "--", path], { encoding: "utf8" }).trim();
  if (!exists) return null;
  const list = JSON.parse(execFileSync("git", ["show", `${commit}:${path}`], { encoding: "utf8" }));
  return list.cases ? list : { cases: list, unwatched: [] };
}

function main() {
  const { BEFORE_SHA, AFTER_SHA } = process.env;
  if (!BEFORE_SHA || !AFTER_SHA) throw new Error("BEFORE_SHA and AFTER_SHA must be set");
  for (const path of LISTS) {
    const before = listAt(BEFORE_SHA, path);
    const after = listAt(AFTER_SHA, path);
    if (before === null) continue; // The change that adds the list.
    if (after === null) throw new Error(`${path} is gone`);
    const added = addedEntries(before, after);
    if (added.length > 0) {
      throw new Error(
        `${path} may only shrink; repair the connector, or give it a watched test, instead (${DIR}/held-position.ts): ${added.join(", ")}`,
      );
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
