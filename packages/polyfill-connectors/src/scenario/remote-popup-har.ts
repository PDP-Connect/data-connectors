// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Says which requests of a popup window a remote-CDP HAR recording lacks
 * (issue #523). Without this, such a recording looks complete and cannot be
 * replayed.
 *
 * In an attached browser the owner's client lets a new window run as soon as
 * it is ready. Our recorder's request to watch its network can arrive after
 * that, and then the window's first requests are never reported to it.
 * Nothing can be asked of the browser beforehand.
 *
 * Nothing is added to the recording but the list, because a missed body cannot
 * be read back (measured with patchright 1.63.0 and its Chromium):
 * - a page sent with `Cache-Control: no-store`, as sign-in pages are, gives
 *   "Content unavailable. Resource was not cached";
 * - reading any body (page, script, image, font) makes Chromium request again
 *   every style sheet without a cache lifetime, and the web app manifest.
 *
 * A recorder is only ever late at the start of a window: what it reports once,
 * it goes on reporting. So a window whose first request had been reported when
 * the window showed it has nothing missing, and only the others are asked what
 * they loaded (their own timing list, which sends no request).
 *
 * A listed window's list can be short, since the timing list only has what
 * has finished (measured: a `fetch` answer the page never read, under
 * `no-store`, stays out). Requests made inside a frame of another site are
 * not listed either.
 *
 * It runs only in a `scenario-record` connector process, loaded there by
 * `remote-popup-har-preload.ts`, so no connector package holds it.
 */

import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { BrowserContext, Page, Request } from "playwright";

/** What `scenario-record` puts in the connector's `NODE_OPTIONS --import`. */
export const POPUP_HAR_PRELOAD = new URL(
	"./remote-popup-har-preload.ts",
	import.meta.url,
).href;

/** How long closing may wait for windows to be checked, over all of them. */
const CHECK_LIMIT_MS = 5000;
/** A window's resource timing list holds this many; past it, some are gone. */
const TIMING_LIST_SIZE = 250;

export interface PopupCheck {
	/** Addresses the recording lacks, without query and fragment. */
	missed: string[];
	/** Some window's requests are unknown, so `missed` may be short. */
	notChecked: boolean;
}

interface PopupWindow {
	/** A navigation of its own has been counted in `opened`. */
	counted: boolean;
	/** Whether its first request had been reported when it first showed it. */
	complete?: boolean;
	/** A look at what it loaded succeeded. */
	looked: boolean;
	/** Addresses it showed or says it loaded. */
	shown: Set<string>;
}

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

/** Scheme, host and path only: a query string can carry a token. */
function withoutQuery(url: string): string {
	const { origin, pathname } = new URL(url);
	return `${origin}${pathname}`;
}

/** The error's code only: its text can quote the recording. */
function errorCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === "string" ? ` (${code})` : "";
}

/** `scenario-record` passes on only lines that start with a diagnostic tag. */
function warnIncomplete(why: string): void {
	process.stderr.write(
		`[popup_har-diagnostic] the recording is incomplete: ${why}\n`,
	);
}

/** Null for the first request of a window that Playwright has not made yet. */
function pageOf(request: Request): Page | null {
	try {
		return request.frame().page();
	} catch {
		return null;
	}
}

export function trackRunOwnedPopups(
	context: Pick<BrowserContext, "newCDPSession" | "on">,
	limitMs = CHECK_LIMIT_MS,
) {
	const reported = new Map<Page | null, Set<string>>();
	// New windows' requests not yet matched to the window that shows them.
	const unclaimed = new Map<string, number>();
	// First navigations reported for new windows, and addresses asked of them.
	const opened = new Map<string, number>();
	const asked = new Map<string, number>();
	const windows = new Map<Page, PopupWindow>();
	const watched = new Map<Page, Promise<void>>();
	const looks = new Set<Promise<void>>();
	let notChecked = false;
	let spentMs = 0;

	const count = (counts: Map<string, number>, url: string): void => {
		counts.set(url, (counts.get(url) ?? 0) + 1);
	};
	const report = (page: Page, url: string): void => {
		reported.set(page, (reported.get(page) ?? new Set()).add(url));
	};
	const wasReported = (page: Page, url: string): boolean =>
		Boolean(reported.get(page)?.has(url));
	/** A report without a page vouches for one window only. */
	const claim = (popup: Page, url: string): boolean => {
		const left = unclaimed.get(url) ?? 0;
		if (left > 0) {
			unclaimed.set(url, left - 1);
			report(popup, url);
		}
		return left > 0;
	};

	context.on("request", (request) => {
		const url = requestUrl(request.url());
		if (!url) {
			return;
		}
		const page = pageOf(request);
		if (!page) {
			count(unclaimed, url);
			if (request.isNavigationRequest() && !request.redirectedFrom()) {
				count(opened, url);
			}
			return;
		}
		report(page, url);
		const state = windows.get(page);
		if (
			state &&
			!state.counted &&
			state.complete === undefined &&
			request.isNavigationRequest() &&
			request.frame() === page.mainFrame()
		) {
			state.counted = true;
			count(opened, url);
		}
	});

	/** Waits for `work`, out of the one time limit all waits share. */
	const within = async (work: Promise<unknown>): Promise<void> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const started = performance.now();
		const late = await Promise.race([
			work.then(
				() => false,
				() => false,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(resolve, Math.max(0, limitMs - spentMs), true);
			}),
		]);
		clearTimeout(timer);
		spentMs += performance.now() - started;
		notChecked ||= late;
	};

	const look = (popup: Page): void => {
		const state = windows.get(popup);
		if (!state || state.complete) {
			return;
		}
		const work = popup
			.waitForLoadState("load")
			.then(() =>
				popup.evaluate(() =>
					[
						...performance.getEntriesByType("navigation"),
						...performance.getEntriesByType("resource"),
					].map((entry) => entry.name),
				),
			)
			.then(
				(names) => {
					state.looked = true;
					notChecked ||= names.length > TIMING_LIST_SIZE;
					for (const name of names) {
						const url = requestUrl(name);
						if (url) {
							state.shown.add(url);
						}
					}
				},
				// Closed or gone: `looked` stays false.
				() => undefined,
			);
		looks.add(work);
	};

	const show = (popup: Page, state: PopupWindow, raw: string): void => {
		const url = requestUrl(raw);
		if (url) {
			state.complete ??= wasReported(popup, url) || claim(popup, url);
			state.shown.add(url);
		}
	};

	const watchPopup = (popup: Page): void => {
		const state: PopupWindow = {
			counted: false,
			looked: false,
			shown: new Set(),
		};
		windows.set(popup, state);
		show(popup, state, popup.url());
		popup.on("framenavigated", (frame) => {
			if (frame === popup.mainFrame()) {
				show(popup, state, frame.url());
			}
		});
		popup.on("load", () => look(popup));
		const close = popup.close.bind(popup);
		popup.close = async (...args) => {
			look(popup);
			await within(Promise.all(looks));
			await close(...args);
		};
		look(popup);
		attach(popup);
	};

	/** Listens for the windows `page` opens, once per page. */
	const attach = (page: Page): Promise<void> => {
		let attached = watched.get(page);
		if (attached) {
			return attached;
		}
		page.on("popup", watchPopup);
		// The address a window was asked for is all that is left of one that
		// closed or moved on at once.
		attached = context
			.newCDPSession(page)
			.then(async (session) => {
				session.on("Page.windowOpen", (event) => {
					const url = requestUrl(event.url);
					if (url) {
						count(asked, url);
					}
				});
				await session.send("Page.enable");
			})
			.catch(() => {
				notChecked = true;
			});
		watched.set(page, attached);
		return attached;
	};

	/**
	 * Call for every page the run drives, and for no other page. The windows
	 * it opens are watched too. A page that cannot be watched in time counts
	 * as not checked.
	 */
	const watch = (page: Page): Promise<void> => within(attach(page));

	/** Looks at the windows still open, then compares with what `held` has. */
	const finish = async (): Promise<(held: Set<string>) => PopupCheck> => {
		for (const popup of windows.keys()) {
			if (!popup.isClosed()) {
				look(popup);
			}
		}
		await within(Promise.all(looks));
		return (held) => {
			const missed = [...asked]
				.filter(
					([url, times]) => !held.has(url) || times > (opened.get(url) ?? 0),
				)
				.map(([url]) => url);
			let unknown = notChecked;
			for (const [popup, state] of windows) {
				if (state.complete) {
					continue;
				}
				unknown ||= !state.looked;
				for (const url of state.shown) {
					if (!(held.has(url) && wasReported(popup, url))) {
						missed.push(url);
					}
				}
			}
			return {
				missed: [...new Set(missed.map(withoutQuery))],
				notChecked: unknown,
			};
		};
	};

	return { finish, watch };
}

interface Har {
	log?: {
		_pdppMissedRequests?: string[];
		_pdppNotChecked?: boolean;
		entries?: { request?: { url?: string } }[];
	};
}

/** A failed write leaves the file at `path` as it was. */
async function replaceFile(path: string, text: string): Promise<void> {
	const beside = `${path}.${randomUUID()}.tmp`;
	const mode = (await stat(path)).mode & 0o777;
	// Readable by the owner alone until it has the original's mode.
	try {
		await writeFile(beside, text, {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		await chmod(beside, mode);
		await rename(beside, path);
	} catch (error) {
		await rm(beside, { force: true });
		throw error;
	}
}

/**
 * Puts the outcome of the check into the HAR at `path`, so the recording
 * itself says it is incomplete. A file with nothing to say is not written.
 */
export async function writeCheckToHarFile(
	path: string,
	check: (held: Set<string>) => PopupCheck,
): Promise<void> {
	let har: Har;
	try {
		har = JSON.parse(await readFile(path, "utf8")) as Har;
	} catch (error) {
		warnIncomplete(`it cannot be read${errorCode(error)}`);
		return;
	}
	const { log } = har;
	if (!log?.entries) {
		warnIncomplete("it has no entries");
		return;
	}
	const { missed, notChecked } = check(
		new Set(
			log.entries.map((entry) => requestUrl(entry.request?.url ?? "") ?? ""),
		),
	);
	const stale = "_pdppMissedRequests" in log || "_pdppNotChecked" in log;
	if (!(stale || notChecked || missed.length > 0)) {
		return;
	}
	const {
		_pdppMissedRequests: _oldList,
		_pdppNotChecked: _oldFlag,
		...rest
	} = log;
	har.log = {
		...rest,
		...(missed.length > 0 ? { _pdppMissedRequests: missed } : {}),
		...(notChecked ? { _pdppNotChecked: true } : {}),
	};
	await replaceFile(path, JSON.stringify(har));
	if (missed.length > 0 || notChecked) {
		warnIncomplete(
			`${String(missed.length)} missed${notChecked ? ", and not every window could be checked" : ""}${missed.length > 0 ? `: ${missed.join(", ")}` : ""}`,
		);
	}
}

/**
 * Makes a HAR recording of `context` say what it lacks of popup windows. It
 * acts only on the recorder's own kind of recording, `routeFromHAR(path,
 * { update: true, updateContent: "embed", updateMode: "full" })`, and writes
 * when `context.close()` has written the HAR. The run's pages are those this
 * client opens with `newPage()` or drives with `goto()` (a run may reuse an
 * open tab), and their popups.
 */
export function checkPopupRecording(
	context: BrowserContext,
	limitMs?: number,
): void {
	const routeFromHAR = context.routeFromHAR.bind(context);
	let recording = false;
	context.routeFromHAR = async (path, options) => {
		await routeFromHAR(path, options);
		if (
			recording ||
			!(
				options?.update === true &&
				options.updateContent === "embed" &&
				options.updateMode === "full"
			)
		) {
			return;
		}
		recording = true;
		const popups = trackRunOwnedPopups(context, limitMs);

		const watchOnGoto = (page: Page): void => {
			const goto = page.goto.bind(page);
			page.goto = async (...args) => {
				await popups.watch(page);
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
			await popups.watch(page);
			return page;
		};

		const close = context.close.bind(context);
		context.close = async (...args) => {
			// While the windows are open.
			const check = await popups.finish();
			try {
				// Writes the HAR.
				await close(...args);
			} catch (error) {
				warnIncomplete("closing it failed");
				throw error;
			}
			await writeCheckToHarFile(path, check).catch((error: unknown) => {
				warnIncomplete(`the check could not be written${errorCode(error)}`);
			});
		};
	};
}

/** What a recording says about itself. */
export function popupCheckInHar(text: string): PopupCheck {
	try {
		const { log } = JSON.parse(text) as Har;
		return {
			missed: log?._pdppMissedRequests ?? [],
			notChecked: Boolean(log?._pdppNotChecked),
		};
	} catch {
		return { missed: [], notChecked: true };
	}
}
