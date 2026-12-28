// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The part of a WhatsApp backup that the browser does not have.
 *
 * The browser keeps the source up to date; the backup fills in the past. The
 * browser is read first and its copy of a message wins: a message with the same
 * WhatsApp id is not taken from the backup again, whichever of a person's two
 * ids (phone number or WhatsApp's own) the two sides use for its chat or author.
 */

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { type BackupMark, messageKey } from "./backup-mark.ts";
import { backupFingerprint, openBackup } from "./backup-open.ts";
import {
	type BackupChat,
	type BackupMessage,
	BackupReader,
} from "./backup-read.ts";
import type { WaGroup } from "./parsers.ts";

/** What the backup held and was not taken, as counts only. */
export interface LeftOut {
	system: number;
	unreadable: number;
	chats: number;
}

const FILE_NAME = "msgstore.db.crypt15";

/** The backup in the folder a person gave: beside its Media folder, or in Databases. */
export function findBackup(given: string): string | null {
	for (const file of [
		given,
		path.join(given, FILE_NAME),
		path.join(given, "Databases", FILE_NAME),
	])
		if (existsSync(file) && statSync(file).isFile()) return file;
	return null;
}

export class BackupImport {
	readonly mark: BackupMark;
	readonly left: LeftOut = { system: 0, unreadable: 0, chats: 0 };
	private readonly reader: BackupReader;
	private readonly found: readonly BackupChat[];
	private readonly remove: () => Promise<void>;
	private readonly byId = new Map<string, BackupChat>();

	private constructor(
		reader: BackupReader,
		fingerprint: string,
		remove: () => Promise<void>,
	) {
		this.reader = reader;
		this.remove = remove;
		this.mark = { fingerprint, to: {} };
		const { chats, unreadable } = reader.chats();
		this.found = chats;
		this.left.chats = unreadable;
	}

	/** Null when this very file was imported before. */
	static async open(
		file: string,
		key: string,
		done: BackupMark | null,
	): Promise<BackupImport | null> {
		const fingerprint = await backupFingerprint(file);
		if (fingerprint === done?.fingerprint) return null;
		const { database, close } = await openBackup(file, key);
		try {
			return new BackupImport(
				new BackupReader(database, "internal"),
				fingerprint,
				close,
			);
		} catch (error) {
			await close();
			throw error;
		}
	}

	async close(): Promise<void> {
		this.reader.close();
		await this.remove();
	}

	/** Gives every chat the id the browser uses for it, where the browser has it. */
	matchChats(inBrowser: ReadonlySet<string>): void {
		for (const chat of this.found) {
			const id =
				!inBrowser.has(chat.chat.id) &&
				chat.otherId !== null &&
				inBrowser.has(chat.otherId)
					? chat.otherId
					: chat.chat.id;
			// Two rows for one person's two ids are one chat; both are read.
			this.byId.set(`${id}\n${String(chat.rowId)}`, {
				...chat,
				chat: { ...chat.chat, id },
			});
			const newest = this.reader.newest(chat);
			if (newest !== null)
				this.mark.to[id] = Math.max(this.mark.to[id] ?? 0, newest);
		}
	}

	chats(): BackupChat[] {
		return [...this.byId.values()];
	}

	groups(chats: readonly BackupChat[]): WaGroup[] {
		return this.reader.groups(chats);
	}

	/** The chat's messages that the browser did not have. */
	*messages(
		chat: BackupChat,
		inBrowser: ReadonlySet<string>,
	): Generator<BackupMessage> {
		for (const message of this.reader.messages(chat, this.left))
			if (!inBrowser.has(messageKey(message.row.id))) yield message;
	}
}
