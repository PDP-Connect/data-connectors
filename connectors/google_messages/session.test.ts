// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
	createFakeMessagesWeb,
	type FakeMessagesWeb,
} from "./fake-messages-web.ts";
import {
	ensureSession,
	probeSession,
	QUIET_URL,
	SIGN_IN_MESSAGE,
	SIGN_IN_URL,
} from "./session.ts";

const fakes: FakeMessagesWeb[] = [];
afterEach(() => {
	for (const fake of fakes.splice(0)) fake.settle();
});

function web() {
	const fake = createFakeMessagesWeb({});
	fakes.push(fake);
	return fake;
}

/** The hooks of a run; `onAsk` is the person acting on the handoff. */
function hooks(fake: FakeMessagesWeb, onAsk: () => void) {
	const asked: string[] = [];
	type Args = Parameters<typeof ensureSession>[0];
	const args = {
		assist: (request: { message: string }) => {
			asked.push(request.message);
			onAsk();
			return Promise.resolve("assistance");
		},
		capture: null,
		completeAssistance: () => Promise.resolve(),
		page: fake.page,
		sendInteraction: () => Promise.reject(new Error("not used")),
	} as unknown as Args;
	return { args, asked };
}

test("the probe reads the pairing on the quiet page and loads no app", async () => {
	const fake = web();
	assert.equal(await probeSession({ page: fake.page }), true);
	assert.equal(fake.page.url(), QUIET_URL);
	fake.unpair();
	assert.equal(await probeSession({ page: fake.page }), false);
	fake.pair();
	fake.signOut();
	assert.equal(await probeSession({ page: fake.page }), false);
	assert.equal(fake.appLoads, 0);
});

test("a paired browser needs nobody", async () => {
	const fake = web();
	const { args, asked } = hooks(fake, () => assert.fail("nobody is needed"));
	await ensureSession(args);
	assert.deepEqual(asked, []);
});

test("an unpaired browser is handed to the person until it is paired", async () => {
	const fake = web();
	fake.unpair();
	const { args, asked } = hooks(fake, () => fake.pair());
	await ensureSession(args);
	assert.deepEqual(asked, [SIGN_IN_MESSAGE]);
	assert.equal(fake.page.url(), SIGN_IN_URL);
});

test("a person who does not pair ends the sync as not signed in", async () => {
	const fake = web();
	fake.unpair();
	const { args } = hooks(fake, () => assert.fail("no streamed handoff"));
	await assert.rejects(
		ensureSession({
			...args,
			assist: undefined,
			completeAssistance: undefined,
			sendInteraction: () =>
				Promise.resolve({
					request_id: "r",
					status: "success",
					type: "INTERACTION_RESPONSE",
				}),
		} as unknown as typeof args),
		{ code: "google_messages_session_missing" },
	);
});
