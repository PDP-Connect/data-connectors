// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { collectGitHubBrowser } from "./collector.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { BrowserServices } from "./types.ts";

const ALL = ["profile", "repositories", "starred", "events", "contributions", "history"];
const fixtureModule = "../../scripts/pageshim/fixtures/github_browser.mjs";
const { resolveFixture } = await import(fixtureModule);

const owner = '<meta name="user-login" content="sample-user"><span class="p-nickname">sample-user</span>';
const streamOf = (message: EmittedMessage): string => (message as { stream?: string }).stream ?? "";
const isHomepage = (url: string) => url === "https://github.com/";
const isHistory = (url: string) => url.includes("/search/issues");
const timeout = (ms: number, what: string) =>
	new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms));

interface Harness {
	log: string[];
	messages: EmittedMessage[];
	records: string[];
	run: Promise<void>;
	release: () => void;
	historyStarted: Promise<void>;
	eventsStarted: Promise<void>;
}

/** Browser pages stay pending until `release()`; API calls answer from the fixtures. */
function start(overrides: {
	emit?: (message: EmittedMessage) => Promise<void>;
	failHistorySearch?: boolean;
	apiFromHost?: boolean;
} = {}): Harness {
	const log: string[] = [];
	const messages: EmittedMessage[] = [];
	const records: string[] = [];
	let release = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let markStarted = () => {};
	const historyStarted = new Promise<void>((resolve) => { markStarted = resolve; });
	let markEventsStarted = () => {};
	const eventsStarted = new Promise<void>((resolve) => { markEventsStarted = resolve; });
	const services: BrowserServices = {
		apiFromHost: overrides.apiFromHost ?? true,
		openPage: async (url) => {
			if (isHomepage(url)) return { requestedUrl: url, currentUrl: url, html: owner };
			log.push(`page:${url}`);
			await gate;
			return { requestedUrl: url, currentUrl: url, html: resolveFixture(url).body };
		},
		fetchPublicJson: async (url) => {
			if (url.includes("/events/public")) { log.push("events:request"); markEventsStarted(); }
			if (isHistory(url)) {
				log.push("history:request");
				markStarted();
				if (overrides.failHistorySearch) {
					return { requestedUrl: url, responseUrl: url, status: 503, link: null, data: {} };
				}
			}
			const response = resolveFixture(url);
			return { requestedUrl: url, responseUrl: url, status: response.status,
				link: response.headers?.Link ?? null, data: JSON.parse(response.body) };
		},
		now: () => new Date(),
		sleep: async () => {},
	};
	const run = collectGitHubBrowser({
		requested: new Set(ALL), state: {}, progress: async () => {},
		emit: async (message) => {
			await overrides.emit?.(message);
			messages.push(message);
			log.push(`emit:${message.type}:${streamOf(message)}`);
		},
		emitRecord: async (stream) => { records.push(stream); log.push(`record:${stream}`); },
	}, services);
	return { log, messages, records, run, release, historyStarted, eventsStarted };
}

test("events starts while the browser streams are still loading pages", async () => {
	const harness = start();
	setTimeout(harness.release, 1_500).unref();
	await Promise.race([harness.eventsStarted, timeout(1_000, "events waited for the browser streams")]);
	assert.equal(harness.records.includes("profile"), false, "no browser stream has finished yet");
	harness.release();
	await harness.run;
});

test("history starts while the browser streams are still loading pages", async () => {
	const harness = start();
	// A regression must fail this test, not hang it behind the closed gate.
	setTimeout(harness.release, 1_500).unref();
	await Promise.race([harness.historyStarted, timeout(1_000, "history waited for the browser streams")]);
	assert.ok(harness.log.some((line) => line.startsWith("page:")), "a browser stream is waiting on its page");
	assert.equal(harness.records.includes("profile"), false, "no browser stream has finished yet");
	harness.release();
	await harness.run;
	assert.deepEqual([...harness.records].sort(), [...ALL].sort());
});

test("each stream still emits its record before its checkpoint and coverage, whatever the interleaving", async () => {
	const harness = start();
	setTimeout(harness.release, 1_500).unref();
	await Promise.race([harness.historyStarted, timeout(1_000, "history waited for the browser streams")]);
	harness.release();
	await harness.run;
	for (const stream of ALL) {
		const record = harness.log.indexOf(`record:${stream}`);
		const state = harness.log.indexOf(`emit:STATE:${stream}`);
		assert.ok(record >= 0 && state > record, `${stream}: record then STATE`);
		if (stream !== "profile") assert.ok(harness.log.indexOf(`emit:DETAIL_COVERAGE:${stream}`) > state, `${stream}: coverage after STATE`);
	}
	assert.equal(harness.messages.filter((message) => message.type === "SKIP_RESULT").length, 0);
	assert.equal(harness.messages.filter((message) => message.type === "STATE" && streamOf(message) === "history").length, 1);
});

test("a failed history search sends no history checkpoint while the other lanes finish", async () => {
	const harness = start({ failHistorySearch: true });
	setTimeout(harness.release, 1_500).unref();
	try {
		await Promise.race([harness.historyStarted, timeout(1_000, "history never requested a page")]);
	} finally {
		harness.release();
	}
	await harness.run;
	assert.ok(harness.log.includes("history:request"));
	assert.equal(harness.log.includes("emit:STATE:history"), false);
	for (const stream of ALL.filter((stream) => stream !== "history")) {
		assert.ok(harness.log.includes(`emit:STATE:${stream}`), `${stream} did not finish`);
	}
});

test("a publication failure in a browser stream lets history finish before collection rejects", async () => {
	let failed = false;
	const harness = start({
		emit: async (message) => {
			if (message.type === "DETAIL_COVERAGE" && streamOf(message) === "repositories") {
				failed = true;
				throw new Error("sink closed");
			}
		},
	});
	setTimeout(harness.release, 1_500).unref();
	await Promise.race([harness.historyStarted, timeout(1_000, "history waited for the browser streams")]);
	harness.release();
	await assert.rejects(harness.run, (error: { failure?: { cause: string } }) => error.failure?.cause === "message_emit_failed");
	assert.equal(failed, true);
	assert.ok(harness.log.includes("emit:STATE:history"), "history settled before the run reported failure");
	assert.ok(harness.log.includes("emit:STATE:events"), "events settled before the run reported failure");
	const settled = harness.log.length;
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(harness.log.length, settled, "nothing is emitted after collection rejects");
});

test("when API calls go through the page, events and history wait for the browser streams", async () => {
	const harness = start({ apiFromHost: false });
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(harness.log.some((line) => line === "history:request"), false, "history sent a call while the page was busy");
	assert.equal(harness.log.some((line) => line === "events:request"), false, "events sent a call while the page was busy");
	harness.release();
	await harness.run;
	const firstApi = harness.log.findIndex((line) => line === "history:request");
	const lastPage = harness.log.reduce((last, line, index) => (line.startsWith("page:") ? index : last), -1);
	assert.ok(firstApi > lastPage, "every browser page was read before the first history call");
	assert.deepEqual([...harness.records].sort(), [...ALL].sort());
});

test("streams publish in one fixed order however the lanes finish, the same order as the sequential layout", async () => {
	const order = (messages: EmittedMessage[]) => messages
		.filter((message) => message.type === "STATE" || message.type === "DETAIL_COVERAGE" || message.type === "SKIP_RESULT")
		.map((message) => `${message.type}:${streamOf(message)}`);
	// The API lanes finish their reads while every browser page is still pending.
	const parallel = start();
	await Promise.race([Promise.all([parallel.historyStarted, parallel.eventsStarted]), timeout(1_000, "API lanes did not start")]);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(parallel.messages.length, 0, "no stream publishes before the streams ahead of it");
	parallel.release();
	await parallel.run;
	const sequential = start({ apiFromHost: false });
	sequential.release();
	await sequential.run;
	assert.deepEqual(order(parallel.messages), order(sequential.messages));
	assert.deepEqual(
		[...new Set(order(parallel.messages).map((entry) => entry.split(":")[1]))],
		["profile", "repositories", "starred", "contributions", "events", "history"],
	);
});
