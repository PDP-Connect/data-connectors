// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Ten years of a heavy user's invented data, for each connector. Each entry
 * takes the invented service of the connector's own test file (`T`) and the
 * connector itself (`X`), with the connector's own page budgets and pauses.
 * `replace` changes only what a small test chose for itself, such as two rows
 * to a page, to what the connector asks the real service for.
 */

/** The pause between two pages of posts in connectors/meta/index.ts. */
const META_PAGE_DELAY_MS = 1500;
const DAYS = 3650;
/** `count` moments, evenly over the ten years before the clock's today. */
const spread = (count, i) => Math.floor((i * DAYS) / count) - (DAYS - 355);
const list = (count, make) => Array.from({ length: count }, (_, i) => make(i));
const keys = (rows, key = "id") => rows.map((row) => String(row[key]));

/** Counts each call of an in-page read. */
const countedPage = (page, answered, id) => ({
	...page,
	evaluate: async (fn, arg) => {
		await answered(id?.(arg));
		return page.evaluate(fn, arg);
	},
});
const useFetch = (fake, answered) => {
	globalThis.fetch = async (input, init) => {
		await answered(String(input?.url ?? input));
		return fake(input, init);
	};
};

export const sources = {
	github: {
		replace: {
			"random-syncs.test.ts": [
				["const size = 2;", 'const size = Number(url.searchParams.get("per_page") ?? 30);'],
				["const newest = (rows: Row[]) => [...rows].sort(", "const newest = (rows: Row[]) => (rows as any).sorted ?? [...rows].sort("],
			],
		},
		make({ T, X, n, answered }) {
			const source = new T.FictionalSource();
			const [repos, issues, pulls] = [n(200), n(4000), n(5000)];
			const fill = (target, rows) => target.splice(0, target.length, ...rows);
			fill(
				source.repos,
				list(repos, (i) => T.repo(i + 1, spread(repos, i))),
			);
			fill(
				source.issues,
				list(issues, (i) => T.row(100_000 + i, spread(issues, i))),
			);
			fill(
				source.pulls,
				list(pulls, (i) => T.row(200_000 + i, spread(pulls, i))),
			);
			fill(source.elsewhere, []);
			const read = source.fakeFetch({}, () => {});
			useFetch((input, init) => {
				const url = new URL(String(input?.url ?? input));
				if (url.pathname === "/search/issues") return githubSearch(url, source);
				// The account is as old as its history.
				if (url.pathname === "/user") return Response.json({ id: 42, login: "fictional", created_at: T.day(spread(1, 0) - 1) });
				return read(input, init);
			}, answered);
			return {
				history: `${repos} repositories, ${issues} issues, ${pulls} pull requests`,
				streams: [...T.STREAMS],
				rows: () => ({ repositories: keys(source.repos), issues: keys(source.issues), pull_requests: keys(source.pulls) }),
				collect: (ctx) => X.collectGithub({ ...ctx, credentials: { GITHUB_PERSONAL_ACCESS_TOKEN: "fictional-local-only" } }),
			};
		},
	},
	readwise: {
		replace: { "random-syncs.test.ts": [["from + 2", "from + 100"]] },
		make({ T, X, n, answered }) {
			const library = new T.Library();
			const [books, each] = [n(1500), 20];
			const day = 86_400_000;
			for (let b = 0; b < books; b++)
				for (let h = 0; h < each; h++) library.put(b + 1, b * each + h + 1, T.BASE + spread(books, b) * day - 40 * day, `text ${b} ${h}`);
			const { readPage } = library.read({});
			return {
				history: `${books} books, ${books * each} highlights`,
				streams: [...T.STREAMS],
				rows: () => ({
					books: [...library.books.keys()].map(String),
					highlights: [...library.books.values()].flatMap((b) => [...b.highlights.keys()].map(String)),
				}),
				collect: (ctx) =>
					X.collectReadwise({ ...ctx, credentials: { READWISE_ACCESS_TOKEN: "synthetic" } }, async (...args) => {
						await answered(`${args[1]} ${args[2]} ${args[4]}`);
						return readPage(...args);
					}),
			};
		},
	},
	google_calendar: {
		replace: { "random-syncs.test.ts": [["const end = offset + 2;", "const end = offset + 250;"]] },
		make({ T, X, n, answered }) {
			const source = new T.FictionalCalendar();
			const each = n(8000);
			for (const [cal, log] of source.changes) log.splice(0, log.length, ...list(each, (i) => T.event(`${cal}-${i}`, spread(each, i))));
			const client = source.client({});
			const counted = {
				listCalendars: async () => (await answered("calendars"), client.listCalendars()),
				getEvent: async (...a) => (await answered(`event ${a}`), client.getEvent(...a)),
				listEventsPage: async (id, o) => (await answered(`${id} ${o.pageToken} ${o.syncToken}`), client.listEventsPage(id, o)),
			};
			return {
				history: `3 calendars, ${each * 3} events`,
				streams: ["calendars", "events"],
				rows: () => ({ events: T.CALENDARS.flatMap((c) => [...source.latest(c).keys()].map((id) => `${c}/${id}`)) }),
				extras: { isTombstone: X.isCalendarTombstone },
				collect: (ctx) =>
					X.collectGoogleCalendar(ctx, {
						clientFactory: () => counted,
						getAccessToken: async () => ({ accessToken: "fictional-local-only", expiresAt: 0 }),
					}),
			};
		},
	},
	reddit: {
		replace: { "random-syncs.test.ts": [["const PAGE_SIZE = 4;", "const PAGE_SIZE = 100;"]] },
		make({ T, X, n, answered }) {
			// Reddit serves at most about 1000 entries of a listing.
			const each = Math.min(1000, n(1000));
			const source = Object.fromEntries(T.LISTS.map((l) => [l, list(each, (i) => T.child(l, i + 1, -spread(each, i) - 2940))]));
			const fake = T.fakePage(source, {}, T.LISTS);
			const page = countedPage(fake.page, answered, (arg) => arg.path);
			return {
				history: `6 listings of ${each}, the most that the service lists`,
				streams: [...T.OUTPUTS],
				rows: () => Object.fromEntries(T.LISTS.map((l) => [l, source[l].map((r) => r.data.name)])),
				collect: (ctx) => X.collectAllStreams({ ...ctx, capture: null, credentials: { REDDIT_USERNAME: "synthetic" }, page }),
			};
		},
	},
	jellyfin: {
		replace: { "random-syncs.test.ts": [["offset + 2", "offset + limit"]] },
		make({ T, X, n, answered, clock }) {
			const source = T.initial();
			const items = n(20_000);
			source.items = list(items, (i) => T.item(`i${i}`, i % 2 ? "a" : "b", spread(items, i)));
			const read = T.fakeRead(source, {});
			const now = () => new Date(clock.now()).toISOString();
			return {
				history: `2 libraries, ${items} items`,
				streams: ["libraries", "items"],
				rows: () => ({ libraries: ["a", "b"], items: keys(source.items, "key") }),
				collect: async (ctx) => {
					await X.collectLibraries(source.views, ctx, now());
					await X.collectItems(async (...a) => (await answered(a.join(" ")), read(...a)), source.views, ctx, now());
				},
			};
		},
	},
	groupme: {
		replace: {
			"random-syncs.test.ts": [
				["const sorted = [...rows].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));", "const sorted = rows;"],
				["sorted.findIndex((r) => r.id === anchor)", '(anchor!.startsWith(id + "-") ? Number(anchor!.slice(id.length + 1)) : -1)'],
				["sorted.slice(0, index).reverse().slice(0, limit)", "sorted.slice(Math.max(0, index - limit), index).reverse()"],
			],
		},
		make({ T, X, n, answered }) {
			const groups = n(40);
			const each = n(5000);
			const minutes = (DAYS * 1440) / each;
			const start = -(DAYS - 355) * 1440;
			const source = new Map(list(groups, (g) => [`g${g}`, list(each, (i) => T.row(`g${g}-${i}`, Math.floor(start + i * minutes)))]));
			useFetch(T.fakeFetch(source, {}), answered);
			return {
				history: `${groups} groups, ${groups * each} messages`,
				streams: ["group_messages"],
				rows: () => ({ group_messages: [...source.values()].flat().map((r) => r.id) }),
				collect: (ctx) => X.collect({ ...ctx, credentials: { GROUPME_ACCESS_TOKEN: "synthetic-fixture" } }, {}),
			};
		},
	},
	oura: {
		replace: {
			"random-syncs.test.ts": [
				['const pageSize = endpoint === "sleep" ? 2 : 3;', "const pageSize = 50;"],
				// Days before the test's first day need an id too.
				["((ENDPOINTS.indexOf(endpoint) + 1) * 1000 + offset)", "((ENDPOINTS.indexOf(endpoint) + 1) * 1_000_000 + offset)"],
			],
		},
		make({ T, X, n, answered }) {
			const source = T.madeUpSource();
			const days = n(DAYS);
			for (let i = 0; i < 9; i++) source.edit(12 * i, 0);
			for (let i = 0; i < days; i++) source.edit(355 - i, 1);
			const { fetch } = source.fake({ pages: 100 });
			useFetch(fetch, answered);
			return {
				history: `${days} days`,
				streams: [...T.STREAMS],
				rows: () => ({
					activity: keys(source.docs("daily_activity")),
					readiness: keys(source.docs("daily_readiness")),
					sleep: keys(source.docs("sleep")),
				}),
				collect: (ctx) => X.collectOura({ ...ctx, credentials: { OURA_PERSONAL_ACCESS_TOKEN: "synthetic-fixture" } }),
			};
		},
	},
	oura_browser: {
		make({ T, X, n, answered }) {
			const days = n(DAYS);
			const source = list(days, (i) => T.row(i + 1, i - days + 1, 60 + (i % 30)));
			const page = T.fakePage(source, {});
			const { get } = page.context().request;
			page.context = () => ({ request: { get: async (url) => (await answered(url), get(url)) } });
			return {
				history: `${days} days, readiness only`,
				streams: ["readiness"],
				rows: () => ({ readiness: keys(source) }),
				collect: (ctx) => X.collectOuraBrowser({ ...ctx, context: {}, page }, T.access),
			};
		},
	},
	strava_browser: {
		make({ T, X, n, answered }) {
			const rows = list(n(3650), (i) => T.row(i + 1, spread(n(3650), i)));
			const page = countedPage(T.fakePage(rows, {}), answered, JSON.stringify);
			return {
				history: `${rows.length} activities, without the details of each`,
				streams: ["activities"],
				rows: () => ({ activities: keys(rows) }),
				collect: (ctx) => X.collectStravaBrowser({ ...ctx, page }, { maxDetails: 0 }),
			};
		},
	},
	discord_browser: {
		make({ T, X, n, answered, clock }) {
			const each = n(17_000);
			const hours = (DAYS * 24) / each;
			const source = new Map(T.SERVERS.map((id, s) => [id, list(each, (i) => T.message(s, -(DAYS - 355) * 24 + i * hours, i % 1000))]));
			const sorted = new Map([...source].map(([id, rows]) => [id, [...rows].reverse()]));
			// The same answers as the test's reader, without sorting for each request.
			const seen = { requests: 0 };
			const api = {
				get: async (path) => {
					// createApi's own pause before a request, 3 to 5 seconds.
					if (seen.requests++ > 0) await clock.pause((X.REQUEST_PAUSE_MIN_MS + X.REQUEST_PAUSE_MAX_MS) / 2);
					await answered(path);
					const query = new URL(path, "https://example.invalid");
					const rows = sorted.get(query.pathname.split("/")[2]);
					const [upper, lower] = ["max_id", "min_id"].map((k) => query.searchParams.get(k));
					const offset = Number(query.searchParams.get("offset"));
					const first = upper ? firstBelow(rows, BigInt(upper)) : 0;
					const end = lower ? firstBelow(rows, BigInt(lower) + 1n) : rows.length;
					return {
						kind: "response",
						status: 200,
						waitMs: null,
						json: { total_results: end - first, messages: rows.slice(first + offset, Math.min(end, first + offset + 25)).map((r) => [r]) },
					};
				},
				requests: () => seen.requests,
				waitBeforeNext: () => {},
			};
			return {
				history: `3 servers, ${each * 3} messages of the person`,
				streams: ["messages"],
				rows: () => ({ messages: [...source.values()].flat().map((r) => r.id) }),
				collect: (ctx) => {
					seen.requests = 0;
					return X.collectMessageInventory(ctx, {
						api,
						ownerId: T.OWNER,
						serverIds: T.SERVERS,
						serverNames: T.NAMES,
						options: { maxMessages: X.MAX_MESSAGES_PER_RUN, maxServers: X.MAX_SERVERS_PER_RUN },
					});
				},
			};
		},
	},
	instinct: {
		replace: {
			"random-syncs.test.ts": [
				["const size = Math.min(4, Number(vars.limit ?? 4));", "const size = Number(vars.limit ?? 50);"],
				["const ordered = [...chat.events].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));", "const ordered = chat.events;"],
			],
		},
		make({ T, X, n, answered, clock }) {
			const [count, each] = [n(300), n(200)];
			const start = -(DAYS - 355) * 86_400;
			const chats = list(count, (c) => ({
				id: `chat-${c}`,
				events: list(each, (i) => T.event(`c${c}-${i}`, start + Math.floor(((c + i / each) * DAYS * 86_400) / count))),
			}));
			const read = T.fixtureGraphql(chats, {});
			return {
				history: `${count} chats, ${count * each} messages, all chats in one list answer`,
				streams: [...T.streams],
				rows: () => ({ chats: keys(chats), chat_events: chats.flatMap((c) => keys(c.events)) }),
				extras: { timeRangeFieldFor: (s) => ({ field: s === "chats" ? "last_event_at" : "created_at", format: "date-time" }) },
				collect: (ctx) =>
					X.collectInstinct({
						...ctx,
						requested: new Set(ctx.requested.keys()),
						scopes: ctx.requested,
						observedAt: new Date(clock.now()).toISOString(),
						graphql: async (q, v) => (await answered(`${/query \w+/.exec(q)?.[0]} ${JSON.stringify(v)}`), read(q, v)),
					}),
			};
		},
	},
	perplexity: {
		replace: {
			"random-syncs.test.ts": [
				["const sorted = [...source].sort((a, b) => updated(b) - updated(a) || a.id.localeCompare(b.id));", "const sorted = source;"],
			],
		},
		make({ T, X, n, answered }) {
			const [count, each] = [n(5000), 6];
			const start = -(DAYS - 355) * 24;
			const source = list(count, (i) => T.thread(`t-${i}`, start + Math.floor(((count - i) * DAYS * 24) / count) - each, each));
			const page = countedPage(T.fakePage(source, {}), answered, JSON.stringify);
			return {
				history: `${count} conversations, ${count * each * 2} messages`,
				streams: [...T.STREAMS],
				rows: () => ({
					conversations: keys(source),
					messages: source.flatMap((t) =>
						t.entries.flatMap((e) => {
							const read = T.entryMessages(T.payloadEntry(e), t.id);
							return [read.user.id, read.assistant.id];
						}),
					),
				}),
				collect: (ctx) => X.collectPerplexity({ ...ctx, page }),
			};
		},
	},
	shopify: {
		make({ T, X, n, answered }) {
			const rows = list(n(3000), (i) => ({ id: `order-${i}`, day: spread(n(3000), i), archived: i < n(3000) - 5, status: "paid" }));
			const order = rows.toSorted((a, b) => b.day - a.day || a.id.localeCompare(b.id));
			return {
				history: `${rows.length} orders`,
				streams: ["orders"],
				rows: () => ({ orders: keys(rows) }),
				collect: (ctx) => {
					const reader = T.createOrderHistoryApiReader({
						fetchPage: async ({ after, archived, pageSize }) => {
							await answered(`${after} ${archived}`);
							const start = Number(after ?? 0);
							const found = order.filter((r) => r.archived === archived);
							return T.reply(found.slice(start, start + pageSize), start + pageSize, found.length);
						},
					});
					return X.collectShopify({ ...ctx, runDeadlineAt: X.shopRunDeadline(), readCache: () => reader.read(), scroll: async () => {} });
				},
			};
		},
	},
	character_ai: {
		replace: {
			"random-syncs.test.ts": [
				["const end = offset + 2;", "const end = offset + 50;"],
				// The connector tells chats apart by the first 16 digits of their id,
				// which differ in a real one.
				['`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`', '`${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`'],
			],
		},
		make({ T, X, n, answered }) {
			const [count, each] = [n(400), n(150)];
			const source = new T.FictionalSource();
			source.chats.splice(0, 3, ...list(count, (i) => T.makeChat(i + 1, spread(count, i))));
			source.turns.clear();
			source.chats.forEach((chat, c) =>
				source.turns.set(
					chat.chat_id,
					list(each, (j) => T.makeTurn(chat, 1_000_000 + c * 1000 + j, spread(count, c) + j / each)),
				),
			);
			const page = countedPage(
				source.page({}, () => {}),
				answered,
				JSON.stringify,
			);
			return {
				history: `${count} chats, ${count * each} messages`,
				streams: ["chats", "messages"],
				rows: () => ({ chats: keys(source.chats, "chat_id") }),
				count: { messages: count * each },
				collect: (ctx) => X.collectCharacterAi({ ...ctx, page }),
			};
		},
	},
	garmin_browser: {
		replace: {
			// The same rows, looked up by day and not by reading all of them.
			"random-syncs.test.ts": [
				[
					"const rows = [...source].filter(([n]) => day(n) >= from && day(n) <= to);",
					"const rows: [number, number][] = []; for (let n = (Date.parse(from) - EPOCH) / DAY; n <= (Date.parse(to) - EPOCH) / DAY; n++) if (source.has(n)) rows.push([n, source.get(n)!]);",
				],
			],
		},
		make({ T, X, n, answered }) {
			const days = n(DAYS);
			const from = Math.floor(Date.parse("2026-12-28") / 86_400_000 - T.EPOCH / 86_400_000) - days + 1;
			const source = new Map(list(days, (i) => [from + i, 10 + (i % 50)]));
			const pages = new Map(T.STREAMS.map((s) => [s, T.pageOn(s, source, {}).page]));
			// One page for all lists: the path says which one is asked for.
			const of = (path) =>
				path.includes("hrv")
					? "hrv"
					: path.includes("sleep")
						? "sleep"
						: path.includes("activit")
							? "activities"
							: path.includes("trainingstatus")
								? "training_status"
								: path.toLowerCase().includes("heartrate")
									? "heart_rate"
									: "daily_summaries";
			const page = {
				goto: async () => null,
				evaluate: async (fn, arg) => {
					await answered(arg.path);
					return pages.get(of(arg.path)).evaluate(fn, arg);
				},
			};
			return {
				history: `${days} days, 6 lists`,
				streams: [...T.STREAMS],
				rows: () => Object.fromEntries(T.STREAMS.map((s) => [s, [...source.keys()].map((d) => T.keyFor(s, d))])),
				collect: (ctx) => X.collectGarminBrowser({ ...ctx, page }),
			};
		},
	},
	notion: {
		startsOnImport: true,
		make({ T, X, n, answered }) {
			const pages = n(4000);
			const source = list(pages, (i) => ({ id: i + 1, day: spread(pages, i), edit: spread(pages, i), value: `page ${i}` }));
			const order = source.toReversed();
			const byId = new Map(source.map((row) => [T.id(row.id), row]));
			// The test's service, with Notion's page size and any number of pages.
			const io = {
				read: async (path, _token, init) => {
					await answered(`${path} ${JSON.stringify(init.body ?? null)}`);
					if (path === "/search") {
						if (init.body?.filter?.in_trash) return { results: [], has_more: false, next_cursor: null };
						const start = Number(init.body?.start_cursor ?? 0);
						const end = start + (init.body?.page_size ?? 100);
						return {
							results: order.slice(start, end).map((row) => T.metadata(row, "page")),
							has_more: end < order.length,
							next_cursor: end < order.length ? String(end) : null,
						};
					}
					const row = byId.get(/^\/(?:databases|blocks)\/([^/?]+)/.exec(path)[1]);
					return {
						results: [
							{ id: T.id(row.id + 1_000_000), type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: row.value }] } },
						],
						has_more: false,
						next_cursor: null,
					};
				},
			};
			return {
				history: `${pages} pages of one block, no databases`,
				streams: ["pages"],
				rows: () => ({ pages: [...byId.keys()] }),
				collect: (ctx) => T.collectNotion({ ...ctx, credentials: { NOTION_API_TOKEN: "fictional-fixture" } }, io),
			};
		},
	},
	polar_flow: {
		make({ T, X, n, answered }) {
			const data = T.fixtureData();
			// The connector starts at 2011 on purpose, so the data does too.
			const count = Math.min(n(DAYS), (Date.UTC(2026, 11, 28) - Date.UTC(2011, 0, 1)) / 86_400_000 + 1);
			const day = (i) => new Date(Date.UTC(2026, 11, 28) - i * 86_400_000).toISOString().slice(0, 10);
			data.training = list(count, (i) => T.session(data, i + 1, day(i), 300 + i));
			data.summaries = {};
			data.details = {};
			const page = countedPage(T.pageFor(data, {}), answered, JSON.stringify);
			return {
				history: `${count} training sessions without heart rate, one a day`,
				streams: ["training_sessions"],
				rows: () => ({ training_sessions: keys(data.training) }),
				collect: (ctx) => X.collectPolarFlow({ ...ctx, page }),
			};
		},
	},
	coros_browser: {
		make({ T, X, n, answered }) {
			const source = structuredClone(T.fixture);
			const days = n(DAYS);
			const offset = (Date.UTC(2026, 11, 28) - T.base) / T.DAY - days + 1;
			const entity = source.schedule.entities.at(-1);
			source.days = list(days, (i) => T.inventedDay(offset + i, 10 + (i % 60)));
			source.schedule.entities = list(days, (i) => ({ ...entity, happenDay: T.dayNumber(offset + i), idInPlan: offset + i }));
			const api = T.corosApi(source);
			const page = {
				goto: async () => null,
				evaluate: async (_fn, arg) => {
					await answered(arg.path);
					return { kind: "response", retryAfter: null, region: 1, ...api(arg.path) };
				},
			};
			return {
				history: `${days} days, daily metrics and planned workouts`,
				streams: ["daily_metrics", "planned_workouts"],
				rows: () => ({
					daily_metrics: list(days, (i) => T.date(offset + i)),
					planned_workouts: list(days, (i) => `${T.date(offset + i)}::${offset + i}`),
				}),
				collect: (ctx) => X.collectCorosBrowser({ ...ctx, page }),
			};
		},
	},
	steam: {
		make({ T, n, answered }) {
			const source = T.makeSource();
			const [games, friends] = [n(3000), Math.min(2000, n(500))];
			source.owned = list(games, (i) => T.game(i + 1, spread(games, i)));
			source.recent = source.owned.slice(-20);
			source.friends = list(friends, (i) => T.friend(i + 1, spread(friends, i)));
			const ids = new Set();
			const read = T.fakeFetch(source, {}, ids);
			useFetch(async (input) => {
				const url = new URL(String(input));
				const asked = url.searchParams.get("steamids")?.split(",");
				if (!asked) return read(input);
				// The real service answers for the ids asked for, at most 100.
				const { response } = await (await read(input)).json();
				const wanted = new Set(asked.slice(0, 100));
				return Response.json({ response: { players: response.players.filter((p) => wanted.has(p.steamid)) } });
			}, answered);
			return {
				history: `${games} games, ${friends} friends`,
				streams: [...T.streams],
				rows: () => ({
					owned_games: source.owned.map((g) => `${T.owner}:${g.appid}`),
					recently_played_games: source.recent.map((g) => `${T.owner}:${g.appid}`),
					friends: source.friends.map((f) => `${T.owner}:${f.steamid}`),
				}),
				collect: (ctx) => T.steamCollect({ ...ctx, credentials: { STEAM_USER_ID: T.owner, STEAM_API_KEY: "fictional-test-key" } }),
			};
		},
	},
	ynab: {
		make({ T, answered }) {
			const ynab = T.madeUpYnab();
			const request = async (path, ...rest) => {
				await answered(`${path} ${rest[1]?.knowledge ?? ""}`);
				return ynab.request(path, ...rest);
			};
			return {
				history: `2 budgets, ${T.MONTHS} months each, without transactions`,
				streams: [...T.STREAMS],
				rows: () => ({}),
				count: { months: 2 * T.MONTHS, month_categories: 2 * T.MONTHS },
				collect: (ctx) => T.ynabCollect({ ...ctx, credentials: { YNAB_PERSONAL_ACCESS_TOKEN: "made-up" } }, request),
			};
		},
	},
	google_contacts: {
		replace: { "random-syncs.test.ts": [["const end = offset + 3;", "const end = offset + 1000;"]] },
		make({ T, X, n, answered }) {
			const s = T.source();
			const count = n(10_000);
			s.rows = list(count, (i) => ({ person: T.person(`c${i}`, spread(count, i)), revision: 0 }));
			const client = T.fakeClient(s, {});
			const counted = Object.fromEntries(
				Object.entries(client).map(([k, f]) => [k, async (o) => (await answered(`${k} ${JSON.stringify(o)}`), f(o))]),
			);
			return {
				history: `${count} contacts`,
				streams: ["people", "contact_groups"],
				rows: () => ({ people: s.rows.map((r) => r.person.resourceName), contact_groups: keys(s.groups, "resourceName") }),
				extras: { isTombstone: (stream, data) => stream === "people" && data.deleted === true },
				collect: (ctx) =>
					X.collectGoogleContacts(ctx, {
						clientFactory: () => counted,
						getAccessToken: async () => ({ accessToken: "fixture-only", expiresAt: Date.now() + 3_600_000 }),
						env: {},
					}),
			};
		},
	},
	gmail: {
		replace: {
			"random-syncs.test.ts": [
				["const row = rows.find(row => row.uid === Number(uid));", "const row = rows[Number(uid) - 1];"],
				["for (const row of [...rows].sort((a, b) => a.uid - b.uid)) {", "for (const row of rows) {"],
				[
					'const inRange = (range: string, uid: number) => range.split(",").some(part => {\n\t\tconst [a, b] = part.split(":");\n\t\treturn b === undefined ? Number(a) === uid :\n\t\t\tuid >= Number(a) && uid <= (b === "*" ? box.uidNext - 1 : Number(b));\n\t});',
					'const parsed = new Map<string, [number, number][]>();\nconst inRange = (range: string, uid: number) => { let parts = parsed.get(range); if (!parts) { parts = range.split(",").map((part) => { const [a, b] = part.split(":"); return [Number(a), b === undefined ? Number(a) : b === "*" ? box.uidNext - 1 : Number(b)] as [number, number]; }); parsed.set(range, parts); } return parts.some(([a, b]) => uid >= a && uid <= b); };',
				],
				["uidNext: Math.max(...rows.map(row => row.uid)) + 1,", "uidNext: rows.length + 1,"],
			],
		},
		make({ T, X, n, answered, clock }) {
			const count = n(100_000);
			const rows = list(count, (i) => T.message(i + 1, i + 1, spread(count, i)));
			const client = T.mailbox(rows, 123n, {});
			const { fetch, fetchOne, search } = client;
			client.search = async (q) => (await answered(`search ${JSON.stringify(q)}`), search.call(client, q));
			client.fetchOne = async (uid, ...a) => (await answered(`one ${uid}`), fetchOne.call(client, uid, ...a));
			client.fetch = async function* (range, ...a) {
				await answered(`fetch ${range}`);
				yield* fetch.call(client, range, ...a);
			};
			return {
				history: `${count} messages, metadata only`,
				streams: ["messages"],
				rows: () => ({ messages: rows.map((row) => row.emailId) }),
				collect: async (ctx) => {
					// The collector writes its messages to stdout, as in the test.
					const write = process.stdout.write;
					const protocol = [];
					process.stdout.write = (data) => {
						try {
							protocol.push(JSON.parse(data));
						} catch {}
						return true;
					};
					try {
						await X.runAllMailPasses(client, T.ALL_MAIL, ctx.state, {
							emittedAt: new Date(clock.now()).toISOString(),
							requested: ctx.requested,
							emitRecord: async (stream, data) => {
								const { validateRecord } = T;
								if (!validateRecord(stream, data).ok) return false;
								await ctx.emitRecord(stream, data);
								return true;
							},
						});
					} finally {
						process.stdout.write = write;
						for (const message of protocol) await ctx.emit(message);
					}
				},
			};
		},
	},
	tiktok: {
		replace: {
			"random-syncs.test.ts": [
				["rows.slice(position, position + 2)", "rows.slice(position, position + 30)"],
				[".sort((a, b) => b.day - a.day || b.id - a.id);", ";"],
			],
		},
		make({ T, X, n, answered }) {
			const count = n(20_000);
			const source = list(count, (i) => ({ id: 900_000 - i, day: -spread(count, i) - 2940, text: `video ${i}`, collection: i % 2 ? T.A : T.B }));
			const pages = new Map(T.STREAMS.map((s) => [s, T.fakePage(source, s, {})]));
			const streamOf = [
				["/api/user/list/", "following"],
				["/api/favorite/item_list/", "likes"],
				["/api/user/collect/item_list/", "favorites"],
				["/api/post/item_list/", "videos"],
				["/api/collection/item_list/", "collection_items"],
			];
			const page = {
				goto: async () => null,
				evaluate: async (script) => {
					const match = T.REQUEST.exec(script);
					if (match) await answered(`${match[1]} ${match[2]}`);
					const route = match ? JSON.parse(match[1]) : "";
					return pages.get(streamOf.find(([p]) => p === route)?.[1] ?? "likes").evaluate(script);
				},
			};
			return {
				history: `likes, favorites, videos of ${count} each`,
				streams: ["likes", "favorites", "videos"],
				rows: () => ({ likes: keys(source), favorites: keys(source), videos: keys(source) }),
				collect: (ctx) => X.collectTikTok({ ...ctx, page }),
			};
		},
	},
	venmo: {
		replace: {
			"random-syncs.test.ts": [
				["const list = [...payments].sort((a, b) => b.day - a.day || Number(b.id) - Number(a.id));", "const list = payments;"],
				["list.slice(index, index + 2)", "list.slice(index, index + Number(query?.limit ?? 50))"],
				["friends.slice(offset, offset + 2)", "friends.slice(offset, offset + Number(query?.limit ?? 200))"],
			],
		},
		make({ T, X, n, answered }) {
			const [people, count] = [n(1000), n(10_000)];
			const friends = list(people, (i) => T.user(String(i + 2)));
			const payments = list(count, (i) => ({ id: String(1_000_000 - i), day: -spread(count, i) - 2940, cents: 100 + i, status: "settled" }));
			const read = T.sourceFor(friends, payments, {});
			const fetchPath = async (path, query) => (await answered(`${path} ${JSON.stringify(query)}`), read(path, query));
			return {
				history: `${people} friends, ${count} payments`,
				streams: ["friends", "transactions"],
				rows: () => ({ friends: keys(friends), transactions: keys(payments) }),
				collect: (ctx) => X.collectAllStreams(ctx, fetchPath, T.owner.id, null),
			};
		},
	},
	google_messages: {
		replace: {
			"random-syncs.test.ts": [
				[
					"const rows = source.filter(r => r.chat === chat && r.at >= since && r.at <= until)",
					"const rows = ((source as any).of.get(chat) as Model[]).filter(r => r.at >= since && r.at <= until)",
				],
				["...source.filter(r => r.chat === chat).map(r => r.at)", "((source as any).of.get(chat) as Model[]).at(-1)!.at"],
			],
		},
		make({ T, X, n, answered }) {
			const [count, each] = [n(100), n(1000)];
			const chats = list(count, (c) => `fictional-${c}`);
			const minutes = (DAYS * 1440) / each;
			const of = new Map(
				chats.map((chat, c) => [
					chat,
					list(each, (i) => ({ id: `${chat}-${i}`, chat, at: T.at(Math.floor(-(DAYS - 355) * 1440 + i * minutes) - c), body: `Text ${i}` })),
				]),
			);
			const source = Object.assign([...of.values()].flat(), { of });
			const { invoke } = T.fake(source, {}, chats);
			return {
				history: `${count} chats, ${source.length} messages`,
				streams: ["messages"],
				rows: () => ({ messages: keys(source) }),
				collect: (ctx) => X.collect(ctx, async (args) => (await answered(args.join(" ")), invoke(args))),
			};
		},
	},
	icloud_notes: {
		replace: {
			"random-syncs.test.ts": [
				["offset + 4", "offset + 200"],
				["const sorted = [...rows].sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));", "const sorted = rows;"],
			],
		},
		make({ T, X, n, answered }) {
			const count = n(5000);
			const rows = list(count, (i) => T.row(`note-${i}`, -Math.floor((i * DAYS * 1440) / count)));
			const base = T.fakePage(rows, {});
			const page = countedPage(base, answered, (arg) => (arg?.evalUrl ? JSON.stringify(arg) : undefined));
			return {
				history: `${count} notes`,
				streams: ["notes"],
				rows: () => ({ notes: keys(rows) }),
				extras: { isTombstone: T.isICloudNotesTombstone },
				collect: (ctx) => X.collectAllStreams({ ...ctx, page }),
			};
		},
	},
	muse: {
		replace: {
			"random-syncs.test.ts": [
				[
					"rows.slice(offset, offset + 2), next: offset + 2 < rows.length ? String(offset + 2)",
					"rows.slice(offset, offset + 100), next: offset + 100 < rows.length ? String(offset + 100)",
				],
				["Math.min(2, Number(params.limit))", "Number(params.limit)"],
			],
		},
		make({ T, X, n, answered }) {
			const [count, each] = [n(2000), 40];
			const source = new T.FictionalSource();
			source.chats.splice(
				0,
				source.chats.length,
				...list(count, (i) => {
					const c = T.chat(`fictional-${i}`, i % 2 === 0, spread(count, i), 0);
					c.messages = list(each, (j) => T.message(c.session_id, j + 1, spread(count, i) + j / each));
					c.updated_at_ms = c.messages.at(-1).occurred_at_ms;
					return c;
				}),
			);
			const gateway = source.gateway({});
			return {
				history: `${count} chats, ${count * each} messages`,
				streams: [...T.STREAMS],
				rows: () => ({
					conversations: keys(source.chats, "session_id"),
					messages: source.chats.flatMap((c) => keys(c.messages, "message_id")),
					goals: keys(source.goals, "goal_id"),
				}),
				collect: (ctx) =>
					T.collectMuseWith(ctx, {
						call: async (method, params) => (await answered(`${method} ${JSON.stringify(params)}`), gateway.call(method, params)),
					}),
			};
		},
	},
	whatsapp_web: {
		replace: {
			"random-syncs.test.ts": [
				["const rows = [...source.get(chatId)!]", "const rows = source.get(chatId)!; const unused = [] as Row[]; unused"],
				["const pageSize = 4;", "const pageSize = 50 * 40;"],
			],
		},
		make({ T, X, n, answered }) {
			const [count, each] = [n(200), n(500)];
			const minutes = (DAYS * 1440) / each;
			const source = new Map(
				list(count, (c) => [
					`fixture-${c}@lid`,
					list(each, (i) => T.row(`fixture-${c}@lid`, String(i), Math.floor((DAYS - 3295) * 1440 - i * minutes))),
				]),
			);
			const names = new Map([...source.keys()].map((id) => [id, `Fixture ${id}`]));
			const stores = T.fakeStores(source, names, {});
			const counted = Object.fromEntries(
				Object.entries(stores).map(([k, f]) => [k, async (...a) => (await answered(`${k} ${JSON.stringify(a)}`), f(...a))]),
			);
			return {
				history: `${count} chats, ${count * each} messages, all of them on the web`,
				streams: ["chats", "messages", "contacts"],
				rows: () => ({ chats: [...source.keys()], messages: [...source.values()].flat().map((r) => r.id), contacts: [...names.keys()] }),
				collect: (ctx) => X.collectWith(ctx, counted, new T.TextTally()),
			};
		},
	},
	facebook: {
		test: "fake-facebook.ts",
		replace: {
			"fake-facebook.ts": [
				["sleep: async () => undefined,", "sleep: (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }),"],
				["random: () => 0,", "random: () => 0.5,"],
				["{ ...PAGE_DEADLINES, graphql: 20 }", "PAGE_DEADLINES"],
			],
		},
		make({ T, n, answered, clock }) {
			const facebook = new T.FakeFacebook();
			const [posts, actions] = [n(4000), n(20_000)];
			const fill = (stream, count) => {
				const step = (DAYS * 24) / count;
				facebook.items[stream] = list(count, (i) => {
					const hour = Math.floor(-i * step);
					const time = 1_798_000_000 + hour * 3600;
					const id = 900_000_000 - i;
					return { id: stream === "posts" ? String(id) : `S:_I1:VK:${id}`, rank: time, time, text: `text ${i}` };
				});
			};
			fill("posts", posts);
			fill("comments", actions);
			fill("reactions", actions);
			const services = facebook.services.bind(facebook);
			facebook.services = () => {
				const all = services();
				return { ...all, graphql: async (call) => (await answered(call.variables), all.graphql(call)) };
			};
			return {
				history: `${posts} posts, ${actions} comments, ${actions} reactions`,
				streams: ["posts", "comments", "reactions"],
				rows: () => ({ posts: facebook.readable("posts") }),
				count: { comments: actions, reactions: actions },
				collect: (ctx) => {
					facebook.now = clock.now();
					return facebook.collect()(ctx);
				},
			};
		},
	},
	meta: {
		make({ T, X, n, answered, clock }) {
			const PER_PAGE = 12;
			const count = n(5000);
			const rows = list(count, (i) => T.edge(i + 1, spread(count, i))).reverse();
			return {
				history: `${count} posts, ${PER_PAGE} to a page`,
				streams: ["posts", "post_likes"],
				rows: () => ({ posts: rows.map((r) => r.node.id) }),
				count: { post_likes: count },
				extras: { recordKeyFields: T.META_RECORD_KEY_FIELDS },
				collect: (ctx) =>
					X.collectPostInventory(
						ctx,
						async (before) => {
							// As fetchAllPosts: the pages of earlier syncs again, then 100 more.
							const limit = before + 100;
							const pages = Math.ceil(rows.length / PER_PAGE);
							const read = Math.min(limit, pages);
							for (let i = 0; i < read; i++) {
								if (i > 0) await clock.pause(META_PAGE_DELAY_MS);
								await answered(`posts ${i}`);
							}
							const stopped = pages > limit;
							return {
								edges: rows.slice(0, read * PER_PAGE),
								sourceEdgeCount: read * PER_PAGE,
								sourceEnd: !stopped,
								truncated: stopped,
								ownerBound: true,
								stoppedAfterPages: stopped ? limit : null,
								pagesRead: read,
							};
						},
						rows.length,
						async (context, stream, read, outcome, why, failed, evidence, position) => {
							if (failed) await T.reportCollectionFailure(context, stream, "partial walk", { items_read: read });
							else await T.emitInventoryResult(context, stream, read, outcome, why, evidence, position);
						},
					),
			};
		},
	},
	spotify: {
		make({ T, n }) {
			const source = T.initial();
			const count = n(20_000);
			source.saved = list(count, (i) => T.track(i + 1, -i));
			source.playlist = list(Math.min(count, 10_000), (i) => T.track(i + 1, -i));
			source.recent = list(50, (i) => T.context(i + 1, -i));
			const page = { goto: async () => null };
			return {
				history: `${count} saved tracks, one playlist of ${source.playlist.length}; the pages are read before this point`,
				streams: [...T.STREAMS],
				rows: () => Object.fromEntries(Object.entries(T.expected(source)).map(([s, rows]) => [s, keys(rows)])),
				collect: (ctx) => T.spotifyCollect({ ...ctx, page }, async () => T.browserData(source, {})),
			};
		},
	},
	usaa: {
		make({ T, n, answered }) {
			// The bank's export reaches back 18 months and the connector asks for 17; older rows
			// come from statement files, which this service does not have.
			const each = n(1200);
			const daysBack = (i) => 354 - Math.floor((i * 500) / each);
			const source = T.fixtures.flatMap((account) =>
				list(each, (i) => ({
					account,
					date: new Date(Date.UTC(2026, 0, daysBack(i) + 1)).toISOString().slice(0, 10),
					description: `Invented ${i}`,
					amount: -100 - i,
					balance: 1000 + i,
				})),
			);
			return {
				history: `2 accounts, ${each * 2} transactions in the 16 months before today`,
				streams: [T.STREAM],
				rows: () => ({}),
				count: { [T.STREAM]: each * 2 },
				collect: async (ctx) => {
					const { page } = T.exportPage((start, url) => T.csv(source, start, url, {}));
					const { goto } = page;
					page.goto = async (...a) => (await answered(String(a[0])), goto(...a));
					const cursor = T.openTransactionFingerprintCursor(ctx.state, {});
					const gaps = ctx.detailGaps ?? [];
					const served = T.buildServedAccountTransactionGapLookup(gaps);
					const position = await T.runTransactionsStream(
						{
							emit: ctx.emit,
							itemNotRead: ctx.itemNotRead,
							emitRecord: ctx.emitRecord,
							servedAccountTransactionGaps: served,
							servedAccountTransactionWindows: T.buildServedAccountTransactionWindowLookup(gaps, served),
						},
						{},
						page,
						async () => {
							throw new Error("no interaction");
						},
						T.accounts,
						ctx.state,
						ctx.requested,
						{ sessionDeadMidRun: false, sessionRepairAttempted: false },
						cursor,
					);
					await ctx.emit({ type: "STATE", stream: T.STREAM, cursor: { ...position, fingerprints: cursor.toState() } });
				},
			};
		},
	},
	codex: {
		async make({ T, n, clock }) {
			const { mkdirSync, rmSync, writeFileSync, utimesSync } = await import("node:fs");
			const { dirname, join } = await import("node:path");
			const files = T.fixture();
			const [sessions, each] = [n(3000), 60];
			const ids = [];
			for (let s = 0; s < sessions; s++) {
				const day = spread(sessions, s);
				const id = `00000000-0000-4000-8000-${String(s + 10).padStart(12, "0")}`;
				const date = T.day(day).slice(0, 10);
				const path = join(files.root, ...date.split("-"), `rollout-${date}T00-00-00-${id}.jsonl`);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, T.meta(id) + list(each, (i) => T.text(`message ${i}`, day)).join(""));
				utimesSync(path, new Date(T.day(day)), new Date(T.day(day)));
				for (let i = 0; i < each; i++) ids.push(`${id}:${i + 2}`);
			}
			return {
				history: `${sessions} session files, ${ids.length} messages`,
				streams: [T.STREAM],
				rows: () => ({ [T.STREAM]: ids }),
				// The scan and the saved place as the test's own sync() puts them together.
				collect: async (ctx) => {
					const old = ctx.state[T.STREAM] ?? {};
					const [newFileCursors, newMtimes, sourceGaps] = [{}, { ...old.file_mtimes }, { ...old.source_gaps }];
					const protocol = [];
					const write = process.stdout.write;
					process.stdout.write = (chunk) => {
						for (const part of String(chunk).split("\n").filter(Boolean)) protocol.push(JSON.parse(part));
						return true;
					};
					let sending = Promise.resolve();
					try {
						await T.scanRollouts({
							activeQuietMs: 0,
							roots: [{ baseDir: files.root, label: "sessions" }],
							requested: ctx.requested,
							scope: null,
							fileCursors: old.file_cursors ?? {},
							fileMtimes: old.file_mtimes ?? {},
							newFileCursors,
							newMtimes,
							sourceGaps,
							rolloutAggregates: new Map(),
							scanStartedAtMs: clock.now(),
							seenCursorKeysThisScan: new Set(),
							emitRecord: (stream, data) => {
								sending = sending.then(() => ctx.emitRecord(stream, data));
							},
						});
					} finally {
						process.stdout.write = write;
					}
					await sending;
					for (const message of protocol) await ctx.emit(message);
					await ctx.emit({
						type: "STATE",
						stream: T.STREAM,
						cursor: {
							file_cursors: newFileCursors,
							file_mtimes: newMtimes,
							source_gaps: sourceGaps,
							fetched_at: new Date(clock.now()).toISOString(),
						},
					});
				},
				dispose: () => rmSync(files.root, { recursive: true, force: true }),
			};
		},
	},
	apple_health: {
		async make({ T, X, n }) {
			const { mkdtemp, open, rm } = await import("node:fs/promises");
			const { tmpdir } = await import("node:os");
			const { join } = await import("node:path");
			const dir = await mkdtemp(join(tmpdir(), "ten-years-"));
			const count = n(200_000);
			const minutes = (DAYS * 1440) / count;
			const at = (i) => new Date(Date.UTC(2026, 11, 20) - Math.floor((count - i) * minutes) * 60_000).toISOString();
			const rows = (i) => ({
				stream: T.STREAMS[i % 5],
				...T.types[T.STREAMS[i % 5]],
				start: at(i),
				end: at(i + 1),
				created: at(i),
				value: T.STREAMS[i % 5] === "sleep" ? "HKCategoryValueSleepAnalysisAsleepCore" : 20 + (i % 100),
			});
			const file = await open(join(dir, "current.xml"), "w");
			await file.write(T.xml({ exportedAt: "2026-12-21T12:00:00.000Z", rows: [] }).replace("\n</HealthData>\n", ""));
			for (let i = 0; i < count; i += 5000) await file.write(`\n${list(Math.min(5000, count - i), (j) => T.element(rows(i + j))).join("\n")}`);
			await file.write("\n</HealthData>\n");
			await file.close();
			return {
				history: `one export file with ${count} readings`,
				streams: [...T.STREAMS],
				rows: () => ({}),
				count: Object.fromEntries(T.STREAMS.map((s, k) => [s, Math.ceil((count - k) / 5)])),
				collect: (ctx) => X.collectAppleHealth(dir, ctx),
				dispose: () => rm(dir, { recursive: true, force: true }),
			};
		},
	},
	strava: {
		async make({ T, X, n }) {
			const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
			const { tmpdir } = await import("node:os");
			const { join } = await import("node:path");
			const dir = await mkdtemp(join(tmpdir(), "ten-years-"));
			const rows = list(n(5000), (i) => T.fixture(i + 1, spread(n(5000), i)));
			await writeFile(join(dir, "fixture.zip"), T.archive(rows, 0));
			return {
				history: `one export file with ${rows.length} activities`,
				streams: ["activities"],
				rows: () => ({ activities: keys(rows) }),
				collect: (ctx) => X.collectActivities(ctx, dir, ctx.state.activities),
				dispose: () => rm(dir, { recursive: true, force: true }),
			};
		},
	},
	whatsapp: {
		async make({ T, X, n }) {
			const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
			const { tmpdir } = await import("node:os");
			const { join } = await import("node:path");
			const dir = await mkdtemp(join(tmpdir(), "ten-years-"));
			const [files, each] = [n(20), n(10_000)];
			for (let f = 0; f < files; f++) {
				const minutes = (DAYS * 1440) / each;
				const lines = list(each, (i) => {
					const d = new Date(Date.UTC(2017, 0, 1) + Math.floor(i * minutes) * 60_000);
					const h = d.getUTCHours();
					return `[${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear() % 100}, ${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")}:00 ${h < 12 ? "AM" : "PM"}] Fictional ${"AB"[i % 2]}: line ${f} ${i}`;
				});
				await writeFile(join(dir, `WhatsApp Chat - Fictional ${f}.txt`), lines.join("\n"));
			}
			return {
				history: `${files} export files, ${files * each} messages`,
				streams: ["chats", "messages"],
				rows: () => ({}),
				count: { chats: files, messages: files * each },
				extras: { isTombstone: (stream, data) => stream === "messages" && data.replaced === true },
				collect: (ctx) => X.collectWhatsApp(dir, ctx),
				dispose: () => rm(dir, { recursive: true, force: true }),
			};
		},
	},
};

/**
 * GitHub's search, as connectors/github/index.ts says of the real one: `created`
 * and `updated` ranges to the second, a day at its end counts whole, and never
 * more than the first 1000 results, whatever total_count says.
 */
function githubSearch(url, source) {
	const q = url.searchParams.get("q");
	const rows = q.startsWith("type:pr ") ? source.pulls : [...source.issues.map((r) => ({ ...r, author_association: "OWNER" })), ...source.elsewhere];
	const first = (text) => Date.parse(text.length === 10 ? `${text}T00:00:00Z` : text);
	const last = (text) => Date.parse(text.length === 10 ? `${text}T23:59:59Z` : text);
	const tests = [];
	for (const [, field, from, to] of q.matchAll(/ (created|updated):([^ .]+)\.\.(\S+)/g))
		tests.push((r) => Date.parse(r[`${field}_at`]) >= first(from) && Date.parse(r[`${field}_at`]) <= last(to));
	for (const [, field, from] of q.matchAll(/ (created|updated):>=(\S+)/g)) tests.push((r) => Date.parse(r[`${field}_at`]) >= first(from));
	const found = rows.filter((r) => tests.every((test) => test(r))).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
	const size = Number(url.searchParams.get("per_page") ?? 30);
	const page = Number(url.searchParams.get("page") ?? 1);
	const shown = Math.min(1000, found.length);
	if ((page - 1) * size >= 1000) return Response.json({ message: "Only the first 1000 search results are available" }, { status: 422 });
	const next = new URL(url);
	next.searchParams.set("page", String(page + 1));
	return Response.json(
		{ items: found.slice((page - 1) * size, Math.min(shown, page * size)), total_count: found.length, incomplete_results: false },
		{ headers: page * size < shown ? { link: `<${next.href}>; rel="next"` } : {} },
	);
}

/** The first row, newest first, with an id below `bound`. */
function firstBelow(rows, bound) {
	let [low, high] = [0, rows.length];
	while (low < high) {
		const middle = (low + high) >> 1;
		if (BigInt(rows[middle].id) < bound) high = middle;
		else low = middle + 1;
	}
	return low;
}
