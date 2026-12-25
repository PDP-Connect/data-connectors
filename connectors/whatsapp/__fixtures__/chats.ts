// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Synthetic chat exports, one per way a phone writes them that version 0.2.40
 * read wrongly. `imported-by-0.2.40.json` holds what that version stored and
 * saved for each of them (time zone UTC): the data people already have.
 */

/** iPhone exports put this invisible mark before some lines. */
const LRM = "\u200e";

export const CHATS = {
	dayFirst: [
		"03/04/2024, 14:05 - Ana: hi",
		"13/04/2024, 09:00 - Ben: later",
		"05/05/2024, 10:00 - Ana: and later",
	],
	dateOrderUnknown: [
		"03/04/2024, 14:05 - Ana: hi",
		"04/04/2024, 09:00 - Ben: hey",
	],
	iphoneMedia: [
		"[1/14/24, 3:04:05 PM] Ana: look at this",
		`${LRM}[1/14/24, 3:05:05 PM] Bob: ${LRM}<attached: 00000002-PHOTO.jpg>`,
		`${LRM}[1/14/24, 3:06:05 PM] Bob: ${LRM}<attached: 00000003-PHOTO.jpg>`,
		"[1/14/24, 3:07:05 PM] Ana: nice",
	],
	group: [
		"1/14/24, 3:04 PM - Ann: who is in",
		"1/14/24, 3:05 PM - Bob: me",
		"1/14/24, 3:06 PM - Ann: good",
	],
	spanish: [
		"14/1/24, 3:04 p. m. - Bob: hola",
		"14/1/24, 11:05\u202fa.\u00a0m. - Ana: buenas",
	],
	systemLines: [
		"1/14/24, 3:03 PM - Bob created this group",
		"1/14/24, 3:04 PM - Ann: hello",
		"1/14/24, 3:05 PM - Bob added Carl",
		'1/14/24, 3:06 PM - Bob changed the subject to "Trip: May"',
		"1/14/24, 3:07 PM - Ann: bye",
	],
} as const satisfies Record<string, readonly string[]>;
