// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "@pdpp/connector-protocol";
import type { CollectContext } from "./connector-runtime.ts";
import { buildDetailCoverageMessage } from "./detail-coverage.ts";

export interface NotedMissing {
	/** The context's own two fields. */
	readonly ctx: {
		readonly collectionMode?: CollectContext["collectionMode"] | undefined;
		readonly replacesLists?: boolean | undefined;
	};
	/** The items that this sync looked at or still owes. */
	readonly considered: number;
	/** Those of them that the app has now. */
	readonly covered: number;
	/** For the person: what is missing, and that a later sync asks again. */
	readonly message: string;
	readonly reason: `${string}_deferred`;
	readonly stream: string;
	/**
	 * This sync's STATE names each missing item, and a later sync asks for them
	 * without reading the rest of the list again.
	 */
	readonly notedInState: true;
}

/**
 * What a sync says when single items could not be read, their ids are in its
 * position, and the position may move on. `openPlace` says the same for a list
 * whose pages hold the whole items.
 *
 * A plain notice would make each app keep the old position, so one item that
 * can never be read would make every sync read the rest of the list again.
 * Short counts say it on the server and the desktop app. The phone (told no
 * collection mode) drops a position beside short counts and keeps it beside a
 * `_deferred` reason that asks for a retry. An app that replaces the whole list
 * after a full refresh gets that notice too: beside it, it only adds.
 */
export function notedMissing({
	ctx,
	considered,
	covered,
	message,
	reason,
	stream,
}: NotedMissing): Extract<
	EmittedMessage,
	{ type: "SKIP_RESULT" | "PROGRESS" | "DETAIL_COVERAGE" }
>[] {
	if (ctx.collectionMode === undefined || ctx.replacesLists) {
		return [
			{
				type: "SKIP_RESULT",
				stream,
				reason,
				message,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			},
		];
	}
	return [
		{ type: "PROGRESS", stream, message },
		buildDetailCoverageMessage({
			stream,
			stateStream: stream,
			requiredKeys: [],
			hydratedKeys: [],
			considered,
			covered,
		}),
	];
}
