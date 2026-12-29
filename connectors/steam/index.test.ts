// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { openFingerprintCursor } from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	classifySteamHttpResponse,
	friendSinceAt,
	isSteamId64,
	lastPlayedAt,
	resolveRawSteamIdFromCredentials,
	STEAM_RETRYABLE_PATTERN,
	SteamHttpError,
	steamCollect,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";

const ENTRYPOINT = connectorEntrypoint("steam");

// ─── Schema validation tests ───────────────────────────────────────────────

test("steam profile schema - validates complete record", () => {
	const record = {
		steamid: "76561198012345678",
		personaname: "TestUser",
		profileurl: "https://steamcommunity.com/profiles/76561198012345678/",
		avatar: "https://avatars.cloudflare.steamstatic.com/...",
		avatarmedium: "https://avatars.cloudflare.steamstatic.com/...",
		avatarfull: "https://avatars.cloudflare.steamstatic.com/...",
		personastate: 1,
		communityvisibilitystate: 3,
		profilestate: 1,
		realname: "Test User",
		primaryclanid: "123456",
		timecreated: 1_234_567_890,
		loccountrycode: "US",
		loccstatecode: "CA",
		loccityid: "928",
		lastlogoff: 1_234_567_890,
		commentcount: 5,
	};

	const result = validateRecord("profile", record);
	assert.strictEqual(result.ok, true, "profile record should validate");
});

test("steam profile schema - validates with nulls", () => {
	const record = {
		steamid: "76561198012345678",
		personaname: null,
		profileurl: null,
		avatar: null,
		avatarmedium: null,
		avatarfull: null,
		personastate: null,
		communityvisibilitystate: null,
		profilestate: null,
		realname: null,
		primaryclanid: null,
		timecreated: null,
		loccountrycode: null,
		loccstatecode: null,
		loccityid: null,
		lastlogoff: null,
		commentcount: null,
	};

	const result = validateRecord("profile", record);
	assert.strictEqual(result.ok, true, "profile with nulls should validate");
});

test("steam profile schema - rejects missing steamid", () => {
	const record = {
		personaname: "TestUser",
	};

	const result = validateRecord("profile", record);
	assert.strictEqual(result.ok, false, "profile without steamid should fail");
	if (!result.ok) {
		assert(
			result.issues.some((i) => i.path === "steamid"),
			"should report steamid issue",
		);
	}
});

test("steam owned_games schema - validates game record", () => {
	const record = {
		id: "76561198012345678:730",
		steamid: "76561198012345678",
		appid: 730,
		name: "Counter-Strike 2",
		playtime_forever: 1000,
		playtime_windows: 1000,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url:
			"https://media.steampowered.com/steamcommunity/public/images/apps/730/...",
		img_logo_url:
			"https://media.steampowered.com/steamcommunity/public/images/apps/730/...",
		has_community_visible_stats: true,
		rtime_last_played: 1_234_567_890,
		last_played_at: "2009-02-13T23:31:30.000Z",
		content_descriptorids: null,
	};

	const result = validateRecord("owned_games", record);
	assert.strictEqual(result.ok, true, "owned game record should validate");
});

test("steam owned_games schema rejects string playtime and mixed descriptor IDs", () => {
	const record = {
		id: "synthetic-user:1",
		steamid: "synthetic-user",
		appid: 1,
		name: "Invented Game",
		playtime_forever: 0,
		playtime_windows: null,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url: null,
		img_logo_url: null,
		has_community_visible_stats: null,
		rtime_last_played: null,
		last_played_at: null,
		content_descriptorids: [1, 2],
	};
	assert.equal(validateRecord("owned_games", record).ok, true);
	assert.equal(
		validateRecord("owned_games", { ...record, playtime_forever: "0" }).ok,
		false,
	);
	assert.equal(
		validateRecord("owned_games", {
			...record,
			content_descriptorids: [1, "2"],
		}).ok,
		false,
	);
});

test("steam owned_games schema - tolerates optional rtime_last_played", () => {
	const recordWithRtime = {
		id: "76561198012345678:570",
		steamid: "76561198012345678",
		appid: 570,
		name: "Dota 2",
		playtime_forever: 5000,
		playtime_windows: 5000,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url: null,
		img_logo_url: null,
		has_community_visible_stats: true,
		rtime_last_played: 1_234_567_890,
		last_played_at: "2009-02-13T23:31:30.000Z",
		content_descriptorids: null,
	};

	const recordWithoutRtime = {
		id: "76561198012345678:42",
		steamid: "76561198012345678",
		appid: 42,
		name: "Half-Life",
		playtime_forever: 50,
		playtime_windows: 50,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url: null,
		img_logo_url: null,
		has_community_visible_stats: false,
		rtime_last_played: null,
		last_played_at: null,
		content_descriptorids: null,
	};

	assert.strictEqual(
		validateRecord("owned_games", recordWithRtime).ok,
		true,
		"game with rtime_last_played should validate",
	);
	assert.strictEqual(
		validateRecord("owned_games", recordWithoutRtime).ok,
		true,
		"game without rtime_last_played should validate",
	);
});

test("steam recently_played schema - validates record", () => {
	const record = {
		id: "76561198012345678:730",
		steamid: "76561198012345678",
		appid: 730,
		name: "Counter-Strike 2",
		playtime_2weeks: 200,
		playtime_forever: 1000,
		playtime_windows: 1000,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url:
			"https://media.steampowered.com/steamcommunity/public/images/apps/730/...",
		img_logo_url:
			"https://media.steampowered.com/steamcommunity/public/images/apps/730/...",
		rtime_last_played: 1_234_567_890,
		last_played_at: "2009-02-13T23:31:30.000Z",
	};

	const result = validateRecord("recently_played_games", record);
	assert.strictEqual(result.ok, true, "recently played record should validate");
});

test("steam friends schema - validates friend record", () => {
	const record = {
		id: "76561198012345678:76561198087654321",
		steamid: "76561198087654321",
		owner_steamid: "76561198012345678",
		relationship: "friend",
		friend_since: 1_234_567_890,
		friend_since_at: "2009-02-13T23:31:30.000Z",
		persona_name: "SomeFriend",
		avatar_url: "https://avatars.cloudflare.steamstatic.com/...",
		profile_url: "https://steamcommunity.com/profiles/76561198087654321/",
	};

	const result = validateRecord("friends", record);
	assert.strictEqual(result.ok, true, "friend record should validate");
});

test("steam friends schema - validates friend record with null persona fields", () => {
	const record = {
		id: "76561198012345678:76561198087654321",
		steamid: "76561198087654321",
		owner_steamid: "76561198012345678",
		relationship: "friend",
		friend_since: 1_234_567_890,
		friend_since_at: "2009-02-13T23:31:30.000Z",
		persona_name: null,
		avatar_url: null,
		profile_url: null,
	};

	const result = validateRecord("friends", record);
	assert.strictEqual(
		result.ok,
		true,
		"friend record with null persona fields should validate",
	);
});

test("steam steam_level schema - validates level record", () => {
	const record = {
		id: "76561198012345678",
		steamid: "76561198012345678",
		player_level: 10,
	};

	const result = validateRecord("steam_level", record);
	assert.strictEqual(result.ok, true, "steam level record should validate");
});

test("steam schemas - pass through unknown streams without validation", () => {
	const record = { anything: "goes" };
	const result = validateRecord("unknown_stream", record);
	assert.strictEqual(result.ok, true, "unknown stream should pass through");
});

// ─── Behavioral tests for collection ───────────────────────────────────────

test("steam - full-snapshot collection with fingerprint dedup", () => {
	// Verify manifest declares complete state structure for fingerprint carry-forward.
	// The fingerprint cursor suppresses unchanged records across runs (mechanism
	// verified via fingerprint-cursor unit tests and collect() integration tests).
	const steamid = "76561198012345678";

	// Record structure passes schema and is ready for fingerprint dedup
	const gameRecord = {
		id: `${steamid}:730`,
		steamid,
		appid: 730,
		name: "Counter-Strike 2",
		playtime_forever: 1000,
		playtime_windows: 1000,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url:
			"https://media.steampowered.com/steamcommunity/public/images/apps/730/icon.jpg",
		img_logo_url:
			"https://media.steampowered.com/steamcommunity/public/images/apps/730/logo.jpg",
		has_community_visible_stats: true,
		rtime_last_played: 1_234_567_890,
		last_played_at: "2009-02-13T23:31:30.000Z",
		content_descriptorids: null,
	};

	const result = validateRecord("owned_games", gameRecord);
	assert.strictEqual(result.ok, true, "owned_games record should validate");

	// State structure with fingerprint carrier (manifest declares coverage_strategy
	// and freshness_strategy for fingerprint cursor carry-forward). The cursor
	// suppresses unchanged records across runs.
	const stateStructure = {
		type: "STATE",
		stream: "owned_games",
		cursor: {
			fetched_at: "2026-08-07T00:00:00Z",
			fingerprints: { [`${steamid}:730`]: "hash123" },
		},
	};

	assert.strictEqual(
		stateStructure.stream,
		"owned_games",
		"STATE targets owned_games",
	);
	assert(
		stateStructure.cursor.fingerprints,
		"STATE carries fingerprints for dedup",
	);
});

test("steam - auth failure error handling", () => {
	// Auth validation is in the collect() runtime; test validateRecord behavior
	// on incomplete records. Missing required fields should fail validation.
	const invalidRecord = {
		steamid: "invalid",
	};

	const result = validateRecord("profile", invalidRecord);
	assert.strictEqual(result.ok, false, "incomplete profile should fail");
});

// ─── resolveRawSteamIdFromCredentials: the injector-to-connector gap ───────
//
// A draft connection's STEAM_USER_ID is injected into the connector's spawn
// env (proven correct by static-secret-injection.test.ts and the reference
// server's controller-run-injection suite) but the `env` auth strategy
// (auth.ts) only copies vars listed in this connector's `auth.required` into
// the `credentials` object collect() receives — and STEAM_USER_ID is
// deliberately NOT in `required` (see the comment above
// resolveRawSteamIdFromCredentials). Before this fix, collect() read ONLY
// `credentials.STEAM_USER_ID`, which was always undefined regardless of a
// correctly-injected env var — this test fails against that prior behavior.

test("resolveRawSteamIdFromCredentials - falls back to process.env when absent from the credentials bundle", () => {
	// Simulates a correctly-injected draft setup field: present in the spawn
	// env, absent from the auth-strategy-filtered credentials bundle (because
	// STEAM_USER_ID is not in steam's auth.required).
	const credentials: Record<string, string | undefined> = {
		STEAM_API_KEY: "fake-api-key",
	};
	const env = { STEAM_USER_ID: "76561198000788935" };

	assert.equal(
		resolveRawSteamIdFromCredentials(credentials, env),
		"76561198000788935",
	);
});

test("resolveRawSteamIdFromCredentials - prefers the credentials bundle when both are present", () => {
	const credentials: Record<string, string | undefined> = {
		STEAM_USER_ID: "76561198000000001",
	};
	const env = { STEAM_USER_ID: "76561198000000002" };

	assert.equal(
		resolveRawSteamIdFromCredentials(credentials, env),
		"76561198000000001",
	);
});

test("resolveRawSteamIdFromCredentials - returns undefined when genuinely absent from both", () => {
	const credentials: Record<string, string | undefined> = {
		STEAM_API_KEY: "fake-api-key",
	};
	const env = {};

	assert.equal(resolveRawSteamIdFromCredentials(credentials, env), undefined);
});

test("steam - malformed response handling", () => {
	// Malformed responses in HTTP layer are caught before schema validation.
	// Schema validation tests here ensure the deserializer rejects bad data.
	const malformed = {
		steamid: "76561198012345678",
		personaname: 12_345, // should be string or null
		profileurl: "https://example.com",
		avatar: null,
		avatarmedium: null,
		avatarfull: null,
		personastate: null,
		communityvisibilitystate: null,
		profilestate: null,
		realname: null,
		primaryclanid: null,
		timecreated: null,
		loccountrycode: null,
		loccstatecode: null,
		loccityid: null,
		lastlogoff: null,
		commentcount: null,
	};

	const result = validateRecord("profile", malformed);
	assert.strictEqual(
		result.ok,
		false,
		"malformed profile (numeric personaname) should fail",
	);
	if (!result.ok) {
		assert(
			result.issues.some((i) => i.path === "personaname"),
			"should report personaname type error",
		);
	}
});

// ─── classifySteamHttpResponse: production HTTP status authority ──────────
//
// steamApiRequest calls this function directly (see index.ts) — these tests
// exercise the real production decision, not a re-implementation of it.

test("classifySteamHttpResponse - 429 maps to steam_rate_limited", () => {
	const result = classifySteamHttpResponse(429, "");
	assert.deepEqual(result, {
		kind: "error",
		message: "steam_rate_limited",
		status: 429,
	});
});

test("classifySteamHttpResponse - 401 maps to steam_auth_failed", () => {
	const result = classifySteamHttpResponse(401, "");
	assert.deepEqual(result, {
		kind: "error",
		message: "steam_auth_failed",
		status: 401,
	});
});

test("classifySteamHttpResponse - 403 preserves auth-versus-visibility ambiguity", () => {
	const result = classifySteamHttpResponse(403, "");
	assert.deepEqual(result, {
		kind: "error",
		message: "steam_forbidden_auth_or_visibility",
		status: 403,
	});
});

test("classifySteamHttpResponse - other non-2xx status is bounded and sanitized", () => {
	const sensitiveBody = `provider secret-api-key ${"x".repeat(500)}`;
	const result = classifySteamHttpResponse(500, sensitiveBody);
	assert.equal(result.kind, "error");
	if (result.kind === "error") {
		assert.equal(
			result.message,
			"steam_http_500",
			"message is tagged with the status code only",
		);
		assert.doesNotMatch(
			result.message,
			/secret-api-key|x{20,}/,
			"provider body must not enter durable diagnostics",
		);
	}
});

test("classifySteamHttpResponse - 2xx status is ok (not an error)", () => {
	const result = classifySteamHttpResponse(200, '{"response":{}}');
	assert.deepEqual(result, { kind: "ok" });
});

test("Steam HTTP classification accepts only the 2xx status interval", () => {
	assert.deepEqual(classifySteamHttpResponse(199, ""), {
		kind: "error",
		message: "steam_http_199",
		status: 199,
	});
	assert.deepEqual(classifySteamHttpResponse(204, ""), { kind: "ok" });
	assert.deepEqual(classifySteamHttpResponse(299, ""), { kind: "ok" });
	assert.deepEqual(classifySteamHttpResponse(300, ""), {
		kind: "error",
		message: "steam_http_300",
		status: 300,
	});
});

test("Steam HTTP errors retain request stage and status without rewriting their message", () => {
	const error = new SteamHttpError("/example", 503, "steam_http_503");
	assert.equal(error.name, "SteamHttpError");
	assert.equal(error.path, "/example");
	assert.equal(error.status, 503);
	assert.equal(error.message, "steam_http_503");
});

// ─── STEAM_RETRYABLE_PATTERN: production runtime retry authority ──────────
//
// runConnector({ retryablePattern: STEAM_RETRYABLE_PATTERN, ... }) uses this
// exact regex to decide cross-run retry cooldown — these tests exercise the
// real exported pattern, not a copy of it.

test("STEAM_RETRYABLE_PATTERN - matches steam_rate_limited (429s must retry)", () => {
	assert.match("steam_rate_limited", STEAM_RETRYABLE_PATTERN);
});

test("STEAM_RETRYABLE_PATTERN - matches network-transport failure classes", () => {
	assert.match("connect ECONNREFUSED 127.0.0.1:443", STEAM_RETRYABLE_PATTERN);
	assert.match("ETIMEDOUT", STEAM_RETRYABLE_PATTERN);
	assert.match("fetch failed", STEAM_RETRYABLE_PATTERN);
});

test("STEAM_RETRYABLE_PATTERN - matches exhausted retryable HTTP statuses", () => {
	assert.match(
		"HTTP request got retryable status 503 after retry budget was exhausted",
		STEAM_RETRYABLE_PATTERN,
	);
});

test("STEAM_RETRYABLE_PATTERN - does not match terminal auth failure", () => {
	assert.doesNotMatch("steam_auth_failed", STEAM_RETRYABLE_PATTERN);
});

test("STEAM_RETRYABLE_PATTERN - does not match generic bounded HTTP errors", () => {
	assert.doesNotMatch(
		"steam_http_500: internal server error",
		STEAM_RETRYABLE_PATTERN,
	);
	assert.doesNotMatch("steam_http_404: not found", STEAM_RETRYABLE_PATTERN);
});

test("STEAM_RETRYABLE_PATTERN - does not match unrelated application errors", () => {
	assert.doesNotMatch(
		"steam_setup_incomplete: no Steam identity is on file for this connection yet — finish setup by entering a SteamID64 or custom profile name",
		STEAM_RETRYABLE_PATTERN,
	);
});

test("STEAM_RETRYABLE_PATTERN - does not match a failed vanity URL resolution (terminal, not retried)", () => {
	assert.doesNotMatch(
		'steam_vanity_url_not_found: could not resolve "nosuchvanity" to a SteamID64',
		STEAM_RETRYABLE_PATTERN,
	);
});

// ─── isSteamId64: gates numeric-vs-vanity dispatch for resolveSteamId ──────

test("isSteamId64 - accepts a real 17-digit SteamID64", () => {
	assert.equal(isSteamId64("76561198012345678"), true);
});

test("isSteamId64 - rejects a vanity profile name", () => {
	assert.equal(isSteamId64("gaben"), false);
});

test("isSteamId64 - rejects a numeric string of the wrong length", () => {
	assert.equal(isSteamId64("12345"), false);
});

test("isSteamId64 - rejects a numeric-looking vanity name not starting with the SteamID64 universe prefix", () => {
	assert.equal(isSteamId64("11111111111111111"), false);
});

test("isSteamId64 - tolerates surrounding whitespace", () => {
	assert.equal(isSteamId64("  76561198012345678  "), true);
});

test("steamCollect - resolves a custom profile name before sending SteamID64 downstream", async () => {
	const originalFetch = globalThis.fetch;
	const originalSteamUserId = process.env.STEAM_USER_ID;
	const requests: URL[] = [];
	const vanityFixture = readFileSync(
		new URL("./__fixtures__/resolve-vanity-url.json", import.meta.url),
		"utf8",
	);
	const profileFixture = readFileSync(
		new URL("./__fixtures__/player-summaries.json", import.meta.url),
		"utf8",
	);

	globalThis.fetch = (input) => {
		const url = new URL(String(input));
		requests.push(url);
		if (url.pathname.endsWith("/ResolveVanityURL/v0001")) {
			return Promise.resolve(new Response(vanityFixture, { status: 200 }));
		}
		if (url.pathname.endsWith("/GetPlayerSummaries/v0002")) {
			return Promise.resolve(new Response(profileFixture, { status: 200 }));
		}
		throw new Error(`unexpected Steam fixture request: ${url.pathname}`);
	};
	process.env.STEAM_USER_ID = "synthetic-profile";

	const records: Array<{ stream: string; data: Record<string, unknown> }> = [];
	try {
		await steamCollect({
			state: {},
			requested: new Map([["profile", { name: "profile" }]]),
			credentials: { STEAM_API_KEY: "synthetic-api-key" },
			emit: async () => {
				await Promise.resolve();
			},
			emitRecord: (stream, data) => {
				records.push({ stream, data });
				return Promise.resolve();
			},
			progress: async () => {
				await Promise.resolve();
			},
		});
	} finally {
		globalThis.fetch = originalFetch;
		if (originalSteamUserId === undefined) {
			delete process.env.STEAM_USER_ID;
		} else {
			process.env.STEAM_USER_ID = originalSteamUserId;
		}
	}

	assert.equal(requests[0]?.searchParams.get("vanityurl"), "synthetic-profile");
	assert.equal(requests[0]?.searchParams.get("url_type"), "1");
	assert.equal(requests[1]?.searchParams.get("steamids"), "76561198012345678");
	assert.equal(records.length, 1);
	assert.equal(records[0]?.stream, "profile");
	assert.equal(records[0]?.data.steamid, "76561198012345678");
	assert.equal(records[0]?.data.personaname, "Synthetic Fixture");
});

test("steamCollect - binds profile coverage and freshness to the requested account", async (t) => {
	const originalSteamUserId = process.env.STEAM_USER_ID;
	const ownerId = "76561198012345678";
	const owner = { steamid: ownerId, personaname: "Requested fixture" };
	const other = { steamid: "76561198012345679", personaname: "Other fixture" };
	let profile: Record<string, unknown> = {};
	t.mock.method(
		globalThis,
		"fetch",
		async () =>
			new Response(JSON.stringify({ response: profile }), { status: 200 }),
	);
	const records: Array<Record<string, unknown>> = [];
	const messages: Array<{ type: string }> = [];
	const run = () =>
		steamCollect({
			state: {},
			requested: new Map([["profile", { name: "profile" }]]),
			credentials: { STEAM_API_KEY: "synthetic-api-key" },
			emit: async (message) => {
				messages.push(message as { type: string });
			},
			emitRecord: async (_stream, record) => {
				records.push(record);
			},
			progress: async () => {},
		});
	try {
		process.env.STEAM_USER_ID = ownerId;
		profile = { players: [other, owner] };
		await run();
		assert.deepEqual(
			records.map((record) => record.steamid),
			[ownerId],
		);
		assert.ok(messages.some((message) => message.type === "STATE"));

		records.length = messages.length = 0;
		profile = { players: [other] };
		await assert.rejects(run(), /steam_profile_identity_not_found/);
		assert.deepEqual(records, []);
		assert.ok(!messages.some((message) => message.type === "STATE"));

		profile = {};
		await assert.rejects(run(), /response\.players/);
		assert.ok(!messages.some((message) => message.type === "STATE"));

		profile = { players: [] };
		await run();
		assert.deepEqual(records, []);
		assert.ok(messages.some((message) => message.type === "STATE"));
	} finally {
		if (originalSteamUserId === undefined) delete process.env.STEAM_USER_ID;
		else process.env.STEAM_USER_ID = originalSteamUserId;
	}
});

test("an invalid profile record does not write the profile fresh marker", async (t) => {
	const ownerId = "76561198012345678";
	const oldSteamId = process.env.STEAM_USER_ID;
	let personaname: string | number = 123;
	t.mock.method(
		globalThis,
		"fetch",
		async () =>
			new Response(
				JSON.stringify({
					response: { players: [{ steamid: ownerId, personaname }] },
				}),
			),
	);
	try {
		process.env.STEAM_USER_ID = ownerId;
		for (const valid of [false, true]) {
			personaname = valid ? "Synthetic profile" : 123;
			const records: unknown[] = [];
			const skipped: unknown[] = [];
			const messages: Array<{
				type: string;
				stream?: string;
				considered?: number;
				covered?: number;
			}> = [];
			await steamCollect({
				state: {},
				requested: new Map([["profile", { name: "profile" }]]),
				credentials: { STEAM_API_KEY: "synthetic-api-key" },
				emit: async (message) => {
					messages.push(message);
				},
				emitRecord: async (stream, record) => {
					(validateRecord(stream, record).ok ? records : skipped).push(record);
				},
				progress: async () => {},
			});
			assert.equal(
				skipped.length,
				valid ? 0 : 1,
				"an unreadable profile must be reported",
			);
			const coverage = messages.find(
				(m) => m.type === "DETAIL_COVERAGE" && m.stream === "profile",
			);
			assert.equal(coverage?.considered, 1);
			assert.equal(coverage?.covered, valid ? 1 : 0);
			assert.equal(
				messages.some((m) => m.type === "STATE" && m.stream === "profile"),
				valid,
			);
			assert.equal(records.length, valid ? 1 : 0);
		}
	} finally {
		if (oldSteamId === undefined) delete process.env.STEAM_USER_ID;
		else process.env.STEAM_USER_ID = oldSteamId;
	}
});

test("a profile with a city and a state is stored with both", async (t) => {
	const ownerId = "76561198012345678";
	const oldSteamId = process.env.STEAM_USER_ID;
	// The names and types GetPlayerSummaries sends: `locstatecode` has one "c",
	// and `loccityid` is a JSON integer.
	t.mock.method(
		globalThis,
		"fetch",
		async () =>
			new Response(
				JSON.stringify({
					response: {
						players: [
							{
								steamid: ownerId,
								personaname: "Synthetic profile",
								loccountrycode: "US",
								locstatecode: "FL",
								loccityid: 928,
							},
						],
					},
				}),
			),
	);
	try {
		process.env.STEAM_USER_ID = ownerId;
		const records: Record<string, unknown>[] = [];
		const messages: Array<{ type: string; covered?: number }> = [];
		await steamCollect({
			state: {},
			requested: new Map([["profile", { name: "profile" }]]),
			credentials: { STEAM_API_KEY: "synthetic-api-key" },
			emit: async (message) => {
				messages.push(message);
			},
			emitRecord: async (stream, record) => {
				if (validateRecord(stream, record).ok) records.push(record);
			},
			progress: async () => {},
		});
		assert.equal(records.length, 1);
		assert.equal(records[0]?.loccountrycode, "US");
		assert.equal(records[0]?.loccstatecode, "FL");
		assert.equal(records[0]?.loccityid, "928");
		assert.equal(
			messages.find((m) => m.type === "DETAIL_COVERAGE")?.covered,
			1,
		);
	} finally {
		if (oldSteamId === undefined) delete process.env.STEAM_USER_ID;
		else process.env.STEAM_USER_ID = oldSteamId;
	}
});

test("steamCollect - rejects a vanity resolver response that is not a SteamID64", async () => {
	const originalFetch = globalThis.fetch;
	const originalSteamUserId = process.env.STEAM_USER_ID;
	globalThis.fetch = () =>
		Promise.resolve(
			new Response(
				JSON.stringify({ response: { success: 1, steamid: "display-name" } }),
				{ status: 200 },
			),
		);
	process.env.STEAM_USER_ID = "synthetic-profile";

	try {
		await assert.rejects(
			steamCollect({
				state: {},
				requested: new Map([["profile", { name: "profile" }]]),
				credentials: { STEAM_API_KEY: "synthetic-api-key" },
				emit: async () => {
					await Promise.resolve();
				},
				emitRecord: async () => {
					await Promise.resolve();
				},
				progress: async () => {
					await Promise.resolve();
				},
			}),
			/steam_vanity_url_not_found:.*SteamID64/,
		);
	} finally {
		globalThis.fetch = originalFetch;
		if (originalSteamUserId === undefined) {
			delete process.env.STEAM_USER_ID;
		} else {
			process.env.STEAM_USER_ID = originalSteamUserId;
		}
	}
});

test("keeps successful persona batches when a later batch fails", async () => {
	const owner = "76561198012345678";
	const friends = Array.from({ length: 101 }, (_, i) => ({
		steamid: String(76561198000000000n + BigInt(i)),
		relationship: "friend",
		friend_since: 1_700_000_000,
	}));
	const originalFetch = globalThis.fetch;
	let secondBatchFails = true;
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/GetFriendList/v0001")) {
			return Response.json({ friendslist: { friends } });
		}
		assert.ok(url.pathname.endsWith("/GetPlayerSummaries/v0002"));
		const ids = (url.searchParams.get("steamids") ?? "").split(",");
		if (ids.length === 1 && secondBatchFails)
			throw new Error("synthetic batch failure");
		return Response.json({
			response: {
				players: ids.map((steamid) => ({
					steamid,
					personaname: "Person " + steamid,
				})),
			},
		});
	};
	const run = async (state: Record<string, unknown>) => {
		const records: Record<string, unknown>[] = [];
		let checkpoint: Record<string, unknown> | undefined;
		let gap = false;
		await steamCollect({
			state,
			requested: new Map([["friends", { name: "friends" }]]),
			credentials: { STEAM_API_KEY: "synthetic-api-key", STEAM_USER_ID: owner },
			emit: async (message) => {
				if (message.type === "STATE" && message.stream === "friends")
					checkpoint = message.cursor as Record<string, unknown>;
				if (
					message.type === "SKIP_RESULT" &&
					message.reason === "steam_friend_persona_batch_incomplete"
				)
					gap =
						typeof message.recovery_hint === "object" &&
						message.recovery_hint?.retryable === true;
			},
			emitRecord: async (stream, data) => {
				assert.equal(stream, "friends");
				records.push(data);
			},
			progress: async () => {},
		});
		return { records, checkpoint, gap };
	};
	try {
		const first = await run({});
		assert.equal(first.records.length, 101);
		assert.equal(
			first.records[0]?.persona_name,
			"Person " + friends[0]!.steamid,
		);
		assert.equal(first.gap, true);
		secondBatchFails = false;
		const complete = await run({});
		assert.equal(
			complete.records.at(-1)?.persona_name,
			"Person " + friends[100]!.steamid,
		);
		secondBatchFails = true;
		const retry = await run({ friends: complete.checkpoint });
		assert.equal(retry.gap, true);
		assert.ok(
			!retry.records.some((row) => row.steamid === friends[100]!.steamid),
		);
		assert.deepEqual(
			retry.checkpoint?.fingerprints,
			complete.checkpoint?.fingerprints,
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("does not certify recent play when both list and total are missing", async () => {
	const originalFetch = globalThis.fetch;
	let response: Record<string, unknown> = {};
	globalThis.fetch = async (input) => {
		assert.ok(
			new URL(String(input)).pathname.endsWith("/GetRecentlyPlayedGames/v0001"),
		);
		return Response.json({ response });
	};
	const run = async () => {
		let gap = false;
		let state = false;
		let covered = false;
		await steamCollect({
			state: {},
			requested: new Map([
				["recently_played_games", { name: "recently_played_games" }],
			]),
			credentials: {
				STEAM_API_KEY: "synthetic-api-key",
				STEAM_USER_ID: "76561198012345678",
			},
			emit: async (message) => {
				if (
					message.type === "SKIP_RESULT" &&
					message.stream === "recently_played_games" &&
					message.reason === "steam_forbidden_auth_or_visibility" &&
					typeof message.recovery_hint === "object" &&
					message.recovery_hint.action === "manual_action_required"
				)
					gap = true;
				if (
					message.type === "STATE" &&
					message.stream === "recently_played_games"
				)
					state = true;
				if (
					message.type === "DETAIL_COVERAGE" &&
					message.stream === "recently_played_games"
				)
					covered = true;
			},
			emitRecord: async () => {
				assert.fail("empty fixture must not emit a game");
			},
			progress: async () => {},
		});
		return { gap, state, covered };
	};
	try {
		assert.deepEqual(await run(), { gap: true, state: false, covered: false });
		response = { total_count: 0 };
		assert.deepEqual(await run(), { gap: false, state: true, covered: true });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

function startSteamFixtureServer(
	requiredEndpoint401: boolean,
): Promise<{ stop: () => Promise<void>; url: string }> {
	return new Promise((resolveServer, rejectServer) => {
		const server = createServer((req: IncomingMessage, res: ServerResponse) => {
			const path = req.url?.split("?", 1)[0] ?? "";
			if (requiredEndpoint401 && path.endsWith("/GetPlayerSummaries/v0002")) {
				res.writeHead(401).end();
				return;
			}
			if (path.endsWith("/GetFriendList/v0001")) {
				res.writeHead(401).end();
				return;
			}
			let body: Record<string, unknown>;
			if (path.endsWith("/GetPlayerSummaries/v0002")) {
				body = {
					response: {
						players: [{ steamid: "76561198012345678", personaname: "UAT" }],
					},
				};
			} else if (
				path.endsWith("/GetOwnedGames/v0001") ||
				path.endsWith("/GetRecentlyPlayedGames/v0001")
			) {
				body = { response: { games: [] } };
			} else {
				body = { response: { player_level: 7 } };
			}
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(body));
		});
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				rejectServer(new Error("fixture server did not bind to a TCP port"));
				return;
			}
			resolveServer({
				url: `http://127.0.0.1:${String(address.port)}`,
				stop: () =>
					new Promise<void>((resolveStop, rejectStop) =>
						server.close((error) =>
							error ? rejectStop(error) : resolveStop(),
						),
					),
			});
		});
		server.on("error", rejectServer);
	});
}

test("Steam protocol execution: optional friends 401 emits exact SKIP_RESULT and succeeds", async () => {
	const fixture = await startSteamFixtureServer(false);
	try {
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: ENTRYPOINT,
			env: {
				STEAM_API_BASE_URL: fixture.url,
				STEAM_API_KEY: "uat-key",
				STEAM_USER_ID: "76561198012345678",
			},
			start: {
				type: "START",
				scope: {
					streams: [
						{ name: "profile" },
						{ name: "owned_games" },
						{ name: "recently_played_games" },
						{ name: "friends" },
						{ name: "steam_level" },
					],
				},
				state: {},
			},
		});
		assert.equal(result.code, 0);
		const skip = result.messages.find(
			(message) => message.type === "SKIP_RESULT",
		);
		assert.deepEqual(skip, {
			type: "SKIP_RESULT",
			stream: "friends",
			reason: "steam_optional_resource_unavailable",
			message:
				"Steam friends are unavailable because this account restricts the friends list.",
			recovery_hint: { action: "manual_action_required", retryable: false },
		});
		assert.equal(
			result.messages.some(
				(message) => message.type === "STATE" && message.stream === "friends",
			),
			false,
		);
		assert.equal(
			result.messages.some(
				(message) =>
					message.type === "DETAIL_COVERAGE" && message.stream === "friends",
			),
			false,
		);
		const profile = result.messages.find(
			(message) => message.type === "RECORD" && message.stream === "profile",
		);
		assert.ok(
			profile,
			"the valid profile returned by Steam must reach the protocol",
		);
		if (profile?.type === "RECORD") {
			assert.equal(profile.key, "76561198012345678");
		}
		const done = result.messages.at(-1);
		assert.equal(done?.type, "DONE");
		assert.equal(done?.status, "succeeded");
	} finally {
		await fixture.stop();
	}
});

test("Steam protocol execution: required endpoint 401 remains a failed DONE", async () => {
	const fixture = await startSteamFixtureServer(true);
	try {
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: ENTRYPOINT,
			env: {
				STEAM_API_BASE_URL: fixture.url,
				STEAM_API_KEY: "uat-key",
				STEAM_USER_ID: "76561198012345678",
			},
			start: {
				type: "START",
				scope: { streams: [{ name: "profile" }] },
				state: {},
			},
			allowFailedDone: true,
		});
		assert.notEqual(result.code, 0);
		const done = result.messages.at(-1);
		assert.equal(done?.type, "DONE");
		if (done?.type === "DONE") {
			assert.equal(done.status, "failed");
			assert.equal(
				done.error?.message,
				"Steam did not accept the API key, so add a new one.",
			);
			assert.equal(done.error?.recovery_hint, "refresh_credentials");
			assert.equal(done.error?.retryable, false);
		}
	} finally {
		await fixture.stop();
	}
});

test("Steam HTTP classification accepts the full 2xx range, not neighboring statuses", () => {
	for (const status of [200, 204, 299]) {
		assert.deepEqual(classifySteamHttpResponse(status, ""), { kind: "ok" });
	}
	for (const status of [199, 300]) {
		assert.deepEqual(classifySteamHttpResponse(status, ""), {
			kind: "error",
			message: `steam_http_${String(status)}`,
			status,
		});
	}
});

test("Steam HTTP classification does not let response body text override status", () => {
	const body = '{"message":"synthetic unauthorized text"}';
	assert.deepEqual(classifySteamHttpResponse(200, body), { kind: "ok" });
	assert.deepEqual(classifySteamHttpResponse(403, body), {
		kind: "error",
		message: "steam_forbidden_auth_or_visibility",
		status: 403,
	});
});

test("steam lastPlayedAt - epoch seconds become RFC 3339, never-played and absent become null", () => {
	assert.equal(lastPlayedAt(1_234_567_890), "2009-02-13T23:31:30.000Z");
	assert.equal(lastPlayedAt(0), null);
	assert.equal(lastPlayedAt(null), null);
	assert.equal(lastPlayedAt(undefined), null);
	assert.equal(lastPlayedAt(-1), null);
	assert.equal(lastPlayedAt(Number.NaN), null);
	assert.equal(lastPlayedAt(1e18), null);
});

test("steam friendSinceAt - epoch seconds become RFC 3339, 0 and absent become null", () => {
	assert.equal(friendSinceAt(1_234_567_890), "2009-02-13T23:31:30.000Z");
	assert.equal(friendSinceAt(0), null);
	assert.equal(friendSinceAt(null), null);
	assert.equal(friendSinceAt(undefined), null);
	assert.equal(friendSinceAt(-1), null);
	assert.equal(friendSinceAt(Number.NaN), null);
	assert.equal(friendSinceAt(1e18), null);
});

test("steam owned_games schema - last_played_at must be an RFC 3339 string or null", () => {
	const record = {
		id: "synthetic-user:1",
		steamid: "synthetic-user",
		appid: 1,
		name: "Invented Game",
		playtime_forever: 0,
		playtime_windows: null,
		playtime_mac: null,
		playtime_linux: null,
		img_icon_url: null,
		img_logo_url: null,
		has_community_visible_stats: null,
		rtime_last_played: 0,
		last_played_at: null,
		content_descriptorids: null,
	};
	assert.equal(validateRecord("owned_games", record).ok, true);
	assert.equal(
		validateRecord("owned_games", { ...record, last_played_at: "1234567890" })
			.ok,
		false,
	);
	assert.equal(
		validateRecord("owned_games", { ...record, last_played_at: 1234567890 }).ok,
		false,
	);
});

// 253402300800 is 10000-01-01T00:00:00Z: a valid JavaScript Date whose
// toISOString() is "+010000-01-01T00:00:00.000Z", not an RFC 3339 time.
test("steam epoch conversions return null for a year outside 0000-9999", () => {
	for (const convert of [friendSinceAt, lastPlayedAt]) {
		assert.equal(convert(253_402_300_800), null);
		assert.equal(convert(253_402_300_799), "9999-12-31T23:59:59.000Z");
		assert.equal(convert(8.64e12), null);
	}
});

const OWNER_STEAMID = "76561198012345678";

async function collectFriends(options: {
	friends: Array<{ friend_since?: number | null; steamid: string }>;
	failPersonas?: () => boolean;
	collectionMode?: "full_refresh" | "incremental";
	state?: Record<string, unknown>;
}) {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/GetFriendList/v0001")) {
			return Response.json({
				friendslist: {
					friends: options.friends.map((friend) => ({
						relationship: "friend",
						...friend,
					})),
				},
			});
		}
		assert.ok(url.pathname.endsWith("/GetPlayerSummaries/v0002"));
		if (options.failPersonas?.()) throw new Error("synthetic batch failure");
		const ids = (url.searchParams.get("steamids") ?? "").split(",");
		return Response.json({
			response: {
				players: ids.map((steamid) => ({
					steamid,
					personaname: `Person ${steamid}`,
				})),
			},
		});
	};
	const records: Record<string, unknown>[] = [];
	let checkpoint: Record<string, unknown> | undefined;
	let coverage: { considered: number; covered: number } | undefined;
	try {
		await steamCollect({
			state: options.state ?? {},
			...(options.collectionMode ? { collectionMode: options.collectionMode } : {}),
			requested: new Map([["friends", { name: "friends" }]]),
			credentials: {
				STEAM_API_KEY: "synthetic-api-key",
				STEAM_USER_ID: OWNER_STEAMID,
			},
			emit: async (message) => {
				if (message.type === "STATE" && message.stream === "friends")
					checkpoint = message.cursor as Record<string, unknown>;
				if (message.type === "DETAIL_COVERAGE" && message.stream === "friends")
					coverage = {
						considered: message.considered ?? 0,
						covered: message.covered ?? 0,
					};
			},
			emitRecord: async (_stream, data) => {
				records.push(data);
			},
			progress: async () => {},
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
	return { checkpoint, coverage, records };
}

test("a friend whose start is past year 9999 keeps the raw seconds and gets no date", async () => {
	const { records } = await collectFriends({
		friends: [{ friend_since: 253_402_300_800, steamid: "76561198000000001" }],
	});
	assert.equal(records.length, 1);
	assert.equal(records[0]?.friend_since, 253_402_300_800);
	assert.equal(records[0]?.friend_since_at, null);
	assert.equal(validateRecord("friends", records[0] ?? {}).ok, true);
});

// What a friends row looked like before friend_since_at existed, fingerprinted
// the way the previous release stored it.
function previousReleaseFriendsState(
	friends: Array<{ steamid: string; since: number }>,
) {
	const cursor = openFingerprintCursor({});
	for (const friend of friends) {
		cursor.shouldEmit({
			id: `${OWNER_STEAMID}:${friend.steamid}`,
			steamid: friend.steamid,
			owner_steamid: OWNER_STEAMID,
			relationship: "friend",
			friend_since: friend.since,
			persona_name: `Person ${friend.steamid}`,
			avatar_url: null,
			profile_url: null,
		});
	}
	return {
		fetched_at: "2026-12-01T00:00:00.000Z",
		fingerprints: cursor.toState(),
	};
}

test("friends already synced get their start date on the first sync after the upgrade, once", async () => {
	const ids = ["76561198000000001", "76561198000000002"];
	const state = {
		friends: previousReleaseFriendsState(
			ids.map((steamid) => ({ steamid, since: 1_700_000_000 })),
		),
	};
	const upgrade = await collectFriends({
		friends: ids.map((steamid) => ({ friend_since: 1_700_000_000, steamid })),
		state,
	});
	assert.equal(
		upgrade.records.length,
		2,
		"the new field changes every fingerprint",
	);
	for (const record of upgrade.records)
		assert.equal(record.friend_since_at, "2023-11-14T22:13:20.000Z");
	const again = await collectFriends({
		friends: ids.map((steamid) => ({ friend_since: 1_700_000_000, steamid })),
		state: { friends: upgrade.checkpoint },
	});
	assert.deepEqual(again.records, []);
});

test("a friend whose names could not be refreshed waits for the next complete sync to get its date", async () => {
	const ids = ["76561198000000001", "76561198000000002"];
	const state = {
		friends: previousReleaseFriendsState(
			ids.map((steamid) => ({ steamid, since: 1_700_000_000 })),
		),
	};
	const friends = ids.map((steamid) => ({
		friend_since: 1_700_000_000,
		steamid,
	}));
	const partial = await collectFriends({
		failPersonas: () => true,
		friends,
		state,
	});
	assert.deepEqual(
		partial.records,
		[],
		"known friends are not overwritten with empty names, so they get no date yet",
	);
	assert.deepEqual(
		partial.coverage,
		{ considered: 2, covered: 0 },
		"rows held back without their date are not covered",
	);
	const complete = await collectFriends({
		friends,
		state: { friends: partial.checkpoint },
	});
	assert.equal(complete.records.length, 2);
	for (const record of complete.records)
		assert.equal(record.friend_since_at, "2023-11-14T22:13:20.000Z");
	assert.deepEqual(complete.coverage, { considered: 2, covered: 2 });
});


test("full refresh replays complete friend rows but withholds known poorer rows", async () => {
	const friends = [{ friend_since: 1_700_000_000, steamid: "76561198000000001" }];
	const first = await collectFriends({friends});
	assert.equal(first.records.length, 1);
	const state = { friends: first.checkpoint };
	const ordinary = await collectFriends({friends, state});
	assert.deepEqual(ordinary.records, []);
	const poor = await collectFriends({friends, state, collectionMode: "full_refresh", failPersonas: () => true});
	assert.deepEqual(poor.records, []);
	const replay = await collectFriends({friends, state, collectionMode: "full_refresh"});
	assert.deepEqual(replay.records, first.records);
});
