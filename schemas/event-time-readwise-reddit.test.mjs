// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["readwise", "reddit"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "readwise/books": "A source inventory with no date field; highlights carry the reading activity.",
  "reddit/submitted_stats": "Current metrics for a post that its submitted record already dates; created_utc repeats the post's date, not when these values were read.",
  "reddit/comments_stats": "Current metrics for a comment that its comments record already dates; created_utc repeats the comment's date, not when these values were read.",
  "reddit/saved": "created_utc dates when the post or comment was written, not when the owner saved it; Reddit does not report the save time.",
  "reddit/upvoted": "created_utc dates when the post was written, not when the owner upvoted it; Reddit does not report the vote time.",
  "reddit/upvoted_stats": "Current metrics for an upvoted post; created_utc dates the post, not an action by the owner.",
  "reddit/downvoted": "created_utc dates when the post was written, not when the owner downvoted it; Reddit does not report the vote time.",
  "reddit/downvoted_stats": "Current metrics for a downvoted post; created_utc dates the post, not an action by the owner.",
  "reddit/hidden": "created_utc dates when the post was written, not when the owner hid it; Reddit does not report the hide time.",
  "reddit/hidden_stats": "Current metrics for a hidden post; created_utc dates the post, not an action by the owner."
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
