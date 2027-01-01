#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP WhatsApp (web) connector: chats, messages, contacts and groups, read
 * from the signed-in web.whatsapp.com page's own in-page stores.
 *
 * The connector runs inside a tab the host provides. When that tab is not
 * signed in, ensureSession hands it to the person to scan the QR code from
 * their phone (Linked devices) and waits for the client to know its own user
 * before collecting. It
 * talks to the page's own modules (WAWebCollections.Chat,
 * WAWebDBMessageFindLocal, WAWebGroupMetadataCollection and the contact
 * store) through the page's module loader, the way the app itself calls them.
 * Every script runs in the page's MAIN world: an isolated world (the browser
 * runtime's default for evaluate) does not see the app's `window.require`, so
 * the stores are unreachable from it. Nothing is reverse-engineered on the
 * wire and no credential leaves the page.
 *
 * Read-only by construction: every call except the single on-demand history
 * request per chat is a read of the page's local stores. The history request
 * (HISTORY_SYNC_ON_DEMAND) is what the UI's "get older messages from your
 * phone" button does, once per chat that needs it and only to read that chat's
 * own history.
 *
 * Streams and their end signals:
 *   - chats: one record per chat in the page's chat collection; the list ends
 *     when the collection's own id set stops growing between reads.
 *   - messages: child of chats with parent_detail_accounting; per chat, the
 *     newest messages the client holds in memory plus older ones paged back
 *     with msgFindBefore until its own short page, always anchored on the
 *     client's own message keys. Every message the local store holds is
 *     emitted. Under a time_range with `since` the walk stops after a full
 *     page that is wholly older than `since`, and a chat whose own last
 *     activity is older than `since` is not walked at all; under `resources`
 *     only the chats the requested message ids name are walked, each until
 *     its requested ids are found. A chat whose walk cannot complete, or whose history state
 *     still says messages remain on the phone after this run's on-demand
 *     history request (0, 2 or 4) or can never be answered (state 5, no
 *     access), then gets a visible DETAIL_GAP for that remainder, never a
 *     silent omission.
 *   - contacts: only contacts that appear in the owner's chats or groups.
 *   - groups: one record per group in the page's group metadata collection.
 */

import { isMainModule, resourceSet } from "@pdpp/connector-protocol";
import {
	BrowserHandoffReadinessTimedOutError,
	manualBrowserLogin,
} from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildDetailCoverageMessage,
	createConnectorFailure,
	type EnsureSessionArgs,
	emitDetailCoverage,
	emitDetailGap,
	type ProbeSessionArgs,
	type RecordData,
	runConnector,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	moreToCome,
	placeMoved,
} from "../../packages/polyfill-connectors/src/more-to-come.ts";
import {
	isOutsideTimeRange,
	parseIsoInstant,
} from "../../packages/polyfill-connectors/src/time-range.ts";
import type { BackupImport } from "./backup-import.ts";
import {
	type BackupMark,
	messageKey,
	parseBackupMark,
	parseMediaMark,
} from "./backup-mark.ts";
import type { Upload } from "./backup-media.ts";
import type { BackupChat } from "./backup-read.ts";
import {
	buildChat,
	buildContact,
	buildGroup,
	buildMessage,
	canRequestHistory,
	chatKind,
	END_OF_HISTORY_TRANSFER_NAMES,
	historyIsWhole,
	historyRemainsOnPhone,
	needsHistoryRequest,
	parseChatsPage,
	parseChatWalk,
	parseContactsPage,
	parseGroupsPage,
	parseHistoryAck,
	parseStoresReadiness,
	parseSyncState,
	type SyncState,
	secondsToIso,
	storesReady,
	syncSettled,
	TextTally,
	type WaChat,
	type WaContact,
	type WaGroup,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

const WHATSAPP_ORIGIN = "https://web.whatsapp.com";
const WHATSAPP_HOME_URL = `${WHATSAPP_ORIGIN}/`;
export const WHATSAPP_LOGIN_MESSAGE = [
	"WhatsApp on this phone: choose to log in with your phone number on WhatsApp’s page and enter your number. A code appears.",
	"In WhatsApp, tap the three dots (on an iPhone: Settings), then Linked devices > Link a device > Link with phone number instead. Type the code, then come back here.",
	"WhatsApp on another phone: open Linked devices > Link a device there and scan the code. Then come back here.",
	"The link brings your new messages. Older ones come from a backup, if you add one.",
].join("\n");

const CHATS = "chats";
const MESSAGES = "messages";
const CONTACTS = "contacts";
const GROUPS = "groups";

/** The app's own page size for msgFindBefore. */
export const MESSAGE_PAGE_SIZE = 50;
/** One in-page walk chunk reads at most this many local pages. */
const MAX_CHUNK_PAGES = 40;
/** How long to wait for the page's own module stores to be ready. */
const STORE_WAIT_ATTEMPTS = 40;
const STORE_WAIT_MS = 1_500;
/** Version of the streams' cursors. */
const CURSOR_VERSION = 2;

/** Portable recovery hints (Collection Profile 5.5). */
const RETRY_BY_RUNTIME = { action: "retry_by_runtime", retryable: true };
const RETRY_ON_UPGRADE = {
	action: "retry_on_connector_upgrade",
	retryable: false,
};

/** The collection's pacing, overridable so tests do not sleep. */
export interface CollectionTimings {
	/** Reads of the chat list until its id set stops growing. */
	settleAttempts: number;
	settleMs: number;
	/** Reads of the chat list while a chat's on-demand history settles. */
	historyAttempts: number;
	historyMs: number;
	/**
	 * Reads of the client's sync state right after a phone linked this
	 * browser in this run, while the client downloads its chats from the
	 * phone. Unset means the defaults below.
	 */
	initialSyncAttempts?: number;
	initialSyncMs?: number;
	/** Every this many initial-sync reads, one progress message. */
	initialSyncProgressEvery?: number;
	/**
	 * Reads, initialSyncMs apart, while the phone sends its first history: how
	 * many in a row may show no new part, and how many in all.
	 */
	firstHistoryStallReads?: number;
	firstHistoryReads?: number;
	/**
	 * Reads of the page while it boots again after reloading mid-run, before
	 * the interrupted read is retried. Unset means the store wait's own
	 * attempts and interval.
	 */
	reloadAttempts?: number;
	reloadMs?: number;
}

export const DEFAULT_TIMINGS: CollectionTimings = {
	settleAttempts: 12,
	settleMs: 1_500,
	historyAttempts: 20,
	historyMs: 1_500,
	// Up to five minutes for a freshly linked client's first sync.
	initialSyncAttempts: 100,
	initialSyncMs: 3_000,
	initialSyncProgressEvery: 10,
	// WhatsApp itself calls the transfer paused after two minutes without a
	// part, so five minutes without one is a phone that is not sending. Two
	// hours in all stays well inside what a host gives one run.
	firstHistoryStallReads: 100,
	firstHistoryReads: 2_400,
};

/** The progress line shown while the phone sends its first history. */
export const FIRST_HISTORY_MESSAGE =
	"Your phone is still sending your messages to WhatsApp. Keep WhatsApp open on your phone";

/** The progress line shown while a freshly linked client syncs. */
export const INITIAL_SYNC_MESSAGE =
	"WhatsApp is syncing your chats from your phone";

/** What the store helpers need from a page: run a script string in it. */
export interface ScriptRunner {
	evaluate(script: string): Promise<unknown>;
}

type Page = BrowserCollectContext["page"];

/** The evaluate the main-world wrapper needs, structurally. */
export type MainWorldPage = { evaluate: Page["evaluate"] };

/**
 * Runs scripts in the page's MAIN world. The app's module loader
 * (`window.require`) is an expando property of the page's own window, which
 * an isolated world (the browser runtime's default for evaluate) does not
 * have, so the WhatsApp Web stores are only reachable from the main world.
 */
export function mainWorld(page: MainWorldPage): ScriptRunner {
	const target = page as unknown as {
		evaluate(
			expression: string,
			arg: undefined,
			options: undefined,
			isolatedContext: false,
		): Promise<unknown>;
	};
	return {
		evaluate: (script) => target.evaluate(script, undefined, undefined, false),
	};
}

// ─── The page's own WhatsApp Web stores ──────────────────────────────────

/**
 * Refuse anything but the page's own read methods, and the one history request
 * the source permits. This is the whole write surface, and it only writes what
 * the UI's "get older messages from your phone" button writes.
 */
export function assertReadOnlyCall(
	method:
		| "listChats"
		| "readChatMessages"
		| "listContacts"
		| "listGroups"
		| "sendHistorySyncOnDemand",
	params: Record<string, unknown>,
): void {
	if (method !== "sendHistorySyncOnDemand") return;
	if (typeof params.chatId !== "string" || params.chatId === "") {
		throw createConnectorFailure(
			"whatsapp_web_refused_call",
			"chatId required for the on-demand history request",
			{ retryable: false, recoveryHint: RETRY_ON_UPGRADE },
		);
	}
}

/** The page's wid-to-string helper, shared by every store script. */
const WID_FN = `const w = (x) => x == null ? null : typeof x === "string" ? x : String(x._serialized ?? x.toString());`;

/**
 * Page code that stops a read when a module it needs is not there. The app is
 * then not loaded: it has just reloaded, for example because its phone
 * unlinked it. isPageReloadError knows this error, so the read waits for the
 * app and tries again.
 */
const needs = (module: string, part: string) =>
	`{ let found = null; try { found = window.require("${module}"); } catch {} if (!found || !found.${part}) throw new Error("whatsapp_web_module_missing ${module}"); }`;

/**
 * The page's message-model-to-row mapping, shared by the in-memory read and
 * the local walk. It reads only the metadata fields the streams declare: the
 * media key, encrypted hashes and paths, and other secret fields the models
 * also carry are never named here, so they are never read and never emitted.
 */
const MESSAGE_ROW_MAPPER = `
// A person has two ids, the phone number and WhatsApp's own; the app moves from
// the first to the second. The second is used wherever the app knows it, so that
// a message keeps its id. The owner's own message needs no author in its id.
const person = (x) => {
	const id = w(x);
	if (id === null || !id.endsWith("@c.us")) return id;
	try { return w(window.require("WAWebLidMigrationUtils").toUserLid(x)) ?? id; } catch { return id; }
};
const messageId = (k) => k && k.id && k.remote
	? String(!!k.fromMe) + "_" + (/@(c\\.us|lid)$/.test(chatId) ? chatId : w(k.remote)) + "_" + k.id + (!k.fromMe && k.participant ? "_" + person(k.participant) : "")
	: w(k);
const mapRow = (m) => ({
	id: messageId(m.id),
	from_me: !!(m.id && m.id.fromMe),
	remote: w(m.id && m.id.remote),
	author: person(m.author ?? (m.id && m.id.participant)),
	type: m.type,
	subtype: m.subtype ?? null,
	body: ["chat"].includes(m.type) ? m.body ?? null : null,
	caption: m.caption ?? null,
	t: m.t,
	quoted_id: w(m.quotedStanzaID),
	quoted_participant: w(m.quotedParticipant),
	mimetype: m.mimetype ?? null,
	size: m.size ?? null,
	filename: m.filename ?? null,
	duration: m.duration ?? null,
	is_forwarded: !!m.isForwarded,
	star: !!m.star,
	ack: m.ack ?? null,
	is_view_once: !!m.isViewOnce,
	call_duration: m.callDuration ?? null,
	call_outcome: m.callOutcome ?? null,
	is_video_call: m.isVideoCall ?? null,
	poll_name: m.pollName ?? null,
	lat: m.lat ?? null,
	lng: m.lng ?? null,
	loc: m.loc ?? null,
	event_name: m.eventName ?? null,
	vcard_name: m.vcardFormattedName ?? null,
	vcards: Array.isArray(m.vcardList) ? m.vcardList.map((c) => (c && c.vcard) ?? null) : null,
	title: m.title ?? null,
	description: m.description ?? null,
	url: null,
});`;

/**
 * The readiness probe: plain flags about the page's own module stores. The
 * module objects themselves cannot cross the evaluate boundary (they are live,
 * circular structures), so the probe reports what is callable instead.
 */
export const STORES_SCRIPT = `
(() => {
	const mod = (name) => { try { return window.require(name); } catch { return null; } };
	const collections = mod("WAWebCollections");
	const find = mod("WAWebDBMessageFindLocal");
	const send = mod("WAWebSendNonMessageDataRequest");
	const has = (c, name) => !!(c && c[name] && typeof c[name].getModelsArray === "function");
	return {
		require_function: typeof window.require === "function",
		chats: has(collections, "Chat"),
		contacts: has(collections, "Contact"),
		groups: has(collections, "WAWebGroupMetadataCollection"),
		find_messages: !!(find && typeof find.msgFindBefore === "function"),
		send_request: !!(send && typeof send.sendPeerDataOperationRequest === "function"),
	};
})()
`;

/** A read of the page's chat collection, mapped to the observed plain shape. */
export async function listChats(page: ScriptRunner): Promise<unknown> {
	assertReadOnlyCall("listChats", {});
	return page.evaluate(`
	(() => {
		${WID_FN}
		${needs("WAWebCollections", "Chat")}
		const { Chat } = window.require("WAWebCollections");
		const K = (() => { try { return window.require("WAWebChatConstants").ConversationEndOfHistoryTransferModelPropType; } catch { return null; } })();
		const names = K ? Object.getOwnPropertyNames(K) : null;
		const FALLBACK = ${JSON.stringify(END_OF_HISTORY_TRANSFER_NAMES)};
		const st = (v) => {
			if (v == null) return null;
			const name = names ? names.find((k) => K[k] === v) : null;
			if (name != null) return name;
			return FALLBACK[String(v)] ?? String(v);
		};
		return Chat.getModelsArray().map((c) => ({
			id: w(c.id),
			server: w(c.server ?? (c.id && c.id.server)),
			title: c.formattedTitle ?? null,
			t: c.t ?? null,
			archive: !!c.archive,
			pin: c.pin ?? null,
			mute_expiration: c.muteExpiration ?? null,
			unread_count: c.unreadCount ?? 0,
			read_only: !!c.isReadOnly,
			history_state: st(c.endOfHistoryTransferType),
			msgs_in_memory: c.msgs ? c.msgs.getModelsArray().length : 0,
		}));
	})()
	`);
}

/**
 * One chunk of a chat's message walk, in one in-page script. The local
 * store's `msgFindBefore` takes its anchor as the message model's own key
 * object, which cannot cross the evaluate boundary, so the paging lives in
 * the page, a chunk of at most MAX_CHUNK_PAGES pages per call.
 *
 * Anchors are only ever the client's own keys: the first is the newest
 * message the chat holds in memory, and each next one is the oldest message
 * of the page before (the store answers each page oldest first, strictly
 * before its anchor). Between chunks the next anchor (the key object the
 * store itself returned) waits in a page-side map keyed by chat id and the
 * walk's token, and is dropped when the walk ends; it is never rebuilt from
 * a string. A chat with activity but nothing in memory has no key to page
 * back from; the walk says so (`stop: "no_anchor"`) and never makes one up.
 *
 * With `sinceMs` (a time_range's start, epoch milliseconds) the walk also
 * ends, `complete` with `stop: "before_since"`, after a full page whose every
 * message is older than that start: the store pages strictly backward, so
 * nothing older can fall inside the window.
 *
 * The first chunk (`token` null) also returns the in-memory messages. Each
 * chunk returns the older rows it read, `more: true` when it stopped only
 * because its page budget ran out (the caller asks for the next chunk with
 * the returned token), or `complete` true when it ended on the store's own
 * short page, with `stop` naming why it ended.
 */
export async function readChatMessages(
	page: ScriptRunner,
	chatId: string,
	token: string | null = null,
	sinceMs: number | null = null,
): Promise<unknown> {
	assertReadOnlyCall("readChatMessages", { chatId });
	return page.evaluate(`
	(async () => {
		${WID_FN}
		${MESSAGE_ROW_MAPPER}
		const chatId = ${JSON.stringify(chatId)};
		const resumeToken = ${JSON.stringify(token)};
		const sinceMs = ${JSON.stringify(sinceMs)};
		const PAGE_SIZE = ${MESSAGE_PAGE_SIZE};
		const MAX_PAGES = ${MAX_CHUNK_PAGES};
		const walks = (globalThis.__pdppWhatsAppWebWalks = globalThis.__pdppWhatsAppWebWalks || new Map());
		${needs("WAWebCollections", "Chat")}
		const { Chat } = window.require("WAWebCollections");
		${needs("WAWebDBMessageFindLocal", "msgFindBefore")}
		const { msgFindBefore } = window.require("WAWebDBMessageFindLocal");
		const chat = Chat.get(chatId);
		// The owner's own id, in the same addressing (phone number or lid) as
		// the chat, so a one-to-one chat's two authors read alike.
		const me = (() => { try { const M = window.require("WAWebUserPrefsMeUser"); const pn = M.getMaybeMePnUser(); const lid = M.getMaybeMeLidUser(); return w(chat && chat.id && chat.id.server === "c.us" ? (pn ?? lid) : (lid ?? pn)); } catch { return null; } })();
		const done = (fields) => { if (resumeToken !== null) walks.delete(chatId + "|" + resumeToken); return { chat_id: chatId, me_id: me, more: false, token: null, ...fields }; };
		if (!chat) return done({ status: 404, memory: [], messages: [], complete: false, anchored: false, stop: "status" });
		let memory = [];
		let anchor = null;
		if (resumeToken === null) {
			const memoryModels = chat.msgs ? chat.msgs.getModelsArray() : [];
			memory = memoryModels.map(mapRow);
			let anchorModel = null;
			for (const m of memoryModels) {
				if (m && m.id && (anchorModel == null || (m.t ?? 0) >= (anchorModel.t ?? 0))) anchorModel = m;
			}
			if (anchorModel == null) {
				const empty = !chat.t;
				return done({ status: 200, memory, messages: [], complete: empty, anchored: false, stop: empty ? "empty" : "no_anchor" });
			}
			anchor = anchorModel.id;
		} else {
			anchor = walks.get(chatId + "|" + resumeToken) ?? null;
			if (anchor == null) return done({ status: 200, memory, messages: [], complete: false, anchored: false, stop: "lost_anchor" });
		}
		const out = [];
		for (let page = 0; page < MAX_PAGES; page++) {
			const r = await msgFindBefore({ anchor: anchor, count: PAGE_SIZE });
			const status = r && typeof r.status === "number" ? r.status : 0;
			if (status !== 200) {
				return done({ status, memory, messages: out, complete: false, anchored: true, stop: "status" });
			}
			if (!Array.isArray(r.messages)) {
				return done({ status: 200, memory, messages: out, complete: false, anchored: true, stop: "missing_messages" });
			}
			const rows = r.messages;
			for (const m of rows) out.push(mapRow(m));
			if (rows.length < PAGE_SIZE) {
				return done({ status: 200, memory, messages: out, complete: true, anchored: true, stop: "short_page" });
			}
			// The store answers each page strictly before its anchor, in the
			// chat's own message order, and that order follows the messages'
			// timestamps \`t\` (the app sorts a chat by them). So once a full
			// page is wholly older than the window's start, every older page
			// is too: the window is covered and the walk stops here. A message
			// with no \`t\` keeps the page from counting as wholly older.
			if (sinceMs !== null && rows.every((m) => typeof m.t === "number" && m.t * 1000 < sinceMs)) {
				return done({ status: 200, memory, messages: out, complete: true, anchored: true, stop: "before_since" });
			}
			const oldest = rows[0];
			if (!oldest || !oldest.id || w(oldest.id) === w(anchor)) {
				return done({ status: 200, memory, messages: out, complete: false, anchored: true, stop: "no_progress" });
			}
			anchor = oldest.id;
		}
		const next = resumeToken ?? String(Date.now()) + "-" + String(Math.random()).slice(2);
		walks.set(chatId + "|" + next, anchor);
		return { chat_id: chatId, status: 200, memory, messages: out, complete: false, anchored: true, stop: "chunk", me_id: me, more: true, token: next };
	})()
	`);
}

/**
 * Drop a walk's page-side anchor when the connector stops walking a chat
 * before the walk ended on its own (its chunk budget ran out).
 */
export async function releaseChatWalk(
	page: ScriptRunner,
	chatId: string,
	token: string,
): Promise<unknown> {
	assertReadOnlyCall("readChatMessages", { chatId });
	return page.evaluate(`
	(() => {
		const walks = globalThis.__pdppWhatsAppWebWalks;
		if (walks) walks.delete(${JSON.stringify(`${chatId}|${token}`)});
		return true;
	})()
	`);
}

/**
 * A read of the page's contact collection, filtered to the ids this run's
 * chats and group participants hold — only contacts that appear in the
 * owner's chats or groups.
 */
export async function listContacts(
	page: ScriptRunner,
	ids: readonly string[],
): Promise<unknown> {
	assertReadOnlyCall("listContacts", { ids });
	if (ids.length === 0) return [];
	return page.evaluate(`
	(() => {
		${WID_FN}
		${needs("WAWebCollections", "Contact")}
		const { Contact } = window.require("WAWebCollections");
		const wanted = new Set(${JSON.stringify(ids)});
		return Contact.getModelsArray().filter((c) => wanted.has(w(c.id))).map((c) => ({
			id: w(c.id),
			name: c.name ?? null,
			short_name: c.shortName ?? c.short_name ?? null,
			push_name: c.pushname ?? c.pushName ?? null,
			is_business: !!c.isBusiness,
			verified_name: c.verifiedName ?? null,
		}));
	})()
	`);
}

/** A read of the page's group metadata collection. */
export async function listGroups(page: ScriptRunner): Promise<unknown> {
	assertReadOnlyCall("listGroups", {});
	return page.evaluate(`
	(() => {
		${WID_FN}
		${needs("WAWebCollections", "WAWebGroupMetadataCollection")}
		const { WAWebGroupMetadataCollection } = window.require("WAWebCollections");
		return WAWebGroupMetadataCollection.getModelsArray().map((g) => ({
			id: w(g.id),
			subject: g.subject ?? null,
			creation: g.creation ?? null,
			owner: w(g.owner),
			announce: !!g.announce,
			restrict: !!g.restrict,
			participants: g.participants ? g.participants.getModelsArray().map((p) => ({ id: w(p.id), is_admin: !!p.isAdmin, is_super_admin: !!p.isSuperAdmin })) : null,
		}));
	})()
	`);
}

/**
 * How long the page waits for the phone to answer an on-demand history
 * request before it reports the request as sent but unacknowledged.
 */
const HISTORY_SEND_ACK_MS = 5_000;

/**
 * The single on-demand history request a chat may get, the same one the UI's
 * "get older messages from your phone" button sends. Gated by the app's own
 * history-sync-on-demand switch, sent only when that switch verifiably reads
 * true; a gate that cannot be read, or a failure to send, is reported as
 * `{sent: false}` so the caller can gap the chat visibly instead of guessing.
 */
export async function sendHistorySyncOnDemand(
	page: ScriptRunner,
	chatId: string,
	ackMs: number = HISTORY_SEND_ACK_MS,
): Promise<unknown> {
	assertReadOnlyCall("sendHistorySyncOnDemand", { chatId });
	return page.evaluate(`
	(async () => {
		// Only a verified true sends: a gate that throws or answers anything
		// else means the request is not sent and the chat is gapped.
		let gate;
		try { gate = window.require("WAWebSyncGatingUtils").isHistorySyncOnDemandEnabled(); } catch { return { sent: false, reason: "history_sync_on_demand_gate_unverified" }; }
		// Off is also what the app says until the phone has sent its feature list.
		if (gate === false) { try { if (window.require("WAWebPrimaryFeaturesModel").PrimaryFeatures.hasReceivedFeatures() === false) return { sent: false, reason: "history_sync_on_demand_not_announced" }; } catch {} }
		if (gate !== true) return { sent: false, reason: gate === false ? "history_sync_on_demand_disabled" : "history_sync_on_demand_gate_unverified" };
		const sendPeerDataOperationRequest = window.require("WAWebSendNonMessageDataRequest").sendPeerDataOperationRequest;
		const HISTORY_SYNC_ON_DEMAND = window.require("WAWebProtobufsE2E.pb").Message$PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND;
		// The request's promise settles only when the phone answers, which
		// may be never: wait for it a short, fixed time. A request still
		// pending then was dispatched; the caller's bounded re-read of the
		// chat decides whether its history arrived.
		let request;
		try {
			request = Promise.resolve(sendPeerDataOperationRequest(HISTORY_SYNC_ON_DEMAND, { chatId: ${JSON.stringify(chatId)} }));
		} catch {
			return { sent: false, reason: "history_sync_on_demand_send_failed" };
		}
		let timer;
		const pending = new Promise((resolve) => { timer = setTimeout(() => resolve("pending"), ${JSON.stringify(ackMs)}); });
		const settled = request.then(() => "acknowledged", () => "failed");
		const outcome = await Promise.race([settled, pending]);
		clearTimeout(timer);
		if (outcome === "failed") return { sent: false, reason: "history_sync_on_demand_send_failed" };
		return { sent: true, acknowledged: outcome === "acknowledged" };
	})()
	`);
}

/**
 * The client's own sync state, as plain values: the socket stream's mode
 * (WAWebStreamModel: `MAIN` once the client runs normally, `QR` when it is
 * signed out) and whether the offline resume, the catch-up of what arrived
 * while the client was away, has completed (WAWebOfflineHandler). The chat
 * inventory is only taken as complete once both say the client has caught up.
 */
export const SYNC_SCRIPT = `
(() => {
	const mod = (name) => { try { return window.require(name); } catch { return null; } };
	const streamModel = mod("WAWebStreamModel");
	const offline = mod("WAWebOfflineHandler");
	let mode = null;
	try { mode = streamModel && streamModel.Stream && typeof streamModel.Stream.mode === "string" ? streamModel.Stream.mode : null; } catch { mode = null; }
	let resume = null;
	try { const h = offline && offline.OfflineMessageHandler; resume = h && typeof h.isResumeComplete === "function" ? h.isResumeComplete() === true : null; } catch { resume = null; }
	// The first history: the phone sends it in parts after it links a browser,
	// long after the client runs normally. WhatsApp notes here when the last
	// part was stored; its progress bar reads the same place.
	let history = null;
	let mark = null;
	try {
		const prefs = mod("WAWebUserPrefsHistorySync");
		const status = prefs.getHistorySyncStatus();
		if (status == null) history = "not_started";
		else if (typeof status.then !== "function") history = status.recentCompleted === true || status.fullCompleted === true ? "done" : "arriving";
		const part = (name) => { try { return prefs[name]() ?? null; } catch { return null; } };
		mark = JSON.stringify([part("getLastHistorySyncedChunk"), part("getRecentSyncSingleChunkStatus"), part("getHistorySyncTotalProcessedMessageCount")]).slice(0, 2000);
	} catch { history = null; }
	return { mode: mode, resume_complete: resume, history: history, history_mark: mark };
})()
`;

/** A read of the client's own sync state. */
export async function readSyncState(page: ScriptRunner): Promise<unknown> {
	return page.evaluate(SYNC_SCRIPT);
}

/** Read-only access to the page's own WhatsApp Web stores. */
export interface WhatsAppWebStores {
	listChats(): Promise<unknown>;
	syncState(): Promise<unknown>;
	readChatMessages(
		chatId: string,
		token?: string | null,
		sinceMs?: number | null,
	): Promise<unknown>;
	releaseChatWalk(chatId: string, token: string): Promise<unknown>;
	listContacts(ids: readonly string[]): Promise<unknown>;
	listGroups(): Promise<unknown>;
	sendHistorySyncOnDemand(chatId: string): Promise<unknown>;
}

export class WhatsAppWebStore implements WhatsAppWebStores {
	private readonly page: ScriptRunner;
	constructor(page: ScriptRunner) {
		this.page = page;
	}
	listChats(): Promise<unknown> {
		return listChats(this.page);
	}
	syncState(): Promise<unknown> {
		return readSyncState(this.page);
	}
	readChatMessages(
		chatId: string,
		token: string | null = null,
		sinceMs: number | null = null,
	): Promise<unknown> {
		return readChatMessages(this.page, chatId, token, sinceMs);
	}
	releaseChatWalk(chatId: string, token: string): Promise<unknown> {
		return releaseChatWalk(this.page, chatId, token);
	}
	listContacts(ids: readonly string[]): Promise<unknown> {
		return listContacts(this.page, ids);
	}
	listGroups(): Promise<unknown> {
		return listGroups(this.page);
	}
	sendHistorySyncOnDemand(chatId: string): Promise<unknown> {
		return sendHistorySyncOnDemand(this.page, chatId);
	}
}

/**
 * True for the errors a page read raises while the page reloads under it:
 * the app's module loader or one of its modules is not there yet on the new
 * document, or the document the read ran in is gone. A closed page or browser
 * is not one of them; that ends the run as before.
 */
export function isPageReloadError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /window\.require is not a function|whatsapp_web_module_missing|Execution context was destroyed|Cannot find context with specified id|frame was detached/i.test(
		message,
	);
}

/** How many mid-run page reloads one run recovers from before it stops. */
const MAX_PAGE_RELOADS = 3;

/** When the run began and the app's build version then, for reload diagnostics. */
export interface RunStart {
	startedMs: number;
	version: string | null;
	/** Private comparison only; never emitted or logged. */
	account: OwnAccount;
}

/** The screen a reload landed on; see PAGE_CONTEXT_SCRIPT. */
type LandingScreen = "main" | "qr" | "takeover" | "unknown";

interface PageContext {
	version: string | null;
	screen: LandingScreen;
}

const UNKNOWN_PAGE_CONTEXT: PageContext = { version: null, screen: "unknown" };

/**
 * The app's build version and the screen it shows: "takeover" when its
 * socket is in the CONFLICT state, which is what WhatsApp Web shows as "open
 * in another window" (whatsapp-web.js treats the same state as a takeover);
 * "main" when the client knows its own user; "qr" when it shows its sign-in
 * QR code; otherwise "unknown". Takeover is checked first because a client
 * that another window took over still knows its user. It reads no chat,
 * contact or message, and returns no user id.
 */
export const PAGE_CONTEXT_SCRIPT = `
(() => {
	const req = window.require;
	const mod = (name) => { try { return typeof req === "function" ? req(name) : null; } catch { return null; } };
	let version = null;
	try { const build = mod("WAWebBuildConstants"); version = (build && build.VERSION_STR) || (window.Debug && window.Debug.VERSION) || null; } catch { version = null; }
	let screen = "unknown";
	try {
		const socket = mod("WAWebSocketModel");
		const states = mod("WAWebSocketConstants");
		const conflict = states && states.SOCKET_STATE ? states.SOCKET_STATE.CONFLICT : undefined;
		if (typeof conflict === "string" && socket && socket.Socket && socket.Socket.state === conflict) screen = "takeover";
	} catch {}
	if (screen === "unknown") {
		const me = mod("WAWebUserPrefsMeUser");
		try { if (me && (me.getMaybeMePnUser() || me.getMaybeMeLidUser())) screen = "main"; } catch {}
	}
	if (screen === "unknown") {
		let mode = null;
		try { const stream = mod("WAWebStreamModel"); mode = stream && stream.Stream ? stream.Stream.mode : null; } catch { mode = null; }
		if (mode === "QR" || document.querySelector("div[data-ref] canvas, canvas[aria-label*='QR' i], canvas[aria-label*='scan' i]")) screen = "qr";
	}
	return { version: typeof version === "string" ? version : null, screen };
})()
`;

/** A build version is digits and dots; anything else is treated as unreadable. */
const BUILD_VERSION = /^\d{1,6}(?:\.\d{1,12}){1,3}$/;

export function parsePageContext(value: unknown): PageContext {
	if (typeof value !== "object" || value === null) return UNKNOWN_PAGE_CONTEXT;
	const { version, screen } = value as { version?: unknown; screen?: unknown };
	return {
		version:
			typeof version === "string" && BUILD_VERSION.test(version)
				? version
				: null,
		screen:
			screen === "main" ||
			screen === "qr" ||
			screen === "takeover" ||
			screen === "unknown"
				? screen
				: "unknown",
	};
}

/** One read of the page context; a page that can not answer is "unknown". */
async function readPageContext(page: ScriptRunner): Promise<PageContext> {
	try {
		return parsePageContext(await page.evaluate(PAGE_CONTEXT_SCRIPT));
	} catch {
		return UNKNOWN_PAGE_CONTEXT;
	}
}

type ReloadOutcome = "recovered" | "gave_up" | "signed_out" | "takeover";

function reloadOutcome(error: unknown): ReloadOutcome {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? error.code
			: undefined;
	if (code === AUTH_FAILED_CODE) return "signed_out";
	if (code === OPENED_ELSEWHERE_CODE) return "takeover";
	return "gave_up";
}

/**
 * The app's history-sync-on-demand switch, read once at run end for the
 * run log: true, false, or "unverified" when it can not be read.
 */
export const HISTORY_GATE_SCRIPT = `
(() => {
	try {
		const gate = window.require("WAWebSyncGatingUtils").isHistorySyncOnDemandEnabled();
		return gate === true || gate === false ? gate : "unverified";
	} catch { return "unverified"; }
})()
`;

async function readHistoryGate(
	page: ScriptRunner,
): Promise<boolean | "unverified"> {
	try {
		const gate = await page.evaluate(HISTORY_GATE_SCRIPT);
		return gate === true || gate === false ? gate : "unverified";
	} catch {
		return "unverified";
	}
}

/**
 * The page's stores, read through a page that can reload mid-run (WhatsApp
 * Web reloads itself, for example to apply an update). A read that fails
 * because the page reloaded under it waits for the app to boot again and is
 * retried: a signed-out app (its QR screen) ends the run as an auth failure,
 * and stores that do not come back, or more than MAX_PAGE_RELOADS reloads in
 * one run, end it as a retryable failure instead of an untyped error.
 *
 * Retrying a read is safe: each one is a plain read of the local stores, and
 * a walk chunk whose page-side anchor was lost with the old document answers
 * `lost_anchor`, which gaps the chat. The on-demand history request is never
 * retried, so a reload can not make it twice; its gate check already turns a
 * missing loader into `{sent: false}`.
 */
export class ReloadAwareStore implements WhatsAppWebStores {
	private reloads = 0;
	private readonly inner: WhatsAppWebStores;
	private readonly page: ScriptRunner;
	private readonly streams: ReadonlySet<string>;
	private readonly attempts: number;
	private readonly waitMs: number;
	private readonly startedMs: number;
	private readonly account: OwnAccount;
	/** The app's build version before the next reload, when known. */
	private version: string | null;
	/** What the latest boot poll saw, for the reload diagnostic. */
	private landed: PageContext = UNKNOWN_PAGE_CONTEXT;
	constructor(
		inner: WhatsAppWebStores,
		page: ScriptRunner,
		streams: ReadonlySet<string>,
		attempts = STORE_WAIT_ATTEMPTS,
		waitMs = STORE_WAIT_MS,
		run: RunStart = {
			startedMs: Date.now(),
			version: null,
			account: NO_ACCOUNT,
		},
	) {
		this.inner = inner;
		this.page = page;
		this.streams = streams;
		this.attempts = attempts;
		this.waitMs = waitMs;
		this.startedMs = run.startedMs;
		this.version = run.version;
		this.account = run.account;
	}

	private async read<T>(op: () => Promise<T>): Promise<T> {
		for (;;) {
			try {
				return await op();
			} catch (error) {
				if (!isPageReloadError(error)) throw error;
				await this.recover();
			}
		}
	}

	/** Count one reload and wait for the app to boot again. */
	private async recover(): Promise<void> {
		for (;;) {
			this.reloads += 1;
			if (this.reloads > MAX_PAGE_RELOADS) {
				this.reportReload("gave_up", await readPageContext(this.page));
				throw createConnectorFailure(
					"whatsapp_web_page_reloaded",
					`the WhatsApp Web page reloaded ${String(this.reloads)} times during the run`,
					{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
				);
			}
			console.error(
				"whatsapp_web: the page reloaded mid-run; waiting for it to boot again",
			);
			this.landed = UNKNOWN_PAGE_CONTEXT;
			try {
				await this.awaitBoot();
				this.reportReload("recovered", this.landed);
				return;
			} catch (error) {
				if (!isPageReloadError(error)) {
					this.reportReload(reloadOutcome(error), this.landed);
					throw error;
				}
				// A navigation during recovery consumes the same run-wide budget.
			}
		}
	}

	/**
	 * One run-log line per recovery or give-up: the app's build version
	 * before and after the reload, the screen it landed on, the seconds since
	 * the run started and the reloads so far. No chat, contact or user id.
	 */
	private reportReload(outcome: ReloadOutcome, landed: PageContext): void {
		connectorDiagnostic("whatsapp_web", `reload_${outcome}`, {
			before: this.version,
			after: landed.version,
			screen: landed.screen,
			secs: Math.max(0, Math.round((Date.now() - this.startedMs) / 1000)),
			reloads: this.reloads,
		});
		if (landed.version !== null) this.version = landed.version;
	}

	/** Wait for the reloaded app: signed out ends the run, otherwise its stores. */
	private async awaitBoot(): Promise<void> {
		let signedIn = false;
		for (let i = 0; i < this.attempts; i++) {
			this.landed = await readPageContext(this.page);
			if (this.landed.screen === "takeover") throw openedElsewhereFailure();
			let state: unknown = "loading";
			try {
				state = await this.page.evaluate(SESSION_STATE_SCRIPT);
			} catch (error) {
				if (isPageReloadError(error)) throw error;
				// Other transient unreadiness remains bounded by attempts.
			}
			if (state === "signed_out") {
				throw authFailure(
					"WhatsApp Web signed out during the run: link this browser again",
				);
			}
			if (state === "signed_in") {
				signedIn = true;
				break;
			}
			await wait(this.waitMs);
		}
		if (!signedIn) {
			// Callable stores alone do not show the app finished signing in.
			throw createConnectorFailure(
				"whatsapp_web_page_reloaded",
				"the WhatsApp Web page reloaded and did not show a signed-in session in time",
				{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
			);
		}
		await waitForStores(this.page, this.attempts, this.waitMs, this.streams);
		await this.confirmSameAccount();
	}

	/**
	 * Resume only into the account the run began with. A differing id of the
	 * same kind ends the run as an auth failure. When the run began with a
	 * known id, the reloaded page must show an id of the same kind: until it
	 * does (one kind can load before the other) the ids are read again, and if
	 * none ever matches by kind the run ends as retryable rather than resume
	 * under an account it could not confirm. A run that began with no known
	 * id has nothing to compare against, so it ends the same way.
	 */
	private async confirmSameAccount(): Promise<void> {
		const known = this.account.pn !== null || this.account.lid !== null;
		for (let i = 0; known && i < this.attempts; i++) {
			const now = await readOwnAccount(this.page);
			if (isOtherAccount(this.account, now)) {
				throw authFailure(
					"WhatsApp Web switched to a different account during the run: link this browser to your own account and run again",
				);
			}
			if (isSameAccount(this.account, now)) return;
			await wait(this.waitMs);
		}
		throw createConnectorFailure(
			"whatsapp_web_page_reloaded",
			"the WhatsApp Web page reloaded and its account could not be confirmed as the one this run began with",
			{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
		);
	}

	listChats(): Promise<unknown> {
		return this.read(() => this.inner.listChats());
	}
	syncState(): Promise<unknown> {
		return this.read(() => this.inner.syncState());
	}
	readChatMessages(
		chatId: string,
		token: string | null = null,
		sinceMs: number | null = null,
	): Promise<unknown> {
		return this.read(() => this.inner.readChatMessages(chatId, token, sinceMs));
	}
	releaseChatWalk(chatId: string, token: string): Promise<unknown> {
		return this.read(() => this.inner.releaseChatWalk(chatId, token));
	}
	listContacts(ids: readonly string[]): Promise<unknown> {
		return this.read(() => this.inner.listContacts(ids));
	}
	listGroups(): Promise<unknown> {
		return this.read(() => this.inner.listGroups());
	}
	/**
	 * Never retried: whether a request interrupted by a reload went out is
	 * unknown, so the page is waited for and delivery reported as unconfirmed.
	 * No second send is attempted.
	 */
	async sendHistorySyncOnDemand(chatId: string): Promise<unknown> {
		try {
			return await this.inner.sendHistorySyncOnDemand(chatId);
		} catch (error) {
			if (!isPageReloadError(error)) throw error;
			await this.recover();
			return { sent: false, reason: "page_reloaded_unconfirmed" };
		}
	}
}

// ─── Wait helpers ────────────────────────────────────────────────────────

async function wait(ms: number): Promise<void> {
	if (ms <= 0) return;
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait until the page's own module stores are ready for the requested streams. */
export async function waitForStores(
	page: ScriptRunner,
	attempts = STORE_WAIT_ATTEMPTS,
	waitMs = STORE_WAIT_MS,
	streams: ReadonlySet<string> = new Set(ALL_STREAMS),
): Promise<void> {
	for (let i = 0; i < attempts; i++) {
		const handles = parseStoresReadiness(await page.evaluate(STORES_SCRIPT));
		if (handles !== null && storesReady(handles, streams)) return;
		await wait(waitMs);
	}
	throw createConnectorFailure(
		"whatsapp_web_stores_not_ready",
		"the WhatsApp Web page's own module stores did not become available in time",
		{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
	);
}

// ─── Errors ─────────────────────────────────────────────────────────────

/**
 * Whether a record passes its own schema. One that does not is withheld and
 * reported by its stream, so one odd value never ends the run; the log names
 * the fields, not their values.
 */
function isStorable(stream: string, record: RecordData): boolean {
	const checked = validateRecord(stream, record);
	if (checked.ok) return true;
	console.error(
		`whatsapp_web: one ${stream} record failed its check and was not imported (${checked.issues.map((i) => i.path).join(", ")})`,
	);
	return false;
}

/**
 * A failure only a newer connector can clear: the page answered in a shape
 * the connector cannot read. It carries
 * its code and a portable hint instead of reaching the runtime as an
 * untyped error with no recovery hint.
 */
export function upgradeFailure(code: string, message: string): Error {
	return createConnectorFailure(code, message, {
		retryable: false,
		recoveryHint: RETRY_ON_UPGRADE,
	});
}

const AUTH_FAILED_CODE = "whatsapp_web_auth_failed";
const OPENED_ELSEWHERE_CODE = "whatsapp_web_opened_elsewhere";

/**
 * The reloaded page shows WhatsApp Web's "open in another window" screen.
 * Only the owner can choose which window keeps WhatsApp Web, so a retry
 * would land on the same screen.
 */
function openedElsewhereFailure(): Error {
	return createConnectorFailure(
		OPENED_ELSEWHERE_CODE,
		"WhatsApp Web is open in another window: choose Use here in this browser, or close the other window, then run again",
		{
			retryable: false,
			recoveryHint: { action: "manual_action_required", retryable: false },
		},
	);
}

/** The signed-in session is gone: the owner has to sign in again. */
export function authFailure(message: string): Error {
	return createConnectorFailure(AUTH_FAILED_CODE, message, {
		retryable: false,
		recoveryHint: { action: "refresh_credentials", retryable: false },
	});
}

/**
 * A local-store status that is about the whole run, not one chat: 401/403
 * mean the session is no longer signed in, 429 and 5xx mean the store is
 * under pressure or failing, so the run stops for the runtime to retry
 * instead of turning every chat into a gap. Any other non-200 status (a 404
 * for a chat the store does not hold) stays a per-chat gap.
 */
export function assertWalkStatusIsPerChat(status: number): void {
	if (status === 401 || status === 403) {
		throw authFailure(
			`the WhatsApp Web local message store answered ${String(status)}: the session is no longer signed in`,
		);
	}
	if (status === 429 || (status >= 500 && status <= 599)) {
		throw createConnectorFailure(
			"whatsapp_web_local_store_unavailable",
			`the WhatsApp Web local message store answered ${String(status)}; the run stops for a retry`,
			{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
		);
	}
}

// ─── Collection ─────────────────────────────────────────────────────────

const ATTACHMENTS = "attachments";
const ALL_STREAMS: readonly string[] = [
	CHATS,
	MESSAGES,
	CONTACTS,
	GROUPS,
	ATTACHMENTS,
];

interface ChatMark {
	t: number;
	history_state: string | null;
}

/**
 * chats cursor: for each chat, its last activity time and its history state
 * at the read. Chat ids, one number and one string; no credential.
 */

interface ChatItem {
	id: string;
	kind: "user" | "group" | "other";
	record: RecordData;
	t: number;
	/** The chat's last activity (its `last_activity_at`), epoch ms; null when unknown. */
	lastActivityMs: number | null;
	history_state: string | null;
}

// ─── Scope bounds ────────────────────────────────────────────────────────

/**
 * What one stream's scope bounds this run to. The runtime still applies the
 * scope to every record (its filter is the authority); these bounds only let
 * the connector read less from the page and not fail a stream over items
 * the scope excludes. Every comparison leans inclusive: a bound read less
 * tightly than the runtime's only reads more, never less.
 */
export interface StreamBounds {
	/** `time_range.since`, epoch ms, rounded down to the whole second. */
	sinceMs: number | null;
	/** `time_range.until`, epoch ms, rounded up to the whole second. */
	untilMs: number | null;
	/** True when the scope carries a time_range at all. */
	timeBounded: boolean;
	/** `resources`, as the runtime reads them; null for no filter. */
	resources: ReadonlySet<string> | null;
}

const UNBOUNDED: StreamBounds = {
	sinceMs: null,
	untilMs: null,
	timeBounded: false,
	resources: null,
};

/** One stream's bounds from its requested scope; absent means unbounded. */
export function streamBounds(scope: unknown): StreamBounds {
	if (typeof scope !== "object" || scope === null) return UNBOUNDED;
	const s = scope as StreamScope;
	const range = s.time_range;
	const since =
		range?.since === undefined ? null : parseIsoInstant(range.since);
	const until =
		range?.until === undefined ? null : parseIsoInstant(range.until);
	return {
		sinceMs: since === null ? null : since.second,
		untilMs:
			until === null
				? null
				: until.second + (/[1-9]/u.test(until.fraction) ? 1000 : 0),
		timeBounded: range?.since !== undefined || range?.until !== undefined,
		resources: resourceSet(s),
	};
}

/**
 * Whether an item could be one the scope selects: its id is in `resources`
 * (when set) and, under a time_range, its consent time is known and inside
 * the window. An item this says no to is one the runtime would withhold.
 */
function mayBeSelected(
	bounds: StreamBounds,
	id: string,
	timeMs: number | null,
): boolean {
	if (bounds.resources !== null && !bounds.resources.has(id)) return false;
	if (!bounds.timeBounded) return true;
	if (timeMs === null) return false;
	if (bounds.sinceMs !== null && timeMs < bounds.sinceMs) return false;
	if (bounds.untilMs !== null && timeMs >= bounds.untilMs) return false;
	return true;
}

/** An RFC 3339 instant the connector built itself, as epoch ms. */
function isoMs(value: unknown): number | null {
	if (typeof value !== "string") return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

/**
 * The chat a message id names. A serialized message key is
 * `<fromMe>_<remote>_<key>[_<participant>]`, and a WhatsApp id holds no `_`,
 * so the remote is the part between the first two underscores. This only
 * reads the requested id string; it never builds a key to page from.
 */
export function chatOfMessageId(id: string): string | null {
	const match = /^(?:true|false)_([^_@]+@[^_]+)_./u.exec(id);
	return match?.[1] ?? null;
}

/**
 * The requested message ids by chat, when every one of them names a chat of
 * this run's inventory; null (walk every chat) when any does not, since a
 * message can sit under another id of the same person (the app's lid/c.us
 * dual ids).
 */
export function messageResourcesByChat(
	resources: ReadonlySet<string> | null,
	chatIds: ReadonlySet<string>,
): Map<string, Set<string>> | null {
	if (resources === null) return null;
	const byChat = new Map<string, Set<string>>();
	for (const id of resources) {
		const chat = chatOfMessageId(id);
		if (chat === null || !chatIds.has(chat)) return null;
		const ids = byChat.get(chat) ?? new Set<string>();
		ids.add(id);
		byChat.set(chat, ids);
	}
	return byChat;
}

/** What the collection walk needs from the run's context, and nothing more. */
export type WhatsAppCollectContext = Pick<
	BrowserCollectContext,
	"emit" | "emitRecord"
> & {
	isRecordSelected?: BrowserCollectContext["isRecordSelected"];
	/** Saved positions by stream; absent means a first run. */
	state?: BrowserCollectContext["state"];
	/** The requested streams; absent means every stream (direct callers). */
	requested?: ReadonlyMap<string, unknown>;
	/** Gaps earlier runs left pending; absent (the PageShim host) means none. */
	detailGaps?: BrowserCollectContext["detailGaps"];
	recoveryOnly?: boolean;
	replacesLists?: BrowserCollectContext["replacesLists"];
	reportStreamFailure?: BrowserCollectContext["reportStreamFailure"];
	/** Further pages of pending gaps; absent means the START page is all. */
	requestDetailGapPage?: BrowserCollectContext["requestDetailGapPage"];
	/**
	 * True when a phone linked this browser earlier in this run: the client's
	 * first sync gets the longer initial-sync budget.
	 */
	freshLink?: boolean;
	/** A backup to take the past from, opened and not imported before. */
	backup?: BackupImport | null;
	/** A backup was given and gave nothing. */
	backupProblem?: BackupProblemKind;
	/** Stores a file; the host's own way when not given. */
	upload?: Upload;
	progress?: (message: string) => Promise<void>;
};

/** Where a chat and a message say their time, as the manifest does. */
const TIME_FIELDS: Readonly<Record<string, string>> = {
	[CHATS]: "last_activity_at",
	[MESSAGES]: "sent_at",
};

/**
 * Leaves chats and messages past the end date out here, and then saves no
 * place, as the runtime does. The runtime would hold the files' place back
 * too, and every file would be sent again at each sync. That place names each
 * stored file, so it can pass nothing that was left out.
 */
function withEndDates(ctx: WhatsAppCollectContext): WhatsAppCollectContext {
	let isAnyLeftOut = false;
	return {
		...ctx,
		emitRecord: async (stream, record, options) => {
			const field = TIME_FIELDS[stream];
			const scope = ctx.requested?.get(stream) as StreamScope | undefined;
			const until = scope?.time_range?.until;
			if (
				field !== undefined &&
				until !== undefined &&
				isOutsideTimeRange({ until }, record[field], "date-time")
			) {
				isAnyLeftOut = true;
				return;
			}
			await ctx.emitRecord(stream, record, options);
		},
		emit: async (message) => {
			const isPlace =
				message.type === "DETAIL_GAP_RECOVERED" ||
				(message.type === "STATE" && message.stream !== ATTACHMENTS);
			if (!(isPlace && isAnyLeftOut)) await ctx.emit(message);
		},
	};
}

/** The requested streams this connector serves. */
function wantedStreams(ctx: WhatsAppCollectContext): Set<string> {
	if (ctx.requested === undefined) return new Set(ALL_STREAMS);
	return new Set(
		[...ctx.requested.keys()].filter((s) => ALL_STREAMS.includes(s)),
	);
}

/** A message gap an earlier run left pending. */
interface PendingGap {
	gapId: string;
	leaseId?: string;
}

/** Message gaps the host carried over from earlier runs, by chat id. */
function pendingMessageGaps(
	detailGaps: WhatsAppCollectContext["detailGaps"],
): Map<string, PendingGap[]> {
	const byChat = new Map<string, PendingGap[]>();
	for (const gap of detailGaps ?? []) {
		if (gap.stream !== MESSAGES) continue;
		const raw = gap.record_key;
		const key =
			typeof raw === "string"
				? raw
				: typeof raw === "number"
					? String(raw)
					: "";
		if (key === "") continue;
		const list = byChat.get(key) ?? [];
		list.push({
			gapId: gap.gap_id,
			...(gap.lease_id ? { leaseId: gap.lease_id } : {}),
		});
		byChat.set(key, list);
	}
	return byChat;
}

/** DETAIL_GAP_RECOVERED for pending gaps of a chat this run read completely. */
async function emitRecovered(
	ctx: WhatsAppCollectContext,
	chatId: string,
	gaps: readonly PendingGap[],
): Promise<void> {
	for (const gap of gaps) {
		await ctx.emit({
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: gap.gapId,
			...(gap.leaseId ? { lease_id: gap.leaseId } : {}),
			stream: MESSAGES,
			record_key: chatId,
		});
	}
}

/**
 * Hand every pending message gap to `handle` once: the START page first,
 * then further pages from the runtime until a page holds no gap not already
 * handled (the runtime answers with the gaps still pending, so recovered
 * ones drop out and a re-emitted one comes back once, already handled).
 */
async function forEachPendingGapPage(
	ctx: WhatsAppCollectContext,
	first: WhatsAppCollectContext["detailGaps"],
	handle: (fresh: Map<string, PendingGap[]>) => Promise<void>,
): Promise<void> {
	const seen = new Set<string>();
	let page = first ?? [];
	for (;;) {
		const fresh = new Map<string, PendingGap[]>();
		for (const [key, gaps] of pendingMessageGaps(page)) {
			const unseen = gaps.filter((g) => !seen.has(g.gapId));
			for (const gap of unseen) seen.add(gap.gapId);
			if (unseen.length > 0) fresh.set(key, unseen);
		}
		if (fresh.size === 0) return;
		await handle(fresh);
		if (!ctx.requestDetailGapPage) return;
		page = await ctx.requestDetailGapPage({ streams: [MESSAGES] });
	}
}

/**
 * A stream that cannot be proven complete this run: it gets no STATE, and
 * the runtime records the failure (the run ends failed or partial).
 */
async function failStream(
	ctx: WhatsAppCollectContext,
	stream: string,
	message: string,
	retryable: boolean,
): Promise<void> {
	// A portable hint, never the runtime's default `retry_by_runtime` with
	// `retryable: false`: what a retry can clear goes back to the runtime,
	// and what it cannot (a value that cannot be stored) needs a newer connector.
	const recoveryHint = retryable ? RETRY_BY_RUNTIME : RETRY_ON_UPGRADE;
	if (!ctx.reportStreamFailure) {
		throw createConnectorFailure("whatsapp_web_stream_incomplete", message, {
			retryable,
			recoveryHint,
		});
	}
	await ctx.reportStreamFailure(stream, message, { retryable, recoveryHint });
}

/** The chats of one read, each id once (the first occurrence wins). */
function uniqueById(chats: readonly WaChat[]): WaChat[] {
	const seen = new Set<string>();
	const out: WaChat[] = [];
	for (const chat of chats) {
		if (seen.has(chat.id)) continue;
		seen.add(chat.id);
		out.push(chat);
	}
	return out;
}

function sameIds(a: readonly WaChat[], b: readonly WaChat[]): boolean {
	if (a.length !== b.length) return false;
	const ids = new Set(a.map((c) => c.id));
	return b.every((c) => ids.has(c.id));
}

/** Reads the client's own sync state, failing closed on a shape it cannot read. */
async function readSync(stores: WhatsAppWebStores): Promise<SyncState> {
	const sync = parseSyncState(await stores.syncState());
	if (sync === null) {
		throw upgradeFailure(
			"whatsapp_web_unexpected_shape",
			"WhatsApp Web's sync state came back in a shape the connector cannot read; nothing was checkpointed.",
		);
	}
	if (sync.mode === "QR") {
		throw authFailure(
			"WhatsApp Web is showing its sign-in QR code: the session is no longer signed in",
		);
	}
	return sync;
}

function neverSettled(): Error {
	return createConnectorFailure(
		"whatsapp_web_chat_list_never_settled",
		"WhatsApp Web did not finish catching up, or its chat collection kept changing, while the run read it; the inventory is not known to be complete, so nothing was checkpointed.",
		{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
	);
}

/**
 * Right after a phone links this browser, the client knows its own user
 * long before it has downloaded the chats from the phone. This waits, with
 * a budget of minutes instead of seconds, until the client's own signals say
 * it has caught up (the same signals settleChatList then proves the
 * inventory with). It only reads the sync state; a client that never
 * catches up fails the run, retryable, before anything is emitted.
 */
async function waitForInitialSync(
	stores: WhatsAppWebStores,
	timings: CollectionTimings,
	progress: ((message: string) => Promise<void>) | undefined,
): Promise<void> {
	const attempts =
		timings.initialSyncAttempts ?? DEFAULT_TIMINGS.initialSyncAttempts ?? 0;
	const waitMs = timings.initialSyncMs ?? DEFAULT_TIMINGS.initialSyncMs ?? 0;
	const every = Math.max(
		1,
		timings.initialSyncProgressEvery ??
			DEFAULT_TIMINGS.initialSyncProgressEvery ??
			1,
	);
	for (let i = 0; i <= attempts; i++) {
		if (i > 0) await wait(waitMs);
		if (syncSettled(await readSync(stores))) return;
		if (i % every === 0) await progress?.(INITIAL_SYNC_MESSAGE);
	}
	throw neverSettled();
}

/**
 * Waits while the phone sends its first history, which arrives in parts for
 * minutes after a browser was linked and goes on in a later run. It waits as
 * long as parts keep coming. Returns false when the phone stopped sending
 * before the end: the run then reads what arrived and says what is missing.
 * A client that does not say (null) is not waited for. "not_started" is
 * waited for only right after linking: a browser linked long ago may have no
 * note at all.
 */
const OLD_LINK_STALL_READS = 40;

async function waitForFirstHistory(
	stores: WhatsAppWebStores,
	timings: CollectionTimings,
	freshLink: boolean,
	progress: ((message: string) => Promise<void>) | undefined,
): Promise<boolean> {
	const waitMs = timings.initialSyncMs ?? DEFAULT_TIMINGS.initialSyncMs ?? 0;
	const freshStallReads =
		timings.firstHistoryStallReads ??
		DEFAULT_TIMINGS.firstHistoryStallReads ??
		0;
	// WhatsApp itself calls it paused after two minutes. An older link may keep
	// that note for good, so it does not wait longer than that.
	const stallReads = freshLink
		? freshStallReads
		: Math.min(freshStallReads, OLD_LINK_STALL_READS);
	const reads =
		timings.firstHistoryReads ?? DEFAULT_TIMINGS.firstHistoryReads ?? 0;
	const every = Math.max(
		1,
		timings.initialSyncProgressEvery ??
			DEFAULT_TIMINGS.initialSyncProgressEvery ??
			1,
	);
	let mark: string | null | undefined;
	let still = 0;
	for (let i = 0; i <= reads; i++) {
		if (i > 0) await wait(waitMs);
		const sync = await readSync(stores);
		const arriving =
			sync.history === "arriving" ||
			(sync.history === "not_started" && freshLink);
		if (!arriving) return true;
		still = i > 0 && sync.history_mark === mark ? still + 1 : 0;
		mark = sync.history_mark;
		if (still >= stallReads) return false;
		if (i % every === 0) await progress?.(FIRST_HISTORY_MESSAGE);
	}
	return false;
}

/**
 * The chat list is the page's own collection, still filling while the app
 * boots and catches up. It is taken as the inventory's end only when the
 * client itself says it has caught up (stream mode MAIN and its offline
 * resume complete) and two reads under that signal hold the same set of
 * unique ids. A client that never says so within the budget fails the run
 * without a checkpoint; a client in QR mode is signed out.
 */
async function settleChatList(
	stores: WhatsAppWebStores,
	timings: CollectionTimings,
): Promise<WaChat[]> {
	let previous: WaChat[] | null = null;
	for (let i = 0; i <= timings.settleAttempts; i++) {
		if (i > 0) await wait(timings.settleMs);
		const sync = await readSync(stores);
		const page = parseChatsPage(await stores.listChats());
		if (page === null) {
			throw upgradeFailure(
				"whatsapp_web_unexpected_shape",
				"WhatsApp Web's chat collection came back in a shape the connector cannot read; nothing was checkpointed.",
			);
		}
		const current = uniqueById(page);
		if (!syncSettled(sync)) {
			previous = null;
			continue;
		}
		if (previous !== null && sameIds(previous, current)) return current;
		previous = current;
	}
	throw neverSettled();
}

/**
 * The group metadata collection, read until it holds a record for every
 * group chat in the settled chat list (the group-chat ids are the
 * inventory's proof). Returns the groups and the group-chat ids that still
 * have no metadata when the bounded budget ran out.
 */
async function settleGroups(
	stores: WhatsAppWebStores,
	groupChatIds: readonly string[],
	timings: CollectionTimings,
): Promise<{
	groups: WaGroup[];
	missing: string[];
	unloaded: string[];
} | null> {
	let groups: WaGroup[] = [];
	let bare: string[] = [];
	let missing: string[] = [];
	for (let i = 0; i <= timings.settleAttempts; i++) {
		if (i > 0) await wait(timings.settleMs);
		const parsed = parseGroupsPage(await stores.listGroups());
		if (parsed === null) return null;
		const seen = new Set<string>();
		groups = [];
		bare = [];
		for (const group of parsed) {
			if (seen.has(group.id)) continue;
			// Never saved without its member list: that would replace the stored
			// one. In a chat it is waited for.
			if (!group.participants) {
				bare.push(group.id);
				continue;
			}
			seen.add(group.id);
			groups.push(group);
		}
		missing = groupChatIds.filter((id) => !seen.has(id));
		if (missing.length === 0) break;
	}
	// A member list still absent after the whole wait never fails the sync: the
	// group may be one the person left, and no list will ever come. Only a chat
	// with no group record at all stays missing.
	missing = missing.filter((id) => !bare.includes(id));
	const unloaded = bare.filter(
		(id) => !groups.some((group) => group.id === id),
	);
	return { groups, missing, unloaded };
}

/**
 * A chat's history state after its one on-demand request, and whether the
 * request was sent. `notSent` is the page's reason when it was not (the gate
 * read false or could not be read, or the send failed), so the chat's gap
 * says why the phone was not asked.
 */
interface HistoryOutcome {
	state: string | null;
	requested: boolean;
	notSent?: string | null;
}

/** Why the history that remains on the phone was not fetched this run. */
function historyGapText(history: HistoryOutcome): string {
	if (history.notSent === "page_reloaded_unconfirmed") {
		return "the page reloaded while the on-demand history request was being sent; delivery is unconfirmed and it was not retried";
	}
	if (history.notSent === "history_sync_on_demand_disabled") {
		return "WhatsApp Web has on-demand history turned off for this client, so the phone was not asked for older messages; a retry will not fetch them while it stays off";
	}
	if (history.notSent === "history_sync_on_demand_not_announced") {
		return "the phone has not told WhatsApp Web yet whether it can send older messages, so it was not asked; the next run asks again";
	}
	if (history.notSent === PHONE_NOT_ANSWERING) {
		return "the phone did not answer the requests for other chats, so it was not asked for this one; the next run asks again";
	}
	if (history.requested) return "after this run's on-demand history request";
	return `no on-demand history request was sent this run${history.notSent ? ` (${history.notSent})` : ""}`;
}

/**
 * The reasons a gap may name for an unsent history request. Anything else
 * the page answers is reported as a failed send, so no page or exception
 * text (which can carry a chat id) reaches a gap.
 */
const HISTORY_REASONS = new Set([
	"history_sync_on_demand_gate_unverified",
	"history_sync_on_demand_disabled",
	"history_sync_on_demand_not_announced",
	"history_sync_on_demand_send_failed",
	"page_reloaded_unconfirmed",
]);

function historyReason(reason: string | undefined): string | null {
	if (reason === undefined) return null;
	return HISTORY_REASONS.has(reason)
		? reason
		: "history_sync_on_demand_send_failed";
}

/** Set by the connector itself when it stops asking a phone that is silent. */
const PHONE_NOT_ANSWERING = "phone_not_answering";
/** After this many requests in a row without an answer, the phone is silent. */
const MAX_UNANSWERED_REQUESTS = 3;

/** How many of this run's latest history requests the phone left unanswered. */
interface PhoneAnswers {
	unanswered: number;
}

async function requestHistory(
	stores: WhatsAppWebStores,
	item: ChatItem,
	timings: CollectionTimings,
	phone: PhoneAnswers,
): Promise<HistoryOutcome> {
	let state = item.history_state;
	if (!canRequestHistory(state)) return { state, requested: false };
	// A chat asked before stays in this state for as long as the phone holds
	// more, so there can be many of them: a silent phone is not waited for
	// once per chat.
	if (
		!needsHistoryRequest(state) &&
		phone.unanswered >= MAX_UNANSWERED_REQUESTS
	)
		return { state, requested: false, notSent: PHONE_NOT_ANSWERING };
	// One on-demand history request, what the UI's "get older messages from
	// your phone" button does, then a bounded wait for it to settle. A first
	// request settles when the state changes. A repeated one may leave the
	// state as it was, so the chat is read once more and what arrives later
	// is read by the next run.
	const ack = parseHistoryAck(await stores.sendHistorySyncOnDemand(item.id));
	if (ack === null) {
		console.error(
			"whatsapp_web: an on-demand history request answered in an unexpected shape; treating it as not sent",
		);
	}
	if (ack?.sent !== true) {
		return {
			state,
			requested: false,
			notSent: ack === null ? "unexpected_answer" : historyReason(ack.reason),
		};
	}
	for (let i = 0; i < timings.historyAttempts; i++) {
		await wait(timings.historyMs);
		const fresh = parseChatsPage(await stores.listChats());
		if (fresh === null) {
			throw upgradeFailure(
				"whatsapp_web_unexpected_shape",
				"WhatsApp Web's chat collection came back in a shape the connector cannot read mid-run; nothing was checkpointed.",
			);
		}
		const row = fresh.find((c) => c.id === item.id);
		// A read that does not hold the chat, or holds it without a history
		// state, says nothing about its history: the chat keeps the state it
		// was last seen in (which said history remained on the phone), so it
		// gaps instead of passing as complete.
		if (row === undefined || row.history_state == null) continue;
		state = row.history_state;
		if (!needsHistoryRequest(state)) break;
	}
	const silent = ack.acknowledged === false && state === item.history_state;
	phone.unanswered = silent ? phone.unanswered + 1 : 0;
	return { state, requested: true };
}

/**
 * One full pass over the requested streams. Chats are read first (every
 * stream depends on the chat inventory), then the messages of each chat,
 * then groups and contacts. Only requested streams emit records, STATE or
 * coverage, and the history request is sent only when messages are
 * requested. A recovery-only run re-reads the chats with pending message
 * gaps and nothing else.
 */
export async function collectWith(
	given: WhatsAppCollectContext,
	stores: WhatsAppWebStores,
	tally: TextTally,
	timings: CollectionTimings = DEFAULT_TIMINGS,
): Promise<void> {
	const ctx = withEndDates(given);
	const want = wantedStreams(ctx);
	if (want.has(MESSAGES) && !want.has(CHATS)) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: MESSAGES,
			reason: "scope_not_supported",
			message:
				"WhatsApp messages are collected together with their chats; request both streams.",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		want.delete(MESSAGES);
	}
	if (want.size === 0) return;
	const bounds = (stream: string): StreamBounds =>
		streamBounds(ctx.requested?.get(stream));
	const chatBounds = bounds(CHATS);
	const messageBounds = bounds(MESSAGES);
	const groupBounds = bounds(GROUPS);
	const contactBounds = bounds(CONTACTS);
	let firstGapPage = ctx.detailGaps ?? [];
	if (ctx.recoveryOnly) {
		if (!want.has(MESSAGES)) return;
		if (
			pendingMessageGaps(firstGapPage).size === 0 &&
			ctx.requestDetailGapPage
		) {
			firstGapPage = await ctx.requestDetailGapPage({ streams: [MESSAGES] });
		}
		if (pendingMessageGaps(firstGapPage).size === 0) return;
	}

	if (ctx.freshLink === true) {
		await waitForInitialSync(stores, timings, ctx.progress);
	}
	const firstHistoryArrived =
		!want.has(MESSAGES) ||
		(await waitForFirstHistory(
			stores,
			timings,
			ctx.freshLink === true,
			ctx.progress,
		));
	if (!firstHistoryArrived)
		connectorDiagnostic("whatsapp_web", "first_history_incomplete");
	// A browser that was linked earlier may keep an unfinished note for good: its
	// phone is asked for older messages as always, but no chat is called whole.
	const mayAskPhone = firstHistoryArrived || ctx.freshLink !== true;
	const chats = await settleChatList(stores, timings);
	if (chats.length === 0) {
		throw createConnectorFailure(
			"whatsapp_web_empty_chat_list",
			"WhatsApp Web's chat collection is empty: the page may not be signed in, so the run cannot tell an empty account from a signed-out one and checkpoints nothing.",
			{ retryable: true, recoveryHint: RETRY_BY_RUNTIME },
		);
	}

	// Every chat's record, built once. A chat with a value that cannot be
	// stored is not emitted with that value silently emptied: it is withheld,
	// and the chats stream (and the messages under it) are not checkpointed,
	// unless the scope excludes that chat anyway.
	const items = new Map<string, ChatItem>();
	const unsafeChatIds = new Set<string>();
	const lastActivityById = new Map<string, number | null>();
	for (const chat of chats) {
		const lastActivityMs = isoMs(secondsToIso(chat.t));
		lastActivityById.set(chat.id, lastActivityMs);
		const built = buildChat(chat, tally);
		if (built.replaced > 0 || !isStorable(CHATS, built.record)) {
			unsafeChatIds.add(chat.id);
			continue;
		}
		items.set(chat.id, {
			id: chat.id,
			kind: chatKind(chat.id, chat.server),
			record: built.record,
			t: typeof chat.t === "number" ? chat.t : 0,
			lastActivityMs,
			history_state: chat.history_state ?? null,
		});
	}
	const chatSelected = (id: string): boolean =>
		mayBeSelected(chatBounds, id, lastActivityById.get(id) ?? null);
	const unsafeChats = ctx.recoveryOnly
		? 0
		: [...unsafeChatIds].filter(chatSelected).length;

	// The message walk's bounds. Every chat is walked: a chat's own last
	// activity is not proof that it holds nothing inside the window (system
	// messages such as e2e notifications may not move it), and under
	// `since` the walk ends after one full page older than the window
	// anyway. What a chat whose last activity is older than the window does
	// not get is a history request: the phone's remainder is older than the
	// local store, so it is not asked for. Requested message ids name their
	// chats, so only those are walked, each until its ids are found, and
	// the rest only when some requested id was not found under the chat it
	// names, then only looking for those ids.
	const sinceMs = messageBounds.sinceMs;
	const wantedByChat = messageResourcesByChat(
		messageBounds.resources,
		new Set(items.keys()),
	);
	const olderThanWindow = (activityMs: number | null): boolean =>
		sinceMs !== null && activityMs !== null && activityMs < sinceMs;
	const foundMessageIds = new Set<string>();
	let walkedEveryChat = wantedByChat === null;
	/**
	 * Whether this run's messages scope reads a chat: every chat, unless the
	 * requested message ids name other chats (and were all found there).
	 */
	const messagesReadChat = (id: string): boolean =>
		walkedEveryChat || (wantedByChat?.has(id) ?? true);

	// One chat's messages: its one history request when it needs one, the
	// walk of its local store, then its gap when the walk or the history
	// state says something remains. Every message the store holds is
	// emitted either way. A chat read to the store's own end with nothing
	// left on the phone is "hydrated" and acknowledges its earlier gaps,
	// bounded run or not; one whose read stopped at this run's bounds (the
	// window's start, or every requested id found) is "window", and leaves
	// earlier gaps pending.
	const requiredKeys: string[] = [];
	const hydratedKeys: string[] = [];
	const gapKeys: string[] = [];
	const outcomes = new Map<
		string,
		"hydrated" | "window" | "gapped" | "unselected"
	>();
	const phone: PhoneAnswers = { unanswered: 0 };
	// The past from a backup: this run's, or what an earlier run imported.
	const unbounded =
		!ctx.recoveryOnly &&
		[chatBounds, messageBounds].every(
			(bound) => bound.sinceMs === null && bound.resources === null,
		);
	const backup =
		unbounded && want.has(MESSAGES) && want.has(CHATS)
			? (ctx.backup ?? null)
			: null;
	backup?.matchChats(new Set(chats.map((chat) => chat.id)));
	const backupMark = (): BackupMark | null =>
		backup?.mark ?? parseBackupMark(ctx.state?.[CHATS]);
	const readInBrowser = new Map<string, Map<string, string>>();
	let ownId: string | null = null;
	const hydrateChat = async (
		item: ChatItem,
		wanted: ReadonlySet<string> | undefined,
		options: { askPhone: boolean } = { askPhone: true },
	): Promise<void> => {
		requiredKeys.push(item.id);
		const walkState: WalkState = {
			oldest: null,
			seen: new Set(),
			unsafe: new Set(),
			found: foundMessageIds,
		};
		const walkOptions = { sinceMs, wanted, bounds: messageBounds };
		// The phone is not asked for history that is older than the window
		// (the chat's own last activity is), nor while only searching other
		// chats for requested ids not found where they point.
		const inWindow = !olderThanWindow(item.lastActivityMs);
		// Nor while the phone still sends its first history: WhatsApp offers
		// older messages only after that.
		const askPhone = options.askPhone && inWindow && mayAskPhone;
		let history: HistoryOutcome = {
			state: item.history_state,
			requested: false,
		};
		let walk: WalkOutcome;
		if (sinceMs !== null || wanted !== undefined) {
			// Bounded: the local store first. When it already covers the
			// bounds, the history on the phone is outside them and is not
			// asked for; otherwise (the store ended, or could not be walked,
			// e.g. no in-memory anchor) the one history request, then the
			// walk again from the newest message (what it read before is not
			// emitted twice).
			walk = await walkMessagesForChat(
				ctx,
				stores,
				tally,
				item,
				walkState,
				walkOptions,
			);
			if (walk.reached === "end" && askPhone) {
				history = await requestHistory(stores, item, timings, phone);
				if (history.requested) {
					walk = await walkMessagesForChat(
						ctx,
						stores,
						tally,
						item,
						walkState,
						walkOptions,
					);
				}
			}
		} else {
			const walkOnce = () =>
				walkMessagesForChat(ctx, stores, tally, item, walkState, walkOptions);
			const inBackupTo = backupMark()?.to[item.id];
			// The browser reaches back to where the backup ends: nothing between
			// them is missing, and the phone need not be asked.
			const joined = () =>
				inBackupTo !== undefined &&
				walk.gap === null &&
				walk.reached === "end" &&
				(walkState.oldest === null || walkState.oldest <= inBackupTo);
			if (askPhone && inBackupTo === undefined)
				history = await requestHistory(stores, item, timings, phone);
			walk = await walkOnce();
			if (askPhone && inBackupTo !== undefined && !joined()) {
				history = await requestHistory(stores, item, timings, phone);
				if (history.requested) walk = await walkOnce();
			}
			if (backup !== null)
				readInBrowser.set(
					item.id,
					new Map([...walkState.seen].map((id) => [messageKey(id), id])),
				);
			if (walkState.me?.endsWith("@lid") || ownId === null)
				ownId = walkState.me ?? ownId;
			if (joined()) {
				hydratedKeys.push(item.id);
				outcomes.set(item.id, "hydrated");
				return;
			}
		}
		if (walk.gap === null && walk.reached !== "end") {
			hydratedKeys.push(item.id);
			outcomes.set(item.id, "window");
			return;
		}
		if (
			walk.gap === null &&
			!firstHistoryArrived &&
			inWindow &&
			!historyIsWhole(history.state) &&
			!(askPhone && historyRemainsOnPhone(history.state))
		) {
			walk.gap = {
				reason: "temporary_unavailable",
				class: "first_history_incomplete",
				message:
					"the phone had not sent all of its first history when this run read the chat; open WhatsApp on the phone, and a later run reads the rest",
			};
		}
		const remains = walk.gap === null && historyRemainsOnPhone(history.state);
		if (remains && !askPhone) {
			// The local store was read to its end and the remainder on the
			// phone was not asked for by policy: it is outside this run's
			// bounds, so the chat is covered for the run, not hydrated.
			hydratedKeys.push(item.id);
			outcomes.set(item.id, "window");
			return;
		}
		const gap =
			walk.gap ??
			(remains
				? {
						reason: "retry_exhausted" as const,
						class:
							history.notSent === "history_sync_on_demand_disabled"
								? "history_not_offered"
								: "history_remains_on_phone",
						message: `history state ${String(history.state)}; ${historyGapText(history)}. To get all of this chat's messages now, export the chat on your phone and import it with WhatsApp (chat export).`,
					}
				: null);
		if (gap !== null) {
			await emitDetailGap(ctx, {
				stream: MESSAGES,
				parentStream: CHATS,
				recordKey: item.id,
				reason: gap.reason,
				locator: { kind: "whatsapp_web.chat_messages", chat_id: item.id },
				error: { class: gap.class, message: gap.message },
			});
			gapKeys.push(item.id);
			outcomes.set(item.id, "gapped");
			return;
		}
		hydratedKeys.push(item.id);
		outcomes.set(item.id, "hydrated");
	};

	if (!ctx.recoveryOnly) {
		// Parents first, then each chat's messages.
		if (want.has(CHATS)) {
			for (const item of items.values()) {
				if (!chatSelected(item.id)) continue;
				await ctx.emitRecord(CHATS, item.record);
			}
		}
		if (want.has(MESSAGES)) {
			for (const item of items.values()) {
				const wanted = wantedByChat?.get(item.id);
				if (wantedByChat !== null && wanted === undefined) {
					outcomes.set(item.id, "unselected");
					continue;
				}
				await hydrateChat(item, wanted);
			}
			const missing = [...(messageBounds.resources ?? [])].some(
				(id) => !foundMessageIds.has(id),
			);
			if (wantedByChat !== null && missing) {
				// A requested id was not under the chat it names: look for the
				// missing ids in the other chats too rather than call them
				// absent, within the same bounds and without asking the phone.
				const missingIds = new Set(
					[...(messageBounds.resources ?? [])].filter(
						(id) => !foundMessageIds.has(id),
					),
				);
				for (const item of items.values()) {
					if (outcomes.get(item.id) !== "unselected") continue;
					if ([...missingIds].every((id) => foundMessageIds.has(id))) break;
					await hydrateChat(item, missingIds, { askPhone: false });
				}
				// Still missing after every chat: any chat could have held it,
				// including the ones that could not be imported.
				if ([...missingIds].some((id) => !foundMessageIds.has(id)))
					walkedEveryChat = true;
			}
		}
	}

	if (ctx.backup && backup === null && !ctx.recoveryOnly)
		await ctx.progress?.(
			"The WhatsApp backup is only read when all chats and messages are synced",
		);
	const priorMark = parseBackupMark(ctx.state?.[CHATS]);
	let savedMark = backup === null ? priorMark : backup.mark;
	let backupOnly: BackupChat[] = [];
	let isOwnBackup = false;
	const unstored = new Set(unsafeChatIds);
	if (backup !== null && !backup.joinBrowser(readInBrowser)) {
		savedMark = priorMark;
		await ctx.progress?.(
			"The WhatsApp backup was not used: no message you sent is both in it and here, so it may belong to another account. Send a message, make a new backup on your phone and sync again",
		);
	} else if (backup?.messagesTaken) {
		isOwnBackup = true;
	} else if (backup !== null) {
		isOwnBackup = true;
		// A chat the browser could not store is not stored from the backup
		// either. The backup then stays unread, so that a later run takes it.
		if (unsafeChatIds.size > 0) savedMark = priorMark;
		backupOnly = backup
			.chats()
			.filter(({ chat }) => !items.has(chat.id) && !unsafeChatIds.has(chat.id));
		let taken = 0;
		let unstorable = 0;
		const count = (n: number) => n.toLocaleString("en-US");
		await ctx.progress?.("Adding older messages from your WhatsApp backup");
		const emittedChats = new Set<string>();
		for (const { chat } of backupOnly) {
			if (emittedChats.has(chat.id)) continue;
			emittedChats.add(chat.id);
			// A title that cannot be stored is left empty: its messages still count.
			await ctx.emitRecord(CHATS, buildChat(chat, tally).record);
			requiredKeys.push(chat.id);
			hydratedKeys.push(chat.id);
		}
		for (const entry of backup.chats()) {
			const { chat } = entry;
			if (unsafeChatIds.has(chat.id)) continue;
			for (const row of backup.messages(entry)) {
				const built = buildMessage(row, tally, chat.id, {
					kind: chatKind(chat.id),
					meId: ownId,
				});
				if (built.replaced > 0 || !isStorable(MESSAGES, built.record)) {
					unstorable += 1;
					unstored.add(row.id);
					continue;
				}
				await ctx.emitRecord(MESSAGES, built.record);
				taken += 1;
				if (taken % 5_000 === 0)
					await ctx.progress?.(
						`Added ${count(taken)} older messages from your WhatsApp backup`,
					);
			}
		}
		const left = backup.left.unreadable + backup.left.doubtful + unstorable;
		connectorDiagnostic("whatsapp_web", "backup_read", {
			taken,
			unstorable,
			unreadable: backup.left.unreadable,
			doubtful: backup.left.doubtful,
			notices: backup.left.system,
		});
		await ctx.progress?.(
			`Added ${count(taken)} older messages from your WhatsApp backup${left > 0 ? `; ${count(left)} could not be added` : ""}`,
		);
	}

	if (want.has(MESSAGES)) {
		// Pending gaps from earlier runs, every page of them. A chat read
		// completely this run acknowledges its gaps; a chat gapped again this
		// run already re-emitted its gap; a chat read only within this run's
		// bounds (or left out by them) leaves its gaps pending. A
		// recovery-only run reads the pending chats here, and only those. A
		// pending chat without a parent record this run gets no child gap; its
		// gap stays pending untouched. If the chat holds a value that cannot
		// be stored, messages fail. If it is not in the chat list, which was
		// read to its end, no retry brings it back: the run says so and goes
		// on. Stored messages stay, deletion is never inferred from absence.
		const goneChats = new Set<string>();
		const unstorableChats = new Set<string>();
		await forEachPendingGapPage(ctx, firstGapPage, async (fresh) => {
			for (const [chatId, gaps] of fresh) {
				const item = items.get(chatId);
				if (!outcomes.has(chatId) && ctx.recoveryOnly && item !== undefined) {
					if (!messagesReadChat(chatId)) {
						outcomes.set(chatId, "unselected");
						continue;
					}
					if (want.has(CHATS) && chatSelected(item.id))
						await ctx.emitRecord(CHATS, item.record);
					await hydrateChat(item, wantedByChat?.get(chatId));
				}
				const outcome = outcomes.get(chatId);
				if (outcome === "hydrated") {
					await emitRecovered(ctx, chatId, gaps);
					continue;
				}
				if (outcome !== undefined) continue;
				// A pending chat this run's scope would not have read stays
				// pending without holding the scoped run back.
				if (!messagesReadChat(chatId)) continue;
				(unsafeChatIds.has(chatId) ? unstorableChats : goneChats).add(chatId);
			}
		});
		if (goneChats.size > 0) {
			// PROGRESS: a SKIP_RESULT would keep the position from being saved.
			await ctx.emit({
				type: "PROGRESS",
				stream: MESSAGES,
				message: `WhatsApp Web's chat list no longer has ${goneChats.size} chat(s) with older messages still missing, so those messages cannot be read. The messages already imported stay.`,
			});
		}
		const unsafeForMessages = ctx.recoveryOnly
			? 0
			: [...unsafeChatIds].filter(messagesReadChat).length;
		if (unsafeForMessages > 0) {
			await failStream(
				ctx,
				MESSAGES,
				`${unsafeForMessages} chats could not be imported (they hold a value that cannot be stored), so their messages were not read and messages are not checkpointed as complete.`,
				false,
			);
		} else if (unstorableChats.size > 0) {
			await failStream(
				ctx,
				MESSAGES,
				`${unstorableChats.size} chats with pending message gaps hold a value that cannot be stored; their gaps stay pending and messages are not checkpointed as complete.`,
				false,
			);
		} else if (!ctx.recoveryOnly || requiredKeys.length > 0) {
			await emitDetailCoverage(ctx, {
				stream: MESSAGES,
				stateStream: CHATS,
				requiredKeys,
				hydratedKeys,
				gapKeys,
			});
		}
	}

	if (ctx.recoveryOnly) return;

	// groups: the page's own group metadata collection, proven against the
	// group chats of the settled chat list. Its participant ids widen the
	// contact set. Under `resources`, only the requested groups are proven
	// and emitted, unless contacts need every group's participants.
	let groupsMissing: string[] = [];
	let groupsWithoutList: string[] = [];
	let groupsFailed = false;
	const contactIds = new Set<string>();
	for (const chat of [...chats, ...backupOnly.map((entry) => entry.chat)]) {
		if (chatKind(chat.id, chat.server) === "user") contactIds.add(chat.id);
	}
	const fromBackup = new Set<string>();
	if (backup !== null)
		for (const group of backup.groups(backupOnly)) {
			for (const { id } of group.participants ?? []) contactIds.add(id);
			// The phone keeps no members of a group its owner left. An empty list
			// would say that nobody was in it, and replace one saved earlier.
			if (!want.has(GROUPS) || !group.participants?.length) continue;
			const built = buildGroup(group, tally);
			if (built.replaced === 0 && isStorable(GROUPS, built.record)) {
				fromBackup.add(group.id);
				await ctx.emitRecord(GROUPS, built.record);
			}
		}
	if (want.has(GROUPS) || want.has(CONTACTS)) {
		const groupChatIds = chats
			.filter((c) => chatKind(c.id, c.server) === "group")
			.map((c) => c.id)
			.filter(
				(id) =>
					want.has(CONTACTS) ||
					groupBounds.resources === null ||
					groupBounds.resources.has(id),
			);
		const settled = await settleGroups(stores, groupChatIds, timings);
		groupsFailed = settled === null;
		groupsMissing = settled?.missing ?? [];
		groupsWithoutList = settled?.unloaded ?? [];
		const groupRecords: RecordData[] = [];
		let unsafeGroups = 0;
		for (const group of settled?.groups ?? []) {
			for (const p of group.participants ?? []) contactIds.add(p.id);
			if (
				groupBounds.resources !== null &&
				!groupBounds.resources.has(group.id)
			)
				continue;
			const built = buildGroup(group, tally);
			if (built.replaced > 0) {
				unsafeGroups += 1;
				continue;
			}
			const checked = validateRecord(GROUPS, built.record);
			if (!checked.ok) {
				groupsFailed = true;
				break;
			}
			groupRecords.push(built.record);
		}
		if (groupsFailed && want.has(GROUPS)) {
			await failStream(
				ctx,
				GROUPS,
				"WhatsApp Web's group metadata could not be read this run; groups are not checkpointed as complete.",
				true,
			);
		} else if (want.has(GROUPS)) {
			const groupsMissingSelected = groupsMissing.filter(
				(id) => groupBounds.resources === null || groupBounds.resources.has(id),
			);
			for (const record of groupRecords) await ctx.emitRecord(GROUPS, record);
			const unsaved = groupsWithoutList.filter(
				(id) =>
					!fromBackup.has(id) &&
					(groupBounds.resources === null || groupBounds.resources.has(id)),
			);
			// An app that replaces its list would drop a group that is not sent;
			// beside a notice it keeps it, and saves no position. At any other
			// sync nothing is lost, so nothing is said.
			const keepsList = ctx.replacesLists === true && unsaved.length > 0;
			if (keepsList) {
				const one = unsaved.length === 1;
				await ctx.emit({
					type: "SKIP_RESULT",
					stream: GROUPS,
					reason: "temporary_unavailable",
					recovery_hint: RETRY_BY_RUNTIME,
					message: `${unsaved.length} ${one ? "group" : "groups"}, such as ${one ? "one" : "ones"} you left, ${one ? "has" : "have"} no member list on WhatsApp Web. Your saved groups are kept.`,
				});
			}
			if (groupsMissingSelected.length > 0) {
				await failStream(
					ctx,
					GROUPS,
					`${groupsMissingSelected.length} group chats have no group metadata in the page yet; groups are not checkpointed as complete.`,
					true,
				);
			} else if (unsafeGroups > 0) {
				await failStream(
					ctx,
					GROUPS,
					`${unsafeGroups} groups hold a value that cannot be stored and were not imported; groups are not checkpointed as complete.`,
					false,
				);
			} else if (!keepsList) {
				// A group that is not sent leaves the list short: the count says so.
				// A notice would come at every sync to a person who left the group.
				if (unsaved.length > 0) {
					const sent = new Set(
						[...groupRecords.map((r) => String(r.id)), ...fromBackup].filter(
							(id) => groupBounds.resources?.has(id) ?? true,
						),
					);
					await emitDetailCoverage(ctx, {
						stream: GROUPS,
						stateStream: GROUPS,
						requiredKeys: [],
						hydratedKeys: [],
						considered: sent.size + unsaved.length,
						covered: sent.size,
					});
				}
				// With no list at all the page may not have loaded: no position.
				if (unsaved.length === 0 || settled?.groups.length !== 0)
					await ctx.emit({
						type: "STATE",
						stream: GROUPS,
						cursor: {
							version: CURSOR_VERSION,
							ids: groupRecords.map((r) => String(r.id)),
						},
					});
			}
		}
	}

	// contacts: the page's contact collection filtered to the chat and group
	// participant ids seen above, and to the requested ones under
	// `resources` (the page is asked for those ids only). An id the
	// collection holds no contact for is still a contact that appears in the
	// owner's chats: it gets a record with its id and no names, never a
	// silent omission. One that an earlier run stored keeps its record: one
	// without names would replace it.
	if (want.has(CONTACTS) && groupsFailed) {
		await failStream(
			ctx,
			CONTACTS,
			"WhatsApp group participants could not be read this run; contacts are not checkpointed as complete.",
			true,
		);
	} else if (want.has(CONTACTS)) {
		const selectedContactIds = [...contactIds].filter(
			(id) =>
				contactBounds.resources === null || contactBounds.resources.has(id),
		);
		const contacts = parseContactsPage(
			await stores.listContacts(selectedContactIds),
		);
		const wantedContacts = new Set(selectedContactIds);
		const byId = new Map<string, WaContact>();
		for (const contact of contacts ?? []) {
			if (wantedContacts.has(contact.id) && !byId.has(contact.id))
				byId.set(contact.id, contact);
		}
		const prior = ctx.state?.[CONTACTS] as
			| { ids?: unknown; known_ids?: unknown }
			| undefined;
		const stringIds = (value: unknown): string[] =>
			Array.isArray(value)
				? value.filter((id): id is string => typeof id === "string")
				: [];
		const priorIds = stringIds(prior?.ids);
		// Inventory and name-protection are different facts. A contact whose
		// chat temporarily disappeared can return before its name is loaded.
		// Keep prior knowledge of delivered records without asserting that
		// an absent contact belongs to this run's inventory.
		const storedIds = new Set([...stringIds(prior?.known_ids), ...priorIds]);
		// A limited read proves nothing about the other contacts.
		const retainedIds = new Set<string>(
			contactBounds.resources !== null || contactBounds.timeBounded
				? priorIds
				: [],
		);
		const keptIds: string[] = [];
		const contactRecords: RecordData[] = [];
		let unsafeContacts = 0;
		let contactsFailed = contacts === null;
		for (const id of contacts === null ? [] : selectedContactIds) {
			if (!byId.has(id) && storedIds.has(id)) {
				keptIds.push(id);
				continue;
			}
			const built = buildContact(byId.get(id) ?? { id }, tally);
			if (built.replaced > 0) {
				unsafeContacts += 1;
				continue;
			}
			const checked = validateRecord(CONTACTS, built.record);
			if (!checked.ok) {
				contactsFailed = true;
				break;
			}
			contactRecords.push(built.record);
		}
		if (!contactsFailed) {
			for (const record of contactRecords) {
				const id = String(record.id);
				const selected = ctx.isRecordSelected?.(CONTACTS, record) ?? true;
				await ctx.emitRecord(CONTACTS, record);
				// Runtime may omit a record. Keep its prior knowledge, never invent it.
				if (selected || storedIds.has(id)) retainedIds.add(id);
			}
		}
		if (contactsFailed) {
			await failStream(
				ctx,
				CONTACTS,
				"WhatsApp Web's contact collection could not be read this run; contacts are not checkpointed as complete.",
				true,
			);
		} else if (groupsMissing.length > 0) {
			await failStream(
				ctx,
				CONTACTS,
				`${groupsMissing.length} group chats have no group metadata in the page yet, so their participants are unknown; contacts are not checkpointed as complete.`,
				true,
			);
		} else if (unsafeContacts > 0) {
			await failStream(
				ctx,
				CONTACTS,
				`${unsafeContacts} contacts hold a value that cannot be stored and were not imported; contacts are not checkpointed as complete.`,
				false,
			);
		} else if (ctx.replacesLists === true && groupsWithoutList.length > 0) {
			// A person seen only in such a group would drop out of the list.
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: CONTACTS,
				reason: "temporary_unavailable",
				recovery_hint: RETRY_BY_RUNTIME,
				message:
					"Some group member lists are not on WhatsApp Web, so the contact list may be short. Your saved contacts are kept.",
			});
		} else {
			await ctx.emit({
				type: "STATE",
				stream: CONTACTS,
				cursor: {
					version: CURSOR_VERSION,
					ids: [
						...retainedIds,
						...keptIds.filter((id) => !retainedIds.has(id)),
					],
					known_ids: [...new Set([...storedIds, ...retainedIds, ...keptIds])],
				},
			});
		}
	}

	// chats' STATE after all its records and its child's coverage. It marks
	// only the chats this run's scope selects.
	if (want.has(CHATS)) {
		if (unsafeChats > 0) {
			await failStream(ctx, CHATS, unsafeChatsMessage(unsafeChats), false);
			return;
		}
		const marks: Record<string, ChatMark> = {};
		for (const item of items.values()) {
			if (!chatSelected(item.id)) continue;
			marks[item.id] = { t: item.t, history_state: item.history_state };
		}
		await ctx.emit({
			type: "STATE",
			stream: CHATS,
			cursor: {
				version: CURSOR_VERSION,
				chats: marks,
				...(savedMark === null ? {} : { backup: savedMark }),
			},
		});
	}
	// Last, for it can take long: a run that fails here has said all the rest.
	if (want.has(ATTACHMENTS))
		await sendAttachments(ctx, isOwnBackup ? backup : null, unstored);
}

/** "refused": another file or key is needed. "unread": the next sync may read it. */
type BackupProblemKind = "refused" | "unread";

/**
 * The backup's photos, videos and files. The browser gives none: getting one
 * there would ask the phone for it. Without a backup they wait for one, which
 * holds up nothing else.
 */
async function sendAttachments(
	ctx: Parameters<typeof collectWith>[0],
	backup: BackupImport | null,
	unstored: ReadonlySet<string>,
): Promise<void> {
	const prior = parseMediaMark(ctx.state?.[ATTACHMENTS]);
	const waits = {
		stream: ATTACHMENTS,
		recovery_hint: { action: "not_retriable", retryable: false },
	} as const;
	const covered = (n: number) =>
		ctx.emit(
			buildDetailCoverageMessage({
				stream: ATTACHMENTS,
				stateStream: ATTACHMENTS,
				requiredKeys: [],
				hydratedKeys: [],
				considered: n,
				covered: n,
			}),
		);
	if (backup === null) {
		if (ctx.backupProblem === "refused")
			// Said only here: on `messages` or `chats` it would hold back the
			// saved place of what the browser gave.
			await ctx.emit({
				type: "SKIP_RESULT",
				...waits,
				reason: "file_details_invalid",
				message:
					"The WhatsApp backup was not found or could not be opened with the saved key, so nothing was taken from it.",
			});
		else if (ctx.backup || ctx.backupProblem)
			await ctx.emit({
				type: "SKIP_RESULT",
				...waits,
				reason: "backup_deferred",
				message:
					"The WhatsApp backup was not used in this sync, so its photos, videos and files are not here yet.",
			});
		else if (prior?.taken) await covered(0);
		else
			await ctx.emit({
				type: "SKIP_RESULT",
				...waits,
				reason: "backup_deferred",
				message:
					"Photos, videos and files come from a WhatsApp backup with its Media folder.",
			});
		return;
	}
	const { findMediaFolder, hostUpload, sendMedia, takenUnder } = await import(
		"./backup-media.ts"
	);
	const folder = await findMediaFolder(backup.file);
	if (folder === null) {
		await ctx.emit({
			type: "SKIP_RESULT",
			...waits,
			reason: "media_folder_deferred",
			message:
				"The WhatsApp backup came without its Media folder, so photos, videos and files are not here yet.",
		});
		return;
	}
	const upload = ctx.upload ?? hostUpload("whatsapp-web");
	if (upload === null) {
		await ctx.emit({
			type: "SKIP_RESULT",
			...waits,
			reason: "file_store_unavailable",
			message:
				"This server gave the sync no way to store files, so photos, videos and files are not here yet.",
		});
		return;
	}
	const { isRecordSelected } = ctx;
	const scope = ctx.requested?.get(ATTACHMENTS) as StreamScope | undefined;
	const until = scope?.time_range?.until;
	// The runtime is not asked about a file past the end date: see `withEndDates`.
	const isSelected = (record: RecordData) =>
		(until === undefined ||
			!isOutsideTimeRange({ until }, record.sent_at, "date-time")) &&
		(isRecordSelected?.(ATTACHMENTS, record) ?? true);
	const outcome = await sendMedia({
		backup: { media: () => backup.media(unstored) },
		folder,
		prior,
		taken: takenUnder(backup.mark.fingerprint, scope),
		upload,
		isSelected,
		emitRecord: (record) => ctx.emitRecord(ATTACHMENTS, record),
		progress: async (message) => ctx.progress?.(message),
	});
	if (outcome.timeIsUp && placeMoved(prior, outcome.mark))
		await ctx.emit(
			moreToCome({
				stream: ATTACHMENTS,
				reason: "attachments_deferred",
				boundary: "attachments",
				message: "More photos, videos and files come with the next sync.",
				positionSaved: true,
				read: outcome.covered,
			}),
		);
	else if (outcome.covered === outcome.considered)
		await covered(outcome.considered);
	await ctx.emit({
		type: "STATE",
		stream: ATTACHMENTS,
		cursor: { version: CURSOR_VERSION, ...outcome.mark },
	});
}

function unsafeChatsMessage(count: number): string {
	return `${count} chats hold a value that cannot be stored and were not imported; chats are not checkpointed as complete.`;
}

/** Why a chat's walk did not cover its local store, for its DETAIL_GAP. */
interface WalkGap {
	reason: "temporary_unavailable" | "retry_exhausted";
	class: string;
	message: string;
}

/**
 * The per-chat walk's outcome: every message it read is emitted either way;
 * `gap` is set when the walk did not reach the end it was after. `reached`
 * says which end that was: the local store's own end, the start of the
 * time window, or every requested message id of the chat.
 */
interface WalkOutcome {
	emitted: number;
	gap: WalkGap | null;
	reached: "end" | "since" | "wanted";
}

/**
 * What one chat's walks share across a re-walk after its history request:
 * the ids already handled (emitted, or withheld as unstorable) and the
 * run-wide set of message ids found.
 */
interface WalkState {
	/** The oldest message time read, epoch seconds. */
	oldest: number | null;
	seen: Set<string>;
	unsafe: Set<string>;
	found: Set<string>;
	/** The owner's own id, once a page answer named it. */
	me?: string | undefined;
}

interface WalkOptions {
	sinceMs: number | null;
	/** The requested message ids of this chat; the walk stops once all are found. */
	wanted: ReadonlySet<string> | undefined;
	bounds: StreamBounds;
}

/** The gap a walk's stop reason means, or null for a walk that covered the store. */
export function walkGap(walk: {
	status: number;
	complete: boolean;
	stop: string | null;
}): WalkGap | null {
	if (walk.status !== 200) {
		return {
			reason: "temporary_unavailable",
			class: `local_store_status_${String(walk.status)}`,
			message:
				"the local message store answered a page with a non-200 status mid-walk",
		};
	}
	if (walk.complete) return null;
	if (walk.stop === "page_cap" || walk.stop === "no_progress") {
		return {
			reason: "retry_exhausted",
			class: "local_walk_page_cap",
			message: `the local walk stopped after its page budget (${walk.stop})`,
		};
	}
	if (walk.stop === "no_anchor") {
		return {
			reason: "temporary_unavailable",
			class: "no_in_memory_anchor",
			message:
				"the chat has activity but no message in memory, so there is no key of the client's own to page its local store from",
		};
	}
	return {
		reason: "temporary_unavailable",
		class: "local_walk_incomplete",
		message: `the local walk ended without the store's own short page (${String(walk.stop)})`,
	};
}

/**
 * A failure the reload recovery raises for the whole run: the reloaded page
 * is signed out or open in another window, its stores never become ready,
 * or it reloaded more times than a run recovers from. It ends the run;
 * it is never one chat's gap.
 */
function isRunLevelFailure(error: unknown): boolean {
	const code =
		typeof error === "object" && error !== null && "code" in error
			? error.code
			: undefined;
	return (
		code === AUTH_FAILED_CODE ||
		code === OPENED_ELSEWHERE_CODE ||
		code === "whatsapp_web_page_reloaded" ||
		code === "whatsapp_web_stores_not_ready"
	);
}

/** Drop a walk's anchor, best effort; a run-level failure still ends the run. */
async function releaseWalk(
	stores: WhatsAppWebStores,
	chatId: string,
	token: string,
): Promise<void> {
	try {
		await stores.releaseChatWalk(chatId, token);
	} catch (error) {
		if (isRunLevelFailure(error)) throw error;
	}
}

/**
 * Walk one chat's local store chunk by chunk until the store's own short
 * page (or a stop that is not the end, which becomes the chat's gap). Under
 * `sinceMs` the in-page walk also ends at the first full page wholly older
 * than the window (`reached: "since"`); with `wanted` the walk ends once
 * every requested id of the chat has been found (`reached: "wanted"`). Every
 * page is anchored on the client's own message keys; a requested id is only
 * compared, never used to page from.
 *
 * `state` is shared by the walks of one chat (a re-walk after its history
 * request does not emit a message twice) and holds the run-wide found ids.
 */
async function walkMessagesForChat(
	ctx: WhatsAppCollectContext,
	stores: WhatsAppWebStores,
	tally: TextTally,
	item: Pick<ChatItem, "id" | "kind">,
	state: WalkState,
	options: WalkOptions,
): Promise<WalkOutcome> {
	const chatId = item.id;
	// What this walk read, for its own progress check: a re-walk reads
	// messages an earlier walk already emitted, and that is still progress.
	const read = new Set<string>();
	let token: string | null = null;
	const unsafeGap = (): WalkGap | null =>
		state.unsafe.size > 0
			? {
					reason: "retry_exhausted",
					class: "unsafe_text",
					message: `${state.unsafe.size} messages hold a value that cannot be stored and were not imported`,
				}
			: null;
	const allWanted = (): boolean =>
		options.wanted !== undefined &&
		[...options.wanted].every((id) => state.found.has(id));
	for (;;) {
		let raw: unknown;
		try {
			raw = await stores.readChatMessages(chatId, token, options.sinceMs);
		} catch (error) {
			if (isRunLevelFailure(error)) throw error;
			// The error text can quote the page script, which names the chat, and
			// a chat's id holds a phone number: only the error's kind is logged.
			console.error(
				`whatsapp_web: failed to read the messages of one chat (${error instanceof Error ? error.name : typeof error})`,
			);
			if (token !== null) await releaseWalk(stores, chatId, token);
			return {
				emitted: state.seen.size,
				gap: {
					reason: "temporary_unavailable",
					class: "local_walk_failed",
					message: "the in-page message walk threw",
				},
				reached: "end",
			};
		}
		// Fail loudly on shape/schema problems: they are not source
		// unavailability, so they must not become a DETAIL_GAP.
		const parsed = parseChatWalk(raw);
		if (parsed === null || parsed.chat_id !== chatId) {
			throw upgradeFailure(
				"whatsapp_web_unexpected_shape",
				"WhatsApp Web's message walk came back in a shape the connector cannot read.",
			);
		}
		assertWalkStatusIsPerChat(parsed.status);
		if (parsed.me_id?.endsWith("@lid") || state.me === undefined)
			state.me = parsed.me_id ?? undefined;
		let fresh = 0;
		for (const row of [...parsed.memory, ...parsed.messages]) {
			if (read.has(row.id)) continue;
			read.add(row.id);
			fresh += 1;
			if (typeof row.t === "number")
				state.oldest = Math.min(state.oldest ?? row.t, row.t);
			if (options.bounds.resources?.has(row.id) === true)
				state.found.add(row.id);
			if (state.seen.has(row.id)) continue;
			state.seen.add(row.id);
			// chat_id is the walk's own chat id — the same string the chats
			// stream emitted — not the message model's id.remote, which can
			// serialize differently (lid/c.us dual ids) and break the parent
			// link the coverage accounting depends on.
			const built = buildMessage(row, tally, parsed.chat_id, {
				kind: item.kind,
				meId: parsed.me_id,
			});
			if (built.replaced > 0 || !isStorable(MESSAGES, built.record)) {
				// A value that cannot be stored is not emitted as an empty one:
				// the message is withheld and, when the scope selects it, the
				// chat gaps visibly below.
				if (mayBeSelected(options.bounds, row.id, isoMs(built.record.sent_at)))
					state.unsafe.add(row.id);
				continue;
			}
			await ctx.emitRecord(MESSAGES, built.record);
		}
		if (!parsed.more || parsed.token === null) {
			const gap = walkGap(parsed) ?? unsafeGap();
			if (gap === null && allWanted())
				return { emitted: state.seen.size, gap, reached: "wanted" };
			return {
				emitted: state.seen.size,
				gap,
				reached: parsed.stop === "before_since" ? "since" : "end",
			};
		}
		token = parsed.token;
		if (allWanted()) {
			await releaseWalk(stores, chatId, token);
			return { emitted: state.seen.size, gap: unsafeGap(), reached: "wanted" };
		}
		// A chunk that brought no message the walk had not read is not
		// progress toward the store's end: stop and gap instead of spinning.
		// Otherwise the walk goes on, chunk after chunk, until the store's own
		// short page; there is no per-run cap that would leave older
		// messages unreachable.
		if (fresh === 0) {
			await releaseWalk(stores, chatId, token);
			return {
				emitted: state.seen.size,
				gap: walkGap({ status: 200, complete: false, stop: "no_progress" }),
				reached: "end",
			};
		}
	}
}

/** Structural collect context: what collect() reads, and nothing more. */
export type WhatsAppRunContext = Pick<
	BrowserCollectContext,
	"emit" | "emitRecord" | "requested"
> &
	Partial<
		Pick<
			BrowserCollectContext,
			| "detailGaps"
			| "isRecordSelected"
			| "recoveryOnly"
			| "replacesLists"
			| "reportStreamFailure"
			| "requestDetailGapPage"
			| "progress"
			| "state"
		>
	> & { page: Pick<Page, "evaluate"> };

/**
 * The backup the person gave, opened, or null: none given, imported before, or
 * not usable. An unusable one is named and does not stop the browser's sync.
 * Its reader needs the disk, which a phone app's host does not have, so it is
 * loaded only when a backup was given.
 */
async function openGivenBackup(
	ctx: Pick<WhatsAppRunContext, "progress" | "requested" | "state">,
): Promise<BackupImport | BackupProblemKind | null> {
	const env = typeof process === "undefined" ? undefined : process.env;
	const given = env?.WHATSAPP_BACKUP_DIR;
	const key = env?.WHATSAPP_BACKUP_KEY;
	if (!given || !key) return null;
	const { BackupImport, findBackup } = await import("./backup-import.ts");
	const { BackupError } = await import("./backup-open.ts");
	const { isMediaTaken } = await import("./backup-media.ts");
	const file = findBackup(given);
	if (file === null) {
		await ctx.progress?.(
			"No WhatsApp backup (msgstore.db.crypt15) was found in the given folder",
		);
		return "refused";
	}
	try {
		return await BackupImport.open(
			file,
			key,
			parseBackupMark(ctx.state?.[CHATS]),
			ctx.requested.has(GROUPS),
			ctx.requested.has(ATTACHMENTS)
				? (fingerprint) =>
						isMediaTaken(
							file,
							fingerprint,
							ctx.requested.get(ATTACHMENTS),
							parseMediaMark(ctx.state?.[ATTACHMENTS]),
						)
				: undefined,
		);
	} catch (error) {
		// Other errors can quote a path; only their kind is logged.
		connectorDiagnostic("whatsapp_web", "backup_not_opened", {
			problem:
				error instanceof BackupError
					? error.problem
					: error instanceof Error
						? error.name
						: "unknown",
		});
		await ctx.progress?.(
			error instanceof BackupError
				? error.message
				: "The WhatsApp backup could not be read",
		);
		return error instanceof BackupError ? "refused" : "unread";
	}
}

/**
 * Pages a phone linked during this run's ensureSession. The runtime hands
 * collect() the same page object, so collect() knows the client is on its
 * first sync. A WeakSet holds nothing alive and nothing about the account.
 */
const freshlyLinkedPages = new WeakSet<object>();

export async function collect(
	ctx: WhatsAppRunContext,
	timings: CollectionTimings = DEFAULT_TIMINGS,
): Promise<void> {
	const want = new Set(
		[...ctx.requested.keys()].filter((s) => ALL_STREAMS.includes(s)),
	);
	if (want.size === 0) return;
	// Every script runs in the page's MAIN world: the app's module loader is
	// not visible to an isolated world.
	const startedMs = Date.now();
	const freshLink = freshlyLinkedPages.delete(ctx.page);
	const main = mainWorld(ctx.page);
	await waitForStores(
		{
			// A page that reloads here is still loading.
			evaluate: async (script) => {
				try {
					return await main.evaluate(script);
				} catch (error) {
					if (isPageReloadError(error)) return null;
					throw error;
				}
			},
		},
		STORE_WAIT_ATTEMPTS,
		STORE_WAIT_MS,
		want,
	);
	const account = await readOwnAccount(main).catch(() => NO_ACCOUNT);
	const { version } = await readPageContext(main);
	const stores = new ReloadAwareStore(
		new WhatsAppWebStore(main),
		main,
		want,
		timings.reloadAttempts ?? STORE_WAIT_ATTEMPTS,
		timings.reloadMs ?? STORE_WAIT_MS,
		{ startedMs, version, account },
	);
	const tally = new TextTally();
	const opened = ctx.recoveryOnly ? null : await openGivenBackup(ctx);
	const backupProblem = typeof opened === "string" ? opened : undefined;
	const backup = typeof opened === "string" ? null : opened;
	try {
		await collectWith(
			{
				backup,
				...(backupProblem ? { backupProblem } : {}),
				emit: ctx.emit,
				emitRecord: ctx.emitRecord,
				...(ctx.isRecordSelected
					? { isRecordSelected: ctx.isRecordSelected }
					: {}),
				requested: ctx.requested,
				detailGaps: ctx.detailGaps ?? [],
				recoveryOnly: ctx.recoveryOnly === true,
				replacesLists: ctx.replacesLists === true,
				freshLink,
				...(ctx.state ? { state: ctx.state } : {}),
				...(ctx.progress ? { progress: ctx.progress } : {}),
				...(ctx.reportStreamFailure
					? { reportStreamFailure: ctx.reportStreamFailure }
					: {}),
				...(ctx.requestDetailGapPage
					? { requestDetailGapPage: ctx.requestDetailGapPage }
					: {}),
			},
			stores,
			tally,
			timings,
		);
	} finally {
		await backup?.close();
		// Run log only: whether this client may ask the phone for older history.
		// Read at the end: a phone that was just linked says so some time later.
		connectorDiagnostic("whatsapp_web", "history_on_demand", {
			enabled: await readHistoryGate(main),
		});
		// Diagnostics about replaced text live on stderr, never on stdout.
		for (const [stream, count] of tally.byStream) {
			if (count > 0) {
				console.error(
					`whatsapp_web: ${count} text values in ${stream} held characters that cannot be stored and were not imported`,
				);
			}
		}
	}
}

// ─── Session plumbing ────────────────────────────────────────────────────

/**
 * The desktop session probe: the same signed-in check as the PageShim probe
 * (exact web.whatsapp.com origin and a client that knows its own user), so a
 * QR sign-in page or a look-alike host never passes as a live session. The
 * client must run too; one that does not yet is left to ensureSession's wait.
 */
export async function probeSession({
	page,
}: ProbeSessionArgs): Promise<boolean> {
	if (!isWhatsAppOrigin(page.url())) return false;
	return (await probeWhatsAppSessionOnPage(page)) && (await isRunning(page));
}

/** True only for a URL whose origin is exactly https://web.whatsapp.com. */
export function isWhatsAppOrigin(url: string): boolean {
	try {
		return new URL(url).origin === WHATSAPP_ORIGIN;
	} catch {
		return false;
	}
}

/**
 * Signed-in check for a page the host already holds: the tab is on
 * web.whatsapp.com, the app's module loader is up, and the client knows its
 * own user (a QR or signed-out screen has none). It returns plain booleans
 * only and reads no chat, contact or message.
 */
export const SIGNED_IN_SCRIPT = `
(() => {
	if (location.origin !== ${JSON.stringify(WHATSAPP_ORIGIN)}) return false;
	if (typeof window.require !== "function") return false;
	try {
		const M = window.require("WAWebUserPrefsMeUser");
		return !!(M.getMaybeMePnUser() || M.getMaybeMeLidUser());
	} catch {
		return false;
	}
})()
`;

const PROBE_ATTEMPTS = 3;
const PROBE_WAIT_MS = 1_000;

/**
 * Session probe for hosts that pass a page (the mobile PageShim host). It
 * never navigates, so repeating it while the owner signs in is safe, and it
 * waits only a few seconds for the app to know its own user.
 */
export async function probeWhatsAppSessionOnPage(
	page: MainWorldPage,
	waitMs: number = PROBE_WAIT_MS,
): Promise<boolean> {
	const main = mainWorld(page);
	for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
		try {
			if ((await main.evaluate(SIGNED_IN_SCRIPT)) === true) return true;
		} catch {
			// A page mid-navigation cannot be read yet: not signed in, for now.
		}
		if (attempt < PROBE_ATTEMPTS - 1) await wait(waitMs);
	}
	return false;
}

/**
 * Where the app on the page stands, as one plain string: "signed_in" when the
 * client knows its own user (the probe's check), "signed_out" when it shows
 * its sign-in QR code (the socket stream in QR mode, or the QR canvas on the
 * landing screen), otherwise "loading". It reads no chat, contact or message.
 */
export const SESSION_STATE_SCRIPT = `
(() => {
	if (location.origin !== ${JSON.stringify(WHATSAPP_ORIGIN)}) return "loading";
	const mod = (name) => { try { return typeof window.require === "function" ? window.require(name) : null; } catch { return null; } };
	const me = mod("WAWebUserPrefsMeUser");
	try { if (me && (me.getMaybeMePnUser() || me.getMaybeMeLidUser())) return "signed_in"; } catch {}
	const stream = mod("WAWebStreamModel");
	let mode = null;
	try { mode = stream && stream.Stream ? stream.Stream.mode : null; } catch { mode = null; }
	if (mode === "QR") return "signed_out";
	if (document.querySelector("div[data-ref] canvas, canvas[aria-label*='QR' i], canvas[aria-label*='scan' i]")) return "signed_out";
	return "loading";
})()
`;

export type SessionState = "signed_in" | "signed_out" | "loading";

/** One non-navigating read of the app's session state. */
export async function readSessionState(
	page: MainWorldPage,
): Promise<SessionState> {
	try {
		const state = await mainWorld(page).evaluate(SESSION_STATE_SCRIPT);
		return state === "signed_in" || state === "signed_out" ? state : "loading";
	} catch {
		// A page mid-navigation cannot be read yet.
		return "loading";
	}
}

export interface SessionTimings {
	/** Reads while the freshly opened app boots, before handing it over. */
	bootAttempts: number;
	bootMs: number;
	/** Readiness poll interval while the person scans the QR code. */
	handoffProbeMs: number;
	handoffTimeoutSeconds: number;
}

export const DEFAULT_SESSION_TIMINGS: SessionTimings = {
	bootAttempts: 30,
	bootMs: 1_000,
	handoffProbeMs: 3_000,
	handoffTimeoutSeconds: 30 * 60,
};

/**
 * Whether the app runs with its chats at hand. A saved profile still knows its
 * own user after the phone unlinked it, until the app has asked WhatsApp and
 * reloads to the QR code; before that its stream is not in mode MAIN.
 */
async function isRunning(page: MainWorldPage): Promise<boolean> {
	const main = mainWorld(page);
	try {
		return (
			parseSyncState(await main.evaluate(SYNC_SCRIPT))?.mode === "MAIN" &&
			parseStoresReadiness(await main.evaluate(STORES_SCRIPT))?.chats === true
		);
	} catch {
		return false;
	}
}

/**
 * Read the app until it runs signed in or shows its QR code, never
 * navigating. When the budget ends, the last state read counts.
 */
async function waitForBootedState(
	page: MainWorldPage,
	timings: SessionTimings,
	attempt = 0,
): Promise<SessionState> {
	const state = await readSessionState(page);
	if (
		state === "signed_out" ||
		attempt + 1 >= timings.bootAttempts ||
		(state === "signed_in" && (await isRunning(page)))
	)
		return state;
	await wait(timings.bootMs);
	return waitForBootedState(page, timings, attempt + 1);
}

/**
 * Opens web.whatsapp.com in the connector's own page when it is elsewhere
 * (never a second tab). A signed-in client goes straight to collection. One
 * showing its sign-in QR code (or not done loading) is handed to the person
 * to link this browser from their phone; collection starts only once the
 * client knows its own user. When no one links it before the handoff ends,
 * the run fails as whatsapp_web_auth_failed.
 */
export async function ensureSession(
	{
		assist,
		capture,
		completeAssistance,
		page,
		sendInteraction,
	}: Pick<
		EnsureSessionArgs,
		"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
	>,
	timings: SessionTimings = DEFAULT_SESSION_TIMINGS,
): Promise<void> {
	if (!isWhatsAppOrigin(page.url())) {
		await page.goto(WHATSAPP_HOME_URL, { waitUntil: "domcontentloaded" });
	}
	if ((await waitForBootedState(page, timings)) === "signed_in") return;
	let ready: boolean;
	try {
		ready = await manualBrowserLogin({
			assist,
			autoProbeIntervalMs: timings.handoffProbeMs,
			...(capture ? { capture } : {}),
			completeAssistance,
			isProbeSuccessful: (live: boolean) => live,
			message: WHATSAPP_LOGIN_MESSAGE,
			page,
			probe: async () => (await readSessionState(page)) === "signed_in",
			readinessProbe: async (p) => (await readSessionState(p)) === "signed_in",
			readinessProbeOnHandoffPage: true,
			reason: "login",
			sendInteraction,
			timeoutSeconds: timings.handoffTimeoutSeconds,
		});
	} catch (error) {
		if (error instanceof BrowserHandoffReadinessTimedOutError) {
			throw sessionAuthFailure(
				"WhatsApp Web stayed on its sign-in QR code: no phone linked this browser before the sign-in window closed",
			);
		}
		throw error;
	}
	if (!ready) {
		throw sessionAuthFailure(
			"WhatsApp Web is showing its sign-in QR code: the session is not signed in",
		);
	}
	// A phone linked this browser during this run: the client now downloads
	// its chats from the phone, which collect() waits for with a longer budget.
	freshlyLinkedPages.add(page);
}

/**
 * The sign-in failure ensureSession throws. The runtime's session wrapper
 * keeps a code only when the whole thrown message is one bare snake_case
 * token (it drops the error's own code and retryable flag), so the message
 * is exactly the code and the human sentence goes to stderr as a diagnostic.
 * `whatsapp_web_auth_failed` does not match the connector's retryable
 * pattern, so the run ends non-retryable.
 */
function sessionAuthFailure(diagnostic: string): Error {
	console.error(`whatsapp_web: ${diagnostic}`);
	return new Error(AUTH_FAILED_CODE);
}

/**
 * The client's own phone-number and LID user ids, kept in memory only to
 * notice a reload into another account; never a diagnostic, error or record.
 * The two are compared separately: one can load before the other.
 */
interface OwnAccount {
	pn: string | null;
	lid: string | null;
}

const NO_ACCOUNT: OwnAccount = { pn: null, lid: null };

const OWN_ACCOUNT_SCRIPT = `
(() => {
	const idOf = (read) => {
		try {
			const user = read();
			if (!user) return null;
			const id = user._serialized || user.toString();
			return typeof id === "string" && id.length > 0 && id !== "[object Object]" ? id : null;
		} catch { return null; }
	};
	let me = null;
	try { me = window.require("WAWebUserPrefsMeUser"); } catch { return { pn: null, lid: null }; }
	return { pn: idOf(() => me.getMaybeMePnUser()), lid: idOf(() => me.getMaybeMeLidUser()) };
})()
`;

async function readOwnAccount(page: ScriptRunner): Promise<OwnAccount> {
	let value: unknown;
	try {
		value = await page.evaluate(OWN_ACCOUNT_SCRIPT);
	} catch (error) {
		if (isPageReloadError(error)) throw error;
		return NO_ACCOUNT;
	}
	if (typeof value !== "object" || value === null) return NO_ACCOUNT;
	const { pn, lid } = value as { pn?: unknown; lid?: unknown };
	const id = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
	return { pn: id(pn), lid: id(lid) };
}

/** True only when an id of the same kind is known on both sides and differs. */
function isOtherAccount(before: OwnAccount, after: OwnAccount): boolean {
	const differs = (a: string | null, b: string | null) =>
		a !== null && b !== null && a !== b;
	return differs(before.pn, after.pn) || differs(before.lid, after.lid);
}

/** True when an id of the same kind is known on both sides and matches. */
function isSameAccount(before: OwnAccount, after: OwnAccount): boolean {
	return (
		(before.pn !== null && before.pn === after.pn) ||
		(before.lid !== null && before.lid === after.lid)
	);
}

// ─── Entry point ────────────────────────────────────────────────────────

/** The failures a later run can clear on its own. */
export const RETRYABLE_PATTERN =
	/whatsapp_web_stores_not_ready|whatsapp_web_chat_list_never_settled|whatsapp_web_empty_chat_list|net::ERR|ECONN|fetch failed/i;

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "whatsapp_web",
		browser: { profileName: "whatsapp_web" },
		validateRecord,
		retryablePattern: RETRYABLE_PATTERN,
		ensureSession,
		probeSession,
		probeSessionIsAuthoritative: true,
		collect: (ctx: BrowserCollectContext) => collect(ctx),
	});
}
