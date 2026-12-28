// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Saved years belong to one Amazon store. Invented orders only. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildRecoveryOrdersStateCursor,
	type OrdersStateShape,
	yearPositionForStore,
} from "./index.ts";
import { storeById } from "./stores.ts";

// biome-ignore lint/style/noNonNullAssertion: the store table is a literal.
const store = (id: string) => storeById(id)!;

test("a saved position from another store starts empty; one with no store counts as the current store", () => {
	const prior: OrdersStateShape = {
		resume: {
			"2024": { orders_seen: 10, start_index: 10, undated_rows: 0 },
		},
		shortListPages: {
			"2024:0": {
				missing: 7,
				order_ids: ["111-1234567-8901234"],
				short_syncs: 1,
				start_index: 0,
				stated_orders: 25,
				undated_rows: 0,
				year: 2024,
			},
		},
		store: "com",
		years: {
			"2024": {
				frozen: true,
				last_scraped: "2025-06-01T12:00:00.000Z",
				order_count: 25,
			},
		},
	};
	// Another store: years, resume and short pages start empty, so the
	// older years are read there instead of skipped.
	assert.deepEqual(yearPositionForStore(prior, store("ca")), { years: {} });
	// The same store: the position stands.
	assert.deepEqual(yearPositionForStore(prior, store("com")), {
		resume: prior.resume,
		shortListPages: prior.shortListPages,
		years: prior.years,
	});
	// No store saved: counts as the current store, so nobody reads
	// everything again after the update.
	const { store: _saved, ...withoutStore } = prior;
	assert.deepEqual(yearPositionForStore(withoutStore, store("ca")), {
		resume: prior.resume,
		shortListPages: prior.shortListPages,
		years: prior.years,
	});
	// The saved position carries its store, also after a recovery-only
	// run, and a recovery run on another store drops the old position.
	const recovered = buildRecoveryOrdersStateCursor(prior, {}, store("ca"));
	assert.equal(recovered.store, "ca");
	assert.equal(recovered.years, undefined);
	assert.equal(recovered.resume, undefined);
	assert.equal(recovered.shortListPages, undefined);
	const kept = buildRecoveryOrdersStateCursor(withoutStore, {}, store("ca"));
	assert.equal(kept.store, "ca");
	assert.deepEqual(kept.years, prior.years);
});
