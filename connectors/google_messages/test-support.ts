// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Syncs over a made-up phone, for tests: a stored copy of everything it sends,
 * and the saved places.
 */

import { readFileSync } from "node:fs";
import {
	consentTimeFieldResolver,
	type RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { type CollectDependencies, collect, STREAMS } from "./collect.ts";
import {
	type MemoryChat,
	type MemoryMessage,
	MemoryPhone,
	memoryStore,
} from "./memory-phone.ts";
import { validateRecord } from "./schemas.ts";

export const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
export const SERVER = HOSTS[0] as Host;
export const DAY = 24 * 60 * 60_000;
export const NOW = Date.parse("2026-06-01T00:00:00.000Z");
export const ago = (days: number, seconds = 0) =>
	NOW - days * DAY + seconds * 1000;
export const A = "+15555550101";
export const B = "+15555550102";

export const msg = (
	key: string,
	ms: number,
	extra: Partial<MemoryMessage> = {},
): MemoryMessage => ({ key, ms, text: `text ${key}`, from: A, ...extra });

/** `n` messages, one a day, the newest `newestAgo` days old. */
export const chat = (
	address: string,
	n: number,
	newestAgo: number,
	extra: Partial<MemoryChat> = {},
): MemoryChat => ({
	address,
	messages: Array.from({ length: n }, (_, i) =>
		msg(`${address.slice(-2)}-${i}`, ago(newestAgo + i), { from: address }),
	),
	...extra,
});

export class Run {
	readonly phone: MemoryPhone;
	readonly files = memoryStore();
	readonly rows = new Map<string, Map<string, RecordData>>();
	readonly kept = {
		positions: {} as Record<string, unknown>,
		gaps: new Map(),
	};
	messages: Awaited<ReturnType<typeof runOnce>>["messages"] = [];
	error: string | undefined;

	constructor(chats: MemoryChat[]) {
		this.phone = new MemoryPhone(chats);
	}

	async sync(
		deps: Partial<CollectDependencies> = {},
		streams: SyncPlan["streams"] = [...STREAMS],
		host: Host = SERVER,
		isFullRefresh = false,
	) {
		this.phone.requests = [];
		const run = await runOnce(
			{
				host,
				manifest: MANIFEST,
				streams,
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("google_messages"),
				collect: (ctx) =>
					collect(ctx, {
						phone: this.phone,
						upload: this.files.upload,
						maxFileBytes: 100,
						now: () => NOW,
						...deps,
					}),
			},
			this.kept,
			isFullRefresh,
		);
		// A saved place next to a plain skip would lose what was skipped.
		const watch = watchConnectorRun();
		for (const message of run.messages) watch(message);
		this.messages = run.messages;
		this.error = run.error;
		const decision = host.decide(run);
		for (const message of run.messages) {
			if (message.type === "RECORD" && decision.rows) {
				const rows = this.rows.get(message.stream) ?? new Map();
				rows.set(String(message.key), message.data);
				this.rows.set(message.stream, rows);
			}
			if (
				message.type === "STATE" &&
				decision.positions.includes(message.stream)
			)
				this.kept.positions[message.stream] = message.cursor;
		}
		return run;
	}

	stored(stream: string): RecordData[] {
		return [...(this.rows.get(stream)?.values() ?? [])];
	}

	texts(): string[] {
		return this.stored("messages")
			.map((one) => String(one.text))
			.sort();
	}

	skips(): { reason: string; stream: string }[] {
		return this.messages.flatMap((m) =>
			m.type === "SKIP_RESULT" ? [{ reason: m.reason, stream: m.stream }] : [],
		);
	}

	/** Whether the sync told the person this, as a skip or a progress line. */
	said(words: string): boolean {
		return this.messages.some(
			(m) =>
				(m.type === "SKIP_RESULT" || m.type === "PROGRESS") &&
				m.message?.includes(words),
		);
	}

	read(): { chat: number | undefined; beforeMs: number | null | undefined }[] {
		return this.phone.requests
			.filter((one) => one.kind === "messages")
			.map((one) => ({ chat: one.chat, beforeMs: one.beforeMs }));
	}
}
