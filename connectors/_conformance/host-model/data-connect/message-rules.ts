// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server's own check of each message that a connector sends. Only the
 * imports, the error class and the list of exports are ours.
 */

import { validateRuntimeContinuationFact } from "@pdpp/connector-protocol/connector-runtime-protocol";
import {
	PERMANENT_DETAIL_GAP_REASON,
	RETRYABLE_DETAIL_GAP_REASONS,
} from "./gap-reasons.ts";
import {
	validateProgressAttachmentHydrationFailureOutcome,
	validateProgressAttachmentHydrationFailureOutcomeSum,
	validateProgressAttachmentRecoveryOutcome,
	validateProgressCollectionRate,
	validateProgressProviderBudget,
} from "./progress-validators.ts";
import { isValidRecoveryHintShape } from "./recovery-hint-rules.ts";

class ProtocolViolation extends Error {
	constructor({ message }: { message: string } & Record<string, unknown>) {
		super(message);
	}
}

export {
	type ConnectorMessage,
	type ScopeByStream,
	type StreamEvidenceOutcomes,
	validateDetailCoverageMessage,
	validateDetailGapAttemptedMessage,
	validateDetailGapMessage,
	validateDetailGapRecoveredMessage,
	validateProgressMessage,
	validateSkipResultMessage,
	validateStateMessage,
	validateStreamEvidenceMessage,
};

// ---- Copied unchanged. See originals.json. ----
function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

interface ConnectorMessage {
  type?: string;
  [key: string]: unknown;
}

interface StreamScope {
  fields?: string[] | null;
  name: string;
  resources?: string[] | null;
  time_range?: { since?: string | null; until?: string | null } | null;
  [key: string]: unknown;
}

type ScopeByStream = Map<string, StreamScope>;

interface AttachmentOutcome {
  object: string;
  [key: string]: unknown;
}

function validateStateMessage(msg: ConnectorMessage, scopeByStream: ScopeByStream, leftOut: ReadonlySet<string>): void {
  if (typeof msg.stream !== "string" || !msg.stream.trim()) {
    throw new Error("Connector emitted invalid STATE.stream: expected non-empty string");
  }
  if (!(scopeByStream.has(msg.stream) || leftOut.has(msg.stream))) {
    throw new Error(`Connector emitted STATE for undeclared stream: ${msg.stream}`);
  }
  if (!isNullish(msg.cursor) && (typeof msg.cursor !== "object" || Array.isArray(msg.cursor))) {
    throw new Error("Connector emitted invalid STATE.cursor: expected object or null");
  }
}

function requireOptionalNonEmptyString(value: unknown, fieldName: string): void {
  if (isNullish(value)) {
    return;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Connector emitted invalid ${fieldName}: expected non-empty string`);
  }
}

function validateOptionalScopedStream(stream: unknown, envelopeType: string, scopeByStream: ScopeByStream): void {
  if (isNullish(stream)) {
    return;
  }
  if (!scopeByStream.has(stream as string)) {
    // String form preserved for back-compat with classifyRuntimeFailure's
    // pattern match (still yields top-level reason: connector_protocol_violation).
    // For PROGRESS specifically we also carry a machine-readable ProtocolViolation;
    // other envelope types keep the legacy plain Error for now.
    const message = `Connector emitted ${envelopeType} for undeclared stream: ${stream}`;
    if (envelopeType === "PROGRESS") {
      throw new ProtocolViolation({
        expected: Array.from(scopeByStream.keys()),
        message,
        message_type: "PROGRESS",
        received: stream,
        stream,
        subtype: "progress_for_undeclared_stream",
      });
    }
    throw new Error(message);
  }
}

function validateProgressMessage(msg: ConnectorMessage, scopeByStream: ScopeByStream): void {
  requireOptionalNonEmptyString(msg.stream, "PROGRESS.stream");
  validateOptionalScopedStream(msg.stream, "PROGRESS", scopeByStream);
  if (typeof msg.message !== "string" || !msg.message.trim()) {
    throw new Error("Connector emitted invalid PROGRESS.message: expected non-empty string");
  }
  for (const fieldName of ["count", "total"]) {
    const value = msg[fieldName];
    if (isNullish(value)) {
      continue;
    }
    if (!Number.isFinite(value) || (value as number) < 0) {
      throw new Error(`Connector emitted invalid PROGRESS.${fieldName}: expected non-negative number`);
    }
  }
  if (!isNullish(msg.provider_budget)) {
    validateProgressProviderBudget(msg.provider_budget);
  }
  if (!isNullish(msg.collection_rate)) {
    validateProgressCollectionRate(msg.collection_rate);
  }
  if (!isNullish(msg.attachment_recovery_outcome)) {
    validateProgressAttachmentRecoveryOutcome(msg.attachment_recovery_outcome);
  }
  if (!isNullish(msg.attachment_hydration_failure_outcome)) {
    validateProgressAttachmentHydrationFailureOutcome(msg.attachment_hydration_failure_outcome);
  }
  // Both fields were just proven object-shaped by the two validators above
  // (or are null/undefined, which the sum check accepts).
  validateProgressAttachmentHydrationFailureOutcomeSum(
    msg.attachment_recovery_outcome as AttachmentOutcome | null | undefined,
    msg.attachment_hydration_failure_outcome as AttachmentOutcome | null | undefined
  );
}

function validateSkipRecoveryHint(value: unknown): void {
  if (!isValidRecoveryHintShape(value)) {
    throw new Error("Connector emitted invalid SKIP_RESULT.recovery_hint");
  }
}

function validateSkipStringArray(value: unknown, fieldName: string): void {
  if (
    !isNullish(value) &&
    (!Array.isArray(value) || value.some((entry: unknown) => typeof entry !== "string" || !entry.trim()))
  ) {
    throw new Error(`Connector emitted invalid SKIP_RESULT.${fieldName}: expected non-empty string array`);
  }
}

function validateSkipTimeRange(value: unknown): void {
  if (isNullish(value)) {
    return;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Connector emitted invalid SKIP_RESULT.time_range: expected object");
  }
  const timeRange = value as Record<string, unknown>;
  for (const fieldName of ["since", "until"]) {
    const bound = timeRange[fieldName];
    if (!isNullish(bound) && (typeof bound !== "string" || !bound.trim())) {
      throw new Error(`Connector emitted invalid SKIP_RESULT.time_range.${fieldName}: expected non-empty string`);
    }
  }
}

function validateSkipResultMessage(msg: ConnectorMessage, scopeByStream: ScopeByStream): void {
  requireOptionalNonEmptyString(msg.stream, "SKIP_RESULT.stream");
  validateOptionalScopedStream(msg.stream, "SKIP_RESULT", scopeByStream);
  requireOptionalNonEmptyString(msg.reason, "SKIP_RESULT.reason");
  requireOptionalNonEmptyString(msg.message, "SKIP_RESULT.message");
  validateSkipRecoveryHint(msg.recovery_hint);
  if (!isNullish(msg.continuation)) {
    validateRuntimeContinuationFact(msg.continuation);
  }
  validateSkipStringArray(msg.resource_ids, "resource_ids");
  validateSkipStringArray(msg.resources, "resources");
  validateSkipTimeRange(msg.time_range);
}

const RETRYABLE_DETAIL_GAP_REASON_SET: ReadonlySet<string> = new Set(RETRYABLE_DETAIL_GAP_REASONS);

function validateDetailGapClassification(msg: ConnectorMessage): void {
  if (msg.status !== "pending") {
    throw new Error('Connector emitted invalid DETAIL_GAP.status: expected "pending"');
  }
  if (typeof msg.retryable !== "boolean") {
    throw new Error("Connector emitted invalid DETAIL_GAP.retryable: expected boolean");
  }
  if (typeof msg.reason !== "string" || !msg.reason) {
    throw new Error("Connector emitted invalid DETAIL_GAP.reason: expected non-empty string");
  }
  if (msg.retryable === false) {
    if (msg.reason !== PERMANENT_DETAIL_GAP_REASON) {
      throw new Error(
        `Connector emitted invalid DETAIL_GAP: retryable:false requires reason "${PERMANENT_DETAIL_GAP_REASON}", got "${msg.reason}"`
      );
    }
    return;
  }
  if (msg.reason === PERMANENT_DETAIL_GAP_REASON) {
    throw new Error(
      `Connector emitted invalid DETAIL_GAP: reason "${PERMANENT_DETAIL_GAP_REASON}" requires retryable:false`
    );
  }
  if (!RETRYABLE_DETAIL_GAP_REASON_SET.has(msg.reason)) {
    throw new Error(`Connector emitted invalid DETAIL_GAP.reason: unknown reason "${msg.reason}"`);
  }
}

function validateDetailGapMessage(msg: ConnectorMessage, scopeByStream: ScopeByStream): void {
  requireOptionalNonEmptyString(msg.stream, "DETAIL_GAP.stream");
  if (!msg.stream) {
    throw new Error("Connector emitted invalid DETAIL_GAP.stream: expected non-empty string");
  }
  validateOptionalScopedStream(msg.stream, "DETAIL_GAP", scopeByStream);
  requireOptionalNonEmptyString(msg.parent_stream, "DETAIL_GAP.parent_stream");
  if (!isNullish(msg.record_key) && typeof msg.record_key !== "string" && typeof msg.record_key !== "number") {
    throw new Error("Connector emitted invalid DETAIL_GAP.record_key: expected string or number");
  }
  for (const fieldName of ["detail_locator", "list_cursor", "last_error"]) {
    if (!isNullish(msg[fieldName]) && (typeof msg[fieldName] !== "object" || Array.isArray(msg[fieldName]))) {
      throw new Error(`Connector emitted invalid DETAIL_GAP.${fieldName}: expected object`);
    }
  }
  validateDetailGapClassification(msg);
  requireOptionalNonEmptyString(msg.gap_id, "DETAIL_GAP.gap_id");
  requireOptionalNonEmptyString(msg.lease_id, "DETAIL_GAP.lease_id");
}

function validateDetailGapAttemptedMessage(msg: ConnectorMessage, scopeByStream: ScopeByStream): void {
  requireOptionalNonEmptyString(msg.gap_id, "DETAIL_GAP_ATTEMPTED.gap_id");
  requireOptionalNonEmptyString(msg.lease_id, "DETAIL_GAP_ATTEMPTED.lease_id");
  requireOptionalNonEmptyString(msg.stream, "DETAIL_GAP_ATTEMPTED.stream");
  if (!(msg.gap_id && msg.lease_id && msg.stream) || msg.reference_only !== true) {
    throw new Error("Connector emitted invalid DETAIL_GAP_ATTEMPTED");
  }
  validateOptionalScopedStream(msg.stream, "DETAIL_GAP_ATTEMPTED", scopeByStream);
}

function assertCoverageKeyArray(value: unknown, fieldName: string): asserts value is (string | number)[] {
  if (!Array.isArray(value)) {
    throw new Error(`Connector emitted invalid DETAIL_COVERAGE.${fieldName}: expected string/number array`);
  }
  for (const key of value) {
    if (typeof key !== "string" && typeof key !== "number") {
      throw new Error(`Connector emitted invalid DETAIL_COVERAGE.${fieldName}: expected string/number array`);
    }
  }
}

function normalizeCoverageKey(key: string | number): string {
  return String(key);
}

function validateCoverageKeySets(msg: ConnectorMessage): void {
  const fields = [
    "required_keys",
    "hydrated_keys",
    "empty_keys",
    "unchanged_keys",
    "gap_keys",
    "optional_skip_keys",
  ] as const;
  const keysByField = new Map<string, Set<string>>();
  for (const field of fields) {
    const values = (msg[field] as (string | number)[] | null | undefined) || [];
    const normalized = values.map(normalizeCoverageKey);
    const unique = new Set(normalized);
    if (unique.size !== normalized.length) {
      throw new Error(`Connector emitted invalid DETAIL_COVERAGE.${field}: duplicate key`);
    }
    keysByField.set(field, unique);
  }

  const required = keysByField.get("required_keys") as Set<string>;
  const outcomes = ["hydrated_keys", "empty_keys", "unchanged_keys", "gap_keys", "optional_skip_keys"] as const;
  const seenOutcomes = new Set<string>();
  for (const field of outcomes) {
    for (const key of keysByField.get(field) as Set<string>) {
      if (!required.has(key)) {
        throw new Error(`Connector emitted invalid DETAIL_COVERAGE.${field}: key not present in required_keys`);
      }
      if (seenOutcomes.has(key)) {
        throw new Error("Connector emitted invalid DETAIL_COVERAGE: outcome key appears in multiple sets");
      }
      seenOutcomes.add(key);
    }
  }
}

function validateDetailCoverageAgainstManifest(
  msg: ConnectorMessage,
  manifestStateStreamByStream: Map<string, string>,
  manifestDetailParentStreamsByStream: Map<string, Set<string>>
): void {
  const coverageStream = msg.stream as string;
  const coverageStateStream = msg.state_stream as string;
  if (manifestStateStreamByStream.has(coverageStream)) {
    throw new Error(
      `Connector emitted DETAIL_COVERAGE for stream '${coverageStream}', which the manifest declares with a` +
        " static state_stream parent; a state_stream-declared stream MUST NOT emit DETAIL_COVERAGE"
    );
  }
  const declaredParents = manifestDetailParentStreamsByStream.get(coverageStream);
  if (declaredParents && !declaredParents.has(coverageStateStream)) {
    throw new Error(
      `Connector emitted DETAIL_COVERAGE for stream '${coverageStream}' naming state_stream` +
        ` '${coverageStateStream}', which is not in the manifest's declared parent_streams for that stream`
    );
  }
}

function validateDetailCoverageMessage(
  msg: ConnectorMessage,
  scopeByStream: ScopeByStream,
  leftOut: ReadonlySet<string>,
  manifestStateStreamByStream: Map<string, string>,
  manifestDetailParentStreamsByStream: Map<string, Set<string>>
): void {
  if (msg.reference_only !== true) {
    throw new Error("Connector emitted invalid DETAIL_COVERAGE.reference_only: expected true");
  }
  requireOptionalNonEmptyString(msg.state_stream, "DETAIL_COVERAGE.state_stream");
  if (!msg.state_stream) {
    throw new Error("Connector emitted invalid DETAIL_COVERAGE.state_stream: expected non-empty string");
  }
  // A kept stream may be counted against a parent that the owner left out: the count is still about the kept one.
  if (!leftOut.has(msg.state_stream as string)) {
    validateOptionalScopedStream(msg.state_stream, "DETAIL_COVERAGE", scopeByStream);
  }
  requireOptionalNonEmptyString(msg.stream, "DETAIL_COVERAGE.stream");
  if (!msg.stream) {
    throw new Error("Connector emitted invalid DETAIL_COVERAGE.stream: expected non-empty string");
  }
  validateOptionalScopedStream(msg.stream, "DETAIL_COVERAGE", scopeByStream);

  assertCoverageKeyArray(msg.required_keys, "required_keys");
  assertCoverageKeyArray(msg.hydrated_keys, "hydrated_keys");
  for (const field of ["empty_keys", "unchanged_keys", "gap_keys", "optional_skip_keys"]) {
    if (!isNullish(msg[field])) {
      assertCoverageKeyArray(msg[field], field);
    }
  }
  validateCoverageKeySets(msg);
  validateDetailCoverageAgainstManifest(msg, manifestStateStreamByStream, manifestDetailParentStreamsByStream);
}

function validateStreamEvidenceAgainstManifest(
  msg: ConnectorMessage,
  manifestStateStreamByStream: Map<string, string>
): void {
  const stream = msg.stream as string;
  if (!manifestStateStreamByStream.has(stream)) {
    throw new Error(
      `Connector emitted STREAM_EVIDENCE for stream '${stream}', which the manifest does not declare with a` +
        " static state_stream parent; STREAM_EVIDENCE is exclusive to state_stream-declared streams"
    );
  }
}

interface StreamEvidenceOutcomes {
  emitted: number;
  gapped: number;
  unaccounted: number;
  unchanged: number;
}

const STREAM_EVIDENCE_OUTCOME_KEYS = ["emitted", "unchanged", "gapped", "unaccounted"] as const;

function requireNonNegativeIntegerOutcome(value: unknown, path: string): number {
  if (!(Number.isSafeInteger(value) && (value as number) >= 0)) {
    throw new Error(`Connector emitted invalid STREAM_EVIDENCE.${path}: expected a non-negative integer, got ${value}`);
  }
  return value as number;
}

function validateStreamEvidenceMessage(
  msg: ConnectorMessage,
  scopeByStream: ScopeByStream,
  manifestStateStreamByStream: Map<string, string>,
  streamEvidenceByStream: Map<string, StreamEvidenceOutcomes & { considered: number }>
): void {
  if (msg.reference_only !== true) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE.reference_only: expected true");
  }
  requireOptionalNonEmptyString(msg.stream, "STREAM_EVIDENCE.stream");
  if (!msg.stream) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE.stream: expected non-empty string");
  }
  validateOptionalScopedStream(msg.stream, "STREAM_EVIDENCE", scopeByStream);
  validateStreamEvidenceAgainstManifest(msg, manifestStateStreamByStream);
  const { considered: rawConsidered, outcomes } = msg;
  const considered = requireNonNegativeIntegerOutcome(rawConsidered, "considered");
  if (!(outcomes && typeof outcomes === "object" && !Array.isArray(outcomes))) {
    throw new Error("Connector emitted invalid STREAM_EVIDENCE.outcomes: expected an object");
  }
  const outcomeRecord = outcomes as Record<string, unknown>;
  let sum = 0;
  for (const key of STREAM_EVIDENCE_OUTCOME_KEYS) {
    sum += requireNonNegativeIntegerOutcome(outcomeRecord[key], `outcomes.${key}`);
  }
  if (sum !== considered) {
    throw new Error(
      `Connector emitted invalid STREAM_EVIDENCE for stream '${msg.stream}': outcomes ` +
        `(emitted ${outcomeRecord.emitted} + unchanged ${outcomeRecord.unchanged} + gapped ${outcomeRecord.gapped} + ` +
        `unaccounted ${outcomeRecord.unaccounted} = ${sum}) do not sum to considered (${considered})`
    );
  }
  if (streamEvidenceByStream.has(msg.stream as string)) {
    throw new Error(`Connector emitted duplicate STREAM_EVIDENCE for stream=${msg.stream}`);
  }
  // The cross-invocation half of rule 5 ("at most one accepted
  // STREAM_EVIDENCE per stream per run_id") is enforced later, at
  // acceptance (trackStreamEvidence's caller), via
  // `StreamEvidenceRunRegistryStore.claimStreamEvidenceForRunId` — a single
  // atomic claim, not a check here followed by a separate mark there. A
  // check-then-mark split across two calls is a TOCTOU race: two
  // concurrent invocations for the same (run_id, stream) could both
  // observe "not yet seen" here before either marks, and both would then
  // proceed to accept. Deferring the ENTIRE cross-invocation decision to
  // one atomic database operation at the actual acceptance point removes
  // that window; this validator only guards the intra-run
  // `streamEvidenceByStream` Map above, which has no concurrency exposure
  // (single-threaded within one `runConnector` invocation).
}

function validateDetailGapRecoveredMessage(msg: ConnectorMessage, scopeByStream: ScopeByStream): void {
  requireOptionalNonEmptyString(msg.gap_id, "DETAIL_GAP_RECOVERED.gap_id");
  if (!msg.gap_id) {
    throw new Error("Connector emitted invalid DETAIL_GAP_RECOVERED.gap_id: expected non-empty string");
  }
  requireOptionalNonEmptyString(msg.stream, "DETAIL_GAP_RECOVERED.stream");
  if (!msg.stream) {
    throw new Error("Connector emitted invalid DETAIL_GAP_RECOVERED.stream: expected non-empty string");
  }
  validateOptionalScopedStream(msg.stream, "DETAIL_GAP_RECOVERED", scopeByStream);
  if (msg.reference_only !== true) {
    throw new Error("Connector emitted invalid DETAIL_GAP_RECOVERED.reference_only: expected true");
  }
  if (!isNullish(msg.record_key) && typeof msg.record_key !== "string" && typeof msg.record_key !== "number") {
    throw new Error("Connector emitted invalid DETAIL_GAP_RECOVERED.record_key: expected string or number");
  }
  requireOptionalNonEmptyString(msg.lease_id, "DETAIL_GAP_RECOVERED.lease_id");
}
