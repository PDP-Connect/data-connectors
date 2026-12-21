// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const params = read("./parameters.json");
if (params.subjects.length === 1) {
  test("generated kit identifies one published product and offers only its own fixtures", () => {
    const declaration = read("./declaration.json");
    const [subject] = params.subjects;
    assert.deepEqual(subject.about, { name: declaration.product.name, version: declaration.product.version });
    assert.equal(subject.about.name, subject.name);
    assert.equal(subject.about.version, subject.version);
    const runs = params.collect?.runs ?? [];
    assert.equal(declaration.roles.includes("collection-runtime"), runs.length > 0);
    assert.equal(params.launcher.verbs.includes("collect"), runs.length > 0);
    assert.ok(runs.every((run) => run.declaration === subject.name));
  });
}
