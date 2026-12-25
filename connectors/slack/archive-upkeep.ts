// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Questions about, and upkeep of, a slackdump archive on disk: whose account
 * it holds, which channels it still owes in full, how far its rows have been
 * read, and which rows are only repeated copies.
 *
 * Table facts are from slackdump v4.4.2: every session adds CHUNK rows with
 * growing ids, and each entity row is keyed by its own id plus CHUNK_ID, so a
 * re-read of the same message is a new row, never an update.
 */

import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface SlackAccount {
	teamId: string;
	userId: string;
}

/** Stable name of an account, usable as a folder name. */
export function slackAccountKey(account: SlackAccount): string {
	return `${account.teamId}-${account.userId}`;
}

function withArchive<T>(
	sqlitePath: string,
	absent: T,
	read: (db: DatabaseSync) => T,
): T {
	if (!existsSync(sqlitePath)) {
		return absent;
	}
	const db = new DatabaseSync(sqlitePath, { readOnly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

function hasTable(db: DatabaseSync, name: string): boolean {
	return (
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(name) !== undefined
	);
}

/**
 * The sessions of this archive that signed in as an account other than
 * `accountKey`. slackdump records the signed-in team and user once per
 * session. A row without either names nobody, so it says nothing.
 */
function otherAccountSessions(db: DatabaseSync, accountKey: string): number[] {
	if (!(hasTable(db, "WORKSPACE") && hasTable(db, "CHUNK"))) {
		return [];
	}
	const rows = db
		.prepare(
			`SELECT DISTINCT c.SESSION_ID AS session, w.TEAM_ID AS teamId, w.USER_ID AS userId
       FROM WORKSPACE w JOIN CHUNK c ON c.ID = w.CHUNK_ID
       WHERE w.TEAM_ID != '' AND w.USER_ID != ''`,
		)
		.iterate() as unknown as Iterable<SlackAccount & { session: number }>;
	const sessions: number[] = [];
	for (const row of rows) {
		if (slackAccountKey(row) !== accountKey) {
			sessions.push(row.session);
		}
	}
	return sessions;
}

/**
 * Whether another account ever signed in to this archive. If so, it can list
 * channels and people only that account sees, even without any message.
 */
export function archiveHasOtherSignIn(
	sqlitePath: string,
	accountKey: string,
): boolean {
	return withArchive(
		sqlitePath,
		false,
		(db) => otherAccountSessions(db, accountKey).length > 0,
	);
}

/** Whether another account's sign-in downloaded messages into this archive. */
export function archiveHoldsOtherAccountMessages(
	sqlitePath: string,
	accountKey: string,
): boolean {
	return withArchive(sqlitePath, false, (db) => {
		const sessions = otherAccountSessions(db, accountKey);
		return (
			sessions.length > 0 &&
			db
				.prepare(
					`SELECT 1 FROM MESSAGE WHERE CHUNK_ID IN (
             SELECT ID FROM CHUNK WHERE SESSION_ID IN (${sessions.map(() => "?").join(", ")})
           ) LIMIT 1`,
				)
				.get(...sessions) !== undefined
		);
	});
}

/**
 * The `candidates` whose whole history must still be requested: slackdump
 * never finished a message walk for them, because they are new or were cut
 * off. `resume` only carries forward channels that already have messages, so
 * it never reaches these by itself. `includeEmpty` adds channels that were
 * finished but had no message then, which `resume` skips for the same reason.
 */
export function channelsOwedInFull(
	sqlitePath: string,
	candidates: readonly string[],
	{ includeEmpty }: { includeEmpty: boolean },
): string[] {
	return withArchive(sqlitePath, [], (db) => {
		if (!hasTable(db, "CHUNK")) {
			return [];
		}
		const ids = (sql: string): Set<unknown> => {
			const found = new Set<unknown>();
			for (const row of db.prepare(sql).iterate()) {
				found.add(row.id);
			}
			return found;
		};
		const finished = ids(
			"SELECT DISTINCT CHANNEL_ID AS id FROM CHUNK WHERE TYPE_ID = 0 AND FINAL = 1",
		);
		const withMessages = includeEmpty
			? ids("SELECT DISTINCT CHANNEL_ID AS id FROM MESSAGE")
			: finished;
		return candidates.filter(
			(id) => !(finished.has(id) && withMessages.has(id)),
		);
	});
}

/** The newest chunk that wrote message rows; every later read has a higher id. */
export function newestMessageChunk(db: DatabaseSync): number {
	const row = db.prepare("SELECT MAX(CHUNK_ID) AS id FROM MESSAGE").get();
	return Number(row?.id ?? 0);
}

/**
 * Delete rows that a newer chunk of the same kind repeats exactly. Every
 * resume re-reads a window of messages and all member lists, so without this
 * the archive grows with the number of syncs instead of with new messages.
 * A row that differs in any way (an edit, a new reaction) is kept.
 *
 * slackdump's own `-dedupe` does the same, but its member-list step joins
 * without an index and does not finish in useful time on a large workspace;
 * these lookups all use the tables' primary keys.
 */
export function dropRepeatedArchiveRows(sqlitePath: string): number {
	if (!existsSync(sqlitePath)) {
		return 0;
	}
	const db = new DatabaseSync(sqlitePath);
	try {
		if (!hasTable(db, "CHUNK")) {
			return 0;
		}
		db.exec("BEGIN");
		let dropped = 0;
		for (const sql of [
			`DELETE FROM MESSAGE WHERE EXISTS (
        SELECT 1 FROM MESSAGE newer
        JOIN CHUNK nc ON nc.ID = newer.CHUNK_ID
        JOIN CHUNK oc ON oc.ID = MESSAGE.CHUNK_ID AND oc.TYPE_ID = nc.TYPE_ID
        WHERE newer.ID = MESSAGE.ID AND newer.CHUNK_ID > MESSAGE.CHUNK_ID
          AND newer.CHANNEL_ID = MESSAGE.CHANNEL_ID AND newer.DATA = MESSAGE.DATA
      )`,
			`DELETE FROM CHANNEL WHERE EXISTS (
        SELECT 1 FROM CHANNEL newer
        WHERE newer.ID = CHANNEL.ID AND newer.CHUNK_ID > CHANNEL.CHUNK_ID
          AND newer.DATA = CHANNEL.DATA
      )`,
			`DELETE FROM CHANNEL_USER WHERE EXISTS (
        SELECT 1 FROM CHANNEL_USER newer
        WHERE newer.CHANNEL_ID = CHANNEL_USER.CHANNEL_ID
          AND newer.USER_ID = CHANNEL_USER.USER_ID
          AND newer.CHUNK_ID > CHANNEL_USER.CHUNK_ID
      )`,
			`DELETE FROM FILE WHERE EXISTS (
        SELECT 1 FROM FILE newer
        WHERE newer.ID = FILE.ID AND newer.CHUNK_ID > FILE.CHUNK_ID
          AND newer.CHANNEL_ID = FILE.CHANNEL_ID
          AND newer.MESSAGE_ID IS FILE.MESSAGE_ID
          AND newer.THREAD_ID IS FILE.THREAD_ID
          AND newer.DATA = FILE.DATA
      )`,
			// Chunks left without any row, except the newest of each kind per
			// channel: that one proves the channel was read to its end.
			`DELETE FROM CHUNK
      WHERE ID NOT IN (SELECT MAX(ID) FROM CHUNK GROUP BY CHANNEL_ID, TYPE_ID, FINAL)
        AND ID NOT IN (SELECT CHUNK_ID FROM WORKSPACE)
        ${["MESSAGE", "CHANNEL", "CHANNEL_USER", "S_USER", "FILE"]
					.map(
						(table) =>
							`AND NOT EXISTS (SELECT 1 FROM ${table} WHERE CHUNK_ID = CHUNK.ID)`,
					)
					.join("\n        ")}`,
		]) {
			dropped += Number(db.prepare(sql).run().changes);
		}
		db.exec("COMMIT");
		return dropped;
	} finally {
		db.close();
	}
}
