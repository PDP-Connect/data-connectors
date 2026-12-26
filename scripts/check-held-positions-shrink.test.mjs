// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { addedEntries } from "./check-held-positions-shrink.mjs";

const list = (cases, unwatched = ["loom"]) => ({ cases, unwatched });
const before = list({ slack: { "messages page_failed": "a.test.ts" } });

test("a repaired case may leave the list, and its test may be renamed", () => {
  assert.deepEqual(addedEntries(before, list({}, [])), []);
  assert.deepEqual(addedEntries(before, list({ slack: { "messages page_failed": "b.test.ts" } })), []);
});

test("a new case is refused, for a listed connector and for another one", () => {
  assert.deepEqual(
    addedEntries(before, list({ slack: { "files gone": "a.test.ts" }, uber: { "trips gone": "c.test.ts" } })),
    ["slack files gone", "uber trips gone"],
  );
});

test("a new connector without a watched test is refused", () => {
  assert.deepEqual(addedEntries(before, list(before.cases, ["loom", "newcomer"])), ["newcomer unwatched"]);
});
