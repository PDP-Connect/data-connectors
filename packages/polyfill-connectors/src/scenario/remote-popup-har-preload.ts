// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `NODE_OPTIONS --import` for a connector process that records a browser HAR:
 * every browser it attaches to over CDP gets `checkPopupRecording` (see
 * `remote-popup-har.ts`). A preload, so that the connectors themselves carry
 * none of it. Node loads this file itself, without tsx.
 */

import type { chromium as Chromium } from "playwright";
import { checkPopupRecording } from "./remote-popup-har.ts";

const { chromium } = (await import("patchright")) as unknown as {
	chromium: typeof Chromium;
};
// The prototype, so that the connector's own import of patchright sees it.
const proto = Object.getPrototypeOf(chromium) as Pick<
	typeof Chromium,
	"connectOverCDP"
>;
const connectOverCDP = proto.connectOverCDP;
proto.connectOverCDP = async function (
	this: typeof Chromium,
	...args: Parameters<typeof connectOverCDP>
) {
	const browser = await connectOverCDP.apply(this, args);
	for (const context of browser.contexts()) {
		checkPopupRecording(context);
	}
	return browser;
} as typeof connectOverCDP;
