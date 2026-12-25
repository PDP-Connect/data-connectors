// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "@pdpp/connector-protocol";

export type MoreToComeMessage = Extract<
	EmittedMessage,
	{ type: "SKIP_RESULT" }
>;

export interface MoreToCome {
	/** What is being walked, for example "conversations". The same on every run. */
	readonly boundary: string;
	readonly diagnostics?: Record<string, unknown>;
	readonly message: string;
	/**
	 * The STATE of this run lets the next run start after what this run read. A
	 * run that would read the same pages again is not "more to come".
	 */
	readonly positionSaved: true;
	/**
	 * How many items of the boundary this run read, all of them stored. Where the
	 * stream also reports DETAIL_COVERAGE, this is its `considered` count, and
	 * `covered` is the same number. A paused item counts as read, for the part
	 * this run read, and is not one of the `required_keys`.
	 *
	 * There is no field for items that failed. Never put a shortfall (such as
	 * `considered` above `covered`) in `diagnostics` either: the phone reads it
	 * there and drops the position.
	 */
	readonly read: number;
	/** One phone host keeps the position only for a reason with this ending. */
	readonly reason: `${string}_deferred`;
	readonly stream: string;
}

/**
 * The SKIP_RESULT for one case only: the connector stopped at ITS OWN per-run
 * limit, everything before that point was read, and the position is saved. A
 * host then keeps the position, and the next run continues from it. The server
 * starts that run by itself only for a source it syncs on a schedule. For a
 * source that a person syncs by hand, the rest comes with their next syncs, so
 * `message` must not promise that the import finishes by itself.
 *
 * Never use it for a read that failed, was refused, or will be repeated. The
 * host would save a position past data it does not have. Send a plain
 * SKIP_RESULT or `reportStreamFailure` for those. One plain skip for the same
 * stream in the same run also makes DataConnect keep the older position.
 */
export function moreToCome(part: MoreToCome): MoreToComeMessage {
	return {
		type: "SKIP_RESULT",
		stream: part.stream,
		reason: part.reason,
		message: part.message,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		continuation: {
			boundary: part.boundary,
			considered: part.read,
			covered: part.read,
			owner: "runtime",
			remaining: true,
			slice_end: part.read,
			slice_start: 0,
		},
		...(part.diagnostics ? { diagnostics: part.diagnostics } : {}),
	};
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([key, inner]) => [key, sortKeys(inner)]),
	);
}

/**
 * Whether the position this run saves differs from the one it was given. Only
 * then is there "more to come": with an equal position the next run reads the
 * same pages again. Hosts may reorder the keys of a stored position.
 */
export function placeMoved(given: unknown, saved: unknown): boolean {
	return (
		JSON.stringify(sortKeys(given ?? null)) !==
		JSON.stringify(sortKeys(saved ?? null))
	);
}
