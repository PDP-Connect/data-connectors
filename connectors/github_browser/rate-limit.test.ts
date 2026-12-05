// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { githubLink } from "./api-link-fixture.ts";
import { collectGitHubBrowser } from "./collector.ts";
import {
	MAX_TOTAL_RATE_LIMIT_WAIT_MS,
	RATE_LIMIT_RESET_MARGIN_MS,
	SECONDARY_RATE_LIMIT_WAIT_MS,
	createRateLimitPacer,
	type RateLimitObservation,
} from "./rate-limit.ts";
import type { BrowserServices } from "./types.ts";

const START_MS = Date.parse("2026-01-01T00:00:00Z");
const SEARCH_URL = "https://api.github.com/search/issues?q=a&page=1";

function fakeClock() {
	const clock = { ms: START_MS, sleeps: [] as number[] };
	return {
		clock,
		now: () => new Date(clock.ms),
		sleep: async (ms: number) => {
			clock.sleeps.push(ms);
			clock.ms += ms;
		},
	};
}

const limit = (remaining: number, resetInSeconds: number): RateLimitObservation => ({
	remaining,
	resetEpochSeconds: START_MS / 1000 + resetInSeconds,
	retryAfterSeconds: null,
});

function httpError(status: number, rateLimit?: RateLimitObservation) {
	return Object.assign(new Error(`github_browser_http_${status}`), rateLimit === undefined ? {} : { rateLimit });
}

test("a burst of ten search calls goes out without a sleep and the eleventh waits for the reset", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	const request = async () => {
		sent += 1;
		return { status: 200, rateLimit: limit(10 - sent, 50) };
	};
	for (let i = 0; i < 10; i += 1) await pacer.send(SEARCH_URL, request);
	assert.equal(sent, 10);
	assert.deepEqual(clock.sleeps, []);
	await pacer.send(SEARCH_URL, request);
	assert.equal(sent, 11);
	assert.deepEqual(clock.sleeps, [50_000 + RATE_LIMIT_RESET_MARGIN_MS]);
});

test("search and core limits are tracked apart", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	await pacer.send(SEARCH_URL, async () => ({ status: 200, rateLimit: limit(0, 40) }));
	await pacer.send("https://api.github.com/users/sample-user/events/public", async () => ({ status: 200 }));
	assert.deepEqual(clock.sleeps, []);
});

test("a rate-limited 403 waits for the reset once, retries once, then reports the original failure", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	await assert.rejects(
		pacer.send(SEARCH_URL, async () => {
			sent += 1;
			throw httpError(403, limit(0, 30));
		}),
		/^Error: github_browser_http_403$/u,
	);
	assert.equal(sent, 2);
	assert.deepEqual(clock.sleeps, [30_000 + RATE_LIMIT_RESET_MARGIN_MS]);
});

test("a 429 that clears after the wait returns the retried response", async () => {
	const { now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	const result = await pacer.send(SEARCH_URL, async () => {
		sent += 1;
		if (sent === 1) return { status: 429, rateLimit: limit(0, 5) };
		return { status: 200 };
	});
	assert.equal(result.status, 200);
	assert.equal(sent, 2);
});

test("a 403 without rate-limit headers is not waited on or retried", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	await assert.rejects(pacer.send(SEARCH_URL, async () => { sent += 1; throw httpError(403); }), /http_403/u);
	assert.equal(sent, 1);
	assert.deepEqual(clock.sleeps, []);
});

test("a 403 that still has allowance left is not a rate limit", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	await assert.rejects(pacer.send(SEARCH_URL, async () => { sent += 1; throw httpError(403, limit(7, 30)); }), /http_403/u);
	assert.equal(sent, 1);
	assert.deepEqual(clock.sleeps, []);
});

test("a wait beyond the total bound is skipped and the typed failure is reported", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	const hourAway = MAX_TOTAL_RATE_LIMIT_WAIT_MS / 1000 + 1;
	let sent = 0;
	await assert.rejects(pacer.send(SEARCH_URL, async () => { sent += 1; throw httpError(403, limit(0, hourAway)); }), /http_403/u);
	assert.equal(sent, 1);
	assert.deepEqual(clock.sleeps, []);
});

test("waits share one total bound", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep, maxTotalWaitMs: 70_000 });
	const exhausted = async () => ({
		status: 200,
		rateLimit: { remaining: 0, resetEpochSeconds: clock.ms / 1000 + 40, retryAfterSeconds: null },
	});
	await pacer.send(SEARCH_URL, exhausted);
	await pacer.send(SEARCH_URL, exhausted); // waits 41 s, learns a window 40 s away again
	await pacer.send(SEARCH_URL, exhausted); // 41 s more would pass 70 s: send anyway
	assert.deepEqual(clock.sleeps, [40_000 + RATE_LIMIT_RESET_MARGIN_MS]);
});

test("a retry-after header sets the wait when the reset header is absent", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	await pacer.send(SEARCH_URL, async () => {
		sent += 1;
		return sent === 1
			? { status: 429, rateLimit: { remaining: null, resetEpochSeconds: null, retryAfterSeconds: 12 } }
			: { status: 200 };
	});
	assert.deepEqual(clock.sleeps, [12_000]);
});

test("a secondary limit's retry-after wins over an unspent reset header", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	await pacer.send(SEARCH_URL, async () => {
		sent += 1;
		if (sent === 1) throw httpError(403, { remaining: 7, resetEpochSeconds: START_MS / 1000 + 50, retryAfterSeconds: 9 });
		return { status: 200 };
	});
	assert.equal(sent, 2);
	assert.deepEqual(clock.sleeps, [9_000]);
});

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`./__fixtures__/synthetic/${name}`, import.meta.url), "utf8"));

test("history walks its search pages on the rate-limit headers with no fixed sleep", async () => {
	const source = (await fixture("history-issue.json")).items[0];
	const { clock, now, sleep } = fakeClock();
	const requests: Array<{ at: number; page: number; type: string }> = [];
	const state: Record<string, unknown> = {};
	const records: unknown[] = [];
	const pagesOf = { issue: 5, pr: 6 };
	const services: BrowserServices = {
		openPage: async (url) => ({ requestedUrl: url, currentUrl: url, html: '<meta name="user-login" content="sample-user">' }),
		fetchPublicJson: async (url) => {
			const page = Number(new URL(url).searchParams.get("page"));
			const type = url.includes("type%3Apr") ? "pr" : "issue";
			// Ten search calls per window, which closes sixty seconds after the first.
			const windowEnd = START_MS / 1000 + 60;
			const used = requests.length + 1;
			requests.push({ at: clock.ms - START_MS, page, type });
			const last = pagesOf[type];
			return {
				requestedUrl: url, responseUrl: url, status: 200,
				link: githubLink(url, last),
				rateLimit: { remaining: Math.max(0, 10 - used), resetEpochSeconds: windowEnd, retryAfterSeconds: null },
				data: { total_count: last * 100, incomplete_results: false,
					items: Array.from({ length: 100 }, (_, i) => ({ ...source, id: (type === "pr" ? 100_000 : 0) + page * 1000 + i, number: page * 1000 + i, ...(type === "pr" ? { draft: false, pull_request: { merged_at: null } } : {}) })) },
			};
		},
		now, sleep,
	};
	await collectGitHubBrowser({
		emit: async () => {}, emitRecord: async (_s, data) => { records.push(data); },
		progress: async () => {}, requested: new Set(["history"]), state,
	}, services);
	assert.equal(requests.length, 11);
	assert.deepEqual(clock.sleeps, [60_000 + RATE_LIMIT_RESET_MARGIN_MS]);
	assert.deepEqual(requests.slice(0, 10).map((request) => request.at), Array(10).fill(0));
	assert.equal(requests[10]?.at, 60_000 + RATE_LIMIT_RESET_MARGIN_MS);
	assert.equal(records.length, 1);
});

test("a slower response from the same window does not hide an exhausted allowance", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	const core = "https://api.github.com/users/sample-user/events/public";
	let releaseA: (value: { status: number; rateLimit: RateLimitObservation }) => void = () => {};
	const slowA = pacer.send(core, () => new Promise<{ status: number; rateLimit: RateLimitObservation }>((resolve) => (releaseA = resolve)));
	await pacer.send(core, async () => ({ status: 200, rateLimit: limit(0, 30) }));
	releaseA({ status: 200, rateLimit: limit(1, 30) });
	await slowA;
	await pacer.send(core, async () => ({ status: 200, rateLimit: limit(59, 3630) }));
	assert.deepEqual(clock.sleeps, [30_000 + RATE_LIMIT_RESET_MARGIN_MS]);
});

test("a response from an older window does not replace a newer one", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	const core = "https://api.github.com/users/sample-user/events/public";
	let releaseA: (value: { status: number; rateLimit: RateLimitObservation }) => void = () => {};
	const slowA = pacer.send(core, () => new Promise<{ status: number; rateLimit: RateLimitObservation }>((resolve) => (releaseA = resolve)));
	await pacer.send(core, async () => ({ status: 200, rateLimit: limit(0, 40) }));
	releaseA({ status: 200, rateLimit: limit(5, 20) });
	await slowA;
	await pacer.send(core, async () => ({ status: 200, rateLimit: limit(59, 3640) }));
	assert.deepEqual(clock.sleeps, [40_000 + RATE_LIMIT_RESET_MARGIN_MS]);
});

test("a newer exhausted window observed during a wait survives the waiter waking", async () => {
	const clock = { ms: START_MS, sleeps: [] as number[] };
	let releaseSleep: () => void = () => {};
	let holdNext = true;
	const pacer = createRateLimitPacer({
		now: () => new Date(clock.ms),
		sleep: (ms: number) => {
			clock.sleeps.push(ms);
			if (!holdNext) {
				clock.ms += ms;
				return Promise.resolve();
			}
			holdNext = false;
			return new Promise<void>((resolve) => {
				releaseSleep = () => {
					clock.ms += ms;
					resolve();
				};
			});
		},
	});
	const core = "https://api.github.com/users/sample-user/events/public";
	let releaseB: (value: { status: number; rateLimit: RateLimitObservation }) => void = () => {};
	const inFlightB = pacer.send(core, () => new Promise<{ status: number; rateLimit: RateLimitObservation }>((resolve) => (releaseB = resolve)));
	await pacer.send(core, async () => ({ status: 200, rateLimit: limit(0, 30) }));
	let waiterSentAt: number | undefined;
	const waiter = pacer.send(core, async () => {
		waiterSentAt = clock.ms;
		return { status: 200, rateLimit: limit(59, 3690) };
	});
	releaseB({ status: 200, rateLimit: limit(0, 90) });
	await inFlightB;
	releaseSleep();
	await waiter;
	assert.deepEqual(clock.sleeps, [30_000 + RATE_LIMIT_RESET_MARGIN_MS, 60_000]);
	assert.equal(waiterSentAt, START_MS + 90_000 + RATE_LIMIT_RESET_MARGIN_MS);
});

test("a waiter whose own window is still current clears it and sends after the reset", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	const core = "https://api.github.com/users/sample-user/events/public";
	await pacer.send(core, async () => ({ status: 200, rateLimit: limit(0, 30) }));
	let sentAt: number | undefined;
	await pacer.send(core, async () => {
		sentAt = clock.ms;
		return { status: 200, rateLimit: limit(59, 3630) };
	});
	assert.deepEqual(clock.sleeps, [30_000 + RATE_LIMIT_RESET_MARGIN_MS]);
	assert.equal(sentAt, START_MS + 30_000 + RATE_LIMIT_RESET_MARGIN_MS);
});

test("a refusal from an older window retries only after the newer stored window resets", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	const core = "https://api.github.com/users/sample-user/events/public";
	let releaseNewer: (value: { status: number; rateLimit: RateLimitObservation }) => void = () => {};
	const newer = pacer.send(core, () => new Promise<{ status: number; rateLimit: RateLimitObservation }>((resolve) => (releaseNewer = resolve)));
	let sent = 0;
	let retrySentAt: number | undefined;
	const refusedThenOk = pacer.send(core, async () => {
		sent += 1;
		if (sent === 1) {
			releaseNewer({ status: 200, rateLimit: limit(0, 90) });
			await newer;
			throw httpError(403, limit(0, 30));
		}
		retrySentAt = clock.ms;
		return { status: 200, rateLimit: limit(59, 3690) };
	});
	await refusedThenOk;
	assert.equal(sent, 2);
	assert.deepEqual(clock.sleeps, [30_000 + RATE_LIMIT_RESET_MARGIN_MS, 60_000]);
	assert.equal(retrySentAt, START_MS + 90_000 + RATE_LIMIT_RESET_MARGIN_MS);
});

test("a retry-after cooldown holds the other lanes' next requests, not only the refused one", async () => {
	const { clock, now } = fakeClock();
	const sleeps: number[] = [];
	let wake = () => {};
	const gate = new Promise<void>((resolve) => { wake = resolve; });
	const sleep = async (ms: number) => {
		sleeps.push(ms);
		const target = clock.ms + ms;
		await gate;
		clock.ms = Math.max(clock.ms, target);
	};
	const pacer = createRateLimitPacer({ now, sleep });
	const refusal = httpError(403, { remaining: 20, resetEpochSeconds: null, retryAfterSeconds: 30 });
	const sentAt: Array<{ lane: string; at: number }> = [];
	let laneAFirst = true;
	const laneA = pacer.send(SEARCH_URL, async () => {
		sentAt.push({ lane: "a", at: clock.ms - START_MS });
		if (laneAFirst) { laneAFirst = false; throw refusal; }
		return { status: 200 };
	});
	await new Promise((resolve) => setImmediate(resolve));
	// Lane A is now sleeping out the cooldown; lane B asks to send meanwhile.
	const laneB = pacer.send(SEARCH_URL, async () => {
		sentAt.push({ lane: "b", at: clock.ms - START_MS });
		return { status: 200 };
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(sentAt.map((sent) => sent.lane), ["a"], "lane B waits for the cooldown");
	wake();
	await Promise.all([laneA, laneB]);
	assert.equal(sentAt.find((sent) => sent.lane === "b")?.at, 30_000);
	assert.equal(sentAt.find((sent) => sent.lane === "a" && sent.at > 0)?.at, 30_000);
});

// Scrubbed from live search refusals: a secondary limit sends 403 with allowance
// left in an unspent window and no retry-after; only the body names the limit.
const secondary = (remaining: number): RateLimitObservation => ({ ...limit(remaining, 30), secondary: true });

test("a secondary-limit 403 with allowance left waits one minute and retries once", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	const result = await pacer.send(SEARCH_URL, async () => {
		sent += 1;
		if (sent === 1) throw httpError(403, secondary(7));
		return { status: 200, rateLimit: limit(6, 90) };
	});
	assert.equal(result.status, 200);
	assert.equal(sent, 2);
	assert.equal(SECONDARY_RATE_LIMIT_WAIT_MS, 60_000);
	assert.deepEqual(clock.sleeps, [SECONDARY_RATE_LIMIT_WAIT_MS]);
});

test("a secondary limit that persists after the wait reports the refusal", async () => {
	const { clock, now, sleep } = fakeClock();
	const pacer = createRateLimitPacer({ now, sleep });
	let sent = 0;
	await assert.rejects(pacer.send(SEARCH_URL, async () => { sent += 1; throw httpError(403, secondary(7)); }), /http_403/u);
	assert.equal(sent, 2);
	assert.deepEqual(clock.sleeps, [SECONDARY_RATE_LIMIT_WAIT_MS]);
});

for (const persistent of [false, true]) {
	test(`history ${persistent ? "reports a persisting secondary limit as rate limiting" : "completes after a secondary limit clears"}`, async () => {
		const source = (await fixture("history-issue.json")).items[0];
		const { clock, now, sleep } = fakeClock();
		const reports: Array<{ message: string; diagnostics: unknown }> = [];
		const messages: string[] = [];
		const records: unknown[] = [];
		let refused = 0;
		const services: BrowserServices = {
			openPage: async (url) => ({ requestedUrl: url, currentUrl: url, html: '<meta name="user-login" content="sample-user">' }),
			fetchPublicJson: async (url) => {
				const page = Number(new URL(url).searchParams.get("page"));
				const type = url.includes("type%3Apr") ? "pr" : "issue";
				if (type === "pr" && page === 2 && (persistent || refused === 0)) {
					refused += 1;
					throw Object.assign(new Error("github_browser_http_403"), { status: 403, rateLimit: secondary(7) });
				}
				const last = type === "pr" ? 3 : 1;
				return {
					requestedUrl: url, responseUrl: url, status: 200, link: githubLink(url, last),
					rateLimit: limit(8, 30),
					data: { total_count: last * 100, incomplete_results: false,
						items: Array.from({ length: 100 }, (_, i) => ({ ...source, id: (type === "pr" ? 100_000 : 0) + page * 1000 + i, number: page * 1000 + i, ...(type === "pr" ? { draft: false, pull_request: { merged_at: null } } : {}) })) },
				};
			},
			now, sleep,
		};
		await collectGitHubBrowser({
			emit: async (message) => { messages.push(message.type); },
			emitRecord: async (_s, data) => { records.push(data); },
			reportStreamFailure: async (_stream, message, options) => { reports.push({ message, diagnostics: options?.diagnostics }); },
			progress: async () => {}, requested: new Set(["history"]), state: {},
		}, services);
		assert.deepEqual(clock.sleeps, [SECONDARY_RATE_LIMIT_WAIT_MS]);
		if (persistent) {
			assert.equal(refused, 2);
			assert.deepEqual(records, []);
			assert.equal(reports.length, 1);
			assert.equal(reports[0]?.message, "GitHub requests for this stream failed: http_rate_limited.");
			assert.equal((reports[0]?.diagnostics as { source_error?: string }).source_error, "http_403");
		} else {
			assert.equal(refused, 1);
			assert.equal(records.length, 1);
			assert.deepEqual(reports, []);
			assert.deepEqual(messages, ["STATE", "DETAIL_COVERAGE"]);
		}
	});
}
