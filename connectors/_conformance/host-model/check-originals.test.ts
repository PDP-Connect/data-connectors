// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The check that a host's code changed must itself notice a change. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error A plain script without types.
import { changedOriginals } from "./check-originals.mjs";

const sha = (text: string): string =>
	createHash("sha256").update(text).digest("hex");

test("a change inside the recorded lines is reported, one outside them is not", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "originals-"));
	try {
		const originals = [
			{
				host: "desktop",
				file: "a.rs",
				first: "fn rule(",
				last: "}",
				sha256: sha("fn rule() {\n  keep\n}"),
			},
		];
		const check = (text: string): string[] => {
			writeFileSync(path.join(dir, "a.rs"), text);
			return changedOriginals(dir, originals) as string[];
		};
		assert.deepEqual(check("fn rule() {\n  keep\n}\n"), []);
		assert.deepEqual(
			check("// new\nfn rule() {\n  keep\n}\nfn other() {}\n"),
			[],
		);
		assert.deepEqual(check("fn rule() {\n  drop\n}\n"), [
			"desktop: a.rs (fn rule() changed",
		]);
		assert.deepEqual(check("fn renamed() {\n  keep\n}\n"), [
			"desktop: a.rs (fn rule() is no longer there",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("every copied file is a recorded original", () => {
	const here = path.dirname(fileURLToPath(import.meta.url));
	const { originals } = JSON.parse(
		readFileSync(path.join(here, "originals.json"), "utf8"),
	) as {
		originals: Array<{ copy?: string; parts?: object[]; sha256: string }>;
	};
	const copied = originals.filter((o) => o.copy);
	assert.deepEqual(
		copied.map((o) => o.copy).sort(),
		readdirSync(path.join(here, "data-connect"))
			.map((name) => `data-connect/${name}`)
			.sort(),
	);
	for (const o of copied) {
		const text = readFileSync(path.join(here, o.copy ?? ""), "utf8");
		const below = text.split(/^\/\/ ---- Copied unchanged.*\n/m)[1];
		assert.equal(sha(o.parts ? (below ?? "") : text), o.sha256);
	}
});
