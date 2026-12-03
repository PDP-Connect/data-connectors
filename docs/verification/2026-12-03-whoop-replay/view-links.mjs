// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";

// The fragment carries the model itself: no saved Stately account model is needed.
for (const [file, title] of [
	["verification.xgraph.json", "Verification process"],
	["replay.xgraph.json", "Offline replay"],
]) {
	const model = JSON.parse(
		readFileSync(new URL(file, import.meta.url), "utf8"),
	);
	const parameters = new URLSearchParams({
		machine: deflateRawSync(Buffer.from(JSON.stringify(model))).toString(
			"base64url",
		),
		encoding: "deflate",
		format: "xgraph",
		panels: "none",
		session: JSON.stringify({ view: "standalone", mode: "view" }),
	});
	console.log(`[${title}](https://editor.stately.ai/viz#${parameters})`);
}
