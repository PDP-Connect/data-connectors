// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Many syncs in a row over a long budget history, stopped at random places.
 * The host model keeps between them only what each app would keep. As in YNAB,
 * an edit changes the balance of that month and of every later one, and YNAB
 * names only the month of the edit.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	consentTimeFieldResolver,
	type DetailGapStartEntry,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	desktop,
	HOSTS,
	type Host,
	phone,
	server,
} from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { MONTHS_PER_SYNC, type YnabRequest, ynabCollect } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CATEGORY = "33333333-3333-4333-8333-333333333333";
const MONTHS = 120;
const STREAMS = ["months", "month_categories"];
/** Months that a sync asks for again although it has them, for each budget. */
const AGAIN = 3;

function random(seed: number) {
	let state = seed >>> 0;
	return (n: number) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
}

/** `count` months up to this one, and `ahead` after it. */
function monthsAround(count: number, ahead = 0): string[] {
	const now = new Date();
	return Array.from({ length: count + ahead }, (_, i) =>
		new Date(
			Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - count + 1 + i, 1),
		)
			.toISOString()
			.slice(0, 10),
	);
}

const CALENDAR = monthsAround(MONTHS);
const month = (at: number): string => CALENDAR.at(at) ?? "";

function madeUpYnab(
	budgets: readonly string[] | Record<string, readonly string[]> = [A, B],
) {
	let clock = 10;
	const calendars: [string, readonly string[]][] = Array.isArray(budgets)
		? budgets.map((id) => [id, CALENDAR])
		: Object.entries(budgets);
	const data = new Map(
		calendars.map(([id, months]) => [
			id,
			new Map(months.map((day) => [day, { changed: 10, edits: 0 }])),
		]),
	);
	/** When YNAB last named a deleted month; only a list of changes does. */
	const deleted = new Map<string, number>();
	/** Months (`budget:day`), or budgets whose list of months is damaged. */
	const failing = new Set<string>();
	const read: string[] = [];
	/** Called before each month is answered. */
	let before: (nth: number) => void = () => {};
	let nth = 0;
	const balance = (budget: string, day: string): number =>
		[...(data.get(budget) ?? [])]
			.filter(([other]) => other <= day)
			.reduce((sum, [, { edits }]) => sum + edits, 0);
	const wire = (day: string) => ({
		month: day,
		income: 0,
		budgeted: 0,
		activity: 0,
		to_be_budgeted: 0,
		deleted: false,
	});
	const answer = (path: string, since: number): unknown => {
		if (path === "/budgets")
			return { budgets: [...data.keys()].map((id) => ({ id, name: "Home" })) };
		const [, , budget = "", resource, day] = path.split("/");
		if (resource === "accounts")
			return { accounts: [], server_knowledge: clock };
		if (resource === "transactions")
			return { transactions: [], server_knowledge: clock };
		assert.equal(resource, "months", path);
		if (day === undefined && failing.has(budget))
			throw new SyntaxError("not JSON");
		if (day === undefined)
			return {
				months: [
					...[...(data.get(budget) ?? [])]
						.filter(([, { changed }]) => changed > since)
						.map(([other]) => wire(other)),
					...(since > 0 && (deleted.get(budget) ?? 0) > since
						? [{ ...wire("1999-01-01"), deleted: true }]
						: []),
				],
				server_knowledge: clock,
			};
		nth += 1;
		before(nth);
		read.push(`${budget}:${day}`);
		if (failing.has(`${budget}:${day}`))
			throw new Error("ynab_http_404 [endpoint /budgets/{id}/months/{month}]");
		return {
			month: {
				...wire(day),
				categories: [
					{
						id: CATEGORY,
						name: "Groceries",
						hidden: false,
						deleted: false,
						budgeted: 0,
						activity: 0,
						balance: balance(budget, day),
					},
				],
			},
		};
	};
	const request: YnabRequest = async <T>(
		path: string,
		_token: string,
		options?: { knowledge?: number },
	): Promise<T> => ({ data: answer(path, options?.knowledge ?? 0) }) as T;
	return {
		data,
		failing,
		read,
		request,
		edit(budget: string, day: string) {
			clock += 1;
			const entry = data.get(budget)?.get(day);
			if (entry) entry.edits += 1;
			else data.get(budget)?.set(day, { changed: clock, edits: 1 });
			if (entry) entry.changed = clock;
		},
		/** A month that no app ever read goes away. */
		deleteMonth(budget: string) {
			clock += 1;
			deleted.set(budget, clock);
		},
		beginSync(hook: (nth: number) => void = () => {}) {
			nth = 0;
			before = hook;
		},
		truth: () =>
			new Map(
				[...data].flatMap(([budget, days]) =>
					[...days.keys()].map(
						(day) =>
							[`${budget}:${day}:${CATEGORY}`, balance(budget, day)] as const,
					),
				),
			),
	};
}

type Ynab = ReturnType<typeof madeUpYnab>;

function app(host: Host, ynab: Ynab, streams = STREAMS) {
	const kept = {
		gaps: new Map<string, DetailGapStartEntry>(),
		positions: {} as Record<string, unknown>,
	};
	const stored = new Map<string, unknown>();
	return {
		kept,
		stored,
		async sync(
			hook?: (nth: number) => void,
			{ fullRefresh = false }: { fullRefresh?: boolean } = {},
		) {
			ynab.beginSync(hook);
			const from = ynab.read.length;
			const run = await runOnce(
				{
					host,
					manifest: MANIFEST,
					streams,
					validateRecord,
					timeRangeFieldFor: consentTimeFieldResolver("ynab"),
					collect: (ctx) =>
						ynabCollect(
							{
								...ctx,
								credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "made-up" },
							},
							ynab.request,
						),
				},
				kept,
				fullRefresh,
			);
			const decision = host.decide(run);
			if (decision.replaced.includes("month_categories")) stored.clear();
			for (const m of run.messages) {
				if (m.type === "RECORD" && m.stream === "month_categories")
					if (decision.rows) stored.set(String(m.key), m.data.balance);
				if (m.type === "STATE" && decision.positions.includes(m.stream))
					kept.positions[m.stream] = m.cursor;
			}
			const said = run.messages.flatMap((m) =>
				(m.type === "SKIP_RESULT" || m.type === "PROGRESS") &&
				m.stream === "month_categories"
					? [m.message]
					: [],
			);
			return {
				// The desktop app would drop the place for a notice, so there only
				// the words of the sync tell that months are missing.
				complete:
					decision.complete.includes("month_categories") &&
					!said.some((words) => /the next syncs? /.test(words ?? "")),
				end: run.error ?? run.done.status,
				read: ynab.read.slice(from),
				said,
				messages: run.messages,
			};
		},
		/** Undisturbed syncs until the app shows the months as complete. */
		async finish(atMost: number) {
			for (let syncs = 1; syncs <= atMost; syncs += 1)
				if ((await this.sync()).complete) return syncs;
			return assert.fail(`${host.name}: not complete after ${atMost} syncs`);
		},
		assertAll() {
			assert.deepEqual(
				[...stored].sort(),
				[...ynab.truth()].sort(),
				`${host.name}: every month with its newest amounts`,
			);
		},
	};
}

test("phone: a paused walk with a refused month does not claim a complete continuation", async () => {
	const ynab = madeUpYnab([A]);
	const bad = `${A}:${month(2)}`;
	ynab.failing.add(bad);
	const one = app(phone, ynab);
	const first = await one.sync();
	assert.equal(first.complete, false);
	const notice = first.messages.find(
		(m) => m.type === "SKIP_RESULT" && m.stream === "month_categories",
	);
	assert.ok(notice && notice.type === "SKIP_RESULT");
	assert.equal(notice.reason, "ynab_months_unread_deferred");
	assert.equal(notice.continuation, undefined);
	assert.match(notice.message ?? "", /did not give 1 month/);
	assert.equal(one.stored.size, MONTHS_PER_SYNC - 1);
	assert.ok(one.kept.positions.month_categories);
});

/** The process ends without a word, as when a person stops the sync. */
const stopAt = (at: number) => (nth: number) => {
	if (nth === at) throw new Error("ynab_auth_failed");
};
const slowDownAt = (at: number) => (nth: number) => {
	if (nth === at) throw new Error("ynab_rate_limited");
};

for (const host of HOSTS) {
	test(`${host.name}: 120 months of two budgets arrive in a few syncs that end by themselves`, async () => {
		const ynab = madeUpYnab();
		const one = app(host, ynab);
		const first = await one.sync();
		assert.equal(first.end, "succeeded");
		assert.equal(first.read.length, MONTHS_PER_SYNC);
		assert.equal(first.complete, false);
		assert.match(first.said.join(), /too long for one sync/);
		await one.finish(5);
		one.assertAll();
		assert.ok(ynab.read.length <= 2 * MONTHS + 5 * 2 * AGAIN);

		// Afterwards only the last months, and what changed.
		assert.ok((await one.sync()).read.length <= 2 * AGAIN);
		ynab.edit(B, month(-10));
		const later = await one.sync();
		assert.ok(later.complete);
		assert.ok(later.read.length <= 10 + AGAIN);
		one.assertAll();
	});

	for (const at of [2, 41, MONTHS_PER_SYNC]) {
		test(`${host.name}: a slow-down at month ${at} keeps the months before it`, async () => {
			const ynab = madeUpYnab([A]);
			const one = app(host, ynab, [...STREAMS, "transactions"]);
			const paused = await one.sync(slowDownAt(at));
			assert.equal(paused.end, "succeeded");
			assert.equal(paused.complete, false);
			assert.match(paused.said.join(), /asked for a pause/);
			assert.ok(
				one.kept.positions.transactions,
				"the transactions keep theirs",
			);
			const next = await one.sync();
			assert.equal(next.read[0], `${A}:${month(at - 1)}`);
			await one.finish(4);
			one.assertAll();
		});
	}

	test(`${host.name}: a budget whose list of months stays damaged does not hold back the other`, async () => {
		const ynab = madeUpYnab();
		const one = app(host, ynab);
		ynab.failing.add(A);
		for (let sync = 1; sync <= 4; sync += 1) {
			const { complete, end, said } = await one.sync();
			assert.equal(end, "succeeded");
			assert.equal(complete, false);
			assert.match(said.join(), /could not be read for one or more budgets/);
		}
		// Every month once, and after that only the last ones again.
		assert.equal(one.stored.size, MONTHS);
		assert.ok(ynab.read.length <= MONTHS + 4 * AGAIN, `${ynab.read.length}`);
		ynab.failing.delete(A);
		await one.finish(5);
		one.assertAll();
	});

	test(`${host.name}: a slow-down at the first month fails the sync, as nothing was read`, async () => {
		const one = app(host, madeUpYnab([A]));
		assert.equal((await one.sync(slowDownAt(1))).end, "ynab_rate_limited");
		await one.finish(4);
		one.assertAll();
	});

	test(`${host.name}: one month that always fails is asked again, and the others arrive`, async () => {
		const ynab = madeUpYnab([A]);
		const bad = `${A}:${month(20)}`;
		ynab.failing.add(bad);
		const one = app(host, ynab);
		for (let i = 0; i < 4; i += 1) await one.sync();
		assert.equal(one.stored.size, MONTHS - 1);
		const again = await one.sync();
		assert.equal(again.complete, false);
		assert.ok(again.read.includes(bad));
		assert.ok(again.read.length <= AGAIN + 1, "the rest is not read again");
		assert.match(again.said.join(), /did not give 1 month/);
		ynab.failing.clear();
		assert.ok((await one.sync()).complete);
		one.assertAll();
		assert.ok(!(await one.sync()).read.includes(bad));
	});

	test(`${host.name}: an older month that changes while the history is still read arrives anew`, async () => {
		const ynab = madeUpYnab([A]);
		const one = app(host, ynab);
		await one.sync();
		ynab.edit(A, month(5));
		await one.sync();
		ynab.edit(A, month(30));
		await one.finish(5);
		one.assertAll();
	});

	test(`${host.name}: an old edit that needs more than one sync reaches every later month`, async () => {
		const ynab = madeUpYnab([A]);
		const one = app(host, ynab);
		await one.finish(4);
		ynab.edit(A, month(3));
		assert.equal((await one.sync()).complete, false);
		await one.finish(3);
		one.assertAll();
	});
}

test("a budget that gets a new month, and one that goes away, between two syncs", async () => {
	for (const host of HOSTS) {
		const next = new Date(`${month(-1)}T00:00:00Z`);
		next.setUTCMonth(next.getUTCMonth() + 1);
		const ynab = madeUpYnab();
		const one = app(host, ynab);
		await one.sync();
		ynab.edit(A, next.toISOString().slice(0, 10));
		await one.finish(5);
		one.assertAll();

		const other = madeUpYnab();
		const two = app(host, other);
		await two.sync();
		other.data.delete(A);
		await two.finish(4);
		for (const [key, balance] of other.truth())
			assert.equal(two.stored.get(key), balance);
	}
});

test("a place saved by the version before causes no second full read", async () => {
	for (const host of HOSTS) {
		const ynab = madeUpYnab([A]);
		const one = app(host, ynab);
		const scope_fingerprint = "[null,null,null]";
		one.kept.positions = {
			months: { [A]: { server_knowledge: 10, scope_fingerprint } },
			month_categories: {
				[A]: {
					server_knowledge: 10,
					scope_fingerprint,
					last_fetched_month: month(-2),
				},
			},
		};
		const sync = await one.sync();
		assert.ok(sync.complete);
		assert.deepEqual(sync.read, [`${A}:${month(-2)}`, `${A}:${month(-1)}`]);
	}
});

test("a full refresh on the desktop app replaces the list only with every month", async () => {
	const ynab = madeUpYnab([A]);
	const one = app(desktop, ynab);
	await one.finish(4);
	const refresh = await one.sync(undefined, { fullRefresh: true });
	assert.equal(refresh.read.length, MONTHS);
	one.assertAll();
});

test("YNAB down in the middle: the sync does not go on asking for every month", async () => {
	for (const host of [server, phone]) {
		const ynab = madeUpYnab([A]);
		const one = app(host, ynab);
		const down = await one.sync((nth) => {
			if (nth > 10) throw new Error("fetch failed");
		});
		assert.equal(down.end, "succeeded");
		assert.equal(down.read.length, 10);
		assert.match(down.said.join(), /did not give 3 months/);
		await one.finish(4);
		one.assertAll();
	}
});

for (const host of HOSTS) {
	test(`${host.name}: a missed month is asked again also when YNAB names only a deleted one`, async () => {
		const ynab = madeUpYnab([A]);
		const bad = `${A}:${month(20)}`;
		ynab.failing.add(bad);
		const one = app(host, ynab);
		for (let i = 0; i < 4; i += 1) await one.sync();
		for (let i = 0; i < 2; i += 1) {
			ynab.deleteMonth(A);
			assert.ok((await one.sync()).read.includes(bad));
		}
		ynab.failing.clear();
		ynab.deleteMonth(A);
		assert.ok((await one.sync()).complete);
		one.assertAll();
		assert.ok(!(await one.sync()).read.includes(bad));
	});

	test(`${host.name}: a missed month that the full list no longer has is forgotten`, async () => {
		const ynab = madeUpYnab([A]);
		ynab.failing.add(`${A}:${month(20)}`);
		const one = app(host, ynab);
		for (let i = 0; i < 4; i += 1) await one.sync();
		ynab.data.get(A)?.delete(month(20));
		ynab.deleteMonth(A);
		assert.ok((await one.sync()).complete);
		one.assertAll();
	});

	test(`${host.name}: two budgets planned for five years ahead both arrive`, async () => {
		const ahead = monthsAround(1, 62);
		const ynab = madeUpYnab({ [A]: ahead, [B]: ahead });
		const one = app(host, ynab);
		await one.finish(3);
		one.assertAll();
		// Afterwards both are read again from this month on, over some syncs.
		const from = ynab.read.length;
		for (let i = 0; i < 6; i += 1) await one.sync();
		for (const key of [...one.stored.keys()])
			assert.ok(
				ynab.read.slice(from).includes(key.slice(0, key.lastIndexOf(":"))),
				key,
			);
		ynab.edit(B, ahead[0] ?? "");
		await one.finish(4);
		one.assertAll();
	});

	test(`${host.name}: two long plans out of step are both complete after a few syncs`, async () => {
		const ynab = madeUpYnab({
			[A]: monthsAround(1, 80),
			[B]: monthsAround(21, 100),
		});
		const one = app(host, ynab);
		for (let i = 0; i < 4; i += 1) await one.finish(4);
		one.assertAll();
	});

	test(`${host.name}: an edit of an old month before each sync keeps no month waiting forever`, async () => {
		const ynab = madeUpYnab();
		const one = app(host, ynab);
		for (let i = 0; i < 5; i += 1) {
			ynab.edit(A, month(0));
			assert.ok((await one.sync()).read.length <= MONTHS_PER_SYNC);
		}
		assert.equal(one.stored.size, 2 * MONTHS);
		await one.finish(6);
		one.assertAll();
	});

	test(`${host.name}: three months that always fail stop neither the new months nor the other budget`, async () => {
		const ynab = madeUpYnab();
		for (const at of [0, 1, 2]) ynab.failing.add(`${A}:${month(at)}`);
		const one = app(host, ynab);
		for (let i = 0; i < 6; i += 1) await one.sync();
		assert.equal(one.stored.size, 2 * MONTHS - 3);
		for (let i = 0; i < 3; i += 1) {
			ynab.edit(A, month(-5 - i));
			assert.equal((await one.sync()).end, "succeeded");
		}
		ynab.failing.clear();
		await one.finish(4);
		one.assertAll();
	});
}

test("60 random series of uneven budgets, edited before every sync, lose no month", async () => {
	const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	for (let seed = 1; seed <= 60; seed += 1) {
		const rng = random(seed);
		const host = HOSTS[seed % HOSTS.length] ?? server;
		const budgets = Object.fromEntries(
			[A, B, C]
				.slice(0, 2 + rng(2))
				.map((id) => [id, monthsAround(1 + rng(MONTHS), rng(3) * rng(45))]),
		);
		const ids = Object.keys(budgets);
		const anyBudget = () => ids[rng(ids.length)] ?? A;
		const anyMonth = (id: string) => {
			const days = budgets[id] ?? [];
			return days[rng(days.length)] ?? "";
		};
		const ynab = madeUpYnab(budgets);
		const failing = anyBudget();
		const bad = `${failing}:${anyMonth(failing)}`;
		ynab.failing.add(bad);
		const one = app(host, ynab);
		// The same old month of one budget each time, or any month of any.
		const old = rng(2) ? budgets[A]?.[0] : undefined;
		const waiting = new Set<string>([...ynab.truth().keys()]);
		let syncs = 0;
		while (waiting.size > (waiting.has(`${bad}:${CATEGORY}`) ? 1 : 0)) {
			syncs += 1;
			assert.ok(syncs <= 14, `seed ${seed}: ${waiting.size} months wait`);
			const kind = rng(4);
			if (kind === 0) ynab.deleteMonth(anyBudget());
			else {
				const id = anyBudget();
				if (old) ynab.edit(A, old);
				else ynab.edit(id, anyMonth(id));
			}
			const sync = await one.sync(
				rng(6) === 0 ? slowDownAt(1 + rng(MONTHS_PER_SYNC)) : undefined,
			);
			assert.ok(sync.read.length <= MONTHS_PER_SYNC, `seed ${seed}`);
			for (const key of one.stored.keys()) waiting.delete(key);
		}
		ynab.failing.clear();
		await one.finish(14);
		one.assertAll();
	}
});

test("60 random series of stops, slow-downs and edits lose no month and end", async () => {
	for (let seed = 1; seed <= 60; seed += 1) {
		const rng = random(seed);
		const host = HOSTS[seed % HOSTS.length] ?? server;
		const ynab = madeUpYnab();
		const one = app(host, ynab);
		let allowed = 2 * MONTHS;
		for (let i = 0; i < 5; i += 1) {
			const at = 1 + rng(MONTHS_PER_SYNC + 5);
			const kind = rng(3);
			// A stop costs what that sync read, and an edit the months after it.
			if (kind === 0) allowed += MONTHS_PER_SYNC;
			if (rng(3) === 0) {
				ynab.edit(rng(2) ? A : B, month(rng(MONTHS)));
				allowed += MONTHS;
			}
			await one.sync(
				kind === 0 ? stopAt(at) : kind === 1 ? slowDownAt(at) : undefined,
			);
		}
		const syncs = 5 + (await one.finish(12));
		one.assertAll();
		allowed += syncs * 2 * AGAIN;
		assert.ok(
			ynab.read.length <= allowed,
			`seed ${seed}: ${ynab.read.length} months read, not ${allowed}`,
		);
	}
});
