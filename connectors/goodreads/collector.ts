// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One Goodreads run: which pages are read, in which order.
 *
 *   1. /review/list                 whose account this is
 *   2. /user/show/<id>, /user/edit  account_profile
 *   3. library.ts                   books, shelves, usage_summary
 *   4. highlights.ts                highlights
 *
 * Requests go out one at a time, each paced by the run's HTTP governor
 * (fetcher.ts). A failure stops only the streams that need the failed page.
 * stream.ts holds what every stream does alike: saved state, deletions,
 * coverage, and stopping.
 */

import { buildCollectionRateProgress } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { type FetchOutcome, fetchHtml, type GoodreadsHttp } from "./fetcher.ts";
import { collectHighlights } from "./highlights.ts";
import { collectLibrary } from "./library.ts";
import {
	parseProfile,
	parseSettings,
	tenureMonths,
	userIdFromHtml,
	userIdFromUrl,
} from "./parsers.ts";
import {
	BOOKS,
	type GoodreadsCollectContext,
	type GoodreadsRun,
	HIGHLIGHTS,
	PROFILE,
	SHELVES,
	type Stop,
	StreamWriter,
	SUMMARY,
	siteChanged,
} from "./stream.ts";

const STREAMS = [PROFILE, SHELVES, BOOKS, SUMMARY, HIGHLIGHTS];

export async function collectGoodreads(
	ctx: GoodreadsCollectContext,
	http: GoodreadsHttp,
	budget: Pick<RunBudget, "shouldStop">,
): Promise<void> {
	const requested = STREAMS.filter((stream) => ctx.requested.has(stream));
	if (requested.length === 0) return;
	const get = (path: string, label: string): Promise<FetchOutcome> =>
		fetchHtml(ctx.page, http, path, label);
	await ctx.progress?.("Opening your Goodreads library");
	const home = await get("/review/list", "your library");
	const userId = home.ok
		? (userIdFromUrl(home.url) ?? userIdFromHtml(home.body))
		: null;
	if (!(home.ok && userId)) {
		const stop = home.ok
			? siteChanged("Goodreads did not say which account is signed in.")
			: home;
		for (const stream of requested) {
			await new StreamWriter(ctx, stream).stopBeforeReading(stop);
		}
		return;
	}

	const run: GoodreadsRun = { budget, ctx, get, http, userId };
	const parts = [
		() => collectLibrary(run, home.body),
		() => collectHighlights(run),
	];
	// Whichever ran out of time last run goes first now, so neither starves.
	const highlights = ctx.state?.[HIGHLIGHTS] as
		| { resume?: unknown }
		| undefined;
	if (highlights?.resume) parts.reverse();
	await collectProfile(run);
	for (const part of parts) await part();

	const rate = buildCollectionRateProgress(http.governor);
	if (rate) {
		await ctx.emit({
			collection_rate: rate,
			message: `Read Goodreads at about ${rate.effective_rate_per_min} requests a minute`,
			type: "PROGRESS",
		});
	}
}

/** The account's public numbers and its settings, from two separate pages. */
async function collectProfile(run: GoodreadsRun): Promise<void> {
	if (!run.ctx.requested.has(PROFILE)) return;
	const writer = new StreamWriter(run.ctx, PROFILE);
	const profilePage = await run.get(`/user/show/${run.userId}`, "your profile");
	const settingsPage = await run.get("/user/edit", "your account settings");
	// A page that did not answer this time stops the stream: a record with
	// that half empty would replace a good saved one. A page that answered and
	// cannot be read would stay unreadable, so the other half is saved alone.
	const failures = [profilePage, settingsPage].filter((page) => !page.ok);
	const unanswered = failures.find(
		(page) => page.reason !== "source_unreadable",
	);
	const profile = profilePage.ok ? parseProfile(profilePage.body) : null;
	const settings = settingsPage.ok ? parseSettings(settingsPage.body) : null;
	if (unanswered || !(profile || settings)) {
		const stop: Stop =
			unanswered ??
			failures[0] ??
			siteChanged(
				"This connector does not recognise your Goodreads profile and settings pages.",
			);
		await writer.stop(stop);
		return;
	}
	await writer.write({
		allow_followers: settings?.allow_followers ?? null,
		allow_nonfriend_review_comments:
			settings?.allow_nonfriend_review_comments ?? null,
		average_rating: profile?.average_rating ?? null,
		books_count: profile?.books_count ?? null,
		country: settings?.country ?? null,
		favorite_genres: settings?.favorite_genres ?? null,
		friends_count: profile?.friends_count ?? null,
		id: "account_profile",
		joined_on: profile?.joined_on ?? null,
		last_active: profile?.last_active ?? null,
		linked_sign_in: settings?.linked_sign_in ?? null,
		locale: settings?.locale ?? null,
		profile_visibility: settings?.profile_visibility ?? null,
		ratings_count: profile?.ratings_count ?? null,
		reviews_count: profile?.reviews_count ?? null,
		searchable_by_email: settings?.searchable_by_email ?? null,
		shelves_count: profile?.shelves_count ?? null,
		sources: {
			profile: profile ? "read" : "failed",
			settings: settings ? "read" : "failed",
		},
		tenure_months: tenureMonths(profile?.joined_on ?? null, new Date()),
	});
	await writer.finish(1);
}
