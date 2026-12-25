// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Which recovery hints the server takes. */

const isNullish = (value: unknown): value is null | undefined =>
	value === null || value === undefined;

// ---- Copied unchanged. See originals.json. ----
export const RECOVERY_ACTIONS = new Set([
  "retry_by_runtime",
  "retry_on_connector_upgrade",
  "refresh_credentials",
  "manual_action_required",
  "update_selector",
  "upstream_unblock",
  "not_retriable",
  "unknown",
]);

export function isValidRecoveryHintShape(value: unknown): boolean {
  if (isNullish(value)) {
    return true;
  }
  if (typeof value === "string") {
    return RECOVERY_ACTIONS.has(value);
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const hint = value as { action?: unknown; retryable?: unknown };
  return (
    Object.keys(value).every((key) => key === "action" || key === "retryable") &&
    typeof hint.action === "string" &&
    RECOVERY_ACTIONS.has(hint.action) &&
    (isNullish(hint.retryable) || typeof hint.retryable === "boolean")
  );
}
