// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The way from Node to the page's client. Collection runs on a plain text page
 * of Messages for web's origin, so the app is not running and does not take the
 * phone's answers for itself.
 */

import type { Page } from "playwright";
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
export type MessagesPage = Pick<Page, "evaluate" | "goto">;

/** Asked of the page itself: not every host has `page.url()`. */
const address = (page: MessagesPage) => page.evaluate<string>("location.href");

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
	if ((await address(page)) !== QUIET_URL) {
		await page.goto(QUIET_URL, { waitUntil: "domcontentloaded" });
	}
	await installClient(page);
}

/** What the loaded page says of the pairing. Never navigates. */
export async function readPairing(page: MessagesPage): Promise<Pairing | null> {
	// Nothing is put into a page of another site, such as Google's sign-in.
	try {
		if (!(await address(page))?.startsWith(`${ORIGIN}/`)) return null;
		await installClient(page);
		return await callClient(page, "pairing");
	} catch {
		// A page on its way to another cannot be read.
		return null;
	}
}
