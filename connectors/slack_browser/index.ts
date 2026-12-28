#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Slack browser connector (v0.1.0).
 *
 * The browser-session profile of the Slack source. `slack` stays the archive
 * profile (an archive tool over a pasted session token); this profile needs no
 * token from the owner. The owner signs in to Slack in the connector's own
 * browser, and collection calls the Slack Web API from that signed-in
 * app.slack.com page, exactly the way the web client does: same-origin
 * `fetch('/api/<method>')` with the session token the client keeps in local
 * storage. The token is read inside the page and never leaves it. Both
 * profiles declare the same source, and for every stream this profile
 * declares the record contract is the archive profile's, so a reader cannot
 * tell which profile collected a record.
 *
 * Streams: workspace, channels, users, messages (with message_attachments,
 * reactions and files hung off each message), user_groups, reminders, stars.
 * The archive profile's channel_stats, channel_memberships, canvases and
 * dm_read_states are not declared here: each would cost one call per
 * conversation for little that the other streams do not already say.
 *
 * Bounds: calls are paced (at most one a second across every lane) and
 * retried on Slack's rate-limit and 5xx answers; a conversation's first read
 * copies its full history (no lookback window by default;
 * SLACK_LOOKBACK_DAYS is an owner opt-in only), a later one from its cursor
 * with no default catch-up limit.
 * SLACK_MAX_BACKFILL_DAYS (default 0) lets an owner opt into a window;
 * MAX_PAGES_PER_CONVERSATION still bounds pages. See collector.ts for the
 * cursor and thread rules.
 *
 * Reachability probe: permanently exempt. Every method needs the owner's
 * session, and slack.com serves nothing useful unauthenticated (the
 * browser-automation-behind-a-login-wall case in CONNECTOR-CHECKLIST.md).
 *
 * Tested surfaces (as of 2026-09-28):
 *   - One workspace on a paid plan, signed in with Google, en-US
 *   - ~420 conversations, a week of history, bot-heavy channels
 *
 * Known untested:
 *   - Enterprise Grid workspaces and Slack Connect shared channels
 *   - Workspaces that require an app-approved browser or SSO re-prompt
 *   - Sign-in with a password, or with email magic link
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { readOptions } from "../../packages/polyfill-connectors/src/connector-options.ts";
import {
	type BrowserCollectContext,
	type EnsureSessionArgs,
	politeDelay,
	type RecordData,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectSlackBrowser } from "./collector.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ConversationKind,
	SignedInTeam,
	SlackBrowserOptions,
} from "./types.ts";
import {
	APP_ORIGIN,
	callSlackInPage,
	createSlackApiClient,
	readSignedInTeams,
} from "./web-api.ts";

export const CLIENT_URL = `${APP_ORIGIN}/client`;
export const SIGNIN_URL = "https://slack.com/signin";
/** What Slack's own sign-in page asks to learn who is signed in. */
export const SIGNED_IN_URL = `${APP_ORIGIN}/api/signin.findWorkspaces`;
/**
 * A lightweight same-origin page to call the API from. Collection runs for a
 * long time, and the full web client would keep a socket open and compete
 * for the same rate limits.
 */
export const LIGHT_URL = `${APP_ORIGIN}/robots.txt`;
const CLIENT_LOAD_TIMEOUT_MS = 90_000;
const CLIENT_POLL_MS = 2000;
const SIGN_IN_TIMEOUT_S = 30 * 60;
const SIGN_IN_KEEPALIVE_MS = 60_000;
/** No default catch-up limit; Slack retention still bounds what its API serves. */
export const DEFAULT_MAX_BACKFILL_DAYS = 0;
/** First sync copies full history: no lookback window unless the owner sets one. */
export const DEFAULT_LOOKBACK_DAYS = 0;
const CONVERSATION_KINDS: readonly ConversationKind[] = [
	"public",
	"private",
	"im",
	"mpim",
];
/** Where Slack parks a browser after sign-in: a "launch the desktop app" page on the workspace domain. */
const DESKTOP_LAUNCH_PATH_RE =
	/^\/(?:ssb\/redirect|ssb\/signin_redirect|checkcookie)/;
/** `/signin` on slack.com, `/workspace-signin` on app.slack.com. */
const SIGNIN_PATH_RE = /\/(?:workspace-)?signin/;
const WORKSPACE_PREFIX_RE = /^https?:\/\//;
const WORKSPACE_SUFFIX_RE = /\.slack\.com.*$/;

export type SlackSessionPage = Pick<Page, "context">;
export type SlackClientPage = Pick<Page, "evaluate" | "goto">;

/**
 * Whether the browser profile holds a signed-in Slack session, without
 * navigating. The web client's address answers a signed-out browser too, so
 * this asks what Slack's sign-in page asks. The context-level request rides
 * the browser's own credential jar — the connector never reads credentials
 * itself. Undefined when Slack gave no answer.
 */
async function askSlackSession(
	page: SlackSessionPage,
): Promise<boolean | undefined> {
	try {
		const response = await page.context().request.post(SIGNED_IN_URL, {
			multipart: { only_logged_in_teams: "true" },
			timeout: 15_000,
		});
		try {
			if (response.status() !== 200) return undefined;
			const answer = (await response.json()) as {
				current_orgs?: unknown;
				current_teams?: unknown;
				has_valid_cookie?: unknown;
				ok?: unknown;
			};
			if (answer.ok !== true) return undefined;
			const some = (list: unknown) => Array.isArray(list) && list.length > 0;
			return (
				answer.has_valid_cookie !== false ||
				some(answer.current_teams) ||
				some(answer.current_orgs)
			);
		} finally {
			await response.dispose();
		}
	} catch {
		return undefined;
	}
}

/** Whether a sign-in that is under way has ended. A false answer only means "not yet". */
export async function probeSlackSession(
	page: SlackSessionPage,
): Promise<boolean> {
	return (await askSlackSession(page)) === true;
}

/**
 * Whether to go on without a sign-in. When Slack gives no answer this goes on:
 * the web client then loads, or the run says that it did not. Asking a
 * signed-in person to sign in again would be wrong.
 */
export async function maySkipSlackSignIn(
	page: SlackSessionPage,
): Promise<boolean> {
	return (await askSlackSession(page)) !== false;
}

/** Runs in the page: whether the web client holds a session token for any workspace. */
function pageHasSlackSession(origin: string): boolean {
	if (location.origin !== origin) {
		return false;
	}
	try {
		const config: unknown = JSON.parse(
			localStorage.getItem("localConfig_v2") ?? "{}",
		);
		const teams = (config as { teams?: Record<string, unknown> } | null)?.teams;
		return Object.values(teams ?? {}).some(
			(team) => typeof (team as { token?: unknown } | null)?.token === "string",
		);
	} catch {
		return false;
	}
}

/**
 * The sign-in check for a host that only gives the connector the page
 * (PageShim on mobile): no cookies, no navigation. True once the page on
 * app.slack.com holds a workspace token and Slack accepts it (auth.test). It
 * runs while the owner signs in, so a false answer only means "not yet".
 */
export async function probeSlackPage(
	page: Pick<Page, "evaluate">,
): Promise<boolean> {
	try {
		if (!(await page.evaluate(pageHasSlackSession, APP_ORIGIN))) {
			return false;
		}
		const [team] = await readSignedInTeams(page);
		if (!team) {
			return false;
		}
		const outcome = await callSlackInPage(page, team.id, "auth.test", {});
		if (outcome.kind !== "http" || outcome.status !== 200) {
			return false;
		}
		return (JSON.parse(outcome.body) as { ok?: unknown }).ok === true;
	} catch {
		return false;
	}
}

export async function ensureSlackSession(
	args: EnsureSessionArgs,
): Promise<void> {
	const {
		assist,
		capture,
		completeAssistance,
		page,
		progress,
		sendInteraction,
	} = args;
	if (await maySkipSlackSignIn(page)) {
		return;
	}
	await page.goto(SIGNIN_URL, { waitUntil: "domcontentloaded" });
	await progress(
		"Sign in to Slack in the browser window that just opened. Collection continues on its own once the session is live.",
	);
	// A host that does not act on ASSISTANCE sees nothing while the owner
	// signs in, and one such host stops a run that is silent for too long.
	const keepalive = setInterval(() => {
		progress(
			"Still waiting for you to sign in to Slack in the browser window.",
		).catch((): undefined => undefined);
	}, SIGN_IN_KEEPALIVE_MS);
	let ready: boolean;
	try {
		ready = await manualBrowserLogin({
			assist,
			capture,
			completeAssistance,
			isProbeSuccessful: (ok) => ok === true,
			message:
				"Sign in to Slack in the secure browser, then continue. The sign-in is checked before anything is copied.",
			page,
			probe: () => probeSlackSession(page),
			readinessProbe: probeSlackSession,
			readinessProbeOnHandoffPage: true,
			sendInteraction,
			timeoutSeconds: SIGN_IN_TIMEOUT_S,
		});
	} finally {
		clearInterval(keepalive);
	}
	if (!ready) {
		throw new Error("slack_browser_session_missing");
	}
}

/**
 * Load the web client so it writes its local config, then move to the light
 * page the API is called from. Returns the signed-in workspaces, or nothing
 * when the client did not load a session within the timeout.
 */
export async function openSlackClient(
	page: SlackClientPage,
	pollMs = CLIENT_POLL_MS,
	timeoutMs = CLIENT_LOAD_TIMEOUT_MS,
): Promise<SignedInTeam[]> {
	await page.goto(CLIENT_URL, { waitUntil: "domcontentloaded" });
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const teams = await readSignedInTeams(page);
		if (teams.length > 0) {
			await page.goto(LIGHT_URL, { waitUntil: "domcontentloaded" });
			return teams;
		}
		if (Date.now() >= deadline) {
			return [];
		}
		await politeDelay(pollMs);
		// Read from the page itself: the PageShim page has no url().
		const here = new URL(String(await page.evaluate(() => location.href)));
		if (
			here.origin !== APP_ORIGIN ||
			DESKTOP_LAUNCH_PATH_RE.test(here.pathname)
		) {
			await page.goto(CLIENT_URL, { waitUntil: "domcontentloaded" });
		}
	}
}

function isConversationKind(value: string): value is ConversationKind {
	return (CONVERSATION_KINDS as readonly string[]).includes(value);
}

function stringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}

export function readSlackBrowserOptions(): SlackBrowserOptions {
	const parsed = readOptions(null, {
		envPrefix: "SLACK_",
		fields: {
			LOOKBACK_DAYS: { parse: "int", default: DEFAULT_LOOKBACK_DAYS },
			MAX_BACKFILL_DAYS: { parse: "int", default: DEFAULT_MAX_BACKFILL_DAYS },
			CHANNEL_ALLOWLIST: { parse: "csv", default: [] },
			CHANNEL_TYPES: { parse: "csv", default: [...CONVERSATION_KINDS] },
			WORKSPACE: { parse: "string", default: "" },
		},
	});
	const kinds = stringList(parsed.CHANNEL_TYPES)
		.map((kind) => kind.toLowerCase())
		.filter(isConversationKind);
	return {
		channelAllowlist: stringList(parsed.CHANNEL_ALLOWLIST),
		channelTypes: kinds.length > 0 ? kinds : [...CONVERSATION_KINDS],
		lookbackDays:
			typeof parsed.LOOKBACK_DAYS === "number" && parsed.LOOKBACK_DAYS >= 0
				? parsed.LOOKBACK_DAYS
				: DEFAULT_LOOKBACK_DAYS,
		maxBackfillDays:
			typeof parsed.MAX_BACKFILL_DAYS === "number" &&
			parsed.MAX_BACKFILL_DAYS >= 0
				? parsed.MAX_BACKFILL_DAYS
				: DEFAULT_MAX_BACKFILL_DAYS,
		workspace:
			typeof parsed.WORKSPACE === "string" ? parsed.WORKSPACE.trim() : "",
	};
}

/** The signed-in workspaces to read: all of them, or the one SLACK_WORKSPACE names by subdomain, id or name. */
export function selectTeams(
	teams: readonly SignedInTeam[],
	workspace: string,
): SignedInTeam[] {
	if (workspace === "") {
		return [...teams];
	}
	const wanted = workspace
		.replace(WORKSPACE_PREFIX_RE, "")
		.replace(WORKSPACE_SUFFIX_RE, "")
		.toLowerCase();
	return teams.filter(
		(team) =>
			team.id.toLowerCase() === wanted ||
			team.domain.toLowerCase() === wanted ||
			team.name.toLowerCase() === wanted,
	);
}

async function skipEveryStream(
	ctx: BrowserCollectContext,
	reason: string,
	message: string,
): Promise<void> {
	for (const stream of ctx.requested.keys()) {
		await ctx.emit({ type: "SKIP_RESULT", stream, reason, message });
	}
}

/** `timing` is a test seam: how the web client's load is polled. */
export async function collect(
	ctx: BrowserCollectContext,
	timing: { pollMs?: number; timeoutMs?: number } = {},
): Promise<void> {
	const options = readSlackBrowserOptions();
	const signedIn = await openSlackClient(
		ctx.page,
		timing.pollMs,
		timing.timeoutMs,
	);
	if (signedIn.length === 0) {
		let atSignIn = false;
		try {
			const here = new URL(
				String(await ctx.page.evaluate(() => location.href)),
			);
			atSignIn =
				(here.origin === APP_ORIGIN ||
					here.origin === new URL(SIGNIN_URL).origin) &&
				SIGNIN_PATH_RE.test(here.pathname);
		} catch {
			// An unreadable page is not evidence that the owner signed out.
		}
		await skipEveryStream(
			ctx,
			atSignIn ? "sign_in_required" : "collection_interrupted",
			atSignIn
				? "Slack opened its sign-in page. Sign in again and run the connector once more."
				: "The Slack web client did not load a workspace in time. Retry the connector.",
		);
		return;
	}
	const teams = selectTeams(signedIn, options.workspace);
	if (teams.length === 0) {
		await skipEveryStream(
			ctx,
			"workspace_not_signed_in",
			`SLACK_WORKSPACE names ${options.workspace}, but this browser is signed in to ${signedIn.map((team) => team.domain || team.id).join(", ")}.`,
		);
		return;
	}
	await collectSlackBrowser(
		ctx,
		{
			api: createSlackApiClient(ctx.page, { sleep: politeDelay }),
			now: () => new Date(),
		},
		teams,
		options,
	);
}

/**
 * The `runConnector` options. Exported so the startup contract is testable:
 * this connector ships a manifest, so the manifest's per-stream
 * `consent_time_field` is the only time-range authority. The config carries
 * no override of it — the runtime refuses to start a shipped connector that
 * passes one, and a connector-made field such as the run clock would map
 * the workspace to nothing Slack declared.
 */
export const CONNECTOR_CONFIG = {
	name: "slack_browser",
	validateRecord,
	// Slack marks a deleted thread parent itself. A message that is merely
	// absent from a later read is not evidence of a deletion.
	isTombstone: (stream: string, data: RecordData) =>
		stream === "messages" && data.is_tombstone === true,
	retryablePattern: /ECONN|ETIMEDOUT|fetch failed|network_error|ratelimited/i,
	browser: { profileName: "slack_browser" },
	ensureSession: ensureSlackSession,
	probeSession: ({ page }: { page: SlackSessionPage }) =>
		maySkipSlackSignIn(page),
	probeSessionIsAuthoritative: true,
	collect: (ctx: BrowserCollectContext) => collect(ctx),
};

if (isMainModule(import.meta.url)) {
	runConnector(CONNECTOR_CONFIG);
}
