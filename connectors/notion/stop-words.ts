// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { NormalizeTerminalError } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { plainStops } from "../../packages/polyfill-connectors/src/plain-stop.ts";

/** Notion was busy or out of reach, so the same sync can work later. */
export const NOTION_NO_RESPONSE =
	/notion_bad_response|notion_rate_limited|fetch failed|ECONN|ETIMEDOUT|retry budget|notion_http_5\d\d|retryable status \d+/i;

/**
 * A stopped Notion sync gives DataConnect a reason it knows (a recovery hint)
 * and one plain sentence. The thrown text goes to the run log. This lives
 * beside `index.ts`, not in it, because that module starts the connector when
 * it is imported.
 */
export const normalizeNotionTerminalError: NormalizeTerminalError = plainStops(
	"notion",
	[
		{
			hint: "refresh_credentials",
			match: /notion_auth_failed/,
			sentence:
				"Notion did not accept the integration token, so add a new one.",
		},
		{
			hint: "manual_action_required",
			match: /notion_http_403/,
			sentence:
				"Notion refused this request, so check that the integration is shared with your pages.",
		},
		{
			hint: "retry_by_runtime",
			match: NOTION_NO_RESPONSE,
			sentence: "Notion did not respond, and the next sync will try again.",
		},
		{
			hint: "retry_on_connector_upgrade",
			match: /notion_search_page_invalid|notion_pagination_contradiction/,
			sentence: "Notion sent an answer this connector cannot read.",
		},
	],
);
