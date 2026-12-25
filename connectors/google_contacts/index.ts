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
 *     people: {
 *       sync_token?: string, synced_at?: string,
 *       read_under?: "everything" | sha1 of the limits (see PeopleState),
 *       refused?: resourceName[],
 *       fingerprints: { [resourceName]: sha1 }
 *     },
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
	type NormalizeTerminalError,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	isGoogleOAuthGrantInvalid,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { walkPagesWithCeiling } from "../../packages/polyfill-connectors/src/page-ceiling.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";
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

export const normalizeGoogleContactsTerminalError: NormalizeTerminalError =
	plainStops("google_contacts", [
		{
			hint: "refresh_credentials",
			match: /\bgoogle_contacts_scope_missing\b/,
			retryable: false,
			sentence:
				"DataConnect may not read your Google Contacts, so sign in again and allow it.",
		},
	]);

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
	/**
	 * What the token's reads left out: nothing, or what these limits (start
	 * date, end date, chosen contacts) leave out. Under the same limits the
	 * token is as good as one for everything. Absent on a token from an older
	 * version, which did not note it.
	 */
	readonly read_under?: string;
	/**
	 * Contacts whose data did not have the expected shape. They do not hold the
	 * token back. Each comes again when it changes at Google, and at the latest
	 * with the full read that the token's age forces every six days.
	 */
	readonly refused?: readonly string[];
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

/** Nothing was left out, so the token is good under any limits. */
const EVERYTHING = "everything";

/** One text for the limits of this sync, the same for the same limits. */
function limitsOf(ctx: CollectContext): string {
	const scope = ctx.requested.get("people");
	return recordFingerprint({
		since: scope?.time_range?.since ?? null,
		until: scope?.time_range?.until ?? null,
		resources: scope?.resources?.map(String).sort() ?? null,
	});
}

interface PeopleClientLike {
	listConnectionsPage: (options: {
		pageToken?: string;
		syncToken?: string;
	}) => Promise<ConnectionsPage>;
	listContactGroups: () => Promise<ContactGroup[]>;
}

interface SyncPeopleResult {
	/** People this run accounted for: emitted, unchanged, or left out by the
	 *  limits. A refused contact is NOT counted, so a schema drift reads as a
	 *  shortfall instead of a full green run. */
	readonly covered: number;
	readonly fullResync: boolean;
	readonly nextSyncToken: string | null;
	readonly truncated: boolean;
	/** The limits of this sync left out at least one contact. */
	readonly leftOut: boolean;
}

async function syncPeoplePages(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	/** Contacts still owed because their shape was refused; kept up to date. */
	readonly refused: Set<string>;
	readonly syncToken: string | undefined;
	/** Hand on only deletions: a full read of the rest follows. */
	readonly deletionsOnly?: boolean;
}): Promise<SyncPeopleResult> {
	const { client, ctx, cursor, maxPages, refused, syncToken } = args;
	let pageToken: string | undefined;
	let nextSyncToken: string | null = null;
	const refusedNow = new Set<string>();
	let covered = 0;
	let leftOut = false;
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
				if (args.deletionsOnly && !person.deleted) continue;
				const record = personRecord(person);
				if (ctx.isRecordSelected?.("people", record) === false) {
					// Nothing is owed here: the limits leave this contact out.
					leftOut = true;
					covered += 1;
					refused.delete(person.resourceName);
					await ctx.emitRecord("people", record);
					continue;
				}
				// The runtime answers a refused shape with a plain skip, and the host
				// then drops the token of the whole list. So a refused contact is
				// noted here and never handed on. It stays uncovered in the counts,
				// or a schema drift would read as a full green run.
				if (!person.deleted && !validateRecord("people", record).ok) {
					refused.add(person.resourceName);
					refusedNow.add(person.resourceName);
					continue;
				}
				covered += 1;
				refused.delete(person.resourceName);
				if (cursor.shouldEmit(record)) {
					await ctx.emitRecord("people", record);
				}
			}
			pageToken = page.value.nextPageToken ?? undefined;
			nextSyncToken = page.value.nextSyncToken ?? nextSyncToken;
			return Boolean(pageToken);
		},
	});
	const fullResync = !(syncToken || walk.truncated);
	if (fullResync) {
		// Everything was read, so an owed contact that did not come is gone.
		for (const id of refused) if (!refusedNow.has(id)) refused.delete(id);
	}
	return {
		fullResync,
		nextSyncToken: walk.truncated ? (syncToken ?? null) : nextSyncToken,
		covered,
		truncated: walk.truncated,
		leftOut,
	};
}

async function syncPeopleWithFallback(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly priorState: PeopleState | undefined;
	readonly refused: Set<string>;
	readonly now: () => number;
}): Promise<SyncPeopleResult> {
	const { client, ctx, cursor, maxPages, priorState, refused, now } = args;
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
	// Under other limits than the token's, contacts it left out may be due now.
	// Only a full read finds them, and only the token reports deletions.
	const limitsChanged =
		syncToken !== undefined &&
		priorState?.read_under !== EVERYTHING &&
		priorState?.read_under !== limitsOf(ctx);
	try {
		const changes = await syncPeoplePages({
			client,
			ctx,
			cursor,
			maxPages,
			refused,
			syncToken,
			deletionsOnly: limitsChanged,
		});
		if (!limitsChanged || changes.truncated) return changes;
	} catch (error) {
		if (!isSyncTokenExpired(error)) {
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
	}
	return await syncPeoplePages({
		client,
		ctx,
		cursor,
		maxPages,
		refused,
		syncToken: undefined,
	});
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
			if (!endpointFailed || (!wantsPeople && !(cause instanceof SyntaxError))) {
				throw error;
			}
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: "contact_groups",
				reason: "contact_groups_fetch_incomplete",
				message:
					"Google Contacts groups could not be read. Saved groups stay unchanged.",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
		}
	}
	if (groups !== undefined) {
		const groupsCursor = openFingerprintCursor(state.contact_groups, {
			isRecordSelected: (record) =>
				ctx.isRecordSelected?.("contact_groups", record) ?? true,
		});
		for (const group of groups) {
			const record = contactGroupRecord(group);
			// A refused group is not noted as sent, or it would never arrive once repaired.
			const valid = validateRecord("contact_groups", record).ok;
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
	}

	if (!wantsPeople) {
		return;
	}

	const peopleCursor = openFingerprintCursor(state.people, {
		excludeFromFingerprint: [...PERSON_FINGERPRINT_EXCLUDE],
		isRecordSelected: (record) =>
			ctx.isRecordSelected?.("people", record) ?? true,
	});
	const refused = new Set(state.people?.refused);
	const result = await syncPeopleWithFallback({
		client,
		ctx,
		cursor: peopleCursor,
		maxPages,
		priorState: state.people,
		refused,
		now,
	});
	// A syncToken response is a PARTIAL delta; only a full resync (no
	// syncToken, or the fallback path) may prune stale fingerprints — matching
	// the Calendar connector's identical rule.
	if (result.fullResync) {
		peopleCursor.dropUnseenIds();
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
	if (refused.size > 0) {
		await ctx.progress(
			refused.size === 1
				? "1 Google contact had data in an unexpected form and was not copied. A later sync tries it again."
				: `${String(refused.size)} Google contacts had data in an unexpected form and were not copied. A later sync tries them again.`,
			{ stream: "people" },
		);
	}
	const prior = state.people;
	// A walk cut off at the page limit keeps the token it started from.
	const token = result.truncated
		? {
				sync_token: prior?.sync_token,
				synced_at: prior?.synced_at,
				read_under: prior?.read_under,
			}
		: {
				sync_token: result.nextSyncToken ?? undefined,
				// Incremental tokens do not renew the age of the full sync.
				synced_at: result.fullResync
					? new Date(now()).toISOString()
					: prior?.synced_at,
				read_under:
					result.leftOut ||
					!(result.fullResync || prior?.read_under === EVERYTHING)
						? limitsOf(ctx)
						: EVERYTHING,
			};
	const nextPeopleState: PeopleState = {
		...(token.sync_token
			? {
					sync_token: token.sync_token,
					...(token.synced_at ? { synced_at: token.synced_at } : {}),
					...(token.read_under ? { read_under: token.read_under } : {}),
				}
			: {}),
		...(refused.size > 0 ? { refused: [...refused] } : {}),
		fingerprints: peopleCursor.toState(),
	};
	await ctx.emit({ type: "STATE", stream: "people", cursor: nextPeopleState });

	// Counted at the page loop, not from the cursor: the cursor also holds
	// contacts that a token sync never looked at, so it would always report 100%.
	// Contacts still owed and pages not read are the shortfall.
	await emitDetailCoverage(ctx, {
		stream: "people",
		stateStream: "people",
		requiredKeys: [],
		hydratedKeys: [],
		considered: result.covered + refused.size + (result.truncated ? 1 : 0),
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
		normalizeTerminalError: normalizeGoogleContactsTerminalError,
	});
}
