# YouTube on PageShim

The explicit entry forwards saved state and the host's state capability to the
shared runtime. The six non-history streams reuse the Desktop collector and its
source-evidence checks: profile, subscriptions, playlists, playlist_items, likes,
and watch_later. Connector-local adapters implement count/click/readiness using
evaluate and use bounded local sleeps; no missing facade member is probed.

Record IDs use WebCrypto SHA-256 with the same 24-hex-character IDs as Desktop,
except in watch_history. There the phone keeps one record per video (its most
recent watch) and Desktop one per video and watch date, so a person who uses
both has two records of one watch. Moving the phone to Desktop's IDs needs a way
to delete the records it already stored: the host protocol only adds records.
For the same reason the phone never deletes entries that left a list.
Timing uses the browser/global performance clock. Desktop response correlation,
history traversal limits, and completeness checks are unchanged.

## History continuation

The facade has no response events, so mobile history does not scroll. After
the target page's session and page-wall checks, it reads the rows and the first
continuation token from the page-load data, then asks for each next page with
an in-page, same-origin browse request signed with the page's own sign-in
cookie (history-api.ts). Each request must finish within 20 seconds.

The walk writes STATE only when a recognized, signed-in browse response has no
continuation: YouTube's own end of list (evidence youtube_history_browse_end).
It checks that every video entry on a page parsed before it looks at the
page's continuation. Every run walks to that end. The first rows of the last
complete walk are not a stop: a row's identity is its video and watch date,
and a video that was deleted and watched again the same day has the same one.

The cursor uses Desktop's HistoryCursor fields (version 2, head_anchor_ids,
complete). A row whose watched date cannot be resolved writes complete: false,
so the next run is a full walk again. Every other stop saves the rows read and
emits inventory_not_proven_complete with retry_by_runtime and no STATE: a failed
or timed-out request, a signed-out or unrecognized response, a video entry that
did not parse, a repeated token, or a continuation without a token. There is
no scroll count or page cap. Each run writes one history_walk diagnostic with
the stop reason, page and row counts, and the request failure or HTTP status.

A stopped walk does not resume where it stopped. The next run starts again at
the first page. No collected work is lost: the rows a stopped walk read are
still sent, and the Personal Server keeps them without deleting other rows or
moving the cursor. The cost is for very deep histories only: if every run times
out at the same depth, the rows past that depth are never reached, and the
stream keeps reporting that its history was not fully read.

The PageShim runtime drops any STATE from a stream that reports
inventory_not_proven_complete (scripts/pageshim/collection-outcome.ts), so a
partial walk has nowhere to keep a resume position. Reporting the stream as
deferred to keep one would misstate its state, so it is not done. A separate
resume position, never counted as completion, is a proposed protocol change.
Whether a continuation token still works in a later run is also unproven.

A selected, source-proven empty history keeps its empty STATE. Regression
coverage in scripts/pageshim/pageshim.test.mjs checks the full walk, runs after
a complete walk (deletion and same-day rewatch), and each failure stop on
one-message and streaming hosts.

## Device validation still required

Capabilities declare same_origin_page_fetch for page-origin requests and
page_script_evaluation for in-page scripts (including fetch of any origin).
There is no cross_origin capability. Actual device CORS behavior remains unverified.

Fixtures are synthetic Chromium harness evidence, not a real mobile device run.
Verify mobile WebView DOM/layout parity (especially m.youtube.com redirects),
account-menu click behavior, login/consent walls and session loss, WebCrypto
availability, evaluate size/30-second call limits under slow networks, real
playlist/subscription continuation and exhaustion evidence, and accepted STATE
persistence on supported hosts. Do not claim a full history export from this port.
