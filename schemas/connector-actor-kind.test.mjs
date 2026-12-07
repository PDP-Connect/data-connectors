// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import Ajv from "ajv/dist/2020.js";

const connectors = new URL("../connectors/", import.meta.url);
const load = (url) => JSON.parse(readFileSync(url, "utf8"));
const validate = new Ajv({ allErrors: true, strict: true }).compile(load(new URL("./connector-manifest.schema.json", import.meta.url)));

test("known sender fields with display names or handles declare their kind", () => {
  for (const [connector, field] of [["gmail", "from_name"]]) {
    const manifest = load(new URL(`${connector}/manifest.json`, connectors));
    const actor = manifest.streams.find((stream) => stream.name === "messages").schema.properties[field];
    assert.equal(actor.x_pdpp_role, "actor", connector);
    assert.equal(actor.x_pdpp_actor_kind, "person-name", `${connector}/messages/${field}`);
  }
});

test("the optional person-name kind requires an actor and cannot overlap a role-value map", () => {
  const accepts = (field) => validate({ streams: [{ schema: { properties: { sender: field } } }] });
  const actor = { x_pdpp_role: "actor" };
  const person = { ...actor, x_pdpp_actor_kind: "person-name" };
  assert.ok(accepts(actor), "legacy actors still validate");
  assert.ok(accepts(person));
  assert.ok(!accepts({ x_pdpp_actor_kind: "person-name" }));
  assert.ok(!accepts({ ...person, x_pdpp_role: "primary-title" }));
  assert.ok(!accepts({ ...actor, x_pdpp_actor_kind: "role-value" }));
  assert.ok(!accepts({ ...person, x_pdpp_actor_values: { self: ["user"] } }));
});

test("the actor annotation rules also hold under nested structure, not only direct properties", () => {
  const accepts = (schema) => validate({ streams: [{ schema }] });
  const bad = { x_pdpp_actor_kind: "person-name" };
  const good = { x_pdpp_role: "actor", x_pdpp_actor_kind: "person-name" };
  const wrap = {
    items: (child) => ({ type: "array", items: child }),
    "items under properties": (child) => ({ properties: { list: { type: "array", items: child } } }),
    "properties under items": (child) => ({ type: "array", items: { properties: { who: child } } }),
    additionalProperties: (child) => ({ additionalProperties: child }),
    patternProperties: (child) => ({ patternProperties: { "^x": child } }),
    prefixItems: (child) => ({ prefixItems: [child] }),
    allOf: (child) => ({ allOf: [child] }),
    anyOf: (child) => ({ anyOf: [child] }),
    oneOf: (child) => ({ oneOf: [child] }),
    $defs: (child) => ({ $defs: { sender: child } }),
    if_then: (child) => ({ if: {}, then: child }),
    contentSchema: (child) => ({ type: "string", contentMediaType: "application/json", contentSchema: child }),
  };
  for (const [place, make] of Object.entries(wrap)) {
    assert.ok(!accepts(make(bad)), `${place}: a person-name kind with no actor role is rejected`);
    assert.ok(!accepts(make({ ...good, x_pdpp_actor_values: { self: ["user"] } })), `${place}: a role-value map beside the kind is rejected`);
    assert.ok(!accepts(make({ ...good, x_pdpp_role: "primary-title" })), `${place}: a non-actor role is rejected`);
    assert.ok(accepts(make(good)), `${place}: a correct actor annotation still validates`);
  }
});

test("every connector's declared person-name kind is on an actor field and not a role-value mapping", () => {
  function inspect(value, path) {
    if (!value || typeof value !== "object") return;
    if (Object.hasOwn(value, "x_pdpp_actor_kind")) {
      assert.equal(value.x_pdpp_actor_kind, "person-name", path);
      assert.equal(value.x_pdpp_role, "actor", path);
      assert.equal(Object.hasOwn(value, "x_pdpp_actor_values"), false, path);
    }
    for (const [key, child] of Object.entries(value)) inspect(child, `${path}/${key}`);
  }
  for (const name of readdirSync(connectors).sort()) {
    const path = new URL(`${name}/manifest.json`, connectors);
    if (existsSync(path)) inspect(load(path), name);
  }
});
