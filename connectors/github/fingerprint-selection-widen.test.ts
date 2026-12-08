// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A `user` record the runtime dropped (outside the selection) must still be
 * sent once the selection widens: its fingerprint must not be saved on the
 * pass that dropped it.
 */

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	collectUser,
	createGithubHttpGovernor,
	type StreamCtx,
} from "./index.ts";

function mockGithub(t: TestContext): void {
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input.toString();
		if (!url.startsWith("https://api.github.com")) {
			return new Response("<html></html>", { status: 200 });
		}
		return new Response(
			JSON.stringify({
				id: 42,
				login: "octocat",
				public_repos: 0,
				public_gists: 0,
				followers: 0,
				following: 0,
				created_at: "2020-01-01T00:00:00Z",
				updated_at: "2026-01-01T00:00:00Z",
			}),
			{ status: 200 },
		);
	});
}

async function userPass(
	selected: boolean,
	state: Record<string, unknown>,
): Promise<{ sent: number; cursor: unknown }> {
	let sent = 0;
	let cursor: unknown;
	const ctx: StreamCtx = {
		emit: async (msg) => {
			if (msg.type === "STATE" && msg.stream === "user") {
				cursor = msg.cursor;
			}
		},
		// Same drop the runtime applies to records outside the selection.
		emitRecord: async (stream) => {
			if (stream === "user" && selected) {
				sent += 1;
			}
		},
		httpGovernor: createGithubHttpGovernor({}),
		isRecordSelected: () => selected,
		progress: async () => undefined,
		requested: new Map<string, StreamScope>([["user", { name: "user" }]]),
		state,
		token: "test-token",
	};
	await collectUser(ctx);
	return { sent, cursor };
}

test("user: a record dropped by the selection is sent once the selection admits it", async (t) => {
	mockGithub(t);
	const dropped = await userPass(false, {});
	assert.equal(dropped.sent, 0);

	const admitted = await userPass(true, { user: dropped.cursor });
	assert.equal(admitted.sent, 1);
});
