#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP Google Messages connector (v1.0.2).
 *
 * Copies the person's SMS, MMS and RCS conversations, messages and files from
 * their Android phone, through Google's own "Messages for web" in their signed-in
 * and paired browser. The requests are the web app's own, made from a plain text
 * page of the same origin; the app itself is loaded only to sign in and to renew
 * the token. The connector is read only: it never sends, deletes, marks as read
 * or opens a conversation. The keys stay in the page.
 *
 * The phone numbers its rows itself, so records take their ids from addresses
 * and times (records.ts); a conversation keeps the id it was given while the
 * phone is the same one (identity.ts).
 *
 * Streams: account_profile, participants, conversations, messages, attachments.
 *
 * Reachability probe: exempt. Collection needs a signed-in, paired browser and
 * a phone that is on; there is no endpoint that answers without them.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import {
	type BrowserCollectContext,
	createConnectorFailure,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	makeReferenceBlobUploader,
	type ReferenceBlobUploadFn,
	runtimeBlobUploadAvailable,
} from "../../packages/polyfill-connectors/src/reference-blob-uploader.ts";
import { collect, STREAMS } from "./collect.ts";
import { openPhone, type PhoneOptions } from "./phone.ts";
import { validateRecord } from "./schemas.ts";
import {
	createPhoneHostProbe,
	ensureSession,
	probeSession,
} from "./sign-in.ts";
import { PhoneFailure } from "./types.ts";
import { reportPhoneFailure } from "./walk.ts";

/** The largest file the server takes in one piece. */
const LARGEST_FILE_BYTES = 50 * 1024 * 1024;

function largestFileBytes(env: NodeJS.ProcessEnv): number {
	const given = Number(env.PDPP_BLOB_UPLOAD_MAX_BYTES);
	return Number.isSafeInteger(given) && given > 0 ? given : LARGEST_FILE_BYTES;
}

/** Null when the host gave no way to store files. */
function hostUpload(env: NodeJS.ProcessEnv): ReferenceBlobUploadFn | null {
	const rsUrl = env.PDPP_RS_URL || env.RS_URL;
	const uploadToken = env.PDPP_BLOB_UPLOAD_TOKEN;
	if (!(runtimeBlobUploadAvailable(env) && rsUrl && uploadToken)) return null;
	return makeReferenceBlobUploader({
		connectorInstanceId: env.PDPP_CONNECTOR_INSTANCE_ID || null,
		rsUrl,
		uploadToken,
	});
}

/** A test gives its own phone timings, budget and file store. */
export async function collectWithPhone(
	ctx: Parameters<typeof collect>[0] & Pick<BrowserCollectContext, "page">,
	{
		phoneOptions,
		budget,
		now,
		upload = hostUpload(process.env),
		maxFileBytes = largestFileBytes(process.env),
	}: {
		phoneOptions?: PhoneOptions;
		budget?: Parameters<typeof collect>[1]["budget"];
		now?: () => number;
		upload?: ReferenceBlobUploadFn | null;
		maxFileBytes?: number;
	} = {},
): Promise<void> {
	try {
		const phone = await openPhone(ctx.page, phoneOptions);
		try {
			await collect(ctx, {
				phone,
				upload,
				maxFileBytes,
				...(budget ? { budget } : {}),
				...(now ? { now } : {}),
			});
		} finally {
			await phone.close();
		}
	} catch (error) {
		if (!(error instanceof PhoneFailure)) throw error;
		if (error.reason === "sign_in_required")
			throw createConnectorFailure(
				"google_messages_auth_failed",
				"Google Messages is no longer signed in and paired in this browser.",
				{ retryable: false },
			);
		await reportPhoneFailure(ctx, STREAMS, error);
	}
}

/** The phone host's probe (manifest `mobile.pageshim`). */
export const probeOnPhone = createPhoneHostProbe();

export const CONNECTOR_CONFIG = {
	name: "google_messages",
	validateRecord,
	browser: { profileName: "google_messages" },
	ensureSession,
	probeSession,
	probeSessionIsAuthoritative: true,
	retryablePattern:
		/phone_not_answering|rate_limited|source_unavailable|net::ERR|ECONN|fetch failed/i,
	collect: (ctx: BrowserCollectContext) => collectWithPhone(ctx),
};

if (isMainModule(import.meta.url)) {
	runConnector(CONNECTOR_CONFIG);
}
