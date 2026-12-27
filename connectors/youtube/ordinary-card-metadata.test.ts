// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { readVideos } from "./browser-dom.ts";

function fixture(html: string): Document {
	return parseHTML(`<html><body>${html}</body></html>`)
		.document as unknown as Document;
}

test("old and current video cards retain their own displayed channel names", () => {
	const rows = readVideos("playlist", fixture(`
		<ytd-playlist-video-renderer>
			<a href="/watch?v=fixtureCard1"><span id="video-title">Garden ideas</span></a>
			<ytd-channel-name><a href="/@fixture-garden">  Garden Notebook  </a></ytd-channel-name>
		</ytd-playlist-video-renderer>
		<yt-lockup-view-model><a href="/watch?v=fixtureCard2"></a>
			<h3>Drawing ideas</h3>
			<span aria-label="Go to channel  Sketch Journal"></span>
		</yt-lockup-view-model>
	`));
	assert.deepEqual(rows.map(row => row.channel_title), [
		"Garden Notebook", "Sketch Journal",
	]);
});

test("video durations are retained from both legacy overlays and current badges", () => {
	const rows = readVideos("playlist", fixture(`
		<ytd-playlist-video-renderer>
			<a href="/watch?v=fixtureCard3"><span id="video-title">Clay forms</span></a>
			<ytd-thumbnail-overlay-time-status-renderer><span>  12:34  </span></ytd-thumbnail-overlay-time-status-renderer>
		</ytd-playlist-video-renderer>
		<yt-lockup-view-model><a href="/watch?v=fixtureCard4"></a><h3>Paper shapes</h3>
			<span class="ytBadgeShapeText">  3:21  </span>
		</yt-lockup-view-model>
		<yt-lockup-view-model><a href="/watch?v=fixtureCard5"></a><h3>Simple drawing</h3>
			<span class="badge-shape-wiz__text">  8:09  </span>
		</yt-lockup-view-model>
	`));
	assert.deepEqual(rows.map(row => row.duration_text), ["12:34", "3:21", "8:09"]);
});

test("views text comes from the displayed view count, not neighboring metadata", () => {
	const rows = readVideos("history", fixture(`
		<ytd-item-section-renderer>
			<yt-lockup-view-model><a href="/watch?v=fixtureCard6"></a><h3>Sketches</h3>
				<span class="ytContentMetadataViewModelMetadataText">Sketch Journal</span>
				<span class="ytContentMetadataViewModelMetadataText">  1,234 views  </span>
				<span class="ytContentMetadataViewModelMetadataText">Yesterday</span>
			</yt-lockup-view-model>
			<yt-lockup-view-model><a href="/watch?v=fixtureCard7"></a><h3>Seedlings</h3>
				<span class="yt-content-metadata-view-model__metadata-text">Garden Notebook</span>
				<span class="yt-content-metadata-view-model__metadata-text">  1 view  </span>
			</yt-lockup-view-model>
		</ytd-item-section-renderer>
	`));
	assert.deepEqual(rows.map(row => row.views_text), ["1,234 views", "1 view"]);
});
