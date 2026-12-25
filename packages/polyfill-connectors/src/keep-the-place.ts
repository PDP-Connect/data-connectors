// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * After progress, nothing that was not read may cost the saved place.
 *
 * The app drops the new place of a stream beside a plain SKIP_RESULT or a
 * failed list. If the cause comes back, every sync starts at the same spot and
 * nothing behind it is ever read. The three ways that happens, and what to do:
 *
 * - the source stopped the sync part way: `endedEarly`
 * - one item cannot be stored: `owedItems`
 * - the request leaves something out: `limitsOf` and `readUnder`
 *
 * For a stop at the connector's own limit use `moreToCome`.
 */

import { resourceSet, type StreamScope } from "@pdpp/connector-protocol";
import {
	type CollectContext,
	emitDetailCoverage,
} from "./connector-runtime.ts";
import { recordFingerprint } from "./fingerprint-cursor.ts";

export interface EndedEarly {
	/** How many known parts are still unread. At least 1 is reported. */
	readonly left?: number;
	/**
	 * The real reason, in the person's words. For a sign-in or an account check
	 * this line is all they see now; the notice comes with a sync that could read
	 * nothing.
	 */
	readonly message: string;
	/**
	 * Set when the host is the phone. It keeps a place only beside a skip whose
	 * reason ends like this, and drops it beside a count with a shortfall.
	 */
	readonly phoneReason?: `${string}_deferred` | undefined;
	/** How many items this sync read. */
	readonly read: number;
	readonly stream: string;
}

/**
 * The source stopped this sync after it had moved the place: a slow-down, an
 * outage, a check, a sign-in. Send the STATE too, and make no further request.
 * No host starts the next sync at once because of this message.
 *
 * Only for a place that moved. When a sync could read nothing, send the plain
 * skip or `reportStreamFailure`, so that the person sees the notice.
 */
export async function endedEarly(
	ctx: Pick<CollectContext, "emit">,
	{ left = 1, message, phoneReason, read, stream }: EndedEarly,
): Promise<void> {
	if (phoneReason) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: phoneReason,
			message,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
		return;
	}
	await ctx.emit({ type: "PROGRESS", stream, message });
	await emitDetailCoverage(ctx, {
		stream,
		stateStream: stream,
		requiredKeys: [],
		hydratedKeys: [],
		considered: read + Math.max(left, 1),
		covered: read,
	});
}

/**
 * How many items one place may owe. A few items are bad items. Hundreds mean
 * that the source changed its format, and then the place must wait for a new
 * version of the connector. It also keeps the saved place small.
 */
export const OWED_MAX = 500;

export interface OwedItems {
	/** An item was seen and cannot be stored. */
	note: (id: string) => void;
	/** The item was stored, or is not wanted any more. */
	settle: (id: string) => void;
	/** After a read of everything: forget the items that did not come up. */
	settleUnseen: () => void;
	readonly size: number;
	/** The ids for the STATE, and nothing else about the items. */
	toState: () => string[];
	/**
	 * More than `OWED_MAX`: not all ids can be noted, so the place must stay.
	 * Send no STATE, and a plain skip.
	 */
	readonly tooMany: boolean;
}

/**
 * The items that the place moved past although they could not be stored: seen,
 * but refused by the connector's own shape check or not readable. Contacts and
 * books are such items. A page or a list that failed is not owed, and neither
 * is a row that the host refused: there the place must not move.
 *
 * The connector must say when it reads an owed item again. Reading all of them
 * at once after an update is a burst of requests; spread them.
 */
export function owedItems(saved: unknown): OwedItems {
	const ids = new Set(
		Array.isArray(saved)
			? saved.filter((id): id is string => typeof id === "string")
			: [],
	);
	const seen = new Set<string>();
	return {
		note(id) {
			ids.add(id);
			seen.add(id);
		},
		settle(id) {
			ids.delete(id);
		},
		settleUnseen() {
			for (const id of ids) if (!seen.has(id)) ids.delete(id);
		},
		get size() {
			return ids.size;
		},
		toState: () => [...ids],
		get tooMany() {
			return ids.size > OWED_MAX;
		},
	};
}

/** Nothing was left out, so the place is good under any limits. */
const EVERYTHING = "everything";

/** The same instant in one form, for "2026-01-03" and "2026-01-03T00:00:00Z". */
function instant(bound: string | undefined): string | null {
	if (bound === undefined) return null;
	const time = Date.parse(bound);
	return Number.isNaN(time) ? bound : new Date(time).toISOString();
}

/** One text for what a request leaves out: its dates and its chosen items. */
export function limitsOf(scope: StreamScope | undefined): string {
	return recordFingerprint({
		since: instant(scope?.time_range?.since),
		until: instant(scope?.time_range?.until),
		resources: [...(resourceSet(scope) ?? [])].sort(),
		all: resourceSet(scope) === null,
	});
}

/**
 * A place that knows what was left out when it was made. Save `next(...)` in
 * the STATE beside the place. While `isGood`, the place can be used: whatever it
 * left out is left out again. Else read everything once. A place from before
 * this was noted is not good, because nobody knows what it left out.
 */
export function readUnder(saved: unknown, scope: StreamScope | undefined) {
	const now = limitsOf(scope);
	return {
		isGood: saved === EVERYTHING || saved === now,
		/** After a read of everything, or of the changes since a good place. */
		next: (read: "everything" | "changes", leftOut: boolean): string =>
			leftOut || (read === "changes" && saved !== EVERYTHING)
				? now
				: EVERYTHING,
	};
}
