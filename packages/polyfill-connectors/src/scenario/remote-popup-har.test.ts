// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright";
import { redactHarFileBestEffort } from "../browser-launch.ts";
import {
	completePopupHar,
	completePopupHarFile,
	completePopupRecording,
	missedRequestsInHar,
	type PopupCaptureOptions,
	type PopupReading,
	trackRunOwnedPopups,
} from "./remote-popup-har.ts";

const SITE = "https://provider.example";

function reading(part: Partial<PopupReading>): PopupReading {
	return {
		asked: [],
		loaded: [],
		posted: [],
		redirects: [],
		responses: [],
		...part,
	};
}

function response(path: string, text = "body", base64 = false) {
	return {
		base64,
		mimeType: "text/html",
		startedDateTime: "2026-01-02T03:04:05.000Z",
		status: 200,
		text,
		url: `${SITE}${path}`,
	};
}

interface Entry {
	comment?: string;
	request: { method?: string; url: string };
	response?: {
		content?: { encoding?: string; size?: number; text?: string };
		headers?: { name: string; value: string }[];
		redirectURL?: string;
		status?: number;
	};
}

const harWith = (...urls: string[]) => ({
	log: { entries: urls.map((url): Entry => ({ request: { url } })) },
});

test("adds each missing request once and leaves recorded ones alone", () => {
	const har = harWith(`${SITE}/recorded`);
	const read = reading({
		responses: [response("/recorded"), response("/first"), response("/first")],
	});

	assert.deepEqual(completePopupHar(har, read), []);
	assert.deepEqual(completePopupHar(har, read), []);

	assert.deepEqual(
		har.log.entries.map((entry) => entry.request.url),
		[`${SITE}/recorded`, `${SITE}/first`],
	);
	const [, added] = har.log.entries;
	assert.equal(added?.request.method, "GET");
	assert.equal(added?.response?.content?.text, "body");
	assert.match(added?.comment ?? "", /headers were not recorded/);
	assert.deepEqual(added?.response?.headers, [
		{ name: "content-type", value: "text/html; charset=utf-8" },
	]);
});

test("keeps a binary body as base64", () => {
	const har = harWith();
	completePopupHar(
		har,
		reading({
			responses: [
				response("/logo", Buffer.from("png!").toString("base64"), true),
			],
		}),
	);

	assert.deepEqual(har.log.entries[0]?.response?.content, {
		encoding: "base64",
		mimeType: "text/html",
		size: 4,
		text: "cG5nIQ==",
	});
});

test("adds a redirect from the first address to where the window ended", () => {
	const har = harWith();
	const missed = completePopupHar(
		har,
		reading({
			asked: [`${SITE}/start`],
			redirects: [{ from: `${SITE}/start`, to: `${SITE}/first` }],
			responses: [response("/first")],
		}),
	);

	assert.deepEqual(missed, []);
	const redirect = har.log.entries[1];
	assert.equal(redirect?.request.url, `${SITE}/start`);
	assert.equal(redirect?.response?.status, 302);
	assert.equal(redirect?.response?.redirectURL, `${SITE}/first`);
	assert.deepEqual(redirect?.response?.headers, [
		{ name: "location", value: `${SITE}/first` },
	]);
});

test("adds no redirect to a page it could not read", () => {
	const har = harWith();
	const missed = completePopupHar(
		har,
		reading({
			asked: [`${SITE}/start`],
			redirects: [{ from: `${SITE}/start`, to: `${SITE}/gone` }],
		}),
	);

	assert.deepEqual(har.log.entries, []);
	assert.deepEqual(missed, [`${SITE}/start`]);
});

test("lists what it could not add, once each and without query strings", () => {
	const missed = completePopupHar(
		harWith(`${SITE}/recorded`),
		reading({
			asked: [`${SITE}/bounce?code=secret`],
			loaded: [
				`${SITE}/recorded`,
				`${SITE}/api?token=one`,
				`${SITE}/api?token=two`,
			],
		}),
	);

	assert.deepEqual(missed, [`${SITE}/bounce`, `${SITE}/api`]);
});

test("does not answer a POSTed form with a GET entry", () => {
	const har = harWith();
	const missed = completePopupHar(
		har,
		reading({
			asked: [`${SITE}/sso`],
			posted: [`${SITE}/sso`],
			redirects: [{ from: `${SITE}/sso`, to: `${SITE}/first` }],
			responses: [response("/sso"), response("/first")],
		}),
	);

	assert.deepEqual(
		har.log.entries.map((entry) => entry.request.url),
		[`${SITE}/first`],
	);
	assert.deepEqual(missed, [`${SITE}/sso`]);
});

test("the recording says it is incomplete, also after redaction", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-popup-har-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "run.har");
	await writeFile(
		path,
		JSON.stringify({
			log: {
				entries: [
					{
						request: {
							headers: [{ name: "Cookie", value: "session=secret" }],
							url: `${SITE}/run`,
						},
					},
				],
			},
		}),
	);

	await completePopupHarFile(
		path,
		reading({
			asked: [`${SITE}/gone?t=1`],
			responses: [response("/first")],
		}),
	);
	await redactHarFileBestEffort(path);

	const text = await readFile(path, "utf8");
	assert.doesNotMatch(text, /session=secret/);
	assert.match(text, new RegExp(`"url":"${SITE}/first"`));
	assert.deepEqual(missedRequestsInHar(text), [`${SITE}/gone`]);
});

/** One run page whose popup shows `/first` (and `/big`) to a fake session. */
function fakeWindows({
	closed = false,
	loads = true,
}: {
	closed?: boolean;
	loads?: boolean;
} = {}) {
	const handlers = new Map<string, (value: unknown) => void>();
	const content: Record<string, string> = {
		[`${SITE}/first`]: "12345",
		[`${SITE}/big`]: "x".repeat(100),
	};
	const session = {
		on: (event: string, handler: (value: unknown) => void) => {
			handlers.set(event, handler);
		},
		send: (method: string, params?: { url: string }) => {
			if (closed && method !== "Page.enable") {
				return Promise.reject(new Error("Target closed"));
			}
			if (method === "Page.getNavigationHistory") {
				return Promise.resolve({ currentIndex: 0, entries: [] });
			}
			if (method === "Page.getResourceTree") {
				return Promise.resolve({
					frameTree: {
						frame: {
							id: "main",
							mimeType: "text/html",
							url: `${SITE}/first`,
						},
						resources: [{ mimeType: "text/plain", url: `${SITE}/big` }],
					},
				});
			}
			return Promise.resolve({
				base64Encoded: false,
				content: content[params?.url ?? ""] ?? "",
			});
		},
	};
	const context = {
		newCDPSession: () => Promise.resolve(session),
		on: () => undefined,
	} as unknown as Pick<BrowserContext, "newCDPSession" | "on">;
	const popup = {
		close: () => Promise.resolve(),
		on: () => undefined,
		evaluate: () => Promise.resolve([]),
		waitForLoadState: () =>
			loads ? Promise.resolve() : new Promise<void>(() => undefined),
	};
	const page = {
		close: () => Promise.resolve(),
		evaluate: () => Promise.resolve(false),
		on: (event: string, handler: (value: unknown) => void) => {
			handlers.set(event, handler);
		},
	};
	return {
		open: async (options?: PopupCaptureOptions) => {
			const popups = trackRunOwnedPopups(context, options);
			popups.watch(page as unknown as Page);
			// Let the opener's session attach.
			await new Promise((resolve) => setImmediate(resolve));
			handlers.get("Page.windowOpen")?.({ url: `${SITE}/first` });
			handlers.get("popup")?.(popup);
			return popups.finish();
		},
	};
}

test("reads a popup of a watched page", async () => {
	const read = await fakeWindows().open();

	assert.deepEqual(read.asked, [`${SITE}/first`]);
	assert.deepEqual(
		read.responses.map((entry) => entry.url),
		[`${SITE}/first`, `${SITE}/big`],
	);
});

test("leaves out a body over the size limit", async () => {
	const read = await fakeWindows().open({ maxBytes: 10 });

	assert.deepEqual(
		read.responses.map((entry) => entry.url),
		[`${SITE}/first`],
	);
	assert.deepEqual(completePopupHar(harWith(), read), [`${SITE}/big`]);
});

test("a window that never loads ends at the time limit, as missed", async () => {
	const read = await fakeWindows({ loads: false }).open({ windowMs: 20 });

	assert.deepEqual(read.responses, []);
	assert.deepEqual(completePopupHar(harWith(), read), [`${SITE}/first`]);
});

test("a closed window ends the reading quietly, as missed", async () => {
	const read = await fakeWindows({ closed: true }).open();

	assert.deepEqual(completePopupHar(harWith(), read), [`${SITE}/first`]);
});

/** An attached context whose `close()` writes the recorded HAR, as Playwright's. */
function fakeContext(path: string) {
	const opened: string[] = [];
	const page = (name: string) => ({
		close: () => Promise.resolve(),
		goto: () => Promise.resolve(null),
		on: (event: string) => {
			if (event === "popup") {
				opened.push(name);
			}
		},
	});
	const tabs = [page("reused tab"), page("owner tab")];
	const context = {
		close: () =>
			writeFile(
				path,
				JSON.stringify({
					log: {
						entries: [
							{
								request: {
									headers: [{ name: "Cookie", value: "session=secret" }],
									url: `${SITE}/run`,
								},
							},
						],
					},
				}),
			),
		newCDPSession: () => Promise.reject(new Error("no session")),
		newPage: () => Promise.resolve(page("new page")),
		on: () => undefined,
		pages: () => tabs,
		routeFromHAR: () => Promise.resolve(),
	} as unknown as BrowserContext;
	return { context, opened, tabs: tabs as unknown as Page[] };
}

test("watches the pages the run drives, from the start of a HAR recording", async () => {
	const { context, opened, tabs } = fakeContext("unused.har");
	completePopupRecording(context);

	await context.newPage();
	await context.routeFromHAR("unused.har", { update: true });
	await context.newPage();
	await tabs[0]?.goto(`${SITE}/run`);

	assert.deepEqual(opened, ["new page", "reused tab"]);
});

test("leaves a replay alone", async () => {
	const { context, opened } = fakeContext("unused.har");
	completePopupRecording(context);

	await context.routeFromHAR("unused.har", { notFound: "abort" });
	await context.newPage();

	assert.deepEqual(opened, []);
});
