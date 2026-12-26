// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { ynabPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import { makeRecordingEmit } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { createYnabRequest, ynabCollect } from "./index.ts";
import { validateRecord } from "./schemas.ts";

// Several syncs in a row against a small stand-in for YNAB's list endpoints.
// It follows https://api.ynab.com/papi/open_api_spec.yaml:
// - `since_date` "Defaults to one year ago when not specified", also when only
//   changes are asked for, and `server_knowledge` moves on all the same;
// - deleted rows, split parts, categories and groups are "only included in
//   delta requests".

const unpacedYnab = createYnabRequest(
	createConnectorHttpGovernor({
		maxAttempts: 1,
		name: "ynab",
		pacingInitialIntervalMs: 0,
		profile: ynabPacingProfile(),
	}),
);

const BUDGET = "44444444-4444-4444-8444-444444444444";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OLD = "77777777-7777-4777-8777-777777777777";
const OLD_DELETED = "77777777-7777-4777-8777-777777777778";
const RECENT = "66666666-6666-4666-8666-666666666666";
const GROUP = "22222222-2222-4222-8222-222222222222";
const EMPTY_GROUP = "22222222-2222-4222-8222-222222222223";
const CATEGORY = "33333333-3333-4333-8333-333333333333";
const GONE_CATEGORY = "33333333-3333-4333-8333-333333333334";
const PART = (n: number) => `55555555-5555-4555-8555-55555555555${n}`;
const DAY = 86_400_000;
const daysAgo = (days: number) =>
	new Date(Date.now() - days * DAY).toISOString().slice(0, 10);

interface Row {
	[key: string]: unknown;
	changed: number;
	deleted: boolean;
	id: string;
}

class FakeYnab {
	knowledge = 100;
	transactions = new Map<string, Row>();
	groups = new Map<string, Row>();
	categories = new Map<string, Row>();

	put(rows: Map<string, Row>, id: string, fields: Record<string, unknown>) {
		this.knowledge += 1;
		const next = { deleted: false, ...rows.get(id), ...fields, id };
		rows.set(id, { ...next, changed: this.knowledge });
	}

	private rows(source: Map<string, Row>, since: number | undefined) {
		return [...source.values()].filter((row) =>
			since === undefined ? !row.deleted : row.changed > since,
		);
	}

	answer(url: URL): unknown {
		const last = url.searchParams.get("last_knowledge_of_server");
		const since = last === null ? undefined : Number(last);
		const server_knowledge = this.knowledge;
		if (url.pathname.endsWith("/budgets"))
			return { data: { budgets: [{ id: BUDGET, name: "Home" }] } };
		if (url.pathname.endsWith("/accounts"))
			return { data: { accounts: [], server_knowledge } };
		if (url.pathname.endsWith("/transactions")) {
			const from = url.searchParams.get("since_date") ?? daysAgo(365);
			const transactions = this.rows(this.transactions, since)
				.filter((row) => String(row.date) >= from)
				.map((row) => ({
					...row,
					subtransactions: (
						(row.subtransactions as { deleted: boolean }[]) ?? []
					).filter((part) => since !== undefined || !part.deleted),
				}));
			return { data: { transactions, server_knowledge } };
		}
		assert.ok(url.pathname.endsWith("/categories"), url.pathname);
		const categories = this.rows(this.categories, since);
		const changedGroups = this.rows(this.groups, since);
		const category_groups = [...this.groups.values()]
			.map((group) => ({
				...group,
				categories: categories.filter((c) => c.group === group.id),
			}))
			.filter(
				(group) =>
					group.categories.length > 0 ||
					changedGroups.some(({ id }) => id === group.id),
			);
		return { data: { category_groups, server_knowledge } };
	}
}

function transaction(date: string, fields: Record<string, unknown> = {}) {
	return {
		date,
		account_id: ACCOUNT,
		amount: -100_000,
		approved: true,
		cleared: "cleared",
		...fields,
	};
}

const category = (group: string) => ({
	group,
	name: "Rent",
	hidden: false,
	budgeted: 0,
	activity: 0,
	balance: 0,
});

/** What a host holds: rows by id, and the positions of the last sync. */
function makeHost(server: FakeYnab) {
	const stored = new Map<string, Record<string, unknown>>();
	let state: Record<string, unknown> = {};
	return {
		stored,
		setState: (next: Record<string, unknown>) => {
			state = next;
		},
		async sync(streams: readonly string[]) {
			const harness = makeRecordingEmit(validateRecord);
			const original = globalThis.fetch;
			globalThis.fetch = ((input: RequestInfo | URL) =>
				Promise.resolve(
					new Response(JSON.stringify(server.answer(new URL(String(input)))), {
						status: 200,
					}),
				)) as typeof globalThis.fetch;
			const ctx: CollectContext = {
				assist: () => Promise.reject(new Error("not used")),
				capture: null,
				completeAssistance: () => Promise.resolve(),
				credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "test-token" },
				detailGaps: [],
				emit: harness.emit,
				emitRecord: (stream, data, options) => {
					const key = `${stream}:${String(data.id)}`;
					if (stream === "transactions" && data.deleted === true) {
						stored.delete(key);
						return Promise.resolve();
					}
					stored.set(key, data);
					return harness.emitRecord(stream, data, options);
				},
				emittedAt: new Date().toISOString(),
				progress: () => Promise.resolve(),
				requestDetailGapPage: () => Promise.resolve([]),
				requested: new Map(streams.map((name) => [name, { name }])),
				scope: { streams: streams.map((name) => ({ name })) },
				sendInteraction: () => Promise.reject(new Error("not used")),
				state,
			};
			try {
				await ynabCollect(ctx, unpacedYnab);
			} finally {
				globalThis.fetch = original;
			}
			state = { ...state };
			for (const message of harness.protocolMessages) {
				assert.notEqual(message.type, "SKIP_RESULT");
				if (message.type === "STATE") state[message.stream] = message.cursor;
			}
			return state;
		},
	};
}

test("a transaction older than a year is updated, added and removed by later syncs", async () => {
	const server = new FakeYnab();
	server.put(server.transactions, OLD, transaction(daysAgo(800)));
	server.put(server.transactions, OLD_DELETED, transaction(daysAgo(900)));
	const host = makeHost(server);
	await host.sync(["transactions"]);
	assert.equal(host.stored.size, 2);

	const added = "77777777-7777-4777-8777-777777777779";
	server.put(server.transactions, OLD, { memo: "corrected" });
	server.put(server.transactions, OLD_DELETED, { deleted: true });
	server.put(server.transactions, added, transaction(daysAgo(700)));
	await host.sync(["transactions"]);
	await host.sync(["transactions"]);

	assert.deepEqual([...host.stored.keys()].sort(), [
		`transactions:${OLD}`,
		`transactions:${added}`,
	]);
	assert.equal(host.stored.get(`transactions:${OLD}`)?.memo, "corrected");
});

test("the one check for hidden matched imports covers transactions older than a year", async () => {
	const server = new FakeYnab();
	server.put(server.transactions, RECENT, transaction(daysAgo(10)));
	const host = makeHost(server);
	const state = await host.sync(["transactions"]);
	// A position saved before the check existed, with an old matched import
	// that the plain list no longer shows.
	const position = (state.transactions as Record<string, object>)[BUDGET];
	host.setState({
		transactions: { [BUDGET]: { ...position, server_knowledge: 200 } },
	});
	server.put(
		server.transactions,
		OLD,
		transaction(daysAgo(800), {
			import_id: "fixture-import",
			matched_transaction_id: RECENT,
		}),
	);
	server.knowledge = 200;
	const asked: string[] = [];
	const answer = server.answer.bind(server);
	server.answer = (url) => {
		const detail = url.pathname.match(/\/transactions\/([^/]+)$/)?.[1];
		if (!detail) return answer(url);
		asked.push(detail);
		return {
			data: { transaction: { ...server.transactions.get(detail) } },
		};
	};
	await host.sync(["transactions"]);
	assert.deepEqual(asked, [OLD]);
});

test("a split that is removed or replaced leaves only the parts that are still there", async () => {
	const part = (n: number, amount: number, deleted = false) => ({
		id: PART(n),
		amount,
		deleted,
	});
	const server = new FakeYnab();
	const host = makeHost(server);
	const parts = [part(1, -60_000), part(2, -40_000)];
	const dead = parts.map((p) => ({ ...p, deleted: true }));
	for (const id of [OLD, RECENT])
		server.put(
			server.transactions,
			id,
			transaction(daysAgo(10), { subtransactions: parts }),
		);
	await host.sync(["transactions"]);
	assert.equal(host.stored.get(`transactions:${OLD}`)?.is_split, true);

	server.put(server.transactions, OLD, { subtransactions: dead });
	server.put(server.transactions, RECENT, {
		subtransactions: [...dead, part(3, -70_000), part(4, -30_000)],
	});
	await host.sync(["transactions"]);

	const plain = host.stored.get(`transactions:${OLD}`);
	assert.deepEqual([plain?.is_split, plain?.subtransactions], [false, []]);
	const replaced = host.stored.get(`transactions:${RECENT}`);
	assert.equal(replaced?.is_split, true);
	assert.deepEqual(
		(replaced?.subtransactions as { amount: number }[]).map((p) => p.amount),
		[-70_000, -30_000],
	);
});

test("choosing category groups later still marks categories deleted since the last sync", async () => {
	const server = new FakeYnab();
	server.put(server.groups, GROUP, { name: "Bills", hidden: false });
	server.put(server.categories, CATEGORY, category(GROUP));
	server.put(server.categories, GONE_CATEGORY, category(GROUP));
	const host = makeHost(server);
	await host.sync(["categories"]);
	server.put(server.categories, GONE_CATEGORY, { deleted: true });
	await host.sync(["categories", "category_groups"]);
	await host.sync(["categories", "category_groups"]);
	assert.equal(host.stored.get(`categories:${GONE_CATEGORY}`)?.deleted, true);
	assert.equal(host.stored.get(`categories:${CATEGORY}`)?.deleted, false);
	assert.ok(host.stored.has(`category_groups:${GROUP}`));
});

test("a deleted group without categories is marked deleted", async () => {
	const server = new FakeYnab();
	server.put(server.groups, GROUP, { name: "Bills", hidden: false });
	server.put(server.groups, EMPTY_GROUP, { name: "Unused", hidden: false });
	server.put(server.categories, CATEGORY, category(GROUP));
	const host = makeHost(server);
	await host.sync(["categories", "category_groups"]);
	server.put(server.groups, EMPTY_GROUP, { deleted: true });
	await host.sync(["categories", "category_groups"]);
	await host.sync(["categories", "category_groups"]);
	assert.equal(
		host.stored.get(`category_groups:${EMPTY_GROUP}`)?.deleted,
		true,
	);
	assert.equal(host.stored.get(`category_groups:${GROUP}`)?.deleted, false);
});
