// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A sign-in window's first page in a remote-CDP HAR recording (issue #523).
 *
 * In an attached browser the owner's client lets a new window run as soon as
 * it is ready. Our recorder's request to watch its network can arrive after
 * that, and then the window's first requests are never reported to it: the
 * HAR looks complete and cannot be replayed. Nothing can be asked of the
 * browser beforehand, so this module reads the window after it has loaded, the
 * bodies of requests the recorder did not report, and adds what the HAR lacks.
 * What it cannot add, it lists as missed. (Chromium may request a window's
 * style sheets once more while a body is read, so nothing is read from a
 * window that has no miss.)
 *
 * It reads response bodies back from the browser. A recording that misses
 * nothing already holds exactly these bodies (`updateContent: "embed"`), so
 * nothing is collected beyond what the recorder normally stores, and only
 * from windows that the run itself opened.
 *
 * It never pauses, navigates or closes a window.
 *
 * It runs only in a `scenario-record` connector process, loaded there by
 * `remote-popup-har-preload.ts`, so no connector package holds it.
 *
 * Known limits, neither listed as missed: requests made inside a frame of
 * another site, and requests past the window's timing buffer (250 by
 * default) that are not in its resource tree.
 */

import { chmod, readFile, writeFile } from "node:fs/promises";
import type { BrowserContext, CDPSession, Page } from "playwright";

/** What `scenario-record` puts in the connector's `NODE_OPTIONS --import`. */
export const POPUP_HAR_PRELOAD = new URL(
	"./remote-popup-har-preload.ts",
	import.meta.url,
).href;

/** What one window shows it loaded, in the order it was read. */
export interface RecoveredResponse {
	base64: boolean;
	mimeType: string;
	startedDateTime: string;
	status: number;
	text: string;
	url: string;
}

export interface PopupReading {
	/** Addresses run-owned pages asked a new window to open. */
	asked: string[];
	/** Asked through a POST form: the request cannot be rebuilt. */
	posted: string[];
	/** Server redirects: first address asked for, then where it ended. */
	redirects: { from: string; to: string }[];
	responses: RecoveredResponse[];
	/** Every address a window shows it requested, readable or not. */
	loaded: string[];
}

export interface PopupCaptureOptions {
	/** Most body bytes read from one window. */
	maxBytes?: number;
	/** Longest one window is read, its wait for `load` included. */
	windowMs?: number;
}

const POPUP_READ_WINDOW_MS = 30_000;
const POPUP_MAX_BYTES = 10 * 1024 * 1024;
const HAR_COMMENT =
	"Added from the open window: the recorder missed this request, so its headers were not recorded.";

/** A request URL as the HAR writes it, or null for data:, about: and such. */
function requestUrl(raw: string): string | null {
	try {
		const url = new URL(raw);
		url.hash = "";
		return url.protocol === "http:" || url.protocol === "https:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

type FrameTree = Awaited<ReturnType<typeof getResourceTree>>["frameTree"];

function getResourceTree(session: CDPSession) {
	return session.send("Page.getResourceTree");
}

function frameResources(
	tree: FrameTree,
): { frameId: string; mimeType: string; url: string }[] {
	const frameId = tree.frame.id;
	return [
		{ frameId, mimeType: tree.frame.mimeType, url: tree.frame.url },
		...tree.resources
			.filter((resource) => !(resource.failed || resource.canceled))
			.map(({ mimeType, url }) => ({ frameId, mimeType, url })),
		...(tree.childFrames ?? []).flatMap(frameResources),
	];
}

/**
 * Fills `reading` as it goes, so what was read before a failure is kept. The
 * window may go on to another page at any moment, so reads run side by side.
 */
async function readWindow(
	context: Pick<BrowserContext, "newCDPSession">,
	popup: Page,
	seen: ReadonlySet<string | null>,
	reading: PopupReading,
	{ maxBytes, windowMs }: Required<PopupCaptureOptions>,
): Promise<void> {
	// Before `load` a body may be cut short.
	await popup.waitForLoadState("load", { timeout: windowMs });
	const session = await context.newCDPSession(popup);
	await session.send("Page.enable");
	const [history, timeline, { frameTree }] = await Promise.all([
		session.send("Page.getNavigationHistory"),
		popup.evaluate(() =>
			[
				...performance.getEntriesByType("navigation"),
				...performance.getEntriesByType("resource"),
			].map((entry) => ({
				startedDateTime: new Date(
					performance.timeOrigin + entry.startTime,
				).toISOString(),
				// 0 for a cross-origin resource that hides its status.
				status: (entry as PerformanceResourceTiming).responseStatus || 200,
				url: entry.name,
			})),
		),
		getResourceTree(session),
	]);
	const current = history.entries[history.currentIndex];
	const from = requestUrl(current?.userTypedURL ?? "");
	const to = requestUrl(current?.url ?? "");
	if (from && to && from !== to) {
		reading.redirects.push({ from, to });
	}
	const resources = frameResources(frameTree);
	for (const { url } of [...timeline, ...resources]) {
		const loaded = requestUrl(url);
		if (loaded) {
			reading.loaded.push(loaded);
		}
	}
	const timed = new Map(
		timeline.map((entry) => [requestUrl(entry.url), entry]),
	);
	let bytes = 0;
	await Promise.all(
		resources.map(async (resource) => {
			const url = requestUrl(resource.url);
			if (!url || seen.has(url)) {
				return;
			}
			const body = await session
				.send("Page.getResourceContent", {
					frameId: resource.frameId,
					url: resource.url,
				})
				.catch(() => null);
			if (!body) {
				return;
			}
			const size = Buffer.byteLength(
				body.content,
				body.base64Encoded ? "base64" : "utf8",
			);
			if (bytes + size > maxBytes) {
				return;
			}
			bytes += size;
			const timing = timed.get(url);
			reading.responses.push({
				base64: body.base64Encoded,
				mimeType: resource.mimeType,
				startedDateTime: timing?.startedDateTime ?? new Date(0).toISOString(),
				status: timing?.status ?? 200,
				text: body.content,
				url,
			});
		}),
	);
}

/**
 * Whether a POST form on `page` targets `url`. A window's history does not
 * say how its page was asked for, so ask the page that opened it.
 */
function postsTo(page: Page, url: string): Promise<boolean> {
	return page
		.evaluate(
			(target) =>
				[...document.forms].some((form) =>
					[form, ...form.elements].some((element) => {
						const control = element as HTMLButtonElement;
						const method =
							control.getAttribute("formmethod") ?? form.getAttribute("method");
						const action =
							control.getAttribute("formaction") ?? form.getAttribute("action");
						return (
							method?.toLowerCase() === "post" &&
							new URL(action ?? "", document.baseURI).href === target
						);
					}),
				),
			url,
		)
		.catch(() => false);
}

export interface RunOwnedPopups {
	/** Waits for the windows being read, each within its own time limit. */
	finish: () => Promise<PopupReading>;
	/**
	 * Call for every page the run drives, and for no other page. The windows
	 * it opens are watched too. A watched page's `close()` first waits for its
	 * reading.
	 */
	watch: (page: Page) => void;
}

export function trackRunOwnedPopups(
	context: Pick<BrowserContext, "newCDPSession" | "on">,
	{
		maxBytes = POPUP_MAX_BYTES,
		windowMs = POPUP_READ_WINDOW_MS,
	}: PopupCaptureOptions = {},
): RunOwnedPopups {
	const reading: PopupReading = {
		asked: [],
		loaded: [],
		posted: [],
		redirects: [],
		responses: [],
	};
	// Each page's reads still running or done.
	const reads = new Map<Page, Promise<unknown>[]>();
	// Requests the recorder's connection has reported, in any page.
	const seen = new Set<string | null>();
	context.on("request", (request) => {
		seen.add(requestUrl(request.url()));
	});
	let finished = false;

	const bounded = (page: Page, work: Promise<unknown>): void => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		// A closed window or a lost connection ends the reading quietly; what
		// it left unread shows up as missed.
		reads.get(page)?.push(
			Promise.race([
				work.catch(() => undefined),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, windowMs);
				}),
			]).finally(() => clearTimeout(timer)),
		);
	};

	// The address a window was asked for is all that is left of a window that
	// moved on or closed before it could be read.
	const noteAsked = async (page: Page): Promise<void> => {
		const session = await context.newCDPSession(page);
		session.on("Page.windowOpen", ({ url }) => {
			const asked = requestUrl(url);
			if (!asked) {
				return;
			}
			reading.asked.push(asked);
			bounded(
				page,
				postsTo(page, asked).then((post) => {
					if (post) {
						reading.posted.push(asked);
					}
				}),
			);
		});
		await session.send("Page.enable");
	};

	const watch = (page: Page): void => {
		if (reads.has(page)) {
			return;
		}
		reads.set(page, []);
		const close = page.close.bind(page);
		page.close = async (...args) => {
			await Promise.all(reads.get(page) ?? []);
			await close(...args);
		};
		noteAsked(page).catch(() => undefined);
		page.on("popup", (popup) => {
			if (!finished) {
				watch(popup);
				bounded(
					popup,
					readWindow(context, popup, seen, reading, { maxBytes, windowMs }),
				);
			}
		});
	};

	return {
		finish: async () => {
			finished = true;
			await Promise.all([...reads.values()].flat());
			return reading;
		},
		watch,
	};
}

/**
 * Makes `context.routeFromHAR(path, { update: true })` also record what the
 * recorder misses of popup windows, and `context.close()` put it into the HAR
 * it writes. The run's pages are those this client opens with `newPage()` or
 * drives with `goto()` (a run may reuse an open tab), and their popups. Call
 * before either is used.
 */
export function completePopupRecording(
	context: BrowserContext,
	options: PopupCaptureOptions = {},
): void {
	let recording: { path: string; popups: RunOwnedPopups } | undefined;

	const watchOnGoto = (page: Page): void => {
		const goto = page.goto.bind(page);
		page.goto = (...args) => {
			recording?.popups.watch(page);
			return goto(...args);
		};
	};
	for (const page of context.pages()) {
		watchOnGoto(page);
	}
	context.on("page", watchOnGoto);

	const newPage = context.newPage.bind(context);
	context.newPage = async () => {
		const page = await newPage();
		recording?.popups.watch(page);
		return page;
	};

	const routeFromHAR = context.routeFromHAR.bind(context);
	context.routeFromHAR = async (path, harOptions) => {
		await routeFromHAR(path, harOptions);
		if (harOptions?.update) {
			recording = { path, popups: trackRunOwnedPopups(context, options) };
		}
	};

	const close = context.close.bind(context);
	context.close = async (...args) => {
		// While the windows are open.
		const reading = await recording?.popups.finish();
		// Writes the HAR.
		await close(...args);
		if (recording && reading) {
			await completePopupHarFile(recording.path, reading).catch(
				(error: unknown) => {
					process.stderr.write(
						`[remote-popup-har] could not complete the HAR: ${String(error)}\n`,
					);
				},
			);
		}
	};
}

interface HarEntry {
	request?: { url?: string };
}

interface Har {
	log?: { _pdppMissedRequests?: string[]; entries?: HarEntry[] };
}

function harEntry(
	url: string,
	startedDateTime: string,
	response: {
		content: {
			encoding?: "base64";
			mimeType: string;
			size: number;
			text?: string;
		};
		headers: { name: string; value: string }[];
		redirectURL: string;
		status: number;
	},
) {
	return {
		cache: {},
		comment: HAR_COMMENT,
		request: {
			bodySize: 0,
			cookies: [],
			headers: [],
			headersSize: -1,
			httpVersion: "HTTP/1.1",
			method: "GET",
			queryString: [...new URL(url).searchParams].map(([name, value]) => ({
				name,
				value,
			})),
			url,
		},
		response: {
			...response,
			bodySize: -1,
			cookies: [],
			headersSize: -1,
			httpVersion: "HTTP/1.1",
			statusText: "",
		},
		startedDateTime,
		time: 0,
		timings: { receive: 0, send: 0, wait: 0 },
	};
}

/** Scheme, host and path only: a query string can carry a token. */
function withoutQuery(url: string): string {
	const { origin, pathname } = new URL(url);
	return `${origin}${pathname}`;
}

/**
 * Adds an entry for each read response and redirect whose URL has none, so no
 * request is in the HAR twice. Returns what the windows asked for or loaded
 * that still has no entry. Mutates `har`.
 */
export function completePopupHar(har: Har, reading: PopupReading): string[] {
	const entries = har.log?.entries;
	if (!entries) {
		return [];
	}
	const recorded = new Set(
		entries.map((entry) => requestUrl(entry.request?.url ?? "")),
	);
	const posted = new Set(reading.posted);
	// A GET entry would not answer a replayed POST.
	const lost = (url: string): boolean => posted.has(url);
	for (const response of reading.responses) {
		if (recorded.has(response.url) || lost(response.url)) {
			continue;
		}
		recorded.add(response.url);
		entries.push(
			harEntry(response.url, response.startedDateTime, {
				content: {
					...(response.base64 ? { encoding: "base64" as const } : {}),
					mimeType: response.mimeType,
					size: Buffer.byteLength(
						response.text,
						response.base64 ? "base64" : "utf8",
					),
					text: response.text,
				},
				headers: [
					{
						name: "content-type",
						// The browser hands text back decoded.
						value: response.base64
							? response.mimeType
							: `${response.mimeType}; charset=utf-8`,
					},
				],
				redirectURL: "",
				status: response.status,
			}),
		);
	}
	for (const { from, to } of reading.redirects) {
		if (recorded.has(from) || lost(from) || !recorded.has(to)) {
			continue;
		}
		recorded.add(from);
		const target = reading.responses.find((response) => response.url === to);
		entries.push(
			harEntry(from, target?.startedDateTime ?? new Date(0).toISOString(), {
				content: { mimeType: "x-unknown", size: 0 },
				headers: [{ name: "location", value: to }],
				redirectURL: to,
				status: 302,
			}),
		);
	}
	const missed = [...reading.asked, ...reading.loaded].filter(
		(url) => !recorded.has(url),
	);
	return [...new Set(missed.map(withoutQuery))];
}

/**
 * `completePopupHar` on the HAR file at `path`, written back 0600 with the
 * missed list in it, so the recording itself says it is incomplete. A missing
 * or unparseable HAR is left alone.
 */
export async function completePopupHarFile(
	path: string,
	reading: PopupReading,
): Promise<string[]> {
	let har: Har;
	try {
		har = JSON.parse(await readFile(path, "utf8")) as Har;
	} catch {
		return [];
	}
	const before = har.log?.entries?.length ?? 0;
	const missed = completePopupHar(har, reading);
	const added = (har.log?.entries?.length ?? 0) - before;
	if (!(har.log && (added > 0 || missed.length > 0))) {
		return missed;
	}
	if (missed.length > 0) {
		har.log._pdppMissedRequests = missed;
	}
	await writeFile(path, JSON.stringify(har), "utf8");
	await chmod(path, 0o600);
	process.stderr.write(
		`[remote-popup-har] added ${String(added)} request(s) from popup windows; ${String(missed.length)} missed${missed.length > 0 ? ` (recording is incomplete): ${missed.join(", ")}` : ""}\n`,
	);
	return missed;
}

/** The missed list a recording carries; empty when it has none. */
export function missedRequestsInHar(text: string): string[] {
	try {
		return (JSON.parse(text) as Har).log?._pdppMissedRequests ?? [];
	} catch {
		return [];
	}
}
