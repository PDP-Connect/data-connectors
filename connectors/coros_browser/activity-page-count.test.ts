// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { activityPage } from "./parsers.ts";

test("COROS never turns a fractional activity page count into a definite end", () => {
	assert.equal(activityPage({ dataList: [], totalPage: 1.5 })?.totalPage, null);
	assert.equal(activityPage({ dataList: [], totalPage: 1 })?.totalPage, 1);
});
