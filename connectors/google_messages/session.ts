// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sign-in and pairing, and the way from Node to the page's client. The person
 * signs in and pairs in the web app; collection then runs on a plain text page
 * of the same origin, so the app is not running and does not take the phone's
 * answers for itself.
 */

import type { Page } from "playwright";
import {
	BrowserHandoffReadinessTimedOutError,
	manualBrowserLogin,
} from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	createConnectorFailure,
	type EnsureSessionArgs,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	callPageClient,
	installPageClient,
	NAME_HELPER,
	type PageClient,
	type Pairing,
} from "./page-client.ts";
import { installPageDownload } from "./page-download.ts";
import { installPageKit } from "./page-kit.ts";
import { PAGE_WIRE } from "./wire.ts";

const ORIGIN = "https://messages.google.com";
export const QUIET_URL = `${ORIGIN}/web/timesource`;
export const APP_URL = `${ORIGIN}/web/conversations`;
export const SIGN_IN_URL = `${ORIGIN}/web/authentication`;
export const SIGN_IN_MESSAGE =
	"Sign in with the Google account that your phone's Messages app uses, then confirm the emoji on your phone (Messages, your picture, Device pairing). The import starts when your conversations show.";
const SIGN_IN_TIMEOUT_SECONDS = 30 * 60;

export type MessagesPage = Pick<Page, "evaluate" | "goto" | "url">;

/** Puts the client into whatever page is loaded; does nothing if it is there. */
export async function installClient(page: MessagesPage): Promise<void> {
	await page.evaluate(NAME_HELPER);
	await page.evaluate(installPageKit);
	await page.evaluate(installPageDownload);
	await page.evaluate(installPageClient, PAGE_WIRE);
}

export async function callClient<M extends keyof PageClient>(
	page: MessagesPage,
	method: M,
	arg?: Parameters<PageClient[M]>[0],
): Promise<Awaited<ReturnType<PageClient[M]>> | null> {
	return (await page.evaluate(callPageClient, {
		arg,
		method,
	})) as Awaited<ReturnType<PageClient[M]>> | null;
}

export async function openQuietPage(page: MessagesPage): Promise<void> {
	if (page.url() !== QUIET_URL) {
		await page.goto(QUIET_URL, { waitUntil: "domcontentloaded" });
	}
	await installClient(page);
}

/** What the loaded page says of the pairing. Never navigates. */
export async function readPairing(page: MessagesPage): Promise<Pairing | null> {
	// Nothing is put into a page of another site, such as Google's sign-in.
	if (!page.url().startsWith(`${ORIGIN}/`)) return null;
	try {
		await installClient(page);
		return await callClient(page, "pairing");
	} catch {
		// A page on its way to another cannot be read.
		return null;
	}
}

async function isPaired(page: MessagesPage): Promise<boolean> {
	const pairing = await readPairing(page);
	return Boolean(pairing?.paired && pairing.signedIn);
}

/** Reads the pairing on the quiet page; the web app itself is not loaded. */
export async function probeSession({
	page,
}: {
	page: MessagesPage;
}): Promise<boolean> {
	try {
		await openQuietPage(page);
	} catch {
		return false;
	}
	return isPaired(page);
}

export async function ensureSession({
	assist,
	capture,
	completeAssistance,
	page,
	sendInteraction,
}: Pick<
	EnsureSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
>): Promise<void> {
	if (await probeSession({ page })) return;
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
			probe: () => isPaired(page),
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
