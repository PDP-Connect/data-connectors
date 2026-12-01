#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP iCal Connector (v0.1.0)
 *
 * Auth: none. User exports a calendar (.ics file) from Apple Calendar,
 * Google Calendar, Outlook, etc., and drops the file(s) into
 * ICAL_IMPORT_DIR (defaults ~/.pdpp/imports/ical/). Supports subscription
 * URLs via ICAL_SUBSCRIPTION_URL env var (comma-separated).
 *
 * Parses RFC 5545 (simplified) — VEVENT blocks with DTSTART, DTEND, SUMMARY,
 * LOCATION, DESCRIPTION, UID, ORGANIZER, ATTENDEE, RRULE, STATUS.
 */

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type EmittedMessage,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	advanceCursor,
	buildEventRecord,
	ICS_EXT_RE,
	parseIcs,
	RETRYABLE_FETCH_RE,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { IcalState, IcsSource } from "./types.ts";

async function fetchIcs(url: string): Promise<string> {
	const res = await fetch(url);
	if (!res.ok) {
		throw new Error(`ics_fetch_${res.status}: ${url}`);
	}
	return res.text();
}

interface SourceRead {
	sources: IcsSource[];
	incomplete: boolean;
}

async function loadLocalSources(
	dir: string,
	emit: (msg: EmittedMessage) => Promise<void>,
): Promise<SourceRead> {
	const sources: IcsSource[] = [];
	let files: string[];
	try {
		files = (await readdir(dir)).filter((name) => ICS_EXT_RE.test(name)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sources, incomplete: false };
		await emit({ type: "SKIP_RESULT", stream: "events", reason: "source_incomplete", message: "Could not read the calendar import folder. Check access and sync again." });
		return { sources, incomplete: true };
	}
	let incomplete = false;
	for (const file of files) {
		try {
			sources.push({ name: file.replace(ICS_EXT_RE, ""), text: await readFile(join(dir, file), "utf8") });
		} catch {
			incomplete = true;
			await emit({ type: "SKIP_RESULT", stream: "events", reason: "source_incomplete", message: `Could not read ${JSON.stringify(file)}. Check access and sync again.` });
		}
	}
	return { sources, incomplete };
}

/**
 * Fetch every subscription URL. Failed URLs report a SKIP_RESULT via the
 * runtime's emit() and are left out of the returned array.
 */
async function loadSubscriptionSources(
	urls: readonly string[],
	emit: (msg: EmittedMessage) => Promise<void>,
): Promise<SourceRead> {
	const sources: IcsSource[] = [];
	let incomplete = false;
	for (const url of urls) {
		try {
			const text = await fetchIcs(url);
			sources.push({ name: new URL(url).hostname, text });
		} catch {
			incomplete = true;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "ics_fetch_failed",
				message: "Could not read a calendar subscription. Check its address and sync again.",
			});
		}
	}
	return { sources, incomplete };
}

function readSubscriptionUrls(): string[] {
	return (process.env.ICAL_SUBSCRIPTION_URL || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/** Cursor state mutated while iterating sources. */
interface EventCursor {
	latest: string | undefined;
	known: Set<string>;
	seen: Set<string>;
}

async function emitEventsFromSource(
	src: IcsSource,
	cursor: EventCursor,
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>,
	progress: (message: string, opts?: { stream?: string }) => Promise<void>,
): Promise<void> {
	await progress(`Parsing ${src.name}`, { stream: "events" });
	const events = parseIcs(src.text, src.name);
	for (const e of events) {
		const rec = buildEventRecord(e, src.name);
		if (!rec) {
			continue;
		}
		cursor.seen.add(rec.id);
		cursor.latest = advanceCursor(cursor.latest, rec.start);
		if (cursor.known.has(rec.id)) continue;
		await emitRecord("events", { ...rec });
		cursor.known.add(rec.id);
	}
}

runConnector({
	name: "ical",
	retryablePattern: RETRYABLE_FETCH_RE,
	validateRecord,
	async collect({ state, emit, emitRecord, progress }) {
		const dir =
			process.env.ICAL_IMPORT_DIR || join(homedir(), ".pdpp/imports/ical");
		const subscriptionUrls = readSubscriptionUrls();

		const localSources = await loadLocalSources(dir, emit);
		const remoteSources = await loadSubscriptionSources(subscriptionUrls, emit);
		const sources = [...localSources.sources, ...remoteSources.sources];
		const incomplete = localSources.incomplete || remoteSources.incomplete;
		const typedState = state as IcalState;

		if (!sources.length && (incomplete || !typedState.events?.emitted_event_ids?.length)) {
			if (incomplete) return;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "no_calendar_sources",
				message: "No calendar files or subscriptions were found.",
			});
			return;
		}

		const cursor: EventCursor = {
			known: new Set(Array.isArray(typedState.events?.emitted_event_ids) ? typedState.events.emitted_event_ids : []),
			seen: new Set(),
			latest: typedState.events?.latest_start,
		};

		for (const src of sources) {
			await emitEventsFromSource(src, cursor, emitRecord, progress);
		}

		await emit({
			type: "STATE",
			stream: "events",
			cursor: { latest_start: cursor.latest, emitted_event_ids: [...(incomplete ? cursor.known : cursor.seen)].sort() },
		});
	},
});
