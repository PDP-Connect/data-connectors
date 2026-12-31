// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sign-in and pairing. The person signs in and pairs in the web app. Whether
 * that still holds, only a session tells: the stored pairing stays in the
 * browser after Google stops taking it.
 */

import {
	BrowserHandoffReadinessTimedOutError,
	manualBrowserLogin,
} from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	createConnectorFailure,
	type EnsureSessionArgs,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { PageClient } from "./page-client.ts";
import { openPhone, type PhoneOptions } from "./phone.ts";
import {
	type MessagesPage,
	openQuietPage,
	readPairing,
	SIGN_IN_URL,
} from "./session.ts";
import { PhoneFailure } from "./types.ts";

export const SIGN_IN_MESSAGE =
	"Sign in with the Google account that your phone's Messages app uses, then confirm the emoji on your phone (Messages, your picture, Device pairing). The import starts when your conversations show.";
const SIGN_IN_TIMEOUT_SECONDS = 30 * 60;

type Pairing = Awaited<ReturnType<PageClient["pairing"]>>;

const holds = (pairing: Pairing | null): pairing is Pairing =>
	Boolean(pairing?.paired && pairing.signedIn);

type Browser = {
	readonly page: MessagesPage;
	readonly phoneOptions?: PhoneOptions;
};

/**
 * Opens a session with the phone and closes it, on the quiet page. Only a
 * refusal to sign in says no: with any other failure the pairing stands, and
 * the sync reports what happened.
 */
export async function probeSession({
	page,
	phoneOptions,
}: Browser): Promise<boolean> {
	try {
		const phone = await openPhone(page, phoneOptions);
		await phone.close();
		return true;
	} catch (error) {
		if (!(error instanceof PhoneFailure)) throw error;
		return error.reason !== "sign_in_required";
	}
}

/**
 * To be asked while the person signs in: whether the page now holds a pairing
 * that can work. It never navigates. A pairing that is stored and was just
 * refused has to change first.
 */
async function waitingFor(page: MessagesPage): Promise<() => Promise<boolean>> {
	const before = await readPairing(page);
	const refused = holds(before) ? before : null;
	return async () => {
		const now = await readPairing(page);
		return (
			holds(now) &&
			!(
				now.phoneId === refused?.phoneId &&
				now.expiresAtMs === refused?.expiresAtMs
			)
		);
	};
}

/**
 * The phone host has one probe for both: the first call opens a session, and
 * the later ones, made while the person signs in, only look.
 */
export function createPhoneHostProbe(
	phoneOptions?: PhoneOptions,
): (page: MessagesPage) => Promise<boolean> {
	let isPaired: (() => Promise<boolean>) | undefined;
	return async (page) => {
		if (isPaired) return isPaired();
		if (await probeSession({ page, ...(phoneOptions && { phoneOptions }) }))
			return true;
		isPaired = await waitingFor(page);
		return false;
	};
}

export async function ensureSession({
	assist,
	capture,
	completeAssistance,
	page,
	phoneOptions,
	sendInteraction,
}: Pick<
	EnsureSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> &
	Browser): Promise<void> {
	if (await probeSession({ page, ...(phoneOptions && { phoneOptions }) }))
		return;
	await openQuietPage(page);
	const isPaired = await waitingFor(page);
	await page.goto(SIGN_IN_URL, { waitUntil: "domcontentloaded" });
	const notPaired = () =>
		createConnectorFailure(
			"google_messages_session_missing",
			"Google Messages is not signed in and paired in this browser.",
			{ retryable: true },
		);
	let ready: boolean;
	try {
		ready = await manualBrowserLogin({
			assist,
			capture,
			completeAssistance,
			isProbeSuccessful: (paired: boolean) => paired,
			message: SIGN_IN_MESSAGE,
			page,
			probe: isPaired,
			readinessProbe: isPaired,
			readinessProbeOnHandoffPage: true,
			reason: "login",
			sendInteraction,
			timeoutSeconds: SIGN_IN_TIMEOUT_SECONDS,
		});
	} catch (error) {
		if (error instanceof BrowserHandoffReadinessTimedOutError) {
			throw notPaired();
		}
		throw error;
	}
	if (!ready) throw notPaired();
}
