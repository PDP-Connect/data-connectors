// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { addedCases } from "./check-held-positions-shrink.mjs";

const before = { slack: { "messages page_failed": "a.test.ts" } };

test("a repaired case may leave the list, and its test may be renamed", () => {
  assert.deepEqual(addedCases(before, {}), []);
  assert.deepEqual(addedCases(before, { slack: { "messages page_failed": "b.test.ts" } }), []);
});

test("a new case is refused, for a listed connector and for another one", () => {
  assert.deepEqual(
    addedCases(before, { slack: { "files gone": "a.test.ts" }, uber: { "trips gone": "c.test.ts" } }),
    ["slack files gone", "uber trips gone"],
  );
});
