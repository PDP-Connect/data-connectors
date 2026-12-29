#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Notion Connector (v0.1.0)
 *
 * Auth: Notion internal integration token via NOTION_API_TOKEN env var.
 * Create at https://www.notion.so/profile/integrations. The integration must
 * be explicitly shared with each page/database (Notion security model).
 *
 * API: https://api.notion.com/v1/search (POST)
 * Rate limit: 3 req/s average.
 */
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import {
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { notionPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { validateRecord } from "./schemas.ts";
import { collectNotion, type NotionRequestInit, type ProgressExtra } from "./collect.ts";
import {
	NOTION_NO_RESPONSE,
	normalizeNotionTerminalError,
} from "./stop-words.ts";

// Single per-provider send governor + retry layer. `maxAttempts: 1` keeps the
// 429 throw byte-identical (cross-run cooldown via `retryablePattern`).
// §3 ProviderProfile: notion declares its own AUDITED pacing ceiling (500ms ≈
// 2 req/s, ~67% of Notion's documented 3 req/s average; WI-1b). NOT a borrow of
// ChatGPT's 250ms. See src/provider-profile.ts → notionPacingProfile and
// docs/research/per-connector-rate-profiles-2026-06-13.md for the derivation.
const httpGovernor = createConnectorHttpGovernor({
	name: "notion",
	maxAttempts: 1,
	profile: notionPacingProfile(),
});

const API = "https://api.notion.com/v1";
// From this version on, a search lists the data sources of a database. Before
// it, a database with a second data source is in no search result at all.
// https://developers.notion.com/guides/get-started/upgrade-guide-2025-09-03
const NOTION_VERSION = "2025-09-03";
/**
 * One Notion API request through the connector's governor (pacing + retry
 * rules are the governor's; search and block reads share them). Throws
 * `notion_auth_failed` on 401 and `notion_http_<status>: …` on any other
 * non-2xx, so callers can tell a per-page refusal (403) from a run-level
 * auth or rate-limit failure.
 */
async function ntn(
	path: string,
	token: string,
	init: NotionRequestInit,
	progress?: (message: string, extra?: ProgressExtra) => Promise<void>,
	extra?: ProgressExtra,
	observeServerTime?: (milliseconds: number) => void,
): Promise<unknown> {
	let raw: {
		body: string;
		status: number;
		date?: string;
		unreadable?: boolean;
	};
	try {
		const r = await httpGovernor.request<
			{ body: string; status: number; date?: string; unreadable?: boolean },
			{ body: string; status: number; date?: string; unreadable?: boolean }
		>(
			async () => {
				const res = await fetch(`${API}${path}`, {
					method: init.method,
					headers: {
						Authorization: `Bearer ${token}`,
						"Notion-Version": NOTION_VERSION,
						"Content-Type": "application/json",
					},
					...(init.body ? { body: JSON.stringify(init.body) } : {}),
				});
				const retryAfter = res.headers.get("retry-after");
				const date = res.headers.get("date");
				// A body that breaks off is marked, not emptied: an error
				// status keeps its own treatment below, and a good status
				// with no readable answer is named there.
				const text = await res.text().catch((): null => null);
				return {
					body: text ?? "",
					...(text === null ? { unreadable: true } : {}),
					...(retryAfter === null
						? {}
						: { headers: { "retry-after": retryAfter } }),
					status: res.status,
					...(date === null ? {} : { date }),
				} as {
					body: string;
					status: number;
					date?: string;
					unreadable?: boolean;
				};
			},
			(resp) => ({ status: resp.status, value: resp }),
		);
		raw = r.value;
	} catch (error) {
		if (error instanceof Error && error.message === "notion_rate_limited") {
			await progress?.("Notion request rate limited", {
				...extra,
				phase: "rate_limit",
				rate_limit_pressure: 1,
			});
		}
		throw error;
	}
	if (raw.status === 401) {
		throw new Error("notion_auth_failed");
	}
	if (raw.status < 200 || raw.status >= 300) {
		throw new Error(
			`notion_http_${String(raw.status)}: ${raw.body.slice(0, 200)}`,
		);
	}
	if (raw.unreadable) {
		throw new Error("notion_bad_response");
	}
	let value: unknown;
	try {
		value = JSON.parse(raw.body) as unknown;
	} catch {
		// Not an answer in the expected shape. None of it is quoted.
		throw new Error("notion_bad_response");
	}
	if (raw.date) {
		const milliseconds = Date.parse(raw.date);
		if (Number.isFinite(milliseconds)) observeServerTime?.(milliseconds);
	}
	return value;
}

runConnector({
	name: "notion",
	normalizeTerminalError: normalizeNotionTerminalError,
	validateRecord,
	retryablePattern: NOTION_NO_RESPONSE,
	auth: { kind: "env", required: ["NOTION_API_TOKEN"] },
	isTombstone: (_stream, d) => d.archived === true,
	collect: (ctx) => collectNotion(ctx, { read: ntn }),
});
