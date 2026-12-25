// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import test from "node:test";

interface JsonSchema {
  type?: string | string[];
  x_pdpp_role?: string;
  x_pdpp_actor_values?: unknown;
  x_pdpp_type?: string;
  x_pdpp_currency?: string;
  x_pdpp_currency_field?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
}

interface ManifestStream {
  name?: string;
  display?: { feed_role?: string };
  relationships?: {
    cardinality?: string;
    foreign_key?: string;
    stream?: string;
  }[];
  schema?: {
    properties?: Record<string, JsonSchema>;
  };
}

interface ConnectorManifest {
  connector_key?: string;
  streams?: ManifestStream[];
}

import { manifestPath as MANIFEST_PATH, manifestFileNames } from "./connector-paths.ts";

const FIELD_ROLES = new Set([
  "primary-title",
  "secondary",
  "event-time",
  "actor",
  "amount",
  "media",
  "reading-path",
  "attachments",
]);
const STRING_ROLES = new Set(["primary-title", "secondary", "actor", "media"]);
const CURRENCY_UNITS = new Set(["currency_minor_units", "currency_milliunits", "currency_major_units"]);
const UNDENOMINATED_AMOUNTS = new Set([
  "amazon.orders.order_total_cents", // Orders carry formatted text, with no ISO field.
  "ynab.transactions.amount", // The currency is on the related budget.
]);
// Services that serve only US accounts may state a fixed currency on records
// that carry no currency field. Multi-currency services name a field instead.
const US_ONLY_FIXED_CURRENCY_CONNECTORS = new Map([
  ["heb", "USD"], // heb.com orders from H-E-B's US stores.
  ["usaa", "USD"], // USAA holds US-dollar accounts for US members.
  ["venmo", "USD"], // Venmo pays between US bank accounts and cards.
  ["wholefoods", "USD"], // Orders are read from amazon.com.
]);

// These snapshots have no field that belongs in a presentation slot.
const ROLELESS_STREAMS = new Set([
  "chase.balances",
  "reddit.submitted_stats",
  "reddit.comments_stats",
  "reddit.upvoted_stats",
  "reddit.downvoted_stats",
  "reddit.hidden_stats",
  "slack.dm_read_states",
  "usaa.account_stats",
  "claude-code.usage",
]);

const ACTOR_VALUE_KEYS = new Set(["self", "service", "other", "step"]);

/**
 * Problems with one property's `x_pdpp_actor_values` declaration, as short
 * messages. Empty when the declaration is valid.
 */
export function actorValuesProblems(schema: JsonSchema): string[] {
  if (schema.x_pdpp_actor_values === undefined) {
    return [];
  }
  const problems: string[] = [];
  if (schema.x_pdpp_role !== "actor") {
    problems.push(
      `x_pdpp_actor_values is only allowed on x_pdpp_role="actor" (found ${JSON.stringify(schema.x_pdpp_role ?? null)})`
    );
  }
  const declared = schema.x_pdpp_actor_values;
  if (typeof declared !== "object" || declared === null || Array.isArray(declared)) {
    problems.push("x_pdpp_actor_values must be an object");
    return problems;
  }
  const entries = Object.entries(declared);
  if (entries.length === 0) {
    problems.push("x_pdpp_actor_values needs at least one key");
  }
  const owner = new Map<string, string>();
  for (const [key, list] of entries) {
    if (!ACTOR_VALUE_KEYS.has(key)) {
      problems.push(`x_pdpp_actor_values.${key}: unknown key (allowed: self, service, other, step)`);
    }
    if (!Array.isArray(list) || list.length === 0) {
      problems.push(`x_pdpp_actor_values.${key}: must be a non-empty array`);
      continue;
    }
    const seen = new Set<string>();
    for (const value of list) {
      if (typeof value !== "string" || value.length === 0) {
        problems.push(`x_pdpp_actor_values.${key}: values must be non-empty strings`);
        continue;
      }
      if (seen.has(value)) {
        problems.push(`x_pdpp_actor_values.${key}: duplicate value "${value}"`);
      }
      seen.add(value);
      const other = owner.get(value);
      if (other !== undefined && other !== key) {
        problems.push(`x_pdpp_actor_values: value "${value}" is in both ${other} and ${key}`);
      } else {
        owner.set(value, key);
      }
    }
  }
  return problems;
}
const FEED_ROLES = new Set(["row", "part", "facet", "account"]);
// A part shows inside one parent: under a feed item (row) or inside a
// container's own view (facet), never under an account summary or another part.
const PART_PARENT_ROLES = new Set<unknown>(["row", "facet"]);

function schemaTypes(schema: JsonSchema): string[] {
  const { type } = schema;
  if (typeof type === "string") {
    return [type];
  }
  if (Array.isArray(type)) {
    return type.filter((entry): entry is string => typeof entry === "string");
  }
  return [];
}

/** True when the schema's type is `wanted`, optionally with null, and nothing else. */
function onlyTypes(schema: JsonSchema, wanted: string): boolean {
  const types = schemaTypes(schema);
  return types.includes(wanted) && types.every((type) => type === wanted || type === "null");
}

/**
 * Problems with one property declared `x_pdpp_role: "attachments"`. The role
 * marks a list of file references, so the field must be an array. The item
 * property that holds the file name may declare `primary-title`; there can be
 * at most one, and it must be a string.
 */
export function attachmentsProblems(schema: JsonSchema): string[] {
  if (schema.x_pdpp_role !== "attachments") {
    return [];
  }
  const problems: string[] = [];
  if (!onlyTypes(schema, "array")) {
    problems.push('x_pdpp_role="attachments" requires an array field (null allowed, nothing else)');
  }
  const itemProperties = Object.entries(schema.items?.properties ?? {});
  const names = itemProperties.filter(([, item]) => item.x_pdpp_role === "primary-title");
  if (names.length > 1) {
    problems.push(`attachment items declare ${names.length} primary-title properties`);
  }
  for (const [name, item] of names) {
    if (!onlyTypes(item, "string")) {
      problems.push(`attachment item ${name} is primary-title but not a string`);
    }
  }
  for (const [name, item] of itemProperties) {
    if (item.x_pdpp_role !== undefined && item.x_pdpp_role !== "primary-title") {
      problems.push(
        `attachment item ${name} declares x_pdpp_role="${String(item.x_pdpp_role)}"; only primary-title names a file`
      );
    }
  }
  return problems;
}

function manifestFiles(): string[] {
  return manifestFileNames()
    .filter((name) => name.endsWith(".json"))
    .sort();
}

function readManifest(file: string): ConnectorManifest {
  return JSON.parse(readFileSync(MANIFEST_PATH(file.replace(/\.json$/, "")), "utf8")) as ConnectorManifest;
}

test("connector manifest streams declare a feed role and parts declare a row or facet parent", () => {
  const violations: string[] = [];

  for (const file of manifestFiles()) {
    const manifest = readManifest(file);
    const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");
    const streams = manifest.streams ?? [];
    for (const stream of streams) {
      const key = `${connectorKey}.${stream.name ?? "<unnamed>"}`;
      const role = stream.display?.feed_role;
      if (role === undefined || !FEED_ROLES.has(role)) {
        violations.push(`${key}: expected row, part, facet, or account, got ${role}`);
      }
      if (role !== "part") continue;

      const hasParent = stream.relationships?.some(
        (relation) =>
          relation.cardinality === "has_one" &&
          typeof relation.foreign_key === "string" &&
          Object.hasOwn(stream.schema?.properties ?? {}, relation.foreign_key) &&
          typeof relation.stream === "string" &&
          streams.some(
            (parent) =>
              parent !== stream && parent.name === relation.stream && PART_PARENT_ROLES.has(parent.display?.feed_role)
          )
      );
      if (!hasParent) {
        violations.push(`${key}: part must declare a has_one link to a row or facet parent stream`);
      }
    }
  }

  assert.equal(violations.length, 0, violations.join("\n"));
});

test("connector manifest streams declare presentation roles for model and UI surfaces", () => {
  const violations: string[] = [];
  const rolelessStreams = new Set(ROLELESS_STREAMS);

  for (const file of manifestFiles()) {
    const manifest = readManifest(file);
    const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");

    for (const stream of manifest.streams ?? []) {
      const streamName = stream.name ?? "<unnamed>";
      const roleEntries = Object.entries(stream.schema?.properties ?? {}).flatMap(([field, schema]) => {
        const role = schema.x_pdpp_role;
        return typeof role === "string" && role.length > 0 ? [{ field, role }] : [];
      });

      if (roleEntries.length === 0) {
        const streamKey = `${connectorKey}.${streamName}`;
        if (!rolelessStreams.delete(streamKey)) {
          violations.push(`${streamKey}: no schema.properties[field].x_pdpp_role declarations`);
        }
        continue;
      }

      for (const { field, role } of roleEntries) {
        if (!FIELD_ROLES.has(role)) {
          violations.push(`${connectorKey}.${streamName}.${field}: unknown x_pdpp_role="${role}"`);
        }
        const types = schemaTypes(stream.schema?.properties?.[field] ?? {});
        const stringCompatible = types.includes("string") || (role === "actor" && types.includes("array"));
        if (STRING_ROLES.has(role) && !stringCompatible) {
          violations.push(`${connectorKey}.${streamName}.${field}: x_pdpp_role="${role}" requires a string field`);
        }
        if (role === "reading-path" && !(types.length === 1 && types[0] === "boolean")) {
          violations.push(
            `${connectorKey}.${streamName}.${field}: x_pdpp_role="reading-path" requires a boolean field`
          );
        }
      }

      for (const { field } of roleEntries) {
        for (const problem of attachmentsProblems(stream.schema?.properties?.[field] ?? {})) {
          violations.push(`${connectorKey}.${streamName}.${field}: ${problem}`);
        }
      }

      const primaryTitleCount = roleEntries.filter(({ role }) => role === "primary-title").length;
      if (primaryTitleCount > 1) {
        violations.push(`${connectorKey}.${streamName}: declares ${primaryTitleCount} primary-title fields`);
      }
    }
  }

  for (const key of rolelessStreams) {
    violations.push(`${key}: remove the stale roleless-stream exception`);
  }
  assert.deepEqual(violations, []);
});

test("headline amounts declare their currency unit and how to find their currency", () => {
  const violations: string[] = [];

  for (const file of manifestFiles()) {
    const manifest = readManifest(file);
    const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");
    for (const stream of manifest.streams ?? []) {
      const properties = stream.schema?.properties ?? {};
      for (const [field, schema] of Object.entries(properties)) {
        if (schema.x_pdpp_role !== "amount") continue;

        const key = `${connectorKey}.${stream.name}.${field}`;
        const { x_pdpp_type: unit, x_pdpp_currency: currency, x_pdpp_currency_field: currencyField } = schema;
        if (unit === undefined || !CURRENCY_UNITS.has(unit)) {
          violations.push(`${key}: missing or unknown currency unit`);
        }

        if (currency !== undefined && currencyField !== undefined) {
          violations.push(`${key}: declare only one currency source`);
        } else if (currency !== undefined) {
          if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) {
            violations.push(`${key}: expected a three-letter ISO currency code`);
          }
        } else if (currencyField !== undefined) {
          if (
            typeof currencyField !== "string" ||
            currencyField === field ||
            !Object.hasOwn(properties, currencyField) ||
            !schemaTypes(properties[currencyField] ?? {}).includes("string")
          ) {
            violations.push(`${key}: currency field must name a sibling string field`);
          }
        } else if (!UNDENOMINATED_AMOUNTS.has(key)) {
          violations.push(`${key}: missing currency or currency field`);
        }
      }
    }
  }

  assert.equal(violations.length, 0, violations.join("\n"));
});

test("a fixed currency is declared only for a US-only service whose record has no currency field", () => {
  const violations: string[] = [];
  const unusedFixedCurrencyConnectors = new Set(US_ONLY_FIXED_CURRENCY_CONNECTORS.keys());

  for (const file of manifestFiles()) {
    const manifest = readManifest(file);
    const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");
    for (const stream of manifest.streams ?? []) {
      const properties = stream.schema?.properties ?? {};
      for (const [field, schema] of Object.entries(properties)) {
        const { x_pdpp_currency: currency } = schema;
        if (currency === undefined) continue;

        const key = `${connectorKey}.${stream.name}.${field}`;
        const allowed = US_ONLY_FIXED_CURRENCY_CONNECTORS.get(connectorKey);
        if (allowed === undefined) {
          violations.push(
            `${key}: fixed currency ${currency} on a service not listed as US-only; name the record's currency field instead`
          );
          continue;
        }
        unusedFixedCurrencyConnectors.delete(connectorKey);
        if (currency !== allowed) {
          violations.push(`${key}: expected ${allowed}, found ${currency}`);
        }
        const currencySibling = Object.entries(properties).find(
          ([name, sibling]) => name !== field && /(^|_)currency$/.test(name) && schemaTypes(sibling).includes("string")
        );
        if (currencySibling !== undefined) {
          violations.push(
            `${key}: the record has a ${currencySibling[0]} field; reference it with x_pdpp_currency_field`
          );
        }
      }
    }
  }

  for (const key of unusedFixedCurrencyConnectors) {
    violations.push(`${key}: remove the stale US-only fixed-currency entry`);
  }
  assert.equal(violations.length, 0, violations.join("\n"));
});

test("x_pdpp_actor_values declarations are well formed", () => {
  const violations: string[] = [];
  for (const file of manifestFiles()) {
    const manifest = readManifest(file);
    const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");
    for (const stream of manifest.streams ?? []) {
      for (const [field, schema] of Object.entries(stream.schema?.properties ?? {})) {
        for (const problem of actorValuesProblems(schema)) {
          violations.push(`${connectorKey}.${stream.name ?? "<unnamed>"}.${field}: ${problem}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("actorValuesProblems rejects malformed declarations", () => {
  assert.deepEqual(
    actorValuesProblems({
      x_pdpp_role: "actor",
      x_pdpp_actor_values: { self: ["user"], step: ["user"] },
    }),
    ['x_pdpp_actor_values: value "user" is in both self and step']
  );
  assert.equal(
    actorValuesProblems({
      x_pdpp_role: "secondary",
      x_pdpp_actor_values: { self: ["user"] },
    }).length,
    1
  );
});

test("attachmentsProblems refuses a field that is not an array", () => {
  assert.deepEqual(attachmentsProblems({ x_pdpp_role: "attachments", type: "array" }), []);
  assert.deepEqual(
    attachmentsProblems({
      x_pdpp_role: "attachments",
      type: ["array", "null"],
    }),
    []
  );
  assert.equal(attachmentsProblems({ x_pdpp_role: "attachments", type: "string" }).length, 1);
  assert.equal(
    attachmentsProblems({
      x_pdpp_role: "attachments",
      type: ["boolean", "null"],
    }).length,
    1
  );
  assert.equal(
    attachmentsProblems({
      x_pdpp_role: "attachments",
      type: ["array", "string"],
    }).length,
    1
  );
  assert.deepEqual(attachmentsProblems({ type: "string" }), []);
});

test("attachmentsProblems checks the file-name property of attachment items", () => {
  const withItems = (properties: Record<string, JsonSchema>): JsonSchema => ({
    x_pdpp_role: "attachments",
    type: "array",
    items: { type: "object", properties },
  });
  assert.deepEqual(
    attachmentsProblems(
      withItems({
        filename: { type: ["string", "null"], x_pdpp_role: "primary-title" },
      })
    ),
    []
  );
  assert.equal(
    attachmentsProblems(
      withItems({
        name: { type: "string", x_pdpp_role: "primary-title" },
        filename: { type: "string", x_pdpp_role: "primary-title" },
      })
    ).length,
    1
  );
  assert.equal(attachmentsProblems(withItems({ size: { type: "integer", x_pdpp_role: "primary-title" } })).length, 1);
  assert.equal(
    attachmentsProblems(
      withItems({
        name: { type: ["string", "integer"], x_pdpp_role: "primary-title" },
      })
    ).length,
    1
  );
  assert.equal(attachmentsProblems(withItems({ sent: { type: "string", x_pdpp_role: "event-time" } })).length, 1);
});
