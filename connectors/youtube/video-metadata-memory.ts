// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserVideo } from "./browser-dom.ts";

// Each record already has a 96-bit hexadecimal fingerprint. Remember only
// that a useful record was delivered, not another copy of the title/channel.
// A concatenated sequence of fixed-length fingerprints is 1.2 MB for 50,000.
const ID_LENGTH = 24;
const FIELD = "complete_video_ids";

function stateObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown> : {};
}

function isId(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
}

function placeholder(video: BrowserVideo): boolean {
	// An explicit renderer mark, or the conservative structural fallback:
	// no channel information AND no length. No language-dependent title.
	return video.unavailable === true ||
		(!video.channel_title?.trim() && !video.channel_url?.trim() &&
		 !video.duration_text?.trim());
}

export function openVideoMetadataMemory(
	state: unknown, mode: "list" | "desktop_history" | "phone_history",
) {
	const saved = stateObject(state);
	const packed = saved[FIELD];
	const known = new Set<string>();
	if (typeof packed === "string" && packed.length % ID_LENGTH === 0 && /^[a-f0-9]*$/.test(packed)) {
		for (let i=0; i<packed.length; i+=ID_LENGTH) known.add(packed.slice(i,i+ID_LENGTH));
	}
	// Older positions knew the existence of list IDs and a few history
	// anchors, not whether their titles were useful. Preserving an already
	// stored placeholder is harmless; never assume an unlisted ID existed.
	const legacyListIds = new Set(mode === "list" && Array.isArray(saved.record_ids)
		? saved.record_ids.filter(isId) : []);
	const legacyHistoryKeys = new Set<string>();
	if (mode !== "list") {
		const anchors = [...(Array.isArray(saved.head_anchor_ids) ? saved.head_anchor_ids : []), saved.backfill_anchor_id];
		for (const key of anchors) {
			if (typeof key !== "string" || !key.includes("|")) continue;
			legacyHistoryKeys.add(mode === "phone_history" ? key.slice(0,key.indexOf("|")) : key);
		}
	}
	return {
		hold(id: string, video: BrowserVideo, historyKey?: string): boolean {
			if (!placeholder(video)) return false;
			if (!known.has(id) && !legacyListIds.has(id) &&
				!(historyKey && legacyHistoryKeys.has(historyKey))) return false;
			// Legacy presence does not prove complete metadata. Keep the old
			// cursor as-is rather than promoting it to positive quality evidence.
			return true;
		},
		delivered(id: string, video: BrowserVideo): void {
			if (isId(id) && !placeholder(video) && video.video_title?.trim()) known.add(id);
		},
		// Lists may reuse the already-computed retained IDs; history is
		// additive and must not forget fingerprints below a partial walk.
		fields(retained?: ReadonlySet<string>): Record<string, string> {
			const ids = [...known].filter(id=>!retained || retained.has(id)).sort();
			return ids.length ? {[FIELD]:ids.join("")} : {};
		},
	};
}
