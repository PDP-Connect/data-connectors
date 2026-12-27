// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { collectGitHubBrowser } from "./collector.ts";
import { parseLegacyEventPageItem, parseProfilePage } from "./parsers.ts";
import type { BrowserServices } from "./types.ts";

const OWNER =
	'<meta name="user-login" content="sample-user"><span class="p-nickname">sample-user</span>';
const profileFixture = readFileSync(
	new URL("./__fixtures__/synthetic/profile.html", import.meta.url),
	"utf8",
);

interface Run {
	records: Array<Record<string, unknown>>;
	messages: Array<Record<string, unknown>>;
}

async function runOnce(
	stream: string,
	openPage: BrowserServices["openPage"],
	state: Record<string, unknown> = {},
): Promise<Run> {
	const records: Array<Record<string, unknown>> = [];
	const messages: Array<Record<string, unknown>> = [];
	await collectGitHubBrowser(
		{
			emit: async (message) => {
				messages.push(message as Record<string, unknown>);
			},
			emitRecord: async (_stream, data) => {
				records.push(data as Record<string, unknown>);
			},
			progress: async () => {},
			requested: new Set([stream]),
			state,
			emittedAt: "2026-01-01T00:00:00.000Z",
		},
		{
			fetchPublicJson: async () => {
				throw new Error("this stream must not call the API");
			},
			now: () => new Date("2026-01-01T00:00:00.000Z"),
			openPage,
			sleep: async () => {},
		},
	);
	return { records, messages };
}

const page = (url: string, html: string) => ({
	requestedUrl: url,
	currentUrl: url,
	html,
});

test("a profile page whose scalar fields did not render does not replace the fuller stored profile", async () => {
	const full = profileFixture
		.replace(
			'<div class="p-note"></div>',
			'<div class="p-note">Stored bio</div>',
		)
		.replace(
			'<span itemprop="worksFor"></span>',
			'<span itemprop="worksFor">Stored company</span>',
		);
	// The same profile shell and embedded collections, but the sidebar
	// scalar fields are absent, as when that part of the page did not render.
	const poorer = full
		.replace('<span class="p-name">Sample User</span>', "")
		.replace('<div class="p-note">Stored bio</div>', "")
		.replace('<span itemprop="worksFor">Stored company</span>', "");
	let stored: Record<string, unknown> | undefined;
	for (const [index, html] of [full, poorer, poorer, poorer].entries()) {
		const run = await runOnce("profile", async (url) =>
			page(url, url === "https://github.com/" ? OWNER : html),
		);
		if (index === 0) assert.equal(run.records.length, 1);
		else {
			assert.deepEqual(run.records, []);
			assert.equal(
				run.messages.some(
					(message) =>
						message.type === "STATE" || message.type === "DETAIL_COVERAGE",
				),
				false,
			);
			const skip = run.messages.find(
				(message) => message.type === "SKIP_RESULT",
			);
			assert.equal(skip?.reason, "stream_collection_failed");
			assert.equal(
				skip?.message,
				"Some GitHub profile fields could not be read. The saved profile was not replaced.",
			);
		}
		for (const record of run.records) stored = record;
	}
	assert.equal(stored?.bio, "Stored bio");
	assert.equal(stored?.fullName, "Sample User");
	assert.equal(stored?.company, "Stored company");
});

test("a push of more commits than the events payload lists keeps the payload's own count", () => {
	// GitHub caps the commits array in a PushEvent payload; payload.size
	// carries the number of commits in the push.
	const parsed = parseLegacyEventPageItem({
		id: "1",
		type: "PushEvent",
		created_at: "2026-01-01T00:00:00Z",
		public: true,
		repo: { name: "sample-user/demo" },
		payload: {
			ref: "refs/heads/main",
			size: 25,
			distinct_size: 25,
			commits: Array.from({ length: 20 }, (_, i) => ({
				message: `Commit ${i + 1}`,
			})),
		},
	});
	assert.equal(parsed.complete, true);
	assert.equal(parsed.row?.commits, 25);
});

// A structure-only fixture from the recorded current GitHub profile layout.
const currentProfile = readFileSync(
	new URL(
		"./__fixtures__/synthetic/profile-current-github.html",
		import.meta.url,
	),
	"utf8",
);
const realPage = (html: string) => async (url: string) =>
	page(url, url === "https://github.com/" ? OWNER : html);

const completeCurrent = currentProfile
	.replace('itemprop="name"></span>', 'itemprop="name">Stored name</span>')
	.replace(
		'<div class="p-note user-profile-bio"></div>',
		'<div class="p-note user-profile-bio">Stored bio</div>',
	)
	.replace(
		'<ul class="vcard-details"></ul>',
		'<ul class="vcard-details"><li itemprop="worksFor">Stored company</li><li itemprop="homeLocation">Stored place</li><li itemprop="url"><svg></svg> <a href="https://example.com/">example.com</a></li></ul>',
	);

test("the recorded profile layout distinguishes an explicit empty field and empty detail list from a loading region", async () => {
	const state: Record<string, unknown> = {};
	const full = await runOnce("profile", realPage(completeCurrent), state);
	assert.equal(full.records[0]?.fullName, "Stored name");
	assert.equal(full.records[0]?.bio, "Stored bio");
	assert.equal(full.records[0]?.company, "Stored company");
	assert.equal(full.records[0]?.location, "Stored place");
	assert.equal(full.records[0]?.website, "https://example.com/");
	assert.ok(full.records[0]?.avatarUrl);
	const original = structuredClone(state);
	const variants = [
		completeCurrent.replace(
			'itemprop="name">',
			'itemprop="name" aria-busy="true">',
		),
		completeCurrent.replace(
			'class="p-note user-profile-bio">',
			'class="p-note user-profile-bio" aria-busy="true">',
		),
		completeCurrent.replace(
			'itemprop="worksFor">',
			'itemprop="worksFor" aria-busy="true">',
		),
		completeCurrent.replace(
			'itemprop="homeLocation">',
			'itemprop="homeLocation" aria-busy="true">',
		),
		completeCurrent.replace(
			'<li itemprop="url">',
			'<li itemprop="url" aria-busy="true">',
		),
		completeCurrent.replace(
			/<img([^>]*avatar-user)/u,
			'<img aria-busy="true"$1',
		),
		currentProfile.replace(
			'class="vcard-details">',
			'class="vcard-details" aria-busy="true">',
		),
	];
	for (const html of variants) {
		assert.notEqual(html, completeCurrent);
		const parsed = parseProfilePage(html, "https://github.com/sample-user");
		assert.ok(parsed.unreadableProfileText.length > 0);
		const run = await runOnce("profile", realPage(html), state);
		assert.deepEqual(run.records, []);
		assert.deepEqual(state, original);
		assert.equal(
			run.messages.some(
				(message) =>
					message.type === "STATE" || message.type === "DETAIL_COVERAGE",
			),
			false,
		);
		assert.equal(
			run.messages.find((message) => message.type === "SKIP_RESULT")?.reason,
			"stream_collection_failed",
		);
	}
	// The unmodified structure fixture is a valid profile with no name, bio
	// or company, exactly the representation already used by the product.
	const cleared = await runOnce("profile", realPage(currentProfile), state);
	assert.equal(cleared.records.length, 1);
	assert.equal(cleared.records[0]?.fullName, "");
	assert.equal(cleared.records[0]?.bio, "");
	assert.equal("company" in cleared.records[0]!, false);
	assert.deepEqual(
		cleared.messages.map((message) => message.type),
		["STATE", "DETAIL_COVERAGE"],
	);
});

test("legacy position and genuinely ambiguous omitted name still use existing optional-field semantics", async () => {
	const state = { profile: { fetched_at: "2025-12-31T00:00:00Z" } };
	const omitted = profileFixture.replace(
		'<span class="p-name">Sample User</span>',
		"",
	);
	const run = await runOnce("profile", realPage(omitted), state);
	assert.equal(run.records.length, 1);
	assert.equal("fullName" in run.records[0]!, false);
	assert.deepEqual(
		run.messages.map((message) => message.type),
		["STATE", "DETAIL_COVERAGE"],
	);
});

test("push count reads the provider event fixture shape, never distinct_size, and retains the list fallback", () => {
	const [event] = JSON.parse(
		readFileSync(
			new URL("./__fixtures__/synthetic/events.json", import.meta.url),
			"utf8",
		),
	);
	for (const [size, count] of [
		[25, 25],
		[0, 1],
		[undefined, 1],
		[1.5, 1],
		[-1, 1],
	] as const) {
		const payload = { ...event.payload, size, distinct_size: 99 };
		if (size === undefined) delete payload.size;
		const parsed = parseLegacyEventPageItem({ ...event, payload });
		assert.equal(parsed.complete, true);
		assert.equal(parsed.row?.commits, count);
	}
	const { commits: _list, ...withoutCommits } = event.payload;
	const noList = parseLegacyEventPageItem({
		...event,
		payload: { ...withoutCommits, size: 25, distinct_size: 7 },
	});
	assert.equal(noList.complete, true);
	assert.equal(noList.row?.commits, 25);
});
