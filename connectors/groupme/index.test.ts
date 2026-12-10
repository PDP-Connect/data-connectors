// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	neverDroppedBySelection,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { collectGroups } from "./index.ts";

describe("GroupMe connector", () => {
	it("is properly exported", async () => {
		const mod = await import("./index.ts");
		assert.ok(mod, "module should exist");
	});
});

it("a rejected credential asks for new credentials", async () => {
	const originalFetch = globalThis.fetch;
	const failures: unknown[] = [];
	const collect = () =>
		collectGroups(
			"fixture-token",
			openFingerprintCursor(undefined, { isSelected: neverDroppedBySelection }),
			async () => {},
			async () => {},
			async (_stream, _message, options) => {
				failures.push(options);
			},
		);
	try {
		globalThis.fetch = async () => new Response(null, { status: 401 });
		await assert.rejects(collect(), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.deepEqual(
				(error as Error & { recoveryHint?: unknown }).recoveryHint,
				{ action: "refresh_credentials", retryable: false },
			);
			return true;
		});
		assert.deepEqual(failures, []);
		globalThis.fetch = async () => new Response(null, { status: 503 });
		assert.equal((await collect()).failed, true);
		assert.deepEqual(failures, [{ retryable: true }]);
	} finally {
		globalThis.fetch = originalFetch;
	}
}, 30_000);
