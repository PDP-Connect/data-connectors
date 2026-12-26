// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The report about a refused row names list, field and reason, and nothing of
// what the row holds. A person may hand that report to somebody else.

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { z } from "zod";
import { makeEmitRecord } from "./connector-runtime.ts";
import { makeValidateRecord } from "./schema-registry.ts";

const validateRecord = makeValidateRecord({
	notes: z
		.object({
			id: z.string(),
			title: z.string().max(5),
			kind: z.enum(["a", "b"]),
			when: z.iso.datetime(),
			parts: z.array(z.object({ size: z.number() })),
		})
		.strict(),
});

async function refuse(storedGaps?: ReadonlySet<string>) {
	const sent: EmittedMessage[] = [];
	const { emit } = makeEmitRecord({
		requested: new Map([["notes", { name: "notes" }]]),
		emit: (message) => {
			sent.push(message);
			return Promise.resolve();
		},
		emittedAt: "2026-01-01T00:00:00.000Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
		...(storedGaps ? { storedGaps } : {}),
	});
	await emit("notes", {
		id: "marker-id",
		title: "marker-title",
		kind: "marker-kind",
		when: "marker-when",
		parts: [{ size: "marker-size" }],
	});
	assert.equal(sent.length, 1);
	return sent[0] as unknown as Record<string, unknown>;
}

test("the report about a refused row holds list, fields and reasons, and no content", async () => {
	const skip = await refuse();
	assert.equal(skip.type, "SKIP_RESULT");
	assert.equal(skip.stream, "notes");
	assert.equal(skip.reason, "shape_check_failed");
	assert.doesNotMatch(JSON.stringify(skip), /marker/u);
	const { issues } = skip.diagnostics as {
		issues: { message: string; path: string }[];
	};
	assert.deepEqual(
		issues.map(({ path }) => path),
		["title", "kind", "when", "parts.0.size"],
	);
	for (const { message, path } of issues) {
		assert.ok(message.length > 0);
		assert.ok(String(skip.message).includes(`${path}: ${message}`));
	}
});

test("a stored gap keeps the row's key, because a later sync needs it, and nothing else", async () => {
	const gap = await refuse(new Set(["connector_transform_failed"]));
	assert.equal(gap.type, "DETAIL_GAP");
	assert.equal(gap.record_key, "marker-id");
	assert.doesNotMatch(
		JSON.stringify({ ...gap, record_key: undefined }),
		/marker/u,
	);
});
