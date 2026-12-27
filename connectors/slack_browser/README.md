# Slack

The browser-session profile of the Slack source. The owner signs in to Slack
in the connector's own browser; collection then calls the Slack Web API from
that signed-in app.slack.com page the way the web client does, with the
session token the client keeps in local storage. Nothing is pasted, and the
token never leaves the page.

`slack` remains the archive profile (slackdump over a pasted token). Both
declare the same source, and every stream this profile declares carries the
archive profile's record contract, so a reader cannot tell which profile
collected a record. The record builders and schemas of those streams live here
(`archive-records.ts`, `message-display-text.ts`, `schemas.ts`); `slack`
imports them.

## Sign-in, pacing and history

Collection calls the Slack Web API from the owner's own signed-in
app.slack.com session, the way the web client does. A live session refreshes
without a prompt; the first run and an expired session need the owner to sign
in through the browser handoff. Calls are paced, one queue for every
conversation read at once, and every attempt, a retry included, takes its
turn in it. A 429 or 503 answer waits for its `Retry-After` before the retry.
A conversation's first read copies its full history, as far back as Slack
serves it; a later read starts from its own checkpoint without a default
catch-up limit (`SLACK_MAX_BACKFILL_DAYS=0`). An owner may choose a positive
max-backfill window; workspace retention limits what Slack can serve.
A run asked for a time range reads and emits only messages and replies inside
it, on both ends: every history and thread-reply request carries the range as
`oldest` and `latest`, and the same bounds are checked again at emission and
before a checkpoint moves. A saved resume point from an earlier, wider grant is
read only inside the range; the part outside it stays owed for a wider grant.

## Streams

| stream | how it is read |
| --- | --- |
| workspace | `auth.test` + `team.info`, one record per signed-in workspace |
| channels | `users.conversations`: every conversation the owner belongs to |
| users | `users.list` |
| messages | `conversations.history` per conversation (its full history on a first read, then from its cursor), plus `conversations.replies` for every thread that got a reply since the last run |
| message_attachments, reactions, files | derived from each message read |
| user_groups | `usergroups.list` |
| reminders | `reminders.list` |
| stars | `stars.list` |

Not declared: channel_stats, channel_memberships, canvases, dm_read_states.
Each would cost one call per conversation for little the other streams do
not already say.

Slack shortens the list of people on a popular reaction. For such a message
`reactions.get` is asked for the full list; if Slack refuses it, the message
is not counted as covered in `reactions`.

A thread parent that Slack reports as deleted is deleted here too. Any other
deleted message, and a reaction taken back, stays stored: Slack only leaves
it out of a later answer, and a partial re-read must not turn an absence into
a deletion ([collection profile](../../docs/spec/collection-profile.md)). An
edit reaches a message for as long as the re-read week covers it.

## Options (environment)

| variable | default | meaning |
| --- | --- | --- |
| `SLACK_LOOKBACK_DAYS` | 0 | owner opt-in only: how far back a conversation's first read goes; 0 (the default) copies full history |
| `SLACK_MAX_BACKFILL_DAYS` | 0 | how far back a later read may catch up from its cursor after a long pause; 0 (the default) for no limit |
| `SLACK_CHANNEL_TYPES` | public,private,im,mpim | which conversation kinds to read |
| `SLACK_CHANNEL_ALLOWLIST` | (all) | channel ids or names to read |
| `SLACK_WORKSPACE` | (all signed in) | one workspace by subdomain, id, name or URL |

## Cursors

Directory streams are full scans gated by a per-record fingerprint, so a
steady-state run emits nothing for them. With several signed-in workspaces,
each stream reports one coverage for the run, its counts summed.

`messages` keeps the newest ts read per conversation, the floor it was read
down to, and per workspace when the last run that read it started. A
workspace that is signed out keeps its own time while the others go on, so
replies written in the meantime are looked for once it is back. A first read
of a conversation goes to the floor. A later read starts a week before its cursor (late replies and
reactions), however long ago that was, up to `SLACK_MAX_BACKFILL_DAYS`; a run
that asks for more history than the stored floor walks every conversation
down again.

A conversation too long to read in one run (2,000 history pages) stops at
that cap and stores where it stopped: `history_continuations` keeps, per
workspace and conversation, the oldest message reached, the floor of the walk
and the newest message read. The newest-message watermark does not move. The
next run reads new messages from the top, then older history from the stored
point, until the conversation reaches its start; until then the conversation
is a retryable gap. A thread of more than 200 reply pages does the same
through `thread_continuations` (the last reply read).

Replies to threads whose parent is older than where a read starts come from
`search.messages`, from a week before the last run that read the
workspace. When search is refused, fails, or runs past its page cap, each conversation scans the month below
its starting line for threads with new replies instead; if it has older
history than that, the conversation is reported as a detail gap carrying the
replies still owed, and a later run with search back looks that far again.

A pending gap for a conversation the run no longer reads (left, refused, or
filtered out by the allowlist or channel kinds) is resolved rather than left
open, for the workspace being read only.

## Running locally

```
vana connect slack_browser --from <this checkout>
```

or, from `packages/polyfill-connectors`:

```
pnpm exec tsx bin/connector-dev.ts slack_browser
node --test --import tsx ../../connectors/slack_browser/*.test.ts
node --import tsx scripts/conformance.ts slack_browser
```

The first run opens a browser window on the Slack sign-in page. Sign in
there (Google, SSO or password); the connector notices the live session and
continues on its own.

The `scripts/conformance.ts` command above exits nonzero until this connector
has a coverage driver: `workspace`, `channels` and `users` are listed in
`KNOWN_UNEXERCISED_COVERAGE` in
`connectors/_conformance/coverage-conformance-drivers.ts`, and full
conformance fails on that required `coverage` step. Until then, a change here
is reviewed under
[Review an existing connector with inherited gaps](../../AUTHORING.md#review-an-existing-connector-with-inherited-gaps).
