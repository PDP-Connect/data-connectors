// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type CollectContext,
	describeUnexpectedFailure,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	GoogleOAuthError,
	googleTokenRefreshFailure,
} from "../../packages/polyfill-connectors/src/google-oauth.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { GooglePeopleClient } from "./api.ts";
import { collectGoogleContacts, normalizeGoogleContactsTerminalError } from "./index.ts";

/** What the person sees when Google answers every request with `body`. */
async function stopAfter403(body: unknown) {
	const observe = watchConnectorRun();
	const ctx = {
		emit: (message: Parameters<CollectContext["emit"]>[0]) => {
			observe(message);
			return Promise.resolve();
		},
		emitRecord: () => Promise.resolve(),
		progress: () => Promise.resolve(),
		requested: new Map(["people", "contact_groups"].map((name) => [name, { name }])),
		state: {},
	} as unknown as CollectContext;
	const failure = await collectGoogleContacts(ctx, {
		clientFactory: (accessToken) =>
			new GooglePeopleClient({
				accessToken,
				fetch: () => Promise.resolve(Response.json(body, { status: 403 })),
			}),
		getAccessToken: () =>
			Promise.resolve({ accessToken: "synthetic", expiresAt: 0 }),
	}).then(
		() => assert.fail("the sync must stop"),
		(error: unknown) => error,
	);
	return normalizeGoogleContactsTerminalError({
		message: describeUnexpectedFailure(failure),
		retryable: true,
	});
}

test("a sign-in without the right to read asks for a new sign-in", async () => {
	// https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto
	const stop = await stopAfter403({
		error: {
			code: 403,
			// The reason can come late in a long answer.
			message: `Request had insufficient authentication scopes.${" ".repeat(500)}`,
			status: "PERMISSION_DENIED",
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.ErrorInfo",
					reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
					domain: "googleapis.com",
				},
			],
		},
	});
	assert.match(stop.message, /sign in again and allow/);
	assert.equal(stop.recovery_hint, "refresh_credentials");
	assert.equal(stop.retryable, false);
});

test("another refusal does not ask for a new sign-in", async () => {
	const stop = await stopAfter403({
		error: { code: 403, status: "PERMISSION_DENIED" },
	});
	assert.match(stop.message, /403/);
	assert.equal(stop.recovery_hint, undefined);
	assert.equal(stop.retryable, true);
});

test("a revoked Google sign-in asks for a new sign-in", () => {
	const stop = normalizeGoogleContactsTerminalError({
		message: describeUnexpectedFailure(new Error("google_contacts_auth_failed")),
		retryable: true,
	});
	assert.match(stop.message, /sign in again/i);
	assert.equal(stop.recovery_hint, "refresh_credentials");
	assert.equal(stop.retryable, false);
});

test("a rejected app registration does not ask for a new sign-in, a fault at Google is tried again", () => {
	const stopFor = (answer: GoogleOAuthError) => {
		const failure = googleTokenRefreshFailure("google_contacts", answer) as {
			code: string;
			retryable: boolean;
		};
		return normalizeGoogleContactsTerminalError({
			code: failure.code,
			message: describeUnexpectedFailure(failure),
			retryable: failure.retryable,
		});
	};
	const rejected = stopFor(
		new GoogleOAuthError(401, '{"error":"invalid_client"}'),
	);
	assert.match(rejected.message, /its setup needs fixing/);
	assert.equal(rejected.retryable, false);
	const unavailable = stopFor(new GoogleOAuthError(503, "backend_error"));
	assert.match(unavailable.message, /will be tried again/);
	assert.equal(unavailable.retryable, true);
});
