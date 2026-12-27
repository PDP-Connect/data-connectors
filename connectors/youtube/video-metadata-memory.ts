// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserVideo } from "./browser-dom.ts";

// Each record already has a 96-bit hexadecimal fingerprint. Remember only
// that a useful record was delivered, not another copy of the title/channel.
// A concatenated sequence of fixed-length fingerprints is 1.2 MB for 50,000.
const ID_LENGTH = 24;
const FIELD = "complete_video_ids";
/** Videos held on YouTube's mark alone: nobody knows if they had details. */
const MARKED_FIELD = "marked_video_ids";

function stateObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown> : {};
}

function isId(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
}

/** YouTube's own mark, or no channel and no length. Some videos never show
 * either, so without the mark this says something only about a video that was
 * stored with them before. The title is not used: it depends on the language. */
function placeholder(video: BrowserVideo): boolean {
	return video.unavailable === true ||
		(!video.channel_title?.trim() && !video.channel_url?.trim() &&
		 !video.duration_text?.trim());
}

export function openVideoMetadataMemory(
	state: unknown, mode: "list" | "desktop_history" | "phone_history",
) {
	const saved = stateObject(state);
	const unpack = (packed: unknown): Set<string> => {
		const ids = new Set<string>();
		if (typeof packed === "string" && packed.length % ID_LENGTH === 0 && /^[a-f0-9]*$/.test(packed)) {
			for (let i=0; i<packed.length; i+=ID_LENGTH) ids.add(packed.slice(i,i+ID_LENGTH));
		}
		return ids;
	};
	const known = unpack(saved[FIELD]);
	const marked = unpack(saved[MARKED_FIELD]);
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
			if (known.has(id)) return placeholder(video);
			// An older position proves that the video is stored, not that it had
			// a channel or a length. Only YouTube's own mark counts there.
			const held = video.unavailable === true && (marked.has(id) || legacyListIds.has(id) ||
				(historyKey !== undefined && legacyHistoryKeys.has(historyKey)));
			// The older position forgets its few history anchors as new videos
			// come in; what was held once stays held.
			if (held && isId(id)) marked.add(id);
			return held;
		},
		delivered(id: string, video: BrowserVideo): void {
			if (isId(id) && !placeholder(video) && video.video_title?.trim()) {
				known.add(id);
				marked.delete(id);
			}
		},
		// Lists may reuse the already-computed retained IDs; history is
		// additive and must not forget fingerprints below a partial walk.
		fields(retained?: ReadonlySet<string>): Record<string, string> {
			const pack = (field: string, set: ReadonlySet<string>) => {
				const ids = [...set].filter(id=>!retained || retained.has(id)).sort();
				return ids.length ? {[field]:ids.join("")} : {};
			};
			return {...pack(FIELD,known),...pack(MARKED_FIELD,marked)};
		},
	};
}
