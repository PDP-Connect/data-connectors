// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
const sample = (name) => readFileSync(new URL("../../../connectors/youtube/__fixtures__/real-shape/" + name + ".html", import.meta.url), "utf8");
const avatar = '<button id="avatar-btn" aria-label="Account menu"></button>';
const html = (body) => ({ status: 200, contentType: "text/html; charset=utf-8", body });
let loggedIn = true;
const withAvatar = (body) => body.replace("<body>", "<body>" + avatar);
export const setLoggedIn = (value) => { loggedIn = value; };
export function resolveFixture(raw) {
	const url = new URL(raw);
	if (!loggedIn) return html('<!doctype html><a href="https://accounts.google.com/ServiceLogin">Sign in</a>');
	if (url.pathname === "/feed/channels") return html(withAvatar(sample("subscriptions-four-source-items")));
	if (url.pathname === "/feed/playlists") return html(withAvatar(sample("playlist-index-view-model")));
	if (url.pathname === "/feed/history") return html(sample("liked-videos-empty-tab").replaceAll("No videos in this playlist", "No watch history"));
	if (url.pathname === "/playlist") return html(withAvatar(sample("watch-later-playlist-items").replaceAll("WL", url.searchParams.get("list"))).replace("</body>", '<h1 id="title">Synthetic playlist</h1></body>'));
	return accountHomeFixture();
}
export const youtubeFixtures = {
	hosts: /^https:\/\/www\.youtube\.com\//,
	resolve: resolveFixture,
	setLoggedIn,
	loginUrl: "https://www.youtube.com/",
	homeUrl: "https://www.youtube.com/",
};
const details = { profile: 1, subscriptions: 4, playlists: 1, playlist_items: 2, likes: 2, watch_later: 2, watch_history: 0 };
export const pageshimCase = {
	fixtures: youtubeFixtures,
	scopes: Object.keys(details).map((s) => "youtube." + s),
	exportSummary: { count: 12, label: "records", details },
	emptyExportSummary: { count: 0, label: "records", details: Object.fromEntries(Object.keys(details).map((s) => [s, 0])) },
};
export function historyPrefixFixture(count = 1) {
	const videos = Array.from({ length: count }, (_, index) => ({ videoRenderer: { videoId: count === 1 ? "synthetic-history" : `synthetic-history-${index}` } }));
	const rows = videos.map(({ videoRenderer: { videoId } }) => `<ytd-video-renderer><a href="/watch?v=${videoId}"></a><h3>Synthetic history</h3></ytd-video-renderer>`).join("");
	const data = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [
		...videos,
		{ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "synthetic-next" } } } },
	] } }] } } } }] } } };
	return html('<!doctype html><html><body>' + avatar + '<ytd-item-section-renderer><div id="header"><span id="title">Today</span></div>' + rows + '<ytd-continuation-item-renderer></ytd-continuation-item-renderer></ytd-item-section-renderer><script>window.ytInitialData=' + JSON.stringify(data) + '</script></body></html>');
}

export function accountHomeFixture(ownChannel = false) {
	const header = '<ytd-active-account-header-renderer><span id="email">synthetic@example.test</span>' +
		(ownChannel ? '<a href="/@synthetic-owner">Your channel</a>' : '') + '</ytd-active-account-header-renderer>';
	// A no-op avatar click must not expose the account identity.
	return html('<!doctype html><html><body>' + avatar + '<script>document.querySelector("#avatar-btn").onclick = () => {' +
		'document.body.insertAdjacentHTML("beforeend", ' + JSON.stringify(header) + ');' +
		'}</script></body></html>');
}
export function ownChannelFixture(raw) {
	const path = new URL(raw).pathname;
	if (path === "/") return accountHomeFixture(true);
	if (path === "/@synthetic-owner") return html('<!doctype html><html><head><link rel="canonical" href="https://www.youtube.com/channel/UCsyntheticOwner"></head><body>' +
		avatar + '<h1>Synthetic owner</h1></body></html>');
	if (path === "/@synthetic-owner/about") return html('<!doctype html><html><body>' + avatar +
		'<ytd-channel-about-metadata-renderer><div id="description">Owner about-page description</div>' +
		'<span>Joined Jan 2, 2020</span><span id="country">Canada</span><span>123 subscribers</span>' +
		'<span>456 views</span><span>7 videos</span></ytd-channel-about-metadata-renderer></body></html>');
	return resolveFixture(raw);
}
// Current YouTube: the avatar menu header has no email text; the Switch account
// view shows the signed-in account's email in its own header, above a list of
// other accounts.
export function switchAccountEmailFixture(raw, handlerOn = "renderer") {
	if (new URL(raw).pathname !== "/") return ownChannelFixture(raw);
	const menu = '<ytd-active-account-header-renderer><span id="email"></span><a href="/@synthetic-owner">Your channel</a></ytd-active-account-header-renderer>' +
		'<ytd-multi-page-menu-renderer><ytd-compact-link-renderer id="switch"><a id="endpoint"><span id="label">Switch account</span></a></ytd-compact-link-renderer></ytd-multi-page-menu-renderer>';
	const view = '<ytd-google-account-header-renderer><yt-formatted-string id="email">synthetic@example.test</yt-formatted-string></ytd-google-account-header-renderer>' +
		'<ytd-account-item-renderer><span id="email">other-account@example.test</span></ytd-account-item-renderer>';
	return html('<!doctype html><html><body>' + avatar + '<script>document.querySelector("#avatar-btn").onclick = () => {' +
		'document.body.insertAdjacentHTML("beforeend", ' + JSON.stringify(menu) + ');' +
		'document.querySelector(' + JSON.stringify(handlerOn === "anchor" ? "#switch a#endpoint" : "#switch") + ').onclick = () => document.body.insertAdjacentHTML("beforeend", ' + JSON.stringify(view) + ');' +
		'}</script></body></html>');
}
export function historyEvidenceLossFixture(kind) {
	let body = sample("liked-videos-empty-tab").replaceAll("No videos in this playlist", "No watch history");
	const login = '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>';
	if (kind === "login-wall") body = body.replace(avatar, login);
	else if (kind === "consent-wall") body = body.replace("</body>", '<div id="consent-bump">Consent required</div></body>');
	else {
		if (!["evidence-mid-read", "session-mid-read"].includes(kind)) throw new Error("Unknown history loss fixture");
		// Trigger during the actual row read, after the first empty proof, without
		// timing races or replacing collector return values. Restore the DOM method.
		body = body.replace("</body>", '<script>(' + (() => {
			const original = document.querySelectorAll;
			document.querySelectorAll = function(selector) {
				const rows = original.call(this, selector);
				if (selector === "ytd-item-section-renderer") {
					document.querySelectorAll = original;
					if (LOSS_KIND === "evidence-mid-read") {
						window.ytInitialData = null;
						original.call(document, "script").forEach(node => node.remove());
					} else {
						document.querySelector("#avatar-btn").remove();
						document.body.insertAdjacentHTML("beforeend", LOGIN_WALL);
					}
				}
				return rows;
			};
		}).toString().replaceAll("LOSS_KIND", JSON.stringify(kind)).replaceAll("LOGIN_WALL", JSON.stringify(login)) + ')()</script></body>');
	}
	return html(body);
}

// A signed-in history page whose list continues through in-page browse
// requests. `pages` maps a continuation token to the response for it.
const historyLockup = (id) => ({ lockupViewModel: { contentId: id, contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
	metadata: { lockupMetadataViewModel: { title: { content: "Synthetic " + id } } } } });
const historySection = (label, ids) => ({ itemSectionRenderer: {
	header: { itemSectionHeaderRenderer: { title: { simpleText: label } } }, contents: ids.map(historyLockup) } });
const historyNext = (token) => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
const signedInContext = { responseContext: { mainAppWebResponseContext: { loggedOut: false } } };
export const historyBrowsePage = (ids, token = null, label = "Yesterday") => ({ ...signedInContext,
	onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [
		historySection(label, ids), ...(token ? [historyNext(token)] : [])] } }] });
export function historyWalkFixtures({ first, firstToken, pages = {}, requests = [] }) {
	const data = { ...signedInContext, contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true,
		content: { sectionListRenderer: { contents: [historySection("Today", first), ...(firstToken ? [historyNext(firstToken)] : [])] } } } }] } } };
	const config = { INNERTUBE_CONTEXT: { client: { clientName: "WEB", clientVersion: "2.20261201" } },
		INNERTUBE_API_KEY: "synthetic-key", INNERTUBE_CONTEXT_CLIENT_NAME: 1, INNERTUBE_CLIENT_VERSION: "2.20261201", SESSION_INDEX: 0 };
	const rows = first.map((id) => '<ytd-video-renderer><a href="/watch?v=' + id + '"></a><h3>Synthetic</h3></ytd-video-renderer>').join("");
	const history = html('<!doctype html><html><body>' + avatar +
		'<ytd-item-section-renderer><div id="header"><span id="title">Today</span></div>' + rows + '</ytd-item-section-renderer>' +
		'<script>document.cookie = "SAPISID=synthetic-sapisid; path=/";' +
		'window.ytcfg = { data_: ' + JSON.stringify(config) + ', get(key) { return this.data_[key]; } };' +
		'window.ytInitialData = ' + JSON.stringify(data) + '</script></body></html>');
	return {
		...youtubeFixtures,
		resolve: (raw, request) => {
			const url = new URL(raw);
			if (url.pathname === "/feed/history") return history;
			if (url.pathname === "/youtubei/v1/browse") {
				const token = JSON.parse(request?.postData ?? "{}").continuation;
				requests.push({ token, authorization: request?.headers?.authorization ?? null });
				const response = pages[token];
				if (typeof response === "number") return { status: response, contentType: "text/plain", body: "error" };
				return response ? { status: 200, contentType: "application/json", body: JSON.stringify(response) }
					: { status: 404, contentType: "text/plain", body: "unknown token" };
			}
			return resolveFixture(raw);
		},
	};
}
