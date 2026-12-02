// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A second Takeout archive, imported with the state the first import saved,
 * must yield every photo it holds. A Takeout archive is a full snapshot, so
 * the second one can add photos dated at or before the saved cursor: an old
 * photo uploaded or scanned after the first export, or a photo that shares
 * the cursor's time. Runs the real connector subprocess over the protocol.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

// Bounded fixture bytes: small deterministic buffers, never real photo data.
const PHOTOS: Record<string, { bytes: Buffer; takenAt: string }> = {
	"IMG_0001.jpg": {
		bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]),
		takenAt: "2024-06-04T12:30:41.000Z",
	},
	"IMG_0002.jpg": {
		bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02]),
		takenAt: "2024-06-05T13:45:22.000Z",
	},
	// Added by the second archive: one at the first archive's newest time,
	// one much older (a scan uploaded later), and one newer.
	"IMG_0003.jpg": {
		bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x03]),
		takenAt: "2024-06-05T13:45:22.000Z",
	},
	"SCAN_1998.jpg": {
		bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04]),
		takenAt: "1998-07-01T09:00:00.000Z",
	},
	"IMG_0005.jpg": {
		bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x05]),
		takenAt: "2024-06-09T09:00:00.000Z",
	},
};

/** Writes each photo with no sidecar, so its event time is the file's mtime. */
async function writeArchive(root: string, names: string[]): Promise<void> {
	const dir = join(root, "Photos", "Photos from 2024");
	await mkdir(dir, { recursive: true });
	await Promise.all(
		names.map(async (name) => {
			const photo = PHOTOS[name];
			assert.ok(photo);
			const path = join(dir, name);
			await writeFile(path, photo.bytes);
			const at = new Date(photo.takenAt);
			await utimes(path, at, at);
		}),
	);
}

async function runImport(
	root: string,
	state: Record<string, unknown>,
): Promise<EmittedMessage[]> {
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: connectorEntrypoint("google_takeout"),
		env: {
			GOOGLE_TAKEOUT_DIR: root,
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
		},
		start: { scope: { streams: [{ name: "photos" }] }, state, type: "START" },
	});
	return messages;
}

function photoRecords(
	messages: readonly EmittedMessage[],
): Record<string, unknown>[] {
	return messages
		.filter(
			(message): message is Extract<EmittedMessage, { type: "RECORD" }> =>
				message.type === "RECORD" && message.stream === "photos",
		)
		.map((message) => message.data);
}

function photosCursor(messages: readonly EmittedMessage[]): unknown {
	return messages.findLast(
		(message): message is Extract<EmittedMessage, { type: "STATE" }> =>
			message.type === "STATE" && message.stream === "photos",
	)?.cursor;
}

test("a later Takeout archive yields photos dated at or before the saved cursor", async () => {
	const root = await mkdtemp(join(tmpdir(), "takeout-photos-reimport-"));
	try {
		await writeArchive(root, ["IMG_0001.jpg", "IMG_0002.jpg"]);
		const first = await runImport(root, {});
		const firstIds = new Map(
			photoRecords(first).map((p) => [String(p.filename), String(p.id)]),
		);
		assert.equal(firstIds.size, 2);
		assert.deepEqual(photosCursor(first), {
			last_timestamp: "2024-06-05T13:45:22.000Z",
		});

		await writeArchive(root, Object.keys(PHOTOS));
		const second = await runImport(root, { photos: photosCursor(first) });
		const secondPhotos = photoRecords(second);

		assert.deepEqual(
			secondPhotos
				.map((p) => `${String(p.event_time)} ${String(p.filename)}`)
				.sort(),
			Object.entries(PHOTOS)
				.map(([name, photo]) => `${photo.takenAt} ${name}`)
				.sort(),
		);
		// A photo present in both archives keeps its id, so the second import
		// replaces it by primary key instead of duplicating it.
		for (const [name, id] of firstIds) {
			assert.equal(
				secondPhotos.find((p) => p.filename === name)?.id,
				id,
				`${name} changed id between imports`,
			);
		}
		assert.equal(new Set(secondPhotos.map((p) => p.id)).size, 5);
		assert.deepEqual(photosCursor(second), {
			last_timestamp: "2024-06-09T09:00:00.000Z",
		});
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
