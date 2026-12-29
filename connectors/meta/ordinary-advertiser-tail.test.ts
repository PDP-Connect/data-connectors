// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildAdRecords } from "./parsers.ts";

test("a blank advertiser row does not hide a later valid row or another list", () => {
	const records = buildAdRecords({
		advertisers: ["Fictional Pine Shop", "  ", "Fictional River Shop"],
		adTopics: ["Fictional Garden"],
		categories: [],
	});
	assert.deepEqual(records.map(({ kind, name }) => [kind, name]), [
		["advertiser", "Fictional Pine Shop"],
		["advertiser", "Fictional River Shop"],
		["ad_topic", "Fictional Garden"],
	]);
});
