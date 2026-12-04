// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared helper for persisting a Playwright `Download` artifact to disk.
 *
 * Playwright's `download.saveAs()` is the primary synchronization primitive:
 * it is safe to call while the download is still in progress and waits for
 * the artifact before copying it. If a remote browser reports a Download but
 * its backing file disappears before `saveAs()` can copy it, fall back to the
 * official `createReadStream()` API. Do not call `download.path()` first:
 * official Playwright docs note that `path()` throws when connected remotely,
 * which is exactly the shape used by Docker/n.eko browser surfaces.
 */

import { createWriteStream } from "node:fs";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Download } from "playwright";

export type PlaywrightDownloadLike = Pick<Download, "saveAs"> &
	Partial<
		Pick<
			Download,
			"createReadStream" | "failure" | "path" | "suggestedFilename" | "url"
		>
	>;

/**
 * Diagnostic info captured while persisting a Playwright Download. Surfaced
 * up to callers so a `download_empty` outcome carries the evidence needed
 * to root-cause it (saveAs error string, stream fallback bytes/error, the
 * remote browser's own `download.failure()` report) instead of being a
 * blind dead-end.
 */
export interface PlaywrightDownloadOutcome {
	bytes: number;
	downloadFailure?: string | null;
	saveAsError?: string;
	source: "dataUrl" | "saveAs" | "createReadStream";
	streamError?: string;
}

export async function readPlaywrightDownloadBuffer(
	download: PlaywrightDownloadLike,
): Promise<Buffer> {
	const tempDir = await mkdtemp(join(tmpdir(), "pdpp-playwright-download-"));
	try {
		const target = join(
			tempDir,
			download.suggestedFilename?.() || "download.bin",
		);
		await savePlaywrightDownload(download, target);
		return await readFile(target);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

/**
 * Persist a Playwright Download and return rich outcome metadata. Identical
 * to `readPlaywrightDownloadBuffer` for the happy path, but reports the
 * fallback path taken and the byte count actually written. Used by the USAA
 * export driver to surface `download_empty` evidence in the timeline.
 */
export async function readPlaywrightDownloadBufferDetailed(
	download: PlaywrightDownloadLike,
): Promise<{ buffer: Buffer; outcome: PlaywrightDownloadOutcome }> {
	const tempDir = await mkdtemp(join(tmpdir(), "pdpp-playwright-download-"));
	try {
		const target = join(
			tempDir,
			download.suggestedFilename?.() || "download.bin",
		);
		const outcome = await savePlaywrightDownloadDetailed(download, target);
		const buffer = await readFile(target);
		return { buffer, outcome: { ...outcome, bytes: buffer.length } };
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

export async function savePlaywrightDownload(
	download: PlaywrightDownloadLike,
	targetPath: string,
): Promise<void> {
	await savePlaywrightDownloadDetailed(download, targetPath);
}

/**
 * Try `saveAs` (Playwright's documented primary primitive), and fall back
 * to `createReadStream` when it either throws or silently writes a zero-byte
 * artifact. The zero-byte case has been observed with `connectOverCDP`-style
 * remote browsers (n.eko) where the artifact transfer can complete without
 * an error but without bytes — exactly the failure mode the USAA export
 * driver was hitting under `download_empty`.
 */
export async function savePlaywrightDownloadDetailed(
	download: PlaywrightDownloadLike,
	targetPath: string,
): Promise<PlaywrightDownloadOutcome> {
	await mkdir(dirname(targetPath), { recursive: true });
	const dataUrlBuffer = readDownloadDataUrl(download);
	if (dataUrlBuffer) {
		await writeFile(targetPath, dataUrlBuffer);
		return { bytes: dataUrlBuffer.length, source: "dataUrl" };
	}
	const mirrored = await copyMirroredRemoteDownload(download, targetPath);
	if (mirrored !== null) {
		return { bytes: mirrored, source: "saveAs" };
	}
	let saveAsError: string | undefined;
	let saveErr: unknown;
	try {
		await download.saveAs(targetPath);
		const size = await statSize(targetPath);
		if (size > 0) {
			return { bytes: size, source: "saveAs" };
		}
		saveAsError = "saveAs_returned_zero_bytes";
	} catch (err) {
		saveErr = err;
		saveAsError = downloadErrorMessage(err);
	}
	if (!download.createReadStream) {
		const failure = download.failure
			? await download.failure().catch((): null => null)
			: null;
		throw downloadSaveError(
			`download.saveAs failed (${saveAsError})${failure ? `; download.failure=${failure}` : ""}`,
			saveErr,
		);
	}
	try {
		const stream = await download.createReadStream();
		await pipeline(stream, createWriteStream(targetPath));
		const size = await statSize(targetPath);
		return { bytes: size, source: "createReadStream", saveAsError };
	} catch (streamErr) {
		const failure = download.failure
			? await download.failure().catch((): null => null)
			: null;
		throw downloadSaveError(
			`download.saveAs failed (${saveAsError}); createReadStream failed (${downloadErrorMessage(
				streamErr,
			)})${failure ? `; download.failure=${failure}` : ""}`,
			streamErr,
			saveErr,
		);
	}
}

const MIRROR_POLL_MS = 250;

/**
 * Remote-CDP download mirror. Over `connectOverCDP` Chrome writes a download
 * to Playwright's downloads path, which is a path on THIS machine; a browser
 * on another machine writes it to that same path on its own disk, so
 * `saveAs` cannot reach it. A host that mirrors that directory back (same
 * absolute path, each file appearing once complete) sets
 * `PDPP_REMOTE_DOWNLOAD_MIRROR_TIMEOUT_MS`, and the download is copied from
 * the mirrored file once it appears. Returns the byte count, or null when
 * the mirror is off, the download failed, or the file did not appear in
 * time; the caller then takes the normal `saveAs` path.
 */
export async function copyMirroredRemoteDownload(
	download: PlaywrightDownloadLike,
	targetPath: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<number | null> {
	const timeoutMs = Number(env.PDPP_REMOTE_DOWNLOAD_MIRROR_TIMEOUT_MS);
	if (!download.path || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return null;
	}
	let localPath: string | null;
	try {
		localPath = await download.path();
	} catch {
		return null;
	}
	if (!localPath) {
		return null;
	}
	const failure = download.failure
		? await download.failure().catch((): null => null)
		: null;
	if (failure) {
		return null;
	}
	// Counted polls instead of Date.now(): the clock is traced during a
	// scenario recording, and a replay never takes this path, so an extra
	// clock read here would shift every later recorded value.
	for (let waited = 0; waited < timeoutMs; waited += MIRROR_POLL_MS) {
		const size = await statSize(localPath);
		if (size > 0) {
			await copyFile(localPath, targetPath);
			return size;
		}
		await new Promise((resolve) =>
			setTimeout(resolve, Math.min(MIRROR_POLL_MS, timeoutMs - waited)),
		);
	}
	// One last look at the deadline: a file that landed during the final
	// sleep still counts.
	const finalSize = await statSize(localPath);
	if (finalSize > 0) {
		await copyFile(localPath, targetPath);
		return finalSize;
	}
	return null;
}

async function statSize(path: string): Promise<number> {
	try {
		const info = await stat(path);
		return info.size;
	} catch {
		return 0;
	}
}

/**
 * Wrap a download persistence failure without dropping a string `code`
 * the runtime binding set on it (for example a spent one-shot export
 * link): callers dispatch on that code, so wrapping must preserve it.
 */
function downloadSaveError(
	message: string,
	cause: unknown,
	primaryFailure?: unknown,
): Error {
	const error = new Error(message, { cause });
	// A failed fallback should not hide a coded primary failure.
	const primaryCode = (primaryFailure as { code?: unknown } | null)?.code;
	const code =
		typeof primaryCode === "string" && primaryCode.length > 0
			? primaryCode
			: (cause as { code?: unknown } | null)?.code;
	if (typeof code === "string" && code.length > 0) {
		(error as Error & { code: string }).code = code;
	}
	return error;
}

function downloadErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function readDownloadDataUrl(download: PlaywrightDownloadLike): Buffer | null {
	if (!download.url) {
		return null;
	}
	let url: string;
	try {
		url = download.url();
	} catch {
		return null;
	}
	if (!url.startsWith("data:")) {
		return null;
	}
	const commaIndex = url.indexOf(",");
	if (commaIndex < 0) {
		return null;
	}
	const metadata = url.slice("data:".length, commaIndex).toLowerCase();
	const payload = url.slice(commaIndex + 1);
	try {
		if (metadata.split(";").includes("base64")) {
			return Buffer.from(payload, "base64");
		}
		return Buffer.from(decodeURIComponent(payload), "utf8");
	} catch {
		return null;
	}
}
