// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { StreamScope } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const SINCE_2024 = { time_range: { since: "2024-01-01T00:00:00Z" } };
const UNTIL_2024 = { time_range: { until: "2024-01-01T00:00:00Z" } };

const EXPORTS = {
	"WhatsApp Chat - Alice.txt": `[6/15/23, 9:15:22 AM] Alice: old one
[6/15/24, 9:16:00 AM] Bob: new one`,
	"WhatsApp Chat - Carol.txt": "[6/16/24, 9:15:22 AM] Carol: new chat",
};

async function withExports(
	fn: (importRoot: string) => Promise<void>,
): Promise<void> {
	const importRoot = await mkdtemp(join(tmpdir(), "whatsapp-time-limited-"));
	try {
		await Promise.all(
			Object.entries(EXPORTS).map(([name, text]) =>
				writeFile(join(importRoot, name), text),
			),
		);
		await fn(importRoot);
	} finally {
		await rm(importRoot, { recursive: true, force: true });
	}
}

/**
 * One sync of the real connector process, with the same limit on both streams;
 * `state` is what it saved.
 */
async function sync(
	importRoot: string,
	state: Record<string, unknown> = {},
	scope: Omit<StreamScope, "name"> = {},
) {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: packageRoot,
		entrypoint: connectorEntrypoint("whatsapp"),
		env: { TZ: "UTC", WHATSAPP_EXPORT_DIR: importRoot },
		start: {
			type: "START",
			scope: {
				streams: [
					{ name: "chats", ...scope },
					{ name: "messages", ...scope },
				],
			},
			state,
		},
	});
	const saved: Record<string, unknown> = { ...state };
	const savedStreams: string[] = [];
	const coverage: Record<string, unknown> = {};
	const chats: string[] = [];
	const texts: string[] = [];
	const idByText = new Map<string, string>();
	for (const message of messages) {
		if (message.type === "RECORD" && message.stream === "chats") {
			chats.push(String(message.data.first_message_date).slice(0, 4));
		} else if (message.type === "RECORD") {
			const text = String(message.data.content);
			texts.push(text);
			idByText.set(text, String(message.data.id));
		} else if (message.type === "STATE") {
			saved[message.stream] = message.cursor;
			savedStreams.push(message.stream);
		} else if (message.type === "DETAIL_COVERAGE") {
			coverage[message.stream] = [message.covered, message.considered];
		}
	}
	return {
		chats: chats.sort(),
		coverage,
		idByText,
		savedStreams,
		state: saved,
		texts: texts.sort(),
	};
}

test("whatsapp: a full sync after a time-limited one sends the chats and messages the limit held back", async () => {
	await withExports(async (importRoot) => {
		const narrow = await sync(importRoot, {}, SINCE_2024);
		assert.deepEqual(narrow.texts, ["new chat", "new one"]);
		assert.deepEqual(narrow.chats, ["2024"]);
		assert.deepEqual(narrow.coverage, { chats: [2, 2], messages: [3, 3] });

		const full = await sync(importRoot, narrow.state);
		assert.deepEqual(full.texts, ["old one"]);
		assert.deepEqual(full.chats, ["2023"]);

		const unchanged = await sync(importRoot, full.state);
		assert.deepEqual([...unchanged.chats, ...unchanged.texts], []);
	});
});

test("whatsapp: a full sync after one limited to chosen messages sends the others", async () => {
	await withExports(async (importRoot) => {
		const { idByText } = await sync(importRoot);
		const narrow = await sync(
			importRoot,
			{},
			{ resources: [idByText.get("new one") ?? ""] },
		);
		assert.deepEqual(narrow.texts, ["new one"]);

		const full = await sync(importRoot, narrow.state);
		assert.deepEqual(full.texts, ["new chat", "old one"]);
	});
});

test("whatsapp: a sync that holds back messages at the end of its range saves no state", async () => {
	await withExports(async (importRoot) => {
		const bounded = await sync(importRoot, {}, UNTIL_2024);
		assert.deepEqual(bounded.texts, ["old one"]);
		assert.deepEqual(bounded.savedStreams, []);
	});
});
