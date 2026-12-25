// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A Claude account with more conversations than one run lists must drain
// over successive PageShim runs: run 1 saves a list resume position with a
// deferred skip the phone host keeps, and run 2 resumes from that state
// instead of re-reading (or failing on) the newest segment.
//
// run: node --test scripts/pageshim/anthropic-live-list-resume.test.mjs
// (needs Playwright Chromium, like pageshim.test.mjs)

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPageshim } from "./build.mjs";
import {
	anthropicLiveFixtures,
	setConversationCount,
} from "./fixtures/anthropic_live.mjs";
import { runFixtureHarness as runHarness } from "./harness.mjs";

const SCOPE = "claude.conversations";
// Run 1 lists up to 20,000 conversations; only a streaming host takes that
// many records, as the phone does.
const readScope = async (run) =>
	JSON.parse(await readFile(run.streamScopeFiles[SCOPE], "utf8")).records;
const generatedId = (index) =>
	`00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;

test("anthropic_live: an over-ceiling list resumes from the saved position", {
	timeout: 600_000,
}, async () => {
	const out = mkdtempSync(join(tmpdir(), "pageshim-anthropic-list-"));
	const built = await buildPageshim({
		connector: "anthropic_live",
		outfile: join(out, "anthropic_live.js"),
	});
	setConversationCount(20_001);
	try {
		const first = await runHarness({
			bundle: built.outfile,
			fixtures: anthropicLiveFixtures,
			scopes: [SCOPE],
			resultStreaming: true,
			resultSpoolDirectory: join(out, "first"),
		});
		assert.deepEqual(first.stubHits, []);
		assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
		const firstIds = (await readScope(first)).map((r) => r.id);
		// The newest 20,000 conversations are one segment; the 20,001st
		// (oldest) waits for the next run.
		assert.equal(firstIds.length, 20_000);
		const deferred = first.streamDone.errors.find(
			(error) => error.code === "anthropic_live_list_deferred",
		);
		assert.ok(deferred, JSON.stringify(first.streamDone.errors));
		assert.deepEqual(deferred.recovery_hint, {
			action: "retry_by_runtime",
			retryable: true,
		});
		// The phone host kept the checkpoint, and it says where to resume.
		const saved = first.states[SCOPE];
		assert.ok(saved?.list_resume, JSON.stringify(saved));
		assert.equal(saved.list_resume.offset, 20_000);
		assert.equal(saved.list_resume.boundary.id, generatedId(19_999));
		assert.equal(saved.read_through, null);

		const second = await runHarness({
			bundle: built.outfile,
			fixtures: anthropicLiveFixtures,
			scopes: [SCOPE],
			initialState: first.states,
			resultStreaming: true,
			resultSpoolDirectory: join(out, "second"),
		});
		assert.deepEqual(second.stubHits, []);
		assert.deepEqual(
			second.ret,
			{ ok: true },
			second.log.slice(-20).join("\n"),
		);
		// Run 2 reads only what run 1 left: no repeats, nothing skipped.
		const secondIds = (await readScope(second)).map((r) => r.id);
		assert.deepEqual(secondIds, [generatedId(20_000)]);
		assert.deepEqual(second.streamDone.errors, []);
		const done = second.states[SCOPE];
		assert.equal(done.list_resume ?? null, null);
		assert.deepEqual(done.read_through, saved.list_resume.drain_through);
	} finally {
		setConversationCount(1);
	}
});
