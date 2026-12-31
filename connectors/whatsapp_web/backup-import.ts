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

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { type BackupMark, messageKey } from "./backup-mark.ts";
import {
	backupFingerprint,
	openBackup,
	removeLeftovers,
} from "./backup-open.ts";
import {
	type BackupChat,
	type BackupMedia,
	BackupReader,
} from "./backup-read.ts";
import { chatKind, type WaGroup, type WaMessage } from "./parsers.ts";

/** What the backup held and was not taken, as counts of messages only. */
export interface LeftOut {
	/** WhatsApp's own notices, whose text only its app can write. */
	system: number;
	unreadable: number;
	/** The owner's messages that may be in the browser under the person's other id. */
	doubtful: number;
}

/** A media file with the message it belongs to. */
export interface OwnedMedia {
	item: BackupMedia;
	chatId: string;
	/** Null when its message was left out. */
	messageId: string | null;
}

/** Per chat of the browser, its messages' ids by `messageKey`. */
export type BrowserMessages = ReadonlyMap<string, ReadonlyMap<string, string>>;

const FILE_NAME = "msgstore.db.crypt15";

/**
 * The backup in the folder a person gave: beside its Media folder, or in
 * Databases. A lone backup file under another name counts too: a copy is often
 * renamed, and WhatsApp puts a date into the names of its older backups.
 */
export function findBackup(given: string): string | null {
	const isFile = (file: string) => existsSync(file) && statSync(file).isFile();
	for (const file of [
		given,
		path.join(given, FILE_NAME),
		path.join(given, "Databases", FILE_NAME),
	])
		if (isFile(file)) return file;
	let names: string[];
	try {
		names = readdirSync(given);
	} catch {
		return null;
	}
	const others = names
		.filter((name) => name.endsWith(path.extname(FILE_NAME)))
		.map((name) => path.join(given, name))
		.filter(isFile);
	return others.length === 1 ? (others[0] ?? null) : null;
}

export class BackupImport {
	readonly mark: BackupMark;
	/** The backup file itself, whose folder says where its media is. */
	readonly file: string;
	/** Its messages were taken by an earlier run: it is open for its files only. */
	readonly messagesTaken: boolean;
	readonly left: LeftOut = { system: 0, unreadable: 0, doubtful: 0 };
	private readonly reader: BackupReader;
	private readonly found: readonly BackupChat[];
	private readonly remove: () => Promise<void>;
	private entries: BackupChat[] = [];
	private inBrowser: BrowserMessages = new Map();
	private readonly keysOfPeople = new Set<string>();

	private constructor(
		file: string,
		reader: BackupReader,
		fingerprint: string,
		groups: boolean,
		messagesTaken: boolean,
		remove: () => Promise<void>,
	) {
		this.file = file;
		this.messagesTaken = messagesTaken;
		this.reader = reader;
		this.remove = remove;
		this.mark = { fingerprint, groups, to: {} };
		const { chats, unreadable } = reader.chats();
		this.found = chats;
		this.left.unreadable = unreadable;
	}

	/**
	 * Null when this very file was imported before, with all that is asked for
	 * now. `isMediaTaken` is not given when files are not asked for.
	 */
	static async open(
		file: string,
		key: string,
		done: BackupMark | null,
		groups = true,
		isMediaTaken?: (fingerprint: string) => Promise<boolean>,
	): Promise<BackupImport | null> {
		await removeLeftovers();
		const fingerprint = await backupFingerprint(file);
		const messagesTaken =
			fingerprint === done?.fingerprint && (done.groups || !groups);
		if (messagesTaken && ((await isMediaTaken?.(fingerprint)) ?? true))
			return null;
		const { database, close } = await openBackup(file, key);
		try {
			const reader = new BackupReader(database, "internal");
			// The open database stays readable without its name in the folder, so a
			// run that is killed leaves no readable copy. Where the system does not
			// allow that, close() deletes it.
			await close().catch(() => undefined);
			return new BackupImport(
				file,
				reader,
				fingerprint,
				groups,
				messagesTaken,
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
		this.measure();
	}

	/**
	 * After the browser was read, with the message keys of each of its chats. A
	 * person whose two ids the backup cannot connect is found by a message both
	 * sides hold. False when the backup is not proven to be this account's: no
	 * message the owner sent is in both. What others wrote proves nothing: a
	 * group's messages, or one sent to a list, are the same for everybody.
	 */
	joinBrowser(inBrowser: BrowserMessages): boolean {
		this.inBrowser = inBrowser;
		const receivedIn = new Map<string, string>();
		const proof = new Set<string>();
		for (const [id, keys] of inBrowser) {
			const isPerson = chatKind(id) === "user";
			for (const key of keys.keys()) {
				const isOwn = key.startsWith("true_");
				if (isPerson) this.keysOfPeople.add(key);
				if (isPerson && !isOwn) receivedIn.set(key, id);
				if (isOwn) proof.add(key);
			}
		}
		let proven = false;
		this.entries = this.entries.map((entry) => {
			const { id } = entry.chat;
			const unpaired = chatKind(id) === "user" && !inBrowser.has(id);
			let same: string | undefined;
			for (const key of this.reader.keys(entry)) {
				if (proven && (!unpaired || same !== undefined)) break;
				proven ||= proof.has(key);
				if (unpaired) same ??= receivedIn.get(key);
			}
			return same === undefined
				? entry
				: { ...entry, chat: { ...entry.chat, id: same }, otherId: id };
		});
		this.measure();
		return proven;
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

	/** Which message of the browser this one is: its id, or null when it has none. */
	private known(entry: BackupChat): (key: string) => string | null {
		const same = this.inBrowser.get(entry.chat.id);
		const other =
			entry.otherId === null ? undefined : this.inBrowser.get(entry.otherId);
		return (key) => same?.get(key) ?? other?.get(key) ?? null;
	}

	/**
	 * A list sends one message under one key to several people. So an own message
	 * found in some other person's chat is in doubt, not the same.
	 */
	private doubt(entry: BackupChat): (key: string, fromMe: boolean) => boolean {
		const alone =
			chatKind(entry.chat.id) === "user" &&
			!this.inBrowser.has(entry.chat.id) &&
			entry.otherId === null;
		return (key, fromMe) => alone && fromMe && this.keysOfPeople.has(key);
	}

	/** The chat's messages that the browser did not have. */
	*messages(entry: BackupChat): Generator<WaMessage> {
		const known = this.known(entry);
		const isDoubtful = this.doubt(entry);
		for (const message of this.reader.messages(entry, this.left)) {
			const key = messageKey(message.id);
			if (known(key) !== null) continue;
			if (isDoubtful(key, message.from_me === true)) this.left.doubtful += 1;
			else yield message;
		}
	}

	/**
	 * Every file of every stored chat, with the id its message is stored under.
	 * `unstored` holds the chats and messages this run could not store.
	 */
	*media(unstored: ReadonlySet<string> = new Set()): Generator<OwnedMedia> {
		for (const entry of this.entries) {
			if (unstored.has(entry.chat.id)) continue;
			const known = this.known(entry);
			const isDoubtful = this.doubt(entry);
			for (const item of this.reader.media(entry)) {
				const key = messageKey(item.id);
				yield {
					item,
					chatId: entry.chat.id,
					messageId:
						known(key) ??
						(isDoubtful(key, item.fromMe) || unstored.has(item.id)
							? null
							: item.id),
				};
			}
		}
	}
}
