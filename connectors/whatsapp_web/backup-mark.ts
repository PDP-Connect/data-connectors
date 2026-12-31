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

/** Which files of the backups are here; the place of `attachments`. */
export interface MediaMark {
	/** What was taken in full: a backup under one choice of records and one
	 *  size limit. Null while some of its files are still to come. */
	taken: string | null;
	/** Which files its Media folder held then, as `mediaNames` says it. */
	folder: string | null;
	/** The stored files, and those named without their content: see `FileSet`. */
	stored: string;
	named: string;
	/** The files the server refused, the longest-waiting first. */
	refused: string;
}

export function parseMediaMark(cursor: unknown): MediaMark | null {
	const mark = cursor as Partial<MediaMark> | null | undefined;
	if (typeof mark?.stored !== "string" || typeof mark.named !== "string")
		return null;
	return {
		taken: typeof mark.taken === "string" ? mark.taken : null,
		folder: typeof mark.folder === "string" ? mark.folder : null,
		stored: mark.stored,
		named: mark.named,
		refused: typeof mark.refused === "string" ? mark.refused : "",
	};
}

/** WhatsApp's own id of a message with its direction, without chat and author. */
export function messageKey(id: string): string {
	const [direction, , key] = id.split("_");
	return `${direction ?? ""}_${key ?? id}`;
}
