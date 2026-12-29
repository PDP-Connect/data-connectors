#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Refuses a connector update that must not go out as a small update.
 *
 * An update that would ask people to sign in again, take away a kind of
 * data, ask for more access, or give stored records other names must carry
 * a new main version number. The rule itself is the server's, copied
 * unchanged into
 * connectors/_conformance/host-model/data-connect/update-classifier.ts
 * (see originals.json there): `updateHoldReasons(before, after)` names
 * every reason an update waits for the person, and `new_major_version` is
 * one of them. Any other reason without `new_major_version` is refused
 * here, at pull-request time and again before anything is published, so
 * the pull request goes red and says why instead of the update reaching
 * people as a small one.
 *
 * BEFORE_SHA and AFTER_SHA are read the way
 * scripts/check-publish-version-bumps.mjs reads them, and the changed
 * connectors come from the same `selectChangedConnectors`. Each changed
 * connector's manifest is then compared in both commits. A new connector
 * is allowed. A manifest that cannot be read is refused. Every refusal is
 * listed, not only the first.
 *
 * The comparison base should be what is really published, not only the
 * merge base: a connector merged but never published must still be
 * compared with the last published manifest. The publish workflow passes
 * PREVIOUS_CATALOG, the catalog it fetched and verified against its
 * signature before anything is published; a connector whose version at
 * AFTER_SHA is not in that catalog is compared with the manifest of the
 * catalog's latest published version for it, found in the history of the
 * catalog's source commit. A pull-request job has no safe read of that
 * catalog without secrets (it would need registry access and a signature
 * check), so at pull-request time only the two commits are compared.
 *
 * Known limit: a field removed inside anyOf, oneOf or allOf is not seen
 * by the copied rule, so this check does not see it either.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { updateHoldReasons } from "../connectors/_conformance/host-model/data-connect/update-classifier.ts";
import { PUBLISHABLE_CONNECTORS } from "./connector-publish-allowlist.mjs";
import { selectChangedConnectors } from "./select-publish-connectors.mjs";

/** Each reason in the words a person reviewing the pull request needs. */
export const REASON_WORDS = Object.freeze({
  removed_streams: "removes a stream or a field",
  sign_in: "asks people to sign in again or set up something new",
  permissions: "asks for more or different access",
  renames_records: "gives stored records other names",
  different_publisher: "comes from another publisher or names another source",
  new_major_version: "carries a new main version number",
  unknown: "changes something the rule cannot place",
});

const SHA = /^[0-9a-f]{40}$/i;
const ZERO_SHA = /^0{40}$/;

/**
 * One connector's manifest at one commit: `{ manifest }`, `{ missing }`
 * when the connector is not there, or `{ error }` when it cannot be read.
 */
function manifestAt(commit, manifestName, cwd) {
  if (!commit || ZERO_SHA.test(commit)) return { missing: true };
  if (!SHA.test(commit)) return { error: `'${commit}' is not a commit` };
  const path = `connectors/${manifestName}/manifest.json`;
  let text;
  try {
    text = execFileSync("git", ["show", `${commit}:${path}`], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error.stderr?.trim() || error.message;
    if (/does not exist in|exists on disk, but not in/.test(stderr)) {
      return { missing: true };
    }
    return { error: `cannot read ${path} at ${commit}: ${stderr}` };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return { error: `${path} at ${commit} is not valid JSON: ${error.message}` };
  }
  if (typeof manifest?.version !== "string" || manifest.version === "") {
    return { error: `${path} at ${commit} declares no version string` };
  }
  return { manifest };
}

/**
 * The manifest of the catalog's latest published version of one
 * connector, or `{ missing }` when the catalog has never published it,
 * `{ published }` when the version about to go out is already published,
 * or `{ error }` when the published manifest cannot be found.
 */
function publishedManifest(catalog, connector, afterVersion, cwd) {
  const entry = (catalog.connectors ?? []).find(
    (candidate) => candidate?.connector_key === connector.connectorKey,
  );
  if (!entry) return { missing: true };
  const publishedVersions = (entry.versions ?? []).map((release) => release?.version);
  if (publishedVersions.includes(afterVersion)) return { published: true };
  const latestVersion = entry.latest?.version;
  if (typeof latestVersion !== "string" || latestVersion === "") {
    return { error: `the published catalog names no latest version of ${connector.manifest}` };
  }
  if (!SHA.test(catalog.source_commit ?? "")) {
    return { error: "the published catalog names no source commit" };
  }
  // The published manifest is the one the catalog's source commit or an
  // ancestor of it declared at the latest published version. Walking the
  // manifest's own history finds it even when a newer, never published
  // version was merged after it.
  let commits;
  try {
    commits = execFileSync(
      "git",
      [
        "log",
        "--format=%H",
        catalog.source_commit,
        "--",
        `connectors/${connector.manifest}/manifest.json`,
      ],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    const stderr = error.stderr?.trim() || error.message;
    return { error: `cannot read the history of ${connector.manifest}: ${stderr}` };
  }
  for (const commit of commits) {
    const read = manifestAt(commit, connector.manifest, cwd);
    if (read.manifest?.version === latestVersion) return read;
  }
  return {
    error:
      `cannot find the published ${connector.manifest} ${latestVersion} manifest ` +
      `in the history of ${catalog.source_commit}`,
  };
}

function result(connector, oldVersion, newVersion, reasons, note = null) {
  const refused =
    reasons.some((reason) => reason !== "new_major_version") &&
    !reasons.includes("new_major_version");
  return {
    connector: connector.manifest,
    connectorKey: connector.connectorKey,
    oldVersion,
    newVersion,
    reasons,
    refused,
    note,
  };
}

/** One result line: connector, old and new version, reasons in plain words. */
export function formatResult(entry) {
  const versions =
    entry.oldVersion === null
      ? `new at ${entry.newVersion}`
      : `${entry.oldVersion} -> ${entry.newVersion}`;
  const words = entry.reasons.map((reason) => REASON_WORDS[reason] ?? reason);
  const detail = entry.note ?? (words.length > 0 ? words.join("; ") : "no reason to wait");
  return `${entry.connector} ${versions}: ${detail}${entry.refused ? " — refused without a new main version number" : ""}`;
}

/**
 * Compare every changed connector's manifest in both commits, and, when
 * a verified previous catalog is given, every connector whose version at
 * `after` has not been published yet against its last published manifest.
 * Returns one result per connector compared; refusals are the results
 * with `refused` set, plus `selectionError` when the publish-selection
 * rule itself refused (its refusal is reported, and the update rule
 * still runs so every refusal is listed).
 */
export async function checkConnectorUpdates({
  before,
  after,
  cwd = process.cwd(),
  connectors = PUBLISHABLE_CONNECTORS,
  previousCatalog = null,
  selectChanged = selectChangedConnectors,
}) {
  if (!before) throw new Error("BEFORE_SHA is not set");
  if (!after) throw new Error("AFTER_SHA is not set");

  let selectionError = null;
  let changed = [];
  try {
    changed = await selectChanged({ before, after, cwd, connectors });
  } catch (error) {
    selectionError = error.message;
  }
  const changedNames = new Set(changed.map(({ manifest }) => manifest));

  const results = [];
  for (const connector of connectors) {
    const afterRead = manifestAt(after, connector.manifest, cwd);
    if (afterRead.missing) continue;
    const isChanged = changedNames.has(connector.manifest);

    let baseRead = null;
    if (previousCatalog !== null && !afterRead.error) {
      const published = publishedManifest(
        previousCatalog,
        connector,
        afterRead.manifest.version,
        cwd,
      );
      if (published.published) continue;
      if (!published.missing) baseRead = published;
    }
    if (baseRead === null) {
      if (!isChanged) continue;
      baseRead = manifestAt(before, connector.manifest, cwd);
    }

    if (afterRead.error) {
      results.push(
        result(connector, null, "unreadable", ["unknown"], afterRead.error),
      );
      continue;
    }
    if (baseRead.error) {
      results.push(
        result(
          connector,
          null,
          afterRead.manifest.version,
          ["unknown"],
          baseRead.error,
        ),
      );
      continue;
    }
    if (baseRead.missing) {
      results.push(
        result(connector, null, afterRead.manifest.version, [], "new connector"),
      );
      continue;
    }
    const reasons = updateHoldReasons(baseRead.manifest, afterRead.manifest);
    results.push(
      result(
        connector,
        baseRead.manifest.version,
        afterRead.manifest.version,
        reasons,
      ),
    );
  }
  return { results, refusals: results.filter((entry) => entry.refused), selectionError };
}

async function main() {
  const before = process.env.BEFORE_SHA;
  const after = process.env.AFTER_SHA;
  const previousCatalog = process.env.PREVIOUS_CATALOG
    ? JSON.parse(readFileSync(process.env.PREVIOUS_CATALOG, "utf8"))
    : null;
  const { results, refusals, selectionError } = await checkConnectorUpdates({
    before,
    after,
    previousCatalog,
  });
  for (const entry of results) {
    if (entry.refused) console.error(`::error::${formatResult(entry)}`);
    else console.log(formatResult(entry));
  }
  if (selectionError !== null) {
    console.error(`::error::${selectionError}`);
  }
  if (results.length === 0 && selectionError === null) {
    console.log(
      `No connector version changed between ${before} and ${after}.`,
    );
  }
  if (refusals.length > 0 || selectionError !== null) {
    console.error(
      `connector update check refused ${refusals.length} update${refusals.length === 1 ? "" : "s"}` +
        (selectionError === null ? "" : " and the publish-selection rule refused as well") +
        ": an update that asks people to sign in again, takes away a kind of data, " +
        "asks for more access or gives stored records other names must carry a new main version number.",
    );
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    console.error(`connector update check refused: ${error.message}`);
    process.exit(1);
  });
}
