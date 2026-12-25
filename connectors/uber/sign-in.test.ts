// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import { ensureUberSession } from "../../packages/polyfill-connectors/src/auto-login/uber.ts";
import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { establishUberCollectOrigin, isUberSessionLive } from "./index.ts";

const TRIPS = "https://riders.uber.com/trips";
const SIGN_IN = "https://auth.uber.com/v2/?next_url=trips";

/** A browser that still holds Uber's session cookie, whatever Uber thinks of it. */
function browser(uber: { landsOn: string; listStatus?: number }) {
	let url = "about:blank";
	let asked = 0;
	const page = {
		url: () => url,
		goto: async () => {
			url = uber.landsOn;
			return null;
		},
		context: () => ({ cookies: async () => [{ name: "sid", value: "old" }] }),
		evaluate: async () => ({
			kind: "response",
			status: uber.listStatus ?? 200,
			body: "{}",
		}),
	} as unknown as Page;
	const signIn =
		(whenAsked: () => void): BrowserCollectContext["sendInteraction"] =>
		async (request) => {
			asked += 1;
			assert.equal(request.kind, "manual_action");
			whenAsked();
			return {
				type: "INTERACTION_RESPONSE",
				request_id: "request-1",
				status: "success",
			};
		};
	const ensure = (whenAsked: () => void = () => undefined): Promise<void> =>
		ensureUberSession({
			isLive: () => isUberSessionLive(page),
			page,
			sendInteraction: signIn(whenAsked),
		});
	return { asked: () => asked, ensure, page };
}

test("a session that Uber accepts asks for nothing", async () => {
	const { asked, ensure } = browser({ landsOn: TRIPS });
	await ensure();
	assert.equal(asked(), 0);
});

for (const [name, uber] of [
	["sends the browser to its sign-in page", { landsOn: SIGN_IN }],
	["refuses the trip list (401)", { landsOn: TRIPS, listStatus: 401 }],
	["refuses the trip list (403)", { landsOn: TRIPS, listStatus: 403 }],
] as const) {
	test(`Uber ${name}: the person is asked to sign in, once, and the sync goes on`, async () => {
		const live: { landsOn: string; listStatus?: number } = { ...uber };
		const { asked, ensure } = browser(live);
		await ensure(() => {
			live.landsOn = TRIPS;
			live.listStatus = 200;
		});
		assert.equal(asked(), 1);
	});
}

test("still signed out after the person answered: the sync says so", async () => {
	const { asked, ensure } = browser({ landsOn: SIGN_IN });
	await assert.rejects(ensure(), /^Error: uber_session_not_established/);
	assert.equal(asked(), 1);
});

test("a busy or failing Uber does not ask the person to sign in", async () => {
	for (const listStatus of [429, 503]) {
		const { asked, ensure } = browser({ landsOn: TRIPS, listStatus });
		await ensure();
		assert.equal(asked(), 0);
	}
	const elsewhere = browser({ landsOn: "https://www.uber.com/outage" });
	await assert.rejects(elsewhere.ensure(), /uber_transport_error/);
	assert.equal(elsewhere.asked(), 0);
});

test("the sign-in page is not reported as a network problem", async () => {
	const { page } = browser({ landsOn: SIGN_IN });
	await assert.rejects(
		establishUberCollectOrigin(page),
		/uber_session_expired \[origin navigation\]/,
	);
});
