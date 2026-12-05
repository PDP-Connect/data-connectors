// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["google_maps_data_portability", "icloud_notes"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "google_maps_data_portability/archive_jobs": "The start and export timestamps are for a connector/provider archive job, not the person's Maps activity.",
  "icloud_notes/profile": "A Notes account profile snapshot does not describe a dated user action.",
  "icloud_notes/folders": "The folder snapshot does not provide the time of a user action."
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
