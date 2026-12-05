// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseProfilePage } from "./parsers.ts";

const profile = (count: string) =>
	parseProfilePage(
		`<span class="p-nickname">sample-user</span><a data-tab-item="repositories" href="?tab=repositories"><span class="Counter">${count}</span></a>`,
		"https://github.com/sample-user",
	);

test("an unrepresentable repository count is unreadable, not zero", () => {
	const result = profile("9".repeat(320));
	assert.ok(result.row);
	assert.equal(result.row.repositoryCount, undefined);
	assert.ok(result.unreadableFields.includes("repositoryCount"));
});

test("finite repository counts still include zero and compact labels", () => {
	assert.equal(profile("0").row?.repositoryCount, 0);
	assert.equal(profile("1.2k").row?.repositoryCount, 1200);
});
