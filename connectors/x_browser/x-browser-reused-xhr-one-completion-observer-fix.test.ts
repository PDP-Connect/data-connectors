// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { installObserverScript } from "./page-scripts.ts";

test("one completion is observed per matching XHR even when the instance is reused", () => {
	type Buffered = { operation: string; body: string };
	class FakeXHR extends EventTarget {
		status = 200;
		responseType = "";
		responseText = "";
		open(_method: string, _url: string) {}
		send() {
			this.dispatchEvent(new Event("loadend"));
		}
	}
	const window: Record<string, unknown> = {};
	runInNewContext(
		installObserverScript({
			maxBuffered: 10,
			errorBodyChars: 0,
			wanted: ["Likes"],
		}),
		{
			window,
			XMLHttpRequest: FakeXHR,
			URL,
			location: { href: "https://example.test/" },
		},
	);
	const xhr = new FakeXHR();
	const openAndSend = (url: string, body: string) => {
		xhr.open("GET", url);
		xhr.responseText = body;
		xhr.send();
	};
	openAndSend("/graphql/query/Likes", '{"page":1}');
	openAndSend("/unrelated", '{"unrelated":true}');
	openAndSend("/graphql/other/Likes", '{"page":2}');
	const observed = window.__pdppXObserver as {
		buffer: Buffered[];
		seen: number;
	};
	assert.equal(observed.seen, 2);
	assert.deepEqual(
		Array.from(observed.buffer, ({ operation, body }) => ({ operation, body })),
		[
			{ operation: "Likes", body: '{"page":1}' },
			{ operation: "Likes", body: '{"page":2}' },
		],
	);
});
