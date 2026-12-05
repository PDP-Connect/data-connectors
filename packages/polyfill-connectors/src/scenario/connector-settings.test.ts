// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	captureConnectorSettings,
	connectorSettingsPolicy,
	connectorSettingsShapeError,
	resolveReplayConnectorSettings,
} from "./connector-settings.ts";

const MANIFEST = {
	runtime_requirements: {
		environment_variables: ["SLACK_LOOKBACK_DAYS", "SLACK_WORKSPACE"],
	},
	setup: {
		credential_capture: {
			fields: [
				{ env: ["PDPP_DEMO_ACCOUNT_LIMIT"], secret: false },
				{ env: ["DEMO_API_KEY"], secret: true },
			],
		},
		manual_or_upload: { import_dir_env_var: "PDPP_DEMO_EXPORT_LIMIT" },
	},
};

test("captureConnectorSettings keeps only allowlisted knob names with knob-shaped values", () => {
	const policy = connectorSettingsPolicy("demo", MANIFEST);
	const settings = captureConnectorSettings(policy, {
		PDPP_DEMO_MAX_DETAIL_FETCHES_PER_RUN: "40",
		PDPP_DEMO_CIRCUIT_BREAKER: "off",
		PDPP_DEMO_YEARS: "2023,2024",
		PDPP_DEMO_RATIO: "0.5",
		SLACK_LOOKBACK_DAYS: "30",
		// credential/location words in the name
		PDPP_DEMO_REMOTE_CDP_URL: "http://127.0.0.1:9222",
		PDPP_DEMO_SESSION_TOKEN: "1234",
		PDPP_DEMO_USER_ID: "42",
		PDPP_DEMO_PIN: "1234",
		// the manifest marks these as a credential field / input location
		PDPP_DEMO_ACCOUNT_LIMIT: "5",
		PDPP_DEMO_EXPORT_LIMIT: "5",
		// non-knob values
		PDPP_DEMO_REGION: "amazon.de",
		PDPP_DEMO_MODE: "fast",
		SLACK_WORKSPACE: "acme",
		// outside the namespace entirely: not even named
		PDPP_OTHER_MAX: "1",
		NODE_OPTIONS: "1",
		PDPP_DEMO_: "1",
	});
	assert.deepEqual(settings.env, [
		["PDPP_DEMO_CIRCUIT_BREAKER", "off"],
		["PDPP_DEMO_MAX_DETAIL_FETCHES_PER_RUN", "40"],
		["PDPP_DEMO_RATIO", "0.5"],
		["PDPP_DEMO_YEARS", "2023,2024"],
		["SLACK_LOOKBACK_DAYS", "30"],
	]);
	assert.deepEqual(settings.uncaptured, [
		"PDPP_DEMO_ACCOUNT_LIMIT",
		"PDPP_DEMO_EXPORT_LIMIT",
		"PDPP_DEMO_MODE",
		"PDPP_DEMO_PIN",
		"PDPP_DEMO_REGION",
		"PDPP_DEMO_REMOTE_CDP_URL",
		"PDPP_DEMO_SESSION_TOKEN",
		"PDPP_DEMO_USER_ID",
		"SLACK_WORKSPACE",
	]);
});

test("connector ids with non-alphanumerics map to an upper-snake prefix", () => {
	const policy = connectorSettingsPolicy("github_browser", undefined);
	assert.equal(policy.prefix, "PDPP_GITHUB_BROWSER_");
	assert.deepEqual(
		captureConnectorSettings(policy, {
			PDPP_GITHUB_BROWSER_REMOTE_CDP_URL: "http://127.0.0.1:9444",
			PDPP_GITHUB_BROWSER_MAX_PAGES: "3",
		}).env,
		[["PDPP_GITHUB_BROWSER_MAX_PAGES", "3"]],
	);
});

test("resolveReplayConnectorSettings applies the recording and reports contradicting shell values", () => {
	const policy = connectorSettingsPolicy("demo", undefined);
	const scenario = {
		connector_settings: {
			env: [["PDPP_DEMO_MAX", "40"]] as [string, string][],
		},
	};
	assert.deepEqual(resolveReplayConnectorSettings(policy, scenario, {}), {
		apply: { PDPP_DEMO_MAX: "40" },
		conflicts: [],
		legacy: false,
	});
	assert.deepEqual(
		resolveReplayConnectorSettings(policy, scenario, {
			PDPP_DEMO_MAX: "40",
			PDPP_DEMO_REMOTE_CDP_URL: "http://x",
		}).conflicts,
		[],
	);
	assert.deepEqual(
		resolveReplayConnectorSettings(policy, scenario, {
			PDPP_DEMO_MAX: "41",
			PDPP_DEMO_OTHER: "1",
		}).conflicts,
		[
			'PDPP_DEMO_MAX: the shell sets "41" but the scenario was recorded with "40"',
			'PDPP_DEMO_OTHER: the shell sets "1" but the scenario was recorded without it',
		],
	);
	assert.deepEqual(
		resolveReplayConnectorSettings(policy, {}, { PDPP_DEMO_MAX: "41" }),
		{ apply: {}, conflicts: [], legacy: true },
	);
});

test("connectorSettingsShapeError rejects malformed or non-allowlisted entries", () => {
	const policy = connectorSettingsPolicy("demo", undefined);
	assert.equal(connectorSettingsShapeError(policy, undefined), undefined);
	assert.equal(
		connectorSettingsShapeError(policy, { env: [["PDPP_DEMO_MAX", "1"]] }),
		undefined,
	);
	assert.match(
		connectorSettingsShapeError(policy, []) ?? "",
		/must be an object/,
	);
	assert.match(
		connectorSettingsShapeError(policy, { env: [["PDPP_DEMO_MAX"]] }) ?? "",
		/string pair/,
	);
	assert.match(
		connectorSettingsShapeError(policy, {
			env: [
				["PDPP_DEMO_MAX", "1"],
				["PDPP_DEMO_MAX", "1"],
			],
		}) ?? "",
		/twice/,
	);
	assert.match(
		connectorSettingsShapeError(policy, { env: [["PDPP_DEMO_MAX", "abc"]] }) ??
			"",
		/not a tuning-knob value/,
	);
	assert.match(
		connectorSettingsShapeError(policy, { env: [["LD_PRELOAD", "1"]] }) ?? "",
		/not a capturable setting/,
	);
	assert.match(
		connectorSettingsShapeError(undefined, { env: [["bad name", "1"]] }) ?? "",
		/not an environment variable name/,
	);
});
