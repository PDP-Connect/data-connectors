// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Google Takeout writes a photo's date, place and title to a JSON file whose
 * name only resembles the photo's. A photo must get its own file, or none.
 * The name shapes are those handled by two public Takeout importers
 * (simulot/immich-go, TheLastGimbus/GooglePhotosTakeoutHelper); all names
 * here are invented.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { indexSidecars, matchSidecarFilename } from "./parsers.ts";

const LONG = "original_00000000-1111-2222-3333-444444444444_"; // 46 characters
const TRIP = "Family vacation photos from the summer of 1998";
const TRIP46 = TRIP.slice(0, 46);
const TRIP_TITLES = {
	[`${TRIP46}.json`]: `${TRIP} - 001.jpg`,
	[`${TRIP46}(1).json`]: `${TRIP} - 002.jpg`,
};

const cases: Array<{
	name: string;
	media: string;
	json: string[];
	/** The title inside a file whose name was cut; null for a damaged file. */
	titles?: Record<string, string | null>;
	expected: string | null;
}> = [
	{
		name: "another photo's file is not taken because the names start alike",
		media: "IMG_20240101_120000.jpg",
		json: ["IMG_20240315_090000.jpg.json"],
		expected: null,
	},
	{
		name: "a numbered copy takes the file with its own number",
		media: "IMG_1234(1).jpg",
		json: ["IMG_1234.jpg.json", "IMG_1234.jpg(1).json"],
		expected: "IMG_1234.jpg(1).json",
	},
	{
		name: "a numbered copy without its own file does not take the first photo's",
		media: "IMG_1234(1).jpg",
		json: ["IMG_1234.jpg.json"],
		expected: null,
	},
	{
		name: "the first photo does not take a numbered copy's file",
		media: "IMG_1234.jpg",
		json: ["IMG_1234.jpg(1).json"],
		expected: null,
	},
	{
		name: "a photo uploaded with a number in its name keeps its exact file",
		media: "IMG_1234(1).jpg",
		json: ["IMG_1234.jpg(1).json", "IMG_1234(1).jpg.json"],
		expected: "IMG_1234(1).jpg.json",
	},
	{
		name: "supplemental-metadata",
		media: "IMG_1234.jpg",
		json: [
			"IMG_1235.jpg.supplemental-metadata.json",
			"IMG_1234.jpg.supplemental-metadata.json",
		],
		expected: "IMG_1234.jpg.supplemental-metadata.json",
	},
	{
		name: "a numbered copy with supplemental-metadata",
		media: "IMG_1234(2).jpg",
		json: [
			"IMG_1234.jpg.supplemental-metadata.json",
			"IMG_1234.jpg.supplemental-metadata(1).json",
			"IMG_1234.jpg.supplemental-metadata(2).json",
		],
		expected: "IMG_1234.jpg.supplemental-metadata(2).json",
	},
	{
		name: "shortened supplemental-metadata",
		media: "Screenshot_20240101-120000_Example.jpg",
		json: ["Screenshot_20240101-120000_Example.jpg.supplem.json"],
		expected: "Screenshot_20240101-120000_Example.jpg.supplem.json",
	},
	{
		name: "supplemental-metadata shortened to its dot",
		media: "Screenshot_20240101-120000_Example_Browser.jpg",
		json: ["Screenshot_20240101-120000_Example_Browser.jpg..json"],
		expected: "Screenshot_20240101-120000_Example_Browser.jpg..json",
	},
	{
		name: "a long name cut at Google's limit",
		media: `${LONG}P.jpg`,
		json: ["original_00000000.jpg.json", `${LONG}.json`],
		titles: { [`${LONG}.json`]: `${LONG}PXL_camera.jpg` },
		expected: `${LONG}.json`,
	},
	{
		name: "a long name that starts like another photo's takes its own file",
		media: `${TRIP} - 002.jpg`,
		json: [`${TRIP46}.json`, `${TRIP46}(1).json`],
		titles: TRIP_TITLES,
		expected: `${TRIP46}(1).json`,
	},
	{
		name: "a long name without its own file does not take another photo's",
		media: `${TRIP} - 003.jpg`,
		json: [`${TRIP46}.json`, `${TRIP46}(1).json`],
		titles: TRIP_TITLES,
		expected: null,
	},
	{
		name: "an edited copy of a photo with a long name",
		media: `${TRIP} - 002-edited.jpg`,
		json: [`${TRIP46}.json`, `${TRIP46}(1).json`],
		titles: TRIP_TITLES,
		expected: `${TRIP46}(1).json`,
	},
	{
		name: "a numbered copy of a photo with a long name",
		media: `${LONG}P(1).jpg`,
		json: [`${LONG}.json`, `${LONG}(1).json`],
		titles: {
			[`${LONG}.json`]: `${LONG}PXL.jpg`,
			[`${LONG}(1).json`]: `${LONG}PXL.jpg`,
		},
		expected: `${LONG}(1).json`,
	},
	{
		name: "a title with characters that a file name can't hold",
		media: `${TRIP} _ day 1_.jpg`,
		json: [`${TRIP46}.json`],
		titles: { [`${TRIP46}.json`]: `${TRIP} / day 1?.jpg` },
		expected: `${TRIP46}.json`,
	},
	{
		name: "a damaged file with a cut name is found, so that it is reported",
		media: `${TRIP} - 001.jpg`,
		json: [`${TRIP46}.json`],
		titles: { [`${TRIP46}.json`]: null },
		expected: `${TRIP46}.json`,
	},
	{
		name: "an edited copy takes the original's file",
		media: "IMG_1234-edited.jpg",
		json: ["IMG_1235.jpg.json", "IMG_1234.jpg.json"],
		expected: "IMG_1234.jpg.json",
	},
	{
		name: "an edited copy in another language, of an iPhone photo",
		media: "IMG_1234-modifi\u00e9.jpg",
		json: ["IMG_1234.HEIC.supplemental-metadata.json"],
		expected: "IMG_1234.HEIC.supplemental-metadata.json",
	},
	{
		name: "an edited numbered copy takes the numbered file",
		media: "IMG_1234-edited(1).jpg",
		json: ["IMG_1234.jpg.json", "IMG_1234.jpg(1).json"],
		expected: "IMG_1234.jpg(1).json",
	},
	{
		name: "the video half of a live photo takes the photo's file",
		media: "IMG_4488(1).MP4",
		json: [
			"IMG_4488.HEIC.supplemental-metadata.json",
			"IMG_4488.HEIC.supplemental-metadata(1).json",
		],
		expected: "IMG_4488.HEIC.supplemental-metadata(1).json",
	},
	{
		name: "the video half of a live photo with a long name takes the photo's file",
		media: `${TRIP} - 001.MP4`,
		json: [`${TRIP46}.json`],
		titles: { [`${TRIP46}.json`]: `${TRIP} - 001.HEIC` },
		expected: `${TRIP46}.json`,
	},
	{
		name: "a photo does not take the file of a photo with another file type",
		media: "IMG_0001.PNG",
		json: ["IMG_0001.JPG.json"],
		expected: null,
	},
	{
		name: "a photo with a long name does not take the file of one with another file type",
		media: `${TRIP} - 001.png`,
		json: [`${TRIP46}.json`],
		titles: { [`${TRIP46}.json`]: `${TRIP} - 001.jpg` },
		expected: null,
	},
	{
		name: "two photos with one long name and two file types each take their own file",
		media: `${TRIP} - 001.png`,
		json: [`${TRIP46}.json`, `${TRIP46}(1).json`],
		titles: {
			[`${TRIP46}.json`]: `${TRIP} - 001.jpg`,
			[`${TRIP46}(1).json`]: `${TRIP} - 001.png`,
		},
		expected: `${TRIP46}(1).json`,
	},
	{
		name: "a file type written in capitals is the same file type",
		media: "IMG_0001.jpg",
		json: ["IMG_0001.JPG.json"],
		expected: "IMG_0001.JPG.json",
	},
	{
		name: "an edited copy prefers the original with its own file type",
		media: "IMG_0001-edited.jpg",
		json: ["IMG_0001.PNG.json", "IMG_0001.JPG.json"],
		expected: "IMG_0001.JPG.json",
	},
	{
		name: "a photo uploaded without a file type",
		media: "20030616.jpg",
		json: ["20030617.json", "20030616.json"],
		expected: "20030616.json",
	},
	{
		name: "accents written in two ways are the same name",
		media: "cafe\u0301.jpg",
		json: ["caf\u00e9.jpg.json"],
		expected: "caf\u00e9.jpg.json",
	},
];

for (const { name, media, json, titles = {}, expected } of cases) {
	const known = new Map(Object.entries(titles));
	test(`sidecar: ${name}`, () => {
		assert.equal(
			matchSidecarFilename(media, indexSidecars(json, known)),
			expected,
		);
		assert.equal(
			matchSidecarFilename(media, indexSidecars([...json].reverse(), known)),
			expected,
			"the order of the folder listing does not matter",
		);
	});
}

test("sidecar: a folder with 20,000 photos is matched in seconds, not minutes", () => {
	const photos = Array.from({ length: 20_000 }, (_, n) => `IMG_${n}.jpg`);
	const started = performance.now();
	const index = indexSidecars(
		photos.map((photo) => `${photo}.supplemental-metadata.json`),
		new Map(),
	);
	for (const photo of photos) {
		assert.equal(
			matchSidecarFilename(photo, index),
			`${photo}.supplemental-metadata.json`,
		);
	}
	// Compared with every file of the folder, each photo cost milliseconds.
	assert.ok(performance.now() - started < 20_000);
});
