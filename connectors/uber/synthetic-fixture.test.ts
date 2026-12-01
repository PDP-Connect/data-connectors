// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shape-lock test over the SYNTHETIC fixtures in `__fixtures__/synthetic/`
 * (see that directory's README): hand-authored rows, not derived from a
 * real account capture. It locks the connector's emitted-record shape
 * against schema drift and establishes no live-account result.
 *
 * It overlaps the pilot fixture check. pilot-fixture.test.ts replays its own
 * rows for the same two streams, under
 * `connectors/uber/fixtures/scrubbed/pilot-real-shape/records/`, through the
 * same validateRecord. That check permits labeled synthetic rows; a live run
 * is not a prerequisite for it, and neither test is live-capture proof.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateRecord } from "./schemas.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, "__fixtures__", "synthetic");

function readJsonlRecords(stream: string): unknown[] {
	const path = join(FIXTURES_DIR, `${stream}.jsonl`);
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line));
}

for (const stream of ["trips", "receipts"]) {
	test(`synthetic/uber/${stream}: fixture rows pass validateRecord`, () => {
		const rows = readJsonlRecords(stream);
		assert.ok(rows.length > 0, `${stream}.jsonl must not be empty`);
		for (const row of rows) {
			const result = validateRecord(stream, row as Record<string, unknown>);
			assert.ok(
				result.ok,
				`${stream} row failed validateRecord: ${JSON.stringify(result.ok ? null : result.issues)}`,
			);
		}
	});
}
