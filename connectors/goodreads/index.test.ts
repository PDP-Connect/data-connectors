// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A whole run, the account profile, pacing, and the signed-in checks. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { assertUserFacingProgress } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { RUNTIME_GENERIC_REASON_CODES } from "../../packages/polyfill-connectors/src/reference-implementation-stand-in/runtime/recovery-reason-codes.ts";
import {
	makeRecordingEmit,
	skipPoliteDelays,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	ALL_STREAMS,
	type Answer,
	CHALLENGE,
	fixtureApi,
	htmlFixture,
	inPage,
	invent,
	ORIGIN,
	PAGE,
	parameter,
	type ReadOptions,
	readGoodreads,
	type Site,
	signedInAs,
	signedOut,
	USER_ID,
} from "./fake-goodreads.ts";
import { governed } from "./fetcher.ts";
import {
	collect,
	createGoodreadsHttp,
	GOODREADS_PACING_INITIAL_INTERVAL_MS,
	goodreadsPacingProfile,
	probeGoodreadsPage,
	probeGoodreadsSession,
} from "./index.ts";

after(skipPoliteDelays());

const PROFILE = { account_profile: {} };
const OTHER_USER = "90000002";

/** The fixture site, where library page 1 is challenged until a page loads. */
function challengedOnce(answer: Answer): ReadOptions {
	let cleared = false;
	return {
		onVisit: () => {
			cleared = true;
		},
		pages: {
			home: (path, call) => (cleared ? PAGE.home(path, call) : answer),
		},
	};
}

// ─── A whole run ─────────────────────────────────────────────────────────

for (const mode of ["incremental", "phone"] as const) {
	test(`a run reads every stream and proves each one whole (${mode})`, async () => {
		const run = await readGoodreads(ALL_STREAMS, { mode });
		assert.deepEqual(run.failures, []);
		assert.deepEqual(run.skipped, []);
		assert.deepEqual(run.coverage, {
			account_profile: [1, 1],
			books: [5, 5],
			highlights: [5, 5],
			shelves: [6, 6],
			usage_summary: [1, 1],
		});
		for (const [stream, counts] of Object.entries(run.coverage)) {
			assert.equal(run.records(stream).length, (counts as number[])[0], stream);
		}
		// One request at a time, in the documented order.
		assert.deepEqual(
			run.paths.map((path) => path.split("&")[0]),
			[
				"/review/list",
				`/user/show/${USER_ID}`,
				"/user/edit",
				`/review/list/${USER_ID}?shelf=%23ALL%23`,
				`/review/list/${USER_ID}?shelf=%23ALL%23`,
				`/notes/${USER_ID}/load_more`,
				`/notes/80000001-the-lighthouse-keepers-atlas/${USER_ID}-synthetic-reader`,
				`/notes/80000099-tidewater-almanac/${USER_ID}-synthetic-reader`,
			],
		);
		assert.match(run.paths[4] ?? "", /per_page=100&page=2&print=true/);
		assert.equal(run.visits.length, 1);
		assert.deepEqual(run.operations, [
			"GoodreadsShelvings",
			"GoodreadsShelves",
			"GoodreadsTags",
		]);
		assertUserFacingProgress(run.messages);
	});
}

test("a phone is sent everything each time, and saves no list of what it was sent", async () => {
	const phone = await readGoodreads(ALL_STREAMS, { mode: "phone" });
	for (const [stream, state] of Object.entries(phone.state)) {
		assert.deepEqual(Object.keys(state).sort(), ["place", "user_id"], stream);
	}
	const again = await readGoodreads(ALL_STREAMS, {
		mode: "phone",
		state: phone.state,
	});
	assert.equal(again.records("books").length, 5);
});

test("on a phone, another account does not replace what the first one saved", async () => {
	// B's run does not use a place that names another account.
	const phone = { mode: "phone" } as const;
	const a = await readGoodreads(ALL_STREAMS, {
		...signedInAs(USER_ID, invent([101, 102, 103])),
		...phone,
	});
	const b = await readGoodreads(ALL_STREAMS, {
		...signedInAs(OTHER_USER, invent([104])),
		...phone,
		state: a.state,
	});
	assert.equal(a.records("books").length, 3);
	assert.equal(b.records("books").length, 1);
	assert.deepEqual(b.whole, []);
	// Each stream still counts as read to its end.
	assert.deepEqual(b.skipped, []);
	assert.deepEqual(b.coverage.books, [1, 1]);
	assert.deepEqual(
		Object.keys(b.coverage).sort(),
		Object.keys(ALL_STREAMS).sort(),
	);

	// The desktop knows the account, and there a whole read still says so.
	const desktop = await readGoodreads(ALL_STREAMS);
	assert.deepEqual(desktop.whole.sort(), Object.keys(ALL_STREAMS).sort());
});

test("a run cut short and the one after it never save a position they also hold back", async () => {
	// The recorder fails this test for a position and a plain skip of one list.
	const first = await readGoodreads(
		{ books: {}, highlights: {} },
		{ record: makeRecordingEmit().emit, requests: 1 },
	);
	assert.ok(first.skips.length > 0);
	const second = await readGoodreads(
		{ books: {}, highlights: {} },
		{ record: makeRecordingEmit().emit, state: first.state },
	);
	assert.deepEqual(second.skips, []);
});

test("a run asks only for what its streams need", async () => {
	const nothing = await readGoodreads({});
	assert.deepEqual([nothing.paths, nothing.messages], [[], []]);
	const profile = await readGoodreads(PROFILE);
	assert.equal(profile.paths.length, 3);
	assert.deepEqual(profile.operations, []);
	const shelves = await readGoodreads({ shelves: {} });
	assert.deepEqual(shelves.paths, ["/review/list"]);
});

test("a run with no time left saves nothing new and keeps every saved position", async () => {
	const paused = await readGoodreads(ALL_STREAMS, { requests: 6 });
	assert.equal(paused.state.books.resume.at.page, 2);
	const later = await readGoodreads(ALL_STREAMS, {
		requests: 0,
		state: paused.state,
	});
	assert.deepEqual(later.state.books, paused.state.books);
	assert.deepEqual(later.state.usage_summary, paused.state.usage_summary);
	assert.deepEqual(
		new Set(later.skips.map((skip) => skip.reason)),
		new Set(["goodreads_read_deferred"]),
	);
	assert.deepEqual(later.failures, []);
});

test("another account deletes nothing that was saved from the first one", async () => {
	const first = await readGoodreads(ALL_STREAMS);
	const other = signedInAs(OTHER_USER, invent([101, 102, 103]));
	const second = await readGoodreads(ALL_STREAMS, {
		...other,
		state: first.state,
	});
	const alone = await readGoodreads(ALL_STREAMS, other);
	assert.deepEqual(second.skipped, []);
	for (const stream of Object.keys(ALL_STREAMS)) {
		assert.deepEqual(second.deleted(stream), [], stream);
		assert.deepEqual(second.records(stream), alone.records(stream), stream);
	}
	assert.deepEqual(second.state, alone.state);

	// The second account's own removals are still found.
	const third = await readGoodreads(ALL_STREAMS, {
		...signedInAs(OTHER_USER, invent([101, 103])),
		state: second.state,
	});
	assert.deepEqual(third.deleted("books"), ["95000102"]);

	// Nor does the first account, on its return, delete the second one's.
	const back = await readGoodreads(ALL_STREAMS, { state: second.state });
	assert.deepEqual(back.deleted("books"), []);
	assert.equal(back.records("books").length, 5);
});

test("a saved position that does not say whose it is deletes nothing", async () => {
	const { state } = await readGoodreads(ALL_STREAMS);
	for (const stream of ["books", "highlights", "shelves"]) {
		state[stream].fingerprints["gone:1"] = "0";
		delete state[stream].user_id;
	}
	const next = await readGoodreads(ALL_STREAMS, { state });
	for (const stream of ["books", "highlights", "shelves"]) {
		assert.deepEqual(next.deleted(stream), [], stream);
	}
	assert.equal(next.records("books").length, 5);
});

test("another account does not continue the first one's unfinished read", async () => {
	const paused = await readGoodreads({ books: {} }, { requests: 4 });
	assert.equal(paused.state.books.resume.at.page, 2);
	const other = await readGoodreads(
		{ books: {} },
		{ ...signedInAs(OTHER_USER), state: paused.state },
	);
	assert.match(other.paths[1] ?? "", /&page=1&/);
	assert.equal(other.records("books").length, 5);
});

test("a run that cannot tell whose account it is keeps every saved position", async () => {
	const { state } = await readGoodreads(ALL_STREAMS, { requests: 6 });
	assert.equal(state.books.resume.at.page, 2);
	const next = await readGoodreads(ALL_STREAMS, {
		pages: { home: signedOut },
		state,
	});
	assert.deepEqual(next.state, state);
});

test("signed out: every requested stream says so and nothing else is asked for", async () => {
	// A host that only ends in goodreads.com is not Goodreads.
	const lookalike: Site = () => ({
		body: htmlFixture("library-sidebar.html"),
		url: `https://www.notgoodreads.com/review/list/${USER_ID}`,
	});
	for (const site of [signedOut, lookalike]) {
		const run = await readGoodreads(ALL_STREAMS, { site });
		assert.equal(run.paths.length, 1);
		assert.deepEqual(
			run.skipped.sort(),
			Object.keys(ALL_STREAMS).map((stream) => [stream, "sign_in_required"]),
		);
		assert.equal(run.failures.length, 5);
		assert.deepEqual(run.coverage, {});
	}
});

test("a dropped field never reaches a record; a required one always does", async () => {
	const run = await readGoodreads({
		account_profile: { fields: ["country"] },
		books: { fields: ["title"] },
		highlights: { fields: ["note_text"] },
		shelves: { fields: ["book_count"] },
		usage_summary: { fields: ["books_total"] },
	});
	assert.deepEqual(run.skipped, []);
	const keys = Object.fromEntries(
		Object.keys(ALL_STREAMS).map((stream) => [
			stream,
			Object.keys(run.records(stream)[0]).sort(),
		]),
	);
	assert.deepEqual(keys, {
		account_profile: ["country", "id"],
		// added_at stays, so that a date range can still be applied.
		books: ["added_at", "book_id", "id", "title"],
		highlights: ["book_id", "id", "note_text"],
		shelves: ["book_count", "exclusive", "id", "name"],
		usage_summary: ["books_total", "id"],
	});
});

test("a host that cannot hear about a failed stream fails the run", async () => {
	const ctx = {
		emit: async () => undefined,
		emitRecord: async () => undefined,
		page: {
			evaluate: async () => ({
				...signedOut("", 0),
				kind: "response",
				retryAfter: null,
				status: 200,
				waf: "",
			}),
		},
		requested: new Map([["books", { name: "books" }]]),
	};
	await assert.rejects(
		collect(ctx as never, createGoodreadsHttp({ sleep: () => undefined })),
		{ code: "goodreads_stream_failure_unreported" },
	);
});

test("every reason a run can stop for has words for people", async () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	) as { reason_display_messages: Record<string, string> };
	const answer = (value: Answer): ReadOptions => ({
		pages: { library: () => value },
	});
	const reasons = new Set<string>();
	for (const options of [
		{ requests: 0 },
		{ site: signedOut },
		answer(CHALLENGE),
		answer({ body: "x" }),
		answer({ body: "x", status: 429 }),
		answer({ body: "x", status: 503 }),
		{
			api: fixtureApi({
				GoodreadsTags: (list) => {
					list.totalCount = 3;
				},
			}),
		},
	] satisfies ReadOptions[]) {
		const run = await readGoodreads(ALL_STREAMS, options);
		for (const skip of run.skips) reasons.add(skip.reason);
	}
	assert.deepEqual([...reasons].sort(), [
		"bot_challenge",
		"collection_interrupted",
		"goodreads_read_deferred",
		"listing_incomplete",
		"rate_limited",
		"shelf_list_incomplete",
		"sign_in_required",
		"source_unreadable",
	]);
	for (const reason of reasons) {
		// The runtime has the words for its own reasons; a manifest must not.
		assert.equal(
			Boolean(manifest.reason_display_messages[reason]),
			!RUNTIME_GENERIC_REASON_CODES.has(reason),
			reason,
		);
	}
});

// ─── The account profile ─────────────────────────────────────────────────

test("account_profile holds facts about the account, never who it belongs to", async () => {
	const run = await readGoodreads(ALL_STREAMS);
	const [profile] = run.records("account_profile");
	assert.equal(profile.country, "NZ");
	assert.equal(profile.joined_on, "1999-03");
	const text = JSON.stringify([profile, ...run.records("usage_summary")]);
	assert.doesNotMatch(
		text,
		/Synthetic Reader|synthetic-reader|example\.invalid|Testland|Prefers not/,
	);
});

test("account_profile is saved whole or not at all, so good values are never blanked", async () => {
	const gone: Site = () => ({ body: "x", status: 404 });
	const redesigned: Site = () => ({ body: "<html>redesigned</html>" });
	const cases: [Site, string][] = [
		[redesigned, "source_unreadable"],
		[gone, "source_unreadable"],
		[() => ({ body: "x", status: 500 }), "collection_interrupted"],
		[() => CHALLENGE, "bot_challenge"],
		[signedOut, "sign_in_required"],
	];
	for (const [page, reason] of cases) {
		for (const pages of [{ settings: page }, { profile: page }]) {
			const run = await readGoodreads(PROFILE, { pages });
			assert.deepEqual(run.skipped, [["account_profile", reason]]);
			assert.deepEqual(run.records("account_profile"), []);
			assert.deepEqual(run.coverage, {});
		}
	}
});

// ─── Requests: challenges, retries and pace ──────────────────────────────

test("a challenge opens the page once, then the request goes through", async () => {
	// Goodreads also answers a challenge with an empty page and HTTP 200.
	for (const answer of [CHALLENGE, { body: "" }]) {
		const run = await readGoodreads(PROFILE, challengedOnce(answer));
		assert.deepEqual(run.skipped, []);
		assert.deepEqual(run.visits, [`${ORIGIN}/review/list`]);
		assert.equal(run.paths.filter((p) => p === "/review/list").length, 2);
		// It is not a request to slow down.
		assert.equal(run.http.governor.snapshot()?.lastBackoff, null);
	}
});

test("a challenge that stays stops its streams after one page load", async () => {
	const run = await readGoodreads(
		{ books: {}, shelves: {} },
		{ pages: { library: () => CHALLENGE } },
	);
	assert.deepEqual(run.skipped, [["books", "bot_challenge"]]);
	assert.match(run.skips[0]?.message ?? "", /verification check/);
	assert.equal(run.records("shelves").length, 6);
	assert.equal(run.paths.length, 3);
	assert.equal(run.visits.length, 2);
});

test("a challenge page that does not load stops as what went wrong", async () => {
	for (const [status, reason, message] of [
		[429, "rate_limited", /HTTP 429/],
		[null, "collection_interrupted", /could not be reached/],
	] as const) {
		const visits: string[] = [];
		const skips: { message: string; reason: string }[] = [];
		await collect(
			{
				emit: async (sent: { type: string }) => {
					if (sent.type === "SKIP_RESULT") skips.push(sent as never);
				},
				emitRecord: async () => undefined,
				page: {
					evaluate: async () => ({
						body: "",
						kind: "response",
						retryAfter: null,
						status: 202,
						url: ORIGIN,
						waf: "challenge",
					}),
					goto: async (url: string) => {
						visits.push(url);
						if (status === null) throw new Error("connection reset");
						return { headers: () => ({}), status: () => status };
					},
				},
				reportStreamFailure: async () => undefined,
				requested: new Map([["books", { name: "books" }]]),
			} as never,
			createGoodreadsHttp({
				retrySleep: () => undefined,
				sleep: () => undefined,
			}),
		);
		assert.equal(visits.length, 3, "the page load is retried");
		assert.equal(skips[0]?.reason, reason);
		assert.match(skips[0]?.message ?? "", message);
	}
});

test("an error that passes is retried", async () => {
	const run = await readGoodreads(PROFILE, {
		pages: {
			profile: (path, call) =>
				call === 0 ? { body: "busy", status: 503 } : PAGE.profile(path, call),
		},
	});
	assert.deepEqual(run.skipped, []);
	assert.equal(run.retries.length, 1);
});

test("Retry-After is honoured, and the pace slows after it", async () => {
	const slowDown = (retryAfter: string) => ({
		body: "slow down",
		headers: { "retry-after": retryAfter },
		status: 429,
	});
	const once = await readGoodreads(
		{ books: {} },
		{
			pages: {
				library: (path, call) =>
					parameter(path, "page") === "1" && call === 0
						? slowDown("20")
						: PAGE.library(path, call),
			},
		},
	);
	assert.deepEqual(once.skipped, []);
	assert.deepEqual(once.retries, [20_000]);
	assert.equal(once.http.governor.snapshot()?.lastBackoff?.reason, "throttle");

	// A wait too long to sit out ends the stream at once.
	const anHour = await readGoodreads(
		{ books: {} },
		{ pages: { library: () => slowDown("3600") } },
	);
	assert.deepEqual(anHour.skipped, [["books", "rate_limited"]]);
	assert.deepEqual(anHour.retries, []);
});

test("a wait too long for one request does not stop the next one's retry", async () => {
	const http = createGoodreadsHttp({
		retrySleep: () => undefined,
		sleep: () => undefined,
	});
	const refused = await governed(http, async () => ({
		retryAfter: "3600",
		status: 503,
	}));
	assert.deepEqual(refused, { ok: false, rateLimited: false, status: 503 });
	let attempts = 0;
	const next = await governed(http, async () => {
		attempts += 1;
		if (attempts === 1) throw new Error("connection reset");
		return { retryAfter: null, status: 200 };
	});
	assert.equal(next.ok, true);
});

test("every request waits its turn, and the pace never passes the profile's limit", async () => {
	const run = await readGoodreads(ALL_STREAMS);
	assert.equal(
		run.paces.length,
		run.paths.length + run.operations.length + run.visits.length,
	);
	assert.equal(run.paces[0], GOODREADS_PACING_INITIAL_INTERVAL_MS);
	const rate = run.messages.find((m) => "collection_rate" in m) as
		| { collection_rate: { current_interval_ms: number } }
		| undefined;
	assert.equal(
		rate?.collection_rate.current_interval_ms,
		run.http.governor.snapshot()?.intervalMs,
	);

	let nowMs = 0;
	const paces: number[] = [];
	const http = createGoodreadsHttp({
		now: () => nowMs,
		sleep: (ms) => {
			paces.push(ms);
			nowMs += ms;
		},
	});
	for (let i = 0; i < 300; i += 1) {
		await governed(http, async () => ({ retryAfter: null, status: 200 }));
	}
	const limit = goodreadsPacingProfile().pacingMinIntervalMs;
	assert.equal(Math.min(...paces), limit);
	assert.equal(paces.at(-1), limit);
});

// ─── Is the browser signed in? ───────────────────────────────────────────

const OWN_LIST = `${ORIGIN}/review/list/${USER_ID}-synthetic-reader`;
const SIGN_IN = `${ORIGIN}/user/sign_in?returnurl=%2Freview%2Flist`;

/** A page whose own fetch of /review/list gets `answer`, or fails on null. */
const probePage = (answer: Partial<Answer> | null, origin = ORIGIN) => ({
	evaluate: ((fn: (arg: unknown) => unknown, arg: unknown) =>
		inPage(
			{
				fetch: async () => {
					if (answer === null) throw new TypeError("fetch failed");
					return {
						headers: new Headers(answer.headers),
						status: answer.status ?? 200,
						text: async () =>
							answer.body ?? '<a href="/user/sign_out">Sign out</a>',
						url: answer.url ?? OWN_LIST,
					};
				},
				origin,
			},
			() => fn(arg),
		)) as never,
});

test("the page probe says signed in only on proof", async () => {
	const probe = (answer: Partial<Answer> | null, origin?: string) =>
		probeGoodreadsPage(probePage(answer, origin));
	assert.equal(await probe({}), true);
	// Not redirected, but the page has a sign-out link.
	assert.equal(await probe({ url: `${ORIGIN}/review/list` }), true);
	assert.equal(await probe({ url: SIGN_IN }), false);
	// A challenge can answer at the member's own address.
	assert.equal(await probe(CHALLENGE), false);
	assert.equal(await probe({ body: "" }), false);
	assert.equal(
		await probe({ headers: { "x-amzn-waf-action": "challenge" } }),
		false,
	);
	assert.equal(await probe(null), false);
	assert.equal(await probe({}, "https://www.example.test"), false);
	// A page that never answers does not hold the run.
	const hung = { evaluate: (() => new Promise(() => {})) as never };
	assert.equal(await probeGoodreadsPage(hung, 20), false);
});

test("the session probe reads the redirect, and asks the page when that is unclear", async () => {
	const probe = (
		direct: { location?: string; status: number } | null,
		inThePage: Partial<Answer> | null,
	) => {
		const response = {
			dispose: async () => undefined,
			headers: () => ({ location: direct?.location }),
			status: () => direct?.status,
			url: () => `${ORIGIN}/review/list`,
		};
		return probeGoodreadsSession({
			...probePage(inThePage),
			context: () => ({
				request: {
					get: async () => {
						if (direct === null) throw new Error("socket hang up");
						return response;
					},
				},
			}),
		} as never);
	};
	// A redirect is final: the page would say the opposite here.
	assert.equal(await probe({ location: OWN_LIST, status: 302 }, null), true);
	assert.equal(await probe({ location: SIGN_IN, status: 302 }, {}), false);
	assert.equal(await probe({ status: 202 }, {}), true);
	assert.equal(await probe(null, {}), true);
	assert.equal(await probe(null, null), false);
});
