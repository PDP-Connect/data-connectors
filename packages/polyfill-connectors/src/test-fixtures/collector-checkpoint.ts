// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runCollectorConnector } from "@pdpp/collector-runtime";
import type { EmittedMessage } from "../connector-runtime.ts";

/** Run the actual connector and collector runtimes. Double only the state and ingest service. */
export function makeCollectorCheckpointHarness(
	t: TestContext,
	initialState: Record<string, unknown> = {},
) {
	let persisted = initialState;
	const writes: Record<string, unknown>[] = [];
	t.mock.method(
		globalThis,
		"fetch",
		(url: URL, init: RequestInit): Promise<Response> => {
			if (url.pathname.endsWith("/state")) {
				if (init.method === "PUT" && typeof init.body === "string") {
					const { state } = JSON.parse(init.body) as {
						state: Record<string, unknown>;
					};
					writes.push(state);
					persisted = { ...persisted, ...state };
				}
				return Promise.resolve(
					Response.json({
						connector_instance_id: "fixture-connector-instance",
						state: persisted,
					}),
				);
			}
			return Promise.resolve(Response.json({ accepted: true }));
		},
	);
	return {
		writes,
		async run(connectorId: string, streams: string[], script: string) {
			const messages: EmittedMessage[] = [];
			const runtime = new URL("../connector-runtime.ts", import.meta.url);
			const result = await runCollectorConnector({
				baseUrl: "http://collector-fixture.invalid",
				connector: {
					args: [
						"--import",
						"tsx",
						"--input-type=module",
						"--eval",
						`import { runConnector } from ${JSON.stringify(runtime.href)};\n${script}`,
					],
					command: process.execPath,
					connector_id: connectorId,
					protocol_capabilities: [],
					runtime_requirements: { bindings: {} },
					streams,
				},
				deviceId: "fixture-device",
				deviceToken: "fixture-token",
				executionRoot: fileURLToPath(new URL("../..", import.meta.url)),
				onMessage: (message) => messages.push(message),
				queuePath: ":memory:",
				sourceInstanceId: "fixture-source",
			});
			return { messages, result };
		},
	};
}
