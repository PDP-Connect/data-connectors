// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { desktop, HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import { runOnce, type SyncPlan } from "../_conformance/host-model/run-syncs.ts";
import { __setMaxGithubListPages, collectGithub, createGithubHttpGovernor } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const STREAMS = ["repositories", "issues", "pull_requests"] as const;
const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const YEAR = new Date().getUTCFullYear();
const day = (n: number) => new Date(Date.UTC(YEAR, 0, n + 1, 12)).toISOString();
const bound = (n: number) => new Date(Date.UTC(YEAR, 0, n + 1)).toISOString();

type Row = {
	id: number;
	number: number;
	created_at: string;
	updated_at: string;
	title: string;
	state: string;
	repository_url: string;
};
type Repo = {
	id: number;
	name: string;
	full_name: string;
	description: string;
	created_at: string;
	updated_at: string;
	pushed_at: string;
	private: boolean;
	fork: boolean;
	archived: boolean;
	disabled: boolean;
};
type Step = {
	mutate?: number;
	since?: string;
	until?: string;
	fault?: "detail" | "repository" | "stop";
	cap?: number;
};

const row = (id: number, created: number, updated = created): Row => ({
	id, number: id, title: `Fictional item ${id}`, state: "open",
	created_at: day(created), updated_at: day(updated),
	repository_url: `https://api.github.com/repos/fictional/repo-${id % 3}`,
});
const repo = (id: number, created: number): Repo => ({
	id, name: `repo-${id}`, full_name: `fictional/repo-${id}`,
	description: `Fictional repo ${id}`, created_at: day(created),
	updated_at: day(created), pushed_at: day(created),
	private: false, fork: false, archived: false, disabled: false,
});
const random = (seed: number) => {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
};

class FictionalSource {
	readonly repos = [repo(1, 1), repo(2, 3), repo(3, 5)];
	readonly issues = [row(11, 1), row(12, 3), row(13, 5)];
	/** Issues in other people's projects: only the search names them. */
	readonly elsewhere = [
		{ ...row(31, 1), repository_url: "https://api.github.com/repos/others/project" },
	];
	readonly pulls = [row(21, 1), row(22, 3), row(23, 5)];

	mutate(n: number) {
		const changed = 9 + n;
		this.repos.push(repo(100 + n, changed));
		this.repos[0] = { ...this.repos[0]!, description: `Fictional repo edit ${n}` };
		// Newly visible old-created records have a current source update time.
		for (const [series, base] of [[this.issues, 200], [this.pulls, 400]] as const) {
			series.push(row(base + n, changed), row(base + 100 + n, n % 3, changed));
			series[0] = { ...series[0]!, title: `Fictional edit ${n}`, updated_at: day(changed) };
		}
		const [first] = this.elsewhere;
		this.elsewhere.push(
			{ ...first!, id: 600 + n, number: 600 + n, created_at: day(changed), updated_at: day(changed) },
			{ ...first!, id: 700 + n, number: 700 + n, created_at: day(n % 3), updated_at: day(changed) },
		);
		this.elsewhere[0] = { ...first!, title: `Fictional edit ${n}`, updated_at: day(changed) };
	}

	fakeFetch(step: Step, onFault: () => void) {
		let failed = false;
		return async (input: string | URL | Request): Promise<Response> => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			assert.equal(url.origin, "https://api.github.com", "all requests must stay in this fictional fixture");
			const list = <T>(rows: readonly T[], wrap: (items: T[]) => unknown = (items) => items) => {
				const page = Number(url.searchParams.get("page") ?? 1);
				assert.ok(Number.isSafeInteger(page) && page > 0);
				const size = 2;
				const next = new URL(url);
				next.searchParams.set("page", String(page + 1));
				return Response.json(wrap(rows.slice((page - 1) * size, page * size)), {
					headers: page * size < rows.length ? { link: `<${next.href}>; rel="next"` } : {},
				});
			};
			const newest = (rows: Row[]) => [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
			if (url.pathname === "/user")
				return Response.json({ id: 42, login: "fictional", created_at: day(0) });
			if (url.pathname === "/user/repos") {
				if (!failed && step.fault === "repository" && url.searchParams.has("page")) {
					failed = true;
					onFault();
					return Response.json({ unreadable: true });
				}
				return list([...this.repos].sort((a, b) => b.pushed_at.localeCompare(a.pushed_at) || b.id - a.id));
			}
			if (url.pathname === "/issues") {
				const since = url.searchParams.get("since");
				return list(
					newest(this.issues)
						.filter((r) => !since || Date.parse(r.updated_at) > Date.parse(since))
						.map((r) => ({ ...r, repository: { id: 9, full_name: r.repository_url.split("/repos/")[1] } })),
				);
			}
			if (url.pathname === "/search/issues") {
				const q = url.searchParams.get("q") ?? "";
				if (q.startsWith("type:issue ")) {
					const [, field, first = "", last = ""] = / (created|updated):(\S+)\.\.(\S+)/.exec(q) ?? [];
					assert.ok(field === "created" || field === "updated");
					// The search names the person's own repositories too.
					const own = this.issues.map((r) => ({ ...r, author_association: "OWNER" }));
					const rows = newest([...this.elsewhere, ...own]).filter((r) => {
						const at = r[`${field}_at`].slice(0, 10);
						return at >= first && (at <= last || last >= new Date().toISOString().slice(0, 10));
					});
					return list(rows, (items) => ({ items, total_count: rows.length }));
				}
				const from = / updated:>=(\S+)/.exec(q)?.[1];
				const rows = newest(this.pulls).filter((r) => !from || r.updated_at >= from);
				return list(rows, (items) => ({ items, total_count: rows.length }));
			}
			if (/^\/repos\/fictional\/repo-\d+$/.test(url.pathname)) return Response.json({ id: 9 });
			const detail = /\/repos\/fictional\/repo-\d+\/pulls\/(\d+)$/.exec(url.pathname);
			const issue = /\/repos\/fictional\/repo-\d+\/issues\/(\d+)$/.exec(url.pathname);
			if (issue) return Response.json(this.pulls.find((r) => r.number === Number(issue[1])));
			if (detail) {
				const id = Number(detail[1]);
				assert.ok(this.pulls.some((r) => r.number === id), "only a known fictional record");
				if (!failed && step.fault === "detail" && id === this.pulls[0]?.id) {
					failed = true;
					onFault();
					return Response.json({ message: "Fictional temporarily unreadable detail" }, { status: 422 });
				}
				return Response.json({ commits: 7, additions: id });
			}
			assert.fail("Unexpected fixture route");
		};
	}
}

async function journey(t: TestContext, host: Host, steps: readonly Step[]) {
	const source = new FictionalSource();
	const kept = { positions: {} as Record<string, unknown>, gaps: new Map<string, DetailGapStartEntry>() };
	const stored = new Map<string, Map<string, RecordData>>(STREAMS.map((s) => [s, new Map()]));
	for (const step of steps) {
		if (step.mutate !== undefined) source.mutate(step.mutate);
		const scope = step.since || step.until ? {
			time_range: {
				...(step.since ? { since: step.since } : {}),
				...(step.until ? { until: step.until } : {}),
			},
		} : {};
		let elapsed = 0;
		const advance = (ms: number) => { elapsed += ms; };
		let delivered = 0;
		let faultFired = false;
		const mocked = t.mock.method(globalThis, "fetch", source.fakeFetch(step, () => { faultFired = true; }));
		__setMaxGithubListPages(step.cap ?? 200);
		try {
			const run = await runOnce({
				host, manifest: MANIFEST,
				streams: STREAMS.map((name) => ({ name, ...scope })),
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("github"),
				collect: (ctx) => collectGithub({
					...ctx,
					credentials: { GITHUB_PERSONAL_ACCESS_TOKEN: "fictional-local-only" },
					emitRecord: async (stream, data) => {
						if (step.fault === "stop" && ++delivered === 3)
							throw new Error("Fictional interrupted delivery");
						await ctx.emitRecord(stream, data);
					},
				}, createGithubHttpGovernor({ now: () => elapsed, sleep: advance, retrySleep: advance })),
			}, kept);
			if (step.fault === "detail" || step.fault === "repository")
				assert.ok(faultFired, "the intended synthetic fault was exercised");
			if (step.fault === "stop") assert.ok(delivered >= 3, "the simulated stop was reached");
			if (step.fault === "detail") {
				const place = run.messages.findLast((m) => m.type === "STATE" && m.stream === "pull_requests");
				assert.deepEqual(
					(place as { cursor?: { unread?: { pulls: unknown[] } } })?.cursor?.unread?.pulls.length,
					1,
					"the position names the owed detail",
				);
				assert.ok(
					run.messages.some((m) => /did not give the details of 1 /.test((m as { message?: string }).message ?? "")),
				);
			}
			if (step.fault === "repository") {
				assert.ok(run.messages.some((m) => m.type === "RECORD" && m.stream === "issues"));
				assert.ok(run.messages.some((m) => m.type === "RECORD" && m.stream === "pull_requests"));
			}
			const decision = host.decide(run);
			if (decision.rows)
				for (const stream of decision.replaced) stored.get(stream)?.clear();
			for (const m of run.messages) {
				if (m.type === "RECORD" && decision.rows) {
					const key = String(m.key);
					if (m.op === "delete") stored.get(m.stream)?.delete(key);
					else stored.get(m.stream)?.set(key, m.data);
				}
				if (m.type === "STATE" && decision.positions.includes(m.stream)) kept.positions[m.stream] = m.cursor;
				if (m.type === "DETAIL_GAP_RECOVERED") kept.gaps.delete(m.gap_id);
				if (m.type === "DETAIL_GAP" && (m as { retryable?: boolean }).retryable !== false) {
					const key = JSON.stringify([m.stream, m.record_key]);
					kept.gaps.set(key, { ...m, gap_id: key } as DetailGapStartEntry);
				}
			}
		} finally {
			mocked.mock.restore();
			__setMaxGithubListPages(200);
		}
	}
	assert.equal(stored.get("repositories")?.size, source.repos.length, "exact fictional repo set");
	for (const r of source.repos)
		assert.equal(stored.get("repositories")?.get(String(r.id))?.description, r.description, `repo ${r.id}`);
	for (const [stream, rows] of [["issues", [...source.issues, ...source.elsewhere]], ["pull_requests", source.pulls]] as const) {
		assert.equal(stored.get(stream)?.size, rows.length, `exact fictional ${stream} set`);
		for (const r of rows) {
			const got = stored.get(stream)?.get(String(r.id));
			assert.equal(got?.title, r.title, `${stream} latest title ${r.id}`);
			if (stream === "issues")
				assert.equal(got?.repository_id, r.repository_url.includes("/fictional/") ? "9" : null, `repository of ${r.id}`);
			if (stream === "pull_requests") assert.equal(got?.additions, r.id, `PR detail ${r.id}`);
		}
	}
}

function stepsFor(seed: number): Step[] {
	const rng = random(seed);
	const scope = (): Pick<Step, "since" | "until"> => {
		const kind = rng(4);
		return {
			...(kind === 1 || kind === 3 ? { since: bound(rng(5)) } : {}),
			...(kind === 2 || kind === 3 ? { until: bound(5 + rng(6)) } : {}),
		};
	};
	const steps: Step[] = [
		{}, { mutate: 1, cap: 1, ...scope() },
		{ mutate: 2, fault: rng(2) ? "detail" : "repository" },
	];
	if (rng(2)) steps.push({ mutate: 3, fault: "stop", ...scope() });
	return [...steps, {}, {}];
}

async function shortestFailure(t: TestContext, host: Host, steps: Step[]): Promise<Step[]> {
	const prefix = steps.slice(0, -2);
	const candidates = Array.from({ length: 1 << prefix.length }, (_, mask) =>
		[...prefix.filter((_, i) => (mask & (1 << i)) !== 0), ...steps.slice(-2)],
	).sort((a, b) => a.length - b.length);
	for (const candidate of candidates) {
		try { await journey(t, host, candidate); } catch { return candidate; }
	}
	return steps;
}

for (const host of HOSTS) {
	test(`80 fictional GitHub sync journeys on ${host.name}`, async (t) => {
		for (let i = 0; i < 80; i++) {
			const seed = 0xcafe3100 + i;
			const steps = stepsFor(seed);
			try { await journey(t, host, steps); }
			catch (cause) {
				throw new Error(`host=${host.name} seed=${seed} shortest subset=${JSON.stringify(await shortestFailure(t, host, steps))}`, { cause });
			}
		}
	});
	test(`a fictional failed detail beside new PRs remains owed on ${host.name}`, async (t) => {
		await journey(t, host, [{}, { mutate: 1, fault: "detail" }, {}, {}]);
	});
	test(`a fictional failed repo page does not erase healthy records on ${host.name}`, async (t) => {
		await journey(t, host, [{}, { mutate: 1, fault: "repository" }, {}, {}]);
	});
}

test("a full refresh on the desktop app does not take away a pull request that failed", async (t) => {
	const source = new FictionalSource();
	const sync = async (step: Step, fullRefresh: boolean, positions: Record<string, unknown>) => {
		const mocked = t.mock.method(globalThis, "fetch", source.fakeFetch(step, () => {}));
		try {
			const run = await runOnce({
				host: desktop, manifest: MANIFEST,
				streams: [{ name: "pull_requests" }],
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("github"),
				collect: (ctx) => collectGithub(
					{ ...ctx, credentials: { GITHUB_PERSONAL_ACCESS_TOKEN: "fictional-local-only" } },
					createGithubHttpGovernor({ now: () => 0, sleep: () => {}, retrySleep: () => {} }),
				),
			}, { positions, gaps: new Map() }, fullRefresh);
			return desktop.decide(run);
		} finally { mocked.mock.restore(); }
	};
	assert.deepEqual((await sync({ fault: "detail" }, true, {})).replaced, []);
	assert.deepEqual((await sync({}, true, {})).replaced, ["pull_requests"]);
});
