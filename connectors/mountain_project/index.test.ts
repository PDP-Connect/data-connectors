// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import type {
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	AUTH_FAILED,
	classifyResponse,
	collectMountainProject,
	HOME_URL,
	hasMountainProjectSession,
	type MountainProjectCollectContext,
	type MpResponse,
	probeMountainProjectSession,
} from "./index.ts";
import { profileSchema, savedRouteSchema, tickSchema } from "./schemas.ts";

const ORIGIN = "https://www.mountainproject.com";
const USER_ID = "999000000001";
const PROFILE_PATH = `/user/${USER_ID}/alex-example`;
const fixture = (name: string) =>
	readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");
const PROFILE_HTML = fixture("profile.html");
const TICK_CSV = fixture("tick-export.csv");
const TODO_CSV = fixture("todo-export.csv");
const CANARY_TICK_CSV = fixture("canary-tick-export.csv");
const CANARY_TODO_CSV = fixture("canary-todo-export.csv");
const SIGNED_OUT_HTML =
	"<html><script>w.ap.config = {'isLoggedIn': 0,\n'userId': undefined,\n};</script></html>";

setConnectorDiagnosticSink(() => {});

type Route = (path: string) => MpResponse;

const html = (body: string, url: string, status = 200): MpResponse => ({
	kind: "response",
	status,
	url,
	contentType: "text/html; charset=UTF-8",
	body,
});
const csv = (body: string, url: string): MpResponse => ({
	kind: "response",
	status: 200,
	url,
	contentType: "text/csv; charset=UTF-8",
	body,
});

/** The site as the signed-in owner sees it. */
const signedInSite: Route = (path) => {
	if (path === `/user/${USER_ID}`) {
		return html(PROFILE_HTML, `${ORIGIN}${PROFILE_PATH}`);
	}
	if (path.includes("/tick-export")) return csv(TICK_CSV, `${ORIGIN}${path}`);
	if (path.includes("/todo-export")) return csv(TODO_CSV, `${ORIGIN}${path}`);
	return html("not found", `${ORIGIN}${path}`, 404);
};

interface FakePage {
	evaluate: (
		fn: unknown,
		args: { op: string; path?: string },
		options?: unknown,
		isolatedContext?: boolean,
	) => Promise<unknown>;
	goto: (url: string) => Promise<null>;
	url: () => string;
	gotos: string[];
	fetched: string[];
}

function fakePage(options: {
	origin?: string;
	config?: unknown;
	route?: Route;
}): FakePage {
	let origin = options.origin ?? ORIGIN;
	const route = options.route ?? signedInSite;
	const page: FakePage = {
		gotos: [],
		fetched: [],
		url: () => `${origin}/`,
		goto: async (url: string) => {
			page.gotos.push(url);
			origin = new URL(url).origin;
			return null;
		},
		evaluate: async (_fn, args, _options, isolatedContext = true) => {
			if (args.op === "origin") return origin;
			if (args.op === "session") {
				return {
					origin,
					// As in Patchright: the site's variables are only in the page's own world.
					config:
						origin === ORIGIN && !isolatedContext
							? (options.config ?? { isLoggedIn: 1, userId: Number(USER_ID) })
							: null,
				};
			}
			if (args.op === "fetch" && typeof args.path === "string") {
				page.fetched.push(args.path);
				if (origin !== ORIGIN) return { kind: "wrong_origin", origin };
				return route(args.path);
			}
			throw new Error(`unexpected evaluate ${JSON.stringify(args)}`);
		},
	};
	return page;
}

interface Harness {
	ctx: MountainProjectCollectContext;
	messages: EmittedMessage[];
	records: Array<{ stream: string; data: RecordData }>;
	failures: Array<{
		stream: string;
		message: string;
		retryable: boolean | undefined;
	}>;
}

function harness(
	page: FakePage,
	streams: string[],
	state: Record<string, unknown> = {},
): Harness {
	const watch = watchConnectorRun();
	const messages: EmittedMessage[] = [];
	const records: Harness["records"] = [];
	const failures: Harness["failures"] = [];
	const requested = new Map<string, StreamScope>(
		streams.map((name) => [name, { name } as StreamScope]),
	);
	return {
		messages,
		records,
		failures,
		ctx: {
			page: page as unknown as MountainProjectCollectContext["page"],
			requested,
			state,
			emit: async (msg) => {
				watch(msg);
				messages.push(msg);
			},
			emitRecord: async (stream, data) => {
				records.push({ stream, data });
				watch({ type: "RECORD", stream, data } as EmittedMessage);
			},
			reportStreamFailure: async (stream, message, options) => {
				failures.push({ stream, message, retryable: options?.retryable });
			},
		},
	};
}

const ALL = ["profile", "ticks", "saved_routes"];
const of = (h: Harness, stream: string) =>
	h.records.filter((r) => r.stream === stream);
const typed = (h: Harness, type: string, stream: string) =>
	h.messages.filter(
		(m) => m.type === type && (m as { stream?: string }).stream === stream,
	);
/** The STATE cursors a run wrote, keyed by stream, as the runtime hands them back. */
const stateAfter = (h: Harness): Record<string, unknown> =>
	Object.fromEntries(
		h.messages
			.filter((m) => m.type === "STATE")
			.map((m) => [
				(m as { stream: string }).stream,
				(m as { cursor: unknown }).cursor,
			]),
	);
const fingerprintIds = (state: Record<string, unknown>, stream: string) =>
	Object.keys(
		(state[stream] as { fingerprints: Record<string, string> }).fingerprints,
	).sort();

test("a signed-in run reads the profile and both exports and proves each list whole", async () => {
	const page = fakePage({});
	const h = harness(page, ALL);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });

	assert.deepEqual(page.fetched, [
		`/user/${USER_ID}`,
		`${PROFILE_PATH}/tick-export`,
		`${PROFILE_PATH}/todo-export`,
	]);
	assert.equal(of(h, "profile").length, 1);
	assert.equal(of(h, "profile")[0]?.data.display_name, "Alex Example");
	assert.equal(of(h, "ticks").length, 7);
	assert.equal(of(h, "saved_routes").length, 2);
	assert.deepEqual(h.failures, []);
	for (const [stream, count] of [
		["ticks", 7],
		["saved_routes", 2],
		["profile", 1],
	] as const) {
		const coverage = typed(h, "DETAIL_COVERAGE", stream);
		assert.equal(coverage.length, 1, `${stream} coverage`);
		assert.equal((coverage[0] as { considered?: number }).considered, count);
	}
	assert.equal(typed(h, "STATE", "ticks").length, 1);
	assert.equal(typed(h, "STATE", "saved_routes").length, 1);
	assert.equal(typed(h, "STATE", "profile").length, 1);
	assert.equal(typed(h, "SKIP_RESULT", "ticks").length, 0);
	const state = stateAfter(h);
	assert.equal(fingerprintIds(state, "ticks").length, 7);
	assert.deepEqual(fingerprintIds(state, "saved_routes"), [
		"105700101",
		"105700102",
	]);
	assert.deepEqual(fingerprintIds(state, "profile"), [USER_ID]);
});

test("the test account's real exports and profile counts make a whole run of 5 ticks and 3 saved routes", async () => {
	// The synthetic profile page with the test account's own counts in it.
	const profile = PROFILE_HTML.replace("View All 7", "View All 5").replace(
		"Sort &amp; Filter All 2",
		"Sort &amp; Filter All 3",
	);
	const page = fakePage({
		route: (path) => {
			if (path === `/user/${USER_ID}`) {
				return html(profile, `${ORIGIN}${PROFILE_PATH}`);
			}
			if (path.includes("/tick-export")) {
				return csv(CANARY_TICK_CSV, `${ORIGIN}${path}`);
			}
			return csv(CANARY_TODO_CSV, `${ORIGIN}${path}`);
		},
	});
	const h = harness(page, ALL);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(h.failures, []);
	assert.equal(of(h, "ticks").length, 5);
	assert.equal(of(h, "saved_routes").length, 3);
	assert.equal(
		of(h, "ticks").find((r) => r.data.id === "105872293:2026-11-11:2")?.data
			.notes,
		"Canary tick, linked pitches 2 and 3\nGear: single rack to 3in",
	);
	assert.equal(typed(h, "SKIP_RESULT", "ticks").length, 0);
	assert.equal(typed(h, "SKIP_RESULT", "saved_routes").length, 0);
	assert.equal(typed(h, "DETAIL_COVERAGE", "ticks").length, 1);
	assert.equal(typed(h, "DETAIL_COVERAGE", "saved_routes").length, 1);
});

test("a second run over an unchanged account re-emits nothing but still proves each list whole", async () => {
	const first = harness(fakePage({}), ALL);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const second = harness(fakePage({}), ALL, stateAfter(first));
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });

	assert.deepEqual(second.records, []);
	for (const stream of ALL) {
		assert.equal(typed(second, "DETAIL_COVERAGE", stream).length, 1, stream);
		assert.equal(typed(second, "STATE", stream).length, 1, stream);
	}
	assert.equal(
		(typed(second, "DETAIL_COVERAGE", "ticks")[0] as { considered?: number })
			.considered,
		7,
	);
	// The carried-forward cursor still names every record.
	assert.deepEqual(
		fingerprintIds(stateAfter(second), "ticks"),
		fingerprintIds(stateAfter(first), "ticks"),
	);
});

test("a second run emits only the changed record and deletes a removed one", async () => {
	const first = harness(fakePage({}), ["ticks", "saved_routes"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const prior = stateAfter(first);

	// One note edited; the last to-do route removed (and the profile count with it).
	const editedTicks = TICK_CSV.replace(
		"Warm-up lap.",
		"Warm-up lap, felt stiff.",
	);
	const todoLines = TODO_CSV.trimEnd().split("\n");
	const shorterTodos = `${todoLines.slice(0, -1).join("\n")}\n`;
	const page = fakePage({
		route: (path) => {
			if (path === `/user/${USER_ID}`) {
				return html(
					PROFILE_HTML.replace(
						"Sort &amp; Filter All 2",
						"Sort &amp; Filter All 1",
					),
					`${ORIGIN}${PROFILE_PATH}`,
				);
			}
			if (path.includes("/tick-export")) {
				return csv(editedTicks, `${ORIGIN}${path}`);
			}
			return csv(shorterTodos, `${ORIGIN}${path}`);
		},
	});
	const second = harness(page, ["ticks", "saved_routes"], prior);
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });

	assert.deepEqual(
		second.records.map((r) => [r.stream, r.data.id, r.data.deleted]),
		[
			["ticks", "105700001:2026-10-04:2", undefined],
			["saved_routes", "105700102", true],
		],
	);
	assert.equal(second.records[0]?.data.notes, "Warm-up lap, felt stiff.");
	const after = stateAfter(second);
	assert.deepEqual(fingerprintIds(after, "saved_routes"), ["105700101"]);
	assert.equal(fingerprintIds(after, "ticks").length, 7);
});

/** The signed-in site with this tick export; the profile counts `count` ticks. */
const siteWithTicks = (ticks: string, count = 7) =>
	fakePage({
		route: (path) =>
			path === `/user/${USER_ID}`
				? html(
						PROFILE_HTML.replace("View All 7", `View All ${count}`),
						`${ORIGIN}${PROFILE_PATH}`,
					)
				: path.includes("/tick-export")
					? csv(ticks, `${ORIGIN}${path}`)
					: signedInSite(path),
	});
const tickIds = (h: Harness) =>
	of(h, "ticks").map((r) => [r.data.id, r.data.date, r.data.deleted === true]);

test("a tick moved to another day replaces the old one instead of adding a climb", async () => {
	const first = harness(fakePage({}), ["ticks"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const moved = TICK_CSV.replace("2025-07-01", "2025-07-02");
	const second = harness(siteWithTicks(moved), ["ticks"], stateAfter(first));
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });
	assert.deepEqual(tickIds(second), [
		["105700005:2025-07-02:1", "2025-07-02", false],
		["105700005:2025-07-01:1", "2025-07-01", true],
	]);
	const third = harness(siteWithTicks(moved), ["ticks"], stateAfter(second));
	await collectMountainProject(third.ctx, { requestDelayMs: 0 });
	assert.deepEqual(tickIds(third), [], "a delete is sent once");
});

test("one of three same-day ticks removed leaves two climbs", async () => {
	const first = harness(fakePage({}), ["ticks"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const lines = TICK_CSV.split("\n");
	const at = lines.findIndex((line) => line.includes("Warm-up lap."));
	assert.ok(at > 0);
	const fewer = lines.filter((_line, index) => index !== at).join("\n");
	const second = harness(siteWithTicks(fewer, 6), ["ticks"], stateAfter(first));
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });
	assert.deepEqual(
		tickIds(second).filter(([, , deleted]) => deleted),
		[["105700001:2026-10-04:3", "2026-10-04", true]],
	);
});

/** The tick export without its last `n` rows. */
const ticksWithout = (n: number) =>
	`${TICK_CSV.trimEnd().split("\n").slice(0, -n).join("\n")}\n`;
const run = async (page: FakePage, state?: Record<string, unknown>) => {
	const h = harness(page, ["ticks"], state);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	return h;
};
const deletedIds = (h: Harness) =>
	of(h, "ticks")
		.filter((r) => r.data.deleted === true)
		.map((r) => r.data.id);
const keptMessages = (h: Harness) =>
	typed(h, "PROGRESS", "ticks")
		.map((m) => (m as { message: string }).message)
		.filter((message) => message.startsWith("Kept "));

test("nothing is deleted without a count equal to the list, the run says so, and the delete follows later", async () => {
	const first = await run(fakePage({}));
	const pageWith = (profile: MpResponse, ticks = ticksWithout(2)) =>
		fakePage({
			route: (path) =>
				path === `/user/${USER_ID}` ? profile : csv(ticks, `${ORIGIN}${path}`),
		});
	const counting = (text: string) =>
		html(PROFILE_HTML.replace("View All 7", text), `${ORIGIN}${PROFILE_PATH}`);
	const cases: Array<[string, FakePage, RegExp]> = [
		[
			"no profile",
			pageWith(html("", `${ORIGIN}${PROFILE_PATH}`, 500)),
			/did not show how many/,
		],
		["a lower count", pageWith(counting("View All 3")), /counts 3 .* has 5/],
		[
			"the last few of all",
			pageWith(counting("Last 5 of 7")),
			/did not show how many/,
		],
		[
			"a rounded count",
			pageWith(counting("View All 1.2K")),
			/did not show how many/,
		],
		[
			"an emptied list",
			pageWith(counting("View All 0"), `${TICK_CSV.split("\n")[0]}\n`),
			/came back empty/,
		],
	];
	for (const [label, page, reason] of cases) {
		const doubtful = await run(page, stateAfter(first));
		assert.deepEqual(tickIds(doubtful), [], label);
		assert.equal(keptMessages(doubtful).length, 1, label);
		assert.match(keptMessages(doubtful)[0] ?? "", reason, label);
		const counted = await run(
			pageWith(counting("View All 5")),
			stateAfter(doubtful),
		);
		assert.equal(deletedIds(counted).length, 2, label);
		assert.deepEqual(keptMessages(counted), [], label);
	}
});

test("a row cut inside its URL is not saved and deletes nothing", async () => {
	const first = await run(fakePage({}));
	const lines = TICK_CSV.trimEnd().split("\n");
	const last = lines.at(-1) ?? "";
	const url = last.indexOf("/route/") + "/route/".length;
	const cut = [...lines.slice(0, -1), last.slice(0, url + 6)].join("\n");
	const second = await run(siteWithTicks(cut), stateAfter(first));
	assert.deepEqual(tickIds(second), []);
	assert.equal(
		(typed(second, "SKIP_RESULT", "ticks")[0] as { reason?: string }).reason,
		"mountain_project_rows_deferred",
	);
	assert.deepEqual(deletedIds(second), []);
	assert.deepEqual(
		fingerprintIds(stateAfter(second), "ticks").sort(),
		fingerprintIds(stateAfter(first), "ticks").sort(),
	);
	// The tick that was really removed goes once the whole list is read.
	const without = lines.slice(0, -1).join("\n");
	const third = await run(siteWithTicks(without), stateAfter(second));
	assert.deepEqual(deletedIds(third), deletedIds(await run(siteWithTicks(without), stateAfter(first))));
});

test("a sync after one with an unreadable row sends only what changed", async () => {
	const broken = siteWithTicks(
		TICK_CSV.replace("https://www.mountainproject.com/route/105700002/sample-corner", "not-a-url"),
	);
	const first = await run(broken);
	assert.equal(tickIds(first).length, 6);
	const second = await run(broken, stateAfter(first));
	assert.deepEqual(tickIds(second), []);
	const mended = await run(fakePage({}), stateAfter(second));
	assert.equal(tickIds(mended).length, 1);
});

test("a tick removed while the range was narrower is deleted when the range includes it again", async () => {
	const first = await run(fakePage({}));
	const gone = "105700005:2025-07-01:1";
	assert.ok(fingerprintIds(stateAfter(first), "ticks").includes(gone));
	const without = TICK_CSV.split("\n")
		.filter((line) => !line.startsWith("2025-07-01"))
		.join("\n");
	const narrow = async (page: FakePage, state: Record<string, unknown>) => {
		const h = harness(page, ["ticks"], state);
		h.ctx.isRecordSelected = (_stream, data) =>
			String(data.date) >= "2026-01-01";
		await collectMountainProject(h.ctx, { requestDelayMs: 0 });
		return h;
	};
	const listed = await narrow(fakePage({}), stateAfter(first));
	const removed = await narrow(siteWithTicks(without, 6), stateAfter(listed));
	assert.deepEqual(deletedIds(removed), []);
	const wide = await run(siteWithTicks(without, 6), stateAfter(removed));
	assert.deepEqual(tickIds(wide), [[gone, "2025-07-01", true]]);
});

test("each account's ticks are deleted only by its own list", async () => {
	const other = "999000000002";
	const site = (id: string, ticks: string, count: number) =>
		fakePage({
			config: { isLoggedIn: 1, userId: Number(id) },
			route: (path) =>
				path === `/user/${id}`
					? html(
							PROFILE_HTML.replaceAll(USER_ID, id).replace(
								"View All 7",
								`View All ${count}`,
							),
							`${ORIGIN}/user/${id}/alex-example`,
						)
					: csv(ticks, `${ORIGIN}${path}`),
		});
	const first = await run(site(USER_ID, TICK_CSV, 7));
	const second = await run(site(other, ticksWithout(3), 4), stateAfter(first));
	assert.deepEqual(tickIds(second), []);
	assert.match(keptMessages(second)[0] ?? "", /Kept 7 .* another/);
	// Back in the first account, two climbs lighter: one of them is in both lists.
	const lines = TICK_CSV.trimEnd().split("\n");
	const fewer = `${[lines[0], ...lines.slice(2, -1)].join("\n")}\n`;
	const third = await run(site(USER_ID, fewer, 5), stateAfter(second));
	assert.equal(deletedIds(third).length, 1, "the other account still has one");
	const fourth = await run(site(other, ticksWithout(3), 4), stateAfter(third));
	assert.deepEqual(deletedIds(fourth), []);
});

test("climbs saved before the account was noted are kept and the run says so", async () => {
	const first = await run(fakePage({}));
	const { ticks } = stateAfter(first) as {
		ticks: { fingerprints: Record<string, string> };
	};
	const old = { ticks: { rows: 7, fingerprints: ticks.fingerprints } };
	const second = await run(siteWithTicks(ticksWithout(2), 5), old);
	assert.deepEqual(tickIds(second), []);
	assert.match(keptMessages(second)[0] ?? "", /Kept 2 .* not noted/);
	const third = await run(
		siteWithTicks(ticksWithout(3), 4),
		stateAfter(second),
	);
	assert.equal(deletedIds(third).length, 1);
});

test("signing in to another account deletes nothing of the first one", async () => {
	const first = harness(fakePage({}), ["ticks"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const state = stateAfter(first) as { ticks: Record<string, unknown> };
	const other = {
		ticks: { ...state.ticks, user_id: "999000000002" },
	};
	const moved = TICK_CSV.replace("2025-07-01", "2025-07-02");
	const second = harness(siteWithTicks(moved), ["ticks"], other);
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });
	assert.deepEqual(tickIds(second), [
		["105700005:2025-07-02:1", "2025-07-02", false],
	]);
	const third = harness(siteWithTicks(moved), ["ticks"], stateAfter(second));
	await collectMountainProject(third.ctx, { requestDelayMs: 0 });
	assert.deepEqual(tickIds(third), []);
});

test("a tick outside a narrower range is still in the list and is not deleted", async () => {
	const first = harness(fakePage({}), ["ticks"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const second = harness(fakePage({}), ["ticks"], stateAfter(first));
	second.ctx.isRecordSelected = (_stream, data) =>
		String(data.date) >= "2026-01-01";
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });
	assert.deepEqual(
		of(second, "ticks").filter((r) => r.data.deleted === true),
		[],
	);
});

test("a record outside the selected range is not fingerprinted, so widening the range later emits it", async () => {
	const first = harness(fakePage({}), ["ticks"]);
	first.ctx.isRecordSelected = (_stream, data) =>
		String(data.date) >= "2026-01-01";
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	assert.equal(
		fingerprintIds(stateAfter(first), "ticks").includes(
			"105700005:2025-07-01:1",
		),
		false,
	);

	const second = harness(fakePage({}), ["ticks"], stateAfter(first));
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });
	assert.deepEqual(
		second.records.map((r) => r.data.id),
		["105700005:2025-07-01:1"],
	);
});

test("a list not proven whole emits its records but writes no cursor, so nothing is pruned", async () => {
	const first = harness(fakePage({}), ["saved_routes"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const page = fakePage({
		route: (path) =>
			path.includes("/todo-export")
				? csv(`${TODO_CSV.split("\n")[0]}\n`, `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	// The export is empty while the profile still counts 2: short, not whole.
	const second = harness(page, ["saved_routes"], stateAfter(first));
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });
	assert.equal(typed(second, "STATE", "saved_routes").length, 0);
	assert.equal(
		(typed(second, "SKIP_RESULT", "saved_routes")[0] as { reason?: string })
			.reason,
		"export_shorter_than_profile_count",
	);
});

test("a duplicate-only export does not claim the saved routes complete", async () => {
	const first = harness(fakePage({}), ["saved_routes"]);
	await collectMountainProject(first.ctx, { requestDelayMs: 0 });
	const prior = stateAfter(first);
	assert.deepEqual(fingerprintIds(prior, "saved_routes"), [
		"105700101",
		"105700102",
	]);
	const [header, one] = TODO_CSV.trimEnd().split("\n");
	assert.ok(header && one);
	const repeated = `${[header, one, one].join("\n")}\n`;
	const page = fakePage({
		route: (path) =>
			path.includes("/todo-export")
				? csv(repeated, `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	const second = harness(page, ["saved_routes"], prior);
	await collectMountainProject(second.ctx, { requestDelayMs: 0 });

	const skips = typed(second, "SKIP_RESULT", "saved_routes");
	assert.equal(skips.length, 1);
	const skip = skips[0] as
		| { reason?: string; diagnostics?: { missing?: number } }
		| undefined;
	assert.equal(skip?.reason, "export_shorter_than_profile_count");
	assert.equal(skip?.diagnostics?.missing, 1);
	assert.equal(typed(second, "DETAIL_COVERAGE", "saved_routes").length, 0);
	assert.equal(typed(second, "STATE", "saved_routes").length, 0);
	assert.deepEqual(fingerprintIds(prior, "saved_routes"), [
		"105700101",
		"105700102",
	]);

	const control = harness(fakePage({}), ["saved_routes"], prior);
	await collectMountainProject(control.ctx, { requestDelayMs: 0 });
	assert.equal(typed(control, "SKIP_RESULT", "saved_routes").length, 0);
	assert.equal(typed(control, "DETAIL_COVERAGE", "saved_routes").length, 1);
	assert.deepEqual(fingerprintIds(stateAfter(control), "saved_routes"), [
		"105700101",
		"105700102",
	]);
});

test("only the requested exports are fetched; the profile is read but not emitted", async () => {
	const page = fakePage({});
	const h = harness(page, ["saved_routes"]);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.equal(
		page.fetched.some((path) => path.includes("/tick-export")),
		false,
	);
	assert.equal(of(h, "profile").length, 0);
	assert.equal(of(h, "saved_routes").length, 2);
});

test("nothing requested makes no request", async () => {
	const page = fakePage({});
	const h = harness(page, []);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(page.fetched, []);
	assert.deepEqual(page.gotos, []);
});

test("a run that starts off the site lands on mountainproject.com first", async () => {
	const page = fakePage({ origin: "https://www.onxmaps.com" });
	const h = harness(page, ["ticks"]);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(page.gotos, [HOME_URL]);
	assert.equal(of(h, "ticks").length, 7);
});

test("a signed-out page stops the run with the auth code", async () => {
	const page = fakePage({ config: { isLoggedIn: 0 } });
	const h = harness(page, ALL);
	await assert.rejects(
		collectMountainProject(h.ctx, { requestDelayMs: 0 }),
		(error: unknown) => {
			assert.equal((error as { code?: string }).code, AUTH_FAILED);
			return true;
		},
	);
	assert.deepEqual(page.fetched, []);
});

test("an export that comes back as the signed-out page stops the run with the auth code", async () => {
	const page = fakePage({
		route: (path) =>
			path.includes("/tick-export")
				? html(SIGNED_OUT_HTML, `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	const h = harness(page, ALL);
	await assert.rejects(
		collectMountainProject(h.ctx, { requestDelayMs: 0 }),
		(error: unknown) => {
			assert.equal((error as { code?: string }).code, AUTH_FAILED);
			return true;
		},
	);
	assert.equal(of(h, "ticks").length, 0);
});

test("a rate-limited tick export fails that stream retryably and the to-do list still completes", async () => {
	const page = fakePage({
		route: (path) =>
			path.includes("/tick-export")
				? html("slow down", `${ORIGIN}${path}`, 429)
				: signedInSite(path),
	});
	const h = harness(page, ALL);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(
		h.failures.map((f) => [f.stream, f.retryable]),
		[["ticks", true]],
	);
	assert.equal(typed(h, "DETAIL_COVERAGE", "ticks").length, 0);
	assert.equal(typed(h, "STATE", "ticks").length, 0);
	assert.equal(of(h, "saved_routes").length, 2);
	assert.equal(typed(h, "DETAIL_COVERAGE", "saved_routes").length, 1);
});

test("an export with a changed header fails that stream as needing a connector update", async () => {
	const page = fakePage({
		route: (path) =>
			path.includes("/todo-export")
				? csv("Route,Grade\nx,5.9\n", `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	const h = harness(page, ALL);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(
		h.failures.map((f) => [f.stream, f.retryable]),
		[["saved_routes", false]],
	);
	assert.equal(of(h, "ticks").length, 7);
});

test("an export shorter than the profile's count is emitted but not claimed complete", async () => {
	const page = fakePage({
		route: (path) =>
			path === `/user/${USER_ID}`
				? html(
						PROFILE_HTML.replace("View All 7", "View All 9"),
						`${ORIGIN}${PROFILE_PATH}`,
					)
				: signedInSite(path),
	});
	const h = harness(page, ["ticks"]);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.equal(of(h, "ticks").length, 7);
	assert.equal(typed(h, "DETAIL_COVERAGE", "ticks").length, 0);
	assert.equal(typed(h, "STATE", "ticks").length, 0);
	const skip = typed(h, "SKIP_RESULT", "ticks");
	assert.equal(
		(skip[0] as { reason?: string }).reason,
		"export_shorter_than_profile_count",
	);
});

test("an unreadable export row is reported and the list is not claimed complete", async () => {
	const broken = TICK_CSV.replace(
		"https://www.mountainproject.com/route/105700002/sample-corner",
		"not-a-url",
	);
	const page = fakePage({
		route: (path) =>
			path.includes("/tick-export")
				? csv(broken, `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	const h = harness(page, ["ticks"]);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.equal(of(h, "ticks").length, 6);
	assert.equal(typed(h, "DETAIL_COVERAGE", "ticks").length, 0);
	const skip = typed(h, "SKIP_RESULT", "ticks");
	assert.equal((skip[0] as { reason?: string }).reason, "mountain_project_rows_deferred");
});

test("an empty export proves an empty list", async () => {
	const page = fakePage({
		route: (path) =>
			path.includes("/todo-export")
				? csv(`${TODO_CSV.split("\n")[0]}\n`, `${ORIGIN}${path}`)
				: path === `/user/${USER_ID}`
					? html(
							PROFILE_HTML.replace("All 2", "All 0"),
							`${ORIGIN}${PROFILE_PATH}`,
						)
					: signedInSite(path),
	});
	const h = harness(page, ["saved_routes"]);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.equal(of(h, "saved_routes").length, 0);
	const coverage = typed(h, "DETAIL_COVERAGE", "saved_routes");
	assert.equal((coverage[0] as { considered?: number }).considered, 0);
	assert.equal(typed(h, "STATE", "saved_routes").length, 1);
});

test("a profile answered without the redirect still gets its slug from the page's canonical link", async () => {
	const page = fakePage({
		route: (path) =>
			path === `/user/${USER_ID}`
				? html(PROFILE_HTML, `${ORIGIN}/user/${USER_ID}`)
				: signedInSite(path),
	});
	const h = harness(page, ALL);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(h.failures, []);
	assert.ok(page.fetched.includes(`${PROFILE_PATH}/tick-export`));
	assert.equal(
		of(h, "profile")[0]?.data.profile_url,
		`${ORIGIN}${PROFILE_PATH}`,
	);
});

test("a failed profile read fails the profile stream and the exports use a fallback path", async () => {
	const page = fakePage({
		route: (path) =>
			path === `/user/${USER_ID}`
				? html("oops", `${ORIGIN}${path}`, 500)
				: signedInSite(path),
	});
	const h = harness(page, ALL);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.deepEqual(
		h.failures.map((f) => [f.stream, f.retryable]),
		[["profile", true]],
	);
	assert.ok(page.fetched.includes(`/user/${USER_ID}/profile/tick-export`));
	assert.equal(of(h, "ticks").length, 7);
	// No profile, no count: nothing shows that the export is whole.
	assert.equal(typed(h, "DETAIL_COVERAGE", "ticks").length, 0);
});

test("the time range is applied by the runtime and coverage counts only selected ticks", async () => {
	const page = fakePage({});
	const h = harness(page, ["ticks"]);
	h.ctx.isRecordSelected = (_stream, data) => String(data.date) >= "2026-01-01";
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	const coverage = typed(h, "DETAIL_COVERAGE", "ticks");
	assert.equal((coverage[0] as { considered?: number }).considered, 6);
});

test("classifyResponse treats a redirect to the sign-in page as signed out", () => {
	const outcome = classifyResponse(
		html("login", `${ORIGIN}/auth/login`),
		"csv",
		"the tick export",
	);
	assert.equal(outcome.ok, false);
	if (!outcome.ok) assert.equal(outcome.failure.code, AUTH_FAILED);
	const wrongType = classifyResponse(
		html("<html></html>", `${ORIGIN}${PROFILE_PATH}/tick-export`),
		"csv",
		"the tick export",
	);
	assert.equal(wrongType.ok, false);
	if (!wrongType.ok)
		assert.equal(wrongType.failure.code, "mountain_project_invalid_payload");
});

test("the session probe never navigates and reads window.ap.config", async () => {
	const signedIn = fakePage({});
	assert.equal(await probeMountainProjectSession(signedIn), true);
	const signedOut = fakePage({ config: { isLoggedIn: 0 } });
	assert.equal(await probeMountainProjectSession(signedOut), false);
	const elsewhere = fakePage({ origin: "https://appleid.apple.com" });
	assert.equal(await probeMountainProjectSession(elsewhere), false);
	assert.deepEqual(elsewhere.gotos, []);
});

test("hasMountainProjectSession lands on the site before probing", async () => {
	const page = fakePage({ origin: "https://www.onxmaps.com" });
	assert.equal(await hasMountainProjectSession(page), true);
	assert.deepEqual(page.gotos, [HOME_URL]);
});

// Long provider values: the former library-chosen caps (names/locations
// 500, location list 50, route-type list 20, rating 200, style/type 100,
// notes 100,000) must not reject a real record. Each test below includes
// a limit+1 value, so each fails on the capped base.
const longText = (length: number) => "é".repeat(length);
const baseTick = {
	id: "105700001:2026-10-04:1",
	date: "2026-10-04",
	route_id: "105700001",
	route_name: "Sample Corner",
	route_url: "https://www.mountainproject.com/route/105700001/sample-corner",
	rating: "5.10a",
	rating_code: 1000,
	location: ["Colorado", "Boulder", "Sample Crag"],
	avg_stars: 3.5,
	your_stars: 4,
	route_type: ["Sport"],
	your_rating: "5.10b",
	length_ft: 80,
	pitches: 1,
	style: "Lead",
	lead_style: "Redpoint",
	notes: "Warm-up lap.",
};
const baseSavedRoute = {
	id: "105700101",
	route_id: "105700101",
	route_name: "Sample Corner",
	route_url: "https://www.mountainproject.com/route/105700101/sample-corner",
	rating: "5.10a",
	rating_code: 1000,
	location: ["Colorado", "Boulder"],
	avg_stars: 3.5,
	your_stars: null,
	route_type: ["Sport"],
	your_rating: null,
	length_ft: 80,
	pitches: 1,
};
const baseProfile = {
	id: USER_ID,
	display_name: "Alex Example",
	profile_url: `${ORIGIN}${PROFILE_PATH}`,
	avatar_url: null,
	location: "Boulder, Colorado",
	member_since: "2020-01-01",
	tick_count: 7,
	todo_count: 2,
};

test("tick and saved-route text at and beyond the former caps round-trips in full", () => {
	for (const length of [499, 500, 501]) {
		const tick = { ...baseTick, route_name: longText(length) };
		assert.deepEqual(tickSchema.parse(tick), tick);
		const saved = { ...baseSavedRoute, route_name: longText(length) };
		assert.deepEqual(savedRouteSchema.parse(saved), saved);
	}
	for (const length of [199, 200, 201]) {
		for (const field of ["rating", "your_rating"] as const) {
			const tick = { ...baseTick, [field]: longText(length) };
			assert.deepEqual(tickSchema.parse(tick), tick);
			const saved = { ...baseSavedRoute, [field]: longText(length) };
			assert.deepEqual(savedRouteSchema.parse(saved), saved);
		}
	}
	for (const length of [99, 100, 101]) {
		for (const field of ["style", "lead_style"] as const) {
			const tick = { ...baseTick, [field]: longText(length) };
			assert.deepEqual(tickSchema.parse(tick), tick);
		}
	}
	for (const length of [99_999, 100_000, 100_001]) {
		const tick = { ...baseTick, notes: longText(length) };
		assert.deepEqual(tickSchema.parse(tick), tick);
	}
	// Multibyte beyond the cap in code units as well as bytes.
	const emoji = { ...baseTick, route_name: "🏔".repeat(501) };
	assert.deepEqual(tickSchema.parse(emoji), emoji);
});

test("location and route-type lists at and beyond the former caps round-trip in full", () => {
	for (const length of [499, 500, 501]) {
		const tick = { ...baseTick, location: [longText(length)] };
		assert.deepEqual(tickSchema.parse(tick), tick);
	}
	for (const count of [49, 50, 51]) {
		const location = Array.from({ length: count }, (_, i) => `Area ${i} é`);
		const tick = { ...baseTick, location };
		assert.deepEqual(tickSchema.parse(tick), tick);
		const saved = { ...baseSavedRoute, location };
		assert.deepEqual(savedRouteSchema.parse(saved), saved);
	}
	for (const length of [99, 100, 101]) {
		const tick = { ...baseTick, route_type: [longText(length)] };
		assert.deepEqual(tickSchema.parse(tick), tick);
	}
	for (const count of [19, 20, 21]) {
		const routeType = Array.from({ length: count }, (_, i) => `Type ${i} é`);
		const tick = { ...baseTick, route_type: routeType };
		assert.deepEqual(tickSchema.parse(tick), tick);
		const saved = { ...baseSavedRoute, route_type: routeType };
		assert.deepEqual(savedRouteSchema.parse(saved), saved);
	}
});

test("profile name and location at and beyond the former caps round-trip in full", () => {
	for (const length of [499, 500, 501]) {
		for (const field of ["display_name", "location"] as const) {
			const profile = { ...baseProfile, [field]: longText(length) };
			assert.deepEqual(profileSchema.parse(profile), profile);
		}
	}
	const emoji = { ...baseProfile, display_name: "🏔".repeat(501) };
	assert.deepEqual(profileSchema.parse(emoji), emoji);
});

test("a provider-style tick with long values is valid and wrong types are still rejected", () => {
	const fixture = {
		...baseTick,
		route_name: longText(501),
		location: Array.from({ length: 51 }, (_, i) => `Area ${i}`),
		route_type: Array.from({ length: 21 }, (_, i) => `Type ${i}`),
		notes: longText(100_001),
	};
	assert.deepEqual(tickSchema.parse(fixture), fixture);
	assert.equal(tickSchema.safeParse({ ...fixture, notes: 123 }).success, false);
	assert.equal(
		tickSchema.safeParse({ ...fixture, location: "Colorado" }).success,
		false,
	);
	assert.equal(
		profileSchema.safeParse({ ...baseProfile, display_name: 123 }).success,
		false,
	);
});

test("a tick with notes beyond the former cap is saved in full and the cursor advances; an unrepresentable row is a reported gap beside the cursor", async () => {
	const longNotes = longText(100_001);
	const page = fakePage({
		route: (path) =>
			path.includes("/tick-export")
				? csv(TICK_CSV.replace("Warm-up lap.", longNotes), `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	const h = harness(page, ["ticks"]);
	await collectMountainProject(h.ctx, { requestDelayMs: 0 });
	assert.equal(
		of(h, "ticks").find((r) => r.data.notes === longNotes)?.data.notes,
		longNotes,
	);
	assert.equal(typed(h, "SKIP_RESULT", "ticks").length, 0);
	assert.equal(typed(h, "STATE", "ticks").length, 1);

	const broken = TICK_CSV.replace(
		"https://www.mountainproject.com/route/105700002/sample-corner",
		"not-a-url",
	);
	const gapPage = fakePage({
		route: (path) =>
			path.includes("/tick-export")
				? csv(broken, `${ORIGIN}${path}`)
				: signedInSite(path),
	});
	const gap = harness(gapPage, ["ticks"]);
	await collectMountainProject(gap.ctx, { requestDelayMs: 0 });
	const skip = typed(gap, "SKIP_RESULT", "ticks");
	assert.equal((skip[0] as { reason?: string }).reason, "mountain_project_rows_deferred");
	assert.equal(typed(gap, "STATE", "ticks").length, 1);
});

test("full refresh replays the complete unchanged Mountain Project export", async () => {
	const first=harness(fakePage({}),ALL);
	await collectMountainProject(first.ctx,{requestDelayMs:0});
	const state=stateAfter(first);
	const ordinary=harness(fakePage({}),ALL,state);
	await collectMountainProject(ordinary.ctx,{requestDelayMs:0});
	assert.deepEqual(ordinary.records,[]);
	const full=harness(fakePage({}),ALL,state);
	await collectMountainProject({...full.ctx,collectionMode:"full_refresh"},{requestDelayMs:0});
	assert.deepEqual(full.records,first.records);
});

// The desktop app's full refresh and the phone replace a stored list with the
// one that arrives without a notice.
async function replacingSync(change: (profile: string) => string, empty = false) {
	const page = fakePage({
		route: (path) => {
			if (path === `/user/${USER_ID}`)
				return html(change(PROFILE_HTML), `${ORIGIN}${PROFILE_PATH}`);
			const answer = signedInSite(path);
			return empty && path.includes("-export")
				? csv(
						(path.includes("/tick-export") ? TICK_CSV : TODO_CSV).split("\n")[0] ?? "",
						`${ORIGIN}${path}`,
					)
				: answer;
		},
	});
	const h = harness(page, ALL);
	await collectMountainProject(
		{ ...h.ctx, collectionMode: "full_refresh", replacesLists: true },
		{ requestDelayMs: 0 },
	);
	return h;
}

const completeness = (h: Harness) =>
	["ticks", "saved_routes"].map(
		(stream) => typed(h, "DETAIL_COVERAGE", stream).length,
	);

test("with no count on the profile page, a replacing app is not told the lists are complete", async () => {
	const h = await replacingSync((profile) =>
		profile.replace("View All 7", "Ticks").replace("All 2", "To-Dos"),
	);
	assert.deepEqual(completeness(h), [0, 0]);
	assert.equal(of(h, "ticks").length, 7);
	assert.equal(of(h, "saved_routes").length, 2);
	assert.deepEqual(h.failures, []);
	for (const stream of ["ticks", "saved_routes"]) {
		assert.match(
			JSON.stringify(typed(h, "SKIP_RESULT", stream)),
			/could not be checked/,
		);
		assert.equal(typed(h, "STATE", stream).length, 1);
	}
});

test("with a matching count, a replacing app is told the lists are complete", async () => {
	const h = await replacingSync((profile) => profile);
	assert.deepEqual(completeness(h), [1, 1]);
	assert.equal(typed(h, "SKIP_RESULT", "ticks").length, 0);
});

test("a count of 0 is a count, not a missing one", async () => {
	const h = await replacingSync(
		(profile) => profile.replace("View All 7", "View All 0").replace("All 2", "All 0"),
		true,
	);
	assert.deepEqual(completeness(h), [1, 1]);
	assert.equal(typed(h, "SKIP_RESULT", "ticks").length, 0);
});

test("with a count above the export, a replacing app gets the shorter-list notice", async () => {
	const h = await replacingSync((profile) => profile.replace("View All 7", "View All 8"));
	assert.deepEqual(completeness(h), [0, 1]);
	assert.equal(
		(typed(h, "SKIP_RESULT", "ticks")[0] as { reason?: string }).reason,
		"export_shorter_than_profile_count",
	);
});

test("a rounded count is not said to be missing", async () => {
	const h = await replacingSync((profile) =>
		profile.replace("View All 7", "View All 1.2K").replace("All 2", "All 1.2K"),
	);
	assert.deepEqual(completeness(h), [0, 0]);
	const [said] = typed(h, "SKIP_RESULT", "ticks") as { message?: string }[];
	const shown = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	).reason_display_messages.mountain_project_count_unchecked_deferred;
	for (const sentence of [said?.message, shown]) {
		assert.match(String(sentence), /showed no exact count/);
	}
});
