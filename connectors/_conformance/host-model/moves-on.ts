// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The shared test behind src/keep-the-place.ts: every sync meets one item that
 * the shape check refuses and one that the request leaves out. The host must
 * keep the place after every sync, and everything else must arrive.
 *
 * The connector's own fake source holds both items. A connector that hands the
 * refused item to `emitRecord`, or that saves no place because of either item,
 * fails here.
 */

import assert from "node:assert/strict";
import type { StreamScope } from "@pdpp/connector-protocol";
import { runSyncs, type SyncPlan } from "./run-syncs.ts";

export interface MovesOnPlan extends Omit<SyncPlan, "rows" | "streams"> {
	/** The key of the item that `validateRecord` refuses. */
	refused: string;
	/** The key of the item outside the request. */
	leftOut: string;
	/** The one stream, with the limits that leave an item out. */
	stream: StreamScope;
	/** The keys that must arrive. */
	wanted: () => readonly string[];
}

export async function assertPlaceMoves({
	leftOut,
	maxSyncs = 8,
	refused,
	stream,
	wanted,
	...plan
}: MovesOnPlan): Promise<void> {
	const { name } = stream;
	assert.ok(!wanted().some((key) => key === leftOut || key === refused));
	const { faults, syncs } = await runSyncs({
		...plan,
		maxSyncs,
		streams: [stream],
		rows: () => ({ [name]: wanted() }),
	});
	for (const [at, { end, positions }] of syncs.entries()) {
		assert.ok(
			positions[name] !== undefined,
			`${plan.host.name}, sync ${at + 1} (${end}): the place of ${name} was not kept`,
		);
	}
	assert.equal(syncs.at(-1)?.stored[name], wanted().length, plan.host.name);
	// The counts may stay one short for the refused item, so the stream may never
	// be called complete. Storing one of the two items is a fault.
	assert.deepEqual(
		faults.filter(({ check }) => check !== "stuck"),
		[],
	);
}
