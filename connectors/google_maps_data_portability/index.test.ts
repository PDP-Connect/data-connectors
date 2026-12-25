// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StartMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import type {
	AccessTypeResult,
	ArchiveStateResult,
	InitiateArchiveInput,
	InitiateArchiveResult,
} from "./api.ts";
import { DataPortabilityApiError } from "./api.ts";
import {
	collectGoogleMapsDataPortability,
	normalizeTerminalError,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const ARCHIVE_METADATA_ROW = {
	access_type: null,
	archive_job_id: null,
	download_url_count: 0,
	export_time: null,
	id: "maps.starred_places:not_started",
	resource_group: "maps.starred_places",
	source: "google_data_portability_api",
	start_time: null,
	state: null,
};

test("archive_jobs accepts zero download URLs and nullable unobserved metadata", () => {
	assert.equal(validateRecord("archive_jobs", ARCHIVE_METADATA_ROW).ok, true);
	assert.equal(
		validateRecord("archive_jobs", {
			...ARCHIVE_METADATA_ROW,
			archive_job_id: "synthetic-job",
			start_time: "2026-01-01T01:02:03.000Z",
			state: "IN_PROGRESS",
		}).ok,
		true,
	);
});

test("archive_jobs rejects invalid count, date and provenance independently", () => {
	for (const [field, value] of [
		["download_url_count", -1],
		["download_url_count", 0.5],
		["export_time", "unknown"],
		["source", "unrelated"],
	] as const) {
		assert.equal(
			validateRecord("archive_jobs", {
				...ARCHIVE_METADATA_ROW,
				[field]: value,
			}).ok,
			false,
			`must reject invalid ${field}: ${value}`,
		);
	}
});

class FakeGoogleDataPortabilityClient {
	readonly calls: Array<{ input?: unknown; method: string }> = [];

	checkAccessType(): Promise<AccessTypeResult> {
		this.calls.push({ method: "checkAccessType" });
		return Promise.resolve({
			oneTimeResources: ["maps.starred_places"],
			timeBasedResources: ["myactivity.maps"],
		});
	}

	initiateArchive(input: InitiateArchiveInput): Promise<InitiateArchiveResult> {
		this.calls.push({ input, method: "initiateArchive" });
		return Promise.resolve({
			accessType: "ACCESS_TYPE_ONE_TIME",
			archiveJobId:
				input.resources[0] === "maps.starred_places"
					? "job-starred"
					: "job-activity",
		});
	}

	getArchiveState(archiveJobId: string): Promise<ArchiveStateResult> {
		this.calls.push({ input: archiveJobId, method: "getArchiveState" });
		return Promise.resolve({
			exportTime: "2026-06-11T00:00:00Z",
			name: `archiveJobs/${archiveJobId}/portabilityArchiveState`,
			startTime: "2026-06-10T00:00:00Z",
			state: "COMPLETE",
			urls: [`https://storage.example/${archiveJobId}.zip`],
		});
	}
}

/** `cursor` is what an earlier run emitted; the runtime returns it by stream. */
function makeContext({
	cursor,
	streams = [{ name: "archive_jobs" }],
}: {
	readonly cursor?: unknown;
	readonly streams?: readonly StreamScope[];
} = {}): {
	readonly ctx: CollectContext;
	readonly messages: EmittedMessage[];
	readonly records: Array<{ data: RecordData; stream: string }>;
} {
	const state = cursor === undefined ? {} : { archive_jobs: cursor };
	const observe = watchConnectorRun();
	const messages: EmittedMessage[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	const start: StartMessage = {
		type: "START",
		scope: { streams },
		state,
	};
	return {
		messages,
		records,
		ctx: {
			assist: () => Promise.resolve("asst_test"),
			capture: null,
			completeAssistance: () => Promise.resolve(),
			credentials: {},
			detailGaps: [],
			emit: (msg) => {
				observe(msg);
				messages.push(msg);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				records.push({ data, stream });
				return Promise.resolve();
			},
			emittedAt: "2026-06-11T00:00:00.000Z",
			progress: (message, extra = {}) => {
				const event: EmittedMessage = { type: "PROGRESS", message, ...extra };
				observe(event);
				messages.push(event);
				return Promise.resolve();
			},
			requested: new Map(streams.map((stream) => [stream.name, stream])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: start.scope,
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled",
					type: "INTERACTION_RESPONSE",
				}),
			state,
		},
	};
}

test("Google Maps Data Portability connector initiates archive jobs for authorized resource groups", async () => {
	const fakeClient = new FakeGoogleDataPortabilityClient();
	const { ctx, messages, records } = makeContext({
		streams: [
			{
				name: "archive_jobs",
				resources: ["maps.starred_places", "myactivity.maps"],
				time_range: {
					since: "2026-06-01T00:00:00Z",
					until: "2026-06-11T00:00:00Z",
				},
			},
		],
	});

	await collectGoogleMapsDataPortability(ctx, {
		clientFactory: () => fakeClient,
		env: {
			GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "ya29.access",
			GOOGLE_DATAPORTABILITY_AUTHORIZED_RESOURCE_GROUPS:
				"maps.starred_places,myactivity.maps",
		},
	});

	assert.deepEqual(
		fakeClient.calls.map((call) => call.method),
		["checkAccessType", "initiateArchive", "initiateArchive"],
	);
	const [, firstInitiate] = fakeClient.calls;
	assert.ok(firstInitiate);
	assert.deepEqual(firstInitiate.input, {
		endTime: "2026-06-11T00:00:00Z",
		resources: ["maps.starred_places"],
		startTime: "2026-06-01T00:00:00Z",
	});
	assert.equal(records.length, 2);
	const [firstRecord] = records;
	assert.ok(firstRecord);
	assert.equal(firstRecord.stream, "archive_jobs");
	assert.deepEqual(firstRecord.data, {
		access_type: "ACCESS_TYPE_ONE_TIME",
		archive_job_id: "job-starred",
		download_url_count: 0,
		export_time: null,
		id: "maps.starred_places:job-starred",
		resource_group: "maps.starred_places",
		source: "google_data_portability_api",
		start_time: null,
		state: "IN_PROGRESS",
	});
	const coverage = messages.find((msg) => msg.type === "DETAIL_COVERAGE");
	assert.ok(coverage);
	assert.deepEqual(coverage.required_keys, [
		"maps.starred_places",
		"myactivity.maps",
	]);
	assert.deepEqual(coverage.hydrated_keys, []);
	assert.deepEqual(coverage.gap_keys, [
		"maps.starred_places",
		"myactivity.maps",
	]);
	assert.equal(coverage.covered, 0);
	assert.deepEqual(coverage.optional_skip_keys ?? [], []);
	const state = messages.find((msg) => msg.type === "STATE");
	assert.ok(state);
	assert.equal(state.stream, "archive_jobs");
	const cursor = state.cursor as {
		google_maps_data_portability?: { archive_jobs?: Record<string, unknown> };
	};
	assert.ok(
		cursor.google_maps_data_portability?.archive_jobs?.["maps.starred_places"],
	);
});

test("Google Maps Data Portability connector resumes an in-progress archive instead of initiating a duplicate", async () => {
	const fakeClient = new FakeGoogleDataPortabilityClient();
	const { ctx, records } = makeContext({
		cursor: {
			google_maps_data_portability: {
				archive_jobs: {
					"maps.starred_places": {
						archive_job_id: "job-existing",
						state: "IN_PROGRESS",
					},
				},
			},
		},
		streams: [{ name: "archive_jobs", resources: ["maps.starred_places"] }],
	});

	await collectGoogleMapsDataPortability(ctx, {
		clientFactory: () => fakeClient,
		env: {
			GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "ya29.access",
			GOOGLE_DATAPORTABILITY_AUTHORIZED_RESOURCE_GROUPS: "maps.starred_places",
		},
	});

	assert.deepEqual(
		fakeClient.calls.map((call) => call.method),
		["checkAccessType", "getArchiveState"],
	);
	const [firstRecord] = records;
	assert.ok(firstRecord);
	assert.equal(firstRecord.data.archive_job_id, "job-existing");
});

test("a replacement archive never inherits settled timestamps from its predecessor", async () => {
	const client = new FakeGoogleDataPortabilityClient();
	const options = {
		clientFactory: () => client,
		env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-only" },
	};
	const resource = "myactivity.maps";
	const stateWith = (
		id: string,
		state: string,
		start_time: string | null,
		export_time: string | null,
	) => ({
		google_maps_data_portability: {
			archive_jobs: {
				[resource]: { archive_job_id: id, state, start_time, export_time },
			},
		},
	});
	const streams = [{ name: "archive_jobs", resources: [resource] }];
	const fresh = makeContext({
		cursor: stateWith(
			"settled-previous",
			"COMPLETE",
			"2026-05-01T00:00:00Z",
			"2026-05-02T00:00:00Z",
		),
		streams,
	});
	await collectGoogleMapsDataPortability(fresh.ctx, options);
	assert.equal(fresh.records[0]?.data.archive_job_id, "job-activity");
	assert.equal(fresh.records[0]?.data.start_time, null);
	assert.equal(fresh.records[0]?.data.export_time, null);
	assert.deepEqual(
		client.calls.map(({ method }) => method),
		["checkAccessType", "initiateArchive"],
	);

	const poll = makeContext({
		cursor: stateWith("job-activity", "IN_PROGRESS", null, null),
		streams,
	});
	await collectGoogleMapsDataPortability(poll.ctx, options);
	assert.equal(poll.records[0]?.data.start_time, "2026-06-10T00:00:00Z");
	assert.equal(poll.records[0]?.data.export_time, "2026-06-11T00:00:00Z");
	assert.deepEqual(client.calls.at(-1), {
		method: "getArchiveState",
		input: "job-activity",
	});
});

function pendingArchiveContext() {
	return makeContext({
		cursor: {
			google_maps_data_portability: {
				archive_jobs: {
					"maps.starred_places": {
						archive_job_id: "fictional-pending",
						state: "IN_PROGRESS",
					},
				},
			},
		},
		streams: [{ name: "archive_jobs", resources: ["maps.starred_places"] }],
	});
}

test("a failed poll neither restarts nor checkpoints the pending archive", async () => {
	const h = pendingArchiveContext();
	const client = new FakeGoogleDataPortabilityClient();
	client.getArchiveState = async (jobId) => {
		client.calls.push({ method: "getArchiveState", input: jobId });
		throw new Error("synthetic poll failure");
	};
	await assert.rejects(
		collectGoogleMapsDataPortability(h.ctx, {
			clientFactory: () => client,
			env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-only" },
		}),
		/synthetic poll failure/,
	);
	assert.deepEqual(client.calls, [
		{ method: "checkAccessType" },
		{ method: "getArchiveState", input: "fictional-pending" },
	]);
	assert.deepEqual(h.records, []);
	assert.equal(
		h.messages.some((message) => message.type === "STATE"),
		false,
	);
});

test("a rejected archive record does not checkpoint the completed poll", async () => {
	const h = pendingArchiveContext();
	const client = new FakeGoogleDataPortabilityClient();
	const attempted: unknown[] = [];
	const ctx = {
		...h.ctx,
		emitRecord: async (_stream: string, data: RecordData) => {
			attempted.push(data.state);
			throw new Error("synthetic sink failure");
		},
	};
	await assert.rejects(
		collectGoogleMapsDataPortability(ctx, {
			clientFactory: () => client,
			env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-only" },
		}),
		/synthetic sink failure/,
	);
	assert.deepEqual(attempted, ["COMPLETE"]);
	assert.equal(
		h.messages.some((message) => message.type === "STATE"),
		false,
	);
	assert.equal(
		h.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		false,
	);
});

test("Google Maps Data Portability leaves unauthorized resource groups unaccounted", async () => {
	const fakeClient = new FakeGoogleDataPortabilityClient();
	const { ctx, messages, records } = makeContext({
		streams: [
			{
				name: "archive_jobs",
				resources: ["maps.starred_places", "maps.photos_videos"],
			},
		],
	});

	await collectGoogleMapsDataPortability(ctx, {
		clientFactory: () => fakeClient,
		env: {
			GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "ya29.access",
			GOOGLE_DATAPORTABILITY_AUTHORIZED_RESOURCE_GROUPS: "maps.starred_places",
		},
	});

	assert.equal(records.length, 1);
	const coverage = messages.find((msg) => msg.type === "DETAIL_COVERAGE");
	assert.ok(coverage);
	assert.deepEqual(coverage.required_keys, [
		"maps.starred_places",
		"maps.photos_videos",
	]);
	assert.deepEqual(coverage.hydrated_keys, []);
	assert.deepEqual(coverage.gap_keys, ["maps.starred_places"]);
	assert.deepEqual(coverage.optional_skip_keys ?? [], []);
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 0);
});

test("Google Maps Data Portability reports zero authorized groups without accepting their absence", async () => {
	const fakeClient = new FakeGoogleDataPortabilityClient();
	const { ctx, messages, records } = makeContext({
		streams: [{ name: "archive_jobs", resources: ["maps.photos_videos"] }],
	});

	await assert.rejects(
		collectGoogleMapsDataPortability(ctx, {
			clientFactory: () => fakeClient,
			env: {
				GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "ya29.access",
			},
		}),
		{
			code: "google_dataportability_no_authorized_resource_groups",
			message: /Choose groups that are already covered, then try again\./,
			retryable: false,
		},
	);

	assert.deepEqual(fakeClient.calls, [{ method: "checkAccessType" }]);
	assert.equal(records.length, 0);
	assert.equal(
		messages.some((msg) => msg.type === "STATE"),
		false,
	);
	const coverage = messages.find((msg) => msg.type === "DETAIL_COVERAGE");
	assert.ok(coverage);
	assert.deepEqual(coverage.required_keys, ["maps.photos_videos"]);
	assert.deepEqual(coverage.hydrated_keys, []);
	assert.deepEqual(coverage.optional_skip_keys ?? [], []);
	assert.equal(coverage.considered, 1);
	assert.equal(coverage.covered, 0);
});

test("Google Maps Data Portability checkpoints each job before a later group fails and resumes it", async () => {
	const streams = [
		{
			name: "archive_jobs",
			resources: ["maps.starred_places", "myactivity.maps"],
		},
	];
	const first = makeContext({ streams });
	const failure = new Error("synthetic second-group failure");
	class FailingSecondClient extends FakeGoogleDataPortabilityClient {
		override initiateArchive(
			input: InitiateArchiveInput,
		): Promise<InitiateArchiveResult> {
			if (input.resources[0] === "myactivity.maps") {
				this.calls.push({ input, method: "initiateArchive" });
				assert.equal(first.records.length, 1);
				assert.equal(
					first.messages.filter((message) => message.type === "STATE").length,
					1,
					"checkpoint must already exist before starting the next group",
				);
				return Promise.reject(failure);
			}
			return super.initiateArchive(input);
		}
	}
	const failedClient = new FailingSecondClient();
	const env = { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-test-token" };
	await assert.rejects(
		collectGoogleMapsDataPortability(first.ctx, {
			clientFactory: () => failedClient,
			env,
		}),
		(error: unknown) => error === failure,
	);
	const checkpoint = first.messages.find((message) => message.type === "STATE");
	assert.ok(checkpoint);
	assert.equal(checkpoint.stream, "archive_jobs");
	const cursor = checkpoint.cursor as {
		google_maps_data_portability: {
			archive_jobs: Record<string, { archive_job_id: string; state: string }>;
			fetched_at: string;
		};
	};
	assert.equal(
		cursor.google_maps_data_portability.archive_jobs["maps.starred_places"]
			?.archive_job_id,
		"job-starred",
	);
	assert.equal(
		cursor.google_maps_data_portability.archive_jobs["maps.starred_places"]
			?.state,
		"IN_PROGRESS",
	);
	assert.equal(
		cursor.google_maps_data_portability.archive_jobs["myactivity.maps"],
		undefined,
	);
	assert.equal(typeof cursor.google_maps_data_portability.fetched_at, "string");
	assert.equal(
		first.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		false,
	);

	const retry = makeContext({ streams, cursor: structuredClone(cursor) });
	const resumedClient = new FakeGoogleDataPortabilityClient();
	await collectGoogleMapsDataPortability(retry.ctx, {
		clientFactory: () => resumedClient,
		env,
	});
	assert.deepEqual(
		resumedClient.calls.filter((call) => call.method === "getArchiveState"),
		[{ method: "getArchiveState", input: "job-starred" }],
	);
	assert.deepEqual(
		resumedClient.calls.filter((call) => call.method === "initiateArchive"),
		[{ method: "initiateArchive", input: { resources: ["myactivity.maps"] } }],
	);
	assert.equal(retry.records[0]?.data.archive_job_id, "job-starred");
});

test("Google Maps Data Portability resumes a created job after archive record emission fails", async () => {
	const streams = [
		{ name: "archive_jobs", resources: ["maps.starred_places"] },
	];
	const first = makeContext({ streams });
	const failure = new Error("synthetic archive record rejection");
	const failedClient = new FakeGoogleDataPortabilityClient();
	const env = { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-test-token" };
	await assert.rejects(
		collectGoogleMapsDataPortability(
			{
				...first.ctx,
				emitRecord: (stream, record) => {
					assert.equal(stream, "archive_jobs");
					assert.equal(record.archive_job_id, "job-starred");
					return Promise.reject(failure);
				},
			},
			{ clientFactory: () => failedClient, env },
		),
		(error: unknown) => error === failure,
	);
	const checkpoint = first.messages.find((message) => message.type === "STATE");
	assert.ok(
		checkpoint,
		"the created job must be checkpointed before the failed record",
	);
	assert.equal(checkpoint.stream, "archive_jobs");
	const cursor = checkpoint.cursor as {
		google_maps_data_portability: {
			archive_jobs: Record<string, { archive_job_id: string; state: string }>;
		};
	};
	assert.equal(
		cursor.google_maps_data_portability.archive_jobs["maps.starred_places"]
			?.archive_job_id,
		"job-starred",
	);
	assert.equal(
		cursor.google_maps_data_portability.archive_jobs["maps.starred_places"]
			?.state,
		"IN_PROGRESS",
	);
	assert.equal(
		first.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		false,
	);

	const retry = makeContext({ streams, cursor: structuredClone(cursor) });
	const retryClient = new FakeGoogleDataPortabilityClient();
	await collectGoogleMapsDataPortability(retry.ctx, {
		clientFactory: () => retryClient,
		env,
	});
	assert.deepEqual(retryClient.calls, [
		{ method: "checkAccessType" },
		{ method: "getArchiveState", input: "job-starred" },
	]);
	assert.equal(retry.records[0]?.data.archive_job_id, "job-starred");
});

test("Google Maps Data Portability leaves a prior resumable cursor if emitting terminal state fails", async () => {
	const streams = [
		{ name: "archive_jobs", resources: ["maps.starred_places"] },
	];
	const state = {
		google_maps_data_portability: {
			archive_jobs: {
				"maps.starred_places": {
					archive_job_id: "job-starred",
					state: "IN_PROGRESS",
				},
			},
		},
	};
	const failed = makeContext({ streams, cursor: structuredClone(state) });
	const failure = new Error("synthetic terminal record rejection");
	const fakeClient = new FakeGoogleDataPortabilityClient();
	const env = { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-test-token" };
	await assert.rejects(
		collectGoogleMapsDataPortability(
			{
				...failed.ctx,
				emitRecord: (_, record) => {
					assert.equal(record.state, "COMPLETE");
					return Promise.reject(failure);
				},
			},
			{ clientFactory: () => fakeClient, env },
		),
		(error: unknown) => error === failure,
	);
	assert.equal(
		failed.messages.filter((message) => message.type === "STATE").length,
		0,
	);
	const retry = makeContext({ streams, cursor: structuredClone(state) });
	await collectGoogleMapsDataPortability(retry.ctx, {
		clientFactory: () => fakeClient,
		env,
	});
	assert.equal(
		fakeClient.calls.filter((call) => call.method === "getArchiveState").length,
		2,
	);
	assert.equal(
		fakeClient.calls.some((call) => call.method === "initiateArchive"),
		false,
	);
	assert.equal(retry.records[0]?.data.state, "COMPLETE");
});

test("Google Maps Data Portability successful checkpoints accumulate both jobs without mutating earlier snapshots", async () => {
	const fakeClient = new FakeGoogleDataPortabilityClient();
	const { ctx, messages, records } = makeContext({
		streams: [
			{
				name: "archive_jobs",
				resources: ["maps.starred_places", "myactivity.maps"],
			},
		],
	});
	await collectGoogleMapsDataPortability(ctx, {
		clientFactory: () => fakeClient,
		env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-test-token" },
	});
	const states = messages.filter((message) => message.type === "STATE");
	assert.equal(states.length, 2);
	const jobs = states.map(
		(message) =>
			(
				message.cursor as {
					google_maps_data_portability: {
						archive_jobs: Record<string, { archive_job_id: string }>;
					};
				}
			).google_maps_data_portability.archive_jobs,
	);
	assert.deepEqual(Object.keys(jobs[0] ?? {}), ["maps.starred_places"]);
	assert.deepEqual(
		Object.fromEntries(
			Object.entries(jobs[1] ?? {}).map(([key, job]) => [
				key,
				job.archive_job_id,
			]),
		),
		{
			"maps.starred_places": "job-starred",
			"myactivity.maps": "job-activity",
		},
	);
	assert.equal(records.length, 2);
	assert.equal(messages.at(-1)?.type, "DETAIL_COVERAGE");
});

test("an export still in progress is not reported covered", async () => {
	for (const state of ["IN_PROGRESS", "FAILED", "COMPLETE"] as const) {
		class PollClient extends FakeGoogleDataPortabilityClient {
			override getArchiveState(
				archiveJobId: string,
			): Promise<ArchiveStateResult> {
				this.calls.push({ input: archiveJobId, method: "getArchiveState" });
				return Promise.resolve({
					exportTime: null,
					name: `archiveJobs/${archiveJobId}/portabilityArchiveState`,
					startTime: "2026-06-10T00:00:00Z",
					state,
					urls: state === "COMPLETE" ? ["https://storage.example/x.zip"] : [],
				});
			}
		}
		const { ctx, messages } = makeContext({
			cursor: {
				google_maps_data_portability: {
					archive_jobs: {
						"maps.starred_places": {
							archive_job_id: "job-existing",
							state: "IN_PROGRESS",
						},
					},
				},
			},
			streams: [{ name: "archive_jobs", resources: ["maps.starred_places"] }],
		});
		await collectGoogleMapsDataPortability(ctx, {
			clientFactory: () => new PollClient(),
			env: {
				GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-test-token",
				GOOGLE_DATAPORTABILITY_AUTHORIZED_RESOURCE_GROUPS:
					"maps.starred_places",
			},
		});
		const coverage = messages.find((msg) => msg.type === "DETAIL_COVERAGE");
		assert.ok(coverage);
		if (state === "COMPLETE") {
			assert.deepEqual(coverage.hydrated_keys, ["maps.starred_places"]);
			assert.equal(coverage.covered, 1);
		} else {
			assert.deepEqual(
				coverage.hydrated_keys,
				[],
				`${state} must not be covered`,
			);
			assert.deepEqual(coverage.gap_keys, ["maps.starred_places"]);
			assert.equal(coverage.covered, 0);
		}
		if (state !== "COMPLETE") {
			const gap = messages.find((msg) => msg.type === "DETAIL_GAP");
			assert.ok(gap);
			assert.equal(gap.record_key, "maps.starred_places");
			assert.equal(gap.detail_locator.archive_job_id, "job-existing");
			assert.ok(!messages.some((msg) => msg.type === "SKIP_RESULT"));
		}
	}
});

const ALREADY_EXPORTED = new DataPortabilityApiError(
	429,
	JSON.stringify({
		error: {
			code: 429,
			message: "Requested resources have already been exported.",
			status: "RESOURCE_EXHAUSTED",
		},
	}),
);

test("a finished export Google will not repeat yet stays covered and does not stop the other groups", async () => {
	const { ctx, messages, records } = makeContext({
		cursor: {
			google_maps_data_portability: {
				archive_jobs: {
					"maps.starred_places": {
						access_type: "ACCESS_TYPE_ONE_TIME",
						archive_job_id: "job-finished",
						export_time: "2026-05-02T00:00:00Z",
						start_time: "2026-05-01T00:00:00Z",
						state: "COMPLETE",
						url_count: 2,
					},
					"myactivity.maps": {
						archive_job_id: "job-activity",
						state: "IN_PROGRESS",
					},
				},
			},
		},
		streams: [
			{
				name: "archive_jobs",
				resources: ["maps.starred_places", "myactivity.maps"],
			},
		],
	});
	const client = new FakeGoogleDataPortabilityClient();
	client.initiateArchive = () => Promise.reject(ALREADY_EXPORTED);
	await collectGoogleMapsDataPortability(ctx, {
		clientFactory: () => client,
		env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-only" },
	});
	assert.deepEqual(records[0]?.data, {
		access_type: "ACCESS_TYPE_ONE_TIME",
		archive_job_id: "job-finished",
		download_url_count: 2,
		export_time: "2026-05-02T00:00:00Z",
		id: "maps.starred_places:job-finished",
		resource_group: "maps.starred_places",
		source: "google_data_portability_api",
		start_time: "2026-05-01T00:00:00Z",
		state: "COMPLETE",
	});
	assert.equal(records[1]?.data.state, "COMPLETE");
	const coverage = messages.find((msg) => msg.type === "DETAIL_COVERAGE");
	assert.equal(coverage?.covered, 2);
});

test("a refused first export is still an error", async () => {
	const { ctx, records } = makeContext();
	const client = new FakeGoogleDataPortabilityClient();
	client.initiateArchive = () => Promise.reject(ALREADY_EXPORTED);
	await assert.rejects(
		collectGoogleMapsDataPortability(ctx, {
			clientFactory: () => client,
			env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-only" },
		}),
		ALREADY_EXPORTED,
	);
	assert.deepEqual(records, []);
});

test("an inaccessible pending order is reported without ordering again", async () => {
	for (const status of [403, 404]) {
		const h = pendingArchiveContext();
		const client = new FakeGoogleDataPortabilityClient();
		client.getArchiveState = () =>
			Promise.reject(new DataPortabilityApiError(status, ""));
		await collectGoogleMapsDataPortability(h.ctx, {
			clientFactory: () => client,
			env: { GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "synthetic-only" },
		});
		assert.deepEqual(h.records, []);
		assert.ok(!client.calls.some((call) => call.method === "initiateArchive"));
		const gap = h.messages.find((msg) => msg.type === "DETAIL_GAP");
		assert.ok(gap);
		assert.equal(gap.detail_locator.archive_job_id, "fictional-pending");
	}
});

const RENEWABLE_ENV = {
	GOOGLE_DATAPORTABILITY_ACCESS_TOKEN: "expired-access",
	GOOGLE_DATAPORTABILITY_CLIENT_ID: "client-id",
	GOOGLE_DATAPORTABILITY_CLIENT_SECRET: "client-secret",
	GOOGLE_DATAPORTABILITY_REFRESH_TOKEN: "refresh-token",
};

test("each run renews the access Google ends after an hour", async () => {
	const { ctx } = pendingArchiveContext();
	const tokensUsed: string[] = [];
	const refreshBodies: URLSearchParams[] = [];
	await collectGoogleMapsDataPortability(ctx, {
		clientFactory: (accessToken) => {
			tokensUsed.push(accessToken);
			return new FakeGoogleDataPortabilityClient();
		},
		env: RENEWABLE_ENV,
		fetch: (_url, init) => {
			refreshBodies.push(new URLSearchParams(String(init.body)));
			return Promise.resolve(
				Response.json({ access_token: "fresh-access", expires_in: 3600 }),
			);
		},
	});
	assert.deepEqual(tokensUsed, ["fresh-access"]);
	assert.equal(refreshBodies.length, 1);
	assert.equal(refreshBodies[0]?.get("refresh_token"), "refresh-token");
	assert.equal(refreshBodies[0]?.get("client_id"), "client-id");
});

test("ended access asks the person to sign in again and is not retried", async () => {
	const { ctx } = pendingArchiveContext();
	const ended = await collectGoogleMapsDataPortability(ctx, {
		clientFactory: () => new FakeGoogleDataPortabilityClient(),
		env: RENEWABLE_ENV,
		fetch: () =>
			Promise.resolve(
				Response.json({ error: "invalid_grant" }, { status: 400 }),
			),
	}).then(
		() => assert.fail("a dead grant must stop the run"),
		(error: Error) => error,
	);
	for (const message of [
		ended.message,
		new DataPortabilityApiError(401, "").message,
	]) {
		const stop = normalizeTerminalError({ message, retryable: true });
		assert.equal(stop.recovery_hint, "refresh_credentials");
		assert.equal(stop.retryable, false);
		assert.match(stop.message, /sign in again/);
	}
	const busy = {
		message: "google_data_portability_api_error: 503",
		retryable: true,
	};
	assert.deepEqual(normalizeTerminalError(busy), busy);
});


test("a carried export gap resumes the exact order even when STATE was lost", async () => {
	const streams = [{ name: "archive_jobs", resources: ["maps.starred_places", "myactivity.maps"] }];
	const env = Object.fromEntries([["GOOGLE_DATAPORTABILITY_ACCESS_TOKEN", "fixture-only"]]);
	const first = makeContext({ streams });
	const firstClient = new FakeGoogleDataPortabilityClient();
	await collectGoogleMapsDataPortability(first.ctx, { clientFactory: () => firstClient, env });
	const gaps = first.messages.flatMap((msg, i) => msg.type === "DETAIL_GAP"
		? [{
			gap_id: `fixture-gap-${i}`,
			status: "pending",
			stream: msg.stream,
			record_key: msg.record_key,
			detail_locator: msg.detail_locator,
		}]
		: []);
	assert.equal(gaps.length, 2);
	const second = makeContext({ streams });
	Object.assign(second.ctx, { detailGaps: gaps });
	const secondClient = new FakeGoogleDataPortabilityClient();
	const poll = secondClient.getArchiveState.bind(secondClient);
	secondClient.getArchiveState = async (id) => {
		const result = await poll(id);
		return id === "job-starred" ? { ...result, state: "FAILED", urls: [] } : result;
	};
	await collectGoogleMapsDataPortability(second.ctx, { clientFactory: () => secondClient, env });
	assert.deepEqual(secondClient.calls.filter((c) => c.method === "getArchiveState").map((c) => c.input),
		["job-starred", "job-activity"]);
	assert.ok(!secondClient.calls.some((c) => c.method === "initiateArchive"));
	assert.ok(!second.messages.some((msg) => msg.type === "SKIP_RESULT"));
	const coverage = second.messages.find((msg) => msg.type === "DETAIL_COVERAGE");
	assert.ok(coverage);
	assert.deepEqual(coverage.hydrated_keys, ["myactivity.maps"]);
	assert.deepEqual(coverage.gap_keys, ["maps.starred_places"]);
	assert.equal(coverage.covered, 1);
	assert.ok(second.messages.some((msg) => msg.type === "DETAIL_GAP_RECOVERED" && msg.record_key === "myactivity.maps"));
	assert.ok(!second.messages.some((msg) => msg.type === "DETAIL_GAP_RECOVERED" && msg.record_key === "maps.starred_places"));
});
