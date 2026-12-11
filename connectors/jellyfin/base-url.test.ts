// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateBaseUrl } from "./index.ts";

const cases: Array<[string, string]> = [
	["https://jf.example.com/web/#/login", "https://jf.example.com/"],
	["https://jf.example.com/web/#/home.html", "https://jf.example.com/"],
	["https://jf.example.com/web/index.html#!/login.html", "https://jf.example.com/"],
	["https://jf.example.com/web", "https://jf.example.com/"],
	["https://host/jellyfin/web/#/home", "https://host/jellyfin/"],
	["https://host/jellyfin/web/index.html#!/details?id=1", "https://host/jellyfin/"],
	["https://host/jellyfin", "https://host/jellyfin/"],
	["https://host/jellyfin/", "https://host/jellyfin/"],
	["https://jf.example.com", "https://jf.example.com/"],
	["https://jf.example.com:8920/", "https://jf.example.com:8920/"],
	["http://localhost:8096", "http://localhost:8096/"],
	["https://jf.example.com/?foo=bar", "https://jf.example.com/"],
	["https://host/jellyfin/web/?foo=bar#/home", "https://host/jellyfin/"],
	["https://host/webstuff/", "https://host/webstuff/"],
	["https://host/web/jellyfin/", "https://host/web/jellyfin/"],
	["https://host/web/jellyfin/web/#/home", "https://host/web/jellyfin/"],
];

for (const [input, expected] of cases) {
	test(`validateBaseUrl(${input}) resolves the API base ${expected}`, () => {
		const base = validateBaseUrl(input);
		assert.equal(base.href, expected);
		assert.equal(
			new URL("Users/AuthenticateByName", base).href,
			`${expected}Users/AuthenticateByName`,
		);
	});
}

test("validateBaseUrl still rejects userinfo and plain http off loopback", () => {
	assert.throws(
		() => validateBaseUrl("https://u:p@jf.example.com/web/#/login"),
		/jellyfin_base_url_has_userinfo/,
	);
	assert.throws(
		() => validateBaseUrl("http://jf.example.com/web/#/login"),
		/jellyfin_base_url_requires_https_non_loopback/,
	);
});
