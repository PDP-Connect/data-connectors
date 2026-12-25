// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Environment that makes a connector subprocess answer Slack's API locally. */
export const SLACK_API_STUB_ENV = {
	NODE_OPTIONS: `--import ${new URL("./__fixtures__/slack-api-stub.mjs", import.meta.url).href}`,
};
