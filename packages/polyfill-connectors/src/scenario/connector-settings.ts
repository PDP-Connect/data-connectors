// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connector tuning settings captured at record time and applied at replay.
 *
 * WHY. Connectors read behaviour-changing knobs from the environment
 * (`PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN`, `PDPP_AMAZON_SKIP_DETAIL`,
 * manifest-declared `SLACK_LOOKBACK_DAYS`, ...). The record subprocess
 * inherits the recording shell's environment, and so did the replay
 * subprocess — so a scenario recorded with a knob set replayed a different
 * request plan (and stalled or mismatched) unless the operator remembered to
 * export the same value again. The scenario file had nowhere to say what the
 * recording ran with.
 *
 * WHAT IS CAPTURED (allowlist, not a secret denylist). A variable is a
 * capturable tuning knob only when ALL of these hold:
 *   1. its name is in the connector's own namespace — `PDPP_<KEY>_*`, where
 *      KEY is the connector id upper-cased — or the manifest lists it under
 *      `runtime_requirements.environment_variables`;
 *   2. the manifest does not name it as a credential field
 *      (`setup.credential_capture.fields[].env`, secret or not — identity
 *      fields such as a user id are excluded too) or as the import directory
 *      (`setup.manual_or_upload.import_dir_env_var`);
 *   3. no `_`-separated word of its name is a credential, location or
 *      endpoint word (`SECRET_NAME_WORDS`: TOKEN, KEY, PASSWORD, COOKIE, CDP,
 *      URL, PATH, USER, EMAIL, ...);
 *   4. its value is a number, a boolean word, or a comma-separated list of
 *      integers, at most 64 characters (`KNOB_VALUE_RE`).
 * Anything else that the connector namespace sets is NOT captured; the
 * recorder names it (never its value) so the operator knows replay needs it
 * set the same way.
 *
 * REPLAY. A scenario carrying `connector_settings` replays with exactly those
 * knobs: they are applied to the replay subprocess's environment, and a shell
 * value for any capturable knob that differs from the recording (or a knob the
 * recording did not have) is a pre-flight failure naming the variable — the
 * oracle would otherwise compare a different request plan. A scenario without
 * the field (recorded before it existed) replays as before, with the shell's
 * environment passed through.
 */

import type { ConnectorScenario } from "./format.ts";

/** Words that disqualify a name from capture even inside the connector's own
 *  namespace. Matched against `_`-separated words, so `ACCOUNT_PLAN_STATELESS`
 *  is not caught by `PASS`, while `REMOTE_CDP_URL` is caught by `CDP`/`URL`. */
const SECRET_NAME_WORDS: ReadonlySet<string> = new Set([
	"ACCESS",
	"API",
	"AUTH",
	"BEARER",
	"CDP",
	"CERT",
	"CLIENT",
	"COOKIE",
	"COOKIES",
	"CRED",
	"CREDENTIAL",
	"CREDENTIALS",
	"DIR",
	"EMAIL",
	"ENDPOINT",
	"FILE",
	"HOST",
	"ID",
	"JWT",
	"KEY",
	"OTP",
	"PASS",
	"PASSCODE",
	"PASSWD",
	"PASSWORD",
	"PATH",
	"PHONE",
	"PIN",
	"PORT",
	"PRIVATE",
	"PROFILE",
	"PROXY",
	"ROOT",
	"SECRET",
	"SESSION",
	"SID",
	"SIGNATURE",
	"STORE",
	"TOKEN",
	"TOTP",
	"URI",
	"URL",
	"USER",
	"USERNAME",
	"WORKSPACE",
]);

const KNOB_VALUE_RE =
	/^(?:-?\d+(?:\.\d+)?|true|false|on|off|yes|no|\d+(?:,\d+)+)$/i;
const MAX_KNOB_VALUE_LENGTH = 64;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/** The parts of a manifest this module reads. Loose on purpose: callers pass
 *  `readManifest()`'s parsed JSON. */
export interface ConnectorSettingsManifest {
	runtime_requirements?: { environment_variables?: unknown };
	setup?: {
		credential_capture?: { fields?: unknown };
		manual_or_upload?: { import_dir_env_var?: unknown };
	};
}

export interface ConnectorSettingsPolicy {
	/** Manifest-declared non-namespace names (`environment_variables`). */
	readonly declaredNames: ReadonlySet<string>;
	/** Names the manifest marks as credentials or input locations. */
	readonly excludedNames: ReadonlySet<string>;
	/** `PDPP_<KEY>_`. */
	readonly prefix: string;
}

export function connectorSettingsPrefix(connectorId: string): string {
	return `PDPP_${connectorId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_`;
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((v): v is string => typeof v === "string")
		: [];
}

export function connectorSettingsPolicy(
	connectorId: string,
	manifestInput: unknown,
): ConnectorSettingsPolicy {
	const manifest = manifestInput as ConnectorSettingsManifest | undefined;
	const excluded = new Set<string>();
	const fields = manifest?.setup?.credential_capture?.fields;
	if (Array.isArray(fields)) {
		for (const field of fields) {
			if (field && typeof field === "object") {
				for (const name of stringArray((field as { env?: unknown }).env)) {
					excluded.add(name);
				}
			}
		}
	}
	const importDir = manifest?.setup?.manual_or_upload?.import_dir_env_var;
	if (typeof importDir === "string") {
		excluded.add(importDir);
	}
	return {
		prefix: connectorSettingsPrefix(connectorId),
		declaredNames: new Set(
			stringArray(manifest?.runtime_requirements?.environment_variables),
		),
		excludedNames: excluded,
	};
}

/** True when `name` belongs to the connector's settings namespace at all
 *  (criterion 1), whether or not it is capturable. */
export function isConnectorSettingName(
	policy: ConnectorSettingsPolicy,
	name: string,
): boolean {
	return (
		(name.startsWith(policy.prefix) && name.length > policy.prefix.length) ||
		policy.declaredNames.has(name)
	);
}

/** Criteria 1-3: the name may hold a tuning knob. */
export function isCapturableSettingName(
	policy: ConnectorSettingsPolicy,
	name: string,
): boolean {
	if (!(ENV_NAME_RE.test(name) && isConnectorSettingName(policy, name))) {
		return false;
	}
	if (policy.excludedNames.has(name)) {
		return false;
	}
	const words = name.startsWith(policy.prefix)
		? name.slice(policy.prefix.length).split("_")
		: name.split("_");
	return !words.some((word) => SECRET_NAME_WORDS.has(word));
}

/** Criterion 4. */
export function isCapturableSettingValue(value: string): boolean {
	return value.length <= MAX_KNOB_VALUE_LENGTH && KNOB_VALUE_RE.test(value);
}

export interface CapturedConnectorSettings {
	/** Sorted by name. */
	readonly env: [string, string][];
	/** Namespace variables that were set but not captured — names only. */
	readonly uncaptured: string[];
}

/** Record side: the knobs `env` sets for this connector. */
export function captureConnectorSettings(
	policy: ConnectorSettingsPolicy,
	env: NodeJS.ProcessEnv,
): CapturedConnectorSettings {
	const captured: [string, string][] = [];
	const uncaptured: string[] = [];
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined || !isConnectorSettingName(policy, name)) {
			continue;
		}
		if (
			isCapturableSettingName(policy, name) &&
			isCapturableSettingValue(value)
		) {
			captured.push([name, value]);
		} else {
			uncaptured.push(name);
		}
	}
	captured.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
	uncaptured.sort();
	return { env: captured, uncaptured };
}

export interface ReplayConnectorSettings {
	/** Variables to set on the replay subprocess. Empty for a legacy scenario. */
	readonly apply: Record<string, string>;
	/** Shell values that contradict the recording; replay must not start. */
	readonly conflicts: string[];
	/** True when the scenario predates `connector_settings`. */
	readonly legacy: boolean;
}

/** Replay side: what to apply, and which shell values conflict. */
export function resolveReplayConnectorSettings(
	policy: ConnectorSettingsPolicy,
	scenario: Pick<ConnectorScenario, "connector_settings">,
	env: NodeJS.ProcessEnv,
): ReplayConnectorSettings {
	const recordedList = scenario.connector_settings?.env;
	if (recordedList === undefined) {
		return { apply: {}, conflicts: [], legacy: true };
	}
	const recorded = new Map(recordedList);
	const conflicts: string[] = [];
	for (const [name, value] of recorded) {
		const shell = env[name];
		if (shell !== undefined && shell !== value) {
			conflicts.push(
				`${name}: the shell sets ${JSON.stringify(shell)} but the scenario was recorded with ${JSON.stringify(value)}`,
			);
		}
	}
	for (const [name, value] of Object.entries(env)) {
		if (
			value !== undefined &&
			!recorded.has(name) &&
			isCapturableSettingName(policy, name) &&
			isCapturableSettingValue(value)
		) {
			conflicts.push(
				`${name}: the shell sets ${JSON.stringify(value)} but the scenario was recorded without it`,
			);
		}
	}
	return { apply: Object.fromEntries(recorded), conflicts, legacy: false };
}

/** Shape check for validate.ts. Returns an error message or undefined. A
 *  scenario is untrusted input, so a name outside the allowlist (for example
 *  `NODE_OPTIONS`) is rejected rather than applied. */
export function connectorSettingsShapeError(
	policy: ConnectorSettingsPolicy | undefined,
	value: unknown,
): string | undefined {
	if (value === undefined) {
		return;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return "connector_settings must be an object";
	}
	const env = (value as { env?: unknown }).env;
	if (!Array.isArray(env)) {
		return "connector_settings.env must be an array of [name, value] pairs";
	}
	const seen = new Set<string>();
	for (const [index, entry] of env.entries()) {
		if (
			!Array.isArray(entry) ||
			entry.length !== 2 ||
			typeof entry[0] !== "string" ||
			typeof entry[1] !== "string"
		) {
			return `connector_settings.env[${String(index)}] must be a [name, value] string pair`;
		}
		const [name, settingValue] = entry as [string, string];
		if (!ENV_NAME_RE.test(name)) {
			return `connector_settings.env[${String(index)}] is not an environment variable name`;
		}
		if (seen.has(name)) {
			return `connector_settings.env names ${name} twice`;
		}
		seen.add(name);
		if (!isCapturableSettingValue(settingValue)) {
			return `connector_settings.env[${String(index)}] (${name}) has a value that is not a tuning-knob value`;
		}
		if (policy !== undefined && !isCapturableSettingName(policy, name)) {
			return `connector_settings.env[${String(index)}] names ${name}, which is not a capturable setting of this connector`;
		}
	}
	return;
}
