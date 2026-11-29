#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { KNOWN_SCAFFOLD_CONNECTORS } from "../packages/polyfill-connectors/src/connector-conformance-roster.ts";

/**
 * The complete Collection Profile manifest inventory and its publish policy.
 *
 * `manifest` names the source directory and manifest file. `connectorKey` is
 * the public OCI identity declared inside that manifest. They intentionally
 * differ for connectors whose source names use underscores.
 */
function publishExclusionReason({ manifest, exclusionReason }) {
  if (exclusionReason !== null && exclusionReason !== undefined) return exclusionReason;
  if (!KNOWN_SCAFFOLD_CONNECTORS.includes(manifest)) return null;
  return manifest === "pocket"
    ? "Pocket's service has shut down; its connector is retired."
    : "collects no owner data yet";
}

export const CONNECTOR_PUBLISH_INVENTORY = Object.freeze(
  [
    ["readwise", "readwise"],
    ["amazon", "amazon"],
    ["anthropic", "anthropic"],
    ["anthropic_live", "anthropic-live"],
    ["apple_contacts", "apple-contacts"],
    ["apple_health", "apple-health"],
    ["apple_photos", "apple-photos"],
    ["character_ai", "character-ai"],
    ["chase", "chase"],
    ["chatgpt", "chatgpt"],
    ["claude_code", "claude-code"],
    ["codex", "codex"],
    ["coros_browser", "coros-browser"],
    ["discord_browser", "discord-browser"],
    ["doordash", "doordash"],
    ["facebook", "facebook"],
    ["fitbit", "fitbit"],
    ["garmin_browser", "garmin-browser"],
    [
      "github",
      "github",
      "Shares public source github with github-browser, but four shared stream names have different record contracts; held until they are reconciled so the source keeps one declaration.",
    ],
    ["github_browser", "github-browser"],
    ["gmail", "gmail"],
    ["goodreads", "goodreads"],
    ["google_calendar", "google-calendar"],
    ["google_contacts", "google-contacts"],
    ["google_maps", "google-maps"],
    ["google_maps_data_portability", "google-maps-data-portability"],
    [
      "google_messages",
      "google-messages",
      "Requires gmcli from PATH or $GMCLI_BIN; the OCI builder does not implement a per-platform tool layer yet.",
    ],
    ["google_takeout", "google-takeout"],
    ["groupme", "groupme"],
    ["heb", "heb"],
    ["icloud_notes", "icloud-notes"],
    ["ical", "ical"],
    ["imessage", "imessage"],
    ["instinct", "instinct"],
    ["jellyfin", "jellyfin"],
    ["linkedin", "linkedin"],
    ["loom", "loom"],
    ["meta", "meta"],
    ["mountain_project", "mountain-project"],
    ["muse", "muse"],
    ["netflix_export", "netflix-export"],
    ["notion", "notion"],
    ["oura", "oura"],
    ["oura_browser", "oura-browser"],
    ["perplexity", "perplexity"],
    ["pocket", "pocket"],
    ["polar_flow", "polar-flow"],
    ["reddit", "reddit"],
    ["shopify", "shopify"],
    [
      "signal",
      "signal",
      "Requires sigtop from PATH or $SIGTOP_BIN; the OCI builder does not implement a per-platform tool layer yet.",
    ],
    [
      "slack",
      "slack",
      "Requires slackdump from PATH or $SLACKDUMP_BIN and a code-relative config asset; the OCI builder does not implement a per-platform tool layer or asset rewrite yet.",
    ],
    ["slack_browser", "slack-browser"],
    ["spotify", "spotify"],
    ["steam", "steam"],
    ["strava", "strava"],
    ["strava_browser", "strava-browser"],
    ["tiktok", "tiktok"],
    ["twitter_archive", "twitter-archive"],
    ["uber", "uber"],
    ["usaa", "usaa"],
    ["venmo", "venmo"],
    ["whatsapp", "whatsapp"],
    ["whatsapp_web", "whatsapp-web"],
    ["wholefoods", "wholefoods"],
    ["x_browser", "x-browser"],
    ["whoop", "whoop"],
    ["whoop_browser", "whoop-browser"],
    ["ynab", "ynab"],
    ["youtube", "youtube"],
    ["youtube_takeout", "youtube-takeout", "Optional Takeout profile is retained for review and must not be published with the browser-first Vana cutover."],
  ].map(([manifest, connectorKey, exclusionReason = null]) => {
    const row = { manifest, connectorKey, exclusionReason };
    return Object.freeze({ ...row, exclusionReason: publishExclusionReason(row) });
  }),
);

export const PUBLISHABLE_CONNECTORS = Object.freeze(
  CONNECTOR_PUBLISH_INVENTORY.filter(({ exclusionReason }) =>
    exclusionReason === null,
  ),
);

export const PUBLISH_EXCLUSIONS = Object.freeze(
  CONNECTOR_PUBLISH_INVENTORY.filter(({ exclusionReason }) => exclusionReason !== null),
);

export function getPublishShards(count = 6) {
  if (!Number.isSafeInteger(count) || count < 1 || count > PUBLISHABLE_CONNECTORS.length) {
    throw new TypeError(`shard count must be an integer from 1 to ${PUBLISHABLE_CONNECTORS.length}`);
  }

  const shards = Array.from({ length: count }, (_, index) => ({
    shard: index + 1,
    connectors: [],
  }));
  for (const [index, connector] of PUBLISHABLE_CONNECTORS.entries()) {
    shards[index % count].connectors.push(connector);
  }
  return shards;
}

function githubMatrix(rows) {
  return { include: rows };
}

function emitMatrix(matrix) {
  const value = JSON.stringify(matrix);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${value}\n`);
  } else {
    process.stdout.write(`${value}\n`);
  }
}

function validateInventory() {
  const manifests = new Set();
  const connectorKeys = new Set();
  for (const { manifest, connectorKey, exclusionReason } of CONNECTOR_PUBLISH_INVENTORY) {
    if (!/^[a-z0-9][a-z0-9_]*$/.test(manifest)) {
      throw new Error(`invalid manifest name '${manifest}' in connector publish inventory`);
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(connectorKey)) {
      throw new Error(`invalid connector key '${connectorKey}' in connector publish inventory`);
    }
    if (manifests.has(manifest) || connectorKeys.has(connectorKey)) {
      throw new Error(`duplicate connector identity in publish inventory: ${manifest}/${connectorKey}`);
    }
    if (exclusionReason !== null && exclusionReason.trim() === "") {
      throw new Error(`excluded connector '${connectorKey}' has no reason`);
    }
    manifests.add(manifest);
    connectorKeys.add(connectorKey);
  }
}

validateInventory();

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [command, count] = process.argv.slice(2);
  if (command === "--matrix" && count === undefined) {
    emitMatrix(
      githubMatrix(
        PUBLISHABLE_CONNECTORS.map(({ connectorKey, manifest }) => ({
          connector: connectorKey,
          manifest,
        })),
      ),
    );
  } else if (command === "--shard-matrix" && count !== undefined) {
    emitMatrix(githubMatrix(getPublishShards(Number(count))));
  } else {
    console.error(
      "usage: node scripts/connector-publish-allowlist.mjs --matrix | --shard-matrix <count>",
    );
    process.exitCode = 1;
  }
}
