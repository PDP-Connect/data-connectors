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
import { chatKind, type WaGroup } from "./parsers.ts";

/** What the backup held and was not taken, as counts of messages only. */
export interface LeftOut {
	/** WhatsApp's own notices, whose text only its app can write. */
	system: number;
	unreadable: number;
	/** The owner's messages that may be in the browser under the person's other id. */
	doubtful: number;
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
	readonly left: LeftOut = { system: 0, unreadable: 0, doubtful: 0 };
	private readonly reader: BackupReader;
	private readonly found: readonly BackupChat[];
	private readonly remove: () => Promise<void>;
	private entries: BackupChat[] = [];
	private sharesChat = false;
	private inBrowser: ReadonlyMap<string, ReadonlySet<string>> = new Map();
	private readonly keysOfPeople = new Set<string>();

	private constructor(
		reader: BackupReader,
		fingerprint: string,
		groups: boolean,
		remove: () => Promise<void>,
	) {
		this.reader = reader;
		this.remove = remove;
		this.mark = { fingerprint, groups, to: {} };
		const { chats, unreadable } = reader.chats();
		this.found = chats;
		this.left.unreadable = unreadable;
	}

	/** Null when this very file was imported before, with all that is asked for now. */
	static async open(
		file: string,
		key: string,
		done: BackupMark | null,
		groups = true,
	): Promise<BackupImport | null> {
		const fingerprint = await backupFingerprint(file);
		if (fingerprint === done?.fingerprint && (done.groups || !groups))
			return null;
		const { database, close } = await openBackup(file, key);
		try {
			const reader = new BackupReader(database, "internal");
			// The open database stays readable without its name in the folder, so a
			// run that is killed leaves no readable copy. Where the system does not
			// allow that, close() deletes it.
			await close().catch(() => undefined);
			return new BackupImport(reader, fingerprint, groups, close);
		} catch (error) {
			await close();
			throw error;
		}
	}

	async close(): Promise<void> {
		this.reader.close();
		await this.remove();
	}

	/** Before the browser is read: the browser's id for every chat both know. */
	matchChats(inBrowser: ReadonlySet<string>): void {
		this.entries = this.found.map((chat) =>
			!inBrowser.has(chat.chat.id) &&
			chat.otherId !== null &&
			inBrowser.has(chat.otherId)
				? {
						...chat,
						chat: { ...chat.chat, id: chat.otherId },
						otherId: chat.chat.id,
					}
				: chat,
		);
		this.sharesChat = this.entries.some(({ chat }) => inBrowser.has(chat.id));
		this.measure();
	}

	/**
	 * After the browser was read, with the message keys of each of its chats. A
	 * person whose two ids the backup cannot connect is found by a message both
	 * sides hold. False when nothing at all is shared: another account's backup.
	 */
	joinBrowser(inBrowser: ReadonlyMap<string, ReadonlySet<string>>): boolean {
		this.inBrowser = inBrowser;
		const chatOf = new Map<string, string>();
		for (const [id, keys] of inBrowser) {
			if (chatKind(id) !== "user") continue;
			for (const key of keys) {
				this.keysOfPeople.add(key);
				if (key.startsWith("false_")) chatOf.set(key, id);
			}
		}
		let shared =
			this.sharesChat || inBrowser.size === 0 || this.entries.length === 0;
		this.entries = this.entries.map((entry) => {
			if (inBrowser.has(entry.chat.id)) {
				shared = true;
				return entry;
			}
			if (chatKind(entry.chat.id) !== "user") return entry;
			for (const key of this.reader.receivedKeys(entry)) {
				const id = chatOf.get(`false_${key}`);
				if (id === undefined) continue;
				shared = true;
				return {
					...entry,
					chat: { ...entry.chat, id },
					otherId: entry.chat.id,
				};
			}
			return entry;
		});
		this.measure();
		return shared;
	}

	private measure(): void {
		this.mark.to = {};
		for (const entry of this.entries) {
			const newest = this.reader.newest(entry);
			const { id } = entry.chat;
			if (newest !== null)
				this.mark.to[id] = Math.max(this.mark.to[id] ?? 0, newest);
		}
	}

	chats(): readonly BackupChat[] {
		return this.entries;
	}

	groups(chats: readonly BackupChat[]): WaGroup[] {
		return this.reader.groups(chats);
	}

	/** The chat's messages that the browser did not have. */
	*messages(entry: BackupChat): Generator<BackupMessage> {
		const same = this.inBrowser.get(entry.chat.id);
		const other =
			entry.otherId === null ? undefined : this.inBrowser.get(entry.otherId);
		// A list sends one message under one key to several people. So an own
		// message found in some other person's chat is in doubt, not the same.
		const alone =
			chatKind(entry.chat.id) === "user" &&
			same === undefined &&
			other === undefined &&
			entry.otherId === null;
		for (const message of this.reader.messages(entry, this.left)) {
			const key = messageKey(message.row.id);
			if (same?.has(key) || other?.has(key)) continue;
			if (alone && message.row.from_me && this.keysOfPeople.has(key)) {
				this.left.doubtful += 1;
				continue;
			}
			yield message;
		}
	}
}
