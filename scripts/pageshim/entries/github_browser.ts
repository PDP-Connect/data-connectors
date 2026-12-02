// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// github_browser on PageShim. Each stream is one snapshot record,
// {id, ...envelope}, delivered as a keyed `{ records: [snapshot] }` scope. The
// phone's stream sync stores only a scope's `records` array, keyed by `id`;
// the app's read side projects a snapshot back to the legacy github-1.5.0.js
// shape.
import { collect } from "../../../connectors/github_browser/index.ts";
import { probeGitHubBrowserSession } from "../../../connectors/github_browser/probe.ts";
import { validateRecord } from "../../../connectors/github_browser/schemas.ts";
import { runOnPageShim, type ShimPage } from "../runtime.ts";

// Defined by build.mjs from connectors/github_browser/manifest.json.
declare const PAGESHIM_CONNECTOR_VERSION: string;
declare const PAGESHIM_CONNECTOR_STREAMS: string[];

/** The one snapshot record of a `{ records }` scope, if any. */
const snapshot = (scope: unknown): Record<string, unknown> | undefined => {
	const records = (scope as { records?: unknown } | undefined)?.records;
	const first = Array.isArray(records) ? records[0] : undefined;
	return typeof first === "object" && first !== null
		? (first as Record<string, unknown>)
		: undefined;
};

const length = (scope: unknown, key: string): number => {
	const value = snapshot(scope)?.[key];
	return Array.isArray(value) ? value.length : 0;
};

(globalThis as Record<string, unknown>).__pageshimMain = (
	page: ShimPage,
	initialState: Record<string, unknown>,
	supportsState: boolean,
) =>
	runOnPageShim(page, {
		platform: "github",
		scopes: PAGESHIM_CONNECTOR_STREAMS.map((s) => `github.${s}`),
		version: PAGESHIM_CONNECTOR_VERSION,
		loginUrl: "https://github.com/login",
		loginMessage: "Sign in to GitHub, then return here.",
		validateRecord,
		probe: (pw) => probeGitHubBrowserSession(pw as never),
		collect: (ctx) => collect(ctx as never),
		toScope: (_stream, records) => ({ records }),
		// Same shape as the legacy script: details is an object of counts.
		summarize: (scopes) => {
			const repositories = length(
				scopes["github.repositories"],
				"repositories",
			);
			const starred = length(scopes["github.starred"], "starred");
			const events = length(scopes["github.events"], "events");
			const contributions = Number(
				snapshot(scopes["github.contributions"])
					?.totalContributionsLastYear ?? 0,
			);
			const count = repositories + starred + events;
			return {
				count,
				label: count === 1 ? "item" : "items",
				details: { repositories, starred, events, contributions },
			};
		},
	}, initialState, supportsState);
