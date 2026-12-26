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

	test(`a fault that Facebook calls temporary does not lose the place, ${host.name}`, async () => {
		const facebook = new FakeFacebook();
		facebook.fill("posts", 90);
		const memory = new HostMemory(host);
		await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		const before = JSON.stringify(memory.positions.posts);
		const place = (memory.positions.posts as { next_cursor: string })
			.next_cursor;
		facebook.trouble = ({ after }) =>
			String(after) === place ? "temporary" : null;
		facebook.now += 3_600_000;
		const failed = await memory.sync(
			facebook,
			{ name: "posts" },
			{ maxPages: 12 },
		);
		assert.equal(failed.complete, false);
		assert.equal(JSON.stringify(memory.positions.posts), before);

		facebook.trouble = () => null;
		facebook.now += 3_600_000;
		for (let n = 0; n < 3; n += 1)
			await memory.sync(facebook, { name: "posts" }, { maxPages: 12 });
		assert.equal(memory.rows.get("posts")?.size, 90);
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
				assert.deepEqual(memory.positions, before, JSON.stringify(scope));
				assert.ok(limited.notices.every((notice) => !notice.continuation));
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
