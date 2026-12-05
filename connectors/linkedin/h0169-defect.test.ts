// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

test("LinkedIn retains the complete skills list across eleven pages", async () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const first = source.indexOf("const SKILLS_PAGE_SIZE");
	const last = source.indexOf("\nfunction isRejectedSession(", first);
	assert.ok(first >= 0 && last > first);
	const body = stripTypeScriptTypes(source.slice(first, last));
	const offsets: number[] = [];
	const walk = new Function(
		"isRecord",
		"voyagerFetch",
		"politeDelay",
		"PAGE_DELAY_MS",
		"isFetchError",
		body + "\nreturn walkProfileSkills;",
	)(
		(value: unknown) => value !== null && typeof value === "object",
		async (_page: unknown, route: string) => {
			const start = Number(
				new URL(route, "https://example.test").searchParams.get("start"),
			);
			offsets.push(start);
			return {
				paging: { start, total: 201 },
				elements: Array.from(
					{ length: Math.min(20, 201 - start) },
					(_, index) => ({
						entityUrn: `urn:li:fsd_skill:(fixture,${start + index})`,
						name: `Skill ${start + index}`,
					}),
				),
			};
		},
		async () => {},
		0,
		() => false,
	);
	const result = await walk(
		{},
		{ entityUrn: "urn:li:fsd_profile:fixture" },
		[],
	);
	assert.equal(result.outcome, "proven");
	assert.equal(result.elements.length, 201);
	assert.equal(offsets.length, 11);
});
