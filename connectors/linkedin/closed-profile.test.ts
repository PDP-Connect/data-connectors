// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import {
	type BrowserCollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { collectLinkedIn } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const timeRangeFieldFor = consentTimeFieldResolver("linkedin");
const key = (id: number) => `urn:li:fsd_profile:synthetic${id}`;

// Invented records only; all calls are resolved by this local fixture.
function fakePage(options: {
	connections?: number[];
	connectedAt?: (id: number) => number;
	resolve?: (ids: string[]) => unknown;
}) {
	const members = options.connections ?? [];
	const ok = (_body: object) => ({ _body, _status: 200 });
	return {
		goto: async () => {},
		evaluate: async (_unused: unknown, args: { path: string }) => {
			const url = new URL(args.path, "https://example.invalid");
			if (url.pathname.endsWith("/me")) return ok({
				plainId: 1,
				miniProfile: {
					publicIdentifier: "synthetic-owner",
					dashEntityUrn: "urn:li:fsd_profile:synthetic-owner",
					entityUrn: "urn:li:fs_miniProfile:synthetic-owner",
					objectUrn: "urn:li:member:1",
				},
			});
			if (url.pathname.endsWith("/connectionsSummary/")) return ok({
				numConnections: members.length,
				entityUrn: "urn:li:fs_relConnectionsSummary:synthetic-owner",
			});
			if (url.pathname.endsWith("/connections")) {
				const start = Number(url.searchParams.get("start"));
				return ok({
					paging: { start, count: 40, total: members.length },
					elements: members.slice(start, start + 40).map(id => ({
						connectedMember: key(id),
						createdAt: options.connectedAt?.(id) ?? Date.UTC(2024, 0, id + 1),
					})),
				});
			}
			if (url.pathname.endsWith("/profiles") && url.searchParams.has("ids")) {
				const ids = (url.searchParams.get("ids") ?? "").slice(5, -1).split(",");
				const answer = options.resolve?.(ids);
				if (answer !== undefined) return answer;
				return ok({
					results: Object.fromEntries(ids.map(id => [id, {
						firstName: "Synthetic",
						lastName: id.slice(key(0).length - 1),
						headline: `Headline ${id}`,
						occupation: `Headline ${id}`,
						publicIdentifier: `synthetic-${id.split(":").at(-1)}`,
					}])),
				});
			}
			assert.fail("Unexpected synthetic fixture route");
		},
	} as unknown as Parameters<typeof collectLinkedIn>[0]["page"];
}

function profileFor(id: string) {
	return {
		firstName: "Synthetic",
		lastName: "Member",
		headline: `Headline ${id}`,
		occupation: `Headline ${id}`,
		publicIdentifier: `synthetic-${id.split(":").at(-1)}`,
	};
}

async function journey(
	host: Host,
	stream: string,
	pages: ReturnType<typeof fakePage>[],
): Promise<Map<string, RecordData>> {
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const page of pages) {
		const run = await runOnce({
			host, manifest: MANIFEST, streams: [stream], validateRecord, timeRangeFieldFor,
			collect: ctx => collectLinkedIn({ ...(ctx as unknown as BrowserCollectContext), page }),
		}, kept);
		const decision = host.decide(run);
		if (decision.rows && decision.replaced.includes(stream)) stored.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && message.stream === stream && decision.rows)
				stored.set(String(message.key), message.data);
			if (message.type === "STATE" && decision.positions.includes(message.stream))
				kept.positions[message.stream] = message.cursor;
			if (message.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(message.gap_id);
			if (message.type === "DETAIL_GAP" && (message as { retryable?: boolean }).retryable !== false) {
				const gapId = JSON.stringify([message.stream, message.record_key]);
				kept.gaps.set(gapId, { ...message, gap_id: gapId } as DetailGapStartEntry);
			}
		}
	}
	return stored;
}

function noDelays(t: TestContext) {
	t.mock.method(globalThis, "setTimeout", ((fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
		queueMicrotask(() => fn(...args));
		return {} as ReturnType<typeof setTimeout>;
	}) as typeof setTimeout);
}

for (const host of HOSTS) {
	test(`a connection whose profile lookup starts answering 404 keeps its stored name and headline (${host.name})`, async t => {
		noDelays(t);
		const complete = () => fakePage({ connections: [1] });
		const missing = () => fakePage({
			connections: [1],
			resolve: () => ({ _body: { errors: { [key(1)]: { status: 404 } } }, _status: 200 }),
		});
		const stored = await journey(host, "connections",
			[complete(), missing(), missing(), missing()]);
		assert.equal(stored.get(key(1))?.headline, `Headline ${key(1)}`);
		assert.equal(stored.get(key(1))?.full_name, "Synthetic 1");
	});

	test(`a connection that is new and already closed arrives; a profile that comes back is updated (${host.name})`, async t => {
		noDelays(t);
		const gone = (ids: string[]) => ({
			_body: {
				results: Object.fromEntries(ids.filter(id => id !== key(2)).map(id => [id, profileFor(id)])),
				errors: ids.includes(key(2)) ? { [key(2)]: { status: 404 } } : {},
			},
			_status: 200,
		});
		const closed = await journey(host, "connections", [
			fakePage({ connections: [1] }),
			fakePage({ connections: [1, 2], resolve: gone, connectedAt: () => Date.now() + 60_000 }),
		]);
		assert.equal(closed.size, 2);
		assert.equal(closed.get(key(2))?.headline, undefined);
		const back = await journey(host, "connections", [
			fakePage({ connections: [1, 2], resolve: gone }),
			fakePage({ connections: [1, 2], resolve: gone }),
			fakePage({ connections: [1, 2] }),
		]);
		assert.equal(back.get(key(2))?.headline, `Headline ${key(2)}`);
	});
}
