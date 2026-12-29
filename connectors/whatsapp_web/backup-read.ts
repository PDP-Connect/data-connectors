// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reads WhatsApp's own message database (Android, msgstore.db) into the same
 * rows the browser page gives, so that one message becomes one record whether
 * it came from the browser or from the backup.
 *
 * WhatsApp adds columns and tables all the time: a column or table that a
 * database does not have reads as null, and only the message, chat and jid
 * tables are required.
 */

import type { DatabaseSync } from "node:sqlite";
import type { WaChat, WaGroup, WaMessage } from "./parsers.ts";

type Row = Record<string, unknown>;

/**
 * Asked for when a backup is read, not imported: the phone app's build has no
 * SQLite and refuses an import of it.
 */
const openDatabase = (file: string): DatabaseSync =>
	new (process.getBuiltinModule("node:sqlite").DatabaseSync)(file, {
		readOnly: true,
	});

/** Android's numbers for a kind of message, as the browser page names them. */
const MESSAGE_TYPES: Record<number, string> = {
	0: "chat",
	1: "image",
	2: "audio",
	3: "video",
	4: "vcard",
	5: "location",
	9: "document",
	13: "video",
	14: "multi_vcard",
	15: "revoked",
	16: "location",
	20: "sticker",
	42: "image",
	43: "video",
	64: "revoked",
	66: "poll_creation",
};
/** Notices such as "messages are encrypted": the page builds their text itself. */
const SYSTEM_TYPE = 7;
/** A voice message, told apart from an audio file by where it came from. */
const VOICE_ORIGIN = 1;

export class BackupShapeError extends Error {
	constructor(table: string) {
		super(`The backup's database has no usable "${table}" table.`);
		this.name = "BackupShapeError";
	}
}

/** Which of a person's two ids a record uses: the phone number's or WhatsApp's own. */
export type PersonForm = "phone" | "internal";

export interface BackupChat {
	rowId: number;
	chat: WaChat;
	/** The same chat under the person's other id, when the backup knows it. */
	otherId: string | null;
}

/** A media file the phone has, or had. */
export interface BackupMedia {
	/** The id of its message. */
	id: string;
	fromMe: boolean;
	/** Seconds. */
	t: number;
	/** A path below the phone's WhatsApp folder. */
	filePath: string;
	mimeType: string | null;
	name: string | null;
	size: number | null;
}

const text = (value: unknown): string | null =>
	typeof value === "string" && value !== "" ? value : null;
const number = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;
/** Android counts in milliseconds, the page in seconds. */
const seconds = (value: unknown): number | null => {
	const ms = number(value);
	return ms === null || ms <= 0 ? null : Math.floor(ms / 1000);
};

/** An id as the page writes it: no device part, and c.us for a phone number. */
export function pageId(raw: unknown): string | null {
	const match = /^([^@]+)@([^@]+)$/u.exec(text(raw) ?? "");
	if (!match?.[1] || !match[2]) return null;
	const server = match[2] === "s.whatsapp.net" ? "c.us" : match[2];
	const user =
		server === "c.us" || server === "lid"
			? match[1].replace(/[.:]\d+(?::\d+)?$/u, "")
			: match[1];
	return `${user}@${server}`;
}

export class BackupReader {
	private readonly db: DatabaseSync;
	private readonly form: PersonForm;
	private readonly columns = new Map<string, ReadonlySet<string>>();
	private readonly ids = new Map<number, string>();
	private readonly phoneOf = new Map<string, string>();
	private readonly internalOf = new Map<string, string>();

	constructor(database: string, form: PersonForm) {
		this.form = form;
		this.db = openDatabase(database);
		try {
			for (const table of ["message", "chat", "jid"])
				if (this.has(table).size === 0) throw new BackupShapeError(table);
			for (const [table, column] of [
				["message", "key_id"],
				["message", "chat_row_id"],
				["message", "timestamp"],
				["chat", "jid_row_id"],
				["jid", "raw_string"],
			] as const)
				if (!this.has(table).has(column)) throw new BackupShapeError(table);
			this.loadIds();
		} catch (error) {
			this.close();
			throw error;
		}
	}

	close(): void {
		this.db.close();
	}

	/** The table's columns; none when the table is not there. */
	private has(table: string): ReadonlySet<string> {
		let known = this.columns.get(table);
		if (known === undefined) {
			known = new Set(
				this.db
					.prepare("SELECT name FROM pragma_table_info(?)")
					.all(table)
					.map((row) => String((row as Row).name)),
			);
			this.columns.set(table, known);
		}
		return known;
	}

	/** `alias.column AS name`, or null when this database does not have it. */
	private column(table: string, name: string, as = name): string {
		return this.has(table).has(name)
			? `${table}.${name} AS ${as}`
			: `NULL AS ${as}`;
	}

	private join(table: string): string {
		return this.has(table).has("message_row_id")
			? `LEFT JOIN ${table} ON ${table}.message_row_id = message._id`
			: "";
	}

	private loadIds(): void {
		for (const row of this.db
			.prepare("SELECT _id, raw_string FROM jid")
			.iterate() as Iterable<Row>) {
			const id = pageId(row.raw_string);
			if (id !== null) this.ids.set(Number(row._id), id);
		}
		if (!this.has("jid_map").has("lid_row_id")) return;
		for (const row of this.db
			.prepare("SELECT lid_row_id, jid_row_id FROM jid_map")
			.iterate() as Iterable<Row>) {
			const internal = this.ids.get(Number(row.lid_row_id));
			const phone = this.ids.get(Number(row.jid_row_id));
			if (!internal?.endsWith("@lid") || !phone?.endsWith("@c.us")) continue;
			this.phoneOf.set(internal, phone);
			this.internalOf.set(phone, internal);
		}
	}

	/** A person's or group's id in the chosen form, where the backup knows it. */
	private id(rowId: unknown): string | null {
		const id = this.ids.get(Number(rowId));
		if (id === undefined) return null;
		return (
			(this.form === "phone" ? this.phoneOf : this.internalOf).get(id) ?? id
		);
	}

	private count(where: string, value: number): number {
		const kind = this.has("message").has("message_type")
			? `AND (message.message_type IS NULL OR message.message_type <> ${String(SYSTEM_TYPE)})`
			: "";
		const row = this.db
			.prepare(`SELECT count(*) AS n FROM message WHERE ${where} ${kind}`)
			.get(value) as Row | undefined;
		return number(row?.n) ?? 0;
	}

	/** The chat's messages as `messageKey` writes them. */
	*keys(chat: BackupChat): Generator<string> {
		if (!this.has("message").has("from_me")) return;
		for (const row of this.db
			.prepare(
				"SELECT from_me, key_id FROM message WHERE chat_row_id = ? AND key_id IS NOT NULL",
			)
			.iterate(chat.rowId) as Iterable<Row>)
			yield `${String(row.from_me === 1)}_${String(row.key_id)}`;
	}

	/**
	 * Every chat, and how many messages belong to no chat that has an id. The
	 * status feed is not a chat in the browser either.
	 */
	chats(): { chats: BackupChat[]; unreadable: number } {
		const chats: BackupChat[] = [];
		let unreadable = 0;
		const column = (name: string) => this.column("chat", name);
		for (const row of this.db
			.prepare(
				`SELECT chat._id AS row_id, chat.jid_row_id AS jid_row_id, ${column("subject")}, ${column("archived")}, ${column("sort_timestamp")} FROM chat ORDER BY chat._id`,
			)
			.iterate() as Iterable<Row>) {
			const id = this.id(row.jid_row_id);
			if (id === null) {
				unreadable += this.count("message.chat_row_id = ?", Number(row.row_id));
				continue;
			}
			if (id === "status@broadcast") continue;
			chats.push({
				rowId: Number(row.row_id),
				otherId: this.phoneOf.get(id) ?? this.internalOf.get(id) ?? null,
				chat: {
					id,
					server: id.split("@")[1] ?? null,
					title: text(row.subject),
					t: seconds(row.sort_timestamp),
					archive: row.archived === 1,
				},
			});
		}
		// Row -1 is WhatsApp's own placeholder.
		unreadable += this.count(
			"message.chat_row_id > ? AND message.chat_row_id NOT IN (SELECT _id FROM chat)",
			0,
		);
		return { chats, unreadable };
	}

	/** The time (seconds) of the chat's newest message that can be read; null when it has none. */
	newest(chat: BackupChat): number | null {
		const row = this.db
			.prepare(
				"SELECT max(timestamp) AS newest FROM message WHERE chat_row_id = ? AND key_id IS NOT NULL",
			)
			.get(chat.rowId) as Row | undefined;
		return seconds(row?.newest);
	}

	/**
	 * One chat's messages, oldest first, read row by row. A message without an
	 * id or time cannot be matched with the browser's and is counted, not made up.
	 */
	*messages(
		chat: BackupChat,
		left: { system: number; unreadable: number },
	): Generator<WaMessage> {
		const m = (name: string) => this.column("message", name);
		const media = (name: string, as = name) =>
			this.column("message_media", name, as);
		const select = [
			"message._id AS row_id",
			"message.key_id AS key_id",
			"message.timestamp AS timestamp",
			m("from_me"),
			m("sender_jid_row_id"),
			m("message_type"),
			m("text_data"),
			m("starred"),
			m("origin"),
			media("mime_type"),
			media("file_length"),
			media("file_size"),
			media("media_name"),
			media("media_duration"),
			media("media_caption"),
			this.column("message_quoted", "key_id", "quoted_id"),
			this.column("message_location", "latitude"),
			this.column("message_location", "longitude"),
			this.column("message_location", "place_name"),
			this.column("message_forwarded", "forward_score"),
		].join(", ");
		const cards = this.has("message_vcard").has("vcard")
			? this.db.prepare(
					"SELECT vcard FROM message_vcard WHERE message_row_id = ? ORDER BY _id",
				)
			: null;
		for (const row of this.db
			.prepare(
				`SELECT ${select} FROM message ${[
					"message_media",
					"message_quoted",
					"message_location",
					"message_forwarded",
				]
					.map((table) => this.join(table))
					.join(" ")} WHERE message.chat_row_id = ? ORDER BY message._id`,
			)
			.iterate(chat.rowId) as Iterable<Row>) {
			const code = number(row.message_type);
			if (code === SYSTEM_TYPE) {
				left.system += 1;
				continue;
			}
			const said = this.whoAndWhen(chat, row);
			if (said === null) {
				left.unreadable += 1;
				continue;
			}
			const { id, fromMe, group, sender, t } = said;
			const type =
				code === 2 && row.origin === VOICE_ORIGIN
					? "ptt"
					: (MESSAGE_TYPES[code ?? -1] ?? "unknown");
			const isText = type === "chat";
			const written = text(row.text_data);
			const vcards =
				type === "vcard" || type === "multi_vcard"
					? (cards?.all(Number(row.row_id)) ?? []).map((card) =>
							text((card as Row).vcard),
						)
					: null;
			yield {
				id,
				remote: chat.chat.id,
				from_me: fromMe,
				author: group ? sender : null,
				type,
				body: isText ? written : null,
				caption: isText ? null : (text(row.media_caption) ?? written),
				t,
				quoted_id: text(row.quoted_id),
				is_forwarded: (number(row.forward_score) ?? 0) > 0,
				star: row.starred === 1,
				mimetype: text(row.mime_type),
				size: number(row.file_length) ?? number(row.file_size),
				filename: type === "document" ? text(row.media_name) : null,
				duration: number(row.media_duration),
				poll_name: type === "poll_creation" ? written : null,
				lat: number(row.latitude),
				lng: number(row.longitude),
				loc: text(row.place_name),
				vcards,
			};
		}
	}

	/** A message's id as the browser writes it, or null when it cannot be told. */
	private whoAndWhen(chat: BackupChat, row: Row) {
		const key = text(row.key_id);
		const t = seconds(row.timestamp);
		const group = chat.chat.id.endsWith("@g.us");
		const fromMe = row.from_me === 1;
		const sender = this.id(row.sender_jid_row_id);
		if (key === null || t === null || (group && !fromMe && sender === null))
			return null;
		const author = group && !fromMe ? `_${sender ?? ""}` : "";
		return {
			id: `${String(fromMe)}_${chat.chat.id}_${key}${author}`,
			fromMe,
			group,
			sender,
			t,
		};
	}

	/**
	 * The chat's files that were on the phone. One that could be seen only once
	 * is left alone, and one that was never downloaded has no path.
	 */
	*media(chat: BackupChat): Generator<BackupMedia> {
		if (!this.has("message_media").has("file_path")) return;
		const viewOnce = this.has("message_view_once_media").has("message_row_id")
			? "AND message._id NOT IN (SELECT message_row_id FROM message_view_once_media)"
			: "";
		const select = [
			"message.key_id AS key_id",
			"message.timestamp AS timestamp",
			this.column("message", "from_me"),
			this.column("message", "sender_jid_row_id"),
			...[
				"file_path",
				"mime_type",
				"media_name",
				"file_length",
				"file_size",
			].map((name) => this.column("message_media", name)),
		].join(", ");
		for (const row of this.db
			.prepare(
				`SELECT ${select} FROM message JOIN message_media ON message_media.message_row_id = message._id WHERE message.chat_row_id = ? AND message_media.file_path IS NOT NULL ${viewOnce}`,
			)
			.iterate(chat.rowId) as Iterable<Row>) {
			const said = this.whoAndWhen(chat, row);
			const filePath = text(row.file_path);
			if (said === null || filePath === null) continue;
			yield {
				id: said.id,
				fromMe: said.fromMe,
				t: said.t,
				filePath,
				mimeType: text(row.mime_type),
				name: text(row.media_name),
				size: number(row.file_length) ?? number(row.file_size),
			};
		}
	}

	/** Every group chat with the people in it. */
	groups(chats: readonly BackupChat[]): WaGroup[] {
		const members = this.has("group_participant_user").has("user_jid_row_id")
			? this.db.prepare(
					`SELECT user_jid_row_id, ${this.column("group_participant_user", "rank")} FROM group_participant_user WHERE group_jid_row_id = (SELECT jid_row_id FROM chat WHERE _id = ?) ORDER BY _id`,
				)
			: null;
		const created = this.has("chat").has("created_timestamp")
			? this.db.prepare("SELECT created_timestamp FROM chat WHERE _id = ?")
			: null;
		return chats
			.filter(({ chat }) => chat.id.endsWith("@g.us"))
			.map(({ chat, rowId }) => ({
				id: chat.id,
				subject: chat.title ?? null,
				creation: seconds((created?.get(rowId) as Row)?.created_timestamp),
				participants: ((members?.all(rowId) ?? []) as Row[]).flatMap(
					({ user_jid_row_id, rank }) => {
						const id = this.id(user_jid_row_id);
						return id === null
							? []
							: [
									{
										id,
										is_admin: rank === 1 || rank === 2,
										is_super_admin: rank === 2,
									},
								];
					},
				),
			}));
	}
}
