# Codex rollout archival contract

This document is the contract between the `codex` connector
(`connectors/codex/`) and an external process —
referred to below as "the archiver" — that relocates old Codex CLI rollout
files on disk. The archiver is **not part of this repository**. Nothing here
implements, wraps, or modifies the archiver; this file exists so both sides
have one place that states the invariants the connector's rollout scan relies
on.

## Roots

- **Primary root** — `CODEX_SESSIONS_DIR` (default `$CODEX_HOME/sessions`).
  Codex CLI itself reads and writes here.
- **Codex's own archive** — `$CODEX_HOME/archived_sessions`. Codex CLI moves a
  session's file here when the session is archived, and back to its dated
  folder when it is restored. The files lie flat, without date folders. The
  external archiver has nothing to do with this root, and the invariants below
  do not describe it.
- **Archive root** — `CODEX_SESSIONS_ARCHIVE_DIR` (default
  `$CODEX_HOME/sessions-archive`). The archiver's relocation target. Codex CLI
  never reads or writes here.

The primary root and the archive root use the identical
`yyyy/mm/dd/rollout-<timestamp>-<uuid>.jsonl` layout. A file's relative path under the archive root (e.g.
`2026/04/15/rollout-2026-04-15T12-26-06-<uuid>.jsonl`) is expected to be
identical to its relative path was under the primary root before the move —
only the root changes.

In any root a rollout can also be stored as `<name>.jsonl.zst`. Codex CLI can do
this for files that have not changed for a week (its setting
`local_thread_store_compression`, off by default), and turns such a file back
into plain JSONL before it appends to it. When one folder holds both forms, the
plain one is read. A compressor must keep the file's modification time;
otherwise the file is read once more and its records are sent again unchanged.
Records are read from the compressed form, but the file itself is not saved as
the session's body: such a session has `artifact_capture: "unavailable"`, unless
its body was saved before it was compressed.

## Invariants the archiver MUST uphold

1. **One-way relocation only.** A rollout file moves from the primary root to
   the archive root. It never moves the other direction, and it never exists
   in the archive root before it has existed in the primary root.
2. **Append-only, immutable once archived.** Once a rollout file lands under
   the archive root, its bytes never change — no further appends, edits,
   truncation, or rewriting. (Codex itself may still be appending to the file
   while it is under the primary root, before the archiver picks it up; this
   invariant is about the file's life AFTER relocation.)
3. **No deletion.** The archiver does not delete rollout files. Its result is
   a relocation, not a copy that leaves a duplicate behind, and not a prune.
   A rollout file that disappears from the primary root must, given enough
   time for the archiver to run, reappear under the archive root at the same
   relative path — never simply vanish.
4. **Filename (and therefore the embedded session UUID) is preserved
   verbatim across the move.** The connector identifies a rollout file by the
   UUID suffix in its filename (see `extractRolloutUuidFromFilename` in
   `parsers.ts`). This is the session's UUID, or `<session>_<rollout>` for a
   file in which Codex continues a session after going back to an earlier turn.
   Renaming the file, or writing it under the archive root with a different
   name, breaks this identity and would look like a brand-new session to the
   connector.
5. **The move should be as close to atomic as the filesystem allows** (e.g.
   `rename(2)` within the same filesystem, not `cp` followed by a separate
   `rm`). The connector tolerates a non-atomic move (see "Mid-move race"
   below) but a true rename removes the failure window entirely.

## What the connector guarantees, given the invariants above

- **All roots are scanned and merged.** `CODEX_SESSIONS_DIR`,
  `archived_sessions` and `CODEX_SESSIONS_ARCHIVE_DIR` are walked independently and their rollout
  files are treated as one logical set (see `scanRollouts` in `index.ts`).
- **Identity is UUID-based, never path-based.** The per-file parse cursor
  (`RolloutFileCursor`, persisted in STATE as `file_cursors`) is keyed by the
  last UUID in the filename, not by the file's path. A file
  relocated from the primary root to the archive root is recognized as the
  SAME file: the next scan does not reparse it from scratch and does not
  re-emit its already-emitted `messages`/`function_calls` records. See
  `archive-scan.test.ts` — "safety case 2" tests, e.g. "a rollout file moved
  from sessions/ to sessions-archive/ and rescanned emits ZERO new records".
- **Relocation is never confused with deletion.** The connector's
  `isTombstone` mechanism (see `src/connector-runtime.ts`) only fires on an
  explicit deletion marker inside a record's own payload — it is never
  inferred from a record's absence between runs, and the Codex connector does
  not wire it at all. A rollout file's disappearance from the primary root
  while present in the archive root is not treated as a deletion signal in
  either direction.
- **The mid-move race is handled.** Because the two roots are walked
  independently (not atomically together), a scan can land while the
  archiver's move is in flight — a `cp`-then-`rm` style relocation can
  briefly leave the same UUID visible under both roots, or a listing race can
  surface stale entries. The scan de-duplicates by UUID within a single pass
  (`seenCursorKeysThisScan` in `index.ts`): the first sighting of a UUID in a
  scan that can be read wins, a later sighting in the same scan is treated as
  the same file and skipped — never double-parsed, never double-emitted, and never
  reported as evidence of anything having been deleted.
- **Archive-root absence does not fail readiness.** A host with nothing
  archived yet (a fresh install, or one where the archiver has not run) treats
  the archive as an optional source; an absent archive root differs from an
  unreadable root, which remains an I/O error.

## Naming note

Codex's own archive and the external archiver's are different things with
similar names. `state_5.sqlite#threads.archived` (see `schemas.ts`,
`parsers.ts`, `types.ts`) and the `archived_sessions` folder both mean "this
session was archived in Codex". The names `sessions_archive`, `archiveBaseDir`
and `CODEX_SESSIONS_ARCHIVE_DIR` mean the external relocation that this document
is about. Keep the two sets of names apart.
