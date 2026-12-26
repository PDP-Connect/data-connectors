// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { manifestPath } from "../../packages/polyfill-connectors/src/connector-paths.ts";

// These are the date and datetime shapes checked in schemas.ts. A legacy
// date-only string with no declared format is not falsely labelled date-time.
const fields = [
	["budgets", "last_modified_on", "date-time"],
	["budgets", "first_month", "date", true],
	["budgets", "last_month", "date", true],
	["accounts", "last_reconciled_at", "date-time"],
	["account_stats", "observed_on", "date"],
	["categories", "goal_creation_month", "date", true],
	["categories", "goal_target_date", "date"],
	["categories", "goal_snoozed_at", "date-time"],
	["transactions", "date", "date"],
	["scheduled_transactions", "date_first", "date"],
	["scheduled_transactions", "date_next", "date"],
	["months", "month", "date"],
	["month_categories", "month", "date"],
	["month_categories", "goal_creation_month", "date", true],
] as const;

test("YNAB manifest date formats agree with the record schemas", () => {
	const manifest = JSON.parse(
		readFileSync(manifestPath("ynab"), "utf8"),
	) as {
		streams: {
			name: string;
			schema: { properties: Record<string, { format?: string }> };
		}[];
	};
	for (const [stream, field, expected, allowAbsent] of fields) {
		const property = manifest.streams.find((entry) => entry.name === stream)
			?.schema.properties[field];
		assert.ok(property, `${stream}.${field} is missing`);
		if (allowAbsent && property.format === undefined) continue;
		assert.equal(property.format, expected, `${stream}.${field}`);
	}
});
