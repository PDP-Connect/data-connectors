// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Uber automated session management.
 *
 * Unlike reddit/amazon/venmo, this connector has no credential-driven
 * auto-login path yet — no `UBER_USERNAME`/`UBER_PASSWORD` env contract is
 * declared in the manifest (`human_interaction: ["manual_action"]` only),
 * and there is no live session to verify Uber's sign-in form selectors
 * against (auth.uber.com's flow branches across password/OTP/SMS tiers per
 * the legacy connector's own three-tier login — see
 * `connectors/uber/uber-playwright.js` at the repo root). Driving that form
 * blind, unverified against a real account, would be exactly the kind of
 * selector guesswork docs/connector-authoring-guide.md §2 warns against.
 *
 * So this module is deliberately narrow: ask the connector whether Uber still
 * accepts the session, and if not, hand the page to the owner via
 * `manual_action` and ask once more when they respond. Credential auto-login is
 * a documented gap — see the connector header comment and the lane report — not
 * a silent omission.
 */

import type { Page } from "playwright";
import { manualBrowserLogin } from "../browser-handoff.ts";
import type {
	InteractionRequest,
	InteractionResponse,
} from "../connector-runtime.ts";

const MANUAL_LOGIN_MESSAGE =
	"Sign in to Uber in the secure browser. The import continues automatically once your session is ready.";

type SendInteraction = (
	req: InteractionRequest,
) => Promise<InteractionResponse>;

export interface EnsureUberSessionArgs {
	/** Whether Uber accepts the session of this browser. */
	isLive: () => Promise<boolean>;
	page: Page;
	sendInteraction: SendInteraction;
}

/**
 * Establish a live riders.uber.com session: keep the one in the browser when
 * Uber still accepts it, otherwise hand off to the owner. Never submits a
 * password or OTP — see module doc for why.
 */
export async function ensureUberSession({
	isLive,
	page,
	sendInteraction,
}: EnsureUberSessionArgs): Promise<void> {
	if (await isLive()) {
		return;
	}
	const signedIn = await manualBrowserLogin({
		message: MANUAL_LOGIN_MESSAGE,
		page,
		probe: isLive,
		sendInteraction,
	});
	if (!signedIn) {
		throw new Error(
			"uber_session_not_established: no live session after manual handoff",
		);
	}
}
