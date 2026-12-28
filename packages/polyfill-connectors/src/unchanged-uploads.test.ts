// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { UnchangedUploads } from "./unchanged-uploads.ts";

const ID = "0123456789abcdef0123456789abcdef";
const A = { filename: "a.jpg" };
const B = { filename: "b.jpg" };
const C = { filename: "c.jpg" };

/** One sync over these records. Returns the names it had to upload. */
function sync(saved: unknown, records: { filename: string }[], collectionMode = "incremental") {
  const uploads = new UnchangedUploads(saved, collectionMode);
  const sent: string[] = [];
  for (const said of records) {
    if (uploads.isUnchanged(ID, said)) {
      continue;
    }
    sent.push(said.filename);
    uploads.remember(ID, said);
  }
  return { sent, state: uploads.toState() };
}

test("a file is uploaded once, again when its record changed, and in every full refresh", () => {
  const first = sync(undefined, [A]);
  assert.deepEqual(first.sent, ["a.jpg"]);
  const second = sync(first.state, [A]);
  assert.deepEqual(second, { sent: [], state: first.state });
  assert.deepEqual(sync(first.state, [A], "full_refresh").sent, ["a.jpg"]);
  assert.deepEqual(sync(first.state, [B]).sent, ["b.jpg"]);
  assert.equal(Object.values(sync(first.state, [B]).state)[0]?.length, 16);
});

test("two records under one id are both remembered, in any order", () => {
  const { state } = sync(undefined, [A, B]);
  assert.deepEqual(sync(state, [A, B]).sent, []);
  assert.deepEqual(sync(state, [B, A]), { sent: [], state });
  const changed = sync(state, [A, C]);
  assert.deepEqual(changed.sent, ["c.jpg"]);
  assert.deepEqual(sync(changed.state, [A, C]).sent, []);
});

test("when the record that was sent last is gone, the others are sent once more", () => {
  const { state } = sync(undefined, [A, B]);
  const without = sync(state, [A]);
  assert.deepEqual(without, { sent: [], state: {} });
  const again = sync(without.state, [A]);
  assert.deepEqual(again.sent, ["a.jpg"]);
  assert.deepEqual(sync(again.state, [A]).sent, []);
  // The one that is gone was not the last one: nothing to repair.
  assert.deepEqual(sync(sync(state, [B]).state, [B]).sent, []);
});

test("a file that was not met, or not remembered, is new next time", () => {
  const { state } = sync(undefined, [A]);
  assert.deepEqual(new UnchangedUploads(state, "incremental").toState(), {});
  const failed = new UnchangedUploads(state, "incremental");
  assert.equal(failed.isUnchanged(ID, B), false);
  assert.deepEqual(failed.toState(), {}, "the upload of B failed");
});

test("a saved position of another shape is no reason to stop", () => {
  for (const saved of [null, "text", 7, [], { x: 1 }, { [ID]: "" }]) {
    assert.deepEqual(sync(saved, [A]).sent, ["a.jpg"]);
  }
});
