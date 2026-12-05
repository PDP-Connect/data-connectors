// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["instinct", "linkedin"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "instinct/profile": "A snapshot of the owner's Instinct profile, with no date for an action.",
  "instinct/agent_contact": "The agent's assigned addresses are a snapshot; observed_at is deprecated, never set, and was only the connector's run time.",
  "instinct/vault_entries": "A metadata inventory of vault entries; observed_at is deprecated, never set, and was only the connector's run time.",
  "linkedin/profile": "A profile snapshot with no date field.",
  "linkedin/skills": "Skills listed on the profile carry no date for when they were added or endorsed.",
  "linkedin/languages": "Languages listed on the profile carry no date for when they were added."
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
