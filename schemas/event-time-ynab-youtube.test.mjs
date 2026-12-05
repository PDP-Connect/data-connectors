// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["ynab", "youtube"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "ynab/budgets": "A budget's settings; last_modified_on is a change marker, not one dated action.",
  "ynab/accounts": "An account snapshot; last_reconciled_at is the latest reconciliation state, overwritten each time.",
  "ynab/category_groups": "Budget structure with no date field.",
  "ynab/categories": "Budget categories; their goal dates are targets, not when the person did something.",
  "ynab/payees": "A payee list with no date field.",
  "ynab/payee_locations": "Payee locations carry no date field.",
  "ynab/scheduled_transactions": "A schedule definition; date_first and date_next are when it starts and next falls due, not a completed action.",
  "ynab/months": "A budget month summary; month names the accounting period, not when the person did something.",
  "ynab/month_categories": "Per-category budget figures for a month; month names the accounting period, not when the person did something.",
  "youtube/profile": "A channel profile snapshot; joined_at is the account's join date.",
  "youtube/subscriptions": "The subscriptions page gives no date for when the owner subscribed.",
  "youtube/playlists": "Playlist metadata carries no creation or edit date.",
  "youtube/playlist_items": "Playlist pages give no date for when a video was added.",
  "youtube/likes": "The Liked Videos list gives no date for when the owner liked a video.",
  "youtube/watch_later": "The Watch Later list gives no date for when the owner saved a video."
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
