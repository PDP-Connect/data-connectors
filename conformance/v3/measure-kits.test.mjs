// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { tally } from "./measure-kits.mjs";

test("counts not-run separately and does not promote unclaimed roles", () => {
  assert.deepEqual(tally([
    { verdict: "pass" }, { verdict: "fail" }, { verdict: "not-run" }, { verdict: "not-applicable" },
  ]), { pass: 1, fail: 1, "not-run": 1 });
});
