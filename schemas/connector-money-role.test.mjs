// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const connectors = new URL("../connectors/", import.meta.url);

// These fields belong to a different monetary fact than the one the row
// represents. An exemption is exact to a connector, stream and schema path.
// The primary amount of each row, anchored by exact path so that deleting every
// money annotation from one of these fields cannot go unnoticed. Each must keep
// its unit type and the "amount" role.
const primaryAmounts = new Map([
  ["amazon/orders/properties/order_total_cents", "currency_minor_units"],
  ["chase/transactions/properties/amount", "currency_minor_units"],
  ["chase/current_activity/properties/amount", "currency_minor_units"],
  ["chase/balances/properties/ledger_balance_cents", "currency_minor_units"],
  ["doordash/orders/properties/total_cents", "currency_minor_units"],
  ["heb/orders/properties/total_cents", "currency_minor_units"],
  ["heb/order_items/properties/line_total_cents", "currency_minor_units"],
  ["shopify/orders/properties/total_cents", "currency_minor_units"],
  ["uber/receipts/properties/fare_total_cents", "currency_minor_units"],
  ["usaa/account_stats/properties/balance_cents", "currency_minor_units"],
  ["usaa/transactions/properties/amount", "currency_minor_units"],
  ["usaa/credit_card_billing_stats/properties/current_balance_cents", "currency_minor_units"],
  ["wholefoods/orders/properties/total_cents", "currency_minor_units"],
  ["wholefoods/order_items/properties/line_total_cents", "currency_minor_units"],
  ["ynab/transactions/properties/amount", "currency_milliunits"],
]);

const secondaryMoney = new Map([
  ["amazon/order_items/properties/unit_price_cents", "Price of one is not the total for the line item."],
  ["amazon/order_items/properties/price_per_weight_unit_cents", "Price per weight is not the total for the line item."],
  ["doordash/orders/properties/subtotal_cents", "A part of the order, not its total."],
  ["doordash/orders/properties/tax_cents", "A part of the order, not its total."],
  ["doordash/orders/properties/tip_cents", "A part of the order, not its total."],
  ["doordash/orders/properties/delivery_fee_cents", "A part of the order, not its total."],
  ["doordash/orders/properties/service_fee_cents", "A part of the order, not its total."],
  ["doordash/order_items/properties/unit_price_cents", "Price of one is not the total for the line item."],
  ["ynab/account_stats/properties/cleared_balance", "A part of the account balance."],
  ["ynab/account_stats/properties/uncleared_balance", "A part of the account balance."],
  ["ynab/categories/properties/budgeted", "A movement in the category, not what it holds."],
  ["ynab/categories/properties/activity", "A movement in the category, not what it holds."],
  ["ynab/categories/properties/goal_target", "A goal is not what the category holds."],
  ["ynab/categories/properties/goal_under_funded", "A goal is not what the category holds."],
  ["ynab/categories/properties/goal_overall_funded", "A goal is not what the category holds."],
  ["ynab/categories/properties/goal_overall_left", "A goal is not what the category holds."],
  ["ynab/month_categories/properties/budgeted", "A movement in the category, not what it holds."],
  ["ynab/month_categories/properties/activity", "A movement in the category, not what it holds."],
  ["ynab/month_categories/properties/goal_target", "A goal is not what the category holds."],
  ["ynab/month_categories/properties/goal_under_funded", "A goal is not what the category holds."],
  ["ynab/month_categories/properties/goal_overall_funded", "A goal is not what the category holds."],
  ["ynab/month_categories/properties/goal_overall_left", "A goal is not what the category holds."],
  ["ynab/months/properties/income", "One figure of a month that has several, none of them the main one."],
  ["ynab/months/properties/budgeted", "One figure of a month that has several, none of them the main one."],
  ["ynab/months/properties/activity", "One figure of a month that has several, none of them the main one."],
  ["ynab/months/properties/to_be_budgeted", "One figure of a month that has several, none of them the main one."],
  ["chase/balances/properties/available_balance_cents", "Spendable balance is not the settled ledger balance."],
  ["usaa/account_stats/properties/available_balance_cents", "Spendable balance is not the posted account balance."],
  ["usaa/transactions/properties/balance_after_cents", "Running account balance is not the transaction amount."],
  ["usaa/credit_card_billing/properties/credit_limit_cents", "Credit limit is account capacity, not a charge or balance."],
  ["usaa/credit_card_billing_stats/properties/available_credit_cents", "Unused capacity is not the current card balance."],
  ["usaa/credit_card_billing_stats/properties/cash_rewards_cents", "Rewards accrued are separate from the card balance."],
  ["wholefoods/order_items/properties/unit_price_cents", "Price per unit is not the total for the line item."],
]);

function isMoney(schema) {
  const type = schema.x_pdpp_type;
  return (
    (typeof type === "string" && /^currency(?:_|$)/.test(type)) ||
    Object.hasOwn(schema, "x_pdpp_currency") ||
    Object.hasOwn(schema, "x_pdpp_currency_field")
  );
}

const isArraySchema = (schema) =>
  schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array"));

// Each array `items` schema is its own record (for example a split inside a
// transaction), so it is a separate scope for the one-amount rule.
function moneyScopes(schema, path = [], scope = [], scopes = [scope]) {
  if (!schema || typeof schema !== "object") return scopes;
  if (isMoney(schema)) scope.push({ path, role: schema.x_pdpp_role });
  for (const [key, value] of Object.entries(schema)) {
    const segment = key.replaceAll("~", "~0").replaceAll("/", "~1");
    let next = scope;
    if (key === "items" && isArraySchema(schema) && value && typeof value === "object" && !Array.isArray(value)) {
      next = [];
      scopes.push(next);
    }
    moneyScopes(value, [...path, segment], next, scopes);
  }
  return scopes;
}

function schemaAt(schema, path) {
  return path.reduce((node, key) => node?.[key.replaceAll("~1", "/").replaceAll("~0", "~")], schema);
}

// manifests: [{ connector, streams }]. Returns { problems, moneyCount, seenSecondary }.
export function auditMoney(manifests, { primary = new Map(), secondary = new Map() } = {}) {
  const seenSecondary = new Set();
  const seenPrimary = new Set();
  const problems = [];
  let moneyCount = 0;
  for (const { connector, streams } of manifests) {
    for (const stream of streams ?? []) {
      for (const scope of moneyScopes(stream.schema)) {
        const amounts = [];
        for (const field of scope) {
          moneyCount++;
          const identity = [connector, stream.name, ...field.path].join("/");
          if (secondary.has(identity)) {
            seenSecondary.add(identity);
            if (field.role === "amount") problems.push(`${identity}: exempt field cannot be the row's amount`);
          } else if (field.role === "amount") {
            amounts.push(identity);
          } else {
            problems.push(`${identity}: declare x_pdpp_role "amount", or document why it is not the row's amount`);
          }
        }
        if (amounts.length > 1) problems.push(`Multiple row amounts: ${amounts.join(", ")}`);
      }
      for (const [identity, unit] of primary) {
        const [id, name, ...path] = identity.split("/");
        if (id !== connector || name !== stream.name) continue;
        seenPrimary.add(identity);
        const field = schemaAt(stream.schema, path);
        if (field?.x_pdpp_type !== unit) problems.push(`${identity}: expected unit type ${unit}`);
        if (field?.x_pdpp_role !== "amount") problems.push(`${identity}: expected x_pdpp_role "amount"`);
      }
    }
  }
  for (const identity of primary.keys()) {
    if (!seenPrimary.has(identity)) problems.push(`${identity}: primary amount field is missing from the manifests`);
  }
  return { problems, moneyCount, seenSecondary };
}

function loadManifests() {
  return readdirSync(connectors).sort().flatMap((connector) => {
    const path = new URL(`${connector}/manifest.json`, connectors);
    return existsSync(path) ? [{ connector, streams: JSON.parse(readFileSync(path, "utf8")).streams ?? [] }] : [];
  });
}

test("manifest money declares the row's amount or an explicit secondary-field reason", () => {
  const { problems, moneyCount, seenSecondary } = auditMoney(loadManifests(), {
    primary: primaryAmounts,
    secondary: secondaryMoney,
  });
  assert.ok(moneyCount > 0, "the guard must inspect real manifest money fields");
  for (const [identity, reason] of secondaryMoney) {
    if (!seenSecondary.has(identity) || !reason.trim()) problems.push(`${identity}: unused exemption or missing reason`);
  }
  assert.deepEqual(problems, []);
});

const money = (extra = {}) => ({ type: "integer", x_pdpp_type: "currency_minor_units", x_pdpp_currency: "USD", ...extra });
const audit = (properties, opts) =>
  auditMoney([{ connector: "x", streams: [{ name: "s", schema: { type: "object", properties } }] }], opts);

test("a split amount inside an array item is its own record", () => {
  const { problems } = audit({
    amount: money({ x_pdpp_role: "amount" }),
    splits: { type: "array", items: { type: "object", properties: { amount: money({ x_pdpp_role: "amount" }) } } },
  });
  assert.deepEqual(problems, []);
});

test("two top-level amounts on one record fail", () => {
  const { problems } = audit({
    amount: money({ x_pdpp_role: "amount" }),
    total: money({ x_pdpp_role: "amount" }),
  });
  assert.deepEqual(problems, ["Multiple row amounts: x/s/properties/amount, x/s/properties/total"]);
});

test("a primary amount stripped of every money annotation is caught", () => {
  const primary = new Map([["x/s/properties/amount", "currency_minor_units"]]);
  assert.deepEqual(audit({ amount: money({ x_pdpp_role: "amount" }) }, { primary }).problems, []);
  const stripped = audit({ amount: { type: "integer" } }, { primary }).problems;
  assert.deepEqual(stripped, [
    "x/s/properties/amount: expected unit type currency_minor_units",
    'x/s/properties/amount: expected x_pdpp_role "amount"',
  ]);
});

test("a property that happens to be named items is not an array scope", () => {
  const { problems } = audit({
    amount: money({ x_pdpp_role: "amount" }),
    properties_holder: { type: "object", properties: { items: money({ x_pdpp_role: "amount" }) } },
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^Multiple row amounts: /);
  // An object whose own property is named "items" under "properties" is still one record.
  const named = audit({
    amount: money({ x_pdpp_role: "amount" }),
    items: { type: "object", properties: { amount: money({ x_pdpp_role: "amount" }) } },
  });
  assert.equal(named.problems.length, 1);
});
