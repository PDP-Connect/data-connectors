// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Opens a WhatsApp end-to-end encrypted backup (msgstore.db.crypt15) with the
 * 64-digit key its owner saved, into a private temporary SQLite file.
 *
 * The file is: one byte with the header's length, for a message database one
 * marker byte (1), the header (protobuf; field 3 holds the 16-byte nonce), the
 * AES-256-GCM ciphertext of a zlib stream, its 16-byte tag and a 16-byte MD5.
 * The cipher's key is derived from the 64 digits with HMAC-SHA256.
 *
 * The key and the decrypted text never appear in an error, a log or a record.
 * The file is streamed, never held in memory whole.
 */

import { createDecipheriv, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";

const TAG_BYTES = 16;
const FOOTER_BYTES = TAG_BYTES + 16;
const NONCE_BYTES = 16;
/** Key type 1, then field 3 (18 bytes) with its field 1 (16 bytes): the nonce. */
const NONCE_FIELD = Buffer.from([0x1a, 0x12, 0x0a, NONCE_BYTES]);
const SQLITE_MAGIC = "SQLite format 3\0";
const NOT_MESSAGES =
	"This backup opened, but it is not WhatsApp's message database (msgstore.db.crypt15).";

export type BackupProblem =
	/** The key is not 64 digits (0-9, a-f). */
	| "key_format"
	/** Not a file this reader knows. */
	| "not_a_backup"
	/** The key does not open this file. */
	| "wrong_key"
	/** The key fits, but the file is cut off or changed. */
	| "damaged"
	/** It opened, but holds something other than a message database. */
	| "not_messages";

export class BackupError extends Error {
	readonly problem: BackupProblem;
	constructor(problem: BackupProblem, message: string) {
		super(message);
		this.name = "BackupError";
		this.problem = problem;
	}
}

/** The 64 digits as typed or pasted: spaces, dashes and line breaks do not matter. */
export function parseBackupKey(typed: string): Buffer {
	const digits = typed.replace(/[\s-]/gu, "");
	if (!/^[0-9a-f]{64}$/iu.test(digits))
		throw new BackupError(
			"key_format",
			"The backup key must have 64 characters, each a digit or a letter from a to f.",
		);
	return Buffer.from(digits, "hex");
}

/** The key of the local backup file, derived from the owner's 64 digits. */
function fileKey(root: Buffer): Buffer {
	const inner = createHmac("sha256", Buffer.alloc(32)).update(root).digest();
	return createHmac("sha256", inner)
		.update(Buffer.concat([Buffer.from("backup encryption"), Buffer.from([1])]))
		.digest();
}

interface Layout {
	nonce: Buffer;
	tag: Buffer;
	start: number;
	end: number;
}

async function readLayout(file: string): Promise<Layout> {
	const handle = await open(file, "r");
	try {
		const { size } = await handle.stat();
		const head = Buffer.alloc(Math.min(size, 300));
		await handle.read(head, 0, head.length, 0);
		const headerBytes = head[0] ?? 0;
		const headerStart = head[1] === 1 ? 2 : 1;
		const start = headerStart + headerBytes;
		const header = head.subarray(headerStart, start);
		const at = header.indexOf(NONCE_FIELD);
		if (at < 0 || at > 8 || size <= start + FOOTER_BYTES)
			throw new BackupError(
				"not_a_backup",
				"This is not a WhatsApp end-to-end encrypted backup (msgstore.db.crypt15).",
			);
		const nonceAt = at + NONCE_FIELD.length;
		const tag = Buffer.alloc(TAG_BYTES);
		await handle.read(tag, 0, TAG_BYTES, size - FOOTER_BYTES);
		return {
			nonce: Buffer.from(header.subarray(nonceAt, nonceAt + NONCE_BYTES)),
			tag,
			start,
			end: size - FOOTER_BYTES,
		};
	} finally {
		await handle.close();
	}
}

/** Fails when the stream does not begin as `accept` says; passes everything on. */
function checkStart(
	bytes: number,
	accept: (head: Buffer) => boolean,
	failure: () => BackupError,
): Transform {
	let head: Buffer | null = Buffer.alloc(0);
	const check = (): Error | null => {
		try {
			return head === null || accept(head.subarray(0, bytes))
				? null
				: failure();
		} catch (error) {
			return error as Error;
		}
	};
	return new Transform({
		transform(chunk: Buffer, _encoding, done) {
			if (head === null) return done(null, chunk);
			head = Buffer.concat([head, chunk]);
			if (head.length < bytes) return done();
			const problem = check();
			if (problem) return done(problem);
			const all = head;
			head = null;
			return done(null, all);
		},
		flush(done) {
			done(check());
		},
	});
}

/** Tells one backup file from another without reading it whole: its checksums. */
export async function backupFingerprint(file: string): Promise<string> {
	const { tag, end } = await readLayout(file);
	return `${String(end)}:${tag.toString("hex")}`;
}

export interface OpenedBackup {
	/** The readable database, in a folder only this user can enter. */
	database: string;
	/** Deletes it. */
	close: () => Promise<void>;
}

const FOLDER_PREFIX = "pdpp-whatsapp-";
const DAY_MS = 86_400_000;

/** Deletes what a run that was killed while it opened a backup left behind. */
async function removeLeftovers(): Promise<void> {
	const names = await readdir(tmpdir()).catch(() => []);
	await Promise.all(
		names
			.filter((name) => name.startsWith(FOLDER_PREFIX))
			.map(async (name) => {
				const folder = path.join(tmpdir(), name);
				const { mtimeMs } = await stat(folder);
				if (Date.now() - mtimeMs > DAY_MS)
					await rm(folder, { recursive: true, force: true });
			}),
	).catch(() => undefined);
}

/**
 * Opens the backup. The database is only handed over once the whole file has
 * passed its integrity check; after a failure nothing is left behind.
 */
export async function openBackup(
	file: string,
	key: string,
): Promise<OpenedBackup> {
	const root = parseBackupKey(key);
	const layout = await readLayout(file);
	await removeLeftovers();
	const dir = await mkdtemp(path.join(tmpdir(), FOLDER_PREFIX));
	const close = () => rm(dir, { recursive: true, force: true, maxRetries: 3 });
	try {
		const database = path.join(dir, "messages.db");
		const decipher = createDecipheriv(
			"aes-256-gcm",
			fileKey(root),
			layout.nonce,
		).setAuthTag(layout.tag);
		let decrypted = false;
		decipher.once("end", () => {
			decrypted = true;
		});
		try {
			await pipeline(
				createReadStream(file, { start: layout.start, end: layout.end - 1 }),
				decipher,
				checkStart(
					2,
					(head) => {
						// A ZIP: another of WhatsApp's backup files, opened with the right key.
						if (head.toString("latin1") === "PK")
							throw new BackupError("not_messages", NOT_MESSAGES);
						return (
							head.length >= 2 &&
							head[0] === 0x78 &&
							head.readUInt16BE(0) % 31 === 0
						);
					},
					() =>
						new BackupError(
							"wrong_key",
							"This key does not open this backup. Check the 64 characters; if you turned the encrypted backup off and on again, the key is a new one.",
						),
				),
				createInflate(),
				checkStart(
					SQLITE_MAGIC.length,
					(head) =>
						head.subarray(0, SQLITE_MAGIC.length).toString("latin1") ===
						SQLITE_MAGIC,
					() => new BackupError("not_messages", NOT_MESSAGES),
				),
				createWriteStream(database, { mode: 0o600, flags: "wx" }),
			);
		} catch (error) {
			if (error instanceof BackupError) throw error;
			const code = (error as NodeJS.ErrnoException).code;
			// A full disk or an unreadable file is not a damaged backup.
			if (code !== undefined && /^E[A-Z]+$/u.test(code)) throw error;
			throw new BackupError(
				"damaged",
				"The backup file is cut off or damaged. Copy it from the phone again.",
			);
		}
		if (!decrypted)
			throw new BackupError(
				"damaged",
				"The backup file is cut off or damaged. Copy it from the phone again.",
			);
		// The copy has no write-ahead file beside it: say so in its header (two
		// bytes), so that it can be read after its folder is gone.
		const handle = await open(database, "r+");
		try {
			await handle.write(Buffer.from([1, 1]), 0, 2, 18);
		} finally {
			await handle.close();
		}
		return { database, close };
	} catch (error) {
		await close();
		throw error;
	}
}
