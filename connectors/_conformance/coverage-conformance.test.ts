// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Verified-coverage conformance gate.
 *
 * Contract under test: every successful exercised stream whose manifest
 * declares any `coverage_strategy` from the shared
 * `@pdpp/reference-contract` `CoverageProofStrategy` union
 * (`checkpoint_window`, `full_inventory`, `parent_detail_accounting`,
 * `snapshot_import_receipt`, `singleton_presence`) and is `required`
 * (default true) MUST prove its coverage claim under
 * `@pdpp/reference-contract`'s shared, pure `evaluateStreamCoherence` oracle
 * (packages/reference-contract/src/evidence/coherence.ts) — the SAME
 * function the reference implementation calls at its projection boundary
 * (reference-implementation/server/connector-coverage-policy.ts). This gate
 * derives a run-local evidence envelope from the connector's actual emitted
 * STATE / DETAIL_COVERAGE / SKIP_RESULT / DETAIL_GAP messages and asks that
 * shared oracle whether `proven === true` — it does not re-implement the
 * coherence rule, and it does not accept a bare message presence check as
 * sufficient authority. A `STATE` checkpoint commit alone is not proof: that
 * is the exact invariant `evaluateStreamCoherence` exists to enforce (its
 * `checkpoint_only` verdict), independent of this gate's own logic.
 *
 * This gate does not grep connector source for `emitDetailCoverage` call
 * sites — a call site proves intent, not runtime behavior (it could be
 * unreachable, gated wrong, or emit an empty/malformed message). Instead it
 * runs each connector's REAL collection code (the same exported entrypoint
 * or orchestration function production `collect()` calls — see each
 * driver's comment in coverage-conformance-drivers.ts for the exact
 * production call site it mirrors) against a small, deterministic,
 * credential-free fixture and evaluates the actual emitted protocol
 * messages, the same evidence the runtime and downstream projections
 * consume.
 *
 * Strategy coverage — what proves what, honestly:
 *   - `checkpoint_window` / `full_inventory` (Reddit, Jellyfin, Apple
 *     Contacts, Amazon): the aggregate gate below exercises these end to
 *     end, including the shortfall-adjacent `unresolved_attempt` mutation
 *     (a schema-invalid record must not be laundered into proven coverage —
 *     see the Reddit mutation tests). These two strategies are
 *     window-bounding under the shared oracle (`considered` + a closed
 *     checkpoint proves the boundary; `covered` is not additionally
 *     required to satisfy `considered`) — see coherence.ts's
 *     `strategyBoundsWindowRatherThanCounting`.
 *   - `snapshot_import_receipt` (Google Messages `messages`): also
 *     window-bounding. Driven end to end below, including a genuinely
 *     empty archive (verified-empty) and a real schema-drift SKIP_RESULT
 *     (unresolved_attempt) and a real failed/not-paired run.
 *   - `singleton_presence` (YNAB `account_stats`): also window-bounding.
 *     Driven end to end below via `ynabCollect`'s DI seam, including the
 *     zero-budget absence case.
 *   - `parent_detail_accounting` (GroupMe `attachments`, `required: false`
 *     — see the dedicated capability-pin section): the ONE strategy the
 *     shared oracle excludes from window-bounding, so its numerator must
 *     actually satisfy its denominator. This is the only strategy where
 *     `boundary_shortfall` is reachable (the Reddit submitted-stream
 *     mutation below reaches it through a real run). GroupMe's real per-attachment hydration accounting with an
 *     unconfigured blob backend leaves `covered < considered` and also emits
 *     a declared blob_upload_unavailable skip, which the oracle ranks first:
 *     unresolved_attempt. `attachments` is not required, so it cannot appear in the
 *     aggregate required-stream gate/ratchet below — its proof lives
 *     entirely in the capability-pin tests, the same pattern already used
 *     for Amazon's zero-result and Reddit's malformed pins.
 *
 * Honesty contract:
 *   - A stream this gate has no driver for is UNEXERCISED. It is asserted
 *     against the checked-in ratchet (KNOWN_UNEXERCISED_COVERAGE) below —
 *     never silently passed, and never allowed to grow without a reviewable
 *     diff (see the ratchet test).
 *   - A stream this gate exercised, on a successful run, whose derived
 *     evidence envelope does not evaluate to `proven: true` under the
 *     shared oracle is a genuine FAIL — the contract violation this gate
 *     exists to catch.
 *   - A driver itself failing (DONE.status === "failed", or a thrown
 *     exception) is ALSO a genuine FAIL, not an escape hatch — every
 *     registered driver is a deliberately-authored happy-path fixture, so a
 *     failed run means the fixture (or the connector) regressed, and the
 *     gate must say so rather than silently exempting every stream that
 *     driver was supposed to prove.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import {
	type CoverageProofStrategy,
	evaluateStreamCoherence,
	type StreamEvidenceEnvelope,
	type StreamProofDeclaration,
} from "@pdpp/reference-contract/evidence";
import {
	KNOWN_SCAFFOLD_CONNECTORS,
	PRODUCTION_READY_CONNECTORS,
	REAL_UNLISTED_CONNECTORS,
} from "../../packages/polyfill-connectors/src/connector-conformance-roster.ts";
import { manifestPath as MANIFEST_PATH } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import {
	AMAZON_ZERO_RESULT_DRIVER,
	APPLE_CONTACTS_AUTH_FAILURE_DRIVER,
	CONNECTOR_DRIVERS,
	type ConnectorDriver,
	type DriverResult,
	GOOGLE_MESSAGES_EMPTY_DRIVER,
	GOOGLE_MESSAGES_MALFORMED_DRIVER,
	GOOGLE_MESSAGES_NOT_PAIRED_DRIVER,
	GROUPME_ATTACHMENTS_SHORTFALL_DRIVER,
	GROUPME_ATTACHMENTS_WITHHELD_DRIVER,
	GROUPME_HIGH_VOLUME_DRIVER,
	GROUPME_ZERO_DIRECT_INVENTORY_DRIVER,
	KNOWN_UNEXERCISED_COVERAGE,
	REDDIT_EXCLUDED_DRIVER,
	REDDIT_MALFORMED_DRIVER,
	YNAB_ACCOUNT_STATS_TWO_BUDGETS_ONE_MALFORMED_DRIVER,
	YNAB_ACCOUNT_STATS_ZERO_BUDGETS_DRIVER,
} from "./coverage-conformance-drivers.ts";
import {
	LOCAL_REQUIRED_STREAMS,
	withLocalFiles,
} from "./local-files-driver.ts";

/**
 * The aggregate gate's mechanical proof that `parent_detail_accounting` was
 * actually exercised this run, with the discriminating verdict the strategy
 * exists to prove. `parent_detail_accounting` is the one strategy the shared
 * oracle excludes from window-bounding (coherence.ts's
 * `strategyBoundsWindowRatherThanCounting`), so its whole reason for being in
 * `ALL_COVERAGE_PROOF_STRATEGIES` is that `boundary_shortfall` must be
 * reachable — a bare `proven: true` would prove nothing distinctive about it.
 * `attachments` is `required: false` in groupme.json, so it cannot flow
 * through `allRequiredStreamPairs()`/`provenSummary` the way the other four
 * strategies do; this function is what stands in its place, called directly
 * from the aggregate gate below (not narratively referenced from a separate
 * `test(...)` block the gate has no mechanical link to — see the red-team
 * finding this replaces).
 */
async function runParentDetailAccountingProbe(): Promise<{
	ok: boolean;
	report: string;
}> {
	const result = await GROUPME_ATTACHMENTS_SHORTFALL_DRIVER.run();
	if (!result.exercised) {
		return {
			ok: false,
			report: `parent_detail_accounting probe (groupme.attachments) unexercised: ${result.reason}`,
		};
	}
	const envelope = deriveStreamEnvelope(
		result.messages,
		"attachments",
		result.skippedRecords,
	);
	const verdict = evaluateStreamCoherence(envelope, {
		coverage_strategy: "parent_detail_accounting",
	});
	// The run reports the missing upload credential as a SKIP_RESULT, and the
	// oracle ranks a declared skip (coherence.ts rule 1) above the numerator
	// check, so the uncovered attachment reads unresolved_attempt.
	if (verdict.reason !== "unresolved_attempt" || verdict.proven !== false) {
		return {
			ok: false,
			report: `parent_detail_accounting probe (groupme.attachments) expected proven=false/reason=unresolved_attempt, got proven=${verdict.proven}/reason=${verdict.reason} (envelope: considered=${envelope.considered}, covered=${envelope.covered})`,
		};
	}
	return {
		ok: true,
		report:
			"groupme.attachments: uncovered attachment reads unresolved_attempt (parent_detail_accounting)",
	};
}

/**
 * Every member of the shared `@pdpp/reference-contract` `CoverageProofStrategy`
 * union. TypeScript unions produce no runtime values, so this Set is hand-kept
 * in sync with that type (the same pattern
 * `stream-evidence-strategy-manifest.test.ts`'s `VALID_COVERAGE_STRATEGIES`
 * already uses) — but it is typed AGAINST `CoverageProofStrategy[]`, so a
 * future member added to or removed from the shared union that this array
 * does not mirror is a compile error here, not silent drift. A required
 * stream declaring ANY of these owes strategy-specific positive evidence
 * under the shared oracle — not just full_inventory/checkpoint_window.
 */
const ALL_COVERAGE_PROOF_STRATEGIES: readonly CoverageProofStrategy[] = [
	"checkpoint_window",
	"full_inventory",
	"parent_detail_accounting",
	"snapshot_import_receipt",
	"singleton_presence",
];
const PROOF_REQUIRED_STRATEGIES: ReadonlySet<string> = new Set(
	ALL_COVERAGE_PROOF_STRATEGIES,
);

interface ManifestStream {
	state_stream?: unknown;
	coverage_policy?: unknown;
	coverage_strategy?: unknown;
	name?: unknown;
	required?: unknown;
}

interface ConnectorManifest {
	streams?: ManifestStream[];
}

function readManifest(connectorKey: string): ConnectorManifest | null {
	const manifestPath = MANIFEST_PATH(connectorKey);
	if (!existsSync(manifestPath)) {
		return null;
	}
	return JSON.parse(readFileSync(manifestPath, "utf8")) as ConnectorManifest;
}

/** Required (default true) streams declaring a proof-demanding strategy. */
function proofRequiredStreams(manifest: ConnectorManifest): string[] {
	return (manifest.streams ?? [])
		.filter(
			(s) =>
				s.required !== false &&
				PROOF_REQUIRED_STRATEGIES.has(String(s.coverage_strategy)),
		)
		.map((s) => String(s.name));
}

const ACCEPTED_ABSENCE_POLICIES = new Set([
	"deferred",
	"inventory_only",
	"unavailable",
	"unsupported",
]);

/** The shared oracle's proof declaration for one manifest stream. */
function proofDeclarationFor(
	manifest: ConnectorManifest,
	stream: string,
): StreamProofDeclaration {
	const entry = (manifest.streams ?? []).find((s) => s.name === stream);
	const policy =
		typeof entry?.coverage_policy === "string" ? entry.coverage_policy : null;
	const acceptedAbsence: StreamProofDeclaration["accepted_absence"] =
		policy !== null && ACCEPTED_ABSENCE_POLICIES.has(policy)
			? (policy as NonNullable<StreamProofDeclaration["accepted_absence"]>)
			: null;
	return {
		accepted_absence: acceptedAbsence,
		coverage_strategy:
			(entry?.coverage_strategy as StreamProofDeclaration["coverage_strategy"]) ??
			null,
	};
}

function allTargetConnectorKeys(): string[] {
	const rosterKeys = new Set([
		...Object.keys(PRODUCTION_READY_CONNECTORS),
		...Object.keys(REAL_UNLISTED_CONNECTORS),
	]);
	for (const scaffold of KNOWN_SCAFFOLD_CONNECTORS) {
		rosterKeys.delete(scaffold);
	}
	return [...rosterKeys].sort((a, b) => a.localeCompare(b));
}

/** Full inventory: every (connector, proof-required stream) pair across the roster. */
function allRequiredStreamPairs(): Array<{
	connectorKey: string;
	stream: string;
}> {
	const pairs: Array<{ connectorKey: string; stream: string }> = [];
	for (const connectorKey of allTargetConnectorKeys()) {
		const manifest = readManifest(connectorKey);
		if (!manifest) {
			continue;
		}
		for (const stream of proofRequiredStreams(manifest)) {
			pairs.push({ connectorKey, stream });
		}
	}
	return pairs;
}

function doneMessage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DONE" }> | undefined {
	return messages.find(
		(m): m is Extract<EmittedMessage, { type: "DONE" }> =>
			(m as { type?: unknown }).type === "DONE",
	);
}

/**
 * Derive the run-local `StreamEvidenceEnvelope` for one stream from the raw
 * protocol messages a driver captured — STATE (checkpoint), RECORD count
 * (or an in-process emitted count for direct-import drivers), DETAIL_COVERAGE
 * (considered/covered), SKIP_RESULT
 * (skipped), and DETAIL_GAP with status "pending" (pending_detail_gaps) —
 * PLUS `skippedRecords`, the direct-import-harness counterpart of
 * SKIP_RESULT (see `SkippedRecordFact` in coverage-conformance-drivers.ts):
 * a driver that calls a connector's exported function directly via
 * `runDirectImportDriver`/`makeRecordingEmit` never gets a real SKIP_RESULT
 * protocol message for a validation failure — that failure lands in the
 * harness's own `.skipped` bookkeeping instead. Without folding
 * `skippedRecords` in here, a stream whose every considered record failed
 * schema validation would still read `checkpoint: "committed"` with no
 * `skipped` evidence, and the shared oracle would have nothing telling it
 * the attempt was unresolved — exactly the gap a broken Reddit fixture
 * exposed (source enumeration=1 but no locally accepted output, while the
 * validation failure only reached `harness.skipped`, never `messages`). This
 * is the one piece of run-local aggregation this gate
 * owns; everything downstream of the envelope is the shared oracle's
 * judgement, not this gate's.
 *
 * `checkpoint` is stamped `"committed"` when a STATE message was emitted for
 * this stream this run (the connector advanced/held its cursor), else
 * `null` — mirroring the RI's own checkpoint semantics
 * (reference-implementation/server/runtime-collection-facts.ts): a raw
 * cursor value, not further classified, since none of this gate's fixtures
 * ever produce a "pending"/"disabled" checkpoint shape.
 */
function deriveStreamEnvelope(
	messages: readonly EmittedMessage[],
	stream: string,
	skippedRecords: readonly { stream: string }[] = [],
	enumeratedCount?: number,
	emittedCount?: number,
): StreamEvidenceEnvelope {
	const stateForStream = messages.some(
		(message) => message.type === "STATE" && message.stream === stream,
	);
	const protocolCollected = messages.filter(
		(m) =>
			(m as { type?: unknown; stream?: unknown }).type === "RECORD" &&
			(m as { stream?: unknown }).stream === stream,
	).length;
	const collected = emittedCount ?? protocolCollected;
	const coverageMsgs = messages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			(m as { type?: unknown }).type === "DETAIL_COVERAGE" &&
			(m as { stream?: unknown }).stream === stream,
	);
	const protocolSkip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			(m as { type?: unknown }).type === "SKIP_RESULT" &&
			(m as { stream?: unknown }).stream === stream,
	);
	const harnessSkip = skippedRecords.find((s) => s.stream === stream);
	const pendingGaps = messages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			(m as { type?: unknown }).type === "DETAIL_GAP" &&
			(m as { stream?: unknown }).stream === stream &&
			(m as { status?: unknown }).status === "pending",
	).length;

	// A stream may emit more than one DETAIL_COVERAGE across a run (e.g. a
	// per-budget loop); sum considered/covered when every emission carries a
	// measured value, otherwise fall through to "no measurement" (null) rather
	// than silently dropping a partial sum.
	let considered =
		typeof enumeratedCount === "number" && enumeratedCount >= 0
			? enumeratedCount
			: null;
	let covered: number | null = null;
	if (coverageMsgs.length > 0) {
		const consideredValues = coverageMsgs.map(
			(m) => (m as { considered?: unknown }).considered,
		);
		const coveredValues = coverageMsgs.map(
			(m) => (m as { covered?: unknown }).covered,
		);
		if (consideredValues.every((v) => typeof v === "number")) {
			considered = consideredValues.reduce((a, b) => a + b, 0);
		}
		if (coveredValues.every((v) => typeof v === "number")) {
			covered = coveredValues.reduce((a, b) => a + b, 0);
		}
	}

	let skipped: StreamEvidenceEnvelope["skipped"] = null;
	if (protocolSkip) {
		skipped = { reason: protocolSkip.reason };
	} else if (harnessSkip) {
		skipped = { reason: "schema_validation_failed" };
	}

	return {
		checkpoint: stateForStream ? "committed" : null,
		collected,
		considered,
		covered,
		pending_detail_gaps: pendingGaps,
		skipped,
	};
}

/**
 * The one boundary where a driver's result becomes an envelope. The count
 * fields are optional overrides: in-process drivers keep records in their
 * harness (not in `messages`) and report an explicit `emittedCounts`;
 * subprocess drivers return protocol `messages` only. An absent override is
 * passed through as absent so the envelope counts RECORD messages; it is never
 * turned into a zero.
 */
function envelopeForDriverResult(
	driverResult: Extract<DriverResult, { exercised: true }>,
	stream: string,
): StreamEvidenceEnvelope {
	return deriveStreamEnvelope(
		driverResult.messages,
		stream,
		driverResult.skippedRecords,
		driverResult.enumeratedCounts?.[stream],
		driverResult.emittedCounts?.[stream],
	);
}

/** Profile 3.6: a state_stream child inherits an outcome, never parent counts. */
function evaluateDriverStream(
	result: Extract<DriverResult, { exercised: true }>,
	manifest: ConnectorManifest,
	stream: string,
	seen: ReadonlySet<string> = new Set(),
): ReturnType<typeof evaluateStreamCoherence> {
	if (seen.has(stream))
		throw new Error(`checkpoint dependency cycle at ${stream}`);
	const entry = manifest.streams?.find(
		(candidate) => candidate.name === stream,
	);
	const own = envelopeForDriverResult(result, stream);
	if (typeof entry?.state_stream === "string") {
		if (
			result.messages.some(
				(message) =>
					message.type === "DETAIL_COVERAGE" && message.stream === stream,
			)
		) {
			throw new Error(
				`${stream}: state_stream children must not emit DETAIL_COVERAGE`,
			);
		}
		if (own.skipped || own.pending_detail_gaps)
			return evaluateStreamCoherence(
				own,
				proofDeclarationFor(manifest, stream),
			);
		return evaluateDriverStream(
			result,
			manifest,
			entry.state_stream,
			new Set([...seen, stream]),
		);
	}
	return evaluateStreamCoherence(own, proofDeclarationFor(manifest, stream));
}

/** Run a driver and evaluate one of its streams under the shared oracle in
 *  one call — the common shape every capability-pin test below needs.
 *  Throws (failing the test with a clear message) if the driver reports
 *  itself unexercised, since every capability-pin driver is a deliberately-
 *  authored happy/mutation-path fixture that must always run. */
async function runAndEvaluate(
	driver: ConnectorDriver | undefined,
	stream: string,
	manifestKey: string,
): Promise<{
	envelope: StreamEvidenceEnvelope;
	result: DriverResult;
	verdict: ReturnType<typeof evaluateStreamCoherence>;
}> {
	assert.ok(driver, `no driver registered for ${manifestKey}.${stream}`);
	const result = await driver.run();
	if (!result.exercised) {
		throw new Error(
			`driver for ${manifestKey}.${stream} reported unexercised: ${result.reason}`,
		);
	}
	const manifest = readManifest(manifestKey);
	assert.ok(manifest, `manifest missing for ${manifestKey}`);
	const envelope = deriveStreamEnvelope(
		result.messages,
		stream,
		result.skippedRecords,
	);
	const verdict = evaluateDriverStream(result, manifest, stream);
	return { envelope, result, verdict };
}

// ─── The gate: run every registered driver once, evaluate every connector ──

test("verified-coverage conformance: every exercised required stream proves coverage under the shared @pdpp/reference-contract oracle", async () => {
	const driverEntries = Object.entries(CONNECTOR_DRIVERS);
	const results = await Promise.all(
		driverEntries.map(async ([connectorKey, driver]) => {
			try {
				return { connectorKey, result: await driver.run() };
			} catch (error) {
				return {
					connectorKey,
					result: { exercised: true, messages: [] } as DriverResult,
					thrown: error instanceof Error ? error.message : String(error),
				};
			}
		}),
	);
	const driverResults = new Map(results.map((r) => [r.connectorKey, r]));

	const failures: string[] = [];
	const unexercisedSummary: string[] = [];
	const provenSummary: string[] = [];

	for (const { connectorKey, stream } of allRequiredStreamPairs()) {
		const label = `${connectorKey}.${stream}`;
		const driverEntry = CONNECTOR_DRIVERS[connectorKey];
		const covers = driverEntry?.coveredStreams.includes(stream) ?? false;

		if (!covers) {
			unexercisedSummary.push(label);
			continue;
		}

		const entry = driverResults.get(connectorKey);
		if (entry && "thrown" in entry) {
			failures.push(
				`${label}: driver threw (${entry.thrown}) — a registered happy-path fixture must not throw`,
			);
			continue;
		}
		const driverResult = entry?.result;
		if (!driverResult?.exercised) {
			failures.push(
				`${label}: driver reported unexercised (${driverResult?.reason ?? "no reason given"})`,
			);
			continue;
		}

		const done = doneMessage(driverResult.messages);
		if (done?.status === "failed") {
			failures.push(
				`${label}: driver's DONE reported status=failed — a registered happy-path fixture must succeed, not silently exempt this stream`,
			);
			continue;
		}

		const manifest = readManifest(connectorKey);
		if (!manifest) {
			failures.push(
				`${label}: manifest missing — cannot derive a proof declaration`,
			);
			continue;
		}
		const envelope = envelopeForDriverResult(driverResult, stream);
		const verdict = evaluateDriverStream(driverResult, manifest, stream);

		if (!verdict.proven) {
			failures.push(
				`${label}: shared oracle reports proven=false, reason=${verdict.reason} (envelope: checkpoint=${JSON.stringify(envelope.checkpoint)}, collected=${envelope.collected}, considered=${envelope.considered}, covered=${envelope.covered})`,
			);
			continue;
		}

		provenSummary.push(label);
	}

	const provenLine = `${provenSummary.length} stream(s) proven: ${provenSummary.join(", ")}`;
	const unexercisedLine = `${unexercisedSummary.length} stream(s) unexercised (checked against the ratchet, not asserted here): ${unexercisedSummary.join(", ")}`;

	assert.deepEqual(
		failures,
		[],
		`verified-coverage contract violated for ${failures.length} exercised stream(s):\n${failures.map((f) => `  - ${f}`).join("\n")}\n${provenLine}\n${unexercisedLine}`,
	);
	assert.ok(
		provenSummary.length > 0,
		`expected at least one stream to be proven this run — the gate is not exercising anything.\n${unexercisedLine}`,
	);

	// Every one of the 5 shared CoverageProofStrategy variants must be
	// mechanically exercised somewhere in THIS gate run — the four
	// window-bounding strategies via a proven required stream in
	// provenSummary above, and parent_detail_accounting via a direct call to
	// the real GroupMe probe (it is excluded from window-bounding by design,
	// and its own manifest stream is required:false so it cannot appear in
	// provenSummary itself — see runParentDetailAccountingProbe's doc comment).
	// This gate CALLS the probe directly rather than trusting a narratively
	// adjacent `test(...)` block to have run: deleting or breaking that
	// separate capability-pin test can no longer leave this assertion green.
	const provenStrategies = new Set<CoverageProofStrategy>();
	for (const label of provenSummary) {
		const [connectorKey, stream] = label.split(".", 2) as [string, string];
		const manifest = readManifest(connectorKey);
		const strategy = manifest
			? proofDeclarationFor(manifest, stream).coverage_strategy
			: null;
		if (strategy) {
			provenStrategies.add(strategy);
		}
	}

	const parentDetailProbe = await runParentDetailAccountingProbe();
	assert.ok(parentDetailProbe.ok, parentDetailProbe.report);

	for (const strategy of ALL_COVERAGE_PROOF_STRATEGIES) {
		if (strategy === "parent_detail_accounting") {
			// Verified above via the direct probe call, not window-bounding
			// proof — a bare `provenStrategies.has(...)` check would be the wrong
			// question for the one strategy where an uncovered attachment, not
			// `proven: true`, IS the expected/discriminating outcome.
			continue;
		}
		assert.ok(
			provenStrategies.has(strategy),
			`expected at least one proven stream for strategy ${strategy} in this run's required-stream loop — proven strategies: ${[...provenStrategies].join(", ")}`,
		);
	}
});

// ─── Ratchet: unexercised coverage cannot silently grow ────────────────────

test("ratchet: every unexercised required stream is a deliberate, checked-in entry — no silent new gaps, no stale entries", () => {
	const actuallyUnexercised = new Set<string>();
	for (const { connectorKey, stream } of allRequiredStreamPairs()) {
		const driverEntry = CONNECTOR_DRIVERS[connectorKey];
		const covers = driverEntry?.coveredStreams.includes(stream) ?? false;
		if (!covers) {
			actuallyUnexercised.add(`${connectorKey}.${stream}`);
		}
	}

	const newUnlistedGaps = [...actuallyUnexercised]
		.filter((label) => !KNOWN_UNEXERCISED_COVERAGE.has(label))
		.sort((a, b) => a.localeCompare(b));
	const staleListedEntries = [...KNOWN_UNEXERCISED_COVERAGE]
		.filter((label) => !actuallyUnexercised.has(label))
		.sort((a, b) => a.localeCompare(b));

	assert.deepEqual(
		newUnlistedGaps,
		[],
		`${newUnlistedGaps.length} required stream(s) are unexercised without a checked-in reason — a new production-ready/real-unlisted connector or manifest edit bypassed this gate silently. Add a deliberate entry to KNOWN_UNEXERCISED_COVERAGE in coverage-conformance-drivers.ts naming why, or register a driver: ${newUnlistedGaps.join(", ")}`,
	);
	assert.deepEqual(
		staleListedEntries,
		[],
		`${staleListedEntries.length} entries in KNOWN_UNEXERCISED_COVERAGE no longer correspond to an actually-unexercised required stream (a driver now covers them, or the manifest no longer requires them) — remove the stale entry so the allowlist reflects reality: ${staleListedEntries.join(", ")}`,
	);
});

// ─── Capability pins: permanent claims about what each driver proves ──────
//
// Unlike a "known gap" pin (which asserts today's broken state and would
// itself start failing the moment a connector lane lands its fix), these
// assert properties that stay true regardless of the current pass/fail
// state of any one connector: the driver mechanism itself reaches the real
// production code path and the shared oracle can express both a nonzero and
// a genuinely empty (considered=covered=0) proven verdict from it. They
// exist to prove the gate is not vacuous — if these ever fail, the DRIVERS
// or the ENVELOPE DERIVATION are broken, independent of whether any one
// connector currently passes the aggregate gate above.

test("capability: Venmo proves the complete synthetic profile, friends and transaction inventories", async () => {
	const driver = CONNECTOR_DRIVERS.venmo;
	assert.ok(driver, "no driver registered for venmo");
	assert.deepEqual(driver.coveredStreams, [
		"profile",
		"friends",
		"transactions",
	]);
	const result = await driver.run();
	assert.ok(result.exercised, "Venmo coverage fixture must execute");
	const manifest = readManifest("venmo");
	assert.ok(manifest, "manifest missing for venmo");
	for (const [stream, expected] of Object.entries({
		profile: 1,
		friends: 3,
		transactions: 3,
	})) {
		const envelope = envelopeForDriverResult(result, stream);
		assert.equal(result.enumeratedCounts?.[stream], expected, stream);
		assert.equal(envelope.collected, expected, stream);
		assert.equal(envelope.considered, expected, stream);
		assert.equal(envelope.covered, expected, stream);
		assert.equal(envelope.skipped, null, stream);
		assert.equal(
			evaluateDriverStream(result, manifest, stream).proven,
			true,
			stream,
		);
	}
});

test("capability: Venmo's transaction limit defers unfinished coverage", async () => {
	const { runDeferredCoverageDriver } = await import(
		"../venmo/coverage-driver.ts"
	);
	const { MAX_TRANSACTION_PAGES } = await import("../venmo/index.ts");
	const result = await runDeferredCoverageDriver();
	assert.ok(result.exercised, "Venmo deferred coverage fixture must execute");
	const manifest = readManifest("venmo");
	assert.ok(manifest, "manifest missing for venmo");
	const envelope = envelopeForDriverResult(result, "transactions");
	assert.equal(result.enumeratedCounts?.transactions, MAX_TRANSACTION_PAGES);
	assert.equal(envelope.collected, MAX_TRANSACTION_PAGES);
	assert.equal(envelope.covered, MAX_TRANSACTION_PAGES);
	assert.equal(envelope.considered, MAX_TRANSACTION_PAGES + 1);
	assert.equal(envelope.skipped?.reason, "transactions_deferred");
	const skip = result.messages.find(
		(message) =>
			message.type === "SKIP_RESULT" && message.stream === "transactions",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.equal(
		evaluateDriverStream(result, manifest, "transactions").proven,
		false,
		"unfinished transaction history must not prove coverage",
	);
});

test("capability: calendar paging proves complete events, but a deferred page is not complete", async () => {
	const happy = await runAndEvaluate(
		CONNECTOR_DRIVERS.google_calendar,
		"events",
		"google_calendar",
	);
	assert.equal(happy.verdict.proven, true);
	assert.equal(happy.envelope.considered, 2);
	assert.equal(happy.envelope.covered, 2);
	const { runCoverageDriver } = await import(
		"../google_calendar/coverage-driver.ts"
	);
	const deferred = await runAndEvaluate(
		{
			coveredStreams: ["calendars", "events"],
			run: () => runCoverageDriver(1),
		},
		"events",
		"google_calendar",
	);
	assert.equal(deferred.verdict.proven, false);
	assert.deepEqual(deferred.envelope.skipped, {
		reason: "page_budget_deferred",
	});
	// The paused calendar was read up to the limit, so the counts agree; the
	// "more to come" skip is what keeps the run from being complete.
	assert.equal(deferred.envelope.considered, 2);
	assert.equal(deferred.envelope.covered, 2);
});

test("capability: Amazon's real emitOrdersCoverage path proves under the shared oracle for a nonzero 'orders' run", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		CONNECTOR_DRIVERS.amazon,
		"orders",
		"amazon",
	);
	assert.deepEqual(verdict, { proven: true, reason: "enumeration_boundary" });
	assert.equal(envelope.considered, 1);
	assert.equal(envelope.covered, 1);
});

test("capability: Amazon's real emitOrdersCoverage path proves verified emptiness under the shared oracle when the boundary is genuinely empty", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		AMAZON_ZERO_RESULT_DRIVER,
		"orders",
		"amazon",
	);
	assert.deepEqual(verdict, { proven: true, reason: "enumeration_boundary" });
	assert.equal(envelope.considered, 0);
	assert.equal(envelope.covered, 0);
});

/** The six content streams (the original pins) plus their five stats streams. */
const REDDIT_STREAMS = [
	"submitted",
	"comments",
	"saved",
	"upvoted",
	"downvoted",
	"hidden",
	"submitted_stats",
	"comments_stats",
	"upvoted_stats",
	"downvoted_stats",
	"hidden_stats",
];

test("capability: Reddit full-inventory outputs prove measured source enumeration without STATE or self-coverage messages", async () => {
	const driver = CONNECTOR_DRIVERS.reddit;
	assert.ok(driver);
	const result = await driver.run();
	if (!result.exercised) {
		assert.fail(`reddit driver reported unexercised: ${result.reason}`);
	}
	const manifest = readManifest("reddit");
	assert.ok(manifest);
	assert.equal(
		result.messages.some(
			(m) => m.type === "STATE" || m.type === "DETAIL_COVERAGE",
		),
		false,
		"full-inventory streams emit neither empty checkpoints nor undeclared self-coverage",
	);
	for (const stream of REDDIT_STREAMS) {
		const declaration:
			| NonNullable<typeof manifest.streams>[number]
			| undefined = manifest.streams?.find((s) => s.name === stream);
		assert.equal(
			declaration?.coverage_strategy,
			"full_inventory",
			`${stream}: strategy`,
		);
		assert.equal(
			(declaration as { incremental?: boolean } | undefined)?.incremental,
			false,
			`${stream}: non-incremental`,
		);
		assert.equal(
			"state_stream" in (declaration ?? {}),
			false,
			`${stream}: no parent declaration`,
		);
		assert.equal(
			"parent_streams" in (declaration ?? {}),
			false,
			`${stream}: no parent declaration`,
		);
		const envelope = envelopeForDriverResult(result, stream);
		// The synthetic source contains one row for each output boundary. Compare
		// that source-side count with actual RECORD messages; do not claim durable
		// host storage or derive a covered numerator from connector-side validation.
		assert.equal(envelope.considered, 1, `${stream}: considered`);
		assert.equal(envelope.covered, null, `${stream}: no covered numerator`);
		assert.equal(
			envelope.collected,
			1,
			`${stream}: in-process shape-checked record count`,
		);
		assert.deepEqual(
			envelope.skipped,
			null,
			`${stream}: no validation-rejected record expected`,
		);
		const verdict = evaluateStreamCoherence(
			envelope,
			proofDeclarationFor(manifest, stream),
		);
		assert.equal(
			verdict.proven,
			true,
			`${stream}: expected proven, got ${verdict.reason}`,
		);
	}
});

test("mutation: a schema-invalid Reddit record fails full-inventory proof at the runtime validation boundary", async () => {
	const manifest = readManifest("reddit");
	assert.ok(manifest);
	const result = await REDDIT_MALFORMED_DRIVER.run();
	if (!result.exercised) {
		assert.fail(
			`reddit malformed driver reported unexercised: ${result.reason}`,
		);
	}
	for (const stream of REDDIT_STREAMS) {
		const envelope = deriveStreamEnvelope(
			result.messages,
			stream,
			result.skippedRecords,
			result.enumeratedCounts?.[stream],
		);
		assert.equal(
			envelope.considered,
			1,
			`${stream}: considered (the record was weighed)`,
		);
		assert.equal(
			envelope.covered,
			null,
			`${stream}: no connector coverage numerator`,
		);
		assert.equal(
			envelope.collected,
			0,
			`${stream}: invalid record was not emitted`,
		);
		assert.ok(
			envelope.skipped,
			`${stream}: skippedRecords must surface as envelope.skipped`,
		);
		const verdict = evaluateStreamCoherence(
			envelope,
			proofDeclarationFor(manifest, stream),
		);
		assert.equal(
			verdict.proven,
			false,
			`${stream}: a validation-rejected record must not read proven (got reason=${verdict.reason})`,
		);
		assert.equal(
			verdict.reason,
			"unresolved_attempt",
			`${stream}: the shared oracle's rule 1 (unresolved attempt) must fire before the checkpoint/considered rules ever get a chance to launder this`,
		);
	}
});

test("mutation: missing validation-skip fidelity cannot make an invalid full-inventory row complete", async () => {
	const result = await REDDIT_MALFORMED_DRIVER.run();
	if (!result.exercised) {
		assert.fail(
			`reddit malformed driver reported unexercised: ${result.reason}`,
		);
	}
	const manifest = readManifest("reddit");
	assert.ok(manifest);
	const envelopeWithoutSkipFidelity = deriveStreamEnvelope(
		result.messages,
		"submitted",
		[],
		result.enumeratedCounts?.submitted,
	);
	assert.deepEqual(
		envelopeWithoutSkipFidelity.skipped,
		null,
		"confirms the pre-fix code path: with skippedRecords withheld, the envelope reports no skip at all",
	);
	assert.equal(envelopeWithoutSkipFidelity.considered, 1);
	assert.equal(envelopeWithoutSkipFidelity.covered, null);
	assert.equal(envelopeWithoutSkipFidelity.collected, 0);
	const verdictWithoutSkipFidelity = evaluateStreamCoherence(
		envelopeWithoutSkipFidelity,
		proofDeclarationFor(manifest, "submitted"),
	);
	assert.equal(
		verdictWithoutSkipFidelity.proven,
		false,
		"the emitted-record count is below the measured source-side enumeration count",
	);
	assert.equal(verdictWithoutSkipFidelity.reason, "boundary_shortfall");
});

test("mutation: resource-excluded Reddit rows remain in the measured source boundary", async () => {
	const result = await REDDIT_EXCLUDED_DRIVER.run();
	if (!result.exercised) assert.fail(result.reason);
	const manifest = readManifest("reddit");
	assert.ok(manifest);
	const envelope = deriveStreamEnvelope(
		result.messages,
		"submitted",
		result.skippedRecords,
		result.enumeratedCounts?.submitted,
	);
	assert.equal(envelope.considered, 1);
	assert.equal(
		envelope.collected,
		0,
		"runtime selection excludes the source row",
	);
	assert.equal(envelope.covered, null, "no connector-supplied numerator");
	assert.deepEqual(
		evaluateStreamCoherence(
			envelope,
			proofDeclarationFor(manifest, "submitted"),
		),
		{ proven: false, reason: "boundary_shortfall" },
	);
});

test("capability: Apple Contacts' real subprocess entrypoint proves under the shared oracle for all three required full_inventory streams", async () => {
	const driver = CONNECTOR_DRIVERS.apple_contacts;
	assert.ok(driver);
	const result = await driver.run();
	if (!result.exercised) {
		assert.fail(`apple_contacts driver reported unexercised: ${result.reason}`);
	}
	const manifest = readManifest("apple_contacts");
	assert.ok(manifest);
	for (const stream of ["address_books", "contacts", "contact_groups"]) {
		const envelope = deriveStreamEnvelope(result.messages, stream);
		const verdict = evaluateStreamCoherence(
			envelope,
			proofDeclarationFor(manifest, stream),
		);
		assert.equal(
			verdict.proven,
			true,
			`${stream}: expected proven, got ${verdict.reason}`,
		);
	}
});

// ─── snapshot_import_receipt: Google Messages `messages` ───────────────────

test("capability: Google Messages' real subprocess entrypoint proves under the shared oracle for a nonzero snapshot_import_receipt run", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		CONNECTOR_DRIVERS.google_messages,
		"messages",
		"google_messages",
	);
	assert.equal(verdict.proven, true, `expected proven, got ${verdict.reason}`);
	assert.equal(envelope.considered, 2);
	assert.equal(envelope.covered, 2);
});

test("capability: Google Messages' real subprocess entrypoint proves verified emptiness for a genuinely empty archive", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		GOOGLE_MESSAGES_EMPTY_DRIVER,
		"messages",
		"google_messages",
	);
	assert.equal(verdict.proven, true, `expected proven, got ${verdict.reason}`);
	assert.equal(envelope.considered, 0);
	assert.equal(envelope.covered, 0);
});

test("mutation: gmcli schema drift on messages produces a real SKIP_RESULT, not laundered into proven coverage", async () => {
	const { envelope, result, verdict } = await runAndEvaluate(
		GOOGLE_MESSAGES_MALFORMED_DRIVER,
		"messages",
		"google_messages",
	);
	const skip = result.exercised
		? result.messages.find(
				(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
					m.type === "SKIP_RESULT" && m.stream === "messages",
			)
		: undefined;
	assert.ok(
		skip,
		"expected a real production SKIP_RESULT for messages, not a synthetic envelope",
	);
	assert.deepEqual(envelope.skipped, { reason: skip?.reason });
	assert.equal(
		verdict.proven,
		false,
		`a schema-drift SKIP_RESULT must not read proven (got reason=${verdict.reason})`,
	);
	assert.equal(verdict.reason, "unresolved_attempt");
});

test("mutation: gmcli not-paired failure produces a real SKIP_RESULT for messages, not laundered into proven coverage", async () => {
	// Unlike the schema-drift mutation above, this connector treats an
	// unpaired device as a soft, user-actionable skip: DONE still reports
	// "succeeded" (verified against connectors/google_messages/
	// integration.test.ts's own "not paired" test) — proving the gate reads
	// the real SKIP_RESULT itself as what withholds proof, not the run's
	// overall success/failure.
	const { envelope, result, verdict } = await runAndEvaluate(
		GOOGLE_MESSAGES_NOT_PAIRED_DRIVER,
		"messages",
		"google_messages",
	);
	const done = result.exercised ? doneMessage(result.messages) : undefined;
	assert.equal(
		done?.status,
		"succeeded",
		"sanity: this connector treats not-paired as a soft skip, not a run failure",
	);
	const skip = result.exercised
		? result.messages.find(
				(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
					m.type === "SKIP_RESULT" && m.stream === "messages",
			)
		: undefined;
	assert.equal(skip?.reason, "gmcli_not_paired");
	assert.deepEqual(envelope.skipped, { reason: "gmcli_not_paired" });
	assert.equal(
		verdict.proven,
		false,
		`a not-paired SKIP_RESULT must not read proven (got reason=${verdict.reason})`,
	);
	assert.equal(verdict.reason, "unresolved_attempt");
});

test("mutation: a driver's genuinely failed DONE (Apple Contacts, rejected credentials) fails every stream it was meant to prove, not silently exempted", async () => {
	const result = await APPLE_CONTACTS_AUTH_FAILURE_DRIVER.run();
	if (!result.exercised) {
		assert.fail(
			`apple_contacts auth-failure driver reported unexercised: ${result.reason}`,
		);
	}
	const done = doneMessage(result.messages);
	assert.equal(
		done?.status,
		"failed",
		"a rejected-credential run's real DONE must report failed",
	);
	assert.equal(done?.error?.code, "auth_failed");
	// The aggregate gate's own failed-DONE check (see the main test above)
	// is what actually turns this into a hard failure for
	// address_books/contacts/contact_groups; this pin exists so that check
	// has a permanent, real-production counterexample to run against,
	// independent of whether Apple Contacts' happy-path fixture currently
	// passes.
});

// ─── singleton_presence: YNAB `account_stats` ──────────────────────────────

test("capability: YNAB's real ynabCollect path (via its DI request seam) proves under the shared oracle for a nonzero singleton_presence run", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		CONNECTOR_DRIVERS.ynab,
		"account_stats",
		"ynab",
	);
	assert.equal(verdict.proven, true, `expected proven, got ${verdict.reason}`);
	assert.equal(envelope.considered, 1);
	assert.equal(envelope.covered, 1);
});

test("mutation: a zero-budget YNAB run emits no account_stats coverage — absence of evidence must not be laundered into proven", async () => {
	const { result, verdict } = await runAndEvaluate(
		YNAB_ACCOUNT_STATS_ZERO_BUDGETS_DRIVER,
		"account_stats",
		"ynab",
	);
	if (result.exercised) {
		const coverage = result.messages.find(
			(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				m.type === "DETAIL_COVERAGE" && m.stream === "account_stats",
		);
		assert.equal(
			coverage,
			undefined,
			"no budgets ran, so no account_stats coverage should be fabricated",
		);
	}
	assert.equal(
		verdict.proven,
		false,
		`zero budgets must not read proven (got reason=${verdict.reason})`,
	);
});

test("mutation: a real two-budget YNAB run with one malformed account leaves account_stats covered < considered — the shared oracle must reject it, not launder it via the closed checkpoint window", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		YNAB_ACCOUNT_STATS_TWO_BUDGETS_ONE_MALFORMED_DRIVER,
		"account_stats",
		"ynab",
	);
	// Drives production's real collectAccountsAndStats loop end to end; this
	// is not a synthetic envelope or a hardcoded fixture count — considered=2
	// and covered=1 fall out of validateRecord actually rejecting budget B's
	// malformed account_stats record.
	assert.equal(
		envelope.considered,
		2,
		"both budgets' accounts were enumerated",
	);
	assert.equal(
		envelope.covered,
		1,
		"only budget A's account was validly accounted for",
	);
	assert.equal(
		verdict.proven,
		false,
		`an explicit covered shortfall must fail even though singleton_presence is window-bounding and the checkpoint closed (got proven=true, reason=${verdict.reason})`,
	);
	// `trackAndEmit` still attempts the malformed record, so the real runtime's
	// skip bookkeeping fires (rule 1, unresolved_attempt) before rule 2's
	// considered/covered comparison ever runs — a schema-invalid row is a
	// strictly stronger signal than a bare shortfall, and rule 1 correctly
	// outranks rule 2 (see coherence.ts's precedence doc). This still proves
	// the exact claim this test exists for: covered=1 < considered=2 is NEVER
	// laundered into `proven: true` through the real production loop, for
	// either reason. The explicit-covered-numerator rule itself (a shortfall
	// with NO skip in play) is proven directly by
	// packages/reference-contract/test/evidence-coherence.test.ts's
	// "an explicit covered shortfall on a closed window..." cases.
	assert.equal(verdict.reason, "unresolved_attempt");
});

test("capability: the ynab ratchet correctly names every remaining real required stream (account_stats is now driven; the rest stay undriven by design)", () => {
	const manifest = readManifest("ynab");
	assert.ok(manifest);
	const requiredStreams = proofRequiredStreams(manifest);
	assert.ok(
		requiredStreams.length > 0,
		"ynab must declare required proof-demanding streams for this pin to be meaningful",
	);
	assert.equal(
		"ynab" in CONNECTOR_DRIVERS,
		true,
		"ynab.account_stats is now driven via ynabCollect's DI seam",
	);
	for (const stream of requiredStreams) {
		if (CONNECTOR_DRIVERS.ynab?.coveredStreams.includes(stream)) {
			continue;
		}
		assert.ok(
			KNOWN_UNEXERCISED_COVERAGE.has(`ynab.${stream}`),
			`ynab.${stream} is required but missing from KNOWN_UNEXERCISED_COVERAGE`,
		);
	}
});

// ─── GroupMe required streams: terminal evidence capability pins ───────────
//
// These pins use the same real collect() path as the aggregate driver. They
// are deliberately about the terminal evidence shape, not merely record
// counts: a clean empty inventory must carry explicit 0/0 coverage, and a
// multi-page walk must report the complete enumerated boundary even when the
// fingerprint cursor emits fewer (or no) records.

test("capability: GroupMe's four required streams are registered in the connector-neutral coverage gate", () => {
	assert.deepEqual(
		CONNECTOR_DRIVERS.groupme?.coveredStreams,
		["groups", "group_messages", "direct_messages", "direct_chat_messages"],
		"the gate must exercise every GroupMe stream whose manifest requires proof",
	);
});

test("capability: GroupMe's empty direct inventory emits measured 0/0 proof for both direct streams", async () => {
	const result = await GROUPME_ZERO_DIRECT_INVENTORY_DRIVER.run();
	if (!result.exercised) {
		assert.fail(
			`groupme zero-direct driver reported unexercised: ${result.reason}`,
		);
	}
	const manifest = readManifest("groupme");
	assert.ok(manifest, "GroupMe manifest must exist for the coverage oracle");

	for (const stream of ["direct_messages", "direct_chat_messages"]) {
		const envelope = envelopeForDriverResult(result, stream);
		const verdict = evaluateStreamCoherence(
			envelope,
			proofDeclarationFor(manifest, stream),
		);
		assert.equal(
			envelope.collected,
			0,
			`${stream} has no inventory, so it emits no records`,
		);
		assert.equal(
			envelope.considered,
			0,
			`${stream} must report an observed empty boundary, not null`,
		);
		assert.equal(
			envelope.covered,
			0,
			`${stream} must preserve the explicit empty numerator`,
		);
		assert.equal(
			verdict.proven,
			true,
			`${stream} has a clean, measured empty boundary`,
		);
		assert.equal(verdict.reason, "enumeration_boundary");
	}

	for (const stream of ["groups", "group_messages"]) {
		const envelope = deriveStreamEnvelope(
			result.messages,
			stream,
			result.skippedRecords,
		);
		const verdict = evaluateStreamCoherence(
			envelope,
			proofDeclarationFor(manifest, stream),
		);
		assert.equal(
			envelope.considered,
			1,
			`${stream} observed the non-empty group side of the fixture`,
		);
		assert.equal(envelope.covered, 1);
		assert.equal(
			verdict.proven,
			true,
			`${stream} proves in the same non-degenerate run`,
		);
	}
});

test("capability: GroupMe's high-volume group walk folds every page and group into terminal coverage", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		GROUPME_HIGH_VOLUME_DRIVER,
		"group_messages",
		"groupme",
	);
	const expectedMessages = 205 * 2;

	assert.equal(
		envelope.considered,
		expectedMessages,
		"terminal considered must include all pages from both groups, not only the first page",
	);
	assert.equal(
		envelope.covered,
		expectedMessages,
		"terminal covered must preserve the full measured group-message boundary",
	);
	assert.equal(verdict.proven, true);
	assert.equal(verdict.reason, "enumeration_boundary");
});

// ─── parent_detail_accounting: GroupMe `attachments` (required: false) ────
//
// The one strategy the shared oracle excludes from window-bounding
// (coherence.ts's strategyBoundsWindowRatherThanCounting deliberately omits
// it): its numerator must actually satisfy its denominator, so
// `boundary_shortfall` is reachable ONLY through this strategy. `attachments`
// is `required: false` in groupme.json, so it cannot appear in
// allRequiredStreamPairs()/the aggregate gate/ratchet above — these pins are
// its entire proof surface, mirroring how AMAZON_ZERO_RESULT_DRIVER and
// REDDIT_MALFORMED_DRIVER already prove claims outside the required-stream
// loop.

test("capability: GroupMe's real collect() path reads unresolved_attempt for parent_detail_accounting when a blob backend is unconfigured", async () => {
	const { envelope, verdict } = await runAndEvaluate(
		GROUPME_ATTACHMENTS_SHORTFALL_DRIVER,
		"attachments",
		"groupme",
	);
	assert.equal(envelope.considered, 1, "the one attachment was considered");
	assert.equal(
		envelope.covered,
		0,
		"no blob backend configured — hydration_status stays 'deferred', never covered",
	);
	assert.equal(
		verdict.proven,
		false,
		`an uncovered attachment must not read proven under parent_detail_accounting (got reason=${verdict.reason})`,
	);
	assert.equal(
		verdict.reason,
		"unresolved_attempt",
		// The missing upload credential is declared as a SKIP_RESULT, and the oracle ranks a declared skip above the covered < considered shortfall.
		"the declared blob_upload_unavailable skip names the gap, so it outranks boundary_shortfall",
	);
});

test("mutation: GroupMe withholds only the failed attachment parent while preserving the successful sibling's report", async () => {
	const result = await GROUPME_ATTACHMENTS_WITHHELD_DRIVER.run();
	if (!result.exercised) {
		assert.fail(
			`groupme withheld driver reported unexercised: ${result.reason}`,
		);
	}
	const coverage = result.messages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "attachments",
	);
	assert.equal(
		coverage.length,
		1,
		"the failed group_messages parent must emit no coverage report",
	);
	assert.equal(coverage[0]?.state_stream, "direct_chat_messages");
	assert.equal(coverage[0]?.considered, 1);
	assert.equal(
		coverage[0]?.covered,
		0,
		"the successful parent still reports its real unconfigured-backend shortfall",
	);
});

test("capability: groupme.attachments is required:false and therefore absent from the aggregate required-stream gate/ratchet by construction", () => {
	const manifest = readManifest("groupme");
	assert.ok(manifest);
	const requiredStreams = proofRequiredStreams(manifest);
	assert.ok(
		!requiredStreams.includes("attachments"),
		"attachments must stay required:false in the manifest for this pin's premise to hold — its proof lives in the capability pins above, not the required-stream loop",
	);
	assert.ok(
		!KNOWN_UNEXERCISED_COVERAGE.has("groupme.attachments"),
		"attachments is not a required stream, so it must not appear in the required-stream ratchet either",
	);
});

// ─── Driver-result → envelope: absent count is not a zero count ────────────

const recordCount = (messages: readonly EmittedMessage[], stream: string) =>
	messages.filter(
		(m) =>
			(m as { type?: unknown }).type === "RECORD" &&
			(m as { stream?: unknown }).stream === stream,
	).length;

test("count boundary: a real subprocess driver (Jellyfin, messages only) collects what it emitted", async () => {
	const driver = CONNECTOR_DRIVERS.jellyfin;
	assert.ok(driver, "jellyfin driver registered");
	const result = await driver.run();
	if (!result.exercised) {
		assert.fail(`jellyfin driver reported unexercised: ${result.reason}`);
	}
	assert.equal(
		result.emittedCounts,
		undefined,
		"precondition: this driver reports protocol messages only",
	);
	let sawRecords = 0;
	for (const stream of driver.coveredStreams) {
		const emitted = recordCount(result.messages, stream);
		sawRecords += emitted;
		assert.equal(
			envelopeForDriverResult(result, stream).collected,
			emitted,
			`${stream}: collected must equal the RECORD messages on the wire`,
		);
	}
	assert.ok(sawRecords > 0, "the driver must emit at least one RECORD");
});

test("count boundary: an explicit in-process count is kept, including an explicit zero", () => {
	const record: EmittedMessage = {
		type: "RECORD",
		stream: "items",
		key: "a",
		data: { id: "a" },
		emitted_at: "2026-10-14T12:00:00.000Z",
	};
	const base = { exercised: true as const, messages: [record] };
	assert.equal(
		envelopeForDriverResult({ ...base, emittedCounts: { items: 0 } }, "items")
			.collected,
		0,
	);
	assert.equal(
		envelopeForDriverResult(
			{ exercised: true, messages: [], emittedCounts: { items: 3 } },
			"items",
		).collected,
		3,
	);
	assert.equal(
		envelopeForDriverResult({ ...base, emittedCounts: { other: 9 } }, "items")
			.collected,
		1,
		"a count for a different stream does not count for this one",
	);
});

function receipt(messages: readonly EmittedMessage[], stream: string) {
	return messages.find(
		(
			message,
		): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE" && message.stream === stream,
	);
}
function stateOf(messages: readonly EmittedMessage[]) {
	return Object.fromEntries(
		messages.flatMap((message) =>
			message.type === "STATE" ? [[message.stream, message.cursor]] : [],
		),
	);
}
function localOutcome(
	connector: "claude_code" | "codex",
	messages: readonly EmittedMessage[],
	stream: string,
) {
	const manifest = readManifest(connector);
	assert.ok(manifest);
	return evaluateDriverStream({ exercised: true, messages }, manifest, stream);
}
for (const connector of ["claude_code", "codex"] as const) {
	test(`local collectors: ${connector} measures populated sources and unchanged snapshots`, async () => {
		await withLocalFiles(connector, async ({ run }) => {
			const first = await run();
			const manifest = readManifest(connector);
			assert.ok(manifest);
			for (const stream of LOCAL_REQUIRED_STREAMS[connector]) {
				const entry: ManifestStream | undefined = manifest.streams?.find(
					(value) => value.name === stream,
				);
				const expected =
					connector === "claude_code" && stream === "messages" ? 2 : 1;
				assert.equal(
					first.filter(
						(message) => message.type === "RECORD" && message.stream === stream,
					).length,
					expected,
					stream,
				);
				if (entry?.state_stream)
					assert.equal(
						receipt(first, stream),
						undefined,
						`${stream} inherits ${String(entry.state_stream)}`,
					);
				else {
					assert.equal(receipt(first, stream)?.considered, expected, stream);
					assert.equal(receipt(first, stream)?.covered, expected, stream);
				}
				assert.equal(
					localOutcome(connector, first, stream).proven,
					true,
					stream,
				);
			}
			const second = await run(stateOf(first));
			for (const stream of LOCAL_REQUIRED_STREAMS[connector])
				assert.equal(
					localOutcome(connector, second, stream).proven,
					true,
					stream,
				);
			for (const stream of connector === "claude_code"
				? ["skills", "slash_commands", "usage"]
				: ["rules", "prompts", "skills"]) {
				assert.equal(
					receipt(second, stream)?.considered,
					1,
					`${stream} remains enumerated`,
				);
				assert.equal(
					receipt(second, stream)?.covered,
					1,
					`${stream} remains covered`,
				);
			}
			assert.equal(
				second.filter(
					(message) =>
						message.type === "RECORD" && message.stream === "messages",
				).length,
				0,
			);
		});
	});
	test(`local collectors: ${connector} proves genuinely empty sources`, async () => {
		await withLocalFiles(
			connector,
			async ({ run }) => {
				const messages = await run();
				const manifest = readManifest(connector);
				assert.ok(manifest);
				for (const stream of LOCAL_REQUIRED_STREAMS[connector]) {
					const entry = manifest.streams?.find(
						(value) => value.name === stream,
					);
					if (entry?.state_stream)
						assert.equal(receipt(messages, stream), undefined);
					else {
						const expected = stream === "usage" ? 1 : 0; // Claude emits its explicit missing-stats record.
						assert.equal(
							receipt(messages, stream)?.considered,
							expected,
							stream,
						);
						assert.equal(receipt(messages, stream)?.covered, expected, stream);
					}
					assert.equal(
						localOutcome(connector, messages, stream).proven,
						true,
						stream,
					);
				}
			},
			true,
		);
	});
	test(`local collectors: ${connector} malformed transcript never proves complete coverage`, async () => {
		await withLocalFiles(connector, async ({ run, transcript }) => {
			const first = await run();
			await appendFile(transcript, "not-json\n");
			const broken = await run(stateOf(first));
			const repeated = await run(stateOf(broken));
			for (const messages of [broken, repeated]) {
				assert.equal(
					localOutcome(connector, messages, "messages").proven,
					false,
				);
				assert.equal(
					receipt(messages, "sessions"),
					undefined,
					"failed child source also withholds parent coverage",
				);
			}
		});
	});
	test(`local collectors: ${connector} unreadable skill is unknown rather than empty`, async () => {
		await withLocalFiles(connector, async ({ run, home }) => {
			const skill = join(home, "skills/demo/SKILL.md");
			await rm(skill);
			await mkdir(skill);
			const messages = await run({}, ["skills"]);
			assert.equal(localOutcome(connector, messages, "skills").proven, false);
			assert.equal(receipt(messages, "skills"), undefined);
		});
	});
	test(`local collectors: ${connector} children require parent coverage and never emit their own`, async () => {
		await withLocalFiles(connector, async ({ run }) => {
			const messages = await run();
			const manifest = readManifest(connector);
			assert.ok(manifest);
			const children =
				manifest.streams?.filter(
					(entry) => entry.state_stream === "sessions",
				) ?? [];
			assert.ok(children.length > 0);
			const withheld = messages.filter(
				(message) =>
					!(
						message.type === "DETAIL_COVERAGE" && message.stream === "sessions"
					),
			);
			for (const child of children) {
				const stream = String(child.name);
				assert.equal(receipt(messages, stream), undefined);
				assert.equal(localOutcome(connector, messages, stream).proven, true);
				assert.equal(
					localOutcome(connector, withheld, stream).proven,
					false,
					"a bare parent checkpoint does not prove coverage",
				);
			}
		});
	});
}
test("local collectors: malformed Claude usage remains unproven across retries", async () => {
	await withLocalFiles("claude_code", async ({ run, home }) => {
		await writeFile(join(home, "stats-cache.json"), "{");
		const first = await run({}, ["usage"]),
			second = await run(stateOf(first), ["usage"]);
		for (const messages of [first, second])
			assert.equal(
				localOutcome("claude_code", messages, "usage").proven,
				false,
			);
	});
});
test("local collectors: deferred Codex rollout withholds parent coverage", async () => {
	await withLocalFiles("codex", async ({ run }) => {
		const messages = await run({}, undefined, "3600000");
		assert.equal(localOutcome("codex", messages, "messages").proven, false);
		assert.equal(receipt(messages, "sessions"), undefined);
	});
});
test("local collectors: a schema-rejected Claude message invalidates its parent's coverage", async () => {
	await withLocalFiles("claude_code", async ({ run, transcript }) => {
		const text = await readFile(transcript, "utf8");
		await writeFile(
			transcript,
			text.replaceAll('"isSidechain":false', '"isSidechain":null'),
		);
		const messages = await run();
		assert.equal(
			localOutcome("claude_code", messages, "messages").proven,
			false,
		);
		assert.equal(receipt(messages, "sessions"), undefined);
	});
});

test("local collectors: unreadable Codex thread index remains unproven on a quiet retry", async () => {
	await withLocalFiles("codex", async ({ run, home }) => {
		await writeFile(join(home, "state_5.sqlite"), "not a database");
		const first = await run(),
			second = await run(stateOf(first));
		for (const messages of [first, second]) {
			assert.equal(localOutcome("codex", messages, "sessions").proven, false);
			assert.equal(receipt(messages, "sessions"), undefined);
		}
	});
});
