// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

type Message = { readonly type: string };

/** These only say something to a person: without the name they are still true. */
const SPEAKS: ReadonlySet<string> = new Set([
	"PROGRESS",
	"INTERACTION",
	"ASSISTANCE",
]);
/** These are about the stream they name, and mean nothing without it. */
const REPORTS: ReadonlySet<string> = new Set([
	"STATE",
	"SKIP_RESULT",
	"DETAIL_COVERAGE",
	"DETAIL_GAP",
	"DETAIL_GAP_ATTEMPTED",
	"DETAIL_GAP_RECOVERED",
]);

/**
 * What a host may see of a message, or null for nothing. DataConnect's server
 * ends the whole sync when a message names a stream that the sync did not ask
 * for. A connector reads such a stream all the same when another one hangs on
 * it: the chats, for the messages.
 */
export function forRequestedStreams<T extends Message>(
	message: T,
	requested: { has(stream: string): boolean },
): T | null {
	const { stream, state_stream: stateStream } = message as {
		stream?: unknown;
		state_stream?: unknown;
	};
	const asked = (name: unknown): boolean =>
		typeof name !== "string" || requested.has(name);
	if (asked(stream) && asked(stateStream)) return message;
	if (REPORTS.has(message.type)) return null;
	if (!SPEAKS.has(message.type)) return message;
	const { stream: _unasked, ...rest } = message as T & { stream?: unknown };
	return rest as unknown as T;
}
