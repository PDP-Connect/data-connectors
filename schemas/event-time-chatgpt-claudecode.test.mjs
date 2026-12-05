// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["chatgpt", "claude_code"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "chatgpt/account_plan": "Plan lifecycle is not a discrete recorded conversation activity.",
  "chatgpt/account_profile": "Account creation dates describe the profile, not an action represented by this row.",
  "chatgpt/usage_summary": "First and last activity summarize many activities, not this row's creation action.",
  "claude_code/skills": "An inventory of skill definitions does not date skill use.",
  "claude_code/memory_notes": "Note-file inventory does not date an action within a session.",
  "claude_code/slash_commands": "Command definitions do not date command invocation.",
  "claude_code/usage": "First-session and computation dates belong to a multi-session summary, not a new action.",
  "claude_code/file_history": "An mtime records filesystem snapshot changes, not individual session actions.",
  "claude_code/cache_inventory": "Cache mtime is housekeeping, not the date a person did something.",
  "claude_code/backup_inventory": "Backup mtime dates a backup file instead of user activity.",
  "claude_code/config_inventory": "Filesystem configuration mtime is not an activity date."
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
