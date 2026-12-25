// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Preloaded (`NODE_OPTIONS=--import`) into the connector subprocess by tests:
// answers the direct Slack Web API calls locally, so no test needs a network.

const json = (body) => new Response(JSON.stringify(body), { status: 200 });

globalThis.fetch = (input) => {
	const method = new URL(String(input)).pathname.split("/").at(-1);
	if (method === "auth.test") {
		const error = process.env.TEST_SLACK_AUTH_ERROR;
		return Promise.resolve(
			json(
				error
					? { error, ok: false }
					: {
							ok: true,
							team_id: process.env.TEST_SLACK_TEAM ?? "T1",
							user_id: process.env.TEST_SLACK_USER ?? "U1",
						},
			),
		);
	}
	if (method === "reactions.get" && process.env.TEST_SLACK_REACTIONS) {
		return Promise.resolve(json(JSON.parse(process.env.TEST_SLACK_REACTIONS)));
	}
	return Promise.resolve(json({ error: "not_stubbed", ok: false }));
};

// The connector spaces its Slack requests seconds apart; no test waits that out.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) =>
	realSetTimeout(fn, ms <= 3000 ? 0 : ms, ...args);
