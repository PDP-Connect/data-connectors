// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { projectKit } from "./generate-kits.mjs";
import { subjectFor } from "./generate-subjects.mjs";

const product = { name: "repo", version: "0", publisher: "PDP-Connect", repository: "https://example.test/repo" };
const declaration = { product, roles: ["source-declaration", "declaration-publisher", "collection-runtime"] };
const runs = [{ declaration: "ical", inputs: "fixtures/ical-basic" }];
const params = { subject: { id: "repo" }, launcher: { verbs: ["prepare", "collect"] }, collect: { runs } };
const digest = `sha256:${"a".repeat(64)}`;
test("connector products use published keys and versions without lending a fixture to another connector", () => {
  const amazon = subjectFor("amazon", "0.2.41", digest);
  const kit = projectKit(declaration, params, amazon);
  assert.deepEqual(kit.declaration.product, { ...product, name: "amazon", version: "0.2.41" });
  assert.deepEqual(kit.parameters.subjects, [amazon]);
  assert.deepEqual(kit.declaration.roles, ["source-declaration", "declaration-publisher"]);
  assert.equal(kit.parameters.collect, undefined);
  assert.deepEqual(kit.parameters.launcher.verbs, ["prepare"]);
  const ical = projectKit(declaration, params, subjectFor("ical", "0.1.34", digest));
  assert.deepEqual(ical.parameters.collect.runs, runs);
  assert.ok(ical.declaration.roles.includes("collection-runtime"));
  assert.ok(ical.parameters.launcher.verbs.includes("collect"));
  assert.throws(() => projectKit(declaration, params, { ...amazon, about: { ...amazon.about, name: "repo" } }), /identity/);
});
