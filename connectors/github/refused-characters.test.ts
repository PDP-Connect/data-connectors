// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One character that the schema refuses must not cost the whole record.

import assert from "node:assert/strict";
import { test } from "node:test";
import { pdppSafeText } from "@pdpp/connector-protocol/pdpp-safe-text";
import {
	gistRecord,
	issueRecord,
	organizationRecord,
	pullRequestRecord,
	repoRecord,
	withoutRefusedChars,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { GitHubIssue, GitHubRepo } from "./types.ts";

const CONTROL = Array.from({ length: 32 }, (_, code) =>
	String.fromCharCode(code),
);
/** What the check refuses, asked of the check itself. */
const REFUSED = CONTROL.filter((char) => !pdppSafeText.safeParse(char).success);
const BAD = REFUSED.join("");
const KEPT = "First line\r\n\tsecond line 🌻 👩‍🌾 café";

test("the check refuses some control characters, and no line break or tab", () => {
	assert.ok(REFUSED.length > 0);
	assert.ok(!REFUSED.some((char) => "\n\r\t".includes(char)));
});

test("a text with line breaks, tabs and emoji arrives unchanged", () => {
	assert.equal(withoutRefusedChars(KEPT), KEPT);
	assert.equal(withoutRefusedChars(`${BAD}${KEPT}${BAD}`), KEPT);
	assert.equal(withoutRefusedChars(null), null);
});

const issue: GitHubIssue = {
	id: 7,
	number: 7,
	title: `Lea${BAD}k`,
	body: `${KEPT}${BAD}`,
	labels: [`gar${BAD}den`, { name: `to${BAD}ol` }],
	milestone: { title: `Spr${BAD}ing` },
	created_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
};

for (const [stream, record] of [
	["issues", issueRecord(issue)],
	["pull_requests", pullRequestRecord(issue, null, "fixture/repo")],
] as const) {
	test(`${stream}: free texts arrive without the refused characters`, () => {
		assert.equal(validateRecord(stream, record).ok, true);
		assert.equal(record.title, "Leak");
		assert.equal(record.body, KEPT);
		assert.deepEqual(record.labels, ["garden", "tool"]);
		assert.equal(record.milestone_title, "Spring");
	});
}

test("descriptions and file names arrive without them, an address is not touched", () => {
	const description = `A sh${BAD}ed`;
	const gist = gistRecord({
		id: "g1",
		public: true,
		description,
		files: { a: { filename: `no${BAD}tes.md` } },
	});
	assert.equal(validateRecord("gists", gist).ok, true);
	assert.equal(gist.description, "A shed");
	assert.equal(
		organizationRecord({ id: 1, login: "fixture", description }).description,
		"A shed",
	);
	const repo = repoRecord({
		id: 1,
		name: "shed",
		full_name: "fixture/shed",
		description,
		homepage: `https://example.org/${BAD}`,
		private: false,
		fork: false,
		archived: false,
		disabled: false,
	} satisfies GitHubRepo);
	assert.equal(repo.description, "A shed");
	assert.equal(repo.homepage, `https://example.org/${BAD}`);
});
