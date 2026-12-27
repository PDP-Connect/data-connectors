// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { collectLinkedIn } from "./index.ts";

for (const total of [121, 5000]) {
	test(`ordinary partial HTTP 400 batches retain later readable rows (${total} members)`, async (t) => {
		t.mock.method(
			globalThis,
			"setTimeout",
			(fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
				queueMicrotask(() => fn(...args));
				return {} as ReturnType<typeof setTimeout>;
			},
		);
		const urn = (index: number) => `urn:li:fsd_profile:synthetic${index}`;
		const rejected = new Set(
			Array.from({ length: total === 121 ? 5 : 250 }, (_, i) => urn(i * 20)),
		);
		const records = new Map<unknown, unknown>();
		let batchCalls = 0;
		let singletonCalls = 0;
		const page = {
			goto: async () => {},
			evaluate: async (_unused: unknown, args: { path: string }) => {
				const url = new URL(args.path, "https://example.invalid");
				const ok = (_body: object) => ({ _body, _status: 200 });
				if (url.pathname.endsWith("/me"))
					return ok({
						miniProfile: {
							publicIdentifier: "synthetic-owner",
							dashEntityUrn: urn(-1),
						},
					});
				if (url.pathname.endsWith("/connectionsSummary/"))
					return ok({ total, owner: urn(-1) });
				if (url.pathname.endsWith("/connections")) {
					const start = Number(url.searchParams.get("start"));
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
					if (ids.length > 1) batchCalls++;
					else singletonCalls++;
					if (ids.some((id) => rejected.has(id))) return { _error: "http_400" };
					return ok({
						results: Object.fromEntries(
							ids.map((id) => [
								id,
								{
									firstName: "Synthetic",
									lastName: "Member",
									headline: "Ordinary headline",
									occupation: "Ordinary occupation",
									publicIdentifier: id.split(":").at(-1),
								},
							]),
						),
					});
				}
				assert.fail("Unexpected synthetic fixture route");
			},
		};
		await collectLinkedIn({
			page,
			requested: new Set(["connections"]),
			progress: async () => {},
			emit: async () => {},
			emitRecord: async (
				stream: string,
				record: { id: unknown; headline: unknown },
			) => {
				if (stream === "connections") records.set(record.id, record.headline);
			},
		} as unknown as Parameters<typeof collectLinkedIn>[0]);
		assert.equal(records.get(urn(total - 1)), "Ordinary headline");
		assert.equal(records.size, total - rejected.size);
		for (const id of rejected) assert.ok(!records.has(id));
		assert.equal(batchCalls, Math.floor(total / 20));
		assert.equal(singletonCalls, total === 121 ? 101 : 5000);
	});
}
