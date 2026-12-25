// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure parsers for the Venmo connector. Kept free of fetch / Node I/O so
// they can be unit-tested in isolation (see parsers.test.ts). The HTTP
// client, login handshake, and pagination loops live in index.ts.

import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type {
	VenmoStory,
	VenmoStoryPayment,
	VenmoStoryResult,
	VenmoUser,
} from "./types.ts";

export const API_BASE = "https://api.venmo.com/v1";

const ZONELESS_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

const OFFSET_DATETIME_RE =
	/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2}:\d{2})$/;

/**
 * A Venmo timestamp in the stored form: UTC ending in Z, with the source's
 * fractional digits. Zone-less values are already UTC. A value with an
 * explicit offset is shifted on whole seconds, because Date keeps only
 * milliseconds, and its fraction is kept as written. Anything else, including
 * an impossible wall time that Date would roll over (February 30), is
 * returned unchanged.
 */
export function normalizeVenmoDate(
	value: string | null | undefined,
): string | null {
	if (value == null) {
		return null;
	}
	if (ZONELESS_DATETIME_RE.test(value)) {
		return `${value}Z`;
	}
	const match = OFFSET_DATETIME_RE.exec(value);
	if (!match) {
		return value;
	}
	const [, wallClock, fraction = "", offset] = match;
	const wall = Date.parse(`${wallClock}Z`);
	if (
		Number.isNaN(wall) ||
		new Date(wall).toISOString().slice(0, 19) !== wallClock
	) {
		return value;
	}
	const utc = new Date(Date.parse(`${wallClock}${offset}`));
	return `${utc.toISOString().slice(0, 19)}${fraction}Z`;
}

/** Venmo's `amount` is a float in major units (dollars); PDPP records integer cents. */
export function dollarsToCents(
	amount: number | null | undefined,
): number | null {
	if (typeof amount !== "number" || !Number.isFinite(amount)) {
		return null;
	}
	return Math.round(amount * 100);
}

// Never manufacture source nulls. Core snapshot fields remain required by the
// schemas; optional absent fields are omitted under the declared source contract.
function presentFields(record: Record<string, unknown>): RecordData {
	return Object.fromEntries(
		Object.entries(record).filter(([, value]) => value !== undefined),
	);
}
export function userRecord(u: VenmoUser): RecordData {
	return presentFields({
		id: u.id,
		username: u.username,
		first_name: u.first_name,
		last_name: u.last_name,
		display_name: u.display_name,
		phone: u.phone,
		profile_picture_url: u.profile_picture_url,
		about: u.about,
		date_joined:
			u.date_joined === undefined
				? undefined
				: normalizeVenmoDate(u.date_joined),
		is_group: u.is_group,
		is_active: u.is_active,
	});
}

export function profileRecord(u: VenmoUser): RecordData {
	return presentFields({
		id: u.id,
		username: u.username,
		first_name: u.first_name,
		last_name: u.last_name,
		display_name: u.display_name,
		phone: u.phone,
		profile_picture_url: u.profile_picture_url,
		about: u.about,
		date_joined:
			u.date_joined === undefined
				? undefined
				: normalizeVenmoDate(u.date_joined),
		is_business: u.is_business,
	});
}

function counterpartyRecord(
	u: VenmoUser | null | undefined,
): RecordData | null | undefined {
	if (u == null) return u;
	return presentFields({
		id: u.id,
		username: u.username,
		display_name: u.display_name,
	});
}

/** Joins the counterparty's name and the note into the one-line payment title. */
const TITLE_SEPARATOR = ": ";

/**
 * The name of the person on the other side of the payment from the owner. The
 * actor sends or requests, the target receives or is charged, so it is
 * whichever side the owner is not. Unknown ownership gives no name rather than
 * a guess.
 */
function counterpartyName(
	payment: VenmoStoryPayment,
	isOwnerActor: boolean | null | undefined,
): string | undefined {
	let counterparty: VenmoUser | null | undefined;
	if (isOwnerActor === true) {
		counterparty = payment.target?.user;
	} else if (isOwnerActor === false) {
		counterparty = payment.actor;
	}
	return counterparty?.display_name || counterparty?.username || undefined;
}

function transactionTitle(
	name: string | undefined,
	note: string | null | undefined,
): string | undefined {
	const parts = [name, note?.trim()].filter(
		(part): part is string => typeof part === "string" && part.length > 0,
	);
	return parts.length === 0 ? undefined : parts.join(TITLE_SEPARATOR);
}

/** Every type in venmo_api's TransactionType except `payment`. */
const KNOWN_UNSUPPORTED = new Set([
	"transfer",
	"refund",
	"top_up",
	"authorization",
	"atm_withdrawal",
	"disbursement",
]);

/**
 * Transaction ("story") record. `ownerId` is the authenticated profile's own
 * id, used only to derive `is_owner_actor` — never persisted as a foreign
 * concept in the schema beyond that one boolean.
 *
 * Returns `unsupported` for story types this connector does not model (refunds,
 * bank transfers, top-ups, card authorizations/withdrawals, disbursements —
 * see venmo_api/models/transaction.py's TransactionType enum). Those never
 * carry a `payment` object in the documented shape, so they cannot be
 * represented by this schema without inventing fields; skipping them is
 * honest non-support, not data loss of a stream we claim to cover.
 */
export function parseTransactionStory(
	story: VenmoStory,
	ownerId: string,
): VenmoStoryResult {
	if (!story || typeof story !== "object" || Array.isArray(story)) {
		return { kind: "ambiguous", reason: "malformed_story" };
	}
	const { payment } = story;
	// Only named exclusions are safe to skip. Unknown shapes are unfinished
	// inventory, not evidence of an empty transaction history.
	if (payment == null) {
		return typeof story.type === "string" && KNOWN_UNSUPPORTED.has(story.type)
			? { kind: "unsupported" }
			: { kind: "ambiguous", reason: "missing_payment" };
	}
	if (typeof payment !== "object" || Array.isArray(payment)) {
		return { kind: "ambiguous", reason: "malformed_payment" };
	}
	const actionRaw = payment.action;
	if (actionRaw === undefined || actionRaw === null || actionRaw === "") {
		return { kind: "ambiguous", reason: "missing_action" };
	}
	if (actionRaw !== "pay" && actionRaw !== "charge") {
		return typeof actionRaw === "string" && KNOWN_UNSUPPORTED.has(actionRaw)
			? { kind: "unsupported" }
			: { kind: "ambiguous", reason: "unknown_action" };
	}
	if (typeof story.id !== "string" || story.id.length === 0) {
		return { kind: "ambiguous", reason: "missing_id" };
	}
	const { date_created: dateCreated } = story;
	if (typeof dateCreated !== "string" || !dateCreated) {
		return { kind: "ambiguous", reason: "missing_date_created" };
	}
	const isOwnerActor =
		payment.actor == null
			? payment.actor
			: payment.actor.id === undefined
				? undefined
				: payment.actor.id === ownerId;
	const otherPartyName = counterpartyName(payment, isOwnerActor);
	return {
		kind: "record",
		record: presentFields({
			id: story.id,
			title: transactionTitle(otherPartyName, payment.note),
			counterparty_name: otherPartyName,
			payment_id: payment.id,
			date_created: normalizeVenmoDate(dateCreated),
			date_updated:
				story.date_updated === undefined
					? undefined
					: normalizeVenmoDate(story.date_updated),
			date_completed:
				payment.date_completed === undefined
					? undefined
					: normalizeVenmoDate(payment.date_completed),
			payment_type: actionRaw,
			amount_cents:
				payment.amount == null
					? payment.amount
					: typeof payment.amount === "number" &&
							Number.isFinite(payment.amount)
						? dollarsToCents(payment.amount)
						: Number.NaN,
			audience: story.audience,
			status: payment.status,
			note: payment.note,
			device_used: story.app === null ? null : story.app?.name,
			actor: counterpartyRecord(payment.actor),
			target:
				payment.target === null
					? null
					: counterpartyRecord(payment.target?.user),
			is_owner_actor: isOwnerActor,
		}),
	};
}
