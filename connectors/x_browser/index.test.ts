// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
	assertUserFacingProgress,
	DIAGNOSTIC_LINE_MAX_CHARS,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { registerRandomSyncs } from "./random-syncs.test.ts";
import type { EnsureSessionArgs } from "../../packages/polyfill-connectors/src/session-establish.ts";
import {
	ACTION_DELAY_MAX_MS,
	ACTION_DELAY_MIN_MS,
	collectXBrowser,
	ensureXSession,
	HOME_URL,
	LOGIN_URL,
	MAX_POSTS_PER_RUN,
	probeXSession,
	redactPathShape,
	VIEW_POST_CAPS,
	type XCollectContext,
	type XCollectOptions,
} from "./index.ts";
import {
	ACCOUNT_SWITCHER_SELECTOR,
	DRAWER_DIALOG_SELECTOR,
	DRAWER_OPEN_SELECTORS,
	drawerProfileSelector,
	LAYOUT_CONTAINER_SELECTOR,
	LAYOUT_CONTROL_CAP,
	SWITCHER_AVATAR_SELECTOR,
} from "./page-scripts.ts";
import {
	parseProfileBody,
	parseRequestVariables,
	parseXDate,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

test("legacy post date normalizes a positive fractional offset across the year boundary", () => {
	assert.equal(
		parseXDate("Thu Jan 01 00:15:30 +0530 2026"),
		"2025-12-31T18:45:30.000Z",
	);
});

test("a continuation value never supplies missing timeline identity", () => {
	assert.deepEqual(
		parseRequestVariables(
			'{"cursor":"","screen_name":"not a handle","userId":"not-a-number"}',
		),
		{
			hasCursor: true,
			screenName: null,
			userId: null,
		},
	);
	assert.deepEqual(
		parseRequestVariables(
			'{"cursor":1,"screen_name":"sample_owner","userId":"1900000000000000001"}',
		),
		{
			hasCursor: false,
			screenName: "sample_owner",
			userId: "1900000000000000001",
		},
	);
});

const ORIGIN = "https://x.com";
const OWNER_ID = "1900000000000000001";
const HANDLE = "sample_owner";
const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
);

test("run budget copy describes saved progress without promising the rest on a later run", () => {
	const message = manifest.reason_display_messages.run_budget_deferred;
	assert.doesNotMatch(message, /for the rest|tomorrow/i);
	assert.match(message, /saved/i);
});

/** A response holding only a top and a bottom cursor: the end of a list. */
function cursorsOnly(bookmarks: boolean): string {
	const instructions = [
		{
			type: "TimelineAddEntries",
			entries: ["Top", "Bottom"].map((cursorType) => ({
				entryId: `cursor-${cursorType.toLowerCase()}-0`,
				sortIndex: "0",
				content: {
					entryType: "TimelineTimelineCursor",
					cursorType,
					value: `synthetic-end-${cursorType}`,
				},
			})),
		},
	];
	return JSON.stringify(
		bookmarks
			? { data: { bookmark_timeline_v2: { timeline: { instructions } } } }
			: {
					data: {
						user: { result: { timeline: { timeline: { instructions } } } },
					},
				},
	);
}

type Pages = Record<string, Record<string, string>>;

/** A one-page `HomeTimeline` body: a timeline the connector does not read. */
function homeTimelinePage(ids: readonly string[]): string {
	const entries = ids.map((id, index) => ({
		entryId: `tweet-${id}`,
		sortIndex: String(9_000_000_000 - index),
		content: {
			entryType: "TimelineTimelineItem",
			itemContent: {
				tweet_results: {
					result: {
						__typename: "Tweet",
						rest_id: id,
						legacy: {
							id_str: id,
							created_at: "Tue Oct 06 12:00:00 +0000 2026",
						},
					},
				},
			},
		},
	}));
	return JSON.stringify({
		data: {
			home: {
				home_timeline_urt: {
					instructions: [{ type: "TimelineAddEntries", entries }],
				},
			},
		},
	});
}

/**
 * One page of the owner's own replies, for either posts view. A nested list is
 * one conversation module, oldest first. `bottom` names the next page.
 */
function ownerRepliesPage(
	ids: ReadonlyArray<string | readonly string[]>,
	{
		bottom,
		createdAt = {},
	}: {
		bottom?: string;
		createdAt?: Record<string, string>;
	} = {},
): string {
	const itemContent = (id: string) => ({
		tweet_results: {
			result: {
				__typename: "Tweet",
				rest_id: id,
				core: {
					user_results: {
						result: { rest_id: OWNER_ID, core: { screen_name: HANDLE } },
					},
				},
				legacy: {
					id_str: id,
					created_at: createdAt[id] ?? "Tue Oct 06 12:00:00 +0000 2026",
					full_text: `synthetic reply ${id}`,
					user_id_str: OWNER_ID,
					conversation_id_str: id,
					in_reply_to_status_id_str: "1990000000000000001",
					in_reply_to_screen_name: "example_writer",
				},
			},
		},
	});
	const entries: unknown[] = ids.map((id, index) => ({
		entryId: `tweet-${id}`,
		sortIndex: String(9_000_000_000 - index),
		content:
			typeof id === "string"
				? { entryType: "TimelineTimelineItem", itemContent: itemContent(id) }
				: {
						entryType: "TimelineTimelineModule",
						items: id.map((member) => ({
							entryId: `profile-conversation-${id[0]}-tweet-${member}`,
							item: { itemContent: itemContent(member) },
						})),
					},
	}));
	if (bottom !== undefined) {
		entries.push({
			entryId: "cursor-bottom-0",
			sortIndex: "0",
			content: {
				entryType: "TimelineTimelineCursor",
				cursorType: "Bottom",
				value: bottom,
			},
		});
	}
	return JSON.stringify({
		data: {
			user: {
				result: {
					timeline: {
						timeline: {
							instructions: [{ type: "TimelineAddEntries", entries }],
						},
					},
				},
			},
		},
	});
}

/** Response bodies by operation, then by request cursor ("" is the first page). */
function fixturePages(): Pages {
	return {
		UserByScreenName: { "": fixture("user-by-screen-name.json") },
		UserOriginalsTimeline: {
			"": fixture("user-originals-timeline-page-1.json"),
			"synthetic-originals-bottom-1": cursorsOnly(false),
		},
		UserRepliesTimeline: {
			"": fixture("user-replies-timeline-page-1.json"),
			"synthetic-replies-bottom-1": cursorsOnly(false),
		},
		Likes: {
			"": fixture("likes-page-1.json"),
			"synthetic-likes-bottom-1": fixture("likes-page-2.json"),
			"synthetic-likes-bottom-2": cursorsOnly(false),
		},
		Bookmarks: {
			"": fixture("bookmarks-page-1.json"),
			"synthetic-bookmarks-bottom-1": cursorsOnly(true),
		},
	};
}

interface AppRequest {
	cursor: string;
	/** Headers the request carried, as the page set them. */
	headers: Record<string, string>;
	operation: string;
	userId: string | null;
}

interface AppOptions {
	/**
	 * The account switcher button at the foot of the navigation carries the
	 * owner's avatar, whose test id ends in the handle (the wide layout with no
	 * Profile entry, seen at 1280 px on 2026-12-01).
	 */
	accountSwitcher?: boolean;
	/** The narrow layout still renders a link named Profile. */
	profileLink?: boolean;
	/** The narrow layout renders an avatar control that opens the drawer. */
	drawer?: boolean;
	/** False: the drawer control is present but clicking it opens nothing. */
	drawerOpens?: boolean;
	/** Controls the layout diagnostic sees, replacing the default nav model. */
	layoutControls?: SyntheticLayoutControl[];
	pages?: Pages;
	/** Answer a request instead of the fixture pages. */
	respond?: (
		request: AppRequest,
	) => { status: number; body: string } | undefined;
	/** False: the app ignores `popstate`, so the history fallback goes nowhere. */
	routerFollowsHistory?: boolean;
	/** False: scrolling never loads another page. */
	scrollLoads?: boolean;
	/** False: the narrow layout, with no primary navigation. */
	sidebar?: boolean;
	signedIn?: boolean;
	startUrl?: string;
}

interface FakeXhr {
	open: (method: string, url: string) => void;
	send: () => void;
	setRequestHeader: (name: string, value: string) => void;
}

/** A synthetic control the layout diagnostic sees. */
interface SyntheticLayoutControl {
	ariaLabel: string;
	/** True: the control sits inside an open dialog. */
	dialog?: boolean;
	expanded?: string;
	href: string;
	role?: string;
	tag?: string;
	testid?: string;
}

/** One element the layout diagnostic can read, as the page scripts see it. */
interface AppControl {
	closest: (selector: string) => unknown;
	getAttribute: (name: string) => string | null;
	tagName: string;
}

/**
 * A model of the x.com web app, enough for the connector's page scripts to
 * run against unchanged. Each page load is a fresh `vm` context, so a load
 * drops the observer exactly as a real one does. The app routes on link
 * clicks and `popstate`, requests its GraphQL operations over an
 * XMLHttpRequest class the scripts can wrap, and requests the next page when
 * the window is scrolled.
 */
class FakeWebApp {
	readonly clicks: string[] = [];
	drawerClicks = 0;
	readonly gotos: string[] = [];
	readonly historyPushes: string[] = [];
	/** Called as each request is made, before it is answered. */
	onRequest: ((request: AppRequest) => void) | null = null;
	readonly requests: AppRequest[] = [];
	deferResponses = false;
	readonly delayedResponses: Array<() => void> = [];

	returnHome(): void {
		(this.window["location"] as { pathname: string }).pathname = "/home";
		this.timeline = null;
	}
	scrolls = 0;
	signedIn: boolean;

	private context: vm.Context = vm.createContext({});
	private drawerOpen = false;
	private readonly options: AppOptions;
	private posts = 0;
	private timeline: {
		cursor: string;
		ended: boolean;
		operation: string;
		variables: Record<string, unknown>;
	} | null = null;
	private window: Record<string, unknown> = {};

	constructor(options: AppOptions = {}) {
		this.options = options;
		this.signedIn = options.signedIn ?? true;
		this.load(options.startUrl ?? "about:blank");
	}

	get page(): XCollectContext["page"] {
		return {
			goto: async (url: string) => {
				this.gotos.push(url);
				this.load(url);
				return null;
			},
			evaluate: async (script: unknown, ...rest: unknown[]) => {
				assert.equal(typeof script, "string", "page scripts are strings");
				// Patchright's fourth argument: the page's main world, where the
				// web app's own XMLHttpRequest lives.
				assert.deepEqual(rest, [undefined, undefined, false]);
				const value = vm.runInContext(String(script), this.context);
				// A real evaluate serialises the result.
				return value === undefined
					? undefined
					: JSON.parse(JSON.stringify(value));
			},
		} as unknown as XCollectContext["page"];
	}

	get path(): string {
		return (this.window["location"] as { pathname: string }).pathname;
	}

	/** X drops the session cookies; the page stays where it is. */
	signOut(): void {
		this.signedIn = false;
		(this.window["document"] as { cookie: string }).cookie = "guest_id=v1%3A1";
	}

	/** The owner switches to another account in the same browser. */
	switchAccount(): void {
		(this.window["document"] as { cookie: string }).cookie =
			"guest_id=v1%3A1; twid=u%3D1900000000000000002; ct0=synthetic-csrf-token";
	}

	/** X sends the page to its sign-in flow. */
	sendToSignIn(): void {
		(this.window["location"] as { pathname: string }).pathname =
			"/i/flow/login";
	}

	private load(url: string): void {
		const target = new URL(url);
		const onX = target.origin === ORIGIN;
		const live = onX && this.signedIn;
		const location = {
			origin: target.origin,
			pathname:
				onX && !this.signedIn && target.pathname !== "/login"
					? "/i/flow/login"
					: target.pathname,
			get href(): string {
				return `${this.origin}${this.pathname}`;
			},
		};
		const answer = (xhr: Xhr) => this.answer(xhr);
		class Xhr {
			private readonly listeners: Array<() => void> = [];
			readonly headers: Record<string, string> = {};
			responseText = "";
			responseType = "";
			status = 0;
			url = "";
			addEventListener(type: string, listener: () => void): void {
				if (type === "loadend") {
					this.listeners.push(listener);
				}
			}
			finish(status: number, body: string): void {
				this.status = status;
				this.responseText = body;
				for (const listener of this.listeners) {
					listener();
				}
			}
			open(_method: string, requestUrl: string): void {
				this.url = requestUrl;
			}
			setRequestHeader(name: string, value: string): void {
				this.headers[name] = value;
			}
			send(): void {
				answer(this);
			}
		}
		// The layout diagnostic runs both passes in one script, so the same
		// element objects must come back or its de-duplication leaks duplicates.
		const layoutControls = this.navControls();
		const window: Record<string, unknown> = {
			location,
			document: {
				cookie: live
					? `guest_id=v1%3A1; twid=u%3D${OWNER_ID}; ct0=synthetic-csrf-token`
					: "guest_id=v1%3A1",
				documentElement: {
					scrollHeight: 800,
				},
				querySelector: (selector: string) => this.link(selector),
				querySelectorAll: (selector: string) =>
					selector === LAYOUT_CONTAINER_SELECTOR
						? [{ querySelectorAll: () => layoutControls }]
						: layoutControls,
			},
			history: {
				pushState: (_state: unknown, _title: string, path: string) => {
					this.historyPushes.push(path);
					location.pathname = path;
				},
			},
			dispatchEvent: (event: { type: string }) => {
				if (
					event.type === "popstate" &&
					this.options.routerFollowsHistory !== false
				) {
					this.render();
				}
				return true;
			},
			PopStateEvent: class {
				readonly type: string;
				constructor(type: string) {
					this.type = type;
				}
			},
			XMLHttpRequest: Xhr,
			URL,
			innerHeight: 800,
			innerWidth: 390,
			scrollY: 0,
			scrollBy: () => this.scroll(),
			scrollTo: () => {
				window["scrollY"] = 0;
			},
		};
		window["window"] = window;
		this.window = window;
		this.context = vm.createContext(window);
		this.timeline = null;
		this.posts = 0;
		if (live) {
			this.render();
		}
	}

	/**
	 * The drawer's own anchors, in the order the owner's 390 px browser showed
	 * them on 2026-10-09. Its profile and History links carry no test id and
	 * no accessible name, so only their hrefs are modelled.
	 */
	private drawerPaths(): string[] {
		return [
			`/${HANDLE}`,
			`/${HANDLE}`,
			`/${HANDLE}`,
			`/${HANDLE}/following`,
			`/${HANDLE}/verified_followers`,
			`/${HANDLE}`,
			"/i/follow_people",
			"/i/premium_sign_up",
			`/${HANDLE}/lists`,
			`/${HANDLE}/communities`,
			"/i/history",
			"/settings",
			"/logout",
		];
	}

	/** The open drawer, as the handle script reads it: its anchors, in order. */
	private dialog(): unknown {
		const paths = this.drawerPaths();
		return {
			querySelectorAll: (selector: string) =>
				selector === "a[href]"
					? paths.map((path) => ({
							getAttribute: (name: string) => (name === "href" ? path : null),
							tagName: "A",
						}))
					: [],
		};
	}

	/** One anchor the page scripts can follow. */
	private anchor(path: string): unknown {
		return {
			tagName: "A",
			href: `${ORIGIN}${path}`,
			getAttribute: (name: string) => (name === "href" ? path : null),
			click: () => {
				this.clicks.push(path);
				// A navigation closes the drawer, as the real app does.
				this.drawerOpen = false;
				(this.window["location"] as { pathname: string }).pathname = path;
				this.render();
			},
		};
	}

	/** The links the layout offers, by the selectors the connector uses. */
	private link(selector: string): unknown {
		const sidebar = this.options.sidebar !== false;
		const drawer = this.drawerOpen;
		const onProfile = this.path.startsWith(`/${HANDLE}`);
		const onHistory = this.path.startsWith("/i/history");
		if (selector === DRAWER_OPEN_SELECTORS[0]) {
			if (!(this.options.drawer === true && !this.drawerOpen)) {
				return null;
			}
			return {
				tagName: "BUTTON",
				getAttribute: (name: string) =>
					name === "data-testid" ? "DashButton_ProfileIcon_Link" : null,
				click: () => {
					this.drawerClicks += 1;
					if (this.options.drawerOpens !== false) {
						this.drawerOpen = true;
					}
				},
			};
		}
		if (selector === DRAWER_DIALOG_SELECTOR) {
			return drawer ? this.dialog() : null;
		}
		if (selector === ACCOUNT_SWITCHER_SELECTOR) {
			if (!(this.options.accountSwitcher === true && this.signedIn)) {
				return null;
			}
			return {
				tagName: "BUTTON",
				getAttribute: (name: string) =>
					name === "data-testid" ? "SideNav_AccountSwitcher_Button" : null,
				querySelector: (inner: string) =>
					inner === SWITCHER_AVATAR_SELECTOR
						? {
								tagName: "DIV",
								getAttribute: (name: string) =>
									name === "data-testid"
										? `UserAvatar-Container-${HANDLE}`
										: null,
							}
						: null,
			};
		}
		// The wide layout's own navigation, with its test id and accessible
		// name. The observed drawer renders neither.
		const sidebarLinks: Record<string, string | null> = {
			'a[data-testid="AppTabBar_Profile_Link"]': sidebar ? `/${HANDLE}` : null,
			'a[aria-label="Profile"]':
				sidebar || this.options.profileLink ? `/${HANDLE}` : null,
			'nav[aria-label="Primary"] a[href="/i/history"]': sidebar
				? "/i/history"
				: null,
		};
		if (selector in sidebarLinks) {
			const path = sidebarLinks[selector];
			return path && this.signedIn ? this.anchor(path) : null;
		}
		// The drawer's profile link, addressed by the href built from the handle.
		if (selector === drawerProfileSelector(HANDLE)) {
			const hasProfile = this.drawerPaths().includes(`/${HANDLE}`);
			return drawer && hasProfile && this.signedIn
				? this.anchor(`/${HANDLE}`)
				: null;
		}
		const offered: Record<string, string | null> = {
			'a[href="/i/history"]':
				sidebar || (drawer && this.drawerPaths().includes("/i/history"))
					? "/i/history"
					: null,
			'[role="tablist"] a[href$="/with_replies"]': onProfile
				? `/${HANDLE}/with_replies`
				: null,
			'[role="tablist"] a[href="/i/history/likes"]': onHistory
				? "/i/history/likes"
				: null,
		};
		assert.ok(selector in offered, `unexpected selector: ${selector}`);
		const path = offered[selector];
		if (!(path && this.signedIn)) {
			return null;
		}
		return this.anchor(path);
	}

	/** The controls the layout diagnostic sees, inside a nav-like container. */
	private navControls(): AppControl[] {
		const injected = this.options.layoutControls;
		if (injected !== undefined) {
			return injected.map((control) => ({
				closest: (selector: string) =>
					selector === '[role="dialog"]' && control.dialog === true
						? { tagName: "DIV" }
						: null,
				getAttribute: (name: string) => {
					const attributes: Record<string, string | undefined> = {
						"aria-expanded": control.expanded,
						"aria-label": control.ariaLabel,
						"data-testid": control.testid,
						href: control.href,
						role: control.role,
					};
					return attributes[name] ?? null;
				},
				tagName: control.tag ?? "A",
			}));
		}
		const sidebar = this.options.sidebar !== false;
		const navOpen = sidebar || this.drawerOpen;
		const control = (
			tagName: string,
			attributes: Record<string, string>,
			scope: "dialog" | "page" = "page",
		): AppControl => ({
			closest: (selector: string) =>
				selector === '[role="dialog"]' && scope === "dialog"
					? { tagName: "DIV" }
					: null,
			getAttribute: (name: string) => attributes[name] ?? null,
			tagName,
		});
		const controls = [
			control("A", { href: "/explore", "aria-label": "Explore" }),
			control("A", { href: "/notifications", "aria-label": "Notifications" }),
			control("A", { href: "/messages", "aria-label": "Messages" }),
			// A control whose href names the account and a numeric id: the
			// diagnostic must mask both.
			control("A", {
				href: `/${HANDLE}/status/${OWNER_ID}`,
				"aria-label": "Post",
			}),
			// The account control: the diagnostic must mask and clip its name.
			control("BUTTON", {
				"aria-expanded": "true",
				"aria-label": `Account menu for @${HANDLE} and the synthetic timeline`,
				"data-testid": "DashButton_ProfileIcon_Link",
				role: "button",
			}),
			// A control in an open dialog: the diagnostic must call it "dialog".
			control(
				"BUTTON",
				{ "aria-label": "Close", "data-testid": "app-bar-back" },
				"dialog",
			),
		];
		if (navOpen) {
			controls.push(
				control("A", { href: "/i/history", "aria-label": "History" }),
				control("A", {
					href: `/${HANDLE}`,
					"data-testid": "AppTabBar_Profile_Link",
				}),
			);
		}
		if (this.options.drawer === true && !this.drawerOpen) {
			controls.push(
				control("BUTTON", {
					"data-testid": "DashButton_ProfileIcon_Link",
					role: "button",
				}),
			);
		}
		return controls;
	}

	private render(): void {
		this.timeline = null;
		this.posts = 0;
		this.setScroll(0);
		const path = this.path;
		if (path === `/${HANDLE}`) {
			this.request("UserByScreenName", { screen_name: HANDLE });
			this.open("UserOriginalsTimeline", {
				userId: OWNER_ID,
				count: 20,
				includePromotedContent: true,
				withQuickPromoteEligibilityTweetFields: true,
				withVoice: true,
			});
		} else if (path === `/${HANDLE}/with_replies`) {
			this.open("UserRepliesTimeline", {
				userId: OWNER_ID,
				count: 20,
				includePromotedContent: true,
				withCommunity: true,
				withVoice: true,
			});
		} else if (path === "/i/history") {
			// Bookmarks carries no userId.
			this.open("Bookmarks", { count: 20, includePromotedContent: true });
		} else if (path === "/i/history/likes") {
			this.open("Likes", {
				userId: OWNER_ID,
				count: 20,
				includePromotedContent: false,
				withClientEventToken: false,
				withBirdwatchNotes: false,
				withVoice: true,
			});
		} else {
			// The app makes GraphQL requests the connector does not read.
			this.request("HomeTimeline", { count: 20 });
		}
	}

	private open(operation: string, variables: Record<string, unknown>): void {
		this.timeline = { operation, variables, cursor: "", ended: false };
		this.request(operation, variables);
	}

	private setScroll(scrollY: number): void {
		this.window["scrollY"] = scrollY;
		const document = this.window["document"] as {
			documentElement: { scrollHeight: number };
		};
		document.documentElement.scrollHeight = 800 + this.posts * 320;
	}

	private scroll(): void {
		this.scrolls += 1;
		// Every step in this model reaches the bottom of what is loaded.
		this.setScroll(this.posts * 320);
		const timeline = this.timeline;
		if (
			timeline !== null &&
			!timeline.ended &&
			this.options.scrollLoads !== false
		) {
			this.request(timeline.operation, {
				...timeline.variables,
				cursor: timeline.cursor,
			});
		}
	}

	/** Make one GraphQL request the connector did not ask for. */
	request(operation: string, variables: Record<string, unknown>): void {
		const XhrClass = this.window["XMLHttpRequest"] as new () => FakeXhr;
		const xhr = new XhrClass();
		// A different query id on every request: the connector must not care.
		xhr.open(
			"GET",
			`/i/api/graphql/Qid${this.requests.length}x/${operation}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=%7B%7D`,
		);
		// The app signs each request; a replay must carry the same header.
		xhr.setRequestHeader("x-client-transaction-id", "synthetic-signature");
		xhr.send();
	}

	private answer(xhr: {
		finish: (status: number, body: string) => void;
		headers: Record<string, string>;
		url: string;
	}): void {
		const url = new URL(xhr.url, ORIGIN);
		const operation = url.pathname.split("/").at(-1) ?? "";
		const variables = JSON.parse(url.searchParams.get("variables") ?? "{}");
		const request: AppRequest = {
			headers: { ...xhr.headers },
			operation,
			cursor: typeof variables.cursor === "string" ? variables.cursor : "",
			userId: typeof variables.userId === "string" ? variables.userId : null,
		};
		this.requests.push(request);
		this.onRequest?.(request);
		const pages = this.options.pages ?? fixturePages();
		const response = this.options.respond?.(request) ?? {
			status: 200,
			body: pages[operation]?.[request.cursor] ?? '{"data":{"viewer":{}}}',
		};
		const timeline = this.timeline;
		// Only the app's own next page advances its timeline. A replayed
		// saved cursor asks for a page the app is not showing, so it leaves
		// the app's scroll position and next cursor untouched.
		if (
			timeline !== null &&
			timeline.operation === operation &&
			request.cursor === timeline.cursor
		) {
			const entries: Array<{
				content?: { cursorType?: string; entryType?: string; value?: string };
			}> = [];
			try {
				const data = JSON.parse(response.body).data;
				const instructions =
					data.bookmark_timeline_v2?.timeline.instructions ??
					data.user.result.timeline.timeline.instructions;
				for (const instruction of instructions) {
					entries.push(...(instruction.entries ?? []));
				}
			} catch {
				timeline.ended = true;
			}
			const posts = entries.filter(
				(entry) => entry.content?.entryType !== "TimelineTimelineCursor",
			).length;
			const bottom = entries.find(
				(entry) => entry.content?.cursorType === "Bottom",
			)?.content?.value;
			this.posts += posts;
			timeline.cursor = bottom ?? "";
			if (response.status !== 200 || posts === 0 || !bottom) {
				timeline.ended = true;
			}
		}
		if (this.deferResponses)
			this.delayedResponses.push(() =>
				xhr.finish(response.status, response.body),
			);
		else xhr.finish(response.status, response.body);
	}
}

const FAST: XCollectOptions = { actionDelayMs: [0, 0], ownerHandleRetryMs: 0 };
const ALL = ["profile", "posts", "likes", "bookmarks"];

const POST_IDS = [
	"1890000000000000090",
	"1990000000000000105",
	"1990000000000000104",
	"1990000000000000103",
	"1990000000000000102",
	"1990000000000000202",
	"1990000000000000204",
];
const LIKE_IDS = [
	"1990000000000000301",
	"1980000000000000302",
	"1990000000000000303",
	"1970000000000000304",
	"1960000000000000305",
];
const BOOKMARK_IDS = ["1990000000000000401", "1950000000000000402"];

function harness(
	app: FakeWebApp,
	names: string[] = ALL,
	extra: {
		collectionMode?: "full_refresh" | "incremental";
		state?: Record<string, unknown>;
		timeRanges?: Record<string, { since?: string; until?: string }>;
	} = {},
) {
	const messages: EmittedMessage[] = [];
	const observe = watchConnectorRun();
	const records: Array<{ stream: string; data: RecordData }> = [];
	const ctx: XCollectContext = {
		collectionMode: extra.collectionMode,
		page: app.page,
		state: extra.state ?? {},
		requested: new Map(
			names.map((name) => [
				name,
				{
					name,
					...(extra.timeRanges?.[name]
						? { time_range: extra.timeRanges[name] }
						: {}),
				} as StreamScope,
			]),
		),
		emit: async (message: EmittedMessage) => {
			observe(message);
			messages.push(message);
		},
		emitRecord: async (stream: string, data: RecordData) => {
			const parsed = validateRecord(stream, data);
			assert.equal(parsed.ok, true, JSON.stringify(parsed));
			records.push({ stream, data });
		},
	};
	const ids = (stream: string) =>
		records.filter((r) => r.stream === stream).map((r) => r.data["id"]);
	const skips = () =>
		Object.fromEntries(
			messages
				.filter((m) => m.type === "SKIP_RESULT")
				.map((m) => [m.stream, (m as { reason?: string }).reason]),
		);
	/** How many posts each stream says it read before more is to come. */
	const moreToCome = () =>
		Object.fromEntries(
			messages.flatMap((m) =>
				m.type === "SKIP_RESULT" && m.continuation
					? [[m.stream, m.continuation.considered]]
					: [],
			),
		);
	const states = (): Record<string, unknown> =>
		Object.fromEntries(
			messages
				.filter((m) => m.type === "STATE")
				.map((m) => [m.stream, (m as { cursor?: unknown }).cursor]),
		);
	const lastProgress = () => {
		const last = messages.at(-1);
		return last?.type === "PROGRESS" ? last.message : undefined;
	};
	return {
		ctx,
		ids,
		lastProgress,
		messages,
		moreToCome,
		records,
		skips,
		states,
	};
}

async function captureDiagnostics(fn: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	setConnectorDiagnosticSink((line) => lines.push(line));
	try {
		await fn();
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	return lines;
}

const requestLog = (app: FakeWebApp) =>
	app.requests.map(({ operation, cursor }) =>
		cursor ? `${operation}@${cursor}` : operation,
	);

/**
 * A page whose evaluate runs `onScript` after any page script, so a test can
 * make one action (a drawer click) produce a response or a lost session that
 * the connector must check before it takes the next action.
 */
function hookedPage(
	app: FakeWebApp,
	onScript: (script: string) => void,
): XCollectContext["page"] {
	const base = app.page;
	const evaluate = base.evaluate as (...args: unknown[]) => Promise<unknown>;
	return {
		goto: base.goto,
		evaluate: (async (...args: unknown[]) => {
			const value = await evaluate(...args);
			onScript(String(args[0]));
			return value;
		}) as XCollectContext["page"]["evaluate"],
	};
}

/** The one layout report's first line and every control it named, in order. */
function layoutReport(lines: string[]): {
	controls: Array<Record<string, unknown>>;
	layout: Record<string, unknown>;
	lines: string[];
} {
	const reportLines = lines.filter((line) =>
		/^\[x_browser-diagnostic\] (?:layout|lc) /.test(line),
	);
	const firstLines = reportLines.filter((line) =>
		line.startsWith("[x_browser-diagnostic] layout "),
	);
	assert.equal(firstLines.length, 1, "exactly one layout report per run");
	const first = firstLines[0] ?? "";
	const controls = reportLines
		.filter((line) => line.startsWith("[x_browser-diagnostic] lc "))
		.map(
			(line) =>
				JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>,
		);
	return {
		controls,
		layout: JSON.parse(first.slice(first.indexOf("{"))),
		lines: reportLines,
	};
}

test("a first run reads the profile, posts, bookmarks and likes the app loads", async () => {
	const app = new FakeWebApp();
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));

	assert.deepEqual(app.gotos, [HOME_URL]);
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), POST_IDS);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), {});

	// Only the owner's own posts are saved from the threads the app loaded.
	const posts = h.records.filter((r) => r.stream === "posts");
	assert.ok(posts.every((r) => r.data["author_id"] === OWNER_ID));
	assert.deepEqual(
		posts.map((r) => r.data["kind"]),
		["post", "post", "post", "quote", "post", "reply", "reply"],
	);
	// A liked post carries who wrote it and what it says.
	const like = h.records.find((r) => r.stream === "likes")?.data;
	assert.equal(like?.["author_handle"], "example_writer");
	assert.equal(like?.["author_name"], "Example Writer");
	assert.equal(like?.["text"], "Synthetic liked post one.");

	// It followed the app's own links, in order, and nothing else.
	assert.deepEqual(app.clicks, [
		`/${HANDLE}`,
		`/${HANDLE}/with_replies`,
		"/i/history",
		"/i/history/likes",
	]);
	assert.deepEqual(app.historyPushes, []);
	// Every request is the app's own. The home timeline loaded before the
	// observer existed; each list was read to a page of cursors only.
	assert.deepEqual(requestLog(app), [
		"HomeTimeline",
		"UserByScreenName",
		"UserOriginalsTimeline",
		"UserOriginalsTimeline@synthetic-originals-bottom-1",
		"UserRepliesTimeline",
		"UserRepliesTimeline@synthetic-replies-bottom-1",
		"Bookmarks",
		"Bookmarks@synthetic-bookmarks-bottom-1",
		"Likes",
		"Likes@synthetic-likes-bottom-1",
		"Likes@synthetic-likes-bottom-2",
	]);
	assert.equal(app.scrolls, 5);

	// STATE holds ids only, split by view for posts: the newest of each list.
	assert.deepEqual(h.states(), {
		posts: {
			head_ids: [
				"1990000000000000105",
				"1990000000000000104",
				"1990000000000000103",
				"1990000000000000102",
				"1890000000000000090",
			],
			reply_head_ids: ["1990000000000000204", "1990000000000000202"],
			requested_since: null,
			requested_until: null,
			owner_id: OWNER_ID,
			history: {
				originals: {
					resume_after_id: "1990000000000000102",
					complete: true,
				},
				replies: {
					// The last post this walk collected, in the page's own order:
					// the reply thread's module lists 202 then 204.
					resume_after_id: "1990000000000000204",
					complete: true,
				},
			},
		},
		bookmarks: {
			head_ids: BOOKMARK_IDS,
			requested_since: null,
			requested_until: null,
			owner_id: OWNER_ID,
			history: {
				bookmarks: {
					resume_after_id: BOOKMARK_IDS.at(-1),
					complete: true,
				},
			},
		},
		likes: {
			head_ids: LIKE_IDS,
			requested_since: null,
			requested_until: null,
			owner_id: OWNER_ID,
			history: {
				likes: { resume_after_id: LIKE_IDS.at(-1), complete: true },
			},
		},
	});
	assertUserFacingProgress(h.messages);
	assert.equal(h.lastProgress(), "Finished reading X: 14 saved");

	const coverage = lines
		.filter((line) => line.startsWith("[x_browser-diagnostic] coverage "))
		.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
	assert.deepEqual(
		coverage.map((c) => [c.s, c.st, c.e]),
		[
			["profile", "complete", undefined],
			["posts", "complete", "end,end"],
			["bookmarks", "complete", "end"],
			["likes", "complete", "end"],
		],
	);
	// The counters ride a second short line so every line fits the phone host.
	const counts = lines
		.filter((line) =>
			line.startsWith("[x_browser-diagnostic] coverage_counts "),
		)
		.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
	assert.equal(counts.length, coverage.length - 1);
	assert.equal(
		counts.reduce((sum, c) => sum + Number(c.k), 0),
		14,
	);
	const countKeys = ["p", "n", "k", "o", "u", "x"];
	assert.ok(
		counts.every((c) => countKeys.every((key) => typeof c[key] === "number")),
	);
	// 6 + 5 on the profile, 2 bookmarks, 5 likes: what the run cost.
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"ps":18/);
	// Every diagnostic the run writes fits the phone host's line budget.
	for (const line of lines) {
		assert.ok(
			line.length <= DIAGNOSTIC_LINE_MAX_CHARS,
			`${line.length} chars: ${line}`,
		);
	}
	// Diagnostics carry counts, never ids, handles or text.
	assert.ok(
		!lines.some((line) => /sample_owner|19\d{17}|Synthetic/.test(line)),
	);
});

test("a page already on the home timeline is not loaded again", async () => {
	const app = new FakeWebApp({ startUrl: HOME_URL });
	const h = harness(app, ["bookmarks"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(app.gotos, []);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	// Only bookmarks was asked for, so the profile was never opened.
	assert.deepEqual(app.clicks, ["/i/history"]);
});

test("a later run stops post lists at the first match and action lists after bounded overlap", async () => {
	const first = new FakeWebApp();
	const h1 = harness(first);
	await collectXBrowser(h1.ctx, FAST);

	const app = new FakeWebApp();
	const h = harness(app, ALL, { state: h1.states() });
	await collectXBrowser(h.ctx, FAST);
	// The profile is current state, read again; nothing else is new.
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), []);
	assert.deepEqual(h.ids("bookmarks"), []);
	assert.deepEqual(h.ids("likes"), []);
	assert.deepEqual(h.skips(), {});
	// Post lists still use one response. Action lists each need exactly one extra page.
	assert.deepEqual(requestLog(app), [
		"HomeTimeline",
		"UserByScreenName",
		"UserOriginalsTimeline",
		"UserRepliesTimeline",
		"Bookmarks",
		"Bookmarks@synthetic-bookmarks-bottom-1",
		"Likes",
		"Likes@synthetic-likes-bottom-1",
	]);
	assert.equal(app.scrolls, 2);
	assert.deepEqual(h.states(), h1.states());
});

test("a later run saves only what is newer, past a known pinned post", async () => {
	const first = new FakeWebApp();
	const h1 = harness(first);
	await collectXBrowser(h1.ctx, FAST);

	// One new like at the top of the list.
	const pages = fixturePages();
	const likes = JSON.parse(pages["Likes"]?.[""] ?? "");
	const entries =
		likes.data.user.result.timeline.timeline.instructions[0].entries;
	const added = structuredClone(entries[0]);
	added.entryId = "tweet-1990000000000000999";
	added.sortIndex = "2000000000000000999";
	added.content.itemContent.tweet_results.result.rest_id =
		"1990000000000000999";
	added.content.itemContent.tweet_results.result.legacy.id_str =
		"1990000000000000999";
	entries.unshift(added);
	(pages["Likes"] as Record<string, string>)[""] = JSON.stringify(likes);
	// One new post below the pinned post, which is already collected.
	const originals = JSON.parse(pages["UserOriginalsTimeline"]?.[""] ?? "");
	const postEntries =
		originals.data.user.result.timeline.timeline.instructions[2].entries;
	const newPost = structuredClone(postEntries[0]);
	newPost.entryId = "tweet-1990000000000000888";
	newPost.content.itemContent.tweet_results.result.rest_id =
		"1990000000000000888";
	newPost.content.itemContent.tweet_results.result.legacy.id_str =
		"1990000000000000888";
	postEntries.unshift(newPost);
	(pages["UserOriginalsTimeline"] as Record<string, string>)[""] =
		JSON.stringify(originals);

	const app = new FakeWebApp({ pages });
	const h = harness(app, ALL, { state: h1.states() });
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("posts"), ["1990000000000000888"]);
	assert.deepEqual(h.ids("likes"), ["1990000000000000999"]);
	assert.deepEqual(h.ids("bookmarks"), []);
	assert.equal(app.scrolls, 2); // One extra page per action-ordered view.
	const states = h.states() as Record<string, { head_ids: string[] }>;
	assert.equal(states["likes"]?.head_ids[0], "1990000000000000999");
	assert.deepEqual(states["likes"]?.head_ids.slice(1), LIKE_IDS);
	assert.equal(states["posts"]?.head_ids[0], "1990000000000000888");
});

test("a new reply after a known post in the same module is still read", async () => {
	const pages = fixturePages();
	const replies = JSON.parse(pages["UserRepliesTimeline"]?.[""] ?? "");
	const entries =
		replies.data.user.result.timeline.timeline.instructions[0].entries;
	const module = entries.find(
		(entry: { content?: { entryType?: string } }) =>
			entry.content?.entryType === "TimelineTimelineModule",
	);
	assert.ok(module);
	// The module's first post is the owner's too, already collected; the
	// reply under it is new.
	const parent = module.content.items[0].item.itemContent.tweet_results.result;
	parent.legacy.user_id_str = OWNER_ID;
	parent.core.user_results.result.rest_id = OWNER_ID;
	parent.core.user_results.result.core.screen_name = HANDLE;
	(pages["UserRepliesTimeline"] as Record<string, string>)[""] =
		JSON.stringify(replies);

	const app = new FakeWebApp({ pages });
	const h = harness(app, ["posts"], {
		state: {
			posts: {
				head_ids: ["1990000000000000201"],
				owner_id: OWNER_ID,
				requested_since: null,
				history: {
					originals: { complete: true },
					replies: { complete: true },
				},
			},
		},
	});
	await collectXBrowser(h.ctx, FAST);
	assert.ok(h.ids("posts").includes("1990000000000000202"));
});

test("a range walk skips an out-of-range module parent and keeps its newer reply", async () => {
	const pages = fixturePages();
	const replies = JSON.parse(pages["UserRepliesTimeline"]?.[""] ?? "");
	const entries =
		replies.data.user.result.timeline.timeline.instructions[0].entries;
	const module = entries.find(
		(entry: { content?: { entryType?: string } }) =>
			entry.content?.entryType === "TimelineTimelineModule",
	);
	assert.ok(module);
	// Both module posts are the owner's: an old parent and a newer reply.
	const parent = module.content.items[0].item.itemContent.tweet_results.result;
	const reply = module.content.items[1].item.itemContent.tweet_results.result;
	parent.legacy.user_id_str = OWNER_ID;
	parent.core.user_results.result.rest_id = OWNER_ID;
	parent.core.user_results.result.core.screen_name = HANDLE;
	parent.legacy.created_at = "Mon Sep 28 12:00:00 +0000 2026";
	reply.legacy.user_id_str = OWNER_ID;
	reply.core.user_results.result.rest_id = OWNER_ID;
	reply.core.user_results.result.core.screen_name = HANDLE;
	reply.legacy.created_at = "Fri Oct 02 12:00:00 +0000 2026";
	(pages["UserRepliesTimeline"] as Record<string, string>)[""] =
		JSON.stringify(replies);

	const app = new FakeWebApp({ pages });
	const h = harness(app, ["posts"], {
		timeRanges: { posts: { since: "2026-10-01T00:00:00Z" } },
	});
	await collectXBrowser(h.ctx, FAST);
	// The newer reply is in range even though the module's older parent is not.
	assert.ok(h.ids("posts").includes("1990000000000000202"));
	assert.ok(!h.ids("posts").includes("1990000000000000201"));
	// The walk finished rather than stopping at the old parent.
	assert.deepEqual(h.skips(), {});
	assert.ok(h.states()["posts"]);
});

test("a run of replies does not evict the originals checkpoint", async () => {
	const pages = fixturePages();
	const replyIds = Array.from(
		{ length: 51 },
		(_, index) => `2000000000000000${String(100 + index).padStart(3, "0")}`,
	);
	(pages["UserRepliesTimeline"] as Record<string, string>)[""] =
		ownerRepliesPage(replyIds);

	const first = new FakeWebApp({ pages });
	const h1 = harness(first, ["posts"]);
	await collectXBrowser(h1.ctx, FAST);
	const cursor = h1.states()["posts"] as {
		head_ids: string[];
		reply_head_ids: string[];
	};
	// The originals checkpoint survives even though the replies filled theirs.
	assert.deepEqual(cursor.head_ids, [
		"1990000000000000105",
		"1990000000000000104",
		"1990000000000000103",
		"1990000000000000102",
		"1890000000000000090",
	]);
	assert.equal(cursor.reply_head_ids.length, 50);

	// An unchanged second run re-collects no originals. One reply falls off the
	// 50-id reply head by design; the originals head holds all five.
	const second = new FakeWebApp({ pages });
	const h2 = harness(second, ["posts"], { state: h1.states() });
	await collectXBrowser(h2.ctx, FAST);
	const originals = [
		"1990000000000000105",
		"1990000000000000104",
		"1990000000000000103",
		"1990000000000000102",
		"1890000000000000090",
	];
	assert.deepEqual(
		h2
			.ids("posts")
			.filter(
				(id): id is string => typeof id === "string" && originals.includes(id),
			),
		[],
	);
});

test("a full refresh reads to the end whatever is already collected", async () => {
	const first = new FakeWebApp();
	const h1 = harness(first);
	await collectXBrowser(h1.ctx, FAST);
	const app = new FakeWebApp();
	const h = harness(app, ALL, {
		state: h1.states(),
		collectionMode: "full_refresh",
	});
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("posts"), POST_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
});

test("HTTP 500 in the posts view keeps the profile and independent History streams", async () => {
	const app = new FakeWebApp({
		respond: ({ operation, cursor }) =>
			operation === "UserOriginalsTimeline" && cursor === ""
				? { status: 500, body: "synthetic upstream failure" }
				: undefined,
	});
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), { posts: "collection_interrupted" });
	// The posts list saved replies before the originals view failed, so its
	// STATE is kept, with the failed view still marked incomplete.
	assert.deepEqual(Object.keys(h.states()).sort(), [
		"bookmarks",
		"likes",
		"posts",
	]);
	const postsHistory = (
		h.states()["posts"] as {
			history: Record<string, { complete: boolean }>;
		}
	).history;
	assert.equal(postsHistory["originals"]?.complete, false);
	assert.equal(postsHistory["replies"]?.complete, true);
	const skip = h.messages.find(
		(m) => m.type === "SKIP_RESULT" && m.stream === "posts",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.deepEqual(skip?.recovery_hint, {
		action: "manual_action_required",
		retryable: true,
	});
});

test("HTTP 500 reading profile does not fail the separate posts timeline", async () => {
	const app = new FakeWebApp({
		respond: ({ operation }) =>
			operation === "UserByScreenName"
				? { status: 500, body: "synthetic upstream failure" }
				: undefined,
	});
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("profile"), []);
	assert.equal(h.ids("posts").length, POST_IDS.length);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), { profile: "collection_interrupted" });
	assert.deepEqual(Object.keys(h.states()).sort(), [
		"bookmarks",
		"likes",
		"posts",
	]);
});

test("HTTP 429 stops the whole run at once and keeps what was read", async () => {
	const app = new FakeWebApp({
		respond: ({ operation, cursor }) =>
			operation === "UserRepliesTimeline" && cursor === ""
				? { status: 429, body: fixture("error-body.json") }
				: undefined,
	});
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	// The profile and the posts tab were read before X refused.
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), POST_IDS.slice(0, 5));
	assert.deepEqual(h.ids("bookmarks"), []);
	assert.deepEqual(h.ids("likes"), []);
	assert.deepEqual(h.skips(), {
		posts: "source_rate_limited",
		bookmarks: "run_stopped_early",
		likes: "run_stopped_early",
	});
	// Nothing was done on the page after the refusal: no retry, no scroll,
	// no further view.
	assert.equal(requestLog(app).at(-1), "UserRepliesTimeline");
	assert.deepEqual(app.clicks, [`/${HANDLE}`, `/${HANDLE}/with_replies`]);
	assert.equal(app.scrolls, 1);
	// No stream that fell short moves its cursor.
	assert.deepEqual(h.states(), {});
	const skip = h.messages.find(
		(m) => m.type === "SKIP_RESULT" && m.stream === "posts",
	) as { message?: string; recovery_hint?: { retryable?: boolean } };
	assert.match(skip.message ?? "", /HTTP 429/);
	assert.equal(skip.recovery_hint?.retryable, false);
	assertUserFacingProgress(h.messages);
	assert.equal(h.lastProgress(), "Stopped reading X early: 5 saved");
});

test("a rate limit part way down a list keeps the pages before it", async () => {
	const app = new FakeWebApp({
		respond: ({ operation, cursor }) =>
			operation === "Likes" && cursor === "synthetic-likes-bottom-1"
				? { status: 429, body: "Rate limit exceeded" }
				: undefined,
	});
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), LIKE_IDS.slice(0, 3));
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.skips(), { likes: "source_rate_limited" });
	// Streams read in full before the stop keep their cursors; likes does not.
	assert.deepEqual(Object.keys(h.states()).sort(), ["bookmarks", "posts"]);
	assert.equal(requestLog(app).at(-1), "Likes@synthetic-likes-bottom-1");
});

test("an unexpected operation returning HTTP 503 still stops the run", async () => {
	const blocked = new FakeWebApp({
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? { status: 503, body: "Service Unavailable" }
				: undefined,
	});
	blocked.onRequest = ({ operation }) => {
		if (operation === "UserByScreenName")
			blocked.request("HomeTimeline", { count: 20 });
	};
	const h = harness(blocked);
	await collectXBrowser(h.ctx, FAST);
	// The profile had arrived behind the refusal. Nothing more was asked.
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.equal(h.skips()["posts"], "collection_interrupted");
	assert.equal(h.skips()["likes"], "run_stopped_early");
	assert.deepEqual(blocked.clicks, [`/${HANDLE}`]);
});

test("an error body without data stops the run", async () => {
	const app = new FakeWebApp({
		respond: ({ operation }) =>
			operation === "Bookmarks"
				? { status: 200, body: fixture("error-body.json") }
				: undefined,
	});
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("posts"), POST_IDS);
	assert.deepEqual(h.skips(), {
		bookmarks: "collection_interrupted",
		likes: "run_stopped_early",
	});
	assert.deepEqual(app.clicks.at(-1), "/i/history");
	assert.equal(requestLog(app).at(-1), "Bookmarks");
});

test("an HTTP 200 refusal for a timeline the view did not ask for stops the run", async () => {
	const app = new FakeWebApp({
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? {
						status: 200,
						body: '{"errors":[{"code":88,"message":"Synthetic: rate limit exceeded."}]}',
					}
				: undefined,
	});
	// The app loads its home timeline again while opening the profile.
	app.onRequest = ({ operation }) => {
		if (operation === "UserByScreenName") {
			app.request("HomeTimeline", { count: 20 });
		}
	};
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	// The profile had arrived behind the refusal. Nothing more was asked.
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), []);
	assert.deepEqual(h.skips(), {
		posts: "collection_interrupted",
		bookmarks: "run_stopped_early",
		likes: "run_stopped_early",
	});
});

test("a first posts refusal keeps the owner profile already buffered behind it", async () => {
	const app = new FakeWebApp({
		respond: ({ operation, cursor }) =>
			operation === "UserOriginalsTimeline" && cursor === ""
				? { status: 403, body: fixture("error-body.json") }
				: undefined,
	});
	// FakeWebApp answers the nested request before it finishes the outer profile response.
	app.onRequest = ({ operation }) => {
		if (operation === "UserByScreenName") {
			app.request("UserOriginalsTimeline", { userId: OWNER_ID, count: 20 });
		}
	};
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), []);
	assert.equal(h.skips().posts, "collection_interrupted");
	assert.equal(h.states().posts, undefined);
	assert.ok(!app.clicks.includes("/i/history"));
	assert.ok(!requestLog(app).some((request) => /^(?:Bookmarks|Likes)/u.test(request)));
});

for (const signsOut of [false, true]) {
	test(`after a refusal the search for a buffered profile ends when the page ${signsOut ? "signs out" : "keeps answering"}`, async () => {
		const app = new FakeWebApp({
			respond: ({ operation, cursor }) => {
				if (operation === "UserOriginalsTimeline" && cursor === "") {
					return { status: 403, body: fixture("error-body.json") };
				}
				// A profile that cannot be read never satisfies the search.
				return operation === "UserByScreenName" && !signsOut
					? { status: 200, body: "not json" }
					: undefined;
			},
		});
		let refused = false;
		app.onRequest = ({ operation }) => {
			if (operation === "UserByScreenName") {
				app.request("UserOriginalsTimeline", { userId: OWNER_ID, count: 20 });
				refused = true;
				if (signsOut) {
					app.signOut();
				}
			}
		};
		let readsAfterRefusal = 0;
		const page = app.page;
		const evaluate = page.evaluate.bind(page) as (...args: unknown[]) => Promise<unknown>;
		const h = harness(app);
		const ctx = {
			...h.ctx,
			page: {
				...page,
				evaluate: (async (...args: unknown[]) => {
					if (refused && readsAfterRefusal < 50) {
						readsAfterRefusal += 1;
						app.request("Likes", { userId: OWNER_ID, count: 20 });
					}
					return evaluate(...args);
				}) as XCollectContext["page"]["evaluate"],
			},
		} as XCollectContext;
		await collectXBrowser(ctx, FAST);
		assert.deepEqual(h.ids("profile"), []);
		assert.equal(h.states().posts, undefined);
		assert.ok(readsAfterRefusal < 6, `${readsAfterRefusal} page reads after the refusal`);
	});
}

test("a refusal while opening a view stops the run before the next link", async () => {
	const app = new FakeWebApp({
		respond: ({ operation, cursor }) =>
			operation === "Bookmarks" && cursor === ""
				? { status: 429, body: fixture("error-body.json") }
				: undefined,
	});
	const h = harness(app, ["likes"]);
	await collectXBrowser(h.ctx, FAST);
	// History's Bookmarks was refused, so the Likes tab was never opened.
	assert.deepEqual(h.ids("likes"), []);
	assert.deepEqual(h.skips(), { likes: "source_rate_limited" });
	assert.deepEqual(app.clicks, ["/i/history"]);
	assert.ok(!requestLog(app).includes("Likes"));
});

test("a refusal the drawer click triggered stops the run before the profile link", async () => {
	const app = new FakeWebApp({
		drawer: true,
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? { status: 429, body: "Rate limit exceeded" }
				: undefined,
		sidebar: false,
	});
	const h = harness(app);
	h.ctx.page = hookedPage(app, (script) => {
		if (script.includes("DashButton_ProfileIcon_Link")) {
			app.request("HomeTimeline", { count: 20 });
		}
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	// The drawer click loaded a refused timeline; the profile link was never
	// followed and no view was opened.
	assert.deepEqual(app.clicks, []);
	assert.ok(!requestLog(app).includes("UserByScreenName"));
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"stop":"source_rate_limited"/);
});

test("a refusal buffered while the handle is read stops the run before the wide profile link", async () => {
	const app = new FakeWebApp({
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? { status: 429, body: "Rate limit exceeded" }
				: undefined,
	});
	const h = harness(app);
	h.ctx.page = hookedPage(app, (script) => {
		// The handle lookup is a pure read; a refusal can land while it runs.
		if (script.includes("drawer_following")) {
			app.request("HomeTimeline", { count: 20 });
		}
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	// The profile link is an action: the buffered refusal is checked first.
	assert.deepEqual(app.clicks, []);
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"stop":"source_rate_limited"/);
});

test("a refusal buffered while the handle is read stops the run before the drawer click", async () => {
	const app = new FakeWebApp({
		drawer: true,
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? { status: 429, body: "Rate limit exceeded" }
				: undefined,
		sidebar: false,
	});
	const h = harness(app);
	h.ctx.page = hookedPage(app, (script) => {
		if (script.includes("drawer_following")) {
			app.request("HomeTimeline", { count: 20 });
		}
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	// Opening the drawer is an action: it too waits for the buffered refusal.
	assert.equal(app.drawerClicks, 0);
	assert.deepEqual(app.clicks, []);
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"stop":"source_rate_limited"/);
});

test("a sign-out during the drawer click stops the run before the route fallback", async () => {
	const app = new FakeWebApp({ drawer: true, sidebar: false });
	const h = harness(app);
	h.ctx.page = hookedPage(app, (script) => {
		if (script.includes("DashButton_ProfileIcon_Link")) {
			app.signOut();
		}
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	// No link was followed and the route fallback was never reached.
	assert.deepEqual(app.clicks, []);
	assert.deepEqual(app.historyPushes, []);
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"stop":"sign_in_required"/);
});

test("bookmarks that arrive after a change of account are not saved", async () => {
	const app = new FakeWebApp();
	app.onRequest = ({ operation }) => {
		if (operation === "Bookmarks") {
			app.switchAccount();
		}
	};
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("bookmarks"), []);
	assert.deepEqual(h.skips(), {
		bookmarks: "sign_in_required",
		likes: "run_stopped_early",
	});
	assert.deepEqual(Object.keys(h.states()), ["posts"]);
});

test("losing the twid cookie mid-run stops the run as sign-in required", async () => {
	const app = new FakeWebApp();
	app.onRequest = ({ operation }) => {
		if (operation === "Bookmarks") {
			app.signOut();
		}
	};
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	// The bookmarks page the app had already loaded is kept.
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.skips(), {
		bookmarks: "sign_in_required",
		likes: "run_stopped_early",
	});
	assert.deepEqual(Object.keys(h.states()), ["posts"]);
	assert.equal(requestLog(app).at(-1), "Bookmarks");
});

test("a stop during the read that reaches a stream's cap still marks it partial", async () => {
	const app = new FakeWebApp();
	app.onRequest = ({ operation }) => {
		if (operation === "Bookmarks") {
			app.signOut();
		}
	};
	const h = harness(app, ["bookmarks"]);
	await collectXBrowser(h.ctx, { ...FAST, viewPostCaps: { bookmarks: 1 } });
	// The cap page the app sent before the stop is kept...
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	// ...but the stream overlapped the stop, so it is partial and keeps its
	// previous cursor instead of moving past what the stop cut short.
	assert.deepEqual(h.skips(), { bookmarks: "sign_in_required" });
	assert.deepEqual(h.states(), {});
});

test("a rate limit during the read that reaches a cap still marks the stream partial", async () => {
	const app = new FakeWebApp({
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? { status: 429, body: "Rate limit exceeded" }
				: undefined,
	});
	app.onRequest = ({ operation }) => {
		if (operation === "Bookmarks") {
			queueMicrotask(() => app.request("HomeTimeline", { count: 20 }));
		}
	};
	const h = harness(app, ["bookmarks"]);
	await collectXBrowser(h.ctx, { ...FAST, viewPostCaps: { bookmarks: 1 } });
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.skips(), { bookmarks: "source_rate_limited" });
	assert.deepEqual(h.states(), {});
});

test("a redirect to the sign-in flow mid-run stops the run as sign-in required", async () => {
	const app = new FakeWebApp();
	app.onRequest = ({ operation, cursor }) => {
		if (operation === "Likes" && cursor !== "") {
			app.sendToSignIn();
		}
	};
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.skips(), { likes: "sign_in_required" });
	assert.equal(requestLog(app).at(-1), "Likes@synthetic-likes-bottom-1");
});

test("a signed-out session reads nothing and says sign-in is needed", async () => {
	const app = new FakeWebApp({ signedIn: false });
	const h = harness(app);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.records, []);
	assert.deepEqual(h.skips(), {
		profile: "sign_in_required",
		posts: "sign_in_required",
		bookmarks: "sign_in_required",
		likes: "sign_in_required",
	});
	assert.deepEqual(app.gotos, [HOME_URL]);
	assert.deepEqual(app.clicks, []);
	assert.deepEqual(app.requests, []);
});

test("another account's timeline in the buffer is never read as the owner's", async () => {
	const app = new FakeWebApp();
	// The app answers the owner's Likes request as usual, but claims the
	// request was for someone else's timeline.
	const h = harness(app, ["likes"]);
	const original = app.page;
	const evaluateOriginal = original.evaluate as (
		...args: unknown[]
	) => Promise<unknown>;
	const rewritten: XCollectContext["page"] = {
		goto: original.goto,
		evaluate: (async (...args: unknown[]) => {
			const value = (await evaluateOriginal(...args)) as {
				entries?: Array<{ operation: string; variables: string }>;
			} | null;
			for (const entry of value?.entries ?? []) {
				if (entry.operation === "Likes") {
					entry.variables = '{"userId":"1900000000000000002"}';
				}
			}
			return value;
		}) as XCollectContext["page"]["evaluate"],
	};
	h.ctx.page = rewritten;
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), []);
	assert.deepEqual(h.skips(), { likes: "source_unreadable" });
});

test("narrow layout: a link named Profile gives the handle, and the history fallback opens History", async () => {
	const app = new FakeWebApp({ sidebar: false, profileLink: true });
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), POST_IDS);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), {});
	// The tabs are in the page body on any layout; the sidebar links are not.
	assert.deepEqual(app.historyPushes, ["/i/history"]);
	assert.deepEqual(app.clicks, [
		`/${HANDLE}`,
		`/${HANDLE}/with_replies`,
		"/i/history/likes",
	]);
	assert.ok(
		lines.some((line) => line.includes('"via":"profile_label"')),
		"the handle came from the link named Profile",
	);
});

test("phone layout: the avatar drawer gives the handle, and later views reopen it", async () => {
	const app = new FakeWebApp({ sidebar: false, drawer: true });
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), POST_IDS);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), {});
	// Every view was opened by the app's own link, never by a built URL.
	assert.deepEqual(app.historyPushes, []);
	assert.deepEqual(app.clicks, [
		`/${HANDLE}`,
		`/${HANDLE}/with_replies`,
		"/i/history",
		"/i/history/likes",
	]);
	// The handle came from the drawer's own following link, not from a
	// labelled anchor; the drawer's links have neither test id nor name.
	assert.ok(
		lines.some((line) => line.includes('"via":"drawer_following"')),
		"the handle came from the drawer's following link",
	);
	// The drawer was opened for the handle and again for History, never a
	// third time: the profile step followed the link already in the drawer.
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"nav":"[^"]*drawer:2/);
	assert.doesNotMatch(run ?? "", /already_open/);
	assert.ok(!lines.some((line) => /sample_owner|19\d{17}/.test(line)));
});

test("wide layout with no Profile entry: the account switcher's avatar gives the handle", async () => {
	const app = new FakeWebApp({ sidebar: false, accountSwitcher: true });
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(h.ids("posts"), POST_IDS);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), {});
	// No link to the profile or History: both are opened by the history
	// fallback, and the tabs inside them by the app's own links.
	assert.deepEqual(app.historyPushes, [`/${HANDLE}`, "/i/history"]);
	assert.deepEqual(app.clicks, [`/${HANDLE}/with_replies`, "/i/history/likes"]);
	assert.ok(
		lines.some((line) => line.includes('"via":"account_switcher"')),
		"the handle came from the account switcher",
	);
	assert.ok(!lines.some((line) => /sample_owner|19\d{17}/.test(line)));
});

test("no profile link: history still completes and the layout is reported once", async () => {
	const app = new FakeWebApp({ sidebar: false });
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.ids("profile"), []);
	assert.deepEqual(h.ids("posts"), []);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), {
		profile: "source_unreadable",
		posts: "source_unreadable",
	});
	const skip = h.messages.find((m) => m.type === "SKIP_RESULT") as {
		message?: string;
	};
	assert.match(skip.message ?? "", /did not show a link to your profile/);
	assert.equal(
		app.clicks.some((path) => path.includes(HANDLE)),
		false,
	);
	assert.equal(
		app.historyPushes.some((path) => path.includes(HANDLE)),
		false,
	);
	assert.deepEqual(Object.keys(h.states()).sort(), ["bookmarks", "likes"]);

	// One report names the viewport, the route and the controls across a
	// `layout` line and its `lc` lines, with the account handle and the
	// numeric id replaced by placeholders.
	const report = layoutReport(lines);
	const { layout, controls } = report;
	assert.equal(typeof layout.width, "number");
	assert.equal(typeof layout.height, "number");
	// The route is the run's own location, handle-free.
	assert.equal(layout.path, "/home");
	// The run offered the drawer control, but this layout has none.
	assert.equal(layout.drawer, "no_control");
	assert.equal(layout.controls, controls.length);
	assert.equal(layout.parts, controls.length);
	assert.ok(controls.length <= LAYOUT_CONTROL_CAP);
	// Every line, the first included, fits the mobile host's budget.
	for (const line of report.lines) {
		assert.ok(
			line.length <= DIAGNOSTIC_LINE_MAX_CHARS,
			`line is ${line.length} chars`,
		);
	}
	const text = report.lines.join("\n");
	assert.doesNotMatch(text, /sample_owner|1900000000000000001/);
	assert.match(text, /:handle/);
	assert.match(text, /:id/);

	// Dialog controls come first: the open drawer is what the run needs.
	const dialog = controls.find((control) => control["id"] === "app-bar-back");
	assert.equal(dialog?.["s"], "d");
	assert.equal(controls[0]?.["id"], "app-bar-back");
	// The running index and total are on every control line.
	assert.deepEqual(
		controls.map((control) => control["i"]),
		controls.map((_control, index) => index + 1),
	);
	assert.ok(controls.every((control) => control["n"] === controls.length));

	// The accessible name that holds the handle is masked, then clipped to fit.
	const account = controls.find(
		(control) => control["id"] === "DashButton_ProfileIcon_Link",
	);
	assert.ok(account);
	assert.equal(account["x"], "true");
	// A page control carries no `s`.
	assert.ok(!("s" in account));
	const ariaLabel = String(account["al"]);
	assert.ok(ariaLabel.length <= 40);
	assert.doesNotMatch(ariaLabel, /sample_owner/);

	// A control with a null field leaves that field out entirely.
	const explore = controls.find((control) => control["al"] === "Explore");
	assert.ok(explore);
	assert.ok(!("id" in explore));
	assert.ok(!("r" in explore));
});

test("a navigation failure names the view, not the owner's handle", async () => {
	const app = new FakeWebApp();
	const h = harness(app);
	const base = app.page;
	const evaluate = base.evaluate as (...args: unknown[]) => Promise<unknown>;
	// No link and no route fallback ever moves: the view cannot be opened.
	const page: XCollectContext["page"] = {
		goto: base.goto,
		evaluate: (async (...args: unknown[]) => {
			if (String(args[0]).includes("PopStateEvent")) {
				return { via: "none" };
			}
			return evaluate(...args);
		}) as XCollectContext["page"]["evaluate"],
	};
	h.ctx.page = page;
	await collectXBrowser(h.ctx, FAST);
	const skip = h.messages.find(
		(message) => message.type === "SKIP_RESULT" && message.stream === "posts",
	) as { message?: string };
	assert.ok(skip);
	assert.doesNotMatch(skip.message ?? "", /sample_owner/);
	assert.match(skip.message ?? "", /your posts/);
});

test("a drawer click that opens nothing is recorded in the layout line", async () => {
	const app = new FakeWebApp({
		drawer: true,
		drawerOpens: false,
		sidebar: false,
	});
	const h = harness(app, ["profile", "posts"]);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.records, []);
	assert.deepEqual(h.skips(), {
		profile: "source_unreadable",
		posts: "source_unreadable",
	});
	const line = lines.find((entry) =>
		entry.startsWith("[x_browser-diagnostic] layout "),
	);
	assert.ok(line);
	const layout = JSON.parse((line ?? "").slice((line ?? "").indexOf("{")));
	assert.equal(layout.drawer, "clicked");
	// The run did click the app's own drawer control, once.
	const run = lines.find((entry) =>
		entry.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"nav":"[^"]*drawer:1/);
});

/** 60 synthetic controls: a 40-char label and a path of handle-shaped parts. */
function syntheticControls(segments: number): SyntheticLayoutControl[] {
	return Array.from({ length: LAYOUT_CONTROL_CAP }, (_, index) => ({
		ariaLabel: `control ${index}`.padEnd(40, "x"),
		href: `${ORIGIN}/${Array.from(
			{ length: segments },
			(_, part) => `handle${index}_${part}`,
		).join("/")}`,
	}));
}

test("60 controls become one line each, in order, and every line fits", async () => {
	const app = new FakeWebApp({
		layoutControls: syntheticControls(6),
		sidebar: false,
	});
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const report = layoutReport(lines);
	assert.equal(report.layout.controls, LAYOUT_CONTROL_CAP);
	assert.equal(report.controls.length, LAYOUT_CONTROL_CAP);
	assert.equal(report.layout.parts, LAYOUT_CONTROL_CAP);
	assert.ok(!("omitted" in report.layout));
	// One line per control, in the order the page offered them.
	assert.deepEqual(
		report.controls.map((control) => control["i"]),
		Array.from({ length: LAYOUT_CONTROL_CAP }, (_, index) => index + 1),
	);
	assert.deepEqual(
		report.controls.map((control) => control["n"]),
		Array.from({ length: LAYOUT_CONTROL_CAP }, () => LAYOUT_CONTROL_CAP),
	);
	// Any name outside the fixed navigation labels is masked to "*", and the
	// 6-segment path still fits, so no line is cut.
	const expectedPath = `/${Array.from({ length: 6 }, () => ":handle").join("/")}`;
	assert.deepEqual(
		report.controls.map((control) => control["al"]),
		Array.from({ length: LAYOUT_CONTROL_CAP }, () => "*"),
	);
	for (const control of report.controls) {
		assert.ok(!("cut" in control));
		assert.equal(control["p"], expectedPath);
	}
	// Every line, the first included, fits the mobile host's budget.
	for (const line of report.lines) {
		assert.ok(
			line.length <= DIAGNOSTIC_LINE_MAX_CHARS,
			`line is ${line.length} chars`,
		);
		assert.ok(!line.endsWith("…"), "no line is truncated");
	}
	// A control's null fields are left out of the flat form.
	for (const control of report.controls) {
		assert.ok(!("id" in control));
		assert.ok(!("r" in control));
		assert.ok(!("x" in control));
		assert.ok(!("s" in control));
	}
});

test("a very long path is shortened after the label, and the line marked cut", async () => {
	const app = new FakeWebApp({
		layoutControls: syntheticControls(60),
		sidebar: false,
	});
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const report = layoutReport(lines);
	assert.equal(report.controls.length, LAYOUT_CONTROL_CAP);
	for (const control of report.controls) {
		assert.equal(control["cut"], 1);
		assert.equal(String(control["al"]).length, 1);
		assert.equal(String(control["p"]).length, 12);
	}
	for (const line of report.lines) {
		assert.ok(line.length <= DIAGNOSTIC_LINE_MAX_CHARS);
	}
});

test("a control whose minimal line cannot fit is counted as omitted", async () => {
	const controls = syntheticControls(6);
	const long = controls[30];
	assert.ok(long);
	// Allowlisted values can still be long enough that no line fits, so the
	// omission path stays reachable without a page-controlled field.
	long.ariaLabel = "Settings and privacy";
	long.expanded = "false";
	long.href = `${ORIGIN}/i/history/likes`;
	long.role = "menuitemcheckbox";
	long.tag = "button";
	long.testid = "FloatingActionButtons_Tweet_Button";
	const app = new FakeWebApp({ layoutControls: controls, sidebar: false });
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const report = layoutReport(lines);
	assert.equal(report.layout.controls, LAYOUT_CONTROL_CAP);
	assert.equal(report.layout.omitted, 1);
	assert.equal(report.controls.length, LAYOUT_CONTROL_CAP - 1);
	// The omitted control leaves a gap in the running index.
	assert.ok(!report.controls.some((control) => control["i"] === 31));
	for (const line of report.lines) {
		assert.ok(
			line.length <= DIAGNOSTIC_LINE_MAX_CHARS,
			`line is ${line.length} chars`,
		);
	}
});

test("control lines mask an accessible name that is not a fixed navigation label", async () => {
	const app = new FakeWebApp({
		layoutControls: [
			{
				ariaLabel: `Account menu for @${HANDLE} and more words here`,
				href: `${ORIGIN}/${HANDLE}`,
			},
		],
		sidebar: false,
	});
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const report = layoutReport(lines);
	const control = report.controls[0];
	assert.ok(control);
	// The name held a handle, so the field carries only the marker.
	assert.equal(control["al"], "*");
	assert.equal(control["p"], "/:handle");
	assert.ok(!("id" in control));
	assert.ok(!("r" in control));
	assert.ok(!("x" in control));
	assert.ok(!("s" in control));
	assert.ok(!("cut" in control));
});

test("an accessible name is emitted only when it is a fixed navigation label", async () => {
	const app = new FakeWebApp({
		layoutControls: [
			{
				ariaLabel: "Switch to Jane Doe 1900000000000000001",
				href: `${ORIGIN}/${HANDLE}`,
			},
			{ ariaLabel: "Home", href: `${ORIGIN}/home` },
		],
		sidebar: false,
	});
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const report = layoutReport(lines);
	assert.deepEqual(
		report.controls.map((control) => control["al"]),
		["*", "Home"],
	);
	const text = report.lines.join("\n");
	assert.doesNotMatch(text, /Jane Doe|1900000000000000001/);
});

test("no page-derived value reaches a diagnostic or a stop message unmasked", async () => {
	const sentinel = "sentinelidentity1900000000000000001";
	const app = new FakeWebApp({
		layoutControls: [
			{
				ariaLabel: `Account menu for ${sentinel}`,
				expanded: sentinel,
				href: `${ORIGIN}/${sentinel}`,
				role: sentinel,
				tag: sentinel,
				testid: `UserAvatar-Container-${sentinel}`,
			},
		],
		sidebar: false,
	});
	const h = harness(app);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const emitted = [
		...lines,
		...h.messages.map((message) => JSON.stringify(message)),
	].join("\n");
	assert.doesNotMatch(emitted, /sentinelidentity/i);
	// Every page-derived field says only that a value existed.
	const control = layoutReport(lines).controls[0];
	assert.ok(control);
	assert.equal(control["t"], "*");
	assert.equal(control["id"], "*");
	assert.equal(control["al"], "*");
	assert.equal(control["r"], "*");
	assert.equal(control["x"], "*");
});

test("an operation name is never written raw into a stop message", async () => {
	const sentinel = "Sentinel1900000000000000001Operation";
	const app = new FakeWebApp({
		respond: ({ operation }) =>
			operation === sentinel
				? { status: 503, body: "Service Unavailable" }
				: undefined,
	});
	const h = harness(app, ["bookmarks"]);
	h.ctx.page = hookedPage(app, (script) => {
		if (script.includes("/i/history")) {
			app.request(sentinel, {});
		}
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	const emitted = [
		...lines,
		...h.messages.map((message) => JSON.stringify(message)),
	].join("\n");
	assert.doesNotMatch(emitted, /Sentinel1900000000000000001Operation/i);
});

test("redactPathShape masks handles, ids and encoded identities but keeps X's route words", () => {
	assert.equal(
		redactPathShape(`/${HANDLE}/with_replies`),
		"/:handle/with_replies",
	);
	assert.equal(redactPathShape("/i/history/likes"), "/i/history/likes");
	assert.equal(redactPathShape("/status/1900000000000000001"), "/status/:id");
	assert.equal(
		redactPathShape(`/${HANDLE}/status/1900000000000000001`),
		"/:handle/status/:id",
	);
	// A percent-encoded handle or id is decoded before it is classified, and
	// a dynamic segment outside the fixed route words is never emitted raw.
	assert.equal(redactPathShape("/%6Aane_doe"), "/:handle");
	assert.equal(
		redactPathShape("/%6Aane_doe/status/%31%39%30"),
		"/:handle/status/:id",
	);
	assert.equal(
		redactPathShape("/hashtag/PrivateProjectLaunch2026"),
		"/hashtag/:handle",
	);
	// A malformed escape is still never emitted raw.
	assert.equal(redactPathShape("/%E0%A4%A"), "/:handle");
	assert.equal(redactPathShape("/%2F"), "/:handle");
});

test("redactPathShape treats a route word as a handle unless the whole path is a route", () => {
	// A handle that equals a route word is masked whenever the whole path is
	// not one of X's own routes.
	assert.equal(redactPathShape("/home/with_replies"), "/:handle/with_replies");
	assert.equal(redactPathShape("/home/following"), "/:handle/following");
	assert.equal(redactPathShape("/i"), "/:handle");
	assert.equal(redactPathShape("/i/with_replies"), "/:handle/with_replies");
	assert.equal(redactPathShape("/photo/following"), "/:handle/following");
	assert.equal(redactPathShape("/settings/photo"), "/:handle/photo");
	assert.equal(
		redactPathShape("/following/status/1900000000000000001"),
		"/:handle/status/:id",
	);
	// An encoded route or handle is decoded before the path is matched.
	assert.equal(
		redactPathShape("/%68ome/with_replies"),
		"/:handle/with_replies",
	);
	assert.equal(redactPathShape("/%69"), "/:handle");
	assert.equal(redactPathShape("/%69/history/likes"), "/i/history/likes");
	// Trailing slashes and the empty path.
	assert.equal(redactPathShape("/home/"), "/home");
	assert.equal(redactPathShape(`/${HANDLE}/`), "/:handle");
	assert.equal(redactPathShape(""), "");
	assert.equal(redactPathShape("/"), "/");
	// The fixed routes themselves still survive whole.
	assert.equal(redactPathShape("/compose/post"), "/compose/post");
	assert.equal(redactPathShape("/explore"), "/explore");
});

test("lists that need no handle are still read when there is no profile link", async () => {
	const app = new FakeWebApp({ sidebar: false });
	const h = harness(app, ["bookmarks", "likes"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("bookmarks"), BOOKMARK_IDS);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual(h.skips(), {});
});

test("a view the app never loads is reported, not read as empty", async () => {
	const app = new FakeWebApp({
		sidebar: false,
		routerFollowsHistory: false,
	});
	const h = harness(app, ["bookmarks"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.records, []);
	assert.deepEqual(h.skips(), { bookmarks: "source_unreadable" });
	assert.deepEqual(h.states(), {});
});

test("a list that stops loading before its end is partial and keeps a resume anchor", async () => {
	const app = new FakeWebApp({ scrollLoads: false });
	const h = harness(app, ["likes"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), LIKE_IDS.slice(0, 3));
	assert.deepEqual(h.skips(), { likes: "list_end_unconfirmed" });
	const cursor = h.states()["likes"] as {
		history: { likes: { resume_after_id: string; complete: boolean } };
	};
	assert.equal(cursor.history.likes.resume_after_id, LIKE_IDS[2]);
	assert.equal(cursor.history.likes.complete, false);
	// It tried a bounded number of scroll steps, then stopped.
	assert.equal(app.scrolls, 3);
});

test("a view stops at its cap and the stream stays partial with a resume anchor", async () => {
	const app = new FakeWebApp();
	const h = harness(app, ["likes"]);
	await collectXBrowser(h.ctx, { ...FAST, viewPostCaps: { likes: 3 } });
	assert.deepEqual(h.ids("likes"), LIKE_IDS.slice(0, 3));
	assert.deepEqual(h.skips(), { likes: "run_budget_deferred" });
	assert.deepEqual(h.states(), {
		likes: {
			head_ids: LIKE_IDS.slice(0, 3),
			requested_since: null,
			requested_until: null,
			owner_id: OWNER_ID,
			history: {
				likes: {
					resume_after_id: LIKE_IDS[2],
					backup_anchor_id: LIKE_IDS[1],
					complete: false,
					bottom_cursor: "synthetic-likes-bottom-1",
				},
			},
		},
	});
	assert.equal(app.scrolls, 0);
	assert.deepEqual(requestLog(app).slice(-2), ["Bookmarks", "Likes"]);
});

test("cap+1 across two runs, with a new post between them, has no repeats or gaps", async () => {
	const cap = 3;
	const first = harness(new FakeWebApp(), ["likes"]);
	await collectXBrowser(first.ctx, { ...FAST, viewPostCaps: { likes: cap } });
	assert.deepEqual(first.ids("likes"), LIKE_IDS.slice(0, cap));
	assert.deepEqual(first.skips(), { likes: "run_budget_deferred" });
	assert.deepEqual(first.moreToCome(), { likes: cap });

	// One new like arrives at the top before the next run.
	const pages = fixturePages();
	const likes = JSON.parse(pages["Likes"]?.[""] ?? "");
	const entries =
		likes.data.user.result.timeline.timeline.instructions[0].entries;
	const added = structuredClone(entries[0]);
	added.entryId = "tweet-1990000000000000999";
	added.sortIndex = "2000000000000000999";
	added.content.itemContent.tweet_results.result.rest_id =
		"1990000000000000999";
	added.content.itemContent.tweet_results.result.legacy.id_str =
		"1990000000000000999";
	entries.unshift(added);
	(pages["Likes"] as Record<string, string>)[""] = JSON.stringify(likes);

	const second = harness(new FakeWebApp({ pages }), ["likes"], {
		state: first.states(),
	});
	await collectXBrowser(second.ctx, {
		...FAST,
		viewPostCaps: { likes: cap },
	});
	// The new post and the ones past the cap, nothing already collected.
	assert.deepEqual(second.ids("likes"), [
		"1990000000000000999",
		...LIKE_IDS.slice(cap),
	]);
	// That page also spent the budget, so one more run confirms the end:
	// it emits nothing and only then reports the history complete.
	assert.deepEqual(second.skips(), { likes: "run_budget_deferred" });
	assert.ok(second.moreToCome().likes, "the second run moved on as well");
	const third = harness(new FakeWebApp({ pages }), ["likes"], {
		state: second.states(),
	});
	await collectXBrowser(third.ctx, { ...FAST, viewPostCaps: { likes: cap } });
	assert.deepEqual(third.ids("likes"), []);
	assert.deepEqual(third.skips(), {});
	const all = [first, second, third].flatMap((run) => run.ids("likes"));
	assert.deepEqual(
		[...all].sort(),
		["1990000000000000999", ...LIKE_IDS].sort(),
		"every like once: nothing twice, nothing missing",
	);
	const cursor = third.states()["likes"] as {
		history: { likes: { complete: boolean } };
	};
	assert.equal(cursor.history.likes.complete, true);
});

test("a position without history sends every item again, once", async () => {
	// Items collected before positions had a history may hold a repost cut by X,
	// so the newest ones are read again like the older ones.
	const h = harness(new FakeWebApp(), ["posts", "likes"], {
		state: {
			likes: { head_ids: LIKE_IDS.slice(0, 2), requested_since: null },
			posts: {
				head_ids: POST_IDS.slice(0, 2),
				reply_head_ids: [],
				requested_since: null,
			},
		},
	});
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	assert.deepEqual([...h.ids("posts")].sort(), [...POST_IDS].sort());
	assert.deepEqual(h.skips(), {});

	const again = harness(new FakeWebApp(), ["posts", "likes"], {
		state: h.states(),
	});
	await collectXBrowser(again.ctx, FAST);
	assert.deepEqual(again.ids("likes"), []);
	assert.deepEqual(again.ids("posts"), []);
});

test("an until-only grant reads its granted older posts", async () => {
	// Only two fixture posts are older than 2026-10-01: the pinned post
	// (2024) and the reply dated 2026-09-30. Every newer post is skipped, and
	// the walk still goes on to those two instead of stopping at the newest.
	const none = harness(new FakeWebApp(), ["posts"], {
		timeRanges: { posts: { until: "2026-10-01T00:00:00Z" } },
	});
	await collectXBrowser(none.ctx, FAST);
	assert.deepEqual(none.ids("posts"), [
		"1890000000000000090",
		"1990000000000000204",
	]);
	const h = harness(new FakeWebApp(), ["posts"], {
		timeRanges: { posts: { until: "2026-10-07T00:00:00Z" } },
	});
	await collectXBrowser(h.ctx, FAST);
	assert.ok(h.ids("posts").length > 0);
	const cursor = h.states()["posts"] as { requested_until: string };
	assert.equal(cursor.requested_until, "2026-10-07T00:00:00.000Z");
});

test("the run's own post budget stops it before the next view", async () => {
	const app = new FakeWebApp();
	const h = harness(app);
	// The posts tab sends 6 posts; a budget of 6 is spent there.
	await collectXBrowser(h.ctx, { ...FAST, maxPostsPerRun: 6 });
	assert.deepEqual(h.ids("posts"), POST_IDS.slice(0, 5));
	assert.deepEqual(h.skips(), {
		posts: "run_budget_deferred",
		bookmarks: "run_stopped_early",
		likes: "run_stopped_early",
	});
	assert.deepEqual(app.clicks, [`/${HANDLE}`]);
	assert.equal(app.scrolls, 0);
});

test("every timeline the app loaded counts against the run's budget", async () => {
	const app = new FakeWebApp();
	const h = harness(app, ["likes"]);
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.ids("likes"), LIKE_IDS);
	// History loaded 2 bookmarks on the way to the 5 likes; both count.
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"ps":7/);
});

test("the run's budget stops the walk before the next action, not after the view", async () => {
	const app = new FakeWebApp();
	const h = harness(app, ["likes"]);
	// History loads two bookmarks on the way to Likes; a budget of 2 is spent
	// there, so the Likes tab is never opened.
	await collectXBrowser(h.ctx, { ...FAST, maxPostsPerRun: 2 });
	assert.deepEqual(h.ids("likes"), []);
	assert.deepEqual(app.clicks, ["/i/history"]);
	assert.ok(!requestLog(app).includes("Likes"));
	assert.deepEqual(h.skips(), { likes: "run_budget_deferred" });
});

test("a home timeline the app loads on the way counts against the run's budget", async () => {
	const pages = fixturePages();
	pages["HomeTimeline"] = { "": homeTimelinePage(["1", "2", "3"]) };
	const app = new FakeWebApp({ pages });
	app.onRequest = ({ operation }) => {
		if (operation === "Bookmarks") {
			app.request("HomeTimeline", { count: 20 });
		}
	};
	const h = harness(app, ["likes"]);
	// History's 2 bookmarks plus the 3 home posts spend a budget of 3, so the
	// Likes tab is never opened.
	await collectXBrowser(h.ctx, { ...FAST, maxPostsPerRun: 3 });
	assert.deepEqual(app.clicks, ["/i/history"]);
	assert.ok(!requestLog(app).includes("Likes"));
	assert.deepEqual(h.skips(), { likes: "run_budget_deferred" });
});

test("an unreadable like outranks a view budget stop and keeps the prior checkpoint", async () => {
	const pages = fixturePages();
	const likes = JSON.parse(pages["Likes"]?.[""] ?? "");
	likes.data.user.result.timeline.timeline.instructions[0].entries[1].content.itemContent.tweet_results.result.legacy.created_at =
		"not a date";
	(pages["Likes"] as Record<string, string>)[""] = JSON.stringify(likes);
	const h = harness(new FakeWebApp({ pages }), ["likes"]);
	await collectXBrowser(h.ctx, { ...FAST, viewPostCaps: { likes: 2 } });
	assert.ok(h.ids("likes").length > 0);
	assert.deepEqual(h.skips(), { likes: "records_unreadable" });
	assert.deepEqual(h.states(), {});
});

test("an unreadable like leaves the cursor unchanged, so a later run reads it again", async () => {
	const broken = fixturePages();
	const likes = JSON.parse(broken["Likes"]?.[""] ?? "");
	likes.data.user.result.timeline.timeline.instructions[0].entries[1].content.itemContent.tweet_results.result.legacy.created_at =
		"not a date";
	(broken["Likes"] as Record<string, string>)[""] = JSON.stringify(likes);

	const first = new FakeWebApp({ pages: broken });
	const h1 = harness(first, ["likes"]);
	await collectXBrowser(h1.ctx, FAST);
	// The unreadable like is skipped and reported, and the cursor must not
	// move, or the records below it would never be read again.
	assert.deepEqual(
		h1.ids("likes"),
		LIKE_IDS.filter((_id, index) => index !== 1),
	);
	assert.deepEqual(h1.skips(), { likes: "records_unreadable" });
	assert.deepEqual(h1.states(), {});

	// A healthy second run with the stored state reads the whole list. With
	// the cursor moved, this run would stop at the first known like.
	const second = new FakeWebApp();
	const h2 = harness(second, ["likes"], { state: h1.states() });
	await collectXBrowser(h2.ctx, FAST);
	assert.deepEqual(h2.ids("likes"), LIKE_IDS);
	assert.deepEqual(h2.skips(), {});
	assert.deepEqual(Object.keys(h2.states()), ["likes"]);
});

test("a posts time range stops the walk at the first older post; likes and bookmarks are not read under a range", async () => {
	const app = new FakeWebApp();
	const range = { since: "2026-10-03T00:00:00Z" };
	const h = harness(app, ALL, {
		timeRanges: {
			posts: range,
			likes: range,
			bookmarks: range,
			profile: range,
		},
	});
	await collectXBrowser(h.ctx, FAST);
	// The pinned post is older than the range and is left out, but it does not
	// end the walk. 102 is the first older post.
	assert.deepEqual(h.ids("posts"), [
		"1990000000000000105",
		"1990000000000000104",
		"1990000000000000103",
		"1990000000000000202",
	]);
	assert.deepEqual(h.ids("likes"), []);
	assert.deepEqual(h.ids("bookmarks"), []);
	assert.deepEqual(h.ids("profile"), []);
	assert.deepEqual(app.clicks, [`/${HANDLE}`, `/${HANDLE}/with_replies`]);
	assert.equal(app.scrolls, 0);
	assert.equal(
		(h.states()["posts"] as { requested_since?: string }).requested_since,
		"2026-10-03T00:00:00.000Z",
	);

	// A different range has its own walk. Previously sent stable ids may be
	// sent again; the old narrower position cannot decide full coverage.
	const wider = new FakeWebApp();
	const h2 = harness(wider, ["posts"], { state: h.states() });
	await collectXBrowser(h2.ctx, FAST);
	assert.deepEqual([...h2.ids("posts")].sort(), [...POST_IDS].sort());
	assert.deepEqual(
		[...new Set([...h.ids("posts"), ...h2.ids("posts")])].sort(),
		[...POST_IDS].sort(),
	);
});

test("a selected-item request keeps the whole-list saved position", async () => {
	const full = harness(new FakeWebApp(), ["posts"]);
	await collectXBrowser(full.ctx, FAST);
	const original = full.states();
	const chosen = POST_IDS[0]!;
	const one = harness(new FakeWebApp(), ["posts"], { state: original });
	one.ctx.requested = new Map([["posts", { name: "posts", resources: [chosen] } as StreamScope]]);
	one.ctx.isRecordSelected = (stream, data) => stream === "posts" && data.id === chosen;
	await collectXBrowser(one.ctx, FAST);
	assert.deepEqual(one.ids("posts"), [chosen]);
	assert.deepEqual(one.states()["posts"], original["posts"]);
});

test("a pinned post newer than the range is collected when the range is removed", async () => {
	const h = harness(new FakeWebApp(), ["posts"], {
		timeRanges: { posts: { until: "2020-01-01T00:00:00Z" } },
	});
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("posts"), []);
	const wider = harness(new FakeWebApp(), ["posts"], { state: h.states() });
	await collectXBrowser(wider.ctx, FAST);
	assert.deepEqual([...wider.ids("posts")].sort(), [...POST_IDS].sort());
});

test("only the profile: the profile page is opened and nothing is scrolled", async () => {
	const app = new FakeWebApp();
	const h = harness(app, ["profile"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("profile"), [OWNER_ID]);
	assert.deepEqual(app.clicks, [`/${HANDLE}`]);
	assert.equal(app.scrolls, 0);
	assert.deepEqual(h.states(), {});
});

test("profile with a missing identity reports unreadable instead of returning a profile", () => {
	const result = parseProfileBody(
		JSON.stringify({
			data: { user: { result: { rest_id: "77", core: {} } } },
		}),
	);
	assert.deepEqual(result, {
		ok: false,
		failure: "unreadable",
		message:
			"X's UserByScreenName response had no user id or handle where this connector reads them.",
	});
});

test("profile with unreadable JSON returns a bounded diagnostic without including body text", () => {
	assert.deepEqual(parseProfileBody("invented response, not JSON"), {
		ok: false,
		failure: "unreadable",
		message: "X's UserByScreenName response was not JSON.",
	});
});

test("a profile response for a different account is not saved", async () => {
	const pages = fixturePages();
	const other = JSON.parse(pages["UserByScreenName"]?.[""] ?? "");
	other.data.user.result.rest_id = "1900000000000000002";
	(pages["UserByScreenName"] as Record<string, string>)[""] =
		JSON.stringify(other);
	const app = new FakeWebApp({ pages });
	const h = harness(app, ["profile"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.records, []);
	assert.deepEqual(h.skips(), { profile: "source_unreadable" });
});

test("no requested stream: the page is never touched", async () => {
	const app = new FakeWebApp();
	const h = harness(app, []);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(app.gotos, []);
	assert.deepEqual(h.messages, []);
});

test("the sign-in probe reads cookies and path, and never navigates", async () => {
	const signedIn = new FakeWebApp({ startUrl: HOME_URL });
	assert.equal(await probeXSession(signedIn.page), true);
	// Cookies present, but X is showing its sign-in flow or a challenge.
	signedIn.sendToSignIn();
	assert.equal(await probeXSession(signedIn.page), false);
	const signedOut = new FakeWebApp({ startUrl: HOME_URL, signedIn: false });
	assert.equal(signedOut.path, "/i/flow/login");
	assert.equal(await probeXSession(signedOut.page), false);
	// Part way through single sign-on, on another origin.
	const elsewhere = new FakeWebApp({
		startUrl: "https://accounts.example.invalid/",
	});
	assert.equal(await probeXSession(elsewhere.page), false);
	for (const app of [signedIn, signedOut, elsewhere]) {
		assert.deepEqual(app.gotos, []);
	}
	// A page that cannot be read is not a session.
	const dead = {
		evaluate: async () => {
			throw new Error("Execution context was destroyed");
		},
	} as unknown as XCollectContext["page"];
	assert.equal(await probeXSession(dead), false);
});

test("a live session needs no sign-in", async () => {
	const app = new FakeWebApp();
	await ensureXSession(
		Object.assign(Object.create(null) as EnsureSessionArgs, {
			page: app.page,
			assist: async () => {
				throw new Error("unexpected assistance");
			},
		}),
	);
	// It opened x.com to look, and did not go to the sign-in page.
	assert.deepEqual(app.gotos, [HOME_URL]);
});

test("without a session, the owner signs in on the login page; no credential is handled", async () => {
	const app = new FakeWebApp({ signedIn: false });
	const statuses: string[] = [];
	await ensureXSession(
		Object.assign(Object.create(null) as EnsureSessionArgs, {
			page: app.page,
			assist: async () => {
				// The owner signs in; X then shows the home timeline.
				app.signedIn = true;
				await app.page.goto(HOME_URL);
				return "assist-1";
			},
			completeAssistance: async (_id: string, status: string) => {
				statuses.push(status);
			},
		}),
	);
	assert.deepEqual(app.gotos, [HOME_URL, LOGIN_URL, HOME_URL]);
	assert.deepEqual(statuses, ["resolved"]);
});

test("the manifest states the safety posture the code keeps to", () => {
	const policy = manifest.capabilities.refresh_policy;
	assert.equal(policy.recommended_mode, "manual");
	assert.equal(policy.background_safe, false);
	assert.ok(policy.minimum_interval_seconds >= 86_400);
	assert.equal(policy.bot_detection_sensitivity, "high");
	assert.equal(manifest.capabilities.public_listing.tier, "development");
	assert.deepEqual(manifest.capabilities.human_interaction, ["manual_action"]);
	assert.equal(manifest.mobile.pageshim.login_url, LOGIN_URL);
	// No direct messages, no follower or following lists.
	assert.deepEqual(
		manifest.streams.map((stream: { name: string }) => stream.name),
		ALL,
	);
	// The budget the rationale and the README describe.
	assert.equal(MAX_POSTS_PER_RUN, 400);
	assert.equal(
		Object.values(VIEW_POST_CAPS).reduce((sum, cap) => sum + cap, 0),
		MAX_POSTS_PER_RUN,
	);
	assert.deepEqual([ACTION_DELAY_MIN_MS, ACTION_DELAY_MAX_MS], [2000, 5000]);
	assert.match(policy.rationale, /400 posts/);
	assert.match(policy.rationale, /2 to 5 seconds/);
});

test("every reason the connector can report has owner-facing copy", () => {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const block = /const SKIP_REASON[^{]*\{([^}]*)\}/.exec(source)?.[1] ?? "";
	const reasons = [...block.matchAll(/: "([a-z_]+)"/g)].map((m) => m[1]);
	assert.ok(reasons.length >= 8);
	assert.deepEqual(
		Object.keys(manifest.reason_display_messages).sort(),
		[...reasons].sort(),
	);
});

test("an HTTP 200 refusal the drawer click triggered also stops the run", async () => {
	const app = new FakeWebApp({
		drawer: true,
		respond: ({ operation }) =>
			operation === "HomeTimeline"
				? { status: 200, body: '{"errors":[{"code":88}]}' }
				: undefined,
		sidebar: false,
	});
	const h = harness(app);
	h.ctx.page = hookedPage(app, (script) => {
		if (script.includes("DashButton_ProfileIcon_Link")) {
			app.request("HomeTimeline", { count: 20 });
		}
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(app.clicks, []);
	const run = lines.find((line) =>
		line.startsWith("[x_browser-diagnostic] run "),
	);
	assert.match(run ?? "", /"stop":"collection_interrupted"/);
});

test("the run's budget stops the walk before the tab's first scroll", async () => {
	const app = new FakeWebApp();
	const h = harness(app, ["likes"]);
	await collectXBrowser(h.ctx, { ...FAST, maxPostsPerRun: 5 });
	// History's 2 bookmarks plus the likes tab's first 3 posts spend the cap.
	assert.deepEqual(h.ids("likes"), LIKE_IDS.slice(0, 3));
	assert.equal(app.scrolls, 0);
	assert.ok(!requestLog(app).includes("Likes@synthetic-likes-bottom-1"));
});

for (const stale of ["buffered", "delayed", "overflow"] as const) {
	test(`a same-page new run cannot use ${stale} prior-run bookmarks`, async () => {
		const app = new FakeWebApp({ startUrl: HOME_URL });
		const first = harness(app, ["bookmarks"]);
		await collectXBrowser(first.ctx, FAST);
		assert.deepEqual(first.ids("bookmarks"), BOOKMARK_IDS);
		assert.ok(first.states()["bookmarks"]);
		app.returnHome();
		if (stale === "delayed") app.deferResponses = true;
		// Queue both records and an end-of-list observation under the old run.
		const count = stale === "overflow" ? 300 : 1;
		for (let i = 0; i < count; i += 1) app.request("Bookmarks", {});
		app.request("Bookmarks", { cursor: "synthetic-bookmarks-bottom-1" });
		app.deferResponses = true;
		const oldResponses = app.delayedResponses.splice(0);
		const second = harness(app, ["bookmarks"]);
		second.ctx.page = hookedPage(app, (script) => {
			if (script.includes("const VERSION =")) {
				for (const finish of oldResponses.splice(0)) finish();
			}
		});
		await collectXBrowser(second.ctx, { ...FAST, maxScrollSteps: 1 });
		assert.deepEqual(second.ids("bookmarks"), []);
		assert.deepEqual(second.states(), {});
		assert.ok(second.skips()["bookmarks"]);
		// Old overflow must not poison a genuine current response on the next run.
		app.returnHome();
		app.deferResponses = false;
		const current = harness(app, ["bookmarks"]);
		await collectXBrowser(current.ctx, FAST);
		assert.deepEqual(current.ids("bookmarks"), BOOKMARK_IDS);
		assert.ok(current.states()["bookmarks"]);
		assert.deepEqual(current.skips(), {});
	});
}

/** Likes pages (5 posts each) for `ids`, newest first, then the list end. */
function deepLikePages(ids: readonly string[]): Pages {
	const template = JSON.parse(fixturePages()["Likes"]?.[""] ?? "{}");
	const entries =
		template.data.user.result.timeline.timeline.instructions[0].entries;
	const postEntry = entries[0];
	const cursorEntry = entries.find(
		(entry: { content: { cursorType?: string } }) =>
			entry.content.cursorType === "Bottom",
	);
	const pages: Record<string, string> = {};
	for (let start = 0, page = 0; start < ids.length; start += 5, page += 1) {
		const chunk = ids.slice(start, start + 5);
		const body = structuredClone(template);
		const cursor = structuredClone(cursorEntry);
		cursor.entryId = `cursor-bottom-deep-${page}`;
		cursor.content.value = `deep-bottom-${page}`;
		body.data.user.result.timeline.timeline.instructions[0].entries = [
			...chunk.map((id) => {
				const entry = structuredClone(postEntry);
				entry.entryId = `tweet-${id}`;
				entry.content.itemContent.tweet_results.result.rest_id = id;
				entry.content.itemContent.tweet_results.result.legacy.id_str = id;
				return entry;
			}),
			cursor,
		];
		pages[page === 0 ? "" : `deep-bottom-${page - 1}`] = JSON.stringify(body);
		if (start + 5 >= ids.length) {
			pages[`deep-bottom-${page}`] = cursorsOnly(false);
		}
	}
	return { ...fixturePages(), Likes: pages };
}

const DEEP_KNOWN = Array.from(
	{ length: 450 },
	(_, i) => `19900000000000${1000 + i}`,
);
const DEEP_OLDER = [
	"1980000000000000001",
	"1980000000000000002",
	"1980000000000000003",
];

function deepLikesState(extra: Record<string, unknown> = {}) {
	return {
		likes: {
			head_ids: [DEEP_KNOWN[0]],
			requested_since: null,
			requested_until: null,
			owner_id: OWNER_ID,
			history: {
				likes: {
					resume_after_id: DEEP_KNOWN.at(-1),
					complete: false,
					...extra,
				},
			},
		},
	};
}

test("known region over the run budget: checkpoint advances, next run collects older", async () => {
	// 450 known likes sit above the anchor, more than MAX_POSTS_PER_RUN.
	const pages = deepLikePages([...DEEP_KNOWN, ...DEEP_OLDER]);
	const first = harness(new FakeWebApp({ pages }), ["likes"], {
		state: deepLikesState(),
	});
	await collectXBrowser(first.ctx, FAST);
	assert.deepEqual(first.ids("likes"), []);
	assert.deepEqual(first.skips(), { likes: "run_budget_deferred" });
	const firstCursor = first.states()["likes"] as {
		history: {
			likes: {
				known_walk_after_id?: string;
				bottom_cursor?: string;
				resume_after_id: string;
			};
		};
	};
	// The checkpoint (kept across the two runs) moved 400 known posts down
	// and the bounded bottom cursor was saved, though nothing new was saved.
	assert.equal(firstCursor.history.likes.known_walk_after_id, DEEP_KNOWN[399]);
	assert.ok((firstCursor.history.likes.bottom_cursor ?? "").length <= 512);
	assert.equal(firstCursor.history.likes.resume_after_id, DEEP_KNOWN.at(-1));

	// A new like at the top is read before the resumed older walk.
	const newTop = "1990000000000000999";
	const second = harness(
		new FakeWebApp({
			pages: deepLikePages([newTop, ...DEEP_KNOWN, ...DEEP_OLDER]),
		}),
		["likes"],
		{ state: first.states() },
	);
	await collectXBrowser(second.ctx, FAST);
	assert.deepEqual(second.ids("likes"), [newTop, ...DEEP_OLDER]);
	assert.deepEqual(second.skips(), {});
	const secondCursor = second.states()["likes"] as {
		history: { likes: Record<string, unknown> };
	};
	assert.equal(secondCursor.history.likes["complete"], true);
	assert.equal(secondCursor.history.likes["known_walk_after_id"], undefined);
	assert.equal(secondCursor.history.likes["bottom_cursor"], undefined);
});

test("a checkpoint deeper than the run ceiling still collects older posts by replaying the saved bottom cursor", async () => {
	// 1,000 known likes: the known-walk checkpoint at known[900] sits deeper
	// than the 800-post shared ceiling, so re-walking from the top can never
	// pass it. The saved bottom cursor (just below known[900]) is replayed
	// after the top page instead, with no scroll re-walk of the known region
	// above it; known posts it meets down to the anchor are still suppressed.
	const known = Array.from(
		{ length: 1_000 },
		(_, i) => `19900000000000${2000 + i}`,
	);
	const app = new FakeWebApp({
		pages: deepLikePages([...known, ...DEEP_OLDER]),
	});
	const state = deepLikesState({
		bottom_cursor: "deep-bottom-180",
		known_walk_after_id: known[900],
		resume_after_id: known.at(-1),
	});
	state.likes.head_ids = [known[0]!];
	const h = harness(app, ["likes"], { state });
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), DEEP_OLDER);
	assert.deepEqual(h.skips(), {});
	assert.equal(app.scrolls, 0, "the known region is not re-walked");
	assert.deepEqual(
		requestLog(app).filter((r) => r.startsWith("Likes")),
		[
			"Likes",
			...Array.from({ length: 21 }, (_, i) => `Likes@deep-bottom-${180 + i}`),
		],
	);
	const cursor = h.states()["likes"] as {
		history: { likes: Record<string, unknown> };
	};
	assert.equal(cursor.history.likes["complete"], true);
	assert.equal(cursor.history.likes["bottom_cursor"], undefined);
});

test("a page marker too long to save does not make the list start again", async () => {
	const ids = DEEP_KNOWN.slice(0, 45);
	const pages: Pages = JSON.parse(
		JSON.stringify(deepLikePages(ids)).replaceAll(
			"deep-bottom-",
			`${"m".repeat(600)}-`,
		),
	);
	const collected: unknown[] = [];
	let state: Record<string, unknown> = {};
	let skips: Record<string, unknown> = {};
	for (let run = 0; run < 5; run += 1) {
		const h = harness(new FakeWebApp({ pages }), ["likes"], { state });
		await collectXBrowser(h.ctx, { ...FAST, viewPostCaps: { likes: 20 } });
		collected.push(...h.ids("likes"));
		state = h.states();
		skips = h.skips();
	}
	assert.deepEqual(collected, ids);
	assert.deepEqual(skips, {});
	const cursor = state["likes"] as { history: { likes: unknown } };
	assert.deepEqual(cursor.history.likes, {
		resume_after_id: ids.at(-1),
		complete: true,
	});
});

test("new top posts are read before the saved-cursor replay of older posts", async () => {
	const newTop = "1990000000000000999";
	const app = new FakeWebApp({
		pages: deepLikePages([newTop, ...DEEP_KNOWN, ...DEEP_OLDER]),
	});
	const h = harness(app, ["likes"], {
		state: deepLikesState({
			bottom_cursor: "deep-bottom-89",
			known_walk_after_id: DEEP_KNOWN.at(-1),
		}),
	});
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), [newTop, ...DEEP_OLDER]);
	assert.deepEqual(h.skips(), {});
	assert.equal(app.scrolls, 0);
	const likes = app.requests.filter((r) => r.operation === "Likes");
	assert.equal(likes[0]?.cursor, "", "the top page is read first");
	assert.equal(
		likes[1]?.cursor,
		"deep-bottom-89",
		"then the older walk replays",
	);
	// The replay carries the app's own request header, captured in the page.
	assert.equal(
		likes[1]?.headers["x-client-transaction-id"],
		"synthetic-signature",
	);
});

test("a stale saved bottom cursor falls back to the anchor walk and progresses", async () => {
	const pages = deepLikePages([...DEEP_KNOWN, ...DEEP_OLDER]);
	const app = new FakeWebApp({
		pages,
		respond: ({ cursor, operation }) =>
			operation === "Likes" && cursor === "stale-expired-cursor"
				? { status: 403, body: '{"errors":[{"code":353}]}' }
				: undefined,
	});
	const h = harness(app, ["likes"], {
		state: deepLikesState({
			bottom_cursor: "stale-expired-cursor",
			known_walk_after_id: DEEP_KNOWN.at(-1),
		}),
	});
	const lines = await captureDiagnostics(() => collectXBrowser(h.ctx, FAST));
	assert.deepEqual(h.ids("likes"), DEEP_OLDER);
	assert.deepEqual(h.skips(), {});
	// The saved cursor was tried once, rejected, and the fallback is visible
	// in the coverage counts rather than silent.
	assert.equal(
		app.requests.filter((r) => r.cursor === "stale-expired-cursor").length,
		1,
	);
	const counts = lines
		.filter((line) =>
			line.startsWith("[x_browser-diagnostic] coverage_counts "),
		)
		.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
	assert.ok(
		counts.some((c) => c.rf === 1),
		"the fallback is recorded",
	);
	const cursor = h.states()["likes"] as {
		history: { likes: Record<string, unknown> };
	};
	assert.equal(cursor.history.likes["complete"], true);
	assert.equal(cursor.history.likes["bottom_cursor"], undefined);
});

test("a deleted posts resume anchor is passed by post id and older posts are collected", async () => {
	// The resume anchor (a post id above every fixture original) was
	// deleted while history was still incomplete. Posts are in id order, so
	// the first post below it that is not already collected is older
	// history and is read, not suppressed.
	const h = harness(new FakeWebApp(), ["posts"], {
		state: {
			posts: {
				head_ids: ["1990000000000000105"],
				reply_head_ids: [],
				requested_since: null,
				requested_until: null,
				owner_id: OWNER_ID,
				history: {
					originals: {
						resume_after_id: "1990000000000000203",
						complete: false,
					},
					replies: { resume_after_id: null, complete: true },
				},
			},
		},
	});
	await collectXBrowser(h.ctx, FAST);
	for (const id of [
		"1990000000000000104",
		"1990000000000000103",
		"1990000000000000102",
	]) {
		assert.ok(h.ids("posts").includes(id));
	}
	assert.ok(!h.ids("posts").includes("1990000000000000105"));
	const cursor = h.states()["posts"] as {
		history: { originals: Record<string, unknown> };
	};
	assert.equal(cursor.history.originals["complete"], true);
	assert.equal(
		cursor.history.originals["resume_after_id"],
		"1990000000000000102",
	);
});

test("an unliked likes resume anchor is passed by its backup anchor and older likes are collected", async () => {
	// The anchor (the deepest known like) was unliked while the
	// known-walk checkpoint was still above it, so replay never meets
	// it. Likes are in action order, not id order: passage is proven by
	// the backup anchor recorded immediately above the anchor, and the
	// first post below it is older history.
	const app = new FakeWebApp({
		pages: deepLikePages([...DEEP_KNOWN.slice(0, -1), ...DEEP_OLDER]),
	});
	const h = harness(app, ["likes"], {
		state: deepLikesState({
			bottom_cursor: "deep-bottom-80",
			known_walk_after_id: DEEP_KNOWN[400],
			backup_anchor_id: DEEP_KNOWN.at(-2),
		}),
	});
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), DEEP_OLDER);
	assert.deepEqual(h.skips(), {});
	const cursor = h.states()["likes"] as {
		history: { likes: Record<string, unknown> };
	};
	assert.equal(cursor.history.likes["complete"], true);
	assert.equal(cursor.history.likes["resume_after_id"], DEEP_OLDER.at(-1));
});

test("backfilling more than 50 older likes preserves the newest like on the next run", async () => {
	const moreOlder = Array.from({ length: 65 }, (_, index) =>
		String(1780000000000000000n - BigInt(index)),
	);
	const pages = deepLikePages([...DEEP_KNOWN, ...moreOlder]);
	const first = harness(new FakeWebApp({ pages }), ["likes"], {
		state: deepLikesState({
			// Five likes per page: the checkpoint and cursor must both name
			// the page ending at the deepest known like, not a page above it.
			bottom_cursor: `deep-bottom-${DEEP_KNOWN.length / 5 - 1}`,
			known_walk_after_id: DEEP_KNOWN.at(-1),
		}),
	});
	await collectXBrowser(first.ctx, FAST);
	assert.deepEqual(first.ids("likes"), moreOlder);
	const saved = first.states() as ReturnType<typeof deepLikesState>;
	assert.deepEqual(saved.likes.head_ids, [DEEP_KNOWN[0]]);
	const nextApp = new FakeWebApp({ pages });
	const next = harness(nextApp, ["likes"], { state: saved });
	await collectXBrowser(next.ctx, FAST);
	assert.deepEqual(next.ids("likes"), []);
	assert.deepEqual(
		requestLog(nextApp).filter((request) => request.startsWith("Likes")),
		["Likes"],
	);
});

test("a missing likes anchor with no backup anchor never completes early and later runs collect older", async () => {
	// A cursor saved before backup anchors: the anchor was unliked above
	// the checkpoint and nothing proves passage, so the view must stay
	// incomplete (never complete with older history unread), drop the
	// dead anchor, and collect the older likes on later runs.
	const pages = deepLikePages([...DEEP_KNOWN.slice(0, -1), ...DEEP_OLDER]);
	let state = deepLikesState({
		bottom_cursor: "deep-bottom-80",
		known_walk_after_id: DEEP_KNOWN[400],
	});
	const collected: unknown[] = [];
	let complete = false;
	for (let run = 0; run < 12 && !complete; run += 1) {
		const h = harness(new FakeWebApp({ pages }), ["likes"], { state });
		await collectXBrowser(h.ctx, FAST);
		collected.push(...h.ids("likes"));
		const cursor = h.states()["likes"] as {
			history: { likes: Record<string, unknown> };
		};
		complete = cursor.history.likes["complete"] === true;
		if (run === 0) {
			assert.deepEqual(h.ids("likes"), []);
			assert.equal(complete, false);
			assert.equal(cursor.history.likes["resume_after_id"], null);
			assert.deepEqual(h.skips(), { likes: "run_budget_deferred" });
		}
		state = keptState(h, state) as typeof state;
	}
	assert.ok(DEEP_OLDER.every((id) => collected.includes(id)));
	assert.equal(complete, true);
});

/**
 * What DataConnect keeps after a run. A stream's new position is dropped, and
 * the older one stays, when the stream sent a retryable skip that does not say
 * the rest is to come.
 */
function keptState(
	h: ReturnType<typeof harness>,
	previous: Record<string, unknown>,
): Record<string, unknown> {
	const dropped = new Set(
		h.messages.flatMap((m) =>
			m.type === "SKIP_RESULT" &&
			typeof m.recovery_hint === "object" &&
			m.recovery_hint.retryable &&
			!m.continuation
				? [m.stream]
				: [],
		),
	);
	return {
		...previous,
		...Object.fromEntries(
			Object.entries(h.states()).filter(([stream]) => !dropped.has(stream)),
		),
	};
}

/**
 * Sync one list again and again until a run says it is complete. `pages` gives
 * the list as it is at each run. Every run starts from what DataConnect kept.
 */
async function syncUntilComplete(
	stream: "likes" | "posts",
	pages: (run: number) => Pages,
	{
		beforeRun = (state) => state,
		options = {},
		respond,
		state: firstState = {},
		timeRange,
	}: {
		beforeRun?: (state: Record<string, unknown>) => Record<string, unknown>;
		options?: XCollectOptions;
		respond?: (run: number) => NonNullable<AppOptions["respond"]>;
		state?: Record<string, unknown>;
		timeRange?: (run: number) => { since?: string } | undefined;
	} = {},
) {
	let state = firstState;
	const collected: unknown[] = [];
	for (let run = 0; run < 25; run += 1) {
		const range = timeRange?.(run);
		const h = harness(
			new FakeWebApp({
				pages: pages(run),
				...(respond ? { respond: respond(run) } : {}),
			}),
			[stream],
			{
				state: beforeRun(state),
				...(range ? { timeRanges: { [stream]: range } } : {}),
			},
		);
		await collectXBrowser(h.ctx, { ...FAST, ...options });
		collected.push(...h.ids(stream));
		state = keptState(h, state);
		if (range === undefined && Object.keys(h.skips()).length === 0) {
			return { collected, runs: run + 1, state };
		}
	}
	return { collected, runs: Number.POSITIVE_INFINITY, state };
}

const likeIds = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, i) => `${prefix}${1000 + i}`);
/**
 * `deepLikePages`, with the marker of a page named after the last like on it.
 * New likes at the top then leave the markers of the older pages as they were.
 */
const likePagesWithFixedMarkers = (
	ids: readonly string[],
	name = "marker-",
): Pages =>
	JSON.parse(
		JSON.stringify(deepLikePages(ids)).replace(
			/deep-bottom-(\d+)/g,
			(_, page) => `${name}${ids[Number(page) * 5 + 4] ?? "end"}`,
		),
	);
/** More new likes than one run reads (100). */
const MANY_NEW = likeIds("19950000000000", 150);
const OLD_LIKES = likeIds("19900000000000", 300);

for (const [marker, beforeRun, name] of [
	["kept by X", (state: Record<string, unknown>) => state, "marker-"],
	[
		"rejected by X",
		(state: Record<string, unknown>) =>
			JSON.parse(
				JSON.stringify(state).replace(
					/"bottom_cursor":"[^"]*"/g,
					'"bottom_cursor":"stale-expired-cursor"',
				),
			),
		"marker-",
	],
	[
		"too long to save",
		(state: Record<string, unknown>) => state,
		`${"m".repeat(600)}-`,
	],
] as const) {
	test(`more new likes than one run reads leave no hole, page marker ${marker}`, async () => {
		// Run 1 stops at its cap with older likes unread. Then 150 new likes
		// arrive, 50 more than run 2 can read before it meets a known one.
		const before = likePagesWithFixedMarkers(OLD_LIKES, name);
		const after = likePagesWithFixedMarkers([...MANY_NEW, ...OLD_LIKES], name);
		const { collected, runs } = await syncUntilComplete(
			"likes",
			(run) => (run === 0 ? before : after),
			{
				beforeRun,
				respond:
					() =>
					({ cursor }) =>
						cursor === "stale-expired-cursor"
							? { status: 403, body: '{"errors":[{"code":353}]}' }
							: undefined,
			},
		);
		assert.ok(runs < 25, "the list is complete in the end");
		assert.deepEqual(
			[...collected].sort(),
			[...MANY_NEW, ...OLD_LIKES].sort(),
			"when the list says complete, every like came once",
		);
	});
}

test("new likes that outrun two syncs in a row leave no hole in a finished list", async () => {
	const finished = await syncUntilComplete("likes", () =>
		likePagesWithFixedMarkers(OLD_LIKES),
	);
	const evenNewer = likeIds("19960000000000", 130);
	const lists = [
		[...MANY_NEW, ...OLD_LIKES],
		[...evenNewer, ...MANY_NEW, ...OLD_LIKES],
	];
	const { collected, runs } = await syncUntilComplete(
		"likes",
		(run) => likePagesWithFixedMarkers(lists[Math.min(run, 1)] ?? []),
		{ state: finished.state },
	);
	assert.ok(runs < 25);
	assert.deepEqual(
		[...new Set(collected)].sort(),
		[...evenNewer, ...MANY_NEW].sort(),
		"every new like, and none of the finished list again",
	);
});

test("a page marker X rejects half way does not finish the list", async () => {
	const ids = OLD_LIKES.slice(0, 60);
	const { collected } = await syncUntilComplete(
		"likes",
		() => deepLikePages(ids),
		{
			options: { viewPostCaps: { likes: 10 } },
			respond: (run) => {
				let rejected = false;
				return ({ cursor }) => {
					// The second run replays bottom-1, then X refuses bottom-2.
					if (run !== 1 || cursor !== "deep-bottom-2" || rejected) {
						return undefined;
					}
					rejected = true;
					return { status: 403, body: '{"errors":[{"code":353}]}' };
				};
			},
		},
	);
	assert.deepEqual([...new Set(collected)].sort(), [...ids].sort());
});

test("a page of likes X withholds does not end the list", async () => {
	const ids = OLD_LIKES.slice(0, 15);
	const pages = deepLikePages(ids);
	const likes = pages["Likes"] as Record<string, string>;
	const middle = JSON.parse(likes["deep-bottom-0"] ?? "");
	for (const entry of middle.data.user.result.timeline.timeline.instructions[0]
		.entries) {
		if (entry.content.itemContent) {
			entry.content.itemContent.tweet_results = {
				result: { __typename: "TweetTombstone" },
			};
		}
	}
	likes["deep-bottom-0"] = JSON.stringify(middle);
	const h = harness(new FakeWebApp({ pages }), ["likes"]);
	await collectXBrowser(h.ctx, FAST);
	assert.deepEqual(h.ids("likes"), [...ids.slice(0, 5), ...ids.slice(10)]);
	assert.deepEqual(h.skips(), {});
});

test("the position of another account is not used for this one", async () => {
	const first = harness(new FakeWebApp(), ["posts", "likes"]);
	await collectXBrowser(first.ctx, FAST);
	const otherAccount = JSON.parse(
		JSON.stringify(first.states()).replaceAll(
			`"owner_id":"${OWNER_ID}"`,
			'"owner_id":"1900000000000000002"',
		),
	);
	const second = harness(new FakeWebApp(), ["posts", "likes"], {
		state: otherAccount,
	});
	await collectXBrowser(second.ctx, FAST);
	// Both accounts liked the same posts here. They are still this account's
	// own likes, so all of them are read.
	assert.deepEqual(second.ids("likes"), LIKE_IDS);
	assert.deepEqual(second.ids("posts"), POST_IDS);
	assert.deepEqual(second.states(), first.states());
});

/** A finished posts list, with these newest ids in its two views. */
const finishedPosts = (originals: string[], replies: string[]) => ({
	posts: {
		head_ids: originals,
		reply_head_ids: replies,
		requested_since: null,
		requested_until: null,
		owner_id: OWNER_ID,
		history: {
			originals: { resume_after_id: originals.at(-1), complete: true },
			replies: { resume_after_id: replies.at(-1), complete: true },
		},
	},
});
const [NEWEST, NEWER, OLD_POST] = [
	"1990000000000000703",
	"1990000000000000702",
	"1990000000000000701",
] as const;
const noReplies: Pages["string"] = { "": cursorsOnly(false) };

test("a post the replies list saved does not end the posts list", async () => {
	// The last run could not read the posts view, but its replies view saved
	// the newest post, a reply to an own post that X lists in both.
	const { collected } = await syncUntilComplete(
		"posts",
		() => ({
			...fixturePages(),
			UserOriginalsTimeline: {
				"": ownerRepliesPage([NEWEST, NEWER, OLD_POST]),
			},
			UserRepliesTimeline: { "": ownerRepliesPage([NEWEST]) },
		}),
		{ state: finishedPosts([OLD_POST], [NEWEST]) },
	);
	assert.deepEqual(collected, [NEWER]);
});

test("a new reply under a saved post does not hide the unread posts below it", async () => {
	const { collected } = await syncUntilComplete(
		"posts",
		() => ({
			...fixturePages(),
			UserOriginalsTimeline: noReplies,
			UserRepliesTimeline: {
				"": ownerRepliesPage([[OLD_POST, NEWEST]], { bottom: "next-1" }),
				"next-1": ownerRepliesPage([NEWER], { bottom: "next-2" }),
				"next-2": ownerRepliesPage([OLD_POST]),
			},
		}),
		{
			options: { viewPostCaps: { replies: 1 } },
			state: finishedPosts([], [OLD_POST]),
		},
	);
	assert.deepEqual(collected, [NEWEST, NEWER]);
});

/** Register the random host-model tests against the existing strictly
 * in-memory synthetic app, without duplicating the app or its fixtures. */
registerRandomSyncs((stream, rows, step) => {
	const byId = new Map(rows.map((row) => [row.id, row]));
	const operation = stream === "likes" ? "Likes" : "UserOriginalsTimeline";
	const pages: Pages = stream === "likes"
		? likePagesWithFixedMarkers(rows.map((row) => row.id))
		: fixturePages();
	if (stream === "posts") {
		const originals: Record<string, string> = {};
		let cursor = "";
		for (let i = 0; i < rows.length; i += 5) {
			const group = rows.slice(i, i + 5);
			const bottom = "synthetic-random-" + group.at(-1)!.id;
			originals[cursor] = ownerRepliesPage(group.map((row) => row.id), { bottom });
			cursor = bottom;
		}
		originals[cursor] = cursorsOnly(false);
		pages.UserOriginalsTimeline = originals;
		pages.UserRepliesTimeline = { "": cursorsOnly(false) };
	}
	for (const [cursor, body] of Object.entries(pages[operation] ?? {})) {
		const json = JSON.parse(body);
		const entries = json.data.user.result.timeline.timeline.instructions[0].entries;
		for (const entry of entries) {
			const post = entry.content.itemContent?.tweet_results.result;
			const legacy = post?.legacy;
			const row = legacy && byId.get(legacy.id_str);
			if (!row) continue;
			delete post.note_tweet;
			delete legacy.retweeted_status_result;
			const [weekday, date, month, year, time] = new Date(row.createdAt).toUTCString().replace(",", "").split(" ");
			legacy.created_at = `${weekday} ${month} ${date} ${time} +0000 ${year}`;
			legacy.full_text = "fictional value " + row.value;
			legacy.favorite_count = row.value;
		}
		pages[operation]![cursor] = JSON.stringify(json);
	}
	let faulted = false;
	const app = new FakeWebApp({
		pages,
		respond: ({ operation: actual, cursor }) => {
			if (actual !== operation || cursor !== "" || faulted) return undefined;
			if (step.fault === "page") {
				faulted = true;
				return { status: 503, body: '{"errors":[{"message":"synthetic temporary error"}]}' };
			}
			if (step.fault === "row") {
				const json = JSON.parse(pages[operation]?.[""] ?? "{}");
				const entries = json.data.user.result.timeline.timeline.instructions[0].entries;
				const row = entries.find((entry: { content: { itemContent?: unknown } }) => entry.content.itemContent);
				if (!row) return undefined;
				row.content.itemContent.tweet_results.result.legacy.created_at = "not-a-date";
				faulted = true;
				return { status: 200, body: JSON.stringify(json) };
			}
			return undefined;
		},
	});
	return { page: app.page, faulted: () => faulted };
});

test("a new reply to an old own post does not make the replies list start again", async () => {
	// X gives no page marker that can be saved, so every sync has to find the
	// place where the last one stopped. The first sync reads part of the list.
	// Then a reply is added to its oldest post, which X shows above that reply.
	const ids = Array.from(
		{ length: 200 },
		(_, i) => `199000000000000${9999 - i}`,
	);
	const oldest = "1980000000000000001";
	const newest = "1995000000000000001";
	const pagesOf = (entries: Array<string | readonly string[]>): Pages => {
		const list: Record<string, string> = {};
		for (let start = 0; start < entries.length; start += 20) {
			list[start === 0 ? "" : `${"m".repeat(600)}${start}`] = ownerRepliesPage(
				entries.slice(start, start + 20),
				start + 20 < entries.length
					? { bottom: `${"m".repeat(600)}${start + 20}` }
					: {},
			);
		}
		return {
			...fixturePages(),
			UserOriginalsTimeline: noReplies,
			UserRepliesTimeline: list,
		};
	};
	const { collected, runs } = await syncUntilComplete(
		"posts",
		(run) => pagesOf(run === 0 ? [...ids, oldest] : [[oldest, newest], ...ids]),
		{ options: { viewPostCaps: { replies: 60 } } },
	);
	assert.ok(runs < 25, "the list is complete in the end");
	assert.deepEqual(
		[...new Set(collected)].sort(),
		[oldest, ...ids, newest].sort(),
	);
	assert.equal(
		ids.every((id) => collected.filter((got) => got === id).length === 1),
		true,
		"no post is read twice",
	);
});

test("posts older than a requested range are read when the range is removed", async () => {
	const { collected } = await syncUntilComplete(
		"posts",
		() => ({
			...fixturePages(),
			UserOriginalsTimeline: {
				"": ownerRepliesPage([NEWEST, NEWER, OLD_POST], {
					createdAt: { [NEWEST]: "Tue Oct 20 12:00:00 +0000 2026" },
				}),
			},
			UserRepliesTimeline: noReplies,
		}),
		{
			state: finishedPosts([OLD_POST], []),
			timeRange: (run) =>
				run === 0 ? { since: "2026-10-15T00:00:00Z" } : undefined,
		},
	);
	assert.deepEqual([...new Set(collected)].sort(), [NEWEST, NEWER, OLD_POST].sort());
});

test("one page that repeats posts already read does not end the list", async () => {
	const older = "1970000000000000001";
	const { collected, runs } = await syncUntilComplete("posts", () => ({
		...fixturePages(),
		UserOriginalsTimeline: {
			"": ownerRepliesPage([NEWEST, NEWER], { bottom: "synthetic-b1" }),
			"synthetic-b1": ownerRepliesPage([NEWEST, NEWER], {
				bottom: "synthetic-b2",
			}),
			"synthetic-b2": ownerRepliesPage([older], { bottom: "synthetic-b3" }),
			"synthetic-b3": cursorsOnly(false),
		},
		UserRepliesTimeline: noReplies,
	}));
	assert.equal(runs, 1);
	assert.ok(collected.includes(older), "the page below the repeat is read");
});
