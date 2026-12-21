// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicRunReceipt, refusalReason, tally } from "./measure-kits.mjs";

test("counts not-run separately and does not promote unclaimed roles", () => {
  assert.deepEqual(tally([
    { verdict: "pass" }, { verdict: "fail" }, { verdict: "not-run" }, { verdict: "not-applicable" },
  ]), { pass: 1, fail: 1, "not-run": 1 });
});

test("projects refusal as a fixed code and only a checked suite exit", () => {
  assert.deepEqual(refusalReason(64), { code: "suite-intake-refused", exit: 64 });
  for (const exit of [0, 1, 2, 70, "64"]) assert.equal(refusalReason(exit), undefined);
});

test("public run identity only carries a version bound to the exact declaration digest", () => {
  const declarationDigest = "sha256:" + "a".repeat(64);
  const planned = { name: "ical", version: "1.0.0", declarationDigest };
  const run = { format: "pdpp-run/1", status: "complete", exit: 2, partial: false,
    executor: "collection-and-declarations", subject: { id: "ical" },
    digests: { declaration: declarationDigest }, cleanup: { ok: true },
    notes: [["private", "note"].join("-")],
  };
  const view = publicRunReceipt(run, planned);
  assert.equal(view.subject.version, "1.0.0");
  assert.equal(view.subject.id, "ical");
  assert.equal(view.declarationDigest, declarationDigest);
  assert.equal(view.notes, undefined);
  assert.equal(publicRunReceipt({ ...run, digests: { declaration: "sha256:" + "b".repeat(64) } }, planned).subject.version, undefined);
});
