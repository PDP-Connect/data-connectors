#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	type BrowserCollectContext,
	type ProbeSessionArgs,
	politeDelay,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { validateRecord } from "./schemas.ts";

const SESSION_COOKIE = /connect.sid|loom_session/;

runConnector({
	name: "loom",
	browser: {},
	validateRecord,
	async probeSession({ context }: ProbeSessionArgs): Promise<boolean> {
		const cookies = await context.cookies("https://www.loom.com/");
		return cookies.some((c) => SESSION_COOKIE.test(c.name) && Boolean(c.value));
	},
	async collect({ page, emit }: BrowserCollectContext): Promise<void> {
		await page
			.goto("https://www.loom.com/my-videos", {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			})
			.catch((): never => {
				throw new Error("loom_navigation_failed");
			});
		await politeDelay(3000);
		await emit({
			type: "SKIP_RESULT",
			stream: "videos",
			reason: "loom_apollo_wiring_pending",
			recovery_hint: { action: "retry_on_connector_upgrade", retryable: false },
			message:
				"Loom session reachable. Apollo cache extraction + transcript endpoint wiring deferred to live session.",
		});
	},
});
