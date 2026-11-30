// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { collectChatGpt } from "../../../connectors/chatgpt/index.ts";
import { validateRecord } from "../../../connectors/chatgpt/schemas.ts";
import { runOnPageShim, type ShimPage } from "../runtime.ts";
import { applyRequestedTimeRanges } from "../requested-time-range.ts";

declare const PAGESHIM_CONNECTOR_VERSION: string;
declare const PAGESHIM_CONNECTOR_STREAMS: string[];

const CHATGPT_ORIGIN = "https://chatgpt.com";
const STREAMS = PAGESHIM_CONNECTOR_STREAMS;
const env = (globalThis as { __pageshimEnv?: Record<string, string> })
	.__pageshimEnv ?? {};

if (env.PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN !== undefined) {
	process.env.PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN =
		env.PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN;
}
if (env.PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN !== undefined) {
	process.env.PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN =
		env.PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN;
}
for (const name of [
	"PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS",
	"PDPP_CHATGPT_PACING_MIN_INTERVAL_MS",
	"PDPP_CHATGPT_BATCH_MAX_PARALLELISM",
]) {
	if (env[name] !== undefined) process.env[name] = env[name];
}
process.env.PDPP_CHATGPT_DETAIL_INITIAL_CONCURRENCY = "1";
process.env.PDPP_CHATGPT_ACCOUNT_PLAN_STATELESS = "1";
process.env.PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY = "1";

type Facade = {
	goto: (url: string) => Promise<unknown>;
	evaluate: (code: string) => Promise<unknown>;
};
type ScopeEntriesPage = ShimPage & {
	requestedScopeEntries?: () => unknown;
};

type CollectContext = Parameters<typeof collectChatGpt>[0];
type ProgressFields = NonNullable<Parameters<CollectContext["progress"]>[1]>;

function sendProgress(
	page: ShimPage,
	message: string,
	phase: string,
	fields: ProgressFields,
): Promise<void> {
	return page.setProgress({
		message: message.slice(0, 4096),
		phase: { label: phase },
		...(fields.stream === undefined ? {} : { stream: fields.stream }),
		...(fields.count === undefined ? {} : { count: fields.count }),
		...(fields.total === undefined ? {} : { total: fields.total }),
	});
}

async function probe(page: Facade): Promise<boolean> {
	const authenticated = await page.evaluate(
		`fetch("${CHATGPT_ORIGIN}/api/auth/session", { credentials: "include" })
			.then((r) => r.ok ? r.json() : null)
			.then((session) => Boolean(session?.accessToken))
			.catch(() => false)`,
	);
	return authenticated === true;
}

const count = (scope: unknown): number => {
	const records = (scope as { records?: unknown[] } | undefined)?.records;
	return Array.isArray(records) ? records.length : 0;
};

(globalThis as Record<string, unknown>).__pageshimMain = (page: ShimPage) =>
	runOnPageShim(page, {
		platform: "chatgpt",
		scopes: STREAMS.map((s) => `chatgpt.${s}`),
		version: PAGESHIM_CONNECTOR_VERSION,
		loginUrl: `${CHATGPT_ORIGIN}/auth/login`,
		loginMessage: "Sign in to ChatGPT, then return here.",
		prepareProbe: async (facade) => {
			await (facade as Facade).goto(`${CHATGPT_ORIGIN}/`);
		},
		validateRecord,
		probe: (facade) => probe(facade as never),
		prepareRequested: (requested) => {
			const entries = (page as ScopeEntriesPage).requestedScopeEntries?.();
			applyRequestedTimeRanges(requested, entries, "chatgpt");
			if (Array.isArray(entries)) {
				for (const entry of entries) {
					if (entry.resources !== undefined || entry.fields !== undefined) {
						throw new Error(
							`scope_not_supported: PageShim resource/field selection for ${entry.name}`,
						);
					}
				}
			}
		},
		collect: (context) => {
			const ctx = context as unknown as CollectContext;
			return collectChatGpt({
				...ctx,
				emit: (msg) =>
					msg.type === "PROGRESS" && "phase" in msg && typeof msg.phase === "string"
						? sendProgress(page, msg.message, msg.phase, msg)
						: ctx.emit(msg),
				progress: (message, fields) =>
					fields && "phase" in fields && typeof fields.phase === "string"
						? sendProgress(page, message, fields.phase, fields)
						: ctx.progress(message, fields),
			});
		},
		toScope: (_stream, records) => ({ records }),
		streamScopeRecords: {
			order: ["messages", "conversations"],
			summarizeCounts: (counts) => {
				const details = Object.fromEntries(
					STREAMS.map((stream) => [stream, counts[stream] ?? 0]),
				);
				const conversations = details.conversations;
				return {
					count: conversations,
					label: conversations === 1 ? "conversation" : "conversations",
					details,
				};
			},
		},
		summarize: (scopes) => {
			const details = Object.fromEntries(
				STREAMS.map((s) => [s, count(scopes[`chatgpt.${s}`])]),
			);
			const conversations = details.conversations;
			return {
				count: conversations,
				label: conversations === 1 ? "conversation" : "conversations",
				details,
			};
		},
	});
