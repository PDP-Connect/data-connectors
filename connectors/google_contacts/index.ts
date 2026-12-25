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
 * defense-in-depth alongside the reactive expired-token handler (Calendar's
 * syncToken expiry is unconfirmed to have the same fixed window, so it relies
 * on 410 alone; Contacts' 7-day window is confirmed, so a proactive check is
 * warranted here) — mirroring YNAB's existing incremental-fallback shape.
 *
 * State shape:
 *   {
 *     people: { sync_token?: string, synced_at?: string, synced_since?: string, fingerprints: { [resourceName]: sha1 }, updated: { [resourceName]: time } },
 *     contact_groups: { fingerprints: { [resourceName]: sha1 } }
 *   }
 *
 * Google does not name what was deleted while a sync token was expired, and
 * never names a deleted contact group. The server keeps a row until it gets a
 * delete, so a complete listing deletes every stored row it does not show.
 *
 * A sync token brings only what changed, so contacts that an earlier limit
 * (`synced_since`) left out would never be listed again once the start date
 * moves back, nor would a contact DataConnect could not take. Both lead to a
 * complete listing.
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
import { recordFingerprint } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	isGoogleOAuthGrantInvalid,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import { google_contactsPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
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

export const normalizeGoogleContactsTerminalError = plainStops(
	"google_contacts",
	[
		{
			hint: "refresh_credentials",
			match: /\bgoogle_contacts_auth_failed\b/i,
			retryable: false,
			sentence: "Your Google Contacts sign-in has expired, so sign in again.",
		},
	],
);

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
	/** The time each stored contact was sent with. A delete under a time limit
	 *  must carry it. A position without it was read by a version that left out
	 *  birthdays, events, web addresses and chat names, so all contacts are read
	 *  once more. */
	readonly updated?: Record<string, string>;
	readonly sync_token?: string;
	readonly synced_at?: string;
	/** The start date this position was read under; absent without one. */
	readonly synced_since?: string;
	readonly walk_resume?: PeopleWalkResume;
}

/** Where a page-budget-truncated people walk stopped, persisted so the next
 * run continues the same walk instead of re-reading its first pages.
 * `sync_token` is the token the walk was started with (absent for a full
 * walk): the saved page token is only resumed for that same walk, and
 * `seen_ids` carries every contact the walk has enumerated so far so that
 * the deletes, when the walk finally completes, cover the whole walk. */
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

function personRecord(person: Person): RecordData & { id: string } {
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
		birthday: person.birthday,
		events: person.events.map((e) => ({ date: e.date, type: e.type })),
		urls: person.urls.map((u) => ({ type: u.type, value: u.value })),
		im_clients: person.imClients.map((i) => ({
			protocol: i.protocol,
			type: i.type,
			username: i.username,
		})),
		biography: person.biography,
		nickname: person.nickname,
		photo_url: person.photoUrl,
		contact_group_resource_names: person.memberships,
		updated: person.updated,
		source: "google_people_api",
	};
}

function contactGroupRecord(group: ContactGroup): RecordData & { id: string } {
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

/** The runtime sends these as deletes. */
export function isContactsTombstone(
	_stream: string,
	data: RecordData,
): boolean {
	return data.deleted === true;
}

/** One stream's stored rows: what this sync sends, deletes and saves. */
interface StoredRows {
	/** Delete a stored row. One outside today's time limit cannot be deleted
	 *  under it; it stays named here for the next complete listing. */
	readonly remove: (id: string) => Promise<void>;
	/** Delete every stored row a complete listing did not show. A listing that
	 *  shows none of the `own` rows an earlier sync stored is another account's
	 *  or empty: it deletes nothing, now or later. */
	readonly removeUnlisted: (listing: {
		readonly complete: boolean;
		readonly listed: ReadonlySet<string>;
		readonly own?: readonly string[];
	}) => Promise<void>;
	/** Send a record that is new or changed. False when DataConnect cannot take
	 *  it: the row stored before stays, and the caller counts it as missing. */
	readonly take: (record: RecordData & { id: string }) => Promise<boolean>;
	readonly toState: () => Required<
		Pick<PeopleState, "fingerprints" | "updated">
	>;
}

function openStoredRows(
	ctx: CollectContext,
	stream: "contact_groups" | "people",
	prior: Pick<PeopleState, "fingerprints" | "updated"> | undefined,
): StoredRows {
	const fingerprints = new Map(Object.entries(prior?.fingerprints ?? {}));
	const updated = new Map(Object.entries(prior?.updated ?? {}));
	const timeRange = ctx.requested.get(stream)?.time_range;
	const selected = (record: RecordData): boolean =>
		ctx.isRecordSelected?.(stream, record) ?? true;

	async function remove(id: string): Promise<void> {
		const row = { id, updated: updated.get(id) ?? null, deleted: true };
		if (timeRange && !(row.updated && selected(row))) {
			return;
		}
		fingerprints.delete(id);
		updated.delete(id);
		await ctx.emitRecord(stream, row);
	}

	return {
		remove,
		async removeUnlisted({ complete, listed, own = [...listed] }) {
			const sameAccount = own.some((id) => prior?.fingerprints?.[id]);
			for (const id of [...fingerprints.keys()]) {
				if (listed.has(id)) {
					continue;
				}
				if (!sameAccount) {
					fingerprints.delete(id);
					updated.delete(id);
				} else if (complete) {
					await remove(id);
				}
			}
		},
		async take(record) {
			const { id } = record;
			if (!selected(record)) {
				// The runtime withholds a contact the grant leaves out. Do not
				// fingerprint it, or a later sync that includes it would skip it as
				// already sent.
				await ctx.emitRecord(stream, record);
				return true;
			}
			// Not handed over: the skip the runtime would report makes the server
			// drop the position, and with it the rows later deletions are found by.
			const check = validateRecord(stream, record);
			if (!check.ok) {
				connectorDiagnostic("google_contacts", "record_refused", {
					stream,
					fields: check.issues.map((issue) => issue.path).join(","),
				});
				return false;
			}
			const fingerprint = recordFingerprint(record, PERSON_FINGERPRINT_EXCLUDE);
			if (fingerprints.get(id) === fingerprint) {
				return true;
			}
			await ctx.emitRecord(stream, record);
			fingerprints.set(id, fingerprint);
			if (typeof record.updated === "string") {
				updated.set(id, record.updated);
			}
			return true;
		},
		toState: () => ({
			fingerprints: Object.fromEntries(fingerprints),
			updated: Object.fromEntries(updated),
		}),
	};
}

/** Say how many rows of a stream were refused: a note and the coverage, not a
 *  skip, which would make the server drop the position. */
async function noteRefused(
	ctx: CollectContext,
	stream: "contact_groups" | "people",
	count: number,
): Promise<void> {
	if (count === 0) {
		return;
	}
	const noun = stream === "people" ? "contact" : "label";
	await ctx.progress(
		`${String(count)} ${count === 1 ? noun : `${noun}s`} could not be copied, because DataConnect can't take their details. The next sync tries again`,
		{ stream },
	);
}

/** True when this sync's `since` admits contacts the saved position's did not. */
function startsEarlier(
	since: string | undefined,
	syncedSince: string | undefined,
): boolean {
	return (
		syncedSince !== undefined &&
		(since === undefined || isOutsideTimeRange({ since: syncedSince }, since))
	);
}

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
	 *  check rejects is NOT counted, so a schema drift that silently
	 *  drops contacts reads as a shortfall instead of a full green run. */
	readonly covered: number;
	/** People whose record the shape check rejected. */
	readonly refused: number;
	readonly nextSyncToken: string | null;
	readonly truncated: boolean;
	/** The page token to resume from when the walk was truncated. */
	readonly resumePageToken: string | null;
	/** Every contact this walk has enumerated, across all its segments. */
	readonly seenIds: readonly string[];
}

async function syncPeoplePages(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly stored: StoredRows;
	readonly resume?: PeopleWalkResume | undefined;
	readonly maxPages: number;
	readonly syncToken: string | undefined;
}): Promise<SyncPeopleResult> {
	const { client, ctx, maxPages, resume, stored, syncToken } = args;
	let pageToken: string | undefined;
	let nextSyncToken: string | null = null;
	let considered = 0;
	let refused = 0;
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
				if (person.deleted) {
					await stored.remove(record.id);
				} else if (!(await stored.take(record))) {
					refused += 1;
				}
			}
			pageToken = page.value.nextPageToken ?? undefined;
			nextSyncToken = page.value.nextSyncToken ?? nextSyncToken;
			return Boolean(pageToken);
		},
	});
	// Google ends a complete listing with a sync token. An answer without one
	// does not show that the contacts it leaves out are gone.
	if (!syncToken && (nextSyncToken || seenIds.size > 0)) {
		await stored.removeUnlisted({
			complete: !walk.truncated && nextSyncToken !== null,
			listed: seenIds,
		});
	}
	return {
		nextSyncToken: walk.truncated ? (syncToken ?? null) : nextSyncToken,
		considered: considered + (walk.truncated ? 1 : 0),
		covered: considered - refused,
		refused,
		truncated: walk.truncated,
		resumePageToken: walk.truncated ? (pageToken ?? null) : null,
		seenIds: [...seenIds],
	};
}

async function syncPeopleWithFallback(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly stored: StoredRows;
	readonly maxPages: number;
	readonly priorState: PeopleState | undefined;
	readonly now: () => number;
}): Promise<SyncPeopleResult> {
	const { client, ctx, maxPages, now, stored } = args;
	const savedState = args.priorState?.updated ? args.priorState : undefined;
	const widened = startsEarlier(
		ctx.requested.get("people")?.time_range?.since,
		savedState?.synced_since,
	);
	if (widened) {
		await ctx.progress(
			"Reading all Google Contacts again (the start date moved back)",
			{ stream: "people" },
		);
	}
	// Neither the saved position nor a paused list has the contacts that the
	// later start date left out.
	const priorState = widened ? undefined : savedState;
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
			stored,
			maxPages,
			resume,
			syncToken,
		});
	} catch (error) {
		if (resume && isStalePageToken(error)) {
			// Google rejected the saved page token: restart the same walk once
			// without it. Contacts already emitted are fingerprint-suppressed
			// on the restart, and its seen set starts fresh, so deletes still
			// wait for one complete walk.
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
					stored,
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
			stored,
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
		const stored = openStoredRows(ctx, "contact_groups", state.contact_groups);
		let refused = 0;
		for (const group of groups) {
			if (!(await stored.take(contactGroupRecord(group)))) {
				refused += 1;
			}
		}
		await stored.removeUnlisted({
			complete: true,
			listed: new Set(groups.map((g) => g.resourceName)),
			// Google's built-in groups have the same names in every account.
			own: groups.filter((g) => !g.builtIn).map((g) => g.resourceName),
		});
		await ctx.emit({
			type: "STATE",
			stream: "contact_groups",
			cursor: { fingerprints: stored.toState().fingerprints },
		});
		await noteRefused(ctx, "contact_groups", refused);
		if (refused > 0) {
			await emitDetailCoverage(ctx, {
				stream: "contact_groups",
				stateStream: "contact_groups",
				requiredKeys: [],
				hydratedKeys: [],
				considered: groups.length,
				covered: groups.length - refused,
			});
		}
	}

	if (!wantsPeople) {
		return;
	}

	const storedPeople = openStoredRows(ctx, "people", state.people);
	const result = await syncPeopleWithFallback({
		client,
		ctx,
		stored: storedPeople,
		maxPages,
		priorState: state.people,
		now,
	});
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
	const since = ctx.requested.get("people")?.time_range?.since;
	const nextPeopleState: PeopleState = {
		...(since === undefined ? {} : { synced_since: since }),
		// Without a token the next sync lists everything, a refused contact too.
		...(result.nextSyncToken && (result.truncated || result.refused === 0)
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
		...storedPeople.toState(),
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
	await noteRefused(ctx, "people", result.refused);

	// Counted at the page loop, not from the stored rows: on a syncToken delta
	// run those include every contact this run never even looked at, and using
	// them for both counts made coverage report 100% by construction.
	// `covered` omits any person the shape check rejects, so a drop shows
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
		isTombstone: isContactsTombstone,
		normalizeTerminalError: normalizeGoogleContactsTerminalError,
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
