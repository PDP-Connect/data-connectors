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
import { matchSidecarFilename } from "./parsers.ts";

const LONG = "original_00000000-1111-2222-3333-444444444444_"; // 46 characters

const cases: Array<{
	name: string;
	media: string;
	json: string[];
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
		expected: `${LONG}.json`,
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

for (const { name, media, json, expected } of cases) {
	test(`sidecar: ${name}`, () => {
		assert.equal(matchSidecarFilename(media, json), expected);
		assert.equal(
			matchSidecarFilename(media, [...json].reverse()),
			expected,
			"the order of the folder listing does not matter",
		);
	});
}
