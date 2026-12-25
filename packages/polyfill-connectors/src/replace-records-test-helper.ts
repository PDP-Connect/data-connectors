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
	/** False: a host that knows `only_if_absent`, but not `missing_fields`. */
	knowsMissingFields = true,
): Map<string, Row> {
	const stored = new Map(before);
	for (const message of messages) {
		if (message.type !== "RECORD") continue;
		const id = String(message.key);
		const { missing_fields, only_if_absent, replaced_by } = message as {
			missing_fields?: readonly string[];
			only_if_absent?: true;
			replaced_by?: readonly string[];
		};
		if (message.op === "delete") {
			if (replaced_by?.every((next) => stored.has(next)) ?? true)
				stored.delete(id);
		} else {
			const old = stored.get(id);
			const nothingToLose =
				knowsMissingFields &&
				missing_fields?.length &&
				missing_fields.every((field) => (old?.[field] ?? null) === null);
			const stays = old && only_if_absent && !nothingToLose;
			if (!(stays || refuses(message.data))) stored.set(id, message.data);
		}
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
