// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixturesDir } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import {
	API_BASE,
	assigneeNames,
	contributionDayRecord,
	eventRecord,
	flattenContributionDays,
	flattenPinnedRepositories,
	gistRecord,
	isAtOrAfterUntil,
	isBeforeSince,
	issueRecord,
	labelNames,
	laterIso,
	organizationRecord,
	parseAchievementsHtml,
	parseNextLink,
	pinnedRepositoryRecord,
	pullRequestRecord,
	repoFullFromUrl,
	repoRecord,
	reviewerLogins,
	starredRecord,
	truncateBody,
	userRecord,
	userStatsRecord,
} from "./parsers.ts";
import { issuesSchema, pullRequestsSchema } from "./schemas.ts";
import type {
	GitHubContributionsCollection,
	GitHubEvent,
	GitHubGist,
	GitHubIssue,
	GitHubOrgMembership,
	GitHubPinnableItemsConnection,
	GitHubPullDetail,
	GitHubRepo,
	GitHubUser,
} from "./types.ts";

const SCRUBBED_FIXTURE_DIR = join(
	fixturesDir("github"),
	"scrubbed",
	"pilot-real-shape",
	"api",
);

function readScrubbedUserFixture(): GitHubUser {
	const parsed = JSON.parse(
		readFileSync(join(SCRUBBED_FIXTURE_DIR, "user.json"), "utf8"),
	) as unknown;
	if (!parsed || typeof parsed !== "object") {
		throw new Error("expected GitHub user fixture object");
	}
	const candidate = parsed as Partial<GitHubUser>;
	if (typeof candidate.id !== "number" || typeof candidate.login !== "string") {
		throw new Error("expected GitHub user fixture id and login");
	}
	return {
		...candidate,
		id: candidate.id,
		login: candidate.login,
	};
}

const REPO_FIXTURE: GitHubRepo = {
	id: 1001,
	name: "hello",
	full_name: "octocat/hello",
	owner: { login: "octocat" },
	description: "a demo",
	private: false,
	fork: false,
	archived: false,
	disabled: false,
	default_branch: "main",
	language: "TypeScript",
	topics: ["demo", "test"],
	stargazers_count: 3,
	forks_count: 1,
	open_issues_count: 0,
	watchers_count: 3,
	size: 128,
	license: { key: "mit" },
	html_url: "https://github.com/octocat/hello",
	homepage: null,
	created_at: "2024-01-01T00:00:00Z",
	updated_at: "2026-04-01T12:00:00Z",
	pushed_at: "2026-04-22T10:00:00Z",
};

const ISSUE_FIXTURE: GitHubIssue = {
	id: 555,
	number: 17,
	title: "Something broke",
	body: "Repro: ...",
	state: "open",
	state_reason: null,
	user: { login: "octocat", id: 42 },
	assignees: [{ login: "octocat" }, { login: "other" }, {}],
	labels: ["bug", { name: "triage" }, {}],
	milestone: { title: "v1" },
	repository_url: "https://api.github.com/repos/octocat/hello",
	html_url: "https://github.com/octocat/hello/issues/17",
	comments: 2,
	reactions: { total_count: 5 },
	created_at: "2026-04-01T00:00:00Z",
	updated_at: "2026-04-15T00:00:00Z",
	closed_at: null,
	pull_request: null,
	draft: false,
};

const PR_FIXTURE: GitHubIssue = {
	id: 999,
	number: 42,
	title: "Add feature",
	body: "Long body",
	state: "open",
	user: { login: "octocat", id: 42 },
	assignees: [],
	labels: [],
	repository_url: "https://api.github.com/repos/octocat/hello",
	html_url: "https://github.com/octocat/hello/pull/42",
	comments: 3,
	reactions: { total_count: 1 },
	created_at: "2026-04-10T00:00:00Z",
	updated_at: "2026-04-20T00:00:00Z",
	closed_at: null,
	pull_request: { html_url: "https://github.com/octocat/hello/pull/42" },
	draft: true,
};

const PR_DETAIL_FIXTURE: GitHubPullDetail = {
	draft: false,
	merged_at: "2026-04-21T00:00:00Z",
	merged_by: { login: "merger" },
	commits: 4,
	additions: 120,
	deletions: 30,
	changed_files: 7,
	base: { ref: "main", repo: { id: 1001 } },
	head: { ref: "feature" },
	requested_reviewers: [{ login: "rev1" }, { login: "rev2" }, {}],
	review_comments: 2,
};

const GIST_FIXTURE: GitHubGist = {
	id: "abc123",
	description: "a gist",
	public: true,
	html_url: "https://gist.github.com/abc123",
	files: {
		"a.md": {
			filename: "a.md",
			language: "Markdown",
			size: 42,
			raw_url: "https://example.com/a.md",
		},
		"b.ts": {
			filename: "b.ts",
			language: "TypeScript",
			size: 128,
			raw_url: "https://example.com/b.ts",
		},
	},
	comments: 0,
	created_at: "2026-03-01T00:00:00Z",
	updated_at: "2026-04-01T00:00:00Z",
};

// ─── parseNextLink ───────────────────────────────────────────────────────

test("parseNextLink: null header → null", () => {
	assert.equal(parseNextLink(null), null);
});

test("parseNextLink: extracts next URL and strips API base", () => {
	const link = `<${API_BASE}/user/repos?page=2>; rel="next", <${API_BASE}/user/repos?page=5>; rel="last"`;
	assert.equal(parseNextLink(link), "/user/repos?page=2");
});

test("parseNextLink: no rel=next → null", () => {
	const link = `<${API_BASE}/user/repos?page=5>; rel="last"`;
	assert.equal(parseNextLink(link), null);
});

// GitHub documents a middle-page Link header with the previous link before
// the next link. Follow the parser's actual returned paths through invented
// pages, without contacting the service.
// https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
test("parseNextLink: a middle page with prev first still reaches the last issue", () => {
	const path = (page: number) =>
		`/repositories/10001/issues?per_page=2&page=${page}`;
	const link = (page: number, rel: string) =>
		`<${API_BASE}${path(page)}>; rel="${rel}"`;
	const pages = new Map([
		[
			path(1),
			{ ids: [101, 102], link: [link(2, "next"), link(3, "last")].join(", ") },
		],
		[
			path(2),
			{
				ids: [103, 104],
				link: [
					link(1, "prev"),
					link(3, "next"),
					link(3, "last"),
					link(1, "first"),
				].join(", "),
			},
		],
		[
			path(3),
			{ ids: [105], link: [link(2, "prev"), link(1, "first")].join(", ") },
		],
	]);
	const visited: string[] = [];
	const records: unknown[] = [];
	let next: string | null = path(1);
	while (next !== null) {
		assert.ok(
			!visited.includes(next),
			"the link must advance rather than revisit a page",
		);
		visited.push(next);
		const response = pages.get(next);
		assert.ok(response, "the next link must name an actual fixture page");
		records.push(...response.ids.map((id) => issueRecord({ id }).id));
		next = parseNextLink(response.link);
	}
	assert.deepEqual(visited, [path(1), path(2), path(3)]);
	assert.deepEqual(records, ["101", "102", "103", "104", "105"]);
});

// ─── labelNames / assigneeNames / reviewerLogins ─────────────────────────

test("labelNames: mixed strings and objects, skips objects without name", () => {
	assert.deepEqual(labelNames(["a", { name: "b" }, {}]), ["a", "b"]);
});

test("labelNames: undefined → []", () => {
	assert.deepEqual(labelNames(undefined), []);
});

test("assigneeNames: keeps only entries with login", () => {
	assert.deepEqual(assigneeNames([{ login: "a" }, {}, { login: "b" }]), [
		"a",
		"b",
	]);
});

test("assigneeNames: undefined → []", () => {
	assert.deepEqual(assigneeNames(undefined), []);
});

test("reviewerLogins: extracts logins, ignoring blanks", () => {
	const detail: GitHubPullDetail = {
		requested_reviewers: [{ login: "a" }, {}, { login: "b" }],
	};
	assert.deepEqual(reviewerLogins(detail), ["a", "b"]);
});

test("reviewerLogins: null detail → []", () => {
	assert.deepEqual(reviewerLogins(null), []);
});

// ─── repoFullFromUrl ─────────────────────────────────────────────────────

test("repoFullFromUrl: strips /repos/ prefix", () => {
	assert.equal(
		repoFullFromUrl(`${API_BASE}/repos/octocat/hello`),
		"octocat/hello",
	);
});

test("repoFullFromUrl: null in → null out", () => {
	assert.equal(repoFullFromUrl(null), null);
});

// ─── truncateBody ────────────────────────────────────────────────────────

test("issue and PR records keep a 30,000-character body", () => {
	const long = "x".repeat(30_000);
	assert.equal(issueRecord({ ...ISSUE_FIXTURE, body: long }).body, long);
	assert.equal(
		pullRequestRecord({ ...PR_FIXTURE, body: long }, null, null).body,
		long,
	);
});

test("truncateBody: preserves the full body through the schema limit", () => {
	const body = `${"x".repeat(19_999)}😀${"y".repeat(45_535)}`;
	assert.equal(body.length, 65_536);
	assert.equal(truncateBody(body), body);
	assert.equal(truncateBody(""), "");
});

test("truncateBody: non-string → null", () => {
	assert.equal(truncateBody(null), null);
	assert.equal(truncateBody(undefined), null);
});

// ─── userRecord ──────────────────────────────────────────────────────────

test("userRecord: maps fixture fields with id stringified (no stat fields)", () => {
	const r = userRecord(readScrubbedUserFixture());
	assert.equal(r.id, "424242");
	assert.equal(r.login, "[REDACTED_LOGIN]");
	assert.equal(r.name, "[REDACTED_NAME]");
	assert.equal(r.email, "redacted@example.com");
	// Stat fields must NOT appear on entity record.
	assert.equal("public_repos" in r, false);
	assert.equal("followers" in r, false);
	assert.equal("following" in r, false);
	assert.equal("public_gists" in r, false);
});

test("userRecord: output is unchanged by the achievements enrichment — exact object, no achievements key", () => {
	// Proves userRecord() itself was not touched when achievements was added:
	// index.ts merges achievements onto the record separately
	// (`{ ...userRecord(u), achievements }`), so this pure function's own
	// output must be byte-identical to its pre-enrichment shape.
	const r = userRecord(readScrubbedUserFixture());
	assert.deepEqual(r, {
		id: "424242",
		login: "[REDACTED_LOGIN]",
		name: "[REDACTED_NAME]",
		email: "redacted@example.com",
		bio: r.bio,
		company: r.company,
		location: r.location,
		blog: r.blog,
		twitter_username: r.twitter_username,
		created_at: r.created_at,
		updated_at: r.updated_at,
		avatar_url: r.avatar_url,
	});
	assert.equal("achievements" in r, false);
});

test("userRecord: missing optional fields → null", () => {
	const r = userRecord({ id: 1, login: "x" });
	assert.equal(r.name, null);
	assert.equal(r.email, null);
	assert.equal(r.avatar_url, null);
});

// ─── parseAchievementsHtml ───────────────────────────────────────────────
// Synthetic fixture shaped like a real GitHub profile page's achievement
// badge markup (`.js-achievement-card img` / `a[href*="/achievements/"] img`,
// alt="Achievement: <Name>"), per legacy
// connectors/github/github-playwright.js:309-316. Invented names/URLs, not
// derived from a real capture.

test("parseAchievementsHtml: extracts name/icon_url from .js-achievement-card img", () => {
	const html = `
		<html><body>
			<div class="js-achievement-card">
				<img alt="Achievement: Pull Shark" src="https://example.com/pull-shark.png" />
			</div>
		</body></html>
	`;
	assert.deepEqual(parseAchievementsHtml(html), [
		{ name: "Pull Shark", icon_url: "https://example.com/pull-shark.png" },
	]);
});

test("parseAchievementsHtml: extracts from a[href*='/achievements/'] img", () => {
	const html = `
		<html><body>
			<a href="/achievements/starstruck">
				<img alt="Achievement: Starstruck" src="https://example.com/starstruck.png" />
			</a>
		</body></html>
	`;
	assert.deepEqual(parseAchievementsHtml(html), [
		{ name: "Starstruck", icon_url: "https://example.com/starstruck.png" },
	]);
});

test("parseAchievementsHtml: strips the 'Achievement: ' alt prefix case-insensitively", () => {
	const html = `<div class="js-achievement-card"><img alt="achievement:   Quickdraw  " src="x.png" /></div>`;
	assert.deepEqual(parseAchievementsHtml(html), [
		{ name: "Quickdraw", icon_url: "x.png" },
	]);
});

test("parseAchievementsHtml: multiple distinct badges, in document order", () => {
	const html = `
		<div class="js-achievement-card"><img alt="Achievement: Pull Shark" src="a.png" /></div>
		<div class="js-achievement-card"><img alt="Achievement: Pair Extraordinaire" src="b.png" /></div>
	`;
	assert.deepEqual(parseAchievementsHtml(html), [
		{ name: "Pull Shark", icon_url: "a.png" },
		{ name: "Pair Extraordinaire", icon_url: "b.png" },
	]);
});

test("parseAchievementsHtml: dedupes repeated badge names (e.g. tiered badges rendered twice)", () => {
	const html = `
		<div class="js-achievement-card"><img alt="Achievement: Pull Shark" src="a.png" /></div>
		<a href="/achievements/pull-shark"><img alt="Achievement: Pull Shark" src="a.png" /></a>
	`;
	assert.deepEqual(parseAchievementsHtml(html), [
		{ name: "Pull Shark", icon_url: "a.png" },
	]);
});

test("parseAchievementsHtml: [] (not null) when the page has no achievement badges", () => {
	assert.deepEqual(
		parseAchievementsHtml("<html><body>no badges here</body></html>"),
		[],
	);
});

test("parseAchievementsHtml: skips images with a blank alt/name", () => {
	const html = `<div class="js-achievement-card"><img alt="" src="a.png" /></div>`;
	assert.deepEqual(parseAchievementsHtml(html), []);
});

test("parseAchievementsHtml: null src becomes null icon_url, not a missing field", () => {
	const html = `<div class="js-achievement-card"><img alt="Achievement: Galaxy Brain" /></div>`;
	assert.deepEqual(parseAchievementsHtml(html), [
		{ name: "Galaxy Brain", icon_url: null },
	]);
});

// ─── userStatsRecord ─────────────────────────────────────────────────────

test("userStatsRecord: key is {user_id}:{observed_on}", () => {
	const u = readScrubbedUserFixture();
	const r = userStatsRecord(u, "2026-06-03");
	assert.equal(r.id, "424242:2026-06-03");
	assert.equal(r.user_id, "424242");
	assert.equal(r.observed_on, "2026-06-03");
});

test("userStatsRecord: carries metric fields from fixture", () => {
	const u = readScrubbedUserFixture();
	const r = userStatsRecord(u, "2026-06-03");
	assert.equal(r.public_repos, 7);
	assert.equal(r.followers, 12);
	assert.equal(r.following, 5);
	assert.equal(r.public_gists, 2);
});

test("userStatsRecord: same-day key is stable (idempotent re-runs)", () => {
	const u = readScrubbedUserFixture();
	const r1 = userStatsRecord(u, "2026-06-03");
	const r2 = userStatsRecord(u, "2026-06-03");
	assert.equal(r1.id, r2.id, "same key for same user+day");
});

test("userStatsRecord: different-day key is distinct", () => {
	const u = readScrubbedUserFixture();
	const r1 = userStatsRecord(u, "2026-06-03");
	const r2 = userStatsRecord(u, "2026-06-04");
	assert.notEqual(r1.id, r2.id);
});

test("userStatsRecord: missing metric fields → null", () => {
	const r = userStatsRecord({ id: 1, login: "x" }, "2026-06-03");
	assert.equal(r.public_repos, null);
	assert.equal(r.followers, null);
	assert.equal(r.following, null);
	assert.equal(r.public_gists, null);
});

// ─── repoRecord ──────────────────────────────────────────────────────────

test("repoRecord: maps fixture + size→size_kb + license.key→license_key", () => {
	const rec = repoRecord(REPO_FIXTURE);
	assert.equal(rec.id, "1001");
	assert.equal(rec.size_kb, 128);
	assert.equal(rec.license_key, "mit");
	assert.deepEqual(rec.topics, ["demo", "test"]);
});

test("repoRecord: fields unchanged by the github achievements enrichment — exact object", () => {
	// repoRecord() was not touched by this change; the achievements enrichment
	// only merges onto userRecord()'s output in index.ts. Proves the
	// repositories stream (a Desktop curated-projection field) is byte-identical.
	assert.deepEqual(repoRecord(REPO_FIXTURE), {
		id: "1001",
		name: "hello",
		full_name: "octocat/hello",
		owner_login: "octocat",
		description: "a demo",
		private: false,
		fork: false,
		archived: false,
		disabled: false,
		default_branch: "main",
		language: "TypeScript",
		topics: ["demo", "test"],
		stargazers_count: 3,
		forks_count: 1,
		open_issues_count: 0,
		watchers_count: 3,
		size_kb: 128,
		license_key: "mit",
		html_url: "https://github.com/octocat/hello",
		homepage: null,
		created_at: "2024-01-01T00:00:00Z",
		updated_at: "2026-04-01T12:00:00Z",
		pushed_at: "2026-04-22T10:00:00Z",
	});
});

// ─── starredRecord ───────────────────────────────────────────────────────

test("starredRecord: returns record when repo present", () => {
	const r = starredRecord({
		repo: REPO_FIXTURE,
		starred_at: "2026-04-22T00:00:00Z",
	});
	assert.ok(r);
	assert.equal(r?.id, "1001");
	assert.equal(r?.starred_at, "2026-04-22T00:00:00Z");
});

test("starredRecord: fields unchanged by the github achievements enrichment — exact object", () => {
	assert.deepEqual(
		starredRecord({ repo: REPO_FIXTURE, starred_at: "2026-04-22T00:00:00Z" }),
		{
			id: "1001",
			full_name: "octocat/hello",
			description: "a demo",
			language: "TypeScript",
			stargazers_count: 3,
			html_url: "https://github.com/octocat/hello",
			starred_at: "2026-04-22T00:00:00Z",
		},
	);
});

test("starredRecord: missing repo → null", () => {
	assert.equal(starredRecord({ starred_at: "2026-01-01T00:00:00Z" }), null);
});

// ─── issueRecord ─────────────────────────────────────────────────────────

test("issueRecord: maps fields, is_pull_request=false for plain issue", () => {
	const r = issueRecord(ISSUE_FIXTURE);
	assert.equal(r.id, "555");
	assert.equal(r.is_pull_request, false);
	assert.equal(r.draft, null);
	assert.deepEqual(r.labels, ["bug", "triage"]);
	assert.equal(r.repository_full_name, "octocat/hello");
});

test("issueRecord: repository_url fallback when repository object missing", () => {
	const it: GitHubIssue = { id: 1, repository_url: `${API_BASE}/repos/a/b` };
	const r = issueRecord(it);
	assert.equal(r.repository_full_name, "a/b");
});

// These are ordinary GET issue snapshots after a close, changed closing
// reason and reopen. They must remain the same issue but keep its latest
// source-reported state reason, even when its open/closed state has not changed.
test("issueRecord: a changed closing reason is not lost across issue snapshots", () => {
	const original: GitHubIssue = {
		id: 201,
		number: 7,
		title: "Invented issue",
		repository_url: `${API_BASE}/repos/example-fixture/project`,
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
		state: "open",
		state_reason: null,
	};
	const completed: GitHubIssue = {
		...original,
		state: "closed",
		state_reason: "completed",
		closed_at: "2026-01-02T00:00:00Z",
		updated_at: "2026-01-02T00:00:00Z",
	};
	const notPlanned: GitHubIssue = {
		...completed,
		state_reason: "not_planned",
		updated_at: "2026-01-03T00:00:00Z",
	};
	const reopened: GitHubIssue = {
		...notPlanned,
		state: "open",
		state_reason: "reopened",
		closed_at: null,
		updated_at: "2026-01-04T00:00:00Z",
	};
	const records = [original, completed, notPlanned, reopened].map(issueRecord);
	assert.deepEqual(
		records.map((row) => [row.id, row.state, row.state_reason]),
		[
			["201", "open", null],
			["201", "closed", "completed"],
			["201", "closed", "not_planned"],
			["201", "open", "reopened"],
		],
	);
	assert.deepEqual(
		records.map((row) => row.updated_at),
		[
			original.updated_at,
			completed.updated_at,
			notPlanned.updated_at,
			reopened.updated_at,
		],
	);
	for (const row of records)
		assert.equal(issuesSchema.safeParse(row).success, true);
});

// ─── pullRequestRecord ───────────────────────────────────────────────────

test("pullRequestRecord: combines search + detail, with null detail", () => {
	const r = pullRequestRecord(PR_FIXTURE, null, "octocat/hello");
	assert.equal(r.id, "999");
	assert.equal(r.repository_full_name, "octocat/hello");
	assert.equal(r.draft, true);
	assert.equal(r.merged_at, null);
	assert.deepEqual(r.requested_reviewers, []);
});

test("pullRequestRecord: merges detail fields when present", () => {
	const r = pullRequestRecord(PR_FIXTURE, PR_DETAIL_FIXTURE, "octocat/hello");
	assert.equal(r.merged_at, "2026-04-21T00:00:00Z");
	assert.equal(r.merged_by_login, "merger");
	assert.equal(r.commits_count, 4);
	assert.equal(r.additions, 120);
	assert.equal(r.changed_files, 7);
	assert.equal(r.base_ref, "main");
	assert.equal(r.head_ref, "feature");
	assert.deepEqual(r.requested_reviewers, ["rev1", "rev2"]);
	assert.equal(r.repository_id, "1001");
});

test("issue and pull request schemas accept the full body and reject an over-limit body", () => {
	const body = "x".repeat(65_536);
	const issue = issueRecord({ ...ISSUE_FIXTURE, body });
	const pull = pullRequestRecord(
		{ ...PR_FIXTURE, body },
		PR_DETAIL_FIXTURE,
		"octocat/hello",
	);
	assert.equal(issuesSchema.parse(issue).body, body);
	assert.equal(pullRequestsSchema.parse(pull).body, body);
	const overLimit = `${body}x`;
	assert.equal(
		issuesSchema.safeParse({ ...issue, body: overLimit }).success,
		false,
	);
	assert.equal(
		pullRequestsSchema.safeParse({ ...pull, body: overLimit }).success,
		false,
	);
});

// ─── gistRecord ──────────────────────────────────────────────────────────

test("gistRecord: maps files and counts", () => {
	const r = gistRecord(GIST_FIXTURE);
	assert.equal(r.id, "abc123");
	assert.equal((r.files as unknown[]).length, 2);
	assert.equal(r.files_truncated, false);
	assert.equal(r.files_total_count, 2);
});

test("gistRecord emits all twelve file entries", () => {
	const files: Record<string, { filename: string; size: number }> = {};
	for (let i = 0; i < 12; i += 1) {
		files[`f${i}.txt`] = { filename: `f${i}.txt`, size: i };
	}
	const r = gistRecord({ id: "x", public: true, files });
	assert.equal((r.files as unknown[]).length, 12);
	assert.equal(r.files_truncated, false);
	assert.equal(r.files_total_count, 12);
});

// ─── laterIso / isBeforeSince / isAtOrAfterUntil ─────────────────────────

test("isBeforeSince / isAtOrAfterUntil compare sub-millisecond bounds exactly", () => {
	const at = "2026-05-02T12:00:00.000Z";
	assert.equal(isAtOrAfterUntil(at, "2026-05-02T12:00:00.0005Z"), false);
	assert.equal(isBeforeSince(at, "2026-05-02T12:00:00.0005Z"), true);
	assert.equal(isAtOrAfterUntil(at, "2026-05-02T14:00:00+02:00"), true);
});

test("laterIso: returns the larger of two ISO strings", () => {
	assert.equal(laterIso("2026-01-01", "2026-02-01"), "2026-02-01");
	assert.equal(laterIso("2026-02-01", "2026-01-01"), "2026-02-01");
});

test("laterIso: null-tolerant", () => {
	assert.equal(laterIso(null, "2026-01-01"), "2026-01-01");
	assert.equal(laterIso("2026-01-01", null), "2026-01-01");
	assert.equal(laterIso(null, null), null);
});

test("isBeforeSince: true only when both values present and iso < since", () => {
	assert.equal(
		isBeforeSince("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
		true,
	);
	assert.equal(
		isBeforeSince("2026-03-01T00:00:00Z", "2026-02-01T00:00:00Z"),
		false,
	);
	assert.equal(
		isBeforeSince("2026-05-03T00:00:00Z", "2026-05-03T05:30:00+05:30"),
		false,
	);
	assert.equal(isBeforeSince(null, "2026-02-01T00:00:00Z"), false);
	assert.equal(isBeforeSince("2026-03-01T00:00:00Z", null), false);
});

test("isAtOrAfterUntil: true only when both present and iso >= until", () => {
	assert.equal(
		isAtOrAfterUntil("2026-02-01T00:00:00Z", "2026-02-01T00:00:00Z"),
		true,
	);
	assert.equal(
		isAtOrAfterUntil("2026-03-01T00:00:00Z", "2026-02-01T00:00:00Z"),
		true,
	);
	assert.equal(
		isAtOrAfterUntil("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"),
		false,
	);
	assert.equal(
		isAtOrAfterUntil("2026-05-02T23:59:59Z", "2026-05-02T17:00:00-07:00"),
		false,
	);
	assert.equal(isAtOrAfterUntil(null, "2026-02-01T00:00:00Z"), false);
});

// ─── eventRecord ──────────────────────────────────────────────────────────

test("eventRecord: maps a well-formed PushEvent", () => {
	const e: GitHubEvent = {
		id: "123456789",
		type: "PushEvent",
		created_at: "2026-06-01T12:00:00Z",
		repo: { name: "octocat/hello" },
		public: true,
	};
	const r = eventRecord(e);
	assert.deepEqual(r, {
		id: "123456789",
		type: "PushEvent",
		created_at: "2026-06-01T12:00:00Z",
		repository_full_name: "octocat/hello",
		is_public: true,
	});
});

test("eventRecord: defaults is_public to true when the field is absent", () => {
	const e: GitHubEvent = {
		id: "1",
		type: "WatchEvent",
		created_at: "2026-06-01T12:00:00Z",
		repo: { name: "octocat/hello" },
	};
	assert.equal(eventRecord(e)?.is_public, true);
});

test("eventRecord: returns null when a required field is missing (fail null, not wrong)", () => {
	assert.equal(
		eventRecord({
			id: "1",
			type: "PushEvent",
			created_at: null,
			repo: { name: "octocat/hello" },
		}),
		null,
	);
	assert.equal(
		eventRecord({
			id: "1",
			type: "PushEvent",
			created_at: "2026-06-01T12:00:00Z",
			repo: {},
		}),
		null,
	);
	assert.equal(
		eventRecord({
			id: "",
			type: "PushEvent",
			created_at: "2026-06-01T12:00:00Z",
			repo: { name: "octocat/hello" },
		}),
		null,
	);
});

// ─── contributionDayRecord / flattenContributionDays ───────────────────────

test("contributionDayRecord: keys by {user_id}:{date}", () => {
	assert.deepEqual(contributionDayRecord("42", "2026-06-01", 7), {
		id: "42:2026-06-01",
		user_id: "42",
		date: "2026-06-01",
		contribution_count: 7,
	});
});

test("flattenContributionDays: flattens weeks into a flat day list", () => {
	const collection: GitHubContributionsCollection = {
		contributionCalendar: {
			weeks: [
				{
					contributionDays: [
						{ date: "2026-06-01", contributionCount: 3 },
						{ date: "2026-06-02", contributionCount: 0 },
					],
				},
				{
					contributionDays: [{ date: "2026-06-03", contributionCount: 5 }],
				},
			],
		},
	};
	assert.deepEqual(flattenContributionDays(collection), [
		{ date: "2026-06-01", count: 3 },
		{ date: "2026-06-02", count: 0 },
		{ date: "2026-06-03", count: 5 },
	]);
});

test("flattenContributionDays: rejects an incomplete dated count before coverage", () => {
	const collection: GitHubContributionsCollection = {
		contributionCalendar: {
			weeks: [
				{
					contributionDays: [
						{ date: "2026-06-01" },
						{ date: "2026-06-02", contributionCount: 0 },
					],
				},
			],
		},
	};
	assert.throws(
		() => flattenContributionDays(collection),
		/github_contribution_count_missing/,
	);
});

test("flattenContributionDays: drops days missing a date rather than guessing one", () => {
	const collection: GitHubContributionsCollection = {
		contributionCalendar: {
			weeks: [{ contributionDays: [{ contributionCount: 3 }] }],
		},
	};
	assert.deepEqual(flattenContributionDays(collection), []);
});

test("flattenContributionDays: rejects a missing collection", () => {
	assert.throws(
		() => flattenContributionDays(null),
		/github_contribution_calendar_unavailable/,
	);
	assert.throws(
		() => flattenContributionDays(undefined),
		/github_contribution_calendar_unavailable/,
	);
});

// ─── pinnedRepositoryRecord / flattenPinnedRepositories ────────────────────

test("pinnedRepositoryRecord: maps a well-formed pinned Repository node", () => {
	const rec = pinnedRepositoryRecord(
		{
			nameWithOwner: "octocat/hello",
			name: "hello",
			description: "a demo",
			url: "https://github.com/octocat/hello",
			stargazerCount: 12,
			forkCount: 3,
			languages: { nodes: [{ name: "TypeScript" }, { name: "Rust" }] },
		},
		0,
	);
	assert.deepEqual(rec, {
		id: "octocat/hello",
		full_name: "octocat/hello",
		name: "hello",
		description: "a demo",
		html_url: "https://github.com/octocat/hello",
		languages: ["TypeScript", "Rust"],
		stargazers_count: 12,
		forks_count: 3,
		position: 0,
	});
});

test("pinnedRepositoryRecord: missing identity (nameWithOwner) returns null", () => {
	assert.equal(pinnedRepositoryRecord({ name: "hello" }, 0), null);
});

test("pinnedRepositoryRecord: missing languages defaults to an empty array", () => {
	const rec = pinnedRepositoryRecord({ nameWithOwner: "octocat/hello" }, 2);
	assert.deepEqual(rec?.languages, []);
	assert.equal(rec?.position, 2);
});

test("flattenPinnedRepositories: filters out null nodes", () => {
	const connection: GitHubPinnableItemsConnection = {
		nodes: [{ nameWithOwner: "a/a" }, null, { nameWithOwner: "b/b" }],
	};
	assert.deepEqual(
		flattenPinnedRepositories(connection).map((n) => n.nameWithOwner),
		["a/a", "b/b"],
	);
});

test("flattenPinnedRepositories: tolerates a null/undefined connection", () => {
	assert.deepEqual(flattenPinnedRepositories(null), []);
	assert.deepEqual(flattenPinnedRepositories(undefined), []);
});

// ─── organizationRecord ─────────────────────────────────────────────────

test("organizationRecord: maps fields with id stringified", () => {
	const org: GitHubOrgMembership = {
		id: 555,
		login: "octo-org",
		description: "An org",
		avatar_url: "https://example.test/avatar.png",
	};
	assert.deepEqual(organizationRecord(org), {
		id: "555",
		login: "octo-org",
		description: "An org",
		avatar_url: "https://example.test/avatar.png",
	});
});

test("organizationRecord: missing optional fields become null", () => {
	const org: GitHubOrgMembership = { id: 1, login: "octo-org" };
	const rec = organizationRecord(org);
	assert.equal(rec.description, null);
	assert.equal(rec.avatar_url, null);
});

test("issueRecord: missing PR draft stays unknown", () => {
	const withoutDraft = { ...PR_FIXTURE };
	delete withoutDraft.draft;
	assert.equal(issueRecord(withoutDraft).draft, null);
	assert.equal(issueRecord({ ...withoutDraft, draft: true }).draft, true);
	assert.equal(issueRecord({ ...withoutDraft, draft: false }).draft, false);
});

test("pullRequestRecord: missing draft stays unknown, and the list item beats detail", () => {
	const withoutDraft = { ...PR_FIXTURE };
	delete withoutDraft.draft;
	const unknown = pullRequestRecord(withoutDraft, null, "octocat/hello");
	assert.equal(unknown.draft, null);
	assert.equal(pullRequestsSchema.safeParse(unknown).success, true);
	assert.equal(
		pullRequestRecord(
			withoutDraft,
			{ ...PR_DETAIL_FIXTURE, draft: true },
			"octocat/hello",
		).draft,
		true,
	);
	assert.equal(
		pullRequestRecord(
			{ ...withoutDraft, draft: false },
			{ ...PR_DETAIL_FIXTURE, draft: true },
			"octocat/hello",
		).draft,
		false,
	);
});

test("truncateBody: keeps the whole body, including a character past 20,000 UTF-16 units", () => {
	const body = `${"x".repeat(19_999)}😀tail`;
	assert.equal(truncateBody(body), body);
	assert.equal(truncateBody(null), null);
});

test("laterIso: compares mixed precision and preserves original strings", () => {
	const seconds = "2026-11-15T14:00:00Z";
	const millis = "2026-11-15T14:00:00.500Z";
	assert.equal(laterIso(seconds, millis), millis);
	assert.equal(laterIso(millis, seconds), millis);
	assert.equal(laterIso("not-a-date", millis), "not-a-date");
	assert.equal(laterIso(seconds, "not-a-date"), "not-a-date");
});
