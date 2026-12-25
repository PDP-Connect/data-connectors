// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ClaudeSessionFileCursorV1 } from "./types.ts";

/** The sessions whose summary holds lines of this file. */
export function sessionIdsOf(
	cursor: ClaudeSessionFileCursorV1,
): readonly string[] {
	if (cursor.session_ids) return cursor.session_ids;
	const id =
		cursor.observation.subagentSessionId ?? cursor.observation.sessionId;
	return id ? [id] : [];
}

/** Sessions and files that can only be summarised again together. */
export interface SessionGroup {
	ids: ReadonlySet<string>;
	paths: ReadonlySet<string>;
}

/**
 * A summary is a running total, so lines cannot be taken out of it: it is made
 * again from all of its files. A file can hold lines of several sessions, whose
 * summaries then have to be made again too. Each group is closed under both.
 *
 * `blockedIds` are sessions with lines in a file that cannot be read now. Their
 * summary cannot be made again, so they are in no group and connect none.
 */
export function sessionGroups(input: {
	blockedIds: ReadonlySet<string>;
	cursors: Readonly<Record<string, ClaudeSessionFileCursorV1>>;
	ids: Iterable<string>;
	paths: Iterable<string>;
}): SessionGroup[] {
	const { blockedIds, cursors } = input;
	const idsIn = (path: string): string[] => {
		const cursor = cursors[path];
		if (!cursor) return [];
		return sessionIdsOf(cursor).filter((id) => !blockedIds.has(id));
	};
	const pathsById = new Map<string, string[]>();
	for (const path of Object.keys(cursors)) {
		for (const id of idsIn(path)) {
			const paths = pathsById.get(id);
			if (paths) paths.push(path);
			else pathsById.set(id, [path]);
		}
	}
	const groupedIds = new Set<string>();
	const groupedPaths = new Set<string>();
	const groups: SessionGroup[] = [];
	const addGroup = (seedIds: string[], seedPaths: string[]): void => {
		const ids = new Set(seedIds);
		const paths = new Set(seedPaths);
		// A Set visits the members added while it is walked.
		for (const id of ids) {
			groupedIds.add(id);
			for (const path of pathsById.get(id) ?? []) {
				if (paths.has(path)) continue;
				paths.add(path);
				for (const other of idsIn(path)) ids.add(other);
			}
		}
		for (const path of paths) groupedPaths.add(path);
		groups.push({ ids, paths });
	};
	for (const id of input.ids) {
		if (!(groupedIds.has(id) || blockedIds.has(id))) addGroup([id], []);
	}
	for (const path of input.paths) {
		if (!groupedPaths.has(path)) addGroup(idsIn(path), [path]);
	}
	return groups;
}
