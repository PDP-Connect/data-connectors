#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Refuses a new entry in held-positions.json, the list of connectors that send
 * a position and a plain skip for one stream, or that no test watches (see
 * src/held-position.ts in packages/polyfill-connectors). Entries may only leave.
 *
 * Usage: BEFORE_SHA=<merge base> AFTER_SHA=<head> node scripts/check-held-positions-shrink.mjs
 */

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const LIST = "packages/polyfill-connectors/src/held-positions.json";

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

function listAt(commit) {
  const exists = execFileSync("git", ["ls-tree", "--name-only", commit, "--", LIST], { encoding: "utf8" }).trim();
  return exists ? JSON.parse(execFileSync("git", ["show", `${commit}:${LIST}`], { encoding: "utf8" })) : null;
}

function main() {
  const { BEFORE_SHA, AFTER_SHA } = process.env;
  if (!BEFORE_SHA || !AFTER_SHA) throw new Error("BEFORE_SHA and AFTER_SHA must be set");
  const before = listAt(BEFORE_SHA);
  const after = listAt(AFTER_SHA);
  if (before === null) return; // The change that adds the list.
  if (after === null) throw new Error(`${LIST} is gone`);
  const added = addedEntries(before, after);
  if (added.length > 0) {
    throw new Error(
      `held-positions.json may only shrink; repair the connector, or give it a watched test, instead (packages/polyfill-connectors/src/held-position.ts): ${added.join(", ")}`,
    );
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
