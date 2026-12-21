// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Synthetic only. Serves www.tiktok.com for the pageshim harness with the
// response shapes the tiktok connector reads (copied from its own synthetic
// __fixtures__, values invented). Every page stands in for the TikTok web
// app: it makes one API request of its own carrying the web client fields
// (aid, app_name, device_id, ...), which the connector's page reader copies.
// The API routes answer an empty body (TikTok's refusal) to a request that
// does not carry those client fields, so a passing run proves the reader
// copied them. The account endpoint names the person when signed in and
// answers an error object, naming no one, when signed out. The real web app,
// its request signing and a WebView on a device are not exercised here.

import { readFileSync } from "node:fs";

const ORIGIN = "https://www.tiktok.com";
const dir = new URL(
	"../../../connectors/tiktok/__fixtures__/",
	import.meta.url,
);
const fx = (name) => JSON.parse(readFileSync(new URL(name, dir), "utf8"));

// A secUid is URL-safe base64 (the page reader refuses anything else); the
// shared fixture's placeholder text is replaced with an invented one.
const SEC_UID = "MS4wLjABAAAASyntheticSecUidOnlyForThePageShimFixture000000";
const sharedAccount = fx("passport-account-info-v2.json");
const account = {
	...sharedAccount,
	data: { ...sharedAccount.data, sec_user_id: SEC_UID },
};
const settings = fx("user-settings.json");
const posts = fx("post-item-list.json");
const liked = fx("favorite-item-list.json");
const users = fx("user-list.json");
const collectionList = fx("collection-list.json");
const collectionItems = fx("collection-item-list.json");

/** One collection, with one video, owned by the fixture's person. */
const COLLECTION = collectionList.collectionList[0];
const COLLECTIONS = {
	...collectionList,
	collectionList: [{ ...COLLECTION, total: "1" }],
	total: 1,
};
const COLLECTION_VIDEOS = {
	...collectionItems,
	itemList: collectionItems.itemList.slice(0, 1),
};
/** Invented: the value the collection page's own request carries. */
const SOURCE_TYPE = "3";

/** Client fields the page's own request carries; invented values. */
const CLIENT_QUERY =
	"WebIdLastTime=1792600000&aid=1988&app_language=en&app_name=tiktok_web&browser_language=en-US&browser_name=Mozilla&browser_online=true&browser_platform=MacIntel&channel=tiktok_web&cookie_enabled=true&device_id=7000000000000000001&device_platform=web_pc&os=mac&region=CA&tz_name=Etc%2FUTC&user_is_login=true";

const itemPage = (items, hasMore, cursor) => ({
	...posts,
	cursor,
	hasMore,
	itemList: items,
});

const renumber = (items, base) =>
	items.map((item, index) => ({ ...item, id: String(base + index) }));

const VIDEOS_PAGE_1 = itemPage(
	posts.itemList.slice(0, 2),
	true,
	"1781904178000",
);
const VIDEOS_PAGE_2 = itemPage(posts.itemList.slice(2), false, "1781830907000");
const LIKES = itemPage(liked.itemList, false, "1781998438000");
const FAVORITES = itemPage(
	renumber(liked.itemList.slice(0, 1), 500001),
	false,
	"0",
);

const following = { ...users, total: 1 };
const followers = {
	...users,
	total: 2,
	userList: [
		users.userList[0],
		{
			...users.userList[0],
			user: {
				...users.userList[0].user,
				id: "100099",
				uniqueId: "synthetic.follower",
			},
		},
	],
};

const signedOutAccount = {
	data: { description: "Synthetic: please sign in.", error_code: 1 },
	message: "error",
};

const html = (body) => ({
	status: 200,
	contentType: "text/html; charset=utf-8",
	body: `<!doctype html><html><head><title>TikTok</title></head><body>${body}</body></html>`,
});
const json = (value) => ({
	status: 200,
	contentType: "application/json",
	body: JSON.stringify(value),
});
const refused = () => ({
	status: 200,
	contentType: "application/json",
	body: "",
});

const appPage = (url) => {
	// A collection page (/@<user>/collection/<Name>-<id>) also loads that
	// collection's videos, carrying the app's own sourceType.
	const collection = /\/collection\/.*-([0-9]+)$/.exec(url.pathname)?.[1];
	const own = collection
		? `fetch("/api/collection/item_list/?${CLIENT_QUERY}&collectionId=${collection}&count=30&cursor=0&sourceType=${SOURCE_TYPE}", { credentials: "include" }).catch(() => {});`
		: "";
	return html(`<div id="app">TikTok</div>
<script>
// The web app's own request on load, as www.tiktok.com makes on every page.
fetch("/api/user/settings/?${CLIENT_QUERY}", { credentials: "include" }).catch(() => {});
${own}
</script>`);
};

/** Every API request the connector or the page made: `path?query`. */
export const apiRequests = [];

let loggedIn = true;

function answerApi(url) {
	apiRequests.push(`${url.pathname}${url.search}`);
	const q = url.searchParams;
	if (url.pathname === "/passport/account/info/v2/")
		return json(loggedIn ? account : signedOutAccount);
	// TikTok answers a request without its web client fields with no body.
	if (q.get("aid") !== "1988" || q.get("device_id") === null) return refused();
	if (!loggedIn) return json({ statusCode: 8, status_code: 8, status_msg: "" });
	switch (url.pathname) {
		case "/api/user/settings/":
			return json(settings);
		case "/api/post/item_list/":
			if (q.get("secUid") !== SEC_UID) break;
			if (q.get("cursor") === "0") return json(VIDEOS_PAGE_1);
			if (q.get("cursor") === VIDEOS_PAGE_1.cursor) return json(VIDEOS_PAGE_2);
			break;
		case "/api/favorite/item_list/":
			if (q.get("secUid") === SEC_UID && q.get("cursor") === "0")
				return json(LIKES);
			break;
		case "/api/user/collect/item_list/":
			if (q.get("secUid") === SEC_UID && q.get("cursor") === "0")
				return json(FAVORITES);
			break;
		case "/api/user/collection_list/":
			if (q.get("secUid") === SEC_UID && q.get("cursor") === "0")
				return json(COLLECTIONS);
			break;
		case "/api/collection/item_list/":
			// The app's own value, copied by the connector, is required.
			if (q.get("sourceType") !== SOURCE_TYPE) return refused();
			if (
				q.get("collectionId") === COLLECTION.collectionId &&
				q.get("cursor") === "0"
			)
				return json(COLLECTION_VIDEOS);
			break;
		case "/api/user/list/":
			if (q.get("scene") === "21") return json(following);
			if (q.get("scene") === "67") return json(followers);
			break;
		default:
			break;
	}
	return json({ statusCode: 10201, status_code: 10201, status_msg: "" });
}

export function resolveFixture(raw) {
	const url = new URL(raw);
	if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/passport/"))
		return answerApi(url);
	return appPage(url);
}

export const tiktokFixtures = {
	hosts: /^https:\/\/www\.tiktok\.com\//,
	loginUrl: `${ORIGIN}/login`,
	homeUrl: `${ORIGIN}/profile`,
	resolve: resolveFixture,
	async setLoggedIn(value, page) {
		loggedIn = value;
		if (page) await page.reload({ waitUntil: "load" });
	},
};

/**
 * The same page, but the person's videos list is longer than one run reads
 * (the connector reads 200 pages of a list per run): 205 pages of one video.
 */
export const LONG_VIDEOS_PAGES = 205;
const longVideosPage = (index) =>
	itemPage(
		renumber(posts.itemList.slice(0, 1), 700000 + index),
		index < LONG_VIDEOS_PAGES - 1,
		String(1781900000000 - (index + 1) * 1000),
	);
export const tiktokLongVideosFixtures = {
	...tiktokFixtures,
	resolve(raw) {
		const url = new URL(raw);
		if (url.pathname === "/api/post/item_list/") {
			const q = url.searchParams;
			if (q.get("aid") === "1988" && q.get("secUid") === SEC_UID) {
				apiRequests.push(`${url.pathname}${url.search}`);
				const cursor = q.get("cursor");
				const index =
					cursor === "0"
						? 0
						: Math.round((1781900000000 - Number(cursor)) / 1000);
				if (index >= 0 && index < LONG_VIDEOS_PAGES)
					return json(longVideosPage(index));
			}
		}
		return resolveFixture(raw);
	},
};

/**
 * The same page, but the person's one collection holds more videos than one
 * run reads (the connector reads 200 pages of a list per run): 205 pages of
 * one video each.
 */
export const LONG_COLLECTION_PAGES = 205;
const longCollectionPage = (index) => ({
	...collectionItems,
	itemList: renumber(collectionItems.itemList.slice(0, 1), 800000 + index),
	hasMore: index < LONG_COLLECTION_PAGES - 1,
	cursor: String(1781900000000 - (index + 1) * 1000),
});
export const tiktokLongCollectionFixtures = {
	...tiktokFixtures,
	resolve(raw) {
		const url = new URL(raw);
		if (url.pathname === "/api/collection/item_list/") {
			const q = url.searchParams;
			if (
				q.get("aid") === "1988" &&
				q.get("sourceType") === SOURCE_TYPE &&
				q.get("collectionId") === COLLECTION.collectionId
			) {
				apiRequests.push(`${url.pathname}${url.search}`);
				const cursor = q.get("cursor");
				const index =
					cursor === "0"
						? 0
						: Math.round((1781900000000 - Number(cursor)) / 1000);
				if (index >= 0 && index < LONG_COLLECTION_PAGES)
					return json(longCollectionPage(index));
			}
		}
		return resolveFixture(raw);
	},
};

const STREAMS = [
	"profile",
	"videos",
	"likes",
	"favorites",
	"favorite_collections",
	"collection_items",
	"following",
	"followers",
];

export const pageshimCase = {
	fixtures: tiktokFixtures,
	scopes: STREAMS.map((stream) => `tiktok.${stream}`),
	exportSummary: {
		count: 13,
		label: "records",
		details: {
			profile: 1,
			videos: 3,
			likes: 3,
			favorites: 1,
			favorite_collections: 1,
			collection_items: 1,
			following: 1,
			followers: 2,
		},
	},
	emptyExportSummary: {
		count: 0,
		label: "records",
		details: {
			profile: 0,
			videos: 0,
			likes: 0,
			favorites: 0,
			favorite_collections: 0,
			collection_items: 0,
			following: 0,
			followers: 0,
		},
	},
};
