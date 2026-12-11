// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { manifestPath } from "../../packages/polyfill-connectors/src/connector-paths.ts";

test("codex function_calls: arguments and output are lexical only, not searched by meaning", () => {
	const manifest = JSON.parse(readFileSync(manifestPath("codex"), "utf8")) as {
		streams: {
			name: string;
			query?: {
				search?: { lexical_fields?: string[]; semantic_fields?: string[] };
			};
		}[];
	};
	const search = manifest.streams.find((s) => s.name === "function_calls")
		?.query?.search;
	assert.equal(search?.semantic_fields, undefined);
	assert.deepEqual(search?.lexical_fields, [
		"name",
		"arguments",
		"output_preview",
	]);
});
