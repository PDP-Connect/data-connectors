// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-row fingerprint behavior for the Chase `current_activity` stream.
 *
 * Before this gate, `emitCurrentActivityForAccount` appended a fresh version
 * of every still-listed dashboard activity row on every run because the
 * record body carried a run-clock `fetched_at: deps.emittedAt`, and the
 * dashboard overview re-renders the same recent rows each run. A row keyed by
 * a stable `ui_transaction_id` is otherwise immutable until it transitions
 * pending → posted, so the only field that moved between byte-identical runs
 * was `fetched_at`.
 *
 * These tests pin:
 *
 *   1. Re-rendering the same rows (only fetched_at differs) is fully
 *      suppressed on the second run.
 *   2. A genuine pending → posted transition on a stable `ui_transaction_id`
 *      (status / posted_date move) re-emits.
 *   3. NO prune: a row dropped from a narrower later overview keeps its
 *      fingerprint, so when it scrolls back into the recent window it stays
 *      suppressed — the partial-scan invariant. (Contrast with
 *      accounts/statements, which DO prune because they are full scans.)
 *   4. The current_activity STATE carries the `fingerprints` map and it
 *      excludes `fetched_at`; a zero-row run (ambiguous multi-account
 *      overview) carries the prior fingerprints forward unchanged.
 *   5. `readPriorCurrentActivityFingerprints` tolerates missing / legacy /
 *      malformed state.
 *   6. Legacy callers without a cursor emit unconditionally.
 *   7. Connector fingerprint (excludes fetched_at) == compaction fingerprint
 *      over the stored body with excludeKeys ['fetched_at'].
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
	EmittedMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	type FingerprintCursor,
	openFingerprintCursor,
	recordFingerprint,
} from "../../packages/polyfill-connectors/src/fingerprint-cursor.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	type EmitDeps,
	emitCurrentActivityForAccount,
	readPriorCurrentActivityFingerprints,
	runCurrentActivity,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { ChaseAccount } from "./types.ts";

const FROZEN_EMITTED_AT_1 = "2026-06-01T10:00:00.000Z";
const FROZEN_EMITTED_AT_2 = "2026-06-02T10:00:00.000Z";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dirname, "__fixtures__");

const ACCOUNT: ChaseAccount = {
	internal_id: "INTACC123",
	last_four: "9241",
	name: "Sapphire Preferred",
	type: "credit_card",
};

/** The committed minimal fixture: a pending row keyed by ui_transaction_id
 *  (`txn_20260514_A1`) and a posted, fallback-keyed row. */
function minimalHtml(): string {
	return readFileSync(
		join(FIXTURE_DIR, "current-activity-minimal.html"),
		"utf8",
	);
}

/** Same two rows, but the pending Whole Foods row has now POSTED — same
 *  ui_transaction_id, so the id is stable but status / posted_date move. */
function postedHtml(): string {
	return `<!doctype html>
<html>
  <body>
    <section aria-label="Account activity">
      <div data-testid="transaction-row" data-transaction-id="txn_20260514_A1">
        <span>Posted</span>
        <span>05/14/2026</span>
        <span>Whole Foods Market</span>
        <span>-$42.17</span>
      </div>
      <div data-testid="activity-row">
        <span>Posted</span>
        <span>05/13/2026</span>
        <span>ACH Deposit Payroll</span>
        <span>$1,250.00</span>
      </div>
    </section>
  </body>
</html>`;
}

function makeDeps(
	emittedAt: string,
	currentActivityFingerprintCursor?: FingerprintCursor,
): {
	deps: EmitDeps;
	emitted: Array<{ stream: string; data: unknown }>;
	messages: EmittedMessage[];
} {
	const harness = makeRecordingEmit(validateRecord);
	const deps: EmitDeps = {
		capture: null,
		currentActivityFingerprintCursor,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedAt,
		maxSeenByAccount: {},
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map<string, StreamScope>([
			["current_activity", { name: "current_activity" }],
		]),
		resFilters: new Map(),
		tmpDir: "/tmp/chase-test",
		txState: {},
		wantsAccounts: false,
		wantsBalances: false,
		wantsCurrentActivity: true,
		wantsStatements: false,
		wantsTransactions: false,
	};
	return { deps, emitted: harness.emitted, messages: harness.protocolMessages };
}

/** Pull the current_activity STATE in the `{ current_activity: cursor }`
 *  shape the next run reads. */
function nextStateFrom(messages: EmittedMessage[]): Record<string, unknown> {
	const state = messages
		.filter((m) => m.type === "STATE" && m.stream === "current_activity")
		.at(-1);
	return {
		current_activity:
			(state as { cursor?: Record<string, unknown> } | undefined)?.cursor ?? {},
	};
}

function openCursorFrom(state: Record<string, unknown>): FingerprintCursor {
	return openFingerprintCursor(state.current_activity, {
		excludeFromFingerprint: ["fetched_at"],
		priorFingerprints: readPriorCurrentActivityFingerprints(state),
	});
}

test("current_activity: re-rendering the same rows (only fetched_at differs) is fully suppressed", async () => {
	const cursor1 = openFingerprintCursor(undefined, {
		excludeFromFingerprint: ["fetched_at"],
	});
	const run1 = makeDeps(FROZEN_EMITTED_AT_1, cursor1);
	await runCurrentActivity(run1.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);
	assert.equal(
		run1.emitted.filter((r) => r.stream === "current_activity").length,
		2,
		"first run emits both activity rows once",
	);

	const priorState = nextStateFrom(run1.messages);
	const cursor2 = openCursorFrom(priorState);
	const run2 = makeDeps(FROZEN_EMITTED_AT_2, cursor2);
	await runCurrentActivity(run2.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);
	assert.equal(
		run2.emitted.filter((r) => r.stream === "current_activity").length,
		0,
		"re-rendered unchanged rows fully suppressed despite new fetched_at",
	);
});

test("current_activity: a charge with Chase's own id emits once, when it posts", async () => {
	const cursor1 = openFingerprintCursor(undefined, {
		excludeFromFingerprint: ["fetched_at"],
	});
	const run1 = makeDeps(FROZEN_EMITTED_AT_1, cursor1);
	await runCurrentActivity(run1.deps, minimalHtml(), [ACCOUNT], [ACCOUNT]);
	assert.equal(
		run1.emitted.filter((r) => r.stream === "current_activity").length,
		1,
		"the pending Whole Foods row is not stored",
	);

	const cursor2 = openCursorFrom(nextStateFrom(run1.messages));
	const run2 = makeDeps(FROZEN_EMITTED_AT_2, cursor2);
	// The Whole Foods row has POSTED; the payroll row is byte-identical.
	await runCurrentActivity(run2.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);
	const emitted = run2.emitted.filter((r) => r.stream === "current_activity");
	assert.equal(emitted.length, 1, "the unchanged payroll row stays silent");
	const [row] = emitted;
	assert.ok(row, "row was captured");
	assert.equal(
		(row.data as { id: string }).id,
		`${ACCOUNT.internal_id}|txn_20260514_A1`,
	);
	assert.equal((row.data as { status: string }).status, "posted");
	assert.equal((row.data as { posted_date: string }).posted_date, "2026-05-14");
});

test("current_activity: NO prune — a row dropped from a narrower overview keeps its fingerprint", async () => {
	// Run 1: overview shows both rows.
	const cursor1 = openFingerprintCursor(undefined, {
		excludeFromFingerprint: ["fetched_at"],
	});
	const run1 = makeDeps(FROZEN_EMITTED_AT_1, cursor1);
	await runCurrentActivity(run1.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);

	// Run 2: overview scrolled — only the payroll row is still listed. The
	// Whole Foods row must NOT be pruned: its fingerprint must survive.
	const onlyPayrollHtml = `<!doctype html>
<html>
  <body>
    <section aria-label="Account activity">
      <div data-testid="activity-row">
        <span>Posted</span>
        <span>05/13/2026</span>
        <span>ACH Deposit Payroll</span>
        <span>$1,250.00</span>
      </div>
    </section>
  </body>
</html>`;
	const state2 = nextStateFrom(run1.messages);
	const cursor2 = openCursorFrom(state2);
	const run2 = makeDeps(FROZEN_EMITTED_AT_2, cursor2);
	await runCurrentActivity(run2.deps, onlyPayrollHtml, [ACCOUNT], [ACCOUNT]);
	assert.equal(
		run2.emitted.filter((r) => r.stream === "current_activity").length,
		0,
		"payroll unchanged stays silent; Whole Foods row not looked at this run",
	);

	// Run 3: overview shows both rows again. Because the Whole Foods row was
	// never pruned, its fingerprint survived run 2 and its re-render is
	// suppressed.
	const state3 = nextStateFrom(run2.messages);
	const cursor3 = openCursorFrom(state3);
	const run3 = makeDeps(FROZEN_EMITTED_AT_2, cursor3);
	await runCurrentActivity(run3.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);
	assert.equal(
		run3.emitted.filter((r) => r.stream === "current_activity").length,
		0,
		"re-rendered Whole Foods row stays suppressed because it was never pruned",
	);
});

test("current_activity: STATE carries a fetched_at-excluding fingerprints map", async () => {
	const cursor = openFingerprintCursor(undefined, {
		excludeFromFingerprint: ["fetched_at"],
	});
	const run = makeDeps(FROZEN_EMITTED_AT_1, cursor);
	await runCurrentActivity(run.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);

	const fps = readPriorCurrentActivityFingerprints(nextStateFrom(run.messages));
	assert.equal(fps.size, 2, "both row fingerprints persisted");
	assert.ok(
		fps.get(`${ACCOUNT.internal_id}|txn_20260514_A1`),
		"keyed by account_id|ui_transaction_id",
	);
});

test("current_activity: a zero-row run carries prior fingerprints forward unchanged (no prune)", async () => {
	const cursor1 = openFingerprintCursor(undefined, {
		excludeFromFingerprint: ["fetched_at"],
	});
	const run1 = makeDeps(FROZEN_EMITTED_AT_1, cursor1);
	await runCurrentActivity(run1.deps, postedHtml(), [ACCOUNT], [ACCOUNT]);
	const before = readPriorCurrentActivityFingerprints(
		nextStateFrom(run1.messages),
	);
	assert.equal(before.size, 2);

	// Ambiguous multi-account overview: zero rows emitted, but the prior
	// fingerprints must survive so a later single-account run does not
	// re-churn the rows.
	const state2 = nextStateFrom(run1.messages);
	const cursor2 = openCursorFrom(state2);
	const run2 = makeDeps(FROZEN_EMITTED_AT_2, cursor2);
	await runCurrentActivity(
		run2.deps,
		postedHtml(),
		[ACCOUNT, { ...ACCOUNT, internal_id: "INTACC456" }],
		[ACCOUNT, { ...ACCOUNT, internal_id: "INTACC456" }],
	);
	assert.equal(
		run2.emitted.filter((r) => r.stream === "current_activity").length,
		0,
		"ambiguous multi-account overview emits no rows",
	);
	const after = readPriorCurrentActivityFingerprints(
		nextStateFrom(run2.messages),
	);
	assert.equal(
		after.size,
		2,
		"prior fingerprints carried forward unchanged across the zero-row run",
	);
});

test("readPriorCurrentActivityFingerprints: tolerates missing / legacy / malformed state", () => {
	assert.equal(
		readPriorCurrentActivityFingerprints({}).size,
		0,
		"empty state → empty map",
	);
	assert.equal(
		readPriorCurrentActivityFingerprints({
			current_activity: { fetched_at: "2026-06-01T00:00:00Z" },
		}).size,
		0,
		"legacy cursor (fetched_at only, no fingerprints) → empty map",
	);
	assert.equal(
		readPriorCurrentActivityFingerprints({
			current_activity: { fingerprints: 5 },
		}).size,
		0,
		"malformed fingerprints value → empty map",
	);
	const nested = readPriorCurrentActivityFingerprints({
		current_activity: { fingerprints: { "A|txn1": "fp-1", bad: null } },
	});
	assert.equal(nested.size, 1, "valid entries kept, invalid dropped");
});

test("current_activity: legacy callers without a cursor still emit unconditionally", async () => {
	const run = makeDeps(FROZEN_EMITTED_AT_1);
	await emitCurrentActivityForAccount(run.deps, ACCOUNT, postedHtml());
	assert.equal(
		run.emitted.filter((r) => r.stream === "current_activity").length,
		2,
		"no cursor → emits all rows",
	);
});

test("current_activity: connector fingerprint (excludes fetched_at) == compaction fingerprint over stored body", () => {
	const body = {
		id: "INTACC123|txn_20260514_A1",
		account_id: "INTACC123",
		account_name: "Sapphire Preferred",
		status: "pending",
		activity_date: "2026-05-14",
		posted_date: null,
		amount: -4217,
		currency: "USD",
		description: "Whole Foods Market",
		memo: null,
		ui_transaction_id: "txn_20260514_A1",
		source: "chase_activity_ui",
		fetched_at: FROZEN_EMITTED_AT_1,
	};
	const later = { ...body, fetched_at: FROZEN_EMITTED_AT_2 };
	assert.equal(
		recordFingerprint(body, ["fetched_at"]),
		recordFingerprint(later, ["fetched_at"]),
		"fetched_at must not participate; both runs hash identically",
	);
});

test("current_activity: a charge stored as posted while pending is stored once over later syncs", async () => {
	const page = (pending: boolean) =>
		`<table><tr class="mds-activity-table__row" data-values="May 14, 2026, SYNTHETIC MERCHANT, $12.00${pending ? ", Pending" : ""}"></tr></table>`;
	const store = new Map<string, Record<string, unknown>>();
	let state: Record<string, unknown> | undefined;
	const sync = async (html: string, emittedAt: string) => {
		const run = makeDeps(
			emittedAt,
			state
				? openCursorFrom(state)
				: openFingerprintCursor(undefined, {
						excludeFromFingerprint: ["fetched_at"],
					}),
		);
		await runCurrentActivity(run.deps, html, [ACCOUNT], [ACCOUNT]);
		for (const { data } of run.emitted) {
			const record = data as Record<string, unknown>;
			if (record.deleted) store.delete(String(record.id));
			else store.set(String(record.id), record);
		}
		state = nextStateFrom(run.messages);
		return [...store.values()].map((r) => r.status);
	};

	// The published version read a pending row without seeing the word, and
	// stored it as posted.
	assert.deepEqual(await sync(page(false), "2026-05-15T10:00:00.000Z"), [
		"posted",
	]);
	const [first] = store.keys();
	assert.deepEqual(await sync(page(true), "2026-05-15T11:00:00.000Z"), [
		"posted",
	]);
	assert.deepEqual(await sync(page(false), "2026-05-16T10:00:00.000Z"), [
		"posted",
	]);
	assert.deepEqual([...store.keys()], [first]);

	// Someone who starts with this version.
	store.clear();
	state = undefined;
	assert.deepEqual(await sync(page(true), "2026-05-15T10:00:00.000Z"), []);
	assert.deepEqual(await sync(page(true), "2026-05-15T11:00:00.000Z"), []);
	assert.deepEqual(await sync(page(false), "2026-05-16T10:00:00.000Z"), [
		"posted",
	]);
});
