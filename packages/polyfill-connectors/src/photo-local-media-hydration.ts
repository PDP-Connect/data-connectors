// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import {
	contentTypeForFileName,
	type MediaHydrationResult,
	readBoundedMediaBytes,
	sanitizeHydrationError,
} from "./local-media-blob-hydration.ts";
import {
	makeReferenceBlobUploader,
	ReferenceBlobUploadFailure,
	runtimeBlobUploadAvailable,
} from "./reference-blob-uploader.ts";

interface PhotoMediaHydrationResult extends MediaHydrationResult {
	retryable?: true;
}

/**
 * Apple Photos and Google Takeout can retry uploading the same local bytes.
 * Observe transient HTTP statuses only for this upload: other connectors
 * keep the shared uploader's existing error codes and runtime behavior.
 */
export async function hydratePhotoMediaBytes(args: {
	connectorId: string;
	filePath: string;
	fileName: string;
	maxBytes: number;
	stream: string;
}): Promise<PhotoMediaHydrationResult> {
	try {
		const { bytes, sizeBytes, tooLarge } = await readBoundedMediaBytes(
			args.filePath,
			args.maxBytes,
		);
		if (tooLarge || !bytes) {
			return {
				blobRef: null,
				contentSha256: null,
				hydrationError: null,
				hydrationStatus: "skipped_too_large",
				sizeBytes,
			};
		}
		const contentSha256 = createHash("sha256").update(bytes).digest("hex");
		const rsUrl = process.env.PDPP_RS_URL || process.env.RS_URL;
		const uploadToken = process.env.PDPP_BLOB_UPLOAD_TOKEN;
		let retryableHttp = false;
		try {
			const uploader =
				runtimeBlobUploadAvailable(process.env) && rsUrl && uploadToken
					? makeReferenceBlobUploader({
							connectorInstanceId:
								process.env.PDPP_CONNECTOR_INSTANCE_ID || null,
							fetchFn: async (input, init) => {
								const response = await fetch(input, init);
								retryableHttp =
									response.status === 408 || response.status === 429;
								return response;
							},
							uploadToken,
							rsUrl,
						})
					: null;
			const blobRef = uploader
				? await uploader({
						connectorId: args.connectorId,
						content: [bytes],
						mimeType: contentTypeForFileName(args.fileName),
						recordKey: contentSha256,
						stream: args.stream,
					})
				: null;
			return {
				blobRef,
				contentSha256,
				hydrationError: null,
				hydrationStatus: blobRef ? "hydrated" : "unavailable",
				sizeBytes,
			};
		} catch (err) {
			const retryable =
				err instanceof ReferenceBlobUploadFailure &&
				(err.kind === "transport" ||
					err.kind === "http_5xx" ||
					(err.kind === "http_4xx" && retryableHttp));
			return {
				blobRef: null,
				contentSha256,
				hydrationError: sanitizeHydrationError(
					err instanceof Error ? err.message : String(err),
				),
				hydrationStatus: "failed",
				...(retryable ? { retryable: true as const } : {}),
				sizeBytes,
			};
		}
	} catch (err) {
		return {
			blobRef: null,
			contentSha256: null,
			hydrationError: sanitizeHydrationError(
				err instanceof Error ? err.message : String(err),
			),
			hydrationStatus: "failed",
			sizeBytes: null,
		};
	}
}
