// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { adsPayloadsOf } from "./ads-source.ts";

test("a damaged JSON line does not hide the later ordinary response", () => {
	// The plain response framing and field shape are from ads-source.test.ts.
	// All names and responses here are invented, not account data.
	const answer = (title: string) => ({
		data: { fxcal_settings: { node: {
			dfca_business_list: [{ title, subtitle: "" }],
		} } },
		extensions: { is_final: true },
	});
	const earlier = answer("Fictional Pine Shop");
	const later = answer("Fictional River Shop");
	const body = [
		JSON.stringify(earlier),
		"broken JSON line",
		JSON.stringify(later),
	].join("\n");
	assert.deepEqual(adsPayloadsOf(body), [earlier, later]);
});
