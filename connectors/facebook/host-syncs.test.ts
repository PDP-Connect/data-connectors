// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Several syncs in a row on each host. See connectors/_conformance/host-model/README.md. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { consentTimeFieldResolver } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	desktop,
	HOSTS,
	type Host,
	phone,
	server,
} from "../_conformance/host-model/hosts.ts";
import { assertPlaceMoves } from "../_conformance/host-model/moves-on.ts";
import {
	assertSyncs,
	type KnownFault,
	runSyncs,
	type SyncPlan,
	type SyncReport,
} from "../_conformance/host-model/run-syncs.ts";
import { PLACE_MAX_AGE_MS, RESTART_WAIT_MS } from "./collect.ts";
import {
	type Damage,
	everyList,
	FakeFacebook,
	HostMemory,
	manifest,
	type PlacedStream,
	type Trouble,
} from "./fake-facebook.ts";
import { validateRecord } from "./schemas.ts";

const LISTS: readonly PlacedStream[] = ["posts", "reactions", "comments"];
const DAY = 24 * 3600 * 1000;
/** The hosts that keep a place beside "more to come". The desktop app does not. */
const PLACE_HOSTS: readonly Host[] = [server, phone];

/** Syncs of one list, a day apart, with `pages` pages a sync after the first one. */
function plan(
	facebook: FakeFacebook,
	stream: PlacedStream = "posts",
	pages?: number,
): Omit<SyncPlan, "host"> {
	const collect = facebook.collect(pages ? everyList(pages) : undefined);
	return {
		manifest,
		streams: [stream],
		validateRecord,
		timeRangeFieldFor: consentTimeFieldResolver("facebook"),
		rows: () => ({ [stream]: facebook.readable(stream) }),
		collect: (ctx) => {
			facebook.now += DAY;
			return collect(ctx);
		},
	};
}

const storedAt = (report: SyncReport, sync: number, stream = "posts") =>
	report.syncs[sync - 1]?.stored[stream];

/** The desktop app forgets the place, so it reads the same first part each time. */
const DESKTOP_LIMIT = (stream: PlacedStream): KnownFault => ({
	check: "stuck",
	stream,
	why: "the desktop app drops a position that comes with a notice, so it reads only up to the page limit",
});

for (const host of HOSTS) {
	test(`900 posts arrive in one sync, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 900);
		const report = await runSyncs({ ...plan(facebook), host });
		assertSyncs(report);
		assert.equal(report.syncs.length, 1);
		assert.equal(facebook.requests.length, 299);
	});

	test(`60 pages are read whole by each of three syncs, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 177);
		const perSync: number[] = [];
		const base = plan(facebook);
		const report = await runSyncs({
			...base,
			host,
			collect: async (ctx) => {
				facebook.requests = [];
				await base.collect(ctx);
				perSync.push(facebook.requests.length + 1);
			},
			changes: {
				2: () => facebook.add("posts", 1),
				3: () => facebook.add("posts", 2),
			},
		});
		assertSyncs(report);
		assert.deepEqual(perSync, [59, 60, 60]);
		assert.ok(report.syncs.every((sync) => sync.complete.includes("posts")));
	});

	for (const stream of LISTS)
		test(`${stream} longer than one sync arrive over three syncs, new ones included, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			const perPage = stream === "posts" ? 3 : 25;
			facebook.fill(stream, 60 * perPage);
			const report = await runSyncs({
				...plan(facebook, stream, 25),
				host,
				changes: {
					2: () => {
						for (let n = 1; n <= perPage; n += 1) facebook.add(stream, n);
					},
				},
				maxSyncs: 5,
			});
			assertSyncs(report, host === desktop ? [DESKTOP_LIMIT(stream)] : []);
			assert.equal(storedAt(report, 1, stream), 26 * perPage);
			if (host !== desktop) {
				assert.equal(report.syncs.length, 3);
				assert.deepEqual(report.syncs[2]?.positions[stream], {});
			}
		});

	test(`a list of nothing but unreadable items fails and keeps its place, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const before = structuredClone(memory.positions);
		for (const item of facebook.items.posts) item.damage = "undated";
		const run = await memory.sync(
			facebook,
			{ name: "posts" },
			{ maxPages: 12 },
		);
		assert.equal(run.done.code, "stream_collection_failed");
		assert.deepEqual(memory.positions, before);
	});
}

// ─── Items that cannot be read ──────────────────────────────────────────

/** With 12 pages after the first, a sync reads 39 of these 60 posts. */
const DAMAGED_AT = {
	"first page": 1,
	"above the place": 20,
	"below the place": 45,
	"last page": -1,
};
const DAMAGES: readonly Damage[] = ["undated", "nameless", "errored", "binary"];

for (const [where, index] of Object.entries(DAMAGED_AT))
	for (const damage of DAMAGES)
		for (const host of HOSTS)
			test(`one ${damage} post on or near the ${where} does not stop the others and arrives once repaired, ${host.name}`, async () => {
				for (const pages of host === desktop ? [undefined] : [undefined, 12]) {
					const facebook = new FakeFacebook();
					facebook.fill("posts", 60);
					const broken = facebook.at("posts", index);
					broken.damage = damage;
					const report = await runSyncs({
						...plan(facebook, "posts", pages),
						host,
						changes: {
							4: () => {
								broken.damage = undefined;
							},
						},
						maxSyncs: 8,
					});
					assertSyncs(report);
					// Every other post was there before the repair.
					assert.equal(storedAt(report, 3), 59);
					assert.ok(
						report.syncs
							.slice(0, 3)
							.every((sync) => sync.complete.length === 0),
					);
				}
			});

test("a list read from the top to its end names its unreadable items in one notice, with the count", async () => {
	for (const host of HOSTS) {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 30);
		facebook.at("posts", 4).damage = "nameless";
		facebook.at("posts", 5).damage = "nameless";
		facebook.at("posts", 20).damage = "undated";
		const run = await new HostMemory(host).sync(facebook, { name: "posts" });
		assert.equal(run.done.status, "succeeded");
		assert.deepEqual(
			run.notices.map((notice) => notice.reason),
			["shape_check_failed"],
		);
		assert.match(run.notices[0]?.message ?? "", /^3 item/);
		assert.ok(!run.messages.some((message) => message.type === "STATE"));
	}
});

test("a desktop full refresh keeps 15 posts when it cannot read one, or stops at its limit", async () => {
	for (const what of ["undated", "nameless", "limit"] as const) {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 15);
		const memory = new HostMemory(desktop);
		await memory.sync(facebook, { name: "posts" });
		assert.equal(memory.rows.get("posts")?.size, 15);
		if (what !== "limit") facebook.at("posts", 7).damage = what;
		await memory.sync(
			facebook,
			{ name: "posts" },
			{ fullRefresh: true, ...(what === "limit" ? { maxPages: 2 } : {}) },
		);
		assert.equal(memory.rows.get("posts")?.size, 15);
	}
});

for (const host of HOSTS)
	test(`a page that always fails does not hide posts above the place for good, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		const memory = new HostMemory(host);
		const broken = facebook.at("posts", 62).rank;
		const sync = async () => {
			facebook.now += DAY;
			facebook.trouble = ({ after }) =>
				after !== null && after <= broken ? "server_error" : null;
			return memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		};
		await sync();
		// They appear between the top and the place, among posts read before.
		const ids = [10, 20, 30]
			.map((index) => facebook.at("posts", index))
			.map(
				({ rank, time }, n) =>
					facebook.add("posts", 1000 + n, { rank: rank - 0.5, time }).id,
			);
		const has = () => ids.every((id) => memory.rows.get("posts")?.has(id));
		let syncs = 0;
		while (!has() && syncs < 45) {
			await sync();
			syncs += 1;
		}
		assert.ok(has(), "all three arrived");
		assert.ok(syncs <= PLACE_MAX_AGE_MS / DAY + 1, `after ${syncs} syncs`);
	});

// ─── The place ──────────────────────────────────────────────────────────

for (const host of PLACE_HOSTS) {
	test(`the place keeps the count, and the notice beside it does not tell it, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		facebook.at("posts", 10).damage = "undated";
		const memory = new HostMemory(host);
		const run = await memory.sync(
			facebook,
			{ name: "posts" },
			{ maxPages: 12 },
		);
		assert.deepEqual(memory.positions.posts, {
			account: facebook.account,
			next_cursor: String(facebook.at("posts", 38).rank),
			newest_time: facebook.at("posts", 0).time,
			saved_at: new Date(facebook.now).toISOString(),
			unread: 1,
		});
		assert.deepEqual(
			run.notices.map((notice) => notice.reason),
			["facebook_list_deferred"],
		);
		assert.doesNotMatch(JSON.stringify(run.notices), /unread|not be read/);
		assert.ok(!run.messages.some((message) => message.type === "DETAIL_GAP"));
	});

	test(`a place that did not move stays word for word the same, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const before = memory.positions.posts;
		facebook.now += 3_600_000;
		// The limit ends this sync when it has just come back to the place.
		await memory.sync(facebook, { name: "posts" }, { maxPages: 2 });
		assert.deepEqual(memory.positions.posts, before);
		facebook.now += 3_600_000;
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		assert.notDeepEqual(memory.positions.posts, before);
	});

	test(`an unreadable post above the place does not move it at every sync, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		facebook.at("posts", 1).damage = "errored";
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const before = JSON.stringify(memory.positions.posts);
		for (let n = 0; n < 2; n += 1) {
			facebook.now += 3_600_000;
			const run = await memory.sync(facebook, { name: "posts" }, { maxPages: 2 });
			assert.equal(run.complete, false);
			assert.equal(JSON.stringify(memory.positions.posts), before);
		}
	});

	test(`a new unreadable post is not forgotten at the end of the list, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 180);
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		facebook.add("posts", 1, { damage: "errored" });
		facebook.now += 3_600_000;
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		for (let n = 2; n <= 13; n += 1) facebook.add("posts", n);
		facebook.now += 3_600_000;
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		facebook.now += 3_600_000;
		const run = await memory.sync(facebook, { name: "posts" }, { maxPages: 80 });
		assert.equal(run.complete, false);
	});

	test(`a pinned post does not hide new posts or the place, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		// Three years old, and shown above everything newer.
		facebook.add("posts", -26_000, { rank: Number.MAX_SAFE_INTEGER });
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const place = Number(
			(memory.positions.posts as { next_cursor: string }).next_cursor,
		);
		for (let hour = 1; hour <= 5; hour += 1) facebook.add("posts", hour);
		facebook.requests = [];
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const jump = facebook.requests.findIndex(({ after }) => after === place);
		assert.ok(jump > 0 && jump <= 5, `went on from the place, at ${jump}`);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		assert.deepEqual(memory.positions.posts, {});
		assert.equal(memory.rows.get("posts")?.size, 96);
	});

	test(`a place of another account, or of none, is no place and no wait, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		const cursor = {
			next_cursor: String(facebook.at("posts", 60).rank),
			newest_time: facebook.at("posts", 0).time,
			saved_at: new Date(facebook.now).toISOString(),
			unread: 0,
		};
		const restart = { restart: new Date(facebook.now).toISOString() };
		for (const place of [cursor, restart])
			for (const account of ["100999", undefined, 100476]) {
				const memory = new HostMemory(host);
				memory.positions.posts = { ...place, ...(account ? { account } : {}) };
				const run = await memory.sync(
					facebook,
					{ name: "posts" },
					{ maxPages: 12 },
				);
				assert.deepEqual(
					run.notices.map((notice) => notice.reason),
					["facebook_list_deferred"],
				);
				assert.deepEqual(
					[...(memory.rows.get("posts")?.keys() ?? [])],
					facebook.readable("posts").slice(0, 39),
				);
			}
	});

	for (const [stream, count] of [
		["posts", 90],
		["friends", 240],
	] as const)
		test(`a fault that Facebook calls temporary does not lose the place of ${stream}, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill(stream, count);
			const memory = new HostMemory(host);
			await memory.sync(facebook, { name: stream }, { maxPages: 12 });
			const before = JSON.stringify(memory.positions[stream]);
			const place = (memory.positions[stream] as { next_cursor: string })
				.next_cursor;
			facebook.trouble = ({ after }) =>
				String(after) === place ? "temporary" : null;
			facebook.now += 3_600_000;
			const failed = await memory.sync(
				facebook,
				{ name: stream },
				{ maxPages: 12 },
			);
			assert.equal(failed.complete, false);
			assert.equal(JSON.stringify(memory.positions[stream]), before);

			facebook.trouble = () => null;
			facebook.now += 3_600_000;
			for (let n = 0; n < 3; n += 1)
				await memory.sync(facebook, { name: stream }, { maxPages: 12 });
			assert.equal(memory.rows.get(stream)?.size, count);
		});

	for (const trouble of ["refused", "empty_end", "top_again"] as const) {
		test(`a cursor refused once (${trouble}) costs no post, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill("posts", 60);
			let refusals = 0;
			const base = plan(facebook, "posts", 12);
			let sync = 0;
			const report = await runSyncs({
				...base,
				host,
				collect: async (ctx) => {
					sync += 1;
					const place = (
						ctx.state.posts as { next_cursor?: string } | undefined
					)?.next_cursor;
					facebook.trouble = ({ after }) => {
						if (sync !== 2 || String(after) !== place || refusals > 0)
							return null;
						refusals += 1;
						return trouble;
					};
					await base.collect(ctx);
				},
				maxSyncs: 8,
			});
			assert.equal(refusals, 1);
			assertSyncs(report);
			assert.ok(
				"restart" in ((report.syncs[1]?.positions.posts ?? {}) as object),
				"the sync that was refused starts again at the top",
			);
		});

		test(`a cursor refused every time (${trouble}) still brings the posts up to the limit, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill("posts", 60);
			const memory = new HostMemory(host);
			const ends: string[] = [];
			for (let sync = 1; sync <= 6; sync += 1) {
				facebook.now += DAY;
				facebook.add("posts", sync);
				const place = (
					memory.positions.posts as { next_cursor?: string } | undefined
				)?.next_cursor;
				let asked = false;
				facebook.trouble = ({ after }) => {
					// The same cursor is good again when this sync itself was given it.
					if (asked || String(after) !== place) return null;
					asked = true;
					return trouble;
				};
				const run = await memory.sync(
					facebook,
					{ name: "posts" },
					{ maxPages: 12 },
				);
				assert.equal(run.done.status, "succeeded");
				ends.push(run.notices.map((notice) => notice.reason).join());
				const rows = memory.rows.get("posts");
				for (const item of facebook.items.posts.slice(0, 39))
					assert.ok(rows?.has(item.id), `sync ${sync} has ${item.id}`);
			}
			assert.deepEqual(ends, [
				"facebook_list_deferred",
				"facebook_reread_deferred",
				"facebook_list_deferred",
				"facebook_reread_deferred",
				"facebook_list_deferred",
				"facebook_reread_deferred",
			]);
		});
	}

	for (const trouble of ["timeout", "server_error", "bad_request"] as const)
		test(`a ${trouble} at the place fails the list and keeps the place, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill("posts", 60);
			const memory = new HostMemory(host);
			await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
			const before = structuredClone(memory.positions);
			const { next_cursor } = before.posts as { next_cursor: string };
			facebook.trouble = ({ after }) =>
				String(after) === next_cursor ? trouble : null;
			const run = await memory.sync(
				facebook,
				{ name: "posts" },
				{ maxPages: 12 },
			);
			assert.equal(run.done.code, "stream_collection_failed");
			assert.deepEqual(memory.positions, before);
			facebook.trouble = () => null;
			await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
			assert.deepEqual(memory.positions.posts, {});
			assert.equal(memory.rows.get("posts")?.size, 60);
		});

	test(`whole, limited, whole: a limited sync leaves the place alone, ${host.name}`, async () => {
		const at = (index: number): string =>
			new Date(facebookAt.at("posts", index).time * 1000).toISOString();
		const facebookAt = new FakeFacebook();
		facebookAt.fill("posts", 60);
		const scopes = [
			{ time_range: { since: at(20) } },
			{ time_range: { since: at(50) } },
			{ time_range: { until: at(5) } },
			{ resources: [facebookAt.at("posts", 2).id] },
			{ resources: ["999"] },
			{ fields: ["id", "create_time"] },
		];
		for (const scope of scopes)
			for (const start of ["place", "restart"] as const) {
				const facebook = new FakeFacebook();
				facebook.fill("posts", 60);
				const memory = new HostMemory(host);
				await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
				if (start === "restart")
					memory.positions.posts = {
						account: facebook.account,
						restart: new Date(facebook.now).toISOString(),
					};
				const before = structuredClone(memory.positions);
				const limited = await memory.sync(
					facebook,
					{ name: "posts", ...scope },
					{ maxPages: 12 },
				);
				assert.equal(limited.done.status, "succeeded");
				// It reads from the top: a jump to the place would leave out posts.
				if ("time_range" in scope && scope.time_range.since) {
					const sent = new Set(
						limited.messages.map((m) => m.type === "RECORD" && m.key),
					);
					for (const item of facebook.items.posts.slice(0, 21))
						assert.ok(sent.has(item.id), `sent ${item.id}`);
				}
				const { limited: own, ...whole } = memory.positions.posts as {
					limited?: { next_cursor?: string };
				};
				assert.deepEqual(whole, before.posts, JSON.stringify(scope));
				// Only a sync that did not reach its end has a place of its own.
				assert.equal(
					limited.notices.some((notice) => notice.continuation),
					own !== undefined,
				);
				facebook.now += DAY;
				facebook.requests = [];
				const wholeSyncs = start === "place" ? 1 : 2;
				for (let sync = 0; sync < wholeSyncs; sync += 1)
					await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
				assert.deepEqual(memory.positions.posts, {});
				if (start === "place") {
					// It went on from the place: far fewer pages than from the top.
					const { next_cursor } = before.posts as { next_cursor: string };
					const jump = facebook.requests.findIndex(
						({ after }) => String(after) === next_cursor,
					);
					assert.ok(jump >= 0 && jump <= 3, `went on at request ${jump}`);
				}
				for (const item of facebook.items.posts)
					assert.ok(memory.rows.get("posts")?.has(item.id));
			}
	});

	// ─── The chain of "more to come" ──────────────────────────────────────

	const forever: Record<string, (facebook: FakeFacebook) => void> = {
		"an item that can never be read": (facebook) => {
			facebook.at("posts", 7).damage = "undated";
		},
		"an item near the end that can never be read": (facebook) => {
			facebook.at("posts", -2).damage = "nameless";
		},
	};
	for (const [what, prepare] of Object.entries(forever))
		test(`the chain ends when each "more to come" starts the next sync: ${what}, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill("posts", 60);
			prepare(facebook);
			assert.deepEqual(await chain(facebook, host), [
				"facebook_list_deferred",
				"facebook_reread_deferred",
				"facebook_page_limit_reached",
			]);
			// A sync by hand after the wait reads the older part again.
			facebook.now += RESTART_WAIT_MS;
			assert.equal((await chain(facebook, host)).length, 3);
		});

	test(`the chain ends when each "more to come" starts the next sync: the cursor is always refused, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 60);
		assert.deepEqual(await chain(facebook, host, "refused"), [
			"facebook_list_deferred",
			"facebook_reread_deferred",
			"facebook_page_limit_reached",
		]);
	});
}

for (const host of HOSTS) {
	// The desktop app keeps no place, so it is tested without reaching the limit.
	const pages = host === desktop ? {} : { maxPages: 12 };

	for (const second of ["dated", "undated"] as const)
		test(`a first page of nothing but an old pinned post, then a page of ${second} posts: all arrive and "more to come" ends, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill("posts", 90);
			facebook.firstPage = 1;
			facebook.add("posts", -26_000, { rank: Number.MAX_SAFE_INTEGER });
			if (second === "undated")
				for (const index of [1, 2, 3])
					facebook.at("posts", index).damage = "undated";
			const memory = new HostMemory(host);
			await chain(facebook, host, undefined, memory, pages);
			for (const id of facebook.readable("posts"))
				assert.ok(memory.rows.get("posts")?.has(id), id);
			for (const item of facebook.items.posts) item.damage = undefined;
			facebook.now += RESTART_WAIT_MS;
			await chain(facebook, host, undefined, memory, pages);
			assert.equal(memory.rows.get("posts")?.size, 91);
			assert.deepEqual(memory.positions.posts, {});
		});

	test(`account A stops at its limit, then account B syncs, then A again: nobody misses a post, ${host.name}`, async () => {
		const a = new FakeFacebook("100476", 5_000_000);
		const b = new FakeFacebook("100999", 6_000_000);
		a.fill("posts", 90);
		b.fill("posts", 90);
		const lacks = (facebook: FakeFacebook): string[] =>
			facebook
				.readable("posts")
				.filter((id) => !memory.rows.get("posts")?.has(id));
		const memory = new HostMemory(host);
		await memory.sync(a, { name: "posts" }, pages);
		await chain(b, host, undefined, memory, pages);
		assert.deepEqual(lacks(b), []);
		await memory.sync(b, { name: "posts" }, pages);
		await chain(a, host, undefined, memory, pages);
		assert.deepEqual(lacks(a), []);
	});
}

/** Lists that show which items rule on what is new at the top, and how many posts come between two syncs. */
const HEADS: Readonly<Record<string, (facebook: FakeFacebook) => number>> = {
	"a post far down with a newer date than the top": (facebook) => {
		const { rank } = facebook.at("posts", 34);
		facebook.add("posts", 1000, { rank: rank - 1 });
		return 36;
	},
	"a pinned old post, then 35 posts without a date": (facebook) => {
		facebook.firstPage = 1;
		facebook.add("posts", -26_000, { rank: Number.MAX_SAFE_INTEGER });
		for (let index = 1; index <= 35; index += 1)
			facebook.at("posts", index).damage = "undated";
		return 0;
	},
	"every fifth post without a date": (facebook) => {
		for (let index = 4; index < 180; index += 5)
			facebook.at("posts", index).damage = "undated";
		return 0;
	},
};

for (const host of PLACE_HOSTS)
	for (const [name, shape] of Object.entries(HEADS))
		test(`${name}: every post arrives and "more to come" ends, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill("posts", 180);
			const added = shape(facebook);
			const memory = new HostMemory(host);
			// Far enough down that the next sync meets enough dated posts above it.
			await memory.sync(facebook, { name: "posts" }, { maxPages: 24 });
			for (let n = 1; n <= added; n += 1) facebook.add("posts", n);
			await chain(facebook, host, undefined, memory, { maxPages: 40 });
			for (const id of facebook.readable("posts"))
				assert.ok(memory.rows.get("posts")?.has(id), id);
		});

test("the account id stands in the saved place and nowhere else", async (t) => {
	const lines: string[] = [];
	t.mock.method(process.stderr, "write", (line: unknown) => {
		lines.push(String(line));
		return true;
	});
	const facebook = new FakeFacebook();
	for (const stream of LISTS) facebook.fill(stream, 400);
	facebook.at("posts", 5).damage = "errored";
	facebook.at("posts", 6).damage = "undated";
	const told: unknown[] = [];
	const reasons = new Set<string>();
	const sync = async (memory: HostMemory, stream: string) => {
		const run = await memory.sync(facebook, { name: stream }, { maxPages: 12 });
		told.push(run.done, run.error);
		for (const message of run.messages)
			if (message.type !== "RECORD" && message.type !== "STATE")
				told.push(message);
		for (const notice of run.notices) reasons.add(notice.reason);
	};
	for (const host of PLACE_HOSTS) {
		const memory = new HostMemory(host);
		await sync(memory, "posts");
		const { account, next_cursor } = memory.positions.posts as Record<
			string,
			string
		>;
		assert.equal(account, facebook.account);
		facebook.trouble = ({ after }) =>
			String(after) === next_cursor ? "refused" : null;
		await sync(memory, "posts");
		facebook.trouble = () => null;
		memory.positions.posts = {
			account,
			restart: new Date(facebook.now).toISOString(),
		};
		await sync(memory, "posts");
		// The address of the activity log holds the id, and the browser tells it.
		facebook.cannotOpen = "comments";
		await sync(memory, "comments");
		facebook.cannotOpen = null;
	}
	assert.deepEqual([...reasons].sort(), [
		"facebook_list_deferred",
		"facebook_page_limit_reached",
		"facebook_reread_deferred",
		"stream_collection_failed",
	]);
	assert.ok(lines.some((line) => line.includes("saved_place_refused")));
	assert.doesNotMatch(JSON.stringify([told, lines]), /100476/);
});

/** Starts the next sync as long as the last one said there is more to come. */
async function chain(
	facebook: FakeFacebook,
	host: Host,
	atPlace?: Trouble,
	memory = new HostMemory(host),
	options: { maxPages?: number } = { maxPages: 12 },
): Promise<string[]> {
	const reasons: string[] = [];
	for (let more = true; more; ) {
		assert.ok(reasons.length < 10, `no end: ${reasons.join()}`);
		facebook.now += 3600 * 1000;
		const place = (
			memory.positions.posts as { next_cursor?: string } | undefined
		)?.next_cursor;
		let asked = false;
		facebook.trouble = ({ after }) => {
			if (!atPlace || asked || String(after) !== place) return null;
			asked = true;
			return atPlace;
		};
		const run = await memory.sync(facebook, { name: "posts" }, options);
		reasons.push(...run.notices.map((notice) => notice.reason));
		more = run.notices.some((notice) => notice.continuation);
	}
	return reasons;
}

// ─── Friends and groups over several syncs ──────────────────────────────

const UNDATED: readonly PlacedStream[] = ["friends", "groups"];
const PER_PAGE = { friends: 8, groups: 20 } as Record<string, number>;

type Run = Awaited<ReturnType<HostMemory["sync"]>>;

const idsSent = (run: Run): string[] =>
	run.messages.flatMap((message) =>
		message.type === "RECORD" ? [String(message.key)] : [],
	);
const claimsWholeList = (run: Run): boolean =>
	run.messages.some((message) => message.type === "DETAIL_COVERAGE");
const goesOn = (run: Run): boolean =>
	run.notices.some((notice) => notice.continuation);
const cursorOf = (memory: HostMemory, stream: string): string | undefined =>
	(memory.positions[stream] as { next_cursor?: string } | undefined)
		?.next_cursor;

/** Syncs with this scope, an hour apart, until none says "more to come". */
async function drain(
	memory: HostMemory,
	facebook: FakeFacebook,
	scope: Parameters<HostMemory["sync"]>[1],
	maxPages = 12,
): Promise<{ runs: Run[]; sent: Set<string> }> {
	const runs: Run[] = [];
	const sent = new Set<string>();
	for (let more = true; more; ) {
		assert.ok(runs.length < 15, "it does not end");
		facebook.now += 3_600_000;
		const run = await memory.sync(facebook, scope, { maxPages });
		assert.equal(run.done.status, "succeeded");
		for (const id of idsSent(run)) sent.add(id);
		runs.push(run);
		more = goesOn(run);
	}
	return { runs, sent };
}

for (const stream of UNDATED) {
	const perPage = PER_PAGE[stream] ?? 0;

	for (const host of HOSTS)
		test(`${stream} longer than one sync arrive over three syncs, a new one included, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill(stream, 60 * perPage);
			const report = await runSyncs({
				...plan(facebook, stream, 25),
				host,
				changes: { 2: () => facebook.add(stream, 1) },
				maxSyncs: 5,
			});
			assertSyncs(report, host === desktop ? [DESKTOP_LIMIT(stream)] : []);
			assert.equal(storedAt(report, 1, stream), 26 * perPage);
			if (host !== desktop) {
				assert.equal(report.syncs.length, 3);
				assert.deepEqual(report.syncs[2]?.positions[stream], {});
			}
		});

	for (const host of PLACE_HOSTS) {
		test(`${stream}: each sync goes on at the cursor, only a reading in one sync claims the whole list, and the next reading finds what was added, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill(stream, 30 * perPage);
			const memory = new HostMemory(host);
			const first = await memory.sync(
				facebook,
				{ name: stream },
				{ maxPages: 12 },
			);
			assert.ok(goesOn(first) && !claimsWholeList(first));
			// More than the page itself shows, so this reading cannot see them all.
			const added = Array.from(
				{ length: 2 * perPage },
				(_, n) => facebook.add(stream, n + 1).id,
			);
			const place = cursorOf(memory, stream);
			facebook.requests = [];
			const { runs } = await drain(memory, facebook, { name: stream });
			assert.equal(String(facebook.requests[0]?.after), place);
			assert.ok(!runs.some(claimsWholeList));
			assert.deepEqual(memory.positions[stream], {});
			const lacks = () =>
				facebook
					.readable(stream)
					.filter((id) => !memory.rows.get(stream)?.has(id));
			assert.deepEqual(lacks().sort(), added.slice(0, perPage).sort());
			const again = await memory.sync(facebook, { name: stream });
			assert.ok(claimsWholeList(again) && !goesOn(again));
			assert.deepEqual(lacks(), []);
		});

		test(`${stream}: a place of another account, or 30 days old, starts at the top, ${host.name}`, async () => {
			for (const what of ["account", "age"] as const) {
				const facebook = new FakeFacebook();
				facebook.fill(stream, 30 * perPage);
				const memory = new HostMemory(host);
				await memory.sync(facebook, { name: stream }, { maxPages: 12 });
				const place = cursorOf(memory, stream);
				if (what === "age") facebook.now += PLACE_MAX_AGE_MS;
				else
					memory.positions[stream] = {
						...(memory.positions[stream] as object),
						account: "100999",
					};
				facebook.requests = [];
				const run = await memory.sync(
					facebook,
					{ name: stream },
					{ maxPages: 12 },
				);
				assert.ok(
					!facebook.requests.some(({ after }) => String(after) === place),
				);
				assert.deepEqual(
					idsSent(run),
					facebook.readable(stream).slice(0, 13 * perPage),
				);
			}
		});

		for (const trouble of ["refused", "empty_end", "top_again"] as const)
			test(`${stream}: a cursor refused once (${trouble}) starts at the top in the same sync and costs nothing, ${host.name}`, async () => {
				const facebook = new FakeFacebook();
				facebook.fill(stream, 20 * perPage);
				const memory = new HostMemory(host);
				await memory.sync(facebook, { name: stream }, { maxPages: 12 });
				const place = cursorOf(memory, stream);
				let refusals = 0;
				facebook.trouble = ({ after }) =>
					String(after) === place && refusals++ === 0 ? trouble : null;
				facebook.now += DAY;
				const run = await memory.sync(
					facebook,
					{ name: stream },
					{ maxPages: 12 },
				);
				assert.equal(refusals, 1);
				assert.equal(run.done.status, "succeeded");
				assert.deepEqual(
					idsSent(run),
					facebook.readable(stream).slice(0, 13 * perPage),
				);
				facebook.trouble = () => null;
				facebook.now += DAY;
				await drain(memory, facebook, { name: stream });
				assert.equal(memory.rows.get(stream)?.size, 20 * perPage);
				assert.deepEqual(memory.positions[stream], {});
			});
	}
}

// ─── A limited sync goes on too ─────────────────────────────────────────

const timeOf = (facebook: FakeFacebook, index: number): string =>
	new Date(facebook.at("posts", index).time * 1000).toISOString();

for (const host of PLACE_HOSTS) {
	for (const stream of ["posts", "comments"] as const)
		test(`${stream}: an unreadable item and items outside the dates do not stop the place, ${host.name}`, async () => {
			const facebook = new FakeFacebook();
			facebook.fill(stream, stream === "posts" ? 60 : 500);
			const items = facebook.items[stream];
			const refused = facebook.at(stream, 7);
			refused.damage = "undated";
			const [newer, last, older] = [
				facebook.at(stream, 0),
				facebook.at(stream, -2),
				facebook.at(stream, -1),
			];
			const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
			const wanted = items
				.filter((item) => ![refused, newer, older].includes(item))
				.map(({ id }) => id);
			const { rows: _rows, streams: _streams, ...rest } = plan(
				facebook,
				stream,
				12,
			);
			await assertPlaceMoves({
				...rest,
				host,
				newer: newer.id,
				older: older.id,
				refused: refused.id,
				stream: {
					name: stream,
					time_range: { since: iso(last.time), until: iso(newer.time) },
				},
				wanted: () => wanted,
			});
		});

	for (const honorsDates of [true, false])
		for (const [what, from, to] of [
			["a start date", 0, 100],
			["an end date", 20, 120],
			["both dates", 20, 100],
		] as const)
			test(`posts with ${what} arrive over several syncs, date filter ${honorsDates ? "applied" : "ignored"}, ${host.name}`, async () => {
				const facebook = new FakeFacebook();
				facebook.fill("posts", 120);
				facebook.honorsDates = honorsDates;
				// Posts `from` to `to`: the end date is not included.
				const time_range = {
					...(to < 120 ? { since: timeOf(facebook, to - 1) } : {}),
					...(from > 0 ? { until: timeOf(facebook, from - 1) } : {}),
				};
				const memory = new HostMemory(host);
				const { runs, sent } = await drain(memory, facebook, {
					name: "posts",
					time_range,
				});
				assert.ok(runs.length > 1, "longer than one sync");
				assert.deepEqual(
					[...sent].sort(),
					facebook.readable("posts").slice(from, to).sort(),
				);
				assert.equal(facebook.strayCursors, 0);
				assert.deepEqual(memory.positions.posts, {});
			});

	test(`a list limited to some fields arrives over several syncs, ${host.name}`, async () => {
		for (const [stream, count, fields] of [
			["posts", 100, ["id", "create_time"]],
			["friends", 200, ["id", "name"]],
		] as const) {
			const facebook = new FakeFacebook();
			facebook.fill(stream, count);
			const { runs, sent } = await drain(new HostMemory(host), facebook, {
				name: stream,
				fields: [...fields],
			});
			assert.ok(runs.length > 1);
			assert.equal(sent.size, count);
		}
	});

	test(`a place made under limits is never used by a sync that asks for more, ${host.name}`, async () => {
		const facts = new FakeFacebook();
		facts.fill("posts", 120);
		const since = (index: number) => ({ since: timeOf(facts, index) });
		const some = ["id", "create_time"];
		const cases: [object, object, number][] = [
			// First, then the wider one, and how many posts from the top it wants.
			[{ time_range: since(80) }, {}, 120],
			[{ time_range: since(80) }, { time_range: since(110) }, 111],
			[{ time_range: { until: timeOf(facts, 20) } }, {}, 120],
			[
				{ time_range: { until: timeOf(facts, 20) } },
				{ time_range: since(110) },
				111,
			],
			[{ fields: some }, {}, 120],
			[{ fields: some }, { fields: [...some, "text"] }, 120],
			[{ time_range: since(80), fields: some }, { time_range: since(80) }, 81],
			[{ resources: [facts.at("posts", 90).id] }, {}, 120],
		];
		for (const honorsDates of [true, false])
			for (const [first, wider, wanted] of cases) {
				const facebook = new FakeFacebook();
				facebook.fill("posts", 120);
				facebook.honorsDates = honorsDates;
				const memory = new HostMemory(host);
				const run = await memory.sync(
					facebook,
					{ name: "posts", ...first },
					{ maxPages: 12 },
				);
				assert.ok(goesOn(run), JSON.stringify(first));
				const { sent } = await drain(memory, facebook, {
					name: "posts",
					...wider,
				});
				for (const id of facebook.readable("posts").slice(0, wanted))
					assert.ok(sent.has(id), `${JSON.stringify([first, wider])}: ${id}`);
				assert.equal(facebook.strayCursors, 0);
			}
	});

	for (const stream of ["posts", "comments", "reactions"] as const)
		for (const honorsDates of [true, false])
			test(`${stream} moving end date drains the same older list, dates=${honorsDates}, ${host.name}`, async () => {
				const facebook = new FakeFacebook();
				facebook.fill(stream, stream === "posts" ? 120 : 500);
				facebook.honorsDates = honorsDates;
				const memory = new HostMemory(host);
				const sent = new Set<string>();
				const oldBoundary = facebook.at(stream, 19);
				let until = oldBoundary.time * 1000;
				let more = true;
				for (let part = 0; more; part += 1) {
					assert.ok(part < 15, "moving end never drains");
					facebook.now += DAY;
					if (part > 0) {
						if (part !== 2 || !honorsDates) until += DAY;
						facebook.add(stream, part);
					}
					const run = await memory.sync(
						facebook,
						{
							name: stream,
							time_range: { until: new Date(until).toISOString() },
						},
						{ maxPages: 12 },
					);
					assert.equal(run.done.status, "succeeded");
					const ids = idsSent(run);
					assert.equal(new Set(ids).size, ids.length);
					for (const id of ids) sent.add(id);
					if (part === 0) {
						assert.ok(!sent.has(oldBoundary.id));
						assert.ok(goesOn(run));
					} else assert.ok(sent.has(oldBoundary.id));
					more = goesOn(run);
				}
				assert.deepEqual(
					[...sent].sort(),
					facebook.items[stream]
						.filter((item) => item.time * 1000 < until)
						.map((item) => item.id)
						.sort(),
				);
				assert.equal(facebook.strayCursors, 0);
				assert.deepEqual(memory.positions[stream], {});
			});

	test(`a limited sync with other dates does not use the cursor of a dated query, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 120);
		facebook.honorsDates = true;
		const until = timeOf(facebook, 19);
		const memory = new HostMemory(host);
		await memory.sync(
			facebook,
			{ name: "posts", time_range: { until } },
			{ maxPages: 12 },
		);
		// It asks for less, but its query names a start date too.
		const { sent } = await drain(memory, facebook, {
			name: "posts",
			time_range: { since: timeOf(facebook, 99), until },
		});
		assert.deepEqual(
			[...sent].sort(),
			facebook.readable("posts").slice(20, 100).sort(),
		);
		assert.equal(facebook.strayCursors, 0);
	});

	test(`an unfinished reading of the whole list keeps its place through limited syncs, and both places stay, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 120);
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const before = structuredClone(memory.positions.posts) as object;
		const scope = {
			name: "posts",
			time_range: { since: timeOf(facebook, 100) },
		};
		await memory.sync(facebook, scope, { maxPages: 12 });
		const { limited, ...whole } = memory.positions.posts as {
			limited?: object;
		};
		assert.ok(limited);
		assert.deepEqual(whole, before);
		// The whole list goes on, and the limited place stays beside it.
		facebook.now += 3_600_000;
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const later = memory.positions.posts as { limited?: object };
		assert.deepEqual(later.limited, limited);
		const { limited: _limited, ...moved } = later;
		await drain(memory, facebook, scope);
		assert.deepEqual(memory.positions.posts, moved);
		await drain(memory, facebook, { name: "posts" });
		assert.deepEqual(memory.positions.posts, {});
		assert.equal(memory.rows.get("posts")?.size, 120);
	});
}

test("a full refresh in the middle of a long list starts at the top, and the syncs after it finish it, server", async () => {
	for (const stream of [...LISTS, ...UNDATED]) {
		const facebook = new FakeFacebook();
		const perPage = stream === "posts" ? 3 : (PER_PAGE[stream] ?? 25);
		facebook.fill(stream, 30 * perPage);
		const memory = new HostMemory(server);
		await memory.sync(facebook, { name: stream }, { maxPages: 12 });
		const place = cursorOf(memory, stream);
		assert.ok(place);
		facebook.requests = [];
		facebook.now += 3_600_000;
		const refresh = await memory.sync(
			facebook,
			{ name: stream },
			{ fullRefresh: true, maxPages: 12 },
		);
		assert.ok(!facebook.requests.some(({ after }) => String(after) === place));
		const sent = new Set(idsSent(refresh));
		assert.equal(sent.size, 13 * perPage);
		for (const id of (await drain(memory, facebook, { name: stream })).sent)
			sent.add(id);
		assert.equal(sent.size, 30 * perPage, stream);
		assert.deepEqual(memory.positions[stream], {});
	}
});

// ─── A sync Facebook stops partway keeps its place ──────────────────────

/** Facebook answers three pages of a sync, then fails the fourth request. */
function failsEveryFourthPage(facebook: FakeFacebook, every = 4): void {
	let asked = 0;
	facebook.trouble = () => (++asked % every === 0 ? "server_error" : null);
}

for (const host of PLACE_HOSTS) {
	test(`friends stopped partway by Facebook go on from there next sync, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("friends", 240);
		failsEveryFourthPage(facebook);
		const memory = new HostMemory(host);
		const { runs } = await drain(memory, facebook, { name: "friends" });
		assert.ok(runs.length > 1, "longer than one stopped sync");
		assert.equal(memory.rows.get("friends")?.size, 240);
		assert.deepEqual(memory.positions.friends, {});
	});

	test(`a limited sync stopped partway keeps its own place and the whole list's, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 120);
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const before = structuredClone(memory.positions.posts) as object;
		const scope = { name: "posts", fields: ["id", "create_time"] };
		// The head of a dated list spends three requests before the place.
		failsEveryFourthPage(facebook, 8);
		const { runs } = await drain(memory, facebook, scope);
		assert.ok(runs.length > 1, "longer than one stopped sync");
		// The limited reading ended, so only the whole list's place is left,
		// exactly as it was before the limited syncs.
		assert.deepEqual(memory.positions.posts, before);
		facebook.trouble = () => null;
		await drain(memory, facebook, { name: "posts" });
		assert.equal(memory.rows.get("posts")?.size, 120);
		assert.deepEqual(memory.positions.posts, {});
	});

	test(`a page Facebook refuses is not kept as the place, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("friends", 240);
		let asked = 0;
		facebook.trouble = () => (++asked === 4 ? "bad_request" : null);
		const memory = new HostMemory(host);
		const failed = await memory.sync(facebook, { name: "friends" });
		assert.equal(failed.complete, false);
		assert.equal(
			(memory.positions.friends as { next_cursor?: string } | undefined)
				?.next_cursor,
			undefined,
			"a place there could be refused in every later sync",
		);
		await drain(memory, facebook, { name: "friends" });
		assert.equal(memory.rows.get("friends")?.size, 240);
	});
}
