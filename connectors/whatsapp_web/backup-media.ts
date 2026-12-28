// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The photos, videos and files of a WhatsApp backup, from the phone's Media
 * folder beside it.
 *
 * Each file is streamed, never held whole, whatever its size. A file is read
 * only from inside the given folder: its path comes out of a database.
 */

import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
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
/** A server that refuses this many files in a row is not taking files now. */
const REFUSALS_IN_A_ROW = 5;
const PROGRESS_EVERY_MS = 10_000;

export type Upload = (args: {
	id: string;
	filePath: string;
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
	const upload = makeReferenceBlobUploader({
		connectorInstanceId: env.PDPP_CONNECTOR_INSTANCE_ID || null,
		uploadToken,
		rsUrl,
	});
	return ({ id, filePath, mimeType }) =>
		upload({
			connectorId,
			content: createReadStream(filePath),
			mimeType,
			recordKey: id,
			stream: "attachments",
		});
}

/** The folder that holds Media, or null: the backup came without its files. */
export async function findMediaFolder(backup: string): Promise<string | null> {
	const beside = path.dirname(backup);
	for (const folder of [beside, path.dirname(beside)]) {
		if (folder !== beside && path.basename(beside) !== "Databases") continue;
		const media = await stat(path.join(folder, "Media")).catch(() => null);
		if (media?.isDirectory()) return await realpath(folder);
	}
	return null;
}

/** The file inside the folder; null when it is not there or lies outside. */
async function fileInside(
	folder: string,
	filePath: string,
): Promise<{ path: string; size: number } | null> {
	if (filePath.includes("\0") || path.isAbsolute(filePath)) return null;
	try {
		const real = await realpath(path.join(folder, filePath));
		if (!real.startsWith(folder + path.sep)) return null;
		const found = await stat(real);
		return found.isFile() ? { path: real, size: found.size } : null;
	} catch {
		return null;
	}
}

type Found = OwnedMedia & {
	file: Awaited<ReturnType<typeof fileInside>>;
};

function record(
	{ item, chatId, messageId, file }: Found,
	status: "failed" | "hydrated" | "missing",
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
	backup: BackupImport;
	folder: string;
	prior: MediaMark | null;
	upload: Upload;
	emitRecord: (record: RecordData) => Promise<void>;
	progress: (message: string) => Promise<void>;
	timeLimitMs?: number;
	now?: () => number;
}): Promise<MediaOutcome> {
	const now = args.now ?? Date.now;
	const to: Record<string, number> = { ...args.prior?.to };
	const owed = new Set(args.prior?.owed);
	const wasOwed = new Set(owed);
	// One list per chat, oldest first, so that a time says how far a chat is.
	const byChat = new Map<string, Found[]>();
	const inBackup = new Set<string>();
	let bytes = 0;
	let files = 0;
	for (const media of args.backup.media()) {
		const { item, chatId } = media;
		inBackup.add(item.id);
		// Files of the very second a run ended at are sent again.
		if (item.t < (to[chatId] ?? 0) && !owed.has(item.id)) continue;
		const file = await fileInside(args.folder, item.filePath);
		if (file !== null) {
			bytes += file.size;
			files += 1;
		}
		const list = byChat.get(chatId);
		if (list) list.push({ ...media, file });
		else byChat.set(chatId, [{ ...media, file }]);
	}
	for (const id of owed) if (!inBackup.has(id)) owed.delete(id);
	await args.progress(
		files === 0
			? "Your WhatsApp folder holds no new photos, videos or files"
			: `Adding ${count(files)} photos, videos and files (${amount(bytes)}) from your WhatsApp folder`,
	);

	const startedMs = now();
	let toldMs = startedMs;
	let sentBytes = 0;
	let sent = 0;
	let missing = 0;
	let failed = 0;
	let refused = 0;
	let inARow = 0;
	let timeIsUp = false;
	const isStopped = () => timeIsUp || inARow >= REFUSALS_IN_A_ROW;
	for (const [chatId, list] of byChat) {
		if (isStopped()) break;
		list.sort((a, b) => a.item.t - b.item.t);
		for (const found of list) {
			const { item, file } = found;
			timeIsUp = now() - startedMs > (args.timeLimitMs ?? TIME_LIMIT_MS);
			if (isStopped()) break;
			const mimeType = mimeTypeOf(found);
			if (file === null) {
				missing += 1;
				// Named once: the phone may have deleted it long ago.
				if (!wasOwed.has(item.id))
					await args.emitRecord(record(found, "missing", mimeType, null));
				owed.add(item.id);
			} else {
				try {
					const blob = await args.upload({
						id: item.id,
						filePath: file.path,
						mimeType,
					});
					await args.emitRecord(record(found, "hydrated", mimeType, blob));
					owed.delete(item.id);
					inARow = 0;
					sent += 1;
					sentBytes += file.size;
				} catch (error) {
					if (!(error instanceof ReferenceBlobUploadFailure)) throw error;
					failed += 1;
					// A file that cannot be read says nothing about the server.
					if (error.kind !== "source_content_failed") {
						refused += 1;
						inARow += 1;
					}
					if (!wasOwed.has(item.id))
						await args.emitRecord(record(found, "failed", mimeType, null));
					owed.add(item.id);
				}
			}
			to[chatId] = Math.max(to[chatId] ?? 0, item.t);
			if (now() - toldMs >= PROGRESS_EVERY_MS) {
				toldMs = now();
				await args.progress(
					`Added ${count(sent)} of ${count(files)} photos, videos and files (${amount(sentBytes)} of ${amount(bytes)})`,
				);
			}
		}
	}
	const notes = [
		missing > 0
			? `${count(missing)} are no longer in the folder, so only their names are here`
			: "",
		failed > 0
			? `${count(failed)} could not be stored and are tried again`
			: "",
		isStopped() ? "the rest comes with the next sync" : "",
	].filter(Boolean);
	if (files + missing > 0)
		await args.progress(
			`Added ${count(sent)} photos, videos and files from your WhatsApp folder${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`,
		);
	return {
		mark: {
			// Not taken in full: the same backup is opened again next time.
			fingerprint:
				timeIsUp || refused > 0 ? null : args.backup.mark.fingerprint,
			to,
			owed: [...owed],
		},
		considered: files,
		covered: sent,
		timeIsUp,
	};
}
