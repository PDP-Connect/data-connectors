// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Test-only connector for `bin/scenario-cli.test.ts`'s connector-settings
 * proof. Its single request depends on a tuning knob in its own settings
 * namespace, `PDPP_SCENARIO_SETTINGS_STUB_PAGE_SIZE` (default 2), so a replay
 * that does not run with the recording's value asks for a request the
 * scenario never recorded. NOT registered in src/orchestrator.ts.
 */

import type { RecordData, ValidateRecord } from "../connector-runtime.ts";
import { runConnector } from "../connector-runtime.ts";

const validateRecord: ValidateRecord = (_stream: string, data: RecordData) => ({
	ok: true,
	data,
});

runConnector({
	name: "scenario-settings-stub",
	validateRecord,
	async collect({ emitRecord }) {
		const baseUrl = process.env.PDPP_SCENARIO_STUB_BASE_URL;
		if (!baseUrl) {
			throw new Error("PDPP_SCENARIO_STUB_BASE_URL is not set");
		}
		const pageSize =
			process.env.PDPP_SCENARIO_SETTINGS_STUB_PAGE_SIZE?.trim() || "2";
		const url = new URL("/items", baseUrl);
		url.searchParams.set("limit", pageSize);
		const res = await fetch(url);
		if (!res.ok) {
			throw new Error(`fetch failed with status ${String(res.status)}`);
		}
		const body = (await res.json()) as { items: unknown[] };
		await emitRecord("items", {
			id: "summary",
			value: `limit=${pageSize} items=${String(body.items.length)}`,
		});
	},
});
