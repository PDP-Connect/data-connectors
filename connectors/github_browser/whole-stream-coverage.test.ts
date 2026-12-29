// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { StreamCoverageObserver } from "../../packages/polyfill-connectors/src/stream-coverage.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { assertLeftOut } from "../_conformance/host-model/left-out.ts";
import { githubLink } from "./api-link-fixture.ts";
import { collectGitHubBrowser } from "./collector.ts";
import type { BrowserServices } from "./types.ts";

const ALL = ["profile", "repositories", "starred", "events", "contributions", "history"];
/** Events and contributions are moving windows: older items leave the source or the read. */
const WHOLE = ALL.filter(stream => stream !== "events" && stream !== "contributions").sort();
const LIMIT_REFUSAL = { status: 403, rateLimit: { remaining: 0, resetEpochSeconds: null, retryAfterSeconds: 3600 } };

const { resolveFixture } = await import(new URL("../../scripts/pageshim/fixtures/github_browser.mjs", import.meta.url).href);
const item = async (name: string) => {
	const parsed = JSON.parse(await readFile(new URL(`./__fixtures__/synthetic/${name}`, import.meta.url), "utf8"));
	return Array.isArray(parsed) ? parsed[0] : parsed.items[0];
};

type Api = BrowserServices["fetchPublicJson"];
const reply = (url: string, link: string | null, data: unknown) => ({ requestedUrl: url, responseUrl: url, status: 200, link, data });
const fixtureApi: Api = async url => {
	const response = resolveFixture(url);
	return reply(url, response.headers?.Link ?? null, JSON.parse(response.body));
};

/** One run, with coverage decided by the observer the runtime and PageShim use for `covered`. */
async function coverage(streams: string[], fetchPublicJson: Api = fixtureApi, openPage?: BrowserServices["openPage"]) {
	const observer = new StreamCoverageObserver(new Map(streams.map(name => [name, { name }])));
	const saved: string[] = [];
	const messages: Array<Record<string, unknown>> = [];
	const state: Record<string, unknown> = {};
	await collectGitHubBrowser({
		emit: async message => { messages.push(message as Record<string, unknown>); observer.observe(message); },
		emitRecord: async (stream, data) => {
			saved.push(stream);
			observer.observe({ type: "RECORD", stream, key: data.id, data } as { type: string });
		},
		progress: async () => {}, requested: new Set(streams), state,
	}, {
		openPage: openPage ?? (async url => ({ requestedUrl: url, currentUrl: url, html: resolveFixture(url).body })),
		fetchPublicJson, now: () => new Date(), sleep: async () => {},
	});
	const { covered, wholeStreamEvidence } = observer.finish();
	return { covered: covered.sort(), wholeStreamEvidence, messages, saved: saved.sort(), state };
}

/** Equal plain counts, which a host needs to say nothing was missed, and no proof it could delete by. */
function assertWindow(run: Awaited<ReturnType<typeof coverage>>, stream: string) {
	const [report, ...others] = run.messages.filter(message => message.type === "DETAIL_COVERAGE" && message.stream === stream);
	assert.deepEqual(others, []);
	assert.deepEqual([report?.considered, report?.covered], [1, 1]);
	assert.ok(!("whole_stream" in report!));
	assert.ok(!run.messages.some(message => message.type === "SKIP_RESULT"));
	assert.deepEqual(run.covered, []);
	assert.deepEqual(run.wholeStreamEvidence ?? {}, {});
}

test("a full read covers every stream except the moving windows", async () => {
	const run = await coverage(ALL);
	assert.deepEqual(run.saved, [...ALL].sort());
	assert.deepEqual(run.covered, WHOLE);
});

for (const pages of [1, 2, 3]) {
	test(`events that end on page ${pages} are saved and counted, with no whole-stream claim`, async () => {
		const event = await item("events.json");
		const run = await coverage(["events"], async url =>
			reply(url, githubLink(url, pages), [{ ...event, id: new URL(url).searchParams.get("page") }]));
		assert.deepEqual(run.saved, ["events"]);
		assertWindow(run, "events");
	});
}

test("contributions are saved and counted, with no whole-stream claim", async () => {
	const run = await coverage(["contributions"]);
	assert.deepEqual(run.saved, ["contributions"]);
	assertWindow(run, "contributions");
});

for (const [total, covered] of [[1000, true], [1001, false]] as const) {
	test(`history with ${total} issues is saved and ${covered ? "" : "not "}covered`, async () => {
		const issue = await item("history-issue.json");
		const run = await coverage(["history"], async url => {
			if (url.includes("type%3Apr")) return reply(url, null, { total_count: 0, incomplete_results: false, items: [] });
			const page = Number(new URL(url).searchParams.get("page"));
			return reply(url, githubLink(url, 10), { total_count: total, incomplete_results: false,
				items: Array.from({ length: 100 }, (_, i) => ({ ...issue, id: page * 100 + i, number: page * 100 + i })) });
		});
		assert.deepEqual(run.saved, ["history"]);
		assert.equal((run.state.history as { bounded_window: boolean }).bounded_window, !covered);
		assert.deepEqual(run.covered, covered ? ["history"] : []);
	});
}

test("rate-limited streams are neither saved nor covered, and the others stay covered", async () => {
	const run = await coverage(ALL, async () => { throw Object.assign(new Error("github_browser_http_403"), LIMIT_REFUSAL); });
	const read = ["profile", "repositories"];
	assert.deepEqual(run.covered.filter(stream => stream !== "starred"), read);
	assert.ok(!run.saved.includes("events") && !run.saved.includes("history"));
});

test("a failed page leaves only its stream uncovered", async () => {
	const run = await coverage(ALL, fixtureApi, async url => {
		if (url.includes("tab=repositories")) throw new Error("navigation failed");
		return { requestedUrl: url, currentUrl: url, html: resolveFixture(url).body };
	});
	assert.deepEqual(run.covered, WHOLE.filter(stream => stream !== "repositories"));
});

test("the real runtime names every whole stream in DONE.covered", async () => {
	const streams = ["profile", "repositories", "events", "history"];
	const result = await runConnectorProtocolSubprocess({
		cwd: fileURLToPath(new URL("../../packages/polyfill-connectors/", import.meta.url)),
		entrypoint: fileURLToPath(new URL("./protocol-runtime-fixture.ts", import.meta.url)),
		start: { type: "START", collection_mode: "full_refresh", scope: { streams: streams.map(name => ({ name })) } },
	});
	const done = result.messages.at(-1) as unknown as { type: string; status: string; covered: string[] };
	assert.equal(done.type, "DONE");
	assert.equal(done.status, "succeeded");
	assert.deepEqual([...done.covered].sort(), WHOLE.filter(stream => streams.includes(stream)));
});

test("each kind of data left out, and turned on again", () =>
	assertLeftOut(() => ({
		manifest: JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")),
		streams: ALL,
		collect: (ctx) => collectGitHubBrowser(
			{ ...ctx, requested: new Set(ctx.requested.keys()), state: structuredClone(ctx.state), emittedAt: new Date().toISOString() },
			{
				openPage: async (url) => ({ requestedUrl: url, currentUrl: url, html: resolveFixture(url).body }),
				fetchPublicJson: fixtureApi, now: () => new Date(), sleep: async () => undefined,
			},
		),
	})));
