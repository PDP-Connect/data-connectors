// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { buildAccountPlanRecord } from "./parsers.ts";

test("Claude account-plan drops an impossible date without changing a valid offset timestamp", () => {
	const org = { uuid: "synthetic-account", capabilities: ["chat"] };
	const invalid = buildAccountPlanRecord({
		...org,
		created_at: "2026-02-30T14:25:00Z",
	});
	assert.equal(invalid?.account_created_at, null);
	const valid = "2024-02-29T14:25:00+05:30";
	assert.equal(
		buildAccountPlanRecord({ ...org, created_at: valid })?.account_created_at,
		valid,
	);
});
