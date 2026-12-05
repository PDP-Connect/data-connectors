// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

type ImportEvent = { type: string; stream: string; message: string };
type Collect = (ctx: {
	requested: Set<string>;
	emit: (event: ImportEvent) => Promise<void>;
}) => Promise<void>;

test("Strava reports a file-valued import folder as a directory setup problem", async () => {
	const dir = await mkdtemp(join(tmpdir(), "strava-file-path-"));
	try {
		const file = join(dir, "import.zip");
		await writeFile(file, "fixture");
		const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
		const registration = source.slice(source.indexOf("runConnector({"));
		const capture: { collect?: Collect } = {};
		let attemptedImport = false;
		const events: ImportEvent[] = [];
		runInNewContext(stripTypeScriptTypes(registration), {
			ACTIVITIES_STREAM: "activities",
			collectActivities: async () => {
				attemptedImport = true;
			},
			existsSync,
			homedir,
			join,
			process: { env: { STRAVA_EXPORT_DIR: file } },
			runConnector: ({ collect }: { collect: Collect }) => {
				capture.collect = collect;
			},
			statSync,
			validateRecord: () => {},
		});
		assert.ok(capture.collect);
		await capture.collect({
			requested: new Set(["activities"]),
			emit: async (event) => {
				events.push(event);
			},
		});
		assert.equal(
			attemptedImport,
			false,
			"do not look for exports inside a regular file",
		);
		assert.equal(events[0]?.type, "SKIP_RESULT");
		assert.equal(events[0]?.stream, "activities");
		assert.match(events[0]?.message ?? "", /No Strava import directory/);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
});
