// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every record kind that can lead the app's Today list either names its
// activity time (exactly one field with x_pdpp_role "event-time") or is
// listed below with the reason it has none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const CONNECTORS = ["tiktok", "usaa"];

/** connector/stream -> why no field records when the person did it. */
const NO_ACTIVITY_TIME = {
  "usaa/account_stats": "Daily sampled balances; observed_on is the day the connector sampled, not a day the person acted.",
  "usaa/credit_card_billing_stats": "Daily sampled billing figures; observed_on is the day the connector sampled, not a day the person acted.",
  "tiktok/profile": "Account creation belongs to a profile snapshot, not a new recorded activity.",
  "tiktok/likes": "The saved field dates creation of the video, not when the owner liked it.",
  "tiktok/favorites": "The saved field dates creation of the video, not when the owner saved it.",
  "tiktok/favorite_collections": "A list of collections has no reliable dated owner action in this record.",
  "tiktok/following": "The following list is a snapshot without the date the owner followed each account.",
  "tiktok/followers": "The followers list is a relationship snapshot, not an action the owner took.",
  "usaa/accounts": "A bank account snapshot and balance do not represent a dated transaction.",
  "usaa/statements": "The delivery date is when the bank made a statement available, not a customer action.",
  "usaa/inbox_messages": "The received date is inbound bank communication, not when the owner sent or read anything.",
  "usaa/credit_card_billing": "A billing snapshot contains bank payment deadlines and cycle dates, not when the owner acted."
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
