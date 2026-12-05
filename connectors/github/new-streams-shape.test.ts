// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * SYNTHETIC shape lock for `pinned_repositories` and `organizations` — two
 * of the streams added to close the github.profile parity gap recorded in
 * docs/migration/connector-cutover/capability-map.json.
 *
 * These rows currently have a separate synthetic shape lock. Current
 * AUTHORING.md allows labeled synthetic pilot rows; a live run is not a
 * prerequisite for the schema-drift check. Review and consolidate these
 * representative rows under
 * connectors/github/fixtures/scrubbed/pilot-real-shape/records/, then remove
 * the corresponding exemption in pilot-fixture.test.ts and this duplicate
 * shape lock. This test itself establishes no live-account result.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateRecord } from "./schemas.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = join(__dirname, "__fixtures__", "synthetic");

function readJsonlRecords(filename: string): Record<string, unknown>[] {
	return readFileSync(join(SYNTHETIC_DIR, filename), "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

for (const stream of ["pinned_repositories", "organizations"] as const) {
	test(`synthetic/github/${stream}: shape-only record shape passes validateRecord`, () => {
		const records = readJsonlRecords(`${stream}.jsonl`);
		assert.ok(records.length > 0, `${stream}.jsonl must have ≥1 record`);
		for (const record of records) {
			const result = validateRecord(stream, record);
			assert.ok(
				result.ok,
				`${stream} record ${JSON.stringify(record.id)} failed schema: ${
					result.ok
						? ""
						: result.issues.map((i) => `${i.path}: ${i.message}`).join("; ")
				}`,
			);
		}
	});
}
