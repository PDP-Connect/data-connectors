#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isMainModule } from "@pdpp/connector-protocol";
import {
	type CollectContext,
	createConnectorFailure,
	emitDetailCoverage,
	type NormalizeTerminalError,
	nowIso,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	GoogleOAuthError,
	type GoogleOAuthFetch,
	refreshGoogleAccessToken,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import {
	type AccessTypeResult,
	DataPortabilityApiError,
	GOOGLE_MAPS_DATA_PORTABILITY_RESOURCE_GROUPS,
	GoogleDataPortabilityClient,
	type InitiateArchiveResult,
} from "./api.ts";
import { validateRecord } from "./schemas.ts";

interface ArchiveJobCursor {
	readonly access_type?: string | null;
	readonly archive_job_id: string;
	readonly export_time?: string | null;
	readonly start_time?: string | null;
	readonly state?: string | null;
	readonly updated_at?: string | null;
	readonly url_count?: number | null;
}

interface DataPortabilityState {
	readonly cycle?: { scope: string; completed: string[] };
	readonly archive_jobs?: Record<string, ArchiveJobCursor>;
	readonly fetched_at?: string;
}

interface DataPortabilityClientLike {
	checkAccessType: () => Promise<AccessTypeResult>;
	getArchiveState: (
		archiveJobId: string,
	) => ReturnType<GoogleDataPortabilityClient["getArchiveState"]>;
	initiateArchive: (
		input: Parameters<GoogleDataPortabilityClient["initiateArchive"]>[0],
	) => Promise<InitiateArchiveResult>;
}

interface ArchiveJob {
	readonly access_type: string | null;
	readonly archive_job_id: string;
	readonly download_url_count: number;
	readonly export_time: string | null;
	readonly resource_group: string;
	readonly start_time: string | null;
	readonly state: string | null;
}

interface ArchiveJobRecord extends ArchiveJob, RecordData {
	readonly id: string;
	readonly source: "google_data_portability_api";
}

interface GoogleDataPortabilityCollectOptions {
	readonly clientFactory?: (accessToken: string) => DataPortabilityClientLike;
	readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
	/** Token endpoint only; the API client has its own. */
	readonly fetch?: GoogleOAuthFetch;
}

const TERMINAL_STATES = new Set(["COMPLETE", "FAILED", "CANCELLED"]);

function csvSet(value: string | undefined): Set<string> {
	return new Set(
		(value ?? "")
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean),
	);
}

function cleanString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function requiredAccessToken(
	env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string {
	const token = cleanString(env.GOOGLE_DATAPORTABILITY_ACCESS_TOKEN);
	if (!token) {
		throw new Error("google_dataportability_access_token_missing");
	}
	return token;
}

/**
 * Google ends an access token after an hour, while an export can take days, so
 * a run renews it. A connection made before the refresh token was stored has
 * only its first access token.
 */
async function currentAccessToken(
	env: NodeJS.ProcessEnv | Record<string, string | undefined>,
	fetchImpl: GoogleOAuthFetch | undefined,
): Promise<string> {
	const clientId = cleanString(env.GOOGLE_DATAPORTABILITY_CLIENT_ID);
	const clientSecret = cleanString(env.GOOGLE_DATAPORTABILITY_CLIENT_SECRET);
	const refreshToken = cleanString(env.GOOGLE_DATAPORTABILITY_REFRESH_TOKEN);
	if (!(clientId && clientSecret && refreshToken)) {
		return requiredAccessToken(env);
	}
	try {
		const { accessToken } = await refreshGoogleAccessToken(
			{ clientId, clientSecret, refreshToken },
			fetchImpl ? { fetch: fetchImpl } : {},
		);
		return accessToken;
	} catch (error) {
		if (
			error instanceof GoogleOAuthError &&
			error.bodySnippet.includes("invalid_grant")
		) {
			throw new Error("google_dataportability_grant_ended", { cause: error });
		}
		throw error;
	}
}

export const normalizeTerminalError: NormalizeTerminalError = plainStops(
	"google_maps_data_portability",
	[
		{
			hint: "refresh_credentials",
			match:
				/google_dataportability_grant_ended|google_data_portability_api_error: 401/,
			retryable: false,
			sentence:
				"Google ended this connector's access to your Maps exports, so sign in again.",
		},
	],
);

function selectedResourceGroups(ctx: CollectContext): readonly string[] {
	const requested = new Set<string>();
	for (const stream of ctx.scope.streams) {
		if (stream.name !== "archive_jobs") {
			continue;
		}
		for (const resource of stream.resources ?? []) {
			if (typeof resource === "string" && resource.trim()) {
				requested.add(resource.trim());
			}
		}
	}
	return requested.size > 0
		? [...requested]
		: GOOGLE_MAPS_DATA_PORTABILITY_RESOURCE_GROUPS;
}

function archiveStreamTimeRange(ctx: CollectContext): {
	endTime?: string;
	startTime?: string;
} {
	const stream = ctx.scope.streams.find(
		(entry) => entry.name === "archive_jobs",
	);
	const startTime = cleanString(stream?.time_range?.since);
	const endTime = cleanString(stream?.time_range?.until);
	return {
		...(endTime ? { endTime } : {}),
		...(startTime ? { startTime } : {}),
	};
}

function stateFromContext(ctx: CollectContext): DataPortabilityState {
	// Saved state comes back under the stream it was emitted for.
	const saved = ctx.state.archive_jobs as
		| { readonly google_maps_data_portability?: unknown }
		| undefined;
	const state = saved?.google_maps_data_portability;
	return state && typeof state === "object" && !Array.isArray(state)
		? (state as DataPortabilityState)
		: {};
}

function mergeAccessType(
	accessType: AccessTypeResult,
	env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): {
	readonly authorized: ReadonlySet<string>;
	readonly oneTime: ReadonlySet<string>;
	readonly timeBased: ReadonlySet<string>;
} {
	const oneTime = new Set([
		...accessType.oneTimeResources,
		...csvSet(env.GOOGLE_DATAPORTABILITY_ONE_TIME_RESOURCE_GROUPS),
	]);
	const timeBased = new Set([
		...accessType.timeBasedResources,
		...csvSet(env.GOOGLE_DATAPORTABILITY_TIME_BASED_RESOURCE_GROUPS),
	]);
	const authorizedFromEnv = csvSet(
		env.GOOGLE_DATAPORTABILITY_AUTHORIZED_RESOURCE_GROUPS,
	);
	const authorized = new Set([...oneTime, ...timeBased, ...authorizedFromEnv]);
	return { authorized, oneTime, timeBased };
}

function cursorForResource(
	state: DataPortabilityState,
	resourceGroup: string,
): ArchiveJobCursor | null {
	const cursor = state.archive_jobs?.[resourceGroup];
	return cursor && typeof cursor.archive_job_id === "string" ? cursor : null;
}

function shouldPollExisting(cursor: ArchiveJobCursor | null): boolean {
	return Boolean(
		cursor?.archive_job_id && !TERMINAL_STATES.has(cursor.state ?? ""),
	);
}

/** Google closes an export after 14 days; its job can then never be read. */
function isClosedExport(error: unknown): boolean {
	return (
		error instanceof DataPortabilityApiError &&
		(error.status === 403 || error.status === 404)
	);
}

/**
 * Google repeats an export at most once a day, and not at all under one-time
 * access. Until then the export already made is still the answer.
 */
function isTooSoonToRepeat(error: unknown): boolean {
	return (
		error instanceof DataPortabilityApiError &&
		(error.status === 429 || error.bodySnippet.includes("FAILED_PRECONDITION"))
	);
}

function archiveRecord(job: ArchiveJob): ArchiveJobRecord {
	return {
		...job,
		id: `${job.resource_group}:${job.archive_job_id}`,
		source: "google_data_portability_api",
	};
}

function accessTypeForResource(
	resourceGroup: string,
	{ oneTime, timeBased }: ReturnType<typeof mergeAccessType>,
): string | null {
	if (oneTime.has(resourceGroup)) {
		return "ACCESS_TYPE_ONE_TIME";
	}
	if (timeBased.has(resourceGroup)) {
		return "ACCESS_TYPE_TIME_BASED";
	}
	return null;
}

function archiveCursorFromRecord(record: ArchiveJobRecord): ArchiveJobCursor {
	return {
		access_type: record.access_type,
		archive_job_id: record.archive_job_id,
		export_time: record.export_time,
		start_time: record.start_time,
		state: record.state,
		updated_at: nowIso(),
		url_count: record.download_url_count,
	};
}

function previousExport(prior: ArchiveJobCursor, resourceGroup: string): ArchiveJobRecord {
	return archiveRecord({
		access_type: prior.access_type ?? null,
		archive_job_id: prior.archive_job_id,
		download_url_count: prior.url_count ?? 0,
		export_time: prior.export_time ?? null,
		resource_group: resourceGroup,
		start_time: prior.start_time ?? null,
		state: prior.state ?? null,
	});
}

async function collectResourceGroup({
	accessType,
	client,
	ctx,
	resourceGroup,
	state,
	timeRange,
}: {
	readonly accessType: ReturnType<typeof mergeAccessType>;
	readonly client: DataPortabilityClientLike;
	readonly ctx: CollectContext;
	readonly resourceGroup: string;
	readonly state: DataPortabilityState;
	readonly timeRange: {
		readonly endTime?: string;
		readonly startTime?: string;
	};
}): Promise<ArchiveJobRecord> {
	const prior = cursorForResource(state, resourceGroup);
	const pollExisting = shouldPollExisting(prior);
	if (prior && pollExisting) {
		try {
			const polled = await client.getArchiveState(prior.archive_job_id);
			return archiveRecord({
				access_type: accessTypeForResource(resourceGroup, accessType),
				archive_job_id: prior.archive_job_id,
				download_url_count: polled.urls.length,
				export_time: polled.exportTime ?? prior.export_time ?? null,
				resource_group: resourceGroup,
				start_time: polled.startTime ?? prior.start_time ?? null,
				state: polled.state,
			});
		} catch (error) {
			if (!isClosedExport(error)) {
				throw error;
			}
		}
	}
	await ctx.progress("Initiating Google Data Portability archive", {
		stream: "archive_jobs",
	});
	try {
		const initiated = await client.initiateArchive({
			resources: [resourceGroup],
			...timeRange,
		});
		return archiveRecord({
			access_type:
				initiated.accessType ??
				accessTypeForResource(resourceGroup, accessType),
			archive_job_id: initiated.archiveJobId,
			download_url_count: 0,
			// Settled timestamps belong to the previous job, not this new export.
			export_time: null,
			resource_group: resourceGroup,
			start_time: null,
			state: "IN_PROGRESS",
		});
	} catch (error) {
		if (!(prior && !pollExisting && isTooSoonToRepeat(error))) {
			throw error;
		}
		return previousExport(prior, resourceGroup);
	}
}

export async function collectGoogleMapsDataPortability(
	ctx: CollectContext,
	options: GoogleDataPortabilityCollectOptions = {},
): Promise<void> {
	if (!ctx.requested.has("archive_jobs")) {
		await ctx.progress("No Google Data Portability archive streams requested", {
			stream: "archive_jobs",
		});
		return;
	}
	const env = options.env ?? process.env;
	const accessToken = await currentAccessToken(env, options.fetch);
	const client = options.clientFactory
		? options.clientFactory(accessToken)
		: new GoogleDataPortabilityClient({ accessToken });
	const state = stateFromContext(ctx);
	const checkedAccessType = mergeAccessType(
		await client.checkAccessType(),
		env,
	);
	const selected = selectedResourceGroups(ctx);
	const resourceGroups = selected.filter((resourceGroup) =>
		checkedAccessType.authorized.has(resourceGroup),
	);
	if (resourceGroups.length === 0) {
		await emitDetailCoverage(ctx, {
			stream: "archive_jobs",
			stateStream: "archive_jobs",
			requiredKeys: selected,
			hydratedKeys: [],
			considered: selected.length,
			covered: 0,
		});
		throw createConnectorFailure(
			"google_dataportability_no_authorized_resource_groups",
			"None of the requested Google Maps data groups are covered by the current grant. Choose groups that are already covered, then try again.",
		);
	}

	const nextJobs: Record<string, ArchiveJobCursor> = {
		...(state.archive_jobs ?? {}),
	};
	const hydrated: string[] = [];
	const timeRange = archiveStreamTimeRange(ctx);
	// A completed export belongs to this set of groups and dates only.
	// Keep its record until the last outstanding export finishes.
	const scope = JSON.stringify([[...resourceGroups].sort(), timeRange]);
	const completed = new Set(
		state.cycle?.scope === scope && Array.isArray(state.cycle.completed)
			? resourceGroups.filter((group) => state.cycle?.completed.includes(group) &&
				cursorForResource(state, group)?.state === "COMPLETE")
			: [],
	);

	// A host drops the positions of a run that fails, and with them the number
	// of an export asked for in this run, which Google will not give again.
	let failure: unknown;
	let failureGroup: string | undefined;
	let asked = false;
	for (const resourceGroup of resourceGroups) {
		let record: ArchiveJobRecord;
		try {
			const prior = cursorForResource(state, resourceGroup);
			record = prior && completed.has(resourceGroup)
				? previousExport(prior, resourceGroup)
				: await collectResourceGroup({
						accessType: checkedAccessType,
						client,
						ctx,
						resourceGroup,
						state,
						timeRange,
					});
		} catch (error) {
			if (failure == null) failureGroup = resourceGroup;
			failure ??= error;
			continue;
		}
		nextJobs[resourceGroup] = archiveCursorFromRecord(record);
		if (record.state === "COMPLETE") completed.add(resourceGroup);
		const pending = resourceGroups.some((group) => shouldPollExisting(nextJobs[group] ?? null));
		const checkpoint = () =>
			ctx.emit({
				type: "STATE",
				stream: "archive_jobs",
				cursor: {
					google_maps_data_portability: {
						archive_jobs: { ...nextJobs },
						...(pending && completed.size > 0 ? { cycle: { scope, completed: [...completed] } } : {}),
						fetched_at: nowIso(),
					},
				},
			});
		const emitRecord = () => ctx.emitRecord("archive_jobs", record);
		// Persist newly consumed grants before publishing their records. A polled
		// terminal cursor must still wait for its record: otherwise a failed
		// emission could make a retry initiate a different archive.
		const initiatedJob =
			record.archive_job_id !==
			cursorForResource(state, resourceGroup)?.archive_job_id;
		asked ||= initiatedJob;
		await (initiatedJob
			? checkpoint().then(emitRecord)
			: emitRecord().then(checkpoint));
		if (record.state === "COMPLETE") {
			hydrated.push(resourceGroup);
		} else {
			// Progress, not a skip notice: a notice makes the server and the
			// desktop app drop the position, and with it the ids of all exports.
			await ctx.progress(
				record.state === "FAILED" || record.state === "CANCELLED"
					? `Google Maps export for ${resourceGroup} ended ${record.state}; no Maps data arrived for this group, the next sync asks again`
					: `Google Maps export for ${resourceGroup} is still pending (${record.state ?? "unknown"}); not covered yet`,
				{ stream: "archive_jobs" },
			);
		}
	}

	if (failure !== undefined) {
		if (!asked) throw failure;
		await ctx.progress(
			`The Google Maps export for ${failureGroup} could not be read or asked for; the next sync tries again`,
			{ stream: "archive_jobs" },
		);
	}

	// An export without its files leaves the stream partial (`considered` above
	// `covered`). It is not a required key: a required key without data makes the
	// server drop the position. The next sync would then ask Google for the same
	// export again, which Google refuses, instead of looking if it is ready. It is
	// not a gap key either: the server ends a sync whose gap is not a required key.
	await emitDetailCoverage(ctx, {
		stream: "archive_jobs",
		stateStream: "archive_jobs",
		requiredKeys: hydrated,
		hydratedKeys: hydrated,
		considered: selected.length,
		covered: hydrated.length,
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "google_maps_data_portability",
		validateRecord,
		retryablePattern:
			/429|5\d\d|timeout|temporar|rate|unavailable|google_data_portability_api_error/i,
		collect: collectGoogleMapsDataPortability,
		normalizeTerminalError,
	});
}
