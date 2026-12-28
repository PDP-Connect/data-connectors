// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

// The sign-in renews, then the network is gone: Node's fetch throws this.
const LOST_NETWORK = `globalThis.fetch = async (url) => {
	if (String(url).includes("token"))
		return Response.json({ access_token: "invented", expires_in: 3600 });
	throw new TypeError("fetch failed");
};`;

test("a lost network ends the sync as one that a later run can finish", async () => {
	const { messages } = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: packageRoot,
		entrypoint: connectorEntrypoint("google_calendar"),
		env: {
			NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(LOST_NETWORK)}`,
			GOOGLE_OAUTH_CLIENT_ID: "invented-client",
			GOOGLE_OAUTH_CLIENT_SECRET: "invented-secret",
			GOOGLE_CALENDAR_REFRESH_TOKEN: "invented-refresh",
		},
		start: { type: "START", scope: { streams: [{ name: "calendars" }] } },
	});
	const done = messages.at(-1);
	assert.equal(done?.type, "DONE");
	assert.equal(done?.type === "DONE" && done.error?.retryable, true);
});
