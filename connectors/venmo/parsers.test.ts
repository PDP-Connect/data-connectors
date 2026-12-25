// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
	dollarsToCents,
	normalizeVenmoDate,
	parseTransactionStory,
	profileRecord,
	userRecord,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { VenmoStory, VenmoUser } from "./types.ts";

const RAW_USER: VenmoUser = {
	id: "1234567890123456789",
	username: "jane_doe",
	first_name: "Jane",
	last_name: "Doe",
	display_name: "Jane Doe",
	phone: "+15555550100",
	profile_picture_url: "https://pics.venmo.com/abc.jpg",
	about: "coffee enthusiast",
	date_joined: "2015-03-04T18:22:01Z",
	is_group: false,
	is_active: true,
	is_business: false,
};

test("dollarsToCents converts a float dollar amount to integer cents", () => {
	assert.equal(dollarsToCents(25), 2500);
	assert.equal(dollarsToCents(9.99), 999);
	assert.equal(dollarsToCents(-5.5), -550);
});

test("dollarsToCents rounds floating-point drift instead of truncating (25.005 -> 2501, not 2500)", () => {
	assert.equal(dollarsToCents(25.005), 2501);
});

test("dollarsToCents returns null for missing or non-finite amounts", () => {
	assert.equal(dollarsToCents(null), null);
	assert.equal(dollarsToCents(undefined), null);
	assert.equal(dollarsToCents(Number.NaN), null);
	assert.equal(dollarsToCents(Number.POSITIVE_INFINITY), null);
	assert.equal(dollarsToCents(Number.NEGATIVE_INFINITY), null);
});

test("userRecord maps every documented field and passes the friends schema", () => {
	const record = userRecord(RAW_USER);
	assert.equal(record.id, RAW_USER.id);
	assert.equal(record.username, "jane_doe");
	assert.equal(record.is_group, false);
	assert.equal(validateRecord("friends", record).ok, true);
});

test("userRecord keeps missing fields absent so a partial snapshot is invalid", () => {
	const record = userRecord({ id: "1" });
	assert.equal(record.username, undefined);
	assert.equal(record.about, undefined);
	assert.equal(record.is_active, undefined);
	assert.equal(validateRecord("friends", record).ok, false);
});

test("profileRecord uses is_business (not is_group/is_active) and passes the profile schema", () => {
	const record = profileRecord(RAW_USER);
	assert.equal(record.is_business, false);
	assert.ok(!("is_group" in record));
	assert.ok(!("is_active" in record));
	assert.equal(validateRecord("profile", record).ok, true);
});

test("profile and friend records normalize zone-less joined dates and preserve null", () => {
	const user = { ...RAW_USER, date_joined: "2020-01-02T03:04:05.123456" };
	const profile = profileRecord(user);
	const friend = userRecord(user);
	assert.equal(profile.date_joined, "2020-01-02T03:04:05.123456Z");
	assert.equal(friend.date_joined, "2020-01-02T03:04:05.123456Z");
	assert.equal(validateRecord("profile", profile).ok, true);
	assert.equal(validateRecord("friends", friend).ok, true);
	assert.equal(profileRecord({ ...user, date_joined: null }).date_joined, null);
	assert.equal(userRecord({ ...user, date_joined: null }).date_joined, null);
});

const RAW_PAY_STORY: VenmoStory = {
	id: "4242424242424242424",
	audience: "private",
	date_created: "2026-07-15T14:30:00Z",
	date_updated: "2026-07-15T14:30:05Z",
	type: "payment",
	app: { name: "iPhone" },
	payment: {
		id: "1111111111111111111",
		action: "pay",
		actor: {
			id: "1234567890123456789",
			username: "jane_doe",
			display_name: "Jane Doe",
		},
		target: {
			user: {
				id: "9876543210987654321",
				username: "john_smith",
				display_name: "John Smith",
			},
		},
		amount: 25,
		date_completed: "2026-07-15T14:30:05Z",
		note: "lunch",
		status: "settled",
	},
};

function validTransactionRecord(
	...args: Parameters<typeof parseTransactionStory>
) {
	const parsed = parseTransactionStory(...args);
	assert.equal(parsed.kind, "record");
	if (parsed.kind !== "record") throw new Error("expected a modeled payment");
	return parsed.record;
}

test("parseTransactionStory converts a pay story to a valid record, correctly deriving is_owner_actor", () => {
	const record = validTransactionRecord(RAW_PAY_STORY, "1234567890123456789");
	assert.equal(record.payment_type, "pay");
	assert.equal(record.amount_cents, 2500);
	assert.equal(
		record.is_owner_actor,
		true,
		"owner is the actor (sender) on a pay story",
	);
	assert.equal(validateRecord("transactions", record).ok, true);
});

test("parseTransactionStory titles a payment with the other person and the note", () => {
	const sent = validTransactionRecord(RAW_PAY_STORY, "1234567890123456789");
	assert.equal(sent.title, "John Smith: lunch");
	assert.equal(sent.counterparty_name, "John Smith");
	const received = validTransactionRecord(RAW_PAY_STORY, "9876543210987654321");
	assert.equal(received.title, "Jane Doe: lunch");
	assert.equal(validateRecord("transactions", sent).ok, true);
});

test("parseTransactionStory titles with the username when there is no display name, and omits the title when nothing is readable", () => {
	const noName = validTransactionRecord(
		{
			...RAW_PAY_STORY,
			payment: {
				...RAW_PAY_STORY.payment,
				note: null,
				target: { user: { id: "9876543210987654321", username: "john_smith" } },
			},
		},
		"1234567890123456789",
	);
	assert.equal(noName.title, "john_smith");
	assert.equal(noName.counterparty_name, "john_smith");
	const bare = validTransactionRecord(
		{
			...RAW_PAY_STORY,
			payment: { ...RAW_PAY_STORY.payment, note: "  ", target: null },
		},
		"1234567890123456789",
	);
	assert.equal(bare.title, undefined);
});

test("parseTransactionStory preserves an unknown payment amount as null", () => {
	const missingAmountPayment = { ...RAW_PAY_STORY.payment };
	delete missingAmountPayment.amount;
	for (const payment of [{ ...RAW_PAY_STORY.payment, amount: null }]) {
		const record = validTransactionRecord(
			{ ...RAW_PAY_STORY, payment },
			"1234567890123456789",
		);
		assert.ok(record);
		assert.equal(record.amount_cents, null);
		assert.equal(validateRecord("transactions", record).ok, true);
	}
});

const SYNTHETIC_CHARGE: VenmoStory = {
	id: "synthetic-story",
	date_created: "2026-01-01T00:00:00Z",
	payment: { id: "synthetic-payment", action: "charge" },
};

test("a zero-valued charge retains integer zero in the record", () => {
	const record = validTransactionRecord({
		...SYNTHETIC_CHARGE,
		payment: { ...SYNTHETIC_CHARGE.payment, amount: 0 },
	}, "synthetic-owner");
	assert.equal(record.payment_type, "charge");
	assert.equal(record.amount_cents, 0);
});

test("a charge without an observed amount does not invent a null or zero", () => {
	const record = validTransactionRecord(SYNTHETIC_CHARGE, "synthetic-owner");
	assert.equal(Object.hasOwn(record, "amount_cents"), false);
});

test("parseTransactionStory normalizes zone-less dates and retains alphanumeric payment ids", () => {
	const record = validTransactionRecord(
		{
			...RAW_PAY_STORY,
			date_created: "2026-07-15T14:30:00",
			date_updated: "2026-07-15T14:30:05.123456",
			payment: {
				...RAW_PAY_STORY.payment,
				id: "12A34567890123456",
				date_completed: "2026-07-15T14:30:05",
			},
		},
		RAW_USER.id,
	);
	assert.ok(record);
	assert.equal(record.date_created, "2026-07-15T14:30:00Z");
	assert.equal(record.date_updated, "2026-07-15T14:30:05.123456Z");
	assert.equal(record.date_completed, "2026-07-15T14:30:05Z");
	assert.equal(validateRecord("transactions", record).ok, true);
});

test("parseTransactionStory accepts an alphanumeric id on an ordinary payment story", () => {
	const record = validTransactionRecord(
		{
			...RAW_PAY_STORY,
			payment: { ...RAW_PAY_STORY.payment, id: "12A34567890123456" },
		},
		RAW_USER.id,
	);
	assert.ok(record);
	assert.equal(record.payment_id, "12A34567890123456");
	assert.equal(validateRecord("transactions", record).ok, true);
});

test("parseTransactionStory sets is_owner_actor false when the owner is the target, not the actor", () => {
	const record = validTransactionRecord(RAW_PAY_STORY, "9876543210987654321");
	assert.equal(record.is_owner_actor, false);
});

for (const type of [
	"transfer",
	"refund",
	"top_up",
	"authorization",
	"atm_withdrawal",
	"disbursement",
]) {
	test(`parseTransactionStory marks a ${type} story without a payment unsupported`, () => {
		const record = parseTransactionStory(
			{ id: "1", date_created: "2026-01-01T00:00:00Z", type },
			"1234567890123456789",
		);
		assert.deepEqual(record, { kind: "unsupported" });
	});
}

test("parseTransactionStory marks unmodeled payment actions unsupported", () => {
	const record = parseTransactionStory(
		{
			...RAW_PAY_STORY,
			payment: { ...RAW_PAY_STORY.payment, action: "refund" },
		},
		"1234567890123456789",
	);
	assert.deepEqual(record, { kind: "unsupported" });
});

test("parseTransactionStory marks a supported payment without date_created invalid", () => {
	const { date_created: _omit, ...withoutDate } = RAW_PAY_STORY;
	const record = parseTransactionStory(
		withoutDate as VenmoStory,
		"1234567890123456789",
	);
	assert.deepEqual(record, {
		kind: "ambiguous",
		reason: "missing_date_created",
	});
});

test("parseTransactionStory marks a supported payment without a story id invalid", () => {
	const { id: _omit, ...withoutId } = RAW_PAY_STORY;
	assert.deepEqual(
		parseTransactionStory(withoutId as VenmoStory, RAW_USER.id),
		{
			kind: "ambiguous",
			reason: "missing_id",
		},
	);
});

test("parseTransactionStory returns a null counterparty (not a throw) when actor/target is absent", () => {
	const record = validTransactionRecord(
		{
			...RAW_PAY_STORY,
			payment: { ...RAW_PAY_STORY.payment, actor: null, target: null },
		},
		"1234567890123456789",
	);
	assert.ok(record);
	assert.equal(record.actor, null);
	assert.equal(record.target, null);
	assert.equal(
		record.is_owner_actor,
		null,
		"explicit null actor leaves ownership unknown",
	);
});

test("optional user observations remain absent without fabricated null", () => {
	for (const field of ["phone", "about"] as const) {
		const partial = { ...RAW_USER };
		delete partial[field];
		for (const [stream, parse] of [
			["profile", profileRecord],
			["friends", userRecord],
		] as const) {
			const record = parse(partial);
			assert.equal(record[field], undefined);
			assert.equal(validateRecord(stream, record).ok, true);
			assert.equal(Object.hasOwn(record, field), false);
		}
	}
});

test("partial payment snapshots cannot validate as complete", () => {
	for (const field of ["amount", "actor"] as const) {
		const payment = { ...RAW_PAY_STORY.payment };
		delete payment[field];
		const parsed = parseTransactionStory(
			{ ...RAW_PAY_STORY, payment },
			RAW_USER.id,
		);
		if (parsed.kind === "record") {
			assert.equal(validateRecord("transactions", parsed.record).ok, false);
			if (field === "actor")
				assert.notEqual(parsed.record.is_owner_actor, false);
		} else assert.equal(parsed.kind, "ambiguous");
	}
});

test("a present nonnumeric amount does not become a valid unknown amount", () => {
	const parsed = parseTransactionStory({
		...RAW_PAY_STORY,
		payment: { ...RAW_PAY_STORY.payment, amount: "unknown" as unknown as number },
	}, RAW_USER.id);
	assert.equal(parsed.kind, "record");
	if (parsed.kind !== "record") return;
	assert.ok(Number.isNaN(parsed.record.amount_cents));
	assert.equal(validateRecord("transactions", parsed.record).ok, false);
});

test("a present date-only value does not validate as a transaction instant", () => {
	const parsed = parseTransactionStory({
		...RAW_PAY_STORY,
		date_created: "2026-01-01",
	}, RAW_USER.id);
	assert.equal(parsed.kind, "record");
	if (parsed.kind !== "record") return;
	assert.equal(parsed.record.date_created, "2026-01-01");
	assert.equal(validateRecord("transactions", parsed.record).ok, false);
});

test("explicit source nulls remain null, including unknown actor ownership", () => {
	const user = { ...RAW_USER, phone: null, about: null };
	for (const parse of [profileRecord, userRecord]) {
		assert.equal(parse(user).phone, null);
		assert.equal(parse(user).about, null);
	}
	const record = validTransactionRecord(
		{
			...RAW_PAY_STORY,
			payment: {
				...RAW_PAY_STORY.payment,
				amount: null,
				note: null,
				actor: null,
			},
		},
		RAW_USER.id,
	);
	assert.equal(record.amount_cents, null);
	assert.equal(record.note, null);
	assert.equal(record.actor, null);
	assert.equal(record.is_owner_actor, null);
	assert.equal(validateRecord("transactions", record).ok, true);
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as { streams: { name: string; schema: object }[] };
	const schema = manifest.streams.find(
		(s) => s.name === "transactions",
	)?.schema;
	assert.ok(schema);
	const ajv = new Ajv2020({ allErrors: true, strict: false });
	addFormats.default(ajv);
	const manifestAccepts = ajv.compile(schema);
	assert.equal(
		manifestAccepts(record),
		true,
		JSON.stringify(manifestAccepts.errors),
	);
});

test("parseTransactionStory treats a payment without an action as unfinished, not unsupported", () => {
	const story = structuredClone(RAW_PAY_STORY);
	assert.ok(story.payment);
	delete story.payment.action;
	assert.deepEqual(parseTransactionStory(story, RAW_USER.id), {
		kind: "ambiguous",
		reason: "missing_action",
	});
});

test("transaction actor and target project only the documented counterparty fields", () => {
	const actor = { ...RAW_USER, phone: "+15555550199", about: "Synthetic note" };
	const record = validTransactionRecord({
		...RAW_PAY_STORY,
		payment: { ...RAW_PAY_STORY.payment, actor, target: { user: actor } },
	}, RAW_USER.id);
	const expected = { id: actor.id, username: actor.username, display_name: actor.display_name };
	assert.deepEqual(record.actor, expected);
	assert.deepEqual(record.target, expected);
});

test("transaction device preserves explicit null but omits an unreported app", () => {
	const missingApp = { ...RAW_PAY_STORY };
	delete missingApp.app;
	assert.equal("device_used" in validTransactionRecord(missingApp, RAW_USER.id), false);
	const unavailable = validTransactionRecord({ ...RAW_PAY_STORY, app: null }, RAW_USER.id);
	assert.equal("device_used" in unavailable, true);
	assert.equal(unavailable.device_used, null);
});

test("optional payment note remains absent rather than a source null", () => {
	const payment = { ...RAW_PAY_STORY.payment };
	delete payment.note;
	const record = validTransactionRecord(
		{ ...RAW_PAY_STORY, payment },
		RAW_USER.id,
	);
	assert.equal(Object.hasOwn(record, "note"), false);
	assert.equal(validateRecord("transactions", record).ok, true);
});

test("a charge retains payer direction and only the allowed counterparty fields", () => {
	const parsed = parseTransactionStory(
		{
			id: "story-1",
			date_created: "2026-01-02T12:00:00Z",
			payment: {
				id: "payment-1",
				action: "charge",
				amount: 0,
				actor: {
					id: "requester",
					username: "sample-a",
					display_name: "Sample A",
					phone: "synthetic",
				},
				target: {
					user: {
						id: "owner",
						username: "sample-b",
						display_name: "Sample B",
						about: "not projected",
					},
				},
			},
		},
		"owner",
	);
	assert.equal(parsed.kind, "record");
	if (parsed.kind !== "record") return;
	assert.equal(parsed.record.payment_type, "charge");
	assert.equal(parsed.record.amount_cents, 0);
	assert.equal(parsed.record.is_owner_actor, false);
	assert.deepEqual(parsed.record.actor, {
		id: "requester",
		username: "sample-a",
		display_name: "Sample A",
	});
	assert.deepEqual(parsed.record.target, {
		id: "owner",
		username: "sample-b",
		display_name: "Sample B",
	});
});

test("explicit offsets become UTC with the source's fractional digits", () => {
	assert.equal(
		normalizeVenmoDate("2026-01-02T01:00:00.123456+05:30"),
		"2026-01-01T19:30:00.123456Z",
	);
	assert.equal(
		normalizeVenmoDate("2026-12-31T22:30:00-04:00"),
		"2027-01-01T02:30:00Z",
	);
	assert.equal(
		normalizeVenmoDate("2026-01-02T08:10:00.5Z"),
		"2026-01-02T08:10:00.5Z",
	);
	// Date would roll February 30 into March; an impossible value is not rewritten.
	assert.equal(
		normalizeVenmoDate("2026-02-30T01:00:00+05:30"),
		"2026-02-30T01:00:00+05:30",
	);
});

test("a transaction stores every projected date in UTC", () => {
	const created = "2026-01-02T13:07:59.001+05:30";
	const updated = "2026-01-02T04:07:59.123-04:00";
	const completed = "2026-01-02T08:10:00.000123";
	const parsed = parseTransactionStory(
		{
			id: "story-2",
			date_created: created,
			date_updated: updated,
			payment: { id: "payment-2", action: "pay", date_completed: completed },
		},
		"owner",
	);
	assert.equal(parsed.kind, "record");
	if (parsed.kind !== "record") return;
	assert.equal(parsed.record.date_created, "2026-01-02T07:37:59.001Z");
	assert.equal(parsed.record.date_updated, "2026-01-02T08:07:59.123Z");
	assert.equal(parsed.record.date_completed, completed + "Z");
	for (const key of ["date_created", "date_updated", "date_completed"]) {
		assert.match(String(parsed.record[key]), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
	}
});

test("transaction device metadata distinguishes absent and explicit null observations", () => {
	const story = {
		id: "story-3",
		date_created: "2026-01-02T12:00:00Z",
		payment: { id: "payment-3", action: "pay" },
	};
	const absent = parseTransactionStory(story, "owner");
	const unset = parseTransactionStory({ ...story, app: null }, "owner");
	const present = parseTransactionStory(
		{ ...story, app: { name: "Sample App" } },
		"owner",
	);
	assert.equal(absent.kind, "record");
	assert.equal(unset.kind, "record");
	assert.equal(present.kind, "record");
	if (
		absent.kind !== "record" ||
		unset.kind !== "record" ||
		present.kind !== "record"
	)
		return;
	assert.equal(Object.hasOwn(absent.record, "device_used"), false);
	assert.equal(unset.record.device_used, null);
	assert.equal(present.record.device_used, "Sample App");
});

test("unknown and malformed stories are ambiguous, never known exclusions", () => {
	for (const [value, reason] of [
		[{ id: "1", type: "payment" }, "missing_payment"],
		[
			{ ...RAW_PAY_STORY, payment: { action: "future_action" } },
			"unknown_action",
		],
		[{ ...RAW_PAY_STORY, payment: [] }, "malformed_payment"],
		[null, "malformed_story"],
	] as const) {
		assert.deepEqual(
			parseTransactionStory(value as unknown as VenmoStory, RAW_USER.id),
			{ kind: "ambiguous", reason },
		);
	}
});

test("incoming private pay remains supported", () => {
	const parsed = parseTransactionStory(RAW_PAY_STORY, "9876543210987654321");
	assert.equal(parsed.kind, "record");
	if (parsed.kind !== "record") throw new Error("expected incoming payment");
	assert.equal(parsed.record.audience, "private");
	assert.equal(parsed.record.is_owner_actor, false);
	assert.equal(validateRecord("transactions", parsed.record).ok, true);
});
