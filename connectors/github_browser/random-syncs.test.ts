// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { githubLink } from "./api-link-fixture.ts";
import { collectGitHubBrowser, INVENTORY_PAGE_LIMIT } from "./collector.ts";
import { validateRecord } from "./schemas.ts";
import type { BrowserServices } from "./types.ts";

const STREAMS = ["repositories", "events", "history"] as const;
type Stream = typeof STREAMS[number];
const MANIFEST = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8")) as SyncPlan["manifest"];
const OWNER = '<meta name="user-login" content="sample-user"><span class="p-nickname">sample-user</span>';
const day = (offset: number) => new Date(Date.UTC(2026, 0, offset + 1)).toISOString();
const eventTemplate = JSON.parse(readFileSync(new URL("./__fixtures__/synthetic/events.json", import.meta.url), "utf8"))[0];
const issueTemplate = JSON.parse(readFileSync(new URL("./__fixtures__/synthetic/history-issue.json", import.meta.url), "utf8")).items[0];
type Row = { id: number; offset: number; label: string; closed: boolean };
type Fault = "page" | "rate" | "stop" | "limit";
type Step = { mutate?: number | undefined; fault?: Fault | undefined; stream?: Stream | undefined; full?: boolean | undefined; parallel?: boolean | undefined };
type Source = { repositories: Row[]; events: Row[]; history: Row[] };
const row = (id: number, offset: number): Row => ({ id, offset, label: `fixture value ${id}`, closed: false });
function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 16) % n;
	};
}
const repoName = (id: number) => `fixture-repo-${id}`;
const repoUrl = (id: number) => `https://github.com/sample-user/${repoName(id)}`;
const repoHtml = (rows: Row[], page: number, cap: boolean, split: boolean) => {
	const size = cap ? 1 : split ? 4 : 8;
	const visible = rows.slice((page - 1) * size, page * size);
	const next = page * size < rows.length
		? `<div class="pagination"><a rel="next" href="/sample-user?page=${page + 1}&tab=repositories">Next</a></div>`
		: '<div class="paginate-container"><span class="next_page disabled" aria-disabled="true">Next</span></div>';
	return OWNER +
		`<a data-tab-item="repositories" href="/sample-user?tab=repositories"><span class="Counter">${rows.length}</span></a>` +
		'<div id="user-repositories-list"><ul>' + visible.map((r) =>
			`<li><h3><a href="/sample-user/${repoName(r.id)}">${repoName(r.id)}</a></h3><p itemprop="description">${r.label}</p><span class="Label">Public</span><relative-time datetime="${day(r.offset)}"></relative-time></li>`).join("") +
		"</ul></div>" + next;
};
const eventItem = (r: Row) => ({ ...eventTemplate, id: String(r.id), created_at: day(r.offset),
	payload: { ...eventTemplate.payload, commits: [{ message: r.label }] } });
const issueItem = (r: Row) => ({ ...issueTemplate, id: r.id, number: r.id, title: r.label,
	created_at: day(r.offset), updated_at: day(r.offset), state: r.closed ? "closed" : "open",
	closed_at: r.closed ? day(r.offset) : null, html_url: `https://github.com/sample-user/demo/issues/${r.id}` });
const byCreated = (rows: Row[]) => [...rows].sort((a, b) => b.offset - a.offset || b.id - a.id);
const reply = (url: string, body: unknown, link: string | null) => ({ requestedUrl: url, responseUrl: url, status: 200, data: body, link });

/** All service calls are in-memory fixture lookups. No actual requests or browser. */
function fixtureServices(source: Source, step: Step): { services: BrowserServices; visits: Record<Stream, number>; refused: () => boolean } {
	const visits = { repositories: 0, events: 0, history: 0 };
	let refusal = false;
	const services: BrowserServices = {
		apiFromHost: step.parallel ?? false,
		now: () => new Date(day(30)),
		sleep: async () => undefined,
		openPage: async url => {
			const u = new URL(url);
			if (u.pathname === "/") return { requestedUrl: url, currentUrl: url, html: OWNER };
			assert.equal(u.searchParams.get("tab"), "repositories");
			const page = Number(u.searchParams.get("page"));
			visits.repositories += 1;
			if (step.fault === "page" && step.stream === "repositories" && page === 2)
				throw new Error("synthetic navigation failure");
			const repos = step.fault === "limit"
				? Array.from({ length: INVENTORY_PAGE_LIMIT + 1 }, (_, i) => row(1000 + i, 5))
				: source.repositories;
			return { requestedUrl: url, currentUrl: url, html: repoHtml(byCreated(repos), page, step.fault === "limit", step.parallel === true || (step.fault === "page" && step.stream === "repositories")) };
		},
		fetchPublicJson: async url => {
			const u = new URL(url), page = Number(u.searchParams.get("page"));
			const stream = u.pathname.includes("/events/public") ? "events" : "history";
			visits[stream] += 1;
			if (step.fault === "rate" && step.stream === stream && page === 2 && !refusal) {
				refusal = true;
				// A refusal outside the connector's bounded wait, as in the existing rate test.
				throw Object.assign(new Error("synthetic rate refusal"), { status: 403,
					rateLimit: { remaining: 0, resetEpochSeconds: null, retryAfterSeconds: 3600 } });
			}
			if (step.fault === "page" && step.stream === stream && page === 2)
				throw new Error("synthetic page failure");
			if (stream === "events") {
				const rows = byCreated(source.events);
				const pageRows = rows.slice((page - 1) * 3, page * 3).map(eventItem);
				return reply(url, pageRows, githubLink(url, Math.ceil(rows.length / 3)));
			}
			assert.ok(u.searchParams.has("q"));
			const rows = u.searchParams.get("q")?.includes("type:pr") ? [] : byCreated(source.history);
			const pageRows = rows.slice((page - 1) * 3, page * 3).map(issueItem);
			return reply(url, { items: pageRows, total_count: rows.length, incomplete_results: false }, githubLink(url, Math.max(1, Math.ceil(rows.length / 3))));
		},
	};
	return { services, visits, refused: () => refusal };
}

function snapshotEntries(data: RecordData | undefined, stream: Stream): RecordData[] {
	assert.ok(data, `missing snapshot ${stream}`);
	const entries = stream === "history" ? data.issues : data[stream];
	assert.ok(Array.isArray(entries), `missing nested inventory ${stream}`);
	return entries as RecordData[];
}
async function journey(host: Host, steps: readonly Step[]): Promise<void> {
	const source: Source = {
		repositories: Array.from({ length: 3 }, (_, i) => row(i + 1, i + 7)),
		events: Array.from({ length: 3 }, (_, i) => row(i + 1, i + 7)),
		history: Array.from({ length: 3 }, (_, i) => row(i + 1, i + 7)),
	};
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, RecordData>();
	for (const [serial, step] of steps.entries()) {
		if (step.mutate !== undefined) {
			const n = step.mutate;
			for (const stream of STREAMS) source[stream].push(row(100 + n, 1 + n), row(200 + n, 22 + n));
			// Repositories and authored issues are mutable; events are a moving read-only window.
			for (const stream of ["repositories", "history"] as const) {
				const edited = source[stream][n % source[stream].length]!;
				edited.label = `edited fixture value ${n}`;
				edited.closed = true;
			}
		}
		const prior = step.stream ? structuredClone(stored.get(step.stream)) : undefined;
		const { services, visits, refused } = fixtureServices(source, step);
		let stops = 0;
		const run = await runOnce({
			host, manifest: MANIFEST, streams: STREAMS, validateRecord,
			timeRangeFieldFor: consentTimeFieldResolver("github_browser"),
			collect: ctx => collectGitHubBrowser({
				...ctx, requested: new Set(ctx.requested.keys()), state: structuredClone(ctx.state),
				emittedAt: new Date(Date.parse(day(30)) + serial * 60_000).toISOString(),
				emitRecord: async (stream, data) => {
					if (step.fault === "stop" && stream === step.stream) {
						stops += 1;
						throw new Error("synthetic publication stop");
					}
					await ctx.emitRecord(stream, data);
				},
			}, services),
		}, kept, step.full ?? false);
		const decision = host.decide(run);
		const records = run.messages.filter(m => m.type === "RECORD");
		assert.equal(new Set(records.map(m => m.stream)).size, records.length, "one snapshot per stream per run");
		for (const stream of decision.replaced) if (decision.rows) stored.delete(stream);
		for (const m of run.messages) {
			if (m.type === "RECORD" && decision.rows) {
				assert.equal(m.key, `sample-user:${m.stream}`);
				stored.set(m.stream, m.data);
			}
			if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
			if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
			if (m.type === "DETAIL_GAP" && (m.retryable as boolean | undefined) !== false) {
				const key = JSON.stringify([m.stream, m.record_key]);
				kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
			}
		}
		if (step.fault && step.stream) {
			if (step.fault === "stop") assert.equal(stops, 1, "the publication stop really fired");
			if (step.fault === "rate") assert.ok(refused(), "the mid-list rate refusal really fired");
			if (step.fault === "page") assert.ok(visits[step.stream] >= 2, "a later page really failed");
			assert.equal(run.messages.some(m => m.type === "STATE" && m.stream === step.stream), false, "failed stream must not publish checkpoint");
			assert.equal(decision.complete.includes(step.stream), false, "failed stream must not certify a complete snapshot");
			assert.deepEqual(stored.get(step.stream), prior, "failed stream retains prior snapshot");
			const healthy = step.stream === "repositories" ? "events" : "repositories";
			assert.ok(run.messages.some(m => m.type === "RECORD" && m.stream === healthy), "healthy sibling still collected");
			if (step.fault === "rate") assert.ok(run.messages.some(m => m.type === "SKIP_RESULT" && m.stream === step.stream &&
				m.message.includes("http_rate_limited")), "refusal classified as a rate limit");
		}
		if (step.fault === "limit") {
			assert.equal(visits.repositories, INVENTORY_PAGE_LIMIT, "respect the existing page limit");
			assert.equal(run.messages.some(m => m.type === "STATE" && m.stream === "repositories"), false, "capped walk cannot checkpoint a whole inventory");
			assert.equal(decision.complete.includes("repositories"), false);
		}
	}
	for (const stream of STREAMS) {
		const snapshot = snapshotEntries(stored.get(stream), stream);
		const keys = new Map(snapshot.map(item => [stream === "repositories" ? item.url : item.id, item]));
		assert.equal(snapshot.length, keys.size, `no duplicate keys in ${stream}`);
		assert.equal(keys.size, source[stream].length, `all source-window keys in ${stream}`);
		for (const item of source[stream]) {
			const key = stream === "repositories" ? repoUrl(item.id) : stream === "history" ? `gh-issue-${item.id}` : String(item.id);
			const got = keys.get(key);
			assert.equal(stream === "repositories" ? got?.description : got?.title, item.label, `newest ${stream} value ${item.id}`);
			if (stream === "history") assert.equal(got?.state, item.closed ? "closed" : "open");
		}
	}
}
function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	// Alternate rate and page failures, then interrupt snapshot publication.
	// Two clean final syncs are enough to prove recovery.
	const faults: Fault[] = [seed % 2 === 0 ? "rate" : "page", "stop"];
	return [{}, ...Array.from({ length: 2 }, (_, i) => {
		const fault = faults.splice(rng(faults.length), 1)[0]!;
		const stream = fault === "rate" ? (rng(2) ? "events" : "history") : STREAMS[rng(STREAMS.length)]!;
		return { mutate: i + 1, fault, stream, parallel: rng(2) === 1, full: rng(2) === 1 };
	}), {}, {}];
}
async function shortest(host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	for (const candidate of Array.from({ length: 1 << prefix.length }, (_, bits) =>
		prefix.filter((_, i) => bits & (1 << i))).sort((a, b) => a.length - b.length)) {
		const trial = [...candidate, {}, {}];
		try { await journey(host, trial); } catch { return trial; }
	}
	return steps;
}

test("200 seeded GitHub browser snapshot journeys across the three hosts", { timeout: 60_000 }, async () => {
	for (let seed = 1; seed <= 200; seed++) {
		const host = HOSTS[(seed - 1) % HOSTS.length]!;
		const steps = stepsFor(seed);
		try { await journey(host, steps); } catch (error) {
			throw new Error(`seed ${seed} ${host.name}; shortest ${JSON.stringify(await shortest(host, steps))}`, { cause: error });
		}
	}
});
test("a repository walk at the existing page limit cannot replace a complete prior snapshot", async () => {
	for (const host of HOSTS) await journey(host, [{}, { fault: "limit", stream: "repositories", full: true }, {}, {}]);
});
