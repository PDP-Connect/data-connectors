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

test("publishes only the suite's refusal lines", async () => {
  const { refusalLines } = await import("./measure-kits.mjs");
  const log = "starting\nRefused before anything started:\n  - pins.suite is not the running suite (section 3.4)\nprivate detail\n--pass-env \"X\" is refused: reason\n  - not part of a block\n";
  assert.deepEqual(refusalLines(log), [
    "Refused before anything started:",
    "  - pins.suite is not the running suite (section 3.4)",
    "--pass-env \"X\" is refused: reason",
  ]);
});
