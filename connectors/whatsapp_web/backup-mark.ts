// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the browser's sync needs to know of an imported backup. It is apart from
 * the backup's reader, which needs the disk: a phone app's host has none.
 */

/** What a finished import leaves in the saved position. */
export interface BackupMark {
	fingerprint: string;
	/** False when the run that imported it did not ask for groups. */
	groups: boolean;
	/** Per chat, the time (seconds) up to which the backup holds its messages. */
	to: Record<string, number>;
}

export function parseBackupMark(cursor: unknown): BackupMark | null {
	const mark = (cursor as { backup?: unknown } | null | undefined)?.backup as
		| Partial<BackupMark>
		| undefined;
	if (typeof mark?.fingerprint !== "string" || typeof mark.to !== "object")
		return null;
	const to = Object.entries(mark.to ?? {}).filter(
		([, time]) => typeof time === "number" && Number.isFinite(time),
	);
	return {
		fingerprint: mark.fingerprint,
		groups: mark.groups === true,
		to: Object.fromEntries(to),
	};
}

/** WhatsApp's own id of a message with its direction, without chat and author. */
export function messageKey(id: string): string {
	const [direction, , key] = id.split("_");
	return `${direction ?? ""}_${key ?? id}`;
}
