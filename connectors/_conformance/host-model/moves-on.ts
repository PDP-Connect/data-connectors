// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The shared test behind src/keep-the-place.ts. Every connector that uses the
 * function runs it whole; there is no part to switch off.
 *
 * First, every sync meets one item that the shape check refuses, one from
 * before the start date and one from after the end date. The host must keep the
 * place after every sync, and everything else must arrive. Then the start goes
 * back and the end goes forward in one step, and both items must arrive too.
 *
 * The connector's own fake source holds the three items, and `collect` takes
 * its limits from `ctx.requested`. A connector that hands the refused item to
 * `emitRecord`, asks the runtime about an item after the end date, saves no
 * place because of one of them, or does not say what its limits left out,
 * fails here.
 */

import assert from "node:assert/strict";
import type { StreamScope } from "@pdpp/connector-protocol";
import { runSyncs, type SyncPlan } from "./run-syncs.ts";

export interface MovesOnPlan
	extends Omit<SyncPlan, "fullRefresh" | "rows" | "streams"> {
	/** The key of the item that `validateRecord` refuses. */
	refused: string;
	/** The key of the item from before the start date. */
	older: string;
	/** The key of the item from the end date or later. */
	newer: string;
	/** The one stream, with both dates. */
	stream: StreamScope & {
		time_range: { readonly since: string; readonly until: string };
	};
	/** The keys that must arrive within the dates. */
	wanted: () => readonly string[];
	/** The syncs before the dates change, and the same number after it. */
	syncsEach?: number;
}

export async function assertPlaceMoves({
	changes = {},
	newer,
	older,
	refused,
	stream,
	syncsEach = 4,
	wanted,
	...plan
}: MovesOnPlan): Promise<void> {
	const { name } = stream;
	const outside = [older, newer];
	assert.ok(!wanted().some((key) => key === refused || outside.includes(key)));
	const streams: StreamScope[] = [stream];
	const widens = syncsEach + 1;
	assert.ok(Object.keys(changes).every((sync) => Number(sync) < widens));
	const rows = () =>
		streams[0] === stream ? [...wanted()] : [...wanted(), ...outside];
	const { faults, syncs } = await runSyncs({
		...plan,
		changes: {
			...changes,
			[widens]: () => {
				streams[0] = { name };
			},
		},
		maxSyncs: 2 * syncsEach,
		streams,
		rows: () => ({ [name]: rows() }),
	});
	for (const [at, { end, positions }] of syncs.entries()) {
		assert.ok(
			positions[name] !== undefined,
			`${plan.host.name}, sync ${at + 1} (${end}): the place of ${name} was not kept`,
		);
	}
	// Everything readable has arrived, and nothing else, beside the refused item.
	const arrived = (sync: number) => syncs.at(sync)?.keys[name]?.sort();
	assert.deepEqual(
		arrived(syncsEach - 1),
		[...wanted()].sort(),
		`${plan.host.name}: within the dates`,
	);
	assert.deepEqual(
		arrived(-1),
		[...wanted(), ...outside].sort(),
		`${plan.host.name}: after the dates were widened`,
	);
	// The counts may stay one short for the refused item, so the stream may never
	// be called complete. Storing that item is a fault.
	assert.deepEqual(
		faults.filter(({ check }) => check !== "stuck"),
		[],
	);
}
