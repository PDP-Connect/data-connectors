// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A current Takeout export of an account whose Timeline is kept on the
 * phone has a `Timeline/` folder holding only `Settings.json`, with no
 * location records. location_history must say that, not report that the
 * records went missing. The settings file below has the keys of a real one,
 * with invented values. Runs the real connector subprocess over the protocol.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const TIMELINE_SETTINGS = {
	createdTime: "2019-03-01T10:00:00.000Z",
	modifiedTime: "2026-11-01T10:00:00.000Z",
	historyEnabled: true,
	timelineEnabled: true,
	deviceSettings: [
		{
			deviceTag: 123456789,
			devicePrettyName: "Invented Phone",
			platformType: "ANDROID",
			lastRequestTime: "2026-11-01T10:00:00.000Z",
			deviceCreationTime: "2024-01-01T10:00:00.000Z",
			androidOsLevel: 34,
			deviceActiveness: { hasSavedTimelineData: true },
		},
	],
	retentionWindowDays: 1095,
	hasSetRetention: true,
	encryptedBackupsControls: { "123456789": { enabled: true } },
};

async function importLocation(root: string): Promise<EmittedMessage[]> {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: connectorEntrypoint("google_takeout"),
		env: { GOOGLE_TAKEOUT_DIR: root },
		start: {
			scope: { streams: [{ name: "location_history" }] },
			type: "START",
		},
	});
	return messages;
}

function skips(messages: readonly EmittedMessage[]): string[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT",
		)
		.map((m) => `${m.stream}:${m.reason}`);
}

test("a Takeout Timeline folder with only settings reports that Timeline is kept on the device", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-timeline-on-device-"));
	try {
		await mkdir(join(root, "Timeline"), { recursive: true });
		await writeFile(
			join(root, "Timeline", "Settings.json"),
			JSON.stringify(TIMELINE_SETTINGS),
		);
		const messages = await importLocation(root);
		assert.deepEqual(skips(messages), [
			"location_history:timeline_kept_on_device",
		]);
		assert.equal(
			messages.some((m) => m.type === "RECORD" || m.type === "STATE"),
			false,
		);
		assert.equal(messages.at(-1)?.type, "DONE");
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});

test("an export with neither location records nor a Timeline folder still reports records_not_found", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-no-timeline-"));
	try {
		const messages = await importLocation(root);
		assert.deepEqual(skips(messages), ["location_history:records_not_found"]);
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
