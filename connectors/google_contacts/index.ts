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
 * days after the full sync that produced them. A full sync never names a
 * deleted contact, so from the sixth day on this connector reads everything
 * again, which starts a new seven days, and then takes the deletions with the
 * old token. In this order a contact deleted between the two reads goes too.
 * If Google no longer accepts the token (`EXPIRED_SYNC_TOKEN`, HTTP 410, or any
 * HTTP 400 for a token of six days), it reads everything, and what the whole list
 * does not name any more was deleted.
 *
 * All of that holds only inside one account. `people/me` names it, and the saved
 * place keeps a one-way mark of it. With another mark, or none, the old place is
 * not used, and nothing that it names is deleted.
 *
 * State shape:
 *   {
 *     people: {
 *       sync_token?: string, synced_at?: string,
 *       fingerprints: { [resourceName]: sha1 },
 *       place: what the token's reads left out, and the contacts that could not
 *         be read (keep-the-place.ts)
 *     },
 *     contact_groups: { fingerprints: { [resourceName]: sha1 } }
 *   }
 *
 * Auth: GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (shared Google app
 * registration) + GOOGLE_CONTACTS_REFRESH_TOKEN (this connector's own consent
 * grant, distinct from Calendar's).
 */

import { createHash } from "node:crypto";
import { isMainModule } from "@pdpp/connector-protocol";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	type CollectContext,
	type NormalizeTerminalError,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import {
	type GoogleAccessToken,
	googleTokenRefreshFailure,
	refreshGoogleAccessToken,
	resolveGoogleOAuthCredentials,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import {
	openPlace,
	type PlacePart,
} from "../../packages/polyfill-connectors/src/keep-the-place.ts";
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
		{
			hint: "refresh_credentials",
			match: /\bgoogle_contacts_auth_failed\b/i,
			retryable: false,
			sentence: "Your Google Contacts sign-in has expired, so sign in again.",
		},
		{
			hint: "not_retriable",
			match: /google_contacts_oauth_client_rejected/i,
			retryable: false,
			sentence:
				"Google did not accept this connector's app settings, so its setup needs fixing.",
		},
		{
			hint: "retry_by_runtime",
			match: /google_contacts_token_unavailable/i,
			retryable: true,
			sentence:
				"Google could not be reached to renew your sign-in, so this run will be tried again.",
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
function causeOf(error: unknown): unknown {
	return error instanceof Error && "originalCause" in error
		? error.originalCause
		: error;
}

/** Google answers an old token with 410, or with a 400 that does not say why. */
function isSyncTokenRefused(error: unknown, isOld: boolean): boolean {
	const cause = causeOf(error);
	return (
		cause instanceof PeopleSyncTokenExpiredError ||
		(isOld && cause instanceof PeopleApiError && cause.status === 400)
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
	/** `accountMark` of the account that all of this was read from. */
	readonly account?: string;
	readonly fingerprints?: Record<string, string>;
	/** What keep-the-place.ts notes. */
	readonly place?: unknown;
	readonly sync_token?: string;
	readonly synced_at?: string;
}

export interface GoogleContactsState {
	readonly contact_groups?: { fingerprints?: Record<string, string> };
	readonly people?: PeopleState;
}

function displayName(person: Person): string | null {
	return (
		person.names.find((name) => name.primary === true)?.displayName ??
		person.names[0]?.displayName ??
		null
	);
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

/** A contact that Google does not list any more. Only its id is still known. */
const deletedPersonRecord = (resourceName: string): RecordData =>
	personRecord({
		addresses: [],
		biography: null,
		birthday: null,
		deleted: true,
		emailAddresses: [],
		events: [],
		imClients: [],
		memberships: [],
		names: [],
		nickname: null,
		organizations: [],
		phoneNumbers: [],
		photoUrl: null,
		resourceName,
		updated: null,
		urls: [],
	});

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
	readAccountId: () => Promise<string>;
	listConnectionsPage: (options: {
		pageToken?: string;
		syncToken?: string;
	}) => Promise<ConnectionsPage>;
	listContactGroups: () => Promise<ContactGroup[]>;
}

interface PeopleRead {
	/** The token for the changes after this read. */
	readonly token: string | undefined;
	/** Contacts sent or deleted. */
	readonly changed: number;
	/** At least one contact came in a form that could be read. */
	readonly readable: boolean;
	/** The read stopped at the page limit. */
	readonly truncated: boolean;
	/**
	 * Google puts the next sync token on the last page only. A list that ends
	 * without it can lack contacts, so it is no proof that any were deleted.
	 */
	readonly complete: boolean;
}

/** A one-way mark of the account. Google's id itself is not saved. */
export const accountMark = (id: string): string =>
	createHash("sha256").update(`google_contacts:${id}`).digest("hex");

/** Undefined when Google does not name the account. */
async function readAccount(
	client: PeopleClientLike,
): Promise<string | undefined> {
	try {
		const { value } = await httpGovernor.request(
			() => client.readAccountId(),
			(id) => ({ status: 200, value: id }),
		);
		return accountMark(value);
	} catch {
		connectorDiagnostic("google_contacts", "account_not_named", {
			stream: "people",
		});
		return undefined;
	}
}

/**
 * The same sync as if nothing was saved before. With `keep` the saved place also
 * stays as it is: what this sync reads can be another account's.
 */
const withoutPlace = (ctx: CollectContext, keep: boolean): CollectContext => ({
	...ctx,
	emit: async (message) => {
		if (keep && message.type === "STATE" && message.stream === "people") return;
		await ctx.emit(message);
	},
	state: { ...ctx.state, people: undefined },
});

/** Everything, or with a token only what changed since it. */
async function readPeople(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly cursor: FingerprintCursor;
	readonly maxPages: number;
	readonly part: PlacePart;
	/** Every contact that Google named in this sync, deleted or not. */
	readonly seen: Set<string>;
	readonly syncToken?: string | undefined;
	/** Take only deletions: the rest was just read in full. */
	readonly deletionsOnly?: boolean;
}): Promise<PeopleRead> {
	const {
		client,
		ctx,
		cursor,
		deletionsOnly,
		maxPages,
		part,
		seen,
		syncToken,
	} = args;
	let pageToken: string | undefined;
	let token: string | undefined;
	let changed = 0;
	let readable = false;
	const { truncated } = await walkPagesWithCeiling({
		maxPages,
		fetchPage: async (pageNumber) => {
			const { value: page } = await httpGovernor.request(
				() =>
					client.listConnectionsPage({
						...(syncToken ? { syncToken } : {}),
						...(pageToken ? { pageToken } : {}),
					}),
				(value) => ({ status: 200, value }),
			);
			await ctx.progress(
				`Fetched Google Contacts connections page ${String(pageNumber)}`,
				{ stream: "people", count: page.people.length },
			);
			const people = page.people.filter(
				(person) => person.deleted || !deletionsOnly,
			);
			for (const person of people) {
				const record = personRecord(person);
				seen.add(person.resourceName);
				if (person.deleted) {
					// Noted as deleted, or the same contact, restored, looks sent.
					if (cursor.shouldEmit(record)) {
						part.remove(record);
						changed += 1;
					} else part.pass(person.resourceName, "known");
				} else {
					const taken = await part.take(record, (one) =>
						cursor.shouldEmit(one),
					);
					if (taken === "sent") changed += 1;
					if (taken !== "owed") readable = true;
				}
			}
			part.page(people.length);
			pageToken = page.nextPageToken ?? undefined;
			token = page.nextSyncToken ?? undefined;
			return Boolean(pageToken);
		},
	});
	const complete = !truncated && token !== undefined;
	return { changed, complete, readable, token, truncated };
}

async function collectPeople(args: {
	readonly client: PeopleClientLike;
	readonly ctx: CollectContext;
	readonly maxPages: number;
	readonly now: () => number;
}): Promise<void> {
	const { client, ctx, maxPages, now } = args;
	const account = await readAccount(client);
	const before = (ctx.state as GoogleContactsState | undefined)?.people;
	const isSame = account !== undefined && account === before?.account;
	if (before && !isSame)
		await ctx.progress(
			account === undefined
				? "Google did not say which account is signed in. All contacts are read, and none is deleted. The next sync compares them again."
				: before.account === undefined
					? "All contacts are read once, to note which Google account they belong to. None is deleted."
					: "Another Google account is signed in. All its contacts are read, and those saved from the earlier account stay.",
			{ stream: "people" },
		);
	// Another account's place, or one that does not say whose it is, is not used
	// at all: its token, its contacts and its waiting deletions say nothing about
	// this account. So nothing that it names can be deleted, now or later.
	const place = openPlace(
		isSame
			? ctx
			: withoutPlace(ctx, before !== undefined && account === undefined),
		{
			deferredReason: "google_contacts_read_deferred",
			names: { one: "Google contact", many: "Google contacts" },
			stream: "people",
			timeField: { field: "updated", format: "date-time" },
			unreadable: (message) =>
				ctx.emit({
					type: "SKIP_RESULT",
					stream: "people",
					reason: "shape_check_failed",
					message,
					recovery_hint: {
						action: "retry_on_connector_upgrade",
						retryable: false,
					},
				}),
			validate: validateRecord,
		},
	);
	const part = place.part();
	const saved = part.at as PeopleState | undefined;
	const cursor = openFingerprintCursor(saved, {
		collectionMode: ctx.collectionMode,
		excludeFromFingerprint: [...PERSON_FINGERPRINT_EXCLUDE],
	});
	const seen = new Set<string>();
	const read = { client, ctx, cursor, maxPages, part, seen };
	const isOld = syncTokenIsStale(saved, now);
	/** Null: Google does not accept the token any more. */
	const readChanges = async (
		deletionsOnly: boolean,
	): Promise<PeopleRead | null> => {
		if (!saved?.sync_token) return null;
		try {
			return await readPeople({
				...read,
				syncToken: saved.sync_token,
				deletionsOnly,
			});
		} catch (error) {
			if (!isSyncTokenRefused(error, isOld)) throw error;
			connectorDiagnostic("google_contacts", "sync_token_rejected", {
				action: "full_resync",
				stream: "people",
			});
			await ctx.progress(
				"Refreshing all Google Contacts (the saved sync point expired)",
				{ stream: "people" },
			);
			return null;
		}
	};

	if (isOld) {
		connectorDiagnostic("google_contacts", "sync_token_stale", {
			action: "full_resync",
			stream: "people",
			token_validity_days: 7,
			proactive_threshold_days: SYNC_TOKEN_MAX_AGE_MS / (24 * 60 * 60 * 1000),
		});
		await ctx.progress(
			"Refreshing all Google Contacts (the saved sync point is too old)",
			{ stream: "people" },
		);
	}
	const isDue = isOld || part.needsFullRead;
	let changes = isDue ? null : await readChanges(false);
	let everything: PeopleRead | null = null;
	let gone: string[] = [];
	if (!changes) {
		everything = await readPeople(read);
		// Nobody at all, or nobody readable, is no proof that all were deleted.
		const isProof = everything.complete && everything.readable;
		if (isProof) cursor.dropUnseenIds();
		// Not after a refused token: it would be refused again.
		if (isDue) changes = await readChanges(everything.complete);
		// Without the old token nothing else says that these were deleted.
		if (isProof)
			gone = Object.keys(saved?.fingerprints ?? {}).filter(
				(id) => !seen.has(id),
			);
		for (const id of gone) part.remove(deletedPersonRecord(id));
		part.page(gone.length);
	}
	const changed =
		(everything?.changed ?? 0) + (changes?.changed ?? 0) + gone.length;
	const truncated = Boolean(everything?.truncated || changes?.truncated);
	const incomplete = [everything, changes].some(
		(one) => one?.complete === false,
	);
	const isFull = everything !== null && !incomplete;
	const token = isFull
		? everything?.token
		: changes?.complete
			? changes.token
			: saved?.sync_token;
	// The tokens for changes do not renew the age of the full read.
	const syncedAt = isFull ? new Date(now()).toISOString() : saved?.synced_at;
	const at: PeopleState = {
		...(account ? { account } : {}),
		...(token
			? { sync_token: token, ...(syncedAt ? { synced_at: syncedAt } : {}) }
			: {}),
		fingerprints: cursor.toState(),
	};
	const result = { at, fresh: isFull, moved: changed > 0 };
	// The limit named here is the one in force, not the default.
	const message = truncated
		? `Google Contacts stopped at the ${String(maxPages)}-page limit with more people listed`
		: "Google Contacts ended the list too early. No contact was deleted because of that, and the next sync reads the list again.";
	part.done(
		incomplete
			? {
					...result,
					// Not "limit": the next sync reads the same pages again.
					end: "refused",
					why: {
						message,
						notice: () =>
							ctx.emit({
								type: "SKIP_RESULT",
								stream: "people",
								reason: truncated
									? "older_pages_deferred_page_budget"
									: "google_contacts_read_deferred",
								message,
								...(truncated && {
									diagnostics: { page_limit: maxPages, unread_pages: 1 },
								}),
							}),
					},
				}
			: { ...result, end: "whole" },
	);
	await place.close();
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
				throw googleTokenRefreshFailure("google_contacts", error);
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
			const cause = causeOf(error);
			// Do not hide account-wide auth or quota failures, or an unknown error.
			const endpointFailed =
				cause instanceof SyntaxError ||
				(cause instanceof PeopleApiError &&
					cause.status >= 500 &&
					cause.status < 600);
			if (
				!endpointFailed ||
				(!wantsPeople && !(cause instanceof SyntaxError))
			) {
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
			collectionMode: ctx.collectionMode,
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

	if (wantsPeople) await collectPeople({ client, ctx, maxPages, now });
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
