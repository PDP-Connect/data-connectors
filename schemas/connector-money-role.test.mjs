// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const connectors = new URL("../connectors/", import.meta.url);

// These fields belong to a different monetary fact than the one the row
// represents. An exemption is exact to a connector, stream and schema path.
const secondaryMoney = new Map([
  ["chase/balances/properties/available_balance_cents", "Spendable balance is not the settled ledger balance."],
  ["usaa/account_stats/properties/available_balance_cents", "Spendable balance is not the posted account balance."],
  ["usaa/transactions/properties/balance_after_cents", "Running account balance is not the transaction amount."],
  ["usaa/credit_card_billing/properties/credit_limit_cents", "Credit limit is account capacity, not a charge or balance."],
  ["usaa/credit_card_billing_stats/properties/available_credit_cents", "Unused capacity is not the current card balance."],
  ["usaa/credit_card_billing_stats/properties/cash_rewards_cents", "Rewards accrued are separate from the card balance."],
  ["wholefoods/order_items/properties/unit_price_cents", "Price per unit is not the total for the line item."],
]);

function moneyFields(schema, path = [], out = []) {
  if (!schema || typeof schema !== "object") return out;
  const type = schema.x_pdpp_type;
  if (
    (typeof type === "string" && /^currency(?:_|$)/.test(type)) ||
    Object.hasOwn(schema, "x_pdpp_currency") ||
    Object.hasOwn(schema, "x_pdpp_currency_field")
  ) out.push({ path, role: schema.x_pdpp_role });
  for (const [key, value] of Object.entries(schema)) {
    moneyFields(value, [...path, key.replaceAll("~", "~0").replaceAll("/", "~1")], out);
  }
  return out;
}

test("manifest money declares the row's amount or an explicit secondary-field reason", () => {
  const seenSecondary = new Set();
  const problems = [];
  let moneyCount = 0;
  for (const connector of readdirSync(connectors).sort()) {
    const path = new URL(`${connector}/manifest.json`, connectors);
    if (!existsSync(path)) continue;
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    for (const stream of manifest.streams ?? []) {
      const amounts = [];
      for (const field of moneyFields(stream.schema)) {
        moneyCount++;
        const identity = [connector, stream.name, ...field.path].join("/");
        if (secondaryMoney.has(identity)) {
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
  }
  assert.ok(moneyCount > 0, "the guard must inspect real manifest money fields");
  for (const [identity, reason] of secondaryMoney) {
    if (!seenSecondary.has(identity) || !reason.trim()) problems.push(`${identity}: unused exemption or missing reason`);
  }
  assert.deepEqual(problems, []);
});
