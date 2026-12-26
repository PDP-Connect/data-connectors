// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "@pdpp/connector-protocol";

type Row = Record<string, unknown>;

/**
 * What a host holds after `messages`, by record id. Like the real one, it
 * applies them in order, can refuse a record, and then still applies the
 * deletes after it.
 */
export function hostStore(
	messages: Iterable<EmittedMessage>,
	before: ReadonlyMap<string, Row> = new Map(),
	refuses: (data: Row) => boolean = () => false,
): Map<string, Row> {
	const stored = new Map(before);
	for (const message of messages) {
		if (message.type !== "RECORD") continue;
		const id = String(message.key);
		const { only_if_absent, replaced_by } = message as {
			only_if_absent?: true;
			replaced_by?: readonly string[];
		};
		if (message.op === "delete") {
			if (replaced_by?.every((next) => stored.has(next)) ?? true)
				stored.delete(id);
		} else if (!(refuses(message.data) || (only_if_absent && stored.has(id))))
			stored.set(id, message.data);
	}
	return stored;
}

/**
 * The host's store after a stop behind each single message of a run, the whole
 * run last. A test of a replacement looks into each one: old or new must be there.
 */
export function* storesAtEachStop(
	messages: readonly EmittedMessage[],
	before: ReadonlyMap<string, Row>,
	refuses?: (data: Row) => boolean,
): Generator<Map<string, Row>> {
	for (let sent = 0; sent <= messages.length; sent += 1)
		yield hostStore(messages.slice(0, sent), before, refuses);
}
