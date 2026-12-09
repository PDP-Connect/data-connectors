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
	parseIcsWithStatus,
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
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { sources, incomplete: false };
		await emit({
			type: "SKIP_RESULT",
			stream: "events",
			reason: "source_incomplete",
			message:
				"Could not read the calendar import folder. Check access and sync again.",
		});
		return { sources, incomplete: true };
	}
	let incomplete = false;
	for (const file of files) {
		try {
			sources.push({
				name: file.replace(ICS_EXT_RE, ""),
				text: await readFile(join(dir, file), "utf8"),
			});
		} catch {
			incomplete = true;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "source_incomplete",
				message: `Could not read ${JSON.stringify(file)}. Check access and sync again.`,
			});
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
				message:
					"Could not read a calendar subscription. Check its address and sync again.",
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
}

export async function emitEventsFromSource(
	src: IcsSource,
	cursor: EventCursor,
	emitRecord: (stream: string, rec: Record<string, unknown>) => Promise<void>,
	progress: (message: string, opts?: { stream?: string }) => Promise<void>,
): Promise<{ malformed: boolean; unreadable: number }> {
	await progress(`Parsing ${src.name}`, { stream: "events" });
	const parsed = parseIcsWithStatus(src.text, src.name);
	let unreadable = 0;
	for (const e of parsed.events) {
		const rec = buildEventRecord(e, src.name);
		if (!rec) {
			unreadable += 1;
			continue;
		}
		cursor.latest = advanceCursor(cursor.latest, rec.start);
		// Re-read the entire input so a later-added older event is not skipped.
		// Preserve the existing ID formula; a moved start still has a new ID.
		await emitRecord("events", { ...rec });
	}
	return { malformed: parsed.incomplete, unreadable };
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

		if (!sources.length) {
			if (incomplete) return;
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "no_calendar_sources",
				message: `no .ics files in ${dir} and no ICAL_SUBSCRIPTION_URL set`,
			});
			return;
		}

		const typedState = state as IcalState;
		const cursor: EventCursor = {
			latest: typedState.events?.latest_start,
		};

		let malformedEvents = false;
		let unreadable = 0;
		for (const src of sources) {
			const result = await emitEventsFromSource(
				src,
				cursor,
				emitRecord,
				progress,
			);
			malformedEvents ||= result.malformed;
			unreadable += result.unreadable;
		}
		if (malformedEvents) {
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "calendar_events_incomplete",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message:
					"A calendar source had unreadable events. Export or download it again, then retry sync.",
			});
		}
		if (unreadable > 0) {
			await emit({
				type: "SKIP_RESULT",
				stream: "events",
				reason: "invalid_record",
				recovery_hint: { action: "retry_by_runtime", retryable: true },
				message: `Skipped ${unreadable} unreadable calendar event(s) with no UID or usable start time.`,
			});
		}

		if (incomplete || malformedEvents || unreadable > 0) return;
		await emit({
			type: "STATE",
			stream: "events",
			cursor: { latest_start: cursor.latest },
		});
	},
});
