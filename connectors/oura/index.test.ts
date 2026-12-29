// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The page-budget correction: exhausting the per-run budget and receiving
 * no `next_token` used to produce a byte-identical result, so a stopped walk
 * read as a finished one. Oura's cursor is `last_day`, which becomes the next
 * run's `start_date` for new data, plus the saved `resume` tails a
 * budget-stopped walk still owes — advancing `last_day` without saving the
 * unread page's token would skip days this run never read.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StartMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { ouraPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { savedPosition } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { collectOura } from "./index.ts";

/** The real governor with pacing switched off — production retry and
 *  classification path intact, only the rate ceiling skipped. */
function unpacedGovernor(): ReturnType<typeof createConnectorHttpGovernor> {
	return createConnectorHttpGovernor({
		name: "oura",
		maxAttempts: 1,
		pacingInitialIntervalMs: 0,
		profile: ouraPacingProfile(),
	});
}

interface OuraPageFixture {
	data?: Array<{
		average_breath?: number;
		contributors?: Record<string, number>;
		day: string;
		id: string;
		restless_periods?: number;
		score?: number;
		time_in_bed?: number;
		type?: string;
	}>;
	next_token?: string | null;
}

/**
 * Serve queued pages through the REAL production fetch path (`globalThis.fetch`
 * -> `oura()` -> the HTTP governor), so these tests exercise the shipped walk.
 */
function withOuraPages<T>(
	pages: OuraPageFixture[],
	run: (requested: URL[]) => Promise<T>,
): Promise<T> {
	const original = globalThis.fetch;
	const requested: URL[] = [];
	let index = 0;
	globalThis.fetch = ((input: URL | string) => {
		requested.push(new URL(String(input)));
		const page = pages[index] ?? { data: [] };
		index += 1;
		return Promise.resolve(new Response(JSON.stringify(page), { status: 200 }));
	}) as typeof globalThis.fetch;
	return run(requested).finally(() => {
		globalThis.fetch = original;
	});
}

/**
 * Endpoint-aware variant: `collectSleep` fetches /sleep and /daily_sleep in
 * parallel (Promise.all), so a single shared page queue (indexed by request
 * order) cannot deterministically serve both endpoints alongside another
 * stream's own walk. Each endpoint gets its own independent page queue keyed
 * by the last path segment (`sleep`, `daily_sleep`, `daily_readiness`,
 * `daily_activity`).
 */
function withOuraEndpointPages<T>(
	pagesByEndpoint: Record<string, Array<OuraPageFixture | Response>>,
	run: (requested: URL[]) => Promise<T>,
	failureByEndpoint: Record<string, Error | Response> = {},
): Promise<T> {
	const original = globalThis.fetch;
	const requested: URL[] = [];
	const indexByEndpoint: Record<string, number> = {};
	globalThis.fetch = ((input: URL | string) => {
		const url = new URL(String(input));
		requested.push(url);
		const endpoint = url.pathname.split("/").at(-1) ?? "";
		const failure = failureByEndpoint[endpoint];
		if (failure) {
			return failure instanceof Response
				? Promise.resolve(failure)
				: Promise.reject(failure);
		}
		const queue = pagesByEndpoint[endpoint] ?? [];
		const i = indexByEndpoint[endpoint] ?? 0;
		indexByEndpoint[endpoint] = i + 1;
		const page = queue[i] ?? { data: [] };
		if (page instanceof Response) {
			return Promise.resolve(page);
		}
		return Promise.resolve(new Response(JSON.stringify(page), { status: 200 }));
	}) as typeof globalThis.fetch;
	return run(requested).finally(() => {
		globalThis.fetch = original;
	});
}

function makeContext({
	state = {},
	streams = [{ name: "activity" }],
}: {
	readonly state?: Record<string, unknown>;
	readonly streams?: readonly StreamScope[];
} = {}): {
	readonly ctx: CollectContext;
	readonly messages: EmittedMessage[];
	readonly records: Array<{ data: RecordData; stream: string }>;
} {
	const messages: EmittedMessage[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	const start: StartMessage = { type: "START", scope: { streams }, state };
	return {
		messages,
		records,
		ctx: {
			assist: () => Promise.resolve("asst_test"),
			capture: null,
			completeAssistance: () => Promise.resolve(),
			credentials: { OURA_PERSONAL_ACCESS_TOKEN: "token-test" },
			detailGaps: [],
			emit: (msg) => {
				messages.push(msg);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				records.push({ data, stream });
				return Promise.resolve();
			},
			emittedAt: "2026-08-07T00:00:00.000Z",
			progress: () => Promise.resolve(),
			requested: new Map(streams.map((stream) => [stream.name, stream])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: start.scope,
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled" as const,
					type: "INTERACTION_RESPONSE" as const,
				}),
			state,
		},
	};
}

/** The position the app keeps after a run, for the next one to start from. */
function lastStateCursor(
	messages: readonly EmittedMessage[],
	stream: string,
): unknown {
	return savedPosition(messages, stream);
}

function truncationSkip(
	messages: readonly EmittedMessage[],
	stream: string,
): Extract<EmittedMessage, { type: "SKIP_RESULT" }> | undefined {
	return messages.find(
		(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			message.type === "SKIP_RESULT" && message.stream === stream,
	);
}

test("a malformed final page cannot advance the activity checkpoint", async () => {
	const { ctx, messages, records } = makeContext({
		state: { activity: { asked_from: "2015-01-01", last_day: "2030-01-01" } },
	});
	await withOuraPages(
		[
			{
				data: [{ id: "synthetic-page-row", day: "2030-01-02" }],
				next_token: "synthetic-next",
			},
			{ next_token: null },
		],
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);
	assert.equal(records.length, 0);
	const hint = truncationSkip(messages, "activity")?.recovery_hint;
	assert.ok(hint && typeof hint === "object");
	assert.equal(hint.retryable, true);
	assert.equal(lastStateCursor(messages, "activity"), undefined);
});

test("a walk that exhausts naturally advances the cursor and discloses no truncation", async () => {
	// No `next_token` on the final page is the provider saying it has nothing
	// more. This is the behavior-preservation case: unchanged from before.
	const { ctx, messages, records } = makeContext();
	await withOuraPages(
		[
			{
				data: [{ id: "a1", day: "2026-08-01", score: 80 }],
				next_token: "tok-2",
			},
			{ data: [{ id: "a2", day: "2026-08-02", score: 85 }], next_token: null },
		],
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);

	assert.equal(records.length, 2, "every row on every fetched page is emitted");
	assert.equal(
		truncationSkip(messages, "activity"),
		undefined,
		"an exhausted walk must not claim truncation",
	);
	assert.deepEqual(
		lastStateCursor(messages, "activity"),
		{ asked_from: "2015-01-01", last_day: "2026-08-02" },
		"an exhausted walk advances to the latest day it saw",
	);
});

test("a budget-stopped walk is distinguishable from an exhausted one and saves its unread tail", async () => {
	// Two pages, both advertising a next_token, with a 1-page budget: the
	// provider still has more when the budget runs out. `last_day` may advance
	// to the newest day seen only because the unread page's token is saved
	// alongside it for the next sync to resume from.
	const { ctx, messages, records } = makeContext({
		state: { activity: { asked_from: "2015-01-01", last_day: "2026-07-31" } },
	});
	await withOuraPages(
		[
			{
				data: [{ id: "a1", day: "2026-08-02", score: 80 }],
				next_token: "tok-2",
			},
			{
				data: [{ id: "a2", day: "2026-08-03", score: 85 }],
				next_token: "tok-3",
			},
		],
		() => collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 1 }),
	);

	assert.equal(records.length, 1, "the enumerated prefix may still be emitted");

	const skip = truncationSkip(messages, "activity");
	assert.ok(skip, "a truncated walk must disclose itself to the owner");
	assert.equal(skip.reason, "oura_history_deferred");
	assert.equal(
		skip.message,
		"Some of your older Oura history is still being collected and will continue on the next sync.",
	);
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});

	assert.deepEqual(
		lastStateCursor(messages, "activity"),
		{
			asked_from: "2015-01-01",
			last_day: "2026-08-02",
			resume: [
				{
					endpoint: "daily_activity",
					next_token: "tok-2",
					start_date: "2026-06-18",
				},
			],
		},
		"a budget-stopped walk saves the first unread page for the next sync",
	);
});

test("a budget-stopped first walk saves its tail with its start date", async () => {
	const { ctx, messages } = makeContext();
	await withOuraPages(
		[
			{
				data: [{ id: "a1", day: "2026-08-02", score: 80 }],
				next_token: "tok-2",
			},
			{
				data: [{ id: "a2", day: "2026-08-03", score: 85 }],
				next_token: "tok-3",
			},
		],
		() => collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 1 }),
	);

	assert.ok(
		truncationSkip(messages, "activity"),
		"a truncated first-ever walk still discloses truncation",
	);
	assert.deepEqual(
		lastStateCursor(messages, "activity"),
		{
			asked_from: "2015-01-01",
			last_day: "2026-08-02",
			resume: [
				{
					endpoint: "daily_activity",
					next_token: "tok-2",
					start_date: "2015-01-01",
				},
			],
		},
		"a first run stopped by the budget still saves where it stopped",
	);
});

test("the page ceiling is what stops the walk — it does not fetch past its budget", async () => {
	const { ctx } = makeContext();
	const requested = await withOuraPages(
		[
			{ data: [{ id: "a1", day: "2026-08-01" }], next_token: "tok-2" },
			{ data: [{ id: "a2", day: "2026-08-02" }], next_token: "tok-3" },
			{ data: [{ id: "a3", day: "2026-08-03" }], next_token: "tok-4" },
		],
		async (urls) => {
			await collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 2 });
			return urls;
		},
	);

	assert.equal(requested.length, 2, "a 2-page budget fetches exactly 2 pages");
	assert.equal(
		requested[0]?.searchParams.get("next_token"),
		null,
		"the first page carries no continuation token",
	);
	assert.equal(
		requested[1]?.searchParams.get("next_token"),
		"tok-2",
		"the second page follows the provider's token",
	);
});

test("truncation is disclosed and the cursor withheld per stream, not once per run", async () => {
	// Each Oura stream walks independently, so a cap reached on one stream must
	// report and withhold on that stream alone.
	const { ctx, messages } = makeContext({
		state: {
			sleep: { asked_from: "2015-01-01", last_day: "2026-07-01" },
			activity: { asked_from: "2015-01-01", last_day: "2026-07-31" },
		},
		streams: [{ name: "sleep" }, { name: "activity" }],
	});
	await withOuraEndpointPages(
		{
			// sleep: one page, exhausted (both the session and daily_sleep walks).
			sleep: [{ data: [{ id: "s1", day: "2026-08-05" }], next_token: null }],
			daily_sleep: [
				{
					data: [{ id: "ds1", day: "2026-08-05", score: 80 }],
					next_token: null,
				},
			],
			// activity: still advertising more when the 1-page budget runs out.
			daily_activity: [
				{ data: [{ id: "a1", day: "2026-08-06" }], next_token: "tok-2" },
			],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 1 }),
	);

	assert.equal(
		truncationSkip(messages, "sleep"),
		undefined,
		"the exhausted stream must not claim truncation",
	);
	assert.deepEqual(
		lastStateCursor(messages, "sleep"),
		{ asked_from: "2015-01-01", last_day: "2026-08-05" },
		"the exhausted stream advances normally",
	);

	assert.ok(
		truncationSkip(messages, "activity"),
		"the capped stream discloses truncation",
	);
	assert.deepEqual(
		lastStateCursor(messages, "activity"),
		{
			asked_from: "2015-01-01",
			last_day: "2026-08-06",
			resume: [
				{
					endpoint: "daily_activity",
					next_token: "tok-2",
					start_date: "2026-06-18",
				},
			],
		},
		"the budget-stopped stream saves its own tail, not the other stream's",
	);
});

test("same-day sleep sessions keep distinct ids and share the daily aggregate", async () => {
	const { ctx, records } = makeContext({ streams: [{ name: "sleep" }] });
	await withOuraEndpointPages(
		{
			sleep: [
				{
					data: [
						{
							id: "00000000-0000-4000-8000-000000000001",
							day: "2026-08-05",
							type: "long_sleep",
						},
						{
							id: "00000000-0000-4000-8000-000000000002",
							day: "2026-08-05",
							type: "late_nap",
						},
					],
					next_token: null,
				},
			],
			daily_sleep: [
				{
					data: [
						{
							id: "aggregate-fixture",
							day: "2026-08-05",
							score: 81,
							contributors: { efficiency: 88 },
						},
					],
					next_token: null,
				},
			],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);
	assert.deepEqual(
		records.map(({ stream, data }) => [
			stream,
			data.id,
			data.type,
			data.sleep_score,
			data.contributors,
		]),
		[
			[
				"sleep",
				"00000000-0000-4000-8000-000000000001",
				"long_sleep",
				81,
				{ efficiency: 88 },
			],
			[
				"sleep",
				"00000000-0000-4000-8000-000000000002",
				"late_nap",
				81,
				{ efficiency: 88 },
			],
		],
	);
});

test("an exhausted activity response keeps the newest day when the last row is older", async () => {
	const { ctx, records, messages } = makeContext({
		state: { activity: { asked_from: "2015-01-01", last_day: "2026-08-01" } },
	});
	await withOuraPages(
		[
			{
				data: [
					{
						id: "00000000-0000-4000-8000-000000000003",
						day: "2026-08-06",
						score: 80,
					},
					{
						id: "00000000-0000-4000-8000-000000000004",
						day: "2026-08-03",
						score: 79,
					},
				],
				next_token: null,
			},
		],
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);
	assert.deepEqual(
		records.map(({ data }) => data.day),
		["2026-08-06", "2026-08-03"],
	);
	assert.deepEqual(lastStateCursor(messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-06",
	});
	assert.equal(truncationSkip(messages, "activity"), undefined);
});

test("sleep joins its per-session document with the same day's daily_sleep score and contributors", async () => {
	const { ctx, records } = makeContext({ streams: [{ name: "sleep" }] });
	await withOuraEndpointPages(
		{
			sleep: [
				{
					data: [
						{
							id: "s1",
							day: "2026-08-05",
							average_breath: 14.2,
							restless_periods: 12,
							time_in_bed: 27_600,
							type: "long_sleep",
						},
					],
					next_token: null,
				},
			],
			daily_sleep: [
				{
					data: [
						{
							id: "ds1",
							day: "2026-08-05",
							score: 80,
							contributors: { deep_sleep: 75, efficiency: 90 },
						},
					],
					next_token: null,
				},
			],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);

	assert.equal(records.length, 1);
	const record = records[0]?.data as Record<string, unknown>;
	assert.equal(record.sleep_score, 80);
	assert.deepEqual(record.contributors, { deep_sleep: 75, efficiency: 90 });
	assert.equal(record.average_breath, 14.2);
	assert.equal(record.restless_periods, 12);
	assert.equal(record.time_in_bed, 27_600);
	assert.equal(record.type, "long_sleep");
});

test("sleep tolerates a day with a session but no matching daily_sleep document", async () => {
	const { ctx, records } = makeContext({ streams: [{ name: "sleep" }] });
	await withOuraEndpointPages(
		{
			sleep: [{ data: [{ id: "s1", day: "2026-08-05" }], next_token: null }],
			daily_sleep: [{ data: [], next_token: null }],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);

	assert.equal(records.length, 1, "the session record is still emitted");
	const record = records[0]?.data as Record<string, unknown>;
	assert.equal(
		record.sleep_score,
		null,
		"no daily_sleep match means null, not fabricated",
	);
	assert.deepEqual(record.contributors, {});
});

test("sleep holds an unmatched session and saves the tail when its daily_sleep helper walk stops at the budget", async () => {
	const { ctx, messages, records } = makeContext({
		state: { sleep: { asked_from: "2015-01-01", last_day: "2026-07-01" } },
		streams: [{ name: "sleep" }],
	});
	await withOuraEndpointPages(
		{
			sleep: [
				{
					data: [
						{ id: "s1", day: "2026-08-05" },
						{ id: "s2", day: "2026-08-06" },
					],
					next_token: null,
				},
			],
			daily_sleep: [
				{
					data: [
						{
							id: "ds1",
							day: "2026-08-05",
							score: 80,
							contributors: { deep_sleep: 75 },
						},
					],
					next_token: "daily-sleep-next",
				},
			],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 1 }),
	);

	assert.deepEqual(
		records.map((record) => [record.data.id, record.data.sleep_score]),
		[["s1", 80]],
		"the joined session is emitted; s2, whose score may sit in the unread daily tail, is held in the cursor instead of emitted with a null score",
	);
	assert.ok(
		truncationSkip(messages, "sleep"),
		"the truncated helper walk is still disclosed",
	);
	assert.deepEqual(
		lastStateCursor(messages, "sleep"),
		{
			asked_from: "2015-01-01",
			last_day: "2026-08-06",
			resume: [
				{
					endpoint: "daily_sleep",
					next_token: "daily-sleep-next",
					start_date: "2026-05-19",
				},
			],
			sleep_join: {
				sessions: [{ id: "s2", day: "2026-08-06" }],
			},
		},
		"only the helper resource's unread tail is saved, plus the session still waiting for its score",
	);
});

test("a rejected daily_sleep walk holds sleep and lets readiness and activity finish", async () => {
	const { ctx, messages, records } = makeContext({
		state: { sleep: { asked_from: "2015-01-01", last_day: "2026-07-01" } },
		streams: [{ name: "sleep" }, { name: "readiness" }, { name: "activity" }],
	});
	const failures: Array<{
		message: string;
		retryable: boolean;
		stream: string;
	}> = [];
	ctx.reportStreamFailure = (stream, message, options) => {
		failures.push({ stream, message, retryable: options?.retryable === true });
		return Promise.resolve();
	};

	await withOuraEndpointPages(
		{
			sleep: [{ data: [{ id: "s1", day: "2026-08-05" }] }],
			daily_readiness: [{ data: [{ id: "r1", day: "2026-08-06" }] }],
			daily_activity: [{ data: [{ id: "a1", day: "2026-08-07" }] }],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
		{ daily_sleep: new Error("fetch failed: synthetic helper failure") },
	);

	assert.deepEqual(failures, [
		{
			stream: "sleep",
			message: "Could not read Oura daily sleep scores",
			retryable: true,
		},
	]);
	assert.deepEqual(
		records.map(({ stream }) => stream),
		["readiness", "activity"],
	);
	assert.equal(lastStateCursor(messages, "sleep"), undefined);
	assert.deepEqual(lastStateCursor(messages, "readiness"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-06",
	});
	assert.deepEqual(lastStateCursor(messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-07",
	});
});

for (const failed of ["sleep", "readiness"] as const) {
	test(`an unread ${failed} stream does not block the independent Oura streams`, async () => {
		const { ctx, messages, records } = makeContext({
			state: { [failed]: { asked_from: "2015-01-01", last_day: "2026-08-01" } },
			streams: [{ name: "sleep" }, { name: "readiness" }, { name: "activity" }],
		});
		await withOuraEndpointPages(
			{
				sleep: [{ data: [{ day: "2026-08-05", id: "s1" }] }],
				daily_sleep: [{ data: [] }],
				daily_readiness: [{ data: [{ day: "2026-08-06", id: "r1" }] }],
				daily_activity: [{ data: [{ day: "2026-08-07", id: "a1" }] }],
			},
			() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
			failed === "sleep"
				? { sleep: new Response("fixture payload", { status: 503 }) }
				: { daily_readiness: new Response("{", { status: 200 }) },
		);
		assert.deepEqual(
			records.map(({ data, stream }) => [stream, data.id]),
			failed === "sleep"
				? [
						["readiness", "r1"],
						["activity", "a1"],
					]
				: [
						["sleep", "s1"],
						["activity", "a1"],
					],
		);
		assert.equal(lastStateCursor(messages, failed), undefined);
		const skip = truncationSkip(messages, failed);
		assert.equal(skip?.reason, "stream_collection_failed");
		const hint = skip?.recovery_hint;
		assert.ok(hint && typeof hint === "object");
		assert.equal(hint.retryable, true);
		assert.doesNotMatch(skip?.message ?? "", /fixture payload/);
		assert.deepEqual(lastStateCursor(messages, "activity"), {
			asked_from: "2015-01-01",
			last_day: "2026-08-07",
		});
		const other = failed === "sleep" ? "readiness" : "sleep";
		assert.deepEqual(lastStateCursor(messages, other), {
			asked_from: "2015-01-01",
			last_day: failed === "sleep" ? "2026-08-06" : "2026-08-05",
		});
	});
}

test("a local sleep failure cannot cover up a run-wide response from its companion request", async () => {
	const { ctx, messages, records } = makeContext({
		streams: [{ name: "sleep" }, { name: "activity" }],
	});
	await assert.rejects(
		withOuraEndpointPages(
			{},
			(requested) =>
				collectOura(ctx, { httpGovernor: unpacedGovernor() }).finally(() => {
					assert.equal(
						requested.some((url) => url.pathname.endsWith("/daily_activity")),
						false,
					);
				}),
			{
				sleep: new Response("fixture payload", { status: 503 }),
				daily_sleep: new Response("", { status: 401 }),
			},
		),
		/oura_auth_failed/,
	);
	assert.deepEqual(records, []);
	assert.deepEqual(messages, []);
});

test("activity resumes from the saved token on the next sync and ends complete", async () => {
	const first = makeContext();
	await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a3", day: "2026-08-03" }], next_token: "tok-a2" },
				{ data: [{ id: "a2", day: "2026-08-02" }], next_token: "tok-a1" },
				{ data: [{ id: "a1", day: "2026-08-01" }], next_token: null },
			],
		},
		() =>
			collectOura(first.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		first.records.map((record) => record.data.id),
		["a3", "a2"],
		"run 1 emits the pages its budget reached",
	);
	assert.ok(
		truncationSkip(first.messages, "activity"),
		"run 1 reports the stream incomplete while history is still owed",
	);
	const cursor = lastStateCursor(first.messages, "activity");
	assert.deepEqual(cursor, {
		asked_from: "2015-01-01",
		last_day: "2026-08-03",
		resume: [
			{
				endpoint: "daily_activity",
				next_token: "tok-a1",
				start_date: "2015-01-01",
			},
		],
	});

	const second = makeContext({ state: { activity: cursor } });
	const requested = await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a4", day: "2026-08-04" }], next_token: null },
				{ data: [{ id: "a1", day: "2026-08-01" }], next_token: null },
			],
		},
		async (urls) => {
			await collectOura(second.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			});
			return urls;
		},
	);
	assert.deepEqual(
		requested.map((url) => url.searchParams.get("next_token")),
		[null, "tok-a1"],
		"run 2 reads new data first, then resumes from the saved token",
	);
	assert.deepEqual(
		second.records.map((record) => record.data.id),
		["a4", "a1"],
		"the resumed page is read exactly once, with its original id",
	);
	assert.equal(
		truncationSkip(second.messages, "activity"),
		undefined,
		"run 2 reaches the end of the history, so nothing is incomplete",
	);
	assert.deepEqual(lastStateCursor(second.messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

test("readiness resumes from the saved token on the next sync and ends complete", async () => {
	const first = makeContext({ streams: [{ name: "readiness" }] });
	await withOuraEndpointPages(
		{
			daily_readiness: [
				{
					data: [{ id: "r3", day: "2026-08-03", score: 83 }],
					next_token: "tok-r2",
				},
				{
					data: [{ id: "r2", day: "2026-08-02", score: 82 }],
					next_token: "tok-r1",
				},
				{
					data: [{ id: "r1", day: "2026-08-01", score: 81 }],
					next_token: null,
				},
			],
		},
		() =>
			collectOura(first.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.ok(truncationSkip(first.messages, "readiness"));
	const cursor = lastStateCursor(first.messages, "readiness");
	assert.deepEqual(cursor, {
		asked_from: "2015-01-01",
		last_day: "2026-08-03",
		resume: [
			{
				endpoint: "daily_readiness",
				next_token: "tok-r1",
				start_date: "2015-01-01",
			},
		],
	});

	const second = makeContext({
		state: { readiness: cursor },
		streams: [{ name: "readiness" }],
	});
	await withOuraEndpointPages(
		{
			daily_readiness: [
				{
					data: [{ id: "r4", day: "2026-08-04", score: 84 }],
					next_token: null,
				},
				{
					data: [{ id: "r1", day: "2026-08-01", score: 81 }],
					next_token: null,
				},
			],
		},
		() =>
			collectOura(second.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		second.records.map((record) => record.data.id),
		["r4", "r1"],
	);
	assert.equal(truncationSkip(second.messages, "readiness"), undefined);
	assert.deepEqual(lastStateCursor(second.messages, "readiness"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

test("sleep resumes both joined resources from their saved tokens and ends complete", async () => {
	const first = makeContext({ streams: [{ name: "sleep" }] });
	await withOuraEndpointPages(
		{
			sleep: [
				{ data: [{ id: "s3", day: "2026-08-03" }], next_token: "tok-s2" },
				{ data: [{ id: "s2", day: "2026-08-02" }], next_token: "tok-s1" },
				{ data: [{ id: "s1", day: "2026-08-01" }], next_token: null },
			],
			daily_sleep: [
				{
					data: [{ id: "ds3", day: "2026-08-03", score: 83 }],
					next_token: "tok-d2",
				},
				{
					data: [{ id: "ds2", day: "2026-08-02", score: 82 }],
					next_token: "tok-d1",
				},
				{
					data: [{ id: "ds1", day: "2026-08-01", score: 81 }],
					next_token: null,
				},
			],
		},
		() =>
			collectOura(first.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		first.records.map((record) => record.data.id),
		["s3", "s2"],
	);
	assert.ok(truncationSkip(first.messages, "sleep"));
	const cursor = lastStateCursor(first.messages, "sleep");
	assert.deepEqual(cursor, {
		asked_from: "2015-01-01",
		last_day: "2026-08-03",
		resume: [
			{ endpoint: "sleep", next_token: "tok-s1", start_date: "2015-01-01" },
			{
				endpoint: "daily_sleep",
				next_token: "tok-d1",
				start_date: "2015-01-01",
			},
		],
		sleep_join: {
			// Only ds2 is held: the unread session tail is older than the
			// oldest session read (2026-08-02), so it cannot contain a
			// session for 2026-08-03 that would need ds3.
			daily_sleep: [{ id: "ds2", day: "2026-08-02", score: 82 }],
		},
	});

	const second = makeContext({
		state: { sleep: cursor },
		streams: [{ name: "sleep" }],
	});
	const requested = await withOuraEndpointPages(
		{
			sleep: [
				{ data: [{ id: "s4", day: "2026-08-04" }], next_token: null },
				{ data: [{ id: "s1", day: "2026-08-01" }], next_token: null },
			],
			daily_sleep: [
				{
					data: [{ id: "ds4", day: "2026-08-04", score: 84 }],
					next_token: null,
				},
				{
					data: [{ id: "ds1", day: "2026-08-01", score: 81 }],
					next_token: null,
				},
			],
		},
		async (urls) => {
			await collectOura(second.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			});
			return urls;
		},
	);
	for (const [endpoint, saved] of [
		["sleep", "tok-s1"],
		["daily_sleep", "tok-d1"],
	] as const) {
		assert.deepEqual(
			requested
				.filter((url) => url.pathname.endsWith(`/${endpoint}`))
				.map((url) => url.searchParams.get("next_token")),
			[null, saved],
			`${endpoint} reads new data first, then resumes from its saved token`,
		);
	}
	assert.deepEqual(
		second.records.map((record) => [record.data.id, record.data.sleep_score]),
		[
			["s4", 84],
			["s1", 81],
		],
		"resumed sessions join against the resumed daily scores by day",
	);
	assert.equal(truncationSkip(second.messages, "sleep"), undefined);
	assert.deepEqual(lastStateCursor(second.messages, "sleep"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

test("sleep keeps daily scores read before the longer session tail finishes", async () => {
	// Asymmetric pages, daily_sleep first: daily exhausts in run 1 while
	// sessions still owe a tail. The scores for the unread sessions must
	// survive in the cursor; the fresh daily walk in run 2 starts at
	// last_day and never re-reads those days.
	const first = makeContext({ streams: [{ name: "sleep" }] });
	await withOuraEndpointPages(
		{
			sleep: [
				{ data: [{ id: "s3", day: "2026-08-03" }], next_token: "tok-s2" },
				{ data: [{ id: "s2", day: "2026-08-02" }], next_token: "tok-s1" },
			],
			daily_sleep: [
				{
					data: [
						{ id: "ds3", day: "2026-08-03", score: 83 },
						{ id: "ds2", day: "2026-08-02", score: 82 },
					],
					next_token: "tok-d1",
				},
				{
					data: [{ id: "ds1", day: "2026-08-01", score: 81 }],
					next_token: null,
				},
			],
		},
		() =>
			collectOura(first.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		first.records.map((record) => [record.data.id, record.data.sleep_score]),
		[
			["s3", 83],
			["s2", 82],
		],
	);
	const cursor = lastStateCursor(first.messages, "sleep") as {
		sleep_join?: { daily_sleep?: Array<{ id: string }> };
	};
	assert.deepEqual(
		cursor.sleep_join?.daily_sleep?.map((row) => row.id),
		["ds2", "ds1"],
		"daily scores for days the unread session tail can still contain are carried; ds3 is dropped because no unread session can fall on 2026-08-03",
	);

	const second = makeContext({
		state: { sleep: cursor },
		streams: [{ name: "sleep" }],
	});
	await withOuraEndpointPages(
		{
			sleep: [
				{ data: [{ id: "s4", day: "2026-08-04" }], next_token: null },
				{ data: [{ id: "s1", day: "2026-08-01" }], next_token: null },
			],
			daily_sleep: [
				{
					data: [{ id: "ds4", day: "2026-08-04", score: 84 }],
					next_token: null,
				},
			],
		},
		() =>
			collectOura(second.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		second.records.map((record) => [record.data.id, record.data.sleep_score]),
		[
			["s4", 84],
			["s1", 81],
		],
		"the resumed session joins against the score carried from run 1, not null",
	);
	assert.equal(truncationSkip(second.messages, "sleep"), undefined);
	assert.deepEqual(lastStateCursor(second.messages, "sleep"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

test("sleep holds sessions read before the longer daily_sleep tail finishes", async () => {
	// Asymmetric pages, sessions first: sessions exhaust in run 1 while
	// daily_sleep still owes a tail. The unmatched session must be held,
	// not emitted with a null score the tail would have filled.
	const first = makeContext({ streams: [{ name: "sleep" }] });
	await withOuraEndpointPages(
		{
			sleep: [
				{ data: [{ id: "s3", day: "2026-08-03" }], next_token: "tok-s2" },
				{
					data: [
						{ id: "s2", day: "2026-08-02" },
						{ id: "s1", day: "2026-08-01" },
					],
					next_token: null,
				},
			],
			daily_sleep: [
				{
					data: [{ id: "ds3", day: "2026-08-03", score: 83 }],
					next_token: "tok-d2",
				},
				{
					data: [{ id: "ds2", day: "2026-08-02", score: 82 }],
					next_token: "tok-d1",
				},
			],
		},
		() =>
			collectOura(first.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		first.records.map((record) => [record.data.id, record.data.sleep_score]),
		[
			["s3", 83],
			["s2", 82],
		],
		"s1 is held for its score instead of emitted with sleep_score null",
	);
	const cursor = lastStateCursor(first.messages, "sleep") as {
		sleep_join?: { sessions?: Array<{ id: string }> };
	};
	assert.deepEqual(
		cursor.sleep_join?.sessions?.map((row) => row.id),
		["s1"],
	);

	const second = makeContext({
		state: { sleep: cursor },
		streams: [{ name: "sleep" }],
	});
	await withOuraEndpointPages(
		{
			sleep: [{ data: [{ id: "s4", day: "2026-08-04" }], next_token: null }],
			daily_sleep: [
				{
					data: [{ id: "ds4", day: "2026-08-04", score: 84 }],
					next_token: null,
				},
				{
					data: [{ id: "ds1", day: "2026-08-01", score: 81 }],
					next_token: null,
				},
			],
		},
		() =>
			collectOura(second.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		second.records
			.map((record) => [record.data.id, record.data.sleep_score])
			.sort(),
		[
			["s1", 81],
			["s4", 84],
		],
		"the held session is emitted once its score arrives in the daily tail",
	);
	assert.equal(truncationSkip(second.messages, "sleep"), undefined);
	assert.deepEqual(lastStateCursor(second.messages, "sleep"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

test("more than 100 pages are read in total across runs", async () => {
	const history: OuraPageFixture[] = Array.from({ length: 105 }, (_, i) => ({
		data: [{ id: `a${String(i)}`, day: "2026-08-01" }],
		next_token: i < 104 ? `tok-${String(i + 1)}` : null,
	}));
	const first = makeContext();
	const firstRequested = await withOuraEndpointPages(
		{ daily_activity: history },
		async (urls) => {
			await collectOura(first.ctx, { httpGovernor: unpacedGovernor() });
			return urls;
		},
	);
	assert.equal(firstRequested.length, 100, "run 1 stops at its page budget");
	assert.equal(first.records.length, 100);
	assert.ok(truncationSkip(first.messages, "activity"));
	const cursor = lastStateCursor(first.messages, "activity");

	const second = makeContext({ state: { activity: cursor } });
	const secondRequested = await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a-new", day: "2026-08-02" }], next_token: null },
				...history.slice(100),
			],
		},
		async (urls) => {
			await collectOura(second.ctx, { httpGovernor: unpacedGovernor() });
			return urls;
		},
	);
	assert.ok(
		firstRequested.length + secondRequested.length > 100,
		"the two runs together read past the old 100-page stop",
	);
	const ids = [...first.records, ...second.records].map(
		(record) => record.data.id,
	);
	assert.equal(new Set(ids).size, 106, "every page's record arrives once");
	assert.equal(truncationSkip(second.messages, "activity"), undefined);
	assert.deepEqual(lastStateCursor(second.messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-02",
	});
});

test("new data is read before the saved tail resumes", async () => {
	const { ctx, messages, records } = makeContext({
		state: {
			activity: {
				asked_from: "2015-01-01",
				last_day: "2026-08-03",
				resume: [
					{
						endpoint: "daily_activity",
						next_token: "tok-old",
						start_date: null,
					},
				],
			},
		},
	});
	const requested = await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a4", day: "2026-08-04" }], next_token: null },
				{ data: [{ id: "a1", day: "2026-08-01" }], next_token: null },
			],
		},
		async (urls) => {
			await collectOura(ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 3,
			});
			return urls;
		},
	);
	assert.equal(requested.length, 2);
	assert.equal(
		requested[0]?.searchParams.get("start_date"),
		"2026-06-21",
		"the first request reads up to today, from shortly before the last day seen",
	);
	assert.equal(requested[0]?.searchParams.get("next_token"), null);
	assert.equal(
		requested[1]?.searchParams.get("next_token"),
		"tok-old",
		"only then does the saved tail resume",
	);
	assert.deepEqual(
		records.map((record) => record.data.id),
		["a4", "a1"],
		"new records are emitted before the resumed older ones",
	);
	assert.equal(truncationSkip(messages, "activity"), undefined);
	assert.deepEqual(lastStateCursor(messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

test("a rejected saved token keeps fresh rows, restarts the tail from its start date, and finishes with no duplicates", async () => {
	const first = makeContext();
	await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a3", day: "2026-08-03" }], next_token: "tok-a2" },
				{ data: [{ id: "a2", day: "2026-08-02" }], next_token: "tok-a1" },
				{ data: [{ id: "a1", day: "2026-08-01" }], next_token: null },
			],
		},
		() =>
			collectOura(first.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	const cursor = lastStateCursor(first.messages, "activity");
	assert.deepEqual(cursor, {
		asked_from: "2015-01-01",
		last_day: "2026-08-03",
		resume: [
			{
				endpoint: "daily_activity",
				next_token: "tok-a1",
				start_date: "2015-01-01",
			},
		],
	});

	// Run 2: the provider rejects the saved token with a validation
	// error. The fresh row must still be emitted and the tail must be
	// saved as a restart from its start date, not retried as-is forever.
	const second = makeContext({ state: { activity: cursor } });
	await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a4", day: "2026-08-04" }], next_token: null },
				new Response(JSON.stringify({ detail: "invalid next_token" }), {
					status: 400,
				}),
			],
		},
		() =>
			collectOura(second.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 2,
			}),
	);
	assert.deepEqual(
		second.records.map((record) => record.data.id),
		["a4"],
		"run 2 still emits the fresh walk's rows",
	);
	assert.ok(
		truncationSkip(second.messages, "activity"),
		"run 2 reports the stream incomplete until the restarted tail finishes",
	);
	const restartCursor = lastStateCursor(second.messages, "activity");
	assert.deepEqual(restartCursor, {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
		resume: [
			{
				endpoint: "daily_activity",
				next_token: null,
				start_date: "2015-01-01",
			},
		],
	});

	// Run 3: new data first, then the tail restarts from its saved start
	// date with no token and reads through to the end.
	const third = makeContext({ state: { activity: restartCursor } });
	const requested = await withOuraEndpointPages(
		{
			daily_activity: [
				{ data: [{ id: "a5", day: "2026-08-05" }], next_token: null },
				{ data: [{ id: "a3", day: "2026-08-03" }], next_token: "tok-a2" },
				{ data: [{ id: "a2", day: "2026-08-02" }], next_token: "tok-a1" },
				{ data: [{ id: "a1", day: "2026-08-01" }], next_token: null },
			],
		},
		async (urls) => {
			await collectOura(third.ctx, {
				httpGovernor: unpacedGovernor(),
				maxPages: 4,
			});
			return urls;
		},
	);
	assert.deepEqual(
		requested.map((url) => url.searchParams.get("next_token")),
		[null, null, "tok-a2", "tok-a1"],
		"the restarted tail sends no saved token",
	);
	assert.equal(
		truncationSkip(third.messages, "activity"),
		undefined,
		"run 3 reaches the end of the restarted tail",
	);
	assert.deepEqual(lastStateCursor(third.messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-05",
	});
	const allIds = [...first.records, ...second.records, ...third.records].map(
		(record) => record.data.id,
	);
	assert.deepEqual(
		[...new Set(allIds)].sort(),
		["a1", "a2", "a3", "a4", "a5"],
		"every record arrives under its stable id, with no duplicates downstream",
	);
});

test("an auth failure on resume still fails instead of restarting the tail", async () => {
	// A saved token answered with 401 is an auth failure, not a rejected
	// page position: the run fails and no STATE advances past the tail.
	const tokenRun = makeContext({
		state: {
			activity: {
				asked_from: "2015-01-01",
				last_day: "2026-08-03",
				resume: [
					{
						endpoint: "daily_activity",
						next_token: "tok-a1",
						start_date: null,
					},
				],
			},
		},
	});
	await assert.rejects(
		withOuraEndpointPages(
			{
				daily_activity: [
					{ data: [{ id: "a4", day: "2026-08-04" }], next_token: null },
					new Response("", { status: 401 }),
				],
			},
			() =>
				collectOura(tokenRun.ctx, {
					httpGovernor: unpacedGovernor(),
					maxPages: 2,
				}),
		),
		/oura_auth_failed/,
	);
	assert.deepEqual(tokenRun.records, []);
	assert.equal(lastStateCursor(tokenRun.messages, "activity"), undefined);

	// The same holds for a restart entry left by a rejected token: its
	// walk is a real resume, so an auth failure there still fails rather
	// than the entry being silently dropped as malformed.
	const restartRun = makeContext({
		state: {
			activity: {
				asked_from: "2015-01-01",
				last_day: "2026-08-04",
				resume: [
					{
						endpoint: "daily_activity",
						next_token: null,
						start_date: null,
					},
				],
			},
		},
	});
	await assert.rejects(
		withOuraEndpointPages(
			{
				daily_activity: [
					{ data: [{ id: "a5", day: "2026-08-05" }], next_token: null },
					new Response("", { status: 401 }),
				],
			},
			() =>
				collectOura(restartRun.ctx, {
					httpGovernor: unpacedGovernor(),
					maxPages: 2,
				}),
		),
		/oura_auth_failed/,
	);
	assert.deepEqual(restartRun.records, []);
	assert.equal(lastStateCursor(restartRun.messages, "activity"), undefined);
});

test("held daily scores stay bounded across five runs with a long owed session tail", async () => {
	const day = (d: number) => `2026-08-${String(d).padStart(2, "0")}`;
	// Ten daily scores are held while the session tail still owes the
	// older stretch; each run reads one fresh day and one tail page.
	let cursor: unknown = {
		asked_from: "2015-01-01",
		last_day: day(10),
		resume: [
			{ endpoint: "sleep", next_token: "tok-s9", start_date: "2015-01-01" },
		],
		sleep_join: {
			daily_sleep: Array.from({ length: 10 }, (_, i) => ({
				id: `ds${String(i + 1)}`,
				day: day(i + 1),
				score: 80 + i,
			})),
		},
	};
	const heldSizes: number[] = [];
	for (let run = 1; run <= 5; run += 1) {
		const freshDay = 10 + run;
		const tailDay = 10 - run;
		const { ctx, messages, records } = makeContext({
			state: { sleep: cursor },
			streams: [{ name: "sleep" }],
		});
		await withOuraEndpointPages(
			{
				sleep: [
					{
						data: [{ id: `s${String(freshDay)}`, day: day(freshDay) }],
						next_token: null,
					},
					{
						data: [{ id: `s${String(tailDay)}`, day: day(tailDay) }],
						next_token: `tok-s${String(tailDay - 1)}`,
					},
				],
				daily_sleep: [
					{
						data: [
							{
								id: `ds${String(freshDay)}`,
								day: day(freshDay),
								score: 90,
							},
						],
						next_token: null,
					},
				],
			},
			() => collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 2 }),
		);
		assert.deepEqual(
			records.map((record) => record.data.id),
			[`s${String(freshDay)}`, `s${String(tailDay)}`],
			"each run emits the fresh session and the resumed tail session, joined",
		);
		cursor = lastStateCursor(messages, "sleep");
		const held = (
			cursor as {
				sleep_join?: { daily_sleep?: Array<{ id: string }> };
			}
		).sleep_join?.daily_sleep;
		assert.ok(held, "daily scores are still held while the tail is owed");
		assert.equal(
			held.some((row) => row.id === `ds${String(freshDay)}`),
			false,
			"the fresh day's score is not added to the held rows",
		);
		heldSizes.push(held.length);
	}
	assert.deepEqual(
		heldSizes,
		[9, 8, 7, 6, 5],
		"held daily scores shrink as the tail drains instead of growing with fresh days",
	);
});

/** Oura keeps only the rows on or after the requested start date. */
async function syncActivity(
	state: Record<string, unknown>,
	rows: Array<{ day: string; id: string }>,
	streams?: readonly StreamScope[],
) {
	const { ctx, messages, records } = makeContext(
		streams ? { state, streams } : { state },
	);
	const requested = await withOuraPages(
		[{ data: rows, next_token: null }],
		async (urls) => {
			await collectOura(ctx, { httpGovernor: unpacedGovernor() });
			return urls;
		},
	);
	return {
		start: requested[0]?.searchParams.get("start_date"),
		messages,
		records,
	};
}

test("a first sync without a range asks for the whole history by date", async () => {
	const first = await syncActivity({}, []);
	assert.equal(first.start, "2015-01-01");
});

test("a later sync reads the days a ring can still have held at the last one", async () => {
	const later = await syncActivity(
		{ activity: { asked_from: "2015-01-01", last_day: "2026-08-03" } },
		[{ id: "late", day: "2026-07-28" }],
	);
	assert.equal(later.start, "2026-06-21");
	assert.deepEqual(
		lastStateCursor(later.messages, "activity"),
		{ asked_from: "2015-01-01", last_day: "2026-08-03" },
		"a late day does not move the position back",
	);
});

test("reading days again never goes before the requested range", async () => {
	const streams: StreamScope[] = [
		{ name: "activity", time_range: { since: "2026-07-20T00:00:00Z" } },
	];
	const later = await syncActivity(
		{ activity: { asked_from: "2015-01-01", last_day: "2026-08-03" } },
		[],
		streams,
	);
	assert.equal(later.start, "2026-07-20");
});

test("after an earlier or removed start date, the days it left out are read once", async () => {
	const since = (day: string): readonly StreamScope[] => [
		{ name: "activity", time_range: { since: day } },
	];
	const rows = [{ id: "new", day: "2026-08-03" }];
	const saved = (run: Awaited<ReturnType<typeof syncActivity>>) => ({
		activity: lastStateCursor(run.messages, "activity"),
	});
	const first = await syncActivity({}, rows, since("2026-08-01"));
	assert.equal(first.start, "2026-08-01");
	const earlier = await syncActivity(saved(first), rows, since("2026-02-01"));
	assert.equal(earlier.start, "2026-02-01");
	const removed = await syncActivity(saved(earlier), rows);
	assert.equal(removed.start, "2015-01-01");
	const next = await syncActivity(saved(removed), rows);
	assert.equal(next.start, "2026-06-21", "only once");
});

test("a re-read that reaches its page budget is not started over", async () => {
	const page = (day: string, next: string | null) => ({
		data: [{ id: day, day }],
		next_token: next,
	});
	async function sync(
		state: Record<string, unknown>,
		pages: OuraPageFixture[],
	) {
		const { ctx, messages } = makeContext({ state });
		const requested = await withOuraPages(pages, async (urls) => {
			await collectOura(ctx, { httpGovernor: unpacedGovernor(), maxPages: 2 });
			return urls.map((url) => url.search);
		});
		return {
			requested,
			state: { activity: lastStateCursor(messages, "activity") },
		};
	}
	// A sync with a start date left the days before it out.
	const narrow = await syncActivity(
		{},
		[{ id: "new", day: "2026-08-03" }],
		[{ name: "activity", time_range: { since: "2026-08-01" } }],
	);
	const stopped = await sync(
		{ activity: lastStateCursor(narrow.messages, "activity") },
		[page("2026-08-03", "b"), page("2026-08-02", "c")],
	);
	const resumed = await sync(stopped.state, [
		page("2026-08-03", null),
		page("2026-08-01", null),
	]);
	assert.equal(stopped.requested[0]?.includes("start_date=2015-01-01"), true);
	assert.equal(resumed.requested[0]?.includes("start_date=2026-06-21"), true);
	assert.equal(resumed.requested[1]?.includes("next_token=c"), true);
	assert.deepEqual(resumed.state, {
		activity: { asked_from: "2015-01-01", last_day: "2026-08-03" },
	});
});

/** Oura and the app together: rows from the start date on, saved only inside the asked range. */
async function journey(
	days: readonly string[],
	runs: ReadonlyArray<{ since?: string; until?: string; full?: true }>,
	state: Record<string, unknown> = {},
) {
	const saved = new Set<string>();
	let position: unknown = state.activity;
	const original = globalThis.fetch;
	try {
		for (const { full, ...range } of runs) {
			const { ctx, messages, records } = makeContext({
				state: { activity: position },
				streams: [{ name: "activity", time_range: range }],
			});
			globalThis.fetch = (async (input: URL | string) => {
				const start = new URL(String(input)).searchParams.get("start_date");
				const data = days
					.filter((day) => day >= String(start))
					.map((day) => ({ day, id: day }));
				return new Response(JSON.stringify({ data, next_token: null }));
			}) as typeof globalThis.fetch;
			await collectOura(
				full ? { ...ctx, collectionMode: "full_refresh" } : ctx,
				{ httpGovernor: unpacedGovernor() },
			);
			for (const { data } of records) {
				const day = String(data.day);
				if (day >= (range.since ?? "") && day < (range.until ?? "9"))
					saved.add(day);
			}
			position = savedPosition(messages, "activity", position);
		}
	} finally {
		globalThis.fetch = original;
	}
	return { missing: days.filter((day) => !saved.has(day)), position };
}

const YEAR = Array.from({ length: 365 }, (_, i) =>
	new Date(Date.UTC(2025, 10, 6 + i)).toISOString().slice(0, 10),
);

test("days a narrower range left out are read by the next sync that asks for them", async () => {
	const upTo = { asked_from: "2015-01-01", last_day: "2026-03-31" };
	// All days up to the saved one are there already.
	const later = YEAR.filter((day) => day > upTo.last_day);
	const narrow = { since: "2026-10-01" };
	assert.deepEqual(
		(await journey(later, [narrow, {}], { activity: upTo })).missing,
		[],
	);
	// The gap stays noted while it is not asked for, and is filled from each side.
	const middle = await journey(
		later,
		[narrow, narrow, { since: "2026-06-01" }, narrow],
		{ activity: upTo },
	);
	assert.deepEqual(
		[middle.missing[0], middle.missing.at(-1)],
		["2026-04-01", "2026-05-31"],
	);
	assert.deepEqual(
		(await journey(later, [{}], { activity: middle.position })).missing[0],
		undefined,
	);
	// The same for a first sync, and for a full refresh, that names a start date.
	assert.deepEqual((await journey(YEAR, [narrow, {}])).missing, []);
	const full = await journey(YEAR, [{ ...narrow, full: true }, {}], {
		activity: { asked_from: "2015-01-01", last_day: "2026-11-05" },
	});
	assert.deepEqual(full.missing, []);
	assert.deepEqual(full.position, {
		asked_from: "2015-01-01",
		last_day: "2026-11-05",
	});
});

test("days after the end of a range are read by the next sync that asks for them", async () => {
	const { missing } = await journey(YEAR, [{ until: "2026-05-01" }, {}]);
	assert.deepEqual(missing, []);
});

test("a tail read under a narrower range is read again when its days are asked for", async () => {
	const tail = {
		endpoint: "daily_activity",
		next_token: "page-101",
		start_date: "2015-01-01",
	};
	const { missing } = await journey(YEAR, [{ since: "2026-10-01" }, {}], {
		activity: {
			asked_from: "2015-01-01",
			last_day: "2026-11-05",
			resume: [tail],
		},
	});
	assert.deepEqual(missing, []);
});

test("a tail that starts over without a saved date asks for the whole history", async () => {
	const { ctx } = makeContext({
		state: {
			activity: {
				resume: [
					{ endpoint: "daily_activity", next_token: null, start_date: null },
				],
			},
		},
	});
	const requested = await withOuraPages(
		[{ data: [], next_token: null }],
		async (urls) => {
			await collectOura(ctx, { httpGovernor: unpacedGovernor() });
			return urls;
		},
	);
	assert.equal(requested[0]?.searchParams.get("start_date"), "2015-01-01");
});

test("a full refresh reads the whole history although a day is saved", async () => {
	const saved = {
		activity: { asked_from: "2015-01-01", last_day: "2026-08-03" },
		readiness: { asked_from: "2015-01-01", last_day: "2026-08-03" },
		sleep: { asked_from: "2015-01-01", last_day: "2026-08-03" },
	};
	const { ctx, messages } = makeContext({
		state: saved,
		streams: Object.keys(saved).map((name) => ({ name })),
	});
	const urls = await withOuraEndpointPages(
		{ daily_activity: [{ data: [{ id: "a", day: "2026-08-04" }] }] },
		async (requested) => {
			await collectOura(
				{ ...ctx, collectionMode: "full_refresh" },
				{ httpGovernor: unpacedGovernor() },
			);
			return requested;
		},
	);
	assert.deepEqual(
		urls.map((url) => url.searchParams.get("start_date")),
		["2015-01-01", "2015-01-01", "2015-01-01", "2015-01-01"],
	);
	assert.deepEqual(lastStateCursor(messages, "activity"), {
		asked_from: "2015-01-01",
		last_day: "2026-08-04",
	});
});

/** A made-up Oura for one stream, and the app's saved state over several syncs. */
function earlierVersion(
	stream: "activity" | "readiness" | "sleep",
	state: unknown = { last_day: YEAR.at(-31) },
) {
	const endpoints =
		stream === "sleep" ? ["sleep", "daily_sleep"] : [`daily_${stream}`];
	const saved = new Set<string>();
	let position = state;
	return {
		saved,
		missing: () => YEAR.filter((day) => !saved.has(day)),
		position: () => position,
		/** One sync. `failAt` answers that request with a server error. */
		sync: async ({
			failAt,
			maxPages,
			...range
		}: {
			failAt?: number;
			maxPages?: number;
			since?: string;
			until?: string;
		} = {}) => {
			const { ctx, messages, records } = makeContext({
				state: position === undefined ? {} : { [stream]: position },
				streams: [
					{
						name: stream,
						...(range.since || range.until ? { time_range: range } : {}),
					},
				],
			});
			const said: string[] = [];
			const requests: URL[] = [];
			const original = globalThis.fetch;
			globalThis.fetch = (async (input: URL | string) => {
				const url = new URL(String(input));
				assert.ok(endpoints.includes(url.pathname.split("/").at(-1) ?? ""));
				if (requests.push(url) === failAt)
					return new Response("later", { status: 503 });
				const start = String(url.searchParams.get("start_date"));
				const offset = Number(url.searchParams.get("next_token") ?? 0);
				const days = YEAR.filter((day) => day >= start).reverse();
				const next = offset + 50;
				return new Response(
					JSON.stringify({
						data: days
							.slice(offset, next)
							.map((day) => ({ day, id: day, score: 70 })),
						next_token: next < days.length ? String(next) : null,
					}),
				);
			}) as typeof globalThis.fetch;
			try {
				await collectOura(
					{
						...ctx,
						progress: async (message) => {
							said.push(message);
						},
					},
					{
						httpGovernor: unpacedGovernor(),
						...(maxPages ? { maxPages } : {}),
					},
				);
			} finally {
				globalThis.fetch = original;
			}
			for (const { data } of records) {
				const day = String(data.day);
				if (day >= (range.since ?? "") && day < (range.until ?? "9"))
					saved.add(day);
			}
			position = savedPosition(messages, stream, position);
			return {
				deleted: messages.some(
					(message) => message.type === "RECORD" && message.op === "delete",
				),
				older: said.filter((message) => /older Oura days/u.test(message)),
				starts: [
					...new Set(
						requests
							.filter((url) => !url.searchParams.has("next_token"))
							.map((url) => url.searchParams.get("start_date")),
					),
				],
			};
		},
	};
}

const LAST = YEAR.at(-1) ?? "";
/** Where an ordinary later sync starts: 43 days before the newest day. */
const LATER = new Date(Date.parse(LAST) - 43 * 86_400_000)
	.toISOString()
	.slice(0, 10);

for (const stream of ["activity", "readiness", "sleep"] as const) {
	test(`${stream}: a state of the earlier version has its older days read once`, async () => {
		const account = earlierVersion(stream);
		const first = await account.sync();
		assert.deepEqual(first.starts, ["2015-01-01"]);
		assert.deepEqual(first.older, [
			"This sync also reads older Oura days that an earlier version may have left out.",
		]);
		assert.equal(first.deleted, false);
		assert.deepEqual(account.missing(), []);
		assert.deepEqual(account.position(), {
			asked_from: "2015-01-01",
			last_day: LAST,
		});
		const next = await account.sync();
		assert.deepEqual(next.starts, [LATER]);
		assert.deepEqual(next.older, []);
	});

	test(`${stream}: with a start date the older days come from there, and the rest once it is earlier`, async () => {
		const account = earlierVersion(stream);
		const [since, earlier] = [YEAR[200] ?? "", YEAR[100] ?? ""];
		assert.deepEqual((await account.sync({ since })).starts, [since]);
		assert.deepEqual(account.missing(), YEAR.slice(0, 200));
		// Only the newest days, until more is asked for.
		assert.deepEqual((await account.sync({ since })).starts, [LATER]);
		assert.deepEqual((await account.sync({ since: earlier })).starts, [
			earlier,
		]);
		assert.deepEqual(account.missing(), YEAR.slice(0, 100));
		assert.deepEqual((await account.sync()).starts, ["2015-01-01"]);
		assert.deepEqual(account.missing(), []);
		assert.deepEqual((await account.sync()).starts, [LATER]);
	});

	test(`${stream}: with a start date after the saved day the older days stay owed`, async () => {
		const account = earlierVersion(stream);
		const since = YEAR.at(-5) ?? "";
		const narrow = await account.sync({ since });
		assert.deepEqual(narrow.starts, [since]);
		assert.deepEqual(narrow.older, []);
		assert.deepEqual((await account.sync()).starts, ["2015-01-01"]);
		assert.deepEqual(account.missing(), []);
	});

	test(`${stream}: older days past the page limit come with the next syncs, without starting over`, async () => {
		// 365 days are eight pages of 50.
		const account = earlierVersion(stream);
		assert.deepEqual((await account.sync({ maxPages: 3 })).starts, [
			"2015-01-01",
		]);
		let syncs = 1;
		while (account.missing().length > 0) {
			assert.ok(++syncs <= 6, "it does not end");
			const run = await account.sync({ maxPages: 3 });
			assert.deepEqual(run.starts, [LATER], "only the newest days again");
			assert.deepEqual(run.older, []);
		}
		assert.deepEqual(account.position(), {
			asked_from: "2015-01-01",
			last_day: LAST,
		});
	});

	test(`${stream}: a sync that fails before it saves its state reads the older days again`, async () => {
		const account = earlierVersion(stream);
		const before = account.position();
		await account.sync({ failAt: 1 });
		assert.deepEqual(account.position(), before);
		assert.deepEqual((await account.sync()).starts, ["2015-01-01"]);
		assert.deepEqual(account.missing(), []);
	});

	test(`${stream}: a state of this version is not read again`, async () => {
		const account = earlierVersion(stream, {
			asked_from: "2015-01-01",
			last_day: LAST,
		});
		const run = await account.sync();
		assert.deepEqual(run.starts, [LATER]);
		assert.deepEqual(run.older, []);
	});
}

test("the older days of an earlier version up to an end date come first, and the rest later", async () => {
	const account = earlierVersion("activity");
	const until = YEAR[100] ?? "";
	assert.deepEqual((await account.sync({ until })).starts, ["2015-01-01"]);
	assert.deepEqual(account.missing(), YEAR.slice(100));
	await account.sync();
	assert.deepEqual(account.missing(), []);
});

test("a full refresh and a first sync do not speak of an earlier version", async () => {
	for (const [state, collectionMode] of [
		[{}, "incremental"],
		[{ activity: { last_day: "2026-08-03" } }, "full_refresh"],
	] as const) {
		const { ctx } = makeContext({ state });
		const said: string[] = [];
		await withOuraEndpointPages({}, () =>
			collectOura(
				{
					...ctx,
					collectionMode,
					progress: async (message) => {
						said.push(message);
					},
				},
				{ httpGovernor: unpacedGovernor() },
			),
		);
		assert.deepEqual(said, ["Fetching activity"]);
	}
});

test("a night carries its temperature, time awake and score document", async () => {
	const { ctx, records } = makeContext({ streams: [{ name: "sleep" }] });
	const session = {
		id: "s1",
		day: "2026-08-01",
		awake_time: 1200,
		readiness: { temperature_deviation: -0.3 },
	};
	const score = {
		id: "d1",
		day: "2026-08-01",
		score: 88,
		timestamp: "2026-08-01T00:00:00+00:00",
	};
	await withOuraEndpointPages(
		{
			sleep: [{ data: [session], next_token: null }],
			daily_sleep: [{ data: [score], next_token: null }],
		},
		() => collectOura(ctx, { httpGovernor: unpacedGovernor() }),
	);
	const night = records[0]?.data;
	assert.equal(night?.record_type, "sleep_session");
	assert.equal(night?.temperature_delta, -0.3);
	assert.equal(night?.awake_time, 1200);
	assert.equal(night?.daily_sleep_id, "d1");
	assert.equal(night?.daily_sleep_timestamp, "2026-08-01T00:00:00+00:00");
});

/** A deterministic made-up account, with ordinary newest-first pages and stable offsets. */
function pagedRangeJourney(days: readonly string[]) {
	const state: Record<string, unknown> = {};
	const saved = new Map<string, RecordData>();
	const stop = new Error("synthetic interruption");
	const streams = ["activity", "sleep"] as const;
	const sync = async (
		range: { since?: string | undefined; until?: string | undefined },
		maxPages: number,
		interruptAt?: number,
		holdBoundedState = false,
	) => {
		const { ctx, messages } = makeContext({
			state,
			streams: streams.map((name) => ({
				name,
				time_range: {
					...(range.since ? { since: range.since } : {}),
					...(range.until ? { until: range.until } : {}),
				},
			})),
		});
		const original = globalThis.fetch;
		let emitted = 0;
		let withheld = false;
		globalThis.fetch = (async (input: URL | string) => {
			const url = new URL(String(input));
			const endpoint = url.pathname.split("/").at(-1) ?? "";
			const position = url.searchParams.get("next_token");
			const offset = position ? Number(position) : 0;
			const start = url.searchParams.get("start_date") ?? "2015-01-01";
			const pageSize = endpoint === "sleep" ? 2 : 3;
			const available = days
				.filter((day) => day >= start)
				.slice()
				.reverse();
			const data = available.slice(offset, offset + pageSize).map((day) => ({
				id: endpoint + ":" + day,
				day,
				score: 70,
			}));
			const next = offset + data.length;
			return new Response(
				JSON.stringify({
					data,
					next_token: next < available.length ? String(next) : null,
				}),
			);
		}) as typeof globalThis.fetch;
		try {
			await collectOura(
				{
					...ctx,
					emit: (msg) =>
						holdBoundedState && withheld && msg.type === "STATE"
							? Promise.resolve()
							: ctx.emit(msg),
					emitRecord: async (stream, row) => {
						const day = String(row.day);
						if (range.until !== undefined && day >= range.until)
							withheld = true;
						if (day < (range.since ?? "") || day >= (range.until ?? "9"))
							return;
						saved.set(stream + ":" + day, row);
						if (++emitted === interruptAt) throw stop;
					},
				},
				{ maxPages, httpGovernor: unpacedGovernor() },
			);
		} catch (error) {
			if (error !== stop) throw error;
		} finally {
			globalThis.fetch = original;
		}
		for (const stream of streams) {
			state[stream] = savedPosition(messages, stream, state[stream]);
		}
	};
	const missing = () =>
		streams.flatMap((stream) =>
			days
				.filter((day) => {
					const row = saved.get(stream + ":" + day);
					return !row || (stream === "sleep" && row.sleep_score !== 70);
				})
				.map((day) => stream + ":" + day),
		);
	return { sync, state, missing };
}

const PAGED_DAYS = Array.from({ length: 9 }, (_, i) =>
	new Date(Date.UTC(2026, 0, 1 + 20 * i)).toISOString().slice(0, 10),
);

test("a bounded sync of owed pages keeps excluded days owed, including both sleep sides", async () => {
	// A real old tail and a later high-water mark; the ordinary overlap
	// cannot recover all of the days in the filtered tail.
	const account = pagedRangeJourney(PAGED_DAYS);
	await account.sync({}, 1);
	await account.sync({ until: PAGED_DAYS[2] }, 3);
	assert.ok(account.missing().length > 0);
	for (const stream of ["activity", "sleep"]) {
		const cursor = account.state[stream] as {
			unread?: { from: string; until: string };
		};
		assert.ok(cursor.unread, stream + " retains the upper excluded day debt");
		assert.ok(cursor.unread.from <= PAGED_DAYS[2]!);
	}
	const join = (
		account.state.sleep as {
			sleep_join?: {
				daily_sleep?: OuraPageFixture["data"];
				sessions?: OuraPageFixture["data"];
			};
		}
	).sleep_join;
	assert.ok(
		[...(join?.daily_sleep ?? []), ...(join?.sessions ?? [])].every(
			(row) => row.day < PAGED_DAYS[2]!,
		),
		"excluded days are owed without retaining their rows in join state",
	);
	await account.sync({}, 100);
	assert.deepEqual(account.missing(), []);
});

test("an earlier narrow sync's debt survives another upper bound and then drains", async () => {
	const account = pagedRangeJourney(PAGED_DAYS);
	await account.sync({ since: PAGED_DAYS[5] }, 100);
	await account.sync({ until: PAGED_DAYS[2] }, 100);
	assert.ok(account.missing().length > 0);
	await account.sync({}, 100);
	assert.deepEqual(account.missing(), []);
});

test("first bounded walk with no saved day can revisit its excluded pages", async () => {
	const account = pagedRangeJourney(PAGED_DAYS);
	await account.sync({ until: PAGED_DAYS[2] }, 1);
	await account.sync({}, 100);
	assert.deepEqual(account.missing(), []);
});

test("a runtime withholding bounded checkpoints still resumes without losing days", async () => {
	const account = pagedRangeJourney(PAGED_DAYS);
	await account.sync({}, 1, undefined, true);
	await account.sync({ until: PAGED_DAYS[2] }, 3, undefined, true);
	await account.sync({}, 100, undefined, true);
	assert.deepEqual(account.missing(), []);
});

test("an older resumed session does not discard scores for a newer fresh tail", async () => {
	const account = pagedRangeJourney(PAGED_DAYS);
	await account.sync({ until: PAGED_DAYS[8] }, 3);
	await account.sync({ since: PAGED_DAYS[5], until: PAGED_DAYS[6] }, 3);
	await account.sync({ until: PAGED_DAYS[7] }, 2, 2);
	await account.sync({}, 100);
	assert.deepEqual(account.missing(), []);
});

test("200 seeded paged account journeys with changing ranges and stops keep every day and sleep score", async () => {
	let seed = 0x15ca0f;
	const random = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed % n;
	};
	for (let series = 0; series < 200; series++) {
		const account = pagedRangeJourney(PAGED_DAYS);
		for (let pass = 0; pass < 3; pass++) {
			const low = random(PAGED_DAYS.length - 1);
			const high = low + 1 + random(PAGED_DAYS.length - low - 1);
			const range = {
				...(random(3) === 0 ? {} : { since: PAGED_DAYS[low]! }),
				...(random(3) === 0 ? {} : { until: PAGED_DAYS[high]! }),
			};
			await account.sync(
				range,
				1 + random(3),
				random(3) === 0 ? 1 + random(4) : undefined,
			);
		}
		await account.sync({}, 100);
		assert.deepEqual(account.missing(), [], "series " + String(series));
	}
});

test("a late session without its daily aggregate stays unjoined after a later sync", async () => {
	const stored = new Map<string, RecordData>();
	let state: Record<string, unknown> = {};
	const firstDay = "2026-08-05";
	const lateDay = "2026-08-04";
	const lastDay = "2026-08-06";
	const firstSession = { id: "session-first", day: firstDay };
	const lateSession = { id: "session-late", day: lateDay };
	const lastSession = { id: "session-last", day: lastDay };
	const firstDaily = { id: "daily-first", day: firstDay, score: 72, contributors: { efficiency: 71 } };
	const correctedDaily = { ...firstDaily, score: 82, contributors: { efficiency: 81 } };
	const lastDaily = { id: "daily-last", day: lastDay, score: 92, contributors: { efficiency: 91 } };
	const sync = async (
		sessions: NonNullable<OuraPageFixture["data"]>,
		daily: NonNullable<OuraPageFixture["data"]>,
	) => {
		const { ctx, records, messages } = makeContext({ state, streams: [{ name: "sleep" }] });
		await withOuraEndpointPages({
			sleep: [{ data: sessions, next_token: null }],
			daily_sleep: [{ data: daily, next_token: null }],
		}, () => collectOura(ctx, { httpGovernor: unpacedGovernor() }));
		for (const { stream, data } of records) {
			assert.equal(stream, "sleep");
			stored.set(String(data.id), data);
		}
		const cursor = lastStateCursor(messages, "sleep");
		assert.ok(cursor, "carry the actual successful sync position");
		state = { sleep: cursor };
	};

	await sync([firstSession], [firstDaily]);
	await sync([firstSession, lateSession], [correctedDaily]);
	await sync([lastSession, firstSession], [lastDaily, correctedDaily]);
	assert.deepEqual(
		[...stored.entries()].map(([id, row]) => [id, row.sleep_score, row.contributors]).sort(),
		[
			["session-first", 82, { efficiency: 81 }],
			["session-last", 92, { efficiency: 91 }],
			["session-late", null, {}],
		],
		"the late session has no daily document; the other sessions keep their own corrections",
	);
});
