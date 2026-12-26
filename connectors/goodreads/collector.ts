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
	endsSync,
	type GoodreadsCollectContext,
	type GoodreadsRun,
	HIGHLIGHTS,
	PROFILE,
	SHELVES,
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
	let run: GoodreadsRun | null = null;
	const get = async (path: string, label: string): Promise<FetchOutcome> => {
		if (run?.ended) return { ok: false, ...run.ended };
		const answer = await fetchHtml(ctx.page, http, path, label);
		if (run && !answer.ok && endsSync(answer)) run.ended = answer;
		return answer;
	};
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

	const active: GoodreadsRun = { budget, ctx, ended: null, get, http, userId };
	run = active;
	const parts = [
		() => collectLibrary(active, home.body),
		() => collectHighlights(active),
	];
	// Whichever ran out of time last run goes first now, so neither starves.
	const highlights = ctx.state?.[HIGHLIGHTS] as
		| { resume?: unknown }
		| undefined;
	if (highlights?.resume) parts.reverse();
	await collectProfile(active);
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
	const writer = new StreamWriter(run.ctx, PROFILE, run.userId);
	const profilePage = await run.get(`/user/show/${run.userId}`, "your profile");
	const settingsPage = await run.get("/user/edit", "your account settings");
	const failed = [profilePage, settingsPage].find((page) => !page.ok);
	const profile = profilePage.ok ? parseProfile(profilePage.body) : null;
	const settings = settingsPage.ok ? parseSettings(settingsPage.body) : null;
	// One record, so both pages or nothing: a record with half its fields
	// empty would replace good saved values.
	if (!(profile && settings)) {
		await writer.stop(
			failed ??
				siteChanged(
					`This connector does not recognise your Goodreads ${profile ? "settings" : "profile"} page.`,
				),
		);
		return;
	}
	await writer.write({
		allow_followers: settings.allow_followers,
		allow_nonfriend_review_comments: settings.allow_nonfriend_review_comments,
		average_rating: profile.average_rating,
		books_count: profile.books_count,
		country: settings.country,
		favorite_genres: settings.favorite_genres,
		friends_count: profile.friends_count,
		id: "account_profile",
		joined_on: profile.joined_on,
		last_active: profile.last_active,
		linked_sign_in: settings.linked_sign_in,
		locale: settings.locale,
		profile_visibility: settings.profile_visibility,
		ratings_count: profile.ratings_count,
		reviews_count: profile.reviews_count,
		searchable_by_email: settings.searchable_by_email,
		shelves_count: profile.shelves_count,
		tenure_months: tenureMonths(profile.joined_on, new Date()),
	});
	writer.page(1);
	await writer.finish();
}
