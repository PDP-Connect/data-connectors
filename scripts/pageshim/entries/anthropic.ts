// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// anthropic (Claude data export) on PageShim. Mobile has no legacy Claude
// script, so the result shape is new: each scope is {records: [...]}, the
// PDPP records of that stream.
//
// The export download and ZIP read go through the host's captureDownload
// and extractZipEntries; see ../shims/anthropic-export.ts. The host can pass
// committed STATE between runs. The connector emits checkpoints for old-format
// pending exports, but not one-shot URLs from newer multi-part exports.
import { collectAnthropic } from "../../../connectors/anthropic/index.ts";
import { validateRecord } from "../../../connectors/anthropic/schemas.ts";
import type { BrowserCollectContext } from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { definePageShimEntry, type ShimPage } from "../runtime.ts";
import {
	bindExportHost,
	type ExportHostPage,
	hasPartialArchive,
	readSavedZipEntryChunk,
	withExportDownloads,
} from "../shims/anthropic-export.ts";
import { applyRequestedTimeRanges } from "../requested-time-range.ts";

// Defined by build.mjs from connectors/anthropic/manifest.json.
declare const PAGESHIM_CONNECTOR_VERSION: string;
declare const PAGESHIM_CONNECTOR_STREAMS: string[];
// The PageShim runner argument is absent on hosts that cannot save STATE.
declare const initialState: unknown;

const CLAUDE_ORIGIN = "https://claude.ai";
const STREAMS = PAGESHIM_CONNECTOR_STREAMS;

// index.ts spools each source object here. The shim discards the bytes.
process.env.PDPP_BLOB_SPOOL_DIR = "/pageshim-blobs";

type Facade = {
	goto: (url: string) => Promise<unknown>;
	evaluate: (code: string) => Promise<unknown>;
};
type AnthropicHostPage = ShimPage & {
	requestedScopeEntries?: () => unknown;
	setCover?: (state: { screen: "waiting" | "hidden"; title?: string }) => Promise<unknown>;
};

type RequestInput = (request: {
	kind: string;
	message: string;
	schema: unknown;
	timeout_seconds: number;
}) => Promise<Record<string, unknown> | null | undefined>;

/** A host that can prompt its user (remote-scraping-service) offers
 * requestInput. The phone shows Claude's own page instead, and its bridge
 * may reject access to a member it does not offer. */
function hostRequestInput(host: ShimPage): RequestInput | undefined {
	try {
		const requestInput: unknown = Reflect.get(host, "requestInput");
		return typeof requestInput === "function"
			? (request) => requestInput.call(host, request)
			: undefined;
	} catch {
		return undefined;
	}
}

/** Desktop reads the HttpOnly session cookie from the browser context. The
 * PageShim has no context, so ask Claude's API from the claude.ai document. */
async function probe(page: Facade): Promise<boolean> {
	if ((await page.evaluate("location.origin")) !== CLAUDE_ORIGIN)
		await page.goto(`${CLAUDE_ORIGIN}/new`);
	const ok = await page.evaluate(
		`fetch("${CLAUDE_ORIGIN}/api/organizations", { credentials: "include" })
			.then(async (r) => r.ok && Array.isArray(await r.json()))
			.catch(() => false)`,
	);
	return ok === true;
}

const count = (scope: unknown): number => {
	const records = (scope as { records?: unknown[] } | undefined)?.records;
	return Array.isArray(records) ? records.length : 0;
};

definePageShimEntry((page) => {
	bindExportHost(page as ExportHostPage);
	const host = page as AnthropicHostPage;
	const setExportCover = async (screen: "waiting" | "hidden") => {
		try {
			await host.setCover?.(
				screen === "waiting"
					? { screen, title: "Preparing your Claude export…" }
					: { screen },
			);
		} catch {
			// Older phone shells have no cover bridge and already show the page.
		}
	};
	const requestInput = hostRequestInput(host);
	const requestEmailedCode = requestInput
		? async ({ message, timeoutSeconds }: { message: string; timeoutSeconds: number }) => {
				const answer = await requestInput({
					kind: "otp",
					message,
					schema: {
						type: "object",
						required: ["code"],
						properties: {
							code: { type: "string", title: "Code from Claude's email" },
						},
					},
					timeout_seconds: timeoutSeconds,
				});
				const code = answer?.code;
				if (typeof code !== "string") throw new Error("no verification code entered");
				return code;
			}
		: undefined;
	return {
		platform: "claude",
		scopes: STREAMS.map((s) => `claude.${s}`),
		version: PAGESHIM_CONNECTOR_VERSION,
		loginUrl: `${CLAUDE_ORIGIN}/login`,
		loginMessage: "Sign in to Claude, then return here.",
		validateRecord,
		prepareProbe: () => setExportCover("hidden"),
		probe: (facade) => probe(facade as never),
		collect: (ctx) => {
			const { requested } = ctx as unknown as {
				requested: Map<string, { time_range?: { since?: string; until?: string } }>;
			};
			applyRequestedTimeRanges(
				requested,
				host.requestedScopeEntries?.(),
				"claude",
			);
			const collect = ctx as unknown as BrowserCollectContext;
			return collectAnthropic({
				...collect,
				emit: async (message) => {
					if (message.type === "STATE" &&
						"export_request_only" in message &&
						message.export_request_only === true
					) {
						// Save the request through the host's private state channel
						// without offering it as collection evidence to the runtime.
						if (typeof initialState !== "undefined") {
							await host.setData("STATE", {
								type: "STATE",
								stream: `claude.${message.stream}`,
								cursor: message.cursor,
							});
						}
						return;
					}
					await collect.emit(
						message.type === "SKIP_RESULT" && message.reason === "export_pending"
							? { ...message, reason: "export_pending_deferred" }
							: message,
					);
				},
				page: withExportDownloads(collect.page),
				readZipEntryChunk: readSavedZipEntryChunk,
				hasPartialArchive,
				entriesValidated: true,
				setExportCover,
				...(requestEmailedCode ? { requestEmailedCode } : {}),
				storeSourceRecords: false,
			});
		},
		// blob_ref names a host blob that this host does not store; drop it
		// rather than hand the app a reference it cannot resolve.
		toScope: (_stream, records) => ({
			records: records.map(({ blob_ref: _blobRef, ...record }) => record),
		}),
		streamScopeRecords: {
			order: ["messages", "conversations"],
			toRecord: (_stream, record) => {
				const { blob_ref: _blobRef, ...output } = record;
				return output;
			},
			summarizeCounts: (counts) => {
				const details = Object.fromEntries(
					STREAMS.map((stream) => [stream, counts[stream] ?? 0]),
				);
				const conversations = Number(details.conversations ?? 0);
				return {
					count: conversations,
					label: conversations === 1 ? "conversation" : "conversations",
					details,
				};
			},
		},
		summarize: (scopes) => {
			const details = Object.fromEntries(
				STREAMS.map((s) => [s, count(scopes[`claude.${s}`])]),
			);
			const conversations = details.conversations;
			return {
				count: conversations,
				label: conversations === 1 ? "conversation" : "conversations",
				details,
			};
		},
	};
});
