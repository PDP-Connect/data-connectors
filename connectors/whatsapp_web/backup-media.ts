// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The photos, videos and files of a WhatsApp backup, from the phone's Media
 * folder beside it.
 *
 * Each file is streamed, never held whole, whatever its size. A file is read
 * only from inside the given folder: its path comes out of a database.
 */

import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	fileOfSize,
	fileUploadFetch,
} from "../../packages/polyfill-connectors/src/file-blob-upload.ts";
import { contentTypeForFileName } from "../../packages/polyfill-connectors/src/local-media-blob-hydration.ts";
import {
	makeReferenceBlobUploader,
	type ReferenceBlobRef,
	ReferenceBlobUploadFailure,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import type { BackupImport, OwnedMedia } from "./backup-import.ts";
import type { MediaMark } from "./backup-mark.ts";
import { cleanText, secondsToIso } from "./parsers.ts";

/** A host ends a run after four hours and then keeps nothing of its place. */
const TIME_LIMIT_MS = 90 * 60_000;
/** A server that refuses this many files in a row may not be taking files now. */
const REFUSALS_IN_A_ROW = 5;
const PROGRESS_EVERY_MS = 10_000;

/** Earlier servers do not send a limit with the run. */
const LARGEST_FILE_BYTES = 50 * 1024 * 1024;

export function largestFileBytes(env: NodeJS.ProcessEnv = process.env): number {
	const given = Number(env.PDPP_BLOB_UPLOAD_MAX_BYTES);
	return Number.isSafeInteger(given) && given > 0 ? given : LARGEST_FILE_BYTES;
}

/**
 * What a backup is taken under. With another choice of records, or a server
 * that takes larger files, the same backup has more to give.
 */
export function takenUnder(
	fingerprint: string,
	scope: StreamScope | undefined,
	largest = largestFileBytes(),
): string {
	return [
		fingerprint,
		String(largest),
		JSON.stringify([scope?.resources ?? null, scope?.time_range ?? null]),
	].join(" ");
}

const FILE_KEY_LENGTH = 8;

/**
 * Many file ids in a small text: 48 bits of each id's hash. With 200,000 files
 * the chance that any two are the same is under one in ten thousand.
 */
class FileSet {
	private readonly keys = new Set<string>();

	constructor(saved = "") {
		for (let i = 0; i + FILE_KEY_LENGTH <= saved.length; i += FILE_KEY_LENGTH)
			this.keys.add(saved.slice(i, i + FILE_KEY_LENGTH));
	}

	private static key(id: string): string {
		return createHash("sha256")
			.update(id)
			.digest("base64url")
			.slice(0, FILE_KEY_LENGTH);
	}

	has(id: string): boolean {
		return this.keys.has(FileSet.key(id));
	}

	add(id: string): void {
		this.keys.add(FileSet.key(id));
	}

	delete(id: string): void {
		this.keys.delete(FileSet.key(id));
	}

	/** The place of every id, the longest-standing first. */
	order(): (id: string) => number {
		const places = new Map([...this.keys].map((key, place) => [key, place]));
		return (id) => places.get(FileSet.key(id)) ?? -1;
	}

	toString(): string {
		return [...this.keys].join("");
	}
}

export type Upload = (args: {
	id: string;
	filePath: string;
	sizeBytes: number;
	mimeType: string;
}) => Promise<ReferenceBlobRef>;

/** Null when the host gave no way to store files. */
export function hostUpload(
	connectorId: string,
	env: NodeJS.ProcessEnv = process.env,
): Upload | null {
	const rsUrl = env.PDPP_RS_URL || env.RS_URL;
	const uploadToken = env.PDPP_BLOB_UPLOAD_TOKEN;
	if (!rsUrl || !uploadToken) return null;
	const connectorInstanceId = env.PDPP_CONNECTOR_INSTANCE_ID || null;
	return ({ id, filePath, mimeType, sizeBytes }) => {
		const upload = makeReferenceBlobUploader({
			connectorInstanceId,
			fetchFn: fileUploadFetch(sizeBytes),
			uploadToken,
			rsUrl,
		});
		return upload({
			connectorId,
			content: fileOfSize(filePath, sizeBytes),
			mimeType,
			recordKey: id,
			stream: "attachments",
		});
	};
}

/** The Media folder beside the backup, or null: it came without its files. */
export async function findMediaFolder(backup: string): Promise<string | null> {
	const beside = path.dirname(backup);
	const folder =
		path.basename(beside) === "Databases" ? path.dirname(beside) : beside;
	try {
		const media = await realpath(path.join(folder, "Media"));
		return (await stat(media)).isDirectory() ? media : null;
	} catch {
		return null;
	}
}

/** Tells one content of a Media folder from another, by the names in it. Null
 *  when it cannot be listed. */
export async function mediaNames(folder: string): Promise<string | null> {
	try {
		const names = await readdir(folder, { recursive: true });
		return createHash("sha256").update(names.sort().join("\0")).digest("hex");
	} catch {
		return null;
	}
}

/**
 * An earlier run took all files this backup can give now. A Media folder with
 * other files in it may have those that were missing; none at all has nothing.
 */
export async function isMediaTaken(
	backup: string,
	fingerprint: string,
	scope: StreamScope | undefined,
	prior: MediaMark | null,
): Promise<boolean> {
	if (prior?.taken !== takenUnder(fingerprint, scope)) return false;
	const folder = await findMediaFolder(backup);
	const names = folder === null ? null : await mediaNames(folder);
	return names === null || names === prior.folder;
}

const IN_MEDIA = "Media/";

/** The file inside the Media folder; null when it is not there or lies outside. */
async function fileInside(
	media: string,
	filePath: string,
): Promise<{ path: string; size: number } | null> {
	if (!filePath.startsWith(IN_MEDIA) || filePath.includes("\0")) return null;
	try {
		const real = await realpath(
			path.join(media, filePath.slice(IN_MEDIA.length)),
		);
		if (!real.startsWith(media + path.sep)) return null;
		const found = await stat(real);
		return found.isFile() ? { path: real, size: found.size } : null;
	} catch {
		return null;
	}
}

type Found = OwnedMedia & {
	file: Awaited<ReturnType<typeof fileInside>>;
};
type Status = "failed" | "hydrated" | "missing" | "too_large";

function record(
	{ item, chatId, messageId, file }: Found,
	status: Status,
	mimeType: string,
	blob: ReferenceBlobRef | null,
): RecordData {
	const name = cleanText(
		item.name ?? path.posix.basename(item.filePath),
		1024,
	).value;
	return {
		id: item.id,
		chat_id: chatId,
		message_id: messageId,
		filename: name || "file",
		content_type: mimeType,
		size_bytes: blob?.size_bytes ?? file?.size ?? item.size,
		content_sha256: blob?.sha256 ?? null,
		sent_at: secondsToIso(item.t),
		hydration_status: status,
		hydration_error: null,
		blob_ref: blob === null ? null : { ...blob },
	};
}

const MIME = /^[\w.+-]+\/[\w.+-]+$/u;
function mimeTypeOf({ item }: Found): string {
	const given = item.mimeType?.split(";")[0]?.trim() ?? "";
	return MIME.test(given) ? given : contentTypeForFileName(item.filePath);
}

const amount = (bytes: number) =>
	bytes < 1e9
		? `${Math.max(1, Math.round(bytes / 1e6)).toLocaleString("en-US")} MB`
		: `${(bytes / 1e9).toFixed(1)} GB`;
const count = (n: number) => n.toLocaleString("en-US");

export interface MediaOutcome {
	mark: MediaMark;
	considered: number;
	covered: number;
	/** This run's own time was up, and more is waiting. */
	timeIsUp: boolean;
}

export async function sendMedia(args: {
	backup: Pick<BackupImport, "media">;
	/** The Media folder. */
	folder: string;
	prior: MediaMark | null;
	/** What `taken` says when every file was handled. */
	taken: string;
	upload: Upload;
	emitRecord: (record: RecordData) => Promise<void>;
	/** False for a record the run was not asked for: its file stays unread. */
	isSelected?: (record: RecordData) => boolean;
	progress: (message: string) => Promise<void>;
	largest?: number;
	timeLimitMs?: number;
	now?: () => number;
}): Promise<MediaOutcome> {
	const now = args.now ?? Date.now;
	const largest = args.largest ?? largestFileBytes();
	const stored = new FileSet(args.prior?.stored);
	const named = new FileSet(args.prior?.named);
	const refused = new FileSet(args.prior?.refused);
	await args.progress("Looking for new files in your WhatsApp folder");
	// Before the files are looked up: one that comes later is a change.
	const names = await mediaNames(args.folder);
	const waiting: Found[] = [];
	let bytes = 0;
	let files = 0;
	for (const media of args.backup.media()) {
		if (stored.has(media.item.id)) continue;
		const file = await fileInside(args.folder, media.item.filePath);
		const found = { ...media, file };
		const example = record(found, "missing", mimeTypeOf(found), null);
		if (args.isSelected?.(example) === false) continue;
		waiting.push(found);
		if (file !== null && file.size <= largest) {
			bytes += file.size;
			files += 1;
		}
	}
	// New files first, the newest before the others. Then those only named so
	// far, and last the refused ones, the longest-waiting of them first: so the
	// same few cannot hold up the rest.
	const refusedPlace = refused.order();
	const order = new Map(
		waiting.map((found) => {
			const place = refusedPlace(found.item.id);
			return [found, place < 0 ? Number(named.has(found.item.id)) : place + 2];
		}),
	);
	waiting.sort(
		(a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0) || b.item.t - a.item.t,
	);
	await args.progress(
		files === 0
			? "Your WhatsApp folder holds no new photos, videos or files"
			: `Adding ${count(files)} photos, videos and files (${amount(bytes)}) from your WhatsApp folder`,
	);

	/** A file without its content is named once, not at every backup. */
	const name = async (found: Found, status: Status) => {
		if (named.has(found.item.id)) return;
		await args.emitRecord(record(found, status, mimeTypeOf(found), null));
		named.add(found.item.id);
	};
	const startedMs = now();
	let toldMs = startedMs;
	let sentBytes = 0;
	let sent = 0;
	let missing = 0;
	let tooLarge = 0;
	let failed = 0;
	let owed = false;
	let refusedInARow = 0;
	let timeIsUp = false;
	const isStopped = () => timeIsUp || refusedInARow >= REFUSALS_IN_A_ROW;
	for (const found of waiting) {
		const { item, file } = found;
		timeIsUp = now() - startedMs > (args.timeLimitMs ?? TIME_LIMIT_MS);
		if (isStopped()) {
			owed = true;
			break;
		}
		if (file === null) {
			missing += 1;
			await name(found, "missing");
			continue;
		}
		if (file.size > largest) {
			tooLarge += 1;
			await name(found, "too_large");
			continue;
		}
		try {
			const mimeType = mimeTypeOf(found);
			const blob = await args.upload({
				id: item.id,
				filePath: file.path,
				sizeBytes: file.size,
				mimeType,
			});
			await args.emitRecord(record(found, "hydrated", mimeType, blob));
			stored.add(item.id);
			named.delete(item.id);
			refused.delete(item.id);
			refusedInARow = 0;
			sent += 1;
			sentBytes += file.size;
		} catch (error) {
			if (!(error instanceof ReferenceBlobUploadFailure)) throw error;
			failed += 1;
			// A file refused for the first time is tried once more in the next run.
			// After that it waits for the next backup.
			const isFirst = !refused.has(item.id);
			owed ||= isFirst;
			refused.delete(item.id);
			refused.add(item.id);
			const isServerAway =
				error.kind === "http_5xx" || error.kind === "transport";
			// A file that cannot be read, or is refused again for what it is, says
			// nothing about the server.
			if (isServerAway || (isFirst && error.kind !== "source_content_failed"))
				refusedInARow += 1;
			await name(found, "failed");
		}
		if (now() - toldMs >= PROGRESS_EVERY_MS) {
			toldMs = now();
			await args.progress(
				`Added ${count(sent)} of ${count(files)} photos, videos and files (${amount(sentBytes)} of ${amount(bytes)})`,
			);
		}
	}
	const notes = [
		missing > 0
			? `${count(missing)} are not in the folder, so only their names are here`
			: "",
		tooLarge > 0
			? `${count(tooLarge)} are larger than the ${amount(largest)} the server takes, so only their names and sizes are here`
			: "",
		failed > 0 ? `${count(failed)} could not be stored` : "",
		owed ? "the rest comes with the next sync" : "",
	].filter(Boolean);
	if (waiting.length > 0)
		await args.progress(
			`Added ${count(sent)} photos, videos and files from your WhatsApp folder${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`,
		);
	return {
		mark: {
			// Else the same backup is opened again next time.
			taken: owed ? null : args.taken,
			folder: names,
			stored: stored.toString(),
			named: named.toString(),
			refused: refused.toString(),
		},
		considered: files,
		covered: sent,
		timeIsUp,
	};
}
