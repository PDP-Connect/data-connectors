// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { openContributionPage } from "./index.ts";
import { collectGitHubBrowser } from "./collector.ts";
import { parseContributionHtml } from "./parsers.ts";

function delayedPage(readyHtml: string) {
	let html = "<main>Loading contribution calendar</main>";
	let currentUrl = "";
	const calls: string[] = [];
	const page = {
		goto: async (url: string, options: { waitUntil: string }) => {
			assert.equal(options.waitUntil, "domcontentloaded");
			currentUrl = url;
			calls.push("goto");
		},
		evaluate: async () => currentUrl,
		waitForFunction: async (
			predicate: unknown,
			argument: { minimumDays: number; selector: string },
			options: { timeout: number },
		) => {
			assert.equal(typeof predicate, "function");
			assert.deepEqual(argument, {
				minimumDays: 365,
				selector: "td.ContributionCalendar-day[data-date], rect.day[data-date]",
			});
			assert.equal(options.timeout, 8_000);
			calls.push("waitForCalendar");
			await new Promise((resolve) => setTimeout(resolve, 5));
			html = readyHtml;
			return { dispose: async () => calls.push("dispose") };
		},
		content: async () => {
			calls.push("content");
			return html;
		},
	};
	return { calls, page };
}

test("contribution page waits for late calendar cells before reading HTML", async () => {
	const readyHtml =
		'<h2 class="f4 text-normal mb-2">1 contribution</h2><td class="ContributionCalendar-day" data-date="2026-01-01" data-count="1"></td>';
	const fixture = delayedPage(readyHtml);
	const html = await openContributionPage(
		fixture.page as never,
		"https://github.com/sample-user",
	);

	assert.equal(html.html, readyHtml);
	assert.equal(html.requestedUrl, "https://github.com/sample-user");
	assert.equal(html.currentUrl, html.requestedUrl);
	assert.deepEqual(fixture.calls, [
		"goto",
		"waitForCalendar",
		"dispose",
		"content",
	]);
});

test("contribution wait timeout returns HTML for the collector to reject as incomplete", async () => {
	const partialHtml = "<main>Calendar did not render</main>";
	const calls: string[] = [];
	let currentUrl = "";
	const page = {
		goto: async (url: string) => {
			currentUrl = url;
			calls.push("goto");
		},
		evaluate: async () => currentUrl,
		waitForFunction: async () => {
			calls.push("waitForCalendar");
			throw new Error("timeout");
		},
		content: async () => {
			calls.push("content");
			return partialHtml;
		},
	};

	const html = await openContributionPage(
		page as never,
		"https://github.com/sample-user",
	);

	assert.equal(html.html, partialHtml);
	assert.deepEqual(calls, ["goto", "waitForCalendar", "content"]);
});

function contributionReadinessFixtures(): readonly [string, string, boolean][] {
	const cells = Array.from({ length: 365 }, (_, index) =>
		`<td class="ContributionCalendar-day" data-date="${new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10)}" data-count="0"></td>`).join("");
	const html = `<main><section class="js-yearly-contributions"><h2 id="js-contribution-activity-description">0 contributions</h2><table class="ContributionCalendar-grid"><tbody><tr>${cells}</tr></tbody></table></section></main>`;
	return [
		["fully rendered graph", html, true],
		["busy graph", html.replace("<section ", '<section aria-busy="true" '), false],
		["busy heading", html.replace("<h2 ", '<h2 aria-busy="true" '), false],
		["busy cell", html.replace("<td ", '<td aria-busy="true" '), false],
		["loading graph", html.replace('class="ContributionCalendar-grid"', 'class="ContributionCalendar-grid loading"'), false],
		["deferred graph", html.replace("</table>", '<include-fragment src="/calendar"></include-fragment></table>'), false],
	];
}

for (const [name, html, expected] of contributionReadinessFixtures()) {
	test(`contribution readiness checks retained cells: ${name}`, async () => {
		let observed: unknown;
		const page = {
			goto: async () => undefined,
			evaluate: async () => "https://github.com/sample-user",
			content: async () => html,
			waitForFunction: async (
				predicate: (argument: unknown) => unknown,
				argument: unknown,
			) => {
				const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
				Object.defineProperty(globalThis, "document", {
					configurable: true,
					value: parseHTML(html).document,
				});
				try {
					observed = predicate(argument);
				} finally {
					if (previous) Object.defineProperty(globalThis, "document", previous);
					else Reflect.deleteProperty(globalThis, "document");
				}
				return { dispose: async () => undefined };
			},
		};
		await openContributionPage(page as never, "https://github.com/sample-user");
		assert.equal(observed, expected);
	});
}

const owner = '<meta name="user-login" content="sample-user"><span class="p-nickname">sample-user</span>';
function fullContributionWindow(url: string): string {
 const from = new URL(url).searchParams.get("from") ?? "2025-01-02";
 const to = new URL(url).searchParams.get("to") ?? "2026-01-01";
 const cells: string[] = [];
 for (const date = new Date(from); date.toISOString().slice(0, 10) <= to; date.setUTCDate(date.getUTCDate() + 1)) {
  cells.push(`<td class="ContributionCalendar-day" data-date="${date.toISOString().slice(0, 10)}" data-count="0" data-level="0"></td>`);
 }
 return owner + `<section class="js-yearly-contributions"><h2 id="js-contribution-activity-description">0 contributions</h2><table class="ContributionCalendar-grid"><tbody><tr>${cells.join("")}</tr></tbody></table></section>`;
}

const pendingContributionComponents: Array<[string, (html: string) => string]> = [
 ["busy calendar", html => html.replace("<table ", '<table aria-busy="true" ')],
 ["deferred calendar", html => html.replace("</table>", '<include-fragment src="/calendar"></include-fragment></table>')],
 ["data-loading calendar", html => html.replace("<table ", '<table data-loading="true" ')],
 ["placeholder calendar", html => html.replace('class="ContributionCalendar-grid"', 'class="ContributionCalendar-grid placeholder"')],
 ["busy heading", html => html.replace("<h2 ", '<h2 aria-busy="true" ')],
 ["deferred heading", html => html.replace("</h2>", '<include-fragment></include-fragment></h2>')],
 ["ellipsis heading", html => html.replace("<h2 ", '<h2 class="AnimatedEllipsis" ')],
 ["pending second calendar", html => html + '<div class="ContributionCalendar" aria-busy="true"></div>'],
];
for (const [name, mutate] of pendingContributionComponents) {
 test(`contribution timeout retains prior snapshot despite full dates and matching totals: ${name}`, async () => {
  const prior = { fetched_at: "2020-01-01" };
  const state: Record<string, unknown> = { contributions: prior };
  const priorSnapshot = { id: "sample-user:contributions", totalContributionsLastYear: 100 };
  let snapshot: unknown = priorSnapshot;
  const messages: Array<{ type: string }> = [];
  let currentUrl = "";
  let timeouts = 0;
  const browser = {
   goto: async (url: string) => { currentUrl = url; },
   evaluate: async () => currentUrl,
   waitForFunction: async () => { timeouts += 1; throw new Error("timeout"); },
   content: async () => mutate(fullContributionWindow(currentUrl)),
  };
  await collectGitHubBrowser({
   requested: new Set(["contributions"]), state, progress: async () => {},
   emitRecord: async (_stream, record) => { snapshot = record; },
   emit: async message => { messages.push(message); },
  }, {
   openPage: async url => ({ requestedUrl: url, currentUrl: url, html: owner }),
   openContributionPage: async url => openContributionPage(browser as never, url),
   fetchPublicJson: async () => { throw new Error("Unexpected REST fallback"); },
   now: () => new Date("2026-01-01T00:00:00Z"), sleep: async () => {},
  });
  assert.equal(timeouts, 4);
  assert.equal(snapshot, priorSnapshot);
  assert.equal(state.contributions, prior);
  assert.equal(messages.some(message => ["RECORD", "STATE", "DETAIL_COVERAGE"].includes(message.type)), false);
  assert.ok(messages.some(message => message.type === "SKIP_RESULT"));
  assert.equal(parseContributionHtml(mutate(fullContributionWindow("https://github.com/sample-user"))).complete, false);
 });
}
test("ready contribution windows remain complete with loading overlay calendars and headings", async () => {
 const overlay = '<dialog><h2 id="js-contribution-activity-description" aria-busy="true">999 contributions</h2><table class="ContributionCalendar" aria-busy="true"><tr><td class="ContributionCalendar-day" data-date="2026-01-01"></td></tr><include-fragment></include-fragment></table></dialog>';
 const records: unknown[] = [];
 const messages: Array<{ type: string }> = [];
 await collectGitHubBrowser({
  requested: new Set(["contributions"]), state: {}, progress: async () => {},
  emitRecord: async (_stream, record) => { records.push(record); },
  emit: async message => { messages.push(message); },
 }, {
  openPage: async url => ({ requestedUrl: url, currentUrl: url, html: owner }),
  openContributionPage: async url => ({ requestedUrl: url, currentUrl: url, html: overlay + fullContributionWindow(url) }),
  fetchPublicJson: async () => { throw new Error("Unexpected REST fallback"); },
  now: () => new Date("2026-01-01T00:00:00Z"), sleep: async () => {},
 });
 assert.equal(records.length, 1);
 assert.ok(messages.some(message => message.type === "STATE"));
 assert.ok(messages.some(message => message.type === "DETAIL_COVERAGE"));
});

test("on the desktop runtime API calls leave from this process: cookie-less, with the rate-limit headers read", async () => {
 const { collect } = await import("./index.ts");
 const requests: Array<{ url: string; headers: Record<string, string> }> = [];
 const realFetch = globalThis.fetch;
 globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
  requests.push({ url, headers: init.headers });
  return new Response("[]", { status: 403, headers: { "x-ratelimit-remaining": "7" } });
 }) as typeof fetch;
 let pageEvaluations = 0;
 let currentUrl = "";
 const page = {
  goto: async (url: string) => { currentUrl = url; },
  waitForFunction: async () => undefined,
  evaluate: async () => { pageEvaluations += 1; return currentUrl; },
  content: async () => owner,
 };
 const messages: Array<{ type: string; diagnostics?: Record<string, unknown> }> = [];
 try {
  await collect({
   emit: async message => { messages.push(message as never); }, emitRecord: async () => {},
   browserSurface: "isolated_local",
   page: page as never, progress: async () => {}, requested: new Map([["events", {}]]) as never, state: {},
  });
 } finally { globalThis.fetch = realFetch; }
 assert.equal(requests.length, 1);
 assert.match(requests[0]!.url, /^https:\/\/api\.github\.com\/users\/[^/]+\/events\/public/u);
 assert.equal(Object.keys(requests[0]!.headers).some(name => /^(cookie|authorization)$/iu.test(name)), false);
 assert.equal(pageEvaluations, 1, "only the homepage check touched the page");
 const skip = messages.find(message => message.type === "SKIP_RESULT");
 assert.equal(skip?.diagnostics?.source_error, "http_403");
});

test("without the desktop runtime's signal, API calls go through the page and none leave from this process", async () => {
 const { collect } = await import("./index.ts");
 const hostRequests: string[] = [];
 const realFetch = globalThis.fetch;
 globalThis.fetch = (async (url: string) => {
  hostRequests.push(url);
  return new Response("[]", { status: 200 });
 }) as typeof fetch;
 const pageRequests: string[] = [];
 let currentUrl = "";
 const page = {
  goto: async (url: string) => { currentUrl = url; },
  waitForFunction: async () => undefined,
  // Answers the page-side API fetch the way a signed-in browser would.
  evaluate: async (_fn: unknown, argument?: unknown) => {
   if (typeof argument !== "string") return currentUrl;
   pageRequests.push(argument);
   return { status: 403, responseUrl: argument, link: null, data: null,
    headers: { remaining: "7", reset: null, retryAfter: null } };
  },
  content: async () => owner,
 };
 const messages: Array<{ type: string; diagnostics?: Record<string, unknown> }> = [];
 try {
  await collect({
   emit: async message => { messages.push(message as never); }, emitRecord: async () => {},
   page: page as never, progress: async () => {}, requested: new Map([["events", {}]]) as never, state: {},
  });
 } finally { globalThis.fetch = realFetch; }
 assert.deepEqual(hostRequests, [], "no call left from this process");
 assert.equal(pageRequests.length, 1);
 assert.match(pageRequests[0]!, /^https:\/\/api\.github\.com\/users\/[^/]+\/events\/public/u);
 const skip = messages.find(message => message.type === "SKIP_RESULT");
 assert.equal(skip?.diagnostics?.source_error, "http_403", "a refusal read in the page is still reported as rate limiting");
});

// Scrubbed from a live search refusal: a 403 with allowance left and no
// retry-after, whose body alone names the secondary rate limit.
const secondaryLimitBody = JSON.stringify({
 message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service).",
 documentation_url: "https://docs.github.com/free-pro-team@latest/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits",
});
const searchHeaders = { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "7", "x-ratelimit-reset": "1796241308", "x-ratelimit-resource": "search" };

for (const route of ["host", "page"] as const) {
 test(`a secondary-limit refusal read ${route === "host" ? "from this process" : "in the page"} is marked as one; other refusals are not`, async () => {
  const { fetchFromHost, fetchFromPage } = await import("./index.ts");
  const realFetch = globalThis.fetch;
  const read = async (body: string) => {
   globalThis.fetch = (async () => new Response(body, { status: 403, headers: searchHeaders })) as typeof fetch;
   try {
    const page = { evaluate: async (fn: (target: string) => unknown, target: string) => fn(target) };
    return route === "host"
     ? await fetchFromHost("https://api.github.com/search/issues?q=a&page=1")
     : await fetchFromPage(page as never, "https://api.github.com/search/issues?q=a&page=1");
   } finally { globalThis.fetch = realFetch; }
  };
  const refused = await read(secondaryLimitBody);
  assert.equal(refused.status, 403);
  assert.equal(refused.secondaryRateLimit, true);
  assert.equal(refused.headers.remaining, "7");
  assert.equal(refused.headers.retryAfter, null);
  assert.equal((await read(JSON.stringify({ message: "Resource not accessible by integration" }))).secondaryRateLimit, false);
 });
}
test("collect passes the runtime's emittedAt to the collector for record and checkpoint times", async () => {
 const { collect } = await import("./index.ts");
 const emittedAt = "2025-09-24T12:00:00.000Z";
 const realFetch = globalThis.fetch;
 globalThis.fetch = (async (url: string) => Object.defineProperty(
  new Response("[]", { status: 200, headers: { "content-type": "application/json" } }), "url", { value: url })) as typeof fetch;
 let currentUrl = "";
 const page = {
  goto: async (url: string) => { currentUrl = url; },
  waitForFunction: async () => undefined,
  evaluate: async () => currentUrl,
  content: async () => owner,
 };
 const messages: Array<{ type: string; cursor?: Record<string, unknown> }> = [];
 const records: Array<Record<string, unknown>> = [];
 try {
  await collect({
   emit: async message => { messages.push(message as never); }, emitRecord: async (_stream, data) => { records.push(data); },
   emittedAt, browserSurface: "isolated_local",
   page: page as never, progress: async () => {}, requested: new Map([["events", {}]]) as never, state: {},
  });
 } finally { globalThis.fetch = realFetch; }
 assert.deepEqual(records.map(record => record.fetchedAt), [emittedAt]);
 assert.deepEqual(messages.filter(message => message.type === "STATE").map(message => message.cursor?.fetched_at), [emittedAt]);
});
