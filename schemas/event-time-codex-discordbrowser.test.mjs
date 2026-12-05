// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["codex", "discord_browser"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "codex/rules": "File modification time describes local inventory, not a recorded Codex action.",
  "codex/prompts": "Prompt-file metadata does not say when a person submitted a prompt.",
  "codex/skills": "Skill-file metadata does not say when the person used a skill.",
  "codex/history": "The history-file inventory timestamp is a filesystem modification date, not an individual history entry.",
  "codex/session_index": "The index-file modification date is not when a person began a session.",
  "codex/shell_snapshots": "File modification date describes the shell snapshot, not when the person ran a command.",
  "codex/config_inventory": "Configuration file modification time does not prove a dated user action.",
  "codex/cache_inventory": "Cache file modification time is local housekeeping, not user activity.",
  "discord_browser/profile": "The user-account creation date describes this profile, not an action represented by a feed record.",
  "discord_browser/servers": "Creation dates belong to servers and do not date when this person joined or participated.",
  "discord_browser/connections": "The snapshot of linked accounts does not report when the person linked one."
};

const isRow = (stream) => (stream.display?.feed_role ?? (Array.isArray(stream.parent_streams) && stream.parent_streams.length ? "part" : "row")) === "row";

for (const connector of CONNECTORS) {
  test(`${connector}: each row kind declares its activity time or says why it has none`, () => {
    const manifest = JSON.parse(readFileSync(new URL(`../connectors/${connector}/manifest.json`, import.meta.url), "utf8"));
    for (const stream of manifest.streams.filter(isRow)) {
      const id = `${connector}/${stream.name}`;
      // The activity time is the one field the kind marks event-time; consent_time_field governs grants and is not read here.
      const marked = Object.entries(stream.schema?.properties ?? {}).filter(([, p]) => p?.x_pdpp_role === "event-time").map(([k]) => k);
      assert.ok(marked.length <= 1, `${id} marks ${marked.length} fields event-time; mark at most one`);
      const declared = marked.length === 1;
      if (NO_ACTIVITY_TIME[id]) {
        assert.equal(declared, false, `${id} is listed as having no activity time but declares one`);
        assert.ok(NO_ACTIVITY_TIME[id].length > 10, `${id} needs a real reason`);
      } else {
        assert.ok(declared, `${id}: declare the activity time or list the kind in NO_ACTIVITY_TIME with a reason`);
      }
    }
  });
}
