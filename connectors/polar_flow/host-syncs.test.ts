// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Several syncs in a row on each host. See connectors/_conformance/host-model/README.md. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { consentTimeFieldResolver } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { HOSTS } from "../_conformance/host-model/hosts.ts";
import {
	assertSyncs,
	type KnownFault,
	runSyncs,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { fixtureData, polarApi, type SiteData } from "./fake-polar.ts";
import { collectPolarFlow } from "./index.ts";
import { validateRecord } from "./schemas.ts";

type Page = Parameters<typeof collectPolarFlow>[0]["page"];
const STREAM = "training_sessions";
const NOW = new Date("2026-11-05T21:30:00.000Z");
const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

/** Runs a page.evaluate callback from its source, against the fake Polar Flow. */
function pageOn(data: SiteData, used: () => void): Page {
	const location = {
		href: "https://flow.polar.com/diary",
		origin: "https://flow.polar.com",
	};
	const fetch = async (url: string, init: RequestInit = {}) => {
		used();
		const a = polarApi(data)(url, init, true);
		return new Response(a.body || null, {
			status: a.status,
			headers: a.contentType ? { "content-type": a.contentType } : {},
		});
	};
	return {
		evaluate: async (fn: unknown, arg: unknown) =>
			new Function("location", "fetch", `return (${String(fn)})`)(
				location,
				fetch,
			)(structuredClone(arg)),
		goto: async () => null,
	} as unknown as Page;
}

/** A session without heart rate, so that only the history and its summary are read. */
function session(data: SiteData, id: number, day: string) {
	return {
		...data.training[0],
		id,
		hrAvg: 0,
		startDate: `${day} 08:00:00.000`,
	};
}

function plan(data: SiteData): Omit<SyncPlan, "host"> {
	let requests = 0;
	const page = pageOn(data, () => {
		requests += 1;
	});
	return {
		manifest,
		streams: [STREAM],
		validateRecord,
		timeRangeFieldFor: consentTimeFieldResolver("polar_flow"),
		rows: () => ({ [STREAM]: data.training.map((row) => String(row.id)) }),
		collect: (ctx) => {
			const watch = watchConnectorRun();
			return collectPolarFlow({ ...ctx, page, emit: (message) => {
				watch(message);
				return ctx.emit(message);
			} }, { sleep: async () => {} }, NOW);
		},
		work: { used: () => requests, perSync: 60 },
	};
}

// The desktop app drops a position that comes with "more to come", so it reads
// the same months at each sync. The server and the phone keep it.
const knownOn = (host: (typeof HOSTS)[number]): KnownFault[] =>
	host.name === "desktop"
		? [
				{
					check: "stuck",
					stream: STREAM,
					why: "a sync reads 40 months, says there is more, and the desktop app then drops its position, so the next sync reads the same 40 months; #847",
				},
			]
		: [];

for (const host of HOSTS) {
	test(`training sessions of the last two years, ${host.name}`, async () => {
		const data = fixtureData();
		data.training = [
			session(data, 1, "2025-02-03"),
			session(data, 2, "2026-06-04"),
		];
		const report = await runSyncs({
			...plan(data),
			host,
			changes: {
				2: () => data.training.push(session(data, 3, "2026-11-04")),
			},
		});
		assertSyncs(report, knownOn(host));
		// "stuck" would also hide a missing row, so count them.
		assert.equal(report.syncs.at(-1)?.stored[STREAM], 3);
	});

	test(`training sessions of the last ten years, ${host.name}`, async () => {
		const data = fixtureData();
		data.training = Array.from({ length: 10 }, (_, i) =>
			session(data, i + 1, `${String(2017 + i)}-03-04`),
		);
		const report = await runSyncs({
			...plan(data),
			host,
			streams: [{ name: STREAM, time_range: { since: "2016-11-05" } }],
		});
		assertSyncs(report, knownOn(host));
		assert.ok((report.syncs[0]?.stored[STREAM] ?? 0) > 0);
	});
}
