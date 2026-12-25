# Discord browser connector

Exports the signed-in owner's own Discord data from the discord.com web app.
Runs on desktop and on the mobile PageShim host.

| Stream | Request | Contents |
| --- | --- | --- |
| `profile` | `GET /users/@me` | Username, display name, avatar and banner hashes, bio, locale, Nitro level. |
| `servers` | `GET /users/@me/guilds` | Each server's name, icon hash, features, and the owner's permissions in it. |
| `connections` | `GET /users/@me/connections` | Linked third-party accounts: service, account name and id, visibility. |
| `messages` | `GET /guilds/{id}/messages/search?author_id={owner}&sort_by=timestamp&sort_order=desc&include_nsfw=true&offset={n}` | Messages the owner wrote in servers, with the server's id and name. |

Not collected: direct messages, group DMs, the friends list, other people's
messages, attachment contents or links, the owner's email address, phone
number and sign-in security settings, and a linked account's access token.

## Terms of service and legal basis

Discord's terms forbid automating a user account outside its OAuth2 and bot
APIs, and Discord can suspend or terminate an account that does. Discord's
OAuth2 scopes cannot read a user's messages, so there is no permitted API for
this data. **Running this connector puts the owner's Discord account at
risk.** The product owner has accepted that risk for this connector; each
owner who runs it accepts it for their own account.

The owner uses it on their own account, in their own signed-in session, to get
a copy of their own personal data: the rights of access and data portability
(GDPR Articles 15 and 20) and the right to know (CCPA section 1798.110). It
reads nothing that belongs to someone else. Discord's own "Request all of my
Data" export (User Settings, Data & Privacy) is the route its terms allow, and
is the better choice for an owner who can wait for it.

## Sign-in

The owner signs in on discord.com themselves. The connector never types into
the page and never answers a captcha. It treats the session as signed in when
the page is on `discord.com/channels/...` and shows the user area or the
server list. If Discord asks for sign-in during a run, the run ends.

## Token handling

The connector does not read the session token. In the page it wraps
`XMLHttpRequest` and `fetch`, waits for the Discord client to send one API
request of its own that carries `Authorization`, copies that request's headers
into a closure, and puts the page's functions back. Its own requests reuse
those headers, minus the ones that belong to a single request such as
`Content-Type`.

- The header values stay in that closure. No page evaluation returns them, and
  they are never logged, emitted in a record, placed in STATE or written to
  diagnostics. A response body that repeats one is redacted in the page after
  the JSON is decoded, so a JSON-escaped copy is caught too, and the JSON keys
  `token`, `access_token` and `refresh_token` are dropped there.
- The sign-in page is never wrapped.
- If the client sends no request within 30 seconds, the run ends with
  `discord_client_request_not_seen`. There is no fallback that looks for the
  token in the app's internals or storage.
- The page reader accepts only the four paths in the table above, and every
  request the connector itself makes is a GET, so no write endpoint can be
  reached through it.
- Requests are made from inside the discord.com page, never from the host.

An idle client sends no request, so the connector clicks the in-app Shop link
(`/shop`, then `/store` or `/quest-home` if it is absent, then a history
navigation if none is), then the Friends link to return. It never
opens a direct message, a channel or message requests. Every request the
connector itself sends is a GET. The navigation it performs to prompt a client
request makes the Discord client save its own settings state: a
`PATCH /users/@me/settings-proto/1` issued by the client, not by the
connector. That client-side write is an accepted side effect, decided by the
product owner on 2026-10-09; it is the same write the client makes when the
owner clicks the link by hand.

## Budget

Constants in `index.ts`:

| Limit | Value |
| --- | --- |
| Requests in flight | 1 |
| Pause between requests | 3 to 5 s, random |
| Message window | full history (or the requested start date) |
| Messages saved per run | 1,000 |
| Servers searched per run | 25 |
| Requests per run | 100 |
| Wait honoured on a 429 | once, when 10 s or less |
| Wait honoured on a 202 (search index) | once, when 10 s or less |
| Servers refusing in a row before the run ends | 3 |

- The `messages` STATE holds a queue of server ids and, per server, the newest
  collected message id plus the since and until bounds of the completed walk
  that proved its coverage. A later run stops a server near the first message
  already collected (see the re-read below) only when those recorded bounds exist and the current
  request is equal to or narrower; any other cursor is ignored for stopping,
  and the requested range is walked afresh, skipping only instants an earlier
  completed walk already proved. A server's cursor is written only when a
  single walk covered the whole requested range from newest to the lower bound
  with every group readable and no refusal, cap or stop. A group whose hit has
  no usable message id or author id is unreadable: the walk cannot tell whose
  message it is, so it neither emits it nor treats it as someone else's, and it
  withholds that walk's coverage. A well-formed author id that differs from the
  owner's is the only proof that drops a hit, and it is dropped on that proof.
  Any other ending (interruption or an unreadable group) writes no new
  coverage and leaves the previous trusted cursor exactly as it was. When a
  run instead stops only because its message or request budget ran out, the
  cursor records the unfinished ranges as resume gaps (bounded by message
  ids), so the next run continues where this one stopped: it first reads
  messages newer than the newest collected id, then walks each saved gap.
  While any resume gap remains, that server's coverage is incomplete and the
  messages stream stays incomplete. The newest id never moves backward.
  STATE holds ids, instants and offsets only.
- Each search sends `include_nsfw=true`, because Discord's public API
  documentation gives false as the default. A stored cursor records that its
  walk asked for age-restricted channels (`age_restricted`); one without that
  record proves nothing about them, so the server is walked again once. Its
  messages keep their ids, so the host replaces them in place.
- A search answer with `doing_deep_historical_index: true` comes from a server
  Discord is still indexing, so messages may be absent anywhere in it. What it
  holds is saved, but the server is not recorded as complete: the run says so
  and a later run reads the server again. An unfinished walk that met such an
  answer keeps its resume gaps, and starts over once it reaches the end.
- For edits, a run also re-reads what is already stored: the rest of the page
  that reaches the newest stored message, then further pages while they are
  within 7 days of that message (`REREAD_MS`) and fewer than 100 messages were
  re-read (`MAX_REREAD_MESSAGES`). Re-read messages do not count against the
  1,000, and a re-read cut short does not leave the server unfinished. Edits
  to older messages are not seen. A deleted message stays stored: its absence
  from a partial re-read proves nothing. A full refresh reads all edits.
- A server whose walk cannot finish inside one run's budget resumes from its
  saved gaps on later runs (above), so a channel or server longer than one
  run's budget completes across runs; there is no date window, and the walk
  goes back to the start of the history or the requested start date,
  whichever is later. Every server a run attempts moves to the back of the
  queue, finished or not, so no server is starved by one that takes many
  runs. The binding per-run limits are `MAX_MESSAGES_PER_RUN` (1,000) and
  `MAX_REQUESTS_PER_RUN` (100); at Discord's fixed 25 results per search page,
  1,000 messages is 40 pages. Re-emitting messages the host already stored is
  expected; the host de-duplicates by id.
- Work left for a later run (a limit, a server that was refused or is still
  being indexed) must not hold back the servers that were read. DataConnect
  drops the new STATE of a stream that has any SKIP_RESULT, so there it is
  progress text plus a `DETAIL_COVERAGE` below complete. The phone host has no
  such report but keeps STATE for a skip whose reason ends in `_deferred`, so
  its entry file asks for the skip `discord_run_limit_deferred`. A run that
  Discord stops (rate limit, repeated refusals, an account check) still sends
  a skip on both.
- STATE names its account (`owner_id`). A position of another account, or one
  without an account, is not used: that account starts its own.
- Discord caps a search listing's result offset at 9,975. When a walk would
  page past that ceiling, it restarts the listing below the oldest message
  seen so far (a `max_id` bound) with the offset reset, so results beyond
  9,975 are still reached; the ceiling is a paging boundary, not a range end.
- Discord does not document whether a search `max_id` is inclusive. Every
  cut (message limit, request limit, offset ceiling) therefore resumes from
  the last message it fully handled, re-reads that message, and skips it by
  id without charging it to the budget, so nothing is lost either way.
- Each search request carries `min_id` and `max_id` derived from the current
  since and until dates, so Discord is asked only for that window. The walk
  still checks every message's time itself, in case Discord ignores either
  parameter.
- A 401, a captcha or account-check payload, a 403 on a profile endpoint, a
  second 429, a long or account-wide 429, or a server error ends the run with
  no retry. A 403 or a search index that is still not ready skips that server.
  What was collected is kept, and the rest is reported with the reasons in
  `manifest.json` (`reason_display_messages`).
- The manifest sets manual refresh, `background_safe: false` and a minimum
  interval of one day.

## Diagnostics

One `[discord_browser-diagnostic] coverage` line reports the messages stream
at the end of a run. Its keys are short so the line fits the phone host's
150-character budget (`DIAGNOSTIC_LINE_MAX_CHARS` in `connector-diagnostic.ts`):

| Key | Meaning |
| --- | --- |
| `s` | stream |
| `st` | `complete`, `partial` or `stopped` |
| `v` | client page API version |
| `ct` | how the client request was captured (`xhr`, `fetch`) |
| `rq` | requests made this run |
| `n` | servers in the queue |
| `sc` | servers searched this run |
| `sk` | servers skipped this run |
| `w` | servers still waiting for the next run |
| `m` | messages saved |

A `[discord_browser-diagnostic] header_capture` line is written once per run,
before collection, saying how the client's headers were obtained. It carries
no header name or value:

| Key | Meaning |
| --- | --- |
| `v` | client page API version |
| `ct` | how the client request was captured (`xhr`, `fetch`) |
| `n` | `passive` when the client sent a request on its own, `nudged` after the in-app navigation |
| `ms` | milliseconds the capture waited before the headers appeared |

A `[discord_browser-diagnostic] search_hits_unreadable` line reports a search
page with a group whose hit had no usable message id or author id: `count`, the
page's `offset`, and the raw result `positions` it left blank. Consecutive
positions are packed as
`start-end`, and a page with many positions is split across as many lines as
the phone host's 150-character budget needs, so no line is cut mid-field. That
count does not stop pagination, but it withholds that walk's coverage: the
server is read from its newest message again on the next run.

## Verified on 2026-10-08

Checked by hand in one signed-in desktop session, English locale, and then run
end to end by this code on a real iPhone 12 in the Vana mobile app on
2026-10-08/09, through the real connect flow with a signed-in owner: profile 1,
servers 8, connections 0, messages 0, 11 requests; the XHR header capture worked
and discord.com served the web app. Desktop with this code is not verified.

- The client uses XHR for REST under `/api/v9/`; wrapping `open`,
  `setRequestHeader` and `send` captured its headers. It sent `Authorization`,
  `X-Super-Properties`, `X-Installation-ID`, `X-Discord-Locale`,
  `X-Discord-Timezone` and `X-Debug-Options`.
- An idle client sends no REST request. A programmatic click on
  `a[href="/shop"]` made it send about eight within 4 s.
- A same-origin page fetch with the captured headers returned 200 for all four
  requests, 4 to 5 s apart. The fixtures follow the key sets seen.
- A search answer is `{ analytics_id, messages, doing_deep_historical_index,
  total_results, threads, members }`. Each group held one message with
  `hit: true`. A message has no `guild_id`.
- `X-RateLimit-*` response headers are not readable from the page, so the
  connector uses only the status and the body's `retry_after`.
- Signed in, `/channels/@me` stays on that path and
  `section[aria-label="User area"]` is present. `window.localStorage` is
  undefined.

## Unverified

Each of these fails closed: the run ends or the server is skipped with a
reason, and nothing is guessed.

- Signed out, `/channels/@me` is expected to redirect to `/login`.
- The 202, 429 and captcha answers. The handling follows Discord's public API
  documentation.
- Search past the first page: the 25-per-page size and the offset ceiling
  (9,975).
- Whether the web client's search leaves out age-restricted channels without
  `include_nsfw`, as the documentation of the bot API says, and whether it
  returns them with it.
- Whether answers really lack messages while `doing_deep_historical_index` is
  true, and how long Discord keeps it true. A server where it never turned
  false would be read again on every run and never reported complete.
- The status and code a server returns when its search is refused.
- Whether `/users/@me/guilds` returns every server in one answer for an
  account in more than 200.
- A non-empty `/users/@me/connections` answer. The record follows the
  documented Connection object.
- A non-empty message history: the real run collected messages 0.
- The mobile WebView beyond the render: discord.com served the web app on the
  real iPhone 12 run, but whether a narrow layout has the Shop link or the user
  area, and whether the history-navigation fallback makes the client send a
  request, were not observed. The `[data-list-id="guildsnav"]` marker is a
  guess for layouts and languages where the English "User area" label is absent.
- Whether Discord detects the wrapped `XMLHttpRequest` and `fetch` during the
  seconds they are in place.
- On desktop, Patchright's main-world evaluation on discord.com.
- Whether the mobile host merges a scope's records across runs or replaces
  them. An unchanged or narrower run emits new and recent messages; a wider range
  can re-emit messages the host already stored.
