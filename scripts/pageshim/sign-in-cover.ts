// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Covers the provider page while a connector checks for a saved session.
//
// The phone opens the sign-in page first. A connector whose check has to visit
// another page (Spotify's web player) then shows a signed-out person the
// sign-in form, the player, and the sign-in form again. With this cover the
// person sees one Vana screen until the form is there to be used.
//
// An entry in ./entries/ opts in by calling installSignInCover after
// definePageShimEntry. Navigation, the check itself and the login wait are
// untouched. A host without the cover, or one that refuses it, runs as before.
import type { ShimPage } from "./runtime.ts";

// The phone starts a run covered only when the connector source contains this
// exact text. Minified property access would lose it, so it is kept as a string.
const COVER_METHOD = "page.setCover";

const FORM_WAIT_MS = 5_000;
const FORM_POLL_MS = 100;

type CoverState = { screen: "waiting" | "hidden"; title?: string };
type SetCover = (state: CoverState) => Promise<unknown>;
type Main = (page: ShimPage, ...rest: unknown[]) => Promise<void>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function coverMethod(page: ShimPage): SetCover | undefined {
	try {
		const method: unknown = Reflect.get(page, COVER_METHOD.slice("page.".length));
		return typeof method === "function" ? (state) => method.call(page, state) : undefined;
	} catch {
		// Older hosts reject access to bridge members they do not offer.
		return undefined;
	}
}

/** Waits until the sign-in form is in the page. The host's goto returns after a
 * fixed delay, so the page that was checked can still be on screen. Bounded: a
 * form that never comes must not keep the person behind the cover. */
async function waitForForm(page: ShimPage, loginUrl: string): Promise<void> {
	const code = `location.origin === ${JSON.stringify(new URL(loginUrl).origin)} &&
		document.readyState !== "loading" && document.querySelector("input, button") !== null`;
	let expired = false;
	const poll = async (): Promise<void> => {
		if (expired || (await page.evaluate(code).catch(() => false)) === true) return;
		await sleep(FORM_POLL_MS);
		return poll();
	};
	await Promise.race([poll(), sleep(FORM_WAIT_MS)]);
	expired = true;
}

/**
 * Wraps the run that definePageShimEntry installed. Returns `signedIn`, which
 * the entry calls when a check finds a session, so that collection runs with
 * the provider page in view as before.
 */
export function installSignInCover(title: string, loginUrl: string): { signedIn: () => Promise<void> } {
	const scope = globalThis as unknown as { __pageshimMain: Main };
	const run = scope.__pageshimMain;
	let hide = async (): Promise<void> => {};
	scope.__pageshimMain = async (page, ...rest) => {
		const setCover = coverMethod(page);
		if (!setCover) return run(page, ...rest);
		let covered = false;
		hide = async () => {
			if (!covered) return;
			covered = false;
			await setCover({ screen: "hidden" }).catch(() => undefined);
		};
		// The phone may have started covered, so a refused draw is taken down too.
		covered = true;
		const shown = await setCover({ screen: "waiting", title }).catch(() => undefined);
		if (shown !== "shown") await hide();
		const host = new Proxy(page, {
			get(target, property) {
				const member: unknown = Reflect.get(target, property);
				if (property !== "showBrowser" || typeof member !== "function") return member;
				return async (url?: string) => {
					// The runtime calls this once, right after it opened the
					// sign-in page. Later checks never raise the cover again.
					if (covered) await waitForForm(target, loginUrl);
					await hide();
					return member.call(target, url);
				};
			},
		});
		try {
			await run(host, ...rest);
		} finally {
			await hide();
		}
	};
	return { signedIn: () => hide() };
}
