// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { collectLinkedIn } from "./index.ts";

for (const total of [2500, 30000]) {
	test(`LinkedIn reads all ${total} connections and probes the empty boundary`, async (t) => {
		const originalSetTimeout = globalThis.setTimeout;
		t.mock.method(
			globalThis,
			"setTimeout",
			(fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) =>
				originalSetTimeout(fn, 0, ...args),
		);
		const starts: number[] = [];
		const listed: number[] = [];
		const reasons: unknown[] = [];
		const records = new Set<unknown>();
		const urn = (index: number) => `urn:li:fsd_profile:synthetic${index}`;
		const me = {
			miniProfile: {
				publicIdentifier: "synthetic-owner",
				dashEntityUrn: urn(-1),
			},
		};
		const page = {
			goto: async () => {},
			evaluate: async (_unused: unknown, args: { path: string }) => {
				const url = new URL(args.path, "https://example.invalid");
				const ok = (_body: object) => ({ _body, _status: 200 });
				if (url.pathname.endsWith("/me")) return ok(me);
				if (url.pathname.endsWith("/connectionsSummary/"))
					return ok({ total, owner: urn(-1) });
				if (url.pathname.endsWith("/connections")) {
					const start = Number(url.searchParams.get("start"));
					starts.push(start);
					return ok({
						paging: { start, count: 40, total },
						elements: Array.from(
							{ length: Math.min(40, Math.max(0, total - start)) },
							(_, index) => ({
								connectedMember: urn(start + index),
								createdAt: 1700000000000,
							}),
						),
					});
				}
				if (url.pathname.endsWith("/profiles")) {
					const ids = (url.searchParams.get("ids") ?? "")
						.slice(5, -1)
						.split(",");
					return ok({
						results: Object.fromEntries(
							ids.map((id) => [
								id,
								{
									firstName: "First",
									lastName: "Last",
									headline: "Headline",
									occupation: "Work",
									publicIdentifier: id.split(":").at(-1),
								},
							]),
						),
					});
				}
				assert.fail(`Unexpected synthetic Voyager path: ${url.pathname}`);
			},
		};
		const context = {
			page,
			requested: new Set(["connections"]),
			progress: async (message: string, extra?: { count?: number }) => {
				if (
					message === "Fetched LinkedIn connections page" &&
					extra?.count !== undefined
				)
					listed.push(extra.count);
			},
			emit: async (message: {
				diagnostics?: { termination_reason?: string };
			}) => {
				reasons.push(message.diagnostics?.termination_reason);
			},
			emitRecord: async (stream: string, record: { id: unknown }) => {
				if (stream === "connections") records.add(record.id);
			},
		};
		await collectLinkedIn(
			context as unknown as Parameters<typeof collectLinkedIn>[0],
		);
		assert.equal(listed.at(-1), total);
		assert.ok(starts.includes(total));
		assert.ok(!reasons.includes("page_budget"));
		assert.equal(records.size, total);
	});
}
