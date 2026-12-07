// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import Ajv from "ajv/dist/2020.js";

const manifestRoot = new URL("../connectors/", import.meta.url);
const load = (url) => JSON.parse(readFileSync(url, "utf8"));
const validate = new Ajv({ strict: true, allErrors: true }).compile(load(new URL("./connector-manifest.schema.json", import.meta.url)));

const expected = new Map([
  ["anthropic/messages/role", { self: ["human"], service: ["assistant"] }],
  ["anthropic_live/messages/role", { self: ["human"], service: ["assistant"] }],
  ["chatgpt/messages/role", { self: ["user"], service: ["assistant"], step: ["tool", "system"] }],
  ["claude_code/messages/role", { self: ["user"], service: ["assistant"] }],
  ["codex/messages/role", { self: ["user"], service: ["assistant"], step: ["developer"] }],
  ["instinct/chat_events/role", { self: ["user"], service: ["assistant"] }],
  ["muse/messages/role", { self: ["user"], service: ["assistant"] }],
  ["perplexity/messages/role", { self: ["user"], service: ["assistant"] }],
]);

function checkDeclarations(value, location) {
  if (value === null || typeof value !== "object") return;
  if (Object.hasOwn(value, "x_pdpp_actor_values")) {
    assert.equal(value.x_pdpp_role, "actor", `${location}: only actor fields may declare classes`);
    const seen = new Set();
    const declared = Object.values(value.x_pdpp_actor_values).flat().length;
    assert.ok(declared > 0, `${location}: x_pdpp_actor_values declares no values`);
    for (const [kind, roles] of Object.entries(value.x_pdpp_actor_values)) {
      for (const role of roles) {
        assert.ok(!seen.has(role), `${location}: duplicate actor value '${role}'`);
        seen.add(role);
        if (Array.isArray(value.enum)) {
          assert.ok(value.enum.includes(role), `${location}: '${role}' in ${kind} is not in the field enum`);
        }
      }
    }
  }
  for (const [key, child] of Object.entries(value)) checkDeclarations(child, `${location}/${key}`);
}

test("known role-based conversation manifests declare the literal values they emit", () => {
  for (const [path, actorValues] of expected) {
    const [name, stream, field] = path.split("/");
    const manifest = load(new URL(`${name}/manifest.json`, manifestRoot));
    const declaration = manifest.streams.find((entry) => entry.name === stream)?.schema.properties[field];
    assert.deepEqual(declaration?.x_pdpp_actor_values, actorValues, path);
  }
});

test("every declared actor value belongs to one class, is legal for its enum and is on an actor field", () => {
  for (const name of readdirSync(manifestRoot).sort()) {
    const url = new URL(`${name}/manifest.json`, manifestRoot);
    if (!existsSync(url)) continue;
    const manifest = load(url);
    assert.ok(validate(manifest), `${name}: ${JSON.stringify(validate.errors)}`);
    checkDeclarations(manifest, name);
  }
});

test("manifest schema accepts an optional actor declaration and rejects invalid classes and literals", () => {
  const valid = (field) => validate({ streams: [{ schema: { properties: { role: field } } }] });
  assert.equal(valid({ x_pdpp_role: "actor" }), true);
  assert.equal(valid({ x_pdpp_role: "actor", x_pdpp_actor_values: { self: ["user"], step: ["tool"] } }), true);
  for (const value of [null, { stranger: ["user"] }, { service: [""] }, { self: "user" }]) {
    assert.equal(valid({ x_pdpp_role: "actor", x_pdpp_actor_values: value }), false);
  }
  assert.equal(valid({ x_pdpp_role: "primary-title", x_pdpp_actor_values: { self: ["user"] } }), false);
});

test("a declaration with zero values fails the guard", () => {
  for (const empty of [{}, { self: [] }, { self: [], service: [] }]) {
    assert.throws(
      () => checkDeclarations({ role: { x_pdpp_role: "actor", x_pdpp_actor_values: empty } }, "x"),
      /declares no values/,
    );
  }
  assert.doesNotThrow(() =>
    checkDeclarations({ role: { x_pdpp_role: "actor", x_pdpp_actor_values: { self: ["user"] } } }, "x"),
  );
});
