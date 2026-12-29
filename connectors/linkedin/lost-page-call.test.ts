// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A phone can lose one page call: the page was replaced, so the call answers
// nothing, or it never answers and the 30 s limit throws. Synthetic data only.

import assert from "node:assert/strict";
import { test } from "node:test";
import { collectLinkedIn } from "./index.ts";

// Loaded by a computed path: the phone runtime is outside this type check.
const { playwrightPageFacade } = await import(new URL("../../scripts/pageshim/runtime.ts", import.meta.url).href) as {
	playwrightPageFacade: (shim: unknown) => unknown;
};

const TOTAL = 60;
const urn = (index: number) => `urn:li:fsd_profile:synthetic${index}`;
const TIMED_OUT = "PageShim bridge call evaluate timed out after 30000ms";
type Loss = "null" | "timeout" | "chunk" | "other";

function answer(path: string): object {
	const url = new URL(path, "https://example.invalid");
	if (url.pathname.endsWith("/me"))
		return {
			plainId: 12,
			miniProfile: {
				publicIdentifier: "synthetic-owner", dashEntityUrn: "urn:li:fsd_profile:12",
				entityUrn: "urn:li:fs_miniProfile:12", objectUrn: "urn:li:member:12",
			},
		};
	if (url.pathname.endsWith("/connectionsSummary/"))
		return { entityUrn: "urn:li:fsd_connectionsSummary:12", numConnections: TOTAL };
	if (url.pathname.endsWith("/connections")) {
		const start = Number(url.searchParams.get("start"));
		return {
			paging: { start, count: 40, total: TOTAL },
			elements: Array.from({ length: Math.min(40, Math.max(0, TOTAL - start)) }, (_, i) => ({
				connectedMember: urn(start + i),
				createdAt: 1700000000000,
			})),
		};
	}
	const ids = (url.searchParams.get("ids") ?? "").slice(5, -1).split(",");
	return {
		results: Object.fromEntries(ids.map((id) => [id, {
			firstName: "First", lastName: "Last", headline: "Headline",
			publicIdentifier: id.split(":").at(-1),
		}])),
	};
}

/** Run the collector on the real phone page wrapper; `lose` picks lost calls. */
async function run(t: import("node:test").TestContext, lose: (path: string, batch: number) => Loss | null) {
	const realSetTimeout = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout",
		(fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => realSetTimeout(fn, 0, ...args));
	let batch = 0;
	let calls = 0;
	let gotos = 0;
	const shim = {
		goto: async () => { gotos += 1; },
		evaluate: async (code: string) => {
			calls += 1;
			const path = /"path":"([^"]+)"/u.exec(code)?.[1];
			if (path === undefined) return null; // a slice of a page that is gone
			if (path.includes("ids=List")) batch += 1;
			const loss = lose(path, batch);
			if (loss === "null") return null;
			if (loss === "timeout") throw new Error(TIMED_OUT);
			if (loss === "other") throw new Error("the browser was closed");
			if (loss === "chunk")
				return { type: "chunked", id: /pageshim-\d+/u.exec(code)?.[0], length: 200_000 };
			return { type: "value", value: { _body: answer(path), _status: 200 } };
		},
	};
	const ids = new Set<unknown>();
	const skips: string[] = [];
	await collectLinkedIn({
		page: playwrightPageFacade(shim),
		requested: new Set(["connections"]),
		progress: async () => {},
		emit: async (message: { type: string; reason?: string }) => {
			if (message.type === "SKIP_RESULT") skips.push(String(message.reason));
		},
		emitRecord: async (_stream: string, record: { id: unknown }) => { ids.add(record.id); },
	} as unknown as Parameters<typeof collectLinkedIn>[0]);
	return { ids, skips, calls, gotos };
}

for (const loss of ["null", "timeout", "chunk"] as const) {
	test(`one lost page call (${loss}) is read again and nothing is missing`, async (t) => {
		let lost = false;
		const result = await run(t, (_path, batch) => {
			if (batch !== 2 || lost) return null;
			lost = true;
			return loss;
		});
		assert.equal(result.ids.size, TOTAL);
		assert.deepEqual(result.skips, []);
		assert.equal(result.gotos, 2, "the feed opens at the start and once more after the loss");
	});

	test(`a page that stays lost (${loss}) keeps the connections read before it`, async (t) => {
		const result = await run(t, (_path, batch) => (batch >= 3 ? loss : null));
		assert.equal(result.ids.size, 40);
		assert.deepEqual(result.skips, ["linkedin_enumeration_unproven"]);
		assert.ok(result.calls < 30, `${result.calls} page calls`);
	});
}

test("a page lost during the list keeps the rest of the run and reports the failed read", async (t) => {
	const result = await run(t, (path) => (path.includes("/dash/connections?") ? "timeout" : null));
	assert.equal(result.ids.size, 0);
	assert.deepEqual(result.skips, ["stream_collection_failed"]);
});

test("any other error still ends the run", async (t) => {
	await assert.rejects(run(t, (_path, batch) => (batch === 2 ? "other" : null)), /browser was closed/u);
});
