// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Proves the scoped-archive message-family DETAIL_COVERAGE duplication bug
 * (production: 8 Slack runs, 0 successes — see
 * openspec/changes/fix-slack-scoped-archive-coverage-duplication).
 *
 * `reconcileMessageSourceCache` heals a base archive missing channels a prior
 * run observed by pulling each missing channel's existing scoped archive
 * (archive-scoped/<digest>/) — see the single-scoped-archive case in
 * archive-reclaim.test.ts. When 2+ DISTINCT scoped archives are needed (each
 * covering a different missing channel — production sees 3),
 * `mergeScopedMessageArchivePasses`'s `for (const archive of
 * deps.scopedArchives)` loop calls `runRequestedStreams` once per archive.
 *
 * Before the fix, `runRequestedStreams` itself emitted the messages
 * self-coverage DETAIL_COVERAGE (state_stream=messages, stream=messages) on
 * EVERY call — so N archives meant N emissions of the pair through the same
 * emit side-channel.
 * reference-implementation/runtime/index.ts's `trackDetailCoverage` rejects
 * any repeated (state_stream, stream) pair ("Connector emitted duplicate
 * DETAIL_COVERAGE for state_stream=messages stream=messages"), so a
 * production run touching 2+ scoped archives never completed.
 *
 * This test seeds a base archive missing TWO channels, each recoverable from
 * its own separate pre-existing scoped archive, drives the real connector
 * (PDPP_SLACK_SKIP_SLACKDUMP=1 — no real slackdump subprocess) via
 * `runConnectorProtocolSubprocess`, and asserts on the RAW emitted message
 * sequence: each (state_stream, stream) DETAIL_COVERAGE pair must appear
 * EXACTLY ONCE, with `considered` equal to the summed row count across the
 * base archive + both scoped archives (mergeMessagesPassResults sums
 * `considered`).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { resolveConnectorArtifactDir } from "../../packages/polyfill-connectors/src/connector-artifact-root.ts";
import {
	connectorEntrypoint,
	manifestPath,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { SLACK_API_STUB_ENV } from "./test-support.ts";

const SLACK_ENTRYPOINT = connectorEntrypoint("slack");
const SLACK_MANIFEST = manifestPath("slack");

function seedArchiveRoot(artifactRoot: string, workspace: string): string {
	return resolveConnectorArtifactDir("slack", [workspace], {
		PDPP_CONNECTOR_ARTIFACT_ROOT: artifactRoot,
	}).root;
}

/** Mirrors archive-reclaim.test.ts's digest helper: the connector selects a
 *  scoped archive by hashing its sorted covered-channel-id set. */
async function scopedArchiveDigest(
	channels: readonly string[],
): Promise<string> {
	const { createHash } = await import("node:crypto");
	return createHash("sha256")
		.update(JSON.stringify([...new Set(channels)].sort()))
		.digest("hex")
		.slice(0, 12);
}

function seedArchiveSchema(db: DatabaseSync): void {
	db.exec(`
    CREATE TABLE CHANNEL (ID TEXT NOT NULL, NAME TEXT, DATA TEXT, CHUNK_ID INTEGER NOT NULL);
    CREATE TABLE MESSAGE (
      CHANNEL_ID TEXT NOT NULL, TS TEXT NOT NULL, THREAD_TS TEXT, IS_PARENT INTEGER,
      TXT TEXT, NUM_FILES INTEGER, DATA BLOB, CHUNK_ID INTEGER NOT NULL
    );
  `);
}

function insertChannel(db: DatabaseSync, id: string, name: string): void {
	db.prepare(
		"INSERT INTO CHANNEL (ID, NAME, DATA, CHUNK_ID) VALUES (?, ?, ?, ?)",
	).run(
		id,
		name,
		JSON.stringify({ is_channel: true, is_member: true, name }),
		1,
	);
}

function insertMessages(
	db: DatabaseSync,
	channelId: string,
	count: number,
	tsPrefix: string,
): void {
	const stmt = db.prepare(
		"INSERT INTO MESSAGE (CHANNEL_ID, TS, THREAD_TS, IS_PARENT, TXT, NUM_FILES, DATA, CHUNK_ID) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (let i = 0; i < count; i += 1) {
		const ts = `${tsPrefix}${String(i).padStart(6, "0")}`;
		const text = `message ${String(i)}`;
		stmt.run(
			channelId,
			ts,
			null,
			1,
			text,
			null,
			new TextEncoder().encode(JSON.stringify({ text, user: "U1" })),
			1,
		);
	}
}

function detailCoverageMessages(result: { messages: EmittedMessage[] }) {
	return result.messages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
}

async function manifestStream(name: string): Promise<Record<string, unknown>> {
	const manifest = JSON.parse(await readFile(SLACK_MANIFEST, "utf8")) as {
		streams: Record<string, unknown>[];
	};
	const stream = manifest.streams.find((candidate) => candidate.name === name);
	assert.ok(stream, `Slack manifest must declare ${name}`);
	return stream;
}

test("scoped-archive fold across 2+ archives: each (state_stream, stream) DETAIL_COVERAGE pair emits exactly once, with the summed considered", async () => {
	const artifactRoot = await mkdtemp(
		join(tmpdir(), "pdpp-slack-scoped-coverage-"),
	);
	try {
		const workspace = "scoped-coverage-ws";
		const baseArchiveDir = join(
			seedArchiveRoot(artifactRoot, workspace),
			"archive",
		);
		const scopedDigestA = await scopedArchiveDigest(["C0MISSING_A"]);
		const scopedDigestB = await scopedArchiveDigest(["C0MISSING_B"]);
		const scopedArchiveDirA = join(
			seedArchiveRoot(artifactRoot, workspace),
			"archive-scoped",
			scopedDigestA,
		);
		const scopedArchiveDirB = join(
			seedArchiveRoot(artifactRoot, workspace),
			"archive-scoped",
			scopedDigestB,
		);
		await mkdir(baseArchiveDir, { recursive: true });
		await mkdir(scopedArchiveDirA, { recursive: true });
		await mkdir(scopedArchiveDirB, { recursive: true });

		// Base archive: only the still-present channel. C0MISSING_A/B disappeared
		// from it (e.g. slackdump export scope drifted) but a prior run's state
		// still lists them as observed, forcing reconcileMessageSourceCache to
		// heal both from their own separate scoped archives.
		const baseDb = new DatabaseSync(join(baseArchiveDir, "slackdump.sqlite"));
		try {
			seedArchiveSchema(baseDb);
			insertChannel(baseDb, "C0PRESENT", "present");
			insertMessages(baseDb, "C0PRESENT", 2, "1714032800.");
		} finally {
			baseDb.close();
		}
		const scopedDbA = new DatabaseSync(
			join(scopedArchiveDirA, "slackdump.sqlite"),
		);
		try {
			seedArchiveSchema(scopedDbA);
			insertChannel(scopedDbA, "C0MISSING_A", "missing-a");
			insertMessages(scopedDbA, "C0MISSING_A", 3, "1714032810.");
		} finally {
			scopedDbA.close();
		}
		const scopedDbB = new DatabaseSync(
			join(scopedArchiveDirB, "slackdump.sqlite"),
		);
		try {
			seedArchiveSchema(scopedDbB);
			insertChannel(scopedDbB, "C0MISSING_B", "missing-b");
			insertMessages(scopedDbB, "C0MISSING_B", 5, "1714032820.");
		} finally {
			scopedDbB.close();
		}

		const run = () => runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: SLACK_ENTRYPOINT,
			env: {
				...SLACK_API_STUB_ENV,
				PDPP_CONNECTOR_ARTIFACT_ROOT: artifactRoot,
				PDPP_SLACK_SKIP_SLACKDUMP: "1",
				SLACK_COOKIE: "xoxd-fake",
				SLACK_TOKEN:
					"xoxc-1-2-3-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				SLACK_WORKSPACE: workspace,
			},
			start: {
				type: "START",
				scope: {
					streams: [
						{ name: "messages" },
						{ name: "reactions" },
						{ name: "message_attachments" },
					],
				},
				state: {
					messages: {
						channel_last_ts: {
							C0MISSING_A: "1714032700.000000",
							C0MISSING_B: "1714032700.000000",
							C0PRESENT: "1714032700.000000",
						},
						last_ts: "1714032700.000000",
						observed_channel_ids: ["C0MISSING_A", "C0MISSING_B", "C0PRESENT"],
					},
				},
			},
		});
		const result = await run();

		const done = result.messages.findLast(
			(m): m is Extract<EmittedMessage, { type: "DONE" }> => m.type === "DONE",
		);
		assert.ok(done, "connector reached a terminal DONE");
		assert.equal(
			done.status,
			"succeeded",
			`run must succeed after healing both missing channels: ${JSON.stringify(done)}`,
		);

		const coverage = detailCoverageMessages(result);
		const messagesCoverage = coverage.filter(
			(m) => m.state_stream === "messages" && m.stream === "messages",
		);
		const reactionsCoverage = coverage.filter(
			(m) => m.state_stream === "messages" && m.stream === "reactions",
		);
		const attachmentsCoverage = coverage.filter(
			(m) =>
				m.state_stream === "messages" && m.stream === "message_attachments",
		);

		// THE BUG: with 2 scoped archives folded (base + A + B = 3 total
		// runRequestedStreams calls), each (state_stream, stream) pair emitted 3
		// times pre-fix. The RI runtime rejects any repeat, so production Slack
		// never completed a run with 2+ scoped archives. Fixed behavior: exactly
		// one emission per pair, regardless of archive count.
		assert.equal(
			messagesCoverage.length,
			1,
			"messages self-coverage must emit exactly once across the base + 2 scoped archives, not once per archive " +
				`(got ${messagesCoverage.length} — this is the duplicate the runtime rejects)`,
		);
		assert.equal(
			reactionsCoverage.length,
			1,
			"reactions emits one child-owned report across the complete archive fold",
		);
		assert.equal(
			attachmentsCoverage.length,
			1,
			"message_attachments emits one child-owned report across the complete archive fold",
		);

		// The merged denominator: mergeMessagesPassResults sums `considered`
		// across archives. Base (2 rows) + scoped A (3 rows) + scoped B (5 rows)
		// = 10. A regression that keeps emission single but reverts to only the
		// LAST archive's total (5) or the FIRST call's total (2) must fail here.
		assert.equal(
			messagesCoverage[0]?.considered,
			10,
			"considered is the SUMMED total across every archive folded",
		);
		// The fixtures contain ten parent messages and no derived children. A
		// parent count here would be a fabricated denominator: child coverage is
		// independently verified empty at 0/0.
		assert.equal(
			reactionsCoverage[0]?.considered,
			0,
			"reactions counts reaction records, never message rows",
		);
		assert.equal(reactionsCoverage[0]?.covered, 0);
		assert.equal(
			attachmentsCoverage[0]?.considered,
			0,
			"attachments count attachment records, never message rows",
		);
		assert.equal(attachmentsCoverage[0]?.covered, 0);

		for (const streamName of ["reactions", "message_attachments"]) {
			const stream = await manifestStream(streamName);
			assert.equal(stream.coverage_strategy, "parent_detail_accounting");
			assert.deepEqual(stream.parent_streams, ["messages"]);
			assert.equal(
				"state_stream" in stream,
				false,
				`${streamName} must not use static state_stream inheritance`,
			);
		}

		// An already selected archive can still fail when its message rows are read.
		const unreadable = new DatabaseSync(join(scopedArchiveDirA, "slackdump.sqlite"));
		try {
			unreadable.exec("ALTER TABLE MESSAGE DROP COLUMN TXT");
		} finally {
			unreadable.close();
		}
		const partial = await run();
		const progress = partial.messages.find((m) => m.type === "PROGRESS" &&
			m.message?.includes("Could not read archived messages for 1 channel"));
		assert.ok(progress, "the unreadable channel is reported by count");
		assert.ok(progress.type === "PROGRESS" && !progress.message?.includes("C0MISSING_A"));
		const partialCoverage = detailCoverageMessages(partial);
		const parent = partialCoverage.find((m) => m.stream === "messages");
		assert.equal(parent?.considered, 8);
		assert.equal(parent?.covered, 7);
		for (const child of ["reactions", "message_attachments"]) {
			const count = partialCoverage.find((m) => m.stream === child);
			assert.deepEqual([count?.considered, count?.covered], [1, 0],
				`${child}: an unknown count is reported, and not as complete`);
		}
		const checkpoint = partial.messages.find((m) => m.type === "STATE" && m.stream === "messages") as
			{ cursor?: { channel_last_ts?: Record<string, string> } } | undefined;
		// A place without a start date is read again from the beginning; the
		// channel that was not read has no new place that could pass its messages.
		assert.equal(checkpoint?.cursor?.channel_last_ts?.C0MISSING_A, undefined);
		assert.equal(checkpoint?.cursor?.channel_last_ts?.C0MISSING_B, "1714032820.000004");
		assert.ok(partial.messages.some((m) => m.type === "DONE" && m.status === "succeeded"));
	} finally {
		await rm(artifactRoot, { recursive: true, force: true });
	}
});
