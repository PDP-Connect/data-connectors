// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Thin Google People API v1 client.
 *
 * Scope confirmed against the reconciliation report (§5): `people.connections.list`
 * (the current, live incremental mechanism — NOT the dead Contacts API v3's
 * `updated-min`) and `contactGroups.list`. Deletion is in-band:
 * `PersonMetadata.deleted === true` when the request carries a `syncToken`.
 * `nextSyncToken` expires 7 days after the full sync that produced it — the
 * connector (not this client) is responsible for treating an expired token as
 * a full-resync trigger, matching the report's explicit callout that this
 * constraint is easy to miss.
 *
 * Photo URLs are time-limited per the report — this client returns the URL
 * as-is; the connector must not persist it across runs as if durable.
 *
 * Docs: https://developers.google.com/people/api/rest/v1/people.connections/list
 *       https://developers.google.com/people/legacy/limits (no static quota table)
 */

const DEFAULT_BASE_URL = "https://people.googleapis.com/v1";
const CONNECTIONS_PAGE_SIZE = 1000;
const TRAILING_SLASHES = /\/+$/;
const PERSON_FIELDS =
	"names,emailAddresses,phoneNumbers,addresses,organizations,biographies,nicknames,birthdays,events,urls,imClients,memberships,photos,metadata";

export type PeopleFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface PeopleClientOptions {
	readonly accessToken: string;
	readonly baseUrl?: string;
	readonly fetch?: PeopleFetch;
}

export class PeopleApiError extends Error {
	readonly bodySnippet: string;
	readonly status: number;
	constructor(status: number, bodySnippet: string) {
		super(`google_people_api_error: ${status}`);
		this.name = "PeopleApiError";
		this.status = status;
		this.bodySnippet = bodySnippet;
	}
}

/** Thrown when Google reports the syncToken is no longer valid, seven days
 *  after the full sync. Google names the reason `EXPIRED_SYNC_TOKEN` and no
 *  status; reported answers have HTTP 400. Its own sample checks for 410. */
export class PeopleSyncTokenExpiredError extends Error {
	constructor() {
		super("google_people_sync_token_expired");
		this.name = "PeopleSyncTokenExpiredError";
	}
}

export interface PersonName {
	readonly primary?: true;
	readonly displayName: string | null;
	readonly familyName: string | null;
	readonly givenName: string | null;
}

export interface PersonEmail {
	readonly type: string | null;
	readonly value: string | null;
}

export interface PersonPhone {
	readonly type: string | null;
	readonly value: string | null;
}

export interface PersonAddress {
	readonly city: string | null;
	readonly formattedValue: string | null;
	readonly type: string | null;
}

/** A date as ISO 8601 writes it: `1990-05-07`, `--05-07` without a year,
 *  `1990-05` or `1990` when Google has no more than that. */
export type PartialDate = string;

export interface PersonEvent {
	readonly date: PartialDate | null;
	readonly type: string | null;
}

export interface PersonUrl {
	readonly type: string | null;
	readonly value: string | null;
}

export interface PersonImClient {
	readonly protocol: string | null;
	readonly type: string | null;
	readonly username: string | null;
}

export interface PersonOrganization {
	readonly name: string | null;
	readonly title: string | null;
}

export interface Person {
	readonly addresses: readonly PersonAddress[];
	readonly biography: string | null;
	/** Google's free text when the birthday has no structured date. */
	readonly birthday: PartialDate | null;
	readonly deleted: boolean;
	readonly emailAddresses: readonly PersonEmail[];
	readonly events: readonly PersonEvent[];
	readonly imClients: readonly PersonImClient[];
	readonly memberships: readonly string[];
	readonly names: readonly PersonName[];
	readonly nickname: string | null;
	readonly organizations: readonly PersonOrganization[];
	readonly phoneNumbers: readonly PersonPhone[];
	readonly photoUrl: string | null;
	readonly resourceName: string;
	readonly updated: string | null;
	readonly urls: readonly PersonUrl[];
}

export interface ConnectionsPage {
	readonly nextPageToken: string | null;
	readonly nextSyncToken: string | null;
	readonly people: readonly Person[];
}

export interface ContactGroup {
	readonly memberCount: number;
	readonly name: string | null;
	readonly resourceName: string;
}

function asObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function asNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function toName(value: unknown): PersonName {
	const obj = asObject(value);
	return {
		displayName: asString(obj.displayName),
		...(asObject(obj.metadata).primary === true
			? { primary: true as const }
			: {}),
		familyName: asString(obj.familyName),
		givenName: asString(obj.givenName),
	};
}

function toEmail(value: unknown): PersonEmail {
	const obj = asObject(value);
	return { type: asString(obj.type), value: asString(obj.value) };
}

function toPhone(value: unknown): PersonPhone {
	const obj = asObject(value);
	return { type: asString(obj.type), value: asString(obj.value) };
}

function toAddress(value: unknown): PersonAddress {
	const obj = asObject(value);
	return {
		city: asString(obj.city),
		formattedValue: asString(obj.formattedValue),
		type: asString(obj.type),
	};
}

function toOrganization(value: unknown): PersonOrganization {
	const obj = asObject(value);
	return { name: asString(obj.name), title: asString(obj.title) };
}

function toPartialDate(value: unknown): PartialDate | null {
	const obj = asObject(value);
	const digits = (part: unknown, length: number): string =>
		asNumber(part) > 0 ? String(part).padStart(length, "0") : "";
	const [year, month, day] = [
		digits(obj.year, 4),
		digits(obj.month, 2),
		digits(obj.day, 2),
	];
	if (year) {
		return [year, month, month && day].filter(Boolean).join("-");
	}
	return month && day ? `--${month}-${day}` : null;
}

/** Only metadata.primary is global across the merged Person's sources.
 * sourcePrimary may mark several values, one in each source. A primary entry
 * without a value does not hide the first one. */
function primaryValue(
	value: unknown,
	read: (item: Record<string, unknown>) => string | null,
): string | null {
	const items = asArray(value).map(asObject);
	const primary = items.find((item) => asObject(item.metadata).primary === true);
	return (primary && read(primary)) ?? (items[0] ? read(items[0]) : null);
}

function firstBirthday(value: unknown): string | null {
	return primaryValue(value, (item) => toPartialDate(item.date) ?? asString(item.text));
}

function toEvent(value: unknown): PersonEvent {
	const obj = asObject(value);
	return { date: toPartialDate(obj.date), type: asString(obj.type) };
}

function toUrl(value: unknown): PersonUrl {
	const obj = asObject(value);
	return { type: asString(obj.type), value: asString(obj.value) };
}

function toImClient(value: unknown): PersonImClient {
	const obj = asObject(value);
	return {
		protocol: asString(obj.protocol),
		type: asString(obj.type),
		username: asString(obj.username),
	};
}

function firstPhotoUrl(value: unknown): string | null {
	return primaryValue(value, (item) => asString(item.url));
}

function firstBiography(value: unknown): string | null {
	return primaryValue(value, (item) => asString(item.value));
}

function firstNickname(value: unknown): string | null {
	return primaryValue(value, (item) => asString(item.value));
}

function membershipGroupIds(value: unknown): string[] {
	const out: string[] = [];
	for (const membership of asArray(value)) {
		const obj = asObject(membership);
		const groupMembership = asObject(obj.contactGroupMembership);
		const groupId = asString(groupMembership.contactGroupResourceName);
		if (groupId) {
			out.push(groupId);
		}
	}
	return out;
}

function toPerson(value: unknown): Person {
	const obj = asObject(value);
	const metadata = asObject(obj.metadata);
	const resourceName = asString(obj.resourceName);
	if (!resourceName) {
		// A member with no usable identity is malformed page evidence, not a
		// row to silently drop: dropping it would let the caller treat the
		// page as a complete inventory. Reject the page instead. (An omitted
		// `connections` field is still the source-confirmed empty page, and
		// a valid tombstone still parses below.)
		throw new Error("google_people_invalid_person");
	}
	return {
		addresses: asArray(obj.addresses).map(toAddress),
		biography: firstBiography(obj.biographies),
		birthday: firstBirthday(obj.birthdays),
		deleted: metadata.deleted === true,
		emailAddresses: asArray(obj.emailAddresses).map(toEmail),
		events: asArray(obj.events).map(toEvent),
		imClients: asArray(obj.imClients).map(toImClient),
		memberships: membershipGroupIds(obj.memberships),
		names: asArray(obj.names).map(toName),
		nickname: firstNickname(obj.nicknames),
		organizations: asArray(obj.organizations).map(toOrganization),
		phoneNumbers: asArray(obj.phoneNumbers).map(toPhone),
		photoUrl: firstPhotoUrl(obj.photos),
		resourceName,
		updated: asString(
			metadata.sources
				? asObject(asArray(metadata.sources)[0]).updateTime
				: null,
		),
		urls: asArray(obj.urls).map(toUrl),
	};
}

function toContactGroup(value: unknown): ContactGroup | null {
	const obj = asObject(value);
	const resourceName = asString(obj.resourceName);
	if (!resourceName) {
		return null;
	}
	return {
		memberCount: asNumber(obj.memberCount),
		name: asString(obj.name),
		resourceName,
	};
}

export class GooglePeopleClient {
	private readonly accessToken: string;
	private readonly baseUrl: string;
	private readonly fetchImpl: PeopleFetch;

	constructor(options: PeopleClientOptions) {
		const trimmed = options.accessToken.trim();
		if (!trimmed) {
			throw new Error("google_people_access_token_missing");
		}
		this.accessToken = trimmed;
		this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(
			TRAILING_SLASHES,
			"",
		);
		this.fetchImpl = options.fetch ?? fetch;
	}

	/**
	 * GET /people/me/connections, one page. `syncToken` requests an
	 * incremental delta (deleted contacts surface with `PersonMetadata.deleted:
	 * true`); its absence requests a full listing. Throws
	 * `PeopleSyncTokenExpiredError` when Google no longer accepts the
	 * syncToken: HTTP 410, or the reason `EXPIRED_SYNC_TOKEN` in the answer.
	 */
	async listConnectionsPage(
		options: { pageToken?: string; syncToken?: string } = {},
	): Promise<ConnectionsPage> {
		const url = new URL(`${this.baseUrl}/people/me/connections`);
		url.searchParams.set("pageSize", String(CONNECTIONS_PAGE_SIZE));
		url.searchParams.set("personFields", PERSON_FIELDS);
		if (options.syncToken) {
			url.searchParams.set("syncToken", options.syncToken);
			// requestSyncToken must stay set on every incremental page request too —
			// Google only returns nextSyncToken on the response that carries it.
			url.searchParams.set("requestSyncToken", "true");
		} else {
			url.searchParams.set("requestSyncToken", "true");
		}
		if (options.pageToken) {
			url.searchParams.set("pageToken", options.pageToken);
		}
		let body: Record<string, unknown>;
		try {
			body = asObject(await this.request(url));
		} catch (error) {
			if (error instanceof PeopleApiError && error.status === 410) {
				throw new PeopleSyncTokenExpiredError();
			}
			throw error;
		}
		if (body.connections !== undefined && !Array.isArray(body.connections)) {
			throw new Error("google_people_invalid_connections");
		}
		const people = asArray(body.connections).map(toPerson);
		return {
			nextPageToken: asString(body.nextPageToken),
			nextSyncToken: asString(body.nextSyncToken),
			people,
		};
	}

	/**
	 * GET /people/me: Google's id of the account that is signed in. The right to
	 * read contacts is enough for it.
	 */
	async readAccountId(): Promise<string> {
		const url = new URL(`${this.baseUrl}/people/me`);
		url.searchParams.set("personFields", "metadata");
		const id = asString(asObject(await this.request(url)).resourceName);
		if (!id) throw new Error("google_people_invalid_account");
		return id;
	}

	/** GET /contactGroups — the owner's contact groups (labels). Not
	 *  incremental; small collection, re-enumerated each run. */
	async listContactGroups(): Promise<ContactGroup[]> {
		const out: ContactGroup[] = [];
		const seenPages = new Set<string>();
		let pageToken: string | undefined;
		do {
			const url = new URL(`${this.baseUrl}/contactGroups`);
			url.searchParams.set("pageSize", "1000");
			if (pageToken) {
				url.searchParams.set("pageToken", pageToken);
			}
			const body = asObject(await this.request(url));
			if (!Array.isArray(body.contactGroups)) {
				throw new SyntaxError("google_people_invalid_contact_groups");
			}
			for (const item of body.contactGroups) {
				const group = toContactGroup(item);
				if (!group) {
					throw new SyntaxError("google_people_invalid_contact_group");
				}
				out.push(group);
			}
			if (
				body.nextPageToken != null &&
				typeof body.nextPageToken !== "string"
			) {
				throw new SyntaxError("google_people_invalid_group_page");
			}
			pageToken = asString(body.nextPageToken) ?? undefined;
			if (pageToken) {
				if (seenPages.has(pageToken)) {
					throw new SyntaxError("google_people_invalid_group_page");
				}
				seenPages.add(pageToken);
			}
		} while (pageToken);
		return out;
	}

	private async request(url: URL): Promise<unknown> {
		const response = await this.fetchImpl(url.toString(), {
			method: "GET",
			headers: { Authorization: `Bearer ${this.accessToken}` },
		});
		const text = await response.text();
		if (!response.ok) {
			// The person left out the right to read when they signed in. Google's
			// code for that: googleapis/google/api/error_reason.proto.
			if (
				response.status === 403 &&
				text.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")
			)
				throw new Error("google_contacts_scope_missing");
			// Read from the whole answer: the reason comes late in it. The status
			// alone is not enough, a malformed token also gets 400.
			if (text.includes("EXPIRED_SYNC_TOKEN"))
				throw new PeopleSyncTokenExpiredError();
			throw new PeopleApiError(response.status, text.slice(0, 500));
		}
		if (!text) return {};
		try {
			return JSON.parse(text);
		} catch {
			// Typed, so the sync tries again. The answer may hold private text.
			throw new PeopleApiError(response.status, "invalid JSON");
		}
	}
}
