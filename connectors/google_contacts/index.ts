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
 *     people: { sync_token?: string, synced_at?: string, continuation?: { page_token, pending_prune? }, fingerprints: { [resourceName]: sha1 } },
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

/** The HTTP governor wraps the provider error in RetryExhaustedError. */
function providerCause(error: unknown): unknown {
	return error instanceof Error && "originalCause" in error
		? error.originalCause
		: error;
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
	readonly continuation?: {
		readonly page_token: string;
		/** Prior fingerprint IDs not yet seen in this full listing. */
		readonly pending_prune?: readonly string[];
	};
	readonly fingerprints?: Record<string, string>;
	readonly sync_token?: string;
	readonly synced_at?: string;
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
	readonly nextPageToken: string | null;
	readonly nextSyncToken: string | null;
	readonly pendingPrune: ReadonlySet<string> | undefined;
	readonly truncated: boolean;
}

async function syncPeoplePages(args: {
	readonly continuation?: PeopleState["continuation"];
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly syncToken: string | undefined;
}): Promise<SyncPeopleResult> {
	const { client, continuation, ctx, cursor, maxPages, syncToken } = args;
	const pageToken = continuation?.page_token;
	let pendingPrune = syncToken
		? undefined
		: new Set(continuation?.pending_prune ?? Object.keys(cursor.toState()));
	let nextPageToken = pageToken ?? null;
	let nextSyncToken: string | null = null;
	const readPage = (continuationToken: string | null) =>
		httpGovernor.request(
			() =>
				client.listConnectionsPage({
					...(syncToken ? { syncToken } : {}),
					...(continuationToken ? { pageToken: continuationToken } : {}),
				}),
			(value) => ({ status: 200, value }),
		);
	let considered = 0;
	let covered = 0;
	const { truncated } = await walkPagesWithCeiling({
		maxPages,
		fetchPage: async (pageNumber) => {
			const page = await readPage(nextPageToken).catch((error: unknown) => {
				const cause = providerCause(error);
				if (
					pageNumber !== 1 ||
					!pageToken ||
					!(cause instanceof PeopleApiError && cause.status === 400)
				) {
					throw error;
				}
				// Retry a rejected saved page token once from the start of the same query.
				if (pendingPrune) pendingPrune = new Set(Object.keys(cursor.toState()));
				return readPage(null);
			});
			await ctx.progress(
				`Fetched Google Contacts connections page ${String(pageNumber)}`,
				{
					stream: "people",
					count: page.value.people.length,
				},
			);
			for (const person of page.value.people) {
				pendingPrune?.delete(person.resourceName);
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
				if (cursor.shouldEmit(record)) {
					await ctx.emitRecord("people", record);
				}
			}
			nextPageToken = page.value.nextPageToken;
			nextSyncToken = page.value.nextSyncToken;
			return Boolean(nextPageToken);
		},
	});
	return {
		nextPageToken,
		nextSyncToken: truncated ? (syncToken ?? null) : nextSyncToken,
		pendingPrune,
		considered: considered + (truncated ? 1 : 0),
		covered,
		truncated,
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
	try {
		return await syncPeoplePages({
			client,
			ctx,
			cursor,
			maxPages,
			syncToken,
			continuation: tokenIsStale ? undefined : priorState?.continuation,
		});
	} catch (error) {
		if (!(providerCause(error) instanceof PeopleSyncTokenExpiredError)) {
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

	if (wantsGroups) {
		const groups = await httpGovernor.request(
			() => client.listContactGroups(),
			(value) => ({ status: 200, value }),
		);
		const groupsCursor = openFingerprintCursor(state.contact_groups);
		let covered = 0;
		for (const group of groups.value) {
			const record = contactGroupRecord(group);
			const valid = validateRecord("contact_groups", record).ok;
			if (valid) covered += 1;
			if (!valid || groupsCursor.shouldEmit(record)) {
				await ctx.emitRecord("contact_groups", record);
			}
		}
		groupsCursor.dropUnseenIds();
		await ctx.emit({
			type: "STATE",
			stream: "contact_groups",
			cursor: { fingerprints: groupsCursor.toState() },
		});
		await emitDetailCoverage(ctx, {
			stream: "contact_groups",
			stateStream: "contact_groups",
			requiredKeys: [],
			hydratedKeys: [],
			considered: groups.value.length,
			covered,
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
		priorState:
			ctx.collectionMode === "full_refresh" ? undefined : state.people,
		now,
	});
	const fingerprints = peopleCursor.toState();
	if (!result.truncated && result.pendingPrune) {
		for (const id of result.pendingPrune) delete fingerprints[id];
	}
	if (result.truncated) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "people",
			reason: "older_pages_deferred_page_budget",
			// The ceiling reported here is the one actually enforced, not the module
			// default — otherwise a lowered cap would disclose a limit the walk
			// never applied.
			message: `Google Contacts stopped at the ${String(maxPages)}-page limit with more people listed`,
			diagnostics: { page_limit: maxPages, unread_pages: 1 },
		});
	}
	// Reusing the input token never renews its age, including on a terminal delta.
	const token = result.nextSyncToken;
	let syncedAt = state.people?.synced_at;
	if (token && (result.pendingPrune || token !== state.people?.sync_token)) {
		syncedAt = new Date(now()).toISOString();
	}
	const nextPeopleState: PeopleState = {
		...(token ? { sync_token: token } : {}),
		...(token && syncedAt !== undefined ? { synced_at: syncedAt } : {}),
		...(result.nextPageToken
			? {
					continuation: {
						page_token: result.nextPageToken,
						...(result.pendingPrune
							? { pending_prune: [...result.pendingPrune] }
							: {}),
					},
				}
			: {}),
		fingerprints,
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
