// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// `semantic_time` answers exactly one question: where does this record belong
// on the OWNER'S personal timeline? The ingest path resolves it from a stream's
// declared `consent_time_field` (then `cursor_field`) against the record's own
// payload, and falls back to the ingest stamp when neither resolves. That
// fallback is why an UNDECLARED field is not a neutral omission: it silently
// turns "no owner-moment" into "emitted_at", which reads downstream as real
// data and makes a null-rate check report 0% nulls on a fully ingest-stamped
// stream.
//
// So this file pins two things per stream:
//   1. A stream that HAS an owner-moment declares the field naming it.
//   2. A stream whose declared field exists in its own schema (no join is
//      performed at ingest, so a field that lives only on a parent stream
//      resolves to nothing and degrades to the ingest stamp).
//
// Entity streams with genuinely no owner-moment (a label, an account, a
// top-artist entry) are listed as deliberately timeless. Null is the correct,
// complete answer for those — not a gap to paper over.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import test from "node:test";

interface ManifestStream {
	consent_time_field?: string;
	cursor_field?: string;
	name?: string;
	query?: {
		range_filters?: Record<string, string[]>;
	};
	schema?: {
		properties?: Record<
			string,
			{ format?: string; type?: string | string[] } | undefined
		>;
	};
}

interface ConnectorManifest {
	streams?: ManifestStream[];
}

import {
	connectorsDir as CONNECTORS_DIR,
	manifestPath as MANIFEST_PATH,
} from "./connector-paths.ts";

// Streams that correspond to NO moment in the owner's life. Each entry records
// why, because "we couldn't find a date" and "there is no date" are different
// claims and only the second one justifies a timeless stream.
const DELIBERATELY_TIMELESS: Record<string, string> = {
	"chase/accounts":
		"an account is a standing entity; its only timestamp is the run-clock fetched_at",
	"chatgpt/account_plan":
		"standing subscription terms; renews_at/expires_at/cancels_at are scheduled future dates, not a moment the owner lived",
	"chatgpt/account_profile":
		"a snapshot of standing account settings and counts, rebuilt each run; account_created_at is one attribute, not the moment the record describes",
	"chatgpt/usage_summary":
		"an aggregate over the whole account history, rebuilt each run; its first/last activity bounds describe the history, not one moment",
	"gmail/labels":
		"a label is a folder, not an event; Gmail exposes no created/applied time",
	"spotify/playlists":
		"playlist rows carry no owner-scoped created/followed time",
	"spotify/profile":
		"a standing account snapshot (id, display name, follower count), not an event",
	"spotify/top_artists":
		"a computed ranking over a window, not a moment the owner lived",
	"spotify/top_tracks":
		"a computed ranking over a window, not a moment the owner lived",
	"steam/profile": "a standing profile snapshot",
	"steam/steam_level": "a standing scalar with no timestamp",
	"usaa/accounts":
		"an account is a standing entity; its only timestamp is the run-clock fetched_at",
	"usaa/credit_card_billing":
		"standing billing terms (APR, limit), not an event",
};

// Streams that do correspond to a moment in the owner's life, but whose source
// withholds the per-record time. They are not timeless: the moment exists and
// Steam just does not send it. What keeps such a stream honest is that it
// declares no consent_time_field, so a time-bounded grant on it gets
// scope_not_supported instead of an empty result.
const SOURCE_WITHHOLDS_TIME: Record<string, string> = {
	"steam/recently_played_games":
		"Steam sends no per-game play time for the two-week list (rtime_last_played is undocumented for this call and stored records carry null or 0), so no consent boundary can be honest; last_played_at is filled only when Steam does send the value",
};

// The connectors this suite governs. Scoped rather than global so it states a
// verified claim about streams that were actually read, instead of asserting a
// contract over connectors nobody audited.
const AUDITED_CONNECTORS = [
	"chase",
	"chatgpt",
	"gmail",
	"spotify",
	"steam",
	"usaa",
];

function readManifest(connector: string): ConnectorManifest {
	return JSON.parse(
		readFileSync(MANIFEST_PATH(connector), "utf8"),
	) as ConnectorManifest;
}

test("every audited stream either declares an owner-moment field or is recorded as timeless", () => {
	const violations: string[] = [];
	for (const connector of AUDITED_CONNECTORS) {
		for (const stream of readManifest(connector).streams ?? []) {
			const id = `${connector}/${stream.name}`;
			const declared = stream.consent_time_field ?? stream.cursor_field;
			const timeless =
				id in DELIBERATELY_TIMELESS || id in SOURCE_WITHHOLDS_TIME;
			if (declared && timeless) {
				violations.push(
					`${id}: listed as timeless or time-withheld but declares "${declared}"`,
				);
			}
			if (!(declared || timeless)) {
				violations.push(
					`${id}: no consent_time_field/cursor_field and not recorded as timeless — ingest will stamp it`,
				);
			}
		}
	}
	assert.deepEqual(violations, []);
});

test("a declared semantic-time field exists in the stream's own schema", () => {
	const violations: string[] = [];
	for (const connector of AUDITED_CONNECTORS) {
		for (const stream of readManifest(connector).streams ?? []) {
			const properties = stream.schema?.properties ?? {};
			for (const field of [stream.consent_time_field, stream.cursor_field]) {
				// Ingest reads the record's own payload only — there is no join to a
				// parent stream, so an unresolvable field degrades to the ingest stamp.
				if (field && !(field in properties)) {
					violations.push(
						`${connector}/${stream.name}: declares "${field}", absent from its schema`,
					);
				}
			}
		}
	}
	assert.deepEqual(violations, []);
});

test("steam owned_games is positioned by when the OWNER last played, not the game's properties", () => {
	const owned = readManifest("steam").streams?.find(
		(s) => s.name === "owned_games",
	);
	// rtime_last_played describes the owner's relationship to the game. Playtime
	// totals and store metadata describe the game itself and never qualify.
	// The consent-time field must be an RFC 3339 string, so the epoch seconds are
	// also published as last_played_at and the grant boundary points there.
	assert.equal(owned?.consent_time_field, "last_played_at");
	const recent = readManifest("steam").streams?.find(
		(s) => s.name === "recently_played_games",
	);
	// Steam does not document rtime_last_played for GetRecentlyPlayedGames and
	// stored records carry null or 0, so a consent boundary on it would return no
	// games for every time-bounded grant. The stream stays unsupported for time
	// bounds; last_played_at is filled whenever Steam does send the value.
	assert.equal(recent?.consent_time_field, undefined);
	for (const stream of [owned, recent]) {
		const properties = (
			stream?.schema as
				| {
						properties: Record<string, { type?: unknown; format?: string }>;
				  }
				| undefined
		)?.properties;
		assert.deepEqual(properties?.last_played_at?.type, ["string", "null"]);
		assert.equal(properties?.last_played_at?.format, "date-time");
	}
});

type StreamProperties = NonNullable<ManifestStream["schema"]>["properties"];

/**
 * Why `field` cannot position a time-limited grant for stream `id`, or
 * undefined when it can. The field must be a top-level property that is
 * explicitly a string, optionally nullable, with format date or date-time:
 * `format` constrains only strings, so an untyped property or a union that
 * admits an integer can carry a value the boundary comparison cannot read.
 */
function consentTimeFieldProblem(
	id: string,
	field: string,
	properties: StreamProperties,
): string | undefined {
	const property = properties?.[field];
	if (!property) {
		return `${id}: consent_time_field "${field}" is missing or not top-level`;
	}
	const types = Array.isArray(property.type) ? property.type : [property.type];
	const explicitString =
		types.includes("string") &&
		types.every((type) => type === "string" || type === "null") &&
		new Set(types).size === types.length;
	if (
		!explicitString ||
		(property.format !== "date" && property.format !== "date-time")
	) {
		return (
			`${id}: consent_time_field "${field}" is type ${JSON.stringify(property.type)} ` +
			`with format ${JSON.stringify(property.format)}, not an explicit string (optionally null) ` +
			"with format date or date-time; emit an RFC 3339 sibling, declare that one, and keep the original"
		);
	}
	return undefined;
}

test("every declared consent_time_field is a top-level date or date-time field", () => {
	// PDPP Core 5.3-5 (rule 5.R875-1), fleet-wide rather than audited-only: a
	// time-limited grant compares its boundary against this field as a date,
	// so an epoch integer (Steam's friend_since, before friend_since_at) makes
	// the boundary meaningless. Connectors publish only from main, and this
	// suite gates every change to main, so a manifest that breaks the rule
	// cannot publish. (The installer-core source-declaration validator is
	// hashed into every connector's artifact; adding the rule there would
	// force a release of every connector, so it waits for the next one.)
	const violations: string[] = [];
	for (const connector of readdirSync(CONNECTORS_DIR).sort()) {
		if (!existsSync(join(CONNECTORS_DIR, connector, "manifest.json"))) {
			continue;
		}
		for (const stream of readManifest(connector).streams ?? []) {
			if (!stream.consent_time_field) {
				continue;
			}
			const problem = consentTimeFieldProblem(
				`${connector}/${stream.name}`,
				stream.consent_time_field,
				stream.schema?.properties,
			);
			if (problem) {
				violations.push(problem);
			}
		}
	}
	assert.deepEqual(violations, []);
});

test("the consent_time_field check accepts only an explicit string date or date-time", () => {
	const check = (field: string, properties: StreamProperties) =>
		consentTimeFieldProblem("c/s", field, properties);
	for (const type of [
		"string",
		["string"],
		["string", "null"],
		["null", "string"],
	]) {
		for (const format of ["date", "date-time"]) {
			assert.equal(check("at", { at: { type, format } }), undefined);
		}
	}
	const rejected: Array<[string, string, StreamProperties]> = [
		["untyped", "at", { at: { format: "date-time" } }],
		[
			"a union that admits an integer",
			"at",
			{ at: { type: ["string", "integer"], format: "date-time" } },
		],
		[
			"an integer or null",
			"at",
			{ at: { type: ["integer", "null"], format: "date-time" } },
		],
		[
			"integer only, with a date format",
			"at",
			{ at: { type: "integer", format: "date-time" } },
		],
		["integer only, no format", "at", { at: { type: "integer" } }],
		["a string with no date format", "at", { at: { type: "string" } }],
		[
			"a string with another format",
			"at",
			{ at: { type: "string", format: "uri" } },
		],
		["only null", "at", { at: { type: "null", format: "date" } }],
		["missing", "at", { other: { type: "string", format: "date" } }],
		["no properties at all", "at", undefined],
		["nested", "outer.at", { outer: { type: "string", format: "date-time" } }],
	];
	for (const [label, field, properties] of rejected) {
		assert.notEqual(
			check(field, properties),
			undefined,
			`${label} must not be accepted`,
		);
	}
});

test("steam friends is positioned by friend_since_at, the RFC 3339 sibling of the epoch", () => {
	const friends = readManifest("steam").streams?.find(
		(s) => s.name === "friends",
	);
	assert.equal(friends?.consent_time_field, "friend_since_at");
	assert.deepEqual(friends?.query?.range_filters?.friend_since_at, [
		"gte",
		"gt",
		"lte",
		"lt",
	]);
	const properties = friends?.schema?.properties;
	assert.deepEqual(properties?.friend_since_at?.type, ["string", "null"]);
	assert.equal(properties?.friend_since_at?.format, "date-time");
	// The original epoch field stays, for consumers that already read it.
	assert.ok(properties && "friend_since" in properties);
});

test("gmail message_bodies is positioned by its parent message's received time", () => {
	const bodies = readManifest("gmail").streams?.find(
		(s) => s.name === "message_bodies",
	);
	// Denormalized onto the body payload precisely because ingest cannot join.
	assert.equal(bodies?.consent_time_field, "message_received_at");
	assert.ok(
		bodies?.schema?.properties &&
			"message_received_at" in bodies.schema.properties,
	);
});
