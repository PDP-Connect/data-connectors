// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const BODIES: Record<string, unknown> = {
	"/System/Info": { Id: "server", ServerName: "Home", Version: "10.11.11" },
	"/Users": [{ Id: "user-1", Name: "Owner" }],
	"/Users/user-1/Views": {
		Items: [
			{ Id: "movies", Name: "Movies" },
			{ Id: "shows", Name: "Shows" },
		],
	},
};

async function withJellyfin(
	fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const server = createServer((req, res) => {
		const body = BODIES[req.url ?? ""];
		res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body ?? {}));
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const { port } = server.address() as AddressInfo;
		await fn(`http://127.0.0.1:${port}`);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

/** One sync of the real connector process; `state` is what it saved. */
async function syncLibraries(
	baseUrl: string,
	state: Record<string, unknown> = {},
	resources?: string[],
) {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: connectorEntrypoint("jellyfin"),
		env: { JELLYFIN_API_KEY: "test-key", JELLYFIN_BASE_URL: baseUrl },
		start: {
			type: "START",
			scope: {
				streams: [{ name: "libraries", ...(resources ? { resources } : {}) }],
			},
			state,
		},
	});
	const saved: Record<string, unknown> = { ...state };
	const sent: unknown[] = [];
	for (const message of messages) {
		if (message.type === "RECORD") {
			sent.push(message.data.id);
		} else if (message.type === "STATE") {
			saved[message.stream] = message.cursor;
		}
	}
	return { sent, state: saved };
}

test("jellyfin: a full sync after one limited to chosen libraries sends the others", async () => {
	await withJellyfin(async (baseUrl) => {
		const narrow = await syncLibraries(baseUrl, {}, ["movies"]);
		assert.deepEqual(narrow.sent, ["movies"]);

		const full = await syncLibraries(baseUrl, narrow.state);
		assert.deepEqual(full.sent, ["shows"]);

		const unchanged = await syncLibraries(baseUrl, full.state);
		assert.deepEqual(unchanged.sent, []);
	});
});
