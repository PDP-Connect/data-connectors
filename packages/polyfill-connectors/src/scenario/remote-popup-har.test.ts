// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { BrowserContext, Page, Request } from "playwright";
import {
	checkPopupRecording,
	type PopupCheck,
	popupCheckInHar,
	trackRunOwnedPopups,
	writeCheckToHarFile,
} from "./remote-popup-har.ts";

const SITE = "https://provider.example";
const at = (path: string): string => `${SITE}${path}`;

type Handler = (value: unknown) => void;

function events() {
	const handlers = new Map<string, Handler[]>();
	return {
		emit: (name: string, value?: unknown) => {
			for (const handler of handlers.get(name) ?? []) {
				handler(value);
			}
		},
		handlers,
		on: (name: string, handler: Handler) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
	};
}

interface Look {
	closed?: boolean;
	loads?: boolean;
	names?: string[];
}

function fakePage({ closed = false, loads = true, names = [] }: Look = {}) {
	const bus = events();
	let url = "about:blank";
	let looked = 0;
	const frame = { url: () => url };
	const page = {
		...bus,
		close: () => Promise.resolve(),
		evaluate: () => {
			looked += 1;
			return closed
				? Promise.reject(new Error("Target closed"))
				: Promise.resolve(names);
		},
		goto: () => Promise.resolve(null),
		isClosed: () => closed,
		looked: () => looked,
		mainFrame: () => frame,
		navigate: (next: string) => {
			url = next;
			bus.emit("framenavigated", frame);
		},
		open: (next: string) => {
			url = next;
		},
		url: () => url,
		waitForLoadState: () =>
			loads ? Promise.resolve() : new Promise<void>(() => undefined),
	};
	return page;
}

/** As Playwright reports it: a new window's first request has no page yet. */
function request(url: string, page: unknown, navigation = true): Request {
	return {
		frame: () => {
			if (!page) {
				throw new Error("Frame for this navigation request is not available");
			}
			return { page: () => page };
		},
		isNavigationRequest: () => navigation,
		url: () => url,
	} as unknown as Request;
}

/** One watched run page, ready to open popups. */
async function tracking({ attaches = true, limitMs = 1000 } = {}) {
	const context = events();
	const session = events();
	const popups = trackRunOwnedPopups(
		{
			newCDPSession: () =>
				attaches
					? Promise.resolve({ on: session.on, send: () => Promise.resolve() })
					: Promise.reject(new Error("no session")),
			on: context.on,
		} as unknown as Pick<BrowserContext, "newCDPSession" | "on">,
		limitMs,
	);
	const opener = fakePage();
	await popups.watch(opener as unknown as Page);
	return {
		ask: (url: string) => session.emit("Page.windowOpen", { url }),
		check: async (...held: string[]): Promise<PopupCheck> =>
			(await popups.finish())(new Set(held)),
		opener,
		popup: (page: ReturnType<typeof fakePage>) => opener.emit("popup", page),
		report: (url: string, page: unknown = null, navigation = true) =>
			context.emit("request", request(url, page, navigation)),
	};
}

const QUIET: PopupCheck = { missed: [], notChecked: false };

test("lists what a window shows when its first request was not reported", async () => {
	const run = await tracking();
	const popup = fakePage({
		names: [
			at("/first"),
			at("/api?token=secret#part"),
			at("/seen.js"),
			at("/dropped.js"),
		],
	});
	run.ask(at("/first"));
	popup.open(at("/first"));
	run.popup(popup);
	run.report(at("/seen.js"), popup, false);
	// Reported, but the recording has no entry for it.
	run.report(at("/dropped.js"), popup, false);

	// The recording holds /first from some other request: still listed.
	assert.deepEqual(await run.check(at("/first"), at("/seen.js")), {
		missed: [at("/first"), at("/api"), at("/dropped.js")],
		notChecked: false,
	});
});

test("is quiet, and looks at nothing, when the first request was reported", async () => {
	const run = await tracking();
	const popup = fakePage({ names: [at("/unrecorded-frame")] });
	run.ask(at("/first"));
	run.report(at("/first"));
	popup.open(at("/first"));
	run.popup(popup);

	assert.deepEqual(await run.check(at("/first")), QUIET);
	assert.equal(popup.looked(), 0);
});

test("a blank window is judged by the first page it goes to", async () => {
	const run = await tracking();
	const seen = fakePage();
	run.popup(seen);
	run.report(at("/seen"), seen);
	seen.navigate(at("/seen"));
	const missed = fakePage();
	run.popup(missed);
	missed.navigate(at("/missed"));

	assert.deepEqual(await run.check(at("/seen"), at("/missed")), {
		missed: [at("/missed")],
		notChecked: false,
	});
});

test("lists an address asked for more often than a new window requested it", async () => {
	const run = await tracking();
	run.ask(at("/twice"));
	run.ask(at("/twice"));
	run.report(at("/twice"));
	run.ask(at("/elsewhere"));
	// The run page's own request for that address is not the window's.
	run.report(at("/elsewhere"), run.opener);
	run.ask(at("/unrecorded"));
	run.report(at("/unrecorded"));

	assert.deepEqual(await run.check(at("/twice"), at("/elsewhere")), {
		missed: [at("/twice"), at("/elsewhere"), at("/unrecorded")],
		notChecked: false,
	});
});

test("a window that closed before the look cannot be checked", async () => {
	const run = await tracking();
	const popup = fakePage({ closed: true });
	popup.open(at("/first"));
	run.popup(popup);

	assert.deepEqual(await run.check(), {
		missed: [at("/first")],
		notChecked: true,
	});
});

test("a window that never loads ends at the time limit, not checked", async () => {
	const run = await tracking({ limitMs: 20 });
	const popup = fakePage({ loads: false });
	run.popup(popup);
	const started = performance.now();
	await (popup as unknown as Page).close();

	assert.equal((await run.check()).notChecked, true);
	assert.ok(performance.now() - started < 500, "one limit for all waits");
});

test("a later look that runs into the limit is not passed off as checked", async () => {
	const run = await tracking({ limitMs: 20 });
	const popup = fakePage();
	popup.open(at("/first"));
	run.popup(popup);
	popup.waitForLoadState = () => new Promise<void>(() => undefined);

	assert.equal((await run.check()).notChecked, true);
});

test("an overfull timing list cannot be checked", async () => {
	const run = await tracking();
	const popup = fakePage({
		names: Array.from({ length: 251 }, (_, i) => at(`/${String(i)}`)),
	});
	popup.open(at("/0"));
	run.popup(popup);

	assert.equal((await run.check()).notChecked, true);
});

test("a run page that cannot be listened to makes the recording unchecked", async () => {
	const run = await tracking({ attaches: false });

	assert.equal((await run.check()).notChecked, true);
});

/** An attached context whose `close()` writes `har`, as Playwright's. */
function fakeContext(path: string, closes = true) {
	const bus = events();
	const tabs = [fakePage(), fakePage()];
	const made: ReturnType<typeof fakePage>[] = [];
	const context = {
		...bus,
		close: async () => {
			if (!closes) {
				throw new Error("close failed");
			}
			await writeFile(path, '{ "log": { "entries": [] } }');
		},
		newCDPSession: () => Promise.reject(new Error("no session")),
		newPage: () => {
			made.push(fakePage());
			return Promise.resolve(made.at(-1));
		},
		pages: () => tabs,
		routeFromHAR: () => Promise.resolve(),
	};
	return {
		bus,
		context: context as unknown as BrowserContext,
		made,
		tabs: tabs as unknown as Page[],
	};
}

const RECORDING = {
	update: true,
	updateContent: "embed",
	updateMode: "full",
} as const;
const watchesPopups = (page: unknown): boolean =>
	(page as ReturnType<typeof fakePage>).handlers.has("popup");

test("acts on the recorder's own kind of recording only", async () => {
	const others = [
		{ notFound: "abort" },
		{ ...RECORDING, update: false },
		{ ...RECORDING, updateContent: "attach" },
		{ ...RECORDING, updateMode: "minimal" },
		{ update: true },
	] as const;
	await Promise.all(
		others.map(async (other) => {
			const { bus, context, made } = fakeContext("unused.har");
			checkPopupRecording(context);
			await context.routeFromHAR("unused.har", other);
			await context.newPage();

			assert.deepEqual([...bus.handlers.keys()], [], JSON.stringify(other));
			assert.equal(watchesPopups(made[0]), false, JSON.stringify(other));
		}),
	);
});

test("watches the pages the run opens or drives, and no other tab", async () => {
	const { context, made, tabs } = fakeContext("unused.har");
	checkPopupRecording(context);
	await context.routeFromHAR("unused.har", RECORDING);
	await context.newPage();
	await tabs[0]?.goto(at("/run"));

	assert.deepEqual([made[0], ...tabs].map(watchesPopups), [true, true, false]);
});

async function harDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-popup-har-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return join(dir, "run.har");
}

function captureStderr(t: TestContext): () => string {
	let text = "";
	t.mock.method(process.stderr, "write", (chunk: unknown) => {
		text += String(chunk);
		return true;
	});
	return () => text;
}

const answer = (check: PopupCheck) => () => check;

test("a recording with nothing to say is not written", async (t) => {
	const path = await harDir(t);
	await writeFile(path, '{ "log": { "entries": [] } }');
	const before = (await stat(path)).mtimeMs;

	await writeCheckToHarFile(path, answer(QUIET));

	assert.equal(await readFile(path, "utf8"), '{ "log": { "entries": [] } }');
	assert.equal((await stat(path)).mtimeMs, before);
});

test("writes the list and nothing else, and drops an old one", async (t) => {
	const path = await harDir(t);
	const stderr = captureStderr(t);
	const entries = [{ request: { url: at("/run?x=1#y") } }];
	await writeFile(
		path,
		JSON.stringify({ log: { entries, version: "1.2" }, other: 1 }),
	);
	let held: Set<string> | undefined;

	await writeCheckToHarFile(path, (urls) => {
		held = urls;
		return { missed: [at("/gone")], notChecked: true };
	});
	assert.deepEqual([...(held ?? [])], [at("/run?x=1")]);
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
		log: {
			_pdppMissedRequests: [at("/gone")],
			_pdppNotChecked: true,
			entries,
			version: "1.2",
		},
		other: 1,
	});
	assert.match(stderr(), /incomplete: 1 missed, and not every window/);

	await writeCheckToHarFile(path, answer(QUIET));
	assert.deepEqual(popupCheckInHar(await readFile(path, "utf8")), QUIET);
});

test("says on stderr that an unreadable recording is incomplete", async (t) => {
	const path = await harDir(t);
	const stderr = captureStderr(t);

	await writeCheckToHarFile(path, answer(QUIET));

	assert.match(stderr(), /incomplete: it cannot be read/);
	await writeFile(path, '{ "log": {} }');
	await writeCheckToHarFile(path, answer(QUIET));
	assert.match(stderr(), /incomplete: it has no entries/);
	assert.equal(popupCheckInHar("not json").notChecked, true);
});

test("says so, and still fails, when closing the recording fails", async (t) => {
	const stderr = captureStderr(t);
	const { context } = fakeContext("unused.har", false);
	checkPopupRecording(context);
	await context.routeFromHAR("unused.har", RECORDING);

	await assert.rejects(context.close(), /close failed/);
	assert.match(stderr(), /incomplete: closing it failed/);
});
