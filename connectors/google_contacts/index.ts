#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Google Contacts Connector (v0.1.0)
 *
 * Official People API v1 (OAuth2, `contacts.readonly` scope). Reuses the
 * shared Google OAuth refresh primitive (src/google-oauth.ts) — its second
 * concrete consumer alongside Google Calendar, per the reconciliation
 * report's §14 rule that the primitive extracts only once two consumers
 * exist.
 *
 * Streams: people, contact_groups.
 *
 * Incremental mechanism: `syncToken` (the real, LIVE People API mechanism —
 * NOT the dead Contacts API v3's `updated-min`). Deletion is in-band via
 * `PersonMetadata.deleted: true`. Google documents sync tokens as expiring 7
 * days after the full sync that produced them, so this connector tracks the
 * token's age explicitly and forces a full resync BEFORE that boundary,
 * defense-in-depth alongside the reactive HTTP 410 handler (Calendar's
 * syncToken expiry is unconfirmed to have the same fixed window, so it relies
 * on 410 alone; Contacts' 7-day window is confirmed, so a proactive check is
 * warranted here) — mirroring YNAB's existing incremental-fallback shape.
 *
 * State shape:
 *   {
 *     people: { sync_token?: string, synced_at?: string, fingerprints: { [resourceName]: sha1 } },
 *     contact_groups: { fingerprints: { [resourceName]: sha1 } }
 *   }
 *
 * Auth: GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (shared Google app
 * registration) + GOOGLE_CONTACTS_REFRESH_TOKEN (this connector's own consent
 * grant, distinct from Calendar's).
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	emitDetailCoverage,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	isGoogleOAuthGrantInvalid,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { google_contactsPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import type { ConnectionsPage, ContactGroup, Person } from "./api.ts";
import {
	CONNECTIONS_REQUEST_IDENTITY,
	GooglePeopleClient,
	PeopleApiError,
	PeopleSyncTokenExpiredError,
} from "./api.ts";
import { validateRecord } from "./schemas.ts";

const REFRESH_TOKEN_ENV_VAR = "GOOGLE_CONTACTS_REFRESH_TOKEN";
const MAX_PAGES = 500;
/** Google documents syncToken validity as 7 days from the full sync that
 *  produced it (reconciliation report §5). Force a resync one day early so a
 *  run landing exactly on day 7 does not race the boundary. */
const SYNC_TOKEN_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000;

const httpGovernor = createConnectorHttpGovernor({
	name: "google_contacts",
	maxAttempts: 1,
	profile: google_contactsPacingProfile(),
});

/** See the matching comment in connectors/google_calendar/index.ts: the HTTP
 *  governor wraps a first-attempt throw in RetryExhaustedError. */
function isSyncTokenExpired(error: unknown): boolean {
	if (error instanceof PeopleSyncTokenExpiredError) {
		return true;
	}
	return (
		error instanceof Error &&
		"originalCause" in error &&
		(error as { originalCause?: unknown }).originalCause instanceof
			PeopleSyncTokenExpiredError
	);
}

/** A saved page token Google no longer accepts. An expired page token can
 * surface as HTTP 400, and any HTTP 410 from the connections endpoint is
 * converted to PeopleSyncTokenExpiredError in api.ts, so both shapes count
 * here; the caller restarts the same walk once without the saved token. */
function isStalePageToken(error: unknown): boolean {
	if (isSyncTokenExpired(error)) {
		return true;
	}
	const cause =
		error instanceof Error && "originalCause" in error
			? (error as { originalCause?: unknown }).originalCause
			: error;
	return cause instanceof PeopleApiError && cause.status === 400;
}

/**
 * The persisted per-stream cursor this connector writes at the end of a run
 * and reads at the start of the next one.
 *
 * EXPORTED SO TESTS CANNOT DRIFT FROM IT. A hand-built state fixture that is
 * not checked against this type is a second, unversioned copy of the cursor
 * contract: nothing type-checks a JSON blob, so a new gating field would be
 * silently absent from the fixture and the test would quietly start
 * exercising — and asserting against — the wrong branch. That is exactly how
 * apple_contacts' `initial_sync_completed` gate slipped past its own tests.
 * `syncTokenIsStale` below already gates on the PAIR
 * `sync_token`+`synced_at`; keep fixtures typed as `GoogleContactsState` so
 * any future gate lands as a compile error in the tests, not as silence.
 */
export interface PeopleState {
	readonly fingerprints?: Record<string, string>;
	readonly sync_token?: string;
	readonly synced_at?: string;
	readonly walk_resume?: PeopleWalkResume;
}

/** Where a page-budget-truncated people walk stopped, persisted so the next
 * run continues the same walk instead of re-reading its first pages.
 * `sync_token` is the token the walk was started with (absent for a full
 * walk): the saved page token is only resumed for that same walk, and
 * `seen_ids` carries every contact the walk has enumerated so far so
 * pruning, when the walk finally completes, covers the whole walk. */
export interface PeopleWalkResume {
	readonly page_token: string;
	readonly request_identity: string;
	readonly seen_ids: readonly string[];
	readonly sync_token?: string;
}

export interface GoogleContactsState {
	readonly contact_groups?: { fingerprints?: Record<string, string> };
	readonly people?: PeopleState;
}

function displayName(person: Person): string | null {
	return person.names[0]?.displayName ?? null;
}

function personRecord(person: Person): RecordData {
	return {
		id: person.resourceName,
		resource_name: person.resourceName,
		deleted: person.deleted,
		display_name: displayName(person),
		names: person.names.map((n) => ({
			display_name: n.displayName,
			family_name: n.familyName,
			given_name: n.givenName,
		})),
		email_addresses: person.emailAddresses.map((e) => ({
			type: e.type,
			value: e.value,
		})),
		phone_numbers: person.phoneNumbers.map((p) => ({
			type: p.type,
			value: p.value,
		})),
		addresses: person.addresses.map((a) => ({
			city: a.city,
			formatted_value: a.formattedValue,
			type: a.type,
		})),
		organizations: person.organizations.map((o) => ({
			name: o.name,
			title: o.title,
		})),
		biography: person.biography,
		nickname: person.nickname,
		photo_url: person.photoUrl,
		contact_group_resource_names: person.memberships,
		updated: person.updated,
		source: "google_people_api",
	};
}

function contactGroupRecord(group: ContactGroup): RecordData {
	return {
		id: group.resourceName,
		resource_name: group.resourceName,
		name: group.name,
		member_count: group.memberCount,
		source: "google_people_api",
	};
}

/** `updated` is Google's server-side write timestamp on the person's most
 *  recent source; like Calendar's event `updated`, it can move without a
 *  human-visible content change, so it is excluded from the change signal. */
const PERSON_FINGERPRINT_EXCLUDE = ["updated"] as const;

function syncTokenIsStale(
	state: PeopleState | undefined,
	now: () => number,
): boolean {
	if (!(state?.sync_token && state.synced_at)) {
		return false;
	}
	const syncedAtMs = Date.parse(state.synced_at);
	if (Number.isNaN(syncedAtMs)) {
		return false;
	}
	return now() - syncedAtMs >= SYNC_TOKEN_MAX_AGE_MS;
}

interface PeopleClientLike {
	listConnectionsPage: (options: {
		pageToken?: string;
		syncToken?: string;
	}) => Promise<ConnectionsPage>;
	listContactGroups: () => Promise<ContactGroup[]>;
}

interface SyncPeopleResult {
	/** People this run actually enumerated from the API, counted at the page
	 *  loop — the only site that sees the source boundary. */
	readonly considered: number;
	/** The subset of `considered` this run accounted for: emitted, or
	 *  deliberately suppressed as unchanged. A person whose record the shape
	 *  check would reject is NOT counted, so a schema drift that silently
	 *  drops contacts reads as a shortfall instead of a full green run. */
	readonly covered: number;
	readonly fullResync: boolean;
	readonly nextSyncToken: string | null;
	readonly truncated: boolean;
	/** The page token to resume from when the walk was truncated. */
	readonly resumePageToken: string | null;
	/** Whether this walk continued a saved walk from an earlier run. */
	readonly resumed: boolean;
	/** Every contact this walk has enumerated, across all its segments. */
	readonly seenIds: readonly string[];
	/** Prior fingerprints of people the runtime withheld this run, keyed by
	 *  record id. Merged back after pruning so a withheld person is not
	 *  pruned as if they had vanished. */
	readonly withheldFingerprints: ReadonlyMap<string, string>;
}

async function syncPeoplePages(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly resume?: PeopleWalkResume | undefined;
	readonly maxPages: number;
	readonly syncToken: string | undefined;
}): Promise<SyncPeopleResult> {
	const { client, ctx, cursor, maxPages, resume, syncToken } = args;
	let pageToken: string | undefined;
	let nextSyncToken: string | null = null;
	let considered = 0;
	let covered = 0;
	const withheldFingerprints = new Map<string, string>();
	pageToken = resume?.page_token;
	const seenIds = new Set<string>(resume?.seen_ids ?? []);
	const walk = await walkPagesWithCeiling({
		maxPages,
		fetchPage: async (pageNumber) => {
			const page = await httpGovernor.request(
				() =>
					client.listConnectionsPage({
						...(syncToken ? { syncToken } : {}),
						...(pageToken ? { pageToken } : {}),
					}),
				(value) => ({ status: 200, value }),
			);
			await ctx.progress(
				`Fetched Google Contacts connections page ${String(pageNumber)}`,
				{
					stream: "people",
					count: page.value.people.length,
				},
			);
			for (const person of page.value.people) {
				seenIds.add(person.resourceName);
				const record = personRecord(person);
				considered += 1;
				// The runtime drops a record that fails its shape check (it emits a
				// SKIP_RESULT instead of a RECORD), so asking the same validator here
				// is what separates "accounted for" from "weighed and dropped".
				// Without this the two counts could never diverge and the stream would
				// report 100% coverage even while every contact was being rejected.
				if (validateRecord("people", record).ok) {
					covered += 1;
				}
				// The runtime withholds a person the grant leaves out. Hand
				// them over without fingerprinting them, or a later sync
				// that includes them would skip them as already sent. Note
				// the sync token still advances past them: this connector
				// has no signal that a later request is wider, so a withheld
				// person only arrives when a full resync next reads them
				// (the proactive stale-token resync or a 410 expiry).
				const selected = ctx.isRecordSelected?.("people", record) ?? true;
				if (!selected) {
					const prior = cursor.priorFingerprint(person.resourceName);
					if (prior !== undefined) {
						withheldFingerprints.set(person.resourceName, prior);
					}
				}
				if (!selected || cursor.shouldEmit(record)) {
					await ctx.emitRecord("people", record);
				}
			}
			pageToken = page.value.nextPageToken ?? undefined;
			nextSyncToken = page.value.nextSyncToken ?? nextSyncToken;
			return Boolean(pageToken);
		},
	});
	return {
		fullResync: !(syncToken || walk.truncated),
		nextSyncToken: walk.truncated ? (syncToken ?? null) : nextSyncToken,
		considered: considered + (walk.truncated ? 1 : 0),
		covered,
		truncated: walk.truncated,
		resumePageToken: walk.truncated ? (pageToken ?? null) : null,
		resumed: Boolean(resume),
		seenIds: [...seenIds],
		withheldFingerprints,
	};
}

async function syncPeopleWithFallback(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly priorState: PeopleState | undefined;
	readonly now: () => number;
}): Promise<SyncPeopleResult> {
	const { client, ctx, cursor, maxPages, priorState, now } = args;
	const tokenIsStale = syncTokenIsStale(priorState, now);
	const syncToken = tokenIsStale ? undefined : priorState?.sync_token;
	if (tokenIsStale) {
		connectorDiagnostic("google_contacts", "sync_token_stale", {
			action: "full_resync",
			stream: "people",
			token_validity_days: 7,
			proactive_threshold_days: SYNC_TOKEN_MAX_AGE_MS / (24 * 60 * 60 * 1000),
		});
		await ctx.progress(
			"Refreshing all Google Contacts (the saved sync point is too old)",
			{
				stream: "people",
			},
		);
	}
	// Resume only the exact walk the saved page token belongs to: same
	// request identity and same sync token it was started with. A stale or
	// expired sync token therefore discards the saved page token too, and
	// the walk restarts honestly from the beginning.
	const savedResume = priorState?.walk_resume;
	const resume =
		savedResume?.page_token &&
		savedResume.request_identity === CONNECTIONS_REQUEST_IDENTITY &&
		(savedResume.sync_token ?? undefined) === syncToken
			? savedResume
			: undefined;
	if (resume) {
		await ctx.progress(
			"Continuing your Google Contacts where the last run left off.",
			{ stream: "people" },
		);
	}
	try {
		return await syncPeoplePages({
			client,
			ctx,
			cursor,
			maxPages,
			resume,
			syncToken,
		});
	} catch (error) {
		if (resume && isStalePageToken(error)) {
			// Google rejected the saved page token: restart the same walk once
			// without it. Contacts already emitted are fingerprint-suppressed
			// on the restart, and its seen set starts fresh, so pruning still
			// waits for one complete walk.
			connectorDiagnostic("google_contacts", "page_token_rejected", {
				action: "restart_walk",
				stream: "people",
			});
			await ctx.progress(
				"Starting your Google Contacts again from the beginning.",
				{ stream: "people" },
			);
			try {
				return await syncPeoplePages({
					client,
					ctx,
					cursor,
					maxPages,
					syncToken,
				});
			} catch (restartError) {
				if (!(syncToken && isSyncTokenExpired(restartError))) {
					throw restartError;
				}
				// The sync token itself expired: fall through to the full resync.
			}
		} else if (!isSyncTokenExpired(error)) {
			throw error;
		}
		connectorDiagnostic("google_contacts", "sync_token_rejected", {
			action: "full_resync",
			http_status: 410,
			stream: "people",
		});
		await ctx.progress(
			"Refreshing all Google Contacts (the saved sync point expired)",
			{
				stream: "people",
			},
		);
		return await syncPeoplePages({
			client,
			ctx,
			cursor,
			maxPages,
			syncToken: undefined,
		});
	}
}

interface ContactsCollectOptions {
	readonly clientFactory?: (accessToken: string) => PeopleClientLike;
	readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
	readonly getAccessToken?: () => Promise<GoogleAccessToken>;
	/** Test seam: lowers the page ceiling so truncation is reachable without
	 *  standing up {@link MAX_PAGES} pages of fixtures. */
	readonly maxPages?: number;
	readonly now?: () => number;
}

export async function collectGoogleContacts(
	ctx: CollectContext,
	options: ContactsCollectOptions = {},
): Promise<void> {
	const env = options.env ?? process.env;
	const maxPages = options.maxPages ?? MAX_PAGES;
	const now = options.now ?? Date.now;
	const getAccessToken =
		options.getAccessToken ??
		(async (): Promise<GoogleAccessToken> => {
			const credentials = resolveGoogleOAuthCredentials(
				env,
				REFRESH_TOKEN_ENV_VAR,
			);
			try {
				return await refreshGoogleAccessToken(credentials);
			} catch (error) {
				if (isGoogleOAuthGrantInvalid(error)) {
					throw new Error("google_contacts_auth_failed", { cause: error });
				}
				throw error;
			}
		});

	const wantsPeople = ctx.requested.has("people");
	const wantsGroups = ctx.requested.has("contact_groups");
	if (!(wantsPeople || wantsGroups)) {
		await ctx.progress("No Google Contacts streams requested", {
			stream: "people",
		});
		return;
	}

	const { accessToken } = await getAccessToken();
	const client = options.clientFactory
		? options.clientFactory(accessToken)
		: new GooglePeopleClient({ accessToken });
	const state = (ctx.state as GoogleContactsState) ?? {};

	let groups: ContactGroup[] | undefined;
	if (wantsGroups) {
		try {
			groups = (
				await httpGovernor.request(
					() => client.listContactGroups(),
					(value) => ({ status: 200, value }),
				)
			).value;
		} catch (error) {
			const cause =
				error instanceof Error && "originalCause" in error
					? error.originalCause
					: error;
			// Do not hide account-wide auth or quota failures, or an unknown error.
			const endpointFailed =
				cause instanceof SyntaxError ||
				(cause instanceof PeopleApiError &&
					cause.status >= 500 &&
					cause.status < 600);
			if (!wantsPeople || !endpointFailed) {
				throw error;
			}
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: "contact_groups",
				reason: "contact_groups_fetch_incomplete",
				message:
					"Google Contacts groups could not be read. Your contacts can still be collected.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
	}
	if (groups !== undefined) {
		const groupsCursor = openFingerprintCursor(state.contact_groups);
		const withheldGroups: Record<string, string> = {};
		for (const group of groups) {
			const record = contactGroupRecord(group);
			// A withheld group is handed over without a new fingerprint and
			// keeps any older one, as for people below.
			const selected =
				ctx.isRecordSelected?.("contact_groups", record) ?? true;
			if (!selected) {
				const prior = groupsCursor.priorFingerprint(group.resourceName);
				if (prior !== undefined) {
					withheldGroups[group.resourceName] = prior;
				}
			}
			if (!selected || groupsCursor.shouldEmit(record)) {
				await ctx.emitRecord("contact_groups", record);
			}
		}
		groupsCursor.dropUnseenIds();
		await ctx.emit({
			type: "STATE",
			stream: "contact_groups",
			cursor: {
				fingerprints: { ...groupsCursor.toState(), ...withheldGroups },
			},
		});
	}

	if (!wantsPeople) {
		return;
	}

	const peopleCursor = openFingerprintCursor(state.people, {
		excludeFromFingerprint: [...PERSON_FINGERPRINT_EXCLUDE],
	});
	const result = await syncPeopleWithFallback({
		client,
		ctx,
		cursor: peopleCursor,
		maxPages,
		priorState: state.people,
		now,
	});
	// A syncToken response is a PARTIAL delta; only a full resync (no
	// syncToken, or the fallback path) may prune stale fingerprints — matching
	// the Calendar connector's identical rule.
	// A resumed full walk enumerated its earlier segments in previous runs,
	// so pruning covers the union of every segment’s seen ids; a partial
	// (truncated or incremental) walk never prunes.
	if (result.fullResync && !result.resumed) {
		peopleCursor.dropUnseenIds();
	}
	const walkSeenIds = new Set(result.seenIds);
	const peopleFingerprints = {
		...(result.fullResync && result.resumed
			? Object.fromEntries(
					Object.entries(peopleCursor.toState()).filter(([id]) =>
						walkSeenIds.has(id),
					),
				)
			: peopleCursor.toState()),
		// A person the runtime withheld keeps any older fingerprint: pruning
		// it would re-send an already-delivered person once included again.
		...Object.fromEntries(result.withheldFingerprints),
	};
	if (result.truncated) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "people",
			reason: "older_pages_deferred_page_budget",
			// The ceiling reported here is the one actually enforced, not the module
			// default — otherwise a lowered cap would disclose a limit the walk
			// never applied.
			message:
				"Some of your Google Contacts are still waiting to be read and will be picked up on the next run.",
			diagnostics: { page_limit: maxPages, unread_pages: 1 },
		});
	}
	const nextPeopleState: PeopleState = {
		...(result.nextSyncToken
			? {
					sync_token: result.nextSyncToken,
					// A capped walk retained the input token; its age has not changed.
					...(result.truncated
						? state.people?.synced_at === undefined
							? {}
							: { synced_at: state.people.synced_at }
						: { synced_at: new Date(now()).toISOString() }),
				}
			: {}),
		fingerprints: peopleFingerprints,
		// Persist where a truncated walk stopped so the next run resumes it;
		// the sync token above only advances on the terminal page, and a
		// completed walk carries no resume state.
		...(result.truncated && result.resumePageToken
			? {
					walk_resume: {
						page_token: result.resumePageToken,
						request_identity: CONNECTIONS_REQUEST_IDENTITY,
						seen_ids: result.seenIds,
						...(result.nextSyncToken
							? { sync_token: result.nextSyncToken }
							: {}),
					},
				}
			: {}),
	};
	await ctx.emit({ type: "STATE", stream: "people", cursor: nextPeopleState });

	// Counted at the page loop, not from the cursor. `peopleCursor.size()` is
	// the carry-forward map — it is seeded from prior state, so on a syncToken
	// delta run it includes every contact this run never even looked at, and
	// using it for both counts made coverage report 100% by construction.
	// `covered` omits any person the shape check would reject, so a drop shows
	// up as a shortfall rather than a silent green.
	await emitDetailCoverage(ctx, {
		stream: "people",
		stateStream: "people",
		requiredKeys: [],
		hydratedKeys: [],
		considered: result.considered,
		covered: result.covered,
	});
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "google_contacts",
		validateRecord,
		retryablePattern:
			/429|5\d\d|timeout|temporar|rate|unavailable|google_people_api_error/i,
		isTombstone: (stream, data) => stream === "people" && data.deleted === true,
		auth: {
			kind: "env",
			required: [
				"GOOGLE_OAUTH_CLIENT_ID",
				"GOOGLE_OAUTH_CLIENT_SECRET",
				REFRESH_TOKEN_ENV_VAR,
			],
		},
		collect: (ctx) => collectGoogleContacts(ctx),
	});
}
